# BondBuddy full user-journey load test: findings, fixes and results (2026-12-02)

Branch `codex/e2e-journey-performance` on https://github.com/allenanswerzq/BondBuddy (no PR). It contains every
earlier change (`codex/upload-bytes-pool-starvation`, `codex/e2e-load-performance`) plus the six commits below.

## What was simulated

Every simulated user walks through the product the way a customer does, with think time between steps. All
requests go through the real API, PostgreSQL 16, Azure blob storage (Azurite) and the real workers with
LibreOffice and the repo's Python Word tools.

1. Register, open the account pages and dashboard, top up credits (order and subscription pages polled like the
   web client does).
2. Create a project, upload a historical prospectus (Word) and an audit report (PDF, with the PDF quality
   check), fill in the source details.
3. Request an update: quote, start, keep the live progress stream open, poll the task page, go back to the
   dashboard, then open the finished run and download the clean and tracked Word files.
4. Ask questions: upload a question list, draft, quote, run, download the answer.
5. Top up again and run a review: quote, execute, open the review workspace, download the report.
6. Run a second update on the same project.
7. Log out, log back in, open the dashboard and the project again.

Three things are stand-ins: the model (a fake Codex CLI that takes 15-25 s and then makes a real tracked edit
with the repo's Word tools), payment (a mock provider that confirms at once) and the sandbox (not used).
Not covered: real model timing, real WeChat or Alipay callbacks, admin and operator screens, project archive and
delete, and the workpaper, integrity and topic (M4) products.

Capacity matches production where it matters (deploy/m1/compose.prod.yaml:11-12): `max_connections=40`,
`shared_buffers=32MB`, 0.75 CPU for PostgreSQL and the API, and a global limit of 4 model calls at a time.
The test ran 3 authoring workers, 2 review workers and 1 parse worker, which is more connection pressure than
production's one of each.

Load for each full run: 200 users arriving over 10 minutes, 25 minutes in total, think time halved.

- **S1**: original code (with the earlier upload fixes), fresh database.
- **S2**: with the worker and connection fixes (findings 1, 2, 4, 5). Same database, so it started with S1's
  history.
- **S3**: S2 plus the history indexes (finding 3). Started with S1 + S2 history: 1,009 credit reservations,
  1,344 runs, 623 projects.

## Results

| | S1 before | S2 | S3 all fixes |
|---|---|---|---|
| Updates finished | 130 | 140 | 144 |
| Q&A answers finished | 103 | 99 | 113 |
| Reviews finished | 30 | 28 | 27 |
| HTTP errors seen by users | 0 | 0 | 0 |
| Runs paused, needing an operator | 1 | 0 | 0 |
| Authoring workers blocked until an operator acts | 1 | 0 | 0 |
| Model calls cancelled by a database error | 1 | 0 | 0 |
| "Too many clients" errors reaching the app | 15 | 0 | 0 |
| `unexpected_error` run failures | 9 | 0 | 0 |
| Billing audit, per run (every minute) | 367 ms | 2,039 ms | ~180 ms |
| Dashboard query, mean in PostgreSQL | 6.8 ms | 24.3 ms | 23.7 ms |
| API latency p95, weighted over all requests | 413 ms | 735 ms | 739 ms |
| Total database statement time | 288 s | 514 s | 525 s |
| Still queued at the end (update / Q&A) | 88 / 81 | 81 / 92 | 76 / 103 |

What this shows:

- The pipeline no longer breaks under load. In S1 one refused connection cancelled a model call, paused a run
  for an operator and took an authoring worker out of service for the rest of the test. S2 and S3 had none of
  that, and finished more work (S3: 144 updates and 113 answers against 130 and 103).
- The billing audit was growing with the square of history (367 ms → 2,039 ms between S1 and S2). With the
  indexes it is about 180 ms in S3 despite more history, and it is now linear.
- The web side has no errors, but it is slower in S2 and S3 than in S1. The indexes did not change that
  (S2 ≈ S3). The cause is explained under "What is still slow" below; it is mostly CPU and connection capacity,
  and it is not fixed by this branch.
- Almost no user finished the whole journey (2, 2 and 1 of 200) because work queues behind the global limit of
  4 model calls. This is configuration (finding 6).

## Findings and fixes

### 1. A cancelled or interrupted run blocked its worker until an operator acted (fixed, `fb97d002`)

When an update's model call ends without its result being saved, the adapter keeps the attempt folder and
marks it `operator_action_required` (apps/worker/src/codex-adapter.ts:1024, `retainLocally`). While such a
folder exists the worker claims no more runs (apps/worker/src/runtime.ts:237). Nothing clears it automatically.

The journey found two everyday triggers. A user cancelling an update during the model call left a folder in
3 of 3 tries. A refused database connection during a lease renewal did it once in S1: worker 1 finished 26 runs
in the first 10 minutes and only the 2 it already had afterwards. Production has one authoring worker, so either
trigger stops every customer's updates and Q&A.

Fix: before keeping a folder, the adapter asks whether the owner cancelled the run
(`runAbandonedByOwner`, apps/worker/src/codex-file-retention.ts:26). A cancel is final and the job cannot be
claimed again, so the folder is deleted and logged as `file_authoring_candidate_discarded`. A live run, a
missing row or a failed read keeps the old behaviour. After the fix the cancel test discarded 3 of 3 and every
worker kept working. Tests: apps/worker/src/codex-file-retention.test.ts.

This narrows a deliberate safety rule for one case. Every other retention still stops the worker, so it should
be alerted on (recommendation 3).

### 2. Running out of PostgreSQL connections failed runs (fixed, `397a05e4`, `5f716861`)

PostgreSQL allows 40 connections, 3 reserved. Production processes can open about 46 (API about 12, authoring
about 14, review about 12, parse about 6, operations 2), because each worker has a main pool of slots + 4
(apps/worker/src/runtime.ts:614) and a model-budget pool of the same size (apps/worker/src/model-call-budget.ts:103).
At rest the six test workers held 27 idle connections. In S1 the refusals (error 53300) went straight to the
caller: 9 runs used up a retry, one lease renewal failed and caused the cancelled model call, paused run and
blocked worker from finding 1.

Fixes: `AdmissionPool` (apps/api/src/pg-admission.ts:19) waits for a slot on 53300 or 57P03 with a 50-500 ms
jittered backoff for up to 10 s or the pool's connect timeout, and fails any other error at once. It is used by
the API pool (apps/api/src/server.ts:164), the worker pool and the model-budget pool. The run-lease heartbeat
retries connection, admission and lock-race errors while three quarters of the last confirmed lease remains
(apps/worker/src/run-lease-heartbeat.ts:3, wired in apps/worker/src/run-pipeline.ts:644). A renewal that proves
the lease is gone still aborts at once. Tests: apps/api/src/pg-admission.test.ts and the heartbeat tests.

Result: PostgreSQL still refused 83 (S2) and 121 (S3) connections, at least 20 of which in S3 were the
monitoring script, but 0 reached the application.

### 3. Reads that scanned all customers' history (fixed, `91420f55`)

Checking the plan of every statement the journey issued found three lookups with no usable index. Each read the
whole table, so its cost grew with every customer's history instead of the caller's own rows:

- the billing audit's per-reservation checks on credit events (apps/api/src/billing-audit.ts:36-43); the only
  index starts with `owner_user_id`, which these checks do not use. The audit runs every minute
  (`scanAndIsolateBilling`, apps/api/src/billing-safety.ts:108), so its cost grew with reservations × events.
  PostgreSQL had read 263 million rows from a 2,591-row table;
- prospectus selections by version, in the dashboard file summary (apps/api/src/project-collection.ts:79 and 95);
- review artifacts by artifact, in every artifact name lookup (apps/api/src/artifact-filename.ts:16), used by the
  dashboard, the artifact page and downloads.

Fix: migration db/migrations/0202_hot_path_lookup_indexes.sql adds the three indexes. The audit's SQL is
unchanged, so its results are identical. Adding an owner filter would also have worked, but there is no foreign
key tying an event's reservation to the same owner, so it could hide mis-owned events.

Measured on the test data (about 1,000 reservations): audit 1,433 ms → 176 ms with the same result (consistent,
no drift), and no full reads of the three tables. The dashboard read when idle went from 24.5 ms to 10.9 ms (p95).

Test: apps/api/src/hot-read-plans.pg.test.ts captures the SQL that `listProjects` and `auditCreditClient`
actually send and fails if PostgreSQL would read any of these tables in full or through an index whose first
column is not bound. Without the migration it fails for all three tables; with it, it passes.

Checked and left alone: the worker claim query scans all runs while the table is small. With 64,000 synthetic
finished runs added (in a rolled-back transaction) PostgreSQL switches to the existing job claim index and the
query takes 1.6 ms with or without an extra index.

### 4. A message page used one database session per message (fixed, `54342198`)

Reading a project's messages opened and destroyed a database session for each message and read each body from
storage one by one. The page now uses one session for its locks, writes the per-message audit rows in one
transaction and reads the bodies in parallel (apps/api/src/log-ops.ts:1345, `ownerProjectMessageBodies`). The
hash checks and per-message audit are unchanged. Test: apps/api/src/project-messages.test.ts (2 new sessions per
warm page read before, 0 now).

### 5. Every update re-rendered a fixed test page in LibreOffice (fixed, `fce38aa8`)

Each update ran a renderer probe that starts LibreOffice on the same one-page document (2.8 s p50, 8.5 s p95 with
the large document). A worker now reuses its last successful full probe for 10 minutes
(apps/worker/src/file-authoring-renderer.ts:15); the source and executable checks still run, and the final
quality check still renders both documents.

### 6. Throughput is capped at 4 model calls at a time for the whole system (configuration, not changed)

The 4 global model slots were close to fully used throughout. A run holds a slot only for the model call itself,
so there is no waste to remove there. With a 20 s stand-in that is about 12 calls a minute for all users; real
calls are slower. Updates waited 440-470 s p50 in the queue in every run, Q&A waited behind document work, and
reviews (on their own workers) waited a few seconds. The limit lives in `bb_execution_capacity_policy`;
raising it needs the managed-nodes path, so it is a deployment and cost decision.

## What is still slow, and why

API p95 rose from 413 ms in S1 to about 740 ms in S2 and S3, and total database time from 288 s to about 520 s for
the same number of requests. The history indexes did not change this (S2 ≈ S3), so it is not those scans. What
the evidence shows:

- With `auto_explain` on for a 40-user run, every statement over 200 ms did very little work: an insert
  touching 83-141 buffers, a foreign-key check touching 7. They were waiting, either for CPU (PostgreSQL is
  capped at 0.75 cores and was throttled in 6.3 % of scheduling periods, up from 3.7 % in S1) or for a run row
  locked by a worker's claim (`FOR UPDATE` blocks the foreign key's `FOR KEY SHARE`).
- PostgreSQL sat at its 40-connection limit throughout (33-41 connections). Requests that S1 failed at once now
  wait for a slot, and that wait counts as latency in S2 and S3.
- In S1 one of the three authoring workers stopped after 10 minutes (finding 1), so the database did less work
  for the last 15 minutes. S2 and S3 kept all three busy.

These causes are inferred from the plans and counters; the S1 → S2 difference was not split exactly between them.
None of the remaining slow statements read large amounts of data, so the next gains come from capacity (CPU,
connections, model slots), not from query changes.

## Tests run

- API: pg-admission, project-messages, user-submissions, log-ops, m4-workspace, project-assistant: 15 pass, 1
  skipped. After the migration: billing-safety, billing-safety-integration, credit-history, hot-read-plans,
  project-collection, project-list, subscription-change-audit, task-refunds, workpaper-legacy-checks: 32 pass,
  2 skipped, 0 fail. Migration 0202 applied with `db/migrate.mjs`.
- Worker: 174 tests, 168 pass, 3 skipped, 3 fail. The 3 failures are in
  `candidate-retention-runtime.pg.test`, which needs a `BB_SYNTHETIC_TASK_CGROUP_CONTEXT` fixture this
  machine lacks; it throws before any changed code runs. `runtime-interactive-slots.pg.test` fails the same way
  on the unchanged code (fixture missing an audit report, HTTP 422).
- Python renderer and document-size tests: 18 pass. Retention tests: 17 of 17.
- End to end: S1, S2, S3 as above; the 3-user cancel test before and after the fix; a 20-user and a 40-user run
  for plan checks.

## Commits on `codex/e2e-journey-performance`

- `54342198` perf(api): read a message page on one database session
- `fce38aa8` perf(worker): reuse a recent renderer probe
- `5f716861` fix(worker): keep a run lease through transient database errors
- `397a05e4` fix(db): wait for a server slot when postgres refuses connections
- `fb97d002` fix(worker): do not let a cancelled run's candidate block the worker
- `91420f55` perf(db): index history lookups on the dashboard and billing audit

## Recommendations, most important first

1. Decide how many model calls may run at once. The global limit of 4 caps throughput for every user; raise it
   through the managed-nodes path and give Q&A its own share so short questions do not wait behind documents.
2. Make the connection budget add up: raise `max_connections` or put a session-mode pooler in front, and size
   each worker's model-budget pool to its model slots instead of copying the main pool size.
3. Alert on `file_authoring_candidate_retained` and worker readiness, and document how to clear a retained
   folder; any other retention still stops that worker.
4. Give PostgreSQL more than 0.75 CPU before giving more to the API.
5. Make the billing audit incremental (only wallets that changed); it is linear now, but it still reads every
   reservation every minute.
6. Smaller: each update stores a 5.6 MB `template-manifest.json` for a 96 KB document, and the quality check
   runs LibreOffice twice where one call for both files measured 12.2 s against 13.8 s.
