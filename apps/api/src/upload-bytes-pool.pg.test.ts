// PostgreSQL only. Blob storage is an in-memory stub whose write the test holds open.
import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {emptyUpdateDetails} from '@bondbuddy/contracts';
import {createServer} from './server.js';
import {isolatedTestDatabase} from './test-database.js';
import {digest,type PrivateBlobs} from './data.js';

const connection=await isolatedTestDatabase(undefined,'upload-bytes-pool');

test('a slow same-origin Blob write does not hold a database connection',{skip:!connection&&'BB_TEST_DATABASE_URL not set; PG16 integration not run'},async()=>{
  const pool=new Pool({connectionString:connection!,max:1}),owner='upload-pool-'+randomUUID(),files=new Map<string,Buffer>();
  let writeStarted!:()=>void,finishWrite!:()=>void;
  const started=new Promise<void>(resolve=>{writeStarted=resolve;}),released=new Promise<void>(resolve=>{finishWrite=resolve;});
  const blobs:PrivateBlobs={put:async(k,b)=>{writeStarted();await released;files.set(k,Buffer.from(b));},get:async k=>files.get(k)!,
    getIfExists:async k=>files.get(k)??null,getIfExistsBounded:async(k,max)=>{const b=files.get(k);return b&&b.length<=max?b:null;},
    exists:async k=>files.has(k),delete:async k=>{files.delete(k);}};
  const app=createServer({pool,blobs,allowedOrigin:'http://bondbuddy.test',principal:async()=>({userId:owner,csrfVerified:true})});
  const send=(method:'GET'|'POST'|'PUT',url:string,payload?:any,headers:Record<string,string>={})=>app.inject({method,url,payload,headers:{origin:'http://bondbuddy.test',...headers}});
  try{
    const created=await send('POST','/api/v1/projects',{kind:'update',name:'Synthetic pool',issuer_name:'Synthetic issuer',market:'sse',offering:'private',update_details:emptyUpdateDetails()});
    assert.equal(created.statusCode,201,created.body);
    const project=created.json().project_id,bytes=Buffer.from('Synthetic issuer information'),declared={byte_size:bytes.length,sha256:digest(bytes)};
    const session=await send('POST',`/api/v1/projects/${project}/materials/uploads`,{...declared,filename:'synthetic.txt',media_type:'text/plain',role:'audit'});
    assert.equal(session.statusCode,201,session.body);
    const upload=session.json(),put=send('PUT',upload.upload_url,bytes,{'content-type':'application/octet-stream'});
    await started;
    const listed=await Promise.race([send('GET','/api/v1/projects'),new Promise<null>(resolve=>setTimeout(()=>resolve(null),5000).unref())]);
    assert.equal(listed?.statusCode,200,'other requests must not wait for an in-flight Blob write');
    assert.equal((await pool.query('SELECT state FROM bb_uploads WHERE id=$1',[upload.upload_id])).rows[0].state,'uploading');
    finishWrite();
    const stored=await put;
    assert.equal(stored.statusCode,204,stored.body);
    assert.equal((await pool.query('SELECT state FROM bb_uploads WHERE id=$1',[upload.upload_id])).rows[0].state,'received');
    const replay=await send('PUT',upload.upload_url,bytes,{'content-type':'application/octet-stream'});
    assert.equal(replay.statusCode,204,replay.body);
    const completed=await send('POST',`/api/v1/projects/${project}/materials/uploads/${upload.upload_id}/complete`,declared);
    assert.equal(completed.statusCode,200,completed.body);
  }finally{finishWrite();await app.close();await pool.end();}
});
