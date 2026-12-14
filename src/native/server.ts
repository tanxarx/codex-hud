import { createInterface } from 'node:readline';
import { stdin, stdout } from 'node:process';

export const uri = 'ui://codex-hud/footer';
const tool = {
  name: 'statusline', title: 'Codex HUD', description: 'Native Codex session footer',
  inputSchema: { type: 'object', properties: {} },
  _meta: { 'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: uri }] } },
};
type Render = (snapshot: unknown) => Promise<unknown>;
const record = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

export async function respond(line: string, render: Render) {
  let request: unknown;
  let id: string | number | null = null;
  const error = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
  try { request = JSON.parse(line); }
  catch { return error(-32700, 'Parse error'); }
  if (!record(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string')
    return error(-32600, 'Invalid request');
  if (!('id' in request)) return;
  if (typeof request.id !== 'string' && typeof request.id !== 'number') return error(-32600, 'Invalid id');
  id = request.id;
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
  const params = request.params ?? {};
  if (!record(params)) return error(-32602, 'Invalid params');
  switch (request.method) {
    case 'initialize': return ok({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'codex-hud', version: '0.1.0' },
    });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: [tool] });
    case 'tools/call':
      if (params.name !== tool.name) return error(-32602, 'Unknown tool');
      return ok({ content: [{ type: 'text', text: 'Select Codex HUD in /statusline.' }] });
    case 'resources/list': return ok({ resources: [{ name: 'footer', uri, mimeType: 'application/json' }] });
    case 'resources/templates/list': return ok({ resourceTemplates: [] });
    case 'resources/read': {
      if (params.uri !== uri) return error(-32602, 'Unknown resource');
      const state = record(params._meta) ? params._meta['com.openai/codex-statusline-state'] : null;
      try {
        const text = JSON.stringify(await render(state));
        if (!text || Buffer.byteLength(text) > 65536) throw new Error();
        return ok({ contents: [{ uri, mimeType: 'application/json', text }] });
      } catch { return error(-32603, 'HUD unavailable'); }
    }
    default: return error(-32601, 'Method not found');
  }
}

export function serve(render: Render) {
  stdout.on('error', () => process.exit(0));
  const lines = createInterface({ input: stdin, crlfDelay: Infinity });
  lines.on('line', async line => {
    const response = await respond(line, render);
    if (response) stdout.write(JSON.stringify(response) + '\n');
  });
}
