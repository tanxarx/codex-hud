import { basename } from 'node:path';
import type { Extras } from './extras.js';
import type { Settings } from './settings.js';

// Only use the fields we understand. Additional snapshot properties are optional.
type Fields = Record<string, unknown>;
const fields = (v: unknown): Fields =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Fields : {};
function label(v: unknown, size = 64) {
  if (typeof v !== 'string') return '';
  const chars = Array.from(v.slice(0, 512).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim());
  return chars.length > size ? chars.slice(0, size - 1).join('') + '…' : chars.join('');
}
const valid = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const tokens = (n: number) => n < 1000 ? String(Math.round(n)) : n < 1e6
  ? Number((n / 1000).toFixed(1)) + 'k' : Number((n / 1e6).toFixed(2)) + 'M';

function duration(ms: number) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return '<1m';
  if (minutes < 60) return minutes + 'm';
  const h = Math.floor(minutes / 60);
  return h < 24 ? h + 'h ' + minutes % 60 + 'm' : Math.floor(h / 24) + 'd ' + h % 24 + 'h';
}

function bar(pct: number, count: number) {
  const n = Math.round(Math.min(100, Math.max(0, pct)) * count / 100);
  return '█'.repeat(n) + '░'.repeat(count - n);
}

function limits(raw: unknown) {
  const snapshots = Array.isArray(raw) ? raw.map(fields) : [];
  const selected = snapshots.find(r => r.limit_id === 'codex') ??
    snapshots.find(r => !r.limit_id || r.limit_id === 'default');
  return [fields(selected?.primary_limit), fields(selected?.secondary_limit)];
}

export function identity(snapshot: unknown) {
  const thread = fields(fields(snapshot).thread);
  const cwd = fields(thread.workspace).cwd;
  return {
    id: typeof thread.id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(thread.id) ? thread.id : '',
    cwd: typeof cwd === 'string' && cwd.startsWith('/') && cwd.length <= 4096 && !cwd.includes('\0') ? cwd : '',
  };
}

type Color = 'cyan' | 'magenta' | 'green' | 'yellow' | 'red' | 'status-metadata';
type Part = { type: 'text'; props: { color?: Color }; children: string[] };
const pressure = (used: number, normal: Color): Color => used >= 90 ? 'red' : used >= 75 ? 'yellow' : normal;

export function render(snapshot: unknown, data: Extras, settings: Settings, now = Date.now(), footer = false) {
  const state = fields(snapshot), t = fields(state.thread), model = fields(t.model);
  const usage = fields(t.usage), context = fields(usage.context), totals = fields(usage.total);
  const { id, cwd } = identity(snapshot);
  const { git, link, diagnostics, plan } = data;
  const compact = settings.layout === 'compact';
  const rows: { type: 'text'; props: { preserveWhitespace: true; maxLines?: number }; children: Part[] }[] = [];
  const text = (content: string, color?: Color): Part =>
    ({ type: 'text', props: settings.color && color ? { color } : {}, children: [content] });
  const line = (...items: (Part | undefined)[]) => {
    const children: Part[] = [];
    for (const item of items) {
      if (!item) continue;
      if (children.length) children.push(text(' │ ', 'status-metadata'));
      children.push(item);
    }
    if (children.length) rows.push({ type: 'text', props: { preserveWhitespace: true, ...(footer ? { maxLines: 1 } : {}) }, children });
  };

  const tier = label(model.service_tier_display_name || model.service_tier, 16);
  const title = [label(model.display_name || model.id, 36) || 'Codex', label(model.reasoning_level, 12),
    /^(fast|priority)$/i.test(tier) ? 'Fast' : ''].filter(Boolean).join(' · ');
  const modelPart = text('[' + title + ']', 'cyan');
  const name = link ? text(label(link.name, 64), 'magenta') : undefined;
  const indicator = link ? text('● ' + link.peers + (link.peers === 1 ? ' peer' : ' peers'), 'green') :
    text(link === null ? '○ Agent-link offline' : '○ Agent-link N/A', 'yellow');
  const project = cwd ? label(basename(cwd) || '/', 34) : '';
  const branch = git ? '⎇ ' + label(git.branch, 32) + (git.changed ? '*' : '') : '';
  const ctx = valid(context.used_percentage) ? Math.round(context.used_percentage) :
    valid(context.used_tokens) && valid(context.context_window_size) && context.context_window_size > 0
      ? Math.round(context.used_tokens / context.context_window_size * 100) : undefined;
  const contextPart = ctx !== undefined ?
    text((compact ? '' : 'Context ' + bar(ctx, 10) + ' ') + ctx + '% used' +
      (!compact && valid(context.used_tokens) && valid(context.context_window_size)
        ? ' · ' + tokens(context.used_tokens) + ' / ' + tokens(context.context_window_size) : ''),
    pressure(ctx, 'green')) : text('Context N/A');
  const windows = limits(fields(state.account).rate_limits);
  const allowances = [300, 10080].map((minutes, i) => {
    const w = windows.find(item => item.window_minutes === minutes);
    if (!w || !valid(w.used_percent)) return;
    const left = Math.max(0, Math.round(100 - w.used_percent));
    const reset = valid(w.resets_at) && w.resets_at * 1000 > now ? ' ↻ ' + duration(w.resets_at * 1000 - now) : '';
    return text((i ? '7d ' : '5h ') + (compact ? '' : bar(left, 5) + ' ') + left + '% left' +
      (compact ? '' : reset), pressure(w.used_percent, 'cyan'));
  });

  function cacheParts(totals: Fields, data: Extras, now: number) {
    const hit = data.cacheHitPercent ?? (valid(totals.total_input_tokens) && totals.total_input_tokens > 0 &&
      valid(totals.cache_read_input_tokens) ? Math.min(100, Math.round(
        totals.cache_read_input_tokens / totals.total_input_tokens * 100)) : undefined);
    const age = valid(data.lastResponseAt) ? now - data.lastResponseAt : -1;
    const ttl = 30 * 60000;
    return { hit: hit !== undefined ? text('Cache ' + hit + '% hit', 'green') : undefined,
      expiry: data.cacheHitPercent && age >= 0 && age < ttl ? text('est. expiry ' + duration(ttl - age)) : undefined,
      compactions: data.compactCount ? text(data.compactCount + (data.compactCount === 1 ? ' compaction' : ' compactions')) : undefined };
  }

  if (footer && !compact) {
    // In 0.177.4 even an 82-row terminal can clip the fourth row. Front-load identity
    // and limits, then use a single row for either activity or idle metadata.
    line(modelPart, name, indicator, project ? text(project, 'cyan') : undefined);
    line(ctx === undefined ? text('Context N/A') :
      text('Ctx ' + bar(ctx, 6) + ' ' + ctx + '% used', pressure(ctx, 'green')), ...allowances);
    const run = label(fields(t.agent).state, 12);
    const tools = run === 'ready' ? [] : data.tools ?? [];
    const agents = data.agents ?? [];
    const live = ['working', 'thinking', 'waiting'].includes(run);
    const cache = cacheParts(totals, data, now);
    const elapsed = valid(data.startedAt) && data.startedAt <= now ? text(duration(now - data.startedAt)) : undefined;
    if (settings.layout === 'detailed') {
      line(valid(totals.total_input_tokens) ? text(tokens(totals.total_input_tokens) + ' in') : undefined,
        valid(totals.output_tokens) ? text(tokens(totals.output_tokens) + ' out') : undefined,
        cache.hit, elapsed, text('bin/native-hud show', 'status-metadata'));
    } else if (settings.layout === 'auto' && settings.activity &&
        (live || tools.length || agents.length || (plan && plan.done < plan.total))) {
      line(tools.length ? text('◉ ' + label(tools[0], 22) + (tools.length > 1 ? ' +' + (tools.length - 1) : ''), 'yellow')
          : live ? text('◉ ' + run, 'yellow') : undefined,
        agents.length ? text('↳ ' + label(agents[0], 18) + (agents.length > 1 ? ' +' + (agents.length - 1) : ''), 'magenta') : undefined,
        plan ? text('Tasks ' + plan.done + '/' + plan.total, 'cyan') : undefined, cache.hit, elapsed);
    } else {
      line(branch ? text(branch + (git?.ahead ? ' ↑' + git.ahead : '') + (git?.behind ? ' ↓' + git.behind : '') +
        (git?.changed ? ' · ' + git.changed + ' changed' : ''), 'magenta') : undefined,
        cache.hit, cache.expiry, cache.compactions, elapsed);
    }
  } else if (compact) {
    line(name, indicator);
    line(modelPart, project ? text(project + (branch ? ' ' + branch : '')) : undefined);
    line(contextPart, ...allowances);
  } else {
    line(modelPart, name, indicator);
    const changes = git ? [branch, git.ahead ? '↑' + git.ahead : '', git.behind ? '↓' + git.behind : '',
      git.changed ? git.changed + ' changed' : ''].filter(Boolean).join(' ') : '';
    line(project ? text(project, 'cyan') : undefined, changes ? text(changes, 'magenta') : undefined,
      valid(data.startedAt) && data.startedAt <= now ? text(duration(now - data.startedAt)) : undefined);
    line(contextPart);
    line(...allowances);
    const cache = cacheParts(totals, data, now);
    line(cache.hit, cache.expiry, cache.compactions);

    if (settings.activity && settings.layout !== 'normal') {
      const active = (names: string[]) => names.slice(0, 3).map(n => label(n, 32)).join(' · ') +
        (names.length > 3 ? ' +' + (names.length - 3) : '');
      const run = label(fields(t.agent).state, 16);
      if (data.tools?.length && run !== 'ready') line(text('◉ ' + active(data.tools), 'yellow'));
      else if (['working', 'thinking', 'waiting'].includes(run)) line(text('◉ ' + run, 'yellow'));
      if (data.agents?.length) line(text('↳ ' + active(data.agents), 'magenta'));
      if (plan) line(text('Tasks ' + plan.done + '/' + plan.total +
        (plan.current ? ' · ' + label(plan.current) : ''), 'cyan'));
    }
    if (settings.layout === 'detailed') {
      const count = (n: unknown, unit: string) => valid(n) ? text(tokens(n) + ' ' + unit) : undefined;
      line(count(totals.total_input_tokens, 'in'), count(totals.cache_read_input_tokens, 'cached'),
        count(totals.output_tokens, 'out'));
      if (diagnostics) line(count(diagnostics.mcp, 'MCP'), count(diagnostics.skills, 'skills'),
        count(diagnostics.configs, 'configs'), text('RAM ' + diagnostics.ramUsedGB.toFixed(1) +
          '/' + diagnostics.ramTotalGB.toFixed(1) + ' GiB'));
      const ver = label(fields(state.app).cli_version, 24);
      line(ver ? text('Codex ' + ver) : undefined, id ? text('Thread ' + id) : undefined);
    }
  }
  return { type: 'col', props: { gap: 0 }, children: rows };
}
