import { createConnection } from 'node:net';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { publisher, show } from '../../dist/native/expanded.js';
import { render } from '../../dist/native/render.js';
import { defaultSettings } from '../../dist/native/settings.js';

test('live expanded views only use private sockets, filter by registered name and full id', async t=>{
  const home=mkdtempSync('/tmp/native-views-');
  const old=process.env.CODEX_HOME;
  process.env.CODEX_HOME=home;
  const api=publisher();
  t.after(()=>{
    api.close();
    if(old===undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME=old;
    rmSync(home,{recursive:true,force:true});
  });
  for (const name of ['alpha','beta']) {
    const tree=render({thread:{id:'thread-'+name}},{link:{name,peers:1}},{...defaultSettings,layout:'detailed'});
    api.publish('thread-'+name,name,tree);
  }
  assert.ok(readdirSync(home+'/hud-views',{withFileTypes:true}).every(e=>e.isSocket()));
  const log=t.mock.method(console,'log',()=>{});
  await show('thread-alpha');
  assert.match(log.mock.calls[0].arguments[0],/alpha/);
  assert.doesNotMatch(log.mock.calls[0].arguments[0],/beta/);
  await show('beta');
  assert.match(log.mock.calls[1].arguments[0],/thread-beta/);
  await assert.rejects(show('thread-'),/No matching/);
  chmodSync(home+'/hud-views',0o755);
  await assert.rejects(show(),/private/);
  const [socket] = readdirSync(home+'/hud-views');
  const received = await new Promise(resolve => {
    const client = createConnection(home+'/hud-views/'+socket);
    let content = '';
    client.on('data', data => { content += data; });
    client.on('error', () => {});
    client.on('close', () => resolve(content));
  });
  assert.equal(received,'');
});
