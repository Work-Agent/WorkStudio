/** 助手视图的消息行与浮动缩放把手。 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  BookmarkCheck,
  ArrowRight,
  ChevronRight,
  Ellipsis,
  FileArchive,
  FileCode,
  FileImage,
  FileJson,
  FileSpreadsheet,
  Globe,
  Sparkles,
  CornerDownLeft,
  FileText,
  MoveDiagonal2,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { ParsedMessage, ResizeDirection } from '../../../shared/types.ts';
import { extractAssistantFiles } from '../../../shared/assistant-files.ts';
import {
  formatFileSize,
  fileKindOf,
  type FileBadge,
} from '../../../shared/file-info.ts';
import { readableFileLabel, readableRef } from '../../../shared/file-ref.ts';
import { command, useResource } from '../../shared/api/bridge.ts';
import { notifyError } from '../../shared/domains/notices.ts';
import { openResourceNode } from '../../shared/domains/resources.ts';
import {
  fileChipMenuItems,
  localFileMenuItems,
  runLocalFileAction,
} from '../../shared/domains/fileActions.ts';
import { Tooltip } from '../../shared/tooltip.tsx';
import { assessmentBubble } from './assessment-prompt.ts';
import { bridge } from './bridge.ts';
import { AskSnapshot } from './choice-card.tsx';
import { WebSteps } from './web-steps.tsx';
import {
  argsPreview,
  resultBody,
  type WebStep,
  type SavedPage,
} from './format.ts';
import { splitAssistantReply } from '../../../shared/assistant-reply.ts';
import { renderMarkdown } from '../../shared/markdown.ts';

/**
 * 停靠态右边缘拉伸把手。
 *
 * 命中区独立于视觉线：10px 透明带 + hover 时 1px 靛蓝线 + 中央短握把，
 * 避免“必须精确压到 1px 线”的难用感。拖拽序列与左栏一致：本视图发起，
 * 主进程用 screen 光标计算几何并推布局帧。
 */
export function DockResizeHandle() {
  const [hover, setHover] = useState(false);
  const [dragging, setDragging] = useState(false);
  const frame = useRef(0);

  useEffect(() => {
    if (!dragging) return;
    const onMove = (): void => {
      if (frame.current) return;
      frame.current = requestAnimationFrame(() => {
        frame.current = 0;
        void bridge?.interaction.move();
      });
    };
    const stop = (): void => {
      if (frame.current) cancelAnimationFrame(frame.current);
      frame.current = 0;
      setDragging(false);
      setHover(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      void bridge?.interaction.end();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    return () => {
      if (frame.current) cancelAnimationFrame(frame.current);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
    };
  }, [dragging]);

  const active = hover || dragging;

  return (
    <div
      data-testid="assistant-resize"
      role="separator"
      aria-orientation="vertical"
      title="拖动调整助手宽度"
      className="group absolute right-0 top-0 bottom-0 z-50 w-3 cursor-col-resize touch-none"
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          /* 捕获失败时仍由主进程捕获层兜底 */
        }
        setDragging(true);
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
        void bridge?.interaction.begin({
          type: 'pane-resize',
          target: 'right',
          anchor: { x: event.clientX, y: event.clientY },
        });
      }}
    >
      <span
        className={`pointer-events-none absolute inset-y-0 right-px w-px transition-colors ${
          active ? 'bg-[#4F6BED]' : 'bg-zinc-300 dark:bg-zinc-800'
        }`}
      />
      <span
        className={`pointer-events-none absolute right-[3px] top-1/2 h-10 w-1 -translate-y-1/2 rounded-full bg-[#4F6BED]/70 transition-opacity ${
          active ? 'opacity-100' : 'opacity-0'
        }`}
      />
    </div>
  );
}

export function ResizeHandles({
  onStart,
}: {
  onStart: (e: React.PointerEvent, direction: ResizeDirection) => void;
}) {
  const edges: Array<{ dir: ResizeDirection; cls: string }> = [
    { dir: 'n', cls: 'left-4 right-4 top-0 h-2 cursor-ns-resize' },
    { dir: 's', cls: 'left-4 right-4 bottom-0 h-2 cursor-ns-resize' },
    { dir: 'w', cls: 'top-4 bottom-4 left-0 w-2 cursor-ew-resize' },
    { dir: 'e', cls: 'top-4 bottom-4 right-0 w-2 cursor-ew-resize' },
  ];
  const corners: Array<{ dir: ResizeDirection; cls: string }> = [
    { dir: 'nw', cls: 'left-0 top-0 cursor-nwse-resize' },
    { dir: 'ne', cls: 'right-0 top-0 cursor-nesw-resize' },
    { dir: 'sw', cls: 'left-0 bottom-0 cursor-nesw-resize' },
    { dir: 'se', cls: 'right-0 bottom-0 cursor-nwse-resize' },
  ];
  return (
    <>
      {edges.map((h) => (
        <div
          key={h.dir}
          data-resize={h.dir}
          className={`absolute z-10 ${h.cls}`}
          onPointerDown={(e) => onStart(e, h.dir)}
        />
      ))}
      {corners.map((h) => (
        <div
          key={h.dir}
          data-resize={h.dir}
          className={`absolute z-10 w-4 h-4 group ${h.cls}`}
          onPointerDown={(e) => onStart(e, h.dir)}
          title="拖动以调整大小"
        >
          {h.dir === 'se' && (
            <MoveDiagonal2 className="w-3 h-3 absolute right-1 bottom-1 text-zinc-400/70 group-hover:text-[#4F6BED] dark:text-zinc-500 dark:group-hover:text-[#6c86f0] transition-colors" />
          )}
        </div>
      ))}
    </>
  );
}

/** 附件行只给助手看 ref，展示时换成芯片，不把原始路径铺在气泡里。 */
const ATTACHMENT_LINE = /^\[附件\]\s+(.+?)\s*$/;

/** ref → 展示名：去掉落盘时的时间戳与 uuid 前缀，并解码中文。 */
function attachmentNameOf(ref: string): string {
  const raw = ref.split(/[\\/]/).pop() ?? ref;
  let name = raw;
  try {
    name = decodeURIComponent(raw);
  } catch {
    /* 非法转义时保持原样 */
  }
  return name.replace(/^\d{13}-(?:[0-9a-f-]{36}-)?/i, '');
}

function splitAttachments(text: string): {
  body: string;
  files: Array<{ name: string; ref: string }>;
} {
  const files: Array<{ name: string; ref: string }> = [];
  const body: string[] = [];
  for (const line of text.split('\n')) {
    const match = ATTACHMENT_LINE.exec(line);
    if (match)
      files.push({ name: attachmentNameOf(match[1]!), ref: match[1]! });
    else body.push(line);
  }
  return { body: body.join('\n').trim(), files };
}

/** 历史附件走宿主资源打开链路，由认领该 ref 的插件打开文件。 */
function openAttachment(file: { name: string; ref: string }): void {
  void openResourceNode({
    key: file.ref,
    type: 'file',
    title: file.name,
    meta: { ref: file.ref },
  }).catch((error: unknown) =>
    notifyError(error instanceof Error ? error.message : String(error), 'open'),
  );
}

/** 文件芯片右键：打开 + 本地文件操作（与资源树同一份菜单项）。 */
async function openFileChipMenu(
  file: { name: string; ref: string },
  open: () => void,
): Promise<void> {
  const items = fileChipMenuItems(file.ref);
  if (items.length <= 1) {
    open();
    return;
  }
  const action = await bridge?.popupMenu({ items });
  if (!action) return;
  if (action === 'open') {
    open();
    return;
  }
  await runLocalFileAction(action, file.ref);
}

/** 文件芯片：附件与回复中识别出的本地文件共用。 */
function FileChip({
  name,
  ref,
  onOpen,
}: {
  name: string;
  ref: string;
  onOpen: () => void;
}) {
  return (
    <Tooltip content={readableFileLabel(ref)} side="bottom">
      <button
        type="button"
        data-file-ref={ref}
        aria-label={`打开文件 ${name}`}
        onClick={onOpen}
        onContextMenu={(event) => {
          event.preventDefault();
          void openFileChipMenu({ name, ref }, onOpen);
        }}
        className="inline-flex max-w-[260px] cursor-pointer items-center gap-1.5 rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1 text-[12px] text-zinc-700 transition-colors hover:border-[#4F6BED]/50 hover:bg-white hover:text-[#405dde] focus-visible:ring-2 focus-visible:ring-[#4F6BED] dark:border-zinc-700 dark:bg-zinc-800/60 dark:text-zinc-200 dark:hover:border-[#6c86f0]/60 dark:hover:text-[#b5c4ff]"
      >
        <FileText size={13} className="shrink-0 opacity-70" aria-hidden />
        <span className="truncate">{name}</span>
      </button>
    </Tooltip>
  );
}

/** 文件类型图标底色：卡片左侧徽标。 */
const BADGES: Record<FileBadge, { icon: LucideIcon; tone: string }> = {
  excel: {
    icon: FileSpreadsheet,
    tone: 'bg-emerald-500/15 text-emerald-600 dark:bg-emerald-400/15 dark:text-emerald-300',
  },
  word: {
    icon: FileText,
    tone: 'bg-blue-500/15 text-blue-600 dark:bg-blue-400/15 dark:text-blue-300',
  },
  ppt: {
    icon: FileText,
    tone: 'bg-orange-500/15 text-orange-600 dark:bg-orange-400/15 dark:text-orange-300',
  },
  pdf: {
    icon: FileText,
    tone: 'bg-red-500/15 text-red-600 dark:bg-red-400/15 dark:text-red-300',
  },
  md: {
    icon: FileText,
    tone: 'bg-sky-500/15 text-sky-600 dark:bg-sky-400/15 dark:text-sky-300',
  },
  json: {
    icon: FileJson,
    tone: 'bg-amber-500/15 text-amber-600 dark:bg-amber-400/15 dark:text-amber-300',
  },
  text: {
    icon: FileText,
    tone: 'bg-zinc-500/15 text-zinc-600 dark:bg-zinc-400/15 dark:text-zinc-300',
  },
  code: {
    icon: FileCode,
    tone: 'bg-violet-500/15 text-violet-600 dark:bg-violet-400/15 dark:text-violet-300',
  },
  image: {
    icon: FileImage,
    tone: 'bg-pink-500/15 text-pink-600 dark:bg-pink-400/15 dark:text-pink-300',
  },
  archive: {
    icon: FileArchive,
    tone: 'bg-yellow-500/15 text-yellow-700 dark:bg-yellow-400/15 dark:text-yellow-300',
  },
  file: {
    icon: FileText,
    tone: 'bg-zinc-500/15 text-zinc-600 dark:bg-zinc-400/15 dark:text-zinc-300',
  },
};

interface FileInfoView {
  ref: string;
  exists: boolean;
  isDirectory?: boolean;
  size?: number;
  modifiedAt?: number;
}

const fileInfoCache = new Map<string, { info: FileInfoView; at: number }>();
const FILE_INFO_POLL_MS = 3000;
const pendingInfoRefs = new Set<string>();
let infoFlushTimer: ReturnType<typeof setTimeout> | null = null;
const infoListeners = new Set<() => void>();
const infoPollSubscribers = new Set<() => void>();
let infoPollTimer: ReturnType<typeof setInterval> | null = null;
let infoPollHandlers: { focus: () => void; visible: () => void } | null = null;

/** 合并短时间内多处请求的 ref，一次 IPC 批量取元信息。 */
function requestFileInfos(refs: readonly string[]): void {
  if (refs.length === 0) return;
  for (const ref of refs) pendingInfoRefs.add(ref);
  if (infoFlushTimer) return;
  infoFlushTimer = setTimeout(() => {
    infoFlushTimer = null;
    const batch = [...pendingInfoRefs].slice(0, 200);
    pendingInfoRefs.clear();
    if (batch.length === 0) return;
    void command<FileInfoView[]>('shell', 'native', 'fileInfo', {
      refs: batch,
    })
      .then((list) => {
        if (!Array.isArray(list)) return;
        const at = Date.now();
        for (const info of list) {
          if (info && typeof info.ref === 'string') {
            fileInfoCache.set(info.ref, { info, at });
          }
        }
        for (const listener of infoListeners) listener();
      })
      .catch(() => undefined);
  }, 50);
}

/** 所有卡片共享一个轮询器与焦点监听，避免每张卡片各自开定时器。 */
function subscribeFileInfoPoll(callback: () => void): () => void {
  infoPollSubscribers.add(callback);
  if (!infoPollTimer) {
    const refreshAll = (): void => {
      for (const subscriber of infoPollSubscribers) subscriber();
    };
    infoPollTimer = setInterval(() => {
      if (!document.hidden) refreshAll();
    }, FILE_INFO_POLL_MS);
    const focus = (): void => refreshAll();
    const visible = (): void => {
      if (!document.hidden) refreshAll();
    };
    window.addEventListener('focus', focus);
    document.addEventListener('visibilitychange', visible);
    infoPollHandlers = { focus, visible };
  }
  return () => {
    infoPollSubscribers.delete(callback);
    if (infoPollSubscribers.size > 0) return;
    if (infoPollTimer) clearInterval(infoPollTimer);
    infoPollTimer = null;
    if (infoPollHandlers) {
      window.removeEventListener('focus', infoPollHandlers.focus);
      document.removeEventListener(
        'visibilitychange',
        infoPollHandlers.visible,
      );
      infoPollHandlers = null;
    }
  };
}

/**
 * 批量取本地文件元信息（存在性、大小），并跟随文件状态变化刷新：
 * - 工作区文件：订阅 `workspace/<ws>/search` 的 `searchRevision`，文件新建/删除/改名后立即重查；
 * - 窗口重新获得焦点 / 页面变为可见：重查一次（覆盖在外部程序里改动/删除）；
 * - 页面可见时每 3 秒轮询一次（覆盖工作区外的本地文件）。
 */
function useFileInfos(
  refs: string[],
): Record<string, FileInfoView | undefined> {
  const [, setTick] = useState(0);
  const workspaceId =
    typeof window !== 'undefined' ? window.workStudio?.workspaceId : undefined;
  const search = useResource<{ searchRevision?: number }>(
    'workspace',
    workspaceId ? `${workspaceId}/search` : null,
    {},
  );
  const revision = search.searchRevision ?? 0;
  const key = refs.join('\n');
  const refsRef = useRef(refs);
  refsRef.current = refs;
  useEffect(() => {
    const listener = (): void => setTick((value) => value + 1);
    infoListeners.add(listener);
    const unsubscribe = subscribeFileInfoPoll(() =>
      requestFileInfos(refsRef.current),
    );
    return () => {
      infoListeners.delete(listener);
      unsubscribe();
    };
  }, []);
  useEffect(() => {
    requestFileInfos(refs);
  }, [key, revision]);
  const infos: Record<string, FileInfoView | undefined> = {};
  for (const ref of refs) infos[ref] = fileInfoCache.get(ref)?.info;
  return infos;
}

/** 助手回复里的「生成文件」卡片：类型、大小、来源；点击卡片打开内容页。 */
function GeneratedFileCard({
  file,
  info,
  workspaceRoot,
}: {
  file: { name: string; ref: string };
  info: FileInfoView | undefined;
  workspaceRoot: string | null;
}) {
  const kind = fileKindOf(file.name || file.ref);
  const badge = BADGES[kind.badge];
  const Icon = badge.icon;
  const missing = info !== undefined && !info.exists;
  const size = info?.size != null ? formatFileSize(info.size) : '';
  const subtitle = [kind.kind, size].filter(Boolean).join(' · ');
  const local = file.ref.startsWith('file://');
  const decoded = readableRef(file.ref);
  const sourceLabel = missing
    ? '文件已失效'
    : !local
      ? '文件'
      : workspaceRoot &&
          decoded.toLowerCase().startsWith(`${workspaceRoot.toLowerCase()}/`)
        ? '工作区生成文件'
        : '本地文件';
  const openPage = (): void => openAttachment(file);
  const more = async (): Promise<void> => {
    const items = localFileMenuItems(file.ref);
    if (items.length === 0) return;
    const action = await bridge?.popupMenu({ items });
    if (!action) return;
    await runLocalFileAction(action, file.ref);
  };
  return (
    <div
      data-file-ref={file.ref}
      data-file-card="generated"
      role="button"
      tabIndex={missing ? -1 : 0}
      title={readableFileLabel(file.ref)}
      onClick={missing ? undefined : openPage}
      onKeyDown={(event) => {
        if (missing) return;
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        openPage();
      }}
      className={`w-[300px] max-w-full min-w-0 rounded-xl border border-zinc-200 bg-white p-2.5 shadow-[0_1px_2px_rgba(16,24,40,0.04)] transition-colors dark:border-zinc-700/80 dark:bg-[#242628] ${missing ? '' : 'cursor-pointer hover:border-[#4F6BED]/45 dark:hover:border-[#6c86f0]/50'}`}
    >
      <div className="flex items-start gap-2.5">
        <div
          className={`grid size-9 shrink-0 place-items-center rounded-lg ${badge.tone}`}
        >
          <Icon className="size-[18px]" aria-hidden />
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13.5px] font-semibold leading-tight text-zinc-900 dark:text-zinc-100">
            {file.name}
          </div>
          <div className="mt-0.5 truncate text-[11.5px] text-zinc-500 dark:text-zinc-400">
            {subtitle || '文件'}
          </div>
        </div>
        <div onClick={(event) => event.stopPropagation()}>
          <Tooltip content="更多操作">
            <button
              type="button"
              aria-label={`更多操作 ${file.name}`}
              onClick={() => void more()}
              className="grid size-7 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 focus-visible:ring-2 focus-visible:ring-[#4F6BED] dark:hover:bg-zinc-700/60 dark:hover:text-zinc-200"
            >
              <Ellipsis className="size-4" aria-hidden />
            </button>
          </Tooltip>
        </div>
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-zinc-100 pt-2 dark:border-zinc-700/60">
        <span
          className={`min-w-0 text-[11px] ${missing ? 'text-amber-600 dark:text-amber-400' : 'text-zinc-500 dark:text-zinc-400'}`}
        >
          {sourceLabel}
        </span>
        <div
          className="ml-auto flex shrink-0 items-center gap-1.5"
          onClick={(event) => event.stopPropagation()}
        >
          <Tooltip content="在文件管理器中显示">
            <button
              type="button"
              onClick={() => void runLocalFileAction('reveal', file.ref)}
              disabled={missing || !local}
              className="inline-flex h-7 items-center rounded-full bg-zinc-900 px-3 text-[12px] font-medium text-white hover:bg-zinc-700 focus-visible:ring-2 focus-visible:ring-[#4F6BED] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
            >
              打开位置
            </button>
          </Tooltip>
        </div>
      </div>
    </div>
  );
}

/** 助手回复抽取出的本地文件列表：卡片排列，带元信息与操作。 */
function AssistantFileCards({
  files,
}: {
  files: Array<{ name: string; ref: string }>;
}) {
  const registry = useResource<{ current?: { path?: string } | null }>(
    'workspace',
    'registry',
    {},
  );
  const root = registry.current?.path
    ? registry.current.path.replace(/\\/g, '/').replace(/\/+$/, '')
    : null;
  const infos = useFileInfos(files.map((file) => file.ref));
  // 目录不是交付物：模型偶尔把工作区根目录或文件夹写进文件指引，不展示空卡片。
  const visible = files.filter((file) => infos[file.ref]?.isDirectory !== true);
  if (visible.length === 0) return null;
  return (
    // 卡片固定 300px：一行最多两张，面板变窄时自动折成单列。
    <div className="flex max-w-[608px] flex-wrap gap-2">
      {visible.map((file) => (
        <GeneratedFileCard
          key={file.ref}
          file={file}
          info={infos[file.ref]}
          workspaceRoot={root}
        />
      ))}
    </div>
  );
}

/** 对话图片：点击打开大图预览，Esc / 点遮罩 / 关闭按钮退出。 */
function PreviewableImage({
  src,
  alt,
  className,
}: {
  src: string;
  alt: string;
  className: string;
}) {
  const [previewing, setPreviewing] = useState(false);
  useEffect(() => {
    if (!previewing) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setPreviewing(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewing]);
  return (
    <>
      <button
        type="button"
        onClick={() => setPreviewing(true)}
        title="点击预览图片"
        aria-label={`预览${alt}`}
        className="block max-w-full cursor-zoom-in rounded focus-visible:ring-2 focus-visible:ring-[#4F6BED]"
      >
        <img src={src} alt={alt} className={className} />
      </button>
      {previewing &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label="图片预览"
            data-testid="image-preview"
            className="fixed inset-0 z-[100] flex items-center justify-center bg-black/75 p-8"
            onClick={() => setPreviewing(false)}
          >
            <img
              src={src}
              alt={alt}
              className="max-h-full max-w-full rounded object-contain shadow-2xl"
              onClick={(event) => event.stopPropagation()}
            />
            <button
              type="button"
              onClick={() => setPreviewing(false)}
              aria-label="关闭图片预览"
              className="absolute right-4 top-4 grid size-8 place-items-center rounded-full bg-white/15 text-white hover:bg-white/25 focus-visible:ring-2 focus-visible:ring-white"
            >
              <X className="size-4" aria-hidden />
            </button>
          </div>,
          document.body,
        )}
    </>
  );
}

export function MessageRow({
  message,
  onFork,
  savedPages,
  webSteps,
  onOpenSavedPage,
  showNextSteps,
  onSelectNextStep,
  showActivity,
}: {
  message: ParsedMessage;
  onFork?: (entryId: string) => void;
  savedPages?: SavedPage[];
  webSteps?: WebStep[];
  onOpenSavedPage: (ref: string, compare?: boolean) => void;
  showNextSteps: boolean;
  onSelectNextStep?: (prompt: string) => void;
  /** 设置里的「会话展示」：思考过程与工具调用都折叠展示。 */
  showActivity?: boolean;
}) {
  if (message.role === 'user') {
    const images = message.blocks.flatMap((block) =>
      block.type === 'image' ? [block] : [],
    );
    const { body, files } = splitAttachments(
      message.blocks
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n'),
    );
    return (
      <div className="flex justify-end">
        <div className="max-w-[93%] rounded-[14px] rounded-br-[4px] bg-[#eef1f7] dark:bg-[#2a2d2e] text-[14px] leading-[1.75] text-slate-800 dark:text-zinc-100 px-3.5 py-2.5 space-y-1">
          {images.map((image, index) => (
            <PreviewableImage
              key={`image-${index}`}
              src={`data:${image.mimeType};base64,${image.data}`}
              alt={`图片 ${index + 1}`}
              className="max-h-40 max-w-full rounded object-contain"
            />
          ))}
          {files.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {files.map((file) => (
                <FileChip
                  key={file.ref}
                  name={file.name}
                  ref={file.ref}
                  onOpen={() => openAttachment(file)}
                />
              ))}
            </div>
          )}
          {body && (
            <div className="whitespace-pre-wrap break-words">
              {assessmentBubble(body)}
            </div>
          )}
        </div>
      </div>
    );
  }
  const visibleBlocks = message.blocks.filter(
    (block) =>
      (block.type === 'text' && block.text.trim()) ||
      block.type === 'image' ||
      (block.type === 'thinking' && showActivity && block.text.trim()) ||
      (block.type === 'tool' &&
        (block.toolName === 'ask' ? block.result : showActivity)),
  );
  if (!visibleBlocks.length && !savedPages?.length && !webSteps?.length)
    return null;
  const finalText = visibleBlocks.findLast((block) => block.type === 'text');
  const nextSteps = finalText ? splitAssistantReply(finalText.text) : null;
  return (
    <div className="max-w-full space-y-2">
      <div className="flex items-center gap-2 font-semibold text-[13px]">
        <Sparkles className="size-6 rounded-lg bg-indigo-50 p-1 text-indigo-600 dark:bg-indigo-950 dark:text-indigo-300" />
        Titan 助手
        {message.entryId && onFork && (
          <button
            type="button"
            onClick={() => onFork(message.entryId!)}
            className="text-[10px] text-zinc-400 hover:text-[#4F6BED]"
            title="从此消息创建分支"
          >
            分支
          </button>
        )}
      </div>
      {webSteps && <WebSteps steps={webSteps} />}
      {visibleBlocks.map((block, i) => {
        if (block.type === 'text') {
          const raw =
            block === finalText && nextSteps ? nextSteps.body : block.text;
          const { body, files } = extractAssistantFiles(raw);
          return body.trim() || files.length > 0 ? (
            <div key={i} className="space-y-2">
              {body.trim() && (
                <div
                  className="md-chat"
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(body) }}
                />
              )}
              {files.length > 0 && <AssistantFileCards files={files} />}
            </div>
          ) : null;
        }
        if (block.type === 'thinking') {
          return (
            <details
              key={i}
              className="rounded border border-zinc-200 dark:border-zinc-800"
            >
              <summary className="cursor-pointer select-none px-2 py-1 text-[11px] text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200">
                思考过程
              </summary>
              <div
                className="md-chat px-2 pb-2 text-zinc-500 dark:text-zinc-400"
                dangerouslySetInnerHTML={{
                  __html: renderMarkdown(block.text),
                }}
              />
            </details>
          );
        }
        if (block.type === 'image') {
          return (
            <PreviewableImage
              key={i}
              src={`data:${block.mimeType};base64,${block.data}`}
              alt={`图片 ${i + 1}`}
              className="max-h-40 max-w-full rounded border border-zinc-300 object-contain dark:border-zinc-700"
            />
          );
        }
        if (block.type !== 'tool') return null;
        // ask：已结算的渲染成可回看的快照；其余工具调用默认折叠，
        // 摘要行 = 工具名 + 参数单行预览，展开看参数与结果。
        if (block.toolName === 'ask') {
          return <AskSnapshot key={i} block={block} />;
        }
        const preview = argsPreview(block.args);
        return (
          <details
            key={i}
            data-tool={block.toolName}
            className="group rounded border border-zinc-200 text-zinc-600 dark:border-zinc-800 dark:text-zinc-300"
          >
            <summary className="flex cursor-pointer items-baseline gap-1.5 px-2 py-1 text-[11px] text-zinc-500 select-none hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200">
              <span className="shrink-0 font-medium">{block.toolName}</span>
              {preview && <span className="min-w-0 truncate">{preview}</span>}
            </summary>
            <div className="min-w-0 space-y-1 px-2 pb-2">
              {preview && (
                <pre className="max-h-32 overflow-auto whitespace-pre-wrap text-[10.5px] opacity-70">
                  {typeof block.args === 'string'
                    ? block.args
                    : JSON.stringify(block.args, null, 2)}
                </pre>
              )}
              {resultBody(block.result) && (
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap text-[10.5px] opacity-80">
                  {block.result}
                </pre>
              )}
            </div>
          </details>
        );
      })}
      {savedPages?.map(({ ref, title, capturedAt }, index) => (
        <div key={ref} className="space-y-2 pt-1.5">
          <button
            type="button"
            aria-label={
              savedPages.length === 1
                ? '打开已保存网页'
                : '打开已保存网页 ' + (index + 1)
            }
            onClick={() => onOpenSavedPage(ref)}
            className="flex w-full min-w-0 items-center gap-2.5 rounded-lg border border-[#d8e1f1] p-3 text-left hover:bg-indigo-50/50 focus-visible:ring-2 focus-visible:ring-[#4F6BED] dark:border-zinc-700 dark:hover:bg-zinc-800"
          >
            <BookmarkCheck
              className="size-8 shrink-0 rounded-lg bg-indigo-50 p-1.5 text-indigo-500 dark:bg-zinc-800 dark:text-indigo-300"
              aria-hidden
            />
            <span className="min-w-0 flex-1">
              <span
                className="block truncate text-[13px] font-medium"
                title={title}
              >
                {title || '已保存网页'}
              </span>
              <span className="block truncate text-xs text-slate-500 dark:text-zinc-400">
                网页快照
                {capturedAt
                  ? ' · ' +
                    new Date(capturedAt).toLocaleString('zh-CN', {
                      month: 'numeric',
                      day: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                    }) +
                    ' 保存'
                  : ''}
              </span>
            </span>
            <span className="flex shrink-0 items-center text-xs font-medium text-[#405dde] dark:text-indigo-300">
              查看快照
              <ChevronRight size={14} />
            </span>
          </button>
          <button
            type="button"
            onClick={() => onOpenSavedPage(ref, true)}
            title="将快照和对比要求带入输入框"
            className="flex items-center gap-1.5 rounded-md border border-indigo-100 px-3 py-2 text-[13px] text-[#405dde] hover:bg-indigo-50 focus-visible:ring-2 dark:border-zinc-700 dark:text-indigo-300 dark:hover:bg-zinc-800"
          >
            <Globe size={15} />
            与实时网页对比
            <ArrowRight size={14} />
          </button>
        </div>
      ))}
      {showNextSteps && nextSteps && nextSteps.steps.length > 0 && (
        <div role="group" aria-label="可选下一步" className="space-y-1">
          <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
            可选下一步
          </div>
          {nextSteps.steps.map(({ label, prompt }) => (
            <button
              key={label}
              type="button"
              title={prompt}
              disabled={!onSelectNextStep}
              onClick={() => onSelectNextStep?.(prompt)}
              className="flex w-fit max-w-full items-center gap-2 rounded-md border border-zinc-200 px-2 py-1 text-left text-[12px] text-[#3652ca] hover:bg-zinc-100 focus-visible:ring-2 focus-visible:ring-[#4F6BED] disabled:opacity-50 dark:border-zinc-700 dark:text-[#a9b7ff] dark:hover:bg-zinc-800"
            >
              <span className="min-w-0 break-words">{label}</span>
              <CornerDownLeft className="size-3 shrink-0" aria-hidden />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
