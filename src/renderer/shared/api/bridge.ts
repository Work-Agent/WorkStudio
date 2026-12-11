import '@work-studio/sdk/global';
/** workStudio 访问与资源订阅：每个模块只订阅自己消费的资源。 */
import { useEffect, useState } from 'react';
import type { WorkStudioBridge, DomainUpdate } from '@work-studio/sdk';

export function workStudio(): WorkStudioBridge | undefined {
  return typeof window !== 'undefined' ? window.workStudio : undefined;
}

/** 当前窗口绑定的工作区；宿主未注入时退回当前工作区。 */
export function useWorkspaceId(): string | null {
  return workStudio()?.workspaceId ?? null;
}

/**
 * 订阅是页面级的（bridge 只按 viewId 记账），同一地址可能被多个组件消费：
 * 按地址共享一份 watch，最后一个消费者卸载时才真正退订——否则挂载在
 * 条件分支里的组件一卸载，就会把常驻组件的更新一并掐断。
 */
interface ResourceWatch {
  /** 消费者数量：归零才 release。 */
  count: number;
  /** 已合并 patch 的规范值；未收到首次快照时为 undefined。 */
  value: unknown;
  /** 值变化时通知各组件重新读取。 */
  listeners: Set<() => void>;
  release: () => void;
}

const watches = new Map<string, ResourceWatch>();

function watchKey(domain: string, resource: string): string {
  return `${domain}\u0000${resource}`;
}

/** 数组整体替换，对象浅合并；null / undefined 不覆盖已有值。 */
function merge(current: unknown, data: unknown): unknown {
  if (data === null || data === undefined) return current;
  if (Array.isArray(data)) return data;
  if (
    typeof data === 'object' &&
    typeof current === 'object' &&
    current !== null
  ) {
    return { ...current, ...(data as Record<string, unknown>) };
  }
  return data;
}

function retain(
  bridge: WorkStudioBridge,
  domain: string,
  resource: string,
  retryMissing: boolean,
): ResourceWatch {
  const key = watchKey(domain, resource);
  const existing = watches.get(key);
  if (existing) return existing;

  const watch: ResourceWatch = {
    count: 0,
    value: undefined,
    listeners: new Set(),
    release: () => undefined,
  };
  const notify = (): void => {
    for (const listener of watch.listeners) listener();
  };
  const apply = (data: unknown): void => {
    watch.value = merge(watch.value, data);
    notify();
  };

  const offUpdate = bridge.onUpdate((update: DomainUpdate) => {
    if (update.domain !== domain || update.resource !== resource) return;
    // event 是一次性事件，不进投影。
    if (update.type === 'event') return;
    apply(update.data);
  });
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  watch.release = () => {
    if (retryTimer) clearTimeout(retryTimer);
    offUpdate();
    bridge.unsubscribe(domain, resource);
    watches.delete(key);
  };
  watches.set(key, watch);

  const subscribe = (attemptsLeft: number): void => {
    void bridge
      .subscribe(domain, resource)
      .then((data) => {
        // 期间最后一个消费者已退订：不再回写，避免复活半死的 watch。
        if (watches.get(key) !== watch) return;
        if (data == null && attemptsLeft > 0) {
          retryTimer = setTimeout(() => subscribe(attemptsLeft - 1), 150);
          return;
        }
        apply(data);
      })
      .catch(() => undefined);
  };
  subscribe(retryMissing ? 40 : 0);
  return watch;
}

export function useResource<T>(
  domain: string,
  resource: string | null,
  initial: T,
): T {
  return useResourceReady(domain, resource, initial).value;
}

/**
 * 同 useResource，额外给出「是否已收到首份快照」。
 * 用于区分「确实为空」与「订阅尚未返回」——例如启动时恢复默认视图，
 * 不能在快照到达前就把空数组当作没有视图。
 */
export function useResourceReady<T>(
  domain: string,
  resource: string | null,
  initial: T,
  retryMissing = false,
): { value: T; ready: boolean } {
  const [value, setValue] = useState<T>(initial);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const bridge = workStudio();
    if (!bridge || !resource) return;
    setReady(false);
    const watch = retain(bridge, domain, resource, retryMissing);
    watch.count += 1;
    const sync = (): void => {
      if (watch.value === undefined) return;
      setValue(watch.value as T);
      setReady(true);
    };
    watch.listeners.add(sync);
    // 后来者立刻对齐已有投影，不必等下一次发布。
    sync();
    return () => {
      watch.listeners.delete(sync);
      watch.count -= 1;
      if (watch.count <= 0) watch.release();
    };
  }, [domain, resource, retryMissing]);
  return { value, ready };
}

export async function command<T>(
  domain: string,
  resource: string,
  action: string,
  input?: unknown,
): Promise<T> {
  const bridge = workStudio();
  if (!bridge) throw new Error('workStudio is unavailable');
  const result = await bridge.command<T>(domain, resource, action, input);
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
}
