import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PASSWORD_WORK_CONCURRENCY, passwordWork } from './auth.js';

const settle = () => new Promise(resolve => setImmediate(resolve));

test('password work admits a bounded number of operations in arrival order and frees a slot when one fails', async () => {
  let active = 0, peak = 0;
  const started: number[] = [];
  const releases: Array<() => void> = [];
  const runs = Array.from({ length: 6 }, (_, i) => passwordWork(async () => {
    active++; peak = Math.max(peak, active); started.push(i);
    await new Promise<void>(resolve => releases[i] = resolve);
    active--;
    if (i === 0) throw new Error('verification failed');
    return i;
  }));
  const settled = Promise.allSettled(runs);
  await settle();
  assert.equal(active, PASSWORD_WORK_CONCURRENCY);
  for (let i = 0; i < runs.length; i++) { releases[i](); await settle(); }
  const results = await settled;
  assert.equal(peak, PASSWORD_WORK_CONCURRENCY);
  assert.deepEqual(started, [0, 1, 2, 3, 4, 5]);
  assert.equal(results[0].status, 'rejected');
  assert.deepEqual(results.slice(1).map(result => result.status === 'fulfilled' ? result.value : null), [1, 2, 3, 4, 5]);
  assert.equal(await passwordWork(async () => 'free'), 'free');
});
