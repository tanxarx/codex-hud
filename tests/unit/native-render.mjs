import test from 'node:test';
import assert from 'node:assert/strict';
import { identity, render } from '../../dist/native/render.js';
import { defaultSettings } from '../../dist/native/settings.js';

const now = 1800000000000;
const state = {
  app: { cli_version: '0.177.4' },
  thread: {
    id: 'session-1', workspace: { cwd: '/project/foo' }, agent: { state: 'working' },
    model: { display_name: 'GPT', reasoning_level: 'high', service_tier: 'priority' },
    usage: {
      context: { used_percentage: 93, used_tokens: 93000, context_window_size: 100000 },
      total: { total_input_tokens: 2000, cache_read_input_tokens: 1500, output_tokens: 140 },
    },
  },
  account: {rate_limits: [
    {limit_id:'other',primary_limit:{used_percent:0,window_minutes:300}},
    {limit_id:'codex',
      secondary_limit:{used_percent:16,window_minutes:10080},
      primary_limit:{used_percent:96,window_minutes:300,resets_at:now/1000+7200}},
  ]},
};
const data = {
  link:{name:'codex-a1b2c3d4',peers:2}, git:{branch:'main',ahead:1,behind:0,changed:4},
  startedAt:now-120000, lastResponseAt:now-720000, cacheHitPercent:92, compactCount:1,
  agents:['worker-a','worker-b'], tools:['exec_command'], plan:{done:3,total:5,current:'Test the UI'},
  diagnostics:{ramUsedGB:10,ramTotalGB:32,skills:41,configs:2,mcp:4},
};
const flatten = tree => tree.children.map(row=>row.children.map(part=>part.children.join('')).join(''));
const view = (settings={},extras=data,snapshot=state) => render(snapshot,extras,{...defaultSettings,...settings},now);

test('expanded layout follows activity and separates consumption, remaining limits and estimates',()=>{
  const tree=view(), rows=flatten(tree);
  assert.equal(rows.length,8);
  assert.match(rows[0],/GPT.*high.*Fast.*codex-a1b2c3d4.*2 peers/);
  assert.match(rows[1],/foo.*main.*↑1.*4 changed.*2m/);
  assert.match(rows[2],/93% used.*93k \/ 100k/);
  assert.match(rows[3],/5h.*4% left.*2h.*7d.*84% left/);
  assert.equal(tree.children[2].children[0].props.color,'red');
  assert.equal(tree.children[3].children[0].props.color,'red');
  assert.match(rows[4],/92% hit.*est. expiry 18m.*1 compaction/);
  assert.match(rows[5],/exec_command/);
  assert.match(rows[6],/worker-a.*worker-b/);
  assert.match(rows[7],/3\/5.*Test the UI/);
  assert.equal(flatten(view({activity:false})).length,5);
  assert.equal(flatten(view({layout:'normal'})).length,5);
  assert.equal(flatten(view({layout:'compact'})).length,3);
  assert.match(flatten(view({layout:'detailed'})).join(' '),/2k in.*4 MCP.*41 skills.*RAM.*0.177.4.*session-1/);
  assert.doesNotMatch(JSON.stringify(view({color:false})),/color/);
});

test('absent or malformed inputs degrade without guessed metrics, stale names or controls',()=>{
  assert.deepEqual(identity({thread:{id:'../x',workspace:{cwd:'relative'}}}),{id:'',cwd:''});
  assert.match(flatten(view({}, {}, null)).join(' '),/Agent-link N\/A.*Context N\/A/);
  const output = flatten(view({}, { link:null })).join(' ');
  assert.match(output,/offline.*75% hit/);
  assert.doesNotMatch(output,/expiry|codex-a1b2c3d4/);
  const hostile = {link:{name:'\u001b\r\n'+'a'.repeat(65536), peers:0},lastResponseAt:now-1800001,cacheHitPercent:88};
  const safe = JSON.stringify(view({},hostile));
  assert.doesNotMatch(safe,/\\u001b|\\r|\\n|expiry/);
  assert.ok(Buffer.byteLength(safe)<65536);
  const empty = structuredClone(state);
  empty.account.rate_limits = [{limit_id:'another',primary_limit:{window_minutes:300,used_percent:5}}];
  empty.thread.usage = {};
  assert.doesNotMatch(flatten(view({}, {}, empty)).join(' '),/%|NaN|undefined/);
});

test('native footer uses at most three clamped lines including identity and limits during activity', () => {
  for (const layout of ['auto','normal','compact','detailed']) {
    const tree=render(state,data,{...defaultSettings,layout},now,true);
    const rows=flatten(tree);
    assert.equal(rows.length,3);
    assert.ok(tree.children.every(r=>r.props.maxLines===1));
    assert.match(rows[0],/codex-a1b2c3d4/);
    assert.match(rows.join(' '),/93% used.*4% left.*84% left/);
    if (layout==='auto') assert.match(rows[2],/exec_command.*worker-a.*3\/5/);
    if (layout==='normal') assert.match(rows[2],/main.*92% hit.*18m/);
  }
});
