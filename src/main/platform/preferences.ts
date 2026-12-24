/**
 * 应用级偏好与工作区策略。
 *
 * 两者都寄存在 settings.json 的 workspaceStudio 命名空间：
 * 用户偏好写数据根，工作区策略写 workspaces/<id>/settings.json。
 */

import {
  writeNamespace,
  readNamespace,
  readJson,
  writeJson,
  isRecord,
} from './json.ts';
import {
  DEFAULT_PLUGIN_SOURCE,
  type PluginSource,
} from '../../shared/plugin-sources.ts';
import type { StorageLayout } from './paths.ts';

export const SETTINGS_NAMESPACE = 'workspaceStudio';

/** 更新包来源：GitHub Releases 或腾讯云 COS 镜像。 */
export type UpdateSource = 'github' | 'cos';

/** 更新方式：启动时自动检查并下载新版本 / 仅在用户点击时检查。 */
export type UpdateMode = 'auto' | 'manual';

/** 代理策略：直接连接 / 跟随系统 / 手动填写代理地址。 */
export type ProxySetting =
  | { type: 'direct' }
  | { type: 'system' }
  | { type: 'manual'; url: string };

/**
 * 网络素材检索偏好：模板 + 上限。
 *
 * `{q}` 会被替换成 `encodeURIComponent(query)`；换搜索引擎只需要换这两条模板，
 * 不用改代码。全量候选上限与会话预算防的是"一次 deck 烧掉几十万 token"。
 */
export interface WebSearchPreferences {
  imageUrl: string;
  pageUrl: string;
  maxCandidates: number;
  thumbWidth: number;
  /** 候选小于这个宽度按图标处理。 */
  minWidth: number;
  /** 每个工作区 10 分钟内的候选总数；0 表示不限。 */
  sessionBudget: number;
  /**
   * 优先站点：命中这些域名的候选排到前面（★），不做硬过滤；
   * 一次检索里一条都没命中时，会用第一个域名补一轮站内检索。
   */
  allowedDomains: string[];
}

export const DEFAULT_WEB_SEARCH: WebSearchPreferences = {
  imageUrl: 'https://image.baidu.com/search/index?tn=baiduimage&word={q}',
  pageUrl: 'https://www.baidu.com/s?wd={q}',
  maxCandidates: 8,
  thumbWidth: 320,
  minWidth: 600,
  sessionBudget: 40,
  allowedDomains: [],
};

export interface UserPreferences {
  proxy: ProxySetting;
  updateSource: UpdateSource;
  updateMode: UpdateMode;
  /** 插件目录渠道：默认国内 COS 镜像，可切 GitHub。 */
  pluginSource: PluginSource;
  webSearch: WebSearchPreferences;
  /** 会话是否展示思考过程与工具调用（均折叠）；默认关闭。 */
  showActivity: boolean;
  /** 网页写入类操作前是否弹出确认卡；默认开启，关闭即全部允许。 */
  webActionConfirm: boolean;
  /** 任务完成时提醒；默认开启。 */
  taskNotifyDone: boolean;
  /** 任务失败时提醒；默认开启。 */
  taskNotifyFailed: boolean;
  /** 任务提醒时播放提示音；默认开启。 */
  taskNotifySound: boolean;
  /** 任务提醒时弹出系统通知；默认开启。 */
  taskNotifySystem: boolean;
}

function clampInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

/**
 * 旧版内建模板：等于它就说明用户没改过，跟着新默认走。
 * 否则换默认引擎对已装用户永远无效（settings.json 里的旧串会一直生效）。
 */
const LEGACY_TEMPLATES = new Set([
  'https://www.bing.com/search?q={q}',
  'https://www.bing.com/images/search?q={q}',
  'https://www.bing.com/images/search?q={q}&form=HDRSC2',
]);

function templateOr(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  // 模板必须带 {q}，否则检索词无处可去。
  if (!text.includes('{q}')) return fallback;
  return LEGACY_TEMPLATES.has(text) ? fallback : text;
}

export function parseWebSearchPreferences(
  value: unknown,
): WebSearchPreferences {
  const raw = isRecord(value) ? value : {};
  const domains = Array.isArray(raw['allowedDomains'])
    ? raw['allowedDomains']
        .map((item) => (typeof item === 'string' ? item.trim() : ''))
        .filter((item) => item.length > 0)
    : [];
  return {
    imageUrl: templateOr(raw['imageUrl'], DEFAULT_WEB_SEARCH.imageUrl),
    pageUrl: templateOr(raw['pageUrl'], DEFAULT_WEB_SEARCH.pageUrl),
    maxCandidates: clampInt(
      raw['maxCandidates'],
      DEFAULT_WEB_SEARCH.maxCandidates,
      1,
      12,
    ),
    thumbWidth: clampInt(
      raw['thumbWidth'],
      DEFAULT_WEB_SEARCH.thumbWidth,
      120,
      1024,
    ),
    minWidth: clampInt(raw['minWidth'], DEFAULT_WEB_SEARCH.minWidth, 120, 4000),
    sessionBudget: clampInt(
      raw['sessionBudget'],
      DEFAULT_WEB_SEARCH.sessionBudget,
      0,
      500,
    ),
    allowedDomains: domains,
  };
}

/**
 * 兼容旧版 `proxy: string`：非空字符串视为手动代理。
 * 未配置时跟随系统：有系统代理（VPN）就用，没有就是直连。
 */
function parseProxySetting(value: unknown): ProxySetting {
  if (isRecord(value)) {
    if (value['type'] === 'system') return { type: 'system' };
    if (value['type'] === 'manual') {
      const url = typeof value['url'] === 'string' ? value['url'].trim() : '';
      if (url) return { type: 'manual', url };
    }
    if (value['type'] === 'direct') return { type: 'direct' };
    return { type: 'system' };
  }
  if (typeof value === 'string' && value.trim()) {
    return { type: 'manual', url: value.trim() };
  }
  return { type: 'system' };
}

/** 偏好代理 → Electron session 代理配置；手动模式未填地址时退化为直接连接。 */
export function proxyConfig(setting: ProxySetting): {
  mode?: 'direct' | 'system';
  proxyRules?: string;
} {
  if (setting.type === 'manual' && setting.url) {
    return { proxyRules: setting.url };
  }
  return { mode: setting.type === 'system' ? 'system' : 'direct' };
}

/** 代理缓存键：值不变时不重复调用 setProxy。 */
export function proxyKey(setting: ProxySetting): string {
  const config = proxyConfig(setting);
  return config.proxyRules ?? config.mode ?? 'direct';
}

/**
 * Electron resolveProxy 结果 → 可展示的代理地址。
 * 形如 `PROXY 127.0.0.1:7890; DIRECT`；直连（DIRECT）返回 null。
 */
export function parseResolvedProxy(result: string): string | null {
  const first = result.split(';')[0]?.trim() ?? '';
  const match = /^(PROXY|HTTPS|SOCKS5?|SOCKS4)\s+(\S+)$/i.exec(first);
  if (!match) return null;
  const type = match[1]!.toUpperCase();
  const scheme =
    type === 'HTTPS' ? 'https' : type.startsWith('SOCKS') ? 'socks5' : 'http';
  return `${scheme}://${match[2]}`;
}

export function readUserPreferences(layout: StorageLayout): UserPreferences {
  const raw = readNamespace(layout.userSettingsFile, SETTINGS_NAMESPACE);
  return {
    proxy: parseProxySetting(raw['proxy']),
    updateSource: raw['updateSource'] === 'github' ? 'github' : 'cos',
    updateMode: raw['updateMode'] === 'manual' ? 'manual' : 'auto',
    pluginSource:
      raw['pluginSource'] === 'github' ? 'github' : DEFAULT_PLUGIN_SOURCE,
    webSearch: parseWebSearchPreferences(raw['webSearch']),
    showActivity: raw['showActivity'] === true,
    webActionConfirm: raw['webActionConfirm'] !== false,
    taskNotifyDone: raw['taskNotifyDone'] !== false,
    taskNotifyFailed: raw['taskNotifyFailed'] !== false,
    taskNotifySound: raw['taskNotifySound'] !== false,
    taskNotifySystem: raw['taskNotifySystem'] !== false,
  };
}

/** 仓库转公开后，清掉旧版本曾写入的 GitHub 访问令牌。 */
export function clearLegacyGithubToken(layout: StorageLayout): void {
  const file = layout.userSettingsFile;
  const document = readJson(file);
  const namespace = document[SETTINGS_NAMESPACE];
  if (!isRecord(namespace) || !('githubToken' in namespace)) return;
  delete namespace.githubToken;
  writeJson(file, document);
}

export function writeUserPreferences(
  layout: StorageLayout,
  patch: Partial<UserPreferences>,
): UserPreferences {
  const next = { ...readUserPreferences(layout), ...patch };
  writeNamespace(layout.userSettingsFile, SETTINGS_NAMESPACE, { ...next });
  return next;
}
