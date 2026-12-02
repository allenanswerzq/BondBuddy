import assert from 'node:assert/strict';
import {test} from 'node:test';
import {startRunLeaseHeartbeat,transientDatabaseError} from './run-lease-heartbeat.js';

const flush=async()=>{await Promise.resolve();await Promise.resolve();};

test('a blocked renewal does not accumulate calls and resumes after its acknowledgement',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let calls=0,lost=0,complete!:()=>void;
  const heartbeat=startRunLeaseHeartbeat({intervalMs:100,renew:()=>{calls++;return new Promise<void>(resolve=>{complete=resolve;});},onLost:()=>{lost++;}});
  try{
    t.mock.timers.tick(100);assert.equal(calls,1);
    t.mock.timers.tick(10000);assert.equal(calls,1);assert.equal(lost,0);
    complete();await flush();t.mock.timers.tick(99);assert.equal(calls,1);
    t.mock.timers.tick(1);assert.equal(calls,2);
  }finally{heartbeat.stop();complete();await flush();}
});

test('a rejected renewal aborts once and does not schedule another request',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let calls=0,lost=0;
  const heartbeat=startRunLeaseHeartbeat({intervalMs:100,renew:async()=>{calls++;throw Error('synthetic lost lease');},onLost:()=>{lost++;}});
  t.mock.timers.tick(100);await flush();assert.equal(lost,1);
  t.mock.timers.tick(10000);assert.equal(calls,1);heartbeat.stop();
});

test('stopping an in-flight renewal ignores its late failure and never revives the loop',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let calls=0,lost=0,reject!:()=>void;
  const heartbeat=startRunLeaseHeartbeat({intervalMs:100,renew:()=>{calls++;return new Promise<void>((_,fail)=>{reject=()=>fail(Error('late synthetic error'));});},onLost:()=>{lost++;}});
  t.mock.timers.tick(100);heartbeat.stop();reject();await flush();
  t.mock.timers.tick(10000);assert.equal(calls,1);assert.equal(lost,0);
});

test('stopping an in-flight renewal ignores its late success',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let calls=0,complete!:()=>void;
  const heartbeat=startRunLeaseHeartbeat({intervalMs:100,renew:()=>{calls++;return new Promise<void>(resolve=>{complete=resolve;});},onLost:()=>assert.fail('unexpected lease loss')});
  t.mock.timers.tick(100);heartbeat.stop();complete();await flush();
  t.mock.timers.tick(10000);assert.equal(calls,1);
});

test('the completion receipt waits for the last renewal to settle',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});let complete!:()=>void,settled=false;
 const heartbeat=startRunLeaseHeartbeat({intervalMs:10,renew:()=>new Promise<void>(r=>{complete=r;}),onLost:()=>assert.fail('unexpected loss')});
 t.mock.timers.tick(10);const stopped=heartbeat.stop().then(()=>{settled=true;});
 await flush();assert.equal(settled,false);complete();await stopped;assert.equal(settled,true);
});

const refused=()=>Object.assign(new Error('sorry, too many clients already'),{code:'53300'});

test('a refused database connection is retried and the lease keeps running',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  let calls=0,lost=0;
  const heartbeat=startRunLeaseHeartbeat({intervalMs:400,leaseMs:1000,retryMs:100,transient:transientDatabaseError,
    renew:async()=>{calls++;if(calls<=2)throw refused();},onLost:()=>{lost++;}});
  try{
    t.mock.timers.tick(400);await flush();assert.equal(calls,1);
    t.mock.timers.tick(100);await flush();assert.equal(calls,2);
    t.mock.timers.tick(100);await flush();assert.equal(calls,3,'third renewal succeeds');
    t.mock.timers.tick(400);await flush();assert.equal(calls,4,'normal interval resumes after recovery');
    assert.equal(lost,0);
  }finally{await heartbeat.stop();}
});

test('transient errors stop being retried before the confirmed lease can expire',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  let calls=0,lost=0;
  const heartbeat=startRunLeaseHeartbeat({intervalMs:400,leaseMs:1000,retryMs:100,transient:transientDatabaseError,
    renew:async()=>{calls++;throw refused();},onLost:()=>{lost++;}});
  for(let i=0;i<20&&!lost;i++){t.mock.timers.tick(i?100:400);await flush();}
  assert.equal(lost,1);
  assert.ok(Date.now()<=750,'gives up while a quarter of the lease remains');
  const before=calls;t.mock.timers.tick(10000);await flush();assert.equal(calls,before);heartbeat.stop();
});

test('a lost lease still aborts at once even when transient retries are enabled',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  let calls=0,lost=0;
  const heartbeat=startRunLeaseHeartbeat({intervalMs:400,leaseMs:1000,retryMs:100,transient:transientDatabaseError,
    renew:async()=>{calls++;throw new Error('synthetic lost lease');},onLost:()=>{lost++;}});
  t.mock.timers.tick(400);await flush();assert.equal(lost,1);
  t.mock.timers.tick(10000);await flush();assert.equal(calls,1);heartbeat.stop();
});

test('only connection, admission and lock-race errors count as transient',()=>{
  assert.equal(transientDatabaseError(refused()),true);
  assert.equal(transientDatabaseError(Object.assign(new Error('x'),{code:'ECONNREFUSED'})),true);
  assert.equal(transientDatabaseError(new Error('Connection terminated unexpectedly')),true);
  assert.equal(transientDatabaseError(Object.assign(new Error('x'),{code:'23505'})),false);
  assert.equal(transientDatabaseError(new Error('lease lost')),false);
  assert.equal(transientDatabaseError('53300'),false);
});
