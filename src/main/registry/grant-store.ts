/**
 * 命令授权存储：session / once 在内存，always 写用户设置。
 *
 * 只保存命令指纹与签名，不落参数原文；读取 always 时做 schema 校验，
 * 任何损坏都按「没有授权」处理（fail-closed）。
 */

import type { CommandEntry, GrantReader } from './command.ts';
import { grantWithin, type GrantScope } from './command.ts';

/** always 的持久化端口：由组合根接到 settings.json 的命名空间。 */
export interface CommandGrantStorage {
  load(): unknown;
  save(value: unknown): void;
}

export interface CommandGrantStoreOptions {
  storage?: CommandGrantStorage;
  /** 测试注入时钟；缺省 Date.now。 */
  now?: () => number;
  /** once 的有效期；缺省 5 分钟。 */
  onceTtlMs?: number;
}

export interface CommandGrantView {
  scope: GrantScope;
  owner: string;
  /** domain/resource/action */
  command: string;
  workspaceId?: string;
  grantedAt: string;
  pluginVersion?: string;
}

interface GrantRecord {
  scope: GrantScope;
  owner: string;
  command: string;
  workspaceId?: string;
  pluginVersion?: string;
  commandSignature: string;
  grantedAt: string;
  /** 仅 once 使用。 */
  expiresAt?: number;
}

const DEFAULT_ONCE_TTL_MS = 5 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function commandKeyOf(entry: CommandEntry): string {
  return `${entry.address.domain}/${entry.address.resource}/${entry.action}`;
}

function sessionKey(workspaceId: string | undefined, command: string): string {
  return `${workspaceId ?? ''}\u0000${command}`;
}

function onceKey(
  workspaceId: string | undefined,
  command: string,
  fingerprint: string,
): string {
  return `${workspaceId ?? ''}\u0000${command}\u0000${fingerprint}`;
}

function alwaysKey(entry: CommandEntry): string {
  return `${entry.owner}:${commandKeyOf(entry)}`;
}

export class CommandGrantStore implements GrantReader {
  private readonly sessions = new Map<string, GrantRecord>();
  private readonly onces = new Map<string, GrantRecord>();
  private readonly always = new Map<string, GrantRecord>();
  private loaded = false;
  private readonly storage?: CommandGrantStorage;
  private readonly now: () => number;
  private readonly onceTtlMs: number;

  constructor(options: CommandGrantStoreOptions = {}) {
    this.storage = options.storage;
    this.now = options.now ?? Date.now;
    this.onceTtlMs = options.onceTtlMs ?? DEFAULT_ONCE_TTL_MS;
  }

  standingOf(entry: CommandEntry, workspaceId?: string): GrantScope | null {
    this.loadAlways();
    const command = commandKeyOf(entry);
    const session = this.sessions.get(sessionKey(workspaceId, command));
    if (session && this.matches(entry, session)) return session.scope;
    const always = this.always.get(alwaysKey(entry));
    if (always && this.matches(entry, always)) return always.scope;
    return null;
  }

  takeOnce(
    entry: CommandEntry,
    fingerprint: string,
    workspaceId?: string,
  ): boolean {
    const key = onceKey(workspaceId, commandKeyOf(entry), fingerprint);
    const record = this.onces.get(key);
    if (!record) return false;
    // 先消费再校验：过期或签名变化的记录绝不留给下一次调用复用。
    this.onces.delete(key);
    if ((record.expiresAt ?? 0) <= this.now()) return false;
    return this.matches(entry, record);
  }

  /** 创建授权；范围超出命令的 maxGrant 时拒绝。 */
  grant(
    entry: CommandEntry,
    scope: GrantScope,
    workspaceId: string | undefined,
    fingerprint?: string,
  ): boolean {
    if (entry.ownerType !== 'plugin') return false;
    if ((entry.agentExposure ?? 'deny') === 'deny') return false;
    if (!grantWithin(scope, entry.maxGrant ?? 'always')) return false;
    if (!entry.commandSignature) return false;

    const now = this.now();
    const record: GrantRecord = {
      scope,
      owner: entry.owner,
      command: commandKeyOf(entry),
      ...(workspaceId ? { workspaceId } : {}),
      ...(entry.pluginVersion !== undefined
        ? { pluginVersion: entry.pluginVersion }
        : {}),
      commandSignature: entry.commandSignature,
      grantedAt: new Date(now).toISOString(),
      ...(scope === 'once' ? { expiresAt: now + this.onceTtlMs } : {}),
    };

    if (scope === 'always') {
      this.loadAlways();
      const key = alwaysKey(entry);
      const previous = this.always.get(key);
      this.always.set(key, record);
      try {
        this.persist();
      } catch {
        if (previous) this.always.set(key, previous);
        else this.always.delete(key);
        return false;
      }
      return true;
    }

    if (scope === 'session') {
      this.sessions.set(sessionKey(workspaceId, record.command), record);
      return true;
    }

    if (!fingerprint) return false;
    this.onces.set(onceKey(workspaceId, record.command, fingerprint), record);
    return true;
  }

  /** 撤销某条命令的某个范围；用于卡片结算失败与工具层清理。 */
  revoke(entry: CommandEntry, scope: GrantScope, workspaceId?: string): void {
    const command = commandKeyOf(entry);
    if (scope === 'always') {
      this.loadAlways();
      if (this.always.delete(alwaysKey(entry))) this.persist();
      return;
    }
    if (scope === 'session') {
      this.sessions.delete(sessionKey(workspaceId, command));
      return;
    }
    const prefix = `${sessionKey(workspaceId, command)}\u0000`;
    for (const key of this.onces.keys()) {
      if (key.startsWith(prefix)) this.onces.delete(key);
    }
  }

  /** 设置页撤销：按命令地址（不再需要 CommandEntry）。 */
  revokeCommand(
    command: string,
    scope: GrantScope,
    workspaceId?: string,
  ): boolean {
    let removed = false;
    if (scope === 'always') {
      this.loadAlways();
      for (const [key, record] of this.always) {
        if (record.command !== command) continue;
        this.always.delete(key);
        removed = true;
      }
      if (removed) this.persist();
      return removed;
    }
    if (scope === 'session') {
      removed = this.sessions.delete(sessionKey(workspaceId, command));
      return removed;
    }
    const prefix = `${sessionKey(workspaceId, command)}\u0000`;
    for (const key of this.onces.keys()) {
      if (!key.startsWith(prefix)) continue;
      this.onces.delete(key);
      removed = true;
    }
    return removed;
  }

  /** 全部撤销：设置页的「全部撤销」。 */
  revokeAll(): void {
    this.loadAlways();
    this.sessions.clear();
    this.onces.clear();
    if (this.always.size === 0) return;
    this.always.clear();
    this.persist();
  }

  /** 插件卸载 / 重载：清掉该插件的 session 与 once；always 保留待签名失效。 */
  clearOwner(owner: string): void {
    for (const [key, record] of this.sessions) {
      if (record.owner === owner) this.sessions.delete(key);
    }
    for (const [key, record] of this.onces) {
      if (record.owner === owner) this.onces.delete(key);
    }
  }

  /**
   * 按当前有效命令集合清理孤儿授权。
   *
   * 命令不存在、签名或版本变化、显式 deny、超出 maxGrant 的记录都删除；
   * 插件升级后首次加载时调用一次即可。
   */
  prune(entries: readonly CommandEntry[]): void {
    const byKey = new Map<string, CommandEntry>();
    for (const entry of entries) {
      if (entry.ownerType !== 'plugin') continue;
      byKey.set(
        `plugin\u0000${entry.owner}\u0000${commandKeyOf(entry)}`,
        entry,
      );
    }
    const valid = (record: GrantRecord): boolean => {
      const entry = byKey.get(
        `plugin\u0000${record.owner}\u0000${record.command}`,
      );
      if (!entry) return false;
      if ((entry.agentExposure ?? 'deny') === 'deny') return false;
      if (!grantWithin(record.scope, entry.maxGrant ?? 'always')) return false;
      return this.matches(entry, record);
    };

    this.loadAlways();
    let persisted = false;
    for (const [key, record] of this.always) {
      if (valid(record)) continue;
      this.always.delete(key);
      persisted = true;
    }
    if (persisted) {
      try {
        this.persist();
      } catch {
        // 清理失败不影响运行；下次加载会再次忽略失效记录。
      }
    }
    for (const [key, record] of this.sessions) {
      if (!valid(record)) this.sessions.delete(key);
    }
    for (const [key, record] of this.onces) {
      if (!valid(record)) this.onces.delete(key);
    }
  }

  list(): CommandGrantView[] {
    this.loadAlways();
    const views: CommandGrantView[] = [];
    for (const record of this.sessions.values()) {
      views.push(this.viewOf(record));
    }
    for (const record of this.always.values()) {
      views.push(this.viewOf(record));
    }
    return views.sort((a, b) => a.grantedAt.localeCompare(b.grantedAt));
  }

  private viewOf(record: GrantRecord): CommandGrantView {
    return {
      scope: record.scope,
      owner: record.owner,
      command: record.command,
      ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
      grantedAt: record.grantedAt,
      ...(record.pluginVersion !== undefined
        ? { pluginVersion: record.pluginVersion }
        : {}),
    };
  }

  /** 签名与版本必须同时匹配：插件升级或命令描述变化后旧授权失效。 */
  private matches(entry: CommandEntry, record: GrantRecord): boolean {
    if (!entry.commandSignature) return false;
    if (record.commandSignature !== entry.commandSignature) return false;
    return record.pluginVersion === entry.pluginVersion;
  }

  private loadAlways(): void {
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
    const always = raw['always'];
    if (!isRecord(always)) return;
    for (const [key, value] of Object.entries(always)) {
      const record = this.parseAlways(key, value);
      if (record) this.always.set(key, record);
    }
  }

  private parseAlways(key: string, value: unknown): GrantRecord | null {
    if (!isRecord(value)) return null;
    if (value['scope'] !== 'always') return null;
    const signature = value['commandSignature'];
    const grantedAt = value['grantedAt'];
    if (typeof signature !== 'string' || typeof grantedAt !== 'string') {
      return null;
    }
    const version = value['pluginVersion'];
    if (version !== undefined && typeof version !== 'string') return null;
    const split = key.indexOf(':');
    if (split <= 0 || split === key.length - 1) return null;
    return {
      scope: 'always',
      owner: key.slice(0, split),
      command: key.slice(split + 1),
      ...(typeof version === 'string' ? { pluginVersion: version } : {}),
      commandSignature: signature,
      grantedAt,
    };
  }

  private persist(): void {
    if (!this.storage) return;
    const always: Record<string, unknown> = {};
    for (const [key, record] of this.always) {
      always[key] = {
        scope: 'always',
        ...(record.pluginVersion !== undefined
          ? { pluginVersion: record.pluginVersion }
          : {}),
        commandSignature: record.commandSignature,
        grantedAt: record.grantedAt,
      };
    }
    this.storage.save({ version: 1, always });
  }
}
