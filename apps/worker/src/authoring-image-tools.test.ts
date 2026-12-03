import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink, link, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { callAuthoringImageTool, authoringImageToolDefinitions, authoringImageToolDefinitionsFor, createAuthoringImageBudget,
  AUTHORING_IMAGE_HISTORY_MAX_BYTES, AUTHORING_IMAGE_MAX_BYTES, AUTHORING_IMAGE_MAX_BATCH, AUTHORING_IMAGE_SKIPPED_SIGNAL, createMeasuredImageBudget,
  imageBudgetFromEnv, type ImageRequestObservation, type PdfCropRunner, type PdfItem } from './authoring-image-tools.js';
import { AUTHORING_IMAGE_BUDGET_SIGNAL } from './authoring-image-tools.js';

const fakePreview={mime_type:'image/jpeg' as const,data:'/9j/',byte_size:2,source_width:200,source_height:100,
  region:[0,0,200,100] as [number,number,number,number],preview_width:200,preview_height:100,scaled:false,jpeg_quality:95,note:'synthetic'};
async function fixture(fn:(root:string)=>Promise<void>){const root=await mkdtemp(join(tmpdir(),'bb-image-tool-'));
  try{for(const dir of ['materials','scratch','output'])await mkdir(join(root,dir));await fn(root);}
  finally{await rm(root,{recursive:true,force:true});}}

test('a replaced PDF crop cannot be shown with a previous record digest',()=>fixture(async root=>{
  const path='scratch/pdf-crops/current.png',bytes=Buffer.from('synthetic cell 1'),digest=createHash('sha256').update(bytes).digest('hex');
  await mkdir(join(root,'scratch/pdf-crops'));await writeFile(join(root,path),bytes);
  const budget=createAuthoringImageBudget(),render=async()=>fakePreview;
  const first=await callAuthoringImageTool(root,'view_image',{path,expected_sha256:digest},render,budget);
  assert.equal(first.content[1].type,'image');const remaining=budget.remaining();
  await writeFile(join(root,path),'synthetic cell 2');
  const forbidden=async()=>{throw Error('wrong crop reached renderer');};
  await assert.rejects(callAuthoringImageTool(root,'view_image',{path,expected_sha256:digest},forbidden,budget),/IMAGE_SOURCE_CHANGED/);
  await assert.rejects(callAuthoringImageTool(root,'view_image',{path},forbidden,budget),/IMAGE_SOURCE_HASH_REQUIRED/);
  assert.equal(budget.remaining(),remaining);
}));

test('bounded image tool exposes one read-only method and passes bytes/crop without changing the source',()=>fixture(async root=>{
  const bytes=Buffer.from('synthetic image bytes');await writeFile(join(root,'scratch','a.png'),bytes);
  let calls=0;
  const result=await callAuthoringImageTool(root,'view_image',{path:'scratch/a.png',crop:[10,20,30,40]},async(input,crop)=>{
    calls++;assert.deepEqual(input,bytes);assert.deepEqual(crop,[10,20,30,40]);return fakePreview;});
  assert.equal(calls,1);assert.deepEqual(authoringImageToolDefinitions.map(t=>t.name),['view_image']);
  assert.equal(authoringImageToolDefinitions[0].annotations.readOnlyHint,true);
  const metadata=JSON.parse((result.content[0] as {text:string}).text);
  assert.equal(metadata.source_sha256,createHash('sha256').update(bytes).digest('hex'));
  assert.equal(result.content[1].type,'image');
}));

test('paths outside the three directories, traversal, absolute paths and unexpected arguments never reach renderer',()=>fixture(async root=>{
  const render=async()=>{throw Error('renderer must not run');};
  for(const path of ['/tmp/a.png','C:/a.png','scratch/../secret.png','scratch//a.png','scratch/./a.png','scratch\\a.png',
    'scratch/a.png:stream','input.json','knowledge/a.png','scratch/a.pdf','scratch/\0a.png'])
    await assert.rejects(callAuthoringImageTool(root,'view_image',{path},render),/IMAGE_PATH_INVALID/);
  await assert.rejects(callAuthoringImageTool(root,'view_image',{path:'scratch/a.png',extra:true},render),/IMAGE_PATH_INVALID/);
  await assert.rejects(callAuthoringImageTool(root,'unknown',{path:'scratch/a.png'},render),/IMAGE_TOOL_UNSUPPORTED/);
  for(const crop of [[0,0,0,1],[0,0,1.5,2],[-1,0,3,4],[0,0,2,3,4]])
    await assert.rejects(callAuthoringImageTool(root,'view_image',{path:'scratch/a.png',crop},render),/IMAGE_CROP_INVALID/);
}));

test('directory links, hardlinks, nonregular files and oversized files are rejected before rendering',()=>fixture(async root=>{
  const outside=await mkdtemp(join(tmpdir(),'bb-image-outside-'));const render=async()=>{throw Error('renderer must not run');};
  try {
    await writeFile(join(outside,'secret.png'),'secret');
    await symlink(outside,join(root,'scratch','link'),process.platform==='win32'?'junction':'dir');
    await assert.rejects(callAuthoringImageTool(root,'view_image',{path:'scratch/link/secret.png'},render),/IMAGE_PATH_INVALID/);
    await link(join(outside,'secret.png'),join(root,'output','hard.png'));
    await assert.rejects(callAuthoringImageTool(root,'view_image',{path:'output/hard.png'},render),/IMAGE_INPUT_TOO_LARGE/);
    await mkdir(join(root,'scratch','directory.png'));
    await assert.rejects(callAuthoringImageTool(root,'view_image',{path:'scratch/directory.png'},render),/IMAGE_INPUT_TOO_LARGE/);
    await writeFile(join(root,'scratch','large.png'),'x');await truncate(join(root,'scratch','large.png'),32*1024*1024+1);
    await assert.rejects(callAuthoringImageTool(root,'view_image',{path:'scratch/large.png'},render),/IMAGE_INPUT_TOO_LARGE/);
  }finally{await rm(outside,{recursive:true,force:true});}
}));

test('cumulative image history counts emitted base64 and emits a precise text-only host continuation signal',()=>fixture(async root=>{
  await writeFile(join(root,'scratch','a.png'),'synthetic source');
  const budget=createAuthoringImageBudget(),data=Buffer.alloc(AUTHORING_IMAGE_MAX_BYTES,7).toString('base64');
  let renders=0,emittedBytes=0;
  const render=async()=>{renders++;return {...fakePreview,data,byte_size:AUTHORING_IMAGE_MAX_BYTES};};
  for(let n=0;n<3;n++){
    const result=await callAuthoringImageTool(root,'view_image',{path:'scratch/a.png',crop:[n,0,10,10]},render,budget);
    const images=result.content.filter(item=>item.type==='image') as {type:string;data:string;mimeType:string}[];
    if(n<2){
      assert.equal(images.length,1);
      emittedBytes+=Buffer.byteLength(`data:${images[0].mimeType};base64,${images[0].data}`,'utf8');
    }else{
      assert.equal(images.length,0);
      assert.equal('isError' in result&&result.isError,false,'the host control signal remains a normal MCP result, not a flattened tool error');
      assert.ok((result.content[0] as {text:string}).text.startsWith(AUTHORING_IMAGE_BUDGET_SIGNAL+'.'));
      assert.match((result.content[0] as {text:string}).text,/pdf_pages/);
      assert.match((result.content[0] as {text:string}).text,/fresh context within the recovery limits/);
      assert.match((result.content[0] as {text:string}).text,/uncertain financial digits/);
    }
  }
  assert.ok(emittedBytes<=AUTHORING_IMAGE_HISTORY_MAX_BYTES);
  assert.equal(budget.remaining(),AUTHORING_IMAGE_HISTORY_MAX_BYTES-emittedBytes);
  const later=await callAuthoringImageTool(root,'view_image',{path:'scratch/a.png'},async()=>{renders++;return fakePreview;},budget);
  assert.ok(later.content.every(item=>item.type==='text'));
  assert.equal(renders,3,'a budget-exhausted context does not decode more images or emit smaller retries');
}));

test('image budget accepts its exact boundary, latches excess and rendering failures do not spend it',()=>fixture(async root=>{
  const budget=createAuthoringImageBudget();
  assert.equal(budget.consume(AUTHORING_IMAGE_HISTORY_MAX_BYTES-1),true);
  assert.equal(budget.consume(1),true);
  assert.equal(budget.remaining(),0);
  assert.equal(budget.consume(1),false);
  assert.equal(budget.exhausted(),true);
  await writeFile(join(root,'scratch','a.png'),'synthetic source');
  const fresh=createAuthoringImageBudget();
  await assert.rejects(callAuthoringImageTool(root,'view_image',{path:'scratch/a.png'},async()=>{throw Error('IMAGE_DECODE_FAILED');},fresh),/IMAGE_DECODE_FAILED/);
  assert.equal(fresh.remaining(),AUTHORING_IMAGE_HISTORY_MAX_BYTES);
  assert.equal(fresh.exhausted(),false);
}));

test('nonrecoverable file routes can read four bounded images without the low rotation threshold or a continuation promise',()=>fixture(async root=>{
  await writeFile(join(root,'scratch','a.png'),'synthetic source');
  const budget=createAuthoringImageBudget(false),data=Buffer.alloc(AUTHORING_IMAGE_MAX_BYTES,7).toString('base64');
  let emitted=0;
  for(let n=0;n<4;n++){
    const result=await callAuthoringImageTool(root,'view_image',{path:'scratch/a.png',crop:[n,0,10,10]},
      async()=>({...fakePreview,data,byte_size:AUTHORING_IMAGE_MAX_BYTES}),budget);
    assert.equal(result.content.filter(item=>item.type==='image').length,1);
    const metadata=JSON.parse((result.content[0] as {text:string}).text);
    assert.equal(metadata.byte_size,AUTHORING_IMAGE_MAX_BYTES);
    assert.equal(metadata.image_history_remaining_bytes,null,'no fake cumulative budget is exposed');
    assert.equal((result.content[0] as {text:string}).text.includes(AUTHORING_IMAGE_BUDGET_SIGNAL),false);
    emitted+=Buffer.byteLength(`data:image/jpeg;base64,${data}`);
  }
  assert.ok(emitted>AUTHORING_IMAGE_HISTORY_MAX_BYTES);
  assert.equal(budget.exhausted(),false);
  assert.equal(budget.remaining(),null);
  assert.match(authoringImageToolDefinitionsFor(false)[0].description,/does not support automatic context rotation/);
  assert.doesNotMatch(authoringImageToolDefinitionsFor(false)[0].description,/exhaustion asks the host/);
  assert.match(authoringImageToolDefinitionsFor(true)[0].description,/exhaustion asks the host/);
}));


// ---- measured budget, batches and PDF record crops

test('measured image budget follows the real request: compaction frees space, pending images still count',()=>{
  let observed:ImageRequestObservation|null={seq:1,started_at_ms:1000,request_bytes:200_000,image_bytes:0};
  let clock=2000;
  const budget=createMeasuredImageBudget({observe:()=>observed,requestMaxBytes:2*1024*1024,imageMaxBytes:400_000,now:()=>clock});
  assert.equal(budget.mode!(),'measured');
  assert.equal(budget.capacity!(),400_000);
  assert.equal(budget.consume(150_000),true,'first image fits');
  assert.equal(budget.consume(150_000),true,'second image fits while still pending');
  assert.equal(budget.consume(150_000),false,'pending images count before the next request is observed');
  assert.equal(budget.exhausted(),true,'rotate policy latches');
  const fresh=createMeasuredImageBudget({observe:()=>observed,requestMaxBytes:2*1024*1024,imageMaxBytes:400_000,now:()=>clock});
  assert.equal(fresh.consume(300_000),true);
  // The next request carries the image; later compaction drops it from history.
  clock=3000;observed={seq:2,started_at_ms:2500,request_bytes:500_000,image_bytes:300_000};
  assert.equal(fresh.remaining(),100_000);
  observed={seq:3,started_at_ms:2600,request_bytes:220_000,image_bytes:0};
  assert.equal(fresh.remaining(),400_000,'images removed by compaction no longer use the budget');
  assert.equal(fresh.consume(350_000),true);
});

test('measured image budget also keeps the whole request under its HTTP share',()=>{
  const observed={seq:1,started_at_ms:0,request_bytes:1_500_000,image_bytes:0};
  const budget=createMeasuredImageBudget({observe:()=>observed,requestMaxBytes:2*1024*1024,imageMaxBytes:1024*1024,now:()=>10});
  assert.equal(budget.remaining(),Math.floor(2*1024*1024*0.75)-1_500_000);
  assert.equal(budget.consume(100_000),false);
});

test('without a request observation the measured budget keeps the cumulative guard',()=>{
  const budget=createMeasuredImageBudget({observe:()=>null,requestMaxBytes:2*1024*1024});
  assert.equal(budget.mode!(),'legacy');
  assert.equal(budget.consume(AUTHORING_IMAGE_HISTORY_MAX_BYTES),true);
  assert.equal(budget.consume(1),false);
});

test('skip policy returns a text notice without the rotation signal and does not latch',()=>fixture(async root=>{
  await writeFile(join(root,'scratch','a.png'),'synthetic source');
  let observed={seq:1,started_at_ms:0,request_bytes:10,image_bytes:0};
  const budget=createMeasuredImageBudget({observe:()=>observed,requestMaxBytes:2*1024*1024,imageMaxBytes:100,policy:'skip',now:()=>5});
  const big={...fakePreview,data:Buffer.alloc(40,1).toString('base64'),byte_size:40};
  const first=await callAuthoringImageTool(root,'view_image',{path:'scratch/a.png'},async()=>big,budget);
  assert.equal(first.content.filter(item=>item.type==='image').length,1);
  const skipped=await callAuthoringImageTool(root,'view_image',{path:'scratch/a.png'},async()=>big,budget);
  const text=(skipped.content[0] as {text:string}).text;
  assert.ok(text.startsWith(AUTHORING_IMAGE_SKIPPED_SIGNAL+'.'));
  assert.equal(text.includes(AUTHORING_IMAGE_BUDGET_SIGNAL),false,'skip never asks the host to rotate');
  assert.equal(budget.exhausted(),false);
  observed={seq:2,started_at_ms:10,request_bytes:10,image_bytes:0};
  const later=await callAuthoringImageTool(root,'view_image',{path:'scratch/a.png'},async()=>big,budget);
  assert.equal(later.content.filter(item=>item.type==='image').length,1,'after compaction the context can view images again');
}));

test('one call can return a batch of up to four regions and spends the budget once',()=>fixture(async root=>{
  await writeFile(join(root,'scratch','a.png'),'synthetic source');
  const budget=createAuthoringImageBudget();let renders=0;
  const items=[0,1,2,3].map(n=>({path:'scratch/a.png',crop:[n,0,10,10]}));
  const result=await callAuthoringImageTool(root,'view_image',{items},async(_b,crop)=>{renders++;return {...fakePreview,region:crop!};},budget);
  assert.equal(renders,4);
  assert.equal(result.content.filter(item=>item.type==='image').length,4);
  const meta=JSON.parse((result.content[0] as {text:string}).text);
  assert.deepEqual(meta.images.map((m:{region:number[]})=>m.region[0]),[0,1,2,3]);
  assert.equal(budget.remaining(),AUTHORING_IMAGE_HISTORY_MAX_BYTES-4*Buffer.byteLength('data:image/jpeg;base64,/9j/'));
  const render=async()=>{throw Error('renderer must not run');};
  await assert.rejects(callAuthoringImageTool(root,'view_image',{items:[...items,items[0]]},render),/IMAGE_BATCH_INVALID/);
  await assert.rejects(callAuthoringImageTool(root,'view_image',{items:[]},render),/IMAGE_BATCH_INVALID/);
  await assert.rejects(callAuthoringImageTool(root,'view_image',{items,path:'scratch/a.png'},render),/IMAGE_BATCH_INVALID/);
  assert.equal(authoringImageToolDefinitions[0].inputSchema.properties.items.maxItems,AUTHORING_IMAGE_MAX_BATCH);
}));

test('a batch that could not fit even a fresh context fails instead of rotating forever',()=>fixture(async root=>{
  await writeFile(join(root,'scratch','a.png'),'synthetic source');
  const budget=createMeasuredImageBudget({observe:()=>({seq:1,started_at_ms:0,request_bytes:0,image_bytes:0}),requestMaxBytes:2*1024*1024,imageMaxBytes:100});
  const big={...fakePreview,data:Buffer.alloc(90,1).toString('base64'),byte_size:90};
  await assert.rejects(callAuthoringImageTool(root,'view_image',{items:[{path:'scratch/a.png'},{path:'scratch/a.png'}]},async()=>big,budget),/IMAGE_BATCH_TOO_LARGE_USE_FEWER_CROPS/);
  assert.equal(budget.exhausted(),false);
}));

test('PDF record items crop through the host helper and are checked against its digest',()=>fixture(async root=>{
  await writeFile(join(root,'materials','m1.pdf'),'%PDF synthetic');
  await mkdir(join(root,'scratch','pdf-crops'));
  const crop=join(root,'scratch','pdf-crops','current.png');
  const calls:PdfItem[]=[];
  const pdfCrop:PdfCropRunner=async(_root,item)=>{
    calls.push(item);const bytes=Buffer.from('cells '+item.recordIds.join(','));await writeFile(crop,bytes);
    return {path:'scratch/pdf-crops/current.png',crop_sha256:createHash('sha256').update(bytes).digest('hex'),page:item.page,record_ids:item.recordIds,bbox:[1,2,3,4]};
  };
  const result=await callAuthoringImageTool(root,'view_image',{items:[{pdf:'materials/m1.pdf',page:5,record_ids:['p5-r17','p5-r19']},
    {pdf:'materials/m1.pdf',page:5,record_ids:['p5-r2'],clip:[0,0,10,10]}]},async()=>fakePreview,createAuthoringImageBudget(),pdfCrop);
  assert.deepEqual(calls.map(c=>c.recordIds),[['p5-r17','p5-r19'],['p5-r2']]);
  assert.deepEqual(calls[1]!.clip,[0,0,10,10]);
  const meta=JSON.parse((result.content[0] as {text:string}).text);
  assert.deepEqual(meta.images.map((m:{record_ids:string[]})=>m.record_ids),[['p5-r17','p5-r19'],['p5-r2']]);
  assert.equal(meta.images[0].pdf,'materials/m1.pdf');
  const tampered:PdfCropRunner=async(r,item)=>{const v=await pdfCrop(r,item);await writeFile(crop,'other pixels');return v;};
  await assert.rejects(callAuthoringImageTool(root,'view_image',{pdf:'materials/m1.pdf',page:5,record_ids:['p5-r1']},async()=>fakePreview,createAuthoringImageBudget(),tampered),/IMAGE_SOURCE_CHANGED/);
  const never:PdfCropRunner=async()=>{throw Error('crop must not run');};
  for(const args of [{pdf:'scratch/m1.pdf',page:5,record_ids:['p5-r1']},{pdf:'materials/../m1.pdf',page:5,record_ids:['p5-r1']},
    {pdf:'materials/m1.pdf',page:5,record_ids:['p6-r1']},{pdf:'materials/m1.pdf',page:0,record_ids:['p0-r1']},
    {pdf:'materials/m1.pdf',page:5,record_ids:[]},{pdf:'materials/m1.pdf',page:5,record_ids:['p5-r1'],path:'scratch/a.png'},
    {pdf:'materials/m1.pdf',page:5,record_ids:['p5-r1'],clip:[5,5,5,9]},{path:'scratch/a.png',page:5}])
    await assert.rejects(callAuthoringImageTool(root,'view_image',args,async()=>fakePreview,createAuthoringImageBudget(),never),/IMAGE_PDF_REQUEST_INVALID/);
}));

test('the image server reads its measured budget from the adapter env',()=>{
  const saved={...process.env};
  try{
    process.env.BB_AUTHORING_IMAGE_OBSERVATION_FILE='/nonexistent/observation.json';
    process.env.BB_AUTHORING_MODEL_MAX_REQUEST_BYTES=String(2*1024*1024);
    process.env.BB_AUTHORING_IMAGE_BUDGET_POLICY='skip';
    const budget=imageBudgetFromEnv(true);
    assert.equal(budget.policy,'skip');
    assert.equal(budget.mode!(),'legacy','a missing observation keeps the cumulative guard');
    assert.equal(imageBudgetFromEnv(false).remaining(),null,'non-rotating routes keep no cumulative limit');
    process.env.BB_AUTHORING_IMAGE_BUDGET_POLICY='drop';
    assert.throws(()=>imageBudgetFromEnv(true),/IMAGE_BUDGET_CONFIG_INVALID/);
  }finally{for(const k of Object.keys(process.env))if(!(k in saved))delete process.env[k];Object.assign(process.env,saved);}
});
