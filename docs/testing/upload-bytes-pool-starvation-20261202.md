# BondBuddy: slowdown with several concurrent users. Cause, fix, tests and results

- Repository: https://github.com/ITSophiaXu/BondBuddy (local clone: `/tmp/BondBuddy`)
- Fix branch: `codex/upload-bytes-pool-starvation` on the fork https://github.com/allenanswerzq/BondBuddy
- Fix commit: `2360df3b`, based on `develop` at `14609587`
- Date: 2026-12-01
- Constraint: every command ran with `WAYLAND_DISPLAY=wayland-agent-002`.

## 1. Summary

When a few users upload files at the same time, the API runs out of database connections. While uploads are in progress, every other request (page loads, project lists, progress polling, sign-in) waits in a queue with no timeout, so the whole system feels very slow.

The reason is that the upload route held a database transaction open while it wrote each file to Azure Blob storage. The fix moves the Blob write outside the transaction. In a local simulation with 8 users, the 95th-percentile time to list projects dropped from **4.7 s to 0.19 s**.

## 2. Root cause

### 2.1 The code path

| Fact | Location |
|---|---|
| The API uses one pg `Pool` with the default `max = 10` and no `connectionTimeoutMillis`, so a request waiting for a connection never times out. | `apps/api/src/server.ts:162` |
| `transaction()` takes a pool connection and keeps it until COMMIT or ROLLBACK. | `apps/api/src/data.ts:75` |
| Same-origin upload route `PUT /api/v1/projects/:project_id/materials/uploads/:upload_id/bytes`: before the fix it called `putBlobFile(...)`, a full Azure Blob upload, **inside** `transaction(db(), ...)` while holding `SELECT ... FOR UPDATE` on the upload row. | `apps/api/src/server.ts:1228` (original code) |
| Production uses this route: direct-to-Blob uploads are off by default (`BB_DIRECT_BLOB_UPLOADS: ${BB_DIRECT_BLOB_UPLOADS:-0}`). | `deploy/m1/compose.yaml:78` |
| The web client sends up to 4 uploads at once per tab. | `apps/web/src/main.ts:1139` |
| The API container is limited to 1 CPU and 512 MB, and runs a single API process with a single pool. | `deploy/m1/compose.yaml:150` |

### 2.2 Why it gets slow at a few users

- Each in-flight upload holds 1 of the 10 pool connections for the whole Blob write. That takes seconds for multi-MB PDFs; the samples are 0.3 to 19 MB.
- About 3 users each uploading 4 files exceed 10 connections. In a mix where only some users are uploading, the visible threshold is around "more than 5 users".
- After that, every request that touches the database queues inside `pg-pool` with no timeout, including requests from users who are not uploading.

### 2.3 Hypotheses ruled out

| Hypothesis | Why it was ruled out |
|---|---|
| Heavy PDF inspection inside the transaction | `verifiedMediaFile` uses `apps/api/src/original-material-upload.ts`, which only checks the declared size and MIME type and stats the file (about 1 ms). The pdfjs single-flight inspector in `upload-safety.ts` is not on this path. |
| SSE run streams holding connections | `apps/api/src/stream.ts:63` polls with `pool.query` once per second and does not pin a client. |
| Trial-guard / per-source locking | `apps/api/src/trial-guard.ts` does indexed counts with no shared global lock. |
| `/complete` doing Blob I/O inside a transaction | `apps/api/src/complete-upload.ts:167` already reads Blob **outside** the transaction. The PUT route was the outlier. |

## 3. The fix

Commit `2360df3b` changes `apps/api/src/server.ts` (+34/−18) and adds `apps/api/src/upload-bytes-pool.pg.test.ts`.

The new flow of the PUT route (`apps/api/src/server.ts:1247` onward):

1. **Short transaction 1** (`server.ts:1267`): lock the upload row and run every original check: project, role-copy and reuse receipts, state, expiry, format, size and hash, receipt consistency, and the media-type check. Then commit and release the connection.
2. **Blob I/O with no connection held** (`server.ts:1277`). In state `uploading`, the route calls `putBlobFile`. In state `received` (a retried PUT), it verifies the stored bytes and restores them only if they differ, as the original code did.
3. **Short transaction 2**: lock the row again and re-run all checks. In state `uploading`, set `state='received'` and write the outbox and operation records, as the original code did. In state `received` (a concurrent duplicate already recorded it), return success.
4. If transaction 2 fails and orphan cleanup has meanwhile moved the upload to `deleting` or `purged`, the bytes just written are deleted on a best-effort basis (`server.ts:1290`).

Safety notes:

- Each object key belongs to one upload, and the bytes are hash-checked against the declared SHA-256 before the write. A concurrent duplicate PUT can only write identical content.
- Same-origin completion does not pin an ETag. The cached material proof falls back to a full re-read on an ETag change (`complete-upload.ts:150`, `cachedUploadVersion ?? fullMaterialProof`).
- The change adds no schema, contract or API changes, and returns the same error codes.

## 4. How it was tested

### 4.1 Environment (disposable, now deleted)

- Node 22.23.5 and PostgreSQL 16.16 from the Nix store. Docker was not usable.
- Throwaway Postgres cluster on `127.0.0.1:55499` with all 204 migrations applied.
- For tests that need real storage: Azurite 3 (`azurite-blob`) on `127.0.0.1:10000`, installed outside the repo.
- Harness `server.mjs`:
  - Runs the real `createServer` from `apps/api/dist` with a production-sized pool (`max = 10`).
  - Uses an `x-user` header as the signed-in user, which bypasses login.
  - Uses an in-memory Blob store whose latency is **150 ms + size ÷ 4 MB/s**.
  - Wraps `pool.connect` to record connection wait time, connection hold time and the peak number of waiters.
- Harness `load.mjs <users>`:
  - Each user creates a project and uploads 4 real sample PDFs at the same time (create session, then `PUT /bytes`).
  - One extra, non-uploading user calls `GET /api/v1/projects` every 500 ms. This is the "everyone else" latency.
- CPU pinning: server on core 3 (`taskset -c 3`, close to the 1-CPU production limit), load generator on cores 4–7.

### 4.2 Load test results (pool = 10)

Before the fix (original code):

| Users | Total time | List projects p50 / p95 | Upload PUT p50 / p95 | Peak pool waiters | Conn wait p95 / max | Conn hold p95 | Status codes |
|---|---|---|---|---|---|---|---|
| 2 | 2.8 s | 23 / 156 ms | 2200 / 2574 ms | 0 | 7 / 7 ms | 2270 ms | 8 × 204 |
| 6 | 6.4 s | 24 / **2968 ms** | 3719 / 5860 ms | 15 | 2967 / 3024 ms | 2324 ms | 24 × 204 |
| 8 | 8.8 s | 35 / **4738 ms** | 3886 / 7627 ms | 23 | 3875 / 4818 ms | 2243 ms | 32 × 204 |

After the fix:

| Users | Total time | List projects p50 / p95 | Upload PUT p50 / p95 | Peak pool waiters | Conn wait p95 / max | Conn hold p95 | Status codes |
|---|---|---|---|---|---|---|---|
| 2 | 2.9 s | 23 / 194 ms | 2240 / 2600 ms | 0 | 6 / 7 ms | 185 ms | 8 × 204 |
| 6 | 3.8 s | 23 / **202 ms** | 2815 / 3317 ms | 13 | 46 / 61 ms | 234 ms | 24 × 204 |
| 8 | 4.1 s | 34 / **193 ms** | 3161 / 3706 ms | 21 | 66 / 169 ms | 238 ms | 32 × 204 |
| 16 | 5.7 s | 59 / 349 ms | 4212 / 4932 ms | 54 | 198 / 243 ms | 185 ms | 64 × 204 |

How to read this:

- Before the fix, the connection hold time (about 2.3 s) equals the Blob write time, and once the pool is full, connection waits grow to seconds for **all** requests.
- After the fix, connections are held for about 0.2 s. There are still brief bursts of waiters when everyone creates uploads at once, but each one waits only tens of milliseconds.
- Sensitivity check: an earlier run with a **flat 300 ms** Blob latency, regardless of file size, showed only modest slowdown (list p95 about 368 ms at 8 users). The severity therefore depends on how long real Blob writes take in production.

### 4.3 Regression test

`apps/api/src/upload-bytes-pool.pg.test.ts`:

- Pool `max = 1`, with an in-memory Blob stub whose `put` blocks until the test releases it.
- While the PUT is blocked inside the Blob write, `GET /api/v1/projects` must return 200 within 5 s.
- It then checks the state transitions `uploading` → `received`, a replayed PUT returning 204 (the `received` path), and `/complete` returning 200.

| Code | Result |
|---|---|
| Fixed | `ok 1`, pass 1, fail 0 |
| Original (fix stashed and rebuilt) | `not ok 1`: "other requests must not wait for an in-flight Blob write" |

### 4.4 Existing upload-related tests (PostgreSQL 16 + Azurite)

Command per file: `node --test --test-concurrency=1 dist/<file>.test.js`, with `BB_TEST_DATABASE_URL`, `BB_TEST_AZURITE_CONNECTION_STRING=UseDevelopmentStorage=true` and `BB_UPLOAD_SPOOL_DIR` set.

| Test file | Fixed code (pass / fail / skip) | Original code (pass / fail) |
|---|---|---|
| server | 2 / 2 / 0 | 2 / 2 (same tests) |
| upload-reuse | 3 / 0 / 0 | not rerun |
| upload-deduplication.pg | 9 / 0 / 0 | not rerun |
| upload-confirmation.pg | 13 / 0 / 0 | not rerun |
| prospectus-upload | 1 / 0 / 0 | not rerun |
| workpaper-upload.pg | 1 / 0 / 0 | not rerun |
| original-material-upload | 3 / 0 / 0 | not rerun |
| upload-spool (DB only) | 4 / 0 / 1 | not rerun |
| required-audit.pg (DB only) | 1 / 0 / 0 | not rerun |
| upload-capacity | 0 / 0 / 1 | not rerun |
| storage-lifecycle | 1 / 2 / 0 | 1 / 2 (same tests) |
| material-role-copy | 0 / 1 / 0 | 0 / 1 (same test) |
| direct-upload.pg | 3 / 8 / 0 | 3 / 8 (same tests) |
| deletion-lifecycle | 3 / 1 / 0 | 3 / 1 (same test) |

Every failure also fails, identically, on the original code. They are pre-existing or caused by this environment, and none comes from the fix. Most fail with `expected 201, actual 422` on create calls.

The TypeScript build of `@bondbuddy/api` (`tsc`) passes.

## 5. Limits: what was not verified

- No real Azure Blob storage. Blob latency was simulated at 150 ms + 4 MB/s, and real throughput decides how severe the problem is.
- No production stack: no Docker, nginx, real login or browser, and it ran as a single process on one CPU core.
- The full test suite was not run; only the upload-related files above.
- The report assumes the observed slowdown happens while users upload files. If it happens while users only browse, or while AI runs are active, this fix does not address it. Workers run one AI task at a time by default (`BB_WORKER_CONCURRENCY=1`), which is a separate capacity limit.

### How to confirm in production

While the system is slow, run:

```sql
SELECT state, count(*), max(now() - xact_start) AS longest
FROM pg_stat_activity WHERE datname = current_database() GROUP BY state;
```

About 10 API connections in `idle in transaction` for several seconds, coinciding with uploads, confirms this cause.

## 6. Remaining risks and follow-ups

- The material role-copy route (`apps/api/src/server.ts:1169`–`1200`) also reads and writes Blob storage inside a transaction. It is used less often and is not changed here.
- The API pool size and connection-wait timeout are not configurable. Adding environment settings for them, for example with a bounded `connectionTimeoutMillis`, would turn silent hangs into fast, retryable errors.
- Other transactions that hold connections during slow I/O are lower priority: `update-workspace.ts:29`–`48` and `prospectus-versions.ts:112`–`125`.

## 7. Cleanup

- The throwaway Postgres was stopped, Azurite and the harness processes were stopped, and `/tmp/bb-perf` (scripts, data, logs) was deleted.
- Gitignored build output (`node_modules`, `dist`) was removed from `/tmp/BondBuddy`.
- `/tmp/BondBuddy` is on branch `codex/upload-bytes-pool-starvation`, which tracks `fork/codex/upload-bytes-pool-starvation`. `origin` still points to `ITSophiaXu/BondBuddy`.
