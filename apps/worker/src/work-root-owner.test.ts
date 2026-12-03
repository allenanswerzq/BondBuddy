import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { acquireWorkRootOwner, workRootOwnerPath } from './work-root-owner.js';

async function withRoot(fn:(root:string)=>Promise<void>){
  const parent=await mkdtemp(join(tmpdir(),'bb-owner-'));
  try{await fn(join(parent,'file-authoring'));}finally{await rm(parent,{recursive:true,force:true});}
}
const other=(root:string,fields:Record<string,unknown>)=>writeFile(workRootOwnerPath(root),JSON.stringify({v:1,token:'other',worker_id:'worker-b',
  host:'host-b',pid:4242,heartbeat_at:new Date().toISOString(),...fields}));

test('an empty work root is owned, refreshed and released',()=>withRoot(async root=>{
  const owner=await acquireWorkRootOwner(root,{workerId:'worker-a',host:'host-a',pid:1});
  const record=JSON.parse(await readFile(workRootOwnerPath(root),'utf8'));
  assert.equal(record.token,owner.token);assert.equal(record.worker_id,'worker-a');
  assert.equal(await owner.refresh(),'owned');
  await owner.release();
  const next=await acquireWorkRootOwner(root,{workerId:'worker-b',host:'host-b',pid:2,waitMs:0});
  assert.notEqual(next.token,owner.token,'a released root is free immediately');
}));

test('a live worker on another host makes startup fail loudly instead of silently stalling claims',()=>withRoot(async root=>{
  await other(root,{});
  await assert.rejects(acquireWorkRootOwner(root,{workerId:'worker-a',host:'host-a',pid:1,waitMs:30,pollMs:10}),
    (error:Error)=>/^AUTHORING_WORK_ROOT_SHARED/.test(error.message)&&/BB_FILE_AUTHORING_WORK_ROOT/.test(error.message)&&/worker-b/.test(error.message));
}));

test('a stale owner or a dead predecessor on the same host is taken over',()=>withRoot(async root=>{
  await other(root,{heartbeat_at:new Date(Date.now()-120_000).toISOString()});
  await acquireWorkRootOwner(root,{workerId:'worker-a',host:'host-a',pid:1,waitMs:0});
  await other(root,{host:'host-a',pid:999999});
  await acquireWorkRootOwner(root,{workerId:'worker-a',host:'host-a',pid:1,waitMs:0,pidAlive:()=>false});
  await other(root,{host:'host-a',pid:1});
  await acquireWorkRootOwner(root,{workerId:'worker-a',host:'host-a',pid:1,waitMs:0,pidAlive:()=>true});
}));

test('a waiting worker starts once the previous owner stops refreshing',()=>withRoot(async root=>{
  let now=Date.now();
  await other(root,{heartbeat_at:new Date(now).toISOString()});
  const started=acquireWorkRootOwner(root,{workerId:'worker-a',host:'host-a',pid:1,staleMs:1000,waitMs:5000,pollMs:5,now:()=>now});
  now+=1500;
  const owner=await started;
  assert.equal(JSON.parse(await readFile(workRootOwnerPath(root),'utf8')).token,owner.token);
}));

test('refresh reports a second live owner so the runtime stops claiming',()=>withRoot(async root=>{
  const owner=await acquireWorkRootOwner(root,{workerId:'worker-a',host:'host-a',pid:1});
  await other(root,{});
  assert.equal(await owner.refresh(),'conflict');
  await other(root,{heartbeat_at:new Date(Date.now()-120_000).toISOString()});
  assert.equal(await owner.refresh(),'owned');
}));
