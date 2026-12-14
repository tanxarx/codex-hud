import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collectExtras, withDeadline } from '../../dist/native/extras.js';

const a = '0196e162-1019-7443-9054-5320a1b2c3d4';
const b = '0196e162-1100-7443-9054-5320a1b2c3d4'; // same suffix, same cwd
const line = (payload, type = 'event_msg', timestamp = '2026-01-01T03:04:05Z') =>
  JSON.stringify({ type, timestamp, payload }) + '\n';
const meta = id => line({ id }, 'session_meta');
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'nh-'));
  const vars = { CODEX_HOME: dir, CODEX_SESSIONS_PATH: join(dir, 'sessions'), HOME: dir,
    AGENT_LINK_SOCKET: join(dir, 'a') };
  const previous = { ...process.env };
  Object.assign(process.env, vars);
  t.after(() => {
    for (const key in vars) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const now = new Date(parseInt(a.slice(0, 13).replace('-', ''), 16));
  const day = join(vars.CODEX_SESSIONS_PATH, String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
  mkdirSync(day, { recursive: true });
  return { dir, file: id => join(day, 'rollout-2025-05-17T03-04-05-' + id + '.jsonl'),
    read: (id = a, detailed = false) => collectExtras(id, dir, detailed) };
}

test('agent-link reads endpoints only, exact harness/id, excluding left sessions, self and service', async t => {
  const { read } = fixture(t);
  const self = { harness: 'codex', joined: true, native: a, name: 'renamed' };
  let result = [self, { ...self, native: b, name: 'other' }, { ...self, harness: 'claude' },
    { ...self, harness: 'service' }, { ...self, joined: false }];
  const server = createServer(socket => {
    socket.once('data', data => {
      assert.deepEqual(JSON.parse(data), { method: 'endpoints' });
      if (result) socket.end(JSON.stringify({ result }) + '\n');
    });
  });
  await new Promise(resolve => server.listen(process.env.AGENT_LINK_SOCKET, resolve));
  t.after(() => server.close());
  const [first, second] = await Promise.all([read(), read(b)]);
  assert.deepEqual(first.link, { name: 'renamed', peers: 2 });
  assert.deepEqual(second.link, { name: 'other', peers: 2 });
  result = [self, self];
  assert.equal((await read()).link, undefined);
  result = [];
  assert.equal((await read()).link, null);
  result = null;
  assert.equal((await read()).link, undefined);
});

test('incremental display data never crosses threads, partial lines wait, duplicate usage keeps timestamp', async t => {
  const { read, file } = fixture(t);
  const usage = { type: 'token_count', info: { last_token_usage: { input_tokens: 200, cached_input_tokens: 160 } } };
  const agent = { type: 'SubAgentActivity', agent_path: '/root/tester', kind: 'started', agent_thread_id: 'c' };
  const plan = [{ step: 'A', status: 'completed' }, { step: 'B', status: 'in_progress' }];
  const end = line({ type: 'custom_tool_call_output', call_id: '42' }, 'response_item');
  writeFileSync(file(a), meta(a) + 'broken\n' + line(usage) + line({ type: 'context_compacted' }) +
    line({ type: 'item_completed', item: agent },'event_msg',new Date().toISOString()) + line({ type: 'plan_update', plan }) +
    line({ type: 'custom_tool_call', name: 'exec', call_id: '42' }, 'response_item') + end.trim());
  writeFileSync(file(b), meta(b));
  const [one, two, alsoOne] = await Promise.all([read(), read(b), read()]);
  assert.deepEqual(one, alsoOne);
  assert.equal(one.cacheHitPercent, 80);
  assert.equal(one.compactCount, 1);
  assert.deepEqual(one.plan, { done: 1, total: 2, current: 'B' });
  assert.deepEqual(one.tools, ['exec']);
  assert.deepEqual(one.agents, ['tester']);
  assert.deepEqual(two.tools, []);
  assert.equal(two.cacheHitPercent, undefined);
  appendFileSync(file(a), '\n' + line(usage, 'event_msg', '2026-01-01T04:05:06Z') +
    line({ ...agent, type: 'sub_agent_activity', kind: 'completed' }));
  const updated = await read();
  assert.equal(updated.lastResponseAt, one.lastResponseAt);
  assert.equal(updated.compactCount, 1);
  assert.deepEqual(updated.tools, []);
  assert.deepEqual(updated.agents, []);
  writeFileSync(file(a), meta(b) + line(usage));
  assert.equal((await read()).cacheHitPercent, undefined);
  assert.equal((await read()).cacheHitPercent, undefined);
});

test('in-place replacement with a larger foreign thread cannot attach its events', async t => {
  const { read, file } = fixture(t);
  writeFileSync(file(a), meta(a));
  assert.equal((await read()).compactCount, 0);
  writeFileSync(file(a), meta(b) + line({ type: 'context_compacted' }));
  assert.equal((await read()).compactCount, undefined);
});

test('oversized records do not block subsequent activity and stale calls expire across turns', async t => {
  const { read, file } = fixture(t);
  writeFileSync(file(a), meta(a) + line({ data: 'x'.repeat(1200000) }) +
    line({ type: 'function_call', name: 'read', call_id: '42' }, 'response_item'));
  assert.equal((await read()).tools, undefined);
  assert.equal((await read()).tools, undefined);
  assert.deepEqual((await read()).tools, ['read']);
  appendFileSync(file(a), line({ type: 'turn_aborted' }));
  assert.deepEqual((await read()).tools, []);
});

test('bounded Git status avoids external filters and hooks, diagnostic counts only on request', async t => {
  const { dir, read } = fixture(t);
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: dir,
    env: { HOME: dir, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '-q', '-b', 'test');
  writeFileSync(join(dir, '.gitattributes'), '*.txt filter=evil\n');
  writeFileSync(join(dir, 'a.txt'), 'initial');
  git('add', 'a.txt');
  git('config', 'filter.evil.clean', 'touch marker && cat');
  git('config', 'core.fsmonitor', 'touch marker');
  writeFileSync(join(dir, 'a.txt'), 'different contents');
  writeFileSync(join(dir, 'config.toml'), '[mcp_servers.a]\ncommand="test"\n[mcp_servers.b]\nenabled=false\n');
  mkdirSync(join(dir, 'skills/demo'), { recursive: true });
  writeFileSync(join(dir, 'skills/demo/SKILL.md'), 'test');
  const normal = await read();
  assert.equal(normal.diagnostics, undefined);
  assert.equal(normal.git.branch, 'test');
  assert.ok(normal.git.changed >= 2);
  assert.equal(existsSync(join(dir, 'marker')), false);
  const { diagnostics } = await read(a, true);
  assert.equal(diagnostics.mcp, 1);
  assert.equal(diagnostics.skills, 1);
  assert.equal(diagnostics.configs, 1);
  assert.ok(diagnostics.ramTotalGB > 0);
});

test('fork honors source boundary and foreign IDs, child completion and abort, stale starts', async t=>{
  const {read,file}=fixture(t);
  const child='0196e162-1019-7443-9054-5320a1b2c3d5';
  const stamp=new Date().toISOString();
  const start=turn_id=>line({type:'task_started',turn_id});
  const agent=(key,name,at=stamp)=>line({type:'sub_agent_activity',agent_thread_id:key,agent_path:name,kind:'started'},'event_msg',at);
  const copied=start('source')+agent('old','copied')+line({type:'plan_update',plan:[{step:'inherited'}]})+
    line({type:'token_count',info:{last_token_usage:{input_tokens:25,cached_input_tokens:5}}});
  writeFileSync(file(a),line({id:a,forked_from_id:b},'session_meta')+copied);
  writeFileSync(file(b),meta(b)+copied);
  assert.deepEqual((await read()).agents,[]);
  appendFileSync(file(a),start('local')+agent(child,'mine')+agent('stale','gone','2001-01-01T00:00:00Z')+
    line({type:'item_completed',thread_id:b,item:{type:'SubAgentActivity',agent_thread_id:'z',agent_path:'other',kind:'started'}},'event_msg',stamp));
  writeFileSync(file(child),line({id:child,parent_thread_id:a},'session_meta')+start('child'));
  const data=await read();
  assert.deepEqual(data.agents,['mine']);
  assert.equal(data.plan,undefined);
  assert.equal(data.cacheHitPercent,undefined);
  appendFileSync(file(child),line({type:'task_complete',turn_id:'child'}));
  assert.deepEqual((await read()).agents,[]);
  appendFileSync(file(a),agent(child,'mine'));
  appendFileSync(file(child),start('second')+line({type:'turn_aborted',turn_id:'second'}));
  assert.deepEqual((await read()).agents,[]);
});

test('MCP begin/end and oversized outputs expire pending calls',async t=>{
  const {file,read}=fixture(t);
  const begin=line({type:'mcp_tool_call_begin',call_id:'1',invocation:{tool:'lookup'}});
  const end=line({type:'mcp_tool_call_end',call_id:'1'});
  const call=line({type:'function_call',name:'read',call_id:'1'},'response_item');
  writeFileSync(file(a),meta(a)+begin);
  assert.deepEqual((await read()).tools,['lookup']);
  appendFileSync(file(a),end+call+end);
  assert.deepEqual((await read()).tools,[]);
  appendFileSync(file(a),call);
  assert.deepEqual((await read()).tools,['read']);
  appendFileSync(file(a),line({type:'function_call_output',call_id:'1',output:'a'.repeat(1100000)},'response_item')+begin.replace('"1"','"2"'));
  await read();
  assert.deepEqual((await read()).tools,['lookup']);
});

test('independent deadlines preserve completed collector results',async()=>{
  const fast=Promise.resolve({name:'connected',peers:1});
  const slow=new Promise(()=>{});
  assert.deepEqual(await Promise.all([withDeadline(fast,5),withDeadline(slow,5)]),
    [{name:'connected',peers:1},undefined]);
});

test('a displayed spawned thread skips its parent history and foreign activity',async t=>{
  const {file,read}=fixture(t);
  const start=turn_id=>line({type:'task_started',turn_id});
  const copied=start('old')+line({type:'plan_update',plan:[{step:'parent'}]})+
    line({type:'sub_agent_activity',agent_path:'parent',agent_thread_id:'c',kind:'started'},'event_msg',new Date().toISOString());
  writeFileSync(file(a),meta(a)+copied);
  writeFileSync(file(b),line({id:b,source:{subagent:{thread_spawn:{parent_thread_id:a}}}},'session_meta')+copied+
    start('new')+line({type:'function_call',call_id:'x',name:'own'},'response_item'));
  const child=await read(b);
  assert.deepEqual(child.agents,[]);
  assert.deepEqual(child.tools,['own']);
  assert.equal(child.plan,undefined);
});

test('child turns correlate by ID and child-only follow-ups restore visibility',async t=>{
  const {file,read}=fixture(t);
  const now=new Date().toISOString();
  const event=payload=>line(payload,'event_msg',now);
  const start=turn_id=>event({type:'task_started',turn_id});
  const agent=(key,stamp)=>line({type:'sub_agent_activity',kind:'started',agent_thread_id:key,agent_path:key===b?'live':'stale'},'event_msg',stamp);
  writeFileSync(file(a),meta(a)+Array.from({length:32},(_,i)=>agent('a'+i,'2000-01-01T00:00:00Z')).join('')+
    agent(b,now)+event({type:'plan_update',plan:[{step:'work',status:'in_progress'}]}));
  writeFileSync(file(b),line({id:b,parent_thread_id:a},'session_meta')+start('first')+
    event({type:'task_complete',turn_id:'unrelated'})+event({type:'turn_aborted',turn_id:'unrelated'}));
  assert.deepEqual((await read()).agents,['live']);
  appendFileSync(file(a),line({type:'function_call_output',call_id:'x',output:'x'.repeat(1100000)},'response_item'));
  await read();
  const visible=await read();
  assert.deepEqual(visible.agents,['live']);
  assert.equal(visible.plan.current,'work');
  appendFileSync(file(b),event({type:'turn_aborted',turn_id:null}));
  assert.deepEqual((await read()).agents,[]);
  appendFileSync(file(b),start('second'));
  assert.deepEqual((await read()).agents,['live']);
  appendFileSync(file(b),event({type:'task_complete',turn_id:'second'})+
    line({type:'message',text:'x'.repeat(1100000)},'response_item')+start('third'));
  await read(); await read();
  assert.deepEqual((await read()).agents,['live']);
});

test('oversized source output preserves fork boundaries and permits local activity',async t=>{
  const {file,read}=fixture(t);
  const start=turn_id=>line({type:'task_started',turn_id});
  const first=start('parent')+line({type:'plan_update',plan:[{step:'foreign'}]});
  const big=line({type:'function_call_output',call_id:'large',output:'x'.repeat(2200000)},'response_item');
  writeFileSync(file(a),meta(a)+first+big.slice(0,-1)+start('copied-second'));
  writeFileSync(file(b),line({id:b,forked_from_id:a},'session_meta')+first+start('copied-second')+
    line({type:'context_compacted'})+start('child')+line({type:'function_call',call_id:'own',name:'local'},'response_item'));
  for(let i=0;i<5;i++) {
    const uncertain=await read(b);
    assert.equal(uncertain.tools,undefined);
    assert.equal(uncertain.compactCount,undefined);
  }
  writeFileSync(file(a),meta(a)+first+big+start('copied-second'));
  for(let i=0;i<5;i++) await read(b);
  const x=await read(b);
  assert.deepEqual(x.tools,['local']);
  assert.equal(x.compactCount,0);
  assert.equal(x.plan,undefined);
});

test('unverifiable source over 4 MiB stays gated and can recover',async t=>{
  const {file,read}=fixture(t);
  const start=turn_id=>line({type:'task_started',turn_id});
  const output=line({type:'function_call_output',output:'x'.repeat(4300000)},'response_item');
  writeFileSync(file(a),meta(a)+output+start('parent'));
  writeFileSync(file(b),line({id:b,forked_from_id:a},'session_meta')+start('parent')+
    line({type:'context_compacted'})+start('new')+line({type:'function_call',name:'mine',call_id:'z'},'response_item'));
  for(let i=0;i<4;i++) assert.equal((await read(b)).tools,undefined);
  writeFileSync(file(a),meta(a)+start('parent'));
  for(let i=0;i<3;i++) await read(b);
  const repaired=await read(b);
  assert.deepEqual(repaired.tools,['mine']);
  assert.equal(repaired.compactCount,0);
});

for (const damage of ['broken JSON', 'partial write', 'missing ID']) {
  test('source ' + damage + ' keeps copied activity hidden and recovers on repair',async t=>{
    const {file,read}=fixture(t);
    const start=turn_id=>line({type:'task_started',turn_id});
    const source=start('parent');
    const damaged=damage==='broken JSON' ? '{damaged}\n' :
      damage==='partial write' ? source.slice(0,-4) : start(undefined);
    writeFileSync(file(a),meta(a)+damaged);
    writeFileSync(file(b),line({id:b,parent_thread_id:a},'session_meta')+source+
      line({type:'plan_update',plan:[{step:'copied'}]})+
      line({type:'sub_agent_activity',agent_thread_id:'c',agent_path:'copied',kind:'started'},
        'event_msg',new Date().toISOString())+start('local')+
      line({type:'function_call',call_id:'own',name:'mine'},'response_item'));
    for (let i=0;i<2;i++) {
      const before=await read(b);
      assert.equal(before.plan,undefined);
      assert.equal(before.agents,undefined);
      assert.equal(before.tools,undefined);
    }
    if (damage==='partial write') appendFileSync(file(a),source.slice(-4));
    else writeFileSync(file(a),meta(a)+source);
    const after=await read(b);
    assert.deepEqual(after.agents,[]);
    assert.equal(after.plan,undefined);
    assert.deepEqual(after.tools,['mine']);
  });
}
