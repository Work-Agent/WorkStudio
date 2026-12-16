/**
 * 网站快照的公共形状：缓存清单的条目与「域 → 逻辑路径 → 页」分组。
 *
 * 主进程的资源组与渲染层的侧栏面板共用这一份分组规则，
 * 所以「文件资源树」与「网站快照」两棵树的结构始终一致。
 *
 * 页面身份 = 真实 URL + 逻辑路由（route）：
 *   - 普通 URL 页：route 缺省由 pathname 分段推导；
 *   - iframe / 同 URL 的 SPA 屏：route 由页面导航（菜单路径等）追加在 URL 路径后面。
 */

/** 到达一个同 URL SPA 屏的一步操作；普通 URL 页的 steps 为空。 */
export interface SnapshotStep {
  /** 动作类型。 */
  type: 'click' | 'hover';
  /** 可访问性标签（菜单项 / tab 的可见文本）。 */
  label: string;
  /** 元素角色：menuitem / tab / treeitem / item / button 等。 */
  role: string;
  /** 生成时的 CSS 选择器（在元素所在文档内），重放时可作为稳定回退。 */
  selector?: string;
  /** 元素所在同源子帧的 URL（顶层文档时缺省）。 */
  frameUrl?: string;
}

/** 快照的两种形态：URL 直达页 / 需要操作序列才能到达的同 URL 屏。 */
export type SnapshotType = 'url' | 'operation';

export interface SnapshotEntry {
  url: string;
  title: string;
  capturedAt: number;
  ref: string;
  icon?: string;
  /** 逻辑路由分段：缺省 = URL pathname 分段；SPA 屏可带自定义后缀。 */
  route?: string[];
  /** 操作序列起点（缺省 = url）；普通 URL 页没有。 */
  entry?: string;
  /** 从 entry 到达这一屏的操作序列；普通 URL 页为空。 */
  steps?: SnapshotStep[];
  /** 内容指纹：重放后核对是否落到同一屏。 */
  fingerprint?: string;
  /** 两种模式：url 直达 / operation 操作序列。 */
  snapshotType?: SnapshotType;
}

export interface SnapshotTreeNode {
  kind: 'folder' | 'page';
  /** 稳定键：folder 为路径，page 为快照 ref。 */
  key: string;
  label: string;
  children?: SnapshotTreeNode[];
  entry?: SnapshotEntry;
}

export interface SnapshotDomainGroup {
  domain: string;
  items: SnapshotEntry[];
  tree: SnapshotTreeNode[];
}

/** 展示标题：记录标题 → 正文首个标题行 → URL 路径（老缓存 title 可能为空）。 */
export function snapshotTitle(entry: {
  title?: string;
  markdown?: string;
  url: string;
}): string {
  const direct = (entry.title ?? '').trim();
  if (direct) return direct;
  const heading = (entry.markdown ?? '')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => /^#{1,6}\s+\S/.test(line));
  if (heading) return heading.replace(/^#{1,6}\s+/, '');
  try {
    const url = new URL(entry.url);
    return `${url.host}${url.pathname}`;
  } catch {
    return entry.url;
  }
}

/** 站点标识：host[:port]（默认端口省略），同一主机的不同端口是不同站点。 */
export function snapshotDomain(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host || url;
  } catch {
    return url;
  }
}

/** 站点标识转文件系统安全的目录名（冒号等非法字符替换为 `_`）。 */
export function snapshotSiteDir(site: string): string {
  const safe = Array.from(site, (ch) =>
    /[<>:"/\\|?*]/.test(ch) || ch.charCodeAt(0) < 32 ? '_' : ch,
  ).join('');
  return safe.replace(/^\.+$/, '_') || 'site';
}

/** URL pathname 分段（解码后）：普通页面的逻辑路由。 */
export function urlRouteOf(url: string): string[] {
  try {
    return new URL(url).pathname
      .split('/')
      .filter(Boolean)
      .map((part) => {
        try {
          return decodeURIComponent(part);
        } catch {
          return part;
        }
      });
  } catch {
    return [];
  }
}

/** 页面的完整逻辑路由：显式 route 优先，缺省用 URL pathname 分段。 */
export function snapshotRouteOf(entry: {
  url: string;
  route?: readonly string[];
}): string[] {
  if (entry.route && entry.route.length > 0) return [...entry.route];
  return urlRouteOf(entry.url);
}

/**
 * 快照身份：普通 URL 页沿用 `origin + pathname`（兼容旧缓存）；
 * SPA 屏（route 不是 URL 路径本身）把完整 route 拼进身份，避免同 URL 互相覆盖。
 */
export function snapshotIdentity(
  url: string,
  route?: readonly string[],
): string {
  let base = url;
  try {
    const parsed = new URL(url);
    base = `${parsed.origin}${parsed.pathname}`;
  } catch {
    /* keep url */
  }
  const urlRoute = urlRouteOf(url);
  const effective = route && route.length > 0 ? [...route] : urlRoute;
  const isUrlRoute =
    effective.length === urlRoute.length &&
    effective.every((segment, index) => segment === urlRoute[index]);
  return isUrlRoute ? base : `${base}\u0000${effective.join('\u001f')}`;
}

/** route 是否超出了 URL pathname 本身（即同一个 URL 下的虚拟屏）。 */
export function isVirtualRoute(entry: {
  url: string;
  route?: readonly string[];
}): boolean {
  return (
    snapshotIdentity(entry.url, entry.route) !== snapshotIdentity(entry.url)
  );
}

/**
 * 快照模式：有操作步骤或逻辑路由超出 URL 本身，就是操作序列屏；
 * 其余按 URL 直达（兼容没有 steps 的老虚拟路由快照）。
 */
export function snapshotTypeOf(entry: {
  url: string;
  route?: readonly string[];
  steps?: readonly SnapshotStep[];
}): SnapshotType {
  if (entry.steps && entry.steps.length > 0) return 'operation';
  return isVirtualRoute(entry) ? 'operation' : 'url';
}

interface FolderBucket {
  label: string;
  path: string;
  folders: Map<string, FolderBucket>;
  pages: SnapshotEntry[];
}

function bucketOf(label: string, path: string): FolderBucket {
  return { label, path, folders: new Map(), pages: [] };
}

function toNodes(bucket: FolderBucket): SnapshotTreeNode[] {
  const folders: SnapshotTreeNode[] = [...bucket.folders.values()]
    .sort((a, b) => a.label.localeCompare(b.label))
    .map((folder) => ({
      kind: 'folder' as const,
      key: folder.path,
      label: folder.label,
      children: toNodes(folder),
    }));
  const pages: SnapshotTreeNode[] = bucket.pages.map((entry) => ({
    kind: 'page' as const,
    key: entry.ref,
    label: entry.title || entry.url,
    entry,
  }));
  return [...folders, ...pages];
}

/** 按域名分组，域内按逻辑路由建树；域名内页面保持输入顺序。 */
export function groupSnapshots(
  entries: readonly SnapshotEntry[],
): SnapshotDomainGroup[] {
  const groups = new Map<
    string,
    { items: SnapshotEntry[]; root: FolderBucket }
  >();
  for (const entry of entries) {
    const domain = snapshotDomain(entry.url);
    let group = groups.get(domain);
    if (!group) {
      group = { items: [], root: bucketOf(domain, '') };
      groups.set(domain, group);
    }
    group.items.push(entry);
    const route = snapshotRouteOf(entry);
    const folders = route.slice(0, -1);
    let bucket = group.root;
    const trail: string[] = [];
    for (const segment of folders) {
      trail.push(segment);
      let child = bucket.folders.get(segment);
      if (!child) {
        child = bucketOf(segment, trail.join('/'));
        bucket.folders.set(segment, child);
      }
      bucket = child;
    }
    bucket.pages.push(entry);
  }
  return [...groups.entries()]
    .map(([domain, group]) => ({
      domain,
      items: group.items,
      tree: toNodes(group.root),
    }))
    .sort((a, b) => a.domain.localeCompare(b.domain));
}

/** 只读页和已保存网页树共用地址，确保同一 URL 下的不同菜单有独立标签。 */
export function snapshotViewUrl(
  url: string,
  route?: readonly string[],
): string {
  const base = `work://studio/snapshot?url=${encodeURIComponent(url)}`;
  return route && route.length > 0
    ? `${base}&route=${encodeURIComponent(JSON.stringify(route))}`
    : base;
}
