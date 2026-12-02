import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RUN_EVENT_READ_GAP_MS, RUN_POLL_MS, RUN_STREAM_FALLBACK_POLL_MS, runPollDelay, streamTriggeredReads } from './run-poll.js';

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test('run pages keep the 2s poll unless the progress stream is open', () => {
  const global = globalThis as { EventSource?: unknown };
  const prior = global.EventSource;
  global.EventSource = class { static CONNECTING = 0; static OPEN = 1; static CLOSED = 2; };
  try {
    assert.equal(runPollDelay(undefined), RUN_POLL_MS);
    assert.equal(runPollDelay({ readyState: 0 } as EventSource), RUN_POLL_MS);
    assert.equal(runPollDelay({ readyState: 2 } as EventSource), RUN_POLL_MS);
    assert.equal(runPollDelay({ readyState: 1 } as EventSource), RUN_STREAM_FALLBACK_POLL_MS);
  } finally { global.EventSource = prior; }
  assert.equal(runPollDelay({ readyState: 1 } as EventSource), RUN_POLL_MS, 'no EventSource support means plain polling');
});

test('a burst of stream events causes one read now and one trailing read', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let reads = 0;
  const trigger = streamTriggeredReads(async () => { reads++; }, () => true);
  for (let i = 0; i < 10; i++) { trigger(); await flush(); t.mock.timers.tick(50); }
  assert.equal(reads, 1, 'the first event reads immediately; later ones wait for the gap');
  t.mock.timers.tick(RUN_EVENT_READ_GAP_MS); await flush();
  assert.equal(reads, 2, 'the last event in the burst is still read');
  t.mock.timers.tick(RUN_EVENT_READ_GAP_MS * 5); await flush();
  assert.equal(reads, 2, 'no reads without new events');
});

test('an event that arrives during a read is never dropped', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const pending: (() => void)[] = [];
  let reads = 0;
  const trigger = streamTriggeredReads(() => { reads++; return new Promise<void>(resolve => pending.push(resolve)); }, () => true);
  trigger();
  assert.equal(reads, 1);
  t.mock.timers.tick(RUN_EVENT_READ_GAP_MS * 2);
  trigger(); trigger();
  assert.equal(reads, 1, 'one read in flight at a time');
  pending.shift()!(); await flush(); await flush();
  assert.equal(reads, 2, 'the event seen during the read starts another read once it finishes');
});

test('closed pages stop reading', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let live = true, reads = 0;
  const trigger = streamTriggeredReads(async () => { reads++; }, () => live);
  trigger(); await flush(); trigger();
  live = false;
  t.mock.timers.tick(RUN_EVENT_READ_GAP_MS); await flush();
  assert.equal(reads, 1);
});
