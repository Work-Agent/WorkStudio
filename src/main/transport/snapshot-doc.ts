/**
 * 快照文档：文件名与正文都由这里生成。
 *
 * 采集按路径与逻辑路由分组，单独保存的单据还保留完整地址。
 * 文件名 = 域 / 路径 slug + 身份哈希；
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

/** 旧快照沿用原键。完整地址只进入哈希，不把单据参数写入文件名。 */
export function snapshotKey(
  url: string,
  route?: readonly string[],
  exactUrl = false,
): string {
  const key = snapshotIdentity(url, route);
  return exactUrl ? `${key}\u0000url\u0000${url}` : key;
}

/** 文件名 = 域 / 末段 slug + 身份哈希。 */
export function snapshotFileName(
  url: string,
  route?: readonly string[],
  exactUrl = false,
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
    .update(snapshotKey(url, route, exactUrl))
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
