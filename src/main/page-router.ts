/**
 * 业务页面目标 → 页面地址。
 *
 * shell 只负责开标签；这里决定系统页走 work://，插件页走 plugin://。
 * 资源页的插件归属由 PluginManager 提供，PageRouter 不解释 ref。
 */

import { pluginUrl, settingsTitle, workUrl } from '../shared/pages.ts';
import { canonicalRef } from './transport/ref.ts';
import type { Protocols } from './protocols.ts';
import type { PluginManager } from './plugin/manager.ts';

export type PageTarget =
  | { type: 'welcome'; workspaceId: string }
  | { type: 'settings'; workspaceId: string; pageId?: string }
  | {
      type: 'resource';
      workspaceId: string;
      ref: string;
      locator?: string;
      /** 页面定位参数；不参与标签身份，同一 ref 仍是同一个标签。 */
      query?: Record<string, string>;
    }
  | {
      type: 'plugin';
      workspaceId: string;
      pluginId: string;
      surface: 'content' | 'settings';
      ref?: string;
      /** 页面定位参数；不参与标签身份。 */
      query?: Record<string, string>;
    }
  | { type: 'web'; workspaceId: string; url: string; title?: string };

export interface ResolvedPage {
  type: PageTarget['type'];
  url: string;
  title: string;
  /** 标签复用键：资源 ref、插件页地址或网页 URL。 */
  contentPath: string;
  ref?: string;
  locator?: string;
  pluginId?: string;
}

export interface PageRouterOptions {
  /** 资源页打开前登记 workspace/<wsId>/<ref>。 */
  openRef?: (ref: string, workspaceId: string) => void;
  /** 设置卡片 id → 卡片名；标签标题与地址栏共用同一套卡片名。 */
  settingsPageLabel?: (pageId: string) => string | undefined;
}

export function pluginViewId(
  id: string,
  surface: 'settings' | 'content',
  ref = '',
): string {
  return surface === 'content' && ref
    ? `plugin:${id}:content:${ref}`
    : `plugin:${id}:${surface}`;
}

export class PageRouter {
  constructor(
    private readonly protocols: Protocols,
    private readonly plugins: PluginManager,
    private readonly options: PageRouterOptions = {},
  ) {}

  resolve(target: PageTarget): ResolvedPage {
    switch (target.type) {
      case 'welcome':
        return page('welcome', workUrl('welcome'), '我的工作');
      case 'settings': {
        const card =
          target.pageId && target.pageId !== 'home' ? target.pageId : undefined;
        if (card === 'welcome')
          return page('welcome', workUrl('welcome'), '我的工作');
        if (card === 'plugins')
          return page(
            'settings',
            workUrl('settings', card),
            '插件',
            'settings:plugins',
          );
        const label = card
          ? (this.options.settingsPageLabel?.(card) ?? card)
          : undefined;
        // 设置卡片共用同一个「设置」标签，切换卡片只导航页内地址。
        return page(
          'settings',
          workUrl('settings', card),
          settingsTitle(label),
        );
      }
      case 'web':
        return {
          type: 'web',
          url: target.url,
          title: target.title ?? target.url,
          contentPath: `web:${target.url}`,
        };
      case 'plugin': {
        const plugin = this.plugins.plugin(target.pluginId);
        if (!plugin) throw new Error(`插件不存在：${target.pluginId}`);
        if (target.surface === 'settings') {
          return {
            type: 'plugin',
            url: pluginUrl(plugin.id, 'settings', target.query ?? {}),
            title: `${plugin.label} · 设置`,
            contentPath: pluginViewId(plugin.id, 'settings'),
            pluginId: plugin.id,
          };
        }
        const ref = target.ref ?? '';
        return {
          type: 'plugin',
          // 宿主参数最后写入：插件 query 不能覆盖入口的 ref。
          url: pluginUrl(plugin.id, 'content', {
            ...target.query,
            ref,
          }),
          title: plugin.label,
          contentPath: pluginViewId(plugin.id, 'content', ref),
          ref,
          pluginId: plugin.id,
        };
      }
      case 'resource': {
        // 同一个文件只有一种 ref 写法：标签身份与订阅地址都取归一后的值。
        const ref = canonicalRef(target.ref);
        const plugin = this.plugins.pluginOfRef(ref);
        if (!plugin) throw new Error(`没有插件认领资源：${ref}`);
        this.options.openRef?.(ref, target.workspaceId);
        return {
          type: 'resource',
          // 宿主参数最后写入：插件 query 不能覆盖资源 ref 与定位。
          url: pluginUrl(plugin.id, 'content', {
            ...target.query,
            ref,
            ...(target.locator ? { locator: target.locator } : {}),
          }),
          title: plugin.label,
          contentPath: pluginViewId(plugin.id, 'content', ref),
          ref,
          ...(target.locator ? { locator: target.locator } : {}),
          pluginId: plugin.id,
        };
      }
    }
  }

  /** 页面注册表当前投影；系统页来自 Protocols，插件页来自 page 表。 */
  pages(): Array<{ id: string; label: string }> {
    return this.protocols.list().map((entry) => ({
      id: entry.id,
      label: entry.label,
    }));
  }
}

function page(
  type: 'welcome' | 'settings',
  url: string,
  title: string,
  contentPath = url,
): ResolvedPage {
  return { type, url, title, contentPath };
}
