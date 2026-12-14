// Build a local marketplace for this Mac without publishing or installing anything.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = mkdtempSync(join(root, 'dist/hud-marketplace-'));
const plugin = join(out, 'plugins/codex-hud');
function json(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n');
}

json(join(out, '.agents/plugins/marketplace.json'), {
  name: 'personal-hud',
  interface: { displayName: 'Personal HUD' },
  plugins: [{
    name: 'codex-hud', source: { source: 'local', path: './plugins/codex-hud' },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Coding',
  }],
});
json(join(plugin, '.codex-plugin/plugin.json'), {
  name: 'codex-hud', version: '0.1.0',
  description: 'Thread-aware native Codex status line with optional agent-link identity.',
  mcpServers: './.mcp.json',
  interface: { displayName: 'Codex HUD', shortDescription: 'Show context, quota and activity in the Codex footer.' },
});
// Codex 0.177.4 passes PLUGIN_ROOT literally in legacy .mcp.json arguments.
// The marketplace must stay on disk, at its original path, for this installation.
json(join(plugin, '.mcp.json'), { mcpServers: {
  codex_hud: { command: process.execPath, args: [join(plugin, 'dist/native/index.js')] },
} });
json(join(plugin, 'package.json'), { type: 'module', private: true });

// Keep dependencies local. Do not copy logs, config, .git or unrelated collectors.
for (const file of ['native', 'collectors/codex-config.js', 'utils/codex-path.js']) {
  cpSync(join(root, 'dist', file), join(plugin, 'dist', file), {
    recursive: true, filter: path => !/\.(map|ts)$/.test(path),
  });
}
cpSync(join(root, 'node_modules/@iarna/toml'), join(plugin, 'node_modules/@iarna/toml'), { recursive: true });
console.log(out);
