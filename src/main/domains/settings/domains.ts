/**
 * settings 模块持有的 System Domain：
 * settings 服务的 resources：pages · preferences · storage · updates。
 *
 * 域只声明状态切片与命令；storage 与 workspace 的同步
 * 放在模块 start / stop 里，不依赖 App 调用。
 */

import { join } from 'node:path';
import type { WorkspaceMeta } from '../../../shared/app.ts';
import type { StorageLayout } from '../../platform/paths.ts';
import type {
  ProxySetting,
  UpdateMode,
  UpdateSource,
  WebSearchPreferences,
} from '../../platform/preferences.ts';
import {
  DEFAULT_WEB_SEARCH,
  parseWebSearchPreferences,
} from '../../platform/preferences.ts';
import type { UpdatesService } from './updates.ts';
import { pending } from '../../registry/command.ts';
import { CallFailure } from '../../contract.ts';
import type { Origin } from '../../contract.ts';
import type { DomainRegistry } from '../../registry/registry.ts';

// ─── settings ────────────────────────────────────────────────

export interface SettingsPage {
  id: string;
  label: string;
  desc: string;
  icon: string;
  internal?: boolean;
  keywords?: string;
}

export interface SettingsState {
  readonly pages: Map<string, SettingsPage>;
}

export function createSettingsState(pages: SettingsPage[]): SettingsState {
  const state = new Map<string, SettingsPage>();
  for (const page of pages) state.set(page.id, page);
  return { pages: state };
}

export function definePagesResource(
  registry: DomainRegistry,
  state: SettingsState,
  openPage?: (pageId: string, origin?: Origin) => Promise<unknown>,
): void {
  const resource = registry.define('settings').resource('pages');
  resource.snapshot(() => [...state.pages.values()]);
  resource.command('open', {
    summary: '打开设置或指定卡片',
    args: {
      pageId: { type: 'string' },
      id: { type: 'string' },
    },
    run: openPage
      ? (input, ctx) =>
          openPage(String(input.pageId ?? input.id ?? ''), ctx.origin)
      : pending('settings/open'),
  });
}

// ─── preferences ─────────────────────────────────────────────

export interface PreferencesState {
  proxy: ProxySetting;
  updateSource: UpdateSource;
  updateMode: UpdateMode;
  webSearch: WebSearchPreferences;
  showActivity: boolean;
  webActionConfirm: boolean;
  taskNotifyDone: boolean;
  taskNotifyFailed: boolean;
  taskNotifySound: boolean;
  taskNotifySystem: boolean;
}

export interface PreferenceValues {
  proxy: ProxySetting;
  updateSource: UpdateSource;
  updateMode: UpdateMode;
  webSearch: WebSearchPreferences;
  showActivity: boolean;
  webActionConfirm: boolean;
  taskNotifyDone: boolean;
  taskNotifyFailed: boolean;
  taskNotifySound: boolean;
  taskNotifySystem: boolean;
}

export function createPreferencesState(): PreferencesState {
  return {
    proxy: { type: 'system' },
    updateSource: 'cos',
    updateMode: 'auto',
    webSearch: DEFAULT_WEB_SEARCH,
    showActivity: false,
    webActionConfirm: true,
    taskNotifyDone: true,
    taskNotifyFailed: true,
    taskNotifySound: true,
    taskNotifySystem: true,
  };
}

export function definePreferencesResource(
  registry: DomainRegistry,
  state: PreferencesState,
  persist?: (values: PreferenceValues) => void,
  resolveSystemProxy?: () => Promise<string | null>,
): void {
  const resource = registry.define('settings').resource('preferences');
  const snapshot = (): PreferenceValues => ({
    proxy: state.proxy,
    updateSource: state.updateSource,
    updateMode: state.updateMode,
    webSearch: state.webSearch,
    showActivity: state.showActivity,
    webActionConfirm: state.webActionConfirm,
    taskNotifyDone: state.taskNotifyDone,
    taskNotifyFailed: state.taskNotifyFailed,
    taskNotifySound: state.taskNotifySound,
    taskNotifySystem: state.taskNotifySystem,
  });
  resource.snapshot(snapshot);
  resource.command('set', {
    // 偏好只能由设置页 / 页面调用；助手不能用命令关闭网页操作确认。
    agentExposed: false,
    summary: '更新全局偏好',
    args: {
      proxyMode: { enum: ['direct', 'system', 'manual'] },
      proxyUrl: { type: 'string' },
      updateSource: { type: 'string' },
      updateMode: { type: 'string' },
      /** 网络素材检索：JSON（imageUrl/pageUrl/maxCandidates/thumbWidth/minWidth/sessionBudget/allowedDomains） */
      webSearch: { type: 'string' },
      /** 会话是否展示助手的思考过程。 */
      showActivity: { type: 'boolean' },
      /** 网页操作前是否确认；false 表示全部允许（不再弹确认卡）。 */
      webActionConfirm: { type: 'boolean' },
      /** 任务完成 / 失败时是否提醒，以及提醒方式。 */
      taskNotifyDone: { type: 'boolean' },
      taskNotifyFailed: { type: 'boolean' },
      taskNotifySound: { type: 'boolean' },
      taskNotifySystem: { type: 'boolean' },
    },
    run: (input) => {
      if (input.proxyMode === 'direct' || input.proxyMode === 'system') {
        state.proxy = { type: input.proxyMode };
      }
      if (input.proxyMode === 'manual') {
        const url =
          typeof input.proxyUrl === 'string' ? input.proxyUrl.trim() : '';
        // 手动模式留空等同直接连接，避免保存一个无效代理。
        state.proxy = url ? { type: 'manual', url } : { type: 'direct' };
      }
      if (input.updateSource === 'github' || input.updateSource === 'cos') {
        state.updateSource = input.updateSource;
      }
      if (input.updateMode === 'auto' || input.updateMode === 'manual') {
        state.updateMode = input.updateMode;
      }
      if (input.webSearch !== undefined) {
        // 允许传 JSON 文本或对象；解析失败就报错，不静默吞掉配置。
        let parsed: unknown = input.webSearch;
        if (typeof input.webSearch === 'string') {
          try {
            parsed = JSON.parse(input.webSearch);
          } catch {
            throw new CallFailure('invalid', 'webSearch 必须是 JSON 对象');
          }
        }
        state.webSearch = parseWebSearchPreferences(parsed);
      }
      if (typeof input.showActivity === 'boolean') {
        state.showActivity = input.showActivity;
      }
      if (typeof input.webActionConfirm === 'boolean') {
        state.webActionConfirm = input.webActionConfirm;
      }
      if (typeof input.taskNotifyDone === 'boolean') {
        state.taskNotifyDone = input.taskNotifyDone;
      }
      if (typeof input.taskNotifyFailed === 'boolean') {
        state.taskNotifyFailed = input.taskNotifyFailed;
      }
      if (typeof input.taskNotifySound === 'boolean') {
        state.taskNotifySound = input.taskNotifySound;
      }
      if (typeof input.taskNotifySystem === 'boolean') {
        state.taskNotifySystem = input.taskNotifySystem;
      }
      const values = snapshot();
      persist?.(values);
      resource.patch({
        proxy: values.proxy,
        updateSource: values.updateSource,
        updateMode: values.updateMode,
        webSearch: values.webSearch,
        showActivity: values.showActivity,
        webActionConfirm: values.webActionConfirm,
        taskNotifyDone: values.taskNotifyDone,
        taskNotifyFailed: values.taskNotifyFailed,
        taskNotifySound: values.taskNotifySound,
        taskNotifySystem: values.taskNotifySystem,
      });
      return values;
    },
  });
  resource.command('systemProxy', {
    summary: '读取当前系统代理',
    run: resolveSystemProxy
      ? async () => ({ proxy: await resolveSystemProxy() })
      : pending('settings/preferences/systemProxy'),
  });
}

// ─── storage ─────────────────────────────────────────────────

export interface StorageState {
  dataRoot: string;
  workspacesRoot: string;
  workspacePath: string;
  workspaceId: string;
  sessionsDir: string;
  versions: { app: string; electron: string; chrome: string; node: string };
}

export function createStorageState(layout: StorageLayout): StorageState {
  return {
    dataRoot: layout.dataRoot,
    workspacesRoot: layout.workspacesRoot,
    workspacePath: '',
    workspaceId: '',
    sessionsDir: join(layout.workspacesRoot, 'sessions'),
    versions: { app: '', electron: '', chrome: '', node: '' },
  };
}

/** 工作区切换只更新 storage 投影，不动 App 级偏好。 */
export function applyWorkspace(
  registry: DomainRegistry,
  layout: StorageLayout,
  state: StorageState,
  meta: WorkspaceMeta | null,
): void {
  state.workspaceId = meta?.id ?? '';
  state.workspacePath = meta?.path ?? '';
  state.sessionsDir = meta
    ? layout.sessionsDir(meta.id)
    : join(layout.workspacesRoot, 'sessions');
  registry.define('settings').resource('storage').publish();
}

export function defineStorageResource(
  registry: DomainRegistry,
  state: StorageState,
  openPath?: (path: string) => void,
  changeDataRoot?: (path?: string) => Promise<string | null>,
  changeSessionDir?: (path?: string) => Promise<string | null>,
): void {
  const resource = registry.define('settings').resource('storage');
  resource.snapshot(() => ({
    dataRoot: state.dataRoot,
    workspacesRoot: state.workspacesRoot,
    workspacePath: state.workspacePath,
    workspaceId: state.workspaceId,
    sessionsDir: state.sessionsDir,
    versions: state.versions,
  }));
  resource.command('changeDataRoot', {
    summary: '更换数据根（重启后生效）',
    args: { path: { type: 'string' } },
    run: async (input) => {
      if (!changeDataRoot) throw new CallFailure('failed', '数据根切换未接入');
      return changeDataRoot(
        typeof input.path === 'string' ? input.path : undefined,
      );
    },
  });
  resource.command('changeSessionDir', {
    summary: '更换会话目录',
    args: { path: { type: 'string' } },
    run: async (input) => {
      if (!changeSessionDir) {
        throw new CallFailure('failed', '会话目录切换未接入');
      }
      const path = await changeSessionDir(
        typeof input.path === 'string' ? input.path : undefined,
      );
      if (path) {
        state.sessionsDir = path;
        resource.publish();
      }
      return path;
    },
  });
  resource.command('openPath', {
    summary: '在系统文件管理器中打开路径',
    args: { path: { type: 'string', required: true } },
    run: openPath
      ? (input) => {
          openPath(String(input.path));
          return null;
        }
      : pending('storage/openPath'),
  });
}

// ─── updates ─────────────────────────────────────────────────

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'current'
  | 'downloading'
  | 'ready'
  | 'error';

export interface UpdateState {
  status: UpdateStatus;
  version: string | null;
  progress: number;
}

export function createUpdateState(): UpdateState {
  return { status: 'idle', version: null, progress: 0 };
}

export function defineUpdatesResource(
  registry: DomainRegistry,
  state: UpdateState,
  service?: UpdatesService,
  installationBlock: () => string | null = () => null,
): void {
  const resource = registry.define('settings').resource('updates');
  // 快照直接透出服务状态：静默链路的 silent / message / 安装包路径、更新源
  // 与资产都只由主进程判定，渲染层不再自行推断。
  resource.snapshot(() =>
    service
      ? service.current()
      : {
          phase: state.status,
          silent: false,
          source: 'cos',
          current: '',
          latest: state.version,
          asset: null,
          received: 0,
          total: 0,
          file: null,
          message: null,
        },
  );
  resource.command('check', {
    summary: '检查更新',
    args: {},
    run: service ? () => service.check() : pending('updates/check'),
  });
  resource.command('update', {
    summary: '检查并下载安装新版',
    args: {},
    run: service
      ? () => service.update(installationBlock)
      : pending('updates/update'),
  });
  resource.command('download', {
    summary: '下载更新',
    args: {},
    run: service ? () => service.download() : pending('updates/download'),
  });
  resource.command('cancel', {
    summary: '取消更新',
    args: {},
    run: service ? () => service.cancel() : pending('updates/cancel'),
  });
  resource.command('install', {
    summary: '重启并安装已下载的更新',
    args: {},
    run: service
      ? () => service.install(installationBlock())
      : pending('updates/install'),
  });
  resource.command('open', {
    summary: '打开已下载的更新包',
    args: {},
    run: service
      ? async () => {
          await service.open();
          return null;
        }
      : pending('updates/open'),
  });
}
