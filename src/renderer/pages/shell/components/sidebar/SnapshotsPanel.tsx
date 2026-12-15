/**
 * SnapshotsPanel —— 资料栏里的已保存网页（域 → 逻辑路径目录 → 页）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  ArrowUpRight,
  ChevronRight,
  Clock,
  Folder,
  FolderOpen,
  Globe,
  Loader2,
  MoreHorizontal,
  Play,
  Plus,
  ScanLine,
  Square,
  X,
} from 'lucide-react';
import {
  groupSnapshots,
  snapshotViewUrl,
  isVirtualRoute,
  type SnapshotEntry,
  type SnapshotTreeNode,
} from '../../../../../shared/snapshots.ts';
import {
  command,
  useResource,
  useWorkspaceId,
  workStudio,
} from '../../../../shared/api/bridge.ts';
import { notifyError } from '../../../../shared/domains/notices.ts';
import { askConfirm } from '../../../../shared/api/dialog.ts';
import { openSnapshotView } from '../../../../shared/domains/snapshots.ts';
import { useViews } from '../../domains/views.ts';
import { popupMenu } from '../../../../shared/api/runtime.ts';

/** 行操作的 popup 菜单来源。 */
const MENU_SOURCE = 'snapshots-row';
/** 域名行的 popup 菜单来源。 */
const DOMAIN_MENU_SOURCE = 'snapshots-domain';

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function timeOf(value: number): string {
  if (!value) return '';
  const date = new Date(value);
  const pad = (input: number): string => String(input).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

/** 只接受 http(s)：其它协议不进浏览器。 */
function normalizeUrl(input: string): string | null {
  const value = input.trim();
  if (!value) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(value)
    ? value
    : `https://${value}`;
  try {
    const url = new URL(withScheme);
    return /^https?:$/.test(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 站点整站重采的种子：优先非虚拟 URL 页，取路径最短的那个。 */
function recrawlSeed(items: readonly SnapshotEntry[]): string | null {
  const urlItems = items.filter((item) => !isVirtualRoute(item));
  const pool = [
    ...new Set((urlItems.length ? urlItems : items).map((item) => item.url)),
  ];
  const lengthOf = (url: string): number => {
    try {
      return new URL(url).pathname.length;
    } catch {
      return url.length;
    }
  };
  return pool.sort((a, b) => lengthOf(a) - lengthOf(b))[0] ?? null;
}

/** 页面图标：快照自带的 favicon；加载失败回落到内置地球。 */
function PageFavicon({ icon }: { icon?: string }) {
  const [broken, setBroken] = useState(false);
  if (icon && !broken) {
    return (
      <img
        src={icon}
        alt=""
        onError={() => setBroken(true)}
        className="h-3.5 w-3.5 shrink-0 rounded-sm object-contain"
      />
    );
  }
  return (
    <Globe className="h-3.5 w-3.5 shrink-0 text-zinc-400 dark:text-zinc-500" />
  );
}

/** 站点图标：取首个有图标的快照；加载失败回落到内置地球。 */
function DomainFavicon({ icon }: { icon?: string }) {
  const [broken, setBroken] = useState(false);
  if (icon && !broken) {
    return (
      <img
        src={icon}
        alt=""
        onError={() => setBroken(true)}
        className="h-3.5 w-3.5 shrink-0 rounded-sm object-contain"
      />
    );
  }
  return (
    <Globe className="h-3.5 w-3.5 shrink-0 text-zinc-500 dark:text-zinc-400" />
  );
}

export function SnapshotsPanel() {
  const wsId = useWorkspaceId();
  const activeUrl = useViews().find((v) => v.active)?.url;
  const [expanded, setExpanded] = useState(false);
  const [items, setItems] = useState<SnapshotEntry[]>([]);
  const [collapsedDomains, setCollapsedDomains] = useState<Set<string>>(
    new Set(),
  );
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(
    new Set(),
  );
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [value, setValue] = useState('');
  const [maxPages, setMaxPages] = useState(50);
  const [busy, setBusy] = useState<'open' | 'capture' | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const menuItem = useRef<SnapshotEntry | null>(null);
  const menuDomain = useRef<{
    domain: string;
    items: SnapshotEntry[];
  } | null>(null);
  const groups = useMemo(() => groupSnapshots(items), [items]);
  const webState = useResource<{
    crawl?: {
      loginTab?: { workspaceId: string; id: string };
      url: string;
      domain: string;
      done: number;
      total: number;
      status: 'running' | 'paused' | 'done' | 'stopped' | 'error';
      message?: string;
      reason?: 'exhausted' | 'max' | 'stopped' | 'login' | 'error';
    };
  }>('web', 'web', {});
  const crawl = webState.crawl ?? null;
  const loginTab = crawl?.loginTab;
  // 只有 running / paused 是「进行中」：stopped、error、done 都是终态，
  // 面板要能回到可用的空闲状态。
  const crawling = crawl?.status === 'running' ? crawl : null;
  const paused = crawl?.status === 'paused';
  /** 刚采完（同一站点）：在框里说明是「队列走完」还是「到页数上限」。 */
  const finished = crawl?.status === 'done' && !crawling && !paused;

  const reload = useCallback((): void => {
    void command<SnapshotEntry[]>('web', 'web', 'list', {})
      .then((list) => {
        setItems(Array.isArray(list) ? list : []);
        setError(null);
      })
      .catch((reason: unknown) => setError(errorText(reason)));
  }, []);

  useEffect(() => {
    const bridge = workStudio();
    if (!bridge) return;
    let disposed = false;
    reload();
    // 变更只推给订阅者：先订阅 web/web，缓存写入才能让清单刷新。
    const off = bridge.onUpdate((update) => {
      if (update.domain === 'web' && update.resource === 'web') reload();
    });
    void bridge.subscribe('web', 'web').then(() => {
      if (!disposed) reload();
    });
    return () => {
      disposed = true;
      off();
      bridge.unsubscribe('web', 'web');
    };
  }, [reload]);

  useEffect(() => {
    if (adding) inputRef.current?.focus();
  }, [adding]);

  const openSnapshot = (item: SnapshotEntry): void => {
    if (!wsId) return;
    void openSnapshotView(wsId, item).catch((reason: unknown) =>
      notifyError(errorText(reason), 'snapshots'),
    );
  };

  /** 采集站点：发现页树（sitemap + 链接）后逐页抓取，最多 max 页。 */
  const capture = async (): Promise<void> => {
    if (!wsId) return;
    const url = normalizeUrl(value);
    if (!url) {
      notifyError('请输入有效的网址（http / https）', 'snapshots');
      return;
    }
    setBusy('capture');
    try {
      // 采集在后台跑：状态由 `web/web` 的 crawl 字段驱动，这里只负责发起。
      await command('web', 'web', 'crawl', {
        url,
        max: Math.max(1, Math.min(Number(maxPages) || 50, 200)),
      });
    } catch (reason) {
      notifyError(errorText(reason), 'snapshots');
    } finally {
      setBusy(null);
    }
  };

  const resumeCrawl = (): void => {
    void command('web', 'web', 'crawlResume').catch((reason: unknown) =>
      notifyError(errorText(reason), 'snapshots'),
    );
  };

  /** 停止：会话彻底结束，面板回到可输入状态（卡在登录页也有退路）。 */
  const stopCrawl = (): void => {
    void command('web', 'web', 'crawlStop').catch((reason: unknown) =>
      notifyError(errorText(reason), 'snapshots'),
    );
  };

  /** 把当前网页加进快照：站点采过之后随手打开的页面也能进来。 */
  const captureCurrent = (): void => {
    setBusy('capture');
    void command('web', 'web', 'captureActive')
      .then(() => {
        setExpanded(true);
        reload();
      })
      .catch((reason: unknown) => notifyError(errorText(reason), 'snapshots'))
      .finally(() => setBusy(null));
  };

  const openOnly = async (): Promise<void> => {
    if (!wsId) return;
    const url = normalizeUrl(value);
    if (!url) {
      notifyError('请输入有效的网址（http / https）', 'snapshots');
      return;
    }
    setBusy('open');
    try {
      await command('browser', `${wsId}/tabs`, 'open', { url });
    } catch (reason) {
      notifyError(errorText(reason), 'snapshots');
    } finally {
      setBusy(null);
    }
  };

  const openLive = (item: SnapshotEntry): void => {
    if (!wsId) return;
    void command('browser', `${wsId}/tabs`, 'open', {
      url: item.url,
    }).catch((reason: unknown) => notifyError(errorText(reason), 'snapshots'));
  };

  const maxForRecrawl = (): number =>
    Math.max(1, Math.min(Number(maxPages) || 50, 200));

  /** 重新采集单条快照：删掉这条旧快照，再按同一地址重采。 */
  const recrawlSnapshot = (item: SnapshotEntry): void => {
    setBusy('capture');
    void command('web', 'web', 'recrawl', {
      url: item.url,
      ref: item.ref,
      max: maxForRecrawl(),
    })
      .then(() => setExpanded(true))
      .catch((reason: unknown) => notifyError(errorText(reason), 'snapshots'))
      .finally(() => setBusy(null));
  };

  /** 整站重新采集：清空该域名的旧快照，从种子地址重新走一遍。 */
  const recrawlSite = (
    domain: string,
    siteItems: readonly SnapshotEntry[],
  ): void => {
    const seed = recrawlSeed(siteItems);
    if (!seed) {
      notifyError(`没有可重新采集的地址：${domain}`, 'snapshots');
      return;
    }
    setBusy('capture');
    void command('web', 'web', 'recrawl', {
      url: seed,
      reset: true,
      max: maxForRecrawl(),
    })
      .then(() => setExpanded(true))
      .catch((reason: unknown) => notifyError(errorText(reason), 'snapshots'))
      .finally(() => setBusy(null));
  };

  const removeSnapshot = async (item: SnapshotEntry): Promise<void> => {
    if (!window.confirm(`删除快照「${item.title || hostOf(item.url)}」？`)) {
      return;
    }
    try {
      await command('web', 'web', 'remove', {
        url: item.url,
        ref: item.ref,
      });
      reload();
    } catch (reason) {
      notifyError(errorText(reason), 'snapshots');
    }
  };

  // 菜单回执走 ref：原生菜单只回 actionId，行身份由打开菜单时记下。
  const actions = useRef({
    open: openSnapshot,
    live: openLive,
    recrawl: recrawlSnapshot,
    remove: removeSnapshot,
  });
  useEffect(() => {
    actions.current = {
      open: openSnapshot,
      live: openLive,
      recrawl: recrawlSnapshot,
      remove: removeSnapshot,
    };
  });

  useEffect(() => {
    return popupMenu.onSelect((event) => {
      if (event.source !== MENU_SOURCE) return;
      const item = menuItem.current;
      menuItem.current = null;
      if (!item) return;
      if (event.actionId === 'open') actions.current.open(item);
      if (event.actionId === 'live') actions.current.live(item);
      if (event.actionId === 'recrawl') actions.current.recrawl(item);
      if (event.actionId === 'remove') void actions.current.remove(item);
    });
  }, []);

  /** 站点级删除：删掉这个域名的全部快照。 */
  const removeSite = async (domain: string): Promise<void> => {
    if (!wsId) return;
    const confirmed = await askConfirm(wsId, {
      title: '删除站点',
      message: `删除 ${domain} 的全部快照？`,
    });
    if (!confirmed) return;
    try {
      await command('web', 'web', 'removeSite', { domain });
      reload();
    } catch (reason) {
      notifyError(errorText(reason), 'snapshots');
    }
  };

  const showDomainMenu = (domain: string, siteItems: SnapshotEntry[]): void => {
    menuDomain.current = { domain, items: siteItems };
    void popupMenu.show({
      source: DOMAIN_MENU_SOURCE,
      items: [
        { id: 'recrawl', label: '重新采集站点' },
        { id: 'remove', label: '删除站点' },
      ],
    });
  };

  useEffect(() => {
    return popupMenu.onSelect((event) => {
      if (event.source !== DOMAIN_MENU_SOURCE) return;
      const target = menuDomain.current;
      menuDomain.current = null;
      if (!target) return;
      if (event.actionId === 'recrawl') {
        recrawlSite(target.domain, target.items);
      }
      if (event.actionId === 'remove') void removeSite(target.domain);
    });
  }, [wsId]);

  const showMenu = (item: SnapshotEntry): void => {
    menuItem.current = item;
    void popupMenu.show({
      source: MENU_SOURCE,
      items: [
        { id: 'open', label: '打开快照' },
        { id: 'live', label: '打开实时网页' },
        { id: 'recrawl', label: '重新采集此页' },
        { id: 'remove', label: '删除快照' },
      ],
    });
  };

  const ready =
    busy === null &&
    crawling === null &&
    normalizeUrl(value) !== null &&
    value.trim() !== '';

  // 采集进行中：Cmd/Ctrl+Shift+S 把当前网页加进快照。
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey) return;
      if (event.key.toLowerCase() !== 's') return;
      event.preventDefault();
      captureCurrent();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // 采集进行中（或等登录）时，把输入框补成它抓的站点；结束态不再回填，
  // 否则下次打开面板会带着上一个站点的地址。
  useEffect(() => {
    const active = webState.crawl;
    if (!active?.domain) return;
    if (active.status !== 'running' && active.status !== 'paused') return;
    setExpanded(true);
    setValue((current) =>
      current.trim() ? current : `https://${active.domain}/`,
    );
    setAdding(true);
  }, [webState.crawl?.domain, webState.crawl?.status]);

  // 采集结束：刷新列表，结束时给出「怎么结束的」；出错要说出来。
  useEffect(() => {
    const status = webState.crawl?.status;
    if (status !== 'done' && status !== 'error') return;
    if (status === 'error') {
      notifyError(webState.crawl?.message ?? '采集失败', 'snapshots');
    }
    setBusy(null);
    reload();
  }, [webState.crawl?.status, webState.crawl?.message, reload]);

  // 采集停在登录页时，回到应用直接按 Cmd/Ctrl+Enter 继续，不用去点按钮。
  useEffect(() => {
    if (!paused) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
      event.preventDefault();
      resumeCrawl();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [paused]);

  const toggleDomain = (domain: string): void => {
    setCollapsedDomains((current) => {
      const next = new Set(current);
      if (next.has(domain)) next.delete(domain);
      else next.add(domain);
      return next;
    });
  };

  const toggleFolder = (key: string): void => {
    setCollapsedFolders((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderTree = (
    domain: string,
    nodes: readonly SnapshotTreeNode[],
    depth: number,
  ): ReactNode =>
    nodes.map((node) => {
      if (node.kind === 'folder') {
        const key = `${domain}\u0000${node.key}`;
        const open = !collapsedFolders.has(key);
        const Icon = open ? FolderOpen : Folder;
        return (
          <div key={`folder:${key}`}>
            <button
              type="button"
              data-testid="snapshots-folder"
              aria-expanded={open}
              title={node.label}
              onClick={() => toggleFolder(key)}
              style={{ paddingLeft: 7 }}
              className="flex w-full min-w-0 items-center gap-1 py-1 pr-1 text-left"
            >
              <ChevronRight
                className={`h-3 w-3 shrink-0 text-zinc-400 transition-transform dark:text-zinc-500 ${
                  open ? 'rotate-90' : ''
                }`}
              />
              <Icon className="h-3.5 w-3.5 shrink-0 text-[#7086ac] dark:text-zinc-400" />
              <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-zinc-600 dark:text-zinc-300">
                {node.label}
              </span>
            </button>
            {open && node.children && (
              <div
                className="border-l border-[#dce2ef] dark:border-zinc-700"
                style={{ marginLeft: depth < 4 ? 13 : 3 }}
              >
                {renderTree(domain, node.children, depth + 1)}
              </div>
            )}
          </div>
        );
      }
      const item = node.entry;
      if (!item) return null;
      return (
        <div
          key={`page:${item.ref}`}
          className="group flex w-full items-center rounded-md pr-0.5 has-[[aria-current=page]]:bg-[#4F6BED]/12 transition-colors hover:bg-zinc-200/60 dark:hover:bg-[#2a2d2e]"
        >
          <button
            type="button"
            data-testid="snapshots-row"
            aria-current={
              activeUrl === snapshotViewUrl(item.url, item.route)
                ? 'page'
                : undefined
            }
            onClick={() => openSnapshot(item)}
            onContextMenu={(event) => {
              event.preventDefault();
              showMenu(item);
            }}
            title={`${item.title || item.url}\n${item.url}`}
            style={{ paddingLeft: 7 }}
            className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 text-left aria-[current=page]:font-semibold aria-[current=page]:text-[#405dde] dark:aria-[current=page]:text-[#a9b7ff]"
          >
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <PageFavicon icon={item.icon} />
              <span className="min-w-0 flex-1 truncate text-[13px]">
                {item.title || hostOf(item.url)}
              </span>
            </span>
            <span className="hidden shrink-0 items-center gap-0.5 text-[10px] text-zinc-500 group-hover:flex dark:text-zinc-400">
              <Clock className="h-2.5 w-2.5" />
              {timeOf(item.capturedAt)}
            </span>
          </button>
          <button
            type="button"
            data-testid="snapshots-row-menu"
            title="快照操作"
            onClick={(event) => {
              event.stopPropagation();
              showMenu(item);
            }}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-zinc-400 opacity-0 transition-opacity group-hover:opacity-100 hover:text-zinc-700 dark:hover:text-zinc-200"
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>
        </div>
      );
    });

  return (
    <section>
      <div className="flex items-center">
        <button
          type="button"
          data-testid="saved-webpages-toggle"
          aria-expanded={expanded}
          aria-controls="saved-webpages"
          onClick={() => setExpanded((open) => !open)}
          className="flex min-h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 text-left hover:bg-zinc-200/60 dark:hover:bg-[#2a2d2e]"
        >
          <ChevronRight
            aria-hidden
            className={`h-3.5 w-3.5 shrink-0 text-zinc-400 ${expanded ? 'rotate-90' : ''}`}
          />
          <Globe
            aria-hidden
            className="h-4 w-4 shrink-0 text-zinc-500 dark:text-zinc-400"
          />
          <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">
            已保存网页
          </span>
          {items.length > 0 && (
            <span className="shrink-0 text-[11px] text-zinc-500 dark:text-zinc-400">
              {items.length} 页
            </span>
          )}
        </button>
        {expanded && (
          <div className="flex items-center">
            <button
              type="button"
              data-testid="snapshots-capture-current"
              title="把当前网页加入快照（Cmd/Ctrl+Shift+S）"
              onClick={captureCurrent}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-[#2a2d2e] dark:hover:text-zinc-100"
            >
              <ScanLine className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              data-testid="snapshots-add-top"
              title="新增采集"
              onClick={() => setAdding(true)}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-[#2a2d2e] dark:hover:text-zinc-100"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>
        )}{' '}
      </div>
      <div id="saved-webpages" data-testid="snapshots-panel" hidden={!expanded}>
        <div className="px-1">
          {error ? (
            <div className="px-2 py-2 text-[11px] text-red-500">{error}</div>
          ) : groups.length === 0 ? (
            <div
              data-testid="snapshots-empty"
              className="px-2 py-2 text-[11px] text-zinc-400 dark:text-zinc-500"
            >
              还没有采集任何网页
            </div>
          ) : (
            <div data-testid="snapshots-list" className="space-y-0.5">
              {groups.map((group) => {
                const open = !collapsedDomains.has(group.domain);
                return (
                  <div key={group.domain}>
                    <div className="group flex w-full items-center rounded-md pr-0.5 transition-colors hover:bg-zinc-200/60 dark:hover:bg-[#2a2d2e]">
                      <button
                        type="button"
                        aria-expanded={open}
                        data-testid="snapshots-domain"
                        data-domain={group.domain}
                        onClick={() => toggleDomain(group.domain)}
                        onContextMenu={(event) => {
                          event.preventDefault();
                          showDomainMenu(group.domain, group.items);
                        }}
                        className="flex min-w-0 flex-1 items-center gap-1 py-1 pl-1 text-left"
                      >
                        <ChevronRight
                          className={`h-3 w-3 shrink-0 text-zinc-400 transition-transform dark:text-zinc-500 ${
                            open ? 'rotate-90' : ''
                          }`}
                        />
                        <DomainFavicon
                          icon={group.items.find((item) => item.icon)?.icon}
                        />
                        <span className="ml-0.5 min-w-0 flex-1 truncate text-[13px] font-medium text-zinc-700 dark:text-zinc-200">
                          {group.domain}
                        </span>
                        <span className="shrink-0 text-[10px] text-zinc-400 dark:text-zinc-500">
                          {group.items.length} 页
                        </span>
                      </button>
                      <button
                        type="button"
                        data-testid="snapshots-domain-menu"
                        title="站点操作"
                        onClick={(event) => {
                          event.stopPropagation();
                          showDomainMenu(group.domain, group.items);
                        }}
                        className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-zinc-400 opacity-0 transition-opacity group-hover:opacity-100 hover:text-zinc-700 dark:hover:text-zinc-200"
                      >
                        <MoreHorizontal className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    {open && (
                      <div className="ml-2.5 border-l border-[#dce2ef] dark:border-zinc-700">
                        {renderTree(group.domain, group.tree, 0)}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="shrink-0 px-1 pt-1 pb-1">
          {adding || crawling || paused ? (
            // 一个框装三种状态：填写 → 采集中 → 等待登录。只有内容随状态变，框不动。
            <div
              data-testid="snapshots-crawl-box"
              data-state={paused ? 'paused' : crawling ? 'running' : 'idle'}
              className={`rounded-lg border bg-white p-1.5 dark:bg-[#141618] ${
                paused
                  ? 'border-amber-300/70 dark:border-amber-500/30'
                  : 'border-zinc-200 dark:border-[#303436]'
              }`}
            >
              <div className="mb-1 flex items-center justify-between">
                <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                  {paused
                    ? crawl?.reason === 'login'
                      ? '等待登录'
                      : '已暂停'
                    : crawling
                      ? '采集中'
                      : '新增采集'}
                </span>
                {!(crawling || paused) && (
                  <button
                    type="button"
                    data-testid="snapshots-cancel"
                    title="取消"
                    onClick={() => setAdding(false)}
                    className="flex h-4 w-4 items-center justify-center rounded text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
                {(crawling || paused) && (
                  <button
                    type="button"
                    data-testid="snapshots-crawl-stop"
                    title="停止采集"
                    onClick={stopCrawl}
                    className="flex h-4 w-4 items-center justify-center rounded text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                  >
                    <Square className="h-3 w-3" />
                  </button>
                )}
              </div>

              {!crawling && !paused && (
                <>
                  <input
                    ref={inputRef}
                    data-testid="snapshots-url"
                    value={value}
                    disabled={Boolean(crawling) || paused}
                    onChange={(event) => setValue(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && ready) void capture();
                      if (event.key === 'Escape') setAdding(false);
                    }}
                    placeholder="https://example.com"
                    spellCheck={false}
                    autoComplete="off"
                    className="mb-1 h-8 w-full min-w-0 rounded-md border border-zinc-200 bg-zinc-50 px-2 font-mono text-[11px] outline-none transition-colors placeholder:text-zinc-400 focus:border-[#4F6BED] disabled:opacity-60 dark:border-[#303436] dark:bg-[#101214]"
                  />
                  <label className="mb-1 flex items-center gap-1.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                    最多页数
                    <input
                      data-testid="snapshots-max"
                      type="number"
                      min={1}
                      max={200}
                      value={maxPages}
                      disabled={Boolean(crawling) || paused}
                      onChange={(event) =>
                        setMaxPages(Number(event.target.value) || 1)
                      }
                      className="h-6 w-14 rounded-md border border-zinc-200 bg-zinc-50 px-1.5 text-[11px] outline-none focus:border-[#4F6BED] disabled:opacity-60 dark:border-[#303436] dark:bg-[#101214]"
                    />
                    <span>页</span>
                  </label>
                </>
              )}

              {finished && (
                <p className="mb-1 text-[10.5px] text-zinc-500 dark:text-zinc-400">
                  {webState.crawl?.reason === 'max'
                    ? `上次采集到页数上限（${webState.crawl?.done} 页），调大页数可继续`
                    : `上次采集：队列已走完（${webState.crawl?.done} 页）`}
                </p>
              )}
              {paused ? (
                <>
                  <p className="mb-1 text-[11px] leading-snug text-amber-700 dark:text-amber-400">
                    {crawl?.reason === 'login' ? '已暂停：等待登录' : '已暂停'}
                    <span className="text-amber-700/60 dark:text-amber-400/60">
                      （已采集 {crawl?.done ?? 0} 页）
                    </span>
                  </p>
                  <p className="mb-1 text-[10.5px] leading-snug text-zinc-500 dark:text-zinc-400">
                    {crawl?.message ?? '登录完成后点「继续采集」'}
                  </p>
                  {loginTab && loginTab.workspaceId === wsId && (
                    <button
                      type="button"
                      data-testid="snapshots-crawl-login"
                      onClick={() =>
                        void command('shell', `${wsId}/views`, 'activate', {
                          id: loginTab.id,
                        }).catch((reason: unknown) =>
                          notifyError(errorText(reason), 'snapshots'),
                        )
                      }
                      className="mb-1 flex h-7 w-full items-center justify-center gap-1 rounded-md border border-zinc-300 text-[11px] dark:border-zinc-600"
                    >
                      前往登录页
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid="snapshots-crawl-resume"
                    onClick={resumeCrawl}
                    className="flex h-7 w-full items-center justify-center gap-1 rounded-md bg-[#4F6BED] text-[11px] font-medium text-white"
                  >
                    <Play className="h-3 w-3" />
                    继续采集
                  </button>
                </>
              ) : crawling ? (
                <>
                  <div className="mb-1 h-1 overflow-hidden rounded-full bg-zinc-200 dark:bg-[#2a2d2e]">
                    <div
                      className="h-full rounded-full bg-[#4F6BED] transition-all"
                      style={{
                        width: `${Math.min(
                          100,
                          Math.round(
                            (crawling.done / Math.max(1, crawling.total)) * 100,
                          ),
                        )}%`,
                      }}
                    />
                  </div>
                  <p className="flex items-center gap-1 text-[10.5px] text-zinc-500 dark:text-zinc-400">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    已采集 {crawling.done} / {crawling.total}
                    <span className="text-zinc-400 dark:text-zinc-500">
                      · 遇到登录会停下来
                    </span>
                  </p>
                </>
              ) : (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    data-testid="snapshots-capture"
                    disabled={!ready}
                    onClick={() => void capture()}
                    className="flex h-7 flex-1 items-center justify-center gap-1 rounded-md bg-[#4F6BED] text-[11px] font-medium text-white transition-opacity disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {busy === 'capture' ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <ScanLine className="h-3 w-3" />
                    )}
                    采集
                  </button>
                  <button
                    type="button"
                    data-testid="snapshots-open"
                    disabled={!ready}
                    onClick={() => void openOnly()}
                    className="flex h-7 items-center gap-1 rounded-md border border-zinc-200 px-2 text-[11px] text-zinc-600 transition-colors hover:border-[#4F6BED]/60 hover:text-zinc-900 disabled:cursor-not-allowed disabled:opacity-40 dark:border-[#303436] dark:text-zinc-300 dark:hover:text-zinc-100"
                  >
                    {busy === 'open' ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <ArrowUpRight className="h-3 w-3" />
                    )}
                    仅打开
                  </button>
                </div>
              )}
            </div>
          ) : (
            <button
              type="button"
              data-testid="snapshots-add"
              onClick={() => setAdding(true)}
              className="flex h-7 w-full items-center justify-center gap-1 rounded-md border border-dashed border-zinc-300 text-[11px] text-zinc-500 transition-colors hover:border-[#4F6BED]/60 hover:text-zinc-800 dark:border-[#303436] dark:text-zinc-400 dark:hover:text-zinc-100"
            >
              <Plus className="h-3 w-3" />
              新增
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
