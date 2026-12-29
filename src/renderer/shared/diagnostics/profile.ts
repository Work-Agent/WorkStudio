/**
 * 渲染层启动诊断（Batch 0）。
 *
 * 由主进程通过 preload 参数 `--wa-startup-profile` 注入的全局开关驱动；
 * 未开启时不安装任何监听器、不套 Profiler、不输出日志，行为与未接入时一致。
 * 采集结果以 console 消息回传主进程，由主进程合并进启动时间线。
 */
import type { ProfilerOnRenderCallback } from 'react';

export const RENDERER_PROFILE_PREFIX = '[StartupProfile:renderer]';

interface ProfileWindow {
  __waStartupProfile?: boolean;
}

interface EventTimingEntry extends PerformanceEntry {
  processingStart?: number;
  processingEnd?: number;
  interactionId?: number;
}

interface AnimationFrameEntry extends PerformanceEntry {
  blockingDuration?: number;
}

let active = false;
let role = 'renderer';

function profileEnabled(): boolean {
  return (
    typeof window !== 'undefined' &&
    (window as unknown as ProfileWindow).__waStartupProfile === true
  );
}

function round(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : 0;
}

function epochOf(time: number): number {
  return Math.round(performance.timeOrigin + time);
}

function emit(label: string, data: Record<string, unknown> = {}): void {
  if (!active) return;
  try {
    console.info(
      `${RENDERER_PROFILE_PREFIX} ${JSON.stringify({ role, label, at: Date.now(), ...data })}`,
    );
  } catch {
    /* 诊断不得影响页面 */
  }
}

export function startupProfileEnabled(): boolean {
  return profileEnabled();
}

/** 页面引导阶段打点（主进程据此对齐首帧/交互时间线）。 */
export function profileRendererMark(
  label: string,
  data: Record<string, unknown> = {},
): void {
  emit(label, data);
}

/** 在页面入口模块顶层调用一次；未开启时直接返回。 */
export function startRendererProfile(pageRole: string): void {
  if (active || !profileEnabled()) return;
  active = true;
  role = pageRole;
  emit('script.start', {
    readyState: document.readyState,
    perfNow: round(performance.now()),
    originMs: Math.round(performance.timeOrigin),
  });
  if (document.readyState === 'complete') {
    emit('document.ready', { perfNow: round(performance.now()) });
  } else {
    document.addEventListener(
      'DOMContentLoaded',
      () => emit('document.ready', { perfNow: round(performance.now()) }),
      { once: true },
    );
    window.addEventListener(
      'load',
      () =>
        emit('window.load', {
          readyState: document.readyState,
          perfNow: round(performance.now()),
        }),
      { once: true },
    );
  }
  observeLongTasks();
  observeEventTiming();
  observeLongAnimationFrames();
  installInputProbe();
  installFrameSampler();
}

function observeLongTasks(): void {
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        emit('longtask', {
          start: epochOf(entry.startTime),
          startMs: round(entry.startTime),
          durationMs: round(entry.duration),
        });
      }
    });
    observer.observe({
      type: 'longtask',
      buffered: true,
    } as unknown as PerformanceObserverInit);
  } catch {
    /* 运行环境不支持 longtask */
  }
}

function observeEventTiming(): void {
  try {
    const observer = new PerformanceObserver((list) => {
      for (const raw of list.getEntries()) {
        const entry = raw as EventTimingEntry;
        emit('input-event', {
          name: entry.name,
          start: epochOf(entry.startTime),
          durationMs: round(entry.duration),
          processingStartMs:
            entry.processingStart === undefined
              ? undefined
              : round(entry.processingStart - entry.startTime),
          processingDurationMs:
            entry.processingStart === undefined ||
            entry.processingEnd === undefined
              ? undefined
              : round(entry.processingEnd - entry.processingStart),
          interactionId: entry.interactionId,
        });
      }
    });
    observer.observe({
      type: 'event',
      buffered: true,
      durationThreshold: 16,
    } as unknown as PerformanceObserverInit);
  } catch {
    /* 运行环境不支持 event timing */
  }
}

function observeLongAnimationFrames(): void {
  try {
    const observer = new PerformanceObserver((list) => {
      for (const raw of list.getEntries()) {
        const entry = raw as AnimationFrameEntry;
        emit('long-animation-frame', {
          start: epochOf(entry.startTime),
          durationMs: round(entry.duration),
          blockingDurationMs: round(entry.blockingDuration ?? 0),
        });
      }
    });
    observer.observe({
      type: 'long-animation-frame',
      buffered: true,
    } as unknown as PerformanceObserverInit);
  } catch {
    /* 运行环境不支持 long-animation-frame */
  }
}

/**
 * 输入等待探针：事件派发时 `performance.now() - event.timeStamp` 即事件在
 * 队列中等待主线程的时间；click 再追两帧测「点击 → 绘制」延迟。
 */
function installInputProbe(): void {
  const types = ['pointerdown', 'click', 'keydown'] as const;
  for (const type of types) {
    window.addEventListener(
      type,
      (event) => {
        if (!active) return;
        const inputDelay = Math.max(0, performance.now() - event.timeStamp);
        emit('input-probe', {
          eventType: type,
          inputDelayMs: round(inputDelay),
          perfNow: round(performance.now()),
        });
        if (type !== 'click') return;
        const clickedAt = performance.now();
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            emit('click-to-frame', {
              latencyMs: round(performance.now() - clickedAt),
            });
          });
        });
      },
      { capture: true, passive: true },
    );
  }
}

function installFrameSampler(): void {
  let last = performance.now();
  const tick = (): void => {
    const now = performance.now();
    const gap = now - last;
    last = now;
    if (active) {
      if (gap > 50) {
        emit('frame-gap', {
          start: epochOf(now - gap),
          gapMs: round(gap),
        });
      }
      requestAnimationFrame(tick);
    }
  };
  requestAnimationFrame(tick);
}

/** React Profiler 回调：未开启时返回 undefined，调用方不套 Profiler。 */
export function createReactProfilerCallback(
  componentId: string,
): ProfilerOnRenderCallback | undefined {
  if (!startupProfileEnabled()) return undefined;
  return (id, phase, actualDuration, baseDuration, startTime, commitTime) => {
    emit('react-commit', {
      component: componentId,
      profilerId: String(id ?? componentId),
      phase,
      actualDurationMs: round(actualDuration),
      baseDurationMs: round(baseDuration),
      start: epochOf(startTime),
      commit: epochOf(commitTime),
    });
  };
}
