/**
 * App 组合根（App 作用域）。
 *
 *   registry/   DomainRegistry：域注册 · 生命周期 · 分发 · 订阅
 *   ipc/        origins · dispatcher · ipc 通道（bridge 契约在 src/preload）
 *   composition.ts  模块的唯一组合入口（App 不认识具体模块）
 *   domains/    shell · workspace · plugin · settings · browser · agent
 *   plugin/     manifest · contribution · context · manager · lifecycle
 *   transport/  ResourceAdapter · 工作区文件 · 网页缓存
 *   protocols.ts  scheme 注册与 host → 页面文件
 *
 * App 只装配基础设施并调用 DomainRegistry.start / stop；
 * 不持有具体域，也不调用域的方法。
 */

import type { PluginPageOpenInput } from '@work-studio/sdk';
import { callingWorkspace } from './workspace-context.ts';
import type { DomainUpdate } from './contract.ts';
import type { ResourceNode } from '../shared/resources.ts';
import type { SnapshotDoc } from './transport/web-cache.ts';
import { TransportRouter } from './transport/router.ts';
import { WebCache } from './transport/web-cache.ts';
import { snapshotTitle, snapshotViewUrl } from '../shared/snapshots.ts';
import { registerSitesAdapter } from './transport/sites.ts';
import { WorkspaceFiles } from './transport/workspace-files.ts';
import { registerSystemModules, type SettingsPage } from './composition.ts';
import { createStorageLayout, type StorageLayout } from './platform/paths.ts';
import {
  createAppearanceStore,
  type AppearanceStore,
} from './platform/appearance.ts';
import { PluginStore } from './plugin/store.ts';
import { PluginService } from './plugin/service.ts';
import { PluginCatalogService } from './plugin/catalog.ts';
import { createPluginFetcher } from './plugin/network.ts';
import { PluginFiles } from './plugin/files.ts';
import { SecretVault } from './platform/vault.ts';
import { ResourceForestService } from './domains/workspace/resources.ts';
import { PageRouter, type PageTarget } from './page-router.ts';
import { DEFAULT_SETTINGS_PAGES } from './domains/settings/pages.ts';
import { ShellHost, type ShellHostOptions } from './domains/shell/native.ts';
import { Dispatcher } from './ipc/dispatcher.ts';
import { Origins } from './ipc/origins.ts';
import { IpcChannel } from './ipc/channel.ts';
import { CaptureChannel } from './ipc/capture.ts';
import { Protocols } from './protocols.ts';
import { PluginLifecycle } from './plugin/lifecycle.ts';
import { PluginManager } from './plugin/manager.ts';
import { PluginPermissionStore } from './plugin/permissions.ts';
import { readNamespace, writeNamespace } from './platform/json.ts';
import { SETTINGS_NAMESPACE } from './platform/preferences.ts';
import { DomainRegistry } from './registry/registry.ts';
import { createLog } from './log.ts';
import {
  markStartupEvent,
  measureStartup,
  measureStartupSync,
} from './diagnostics/startup-profile.ts';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface NextAppOptions {
  dataRoot: string;
  /** 运行档目录（userData）：数据根指针与 Chromium 数据都在这里。 */
  profileDir: string;
  /** 默认工作区目录；缺省时首次启动先询问。 */
  workspaceRoot?: string;
  /** 系统页产物目录（work://studio 的根）。 */
  rendererRoot: string;
  /** 开发模式的 vite 地址；有值时页面请求代理过去。 */
  devBase?: string;
  settingsPages?: SettingsPage[];
  /** 构建产物中的内置插件根目录；存在时播种到 plugins/installed。 */
  builtinPluginsRoot?: string;
  /** 打开 IPC 请求日志。 */
  ipcLog?: boolean;
  /** 首次启动选工作区目录（原生面板）。 */
  pickWorkspace?: () => Promise<string | null>;
  /** 覆盖默认 IPC 投递（测试或自定义通道）。 */
  sendUpdate?(senderId: string, update: DomainUpdate): void;
  /** Electron shell 宿主；不传则只保留结构投影。 */
  shell?: Omit<ShellHostOptions, 'origins'>;
}

/** 资源地址的最后一段：标签标题用它的解码形式。 */
function fileNameOf(ref: string): string {
  const tail = ref.split(/[?#]/, 1)[0]?.split('/').filter(Boolean).pop() ?? ref;
  try {
    return decodeURIComponent(tail);
  } catch {
    return tail;
  }
}

/** 页面参数只接受字符串值；其他类型忽略，避免把结构塞进 URL。 */
function queryOf(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const query: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') query[key] = item;
  }
  return Object.keys(query).length > 0 ? query : undefined;
}

function seedBuiltins(
  store: PluginStore,
  root: string | undefined,
): ReadonlyMap<string, string> {
  const sources = new Map<string, string>();
  if (!root || !existsSync(root)) return sources;
  for (const name of readdirSync(root)) {
    const sourceDir = join(root, name);
    if (!statSync(sourceDir).isDirectory()) continue;
    sources.set(name, sourceDir);
    try {
      store.seedBuiltin({ id: name, sourceDir });
    } catch (error) {
      console.warn('[plugin] seed builtin failed', name, error);
    }
  }
  return sources;
}

export class NextApp {
  readonly registry = new DomainRegistry();
  readonly storage: StorageLayout;
  readonly vault: SecretVault;
  readonly appearance: AppearanceStore;
  readonly protocols: Protocols;
  readonly origins = new Origins();
  readonly transport: TransportRouter;
  readonly cache: WebCache;
  readonly plugins: PluginManager;
  readonly lifecycle: PluginLifecycle;
  readonly pluginStore: PluginStore;
  readonly pluginService: PluginService;
  readonly pluginPermissions: PluginPermissionStore;
  readonly builtinPluginIds: ReadonlySet<string>;
  readonly pages: PageRouter;
  readonly shellHost: ShellHost | null;
  readonly dispatcher: Dispatcher;
  readonly ipc: IpcChannel;
  readonly capture = new CaptureChannel();

  private started = false;

  constructor(options: NextAppOptions) {
    markStartupEvent('app.construct.start');
    this.storage = createStorageLayout(options.dataRoot);
    this.appearance = createAppearanceStore(this.storage);
    this.protocols = new Protocols(options.rendererRoot, options.devBase);
    this.cache = new WebCache(this.storage.webCacheRoot, (id) =>
      join(this.storage.workspaceBase(id), 'web-cache'),
    );

    const files = new WorkspaceFiles(
      options.workspaceRoot ?? process.cwd(),
      this.storage.sitesDir,
    );
    this.transport = new TransportRouter(files);
    // 内建传输适配器：工作区文件与站点快照；内容读取经由 ref → 域 → adapter。
    this.transport.register('files', files, [{ prefixes: ['file://'] }]);
    registerSitesAdapter(this.transport, this.cache);

    this.pluginStore = new PluginStore(this.storage);
    const builtinSources = measureStartupSync('app.plugins.seed', () =>
      seedBuiltins(this.pluginStore, options.builtinPluginsRoot),
    );
    this.builtinPluginIds = new Set(builtinSources.keys());
    this.pluginPermissions = new PluginPermissionStore({
      storage: {
        load: () =>
          readNamespace(this.storage.userSettingsFile, SETTINGS_NAMESPACE)[
            'pluginPermissions'
          ],
        save: (value) => {
          writeNamespace(this.storage.userSettingsFile, SETTINGS_NAMESPACE, {
            pluginPermissions: value,
          });
        },
      },
    });
    const pluginFiles = new PluginFiles(this.storage.pluginsTmpRoot);
    this.vault = new SecretVault(this.storage.dataRoot);
    const resources = new ResourceForestService();
    this.plugins = new PluginManager(this.registry, this.transport, {
      store: this.pluginStore,
      resources,
      files: pluginFiles,
      permissions: this.pluginPermissions,
      vault: this.vault,
      openPage: (pluginId, input) => this.openPluginPage(pluginId, input),
    });
    this.lifecycle = new PluginLifecycle(this.plugins, this.protocols);
    const pluginFetcher = createPluginFetcher(this.storage);
    this.pluginService = new PluginService({
      store: this.pluginStore,
      lifecycle: this.lifecycle,
      catalog: new PluginCatalogService(this.storage, pluginFetcher),
      files: pluginFiles,
      fetch: pluginFetcher,
      builtinSources,
      permissions: this.pluginPermissions,
      lockPluginViews: (id, label) =>
        this.shellHost?.lockPluginViews(id, label),
    });
    this.shellHost = options.shell
      ? new ShellHost({
          ...options.shell,
          origins: this.origins,
          isolatedBrowser: (id) => {
            const state = this.registry.snapshot({
              domain: 'workspace',
              resource: 'registry',
            }) as {
              workspaces: import('../shared/app.ts').WorkspaceMeta[];
            } | null;
            return (
              state?.workspaces.some(
                (ws) => ws.id === id && ws.isolatedBrowser === true,
              ) ?? false
            );
          },
          openWebLink: (windowId, url, background) => {
            void this.openWebLink(windowId, url, background).catch(
              (error: unknown) => createLog('browser').warn(String(error)),
            );
          },
        })
      : null;
    const settingsPages = options.settingsPages ?? DEFAULT_SETTINGS_PAGES;
    this.pages = new PageRouter(this.protocols, this.plugins, {
      settingsPageLabel: (pageId) =>
        settingsPages.find((page) => page.id === pageId)?.label,
      openRef: (ref, workspaceId) => {
        void this.registry.dispatchCommand(
          { domain: 'workspace', resource: 'registry' },
          'openRef',
          { ref, workspaceId },
          {
            origin: { type: 'service', id: 'page-router' },
            changed: (target, type) => this.registry.changed(target, type),
            log: createLog('page-router'),
          },
        );
      },
    });

    registerSystemModules(this.registry, {
      storage: this.storage,
      vault: this.vault,
      workspaceRoot: options.workspaceRoot,
      protocols: this.protocols,
      transport: this.transport,
      cache: this.cache,
      plugins: this.plugins,
      lifecycle: this.lifecycle,
      pluginStore: this.pluginStore,
      pluginService: this.pluginService,
      pluginPermissions: this.pluginPermissions,
      pluginFiles,
      resources,
      builtinPluginIds: this.builtinPluginIds,
      appearance: this.appearance,
      profileDir: options.profileDir,
      ...(this.shellHost ? { shellHost: this.shellHost } : {}),
      openNode: (node, workspaceId) => this.openResourceNode(node, workspaceId),
      openLocation: (ref, locator, workspaceId) =>
        this.openLocation(ref, locator, workspaceId),
      ...(options.pickWorkspace
        ? { pickWorkspace: options.pickWorkspace }
        : {}),
      ...(options.settingsPages
        ? { settingsPages: options.settingsPages }
        : {}),
    });

    let ipc: IpcChannel | null = null;
    this.dispatcher = new Dispatcher(this.registry, this.origins, {
      ...(options.ipcLog === undefined ? {} : { log: options.ipcLog }),
      sendUpdate:
        options.sendUpdate ??
        ((senderId, update) => ipc?.sendUpdate(senderId, update)),
    });
    ipc = new IpcChannel(
      this.dispatcher,
      this.origins,
      pluginFiles,
      this.shellHost,
    );
    this.ipc = ipc;
    markStartupEvent('app.construct.end');
  }

  /**
   * GUI 与助手共用的定位打开入口：窗口与工作区 1:1。
   * 助手发起时必须传入会话的工作区，否则会打开到当时拥有焦点的另一个窗口。
   */
  async openLocation(
    ref: string,
    locator?: string,
    fromWorkspaceId?: string,
  ): Promise<unknown> {
    const workspaceId =
      fromWorkspaceId ??
      callingWorkspace()?.id ??
      this.shellHost?.activeWindow();
    if (!workspaceId) throw new Error('没有活动窗口');
    return this.openResourceNode(
      {
        key: ref,
        type: 'file',
        // 标签显示文件名，不显示整条 ref。
        title: fileNameOf(ref),
        meta: { ref, ...(locator ? { locator } : {}) },
      },
      workspaceId,
    );
  }

  private async openWebLink(
    workspaceId: string,
    url: string,
    background: boolean,
    title?: string,
  ): Promise<unknown> {
    const result = await this.registry.dispatchCommand(
      { domain: 'browser', resource: `${workspaceId}/tabs` },
      'open',
      { url, background, ...(title ? { title } : {}) },
      {
        origin: { type: 'service', id: 'browser' },
        changed: (ref, type) => this.registry.changed(ref, type),
        log: createLog('browser'),
      },
    );
    if (!result.ok) throw new Error(result.error.message);
    return result.data;
  }

  private async openResourceNode(
    item: ResourceNode,
    workspaceId: string,
  ): Promise<unknown> {
    const meta = item.meta ?? {};
    const ref = typeof meta['ref'] === 'string' ? meta['ref'] : '';
    const pageId = typeof meta['pageId'] === 'string' ? meta['pageId'] : '';
    const pluginId =
      typeof meta['pluginId'] === 'string' ? meta['pluginId'] : '';
    const url = typeof meta['url'] === 'string' ? meta['url'] : '';
    const locator =
      typeof meta['locator'] === 'string' ? meta['locator'] : undefined;
    const current = this.shellHost?.beginViewOpen(workspaceId);
    let target: PageTarget;
    if (ref) {
      const doc = this.cache.docByRef(ref);
      if (doc) return this.openSavedSnapshot(workspaceId, doc, current);
      const opened = await this.transport.open(ref, locator);
      target = {
        type: 'resource',
        workspaceId,
        ref: opened.ref,
        ...(opened.locator ? { locator: opened.locator } : {}),
      };
    } else if (pageId) {
      target = { type: 'settings', workspaceId, pageId };
    } else if (pluginId) {
      target = {
        type: 'plugin',
        workspaceId,
        pluginId,
        surface: 'settings',
      };
    } else if (url) {
      return this.openWebLink(workspaceId, url, false, item.title);
    } else {
      throw new Error(`列表项没有打开目标：${item.key}`);
    }
    const page = this.pages.resolve(target);
    if (page.ref) {
      const opened = await this.registry.dispatchCommand(
        { domain: 'workspace', resource: 'registry' },
        'openRef',
        { ref: page.ref, workspaceId },
        {
          origin: { type: 'service', id: 'page-router' },
          changed: (ref, type) => this.registry.changed(ref, type),
          log: createLog('page-router'),
        },
      );
      if (!opened.ok) throw new Error(opened.error.message);
    }
    const background = current?.() === false;
    // 窗口与工作区 1:1：列表动作在列表所属窗口里开页面，不借用活动窗口。
    const result = await this.registry.dispatchCommand(
      { domain: 'shell', resource: `${workspaceId}/views` },
      'open',
      {
        id: page.contentPath,
        type: 'page',
        background,
        activateOnly:
          background || (target.type === 'resource' && !page.locator),
        // 资源页标签用列表项标题（如邮件主题），其余沿用页面标题。
        title:
          target.type === 'resource' && item.title ? item.title : page.title,
        url: page.url,
      },
      {
        origin: { type: 'service', id: 'list' },
        changed: (ref, type) => this.registry.changed(ref, type),
        log: createLog('list'),
      },
    );
    if (!result.ok) throw new Error(result.error.message);
    return result.data;
  }

  /** 已保存网页走只读快照页（与侧栏点击同一套地址与标题）。 */
  private async openSavedSnapshot(
    workspaceId: string,
    doc: SnapshotDoc,
    current: (() => boolean) | undefined,
  ): Promise<unknown> {
    const url = snapshotViewUrl(doc.url, doc.route);
    const background = current?.() === false;
    const result = await this.registry.dispatchCommand(
      { domain: 'shell', resource: `${workspaceId}/views` },
      'open',
      {
        id: url,
        type: 'page',
        background,
        activateOnly: true,
        title: `${snapshotTitle(doc) || '网页快照'} · 快照`,
        url,
      },
      {
        origin: { type: 'service', id: 'list' },
        changed: (target, type) => this.registry.changed(target, type),
        log: createLog('list'),
      },
    );
    if (!result.ok) throw new Error(result.error.message);
    return result.data;
  }

  /**
   * 插件作用域打开自己的页面（SDK `scope.pages.open`）。
   *
   * 只能打开调用方插件自己的入口：插件身份由 manager 按 scope 固定传入，
   * 资源页的 ref 必须由本插件认领，地址、标签与窗口都由宿主决定。
   * 页面已打开时只激活标签，不重置页面状态；新参数由插件事件同步。
   */
  private async openPluginPage(
    pluginId: string,
    input: PluginPageOpenInput,
  ): Promise<void> {
    const pkg = this.pluginStore.read(pluginId);
    if (!pkg || !this.plugins.plugin(pluginId)) {
      throw new Error(`插件不存在或已停用：${pluginId}`);
    }
    const surface =
      input.surface ?? (pkg.settingsPage ? 'settings' : 'content');
    if (surface !== 'content' && surface !== 'settings') {
      throw new Error(`不支持的页面入口：${String(surface)}`);
    }
    if (surface === 'settings' && !pkg.settingsPage) {
      throw new Error(`插件没有自定义设置页：${pluginId}`);
    }
    const workspaceId =
      callingWorkspace()?.id ?? this.shellHost?.activeWindow();
    if (!workspaceId) throw new Error('没有活动窗口');

    const current = this.shellHost?.beginViewOpen(workspaceId);
    const query = queryOf(input.query);
    let target: PageTarget;
    if (surface === 'content' && input.ref) {
      const opened = await this.transport.open(input.ref);
      // 防止伪造身份：只能打开本插件认领的资源内容页。
      if (this.plugins.pluginOfRef(opened.ref)?.id !== pluginId) {
        throw new Error(`资源不属于插件 ${pluginId}：${opened.ref}`);
      }
      target = {
        type: 'resource',
        workspaceId,
        ref: opened.ref,
        ...(opened.locator ? { locator: opened.locator } : {}),
        ...(query ? { query } : {}),
      };
    } else {
      target = {
        type: 'plugin',
        workspaceId,
        pluginId,
        surface,
        ...(query ? { query } : {}),
      };
    }
    const page = this.pages.resolve(target);
    const result = await this.registry.dispatchCommand(
      { domain: 'shell', resource: `${workspaceId}/views` },
      'open',
      {
        id: page.contentPath,
        type: 'page',
        title: page.title,
        url: page.url,
        // 已打开时只激活：页面状态不因重复打开被重置。
        activateOnly: true,
        background: current?.() === false,
      },
      {
        origin: { type: 'service', id: 'plugin' },
        changed: (ref, type) => this.registry.changed(ref, type),
        log: createLog('plugin'),
      },
    );
    if (!result.ok) throw new Error(result.error.message);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.ipc.attach();

    this.capture.attach((senderId, message) => {
      const origin = this.origins.of(String(senderId));
      const windowId = origin?.type === 'view' ? origin.workspaceId : undefined;
      if (!windowId) return;
      const action =
        message.type === 'up'
          ? 'end'
          : message.type === 'cancel'
            ? 'cancel'
            : 'move';
      void this.registry.dispatchCommand(
        { domain: 'shell', resource: `${windowId}/layout` },
        action,
        message.type === 'move'
          ? {
              input: {
                pointerX: message.clientX,
                pointerY: message.clientY,
              },
            }
          : {},
        {
          origin: { type: 'service', id: 'capture' },
          changed: (ref, type) => this.registry.changed(ref, type),
          log: createLog('capture'),
        },
      );
    });
    await measureStartup('app.registry.start', () => this.registry.start());
  }

  /**
   * 窗口已关闭但进程仍驻留时按工作区重开（缺省用当前工作区）：
   * 供 Dock / 托盘恢复与通知点击使用。没有可用工作区时什么也不做。
   */
  async reopenWorkspaceWindow(workspaceId?: string): Promise<boolean> {
    const snapshot = this.registry.snapshot({
      domain: 'workspace',
      resource: 'registry',
    }) as {
      current?: { id?: string } | null;
      workspaces?: Array<{ id?: string }>;
    } | null;
    const requested =
      workspaceId &&
      snapshot?.workspaces?.some((item) => item.id === workspaceId)
        ? workspaceId
        : undefined;
    const target = requested ?? snapshot?.current?.id;
    if (!target) return false;
    const result = await this.registry.dispatchCommand(
      { domain: 'shell', resource: 'windows' },
      'open',
      { workspaceId: target },
      {
        origin: { type: 'service', id: 'app' },
        changed: (ref, type) => this.registry.changed(ref, type),
        log: createLog('app'),
      },
    );
    return result.ok;
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.ipc.detach();
    this.capture.detach();
    await this.registry.stop();
    this.shellHost?.dispose();
  }
}
