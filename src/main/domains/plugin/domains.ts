/**
 * plugin 模块的 System Domain：可安装目录、已安装投影与任务。
 *
 * 已安装清单来自 installed/<id>/package.json 的实时扫描；没有索引。
 * 目录与任务状态分别归 PluginCatalogService / PluginService。
 */

import { pluginViewId } from '../../page-router.ts';
import type { PluginLifecycle } from '../../plugin/lifecycle.ts';
import type { PluginPermissionStore } from '../../plugin/permissions.ts';
import { permissionViewsOf } from '../../plugin/permissions.ts';
import type { PluginService } from '../../plugin/service.ts';
import type {
  PluginPermissionView,
  PluginRegistryEntry,
  PluginRegistrySnapshot,
} from '@work-studio/sdk';
import { isPluginPermissionType } from '@work-studio/sdk';
import type { PluginSource } from '../../../shared/plugin-sources.ts';
import type { CatalogEntry } from '../../plugin/catalog.ts';
import { compareVersions } from '../../plugin/catalog.ts';
import type { PluginStore } from '../../plugin/store.ts';
import { CallFailure } from '../../contract.ts';
import type { Origin } from '../../contract.ts';
import { activeWindowId, type ViewRecord } from '../shell/domains.ts';
import type { CommandContext } from '../../registry/command.ts';
import type { DomainRegistry } from '../../registry/registry.ts';

export type PluginInstalledStage = 'installed' | 'ready' | 'error' | 'broken';

export interface PluginViewState {
  id: string;
  label: string;
  version: string;
  stage: PluginInstalledStage;
  error?: string;
  reason?: string;
  builtin: boolean;
  hasConfig: boolean;
  permissions?: PluginPermissionView[];
}

export interface CatalogItemView extends CatalogEntry {
  state: 'available' | 'installed' | 'update';
  installedVersion?: string;
  builtin: boolean;
}

export interface PluginCatalogView {
  entries: CatalogItemView[];
  source: PluginSource;
  url: string;
  fetchedAt: number | null;
  stale: boolean;
  error: string | null;
  warnings: string[];
}

export function definePluginResources(
  registry: DomainRegistry,
  store: PluginStore,
  service: PluginService,
  lifecycle: PluginLifecycle,
  builtinIds: ReadonlySet<string>,
  permissions: PluginPermissionStore,
): void {
  const installed = registry.define('plugin').resource('installed');
  installed.snapshot((): PluginViewState[] => {
    return store.scan().map((item) => {
      const status = lifecycle.statusOf(item.id);
      const message = item.error ?? status.error;
      const permissionViews = permissionViewsOf(
        item.id,
        item.package?.manifest.permissions,
        permissions,
      );
      return {
        id: item.id,
        label: item.package?.manifest.label ?? item.id,
        version: item.package?.version ?? item.version,
        stage: item.error
          ? 'broken'
          : status.stage === 'ready'
            ? 'ready'
            : message
              ? 'error'
              : 'installed',
        ...(message ? { error: message } : {}),
        ...(status.reason ? { reason: status.reason } : {}),
        builtin: builtinIds.has(item.id),
        hasConfig: Boolean(item.package?.settingsPage),
        ...(permissionViews ? { permissions: permissionViews } : {}),
      };
    });
  });
  installed.command('install', {
    summary: '安装插件',
    args: { source: { type: 'string', required: true } },
    run: async (input) => {
      const id = await service.install(String(input.source));
      installed.publish();
      return id;
    },
  });
  installed.command('remove', {
    summary: '卸载插件',
    args: {
      id: { type: 'string', required: true },
      purgeData: { type: 'boolean' },
    },
    run: async (input) => {
      const id = String(input.id);
      try {
        await closePluginViews(registry, id);
      } catch {
        /* 页面关闭失败不阻塞卸载 */
      }
      await service.uninstall(id, input.purgeData === true);
      installed.publish();
      return null;
    },
  });
  installed.command('reload', {
    summary: '重新激活插件',
    args: { id: { type: 'string', required: true } },
    run: async (input) => {
      await service.reload(String(input.id));
      installed.publish();
      return null;
    },
  });
  installed.command('open', {
    summary: '打开插件设置页',
    args: { id: { type: 'string', required: true } },
    run: (input, ctx) =>
      openPluginHome(registry, store, String(input.id), ctx.origin),
  });
  installed.command('reveal', {
    summary: '在文件管理器中打开插件目录',
    args: { id: { type: 'string', required: true } },
    run: async (input) => {
      const id = String(input.id);
      if (!store.read(id) && !store.scan().some((item) => item.id === id)) {
        throw new CallFailure('not_found', `插件不存在：${id}`);
      }
      const result = await registry.dispatchCommand(
        { domain: 'shell', resource: 'native' },
        'openPath',
        { path: store.pathOf(id) },
        serviceContext(registry),
      );
      if (!result.ok)
        throw new CallFailure(result.error.code, result.error.message);
      return null;
    },
  });

  const catalog = registry.define('plugin').resource('catalog');
  catalog.snapshot(
    (): PluginCatalogView => catalogView(store, service, builtinIds),
  );
  catalog.command('refresh', {
    summary: '刷新插件目录',
    args: {},
    run: async () => {
      const result = await service.refreshCatalog();
      catalog.publish();
      return result;
    },
  });
  catalog.command('setSource', {
    summary: '切换插件目录来源',
    args: {
      source: { enum: ['cos', 'github'] },
      url: { type: 'string' },
    },
    run: async (input) => {
      const result =
        input.source === 'cos' || input.source === 'github'
          ? await service.setCatalogSource(input.source)
          : await service.setCatalogUrl(
              typeof input.url === 'string' ? input.url : '',
            );
      catalog.publish();
      return result;
    },
  });

  const task = registry.define('plugin').resource('task');
  task.snapshot(() => service.task);
  task.command('cancel', {
    summary: '取消安装任务',
    args: {},
    run: async () => {
      await service.cancel();
      return null;
    },
  });
  task.command('clear', {
    summary: '清除已结束的安装任务',
    args: {},
    run: () => {
      service.clearTask();
      return null;
    },
  });

  const pluginRegistry = registry.define('plugin').resource('registry');
  const snapshot = () =>
    registrySnapshot(store, service, lifecycle, builtinIds, permissions);
  pluginRegistry.snapshot(snapshot);
  const pendingUpdates = () =>
    snapshot().available.filter((entry) => entry.state === 'update');
  const applyPermission = (
    id: string,
    permission: unknown,
    granted: boolean,
  ): void => {
    const pkg = store.read(id);
    if (!pkg) {
      const exists = store.scan().some((item) => item.id === id);
      throw new CallFailure(
        'not_found',
        exists ? `插件包损坏，无法授权：${id}` : `插件不存在：${id}`,
      );
    }
    if (!isPluginPermissionType(permission)) {
      throw new CallFailure('invalid', `不支持的权限：${String(permission)}`);
    }
    if (
      !(pkg.manifest.permissions ?? []).some((item) => item.type === permission)
    ) {
      throw new CallFailure(
        'invalid',
        `插件未申请该权限：${id} → ${permission}`,
      );
    }
    permissions.set(id, permission, granted);
    installed.publish();
    pluginRegistry.publish();
  };
  // 全局栏只订阅数量，不接收图标、包信息或每次下载进度。
  const updateCount = registry.define('plugin').resource('updateCount');
  updateCount.snapshot(() => pendingUpdates().length);
  pluginRegistry.command('updateAll', {
    summary: '更新全部有新版本的已安装插件',
    agentExposed: false,
    args: {},
    run: async () => {
      const source = service.catalog().url;
      const failures: string[] = [];
      for (const entry of pendingUpdates()) {
        // 其他窗口可能切换渠道，后台检查也可能在批次中刷新目录。
        const catalog = service.catalog();
        const current = catalog.entries.find((item) => item.id === entry.id);
        if (catalog.url !== source || current?.version !== entry.version) {
          failures.push(`${entry.name}：目录已变更，请重新检查`);
          continue;
        }
        try {
          await service.install(`catalog:${entry.id}`);
        } catch (error) {
          if (service.task?.status === 'cancelled') break;
          const message =
            error instanceof Error ? error.message : String(error);
          failures.push(`${entry.name}：${message}`);
        }
      }
      if (failures.length) throw new CallFailure('failed', failures.join('\n'));
      return null;
    },
  });
  pluginRegistry.command('install', {
    summary: '按目录条目安装插件',
    args: { id: { type: 'string', required: true } },
    run: async (input) => {
      await service.install(`catalog:${String(input.id)}`);
      pluginRegistry.publish();
      return null;
    },
  });
  pluginRegistry.command('restore', {
    summary: '从应用安装包恢复内置插件',
    args: { id: { type: 'string', required: true } },
    run: async (input) => {
      await service.install(`builtin:${String(input.id)}`);
      pluginRegistry.publish();
      return null;
    },
  });
  pluginRegistry.command('remove', {
    summary: '卸载插件',
    args: {
      id: { type: 'string', required: true },
      purgeData: { type: 'boolean' },
    },
    run: async (input) => {
      const id = String(input.id);
      try {
        await closePluginViews(registry, id);
      } catch {
        /* 页面关闭失败不阻塞卸载 */
      }
      await service.uninstall(id, input.purgeData === true);
      pluginRegistry.publish();
      return null;
    },
  });
  pluginRegistry.command('reload', {
    summary: '重新激活插件',
    args: { id: { type: 'string', required: true } },
    run: async (input) => {
      await service.reload(String(input.id));
      pluginRegistry.publish();
      return null;
    },
  });
  pluginRegistry.command('refresh', {
    summary: '刷新插件目录',
    args: {},
    run: async () => {
      await service.refreshCatalog();
      pluginRegistry.publish();
      return null;
    },
  });
  pluginRegistry.command('setSource', {
    summary: '切换插件目录来源',
    args: {
      source: { enum: ['cos', 'github'] },
      url: { type: 'string' },
    },
    run: async (input) => {
      if (input.source === 'cos' || input.source === 'github') {
        await service.setCatalogSource(input.source);
      } else {
        await service.setCatalogUrl(String(input.url ?? ''));
      }
      pluginRegistry.publish();
      return null;
    },
  });
  pluginRegistry.command('installSource', {
    summary: '从 URL / 文件 / 目录安装插件',
    args: { source: { type: 'string', required: true } },
    run: async (input) => {
      await service.install(String(input.source));
      pluginRegistry.publish();
      return null;
    },
  });
  pluginRegistry.command('cancel', {
    summary: '取消当前安装任务',
    args: {},
    run: async () => {
      await service.cancel();
      return null;
    },
  });
  pluginRegistry.command('clearTask', {
    summary: '清除已结束的安装任务',
    args: {},
    run: () => {
      service.clearTask();
      return null;
    },
  });
  pluginRegistry.command('open', {
    summary: '打开插件设置页',
    args: { id: { type: 'string', required: true } },
    run: (input, ctx) =>
      openPluginHome(registry, store, String(input.id), ctx.origin),
  });
  pluginRegistry.command('setPermission', {
    summary: '设置插件权限开关',
    agentExposed: false,
    args: {
      id: { type: 'string', required: true },
      permission: { type: 'string', required: true },
      granted: { type: 'boolean', required: true },
    },
    run: (input) => {
      applyPermission(
        String(input.id),
        input.permission,
        input.granted === true,
      );
      return null;
    },
  });

  service.onChange((type) => {
    if (type === 'task') {
      task.publish();
      pluginRegistry.publish();
      return;
    }
    if (type === 'installed') installed.publish();
    catalog.publish();
    pluginRegistry.publish();
    if (updateCount.subscribersOf().size) updateCount.publish();
  });
}

function catalogView(
  store: PluginStore,
  service: PluginService,
  builtinIds: ReadonlySet<string>,
): PluginCatalogView {
  const versions = new Map(
    store
      .scan()
      .map((item) => [item.id, item.package?.version ?? item.version]),
  );
  const result = service.catalog();
  return {
    entries: result.entries.map((entry) => {
      const installedVersion = versions.get(entry.id);
      return {
        ...entry,
        ...(installedVersion ? { installedVersion } : {}),
        state: !installedVersion
          ? 'available'
          : compareVersions(installedVersion, entry.version) >= 0
            ? 'installed'
            : 'update',
        builtin: builtinIds.has(entry.id),
      };
    }),
    source: result.source,
    url: result.url,
    fetchedAt: result.fetchedAt,
    stale: result.stale,
    error: result.error ?? null,
    warnings: result.warnings ?? [],
  };
}

function registrySnapshot(
  store: PluginStore,
  service: PluginService,
  lifecycle: PluginLifecycle,
  builtinIds: ReadonlySet<string>,
  permissions: PluginPermissionStore,
): PluginRegistrySnapshot {
  const installed: PluginRegistryEntry[] = store.scan().map((item) => {
    const status = lifecycle.statusOf(item.id);
    const message = item.error ?? status.error;
    const stage = item.error
      ? 'broken'
      : status.stage === 'ready'
        ? 'ready'
        : message
          ? 'error'
          : 'installed';
    const permissionViews = permissionViewsOf(
      item.id,
      item.package?.manifest.permissions,
      permissions,
    );
    return {
      id: item.id,
      name: item.package?.manifest.label ?? item.id,
      version: item.package?.version ?? item.version,
      // 插件自己声明的图标（lucide 名 / data URL / plugin:// / 相对图片路径）；
      // 没有就不传，渲染层回退宿主默认 Package。
      ...(item.package?.manifest.icon
        ? { icon: item.package.manifest.icon }
        : {}),
      stage,
      state: stage === 'broken' ? 'broken' : 'installed',
      ...(message ? { error: message } : {}),
      builtin: builtinIds.has(item.id),
      hasConfig: Boolean(item.package?.settingsPage),
      ...(permissionViews ? { permissions: permissionViews } : {}),
    };
  });
  const byId = new Map(installed.map((entry) => [entry.id, entry]));
  const catalog = service.catalog();
  const available: PluginRegistryEntry[] = [];
  const restoreIds = new Set<string>();
  for (const id of builtinIds) {
    const current = byId.get(id);
    if (current && current.stage !== 'broken') continue;
    const pkg = service.builtin(id);
    if (!pkg) continue;
    restoreIds.add(id);
    available.push({
      id,
      name: pkg.manifest.label ?? id,
      version: pkg.version,
      ...(pkg.manifest.icon ? { icon: pkg.manifest.icon } : {}),
      description: '恢复应用自带的版本，保留插件数据。',
      state: 'available',
      builtin: true,
    });
  }
  for (const entry of catalog.entries) {
    if (entry.deprecated || restoreIds.has(entry.id)) continue;
    const builtin = Boolean(entry.builtin || builtinIds.has(entry.id));
    const installedVersion = byId.get(entry.id)?.version;
    // 内置插件随安装包分发，不提供安装入口；目录版本更高时仍提示更新。
    if (builtin && !installedVersion) continue;
    if (
      installedVersion &&
      compareVersions(installedVersion, entry.version) >= 0
    )
      continue;
    available.push({
      id: entry.id,
      name: entry.name,
      version: entry.version,
      description: entry.description,
      ...(entry.icon ? { icon: entry.icon } : {}),
      ...(entry.readme ? { readme: entry.readme } : {}),
      ...(installedVersion ? { installedVersion } : {}),
      state: installedVersion ? 'update' : 'available',
      builtin,
      hasConfig: false,
    });
  }
  return {
    revision: Date.now(),
    installed,
    available,
    catalog: {
      source: catalog.source,
      url: catalog.url,
      fetchedAt: catalog.fetchedAt,
      stale: catalog.stale,
      ...(catalog.error ? { error: catalog.error } : {}),
    },
    task: service.task,
  };
}

/** 插件主页：有设置页走 settings；没有设置页回退到内容页。 */
async function openPluginHome(
  registry: DomainRegistry,
  store: PluginStore,
  id: string,
  origin?: Origin,
): Promise<unknown> {
  const pkg = store.read(id);
  if (!pkg) throw new CallFailure('not_found', `插件不存在或已损坏：${id}`);
  const label = pkg.manifest.label ?? id;
  const surface = pkg.settingsPage ? 'settings' : 'content';
  const windowId = activeWindowId(registry, origin);
  if (!windowId) throw new CallFailure('failed', '没有活动窗口');
  const result = await registry.dispatchCommand(
    { domain: 'shell', resource: `${windowId}/views` },
    'open',
    {
      id: pluginViewId(id, surface),
      activateOnly: true,
      type: 'page',
      title: surface === 'settings' ? `${label} 设置` : label,
      url: `plugin://${id}/${surface}`,
    },
    serviceContext(registry),
  );
  if (!result.ok)
    throw new CallFailure(result.error.code, result.error.message);
  return result.data;
}

function serviceContext(registry: DomainRegistry): CommandContext {
  return {
    origin: { type: 'service', id: 'plugin' },
    changed: (ref, type) => registry.changed(ref, type),
    log: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  };
}

async function closePluginViews(
  registry: DomainRegistry,
  pluginId: string,
): Promise<void> {
  const prefix = `plugin://${pluginId}/`;
  const state = registry.snapshot({
    domain: 'shell',
    resource: 'windows',
  }) as { windows?: Array<{ id: string }> } | null;
  for (const window of state?.windows ?? []) {
    const views = registry.snapshot({
      domain: 'shell',
      resource: `${window.id}/views`,
    }) as ViewRecord[] | null;
    for (const view of views ?? []) {
      if (!view.url?.startsWith(prefix)) continue;
      await registry.dispatchCommand(
        { domain: 'shell', resource: `${window.id}/views` },
        'close',
        { id: view.id, reason: 'plugin' },
        serviceContext(registry),
      );
    }
  }
}
