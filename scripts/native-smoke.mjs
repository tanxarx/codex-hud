// Probe the public stdio process without launching Codex or making model requests.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(),'hud-smoke-'));
const stamp = new Date();
const day = join(home, 'sessions', String(stamp.getFullYear()),
  String(stamp.getMonth()+1).padStart(2,'0'), String(stamp.getDate()).padStart(2,'0'));
mkdirSync(day,{recursive:true});
const session = 'baabaaba';
const record = (type,payload) => JSON.stringify({timestamp:stamp.toISOString(),type,payload})+'\n';
writeFileSync(join(day,'rollout-smoke-'+session+'.jsonl'),
  record('session_meta',{id:session})+record('event_msg',{type:'task_started',turn_id:'t'})+
  record('response_item',{type:'message',content:'x'.repeat(400)}).repeat(650)+
  record('event_msg',{type:'token_count',info:{last_token_usage:{input_tokens:200,cached_input_tokens:160}}}));
const start = performance.now();
const child = spawn(process.execPath,[fileURLToPath(new URL('../dist/native/index.js',import.meta.url))],{
  env:{PATH:process.env.PATH,HOME:home,CODEX_HOME:home},stdio:['pipe','pipe','inherit'],
});
const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
let serial = 0;
async function rpc(method,params={}) {
  const id = ++serial;
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
  const timeout = setTimeout(()=>child.kill(),4000);
  const reply = await lines.next();
  clearTimeout(timeout);
  assert.ok(!reply.done,'no reply from HUD');
  const value=JSON.parse(reply.value);
  assert.equal(value.id,id);
  assert.ok(value.result,JSON.stringify(value.error));
  return value.result;
}

function sample(){
  const [rss,elapsed] = execFileSync('ps',['-o','rss=,time=','-p',String(child.pid)],{encoding:'utf8'}).trim().split(/\s+/);
  return {mb:Number(rss)/1024,cpu:elapsed.split(':').reduce((t,n)=>60*t+Number(n),0)};
}

try {
  await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'smoke',version:'1'}});
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const {tools}=await rpc('tools/list');
  const discovery=performance.now()-start;
  const [{resourceUri:uri}]=tools[0]._meta['openai/ui'].entrypoints;
  async function refresh(id) {
    const thread={id,model:{display_name:id},agent:{state:'ready'},workspace:{cwd:process.cwd()},
      usage:{context:{used_percentage:37}}};
    const data=await rpc('resources/read',{uri,_meta:{'com.openai/codex-statusline-state':{thread}}});
    const text=data.contents[0].text;
    assert.equal(JSON.parse(text).type,'col');
    assert.ok(text.includes(id)&&text.includes('37% used')&&Buffer.byteLength(text)<=65536);
    return text;
  }
  assert.match(await refresh(session),/80% hit/);
  const first=performance.now()-start;
  assert.doesNotMatch(await refresh('example-b'),/80% hit/);
  const before=sample(),t0=performance.now();
  for(let i=0;i<6;i++){ await sleep(1000); await refresh(session); }
  const after=sample(),cpu=(after.cpu-before.cpu)*100000/(performance.now()-t0);
  console.log('Provider discovery '+Math.round(discovery)+' ms, first render '+Math.round(first)+' ms, '+
    after.mb.toFixed(1)+' MiB RSS, '+cpu.toFixed(2)+'% provider CPU at 1 Hz');
  console.log('Synthetic populated rollout. CPU and RSS cover the provider process only, excluding Git children.');
  assert.ok(first<200 && after.mb<100 && cpu<1,'Provider target missed on this sample');
} finally {
  child.stdin.end();
  const timer=setTimeout(()=>child.kill(),1500);
  if(child.exitCode===null&&child.signalCode===null)await once(child,'exit');
  clearTimeout(timer);
  rmSync(home,{recursive:true,force:true});
}
assert.equal(child.exitCode,0);
