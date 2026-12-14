import test from 'node:test';
import assert from 'node:assert/strict';
import { respond, uri } from '../../dist/native/server.js';
const call = (method, params, render) => respond(JSON.stringify({jsonrpc:'2.0',id:0,method,params}),render);

test('native footer discovery, notifications and errors', async () => {
  assert.equal((await call('initialize')).result.protocolVersion, '2025-06-18');
  const [tool] = (await call('tools/list')).result.tools;
  assert.equal(tool._meta['openai/ui'].entrypoints[0].resourceUri, uri);
  assert.equal((await call('resources/list')).result.resources[0].uri, uri);
  assert.equal(await respond('{"jsonrpc":"2.0","method":"notifications/initialized"}'), undefined);
  assert.equal((await respond('{')).error.code, -32700);
  assert.equal((await call('wat')).error.code, -32601);
  assert.equal((await call('resources/read',{ uri:'file:///tmp' })).error.code, -32602);
});

test('overlapping reads keep their own displayed thread, errors hide sensitive details', async () => {
  const read = (id, fn) => call('resources/read', {uri,_meta:{'com.openai/codex-statusline-state':{thread:{id}}}},fn);
  const replies = await Promise.all(['a','b'].map(id=>read(id,async s=>s.thread.id)));
  assert.deepEqual(replies.map(r=>JSON.parse(r.result.contents[0].text)),['a','b']);
  assert.equal((await read('x',async()=>{throw Error('private')})).error.message,'HUD unavailable');
});
