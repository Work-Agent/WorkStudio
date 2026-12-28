/**
 * 插件权限授权：清单申请、宿主记忆用户开关。
 *
 * 清单声明的权限默认开启，用户显式关闭后写入宿主 settings.json 的
 * workspaceStudio.pluginPermissions 命名空间，不写插件自己的数据目录。
 * 未声明的权限一律按无权限处理。
 */

import {
  PLUGIN_PERMISSION_TYPES,
  isPluginPermissionType,
  type PluginPermissionRequest,
  type PluginPermissionType,
  type PluginPermissionView,
} from '@work-studio/sdk';
import { isRecord } from '../platform/json.ts';

export interface PluginPermissionStorage {
  load(): unknown;
  save(value: unknown): void;
}

export interface PluginPermissionStoreOptions {
  storage?: PluginPermissionStorage;
  now?: () => number;
}

interface RevokedRecord {
  owner: string;
  permission: PluginPermissionType;
  revokedAt: string;
}

const MAX_PERMISSION_DESC_CHARS = 300;

function keyOf(owner: string, permission: PluginPermissionType): string {
  return `${owner}:${permission}`;
}

function parseKey(
  key: string,
): { owner: string; permission: PluginPermissionType } | null {
  const split = key.indexOf(':');
  if (split <= 0 || split === key.length - 1) return null;
  const owner = key.slice(0, split);
  const permission = key.slice(split + 1);
  if (!isPluginPermissionType(permission)) return null;
  return { owner, permission };
}

/** 校验并规范化清单里的 permissions 字段；未知权限直接拒绝装载。 */
export function normalizePermissionRequests(
  raw: unknown,
): PluginPermissionRequest[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error('permissions 必须是数组');
  const seen = new Set<PluginPermissionType>();
  const result: PluginPermissionRequest[] = [];
  for (const item of raw) {
    if (!isRecord(item)) throw new Error('权限声明项必须是对象');
    const type = item['type'];
    if (!isPluginPermissionType(type)) {
      throw new Error(
        `不支持的权限：${String(type)}（支持：${PLUGIN_PERMISSION_TYPES.join('、')}）`,
      );
    }
    if (seen.has(type)) continue;
    seen.add(type);
    const desc = item['desc'];
    if (desc !== undefined && typeof desc !== 'string') {
      throw new Error(`权限说明必须是字符串：${type}`);
    }
    const text =
      typeof desc === 'string'
        ? desc.trim().slice(0, MAX_PERMISSION_DESC_CHARS)
        : '';
    result.push({ type, ...(text ? { desc: text } : {}) });
  }
  return result;
}

export class PluginPermissionStore {
  private readonly revoked = new Map<string, RevokedRecord>();
  private loaded = false;
  private readonly storage?: PluginPermissionStorage;
  private readonly now: () => number;

  constructor(options: PluginPermissionStoreOptions = {}) {
    this.storage = options.storage;
    this.now = options.now ?? Date.now;
  }

  /** 声明过的权限默认开启，只有用户显式关闭过才拒绝。 */
  isGranted(pluginId: string, permission: PluginPermissionType): boolean {
    this.load();
    return !this.revoked.has(keyOf(pluginId, permission));
  }

  set(
    pluginId: string,
    permission: PluginPermissionType,
    granted: boolean,
  ): void {
    this.load();
    const key = keyOf(pluginId, permission);
    if (granted) {
      if (!this.revoked.delete(key)) return;
    } else {
      if (this.revoked.has(key)) return;
      this.revoked.set(key, {
        owner: pluginId,
        permission,
        revokedAt: new Date(this.now()).toISOString(),
      });
    }
    this.persist();
  }

  /** 卸载时清掉该插件的关闭记录；重新安装回到默认开启。 */
  clearOwner(pluginId: string): void {
    this.load();
    let changed = false;
    for (const [key, record] of this.revoked) {
      if (record.owner !== pluginId) continue;
      this.revoked.delete(key);
      changed = true;
    }
    if (changed) this.persist();
  }

  /** 更新后清单不再申请的权限同步清理关闭记录。 */
  prune(pluginId: string, declared: readonly PluginPermissionType[]): void {
    this.load();
    const allowed = new Set(declared);
    let changed = false;
    for (const [key, record] of this.revoked) {
      if (record.owner !== pluginId || allowed.has(record.permission)) continue;
      this.revoked.delete(key);
      changed = true;
    }
    if (changed) this.persist();
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.storage) return;
    let raw: unknown;
    try {
      raw = this.storage.load();
    } catch {
      return;
    }
    if (!isRecord(raw)) return;
    const revoked = raw['revoked'];
    if (!isRecord(revoked)) return;
    for (const [key, value] of Object.entries(revoked)) {
      const parsed = parseKey(key);
      if (!parsed || !isRecord(value)) continue;
      const revokedAt = value['revokedAt'];
      if (typeof revokedAt !== 'string') continue;
      this.revoked.set(key, { ...parsed, revokedAt });
    }
  }

  private persist(): void {
    if (!this.storage) return;
    const revoked: Record<string, { revokedAt: string }> = {};
    for (const [key, record] of this.revoked) {
      revoked[key] = { revokedAt: record.revokedAt };
    }
    this.storage.save({ version: 1, revoked });
  }
}

/** 把清单申请项与当前授权合成为可渲染的权限视图；没有申请时返回 undefined。 */
export function permissionViewsOf(
  pluginId: string,
  declared: readonly PluginPermissionRequest[] | undefined,
  store: PluginPermissionStore,
): PluginPermissionView[] | undefined {
  if (!declared || declared.length === 0) return undefined;
  return declared.map((item) => ({
    type: item.type,
    ...(item.desc ? { desc: item.desc } : {}),
    granted: store.isGranted(pluginId, item.type),
  }));
}
