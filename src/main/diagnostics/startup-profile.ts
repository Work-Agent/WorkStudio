/**
 * 启动交互阻塞诊断（Batch 0）。
 *
 * 仅在 `WA_STARTUP_PROFILE=1` 或 `--startup-profile` 启动时生效：
 * - 主进程事件循环延迟 / 停顿（stall）时间线；
 * - 所有 Electron 进程的 CPU 与内存采样；
 * - WebContents / 窗口生命周期关键时间点；
 * - 阶段耗时（span）与 IPC 请求统计；
 * - 20 秒 Chromium Content Tracing（可用 WA_PROFILE_TRACE=0 关闭）。
 *
 * 关闭时所有导出调用都是透传的空操作：不改业务逻辑、插件激活顺序、
 * 模块启动契约与 IPC 契约。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { app as electronApp, contentTracing, webContents } from 'electron';
import type { WebContents } from 'electron';
import { logBus } from '../log.ts';

const RENDERER_PROFILE_PREFIX = '[StartupProfile:renderer]';
const DEFAULT_DURATION_MS = 20_000;
const EVENT_LOOP_SAMPLE_MS = 1_000;
const PROCESS_SAMPLE_MS = 1_000;
const STALL_TICK_MS = 50;
const STALL_THRESHOLD_MS = 30;

interface SpanRecord {
  name: string;
  startAt: number;
  endAt: number;
  durationMs: number;
  meta?: Record<string, unknown>;
}

interface ProfileEvent {
  at: number;
  kind: string;
  [key: string]: unknown;
}

let enabledCache: boolean | null = null;
let active = false;
let startedAt = 0;
let durationMs = DEFAULT_DURATION_MS;
let profileDir = '';
let finishing: Promise<void> | null = null;

let events: ProfileEvent[] = [];
let spans: SpanRecord[] = [];

let eventLoopHistogram: ReturnType<typeof monitorEventLoopDelay> | null = null;
let eventLoopTimer: ReturnType<typeof setInterval> | null = null;
let processTimer: ReturnType<typeof setInterval> | null = null;
const extraIntervals: Array<ReturnType<typeof setInterval>> = [];
let finishTimer: ReturnType<typeof setTimeout> | null = null;
let detachLog: (() => void) | null = null;
let tracing = false;

function round(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : 0;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = value ? Number.parseInt(value, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** 诊断开关：环境变量或启动参数任一命中即开启，结果缓存。 */
export function startupProfileEnabled(): boolean {
  if (enabledCache !== null) return enabledCache;
  const env = process.env['WA_STARTUP_PROFILE'];
  let on = env === '1' || env === 'true';
  if (!on) {
    try {
      on = electronApp.commandLine.hasSwitch('startup-profile');
    } catch {
      on = false;
    }
  }
  enabledCache = on;
  return on;
}

/** 时间点标记：只落时间线，不改变控制流。 */
export function markStartupEvent(
  name: string,
  meta?: Record<string, unknown>,
): void {
  if (!active) return;
  events.push({
    at: Date.now(),
    kind: 'mark',
    name,
    ...(meta ? { meta } : {}),
  });
}

/** 异步阶段耗时：透传返回值与异常，仅在开启时记录时间线。 */
export async function measureStartup<T>(
  name: string,
  task: () => Promise<T> | T,
  meta?: Record<string, unknown>,
): Promise<T> {
  if (!active) return task();
  const startAt = Date.now();
  const start = performance.now();
  try {
    return await task();
  } finally {
    const duration = performance.now() - start;
    recordSpan(name, startAt, duration, meta);
  }
}

/** 同步阶段耗时：用于明确会独占主线程的计算。 */
export function measureStartupSync<T>(
  name: string,
  task: () => T,
  meta?: Record<string, unknown>,
): T {
  if (!active) return task();
  const startAt = Date.now();
  const start = performance.now();
  try {
    return task();
  } finally {
    recordSpan(name, startAt, performance.now() - start, meta);
  }
}

function recordSpan(
  name: string,
  startAt: number,
  duration: number,
  meta?: Record<string, unknown>,
): void {
  const endAt = Date.now();
  const record: SpanRecord = {
    name,
    startAt,
    endAt,
    durationMs: round(duration),
    ...(meta ? { meta } : {}),
  };
  spans.push(record);
  if (!active) return;
  events.push({
    at: startAt,
    kind: 'span',
    name,
    durationMs: record.durationMs,
    endAt,
    ...(meta ? { meta } : {}),
  });
}

/** 在 whenReady 之后调用：安装采样器、监听器并按需开始 trace。 */
export function startStartupProfile(): void {
  if (active || !startupProfileEnabled()) return;
  active = true;
  startedAt = Date.now();
  durationMs = positiveInt(process.env['WA_PROFILE_MS'], DEFAULT_DURATION_MS);
  const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, '-');
  profileDir = join(electronApp.getPath('logs'), `startup-profile-${stamp}`);
  mkdirSync(profileDir, { recursive: true });

  events.push({
    at: startedAt,
    kind: 'meta',
    pid: process.pid,
    processUptimeMs: Math.round(process.uptime() * 1000),
    durationMs,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
  });
  console.info(`[StartupProfile] 采集 ${durationMs}ms → ${profileDir}`);

  startEventLoopMonitor();
  startStallMonitor();
  startProcessSampler();
  attachWebContentsHooks();
  attachIpcHook();
  void startTracing();

  finishTimer = setTimeout(() => void finishStartupProfile(), durationMs);
  finishTimer.unref?.();
  electronApp.once('before-quit', () => void finishStartupProfile());
}

function startEventLoopMonitor(): void {
  eventLoopHistogram = monitorEventLoopDelay({ resolution: 10 });
  eventLoopHistogram.enable();
  eventLoopTimer = setInterval(() => {
    const histogram = eventLoopHistogram;
    if (!histogram || !active) return;
    const at = Date.now();
    events.push({
      at,
      kind: 'event-loop',
      p50: round(histogram.percentile(50) / 1e6),
      p95: round(histogram.percentile(95) / 1e6),
      p99: round(histogram.percentile(99) / 1e6),
      max: round(histogram.max / 1e6),
    });
    histogram.reset();
  }, EVENT_LOOP_SAMPLE_MS);
  eventLoopTimer.unref?.();
}

/** 每个采样周期内检测主线程连续停顿：直接给出绝对时间与阻塞时长。 */
function startStallMonitor(): void {
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const lag = now - last - STALL_TICK_MS;
    last = now;
    if (!active || lag < STALL_THRESHOLD_MS) return;
    events.push({
      at: Math.round(Date.now() - lag),
      kind: 'stall',
      durationMs: round(lag),
    });
  }, STALL_TICK_MS);
  timer.unref?.();
  extraIntervals.push(timer);
}

function processLabels(): Map<number, string> {
  const labels = new Map<number, string>();
  for (const contents of webContents.getAllWebContents()) {
    if (contents.isDestroyed()) continue;
    try {
      const pid = contents.getOSProcessId();
      if (pid > 0)
        labels.set(pid, `wc:${contents.id}:${shortUrl(contents.getURL())}`);
    } catch {
      /* 已销毁 */
    }
  }
  return labels;
}

function shortUrl(url: string): string {
  if (!url) return 'about:blank';
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'work:'
      ? `${parsed.host}${parsed.pathname}`
      : `${parsed.host || parsed.protocol}${parsed.pathname}`;
  } catch {
    return url.slice(0, 60);
  }
}

function startProcessSampler(): void {
  processTimer = setInterval(() => {
    if (!active) return;
    const at = Date.now();
    const labels = processLabels();
    const processes = electronApp.getAppMetrics().map((item) => {
      const label = labels.get(item.pid);
      return {
        pid: item.pid,
        type: item.type,
        ...(label ? { label } : {}),
        cpu: round(item.cpu?.percentCPUUsage ?? 0),
        memoryMb: Math.round((item.memory?.workingSetSize ?? 0) / 1024),
      };
    });
    events.push({ at, kind: 'process-cpu', processes });
  }, PROCESS_SAMPLE_MS);
  processTimer.unref?.();
}

function attachWebContentsHooks(): void {
  const attached = new Set<number>();
  const attach = (contents: WebContents): void => {
    const wcId = contents.id;
    if (attached.has(wcId)) return;
    attached.add(wcId);
    const currentUrl = (): string => {
      try {
        return contents.getURL();
      } catch {
        return '';
      }
    };
    markStartupEvent('wc.created', { wcId, url: currentUrl() });
    contents.on('did-start-loading', () =>
      markStartupEvent('wc.did-start-loading', { wcId, url: currentUrl() }),
    );
    contents.on('dom-ready', () =>
      markStartupEvent('wc.dom-ready', { wcId, url: currentUrl() }),
    );
    contents.on('did-finish-load', () =>
      markStartupEvent('wc.did-finish-load', { wcId, url: currentUrl() }),
    );
    contents.on('did-stop-loading', () =>
      markStartupEvent('wc.did-stop-loading', { wcId, url: currentUrl() }),
    );
    contents.on('console-message', (details) => {
      const message = details?.message ?? '';
      if (!message.startsWith(RENDERER_PROFILE_PREFIX)) return;
      const raw = message.slice(RENDERER_PROFILE_PREFIX.length).trim();
      let data: unknown;
      try {
        data = JSON.parse(raw);
      } catch {
        data = { label: 'unparsed', text: raw.slice(0, 200) };
      }
      events.push({
        at: Date.now(),
        kind: 'renderer',
        wcId,
        url: currentUrl(),
        data,
      });
    });
    contents.once('destroyed', () => {
      attached.delete(wcId);
      markStartupEvent('wc.destroyed', { wcId });
    });
  };
  electronApp.on('web-contents-created', (_event, contents) =>
    attach(contents),
  );
  for (const contents of webContents.getAllWebContents()) attach(contents);
  electronApp.on('browser-window-created', (_event, window) => {
    window.once('ready-to-show', () =>
      markStartupEvent('window.ready-to-show', {
        windowId: window.webContents.id,
      }),
    );
    window.once('show', () =>
      markStartupEvent('window.show', { windowId: window.webContents.id }),
    );
  });
}

function attachIpcHook(): void {
  detachLog = logBus.onRecord((record) => {
    if (!active) return;
    const ipc = record.ipc;
    if (!ipc) return;
    events.push({
      at: record.at,
      kind: 'ipc',
      op: ipc.op,
      origin: ipc.origin,
      address: ipc.address,
      action: ipc.action,
      outcome: ipc.outcome,
      durationMs: round(ipc.durationMs),
      inputLen: ipc.input?.length ?? 0,
      resultLen: ipc.result?.length ?? 0,
    });
  });
}

async function startTracing(): Promise<void> {
  if (process.env['WA_PROFILE_TRACE'] === '0') return;
  try {
    await contentTracing.startRecording({ included_categories: ['*'] });
    tracing = true;
  } catch (error) {
    console.warn('[StartupProfile] trace 启动失败', error);
  }
}

function stopMonitors(): void {
  if (eventLoopTimer) clearInterval(eventLoopTimer);
  eventLoopTimer = null;
  if (processTimer) clearInterval(processTimer);
  processTimer = null;
  if (finishTimer) clearTimeout(finishTimer);
  finishTimer = null;
  for (const timer of extraIntervals.splice(0)) clearInterval(timer);
  if (eventLoopHistogram) {
    eventLoopHistogram.disable();
    eventLoopHistogram = null;
  }
  detachLog?.();
  detachLog = null;
}

interface SpanSummary {
  name: string;
  count: number;
  totalMs: number;
  maxMs: number;
  items: Array<{
    at: number;
    durationMs: number;
    meta?: Record<string, unknown>;
  }>;
}

function summarizeSpans(): SpanSummary[] {
  const map = new Map<string, SpanSummary>();
  for (const span of spans) {
    const entry = map.get(span.name) ?? {
      name: span.name,
      count: 0,
      totalMs: 0,
      maxMs: 0,
      items: [],
    };
    entry.count += 1;
    entry.totalMs = round(entry.totalMs + span.durationMs);
    entry.maxMs = Math.max(entry.maxMs, span.durationMs);
    entry.items.push({
      at: span.startAt,
      durationMs: span.durationMs,
      ...(span.meta ? { meta: span.meta } : {}),
    });
    map.set(span.name, entry);
  }
  return [...map.values()].sort((a, b) => b.totalMs - a.totalMs);
}

function summarizeStalls(): Record<string, unknown> {
  const stalls = events
    .filter((event) => event.kind === 'stall')
    .map((event) => ({
      at: Number(event['at'] ?? 0),
      durationMs: Number(event['durationMs'] ?? 0),
    }));
  const totalMs = round(stalls.reduce((sum, item) => sum + item.durationMs, 0));
  const maxMs = stalls.reduce((max, item) => Math.max(max, item.durationMs), 0);
  return {
    count: stalls.length,
    totalMs,
    maxMs: round(maxMs),
    top: [...stalls].sort((a, b) => b.durationMs - a.durationMs).slice(0, 10),
  };
}

function summarizeEventLoop(): Record<string, unknown> {
  const samples = events
    .filter((event) => event.kind === 'event-loop')
    .map((event) => ({
      at: Number(event['at'] ?? 0),
      p50: Number(event['p50'] ?? 0),
      p95: Number(event['p95'] ?? 0),
      p99: Number(event['p99'] ?? 0),
      max: Number(event['max'] ?? 0),
    }));
  return {
    samples,
    maxP99: round(samples.reduce((max, item) => Math.max(max, item.p99), 0)),
    maxLag: round(samples.reduce((max, item) => Math.max(max, item.max), 0)),
  };
}

function summarizeProcesses(): Array<Record<string, unknown>> {
  const byPid = new Map<
    number,
    {
      pid: number;
      type: string;
      label?: string;
      samples: number;
      totalCpu: number;
      maxCpu: number;
      maxAt: number;
      peakMemoryMb: number;
    }
  >();
  for (const event of events) {
    if (event.kind !== 'process-cpu') continue;
    const at = Number(event['at'] ?? 0);
    const list = Array.isArray(event['processes'])
      ? (event['processes'] as Array<Record<string, unknown>>)
      : [];
    for (const item of list) {
      const pid = Number(item['pid'] ?? 0);
      const entry = byPid.get(pid) ?? {
        pid,
        type: String(item['type'] ?? 'unknown'),
        ...(typeof item['label'] === 'string' ? { label: item['label'] } : {}),
        samples: 0,
        totalCpu: 0,
        maxCpu: 0,
        maxAt: at,
        peakMemoryMb: 0,
      };
      const cpu = Number(item['cpu'] ?? 0);
      entry.samples += 1;
      entry.totalCpu += cpu;
      if (cpu > entry.maxCpu) {
        entry.maxCpu = cpu;
        entry.maxAt = at;
      }
      entry.peakMemoryMb = Math.max(
        entry.peakMemoryMb,
        Number(item['memoryMb'] ?? 0),
      );
      if (typeof item['label'] === 'string') entry.label = item['label'];
      byPid.set(pid, entry);
    }
  }
  return [...byPid.values()]
    .map((entry) => ({
      ...entry,
      avgCpu: round(entry.samples ? entry.totalCpu / entry.samples : 0),
      maxCpu: round(entry.maxCpu),
    }))
    .sort((a, b) => Number(b['maxCpu']) - Number(a['maxCpu']));
}

interface RendererSummary {
  wcId: number;
  url: string;
  role?: unknown;
  scriptStart?: unknown;
  longTasks: { count: number; totalMs: number; maxMs: number };
  animationFrames: { count: number; totalMs: number; maxMs: number };
  frameGaps: { count: number; maxMs: number };
  inputProbes: { count: number; maxDelayMs: number };
  inputEvents: { count: number; maxDurationMs: number };
  reactCommits: { count: number; totalActualMs: number; maxActualMs: number };
  marks: Array<{ label: string; at: number; data: Record<string, unknown> }>;
}

function summarizeRenderer(): RendererSummary[] {
  const byWc = new Map<number, RendererSummary>();
  for (const event of events) {
    if (event.kind !== 'renderer') continue;
    const wcId = Number(event['wcId'] ?? 0);
    const data =
      event['data'] && typeof event['data'] === 'object'
        ? (event['data'] as Record<string, unknown>)
        : {};
    const entry = byWc.get(wcId) ?? {
      wcId,
      url: String(event['url'] ?? ''),
      longTasks: { count: 0, totalMs: 0, maxMs: 0 },
      animationFrames: { count: 0, totalMs: 0, maxMs: 0 },
      frameGaps: { count: 0, maxMs: 0 },
      inputProbes: { count: 0, maxDelayMs: 0 },
      inputEvents: { count: 0, maxDurationMs: 0 },
      reactCommits: { count: 0, totalActualMs: 0, maxActualMs: 0 },
      marks: [],
    };
    const label = String(data['label'] ?? 'unknown');
    if (data['role'] !== undefined) entry.role = data['role'];
    if (label === 'script.start') entry.scriptStart = data;
    else if (label === 'longtask') {
      const duration = Number(data['durationMs'] ?? 0);
      entry.longTasks.count += 1;
      entry.longTasks.totalMs = round(entry.longTasks.totalMs + duration);
      entry.longTasks.maxMs = round(Math.max(entry.longTasks.maxMs, duration));
    } else if (label === 'long-animation-frame') {
      const duration = Number(data['durationMs'] ?? 0);
      entry.animationFrames.count += 1;
      entry.animationFrames.totalMs = round(
        entry.animationFrames.totalMs + duration,
      );
      entry.animationFrames.maxMs = round(
        Math.max(entry.animationFrames.maxMs, duration),
      );
    } else if (label === 'frame-gap') {
      const gap = Number(data['gapMs'] ?? 0);
      entry.frameGaps.count += 1;
      entry.frameGaps.maxMs = round(Math.max(entry.frameGaps.maxMs, gap));
    } else if (label === 'input-probe') {
      const delay = Number(data['inputDelayMs'] ?? 0);
      entry.inputProbes.count += 1;
      entry.inputProbes.maxDelayMs = round(
        Math.max(entry.inputProbes.maxDelayMs, delay),
      );
    } else if (label === 'input-event') {
      const duration = Number(data['durationMs'] ?? 0);
      entry.inputEvents.count += 1;
      entry.inputEvents.maxDurationMs = round(
        Math.max(entry.inputEvents.maxDurationMs, duration),
      );
    } else if (label === 'react-commit') {
      const actual = Number(data['actualDurationMs'] ?? 0);
      entry.reactCommits.count += 1;
      entry.reactCommits.totalActualMs = round(
        entry.reactCommits.totalActualMs + actual,
      );
      entry.reactCommits.maxActualMs = round(
        Math.max(entry.reactCommits.maxActualMs, actual),
      );
    } else {
      entry.marks.push({
        label,
        at: Number(data['at'] ?? event['at'] ?? 0),
        data,
      });
    }
    byWc.set(wcId, entry);
  }
  return [...byWc.values()];
}

function summarizeIpc(): Record<string, unknown> {
  const records = events
    .filter((event) => event.kind === 'ipc')
    .map((event) => ({
      at: Number(event['at'] ?? 0),
      op: String(event['op'] ?? ''),
      address: String(event['address'] ?? ''),
      action: String(event['action'] ?? ''),
      outcome: String(event['outcome'] ?? ''),
      durationMs: Number(event['durationMs'] ?? 0),
      inputLen: Number(event['inputLen'] ?? 0),
      resultLen: Number(event['resultLen'] ?? 0),
    }));
  const byKey = new Map<
    string,
    {
      key: string;
      count: number;
      totalMs: number;
      maxMs: number;
      errors: number;
    }
  >();
  for (const record of records) {
    const key = `${record.address}/${record.action || record.op}`;
    const entry = byKey.get(key) ?? {
      key,
      count: 0,
      totalMs: 0,
      maxMs: 0,
      errors: 0,
    };
    entry.count += 1;
    entry.totalMs = round(entry.totalMs + record.durationMs);
    entry.maxMs = Math.max(entry.maxMs, record.durationMs);
    if (record.outcome === 'error') entry.errors += 1;
    byKey.set(key, entry);
  }
  const rows = [...byKey.values()].sort((a, b) => b.totalMs - a.totalMs);
  return {
    total: records.length,
    maxDurationMs: round(
      records.reduce((max, item) => Math.max(max, item.durationMs), 0),
    ),
    byAddress: rows.slice(0, 20),
  };
}

function buildSummary(): Record<string, unknown> {
  const marks = events
    .filter((event) => event.kind === 'mark')
    .map((event) => ({
      at: Number(event['at'] ?? 0),
      name: String(event['name'] ?? ''),
      meta: event['meta'],
    }))
    .sort((a, b) => a.at - b.at);
  return {
    startedAt,
    durationMs,
    profileDir,
    spans: summarizeSpans(),
    stalls: summarizeStalls(),
    eventLoop: summarizeEventLoop(),
    processes: summarizeProcesses(),
    renderer: summarizeRenderer(),
    ipc: summarizeIpc(),
    milestones: marks,
  };
}

function printSummary(summary: Record<string, unknown>): void {
  const log = (line: string): void => console.info(`[StartupProfile] ${line}`);
  const stalls = summary['stalls'] as {
    count: number;
    totalMs: number;
    maxMs: number;
  };
  log(
    `主线程停顿(≥${STALL_THRESHOLD_MS}ms): ${stalls.count} 次，合计 ${stalls.totalMs}ms，最长 ${stalls.maxMs}ms`,
  );
  const spans = summary['spans'] as SpanSummary[];
  for (const span of spans.slice(0, 15)) {
    log(
      `span ${span.name}: ${span.count} 次，合计 ${span.totalMs}ms，最长 ${span.maxMs}ms`,
    );
  }
  const processes = summary['processes'] as Array<Record<string, unknown>>;
  for (const item of processes.slice(0, 8)) {
    log(
      `进程 ${String(item['type'])} #${String(item['pid'])}${item['label'] ? ` (${String(item['label'])})` : ''}: 平均 CPU ${String(item['avgCpu'])}%，峰值 ${String(item['maxCpu'])}%`,
    );
  }
  const renderer = summary['renderer'] as RendererSummary[];
  for (const page of renderer) {
    log(
      `渲染页 #${page.wcId} ${page.url}: longtask ${page.longTasks.count} 次(最长 ${page.longTasks.maxMs}ms)，输入等待峰值 ${page.inputProbes.maxDelayMs}ms，事件耗时峰值 ${page.inputEvents.maxDurationMs}ms，React commit ${page.reactCommits.count} 次(最长 ${page.reactCommits.maxActualMs}ms)`,
    );
  }
  const ipc = summary['ipc'] as { total: number; maxDurationMs: number };
  log(`IPC 请求 ${ipc.total} 次，单次最长 ${ipc.maxDurationMs}ms`);
  const milestones = summary['milestones'] as Array<{
    at: number;
    name: string;
  }>;
  const keys = new Set([
    'bootstrap.ready',
    'app.construct.end',
    'window.show',
    'wc.dom-ready',
    'wc.did-finish-load',
    'agent.start.end',
    'agent.ready',
    'bootstrap.completed',
    'sessions.initial-load.completed',
    'sessions.resources.published',
  ]);
  for (const mark of milestones) {
    if (!keys.has(mark.name)) continue;
    log(`+${mark.at - startedAt}ms ${mark.name}`);
  }
}

/** 结束采集：停止采样与 trace，落盘 timeline / summary。幂等。 */
export function finishStartupProfile(): Promise<void> {
  if (finishing) return finishing;
  finishing = (async () => {
    if (!active) return;
    active = false;
    stopMonitors();
    if (tracing) {
      tracing = false;
      try {
        await contentTracing.stopRecording(join(profileDir, 'trace.json'));
      } catch (error) {
        console.warn('[StartupProfile] trace 停止失败', error);
      }
    }
    const summary = buildSummary();
    try {
      const ordered = [...events].sort((a, b) => a.at - b.at);
      writeFileSync(
        join(profileDir, 'timeline.jsonl'),
        `${ordered.map((event) => JSON.stringify(event)).join('\n')}\n`,
        'utf-8',
      );
      writeFileSync(
        join(profileDir, 'summary.json'),
        `${JSON.stringify(summary, null, 2)}\n`,
        'utf-8',
      );
    } catch (error) {
      console.warn('[StartupProfile] 写入失败', error);
    }
    printSummary(summary);
    console.info(`[StartupProfile] 已保存：${profileDir}`);
    spans = [];
    events = [];
  })();
  return finishing;
}
