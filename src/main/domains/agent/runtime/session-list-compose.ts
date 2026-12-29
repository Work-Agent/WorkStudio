/**
 * 会话列表组装（纯函数）：过滤、排序、合并为 SessionMeta 行。
 *
 * 不读盘、不缓存、不发布资源；由 session-list.ts 调用。
 * cwd 过滤与排序语义严格对齐 @earendil-works/pi-coding-agent 1.2.0
 * 的 SessionManager.list()，最终排序保持 WorkStudio 原有的 updatedAt 倒序。
 */
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import type { SessionMeta } from '../../../../shared/types.ts';
import type { SessionFileScan, PiSessionFields } from './session-file-scan.ts';

export interface ScannedSessionFile {
  path: string;
  scan: SessionFileScan;
}

export interface ComposeSessionOptions {
  workspacePath: string;
  sessionsDir: string;
}

export type SessionRow = SessionMeta & { updatedAt: number };

function normalizePiPath(input: string): string {
  let normalized = input;
  if (
    process.platform === 'win32' &&
    normalized.startsWith('/') &&
    !normalized.startsWith('//') &&
    !normalized.includes('\\')
  ) {
    const match = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(
      normalized,
    );
    if (match) {
      normalized = `${match[1]!.toUpperCase()}:\\${(match[2] ?? '').replaceAll('/', '\\')}`;
    }
  }
  const home = homedir();
  if (normalized === '~') return home;
  if (
    normalized.startsWith('~/') ||
    (process.platform === 'win32' && normalized.startsWith('~\\'))
  )
    return join(home, normalized.slice(2));
  if (normalized.startsWith('file://')) return fileURLToPath(normalized);
  return normalized;
}

function resolvePiPath(input: string): string {
  const normalized = normalizePiPath(input);
  return isAbsolute(normalized)
    ? resolve(normalized)
    : resolve(process.cwd(), normalized);
}

/** 与 pi 的 getDefaultSessionDirPath 一致（默认 agent 目录取自 pi 公共接口）。 */
export function piDefaultSessionDirPath(workspacePath: string): string {
  const resolvedCwd = resolvePiPath(workspacePath);
  const resolvedAgentDir = resolvePiPath(getAgentDir());
  const safePath = `--${resolvedCwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
  return join(resolvedAgentDir, 'sessions', safePath);
}

/** 与 pi 的 SessionManager.list filterCwd 判据一致。 */
export function piFilterCwdEnabled(
  sessionsDir: string,
  workspacePath: string,
): boolean {
  return (
    normalizePiPath(sessionsDir) !== piDefaultSessionDirPath(workspacePath)
  );
}

function piCwdMatches(cwd: string, workspacePath: string): boolean {
  return (
    typeof cwd === 'string' &&
    cwd !== '' &&
    resolvePiPath(cwd) === resolvePiPath(workspacePath)
  );
}

export function composeSessionRows(
  files: readonly ScannedSessionFile[],
  options: ComposeSessionOptions,
): SessionRow[] {
  const filterCwd = piFilterCwdEnabled(
    options.sessionsDir,
    options.workspacePath,
  );
  const entries: Array<{ scan: SessionFileScan; pi: PiSessionFields }> = [];
  for (const file of files) {
    const pi = file.scan.pi;
    if (!pi) continue;
    if (filterCwd && !piCwdMatches(pi.cwd, options.workspacePath)) continue;
    entries.push({ scan: file.scan, pi });
  }
  // 与 pi 一致：先按 modified 倒序（稳定排序，tie 保持调用方传入的文件名顺序）。
  entries.sort((a, b) => b.pi.modified - a.pi.modified);
  const rows: SessionRow[] = entries.map(({ scan, pi }) => {
    const meta = scan.meta;
    const updatedAt = meta.updatedAt ?? pi.created;
    return {
      path: meta.path,
      ...(meta.id ? { id: meta.id } : {}),
      name: pi.name ?? meta.name,
      createdAt: pi.created,
      updatedAt,
      ...(meta.preview ? { reply: meta.preview } : {}),
      preview: meta.preview || pi.firstMessage,
      ...(meta.tokens ? { tokens: meta.tokens } : {}),
      messageCount: pi.messageCount,
    };
  });
  // 最终排序沿用 WorkStudio 原有规则：updatedAt 倒序（稳定）。
  rows.sort((a, b) => b.updatedAt - a.updatedAt);
  return rows;
}
