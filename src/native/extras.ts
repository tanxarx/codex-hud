import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, opendir, stat } from 'node:fs/promises';
import { connect } from 'node:net';
import { freemem, homedir, totalmem } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import * as TOML from '@iarna/toml';
import { getMcpServerCount } from '../collectors/codex-config.js';
import { getSessionsDir, getCodexHome } from '../utils/codex-path.js';

export interface Extras {
  /** null: directory available but no joined session. undefined: no reliable data. */
  link?: { name: string; peers: number } | null;
  git?: { branch: string; changed: number; ahead: number; behind: number };
  startedAt?: number;
  lastResponseAt?: number;
  cacheHitPercent?: number;
  compactCount?: number;
  tools?: string[];
  agents?: string[];
  plan?: { done: number; total: number; current?: string };
  diagnostics?: { mcp?: number; skills?: number; configs?: number; ramUsedGB: number; ramTotalGB: number };
}

function label(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, 128).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim() : '';
}

// One read-only request per refresh. Never call ensure, subscribe or touch the mailbox.
function linkFor(id: string): Promise<Extras['link']> {
  const root = process.env.AGENT_LINK_STATE ?? join(homedir(), '.local/state/agent-link');
  const path = process.env.AGENT_LINK_SOCKET ?? join(root, 'tools.sock');
  return new Promise(resolve => {
    const socket = connect({ path });
    const timer = setTimeout(() => socket.destroy(), 100);
    let buffer = '';
    socket.setEncoding('utf8');
    socket.once('connect', () => socket.write('{"method":"endpoints"}\n'));
    socket.on('error', () => socket.destroy());
    socket.once('close', () => { clearTimeout(timer); resolve(undefined); });
    socket.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 256 * 1024) return socket.destroy();
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      try {
        const { result } = JSON.parse(buffer.slice(0, end));
        if (!Array.isArray(result)) return;
        const joined = result.filter(e => e?.joined === true && e.harness && e.harness !== 'service');
        const matches = joined.filter(e => e.harness === 'codex' && e.native === id);
        if (!matches.length) return resolve(null);
        const name = label(matches[0]?.name);
        if (matches.length === 1 && name) resolve({ name, peers: joined.length - 1 });
      } catch { /* Unknown response format. */ }
      finally { socket.destroy(); }
    });
  });
}

const exec = promisify(execFile);
async function gitFor(cwd: string): Promise<Extras['git']> {
  if (!isAbsolute(cwd)) return;
  // Never run a repository's fsmonitor hook, clean filters or submodule commands.
  const git = async (...args: string[]) => (await exec('/usr/bin/git', args, {
    cwd, timeout: 350, killSignal: 'SIGKILL', maxBuffer: 256 * 1024,
    env: { GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C', PATH: '/usr/bin:/bin' },
  })).stdout;
  const keys = await git('config', '--list', '--name-only', '-z');
  const filters = keys.split('\0').filter(k => /^filter\..*\.(clean|process|required)$/s.test(k));
  if (filters.some(k => !/^filter\.[A-Za-z0-9_.-]+\.[a-z]+$/.test(k))) return;
  const disable = filters.flatMap(k => ['-c', k + (k.endsWith('.required') ? '=false' : '=')]);
  const status = await git(...disable, '-c', 'core.fsmonitor=false', 'status', '--porcelain=v2',
    '--branch', '--no-renames', '--ignore-submodules=all', '-z');
  const rows = status.split('\0');
  const header = (key: string) => rows.find(r => r.startsWith(key))?.slice(key.length);
  const branch = header('# branch.head ');
  if (!branch) return;
  const sync = header('# branch.ab ')?.match(/^\+(\d+) -(\d+)$/);
  return {
    branch: label(branch === '(detached)' ? header('# branch.oid ')?.slice(0, 8) : branch),
    changed: rows.filter(r => /^[12u?] /.test(r)).length,
    ahead: Number(sync?.[1] ?? 0), behind: Number(sync?.[2] ?? 0),
  };
}

// UUIDv7 encodes creation time. Search that day and neighboring time zones;
// never recurse through the entire session archive or select by cwd/mtime.
async function findLog(root: string, id: string): Promise<string | undefined> {
  if (!/^[0-9a-f-]{1,64}$/i.test(id)) return;
  const epoch = /^[a-f0-9]{8}-[a-f0-9]{4}-7/i.test(id)
    ? parseInt(id.slice(0, 13).replace('-', ''), 16) : Date.now();
  const dirs = [0, -1, 1].map(delta => {
    const date = new Date(epoch + delta * 86400000);
    return join(String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'),
      String(date.getDate()).padStart(2, '0'));
  });
  const archive = join(root, '..', 'archived_sessions');
  for (const dir of [...dirs.map(day => join(root, day)), archive, ...dirs.map(day => join(archive, day))]) {
    const entries = await opendir(dir).catch(() => undefined);
    if (!entries) continue;
    let remaining = 2048;
    for await (const entry of entries) {
      if (remaining-- === 0) break;
      if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith('-' + id + '.jsonl')) {
        return join(dir, entry.name);
      }
    }
  }
}

const chunkSize = 1024 * 1024;
const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

// The legacy parser reads to EOF, which can be hundreds of MB for a resumed thread.
// Read one chunk per refresh. Source indexing may extend one oversized record
// to 4 MiB to verify its JSON boundary. Never retain its contents across reads.
class Timeline {
  private file?: string;
  private retryAfter = 0;
  private inode?: number;
  private mtime?: number;
  private previousSize?: number;
  private header?: { size: number; digest: string };
  private offset = 0;
  private skipOversize = false;
  private usage?: string;
  private fields: Extras & { compactCount: number } = { compactCount: 0 };
  private tools = new Map<string, string>();
  private agents = new Map<string, { name: string; at: number; log: Timeline }>();
  private turns = new Set<string>();
  private uncertain = false;
  private source?: Timeline;
  private inherited?: Set<string>;
  private finished?: boolean;
  private activeTurn?: string;
  private lastActivity = 0;
  private caughtUp = false;
  private pending?: Promise<Extras>;

  constructor(private root: string, private id: string,
    private relation?: 'source' | { parent: string; turns: Set<string> }) {}

  private async activeAgents() {
    const active: string[] = [];
    // A child can restart without another event on the parent.
    for (const [key, agent] of this.agents) {
      try { await agent.log.read(); }
      catch {
        agent.log = new Timeline(this.root, key, { parent: this.id, turns: this.turns });
        agent.at = 0;
        continue;
      }
      if (!agent.log.finished && (!agent.log.file || agent.log.caughtUp) &&
          Date.now() - Math.max(agent.at, agent.log.lastActivity) < 900000) {
        active.push(agent.name);
      }
    }
    return active;
  }

  read(): Promise<Extras> {
    return this.pending ??= this.refresh().finally(() => { this.pending = undefined; });
  }

  private async refresh(): Promise<Extras> {
    if (!this.file) {
      if (Date.now() < this.retryAfter) return {};
      this.retryAfter = Date.now() + 3000;
      this.file = await findLog(this.root, this.id);
      if (!this.file) return {};
    }
    this.caughtUp = false;
    const handle = await open(this.file, flags);
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error('Not a rollout');
      const { ino, size, mtimeMs } = info;
      if (this.inode !== undefined && (ino !== this.inode || size < this.offset ||
          (size === this.offset && this.mtime !== mtimeMs))) throw new Error('Rollout replaced');
      // A rewrite in place can grow the file while reusing the same inode.
      // Check identity on changes before accepting any more events.
      if (this.header && (this.mtime !== mtimeMs || this.previousSize !== size)) {
        const prefix = Buffer.alloc(this.header.size);
        const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
        if (bytesRead !== prefix.length || createHash('sha256').update(prefix).digest('hex') !== this.header.digest)
          throw new Error('Rollout header changed');
      }
      this.inode = ino;
      this.mtime = mtimeMs;
      this.previousSize = size;
      const remaining = size - this.offset;
      const length = Math.min(remaining, chunkSize);
      if (length) {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, this.offset);
        let bytes = buffer.subarray(0, bytesRead);
        let end = bytes.lastIndexOf(10) + 1;
        if (!end && bytesRead === chunkSize && this.relation === 'source') {
          // A prefix cannot prove where a large tool result ended. A missing
          // newline could merge a copied task_started into that same record.
          // Require one complete, parseable value before advancing the cursor.
          const limit = Math.min(remaining, 4 * chunkSize);
          const record = Buffer.alloc(limit);
          bytes.copy(record);
          let used = bytesRead;
          while (!end && used < limit) {
            const { bytesRead: n } = await handle.read(record, used,
              Math.min(chunkSize, limit - used), this.offset + used);
            if (!n) break;
            end = record.subarray(0, used + n).indexOf(10, used) + 1;
            used += n;
          }
          if (!end) return {};
          bytes = record.subarray(0, end);
        }
        if (!end && bytesRead === chunkSize) {
          if (!this.offset) throw new Error('Missing metadata');
          this.offset += bytesRead;
          this.skipOversize = true;
          // An omitted completion invalidates tools independently of agents and plans.
          this.tools.clear();
        } else if (end) {
          const lines = bytes.toString('utf8', 0, end).split('\n');
          if (this.skipOversize) lines.shift();
          this.skipOversize = false;
          if (!this.offset) {
            const first = JSON.parse(lines.shift()!);
            if (first.type !== 'session_meta' || first.payload.id !== this.id) throw new Error('Wrong thread');
            const parent = first.payload.source?.subagent?.thread_spawn?.parent_thread_id ??
              first.payload.parent_thread_id;
            if (parent != null && first.payload.parent_thread_id != null && parent !== first.payload.parent_thread_id)
              throw new Error('Conflicting subagent metadata');
            if (this.relation && this.relation !== 'source' && parent !== this.relation.parent)
              throw new Error('Wrong subagent parent');
            const source = first.payload.forked_from_id ?? parent;
            if (!this.relation && source != null) {
              if (typeof source !== 'string' || !source || source === this.id) throw new Error('Invalid fork source');
              this.source ??= new Timeline(this.root, source, 'source');
              await this.source.read();
              if (!this.source.caughtUp) return {};
              this.inherited = this.source.turns;
              this.source = undefined;
            }
            const size = bytes.indexOf(10) + 1;
            this.header = { size, digest: createHash('sha256').update(bytes.subarray(0, size)).digest('hex') };
            const start = Date.parse(first.payload.timestamp ?? first.timestamp);
            if (Number.isFinite(start)) this.fields.startedAt = start;
          }
          for (const line of lines) {
            if (!line) continue;
            try { this.update(JSON.parse(line)); }
            catch (error) {
              // A missing source turn ID can make inherited events look local.
              // Discard this cursor so a repaired source is re-read from its header.
              if (this.relation === 'source') throw error;
            }
          }
          this.offset += end;
        }
        if (bytesRead < remaining || this.skipOversize) return { startedAt: this.fields.startedAt };
      }
      if (!this.offset || this.skipOversize) return {};
      if (this.relation === 'source' && this.offset !== size) {
        // The final record is not newline-terminated yet. The next read
        // resumes at the last complete line, without opening the child gate.
        return {};
      }
      this.caughtUp = !this.uncertain;
      if (this.relation) return {};
      return { ...this.fields, tools: [...this.tools.values()], agents: await this.activeAgents() };
    } finally { await handle.close(); }
  }

  private update(record: { type: string; timestamp: string; payload: Record<string, any> }) {
    const p = record.payload;
    const event = record.type === 'event_msg';
    if (this.relation === 'source' &&
        (typeof record.type !== 'string' || !record.type || !p || typeof p !== 'object' ||
         Array.isArray(p) || (event && (typeof p.type !== 'string' || !p.type)))) {
      throw new Error('Invalid source record');
    }
    // Index all physical source turns, including those copied from older
    // generations. Only the displayed thread may supply visible activity.
    if (this.relation !== 'source' && p.thread_id != null && p.thread_id !== this.id) return;
    const start = event && (p.type === 'task_started' || p.type === 'turn_started');
    const end = event && (p.type === 'task_complete' || p.type === 'turn_aborted');
    const turn = typeof p.turn_id === 'string' && p.turn_id.length <= 128 ? p.turn_id : undefined;
    if (this.relation === 'source' && start && !turn?.trim()) throw new Error('Source turn missing ID');
    if ((start || end) && turn) {
      if (this.turns.size < 16384) this.turns.add(turn);
      else this.uncertain = true;
    }
    if (this.relation === 'source') return;
    if (this.relation) {
      if (turn && this.relation.turns.has(turn)) return;
      if (start && turn) {
        this.activeTurn = turn;
        this.finished = false;
      } else if (end) {
        if (!this.activeTurn || (turn !== this.activeTurn &&
            !(p.type === 'turn_aborted' && p.turn_id == null))) return;
        this.finished = true;
        this.activeTurn = undefined;
      }
      if (this.finished === false) this.lastActivity = Date.parse(record.timestamp) || 0;
      return;
    }
    // A fork starts with copied history. Gate every field on a proven local turn.
    if (this.inherited) {
      if (!start || !turn || this.inherited.has(turn)) return;
      this.inherited = undefined;
    }
    const fields = this.fields;
    if (record.type === 'response_item') {
      const key = p.call_id ?? p.id;
      if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        if (typeof key === 'string' && key.length < 256 && label(p.name) && this.tools.size < 32)
          this.tools.set(key, label(p.name));
        if (p.name === 'update_plan') fields.plan = plan(JSON.parse(p.arguments).plan);
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        this.tools.delete(key);
      }
    } else if (record.type === 'event_msg') {
      if (['task_started', 'turn_started', 'task_complete', 'turn_aborted'].includes(p.type)) this.tools.clear();
      if (p.type === 'mcp_tool_call_begin') {
        const name = label(p.invocation?.tool);
        if (typeof p.call_id === 'string' && p.call_id.length < 256 && name && this.tools.size < 32)
          this.tools.set(p.call_id, name);
      }
      if (p.type === 'mcp_tool_call_end') this.tools.delete(p.call_id);
      if (p.type === 'plan_update') fields.plan = plan(p.plan);
      if (p.type === 'context_compacted') fields.compactCount++;
      if (p.type === 'token_count' && p.info?.last_token_usage) {
        const { input_tokens: input, cached_input_tokens: cached } = p.info.last_token_usage;
        const usage = [input, cached, p.info.total_token_usage?.total_tokens, p.info.last_token_usage.output_tokens]
          .map(n => Number.isFinite(n) ? n : '-').join('/');
        if (this.usage !== usage) {
          this.usage = usage;
          const at = Date.parse(record.timestamp);
          fields.lastResponseAt = Number.isFinite(at) ? at : undefined;
          fields.cacheHitPercent = Number.isFinite(input) && input > 0 && Number.isFinite(cached) && cached >= 0
            ? Math.min(100, Math.round(cached * 100 / input)) : undefined;
        }
      }
      const activity = p.type === 'sub_agent_activity' ? p :
        p.type === 'item_completed' && p.item?.type === 'SubAgentActivity' ? p.item : undefined;
      if (activity) {
        const key = activity.agent_thread_id;
        if (typeof key !== 'string' || key.length > 128) return;
        const name = label(basename(label(activity.agent_path)));
        if (['completed', 'interrupted'].includes(activity.kind)) this.agents.delete(key);
        else if (['started', 'interacted'].includes(activity.kind) && name) {
          const previous = this.agents.get(key);
          this.agents.delete(key);
          if (this.agents.size >= 32) this.agents.delete(this.agents.keys().next().value!);
          this.agents.set(key, { name, at: Date.parse(record.timestamp) || 0,
            log: previous?.log ?? new Timeline(this.root, key, { parent: this.id, turns: this.turns }) });
        }
      }
    }
  }
}

function plan(steps: Array<{ status: string; step: string }>): Extras['plan'] {
  if (!Array.isArray(steps) || !steps.length) return;
  return { done: steps.filter(s => s?.status === 'completed').length, total: steps.length,
    current: label(steps.find(s => s?.status === 'in_progress')?.step) || undefined };
}

async function diagnosticsFor(cwd: string): Promise<Extras['diagnostics']> {
  const root = getCodexHome();
  const config = join(root, 'config.toml');
  const paths = new Set([config, join(cwd, '.codex/config.toml')]);
  const files = await Promise.all([...paths].map(file => stat(file).catch(() => undefined)));
  const answer: NonNullable<Extras['diagnostics']> = {
    configs: files.filter(f => f?.isFile()).length,
    ramUsedGB: (totalmem() - freemem()) / 2 ** 30, ramTotalGB: totalmem() / 2 ** 30,
  };
  if (files[0]?.isFile() && files[0].size <= chunkSize) {
    const file = await open(config, flags).catch(() => undefined);
    if (file) {
      try {
        const data = Buffer.alloc(files[0].size);
        const { bytesRead } = await file.read(data, 0, data.length, 0);
        if (bytesRead === data.length) answer.mcp = getMcpServerCount(TOML.parse(data.toString()));
      } catch { /* Invalid or newer TOML syntax. */ }
      finally { await file.close(); }
    }
  }
  // Count installed user and workspace manifests. Do not follow arbitrary symlink trees.
  const roots = new Set([join(root, 'skills'), join(homedir(), '.agents/skills'),
    join(cwd, '.agents/skills'), join(cwd, '.codex/skills')]);
  let budget = 512;
  const manifests = new Set<string>();
  for (const dir of roots) {
    const entries = await opendir(dir).catch(() => undefined);
    if (!entries) continue;
    for await (const entry of entries) {
      if (--budget < 0) return answer;
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        const file = await stat(join(dir, entry.name, 'SKILL.md')).catch(() => undefined);
        if (file?.isFile()) manifests.add(file.dev + ':' + file.ino);
      }
    }
  }
  answer.skills = manifests.size;
  return answer;
}

function cached<T>(collect: (cwd: string) => Promise<T>, ttl: number) {
  const cache = new Map<string, { expires: number; value: Promise<T | undefined> }>();
  return (cwd: string) => {
    const hit = cache.get(cwd);
    if (hit && Date.now() < hit.expires) return hit.value;
    cache.delete(cwd);
    if (cache.size >= 8) cache.delete(cache.keys().next().value!);
    const value = collect(cwd).catch(() => undefined);
    cache.set(cwd, { value, expires: Date.now() + ttl });
    return value;
  };
}

const git = cached(gitFor, 5000);
const diagnostics = cached(diagnosticsFor, 30000);
const timelines = new Map<string, Timeline>();

async function activity(id: string): Promise<Extras> {
  const root = getSessionsDir({ requireExisting: false });
  const key = JSON.stringify([root, id]);
  const timeline = timelines.get(key) ?? new Timeline(root, id);
  timelines.delete(key);
  if (timelines.size >= 8) timelines.delete(timelines.keys().next().value!);
  timelines.set(key, timeline);
  try { return await timeline.read(); }
  catch {
    if (timelines.get(key) === timeline) timelines.delete(key);
    return {};
  }
}

export async function withDeadline<T>(source: Promise<T>, ms = 850): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([source, new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), ms);
    })]);
  } catch { return undefined; }
  finally { clearTimeout(timer); }
}

export async function collectExtras(threadId: string, cwd: string, detailed: boolean): Promise<Extras> {
  if (!threadId || threadId.length > 256) return {};
  const [link, repo, details, fields] = await Promise.all([
    withDeadline(linkFor(threadId)), withDeadline(git(cwd)),
    detailed && isAbsolute(cwd) ? withDeadline(diagnostics(cwd)) : undefined,
    withDeadline(activity(threadId)),
  ]);
  return { ...fields, link, git: repo, diagnostics: details };
}
