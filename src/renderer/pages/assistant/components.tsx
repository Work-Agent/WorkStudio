/** 助手视图的消息行与浮动缩放把手。 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  BookmarkCheck,
  ArrowRight,
  ChevronRight,
  Globe,
  Sparkles,
  CornerDownLeft,
  FileText,
  MoveDiagonal2,
  X,
} from 'lucide-react';
import type { ParsedMessage, ResizeDirection } from '../../../shared/types.ts';
import { notifyError } from '../../shared/domains/notices.ts';
import { openResourceNode } from '../../shared/domains/resources.ts';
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
                <button
                  key={file.ref}
                  type="button"
                  title={file.ref}
                  onClick={() => openAttachment(file)}
                  className="inline-flex max-w-[220px] cursor-pointer items-center gap-1 rounded border border-zinc-200 bg-white px-1.5 py-1 text-[11px] text-zinc-600 hover:border-[#4F6BED]/50 hover:text-[#405dde] focus-visible:ring-2 focus-visible:ring-[#4F6BED] dark:border-zinc-600 dark:bg-[#1f2223] dark:text-zinc-300 dark:hover:text-[#a9b7ff]"
                >
                  <FileText size={12} className="shrink-0" aria-hidden />
                  <span className="truncate">{file.name}</span>
                </button>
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
          const body =
            block === finalText && nextSteps ? nextSteps.body : block.text;
          return body.trim() ? (
            <div
              key={i}
              className="md-chat"
              dangerouslySetInnerHTML={{ __html: renderMarkdown(body) }}
            />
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
