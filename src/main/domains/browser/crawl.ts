/**
 * 站点发现：sitemap（robots.txt + /sitemap.xml）与页面链接合并成一棵页树。
 *
 * 只做发现与去重，不做抓取；抓取由浏览器能力逐页完成。
 * 结果顺序：种子页 → sitemap → 页面内链接，截断到 max。
 */

const MAX_LOCS = 2000;
const SKIP_EXT =
  /\.(png|jpe?g|gif|webp|svg|ico|css|js|mjs|json|xml|pdf|zip|gz|mp4|mp3|woff2?|ttf)$/i;

export type Fetcher = (url: string) => Promise<Response>;

export interface DiscoverOptions {
  /** 发现阶段的总预算（毫秒）；超时就带着已找到的页面继续。 */
  budgetMs?: number;
}

export function normalizePageUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol)) return null;
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * 页面身份：同一路径下 query 与 hash 不同，仍算同一个页面。
 *
 * 后台系统的详情页常常只有 `?id=…` 不同（列表里逐行点进去就是一批），
 * 把它们当成不同页面只会让队列和快照被同一张页面刷满。
 */
export function pageKeyOf(value: string): string | null {
  const normalized = normalizePageUrl(value);
  if (!normalized) return null;
  const url = new URL(normalized);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  return `${url.origin}${path}`;
}

async function textOf(url: string, fetcher: Fetcher): Promise<string> {
  try {
    const response = await fetcher(url);
    if (!response.ok) return '';
    return await response.text();
  } catch {
    // 超时 / DNS / TLS 失败都当作「没有这份文件」：发现阶段是尽力而为。
    return '';
  }
}

/** robots.txt 的 Sitemap 行；缺省再试 /sitemap.xml。 */
async function sitemapRoots(
  origin: string,
  fetcher: Fetcher,
): Promise<string[]> {
  const roots = new Set<string>();
  const robots = await textOf(`${origin}/robots.txt`, fetcher);
  for (const line of robots.split('\n')) {
    const match = /^\s*sitemap:\s*(\S+)/i.exec(line);
    if (match?.[1]) roots.add(match[1].trim());
  }
  if (roots.size === 0) roots.add(`${origin}/sitemap.xml`);
  return [...roots];
}

/** sitemap / sitemapindex：索引最多再展开一层。 */
async function locsOf(
  url: string,
  fetcher: Fetcher,
  depth: number,
): Promise<string[]> {
  const xml = await textOf(url, fetcher);
  if (!xml) return [];
  const locs = [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)]
    .map((match) => match[1] ?? '')
    .filter(Boolean)
    .slice(0, MAX_LOCS);
  if (/<sitemapindex[\s>]/i.test(xml) && depth > 0) {
    const nested: string[] = [];
    for (const child of locs.slice(0, 20)) {
      nested.push(...(await locsOf(child, fetcher, depth - 1)));
    }
    return nested;
  }
  return locs;
}

export interface PageLink {
  url: string;
  /** 菜单 / 导航区里的链接：采集队列优先排它。 */
  nav: boolean;
}

/**
 * 导航类容器：与可访问性结构同一套语义（landmark + 导航类 role）。
 * 菜单是站点的信息架构，采集先走它，比先扫正文里的零散链接更划算。
 */
const NAV_TAGS = new Set(['NAV', 'HEADER', 'ASIDE']);
const NAV_ROLES = new Set([
  'navigation',
  'menu',
  'menubar',
  'tablist',
  'tree',
  'treegrid',
]);

const VOID_TAGS = new Set([
  'AREA',
  'BASE',
  'BR',
  'COL',
  'EMBED',
  'HR',
  'IMG',
  'INPUT',
  'LINK',
  'META',
  'PARAM',
  'SOURCE',
  'TRACK',
  'WBR',
]);

/** 页面内可导航的链接，按文档顺序去重；菜单 / 导航区里的标记为 nav。 */
export function linksOf(html: string, base: string): PageLink[] {
  const out: PageLink[] = [];
  const seen = new Set<string>();
  // 内联脚本 / 样式里的 "<a" 不是链接，先整段去掉再扫。
  const cleaned = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
  const stack: Array<{ tag: string; nav: boolean }> = [];
  const inNav = (): boolean => stack.some((entry) => entry.nav);
  const tags = /<\s*(\/?)\s*([a-zA-Z][\w:-]*)\b([^>]*?)(\/?)\s*>/g;
  for (const match of cleaned.matchAll(tags)) {
    const closing = match[1] === '/';
    const tag = (match[2] ?? '').toUpperCase();
    const attrs = match[3] ?? '';
    if (closing) {
      const index = stack.map((entry) => entry.tag).lastIndexOf(tag);
      if (index >= 0) stack.length = index;
      continue;
    }
    if (tag === 'A') {
      const href = /\bhref\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1] ?? '';
      if (!href || href.startsWith('#') || href.startsWith('javascript:')) {
        continue;
      }
      try {
        const url = new URL(href, base);
        if (!/^https?:$/.test(url.protocol)) continue;
        const value = url.toString();
        if (!seen.has(value)) {
          seen.add(value);
          out.push({ url: value, nav: inNav() });
        }
      } catch {
        /* 坏链接跳过 */
      }
      continue;
    }
    if (VOID_TAGS.has(tag) || match[4] === '/') continue;
    const role = /\brole\s*=\s*["']?([\w-]+)/i.exec(attrs)?.[1]?.toLowerCase();
    stack.push({
      tag,
      nav: NAV_TAGS.has(tag) || (role ? NAV_ROLES.has(role) : false),
    });
  }
  return out;
}

export async function discoverPages(
  seed: string,
  max: number,
  fetcher: Fetcher = (url) => fetch(url),
  options: DiscoverOptions = {},
): Promise<string[]> {
  const start = normalizePageUrl(seed);
  if (!start) return [];
  const origin = new URL(start).origin;
  const limit = Math.max(1, Math.min(max, 200));
  const budgetMs = options.budgetMs ?? 12_000;
  const startedAt = Date.now();
  const timed: Fetcher = (url) =>
    Date.now() - startedAt > budgetMs
      ? Promise.reject(new Error('发现预算已用完'))
      : fetcher(url);
  const ordered: string[] = [start];
  const seen = new Set<string>([pageKeyOf(start) ?? start]);

  const add = (value: string): void => {
    if (ordered.length >= limit) return;
    const url = normalizePageUrl(value);
    if (!url) return;
    const candidate = new URL(url);
    if (candidate.origin !== origin) return;
    if (SKIP_EXT.test(candidate.pathname)) return;
    // 同一路径的 query 变体只收第一个：它们是同一张页面。
    const key = pageKeyOf(url);
    if (!key || seen.has(key)) return;
    seen.add(key);
    ordered.push(url);
  };

  const html = await textOf(start, timed);
  const links = linksOf(html, start);
  // 菜单 / 导航先排：站点自己的信息架构比正文里的零散链接更值得先走完。
  for (const link of links) {
    if (!link.nav) continue;
    add(link.url);
    if (ordered.length >= limit) return ordered;
  }

  for (const root of await sitemapRoots(origin, timed)) {
    for (const loc of await locsOf(root, timed, 1)) {
      add(loc);
      if (ordered.length >= limit) return ordered;
    }
  }

  // 其余页内链接补齐 sitemap 与菜单之外的新页面（例如列表页、分页）。
  for (const link of links) {
    if (link.nav) continue;
    add(link.url);
    if (ordered.length >= limit) break;
  }
  return ordered;
}
