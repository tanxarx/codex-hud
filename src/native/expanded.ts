import { chmodSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { createConnection, createServer, type Server } from 'node:net';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { settingsPath } from './settings.js';
import type { render } from './render.js';

type Expanded = { id: string; name?: string; lines: string[] };
function directory(create: boolean) {
  const dir = join(dirname(settingsPath()), 'hud-views');
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (info?.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o077)) return dir;
}

const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');

// Keep only rendered labels. No log bodies, request data, commands or persistent snapshots.
// A peer can read the latest view but cannot request a different thread or perform actions.
export function publisher() {
  let server: Server | undefined;
  let disabled = false;
  let idle: NodeJS.Timeout | undefined;
  function close() {
    clearTimeout(idle);
    views.clear();
    server?.close();
    server = undefined;
  }
  const views = new Map<string, { at: number; view: Expanded }>();
  function publish(id: string, name: string | undefined, tree: ReturnType<typeof render>) {
    if (!id || disabled) return;
    const lines = tree.children.map(row => clean(row.children.map(item => item.children.join('')).join('')));
    views.delete(id);
    if (views.size >= 12) views.delete(views.keys().next().value!);
    views.set(id, { at: Date.now(), view: { id, name, lines } });
    // The app-server may keep the MCP process alive after a TUI disconnects.
    clearTimeout(idle);
    idle = setTimeout(close, 10000);
    idle.unref();
    if (server) return;
    try {
      const dir = directory(true);
      if (!dir) { disabled = true; return; }
      const path = join(dir, randomUUID().slice(0, 12) + '.sock');
      if (Buffer.byteLength(path) > 100) { disabled = true; return; }
      server = createServer(socket => {
        socket.on('error', () => socket.destroy());
        try {
          if (directory(false) !== dir || (lstatSync(path).mode & 0o077)) {
            socket.destroy();
            return;
          }
        } catch { socket.destroy(); return; }
        socket.setTimeout(500, () => socket.destroy());
        const recent = [...views.values()].filter(x => Date.now() - x.at < 5000);
        socket.end(JSON.stringify(recent.map(x => x.view)));
      });
      server.on('error', () => { disabled = true; });
      server.listen(path, () => {
        try { chmodSync(path, 0o600); }
        catch { disabled = true; close(); }
      });
      server.unref();

    } catch { disabled = true; }
  }
  return { publish, close };
}

function read(path: string): Promise<Expanded[]> {
  return new Promise(resolve => {
    const socket = createConnection(path);
    socket.setTimeout(350, () => socket.destroy());
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', piece => {
      data += piece;
      if (data.length > 65536) socket.destroy();
    });
    socket.on('end', () => {
      try {
        const rows = JSON.parse(data);
        if (Array.isArray(rows)) resolve(rows.filter(x => typeof x?.id === 'string' &&
          Array.isArray(x.lines) && x.lines.every((s: unknown) => typeof s === 'string')));
      } catch { /* The provider may have exited. */ }
    });
    socket.on('error', () => socket.destroy());
    socket.on('close', () => resolve([]));
  });
}

export async function show(selector?: string) {
  const dir = directory(false);
  if (!dir) throw new Error('No private HUD directory. Start an interactive Codex session first.');
  const sockets = readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isSocket() && /^[a-f\d]{8}-[a-f\d]{3}\.sock$/.test(entry.name));
  const views = (await Promise.all(sockets.map(e => read(join(dir, e.name))))).flat()
    .filter(x => !selector || selector === x.id || selector === x.name);
  if (!views.length) throw new Error('No matching live HUD. Start Codex and wait for its footer to refresh.');
  for (const view of views) console.log(view.lines.map(clean).join('\n') + '\n');
}
