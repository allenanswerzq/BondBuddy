import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Test the trusted subprocess protocol without needing LibreOffice in every unit environment.
async function fakePython(t: import('node:test').TestContext, program: string) {
  const root = await mkdtemp(join(tmpdir(), 'bb-renderer-protocol-'));
  const executable = join(root, 'python');
  await writeFile(executable, '#!/usr/bin/env node\n' + program, { mode: 0o700 });
  t.after(() => rm(root, { recursive: true, force: true }));
  return executable;
}

function usePython(t: import('node:test').TestContext, executable: string) {
  const before = process.env.BONDBUDDY_WORD_PYTHON;
  process.env.BONDBUDDY_WORD_PYTHON = executable;
  t.after(() => {
    if (before === undefined) delete process.env.BONDBUDDY_WORD_PYTHON;
    else process.env.BONDBUDDY_WORD_PYTHON = before;
  });
}

test('host renderer accepts only a successful one-page capability report', { skip: process.platform === 'win32' }, async t => {
  const { verifyHostWordRenderer } = await import('./file-authoring-renderer.js');
  usePython(t, await fakePython(t,
    'process.stdout.write(JSON.stringify({version:"word-renderer-capability-v1",status:"ready",renderer:"LibreOffice",pages:1}))'));
  await verifyHostWordRenderer();
});

test('host renderer rejects exit-zero malformed or contradictory reports', { skip: process.platform === 'win32' }, async t => {
  const { verifyHostWordRenderer } = await import('./file-authoring-renderer.js');
  for (const result of [{}, { version: 'word-renderer-capability-v1', status: 'ready', pages: 0 },
    { version: 'word-renderer-capability-v1', status: 'not_required', reason: 'short_source' },
    { version: 'word-renderer-capability-v1', status: 'unavailable', reason: 'renderer_missing' }]) {
    await t.test(JSON.stringify(result), async sub => {
      usePython(sub, await fakePython(sub,
        'process.stdout.write(' + JSON.stringify(JSON.stringify(result)) + ')'));
      await assert.rejects(verifyHostWordRenderer(), /WORD_RENDERER_/);
    });
  }
});

test('host renderer reports a controlled infrastructure reason without arbitrary stderr', { skip: process.platform === 'win32' }, async t => {
  const { verifyHostWordRenderer } = await import('./file-authoring-renderer.js');
  usePython(t, await fakePython(t,
    'process.stderr.write("synthetic-private-diagnostic");process.stdout.write(JSON.stringify({version:"word-renderer-capability-v1",status:"unavailable",reason:"renderer_process_failed",diagnostic:{exit_code:1,stderr_category:"proc_access_denied"}}));process.exitCode=1;'));
  await assert.rejects(verifyHostWordRenderer(), error => {
    assert.match(String(error), /WORD_RENDERER_UNAVAILABLE:renderer_process_failed/);
    assert.match(String(error), /proc_access_denied:exit=1/);
    assert.doesNotMatch(String(error), /synthetic-private-diagnostic/);
    return true;
  });
});

test('host renderer preserves cancellation and does not treat an interrupted probe as ready', { skip: process.platform === 'win32' }, async t => {
  const { verifyHostWordRenderer } = await import('./file-authoring-renderer.js');
  usePython(t, await fakePython(t, 'setTimeout(()=>{},10000);'));
  const controller = new AbortController(); controller.abort();
  await assert.rejects(verifyHostWordRenderer(undefined, controller.signal), /abort/i);
});

test('a recent full probe skips only the repeated render, and any failure ends the reuse', { skip: process.platform === 'win32' }, async t => {
  const { verifyHostWordRenderer, forgetHostWordRendererProbe } = await import('./file-authoring-renderer.js');
  forgetHostWordRendererProbe();
  t.after(forgetHostWordRendererProbe);
  const root = await mkdtemp(join(tmpdir(), 'bb-renderer-reuse-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = join(root, 'calls.log');
  const healthy = await fakePython(t, `const fs=require('node:fs');const reuse=process.argv.includes('--renderer-known-ready');
    fs.appendFileSync(${JSON.stringify(calls)},(reuse?'reuse':'full')+'\\n');
    process.stdout.write(JSON.stringify({version:'word-renderer-capability-v1',status:'ready',renderer:'LibreOffice',pages:1,...(reuse?{probe:'reused'}:{})}));`);
  const broken = await fakePython(t, `process.stdout.write(JSON.stringify({version:'word-renderer-capability-v1',status:'unavailable',reason:'renderer_missing'}));process.exitCode=1;`);
  const unrequested = await fakePython(t, `process.stdout.write(JSON.stringify({version:'word-renderer-capability-v1',status:'ready',renderer:'LibreOffice',pages:1,probe:'reused'}));`);
  const history = async () => (await readFile(calls, 'utf8')).trim().split('\n');

  usePython(t, healthy);
  await verifyHostWordRenderer();
  await verifyHostWordRenderer();
  assert.deepEqual(await history(), ['full', 'reuse']);

  process.env.BONDBUDDY_WORD_PYTHON = broken;
  await assert.rejects(verifyHostWordRenderer(), /WORD_RENDERER_UNAVAILABLE:renderer_missing/);
  process.env.BONDBUDDY_WORD_PYTHON = healthy;
  await verifyHostWordRenderer();
  assert.deepEqual(await history(), ['full', 'reuse', 'full'], 'a failed probe forces the next one to render again');

  forgetHostWordRendererProbe();
  process.env.BONDBUDDY_WORD_PYTHON = unrequested;
  await assert.rejects(verifyHostWordRenderer(), /WORD_RENDERER_REPORT_INVALID/, 'reuse is never accepted unless requested');
});
