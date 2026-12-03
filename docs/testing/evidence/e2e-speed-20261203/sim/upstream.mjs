// Fake upstream model: HTTPS /v1/responses, scaled latency, SSE response.completed with usage.
import {createServer} from 'node:https';
import {readFileSync,appendFileSync} from 'node:fs';
const port=Number(process.env.SIM_PORT||58443), log=process.env.SIM_LOG||'/var/tmp/bb-e2e/logs/upstream.jsonl';
const TURN_MS=Number(process.env.SIM_TURN_MS||1000), PER_100K_MS=Number(process.env.SIM_PER_100K_MS||1500);
const READER_MS=Number(process.env.SIM_READER_MS||2000), COMPACT_MS=Number(process.env.SIM_COMPACT_MS||3000);
const IMAGE_TOKENS=1105;
let seq=0;
function measure(body){
  const text=body.toString('utf8');
  let imageBytes=0,images=0;
  for(const m of text.matchAll(/data:image\/[a-z]+;base64,[A-Za-z0-9+\/=]+/g)){imageBytes+=m[0].length;images++;}
  const tokens=Math.round((body.length-imageBytes)/3.5)+images*IMAGE_TOKENS;
  let kind='turn';const k=/"sim_kind":"([a-z]+)"/.exec(text);if(k)kind=k[1];
  let ctx='';const c=/"sim_ctx":"([A-Za-z0-9_-]+)"/.exec(text);if(c)ctx=c[1];
  return {bytes:body.length,imageBytes,images,tokens,kind,ctx};
}
createServer({key:readFileSync(process.env.SIM_KEY),cert:readFileSync(process.env.SIM_CERT)},(req,res)=>{
  const chunks=[];req.on('data',c=>chunks.push(c));
  req.on('end',()=>{
    const body=Buffer.concat(chunks);
    if(req.method!=='POST'||!/\/responses$/.test(req.url.split('?')[0])){res.writeHead(404);res.end();return;}
    const m=measure(body),id='resp_'+(++seq)+'_'+Date.now();
    const delay=m.kind==='reader'?READER_MS:m.kind==='compact'?COMPACT_MS:TURN_MS+Math.round(PER_100K_MS*m.tokens/100000);
    const out=m.kind==='compact'?1500:m.kind==='reader'?600:220;
    const started=Date.now();
    setTimeout(()=>{
      const usage={input_tokens:m.tokens,input_tokens_details:{cached_tokens:Math.floor(m.tokens*0.6)},output_tokens:out,output_tokens_details:{reasoning_tokens:Math.floor(out/2)},total_tokens:m.tokens+out};
      res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache','x-request-id':id});
      res.write('event: response.created\ndata: '+JSON.stringify({type:'response.created',response:{id,status:'in_progress'}})+'\n\n');
      res.write('event: response.completed\ndata: '+JSON.stringify({type:'response.completed',response:{id,status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'ok'}]}],usage}})+'\n\n');
      res.end();
      try{appendFileSync(log,JSON.stringify({t:started,ms:Date.now()-started,...m})+'\n');}catch{}
    },delay);
  });
}).listen(port,'127.0.0.1',()=>console.log('upstream on',port));
