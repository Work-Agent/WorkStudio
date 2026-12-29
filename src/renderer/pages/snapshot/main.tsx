/**
 * 网页快照页：只读展示缓存里的 Markdown 正文。
 *
 * 以原地址和可选的逻辑路由区分同址菜单，保留 sites:// 资源地址供助手引用。
 * 正文来自 `web/web` 的 doc 命令，页面自己不做提取。
 */
import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowUpRight,
  Clock,
  Globe,
  LockKeyhole,
  Sparkles,
  ChevronRight,
} from 'lucide-react';
import {
  command,
  useWorkspaceId,
  workStudio,
} from '../../shared/api/bridge.ts';
import { notifyError } from '../../shared/domains/notices.ts';
import { prepareSnapshotComparison } from '../../shared/domains/snapshots.ts';
import { ToastHost } from '../../shared/domains/toast-host.tsx';
import { snapshotRouteOf } from '../../../shared/snapshots.ts';
import { renderMarkdown } from '../../shared/markdown.ts';
import { startRendererProfile } from '../../shared/diagnostics/profile.ts';
import '../../shared/styles/index.css';

interface SnapshotDoc {
  ref: string;
  route?: string[];
  url: string;
  title: string;
  excerpt?: string;
  markdown: string;
  capturedAt: number;
}

function sourceUrl(): string {
  const value = new URLSearchParams(location.search).get('url') ?? '';
  return value;
}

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
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate(),
  )} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function SnapshotBody({ doc }: { doc: SnapshotDoc }) {
  // 结构索引属于采集的附录，默认只展示正文，保留原始快照供助手读取。
  const appendix = '\n## 可访问性结构\n\n';
  const index = doc.markdown.lastIndexOf(appendix + '```text\n');
  const content = (
    index < 0 ? doc.markdown : doc.markdown.slice(0, index)
  ).trim();
  const heading = '# ' + doc.title;
  const body = content.startsWith(heading + '\n')
    ? content.slice(heading.length).trimStart()
    : content;
  return (
    <>
      <article
        data-testid="snapshot-body"
        className="snapshot-body"
        dangerouslySetInnerHTML={{ __html: renderMarkdown(body) }}
      />
      {index >= 0 && (
        <details className="snapshot-body mt-8 border-t border-zinc-200 py-3 text-zinc-500 dark:border-zinc-700 dark:text-zinc-400">
          <summary className="cursor-pointer text-xs">可访问性结构</summary>
          <div
            dangerouslySetInnerHTML={{
              __html: renderMarkdown(
                doc.markdown.slice(index + appendix.length),
              ),
            }}
          />
        </details>
      )}
    </>
  );
}

function Snapshot() {
  const wsId = useWorkspaceId();
  const url = useMemo(sourceUrl, []);
  const [doc, setDoc] = useState<SnapshotDoc | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!url) return;
    let disposed = false;
    let revision = 0;
    const load = (): void => {
      const request = ++revision;
      void command<SnapshotDoc>('web', 'web', 'doc', { url: location.href })
        .then((next) => {
          if (!disposed && request === revision) {
            setDoc(next);
            setError(null);
          }
        })
        .catch((reason: unknown) => {
          if (!disposed && request === revision) {
            setDoc(null);
            setError(reason instanceof Error ? reason.message : String(reason));
          }
        });
    };
    load();
    // 同一地址重新采集时缓存会更新：订阅 web/web 后重新取一次。
    const bridge = workStudio();
    if (!bridge) return;
    const off = bridge.onUpdate((update) => {
      if (update.domain === 'web' && update.resource === 'web') load();
    });
    void bridge.subscribe('web', 'web');
    return () => {
      disposed = true;
      off();
      bridge.unsubscribe('web', 'web');
    };
  }, [url]);

  const openLive = (): void => {
    if (!wsId || !url || !doc) return;
    // 操作序列屏按 entry + steps 重放；普通 URL 页就是直接导航。
    void command('web', 'web', 'openLive', { ref: doc.ref }).catch(
      (reason: unknown) =>
        notifyError(
          reason instanceof Error ? reason.message : String(reason),
          'snapshot',
        ),
    );
  };

  const [preparing, setPreparing] = useState(false);
  const compare = async () => {
    if (!wsId || !doc || preparing) return;
    setPreparing(true);
    try {
      await prepareSnapshotComparison(wsId, doc);
    } catch (e) {
      notifyError(e instanceof Error ? e.message : String(e), 'snapshot');
    } finally {
      setPreparing(false);
    }
  };
  if (!url) {
    return (
      <div className="flex h-screen items-center justify-center bg-zinc-100 text-[12px] text-zinc-500 dark:bg-[#1a1c1d] dark:text-zinc-400">
        快照地址缺少 url 参数
      </div>
    );
  }

  return (
    <div
      data-testid="snapshot-page"
      className="h-screen overflow-y-auto bg-white text-zinc-900 dark:bg-[#1a1c1d] dark:text-zinc-100"
    >
      <div className="mx-auto max-w-[900px] px-[5%] py-6">
        <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-slate-500 dark:text-zinc-400 break-all">
          <Globe size={15} />
          已保存网页
          <ChevronRight size={14} />
          <span data-testid="snapshot-host">{hostOf(url)}</span>
          {doc &&
            snapshotRouteOf(doc)
              .slice(0, -1)
              .map((part, i) => (
                <span key={i} className="flex min-w-0 items-center gap-1.5">
                  <ChevronRight size={14} className="shrink-0" />
                  {part}
                </span>
              ))}
        </div>
        <div className="my-5 border-b border-slate-200 pb-5 dark:border-zinc-700">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1
              data-testid="snapshot-title"
              className="break-words max-w-full text-[22px] font-semibold"
            >
              {doc?.title || '网页快照'}
            </h1>
            <span className="inline-flex items-center gap-1 rounded bg-slate-100 px-2 py-1 text-xs text-slate-600 dark:bg-zinc-800 dark:text-zinc-300">
              <LockKeyhole size={13} />
              只读快照
            </span>
            <button
              type="button"
              data-testid="snapshot-open-live"
              onClick={openLive}
              className="ml-auto flex items-center gap-1 rounded-md border border-indigo-200 px-3 py-2 text-[13px] text-[#405dde] hover:bg-indigo-50 dark:border-indigo-800 dark:text-indigo-300 dark:hover:bg-zinc-800"
            >
              <ArrowUpRight size={15} />
              打开实时网页
            </button>
          </div>
          {doc?.capturedAt ? (
            <span
              data-testid="snapshot-time"
              className="mt-2.5 flex items-center gap-2 text-[13px] text-slate-500 dark:text-zinc-400"
            >
              <Clock size={14} />
              {timeOf(doc.capturedAt)} 保存
            </span>
          ) : null}
        </div>
        {doc && (
          <div className="mb-6 flex flex-wrap items-center gap-2 rounded-lg bg-[#f1f5ff] px-3.5 py-3 text-[13px] text-[#486190] dark:bg-indigo-950/50 dark:text-indigo-200">
            当前显示保存时的内容。
            <button
              type="button"
              data-testid="snapshot-compare"
              disabled={preparing}
              title="将快照和对比要求带入助手输入框"
              className="ml-auto flex items-center gap-1.5 font-medium text-[#405dde] hover:underline dark:text-indigo-300"
              onClick={() => void compare()}
            >
              <Sparkles size={15} />
              与实时网页对比
            </button>
          </div>
        )}
        {error ? (
          <div className="text-[12px] text-red-500">{error}</div>
        ) : doc ? (
          <SnapshotBody doc={doc} />
        ) : (
          <div className="text-[12px] text-zinc-400">正在读取快照…</div>
        )}
      </div>
      <ToastHost />
    </div>
  );
}

startRendererProfile('snapshot');
createRoot(document.getElementById('root')!).render(<Snapshot />);
