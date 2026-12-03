#!/bin/bash
# usage: run.sh NAME SRC SHARED(0|1) SUBAGENT(0|1)
set -u
NAME=$1; SRC=$2; SHARED=$3; SUB=$4
B=/var/tmp/bb-e2e; R=$B/runs/$NAME; SIM=$B/sim
NODE=/nix/store/zypldsi0cha9mv7bb66msp5rd1abag9c-nodejs-22.23.5/bin/node
PGBIN=/nix/store/p03v87wgjmqrb0nn7fqh60pf58nyggj7-postgresql-16.16/bin
DBN=bb_$NAME
DBURL="postgres://postgres@localhost/$DBN?host=$B&port=55432"
mkdir -p $R/logs $R/azurite $R/spool
install -d -m 700 $R/stage-parse $R/stage-shared $R/stage-A $R/stage-B $R/stage-C $R/codex-parse $R/codex-A $R/codex-B $R/codex-C
$PGBIN/psql -h $B -p 55432 -U postgres -qc "DROP DATABASE IF EXISTS $DBN" -c "CREATE DATABASE $DBN" postgres
(cd $SRC && DATABASE_URL=$DBURL $NODE db/migrate.mjs > $R/logs/migrate.log 2>&1) || { echo MIGRATE_FAIL; tail -5 $R/logs/migrate.log; exit 1; }
$PGBIN/psql -h $B -p 55432 -U postgres -q -c "ALTER TABLE bb_execution_capacity_policy DROP CONSTRAINT bb_execution_capacity_policy_check1, DROP CONSTRAINT bb_execution_capacity_policy_check2" -c "UPDATE bb_execution_capacity_policy SET global_model_limit=20,node_model_limit=8,provider_concurrency_limit=20" $DBN || exit 1
hid(){ echo -n "node-$1" | sha256sum | cut -c1-64; }
AZ="DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1;"
U="systemd-run --user --quiet --collect"
$U --unit bb-$NAME-azurite -p StandardOutput=file:$R/logs/azurite.log -p StandardError=file:$R/logs/azurite.log \
  $B/azurite/node_modules/.bin/azurite-blob --location $R/azurite --blobHost 127.0.0.1 --blobPort 10000 --skipApiVersionCheck --disableProductStyleUrl --silent
: > $B/logs/cli.jsonl
$U --unit bb-$NAME-upstream -p StandardOutput=file:$R/logs/upstream.out -p StandardError=file:$R/logs/upstream.out \
  -E SIM_KEY=$SIM/key.pem -E SIM_CERT=$SIM/cert.pem -E SIM_LOG=$R/upstream.jsonl $NODE $SIM/upstream.mjs
sleep 2
COMMON=(-E DATABASE_URL=$DBURL -E "AZURE_STORAGE_CONNECTION_STRING=$AZ" -E PATH=$B/venv/bin:/usr/bin:/bin -E HOME=$R -E TESSDATA_PREFIX=$B/tessdata
  -E BONDBUDDY_WORD_PYTHON=$B/venv/bin/python -E BONDBUDDY_TEST_PYTHON=$B/venv/bin/python -E BB_TERMS_VERSION=2026-01 -E OMP_THREAD_LIMIT=1)
$U --unit bb-$NAME-api -p WorkingDirectory=$SRC -p StandardOutput=file:$R/logs/api.log -p StandardError=file:$R/logs/api.log "${COMMON[@]}" \
  -E PORT=3100 -E HOST=127.0.0.1 -E BB_ALLOWED_ORIGIN=http://127.0.0.1:5173 -E BB_RUN_RUNTIME_ENABLED=1 -E BB_PAID_AUTHORING_ENABLED=1 -E BB_PAID_REVIEW_ENABLED=1 \
  -E BB_UPLOAD_SPOOL_DIR=$R/spool -E BB_DIRECT_BLOB_UPLOADS=0 $NODE apps/api/dist/server.js
WENV=(-E BB_PARSE_CACHE_OCR_VERSION=existing-ocr-version -E BB_PARSE_CACHE_BASIS_VERSION=existing-basis-version -E BB_UPLOAD_CONFIRMATION_ENABLED=0
  -E BB_CODEX_BIN=$SIM/fake-codex.mjs -E BB_CODEX_PROVIDER=sim -E BB_CODEX_MODEL=gpt-6-sol -E BB_CODEX_BASE_URL=https://127.0.0.1:58443/v1
  -E BB_CODEX_CREDENTIAL_ENV=SIM_API_KEY -E SIM_API_KEY=sim-key -E BB_CODEX_CONFIG_VERSION=sim-20261203 -E BB_CODEX_PATH=/usr/bin:/bin
  -E BB_CODEX_TIMEOUT_MS=600000 -E BB_CODEX_AUTHORING_TIMEOUT_MS=18000000 -E BB_MODEL_GATEWAY_MODE=measure -E BB_MODEL_MAX_REQUEST_BYTES=2097152
  -E NODE_EXTRA_CA_CERTS=$SIM/cert.pem -E NO_PROXY=127.0.0.1,localhost -E BB_WORKER_DRAIN_MS=20000)
$U --unit bb-$NAME-parse -p WorkingDirectory=$SRC -p StandardOutput=file:$R/logs/parse.log -p StandardError=file:$R/logs/parse.log "${COMMON[@]}" "${WENV[@]}" \
  -E BB_WORKER_JOB_KINDS=parse -E BB_WORKER_GROUP=parse -E BB_WORKER_CONCURRENCY=2 -E BB_WORKER_PARSE_SLOTS=2 -E BB_WORKER_INTERACTIVE_SLOTS=0 \
  -E BB_PARSE_STAGING_DIR=$R/stage-parse -E BB_CODEX_WORK_ROOT=$R/codex-parse -E BB_MODEL_EXECUTION_HOST_ID=$(hid P) $NODE apps/worker/dist/runtime.js
for W in A B C; do
  if [ "$SHARED" = 1 ] && [ $W != A ]; then STAGE=$R/stage-shared; else STAGE=$R/stage-$W; fi
  if [ $W = A ]; then LIM=(-p CPUQuota=200% -p MemoryMax=8G); else LIM=(-p CPUQuota=200% -p MemoryMax=4G); fi
  EXTRA=(); [ "$SUB" = 1 ] && EXTRA=(-E BB_AUTHORING_IMAGE_MODE=subagent)
  $U --unit bb-$NAME-worker-$W -p WorkingDirectory=$SRC "${LIM[@]}" -p StandardOutput=file:$R/logs/worker-$W.log -p StandardError=file:$R/logs/worker-$W.log \
    "${COMMON[@]}" "${WENV[@]}" "${EXTRA[@]}" -E BB_WORKER_JOB_KINDS=run -E BB_WORKER_RUN_KINDS=update,generation,qa -E BB_WORKER_GROUP=authoring \
    -E BB_WORKER_CONCURRENCY=2 -E BB_MODEL_CALL_CONCURRENCY=4 -E BB_WORKER_INTERACTIVE_SLOTS=0 -E BB_WORKER_PARSE_SLOTS=0 \
    -E BB_PARSE_STAGING_DIR=$STAGE -E BB_CODEX_WORK_ROOT=$R/codex-$W -E BB_MODEL_EXECUTION_HOST_ID=$(hid $W) $NODE apps/worker/dist/runtime.js
done
sleep 4
$U --unit bb-$NAME-driver -p WorkingDirectory=$SIM -p StandardOutput=file:$R/logs/driver.log -p StandardError=file:$R/logs/driver.log \
  -E DATABASE_URL=$DBURL -E BB_TERMS_VERSION=2026-01 $NODE $SIM/driver.mjs $SRC http://127.0.0.1:3100 $R/runs.json "${JOBS:-6}"
echo STARTED $NAME
