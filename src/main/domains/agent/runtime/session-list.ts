/** 会话列表投影（不持有 AgentHost 状态）。 */
import { readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { SessionMeta } from '../../../../shared/types.ts';
import {
  markStartupEvent,
  measureStartup,
} from '../../../diagnostics/startup-profile.ts';
import {
  clearSessionMetaCache,
  pruneSessionMetaCache,
  readSessionScan,
  sessionMetaStats,
} from './session-index.ts';
import {
  composeSessionRows,
  type ScannedSessionFile,
} from './session-list-compose.ts';

interface DirFingerprint {
  /** 目录内会话文件的名字 / 大小 / mtime 签名，用于判断列表是否可复用。 */
  signature: string;
  /** 规范化路径集合：用于清理已删除 / 改名文件的元数据缓存。 */
  presentKeys: Set<string>;
  files: Array<{ name: string; path: string }>;
}

interface ListCacheEntry {
  signature: string;
  rows: SessionMeta[];
}

const listCache = new Map<string, ListCacheEntry>();
const listInFlight = new Map<
  string,
  { signature: string; generation: number; promise: Promise<SessionMeta[]> }
>();
const listGeneration = new Map<string, number>();

function normalizeKey(path: string): string {
  const resolved = resolve(path);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function listKey(workspacePath: string, sessionsDir: string): string {
  return `${normalizeKey(workspacePath)}\u0000${normalizeKey(sessionsDir)}`;
}

/** 工作区切换 / 停止时释放列表与文件扫描缓存。 */
export function clearSessionListCaches(): void {
  listCache.clear();
  listInFlight.clear();
  listGeneration.clear();
  clearSessionMetaCache();
}

async function fingerprintDir(sessionsDir: string): Promise<DirFingerprint> {
  let names: string[];
  try {
    names = (await readdir(sessionsDir))
      .filter((name) => name.endsWith('.jsonl'))
      .sort();
  } catch {
    return { signature: '', presentKeys: new Set(), files: [] };
  }
  const entries: Array<{
    name: string;
    path: string;
    size: number;
    mtimeMs: number;
  }> = [];
  const presentKeys = new Set<string>();
  await Promise.all(
    names.map(async (name) => {
      const path = join(sessionsDir, name);
      try {
        const info = await stat(path);
        entries.push({
          name,
          path,
          size: info.size,
          mtimeMs: info.mtimeMs,
        });
        presentKeys.add(normalizeKey(path));
      } catch {
        /* 读取期间文件消失：不进指纹，下次再算 */
      }
    }),
  );
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return {
    signature: entries
      .map((entry) => `${entry.name}:${entry.size}:${entry.mtimeMs}`)
      .join('|'),
    presentKeys,
    files: entries.map((entry) => ({ name: entry.name, path: entry.path })),
  };
}

async function computeSessionList(
  workspacePath: string,
  sessionsDir: string,
  fingerprint: DirFingerprint,
): Promise<SessionMeta[]> {
  return measureStartup(
    'session.scan',
    async () => {
      // 与 pi 的目录扫描顺序一致：文件名倒序；compose 内部再按 modified / updatedAt 稳定排序。
      const ordered = [...fingerprint.files].sort((a, b) =>
        b.name.localeCompare(a.name),
      );
      const scanned: ScannedSessionFile[] = [];
      for (const file of ordered) {
        scanned.push({
          path: file.path,
          scan: await readSessionScan(file.path),
        });
      }
      const rows = composeSessionRows(scanned, { workspacePath, sessionsDir });
      markStartupEvent('session.meta.stats', {
        ...sessionMetaStats(),
        files: fingerprint.files.length,
        scanned: scanned.length,
      });
      return rows;
    },
    { sessionsDir, files: fingerprint.files.length },
  );
}

export async function listSessions(
  workspacePath: string,
  sessionsDir: string,
  options: { fresh?: boolean } = {},
): Promise<SessionMeta[]> {
  const key = listKey(workspacePath, sessionsDir);
  const fingerprint = await fingerprintDir(sessionsDir);
  pruneSessionMetaCache(sessionsDir, fingerprint.presentKeys);
  if (!options.fresh) {
    const cached = listCache.get(key);
    if (cached && cached.signature === fingerprint.signature) {
      return cached.rows.slice();
    }
    const pending = listInFlight.get(key);
    if (pending && pending.signature === fingerprint.signature) {
      return (await pending.promise).slice();
    }
  }
  const generation = (listGeneration.get(key) ?? 0) + 1;
  listGeneration.set(key, generation);
  let promise: Promise<SessionMeta[]>;
  promise = computeSessionList(workspacePath, sessionsDir, fingerprint).finally(
    () => {
      if (listInFlight.get(key)?.promise === promise) listInFlight.delete(key);
    },
  );
  listInFlight.set(key, {
    signature: fingerprint.signature,
    generation,
    promise,
  });
  const rows = await promise;
  // 只有最新一轮计算可以写入缓存：快速连续刷新时旧结果不覆盖新结果。
  if (listGeneration.get(key) === generation) {
    listCache.set(key, { signature: fingerprint.signature, rows });
  }
  return rows.slice();
}
