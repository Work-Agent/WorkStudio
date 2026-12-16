/**
 * 站点快照的资源引擎：`sites://` → 域 → 逻辑路径目录 → 页。
 *
 * webcache 不把磁盘路径交给页面与侧车；这份适配器就是它的取数面，
 * 页面（markdown 编辑器）与助手（ls / find / read / grep）共用同一条通道。
 * 快照文件本身是扁平落盘副本，目录树由每份快照的逻辑路由（route）投影出来。
 */

import {
  snapshotDomain,
  snapshotRouteOf,
  snapshotTypeOf,
  type SnapshotStep,
} from '../../shared/snapshots.ts';
import { CallFailure } from '../contract.ts';
import type { Entry, Item, ReadOptions, ResourceAdapter } from './resource.ts';
import type { SnapshotDoc, WebCache } from './web-cache.ts';
import { snapshotMarkdown } from './snapshot-doc.ts';
import type { TransportRouter } from './router.ts';

const ROOT = 'sites://';

interface Parts {
  domain: string | null;
  /** 目录路径分段；域名根为 []。 */
  path: string[];
}

function parse(ref: string): Parts | null {
  if (!ref.startsWith(ROOT)) return null;
  const rest = ref.slice(ROOT.length);
  if (!rest) return { domain: null, path: [] };
  const [domain, ...tail] = rest.split('/');
  return {
    domain: domain || null,
    path: tail.filter(Boolean).map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    }),
  };
}

function domainOf(doc: SnapshotDoc): string {
  try {
    return snapshotDomain(doc.url);
  } catch {
    return '';
  }
}

/** 工具侧读取的快照元数据：不含正文，说明模式、逻辑路由与可重放步骤。 */
function metaOf(doc: SnapshotDoc): {
  title: string;
  url: string;
  route: string[];
  snapshotType: 'url' | 'operation';
  entry: string;
  steps?: SnapshotStep[];
  fingerprint?: string;
} {
  return {
    title: doc.title,
    url: doc.url,
    route: snapshotRouteOf(doc),
    snapshotType: snapshotTypeOf(doc),
    entry: doc.entry ?? doc.url,
    ...(doc.steps && doc.steps.length > 0 ? { steps: doc.steps } : {}),
    ...(doc.fingerprint ? { fingerprint: doc.fingerprint } : {}),
  };
}

/** 快照在树里的目录路径：逻辑路由去掉最后一页（叶子标签）。 */
function folderOf(doc: SnapshotDoc): string[] {
  return snapshotRouteOf(doc).slice(0, -1);
}

function startsWith(path: string[], prefix: string[]): boolean {
  if (path.length < prefix.length) return false;
  return prefix.every((segment, index) => path[index] === segment);
}

function dirRef(domain: string, path: string[]): string {
  return `${ROOT}${domain}/${path.map(encodeURIComponent).join('/')}`;
}

/** 站点快照是内建来源：在引擎层登记，页面与助手共用。 */
export function registerSitesAdapter(
  transport: TransportRouter,
  cache: WebCache,
): void {
  transport.register('sites', createSitesAdapter(cache), [
    { prefixes: ['sites://'], priority: 20 },
  ]);
}

export function createSitesAdapter(cache: WebCache): ResourceAdapter {
  const docs = (): SnapshotDoc[] => cache.list();

  const domains = (): Entry[] => {
    const counts = new Map<string, number>();
    for (const doc of docs()) {
      const domain = domainOf(doc);
      if (!domain) continue;
      counts.set(domain, (counts.get(domain) ?? 0) + 1);
    }
    return [...counts.entries()].map(([name, count]) => ({
      name,
      type: 'dir' as const,
      ref: `${ROOT}${name}`,
      ...(count > 0 ? { size: count } : {}),
    }));
  };

  const docOfRef = (ref: string): SnapshotDoc | null =>
    docs().find((doc) => cache.refOfDoc(doc) === ref) ?? null;

  /** 目录下一层：子目录（由更深的路由投影）+ 当前目录的页面文件。 */
  const entriesAt = (domain: string, path: string[]): Entry[] => {
    const inDomain = docs().filter((doc) => domainOf(doc) === domain);
    const folders = new Set<string>();
    const files: Entry[] = [];
    const prefix = `${ROOT}${domain}/`;
    for (const doc of inDomain) {
      const folder = folderOf(doc);
      if (!startsWith(folder, path)) continue;
      if (folder.length === path.length) {
        const ref = cache.refOfDoc(doc);
        files.push({
          name: ref.startsWith(prefix) ? ref.slice(prefix.length) : ref,
          type: 'file' as const,
          ref,
          modifiedAt: doc.capturedAt,
          ...metaOf(doc),
        });
        continue;
      }
      const next = folder[path.length];
      if (next) folders.add(next);
    }
    const dirs: Entry[] = [...folders]
      .sort((a, b) => a.localeCompare(b))
      .map((name) => {
        const childPath = [...path, name];
        const count = inDomain.filter((doc) =>
          startsWith(folderOf(doc), childPath),
        ).length;
        return {
          name,
          type: 'dir' as const,
          ref: dirRef(domain, childPath),
          ...(count > 0 ? { size: count } : {}),
        };
      });
    files.sort((a, b) => a.name.localeCompare(b.name));
    return [...dirs, ...files];
  };

  const textOf = (doc: SnapshotDoc): string => snapshotMarkdown(doc);

  return {
    describe: () => ({
      root: ROOT,
      label: '网站快照',
      summary:
        '采集过的站点：域 → 逻辑路径目录 → 页；ls 条目带 title/route/snapshotType/steps/entry/fingerprint（普通页 URL 直达，操作屏按 entry + steps 重放）；read / grep 读正文',
      examples: ['sites://example.com/portal/home-xxxx.md'],
    }),

    async ls(ref: string): Promise<Entry[]> {
      const parts = parse(ref);
      if (!parts) return [];
      if (!parts.domain) return domains();
      // 文件节点没有子项；目录节点由其路由前缀投影出来。
      if (docOfRef(ref)) return [];
      const domain = parts.domain;
      const known = docs().some(
        (doc) =>
          domainOf(doc) === domain && startsWith(folderOf(doc), parts.path),
      );
      return known || parts.path.length === 0
        ? entriesAt(domain, parts.path)
        : [];
    },

    async find(ref: string, query: string): Promise<Entry[]> {
      const parts = parse(ref);
      if (!parts) return [];
      const needle = query.trim().toLowerCase();
      if (!needle) return [];
      if (docOfRef(ref)) return [];
      const entries = !parts.domain
        ? domains()
        : entriesAt(parts.domain, parts.path);
      return entries.filter((entry) =>
        entry.name.toLowerCase().includes(needle),
      );
    },

    async read(ref: string, _options?: ReadOptions): Promise<Item[]> {
      const doc = docOfRef(ref);
      if (!doc) throw new CallFailure('not_found', `没有这条快照：${ref}`);
      return [
        {
          locator: cache.refOf(doc.url, doc.route),
          ref,
          text: textOf(doc),
          ...metaOf(doc),
        },
      ];
    },

    async grep(ref: string, query: string): Promise<Item[]> {
      const parts = parse(ref);
      if (!parts) return [];
      const needle = query.trim();
      if (!needle) return [];
      const single = docOfRef(ref);
      const scope = single
        ? [single]
        : docs().filter((doc) => {
            if (parts.domain && domainOf(doc) !== parts.domain) return false;
            return startsWith(folderOf(doc), parts.path);
          });
      const items: Item[] = [];
      for (const doc of scope) {
        const text = textOf(doc);
        const index = text.indexOf(needle);
        if (index < 0) continue;
        const line = text.slice(0, index).split('\n').length;
        items.push({
          locator: `${cache.refOf(doc.url, doc.route)}#L${line}`,
          ref: cache.refOfDoc(doc),
          line,
          snippet: text.slice(index, index + 200),
          ...metaOf(doc),
        });
        if (items.length >= 50) break;
      }
      return items;
    },
  };
}
