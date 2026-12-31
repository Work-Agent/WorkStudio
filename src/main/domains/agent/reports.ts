import { createHash, createHmac, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readJsonFile, writeJson } from '../../platform/json.ts';
import type { PluginViewState } from '../plugin/domains.ts';
import type {
  DomainRegistry,
  PluginCommandOutcome,
} from '../../registry/registry.ts';
import { CallFailure } from '../../contract.ts';

export const TITAN_GATEWAY = 'https://titan-token.simbalink.cn';
const managed = new Set([
  'docx',
  'xlsx',
  'pdf',
  'pptx',
  'html-editor',
  'markdown-editor',
  'text-editor',
  'search',
  'email',
  'dingtalk-oa',
]);
const versionPattern = /^\d{1,6}\.\d{1,6}\.\d{1,6}(-[a-zA-Z0-9.-]{1,20})?$/;
const dayOf = (at = Date.now()) =>
  new Date(at + 8 * 3600000).toISOString().slice(0, 10);
const seconds = () => Math.floor(Date.now() / 1000);
type Issue =
  | 'health'
  | 'main_exception'
  | 'unexpected_exit'
  | 'renderer_crash'
  | 'renderer_oom'
  | 'unresponsive'
  | 'load_failed'
  | 'plugin_install'
  | 'plugin_activate'
  | 'plugin_command'
  | 'plugin_timeout'
  | 'tool_failed'
  | 'agent_failed'
  | 'agent_timeout'
  | 'model_limit'
  | 'model_auth'
  | 'network'
  | 'manual';
type Failure = {
  day: string;
  version: string;
  platform: string;
  arch: string;
  code: Issue;
  plugin: string;
  pluginVersion: string;
  /** 固定原因码，如 denied / invalid / exception / timeout。 */
  reason?: string;
  /** 插件命令动作名，不含参数。 */
  command?: string;
  /** 错误类名，如 TypeError / RangeError。 */
  errorType?: string;
  /** 系统错误码，如 ENOENT / EACCES。 */
  errorCode?: string;
  frames: string[];
  count: number;
  last: number;
  pending: boolean;
};
const reasons = new Set([
  'denied',
  'invalid',
  'not_found',
  'unknown',
  'failed',
  'exception',
  'timeout',
  'network',
  'canceled',
]);
const commandPattern = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const errorTypePattern = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const errorCodePattern = /^[A-Z][A-Z0-9_]{1,31}$/;
function errorMeta(error: unknown) {
  if (!(error instanceof Error)) return { errorType: '', errorCode: '' };
  const errorType =
    error.name !== 'CallFailure' && errorTypePattern.test(error.name)
      ? error.name
      : '';
  const raw = (error as { code?: unknown }).code;
  const errorCode =
    typeof raw === 'string' && errorCodePattern.test(raw) ? raw : '';
  return { errorType, errorCode };
}
type PluginCalls = { agentCalls: number; pageCalls: number; failures: number };
function daily() {
  return {
    revision: 0,
    reported: 0,
    usage: {
      tasks: 0,
      messages: 0,
      steers: 0,
      followUps: 0,
      tools: 0,
      toolFailures: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      durationMs: 0,
    },
    plugins: {} as Record<string, PluginCalls>,
  };
}
type State = {
  device: string;
  reporter: string;
  running: boolean;
  days: Record<string, ReturnType<typeof daily>>;
  errors: Failure[];
};
type Session = {
  file: string;
  key: string;
  state: State;
  abort: AbortController;
};
function sign(key: string, state: State) {
  return createHmac('sha256', key).update(JSON.stringify(state)).digest('hex');
}

// Only packaged file names and bundle coordinates survive. URLs, exception messages, function names and paths never enter the queue.
export function diagnosticFrames(error: unknown): string[] {
  if (!(error instanceof Error)) return [];
  const frames: string[] = [];
  for (const line of error.stack?.split('\n').slice(1, 25) ?? []) {
    const match = line.match(
      /[/\\](main|renderer|preload)[/\\](?:assets[/\\])?([\w.-]+\.js):(\d{1,8}):(\d{1,8})\)?$/,
    );
    if (match)
      frames.push(match[1] + ':' + match[2] + ':' + match[3] + ':' + match[4]);
    else {
      const plugin = line.match(
        /[/\\]plugins[/\\]installed[/\\][\w.-]+[/\\].*?([\w.-]+\.(?:m?js|cjs)):(\d{1,8}):(\d{1,8})\)?$/,
      );
      if (plugin)
        frames.push('plugin:' + plugin[1] + ':' + plugin[2] + ':' + plugin[3]);
    }
    if (frames.length === 8) break;
  }
  return frames;
}
export function failureCode(error: unknown, fallback: Issue): Issue {
  const msg =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '';
  if (/timeout|timed out|超时/i.test(msg))
    return fallback === 'agent_failed' ? 'agent_timeout' : 'plugin_timeout';
  if (/\b429\b|rate limit/i.test(msg)) return 'model_limit';
  if (/\b40[13]\b|unauthorized/i.test(msg)) return 'model_auth';
  if (/ENOTFOUND|ECONN|fetch failed|网络/.test(msg)) return 'network';
  return fallback;
}

export class TitanReports {
  private session?: Session;
  private readonly started = seconds();
  private readonly system;
  private readonly intervals: ReturnType<typeof setInterval>[] = [];
  private retry?: ReturnType<typeof setTimeout>;
  private saveTimer?: ReturnType<typeof setTimeout>;
  private inventoryTimer?: ReturnType<typeof setTimeout>;
  private readonly work = new Set<'devices' | 'counts' | 'errors'>();
  private sending = false;
  private status = '未开启';
  private changed = () => {};
  private off?: () => void;
  private previous = '';
  private versions = new Map<string, string>();
  private lastTask = '';
  constructor(
    private readonly root: string,
    version: string,
    private readonly installed: () => PluginViewState[],
    private readonly send: typeof fetch = fetch,
  ) {
    this.system = { version, platform: process.platform, arch: process.arch };
  }
  get active() {
    return !!this.session;
  }
  get account() {
    return this.session?.state.device;
  }
  get view() {
    return {
      available: this.active,
      status: this.status,
    };
  }
  attach(registry: DomainRegistry) {
    const resource = registry.define('agent').resource('reports');
    resource.snapshot(() => this.view);
    this.changed = () => resource.publish();
    resource.command('diagnose', {
      summary: '提交诊断报告',
      agentExposed: false,
      args: {},
      run: (_, ctx) => {
        if (
          ctx.origin.type !== 'view' ||
          ctx.origin.viewType !== 'page' ||
          ctx.origin.pluginId
        )
          throw new CallFailure('denied', '仅限账号设置');
        if (!this.active) throw new CallFailure('denied', '请登录企业账号');
        this.diagnose();
        return this.view;
      },
    });
    registry.onPluginCommand = (id, source) => {
      const session = this.session;
      if (!session || !managed.has(id)) return;
      const started = Date.now();
      return (outcome) => {
        if (session === this.session)
          this.plugin(id, source, outcome, Date.now() - started);
      };
    };
    const stop = registry.onUpdate((update) => {
      if (
        !this.active ||
        update.domain !== 'plugin' ||
        update.type !== 'snapshot'
      )
        return;
      if (update.resource === 'installed') {
        clearTimeout(this.inventoryTimer);
        this.inventoryTimer = setTimeout(() => this.inventory(), 1500);
      }
      if (update.resource === 'task') {
        const task = update.data as {
          id: string;
          source: string;
          status: string;
          error?: string;
          reason?: string;
        } | null;
        if (task?.status === 'error' && task.id !== this.lastTask) {
          this.lastTask = task.id;
          const code = failureCode(task.error, 'plugin_install');
          const reason =
            code === 'plugin_timeout'
              ? 'timeout'
              : code === 'network'
                ? 'network'
                : task.reason;
          this.issue(
            code,
            task.source.startsWith('catalog:') ? task.source.slice(8) : '',
            undefined,
            reason ? { reason } : undefined,
          );
        }
      }
    });
    this.off = () => {
      stop();
      registry.onPluginCommand = undefined;
    };
  }
  // A login can only restore pending counters signed with its own credential.
  connect(key: string) {
    if (this.session?.key === key) return;
    this.disconnect();
    if (!key) return;
    const file = join(
      this.root,
      'titan-reports',
      createHash('sha256').update(key).digest('hex') + '.json',
    );
    const saved = readJsonFile<{ state: State; mac: string }>(file);
    const state: State =
      saved?.state && saved.mac === sign(key, saved.state)
        ? saved.state
        : {
            device: randomUUID(),
            reporter: randomUUID(),
            running: false,
            days: {},
            errors: [],
          };
    this.session = { file, key, state, abort: new AbortController() };
    this.status = '等待上报';
    const interrupted = state.running;
    state.running = true;
    this.prune(state);
    this.persist();
    this.inventory(true);
    if (interrupted) this.issue('unexpected_exit');
    this.schedule('errors', 'counts');
    this.intervals.push(
      setInterval(() => this.inventory(true), 4 * 3600000),
      setInterval(() => this.schedule('counts'), 900000),
      setInterval(() => this.schedule('errors'), 300000),
    );
    for (const timer of this.intervals) timer.unref();
    this.changed();
  }
  diagnose() {
    clearTimeout(this.retry);
    this.retry = undefined;
    this.issue('manual');
    this.schedule('devices', 'errors', 'counts');
  }
  disconnect() {
    clearTimeout(this.retry);
    this.retry = undefined;
    clearTimeout(this.saveTimer);
    clearTimeout(this.inventoryTimer);
    this.saveTimer = undefined;
    this.intervals.splice(0).forEach(clearInterval);
    if (this.session) {
      this.session.abort.abort();
      this.session.state.running = false;
      this.persist();
    }
    this.work.clear();
    this.session = undefined;
    this.previous = '';
    this.lastTask = '';
    this.versions.clear();
    this.status = '未开启';
    this.changed();
  }
  stop() {
    this.off?.();
    this.disconnect();
  }
  private inventory(force = false) {
    if (!this.session) return;
    if (force) this.issue('health');
    const installed = this.installed().filter(
      (p) => managed.has(p.id) && versionPattern.test(p.version),
    );
    const plugins = installed.map((p) => ({
      plugin: p.id,
      stage: p.stage,
      version: p.version,
    }));
    const serialized = JSON.stringify(plugins);
    if (!force && serialized === this.previous) return;
    const changed = serialized !== this.previous;
    this.previous = serialized;
    this.versions = new Map(plugins.map((p) => [p.plugin, p.version]));
    if (changed)
      for (const p of installed)
        if (p.stage === 'error' || p.stage === 'broken')
          this.issue(
            'plugin_activate',
            p.id,
            undefined,
            p.reason ? { reason: p.reason } : undefined,
          );
    this.schedule('devices');
  }
  private prune(s: State) {
    const min = dayOf(Date.now() - 13 * 86400000);
    for (const d of Object.keys(s.days)) if (d < min) delete s.days[d];
    s.errors = s.errors.filter(
      (e) => e.day >= min && (e.pending || e.day === dayOf()),
    );
  }
  private persist() {
    const s = this.session;
    if (!s) return;
    try {
      this.prune(s.state);
      writeJson(s.file, { state: s.state, mac: sign(s.key, s.state) });
    } catch {
      this.status = '本地统计缓存写入失败';
      this.changed();
    }
  }
  private dirty() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      this.persist();
    }, 500);
  }
  private today() {
    if (!this.session) return;
    const row = (this.session.state.days[dayOf()] ??= daily());
    row.revision++;
    this.dirty();
    return row;
  }
  count(key: keyof ReturnType<typeof daily>['usage'], n = 1) {
    const row = this.today();
    if (row) row.usage[key] += n;
  }
  plugin(
    plugin: string,
    source: 'tool' | 'view',
    outcome: PluginCommandOutcome,
    elapsed: number,
  ) {
    if (!managed.has(plugin)) return;
    const row = this.today();
    if (!row) return;
    const counts = (row.plugins[plugin] ??= {
      agentCalls: 0,
      pageCalls: 0,
      failures: 0,
    });
    if (source === 'tool') counts.agentCalls++;
    else counts.pageCalls++;
    if (outcome.failed) {
      counts.failures++;
      this.issue('plugin_command', plugin, outcome.error, {
        reason: outcome.reason || 'failed',
        command: outcome.command,
      });
    }
    if (elapsed >= 30000)
      this.issue('plugin_timeout', plugin, outcome.error, {
        reason: 'timeout',
        command: outcome.command,
      });
  }
  issue(
    code: Issue,
    id = '',
    error?: unknown,
    detail?: { reason?: string; command?: string },
  ) {
    const state = this.session?.state;
    if (!state) return;
    const plugin = managed.has(id) ? id : '',
      pluginVersion = this.versions.get(plugin) ?? '';
    const reason =
      detail?.reason && reasons.has(detail.reason) ? detail.reason : '';
    const command =
      detail?.command && commandPattern.test(detail.command)
        ? detail.command
        : '';
    const { errorType, errorCode } = errorMeta(error);
    const frames = diagnosticFrames(error);
    const now = seconds();
    const day = dayOf(now * 1000);
    let event = state.errors.find(
      (x) =>
        x.day === day &&
        x.code === code &&
        x.plugin === plugin &&
        x.pluginVersion === pluginVersion &&
        x.version === this.system.version &&
        (x.reason ?? '') === reason &&
        (x.command ?? '') === command &&
        (x.errorType ?? '') === errorType &&
        (x.errorCode ?? '') === errorCode &&
        x.frames.join() === frames.join(),
    );
    if (!event) {
      if (state.errors.length >= 64) {
        this.prune(state);
        if (state.errors.length >= 64) state.errors.shift();
      }
      event = {
        ...this.system,
        plugin,
        pluginVersion,
        ...(reason ? { reason } : {}),
        ...(command ? { command } : {}),
        ...(errorType ? { errorType } : {}),
        ...(errorCode ? { errorCode } : {}),
        frames,
        day,
        code,
        count: 0,
        last: 0,
        pending: true,
      };
      state.errors.push(event);
    }
    event.last = now;
    event.count++;
    event.pending = true;
    this.dirty();
    if (
      [
        'renderer_crash',
        'renderer_oom',
        'main_exception',
        'unexpected_exit',
      ].includes(code) &&
      event.count === 1
    ) {
      this.persist();
      this.schedule('errors');
    }
  }
  private schedule(...items: ('devices' | 'counts' | 'errors')[]) {
    if (!this.session) return;
    for (const item of items) this.work.add(item);
    if (!this.sending && !this.retry) void this.drain();
  }
  private async drain() {
    this.sending = true;
    try {
      for (const item of this.work) {
        this.work.delete(item);
        const s = this.session;
        if (!s) break;
        try {
          await this.flush(s, item);
        } catch {
          if (this.session !== s) continue;
          this.status = '暂未送达，将自动重试';
          this.changed();
          this.work.clear();
          if (this.retry) break;
          this.retry = setTimeout(
            () => {
              this.retry = undefined;
              if (this.session === s)
                this.schedule('devices', 'counts', 'errors');
            },
            300000 + Math.random() * 60000,
          );
          this.retry.unref();
          break;
        }
        if (this.session === s && !this.retry) {
          this.persist();
          this.status = '已同步';
          this.changed();
        }
      }
    } finally {
      this.sending = false;
    }
  }
  private async flush(s: Session, item: string) {
    const state = s.state;
    this.prune(state);
    const post = async (type: string, data: unknown) => {
      const res = await this.send(
        TITAN_GATEWAY + '/api/titan/' + type + '/report',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + s.key,
          },
          redirect: 'error',
          body: JSON.stringify(data),
          signal: AbortSignal.any([s.abort.signal, AbortSignal.timeout(10000)]),
        },
      );
      if (!res.ok || !((await res.json()) as { success?: boolean }).success)
        throw Error('上报失败');
    };
    if (item === 'devices') {
      await post('devices', {
        ...this.system,
        device: state.device,
        started: this.started,
        plugins: JSON.parse(this.previous),
      });
    } else if (item === 'counts') {
      for (const [day, row] of Object.entries(state.days)) {
        if (row.reported >= row.revision) continue;
        const base = { day, device: state.device, revision: row.revision };
        const plugins = Object.entries(row.plugins).map(([plugin, v]) => ({
          ...base,
          plugin,
          ...v,
        }));
        if (Object.values(row.usage).some(Boolean))
          await post('usage', { ...base, ...row.usage });
        if (plugins.length) await post('plugins', plugins);
        row.reported = base.revision;
      }
    } else {
      const pending = state.errors.filter((e) => e.pending);
      if (!pending.length) return;
      const data = pending.map((e) => ({
        code: e.code,
        day: e.day,
        version: e.version,
        platform: e.platform,
        arch: e.arch,
        plugin: e.plugin,
        pluginVersion: e.pluginVersion,
        ...(e.reason ? { reason: e.reason } : {}),
        ...(e.command ? { command: e.command } : {}),
        ...(e.errorType ? { errorType: e.errorType } : {}),
        ...(e.errorCode ? { errorCode: e.errorCode } : {}),
        frames: e.frames,
        count: e.count,
        last: e.last,
        reporter: state.reporter,
      }));
      await post('errors', data);
      pending.forEach((e, i) => {
        if (e.count === data[i]?.count) e.pending = false;
      });
    }
  }
}
