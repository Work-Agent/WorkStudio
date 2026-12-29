/**
 * workspace 模块：工作区宿主（生命周期 + 依赖）。
 *
 * 持有 WorkspaceScope 与按工作区划分的资源森林（`workspace/<wsId>/resources`）；
 * 域只声明资源与命令，切换 / 释放由模块生命周期驱动。
 */

import { mkdirSync, watch, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DomainModule } from '../../registry/module.ts';
import { inWorkspace } from '../../workspace-context.ts';
import type { WorkspaceMeta } from '../../../shared/app.ts';
import type { SnapshotEntry } from '../../../shared/snapshots.ts';
import type { ResourceNode } from '../../../shared/resources.ts';
import { createLog } from '../../log.ts';
import {
  measureStartup,
  measureStartupSync,
} from '../../diagnostics/startup-profile.ts';
import type { DomainRegistry } from '../../registry/registry.ts';
import type { TransportRouter } from '../../transport/router.ts';
import {
  WorkspaceScope,
  defineWorkspaceResourcesResource,
  defineWorkspaceRegistryResource,
  defineWorkspaceSearchResource,
  resourcesResourceName,
  searchResourceName,
} from './domains.ts';
import { ResourceForestService } from './resources.ts';
import { registerSystemResources } from './resource-builtins.ts';
import type { WorkspaceRepository } from './repo.ts';

export class WorkspaceModule implements DomainModule {
  readonly id = 'workspace';
  readonly dependencies = ['shell'] as const;

  private readonly scope: WorkspaceScope;
  private readonly resourceWorkspaces = new Set<string>();
  private registry: DomainRegistry | null = null;
  private offWorkspace: (() => void) | null = null;
  private offResources: (() => void) | null = null;
  private offResourceDefs: (() => void) | null = null;
  private resourceTimer: ReturnType<typeof setTimeout> | null = null;
  /** 工作区目录的 fs 监听：文件系统变化没有任何 IPC 来源，只能靠它。 */
  private readonly watchers = new Map<string, FSWatcher>();
  private fsTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly searchRevisions = new Map<string, number>();
  private readonly pendingSearches = new Set<string>();
  private pendingResources = new Set<string>();
  private readonly log = createLog('workspace');

  constructor(
    repo: WorkspaceRepository,
    private readonly transport: TransportRouter,
    readonly resources: ResourceForestService,
    private readonly openNode?: (
      node: ResourceNode,
      workspaceId: string,
    ) => Promise<unknown>,
    /** 首次启动没有工作区时询问目录；返回 null 表示用户取消。 */
    private readonly pickWorkspace?: () => Promise<string | null>,
    /** 网页快照清单；资源组 providers 从这里取数。 */
    private readonly snapshots?: () => readonly SnapshotEntry[],
    /** 文件名 → 认领插件的图标 URL；没有插件/图标时返回 undefined。 */
    private readonly pluginIconFor?: (fileName: string) => string | undefined,
  ) {
    this.scope = new WorkspaceScope(repo, transport);
  }

  attach(registry: DomainRegistry): void {
    this.registry = registry;
    this.scope.bind(registry);
    registerSystemResources(this.resources.registry, {
      registry,
      transport: this.transport,
      ...(this.snapshots ? { snapshots: this.snapshots } : {}),
      ...(this.pluginIconFor ? { pluginIconFor: this.pluginIconFor } : {}),
    });
    defineWorkspaceRegistryResource(
      registry,
      this.scope,
      (meta, source, newWindow) => this.openWindow(meta, source, newWindow),
    );
  }

  async start(): Promise<void> {
    measureStartupSync('workspace.restore', () => this.scope.restore());
    if (!this.scope.current)
      await measureStartup('workspace.firstOpen', () =>
        this.openFirstWorkspace(),
      );
    const registry = this.registry;
    if (registry) {
      this.offWorkspace = registry.onUpdate((update) => {
        if (
          update.domain !== 'workspace' ||
          update.resource !== 'registry' ||
          update.type !== 'snapshot'
        ) {
          return;
        }
        void this.syncWorkspaceResources();
      });
      // 来源变化：只重算声明了该来源的组（同轮合并成一次）。
      this.offResources = registry.onUpdate((update) => {
        const ids = this.resources.registry.definitionsOf(
          update.domain,
          update.resource,
          update.type === 'event' ? update.event : undefined,
        );
        if (ids.length > 0) this.scheduleResourceRefresh(ids);
      });
      // 插件资源组注册 / 撤销：重算对应定义。
      this.offResourceDefs = this.resources.registry.onChange((ids) =>
        this.scheduleResourceRefresh(ids),
      );
    }
    await measureStartup('workspace.syncResources', () =>
      this.syncWorkspaceResources(),
    );
    await measureStartup('workspace.openWindow', () =>
      this.openWindow(this.scope.current),
    );
  }

  stop(): void {
    this.offWorkspace?.();
    this.offWorkspace = null;
    this.offResources?.();
    this.offResources = null;
    this.offResourceDefs?.();
    this.offResourceDefs = null;
    if (this.resourceTimer) clearTimeout(this.resourceTimer);
    this.resourceTimer = null;
    if (this.fsTimer) clearTimeout(this.fsTimer);
    this.fsTimer = null;
    for (const id of Array.from(this.watchers.keys()))
      this.unwatchWorkspace(id);
    this.pendingResources.clear();
    this.searchRevisions.clear();
    this.pendingSearches.clear();
    this.scope.dispose();
    for (const workspaceId of this.resourceWorkspaces)
      this.resources.forget(workspaceId);
    this.resourceWorkspaces.clear();
    this.registry = null;
  }

  /**
   * 首次启动：先让人选目录（原生面板同时给出目录访问授权），
   * 取消就落到 `~/WorkStudio`。绝不能拿安装包的 cwd（`/`）当工作区。
   */
  private async openFirstWorkspace(): Promise<void> {
    let picked: string | null = null;
    try {
      picked = (await this.pickWorkspace?.()) ?? null;
    } catch (error) {
      this.log.warn(`选择工作区失败：${String(error)}`);
    }
    const fallback = join(homedir(), 'WorkStudio');
    try {
      mkdirSync(fallback, { recursive: true });
      this.scope.open(picked ?? fallback);
    } catch (error) {
      this.log.warn(`打开工作区失败：${String(error)}`);
    }
  }

  private async openWindow(
    meta: WorkspaceMeta | null,
    sourceId?: string,
    newWindow = false,
  ): Promise<void> {
    const registry = this.registry;
    if (!registry || !meta) return;
    const result = await registry.dispatchCommand(
      { domain: 'shell', resource: 'windows' },
      'open',
      { workspaceId: meta.id, ...(sourceId ? { sourceId } : {}), newWindow },
      {
        origin: { type: 'service', id: 'workspace' },
        changed: (ref, type) => registry.changed(ref, type),
        log: this.log,
      },
    );
    if (!result.ok) {
      throw new Error(result.error.message);
    }
  }

  /** 注册表变化：补齐 / 回收每个工作区的资源森林、搜索资源与窗口。 */
  private async syncWorkspaceResources(): Promise<void> {
    const registry = this.registry;
    if (!registry) return;
    const workspaces = this.scope.snapshot().workspaces;
    const known = new Set(workspaces.map((meta) => meta.id));
    const removed = new Set<string>();
    for (const workspaceId of Array.from(this.resourceWorkspaces)) {
      if (known.has(workspaceId)) continue;
      removed.add(workspaceId);
      this.resourceWorkspaces.delete(workspaceId);
      this.unwatchWorkspace(workspaceId);
      this.searchRevisions.delete(workspaceId);
      this.pendingSearches.delete(workspaceId);
      this.resources.forget(workspaceId);
      this.scope.releaseRefs(workspaceId);
      registry.define('workspace').remove(resourcesResourceName(workspaceId));
      registry.define('workspace').remove(searchResourceName(workspaceId));
    }
    await this.closeRemovedWindows(removed);
    await Promise.all(
      workspaces.map(async (meta) => {
        this.resourceWorkspaces.add(meta.id);
        this.ensureResources(meta.id);
        this.ensureSearch(meta.id);
        this.watchWorkspace(meta.id, meta.path);
        await this.refreshResources(meta.id, meta.path);
      }),
    );
  }

  /** 移除工作区时释放它的工作台视图。 */
  private async closeRemovedWindows(removed: Set<string>): Promise<void> {
    const registry = this.registry;
    if (!registry || removed.size === 0) return;
    const state = registry.snapshot({
      domain: 'shell',
      resource: 'windows',
    }) as { windows?: Array<{ id: string; workspaceId: string }> } | null;
    for (const record of state?.windows ?? []) {
      if (!removed.has(record.workspaceId)) continue;
      await registry.dispatchCommand(
        { domain: 'shell', resource: 'windows' },
        'close',
        { id: record.id },
        {
          origin: { type: 'service', id: 'workspace' },
          changed: (ref, type) => registry.changed(ref, type),
          log: this.log,
        },
      );
    }
  }

  private ensureSearch(workspaceId: string): void {
    const registry = this.registry;
    if (!registry) return;
    if (
      registry.define('workspace').resourceOf(searchResourceName(workspaceId))
    )
      return;
    defineWorkspaceSearchResource(
      registry,
      workspaceId,
      this.transport,
      () => {
        const meta = this.scope
          .snapshot()
          .workspaces.find((item) => item.id === workspaceId);
        return meta?.path ?? '';
      },
      () =>
        this.watchers.has(workspaceId)
          ? String(this.searchRevisions.get(workspaceId) ?? 0)
          : undefined,
    );
  }

  private ensureResources(workspaceId: string): void {
    const registry = this.registry;
    if (!registry) return;
    const resource = registry
      .define('workspace')
      .resourceOf(resourcesResourceName(workspaceId));
    if (resource) return;
    defineWorkspaceResourcesResource(
      registry,
      workspaceId,
      this.resources,
      () => {
        const meta = this.scope
          .snapshot()
          .workspaces.find((item) => item.id === workspaceId);
        return { workspaceId, workspacePath: meta?.path ?? '' };
      },
      this.openNode,
      this.transport,
    );
  }

  /**
   * 监听工作区目录：新建 / 删除 / 改名都会改变「本地文档」树，而这类变化
   * 不经过命令通道，没有 changed 事件可挂。合并成一次重算，忽略构建产物噪声。
   */
  private watchWorkspace(workspaceId: string, path: string): void {
    if (!path || this.watchers.has(workspaceId)) return;
    try {
      const watcher = watch(
        path,
        { recursive: true, persistent: false },
        (_event, filename) => {
          if (filename && isIgnoredPath(String(filename))) return;
          this.searchRevisions.set(
            workspaceId,
            (this.searchRevisions.get(workspaceId) ?? 0) + 1,
          );
          this.pendingSearches.add(workspaceId);
          if (this.fsTimer) return;
          this.fsTimer = setTimeout(() => {
            this.fsTimer = null;
            this.scheduleResourceRefresh(['docs']);
            for (const id of this.pendingSearches) {
              this.registry
                ?.domainOf('workspace')
                ?.resourceOf(searchResourceName(id))
                ?.publish();
            }
            this.pendingSearches.clear();
          }, 150);
        },
      );
      watcher.on('error', () => this.unwatchWorkspace(workspaceId));
      this.watchers.set(workspaceId, watcher);
    } catch (error) {
      // 平台不支持递归监听就退回到手动刷新，不影响其它能力。
      this.log.warn(`工作区监听失败：${path} ${String(error)}`);
    }
  }

  private unwatchWorkspace(workspaceId: string): void {
    const watcher = this.watchers.get(workspaceId);
    if (!watcher) return;
    this.watchers.delete(workspaceId);
    try {
      watcher.close();
    } catch {
      /* 已关闭 */
    }
  }

  private async refreshResources(
    workspaceId: string,
    path: string,
    only?: ReadonlySet<string>,
  ): Promise<void> {
    if (!this.registry) return;
    const registry = this.registry;
    await measureStartup(
      'resources.refresh',
      () =>
        inWorkspace(registry, workspaceId, () =>
          this.resources.refresh({ workspaceId, workspacePath: path }, only),
        ),
      { workspaceId, ...(only ? { only: [...only] } : {}) },
    );
    this.registry
      ?.define('workspace')
      .resource(resourcesResourceName(workspaceId))
      .publish();
  }

  /** 同一轮内的来源变更合并成一次重算。 */
  private scheduleResourceRefresh(ids: string[]): void {
    for (const id of ids) this.pendingResources.add(id);
    if (this.resourceTimer) return;
    this.resourceTimer = setTimeout(() => {
      const only = new Set(this.pendingResources);
      this.pendingResources.clear();
      this.resourceTimer = null;
      void this.refreshAffectedResources(only);
    }, 16);
  }

  private async refreshAffectedResources(
    only: ReadonlySet<string>,
  ): Promise<void> {
    const paths = new Map(
      this.scope.snapshot().workspaces.map((meta) => [meta.id, meta.path]),
    );
    await Promise.all(
      Array.from(this.resourceWorkspaces).map((workspaceId) =>
        this.refreshResources(workspaceId, paths.get(workspaceId) ?? '', only),
      ),
    );
  }
}

/** 构建产物与版本库目录的变化不值得重算资源树。 */
function isIgnoredPath(relative: string): boolean {
  return relative
    .split(/[\\/]/)
    .some(
      (part) =>
        part === 'node_modules' ||
        part === '.git' ||
        part === '.DS_Store' ||
        part === '.cache',
    );
}
