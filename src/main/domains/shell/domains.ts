/**
 * shell 服务的 resources：
 * windows · views · view/<id> · layout · pages · appearance · interaction ·
 * menu · dialogs · notices。
 *
 * Domain 是服务边界；每个 resource 对应窗口、视图、布局、对话框等聚合/读模型。
 * 这里不出现 Electron 对象，也不依赖 App。
 */

import { isAbsolute } from 'node:path';
import type {
  PluginView,
  PluginViewCloseReason,
  PluginViewEvent,
} from '@work-studio/sdk';
import { isSplitMode } from '../../../shared/layout.ts';
import type { AppearanceSettings } from '../../../shared/appearance.ts';
import { resolveAppearance } from '../../../shared/appearance.ts';
import type { ViewType } from '../../contract.ts';
import { CallFailure } from '../../contract.ts';
import { createLog } from '../../log.ts';
import {
  groupViews,
  parsePluginUrl,
  workUrl,
  type ViewMenuAnchor,
} from '../../../shared/pages.ts';
import type { Protocols } from '../../protocols.ts';
import type { PluginFiles } from '../../plugin/files.ts';
import { logBus } from '../../log.ts';
import type { ShellHost, ViewOpenInput } from './native.ts';
import { describeLocalFile } from './local-files.ts';
import type { ViewEvents } from './view-events.ts';
import type {
  InteractionPreview,
  LayoutSnapshot,
} from '../../../shared/types.ts';
import {
  beginInteraction,
  commitInteraction,
  computeLayout,
  previewInteraction,
  type InteractionInput,
  type InteractionSession,
  type NativeScene,
} from './interaction.ts';
import { DEFAULT_UI } from './layout.ts';
import type { Origin } from '../../contract.ts';
import type { CommandInput } from '../../registry/command.ts';
import type { DomainRegistry } from '../../registry/registry.ts';

// ─── window ──────────────────────────────────────────────────

export interface WindowRecord {
  id: string;
  workspaceId: string;
  active: boolean;
  visible?: boolean;
}

export interface WindowState {
  readonly records: Map<string, WindowRecord>;
}

export function createWindowState(): WindowState {
  return { records: new Map() };
}

export function defineWindowsResource(
  registry: DomainRegistry,
  state: WindowState,
  host?: ShellHost,
  onOpened?: (windowId: string) => void,
): void {
  const resource = registry.define('shell').resource('windows');
  resource.snapshot(() => {
    const windows = host?.listWindows() ?? [...state.records.values()];
    return {
      active: windows.find((item) => item.active)?.id ?? null,
      windows,
    };
  });
  resource.command('open', {
    summary: '打开工作区窗口',
    args: {
      workspaceId: { type: 'string', required: true },
      sourceId: { type: 'string' },
      newWindow: { type: 'boolean' },
    },
    run: (input, ctx) => {
      const workspaceId = String(input.workspaceId);
      const sourceId =
        ctx.origin.type === 'view'
          ? ctx.origin.workspaceId
          : typeof input.sourceId === 'string'
            ? input.sourceId
            : undefined;
      const record = host?.openWindow(
        workspaceId,
        sourceId,
        input.newWindow === true,
      ) ?? {
        id: workspaceId,
        workspaceId,
        active: true,
      };
      for (const [id, item] of state.records) {
        state.records.set(id, { ...item, active: id === record.id });
      }
      state.records.set(record.id, record);
      onOpened?.(record.id);
      resource.publish();
      return state.records.get(record.id) ?? record;
    },
  });
  resource.command('focus', {
    summary: '聚焦窗口',
    args: { id: { type: 'string', required: true } },
    run: (input) => {
      const id = String(input.id);
      host?.focusWindow(id);
      for (const [key, item] of state.records) {
        state.records.set(key, { ...item, active: key === id });
      }
      resource.publish();
      return state.records.get(id) ?? null;
    },
  });
  resource.command('close', {
    summary: '关闭窗口',
    args: { id: { type: 'string', required: true } },
    run: (input) => {
      const id = String(input.id);
      host?.closeWindow(id);
      state.records.delete(id);
      resource.publish();
      return null;
    },
  });
}

// ─── logs ────────────────────────────────────────────────────

/**
 * 日志投影：主进程日志的有界环形缓冲 + 打开日志窗。
 *
 * 推送按 200ms 合并：日志是高频来源，逐条 publish 会把整个快照推爆。
 */
export function defineLogsResource(
  registry: DomainRegistry,
  host?: ShellHost,
): () => void {
  const resource = registry.define('shell').resource('logs');
  resource.snapshot(() => ({ entries: logBus.list() }));
  resource.command('clear', {
    summary: '清空日志',
    args: {},
    run: () => {
      logBus.clear();
      resource.publish();
      return null;
    },
  });
  resource.command('open', {
    summary: '打开日志窗口',
    args: {},
    run: () => {
      host?.openLogsWindow();
      return null;
    },
  });
  let timer: ReturnType<typeof setTimeout> | null = null;
  const off = logBus.onRecord(() => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      resource.publish();
    }, 200);
  });
  return () => {
    if (timer) clearTimeout(timer);
    timer = null;
    off();
  };
}

// ─── view ────────────────────────────────────────────────────

/**
 * 该在哪个窗口打开视图：发起方有工作区就用它（窗口与工作区 1:1），
 * 没有来源（服务命令、托盘等）才回落到当前活动窗口。
 */
export function activeWindowId(
  registry: DomainRegistry,
  origin?: Origin,
): string | null {
  const fromOrigin =
    origin && 'workspaceId' in origin ? origin.workspaceId : undefined;
  if (fromOrigin) return fromOrigin;
  const state = registry.snapshot({
    domain: 'shell',
    resource: 'windows',
  }) as { active?: string | null } | null;
  return state?.active ?? null;
}

/** 标签标题上限：只防异常输入撑爆界面，不限制正常短标题。 */
const MAX_VIEW_TITLE_LENGTH = 120;

export interface ViewRecord {
  loading?: boolean;
  id: string;
  type: ViewType;
  title: string;
  url?: string;
  active: boolean;
  dirty: boolean;
  pinned: boolean;
}

export interface ViewState {
  /** windowId → viewId → 记录；窗口与工作区 1:1。 */
  readonly records: Map<string, Map<string, ViewRecord>>;
}

export function createViewState(): ViewState {
  return { records: new Map() };
}

/** 标签摘要：生命周期事件与标签列表共用的最小投影。 */
export function summarizeView(
  windowId: string,
  record: ViewRecord,
): PluginView {
  return {
    id: record.id,
    windowId,
    viewType: record.type,
    title: record.title,
    ...(record.url ? { url: record.url } : {}),
    active: record.active,
    dirty: record.dirty,
    pinned: record.pinned,
    loading: record.loading === true,
  };
}

/**
 * 关闭命令可声明的发起方。
 *
 * 原因由调用方显式给出，不由请求来源反推：浏览器能力以服务身份代发视图命令，
 * 标签栏本身也是视图。页面关自己是 `page`，宿主销毁是 `host`，都不走命令参数。
 */
const CLOSE_REASONS = ['user', 'agent', 'plugin'] as const;

function closeReasonOf(input: CommandInput): PluginViewCloseReason {
  const reason = input.reason;
  if (reason !== 'user' && reason !== 'agent' && reason !== 'plugin') {
    throw new CallFailure('invalid', '关闭视图必须声明发起方 reason');
  }
  return reason;
}

const closeReasonArg = { enum: CLOSE_REASONS };

export function viewsResourceName(windowId: string): string {
  return `${windowId}/views`;
}

export function viewResourceName(windowId: string, viewId: string): string {
  return `${windowId}/view/${viewId}`;
}

export function defineViewsResources(
  registry: DomainRegistry,
  state: ViewState,
  host: ShellHost | undefined,
  events: ViewEvents,
  onActiveViewChanged?: (windowId: string) => void,
): { ensure: (windowId: string) => void; remove: (windowId: string) => void } {
  const recordsOf = (windowId: string): Map<string, ViewRecord> => {
    let records = state.records.get(windowId);
    if (!records) {
      records = new Map();
      state.records.set(windowId, records);
    }
    return records;
  };

  const closedOffs = new Map<string, () => void>();

  /**
   * 视图资源的发布入口：只发，不建。
   *
   * 资源只能由 `ensureViewResource` 登记快照与命令；任何别处 `resource(name)`
   * 都会先造出一个没有快照、没有命令的空资源，让 ensure 提前短路。
   */
  const publishViewResource = (windowId: string, viewId: string): void => {
    registry
      .define('shell')
      .resourceOf(viewResourceName(windowId, viewId))
      ?.publish();
  };

  const ensureViewResource = (windowId: string, viewId: string): void => {
    const domain = registry.define('shell');
    const name = viewResourceName(windowId, viewId);
    if (domain.resourceOf(name)) return;
    const resource = domain.resource(name);
    resource.snapshot(() => recordsOf(windowId).get(viewId) ?? null);
    resource.command('loaded', {
      summary: '页面加载完成',
      args: {},
      run: () => recordsOf(windowId).get(viewId) ?? null,
    });
    resource.command('dirty', {
      summary: '上报脏态',
      args: { dirty: { type: 'boolean', required: true } },
      run: (input) => {
        const record = recordsOf(windowId).get(viewId);
        if (!record) {
          throw new CallFailure('not_found', `视图不存在：${viewId}`);
        }
        const dirty = input.dirty === true;
        host?.setViewDirty(windowId, viewId, dirty);
        const next = { ...record, dirty };
        recordsOf(windowId).set(viewId, next);
        resource.patch({ dirty: next.dirty });
        domain.resourceOf(viewsResourceName(windowId))?.publish();
        if (record.dirty !== dirty) {
          events.emit([
            {
              type: 'updated',
              view: summarizeView(windowId, next),
              changed: ['dirty'],
            },
          ]);
        }
        return next;
      },
    });
    resource.command('navigate', {
      summary: '页面请求导航',
      args: { url: { type: 'string', required: true } },
      run: (input) => {
        const record = recordsOf(windowId).get(viewId);
        if (!record) {
          throw new CallFailure('not_found', `视图不存在：${viewId}`);
        }
        const url = String(input.url);
        host?.navigateView(windowId, viewId, url);
        const next = { ...record, url };
        recordsOf(windowId).set(viewId, next);
        resource.patch({ url: next.url });
        if (record.url !== url) {
          events.emit([
            {
              type: 'updated',
              view: summarizeView(windowId, next),
              changed: ['address'],
            },
          ]);
        }
        return next;
      },
    });
    resource.command('reload', {
      summary: '重新加载页面',
      args: {},
      run: () => {
        if (!host) throw new CallFailure('failed', '视图宿主未接入');
        host.reloadView(windowId, viewId);
        return null;
      },
    });
  };

  const define = (windowId: string): void => {
    const domain = registry.define('shell');
    const name = viewsResourceName(windowId);
    if (domain.resourceOf(name)) return;
    const records = recordsOf(windowId);
    const list = domain.resource(name);
    list.snapshot(() => [...records.values()]);
    // 组内页面保持相邻，关闭组内最早打开的一页也不会改变其余标签的位置。
    const applyOrder = (groups: ViewRecord[][]) => {
      records.clear();
      for (const group of groups)
        for (const view of group) records.set(view.id, view);
    };
    // 每个窗口独立维护访问顺序，末尾是最近访问的标签。
    const recent = new Set<string>();
    // 一次命令里的变更合成一批投递：批量关闭在同一次投递里发完。
    const pending: PluginViewEvent[] = [];
    const flush = (): void => {
      events.emit(pending.splice(0));
    };
    const activate = (id: string): void => {
      const target = records.get(id);
      if (!target) return;
      if (!target.active) {
        recent.delete(id);
        recent.add(id);
        for (const [key, record] of records) {
          const active = key === id;
          if (record.active === active) continue;
          const next = { ...record, active };
          records.set(key, next);
          publishViewResource(windowId, key);
          host?.notifyViewVisibility(windowId, key, active);
          pending.push({
            type: active ? 'activated' : 'deactivated',
            view: summarizeView(windowId, next),
          });
        }
      }
      // 连点当前页也代表一次新的选择，迟到的打开请求不能覆盖它。
      if (host)
        host.activateView(windowId, id, () => onActiveViewChanged?.(windowId));
      else onActiveViewChanged?.(windowId);
    };

    /** 关标签即释放它打开的资源：`closeRef` 才会被走到。 */
    const releaseRef = (
      url: string | undefined,
      viewWindowId: string,
    ): void => {
      const ref = url ? parsePluginUrl(url)?.ref : undefined;
      if (!ref) return;
      void registry.dispatchCommand(
        { domain: 'workspace', resource: 'registry' },
        'closeRef',
        { ref, workspaceId: viewWindowId },
        {
          origin: { type: 'service', id: 'shell' },
          changed: (target, type) => registry.changed(target, type),
          log: createLog('shell'),
        },
      );
    };

    // 手动、批量、页面自关共用一次收尾。先摘掉记录，原生关闭通知不会重复选页。
    // 关闭事件只在这里产生：发起方由入口显式给出，不由请求来源反推。
    const closeViews = (ids: string[], reason: PluginViewCloseReason): void => {
      const order = [...records.keys()];
      const current = order.find((id) => records.get(id)?.active);
      for (const id of ids) {
        const record = records.get(id);
        if (!record) continue;
        records.delete(id);
        recent.delete(id);
        domain.remove(viewResourceName(windowId, id));
        pending.push({
          type: 'closed',
          view: summarizeView(windowId, record),
          reason,
        });
        host?.closeView(windowId, id, reason);
        releaseRef(record.url, windowId);
      }
      if (!records.size) {
        const welcome = host?.openWelcome(windowId);
        if (welcome) {
          records.set(welcome.id, welcome);
          ensureViewResource(windowId, welcome.id);
          pending.push({
            type: 'opened',
            view: summarizeView(windowId, welcome),
          });
          activate(welcome.id);
        }
      } else if (!current || !records.has(current)) {
        const index = current ? order.indexOf(current) : -1;
        const next =
          [...recent].at(-1) ??
          order.slice(index + 1).find((id) => records.has(id)) ??
          order
            .slice(0, index)
            .reverse()
            .find((id) => records.has(id));
        if (next) activate(next);
      }
      list.publish();
      flush();
    };
    if (host) {
      closedOffs.set(
        windowId,
        host.onViewClosed((closedWindow, id) => {
          if (closedWindow === windowId && records.has(id)) {
            closeViews([id], 'host');
          }
        }),
      );
    }

    list.command('open', {
      summary: '打开内容视图',
      args: {
        id: { type: 'string', required: true },
        type: { type: 'string', required: true },
        title: { type: 'string' },
        url: { type: 'string' },
        /**
         * 标签已存在时只激活、不跟随新 URL 导航。
         * 插件主动打开自己的页面时用：页面状态不能因为重复打开被重置，
         * 新参数由插件的事件通道同步。缺省沿用导航行为。
         */
        activateOnly: { type: 'boolean' },
        background: { type: 'boolean' },
      },
      run: (input) => {
        const id = String(input.id);
        const existing = records.get(id);
        const foreground = input.background !== true || records.size === 0;
        if (existing) {
          // 同一 contentPath 再次打开时，用新 URL（如 locator）导航已有页面，
          // 并跟上列表标题（重命名 / 列表项名称变化）。
          const url = typeof input.url === 'string' ? input.url : undefined;
          const title =
            typeof input.title === 'string' ? input.title : undefined;
          const navigates =
            input.activateOnly !== true &&
            url !== undefined &&
            url !== existing.url;
          const renames = title !== undefined && title !== existing.title;
          if (navigates || renames) {
            if (navigates) host?.navigateView(windowId, id, url);
            const next: ViewRecord = {
              ...existing,
              ...(navigates ? { url } : {}),
              ...(renames ? { title } : {}),
            };
            records.set(id, next);
            publishViewResource(windowId, id);
            // 标签已存在：只报告变了什么，不重发 opened。
            pending.push({
              type: 'updated',
              view: summarizeView(windowId, next),
              changed: [
                ...(navigates ? (['address'] as const) : []),
                ...(renames ? (['title'] as const) : []),
              ],
            });
          }
          if (foreground) activate(id);
          list.publish();
          flush();
          return records.get(id) ?? existing;
        }
        const openInput: ViewOpenInput = {
          id,
          onLoading: (loading) => {
            const record = records.get(id);
            if (!record || Boolean(record.loading) === loading) return;
            const next = { ...record, loading };
            records.set(id, next);
            publishViewResource(windowId, id);
            list.publish();
            events.emit([
              {
                type: 'updated',
                view: summarizeView(windowId, next),
                changed: ['loading'],
              },
            ]);
          },
          type: input.type as ViewType,
          title: typeof input.title === 'string' ? input.title : id,
          ...(typeof input.url === 'string' ? { url: input.url } : {}),
        };
        const record: ViewRecord = host
          ? host.openView(windowId, openInput)
          : {
              id,
              type: openInput.type,
              title: openInput.title,
              ...(openInput.url ? { url: openInput.url } : {}),
              active: false,
              dirty: false,
              pinned: false,
            };
        records.set(record.id, record);
        if (record.url?.startsWith('plugin://'))
          applyOrder(groupViews(records.values()));
        // 先登记快照与命令，再切激活：activate 只发布已有资源，不会建空资源。
        ensureViewResource(windowId, record.id);
        pending.push({ type: 'opened', view: summarizeView(windowId, record) });
        if (foreground) activate(record.id);
        else publishViewResource(windowId, record.id);
        list.publish();
        flush();
        return records.get(id);
      },
    });
    list.command('address', {
      summary: '更新视图地址与标题（不导航）',
      args: {
        url: { type: 'string', required: true },
        title: { type: 'string' },
      },
      run: (input, ctx) => {
        if (ctx.origin.type !== 'view') {
          throw new CallFailure('invalid', '只有页面可以更新自身地址');
        }
        const id = ctx.origin.viewId;
        const record = records.get(id);
        if (!record) {
          throw new CallFailure('not_found', `视图不存在：${id}`);
        }
        const next: ViewRecord = {
          ...record,
          url: String(input.url),
          ...(typeof input.title === 'string' ? { title: input.title } : {}),
        };
        records.set(id, next);
        registry
          .define('shell')
          .resourceOf(viewResourceName(windowId, id))
          ?.patch({ url: next.url, title: next.title });
        list.publish();
        const changed = [
          ...(next.url !== record.url ? (['address'] as const) : []),
          ...(next.title !== record.title ? (['title'] as const) : []),
        ];
        if (changed.length) {
          pending.push({
            type: 'updated',
            view: summarizeView(windowId, next),
            changed,
          });
        }
        flush();
        return next;
      },
    });
    list.command('title', {
      summary: '更新当前视图的标签标题（不导航）',
      args: {
        title: { type: 'string', required: true },
      },
      run: (input, ctx) => {
        if (ctx.origin.type !== 'view') {
          throw new CallFailure('invalid', '只有页面可以更新自身标题');
        }
        const id = ctx.origin.viewId;
        const record = records.get(id);
        if (!record) {
          throw new CallFailure('not_found', `视图不存在：${id}`);
        }
        const title = String(input.title).trim();
        if (!title) throw new CallFailure('invalid', '标题不能为空');
        if (title.length > MAX_VIEW_TITLE_LENGTH) {
          throw new CallFailure('invalid', '标题过长');
        }
        const next: ViewRecord = { ...record, title };
        records.set(id, next);
        // 只改标签标题：地址与页面状态都不动。
        registry
          .define('shell')
          .resourceOf(viewResourceName(windowId, id))
          ?.patch({ title });
        list.publish();
        if (next.title !== record.title) {
          pending.push({
            type: 'updated',
            view: summarizeView(windowId, next),
            changed: ['title'],
          });
        }
        flush();
        return next;
      },
    });
    list.command('activate', {
      summary: '切换当前视图',
      args: { id: { type: 'string', required: true } },
      run: (input) => {
        const target = String(input.id);
        if (!records.has(target)) {
          throw new CallFailure('not_found', `视图不存在：${target}`);
        }
        activate(target);
        list.publish();
        flush();
        return [...records.values()];
      },
    });
    list.command('close', {
      summary: '关闭视图',
      args: {
        id: { type: 'string', required: true },
        reason: closeReasonArg,
      },
      run: (input) => {
        const id = String(input.id);
        const reason = closeReasonOf(input);
        if (records.has(id)) closeViews([id], reason);
        return null;
      },
    });
    list.command('closeSelf', {
      summary: '关闭当前视图',
      args: {},
      run: (_input, ctx) => {
        if (ctx.origin.type !== 'view') {
          throw new CallFailure('invalid', '只有页面可以关闭自身');
        }
        const id = ctx.origin.viewId;
        // 等命令响应先回到页面，再关闭它所在的视图。
        setTimeout(() => {
          if (records.has(id)) closeViews([id], 'page');
        }, 0);
        return null;
      },
    });
    list.command('pin', {
      summary: '固定 / 取消固定视图',
      args: { id: { type: 'string', required: true } },
      run: (input) => {
        const id = String(input.id);
        const record = records.get(id);
        if (!record) {
          throw new CallFailure('not_found', `视图不存在：${id}`);
        }
        const next = { ...record, pinned: !record.pinned };
        records.set(id, next);
        publishViewResource(windowId, id);
        list.publish();
        pending.push({
          type: 'updated',
          view: summarizeView(windowId, next),
          changed: ['pinned'],
        });
        flush();
        return next;
      },
    });
    list.command('closeOthers', {
      summary: '关闭其他视图',
      args: { id: { type: 'string', required: true }, reason: closeReasonArg },
      run: (input) => {
        const keep = String(input.id);
        const reason = closeReasonOf(input);
        if (!records.has(keep)) return [...records.values()];
        closeViews(
          [...records.keys()].filter((id) => id !== keep),
          reason,
        );
        return [...records.values()];
      },
    });
    list.command('closeLeft', {
      summary: '关闭左侧视图',
      args: { id: { type: 'string', required: true }, reason: closeReasonArg },
      run: (input) => closeSide(String(input.id), 'left', closeReasonOf(input)),
    });
    list.command('closeRight', {
      summary: '关闭右侧视图',
      args: { id: { type: 'string', required: true }, reason: closeReasonArg },
      run: (input) =>
        closeSide(String(input.id), 'right', closeReasonOf(input)),
    });
    list.command('closeAll', {
      summary: '关闭全部视图',
      args: { reason: closeReasonArg },
      run: (input) => {
        closeViews([...records.keys()], closeReasonOf(input));
        return [...records.values()];
      },
    });
    list.command('move', {
      summary: '移动视图顺序',
      args: {
        fromId: { type: 'string', required: true },
        toId: { type: 'string', required: true },
      },
      run: (input) => {
        const fromId = String(input.fromId);
        const toId = String(input.toId);
        const groups = groupViews(records.values());
        const fromIndex = groups.findIndex((group) =>
          group.some((v) => v.id === fromId),
        );
        const toIndex = groups.findIndex((group) =>
          group.some((v) => v.id === toId),
        );
        if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex)
          return [...records.values()];
        const [group] = groups.splice(fromIndex, 1);
        if (!group) return [...records.values()];
        groups.splice(toIndex, 0, group);
        applyOrder(groups);
        list.publish();
        return [...records.values()];
      },
    });
    list.command('goBack', {
      summary: '后退',
      args: { id: { type: 'string', required: true } },
      run: (input) => {
        const id = String(input.id);
        const record = records.get(id);
        if (!record) {
          throw new CallFailure('not_found', `视图不存在：${id}`);
        }
        // 历史回退是异步的：地址由宿主的 did-navigate 回报，这里不猜。
        host?.goBack(windowId, id);
        return record;
      },
    });
    list.command('goForward', {
      summary: '前进',
      args: { id: { type: 'string', required: true } },
      run: (input) => {
        const id = String(input.id);
        const record = records.get(id);
        if (!record) {
          throw new CallFailure('not_found', `视图不存在：${id}`);
        }
        host?.goForward(windowId, id);
        return record;
      },
    });
    list.command('runAction', {
      summary: '执行视图动作',
      args: { id: { type: 'string', required: true } },
      run: () => null,
    });

    function closeSide(
      id: string,
      side: 'left' | 'right',
      reason: PluginViewCloseReason,
    ): ViewRecord[] {
      const groups = groupViews(records.values());
      const index = groups.findIndex((group) => group.some((v) => v.id === id));
      if (index < 0) return [...records.values()];
      const closing =
        side === 'left' ? groups.slice(0, index) : groups.slice(index + 1);
      closeViews(
        closing.flat().map((view) => view.id),
        reason,
      );
      return [...records.values()];
    }
  };

  return {
    ensure: (windowId: string) => {
      recordsOf(windowId);
      define(windowId);
    },
    remove: (windowId: string) => {
      closedOffs.get(windowId)?.();
      closedOffs.delete(windowId);
      const records = state.records.get(windowId);
      if (records) {
        for (const viewId of records.keys()) {
          registry.define('shell').remove(viewResourceName(windowId, viewId));
        }
      }
      state.records.delete(windowId);
      registry.define('shell').remove(viewsResourceName(windowId));
    },
  };
}

// ─── layout ──────────────────────────────────────────────────

export interface SceneState {
  sidebarCollapsed?: boolean;
  splitMode?: import('../../../shared/layout.ts').SplitMode;
  aiOpen?: boolean;
  aiFloating?: boolean;
  paneWidths?: { left: number; right: number };
  floating?: LayoutSnapshot['assistantFloating'] | null;
}

export interface LayoutRecord {
  windowId: string;
  scene: SceneState;
  preview: InteractionPreview | null;
  input: InteractionInput | null;
  /** 交互起始光标：move 只按它与当前光标的差值出预览。 */
  cursor: { x: number; y: number } | null;
  snapshot: LayoutSnapshot & { scene: SceneState };
}

export interface LayoutState {
  readonly records: Map<string, LayoutRecord>;
}

export function createLayoutState(): LayoutState {
  return { records: new Map() };
}

function defaultScene(): SceneState {
  return {
    sidebarCollapsed: DEFAULT_UI.sidebarCollapsed,
    splitMode: 'business',
    aiOpen: DEFAULT_UI.aiOpen,
    aiFloating: DEFAULT_UI.aiFloating,
    paneWidths: { ...DEFAULT_UI.paneWidths },
    floating: null,
  };
}

function sceneOf(record: LayoutRecord): NativeScene {
  return sceneOfState(record.snapshot.scene);
}

function sceneOfState(scene: SceneState): NativeScene {
  return {
    sidebarCollapsed: scene.sidebarCollapsed,
    splitMode: scene.splitMode,
    aiOpen: scene.aiOpen,
    aiFloating: scene.aiFloating,
    paneWidths: scene.paneWidths,
    floating: scene.floating ?? null,
  };
}

export function layoutResourceName(windowId: string): string {
  return `${windowId}/layout`;
}

/** 布局按窗口资源化：`shell/<wsId>/layout`（窗口与工作区 1:1）。 */
export function defineLayoutResources(
  registry: DomainRegistry,
  state: LayoutState,
  host?: ShellHost,
  options: {
    sceneFor?: (windowId: string) => SceneState | undefined;
    resourceLayout?: (windowId: string) => {
      showResourceToolbar: boolean;
      fullWidthResource: boolean;
    };
    persist?: (windowId: string, scene: SceneState) => void;
  } = {},
): {
  ensure: (windowId: string) => void;
  refreshResourceLayout: (windowId: string) => void;
  remove: (windowId: string) => void;
} {
  // 并排工作时先收起侧栏。窄窗内的展开操作不改写宽窗偏好。
  const expandedInCompact = new Set<string>();
  const compact = (width: number) => width < 960;
  function sidebarPatch(record: LayoutRecord, collapsed: boolean | undefined) {
    if (typeof collapsed !== 'boolean') return {};
    if (!compact(record.snapshot.window.width))
      return { sidebarCollapsed: collapsed };
    if (collapsed) expandedInCompact.delete(record.windowId);
    else expandedInCompact.add(record.windowId);
    return {};
  }
  function snapshotOf(
    windowId: string,
    scene: SceneState,
    preview: InteractionPreview | null,
  ): LayoutRecord {
    const size = host?.windowSize(windowId) ?? { width: 1440, height: 900 };
    const visibleScene = compact(size.width)
      ? { ...scene, sidebarCollapsed: !expandedInCompact.has(windowId) }
      : scene;
    const layout = computeLayout(
      size,
      sceneOfState(visibleScene),
      preview,
      options.resourceLayout?.(windowId),
    );
    return {
      windowId,
      scene,
      preview,
      input: null,
      cursor: null,
      snapshot: { ...layout, scene: visibleScene },
    };
  }

  const recordOf = (windowId: string): LayoutRecord | null =>
    state.records.get(windowId) ?? null;

  const ensureRecord = (windowId: string): LayoutRecord => {
    const existing = state.records.get(windowId);
    if (existing) return existing;
    const restored = options.sceneFor?.(windowId);
    const record = snapshotOf(
      windowId,
      { ...defaultScene(), ...restored },
      null,
    );
    state.records.set(windowId, record);
    return record;
  };

  const publish = (record: LayoutRecord, persist = true): void => {
    state.records.set(record.windowId, record);
    host?.applyLayout(record.windowId, record.snapshot);
    if (persist) options.persist?.(record.windowId, record.scene);
    registry
      .define('shell')
      .resource(layoutResourceName(record.windowId))
      .publish();
  };

  const define = (windowId: string): void => {
    const domain = registry.define('shell');
    const name = layoutResourceName(windowId);
    if (domain.resourceOf(name)) return;
    const resource = domain.resource(name);
    resource.snapshot(() => {
      const record = recordOf(windowId);
      return record ? { ...record, scene: record.snapshot.scene } : null;
    });

    resource.command('scene', {
      summary: '更新窗口场景',
      args: {},
      run: (input) => {
        const current = ensureRecord(windowId);
        const patch =
          typeof input.patch === 'object' && input.patch !== null
            ? (input.patch as SceneState)
            : {};
        const next: SceneState = {
          ...current.scene,
          ...sidebarPatch(current, patch.sidebarCollapsed),
          ...(isSplitMode(patch.splitMode)
            ? { splitMode: patch.splitMode }
            : {}),
          ...(typeof patch.aiOpen === 'boolean'
            ? { aiOpen: patch.aiOpen }
            : {}),
          ...(typeof patch.aiFloating === 'boolean'
            ? { aiFloating: patch.aiFloating }
            : {}),
          ...(isPaneWidths(patch.paneWidths)
            ? {
                paneWidths: {
                  left: patch.paneWidths.left,
                  right: patch.paneWidths.right,
                },
              }
            : {}),
          ...(patch.floating === null
            ? { floating: null }
            : isRect(patch.floating)
              ? { floating: patch.floating }
              : {}),
        };
        const record = snapshotOf(windowId, next, null);
        publish(record);
        return record;
      },
    });

    resource.command('begin', {
      summary: '开始拖拽 / 缩放交互',
      args: {},
      run: (input) => {
        const current = ensureRecord(windowId);
        const interaction = input.input as InteractionInput;
        const side = paneSideOf(interaction);
        // 只有左侧分隔条与壳层同坐标系（整窗页面）；其余分栏拖拽用窗口光标，
        // 避免把某页自己的局部坐标当成窗口坐标。
        const cursor =
          side === 'left' &&
          typeof interaction.pointerX === 'number' &&
          typeof interaction.pointerY === 'number'
            ? { x: interaction.pointerX, y: interaction.pointerY }
            : (host?.windowCursor(windowId) ?? { x: 0, y: 0 });
        const session = beginInteraction(sceneOf(current), interaction, cursor);
        const preview = previewInteraction(
          session,
          cursor,
          host?.windowSize(windowId) ?? { width: 1440, height: 900 },
        );
        const record: LayoutRecord = {
          ...snapshotOf(windowId, current.scene, preview),
          input: interaction,
          cursor,
        };
        publish(record);
        host?.showCapture(windowId, interactionCursor(interaction));
        return record;
      },
    });

    resource.command('move', {
      summary: '更新拖拽 / 缩放预览',
      args: {},
      run: (input) => {
        const current = ensureRecord(windowId);
        if (!current.preview) return current;
        const pointer = input.input as
          | { pointerX?: number; pointerY?: number }
          | undefined;
        const source = current.input ?? { type: current.preview.type };
        const usePointer =
          source.type === 'pane-resize' && paneSideOf(source) === 'left';
        const cursor =
          usePointer &&
          typeof pointer?.pointerX === 'number' &&
          typeof pointer?.pointerY === 'number'
            ? { x: pointer.pointerX, y: pointer.pointerY }
            : (host?.windowCursor(windowId) ?? { x: 0, y: 0 });
        const session: InteractionSession = {
          input: source,
          scene: sceneOf(current),
          cursor: current.cursor ?? cursor,
        };
        const preview = previewInteraction(
          session,
          cursor,
          host?.windowSize(windowId) ?? { width: 1440, height: 900 },
        );
        const record: LayoutRecord = {
          ...snapshotOf(windowId, current.scene, preview),
          input: current.input,
          cursor: current.cursor,
        };
        publish(record);
        return record;
      },
    });

    resource.command('end', {
      summary: '结束交互并提交场景',
      args: {},
      run: () => {
        const current = ensureRecord(windowId);
        const size = host?.windowSize(windowId) ?? { width: 1440, height: 900 };
        const committed = (
          current.preview
            ? commitInteraction(current.preview, sceneOf(current), size.width)
            : {}
        ) as Partial<{
          sidebarCollapsed: boolean;
          paneWidths: { left: number; right: number };
          floating: LayoutSnapshot['assistantFloating'] | null;
        }>;
        const next: SceneState = {
          ...current.scene,
          ...sidebarPatch(current, committed.sidebarCollapsed),
          ...(current.preview?.type === 'pane-resize' &&
          current.preview.side === 'right'
            ? { splitMode: 'manual' as const }
            : {}),
          ...(committed.paneWidths ? { paneWidths: committed.paneWidths } : {}),
          ...(committed.floating !== undefined
            ? { floating: committed.floating }
            : {}),
        };
        const record = snapshotOf(windowId, next, null);
        publish(record);
        host?.hideCapture(windowId);
        return record;
      },
    });

    resource.command('cancel', {
      summary: '取消交互',
      args: {},
      run: () => {
        const current = ensureRecord(windowId);
        const record = snapshotOf(windowId, current.scene, null);
        publish(record);
        host?.hideCapture(windowId);
        return record;
      },
    });

    resource.command('resize', {
      summary: '窗口尺寸变化后重算',
      args: {},
      run: () => {
        const current = ensureRecord(windowId);
        const record = snapshotOf(windowId, current.scene, current.preview);
        publish(record);
        return record;
      },
    });
  };

  return {
    ensure: (windowId: string) => {
      const record = ensureRecord(windowId);
      define(windowId);
      publish(record);
    },
    refreshResourceLayout: (windowId) => {
      const current = recordOf(windowId);
      if (!current) return;
      const next = snapshotOf(windowId, current.scene, current.preview);
      if (
        next.snapshot.resourceToolbar.height ===
          current.snapshot.resourceToolbar.height &&
        next.snapshot.sidebar.width === current.snapshot.sidebar.width
      )
        return;
      publish({ ...current, snapshot: next.snapshot }, false);
    },
    remove: (windowId: string) => {
      expandedInCompact.delete(windowId);
      registry.define('shell').remove(layoutResourceName(windowId));
      state.records.delete(windowId);
    },
  };
}

function isPaneWidths(
  value: unknown,
): value is { left: number; right: number } {
  if (typeof value !== 'object' || value === null) return false;
  const widths = value as { left?: unknown; right?: unknown };
  return (
    typeof widths.left === 'number' &&
    Number.isFinite(widths.left) &&
    typeof widths.right === 'number' &&
    Number.isFinite(widths.right)
  );
}

function paneSideOf(input: InteractionInput): 'left' | 'right' | null {
  if (input.type !== 'pane-resize') return null;
  return input.side ?? (input.target === 'right' ? 'right' : 'left');
}

function interactionCursor(input: InteractionInput): string {
  if (input.type === 'pane-resize') return 'col-resize';
  if (input.type === 'view-resize') {
    switch (input.direction ?? 'se') {
      case 'n':
      case 's':
        return 'ns-resize';
      case 'e':
      case 'w':
        return 'ew-resize';
      case 'ne':
      case 'sw':
        return 'nesw-resize';
      default:
        return 'nwse-resize';
    }
  }
  return 'move';
}

function isRect(value: unknown): value is NonNullable<SceneState['floating']> {
  if (typeof value !== 'object' || value === null) return false;
  const rect = value as Record<string, unknown>;
  return ['x', 'y', 'width', 'height'].every(
    (key) => typeof rect[key] === 'number' && Number.isFinite(rect[key]),
  );
}

// ─── native ──────────────────────────────────────────────────

export function defineNativeResource(
  registry: DomainRegistry,
  host?: ShellHost,
  files?: PluginFiles,
): void {
  const resource = registry.define('shell').resource('native');
  resource.snapshot(() => ({ available: Boolean(host) }));
  resource.command('saveFile', {
    summary: '弹出保存对话框',
    args: {
      name: { type: 'string' },
      // 可选默认目录：只影响对话框打开位置，不改变令牌与写入语义。
      directory: { type: 'string' },
    },
    run: async (input, ctx) => {
      const directory =
        typeof input.directory === 'string' ? input.directory.trim() : '';
      if (directory && !isAbsolute(directory)) {
        throw new CallFailure('invalid', '默认目录必须是绝对路径');
      }
      const target = await host?.showSaveDialog(
        typeof input.name === 'string' ? input.name : '',
        directory || undefined,
      );
      if (!target) return { cancelled: true };
      // 插件来源只拿到一次性 token，绝对路径不出主进程。
      const pluginId =
        ctx.origin.type === 'view' ? ctx.origin.pluginId : undefined;
      if (!pluginId) return { cancelled: false, path: target };
      if (!files) throw new CallFailure('failed', '插件文件服务不可用');
      return { cancelled: false, ...files.issueSaveToken(pluginId, target) };
    },
  });
  resource.command('openExternal', {
    summary: '用系统浏览器打开网页',
    args: { url: { type: 'string', required: true } },
    run: async (input) => {
      const url = String(input.url);
      if (!/^https?:\/\//i.test(url)) {
        throw new CallFailure('invalid', '只允许打开 http(s) 链接');
      }
      await host?.openExternal(url);
      return null;
    },
  });
  resource.command('pickDirectory', {
    summary: '选择目录',
    args: {},
    run: () => host?.pickDirectory() ?? null,
  });
  resource.command('viewOrder', {
    summary: '读取窗口原生视图层级（诊断）',
    args: { windowId: { type: 'string', required: true } },
    run: (input) => host?.viewOrder(String(input.windowId)) ?? [],
  });
  resource.command('pickFile', {
    summary: '选择文件',
    args: { extensions: { type: 'string' } },
    run: (input) => {
      const raw = typeof input.extensions === 'string' ? input.extensions : '';
      const extensions = raw
        .split(',')
        .map((item) => item.trim().replace(/^\./, ''))
        .filter(Boolean);
      return host?.pickFile(extensions) ?? null;
    },
  });
  resource.command('openPath', {
    summary: '在系统文件管理器中打开路径',
    args: { path: { type: 'string', required: true } },
    run: async (input) => {
      await host?.openPath(String(input.path));
      return null;
    },
  });
  resource.command('reveal', {
    summary: '在文件管理器中显示',
    args: { ref: { type: 'string', required: true } },
    run: (input) => {
      host?.revealRef(String(input.ref));
      return null;
    },
  });
  resource.command('copyPath', {
    summary: '复制文件路径',
    args: { ref: { type: 'string', required: true } },
    run: (input) => {
      host?.copyPath(String(input.ref));
      return null;
    },
  });
  resource.command('openFolder', {
    agentExposed: false,
    summary: '打开文件所在文件夹',
    args: { ref: { type: 'string', required: true } },
    run: async (input) => {
      await host?.openFolder(String(input.ref));
      return null;
    },
  });
  resource.command('openWithApp', {
    agentExposed: false,
    summary: '用默认应用打开文件',
    args: { ref: { type: 'string', required: true } },
    run: async (input) => {
      await host?.openFileRef(String(input.ref));
      return null;
    },
  });
  resource.command('saveAs', {
    agentExposed: false,
    summary: '另存本地文件（目标路径由保存对话框产生）',
    args: { ref: { type: 'string', required: true } },
    run: async (input) => {
      if (!host) throw new CallFailure('failed', '宿主不可用');
      return host.saveAsRef(String(input.ref));
    },
  });
  resource.command('fileInfo', {
    agentExposed: false,
    summary: '读取本地文件元信息（存在性、大小）',
    args: {},
    run: (input) => {
      const refs = Array.isArray(input.refs) ? input.refs : [];
      return refs
        .filter((ref): ref is string => typeof ref === 'string')
        .slice(0, 200)
        .map((ref) => describeLocalFile(ref));
    },
  });
  resource.command('openTrace', {
    summary: '打开会话 Trace 标签页',
    args: {
      sessionId: { type: 'string', required: true },
      title: { type: 'string' },
    },
    run: async (input, ctx) => {
      const sessionId = String(input.sessionId ?? '').trim();
      if (!sessionId) throw new CallFailure('invalid', '缺少会话标识');
      const windowId = activeWindowId(registry, ctx.origin);
      if (!windowId) throw new CallFailure('failed', '没有活动窗口');
      const name = typeof input.title === 'string' ? input.title.trim() : '';
      const result = await registry.dispatchCommand(
        { domain: 'shell', resource: `${windowId}/views` },
        'open',
        {
          id: `trace:${sessionId}`,
          type: 'page',
          title: name ? `Trace · ${name}` : '会话 Trace',
          url: `${workUrl('trace')}?session=${encodeURIComponent(sessionId)}`,
        },
        {
          origin: ctx.origin,
          changed: (ref, type) => registry.changed(ref, type),
          log: createLog('trace'),
        },
      );
      if (!result.ok) {
        throw new CallFailure(result.error.code, result.error.message);
      }
      return result.data;
    },
  });
  resource.command('popupMenu', {
    summary: '弹出原生菜单',
    args: {},
    run: (input) => {
      const items = Array.isArray(input.items)
        ? input.items.filter(
            (item): item is { id: string; label: string; disabled?: boolean } =>
              typeof item === 'object' &&
              item !== null &&
              typeof (item as { id?: unknown }).id === 'string' &&
              typeof (item as { label?: unknown }).label === 'string',
          )
        : [];
      return host?.popupMenu(items) ?? null;
    },
  });
}

// ─── page ────────────────────────────────────────────────────

export function definePagesResource(
  registry: DomainRegistry,
  protocols: Protocols,
): void {
  const resource = registry.define('shell').resource('pages');
  // 只是页面清单投影：打开页面必须经 page-router 推导身份，
  // 否则同一个页面会以 URL 为 id 再开一份标签。
  resource.snapshot(() => ({
    system: protocols.systemPages(),
    // 只投影身份与名称；页面文件路径不出主进程。
    plugins: protocols.list().map((page) => ({
      id: page.id,
      label: page.label,
    })),
  }));
}

// ─── appearance ──────────────────────────────────────────────

export type ThemeSource = 'light' | 'dark' | 'system';

export interface AppearanceState {
  theme: 'light' | 'dark';
  source: ThemeSource;
  zoom: number;
}

export function createAppearanceState(
  settings: AppearanceSettings = { theme: 'dark', zoom: 100 },
  systemTheme: 'light' | 'dark' = 'dark',
): AppearanceState {
  const { effectiveTheme } = resolveAppearance(
    settings,
    systemTheme === 'dark',
  );
  return {
    theme: effectiveTheme,
    source: settings.theme,
    zoom: settings.zoom / 100,
  };
}

export function defineAppearanceResource(
  registry: DomainRegistry,
  state: AppearanceState,
  persist?: (settings: AppearanceSettings) => void,
  host?: ShellHost,
): void {
  const resource = registry.define('shell').resource('appearance');
  /** theme 是解析结果：非 system 时等于 source，system 时取平台当前值。 */
  const resolvedTheme = (): 'light' | 'dark' =>
    resolveAppearance(
      { theme: state.source, zoom: state.zoom * 100 },
      (host?.effectiveTheme() ?? state.theme) === 'dark',
    ).effectiveTheme;
  resource.snapshot(() => ({
    theme: state.theme,
    source: state.source,
    zoom: state.zoom,
  }));
  resource.command('set', {
    summary: '更新主题与缩放',
    args: {
      theme: { enum: ['light', 'dark'] },
      source: { enum: ['light', 'dark', 'system'] },
      zoom: { type: 'number' },
    },
    run: (input) => {
      const source =
        input.source === 'light' ||
        input.source === 'dark' ||
        input.source === 'system'
          ? input.source
          : input.theme === 'light' || input.theme === 'dark'
            ? input.theme
            : state.source;
      state.source = source;
      if (typeof input.zoom === 'number') {
        state.zoom = Math.min(2, Math.max(0.5, input.zoom));
      }
      persist?.({ theme: state.source, zoom: state.zoom * 100 });
      // 先落 themeSource，再读平台生效值，跟随系统时才拿得到正确结果。
      host?.applyAppearance(state.theme, state.zoom, state.source);
      state.theme = resolvedTheme();
      resource.patch({
        theme: state.theme,
        source: state.source,
        zoom: state.zoom,
      });
      return {
        theme: state.theme,
        source: state.source,
        zoom: state.zoom,
      };
    },
  });
}

// ─── interaction ─────────────────────────────────────────────

export interface InteractionRecord {
  type: string;
  target?: string;
}

export interface InteractionState {
  session: InteractionRecord | null;
}

export function createInteractionState(): InteractionState {
  return { session: null };
}

export function defineInteractionResource(
  registry: DomainRegistry,
  state: InteractionState,
): void {
  const resource = registry.define('shell').resource('interaction');
  resource.snapshot(() => ({ session: state.session }));
  resource.command('begin', {
    summary: '开始拖拽 / 缩放交互',
    args: {
      type: { type: 'string', required: true },
      target: { type: 'string' },
    },
    run: (input) => {
      state.session = {
        type: String(input.type),
        ...(input.target === undefined ? {} : { target: String(input.target) }),
      };
      resource.patch({ session: state.session });
      return { session: state.session };
    },
  });
  resource.command('update', {
    summary: '更新交互预览',
    args: {},
    run: () => ({ session: state.session }),
  });
  resource.command('end', {
    summary: '结束交互',
    args: {},
    run: () => {
      state.session = null;
      resource.patch({ session: null });
      return { session: null };
    },
  });
}

// ─── menu ────────────────────────────────────────────────────

export interface MenuItemRecord {
  id: string;
  label: string;
}

export interface MenuState {
  items: MenuItemRecord[];
}

export function createMenuState(): MenuState {
  return { items: [] };
}

export function defineMenuResource(
  registry: DomainRegistry,
  state: MenuState,
  host?: ShellHost,
): void {
  const resource = registry.define('shell').resource('menu');
  resource.snapshot(() => ({ items: state.items }));
  resource.command('set', {
    summary: '登记原生菜单项',
    args: {},
    run: (input) => {
      if (Array.isArray(input.items)) {
        state.items = input.items.filter(isMenuItem);
        resource.patch({ items: state.items });
      }
      return { items: state.items };
    },
  });
  resource.command('popup', {
    summary: '弹出原生菜单',
    args: {},
    run: () => host?.popupMenu(state.items) ?? null,
  });
}

function isMenuItem(value: unknown): value is MenuItemRecord {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as { id?: unknown; label?: unknown };
  return typeof item.id === 'string' && typeof item.label === 'string';
}

// ─── dialog ─────────────────────────────────────────────────

export interface DialogRequest {
  id: string;
  dialogType: 'select' | 'input' | 'editor' | 'confirm';
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  secret?: boolean;
  /** 非模态：不铺背板、不挡背后页面（等浏览器回调时用）。 */
  modal?: boolean;
}

export interface DialogView {
  id: string;
  request: DialogRequest;
  status: 'open' | 'resolved' | 'cancelled';
  response?: { value?: string | boolean; confirmed?: boolean };
}

export interface DialogState {
  seq: number;
  readonly records: Map<string, DialogView>;
}

/** 对话框是窗口模态：每个窗口一份状态与 `shell/<wsId>/dialogs` 资源。 */
export interface DialogStates {
  readonly byWindow: Map<string, DialogState>;
}

export function createDialogStates(): DialogStates {
  return { byWindow: new Map() };
}

function dialogStateOf(states: DialogStates, windowId: string): DialogState {
  let state = states.byWindow.get(windowId);
  if (!state) {
    state = { seq: 0, records: new Map() };
    states.byWindow.set(windowId, state);
  }
  return state;
}

export function dialogsResourceName(windowId: string): string {
  return `${windowId}/dialogs`;
}

export function defineDialogsResources(
  registry: DomainRegistry,
  states: DialogStates,
  onVisibility?: (
    windowId: string,
    visible: boolean,
    focusMenu?: boolean,
  ) => void,
): { ensure: (windowId: string) => void; remove: (windowId: string) => void } {
  const define = (windowId: string): void => {
    const domain = registry.define('shell');
    const name = dialogsResourceName(windowId);
    if (domain.resourceOf(name)) return;
    const state = dialogStateOf(states, windowId);
    const resource = domain.resource(name);
    // 插件分组与对话框共用原生浮层。对话框优先，结束后不恢复过期菜单。
    const menu = domain.resource(`${windowId}/viewMenu`);
    let anchor: ViewMenuAnchor | null = null;
    const hasDialog = () =>
      [...state.records.values()].some((item) => item.status === 'open');
    const setMenu = (next: ViewMenuAnchor | null) => {
      anchor = next;
      menu.publish();
      onVisibility?.(windowId, !!anchor || hasDialog(), !!anchor);
    };
    menu.snapshot(() => ({ anchor }));
    menu.command('show', {
      summary: '显示插件已打开页面',
      args: {
        pluginId: { type: 'string', required: true },
        x: { type: 'number', required: true },
        y: { type: 'number', required: true },
      },
      run: (input) => {
        if (!hasDialog())
          setMenu({
            pluginId: String(input.pluginId),
            x: Number(input.x),
            y: Number(input.y),
          });
        return null;
      },
    });
    menu.command('workspaceMenu', {
      summary: '显示工作区和任务菜单',
      agentExposed: false,
      args: {
        type: { enum: ['workspaces', 'activity'], required: true },
        x: { type: 'number', required: true },
        y: { type: 'number', required: true },
      },
      run: (input) => {
        if (!hasDialog())
          setMenu({
            type: input.type === 'activity' ? 'activity' : 'workspaces',
            x: Number(input.x),
            y: Number(input.y),
          });
        return null;
      },
    });
    menu.command('dismiss', {
      summary: '收起页面列表',
      args: {},
      run: () => {
        if (anchor) setMenu(null);
        return null;
      },
    });
    const publish = (): void => {
      if (anchor) {
        anchor = null;
        menu.publish();
      }
      resource.publish();
      onVisibility?.(windowId, hasDialog());
    };
    resource.snapshot(() => [...state.records.values()]);
    resource.command('open', {
      summary: '打开对话框',
      args: {
        id: { type: 'string' },
        dialogType: { enum: ['select', 'input', 'editor', 'confirm'] },
        title: { type: 'string', required: true },
        message: { type: 'string' },
        placeholder: { type: 'string' },
        prefill: { type: 'string' },
        secret: { type: 'boolean' },
        modal: { type: 'boolean' },
      },
      run: (input) => {
        const id =
          typeof input.id === 'string' && input.id
            ? input.id
            : `dialog-${++state.seq}`;
        const dialogType = String(input.dialogType ?? 'confirm') as
          | 'select'
          | 'input'
          | 'editor'
          | 'confirm';
        const view: DialogView = {
          id,
          request: {
            id,
            dialogType,
            title: String(input.title),
            ...(typeof input.message === 'string'
              ? { message: input.message }
              : {}),
            ...(Array.isArray(input.options)
              ? {
                  options: input.options.filter(
                    (value): value is string => typeof value === 'string',
                  ),
                }
              : {}),
            ...(typeof input.placeholder === 'string'
              ? { placeholder: input.placeholder }
              : {}),
            ...(typeof input.prefill === 'string'
              ? { prefill: input.prefill }
              : {}),
            ...(input.secret === true ? { secret: true } : {}),
            ...(input.modal === false ? { modal: false } : {}),
          },
          status: 'open',
        };
        state.records.set(id, view);
        publish();
        return view;
      },
    });
    resource.command('respond', {
      summary: '应答对话框',
      args: {
        id: { type: 'string', required: true },
        value: { type: 'string' },
        confirmed: { type: 'boolean' },
        cancelled: { type: 'boolean' },
      },
      run: (input) => {
        const id = String(input.id);
        const view = state.records.get(id);
        if (!view) throw new CallFailure('not_found', `对话框不存在：${id}`);
        if (view.status !== 'open') {
          throw new CallFailure('invalid', `对话框已结束：${id}`);
        }
        const cancelled = input.cancelled === true;
        const next: DialogView = {
          ...view,
          status: cancelled ? 'cancelled' : 'resolved',
          response: cancelled
            ? {}
            : {
                ...(typeof input.value === 'string'
                  ? { value: input.value }
                  : {}),
                ...(typeof input.confirmed === 'boolean'
                  ? { confirmed: input.confirmed }
                  : {}),
              },
        };
        state.records.set(id, next);
        publish();
        return next;
      },
    });
    resource.command('dismiss', {
      summary: '撤销对话框',
      args: { id: { type: 'string', required: true } },
      run: (input) => {
        const id = String(input.id);
        const view = state.records.get(id);
        if (!view) return null;
        state.records.set(id, { ...view, status: 'cancelled' });
        publish();
        return null;
      },
    });
  };

  return {
    ensure: (windowId: string) => {
      dialogStateOf(states, windowId);
      define(windowId);
    },
    remove: (windowId: string) => {
      states.byWindow.delete(windowId);
      registry.define('shell').remove(dialogsResourceName(windowId));
      registry.define('shell').remove(`${windowId}/viewMenu`);
    },
  };
}

// ─── notice ─────────────────────────────────────────────────

export interface NoticeRecord {
  id: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  source?: string;
}

export interface NoticeState {
  seq: number;
  notices: NoticeRecord[];
}

/**
 * 队列上限：通知是瞬时事件，队列只为「刚推送、订阅者还没读到」的增量服务。
 * 旧条目留在快照里只会被新挂载的页面重播。
 */
const NOTICE_QUEUE_LIMIT = 20;

/** 通知跟随窗口：每个窗口一份状态与 `shell/<wsId>/notices` 资源。 */
export interface NoticeStates {
  readonly byWindow: Map<string, NoticeState>;
}

export function createNoticeStates(): NoticeStates {
  return { byWindow: new Map() };
}

function noticeStateOf(states: NoticeStates, windowId: string): NoticeState {
  let state = states.byWindow.get(windowId);
  if (!state) {
    state = { seq: 0, notices: [] };
    states.byWindow.set(windowId, state);
  }
  return state;
}

export function noticesResourceName(windowId: string): string {
  return `${windowId}/notices`;
}

export function defineNoticesResources(
  registry: DomainRegistry,
  states: NoticeStates,
): { ensure: (windowId: string) => void; remove: (windowId: string) => void } {
  const define = (windowId: string): void => {
    const domain = registry.define('shell');
    const name = noticesResourceName(windowId);
    if (domain.resourceOf(name)) return;
    const state = noticeStateOf(states, windowId);
    const resource = domain.resource(name);
    resource.snapshot(() => state.notices);
    resource.command('notify', {
      summary: '推送通知',
      args: {
        level: { enum: ['info', 'warn', 'error'] },
        message: { type: 'string', required: true },
        source: { type: 'string' },
      },
      run: (input) => {
        const notice: NoticeRecord = {
          id: `notice-${++state.seq}`,
          level:
            input.level === 'warn' || input.level === 'error'
              ? input.level
              : 'info',
          message: String(input.message),
          ...(typeof input.source === 'string' ? { source: input.source } : {}),
        };
        state.notices = [...state.notices, notice].slice(-NOTICE_QUEUE_LIMIT);
        resource.publish();
        return notice;
      },
    });
    resource.command('dismiss', {
      summary: '关闭通知',
      args: { id: { type: 'string' } },
      run: (input) => {
        const id = typeof input.id === 'string' ? input.id : null;
        state.notices = id
          ? state.notices.filter((notice) => notice.id !== id)
          : [];
        resource.publish();
        return state.notices;
      },
    });
  };

  return {
    ensure: (windowId: string) => {
      noticeStateOf(states, windowId);
      define(windowId);
    },
    remove: (windowId: string) => {
      states.byWindow.delete(windowId);
      registry.define('shell').remove(noticesResourceName(windowId));
    },
  };
}
