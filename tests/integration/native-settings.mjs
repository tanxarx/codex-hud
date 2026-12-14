import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import TOML from '@iarna/toml';
import { readSettings, defaultSettings } from '../../dist/native/settings.js';

function fixture(t) {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'native settings '));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const home = join(root, 'Codex home');
  const cli = join(root, 'bin/native-hud');
  const config = join(home, 'config.toml');
  const prefs = join(home, 'native-hud.json');
  const entry = join(root, 'dist/native/index.js');
  fs.mkdirSync(home);
  fs.mkdirSync(join(root, 'bin'));
  fs.mkdirSync(join(root, 'dist/native'), { recursive: true });
  fs.writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  fs.symlinkSync(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(root, 'node_modules'));
  for (const path of ['bin/native-hud', 'dist/native/settings.js', 'dist/native/server.js']) {
    fs.copyFileSync(new URL('../../' + path, import.meta.url), join(root, path));
  }
  fs.writeFileSync(entry, "import {serve} from './server.js'; serve(async () => ({type:'col',children:['HUD-probe']}));");
  const codex = join(root, 'bin/codex');
  fs.writeFileSync(codex, '#!/bin/sh\n[ "$*" = "features list" ] || exit 2\necho tui_extensions_statusline experimental false\n', { mode: 0o755 });
  function run(args, expected = 0, executable = cli) {
    const result = spawnSync(process.execPath, [executable, ...args.split(' ')], {
      cwd: root, timeout: 10000, encoding: 'utf8', env: {
        CODEX_HOME: home, HOME: root, PATH: join(root, 'bin') + ':' + process.env.PATH,
      },
    });
    assert.equal(result.status, expected, args + ' ' + result.stderr + result.stdout);
    return result.stdout + result.stderr;
  }
  return { config, prefs, cli, home, entry, run, codex, text: () => fs.readFileSync(config, 'utf8') };
}

test('native install is reversible, idempotent and preserves user sections and prior choices', t => {
  const { config, home, entry, run, text } = fixture(t);
  for (const original of [
    '', '# a personal comment\n[tui]\nstatus_line = ["current-dir"]\n[features]\nother = false\n',
    '[features] # existing\r\ntui_extensions_statusline = false # keep\r\n[tui]\r\nstatus_line_provider = "default"',
    '[features]\ntui_extensions_statusline = true\n[mcp_servers.other]\ncommand = "another"\n',
  ]) {
    fs.writeFileSync(config, original);
    run('install --yes');
    const installed = text();
    assert.equal(fs.statSync(config).mode & 0o777, 0o600);
    const parsed = TOML.parse(installed);
    assert.equal(parsed.features.tui_extensions_statusline, true);
    assert.deepEqual(parsed.tui.status_line_provider, { server: 'codex_hud', tool: 'statusline' });
    assert.equal(parsed.mcp_servers.codex_hud.required, false);
    assert.deepEqual(parsed.mcp_servers.codex_hud.args, [entry]);
    assert.equal(parsed.mcp_servers.codex_hud.env.CODEX_HOME, home);
    run('enable');
    assert.equal(text(), installed);
    run('doctor');
    run('disable');
    assert.equal(text(), original);
  }
  run('enable');
  fs.appendFileSync(config, '[extra]\nvalue = "keep me"\n');
  run('uninstall');
  assert.equal(TOML.parse(text()).extra.value, 'keep me');
  run('uninstall');
});

test('setup refuses conflicting, malformed, modified and linked files without exposing values', t => {
  const { config, prefs, run, text } = fixture(t);
  for (const data of [
    '[mcp_servers.codex_hud]\ncommand="private-value"',
    '[tui]\nstatus_line_provider={server="private-value", tool="mine"}',
    '[tui]\nname="private-value',
    'text="""\n[features]\nprivate-value\n"""',
  ]) {
    fs.writeFileSync(config, data);
    assert.doesNotMatch(run('install --yes', 1), /private-value/);
    assert.equal(text(), data);
  }
  fs.unlinkSync(config);
  run('enable');
  const edited = text().replace('tool = "statusline"', 'tool = "custom"');
  fs.writeFileSync(config, edited);
  run('disable', 1);
  assert.equal(text(), edited);
  fs.renameSync(config, prefs);
  fs.symlinkSync(prefs, config);
  run('enable', 1);
  assert.equal(text(), edited);
});

test('setup detects unavailable CLI support and broken stdio before any config change', t => {
  const { config, run, codex, entry } = fixture(t);
  fs.writeFileSync(entry, 'process.exit(1)');
  assert.match(run('install --yes', 1), /server/);
  assert.match(run('doctor', 1), /FAIL HUD server handshake/);
  fs.writeFileSync(codex, '#!/bin/sh\nexit 0\n');
  assert.match(run('enable', 1), /tui_extensions_statusline/);
  assert.equal(fs.existsSync(config), false);
});

test('configure validates preferences, supports live changes and defaults safely on invalid JSON', t => {
  const { home, prefs, run } = fixture(t);
  const old = process.env.CODEX_HOME;
  t.after(() => { if (old === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = old; });
  process.env.CODEX_HOME = home;
  assert.deepEqual(readSettings(), defaultSettings);
  run('configure --layout compact --activity off --color off');
  assert.deepEqual(readSettings(), { layout: 'compact', activity: false, color: false });
  run('configure --layout detailed');
  run('configure --layout invalid', 1);
  assert.deepEqual(readSettings(), { layout: 'detailed', activity: false, color: false });
  fs.writeFileSync(prefs, '{ "private-value"');
  assert.deepEqual(readSettings(), defaultSettings);
  assert.doesNotMatch(run('configure --color on', 1), /private-value/);
  assert.equal(fs.readFileSync(prefs, 'utf8'), '{ "private-value"');
});

test('a second checkout can update and remove an intact registration but cannot overwrite user edits', t => {
  const first = fixture(t);
  const second = fixture(t);
  first.run('enable');
  first.run('enable', 0, second.cli);
  assert.deepEqual(TOML.parse(first.text()).mcp_servers.codex_hud.args, [second.entry]);
  first.run('disable');
  assert.equal(first.text(), '');
  first.run('enable');
  const changed = first.text().replace('startup_timeout_sec = 2', 'startup_timeout_sec = 42');
  fs.writeFileSync(first.config, changed);
  first.run('enable', 1, second.cli);
  assert.equal(first.text(), changed);
});

test('legacy tmux selects built-in footer for installed or plugin HUD only', t => {
  const dir = fs.mkdtempSync('/tmp/hud-legacy-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'config.toml');
  const log = join(dir, 'tmux.log');
  fs.writeFileSync(join(dir, 'codex'), '#!/bin/bash\nexit 1\n', { mode: 0o755 });
  const tmux = fileURLToPath(new URL('./fake-tmux', import.meta.url));
  const command = fileURLToPath(new URL('../../bin/codex-hud', import.meta.url));
  function launch(text) {
    fs.writeFileSync(config, text);
    fs.writeFileSync(log, '');
    const result = spawnSync(command, ['resume', '--last'], {
      cwd: dir, encoding: 'utf8', env: {
        HOME:dir, CODEX_HOME:dir, PATH:dir+':'+tmux+':'+process.env.PATH, SHELL:'/bin/bash',
        TMUX_LOG_FILE:log, TMUX_MAIN_PANE_ID:'%1', TMUX_PANE_ID:'%2', CODEX_HUD_UPDATE_CHECK:'0',
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return fs.readFileSync(log, 'utf8').split('\n').find(line=>line.startsWith('respawn-pane '));
  }
  const provider = 'status_line_provider = { server = "codex_hud", tool = "statusline" }';
  assert.doesNotMatch(launch('[tui]\n'+provider.replace('codex_hud','other')), /status_line_provider/);
  assert.match(launch('[tui]\n'+provider), /status_line_provider="default"/);
  assert.match(launch('[tui.status_line_provider]\nserver="codex_hud"\ntool="statusline"'), /status_line_provider="default"/);
  assert.match(launch('[tui]\n# >>> codex-hud native tui\n'+provider+'\n# <<< codex-hud native\n'),
    /status_line_provider="default".*resume.*--last/);
});

test('rollback preserves separation of appended tables without original newline', t => {
  const {run,text,config}=fixture(t);
  fs.writeFileSync(config,'model = "example"');
  run('enable');
  fs.appendFileSync(config,'[extra]\nvalue = 1\n');
  run('uninstall');
  assert.equal(text(),'model = "example"\n[extra]\nvalue = 1\n');
});

test('MCP bootstrap survives missing dashboard code and renders native fallback', t=>{
  const {entry,run,config}=fixture(t);
  fs.copyFileSync(new URL('../../dist/native/index.js',import.meta.url),entry);
  const snapshot = {thread:{model:{display_name:'GPT',reasoning_level:'high'},workspace:{cwd:'/test'}}};
  const params={uri:'ui://codex-hud/footer',_meta:{'com.openai/codex-statusline-state':snapshot}};
  const input=JSON.stringify({jsonrpc:'2.0',method:'resources/read',params,id:1})+'\n';
  const result=spawnSync(process.execPath,[entry],{input,encoding:'utf8',timeout:3000});
  assert.equal(result.status,0);
  assert.equal(JSON.parse(JSON.parse(result.stdout).result.contents[0].text),'GPT · high · /test');
  assert.match(run('doctor',1),/FAIL HUD server handshake/);
  run('enable',1);
  assert.ok(!fs.existsSync(config));
});
