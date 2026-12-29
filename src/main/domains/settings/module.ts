/**
 * settings 模块：设置宿主（生命周期 + 依赖）。
 *
 * storage 域订阅 workspace/registry 自行同步；模块只负责
 * 订阅的建立与释放，不依赖 App 调用。
 */

import { app, dialog, session, shell } from 'electron';
import { settingsTitle, workUrl } from '../../../shared/pages.ts';
import type { WorkspaceMeta } from '../../../shared/app.ts';
import type { AgentSnapshot } from '../../../shared/types.ts';
import type { SessionTask } from '../../../shared/session-task.ts';
import { CallFailure } from '../../contract.ts';
import type { Origin } from '../../contract.ts';
import { createLog } from '../../log.ts';
import { markStartupEvent } from '../../diagnostics/startup-profile.ts';
import {
  activeWindowId,
  viewsResourceName,
  type ViewRecord,
  type WindowRecord,
} from '../shell/domains.ts';
import { UpdatesService } from './updates.ts';
import type { StorageLayout } from '../../platform/paths.ts';
import {
  DEFAULT_WEB_SEARCH,
  clearLegacyGithubToken,
  parseResolvedProxy,
  readUserPreferences,
  writeUserPreferences,
} from '../../platform/preferences.ts';
import { readJson, writeJson } from '../../platform/json.ts';
import { dataRootPointerFile, setDataRoot } from '../../platform/data-root.ts';
import type { DomainModule } from '../../registry/module.ts';
import type { DomainRegistry } from '../../registry/registry.ts';
import {
  applyWorkspace,
  createPreferencesState,
  createSettingsState,
  createStorageState,
  createUpdateState,
  definePreferencesResource,
  definePagesResource,
  defineStorageResource,
  defineUpdatesResource,
  type PreferencesState,
  type SettingsPage,
  type SettingsState,
  type StorageState,
  type UpdateState,
} from './domains.ts';

export interface SettingsModuleOptions {
  layout: StorageLayout;
  /** 运行档目录（userData）：数据根指针只写在这里。 */
  profileDir: string;
  pages?: SettingsPage[];
}

const log = createLog('settings');
const FIRST_UPDATE_CHECK_MS = 3_000;
const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1_000;

type UpdateSession = {
  snapshot?: Pick<AgentSnapshot, 'isStreaming' | 'isCompacting'> | null;
  task?: Pick<SessionTask, 'status'> | null;
};

function isSessionBusy(session: UpdateSession | null): boolean {
  return (
    session?.snapshot?.isStreaming === true ||
    session?.snapshot?.isCompacting === true ||
    session?.task?.status === 'running' ||
    session?.task?.status === 'stopping'
  );
}

function installationBlock(registry: DomainRegistry): string | null {
  const windows = registry.snapshot({
    domain: 'shell',
    resource: 'windows',
  }) as { windows: WindowRecord[] } | null;
  for (const { id } of windows?.windows ?? []) {
    const views = registry.snapshot({
      domain: 'shell',
      resource: viewsResourceName(id),
    }) as ViewRecord[] | null;
    if (views?.some((view) => view.dirty))
      return '更新已下载。请保存未保存的文档，再点左栏「安装」。';
  }
  const workspace = registry.snapshot({
    domain: 'workspace',
    resource: 'registry',
  }) as { workspaces: WorkspaceMeta[] } | null;
  for (const { id } of workspace?.workspaces ?? []) {
    const sessions = registry.snapshot({
      domain: 'agent',
      resource: `${id}/sessions`,
    }) as {
      current?: UpdateSession['snapshot'];
      task?: UpdateSession['task'];
      opened?: string[];
    } | null;
    if (!sessions) continue;
    const busy =
      isSessionBusy({
        snapshot: sessions.current ?? null,
        task: sessions.task ?? null,
      }) ||
      sessions.opened?.some((path) =>
        isSessionBusy(
          registry.snapshot({
            domain: 'agent',
            resource: `${id}/session/${encodeURIComponent(path)}`,
          }) as UpdateSession | null,
        ),
      );
    if (busy) return '更新已下载。请等助手任务结束，再点左栏「安装」。';
  }
  return null;
}

export class SettingsModule implements DomainModule {
  readonly id = 'settings';
  readonly dependencies = ['shell', 'workspace'] as const;

  private readonly settings: SettingsState;
  private readonly preferences: PreferencesState = createPreferencesState();
  private readonly storage: StorageState;
  private readonly updates: UpdateState = createUpdateState();
  private readonly updatesService: UpdatesService;
  private registry: DomainRegistry | null = null;
  private off: (() => void) | null = null;
  private offUpdates: (() => void) | null = null;
  private updateTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: SettingsModuleOptions) {
    this.settings = createSettingsState(options.pages ?? []);
    this.storage = createStorageState(options.layout);
    this.storage.versions = {
      app: app.getVersion(),
      electron: process.versions.electron ?? '',
      chrome: process.versions.chrome ?? '',
      node: process.versions.node ?? '',
    };
    this.updatesService = new UpdatesService(options.layout);
  }

  attach(registry: DomainRegistry): void {
    this.registry = registry;
    definePagesResource(registry, this.settings, (pageId, origin) =>
      this.openPage(registry, pageId, origin),
    );
    definePreferencesResource(
      registry,
      this.preferences,
      (values) => writeUserPreferences(this.options.layout, values),
      async () => {
        // 用独立会话读取系统代理，避免默认会话里残留的旧代理配置干扰结果。
        const probe = session.fromPartition('system-proxy-probe');
        return parseResolvedProxy(
          await probe.resolveProxy('https://github.com'),
        );
      },
    );
    defineStorageResource(
      registry,
      this.storage,
      (path) => {
        void shell.openPath(path);
      },
      (path) => this.pickDataRoot(path),
      (path) => this.pickSessionDir(path),
    );
    defineUpdatesResource(registry, this.updates, this.updatesService, () =>
      installationBlock(registry),
    );
  }

  start(): void {
    const registry = this.registry;
    if (!registry) return;
    markStartupEvent('settings.start');

    const preferences = readUserPreferences(this.options.layout);
    clearLegacyGithubToken(this.options.layout);
    this.preferences.proxy = preferences.proxy;
    this.preferences.updateSource = preferences.updateSource;
    this.preferences.updateMode = preferences.updateMode;
    this.preferences.webSearch = preferences.webSearch;
    this.preferences.showActivity = preferences.showActivity;
    this.preferences.webActionConfirm = preferences.webActionConfirm;
    this.preferences.taskNotifyDone = preferences.taskNotifyDone;
    this.preferences.taskNotifyFailed = preferences.taskNotifyFailed;
    this.preferences.taskNotifySound = preferences.taskNotifySound;
    this.preferences.taskNotifySystem = preferences.taskNotifySystem;

    const initial = registry.snapshot({
      domain: 'workspace',
      resource: 'registry',
    }) as { current: WorkspaceMeta | null } | null;
    applyWorkspace(
      registry,
      this.options.layout,
      this.storage,
      initial?.current ?? null,
    );

    this.offUpdates = this.updatesService.onChange(() => {
      registry.define('settings').resource('updates').publish();
    });
    this.off = registry.onUpdate((update) => {
      if (update.domain === 'settings' && update.resource === 'preferences') {
        this.syncUpdateSchedule();
        return;
      }
      if (
        update.domain !== 'workspace' ||
        update.resource !== 'registry' ||
        update.type !== 'snapshot'
      ) {
        return;
      }
      applyWorkspace(
        registry,
        this.options.layout,
        this.storage,
        (update.data as { current: WorkspaceMeta | null }).current,
      );
    });
    this.syncUpdateSchedule(true);
    markStartupEvent('settings.start.end');
  }

  private syncUpdateSchedule(startup = false): void {
    if (this.preferences.updateMode === 'manual') {
      this.clearUpdateTimer();
    } else if (!this.updateTimer) {
      this.scheduleUpdateCheck(FIRST_UPDATE_CHECK_MS, startup);
    }
  }

  private scheduleUpdateCheck(delay: number, startup = false): void {
    this.updateTimer = setTimeout(() => {
      this.updateTimer = null;
      void this.runScheduledUpdateCheck(startup);
    }, delay);
  }

  private clearUpdateTimer(): void {
    if (this.updateTimer) clearTimeout(this.updateTimer);
    this.updateTimer = null;
  }

  private async runScheduledUpdateCheck(startup: boolean): Promise<void> {
    const registry = this.registry;
    if (!registry || this.preferences.updateMode !== 'auto') return;
    this.scheduleUpdateCheck(UPDATE_CHECK_INTERVAL_MS);
    const { phase } = this.updatesService.current();
    if (
      phase === 'checking' ||
      phase === 'downloading' ||
      phase === 'ready' ||
      phase === 'installing'
    )
      return;
    try {
      const status = await this.updatesService.check();
      // 运行中的定时检查只发布状态。启动时可在后台提前下载。
      if (
        !startup ||
        status.phase !== 'available' ||
        this.registry !== registry ||
        this.preferences.updateMode !== 'auto'
      )
        return;
      await this.updatesService.download(false);
    } catch (error) {
      // 网络异常等失败不打扰用户，设置页里仍可手动重试。
      log.warn(
        `auto update failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  stop(): void {
    this.clearUpdateTimer();
    this.off?.();
    this.off = null;
    this.offUpdates?.();
    this.offUpdates = null;
    this.settings.pages.clear();
    this.preferences.proxy = { type: 'direct' };
    this.preferences.updateSource = 'cos';
    this.preferences.updateMode = 'auto';
    this.preferences.webSearch = DEFAULT_WEB_SEARCH;
    this.preferences.showActivity = false;
    this.preferences.webActionConfirm = true;
    this.preferences.taskNotifyDone = true;
    this.preferences.taskNotifyFailed = true;
    this.preferences.taskNotifySound = true;
    this.preferences.taskNotifySystem = true;
    this.updates.status = 'idle';
    this.updates.version = null;
    this.updates.progress = 0;
    this.registry = null;
  }
  private async pickDirectory(): Promise<string | null> {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  }

  private async pickDataRoot(selected?: string): Promise<string | null> {
    const path = selected ?? (await this.pickDirectory());
    if (!path) return null;
    setDataRoot(dataRootPointerFile(this.options.profileDir), path);
    return path;
  }

  private async pickSessionDir(selected?: string): Promise<string | null> {
    const path = selected ?? (await this.pickDirectory());
    if (!path) return null;
    const file = this.options.layout.userSettingsFile;
    const current = readJson(file);
    writeJson(file, { ...current, sessionDir: path });
    return path;
  }

  private async openPage(
    registry: Parameters<typeof definePagesResource>[0],
    pageId: string,
    origin?: Origin,
  ): Promise<unknown> {
    if (pageId && !this.settings.pages.has(pageId)) {
      throw new CallFailure('not_found', `设置页不存在：${pageId}`);
    }
    const welcome = pageId === 'welcome';
    const page = pageId ? this.settings.pages.get(pageId) : undefined;
    const windowId = activeWindowId(registry, origin);
    if (!windowId) throw new CallFailure('failed', '没有活动窗口');
    const result = await registry.dispatchCommand(
      { domain: 'shell', resource: `${windowId}/views` },
      'open',
      {
        // 设置卡片共用同一个「设置」标签，切换卡片只导航页内地址。
        id: welcome
          ? 'welcome'
          : pageId === 'plugins'
            ? 'settings:plugins'
            : 'settings',
        type: 'page',
        title: welcome
          ? '我的工作'
          : pageId === 'plugins'
            ? '插件'
            : settingsTitle(page?.label),
        url: welcome ? workUrl('welcome') : workUrl('settings', pageId),
      },
      {
        origin: { type: 'service', id: 'settings' },
        changed: (ref, type) => registry.changed(ref, type),
        log: createLog('settings'),
      },
    );
    if (!result.ok)
      throw new CallFailure(result.error.code, result.error.message);
    return result.data;
  }
}
