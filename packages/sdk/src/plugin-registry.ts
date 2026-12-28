/**
 * 插件注册表：App 级平铺列表，管理已安装与可安装插件。
 *
 * 与 workspace 的资源树是两套独立资源；这里不携带 wsId。
 */

import type { PluginPermissionType } from './manifest.ts';

export type PluginRegistryState =
  | 'installed'
  | 'available'
  | 'update'
  | 'broken';

/** 插件申请项的当前授权状态，供插件列表渲染权限开关。 */
export interface PluginPermissionView {
  type: PluginPermissionType;
  desc?: string;
  granted: boolean;
}

export interface PluginRegistryEntry {
  id: string;
  name: string;
  version: string;
  description?: string;
  stage?: 'installed' | 'ready' | 'error' | 'broken';
  state: PluginRegistryState;
  installedVersion?: string;
  icon?: string;
  /** 使用说明（Markdown 原文）地址；打开详情时按需拉取。 */
  readme?: string;
  builtin?: boolean;
  hasConfig?: boolean;
  /** 已安装插件清单申请的权限及授权状态；未申请时不带。 */
  permissions?: PluginPermissionView[];
  error?: string;
}

export interface PluginTaskView {
  id: string;
  source: string;
  label: string;
  status: 'running' | 'ready' | 'error' | 'cancelled';
  phase: string;
  received: number;
  total: number | null;
  message: string;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

/** 插件目录渠道：cos 为国内镜像，github 为官方 raw。 */
export type PluginCatalogSource = 'cos' | 'github';

export interface PluginCatalogView {
  /** 当前渠道：来源切换据此回显。 */
  source?: PluginCatalogSource;
  /** 当前目录地址。 */
  url?: string;
  fetchedAt: number | null;
  stale: boolean;
  error?: string;
}

export interface PluginRegistrySnapshot {
  revision: number;
  installed: PluginRegistryEntry[];
  available: PluginRegistryEntry[];
  catalog: PluginCatalogView;
  task: PluginTaskView | null;
}
