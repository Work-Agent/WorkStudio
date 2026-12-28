/**
 * System 模块的唯一组合入口。
 *
 * App 不直接认识任何具体模块或域；这里把模块注册进 DomainRegistry，
 * 由注册表负责 attach / start / stop / revoke。
 */

import { randomUUID } from 'node:crypto';
import type { AppearanceStore } from './platform/appearance.ts';
import type { StorageLayout } from './platform/paths.ts';
import type { SecretVault } from './platform/vault.ts';
import type { ResourceNode } from '../shared/resources.ts';
import type { TransportRouter } from './transport/router.ts';
import type { WebCache } from './transport/web-cache.ts';
import { BrowserCapability } from './domains/browser/capability.ts';
import { WebCapability, configureWebSearch } from './domains/web/capability.ts';
import { readUserPreferences } from './platform/preferences.ts';
import { createTaskNotifier } from './platform/task-notify.ts';
import { BrowserModule } from './domains/browser/module.ts';
import { AgentModule } from './domains/agent/module.ts';
import type { OpenAuthorizationPage } from './domains/agent/runtime/page-login.ts';
import { ToolSurface } from './domains/agent/tools.ts';
import { PluginModule } from './domains/plugin/module.ts';
import type { SettingsPage } from './domains/settings/domains.ts';
import { DEFAULT_SETTINGS_PAGES } from './domains/settings/pages.ts';
import { SettingsModule } from './domains/settings/module.ts';
import { snapshotTitle } from '../shared/snapshots.ts';
import { ShellModule } from './domains/shell/module.ts';
import type { ShellHost } from './domains/shell/native.ts';
import { WorkspaceModule } from './domains/workspace/module.ts';
import { WorkspaceRepository } from './domains/workspace/repo.ts';
import type { Protocols } from './protocols.ts';
import type { PluginFiles } from './plugin/files.ts';
import type { PluginLifecycle } from './plugin/lifecycle.ts';
import type { PluginManager } from './plugin/manager.ts';
import type { PluginPermissionStore } from './plugin/permissions.ts';
import type { PluginService } from './plugin/service.ts';
import type { PluginStore } from './plugin/store.ts';
import { pluginIconUrl } from './plugin/manifest.ts';
import type { ResourceForestService } from './domains/workspace/resources.ts';
import type { DomainRegistry } from './registry/registry.ts';
import { CommandGrantStore } from './registry/grant-store.ts';
import { readNamespace, writeNamespace } from './platform/json.ts';
import { SETTINGS_NAMESPACE } from './platform/preferences.ts';
import { createLog } from './log.ts';

export type { SettingsPage };

export interface SystemModulesOptions {
  storage: StorageLayout;
  /** 运行档目录（userData）：数据根指针写在这里，不再自行推导。 */
  profileDir: string;
  /** App 级密钥库：插件域与供应商凭证共用一份。 */
  vault: SecretVault;
  /** 已有工作区的默认目录（开发模式 = cwd）；缺省时首次启动会先询问目录。 */
  workspaceRoot?: string;
  protocols: Protocols;
  transport: TransportRouter;
  cache: WebCache;
  plugins: PluginManager;
  lifecycle: PluginLifecycle;
  pluginStore: PluginStore;
  pluginService: PluginService;
  pluginPermissions: PluginPermissionStore;
  pluginFiles: PluginFiles;
  resources: ResourceForestService;
  builtinPluginIds?: ReadonlySet<string>;
  appearance: AppearanceStore;
  shellHost?: ShellHost;
  openNode?: (node: ResourceNode, workspaceId: string) => Promise<unknown>;
  openLocation?: (
    ref: string,
    locator?: string,
    workspaceId?: string,
  ) => Promise<unknown>;
  /** 首次启动选目录（原生面板，顺带完成目录授权）。 */
  pickWorkspace?: () => Promise<string | null>;
  settingsPages?: SettingsPage[];
}

export function registerSystemModules(
  registry: DomainRegistry,
  options: SystemModulesOptions,
): void {
  // 网页标签的生命周期归壳层：打开 / 切换 / 关闭都走同一套 views 命令，
  // BrowserCapability 只做浏览器侧投影。
  const viewCommand = async (
    windowId: string,
    action: 'open' | 'activate' | 'close',
    input: Record<string, unknown>,
  ): Promise<unknown> => {
    const result = await registry.dispatchCommand(
      { domain: 'shell', resource: `${windowId}/views` },
      action,
      input,
      {
        origin: { type: 'service', id: 'browser' },
        changed: (ref, type) => registry.changed(ref, type),
        log: createLog('browser'),
      },
    );
    if (!result.ok) throw new Error(result.error.message);
    return result.data;
  };
  const browser = new BrowserCapability(
    options.shellHost,
    async (windowId, input) => {
      await viewCommand(windowId, 'open', { ...input });
    },
    (windowId, action, input) => viewCommand(windowId, action, input),
    (windowId) => {
      const views = registry.snapshot({
        domain: 'shell',
        resource: `${windowId}/views`,
      }) as Array<{ id: string; active: boolean }> | null;
      return views?.find((view) => view.active)?.id ?? null;
    },
  );
  // 检索配置跟着用户偏好走：换搜索引擎/改上限不用改代码（settings.json 的 webSearch）。
  configureWebSearch(() => readUserPreferences(options.storage).webSearch);
  // always 授权写 settings.json 的 workspaceStudio 命名空间；session / once 在内存。
  const commandGrants = new CommandGrantStore({
    storage: {
      load: () =>
        readNamespace(options.storage.userSettingsFile, SETTINGS_NAMESPACE)[
          'commandGrants'
        ],
      save: (value) => {
        writeNamespace(options.storage.userSettingsFile, SETTINGS_NAMESPACE, {
          commandGrants: value,
        });
      },
    },
  });
  const tools = new ToolSurface(
    options.transport,
    registry,
    browser,
    new WebCapability(browser),
    options.openLocation,
    commandGrants,
    {
      allowAll: () => {
        const state = registry.snapshot({
          domain: 'settings',
          resource: 'preferences',
        }) as { webActionConfirm?: boolean } | null;
        return state?.webActionConfirm === false;
      },
      setAllowAll: async (allow) => {
        const result = await registry.dispatchCommand(
          { domain: 'settings', resource: 'preferences' },
          'set',
          { webActionConfirm: !allow },
          {
            origin: { type: 'service', id: 'agent' },
            changed: (target, type) => registry.changed(target, type),
            log: createLog('agent'),
          },
        );
        if (!result.ok) throw new Error(result.error.message);
      },
    },
  );
  const repo = new WorkspaceRepository(options.storage, options.workspaceRoot);

  const shell = new ShellModule({
    protocols: options.protocols,
    appearance: options.appearance,
    storage: options.storage,
    files: options.pluginFiles,
    ...(options.shellHost ? { host: options.shellHost } : {}),
  });
  registry.registerModule(shell);
  // 插件引擎的标签投影：壳层是唯一事件源，插件只拿自己页面的那部分。
  options.plugins.bindViews({
    list: () => shell.listViews(),
    on: (listener) => shell.viewEvents.on(listener),
  });
  // 助手工具面与请求级快照读同一份投影：标签可见，内容仍按需读取。
  tools.bindViews(() => shell.listViews());
  // 本地文件列表：按扩展名找认领插件的 icon.svg（短缓存，安装/卸载后 2s 内生效）。
  let iconCache: { at: number; map: Map<string, string> } | null = null;
  const pluginIconsByExtension = (): Map<string, string> => {
    const now = Date.now();
    if (iconCache && now - iconCache.at < 2_000) return iconCache.map;
    const map = new Map<string, string>();
    const best = new Map<string, number>();
    let installed: ReturnType<PluginStore['scan']> = [];
    try {
      installed = options.pluginStore.scan();
    } catch {
      // 插件目录尚未建立（首次启动）：文件树回退原图标即可。
    }
    for (const item of installed) {
      const manifest = item.package?.manifest;
      if (!manifest?.id) continue;
      const url = pluginIconUrl(manifest.id, manifest.icon);
      if (!url) continue;
      for (const claim of manifest.claims ?? []) {
        for (const ext of claim.extensions ?? []) {
          const key = ext.toLowerCase();
          const priority = claim.priority ?? 0;
          if ((best.get(key) ?? -Infinity) >= priority) continue;
          best.set(key, priority);
          map.set(key, url);
        }
      }
    }
    iconCache = { at: now, map };
    return map;
  };
  const pluginIconFor = (fileName: string): string | undefined => {
    const dot = fileName.lastIndexOf('.');
    if (dot < 0) return undefined;
    return pluginIconsByExtension().get(fileName.slice(dot + 1).toLowerCase());
  };
  registry.registerModule(
    new WorkspaceModule(
      repo,
      options.transport,
      options.resources,
      options.openNode,
      options.pickWorkspace,
      () =>
        options.cache.list().map((doc) => ({
          ...doc,
          title: snapshotTitle(doc),
          ref: doc.fileRef ?? options.cache.refOf(doc.url, doc.route),
        })),
      pluginIconFor,
    ),
  );
  registry.registerModule(
    new PluginModule(
      options.pluginStore,
      options.pluginService,
      options.lifecycle,
      options.builtinPluginIds ?? new Set(),
      options.pluginPermissions,
    ),
  );
  registry.registerModule(
    new SettingsModule({
      layout: options.storage,
      profileDir: options.profileDir,
      pages: options.settingsPages ?? DEFAULT_SETTINGS_PAGES,
    }),
  );
  registry.registerModule(
    new BrowserModule(
      browser,
      options.transport,
      options.cache,
      options.storage,
    ),
  );
  const agent = new AgentModule(
    tools,
    options.storage,
    options.vault,
    options.plugins,
    createPageOpener(registry, options.shellHost),
    commandGrants,
    createTaskNotifier(registry, options.shellHost),
  );
  registry.registerModule(agent);
  // 技能层是插件引擎命令的开关：技能未选中时，它的域不进命令表也拒绝执行。
  tools.bindSkillOwners(() => agent.activeSkillOwners());
  // 插件写凭证走这里：provider 存在性由 agent 校验，范围由插件清单声明。
  options.plugins?.bindCredentials({
    write: (providerId, input) => agent.writeCredential(providerId, input),
    clear: (providerId) => agent.clearCredential(providerId),
  });
  // 插件读会话轨迹 / 代调模型 / 刷新运行时技能：范围留在 agent 模块内。
  options.plugins?.bindAgent({
    trace: (workspaceId, sessionId, options) =>
      agent.readSessionTrace(workspaceId, sessionId, options),
    tracePage: (workspaceId, sessionId, options) =>
      agent.readSessionTracePage(workspaceId, sessionId, options),
    listSessions: (workspaceId) => agent.listPluginSessions(workspaceId),
    complete: (input) => agent.completeText(input),
    refreshSkills: (pluginId, workspaceId) =>
      agent.refreshSkillsForPlugin(pluginId, workspaceId),
  });
}

/**
 * 授权页走应用自己的标签页：浏览器能力已经是宿主的一部分，
 * 没有理由再交给系统浏览器（会话上下文、关闭时机、回跳都无法控制）。
 */
function createPageOpener(
  registry: DomainRegistry,
  shellHost: ShellHost | undefined,
): OpenAuthorizationPage | undefined {
  if (!shellHost) return undefined;
  const context = {
    origin: { type: 'service', id: 'agent' } as const,
    changed: registry.changed.bind(registry),
    log: createLog('agent'),
  };
  return async (url, options) => {
    const windowId = options.windowId ?? shellHost.activeWindow();
    if (!windowId) throw new Error('没有活动窗口，无法打开授权页');
    const id = `authorization-${randomUUID()}`;
    const address = { domain: 'shell', resource: `${windowId}/views` };
    const closed = new AbortController();
    const off = shellHost.onViewClosed((closedWindow, closedView) => {
      if (closedWindow !== windowId || closedView !== id) return;
      off();
      closed.abort();
    });
    const result = await registry
      .dispatchCommand(
        address,
        'open',
        { id, type: 'web', title: options.title, url },
        context,
      )
      .catch((error: unknown) => {
        off();
        throw error;
      });
    if (!result.ok) {
      off();
      throw new Error(`打开授权页失败：${result.error.message}`);
    }
    if (options.closeOnCallback) shellHost.closeOnOAuthCallback(windowId, id);
    return {
      closed: closed.signal,
      // 关闭走视图命令：标签生命周期只在壳层收尾处结算，发起方记为助手。
      close: () => {
        void registry
          .dispatchCommand(address, 'close', { id, reason: 'agent' }, context)
          .catch((error: unknown) => createLog('agent').warn(String(error)));
      },
      activate: async () => {
        if (closed.signal.aborted) return;
        shellHost.focusWindow(windowId);
        const active = await registry.dispatchCommand(
          address,
          'activate',
          { id },
          context,
        );
        if (!active.ok && !closed.signal.aborted)
          throw new Error(active.error.message);
      },
    };
  };
}
