#!/nix/store/zypldsi0cha9mv7bb66msp5rd1abag9c-nodejs-22.23.5/bin/node
// Simulated Codex CLI for timing tests. The model is fake (scripted actions, latency from the fake upstream);
// every tool is real: pdf_pages.py, bb_images MCP server, fixed_edit, workspace files, gateway, recovery.
import {spawn} from 'node:child_process';
import {readFileSync,writeFileSync,existsSync,renameSync,appendFileSync} from 'node:fs';
import {join,resolve,basename} from 'node:path';
import {randomUUID} from 'node:crypto';
import https from 'node:https'; import http from 'node:http';
import {createInterface} from 'node:readline';

const argv=process.argv.slice(2);
const LOG='/var/tmp/bb-e2e/logs/cli.jsonl';
const PY='/var/tmp/bb-e2e/venv/bin/python';
const log=o=>{try{appendFileSync(LOG,JSON.stringify({t:Date.now(),pid:process.pid,...o})+'\n');}catch{}};
if(argv.includes('--version')){console.log('codex-cli 0.169.0');process.exit(0);}
if(argv.includes('sandbox')){writeFileSync('scratch/permission-result','ok');console.log('BB_FILE_PERMISSIONS_OK');process.exit(0);}

const set={};let cwd=process.cwd();const images=[];
for(let i=0;i<argv.length;i++){const a=argv[i];
  if(a==='-c'){const s=argv[++i];const j=s.indexOf('=');set[s.slice(0,j)]=s.slice(j+1);}
  else if(a==='--cd')cwd=argv[++i];else if(a==='--image')images.push(argv[++i]);
  else if(['--enable','--disable','--output-schema','--sandbox'].includes(a))i++;}
const sv=k=>{if(set[k]===undefined)return undefined;try{return JSON.parse(set[k]);}catch{return set[k];}};
const table=s=>{const o={};for(const m of (s||'').matchAll(/([A-Za-z_][A-Za-z0-9_]*)=("(?:[^"\\]|\\.)*")/g))o[m[1]]=JSON.parse(m[2]);return o;};
const provider=sv('model_provider'),base=sv('model_providers.'+provider+'.base_url'),model=sv('model');
const envKey=sv('model_providers.'+provider+'.env_key');
const emit=ev=>new Promise(r=>process.stdout.write(JSON.stringify(ev)+'\n',r));
let child=null;
const die=()=>{try{child?.kill('SIGKILL');}catch{}process.exit(143);};
process.on('SIGTERM',die);process.on('SIGINT',die);
let prompt='';for await(const c of process.stdin)prompt+=c;
const totals={input_tokens:0,cached_input_tokens:0,output_tokens:0,reasoning_output_tokens:0};
function post(body){
  const url=new URL(String(base).replace(/\/+$/,'')+'/responses');const mod=url.protocol==='https:'?https:http;
  const data=Buffer.from(JSON.stringify(body));
  return new Promise((res,rej)=>{
    const req=mod.request(url,{method:'POST',headers:{'content-type':'application/json','content-length':data.length,
      authorization:'Bearer '+(process.env[envKey]||'sim'),accept:'text/event-stream'}},r=>{
      const c=[];r.on('data',d=>c.push(d));r.on('end',()=>{
        const t=Buffer.concat(c).toString();
        if(r.statusCode!==200){rej(Object.assign(new Error('unexpected status '+r.statusCode),{status:r.statusCode}));return;}
        let usage=null;for(const line of t.split('\n'))if(line.startsWith('data: ')){try{const ev=JSON.parse(line.slice(6));if(ev.type==='response.completed')usage=ev.response.usage;}catch{}}
        if(usage){totals.input_tokens+=usage.input_tokens;totals.cached_input_tokens+=usage.input_tokens_details?.cached_tokens??0;
          totals.output_tokens+=usage.output_tokens;totals.reasoning_output_tokens+=usage.output_tokens_details?.reasoning_tokens??0;}
        res({usage,bytes:data.length});});});
    req.on('error',rej);req.end(data);});
}
async function fail(error){
  await emit({type:'error',message:JSON.stringify({status:error.status??0,error:{message:String(error.message)}})});
  await emit({type:'turn.failed',error:{message:String(error.message)}});
  log({ev:'fail',status:error.status??0,msg:String(error.message)});
  process.exit(1);
}
const SYSTEM='You are a coding agent running in a terminal. Follow the developer and user instructions, use the tools provided, keep the user informed with short progress messages, and verify your work before finishing. '.repeat(70);
await emit({type:'thread.started',thread_id:randomUUID()});
await emit({type:'turn.started'});

// One-shot image reader (BB_AUTHORING_IMAGE_MODE=subagent): images in, text out.
if(images.length&&!set['mcp_servers.bb_images.command']){
  const content=[{type:'input_text',text:prompt},...images.map(f=>({type:'input_image',image_url:'data:image/jpeg;base64,'+readFileSync(f).toString('base64')}))];
  try{await post({model,instructions:SYSTEM.slice(0,4000),input:[{type:'message',role:'user',content}],stream:true,metadata:{sim_kind:'reader'}});}catch(e){await fail(e);}
  const text=images.map((f,i)=>'image-'+(i+1)+': 项目 | 期末余额 | 上年年末余额\n[模拟转写] 货币资金 | 1,234,567.89 | 1,111,111.11\n应收账款 | 2,345,678.90 | 2,222,222.22').join('\n')+'\n回答：已按图片逐项转写，未推算。';
  await emit({type:'item.completed',item:{id:'item_0',type:'agent_message',text}});
  await emit({type:'turn.completed',usage:totals});
  log({ev:'reader',images:images.length});
  process.exit(0);
}

// ---------- file authoring context ----------
const recovery=prompt.includes('本次为执行中断后的已授权续跑');
const compactLimit=Number(sv('model_auto_compact_token_limit')??128000);
const toolLimitBytes=Number(sv('tool_output_token_limit')??10000)*4;
const shellSet=table(set['shell_environment_policy.set']);
const imgCmd=sv('mcp_servers.bb_images.command'),imgArgs=sv('mcp_servers.bb_images.args'),imgEnv=table(set['mcp_servers.bb_images.env']);
const repo=resolve(imgArgs[0],'../../../..');
const shellEnv={PATH:'/var/tmp/bb-e2e/venv/bin:/usr/bin:/bin',HOME:join(cwd,'scratch'),TMPDIR:join(cwd,'scratch'),PYTHONPATH:join(repo,'python'),
  PYTHONDONTWRITEBYTECODE:'1',LANG:'C.UTF-8',TESSDATA_PREFIX:'/var/tmp/bb-e2e/tessdata',OMP_THREAD_LIMIT:'1',
  ...(shellSet.BB_PDF_PAGES_MAX_REPLY_BYTES?{BB_PDF_PAGES_MAX_REPLY_BYTES:shellSet.BB_PDF_PAGES_MAX_REPLY_BYTES}:{})};
const ctxId=randomUUID().slice(0,8);
const stats={ctx:ctxId,cwd:basename(resolve(cwd,'..')),recovery,turns:0,shell:0,view:0,view_items:0,compactions:0,max_request:0,max_images_in_request:0,reader:false,newApi:false,pdfReply:shellSet.BB_PDF_PAGES_MAX_REPLY_BYTES??'default',toolLimitBytes};
log({ev:'start',...stats});

// MCP client for the real bb_images server
child=spawn(imgCmd,imgArgs,{cwd,env:{PATH:'/usr/bin:/bin',HOME:join(cwd,'scratch'),...imgEnv},stdio:['pipe','pipe','ignore']});
const pending=new Map();let rpc=0;
createInterface({input:child.stdout}).on('line',line=>{try{const m=JSON.parse(line);pending.get(m.id)?.(m);pending.delete(m.id);}catch{}});
const call=(method,params)=>new Promise(r=>{const id=++rpc;pending.set(id,r);child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});
await call('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'codex-sim',version:'1'}});
const listed=(await call('tools/list',{})).result.tools;
const defText=JSON.stringify(listed);
stats.newApi=defText.includes('"record_ids"');stats.reader=defText.includes('"question"');
const toolDefs=[{type:'function',name:'shell',description:'Runs a shell command and returns its output. '.repeat(25),
  parameters:{type:'object',properties:{command:{type:'array',items:{type:'string'}},workdir:{type:'string'},timeout_ms:{type:'number'}},required:['command']}},
  ...listed.map(t=>({type:'function',name:'mcp__bb_images__'+t.name,description:t.description,parameters:t.inputSchema}))];

let history=[{type:'message',role:'developer',content:[{type:'input_text',text:String(sv('developer_instructions')??'')}]},
  {type:'message',role:'user',content:[{type:'input_text',text:prompt}]}];
let lastTotal=0,itemN=0,reread=0;
const filler=n=>'已核对的材料要点、页码、期间与单位记录；'.repeat(Math.ceil(n/60)).slice(0,Math.ceil(n/3));
async function request(kind){
  const body={model,instructions:SYSTEM,input:kind==='compact'?[...history,{type:'message',role:'user',content:[{type:'input_text',text:String(sv('compact_prompt')??'summarize')}]}]:history,
    tools:toolDefs,stream:true,metadata:{sim_kind:kind,sim_ctx:ctxId}};
  let r;try{r=await post(body);}catch(e){await fail(e);}
  stats.max_request=Math.max(stats.max_request,r.bytes);
  return r;
}
async function modelTurn(){
  if(lastTotal>=compactLimit){
    await request('compact');stats.compactions++;
    history=[history[0],history[1],{type:'message',role:'user',content:[{type:'input_text',text:'Context checkpoint summary: '+filler(6000)}]}];
    lastTotal=0;reread=2;log({ev:'compact',ctx:ctxId});
  }
  const r=await request('turn');stats.turns++;
  const imgs=JSON.stringify(history).match(/data:image\//g)?.length??0;stats.max_images_in_request=Math.max(stats.max_images_in_request,imgs);
  lastTotal=(r.usage?.input_tokens??0)+(r.usage?.output_tokens??0);
  history.push({type:'message',role:'assistant',content:[{type:'output_text',text:filler(300)}]});
}
const cut=s=>{const b=Buffer.from(s);if(b.length<=toolLimitBytes)return s;const h=Math.floor(toolLimitBytes/2);
  return b.subarray(0,h).toString()+'\n…'+(b.length-toolLimitBytes)+' bytes truncated…\n'+b.subarray(b.length-h).toString();};
function runShell(cmd){return new Promise(res=>{const p=spawn('bash',['-c',cmd],{cwd,env:shellEnv,stdio:['ignore','pipe','pipe']});
  const o=[];p.stdout.on('data',d=>o.push(d));p.stderr.on('data',d=>o.push(d));p.on('close',code=>res({out:Buffer.concat(o).toString(),code}));});}
async function reReads(){while(reread>0){reread--;await shell(reread?'tail -c 6000 scratch/工作记录.md 2>/dev/null':'cat scratch/sim-progress.json',true);}}
async function shell(cmd,inner=false){
  if(!inner)await reReads();
  await modelTurn();stats.shell++;
  const id='item_'+(++itemN);
  await emit({type:'item.started',item:{id,type:'command_execution',command:cmd,aggregated_output:'',exit_code:null,status:'in_progress'}});
  const {out,code}=await runShell(cmd);
  await emit({type:'item.completed',item:{id,type:'command_execution',command:cmd,aggregated_output:out.slice(-8000),exit_code:code,status:code===0?'completed':'failed'}});
  history.push({type:'function_call',name:'shell',call_id:id,arguments:JSON.stringify({command:['bash','-lc',cmd]})},
    {type:'function_call_output',call_id:id,output:cut(out)});
  return {out,code,truncated:Buffer.byteLength(out)>toolLimitBytes};
}
async function view(args){
  await reReads();
  await modelTurn();stats.view++;stats.view_items+=args.items?.length??1;
  const id='item_'+(++itemN);
  await emit({type:'item.started',item:{id,type:'mcp_tool_call',server:'bb_images',tool:'view_image',arguments:args,status:'in_progress'}});
  const m=await call('tools/call',{name:'view_image',arguments:args});
  const content=m.result?.content??[];
  await emit({type:'item.completed',item:{id,type:'mcp_tool_call',server:'bb_images',tool:'view_image',arguments:args,result:{content},status:m.result?.isError?'failed':'completed'}});
  const text=content.filter(p=>p.type==='text').map(p=>p.text).join('\n');
  if(m.result?.isError||m.error)log({ev:'view_error',ctx:ctxId,args,text:(text||JSON.stringify(m.error??'')).slice(0,400)});
  if(text.startsWith('BB_AUTHORING_IMAGE_BUDGET_EXCEEDED')){log({ev:'budget_exceeded',...stats});await new Promise(()=>{setInterval(()=>{},1000);});}
  history.push({type:'function_call',name:'mcp__bb_images__view_image',call_id:id,arguments:JSON.stringify(args)},
    {type:'function_call_output',call_id:id,output:content.map(p=>p.type==='image'?{type:'input_image',image_url:'data:'+p.mimeType+';base64,'+p.data}:{type:'input_text',text:cut(p.text??'')})});
  return {text,isError:!!m.result?.isError};
}
const say=t=>emit({type:'item.completed',item:{id:'item_'+(++itemN),type:'agent_message',text:t}});

// ---------- durable scripted plan (restored with scratch/ after a context rotation) ----------
const PF=join(cwd,'scratch','sim-progress.json');
let P=existsSync(PF)?JSON.parse(readFileSync(PF,'utf8')):{contexts:0,done:{},pages:{},cands:null,edit:0,ops:0};
P.contexts++;
const save=()=>{writeFileSync(PF+'.tmp',JSON.stringify(P));renameSync(PF+'.tmp',PF);};
save();
const input=JSON.parse(readFileSync(join(cwd,'input.json'),'utf8'));
const pdfs=input.materials.filter(m=>/\.pdf$/.test(m.path));
const pick=re=>pdfs.find(m=>re.test(m.filename))?.path;
const plan=[[pick(/2024/),[4,5,6,7,8,9],true],[pick(/2025/),[4,5,6,7,8,9],true],[pick(/2026/),[2,3,4,5,6,7],false]].filter(p=>p[0]);
const FE=PY+' -B -m bondbuddy_file_authoring.fixed_edit';
const OPS='--input input.json --operations output/operations.json';
const note=t=>"cat >> scratch/工作记录.md <<'EOF'\n"+t+'\n'+filler(900)+"\nEOF";
async function unit(key,fn){if(P.done[key])return;await fn();P.done[key]=true;save();}

// bootstrap: every context re-reads the trusted inputs; a resumed context also reloads saved work
await say('BB_PROGRESS:read_materials | 正在阅读任务输入、编写说明和原始材料目录');
for(const c of ['sed -n 1,160p input.json','sed -n 1,140p task.md','sed -n 140,400p task.md',...(existsSync(join(cwd,'fixed-edit.md'))?['sed -n 1,160p fixed-edit.md']:[]),
  FE+' inspect '+OPS+' --offset 0 --limit 40',...plan.map(p=>'python pdf_pages.py '+p[0]+' outline')])await shell(c);
if(P.contexts>1)for(const c of ['tail -c 6000 scratch/工作记录.md','cat scratch/sim-progress.json',FE+' inspect '+OPS+' --offset 0 --limit 20'])await shell(c);

// read the source prospectus structure
for(let k=1;k<=6;k++)await unit('docx'+k,async()=>{
  const r=await shell(FE+' inspect '+OPS+' --offset '+(40*k)+' --limit 40');
  if(r.truncated){await shell(FE+' inspect '+OPS+' --offset '+(40*k)+' --limit 20');await shell(FE+' inspect '+OPS+' --offset '+(40*k+20)+' --limit 20');}
});

// audit reports: read pages, keep notes, check financial digits against the page image
for(const [pdf,pages,withImages] of plan)for(const page of pages)await unit(pdf+'#'+page,async()=>{
  const key=pdf+'#'+page;const S=P.pages[key]??={offset:0,records:[],done:false,regions:0};
  await say('BB_PROGRESS:read_materials | 正在阅读'+basename(pdf)+'第'+page+'页');
  while(!S.done){
    const r=await shell('python pdf_pages.py '+pdf+' read --page '+page+' --offset '+S.offset+' --limit 40');
    let j=null;try{j=JSON.parse(r.out);}catch{}
    if(!j||j.error){log({ev:'pdf_error',ctx:ctxId,pdf,page,out:r.out.slice(0,300)});S.done=true;break;}
    for(const rec of j.records??[])if(/\d[\d,]*\.\d{2}/.test(rec.text??''))S.records.push(rec.record_id);
    if(j.next_offset==null)S.done=true;else S.offset=j.next_offset;
    save();
  }
  await shell(note('第'+page+'页 '+pdf+' 已读，记录 '+S.records.length+' 个数字项'));
  if(!withImages||S.records.length<2)return;
  const regions=[S.records.slice(0,2),S.records.slice(2,4)].filter(r=>r.length===2);
  if(stats.newApi){
    if(S.regions<regions.length){
      const items=regions.map(ids=>({pdf,page,record_ids:ids}));
      await view(stats.reader?{items,question:'逐行读取所选区域的科目名称、期末与期初金额、单位，看不清的字符写[?]'}:{items});
      S.regions=regions.length;save();
      await shell(note('第'+page+'页图片核对完成：'+regions.map(r=>r.join('/')).join('; ')));
    }
  }else{
    for(let i=S.regions;i<regions.length;i++){
      // old task.md: save page evidence before every image call; the crop is a separate shell step
      const c=await shell(note('看图前保存：第'+page+'页区域'+(i+1))+'\npython pdf_pages.py '+pdf+' crop --page '+page+regions[i].map(id=>' --record-id '+id).join(''));
      let j=null;try{j=JSON.parse(c.out.trim().split('\n').pop());}catch{}
      if(j?.crop_sha256)await view({path:'scratch/pdf-crops/current.png',expected_sha256:j.crop_sha256});
      S.regions=i+1;save();
    }
  }
});

// edits through the fixed editor
await unit('cands',async()=>{
  await say('BB_PROGRESS:write_document | 正在定位需要更新的财务数据位置');
  const found=[];
  for(const word of ['万元','亿元']){
    const r=await shell(FE+' inspect '+OPS+' --find '+word+' --limit 40');
    let j=null;try{j=JSON.parse(r.out);}catch{}
    for(const n of j?.nodes??[]){
      const text=String(n.text??'');const nums=[...text.matchAll(/(?<![\d.,])\d{1,3}(?:,\d{3})*\.\d{2}(?![\d])/g)].map(m=>m[0]);
      const num=nums.find(x=>text.split(x).length===2);
      if(num&&['paragraph','cell'].includes(n.kind)&&!found.some(f=>f.node_id===n.node_id))found.push({node_id:n.node_id,kind:n.kind,num});
    }
  }
  P.cands=found.slice(0,16);save();
});
for(let i=P.edit;i<(P.cands?.length??0);i++){
  const c=P.cands[i];
  await shell(FE+' inspect '+OPS+' --node '+c.node_id);
  const n=Number(c.num.replace(/,/g,''))+1.11;
  const rep=n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
  const op={id:'sim_e'+i+'_'+ctxId,kind:c.kind==='cell'?'replace_cell_text':'replace_text',node_id:c.node_id,find:c.num,replace:rep,reason:'根据本期审计报告更新金额。'};
  const r=await shell("cat > scratch/operation.json <<'EOF'\n"+JSON.stringify(op)+"\nEOF\n"+FE+' apply '+OPS+' --operation-file scratch/operation.json');
  if(r.code===0)P.ops++;
  P.edit=i+1;save();
}
await unit('final',async()=>{
  await say('BB_PROGRESS:check_document | 正在检查已保存的修改和交付说明');
  await shell(FE+' inspect '+OPS+' --offset 0 --limit 10');
  await shell("cat > output/delivery.md <<'EOF'\n# 交付说明（模拟模型）\n已更新 "+P.ops+" 处财务数据。\nEOF");
});
await say('BB_PROGRESS:prepare_download | 已保存操作日志和交付说明');
log({ev:'done',...stats,ops:P.ops,contexts:P.contexts});
await say('已完成本次募集书更新的模拟编写：保存 '+P.ops+' 处修改，交付说明见 output/delivery.md。');
await emit({type:'turn.completed',usage:totals});
try{child.kill('SIGTERM');}catch{}
process.exit(0);
