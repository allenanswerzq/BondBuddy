// E2E driver: N users each create an update project with the real 4 files through the HTTP API,
// wait for PDF checks, lock input, quote, then all N runs are submitted at the same moment.
import {readFileSync,writeFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
const [SRC,API,OUT,N='6']=process.argv.slice(2);
const ORIGIN='http://127.0.0.1:5173',DB=process.env.DATABASE_URL,FILES='/var/tmp/bb-e2e/files-real/更新募集书功能人工测试文档';
const req=createRequire(join(SRC,'apps/api/package.json'));
const pg=req('pg');
const billing=await import(pathToFileURL(join(SRC,'apps/api/dist/billing.js')).href);
const data=await import(pathToFileURL(join(SRC,'apps/api/dist/data.js')).href);
const contracts=await import(pathToFileURL(join(SRC,'packages/contracts/dist/index.js')).href);
const pool=new pg.Pool({connectionString:DB,max:4});
const DOCX='application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const sha=b=>createHash('sha256').update(b).digest('hex');
const names=readdirSync(FILES);
const docx=names.find(n=>n.endsWith('.docx')&&n.includes('募集说明书')),pdfs=names.filter(n=>n.endsWith('.pdf')).sort();
const files=[{name:docx,role:'historical',type:DOCX},...pdfs.map(name=>({name,role:'audit',type:'application/pdf'}))].map(f=>({...f,bytes:readFileSync(join(FILES,f.name))}));
const log=(...a)=>console.log(new Date().toISOString(),...a);
await billing.publishPrices(pool,{id:'e2e-speed-'+Date.now(),prices:{...contracts.INITIAL_FIXED_PRICES},effectiveAt:'2020-01-01T00:00:00Z',actor:'e2e',reason:'e2e speed test'}).catch(e=>log('prices',e.message));

function client(){
  const jar={};
  const send=async(method,path,body,headers={})=>{
    const h={origin:ORIGIN,cookie:Object.entries(jar).map(([k,v])=>k+'='+v).join('; '),...(jar.bb_csrf?{'x-bb-csrf':jar.bb_csrf}:{}),...headers};
    let payload;
    if(Buffer.isBuffer(body)){payload=body;h['content-type']='application/octet-stream';}
    else if(body!==undefined){payload=JSON.stringify(body);h['content-type']='application/json';}
    const r=await fetch(path.startsWith('http')?path:API+path,{method,headers:h,body:payload});
    for(const c of r.headers.getSetCookie?.()??[]){const [kv]=c.split(';');const i=kv.indexOf('=');jar[kv.slice(0,i)]=kv.slice(i+1);}
    const text=await r.text();let json=null;try{json=text?JSON.parse(text):null;}catch{}
    return {status:r.status,json,text};
  };
  const ok=async(...a)=>{const r=await send(...a);if(r.status>=300)throw Error(a[0]+' '+a[1]+' -> '+r.status+' '+r.text.slice(0,400));return r.json;};
  return {send,ok};
}
async function prepare(i){
  const c=client(),username='speed'+i+'_'+Date.now().toString(36);
  const reg=await c.ok('POST','/api/v1/auth/register',{username,password:'Sp33d-test-password!',accepted_terms_version:process.env.BB_TERMS_VERSION||'2026-01'});
  const me=await c.ok('GET','/api/v1/auth/session').catch(()=>null);
  const owner=reg?.user_id??reg?.user?.id??me?.user_id??me?.user?.id;
  await data.transaction(pool,x=>billing.grantCredits(x,{owner,points:10_000_000,key:randomUUID(),source:'purchase',expiresAt:null,actor:'e2e',reason:'e2e speed test'}));
  const p=await c.ok('POST','/api/v1/projects',{creation_request_id:randomUUID(),name:'更新募集书速度测试 '+i,kind:'update',issuer_name:'杞县豫资城乡发展建设有限公司',market:'sse',offering:'private',
    update_details:{...contracts.emptyUpdateDetails(),authoring_mode:'unified_v1',reporting_cutoff:'2026-06-30',target_reporting_periods:[
      {start:'2024-01-01',end:'2024-12-31',period_kind:'annual',scope:'consolidated',status:'user_asserted',evidence_refs:[]},
      {start:'2025-01-01',end:'2025-12-31',period_kind:'annual',scope:'consolidated',status:'user_asserted',evidence_refs:[]},
      {start:'2026-01-01',end:'2026-06-30',period_kind:'interim',scope:'consolidated',status:'user_asserted',evidence_refs:[]}]}});
  const id=p.project_id,path='/api/v1/projects/'+id,mats=[];
  for(const f of files){
    const decl={byte_size:f.bytes.length,sha256:sha(f.bytes)};
    const s=await c.ok('POST',path+'/materials/uploads',{...decl,filename:f.name,role:f.role,media_type:f.type});
    const put=await c.send('PUT',s.upload_url,f.bytes);if(put.status!==204&&put.status!==201&&put.status!==200)throw Error('PUT '+put.status+' '+put.text.slice(0,200));
    const m=await c.ok('POST',path+'/materials/uploads/'+s.upload_id+'/complete',decl);
    mats.push({...m,role:f.role,type:f.type});
  }
  for(const m of mats.filter(m=>m.type==='application/pdf')){
    for(let k=0;;k++){const v=await c.ok('POST',path+'/materials/'+m.material_id+'/pdf-quality',{});
      if(v.state==='succeeded'||v.outcome||v.pdf_quality?.status||k>600)break;await sleep(2000);}
  }
  const hist=mats.find(m=>m.role==='historical');
  let project=await c.ok('GET',path);
  const source={material_id:hist.material_id,material_version:1,sha256:hist.sha256,issuer_name:null,relation:'same_issuer',market:'sse',offering:'private',reporting_periods:[
    {start:'2021-01-01',end:'2021-12-31',period_kind:'annual',scope:'consolidated',status:'user_asserted',evidence_refs:[]},
    {start:'2022-01-01',end:'2022-12-31',period_kind:'annual',scope:'consolidated',status:'user_asserted',evidence_refs:[]},
    {start:'2023-01-01',end:'2023-06-30',period_kind:'interim',scope:'consolidated',status:'user_asserted',evidence_refs:[]}],status:'user_asserted'};
  project=await c.ok('PATCH',path,{update_details:{...project.update_details,source_prospectuses:[source]}},{'if-match':String(project.draft_revision)});
  const versions=await c.ok('GET',path+'/prospectus-versions');
  let input;
  for(let k=0;;k++){
    const r=await c.send('POST',path+'/input-revisions',{draft_revision:project.draft_revision,prospectus_selection_revision:versions.selection_revision,
      material_versions:mats.map(m=>({material_id:m.material_id,material_version:1})),requirement_message_ids:[]});
    if(r.status<300){input=r.json;break;}
    if(k>300)throw Error('input lock '+r.status+' '+r.text.slice(0,300));
    if(k%15===0)log('job',i,'input lock waiting',r.status,r.text.slice(0,160));
    await sleep(2000);
  }
  const quote=await c.ok('POST',path+'/credit-quote',{input_revision:input.input_revision,input_hash:input.input_hash});
  log('job',i,'ready',id);
  return {i,c,id,owner,input,quote};
}
const n=Number(N);
const ready=await Promise.all(Array.from({length:n},(_,i)=>prepare(i+1)));
const submitted_at=new Date().toISOString();
const runs=await Promise.all(ready.map(async j=>{
  const r=await j.c.ok('POST','/api/v1/runs/execute',{execution_request_id:randomUUID(),project_id:j.id,input_revision:j.input.input_revision,input_hash:j.input.input_hash,
    task_kind:'update',input_manifest_ref:j.input.input_hash,storage_origin:'cloud',workspace_id:j.id,quote_id:j.quote.quote.quote_id});
  return {job:j.i,project_id:j.id,run_id:r.run_id,owner:j.owner};
}));
log('submitted',runs.length);
writeFileSync(OUT,JSON.stringify({submitted_at,runs},null,2));
const t0=Date.now();
for(;;){
  const q=await pool.query('SELECT id,state FROM bb_runs WHERE id=ANY($1)',[runs.map(r=>r.run_id)]);
  const states=q.rows.map(r=>r.state);
  if(states.every(s=>['succeeded','failed','cancelled','delivered','completed'].includes(s))){log('all terminal',JSON.stringify(states));break;}
  if((Date.now()-t0)%60000<5000)log('states',JSON.stringify(states));
  await sleep(5000);
}
await pool.end();
