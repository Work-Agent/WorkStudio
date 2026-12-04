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

export interface UserPreferences {
  locale: string | null;
  proxy: ProxySetting;
  updateSource: UpdateSource;
  updateMode: UpdateMode;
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

export function readUserPreferences(layout: StorageLayout): UserPreferences {
  const raw = readNamespace(layout.userSettingsFile, SETTINGS_NAMESPACE);
  return {
    locale: typeof raw['locale'] === 'string' ? raw['locale'] : null,
    proxy: parseProxySetting(raw['proxy']),
    updateSource: raw['updateSource'] === 'github' ? 'github' : 'cos',
    updateMode: raw['updateMode'] === 'manual' ? 'manual' : 'auto',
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
