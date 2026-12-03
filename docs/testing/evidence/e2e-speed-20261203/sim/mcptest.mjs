import {spawn} from 'node:child_process';
const [cwd,...rest]=process.argv.slice(2);
const p=spawn('/nix/store/zypldsi0cha9mv7bb66msp5rd1abag9c-nodejs-22.23.5/bin/node',['/tmp/BondBuddy/apps/worker/dist/authoring-image-tools.js',cwd,'--rotate-context'],{env:{PATH:'/var/tmp/bb-e2e/venv/bin:/usr/bin:/bin',BONDBUDDY_WORD_PYTHON:'/var/tmp/bb-e2e/venv/bin/python',BB_AUTHORING_IMAGE_BUDGET_POLICY:'rotate',BB_AUTHORING_IMAGE_OBSERVATION_FILE:'/tmp/obs-test.json',BB_AUTHORING_MODEL_MAX_REQUEST_BYTES:'2097152',TESSDATA_PREFIX:'/var/tmp/bb-e2e/tessdata'},stdio:['pipe','pipe','inherit']});
let buf='';const waits={};p.stdout.on('data',d=>{buf+=d;let i;while((i=buf.indexOf('\n'))>=0){const l=buf.slice(0,i);buf=buf.slice(i+1);const m=JSON.parse(l);waits[m.id]?.(m);}});
let id=0;const call=(method,params)=>new Promise(r=>{const n=++id;waits[n]=r;p.stdin.write(JSON.stringify({jsonrpc:'2.0',id:n,method,params})+'\n');});
await call('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'t',version:'1'}});
p.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
const m=await call('tools/call',{name:'view_image',arguments:{items:[{pdf:'materials/m0.pdf',page:6,record_ids:['p6-r1','p6-r4']},{pdf:'materials/m0.pdf',page:6,record_ids:['p6-r6','p6-r7']}]}});
console.log(JSON.stringify(m,(k,v)=>k==='data'?String(v).length+'b64':v).slice(0,1500));p.kill();process.exit(0);
