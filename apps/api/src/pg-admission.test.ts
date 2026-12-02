import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import {AdmissionPool,connectionRefusedForCapacity} from './pg-admission.js';

/** Stands in for pg.Client: the first `refusals` connections fail with the given code. */
function fakeClient(state:{attempts:number;refusals:number;code:string}){
  return class extends EventEmitter{
    _queryable=true;
    connect(cb:(err?:Error)=>void){
      state.attempts++;
      const refused=state.attempts<=state.refusals;
      setImmediate(()=>cb(refused?Object.assign(new Error('sorry, too many clients already'),{code:state.code}):undefined));
    }
    query(_text:unknown,_values:unknown,cb:(err:Error|undefined,res:unknown)=>void){setImmediate(()=>cb(undefined,{rows:[{ok:1}]}));}
    end(cb?:()=>void){setImmediate(()=>{this.emit('end');cb?.();});}
    isConnected(){return true;}
  };
}

test('a query waits through refused connections instead of failing',async()=>{
  const state={attempts:0,refusals:2,code:'53300'};
  const pool=new AdmissionPool({Client:fakeClient(state) as never,max:2});
  try{
    const result=await pool.query('SELECT 1');
    assert.deepEqual(result.rows,[{ok:1}]);
    assert.equal(state.attempts,3);
  }finally{await pool.end();}
});

test('a checked-out client survives refused connections and releases normally',async()=>{
  const state={attempts:0,refusals:1,code:'57P03'};
  const pool=new AdmissionPool({Client:fakeClient(state) as never,max:1});
  try{
    const client=await pool.connect();client.release();
    assert.equal(state.attempts,2);
    assert.equal(pool.idleCount,1,'the admitted session returns to the pool');
    await new Promise<void>((resolve,reject)=>pool.connect((err,c,done)=>{if(err)return reject(err);assert.ok(c);done();resolve();}));
    assert.equal(state.attempts,2,'the pooled session is reused');
  }finally{await pool.end();}
});

test('the wait is bounded and other errors fail at once',async()=>{
  const refused={attempts:0,refusals:Infinity,code:'53300'};
  const bounded=new AdmissionPool({Client:fakeClient(refused) as never,admissionWaitMs:300});
  const started=Date.now();
  await assert.rejects(bounded.query('SELECT 1'),(error:unknown)=>connectionRefusedForCapacity(error));
  assert.ok(Date.now()-started<1000);assert.ok(refused.attempts>1);
  await bounded.end();
  const denied={attempts:0,refusals:Infinity,code:'28P01'};
  const failing=new AdmissionPool({Client:fakeClient(denied) as never});
  await assert.rejects(failing.query('SELECT 1'),/too many clients/);
  assert.equal(denied.attempts,1,'an authentication failure is not retried');
  await failing.end();
});
