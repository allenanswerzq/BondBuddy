import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { STREAM_LIMITS, type StreamEnd } from '@bondbuddy/contracts';
import { date, missing, preparedQuery, Problem, run, runDto } from './data.js';
import { assertTestChannelReadable } from './non-production-test.js';
import { currentMaterialParseJob, materialParseJobDto, readMaterialParseJobEvents } from './material-jobs.js';
import { runEventPayloadDto } from './run-event-dto.js';

// #17: server-sent events of persisted state only. Each frame is read back from PostgreSQL
// (bb_run_events / bb_job_events); nothing is pushed from in-memory worker state. The stream
// is read-only: a client disconnect ends the loop and never cancels or pauses the work.
export type StreamSettings = { maxDurationMs?: number; pollMs?: number };
type Deps = { db: () => Pool; owner: (request: FastifyRequest) => Promise<string> };
type Frame = { id?: number; event: string; data: unknown };

const runTerminal = new Set(['succeeded', 'test_completed', 'failed', 'cancelled', 'rejected']);
const jobTerminal = new Set(['succeeded', 'failed', 'cancelled']);

/** Last-Event-ID header wins over ?after=; both must be a non-negative decimal integer. */
export function streamCursor(request: FastifyRequest): number | null {
  const header = request.headers['last-event-id'];
  const raw = typeof header === 'string' && header.length ? header : (request.query as { after?: string } | undefined)?.after;
  if (raw === undefined) return null;
  if (typeof raw !== 'string' || !/^(0|[1-9][0-9]{0,9})$/.test(raw) || Number(raw) > 2147483647) throw new Problem(422, 'VALIDATION_FAILED', 'Invalid event cursor');
  return Number(raw);
}

// A comment line keeps proxies from idling out a quiet stream; once per poll was one socket write
// per open stream per second. Send it only after this long without any other output.
const KEEPALIVE_MS = 15_000;
const encode = (frame: Frame) => `${frame.id !== undefined ? `id: ${frame.id}\n` : ''}event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`;

function sse(request: FastifyRequest, settings: StreamSettings, source: {
  snapshot: () => Promise<unknown>;
  page: (after: number) => Promise<{ seq: number; event: string; data: unknown }[]>;
  terminal: () => Promise<boolean>;
}, cursor: number | null) {
  const maxMs = settings.maxDurationMs ?? STREAM_LIMITS.maxDurationMs, pollMs = settings.pollMs ?? STREAM_LIMITS.pollMs;
  let closed = false;
  request.raw.on('close', () => { closed = true; });
  async function* frames() {
    const started = Date.now();
    let last = cursor ?? 0, wrote = started;
    yield `retry: ${STREAM_LIMITS.retryMs}\n\n`;
    if (cursor === null) yield encode({ event: 'snapshot', data: await source.snapshot() });
    let reason: StreamEnd['reason'] = 'max_duration';
    while (!closed) {
      // Terminal is read BEFORE the page, so events committed with the terminal state are always flushed.
      const done = await source.terminal();
      const rows = await source.page(last);
      for (const row of rows) { last = row.seq; wrote = Date.now(); yield encode({ id: row.seq, event: row.event, data: row.data }); }
      if (rows.length >= STREAM_LIMITS.pageSize) continue;
      if (done) { reason = 'terminal'; break; }
      if (Date.now() - started >= maxMs) break;
      if (Date.now() - wrote >= KEEPALIVE_MS) { wrote = Date.now(); yield ': keepalive\n\n'; }
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
    if (closed) reason = 'client_closed';
    yield encode({ event: 'stream.end', data: { reason, last_event_id: last || null } satisfies StreamEnd });
  }
  return Readable.from(frames());
}

type RunStreamState = { id: string; owner_user_id: string; state: string; event_cursor: number; channel: string };
type RunStateWaiter = { resolve: (row: RunStreamState | undefined) => void; reject: (error: unknown) => void };
/** Every open run stream re-reads its run once per poll. Requests that arrive within one short
 * window share a single owner-scoped read (same visibility rule as run(): the project must not
 * be deleted), so database work no longer grows with each stream's own timer. */
export function runStreamStates(db: () => Pool, windowMs = 25) {
  let pending = new Map<string, { owner: string; runId: string; waiters: RunStateWaiter[] }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = async () => {
    timer = undefined;
    const entries = [...pending.values()];
    pending = new Map();
    try {
      const rows = (await preparedQuery<RunStreamState>(db(), `SELECT r.id,r.owner_user_id,r.state,r.event_cursor,r.channel
        FROM unnest($1::text[],$2::text[]) AS w(owner_user_id,id)
        JOIN bb_runs r ON r.owner_user_id=w.owner_user_id AND r.id=w.id
        JOIN bb_projects p ON p.owner_user_id=r.owner_user_id AND p.id=r.project_id
        WHERE p.deleted_at IS NULL`, [entries.map(e => e.owner), entries.map(e => e.runId)])).rows;
      const found = new Map(rows.map(row => [row.owner_user_id + '\u0000' + row.id, row]));
      for (const entry of entries) for (const waiter of entry.waiters) waiter.resolve(found.get(entry.owner + '\u0000' + entry.runId));
    } catch (error) {
      for (const entry of entries) for (const waiter of entry.waiters) waiter.reject(error);
    }
  };
  return (owner: string, runId: string) => new Promise<RunStreamState | undefined>((resolve, reject) => {
    const key = owner + '\u0000' + runId;
    const entry = pending.get(key) ?? { owner, runId, waiters: [] };
    entry.waiters.push({ resolve, reject });
    pending.set(key, entry);
    timer ??= setTimeout(() => { void flush(); }, windowMs);
  });
}

export function installEventStreams(app: FastifyInstance, deps: Deps, settings: StreamSettings = {}) {
  const runState = runStreamStates(deps.db);
  app.get('/api/v1/runs/:run_id/stream', async (request, reply) => {
    const user = await deps.owner(request), runId = (request.params as { run_id: string }).run_id;
    assertTestChannelReadable((await run(deps.db(), user, runId)).channel); // owner check before parsing the cursor; foreign IDs share 404
    const cursor = streamCursor(request);
    // Every run event write advances bb_runs.event_cursor in the same transaction, and terminal()
    // reads the run before each page. An unchanged cursor means there is no new page to read.
    let runCursor: number | null = null;
    const body = sse(request, settings, {
      snapshot: async () => { const row=await run(deps.db(),user,runId);assertTestChannelReadable(row.channel);return runDto(row); },
      page: async after => runCursor !== null && runCursor <= after ? [] : (await preparedQuery(deps.db(),'SELECT * FROM bb_run_events WHERE owner_user_id=$1 AND run_id=$2 AND seq>$3 ORDER BY seq LIMIT $4', [user, runId, after, STREAM_LIMITS.pageSize])).rows
        .map(e => ({ seq: Number(e.seq), event: e.type, data: { event_id: e.id, schema_version: 1, trace_id: e.trace_id, run_id: e.run_id, seq: Number(e.seq), occurred_at: date(e.occurred_at), stage: e.stage, type: e.type, state: e.state, payload: runEventPayloadDto(e.payload) } })),
      terminal: async () => { const row=await runState(user,runId);if(!row)throw missing();assertTestChannelReadable(row.channel);runCursor=Number(row.event_cursor);return runTerminal.has(row.state); },
    }, cursor);
    return reply.header('content-type', 'text/event-stream; charset=utf-8').header('cache-control', 'private, no-store').header('x-accel-buffering', 'no').send(body);
  });

  app.get('/api/v1/projects/:project_id/materials/:material_id/parse-job/stream', async (request, reply) => {
    const user = await deps.owner(request), params = request.params as { project_id: string; material_id: string };
    const { job } = await currentMaterialParseJob(deps.db(), user, params.project_id, params.material_id);
    const cursor = streamCursor(request);
    const state = async () => (await deps.db().query("SELECT * FROM bb_jobs WHERE id=$1 AND owner_user_id=$2 AND job_type='parse'", [job.id, user])).rows[0];
    const body = sse(request, settings, {
      snapshot: async () => materialParseJobDto(await state()),
      page: async after => (await readMaterialParseJobEvents(deps.db(), user, job.id, after, STREAM_LIMITS.pageSize)).map(e => ({ seq: e.seq, event: 'job.state_changed', data: e })),
      terminal: async () => jobTerminal.has((await state()).state),
    }, cursor);
    return reply.header('content-type', 'text/event-stream; charset=utf-8').header('cache-control', 'private, no-store').header('x-accel-buffering', 'no').send(body);
  });
}
