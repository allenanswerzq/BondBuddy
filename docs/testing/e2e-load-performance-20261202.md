# BondBuddy end-to-end performance under many users (2026-12-02)

Branch: `codex/e2e-load-performance` on https://github.com/allenanswerzq/BondBuddy (no PR).
It builds on `codex/upload-bytes-pool-starvation` (the earlier upload fix).

## Result

With production resource limits (deploy/m1/compose.prod.yaml: PostgreSQL 0.75 CPU / 256 MB,
API 0.75 CPU / 512 MB, heap 320 MB, pg pool 10), every user having an active AI task streaming
progress:

| Steady state (30 s warm-up excluded, 60 s measured) | p95 run / events / list / project open | event lag p95 | PG CPU | API CPU | errors |
|---|---|---|---|---|---|
| before, 200 users | 1.6 s / 2.4 s / 1.9 s / 1.8 s | 2.2 s | 0.74 (saturated) | 0.35 | 0 |
| after, 200 users | 9 / 17 / 13 / 9 ms | 1.0 s | 0.26 | 0.34 | 0 |
| after, 600 users | 56 / 75 / 77 / 74 ms | 1.0 s | 0.41 | 0.54 | 0 |
| after, 1000 users | 3.5 / 4.2 / 3.8 / 1.5 s | 4.3 s | 0.54 | 0.75 (saturated) | 0 |

The ~1 s event lag is the time for a worker progress event to reach the browser (1 s stream poll).

Including the start-up herd (all users connect within 10 s, like clients reconnecting after a deploy):

| 60 s from cold start | p50 / p95 GET run | event lag p95 | errors |
|---|---|---|---|
| before, 400 users | 5.7 s / 8.1 s | 14.5 s | 0 |
| before, 600 users | 12.7 s / 19.8 s | 31.3 s | 645 |
| after, 400 users | 6 ms / 1.9 s | 4.1 s | 0 |
| after, 600 users | 54 ms / 2.2 s | 4.1 s | 0 |

Login burst (100 simultaneous logins, a separate user loads the project list every 100 ms):

| | other user's request during the burst | pool waiters | 100 logins finish in |
|---|---|---|---|
| before | 3.9 s (only 2 requests completed) | 91 | 4.2 s |
| after | p50 11 ms, p95 40 ms | 0 | 4.4 s |

A ~200-user deployment used to be saturated. The same limits now give smooth p95 below 80 ms at 600
users with active tasks. The next limit is the API's 0.75 CPU quota, at around 800–1000 users
with active streaming tasks.

## Causes and fixes

1. **PostgreSQL spent most of its CPU planning queries again on every call.**
   - **Cause:** every query was an unnamed statement, so PostgreSQL planned it on each call. At
     200 users, pg_stat_statements showed about 99 s of planning against 18 s of execution per
     minute. The project list alone took about 15 ms to plan and 4 ms to execute.
   - **Fix:** `preparedQuery()` (apps/api/src/data.ts:21) sends constant SQL as a named statement,
     so each pooled connection keeps its plan. If a migration changes the row shape behind a
     cached `SELECT *` (error 0A000), that text falls back to unnamed execution.
   - **Where it is used:** `project()`, `run()`, the session lookup, authoring progress, project
     tasks and files, run events, credit charge, project events, prospectus versions and the
     tariff read.
   - **Project list:** the list query used `$n IS NULL OR ...` filters, which made PostgreSQL keep
     choosing custom plans. It now includes only the filters in use (apps/api/src/project-list.ts:25).
     After 5 warm-up calls per connection, planning stopped: 0 ms more planning over 40 calls,
     against 15 ms per call before.
   - **Risk:** this relies on connecting to PostgreSQL directly. A pooler in transaction mode would
     break named statements. The repo has none (compose uses postgres or pg-tunnel directly).

2. **Every open progress stream queried the database every second.**
   - **Cause:** apps/api/src/stream.ts read `run()` and an event page per stream per second, and
     wrote a keepalive every second. At 600 users that was 48k `run()` calls a minute, and
     keepalive writes were 8.5% of API CPU.
   - **Fix, shared state reads:** stream state reads are batched into one owner-scoped query per
     25 ms (`runStreamStates`, stream.ts:70), with the same deleted-project rule as `run()`.
   - **Fix, skipped page reads:** the page read is skipped when `bb_runs.event_cursor` has not
     passed the last sent event (stream.ts:106–111). Every `bb_run_events` insert advances
     `event_cursor` in the same transaction.
   - **Fix, keepalives:** a keepalive is sent only after 15 s without output (stream.ts:31).

3. **The web client polled even while the stream was open.**
   - **Cause:** the run page and review workspace read run, credit charge and events every 2 s, and
     started another full read on every stream event. Workers emit progress per model item, so
     bursts of events produced bursts of reads.
   - **Fix:** while the stream is open, the timer is a 10 s safety net
     (apps/web/src/run-poll.ts:5). Stream-triggered reads are spaced at least 1 s apart, and the
     last event is never dropped (run-poll.ts:15, project-execution.ts:1176,
     review-workspace.ts:966). A closed or reconnecting stream returns to the 2 s cadence.

4. **A login burst froze the whole API.**
   - **Cause:** `checkPassword` runs argon2 (apps/api/src/auth.ts:79) inside a transaction that
     holds a pooled connection, a row lock and an advisory lock. argon2 runs on libuv's 4 worker
     threads, so 10 logins took all 10 connections while most of them waited for a thread, and
     every other request queued behind them.
   - **Fix:** password work passes a gate of two before it takes a connection (auth.ts:17;
     login, password change, closure, recovery binding and reset at auth.ts:161/241/263 and
     account-recovery.ts:74/170). Locks, rate limits and timing are unchanged.

5. **A database restart crashed the API.**
   - **Cause:** the production pool (server.ts:162) had no `error` listener, so a terminated idle
     connection killed the process with an unhandled 'error' event. This was reproduced on the old
     build.
   - **Fix:** the error is logged and the pool replaces the client (server.ts:169). Verified: after
     `pg_terminate_backend`, the next request returns 200.

## How it was measured

- **Environment:** everything ran in disposable services on the agent display
  `wayland-agent-002`.
  - PostgreSQL 16 as a systemd user unit with CPUQuota 75% and MemoryMax 256M, with production
    settings (max_connections 40, shared_buffers 32MB, work_mem 2MB) and pg_stat_statements.
  - The real production API (`createProductionServer`) in a unit with CPUQuota 75% and
    MemoryMax 512M, heap 320 MB, pinned to one core.
  - Azurite.
- **Data:** 2,000 users, each with 10 projects, 4 finished runs of 30 events, and one running
  authoring run. About 2.4 M run events in total.
- **Load model (per user):**
  - an SSE stream with Last-Event-ID reconnects;
  - the run page poll (run + credit charge + events), using the old or new client cadence;
  - a project list every 30 s;
  - a project open burst every ~20 s (account, project ×3, messages, catalog, balance,
    prospectus versions, tasks, events, files).
  - A worker simulator writes progress events in bursts of 3, every 3 s per run, through the same
    SQL the worker uses.
- **Diagnostics:** pg_stat_statements (calls, plans, plan time vs execution time),
  pg_prepared_statements per pooled connection, CPU profiles of the API, event-loop delay, and
  pool wait times.

## Tests

- **New:** `hot-read-plans.pg.test.ts` checks that a hot read reuses one named plan and survives
  an added column, and that stream state reads are shared, owner-scoped and hide deleted projects.
  `password-work.test.ts` checks the concurrency bound, arrival order and slot release on
  failure. `run-poll.test.ts` covers the poll cadence, coalesced bursts, never dropping the last
  event, and closed pages.
- **Existing API tests (with PostgreSQL and Azurite):** project-list, account, account-recovery,
  queue, non-production-test, billing.pg, prospectus-upload and upload-bytes-pool.pg all pass,
  except 5 failures that fail identically on the pre-change build. Those fixtures are rejected
  with AUDIT_REPORT_REQUIRED, or with a 422 when creating a run. The project-list search, cursor
  and archive test passes.
- **Web:** `npm run test:unit -w apps/web` passes 1,231 of 1,231, and `tsc --noEmit` passes.

## Remaining limits and recommendations

- **API CPU:** the API at 0.75 CPU is the next ceiling (about 1 ms of CPU per small request; GC
  14%, pg row parsing about 25%, socket writes 8%). Beyond about 800 users with active tasks, add
  API CPU or a second API replica.
- **AI task capacity:** `BB_WORKER_CONCURRENCY: '1'` per worker role (compose.prod.yaml:32/39/46)
  means one authoring and one review task run at a time per node. Many users submitting at once
  wait in the queue. That is a capacity setting (execution nodes, compose.execution.yaml), not a
  code bug.
- **Duplicate event reads:** stream events still trigger a REST read of the same events. Applying
  the stream payload directly in the client would remove about a third of the remaining requests.
  It is left out because it changes the client's ordering and validation path.
- **Session lookup:** every request still looks up its session in PostgreSQL. It is fast now
  (prepared, 0.02 ms), and caching it would delay revocation.
- **Prepared statements:** each pooled connection prepares each distinct hot text once (warm-up
  cost). Idle connections close after 10 s by pg's default and prepare again.
