import { serve } from './server.js';

// Keep MCP discovery independent of optional collectors and their dependencies.
// Codex cannot recover a custom footer whose executable never started.
const implementation = import('./dashboard.js').catch(() => undefined);
serve(async snapshot => {
  let timer: NodeJS.Timeout | undefined;
  try {
    const view = await implementation;
    if (view) return await Promise.race([
      view.dashboard(snapshot),
      new Promise<never>((_, reject) => { timer = setTimeout(reject, 1700); }),
    ]);
  } catch { /* Use only fields from this native read below. */ }
  finally { clearTimeout(timer); }
  const thread = (snapshot as { thread?: {
    model?: { display_name?: unknown; reasoning_level?: unknown };
    workspace?: { cwd?: unknown };
  } } | null)?.thread;
  const parts = [thread?.model?.display_name, thread?.model?.reasoning_level, thread?.workspace?.cwd]
    .filter((part): part is string => typeof part === 'string')
    .map(part => part.slice(0, 256).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' '));
  return parts.join(' · ') || 'Codex';
});
