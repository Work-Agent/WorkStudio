/**
 * 网页快照缓存：数据根下按 URL 哈希落盘。
 *
 * 自动快照进缓存，保存后才成为工作区资源；缓存可随时丢弃。
 */

import { createHash } from 'node:crypto';
import {
  snapshotDomain,
  snapshotIdentity,
  snapshotViewUrl,
  type SnapshotStep,
} from '../../shared/snapshots.ts';
import { snapshotFileName, snapshotKey } from './snapshot-doc.ts';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonFile, writeJson } from '../platform/json.ts';

export interface SnapshotDoc {
  url: string;
  title: string;
  markdown: string;
  capturedAt: number;
  /** Readability 式概述（description 或正文首段）。 */
  excerpt?: string;
  /** 站点图标（页面声明或 /favicon.ico）；旧缓存没有这一项。 */
  icon?: string;
  /** 逻辑路由分段：缺省 = URL pathname 分段；同 URL 的 SPA 屏带自定义后缀。 */
  route?: string[];
  /** 操作序列起点（缺省 = url）；普通 URL 页没有。 */
  entry?: string;
  /** 从 entry 到达这一屏的操作序列；普通 URL 页为空。 */
  steps?: SnapshotStep[];
  /** 内容指纹：重放后核对是否落到同一屏。 */
  fingerprint?: string;
  /** 工作区里的 Markdown 快照文件；写成功后才有可能有。 */
  fileRef?: string;
}

interface DocTarget {
  url: string;
  route?: string[];
}

export class WebCache {
  constructor(readonly directory: string) {}

  /** 快照的只读投影地址；来源地址与资源地址不重合。 */
  refOf(url: string, route?: readonly string[]): string {
    return snapshotViewUrl(url, route);
  }

  /** 快照的资源地址：域 → 页（逻辑路由在适配器里展开成目录），`.md` 由 markdown 插件认领。 */
  refOfPage(url: string, route?: readonly string[]): string {
    return `sites://${snapshotFileName(url, route)}`;
  }

  /** 快照文档 → 资源地址；优先用已落盘的文件名，保证同一页只有一个地址。 */
  refOfDoc(doc: SnapshotDoc): string {
    const file = doc.fileRef ?? '';
    const marker = '/sites/';
    const index = file.indexOf(marker);
    if (index >= 0) return `sites://${file.slice(index + marker.length)}`;
    return this.refOfPage(doc.url, doc.route);
  }

  async get(
    url: string,
    route?: readonly string[],
  ): Promise<SnapshotDoc | null> {
    const target = route
      ? { url: sourceUrlOf(url), route: [...route] }
      : sourceTargetOf(url);
    const doc = readJsonFile<SnapshotDoc>(this.fileOf(target));
    if (!doc || typeof doc.markdown !== 'string') return null;
    return doc;
  }

  async save(doc: SnapshotDoc): Promise<{ ref: string }> {
    mkdirSync(this.directory, { recursive: true });
    writeJson(this.fileOf(doc), doc);
    return { ref: this.refOf(doc.url, doc.route) };
  }

  /** 记录快照文件地址：清单打开时优先用文件，旧缓存没有就走只读视图。 */
  attachFile(url: string, fileRef: string, route?: readonly string[]): void {
    const key = this.fileOf(
      route
        ? { url: sourceUrlOf(url), route: [...route] }
        : sourceTargetOf(url),
    );
    const doc = readJsonFile<SnapshotDoc>(key);
    if (!doc) return;
    writeJson(key, { ...doc, fileRef });
  }

  /** 删除一份缓存快照；不存在也算成功。 */
  remove(url: string, route?: readonly string[]): void {
    const target = route
      ? { url: sourceUrlOf(url), route: [...route] }
      : sourceTargetOf(url);
    rmSync(this.fileOf(target), { force: true });
  }

  /** 按快照文档定位并删除（虚拟路由页共用同一 URL，不能只按 url 删）。 */
  removeDoc(doc: SnapshotDoc): void {
    rmSync(this.fileOf(doc), { force: true });
  }

  /** 按快照资源地址查文档（sites:// 文件名 / 落盘 file:// 地址都认）。 */
  docByRef(ref: string): SnapshotDoc | null {
    return (
      this.list().find(
        (doc) =>
          this.refOfDoc(doc) === ref ||
          this.refOfPage(doc.url, doc.route) === ref ||
          doc.fileRef === ref,
      ) ?? null
    );
  }

  /** 删除某个域名的全部快照（按目录逐个删，含旧 key 的残留文件）。 */
  removeDomain(domain: string): void {
    let names: string[];
    try {
      names = readdirSync(this.directory);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const path = join(this.directory, name);
      const doc = readJsonFile<SnapshotDoc>(path);
      if (!doc || typeof doc.url !== 'string') continue;
      try {
        if (snapshotDomain(doc.url) === domain) rmSync(path, { force: true });
      } catch {
        /* 坏地址跳过 */
      }
    }
  }

  /** 缓存清单：只读目录，按采集时间倒序；坏文件直接跳过。 */
  list(): SnapshotDoc[] {
    let names: string[];
    try {
      names = readdirSync(this.directory);
    } catch {
      return [];
    }
    const docs: SnapshotDoc[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const doc = readJsonFile<SnapshotDoc>(join(this.directory, name));
      if (!doc || typeof doc.url !== 'string') continue;
      if (typeof doc.markdown !== 'string') continue;
      docs.push(doc);
    }
    docs.sort((a, b) => b.capturedAt - a.capturedAt);
    // 普通页仍是 origin + pathname（不同 query 只留最新一份）；
    // 同 URL 的 SPA 屏带 route 身份，各自保留。
    const seen = new Set<string>();
    return docs.filter((doc) => {
      const key = snapshotIdentity(doc.url, doc.route);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  private fileOf(target: string | DocTarget): string {
    const doc =
      typeof target === 'string' ? { url: sourceUrlOf(target) } : target;
    let key: string;
    try {
      key = snapshotKey(doc.url, doc.route);
    } catch {
      key = doc.url;
    }
    const hash = createHash('sha1').update(key).digest('hex');
    return join(this.directory, `${hash}.json`);
  }
}

/** 快照 ref → 原始 URL + 可选 route；其它地址原样。 */
function sourceTargetOf(value: string): DocTarget {
  try {
    const url = new URL(value);
    if (url.protocol === 'work:' && url.hostname === 'studio') {
      const source = url.searchParams.get('url');
      if (source) {
        const rawRoute = url.searchParams.get('route');
        if (rawRoute) {
          try {
            const parsed = JSON.parse(rawRoute);
            if (
              Array.isArray(parsed) &&
              parsed.every((item) => typeof item === 'string')
            ) {
              return { url: source, route: parsed };
            }
          } catch {
            /* 坏 route 参数当作没带 */
          }
        }
        return { url: source };
      }
    }
  } catch {
    /* keep */
  }
  return { url: value };
}

/** 快照 ref → 原始 URL；其它地址原样。 */
function sourceUrlOf(value: string): string {
  return sourceTargetOf(value).url;
}
