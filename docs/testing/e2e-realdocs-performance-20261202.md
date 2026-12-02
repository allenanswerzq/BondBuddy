# BondBuddy 200-user run with the real test documents

Date: 2026-12-02. Branch: `codex/e2e-journey-performance` on https://github.com/allenanswerzq/BondBuddy, head `ef3c1462`.

## What was tested

The test input was `~/Downloads/更新募集书功能人工测试文档.zip`. Its files were extracted to `/var/tmp/bb-e2e/files-real` and the zip itself was not changed. Each simulated user did the following:

1. Logged in, opened the dashboard and created an update project. The form used issuer `testX`, SSE private placement, target cutoff 2026-06-30 and target periods 2024 annual, 2025 annual and 2026 H1. The source prospectus was marked `same_issuer`, SSE private, with periods 2021, 2022 and 2023 H1.
2. Uploaded the real historical prospectus `.docx` (6.8 MB) and three real audit PDFs: the 2024 audit report (7.0 MB), the 2025 audit report (7.2 MB) and the 2026-06 financial statements (250 KB). After each PDF, it polled the PDF quality check the same way the web client does.
3. Ran the update, watched progress through the live event stream and task page, and confirmed the mocked charge.
4. Downloaded the tracked and clean Word files, then checked that each was a valid `.docx` zip.
5. Ran a second update round, a Q&A run with a question file and a review run, then downloaded and checked the result.
6. Left the page open between steps, with 0.5 s of user think time.

The load ramped from 0 to 200 users over 10 minutes and the run lasted 25 minutes.

A one-user smoke test passed every step in 400 s, and all four downloads were valid `.docx` files.

| Step | Time with one user |
|---|---|
| Update | 70 s |
| Word quality check | 35 s |
| Q&A | 166 s |
| Review | 30 s |
| PDF quality check per PDF | 1.2 s |

These results have limits:

- The AI model was simulated. It takes about 20 s and makes a small real edit, so these numbers do not judge the accuracy of the figures in the prospectus.
- Payment was mocked.
- Everything ran on one 8-core laptop under systemd limits: API, PostgreSQL with 40 connections, Azurite, 3 authoring workers with 2 slots, 1 CPU and 2 GB each, 2 review workers and 1 parse worker.

## r1: 200 users, real documents, before the two new fixes

The laptop suspended on critical battery at 19:11:36, so the analysis uses only the 24.3 minutes before the suspend. Six run failures happened after the resume. They came from the suspend, not from the app.

| Measure | Earlier synthetic-file run (S3) | r1, real files |
|---|---|---|
| HTTP requests | | 88,281 |
| HTTP errors | | 0 |
| Weighted p95 latency | 739 ms | 1,086 ms |
| Updates succeeded | 144 | 39 |
| Updates still queued or running at the end | | 168 queued, 12 running |
| Users finishing the full journey | | 0 |
| PDF parse jobs | | 600, all succeeded |
| Q&A jobs succeeded | | 58 |
| Reviews succeeded | | 21 |

The web server stayed responsive, but the run did not finish the work in time. With real documents, the authoring workers became the bottleneck:

- The update step took a median of 777 s and a p95 of 1,217 s.
- The Word quality check took 106 to 119 s, compared with 35 s for one user.
- Each Python step on the 6.8 MB real document uses about 800 MB of memory.
- Each worker has two slots, so it reached its 2 GB memory limit thousands of times and swapped. No worker was killed for running out of memory.

| Service | Average CPU | Memory |
|---|---|---|
| API | 0.24 cores | average 233 MB, max 311 MB |
| PostgreSQL | 0.28 cores | max 256 MB |
| Azurite (file storage) | 0.21 cores | max 944 MB |
| Each authoring worker | 0.85 to 0.92 cores, at its 1-core cap | average 1.1 to 1.3 GB, max 2 GB |
| Parse worker | 0.25 cores | max 283 MB |
| Each review worker | 0.04 cores | max 400 MB |
| Total | 3.74 cores | |

The host's minimum available memory was 1.7 GB. Its load average was 10.6, with a peak of 40.7. Some of that came from a Zed editor that was opened during the run.

## Problems the real files exposed

### 1. PDF quality polls waited on row locks (fixed in `ef3c1462`)

The web client polls each audit PDF every 1 to 3 s ([material-processing.ts](apps/web/src/material-processing.ts:202)). Every poll ran a locked project lookup. In r1, `material.pdf_quality` was the busiest call: it ran 15,044 times with a p95 of 1,631 ms and a p99 of 4.8 s. The locked project lookup used 144 s of database time across 18,916 calls.

The fix makes a poll for an existing job do a read without locks ([material-jobs.ts](apps/api/src/material-jobs.ts:331), with the helper function at [material-jobs.ts](apps/api/src/material-jobs.ts:362)). The poll uses the original locked path only when it has to create the job or when the user asks for a retry.

A new test holds the project and job rows locked from another transaction and requires the poll to return within 3 s without creating a second job ([audit-pdf-quality.pg.test.ts](apps/api/src/audit-pdf-quality.pg.test.ts:143)). The test passes with the fix and fails when the fix is reverted.

### 2. Model accounting failed when PostgreSQL was full (fixed in `ce54b605`)

At 18:58:49, one update failed with `unexpected_error`. PostgreSQL returned 53300, "too many clients", because the model accounting control connection used a plain pool. The fix switches it to the existing waiting pool, `AdmissionPool` ([execution-capacity.ts](apps/api/src/execution-capacity.ts:29)). This pool is used by [workflow-authoring-stage.ts](apps/worker/src/workflow-authoring-stage.ts:32). All 62 related API PostgreSQL tests pass.

### 3. Capacity issues not yet changed in code

These are deployment settings:

- The authoring worker limit is too small for real prospectuses. Give each worker 1 slot with 2 GB of memory, or 2 slots with about 3 GB, and add more workers. The global model concurrency limit of 4 also needs to match the number of workers.
- One parse worker had a queue of up to 122 jobs. Add parse workers.
- PostgreSQL reached its 40-connection limit. With 200 users and the current pools, the limit needs to be higher or a connection pooler such as PgBouncer is needed.

## r2: confirming the two fixes

This report is based on r1. r2 repeats the same 200-user run with both fixes deployed and is used to confirm them.

- The first r2 attempt started at 19:25. It stopped when the laptop suspended at 19:26:59 because the battery was critically low, so its data is discarded.
- The clean rerun started at 23:32:53 with the charger connected and the same settings.
- Its results will be added here when it finishes.

r2 should show:

- a PDF quality p95 well below r1's 1.6 s;
- much less database time spent on the locked project lookup;
- no 53300 "too many clients" errors reaching runs;
- update completions still limited by authoring worker capacity, because the worker settings are unchanged.
