/**
 * Browser 模块：系统能力 + web 域（生命周期 + 依赖）。
 *
 * 导航策略、自动化、指针采集与网页快照缓存同属一个生命周期；
 * 工具面只在有网页视图时使用这里的自动化能力。
 */

import {
  snapshotDomain,
  snapshotSiteDir,
  snapshotIdentity,
} from '../../../shared/snapshots.ts';
import type { ViewRecord } from '../shell/domains.ts';
import type { TransportRouter } from '../../transport/router.ts';
import type { WebCache } from '../../transport/web-cache.ts';
import type { DomainModule } from '../../registry/module.ts';
import type { DomainRegistry } from '../../registry/registry.ts';
import type { StorageLayout } from '../../platform/paths.ts';
import { callingWorkspace, inWorkspace } from '../../workspace-context.ts';
import {
  markStartupEvent,
  measureStartupSync,
} from '../../diagnostics/startup-profile.ts';
import { session } from 'electron';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  proxyConfig,
  proxyKey,
  readUserPreferences,
  type ProxySetting,
} from '../../platform/preferences.ts';
import { BrowserCapability } from './capability.ts';
import {
  snapshotFileName,
  snapshotMarkdown,
} from '../../transport/snapshot-doc.ts';
import {
  automationResourceName,
  createCaptureStates,
  defineAutomationResources,
  defineTabsResources,
  defineCaptureResources,
  defineWebResource,
  registerWebAdapter,
  tabsResourceName,
  unregisterWebAdapter,
  type CaptureStates,
} from './domains.ts';

export class BrowserModule implements DomainModule {
  readonly id = 'browser';
  readonly dependencies = ['shell', 'workspace'] as const;

  private readonly capture: CaptureStates = createCaptureStates();
  private readonly windowResources = new Set<string>();
  private tabResources: {
    ensure: (id: string) => void;
    remove: (id: string) => void;
  } | null = null;
  private automationResources: {
    ensure: (id: string) => void;
    remove: (id: string) => void;
  } | null = null;
  private captureResources: {
    ensure: (id: string) => void;
    remove: (id: string) => void;
  } | null = null;
  private registry: DomainRegistry | null = null;
  private offWorkspace: (() => void) | null = null;
  private offWindows: (() => void) | null = null;
  private offSettled: (() => void) | null = null;
  private offPreferences: (() => void) | null = null;
  private appliedProxy: string | null = null;

  constructor(
    readonly capability: BrowserCapability,
    private readonly transport: TransportRouter,
    private readonly cache: WebCache,
    private readonly layout?: StorageLayout,
  ) {}

  attach(registry: DomainRegistry): void {
    this.registry = registry;
    this.tabResources = defineTabsResources(registry, this.capability);
    this.automationResources = defineAutomationResources(
      registry,
      this.capability,
    );
    this.captureResources = defineCaptureResources(registry, this.capture);
    defineWebResource(
      registry,
      this.cache,
      this.capability,
      (url, ref, workspaceId, route) =>
        this.saveSnapshot(url, ref, workspaceId, route),
      (domain) => this.removeSite(domain),
    );
  }

  start(): void {
    markStartupEvent('browser.start');
    registerWebAdapter(this.transport, this.cache);
    // 数据层白名单：域名已经采过（缓存里有它的页面），后续在这个域里打开的
    // 页面自动补进快照；没采过的域名一律不碰。
    this.offSettled = this.capability.onPageSettled((windowId, viewId) => {
      if (this.registry)
        void inWorkspace(this.registry, windowId, () =>
          this.autoCapture(windowId, viewId),
        ).catch(() => undefined);
    });
    const registry = this.registry;
    if (registry) {
      if (this.layout) {
        const layout = this.layout;
        const state = registry.snapshot({
          domain: 'workspace',
          resource: 'registry',
        }) as { current?: { id: string }; workspaces: { id: string }[] } | null;
        if (state?.current) {
          const currentId = state.current.id;
          try {
            measureStartupSync('browser.importSharedCache', () =>
              this.cache.importSharedCache(
                currentId,
                layout.sitesDir,
                state.workspaces.map((ws) => ws.id),
              ),
            );
            registry
              .resolve({ domain: 'web', resource: 'web' })
              ?.resource.publish();
          } catch (error) {
            console.warn('[browser] 网页缓存导入失败', error);
          }
        }
        this.applyProxy(readUserPreferences(this.layout).proxy);
      }
      this.offWorkspace = registry.onUpdate((update) => {
        if (
          update.domain === 'workspace' &&
          update.resource === 'registry' &&
          this.layout
        ) {
          this.applyProxy(readUserPreferences(this.layout).proxy);
        }
      });
      // 标签 / 自动化 / 采集按窗口资源化，跟随窗口生命周期。
      this.offWindows = registry.onUpdate((update) => {
        if (update.domain !== 'shell' || update.type !== 'snapshot') return;
        const windowId = /^([^/]+)\/views$/.exec(update.resource)?.[1];
        if (windowId) {
          const tabs = (update.data as ViewRecord[]).flatMap(
            ({ id, type, url, title, active }) =>
              type === 'web' && id.startsWith('browser-') && url
                ? [{ id, url, title, active }]
                : [],
          );
          this.capability.syncTabs(windowId, tabs);
          registry
            .define('browser')
            .resourceOf(tabsResourceName(windowId))
            ?.publish();
          // 标签关闭时调试器也随 WebContents 销毁：自动化投影跟着刷新。
          registry
            .define('browser')
            .resourceOf(automationResourceName(windowId))
            ?.publish();
          return;
        }
        if (update.resource !== 'windows') return;
        this.syncWindows(
          (update.data as { windows?: Array<{ id: string }> }).windows ?? [],
        );
      });
      const windows = registry.snapshot({
        domain: 'shell',
        resource: 'windows',
      }) as { windows?: Array<{ id: string }> } | null;
      this.syncWindows(windows?.windows ?? []);
      // 代理改动立即对内置浏览器生效（登录授权页、网页标签同会话）。
      this.offPreferences = registry.onUpdate((update) => {
        if (update.domain !== 'settings' || update.resource !== 'preferences') {
          return;
        }
        const proxy = (update.data as { proxy?: ProxySetting } | null)?.proxy;
        if (proxy) this.applyProxy(proxy);
      });
    }
    markStartupEvent('browser.start.end');
  }

  /** 内置浏览器跟随全局代理偏好（默认跟随系统）。 */
  private applyProxy(setting: ProxySetting): void {
    if (!this.layout) return;

    const state = this.registry?.snapshot({
      domain: 'workspace',
      resource: 'registry',
    }) as {
      workspaces: import('../../../shared/app.ts').WorkspaceMeta[];
    } | null;
    const ids = (state?.workspaces ?? [])
      .filter((ws) => ws.isolatedBrowser)
      .map((ws) => ws.id);
    const key = JSON.stringify([proxyKey(setting), ids]);
    if (key === this.appliedProxy) return;
    this.appliedProxy = key;
    const sessions = [
      session.defaultSession,
      ...ids.map((id) => session.fromPartition('persist:workspace-' + id)),
    ];
    for (const target of sessions)
      void target.setProxy(proxyConfig(setting)).catch((error: unknown) => {
        console.warn('[browser] 代理设置失败', key, error);
      });
  }

  stop(): void {
    this.offSettled?.();
    this.offSettled = null;
    this.offWorkspace?.();
    this.offWorkspace = null;
    this.offWindows?.();
    this.offWindows = null;
    this.offPreferences?.();
    this.offPreferences = null;
    this.appliedProxy = null;
    unregisterWebAdapter(this.transport);
    for (const windowId of Array.from(this.windowResources)) {
      this.tabResources?.remove(windowId);
      this.automationResources?.remove(windowId);
      this.captureResources?.remove(windowId);
    }
    this.windowResources.clear();
    this.tabResources = null;
    this.automationResources = null;
    this.captureResources = null;
    this.capture.byWindow.clear();
    this.registry = null;
  }

  private syncWindows(windows: Array<{ id: string }>): void {
    const known = new Set(windows.map((window) => window.id));
    for (const windowId of Array.from(this.windowResources)) {
      if (known.has(windowId)) continue;
      this.windowResources.delete(windowId);
      this.tabResources?.remove(windowId);
      this.automationResources?.remove(windowId);
      this.captureResources?.remove(windowId);
    }
    for (const window of windows) {
      this.windowResources.add(window.id);
      this.tabResources?.ensure(window.id);
      this.automationResources?.ensure(window.id);
      this.captureResources?.ensure(window.id);
    }
  }

  /**
   * 快照写成工作区里的 Markdown。发起窗口的工作区由命令来源给出；
   * 助手 / 服务发起的采集没有窗口归属，才回落到默认工作区。
   */
  /** 已采集域名的新页面自动进快照：单页采集的「顺手版」。 */
  private async autoCapture(windowId: string, viewId: string): Promise<void> {
    // 采集会话在跑：快照由采集自己写（登录页也由它跳过），这里不插手。
    if (this.capability.crawling(windowId)) return;
    const page = await this.capability.captureIn(windowId, viewId);
    let host: string;
    try {
      host = snapshotDomain(page.url);
    } catch {
      return;
    }
    const cached = this.cache.list();
    const hostOf = (value: string): string => {
      try {
        return snapshotDomain(value);
      } catch {
        return '';
      }
    };
    // 白名单就是「这个域已经有快照」：没有就什么都不做。
    if (!cached.some((doc) => hostOf(doc.url) === host)) return;
    const route = page.route;
    const identity = snapshotIdentity(page.url, route);
    if (
      cached.some((doc) => snapshotIdentity(doc.url, doc.route) === identity)
    ) {
      return;
    }
    await this.cache.save({
      url: page.url,
      title: page.title,
      markdown: page.markdown,
      ...(page.excerpt ? { excerpt: page.excerpt } : {}),
      capturedAt: Date.now(),
      ...(page.icon ? { icon: page.icon } : {}),
      ...(route ? { route } : {}),
      ...(page.entry ? { entry: page.entry } : {}),
      ...(page.steps?.length ? { steps: page.steps } : {}),
      ...(page.fingerprint ? { fingerprint: page.fingerprint } : {}),
    });
    const file = await this.saveSnapshot(
      page.url,
      undefined,
      windowId,
      route,
    ).catch(() => null);
    if (file) this.cache.attachFile(page.url, file.ref, route);
    this.registry?.define('web').resource('web').publish();
  }

  private async saveSnapshot(
    url: string,
    ref?: string,
    fromWorkspaceId?: string,
    route?: readonly string[],
  ): Promise<{ ref: string }> {
    const doc = await this.cache.get(url, route);
    if (!doc) throw new Error(`没有网页快照：${url}`);
    const snapshot = this.registry?.snapshot({
      domain: 'workspace',
      resource: 'registry',
    }) as { current?: { id?: string } | null } | null;
    const workspaceId = fromWorkspaceId ?? snapshot?.current?.id;
    if (!workspaceId || !this.layout) {
      throw new Error('没有可用工作区');
    }
    if (ref) {
      const target = this.transport.canonical(ref);
      await this.transport.writeBytes(
        target,
        Buffer.from(snapshotMarkdown(doc)),
      );
      return { ref: target };
    }
    const path = join(
      this.layout.sitesDir(workspaceId),
      snapshotFileName(url, route, doc.exactUrl),
    );
    const target = pathToFileURL(path).href;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, snapshotMarkdown(doc));
    return { ref: target };
  }

  private async removeSite(domain: string): Promise<void> {
    const id = callingWorkspace()?.id;
    if (!this.layout || !id) throw new Error('没有可用工作区');
    await rm(join(this.layout.sitesDir(id), snapshotSiteDir(domain)), {
      recursive: true,
      force: true,
    });
  }
}
