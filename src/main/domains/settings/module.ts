/**
 * settings 模块：设置宿主（生命周期 + 依赖）。
 *
 * storage 域订阅 workspace/registry 自行同步；模块只负责
 * 订阅的建立与释放，不依赖 App 调用。
 */

import { app, dialog, session, shell } from 'electron';
import { workUrl } from '../../../shared/pages.ts';
import type { WorkspaceMeta } from '../../../shared/app.ts';
import { CallFailure } from '../../contract.ts';
import type { Origin } from '../../contract.ts';
import { createLog } from '../../log.ts';
import { activeWindowId } from '../shell/domains.ts';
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
  private startupTimer: ReturnType<typeof setTimeout> | null = null;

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
    defineUpdatesResource(registry, this.updates, this.updatesService);
  }

  start(): void {
    const registry = this.registry;
    if (!registry) return;

    const preferences = readUserPreferences(this.options.layout);
    clearLegacyGithubToken(this.options.layout);
    this.preferences.locale = preferences.locale;
    this.preferences.proxy = preferences.proxy;
    this.preferences.updateSource = preferences.updateSource;
    this.preferences.updateMode = preferences.updateMode;
    this.preferences.webSearch = preferences.webSearch;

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
    this.scheduleStartupCheck();
  }

  /**
   * 自动更新：启动后静默检查一次，有新版本时打开「关于与更新」并开始下载。
   * 失败不打扰用户，设置页里仍可手动重试。
   */
  private scheduleStartupCheck(): void {
    if (this.preferences.updateMode !== 'auto') return;
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      void this.runStartupCheck();
    }, 3_000);
  }

  private async runStartupCheck(): Promise<void> {
    const registry = this.registry;
    if (!registry) return;
    try {
      const status = await this.updatesService.check();
      if (status.phase !== 'available') return;
      try {
        await this.openPage(registry, 'updates');
      } catch (error) {
        log.warn(
          `open updates page failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      await this.updatesService.download();
    } catch (error) {
      // 网络异常等失败不打扰用户，设置页里仍可手动重试。
      log.warn(
        `auto update failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  stop(): void {
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.startupTimer = null;
    this.off?.();
    this.off = null;
    this.offUpdates?.();
    this.offUpdates = null;
    this.settings.pages.clear();
    this.preferences.locale = null;
    this.preferences.proxy = { type: 'direct' };
    this.preferences.updateSource = 'cos';
    this.preferences.updateMode = 'auto';
    this.preferences.webSearch = DEFAULT_WEB_SEARCH;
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
    const windowId = activeWindowId(registry, origin);
    if (!windowId) throw new CallFailure('failed', '没有活动窗口');
    const result = await registry.dispatchCommand(
      { domain: 'shell', resource: `${windowId}/views` },
      'open',
      {
        id: welcome ? 'welcome' : pageId ? `settings:${pageId}` : 'settings',
        type: 'page',
        title: welcome ? '欢迎' : '设置',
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
