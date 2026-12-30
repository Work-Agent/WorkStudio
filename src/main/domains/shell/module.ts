import {
  isPluginManagementPage,
  localDocumentRef,
} from '../../../shared/pages.ts';
/**
 * shell 模块：窗口宿主（生命周期 + 依赖）。
 *
 * 聚合状态由模块持有，shell 服务只声明资源与命令；
 * Electron 宿主在后续批次以具体实现接入。
 */

import { readScenes, writeScene } from '../../platform/ui-state.ts';
import type { PluginView } from '@work-studio/sdk';
import type { StorageLayout } from '../../platform/paths.ts';
import type { AppearanceStore } from '../../platform/appearance.ts';
import type { PluginFiles } from '../../plugin/files.ts';
import type { Protocols } from '../../protocols.ts';
import type { ShellHost, ZoomAction } from './native.ts';
import { stepZoom } from '../../../shared/appearance.ts';
import { createLog } from '../../log.ts';
import type { DomainModule } from '../../registry/module.ts';
import type { DomainRegistry } from '../../registry/registry.ts';
import {
  createAppearanceState,
  createDialogStates,
  createInteractionState,
  createLayoutState,
  createMenuState,
  createNoticeStates,
  createViewState,
  createWindowState,
  defineAppearanceResource,
  defineDialogsResources,
  defineInteractionResource,
  defineLayoutResources,
  defineLogsResource,
  layoutResourceName,
  viewsResourceName,
  defineMenuResource,
  defineNoticesResources,
  defineNativeResource,
  definePagesResource,
  defineViewsResources,
  summarizeView,
  viewResourceName,
  type SceneState,
  defineWindowsResource,
} from './domains.ts';
import { createViewEvents } from './view-events.ts';

export interface ShellModuleOptions {
  protocols: Protocols;
  appearance: AppearanceStore;
  host?: ShellHost;
  /** 插件文件服务：保存对话框签发 token 用。 */
  files?: PluginFiles;
  storage?: StorageLayout;
}

export class ShellModule implements DomainModule {
  readonly id = 'shell';

  /** 标签生命周期事件的唯一出口：壳层收尾处产生，插件引擎与助手订阅。 */
  readonly viewEvents = createViewEvents();
  private readonly windows = createWindowState();
  private readonly views = createViewState();
  private readonly layouts = createLayoutState();
  private readonly appearance;
  private readonly interaction = createInteractionState();
  private readonly menu = createMenuState();
  private readonly dialogs = createDialogStates();
  private readonly notices = createNoticeStates();
  private registry: DomainRegistry | null = null;
  private layoutResources: {
    ensure: (id: string) => void;
    refreshResourceLayout: (id: string) => void;
    remove: (id: string) => void;
  } | null = null;
  private viewResources: {
    ensure: (id: string) => void;
    remove: (id: string) => void;
  } | null = null;
  private dialogResources: {
    ensure: (id: string) => void;
    remove: (id: string) => void;
  } | null = null;
  private noticeResources: {
    ensure: (id: string) => void;
    remove: (id: string) => void;
  } | null = null;
  private readonly offs: Array<() => void> = [];

  constructor(private readonly options: ShellModuleOptions) {
    this.appearance = createAppearanceState(
      options.appearance.read(),
      options.host?.effectiveTheme() ?? 'dark',
    );
    options.host?.applyAppearance(
      this.appearance.theme,
      this.appearance.zoom,
      this.appearance.source,
    );
    options.host?.setZoomRequestHandler((action) => this.changeZoom(action));
  }

  /**
   * 滚轮与菜单缩放：所有入口都写同一份外观状态，设置页看到的百分比与
   * 实际内容视图一致，Ctrl+0 / 重置按钮总能回到 100%。
   */
  private changeZoom(action: ZoomAction): void {
    const current = Math.round(this.appearance.zoom * 100);
    const percent = action === 'reset' ? 100 : stepZoom(current, action);
    const next = Math.min(2, Math.max(0.5, percent / 100));
    if (next === this.appearance.zoom) return;
    this.appearance.zoom = next;
    this.options.appearance.write({
      theme: this.appearance.source,
      zoom: next * 100,
    });
    this.options.host?.applyAppearance(
      this.appearance.theme,
      next,
      this.appearance.source,
    );
    this.registry?.define('shell').resourceOf('appearance')?.patch({
      theme: this.appearance.theme,
      source: this.appearance.source,
      zoom: next,
    });
  }

  /** 全部标签的摘要投影。 */
  listViews(): PluginView[] {
    return [...this.views.records].flatMap(([windowId, records]) =>
      [...records.values()].map((record) => summarizeView(windowId, record)),
    );
  }

  attach(registry: DomainRegistry): void {
    this.registry = registry;
    defineWindowsResource(
      registry,
      this.windows,
      this.options.host,
      (windowId) => {
        this.layoutResources?.ensure(windowId);
        this.viewResources?.ensure(windowId);
        this.dialogResources?.ensure(windowId);
        this.noticeResources?.ensure(windowId);
      },
    );
    this.viewResources = defineViewsResources(
      registry,
      this.views,
      this.options.host,
      this.viewEvents,
      (windowId) => this.layoutResources?.refreshResourceLayout(windowId),
    );
    const storage = this.options.storage;
    this.layoutResources = defineLayoutResources(
      registry,
      this.layouts,
      this.options.host,
      {
        resourceLayout: (windowId) => {
          const active = [
            ...(this.views.records.get(windowId)?.values() ?? []),
          ].find((view) => view.active);
          const url = active?.url ?? '';
          const fullWidthResource = isPluginManagementPage(url);
          return {
            fullWidthResource,
            showResourceToolbar: Boolean(
              active &&
              !fullWidthResource &&
              url !== 'work://studio/welcome' &&
              !url.startsWith('work://studio/snapshot?') &&
              (active.type === 'web' || !localDocumentRef(url)),
            ),
          };
        },
        ...(storage
          ? {
              sceneFor: (windowId: string) =>
                readScenes(storage.uiStateFile)[windowId],
              persist: (windowId: string, scene: SceneState) => {
                writeScene(storage.uiStateFile, windowId, scene);
              },
            }
          : {}),
      },
    );
    defineLogsResource(registry, this.options.host);
    defineNativeResource(registry, this.options.host, this.options.files);
    definePagesResource(registry, this.options.protocols);
    defineAppearanceResource(
      registry,
      this.appearance,
      (settings) => this.options.appearance.write(settings),
      this.options.host,
    );
    defineInteractionResource(registry, this.interaction);
    defineMenuResource(registry, this.menu, this.options.host);
    this.dialogResources = defineDialogsResources(
      registry,
      this.dialogs,
      (windowId, visible, focusMenu) =>
        this.options.host?.setWindowSystemViewVisible(
          windowId,
          'overlay',
          visible,
          focusMenu,
        ),
    );
    this.noticeResources = defineNoticesResources(registry, this.notices);
  }

  start(): void {
    const host = this.options.host;
    const registry = this.registry;
    if (!host || !registry) return;
    this.offs.push(
      host.onWindowClosed((id) => {
        // 整窗关闭：标签随之消失，只发一次，不逐条发 closed。
        const records = this.views.records.get(id);
        if (records?.size) {
          this.viewEvents.emit([
            {
              type: 'windowClosed',
              windowId: id,
              views: [...records.values()].map((record) =>
                summarizeView(id, record),
              ),
            },
          ]);
        }
        this.windows.records.delete(id);
        this.layoutResources?.remove(id);
        this.viewResources?.remove(id);
        this.dialogResources?.remove(id);
        this.noticeResources?.remove(id);
        this.registry?.define('shell').resource('windows').publish();
      }),
      // 窗口尺寸变化：按新尺寸重算布局（原生视图与 DOM 共用同一份快照）。
      host.onWindowResized((id) => {
        void registry.dispatchCommand(
          { domain: 'shell', resource: layoutResourceName(id) },
          'resize',
          {},
          {
            origin: { type: 'service', id: 'shell' },
            changed: (ref, type) => registry.changed(ref, type),
            log: createLog('shell'),
          },
        );
      }),
      host.onWindowActivated((id) => {
        for (const [key, record] of this.windows.records) {
          this.windows.records.set(key, {
            ...record,
            active: key === id,
          });
        }
        // 始终留一个活动窗口：没有它，开设置页 / 插件页这类跳窗口的命令无所适从。
        if (
          ![...this.windows.records.values()].some((record) => record.active)
        ) {
          const first = this.windows.records.values().next().value;
          if (first)
            this.windows.records.set(first.id, { ...first, active: true });
        }
        this.registry?.define('shell').resource('windows').publish();
      }),
      // 网页自己的导航：302、SSO 跳转、页内路由都算。地址栏与标签跟最终文档走，
      // 否则打开一个跳登录页的站点后，地址会一直停在最初那一条上。
      host.onWebNavigated((windowId, viewId, url) => {
        const records = this.views.records.get(windowId);
        const record = records?.get(viewId);
        if (!records || !record || record.url === url) return;
        const next = { ...record, url };
        records.set(viewId, next);
        this.registry
          ?.define('shell')
          .resourceOf(viewResourceName(windowId, viewId))
          ?.patch({ url });
        this.registry
          ?.define('shell')
          .resourceOf(viewsResourceName(windowId))
          ?.publish();
        this.viewEvents.emit([
          {
            type: 'updated',
            view: summarizeView(windowId, next),
            changed: ['address'],
          },
        ]);
      }),
      // 跟随系统时 state.theme 只能由平台事件刷新；显式 light/dark 忽略系统变化。
      host.onSystemThemeChanged((theme) => {
        if (this.appearance.source !== 'system') return;
        if (this.appearance.theme === theme) return;
        this.appearance.theme = theme;
        this.registry?.define('shell').resource('appearance').patch({ theme });
      }),
    );
  }

  stop(): void {
    this.windows.records.clear();
    for (const windowId of this.views.records.keys()) {
      this.viewResources?.remove(windowId);
    }
    this.views.records.clear();
    this.viewResources = null;
    for (const id of this.layouts.records.keys())
      this.layoutResources?.remove(id);
    this.layouts.records.clear();
    this.layoutResources = null;
    this.appearance.theme = 'dark';
    this.appearance.source = 'system';
    this.appearance.zoom = 1;
    this.interaction.session = null;
    this.menu.items = [];
    for (const windowId of Array.from(this.dialogs.byWindow.keys())) {
      this.dialogResources?.remove(windowId);
    }
    for (const windowId of Array.from(this.notices.byWindow.keys())) {
      this.noticeResources?.remove(windowId);
    }
    this.dialogs.byWindow.clear();
    this.notices.byWindow.clear();
    this.dialogResources = null;
    this.noticeResources = null;

    for (const off of this.offs.splice(0)) off();
    this.registry = null;
  }
}
