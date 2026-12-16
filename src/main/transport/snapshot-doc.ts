/**
 * 快照文档：文件名与正文都由这里生成。
 *
 * 身份 = origin + pathname：query / hash 只是同一页的不同参数，
 * 重抓（哪怕换了 query）都更新同一份快照。文件名 = 域 / 路径 slug + 身份哈希；
 * 正文 = 头部（url / title / excerpt / domain / capturedAt / icon）+ Markdown。
 */

import { createHash } from 'node:crypto';
import {
  isVirtualRoute,
  snapshotDomain,
  snapshotIdentity,
  snapshotRouteOf,
  snapshotSiteDir,
  type SnapshotStep,
} from '../../shared/snapshots.ts';

/**
 * 快照身份：普通页面是协议 + 主机 + 路径（query / hash 不参与）；
 * 同 URL 的 SPA 屏把逻辑路由一并算进去，避免多个屏互相覆盖。
 */
export function snapshotKey(url: string, route?: readonly string[]): string {
  try {
    new URL(url);
  } catch {
    return url;
  }
  return snapshotIdentity(url, route);
}

/** 文件名 = 域 / 末段 slug + 身份哈希：同一页（含不同 query）只有一份。 */
export function snapshotFileName(
  url: string,
  route?: readonly string[],
): string {
  const domain = snapshotSiteDir(snapshotDomain(url));
  const segments = snapshotRouteOf({ url, ...(route ? { route } : {}) });
  const tail = segments.at(-1) ?? 'index';
  const slug =
    tail
      .replace(/\.[a-z0-9]+$/i, '')
      .replace(/[^\p{L}\p{N}._-]+/gu, '-')
      .slice(0, 48) || 'index';
  const hash = createHash('sha1')
    .update(snapshotKey(url, route))
    .digest('hex')
    .slice(0, 8);
  return `${domain}/${slug}-${hash}.md`;
}

/** 快照文件：头部固定来源信息，正文是提取出来的 Markdown。 */
export function snapshotMarkdown(doc: {
  url: string;
  title: string;
  excerpt?: string;
  markdown: string;
  capturedAt: number;
  icon?: string;
  route?: string[];
  entry?: string;
  steps?: SnapshotStep[];
  fingerprint?: string;
}): string {
  const domain = snapshotDomain(doc.url);
  const virtual =
    doc.route &&
    doc.route.length > 0 &&
    isVirtualRoute({ url: doc.url, route: doc.route });
  const front = [
    '---',
    `url: ${JSON.stringify(doc.url)}`,
    `title: ${JSON.stringify(doc.title)}`,
    ...(virtual ? [`route: ${JSON.stringify(doc.route)}`] : []),
    ...(doc.entry ? [`entry: ${JSON.stringify(doc.entry)}`] : []),
    ...(doc.steps && doc.steps.length > 0
      ? [`steps: ${JSON.stringify(doc.steps)}`]
      : []),
    ...(doc.fingerprint
      ? [`fingerprint: ${JSON.stringify(doc.fingerprint)}`]
      : []),
    ...(doc.excerpt ? [`excerpt: ${JSON.stringify(doc.excerpt)}`] : []),
    `domain: ${JSON.stringify(domain)}`,
    `capturedAt: ${JSON.stringify(new Date(doc.capturedAt).toISOString())}`,
    ...(doc.icon ? [`icon: ${JSON.stringify(doc.icon)}`] : []),
    '---',
    '',
    '',
  ].join('\n');
  return `${front}${doc.markdown.trim()}\n`;
}
