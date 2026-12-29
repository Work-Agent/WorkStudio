/**
 * plugin 模块：安装、目录、任务与运行时激活。
 *
 * 依赖 workspace 只用于当前工作区与认领路径；插件域本身是 App 级注册表，
 * 工作区切换时由 PluginService 负责重新激活/撤销。
 */

import type { DomainModule } from '../../registry/module.ts';
import type { DomainRegistry } from '../../registry/registry.ts';
import type { PluginLifecycle } from '../../plugin/lifecycle.ts';
import type { PluginPermissionStore } from '../../plugin/permissions.ts';
import type { PluginService } from '../../plugin/service.ts';
import type { PluginStore } from '../../plugin/store.ts';
import {
  measureStartup,
  measureStartupSync,
} from '../../diagnostics/startup-profile.ts';
import { definePluginResources } from './domains.ts';

export class PluginModule implements DomainModule {
  readonly id = 'plugin';
  readonly dependencies = ['workspace'] as const;
  private checkTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly store: PluginStore,
    private readonly service: PluginService,
    private readonly lifecycle: PluginLifecycle,
    private readonly builtinIds: ReadonlySet<string>,
    private readonly permissions: PluginPermissionStore,
  ) {}

  attach(registry: DomainRegistry): void {
    definePluginResources(
      registry,
      this.store,
      this.service,
      this.lifecycle,
      this.builtinIds,
      this.permissions,
    );
  }

  async start(): Promise<void> {
    await measureStartup('plugin.service.start', () => this.service.start());
    // 先用缓存启动，联网检查不阻塞插件激活和首屏。
    const check = () => {
      void this.service.refreshCatalog({ fresh: false }).catch((error) => {
        console.warn('[plugin] update check failed', error);
      });
    };
    check();
    this.checkTimer = setInterval(check, 4 * 60 * 60 * 1000);
    this.checkTimer.unref();
    const installed = measureStartupSync('plugin.scan', () =>
      this.store.scan(),
    );
    for (const item of installed) {
      if (!item.package) continue;
      try {
        await measureStartup(
          'plugin.activate',
          () => this.service.activate(item.id),
          { pluginId: item.id },
        );
      } catch (error) {
        console.warn(`[plugin] activate failed: ${item.id}`, error);
      }
    }
  }

  async stop(): Promise<void> {
    clearInterval(this.checkTimer);
    for (const pkg of this.store.list()) {
      if (this.lifecycle.stageOf(pkg.manifest.id) === 'ready') {
        await this.service.deactivate(pkg.manifest.id);
      }
    }
  }
}
