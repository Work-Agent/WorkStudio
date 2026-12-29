/**
 * AI 助手视图（独立渲染进程）—— S4，主进程事实的投影。
 *
 * 形态（architecture.md §2.5）：
 *   停靠 = 助手标题与会话标签；
 *   浮动 = 拖拽标题栏 + 同一排 tabs；移动/缩放交主进程交互层。
 * 会话标签集合语义（打开/关闭/激活）在主进程（session.openTab / closeTabs）。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Profiler } from 'react';
import { flushSync } from 'react-dom';
import {
  createReactProfilerCallback,
  startRendererProfile,
} from '../../shared/diagnostics/profile.ts';
import { useDingTalkSession } from '../../shared/domains/daily.ts';
import { DailyFocus, useDailyFocus } from './DailyFocus.tsx';
import { AssessmentRequest } from './AssessmentRequest.tsx';
import { createRoot } from 'react-dom/client';
import {
  BookOpen,
  Brain,
  Check,
  ChevronDown,
  GripHorizontal,
  Ellipsis,
  FileText,
  Maximize2,
  MessageCirclePlus,
  Paperclip,
  Terminal,
  Minimize2,
  PanelLeft,
  PictureInPicture2,
  ArrowUp,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import type {
  AskAnswer,
  AskStatus,
  ChatCitation,
  CommandResponse,
  ImageAttachment,
  PermissionDecision,
  ResizeDirection,
  ThinkingLevel,
} from '../../../shared/types.ts';
import { TABBAR_HEIGHT } from '../../../shared/layout.ts';
import { parsePopupAction } from '../../../shared/popup-action.ts';
import { splitAssistantReply } from '../../../shared/assistant-reply.ts';
import { notifyError } from '../../shared/domains/notices.ts';
import {
  localFileMenuItems,
  runLocalFileAction,
} from '../../shared/domains/fileActions.ts';
import { decidePasteFile } from '../../../shared/paste-file.ts';
import { readableFileLabel } from '../../../shared/file-ref.ts';
import {
  openSnapshotView,
  prepareSnapshotComparison,
} from '../../shared/domains/snapshots.ts';
import { renameTask } from '../../shared/domains/tasks.ts';
import {
  runSimbalinkAction,
  SIMBALINK_PROVIDER,
  useSimbalinkAccount,
} from '../../shared/domains/simbalink.ts';
import { ToastHost } from '../../shared/domains/toast-host.tsx';
import { Tooltip } from '../../shared/tooltip.tsx';
import '../../shared/styles/index.css';
import { bridge } from './bridge.ts';
import { matchCommands, runBuiltinCommand, useCommands } from './commands.ts';
import { DockResizeHandle, MessageRow, ResizeHandles } from './components.tsx';
import { ChoiceCard } from './choice-card.tsx';
import { WebSteps, currentWebSteps } from './web-steps.tsx';
import { PermissionCard } from './permission-card.tsx';
import {
  CONTEXT_WARN_PERCENT,
  contextStatusText,
  contextStatusTitle,
  conversationActivity,
  formatTokens,
  tabLabel,
} from './format.ts';
import { useMessages } from './messages.ts';
import {
  useAppTask,
  useAppPendingAsk,
  useAppCitations,
  useAppPendingPermission,
  useAppSkills,
  useShowActivity,
} from './appState.ts';
import { useAgent, useModels, useSessions, useShell } from './session.ts';

// 浮动圆角依赖视图透明：页面画布与 body 不得有底色（面板底色由根容器负责）。
document.documentElement.style.background = 'transparent';
document.body.style.background = 'transparent';

// ─── 页面 ─────────────────────────────────────────────────

/** 单条消息最多携带的图片数（与常见视觉模型的消息限制一致）。 */
const MAX_IMAGES = 6;
/** 压缩后的图片长边上限（多数视觉模型的有效输入分辨率在 1.5K~2K）。 */
const IMAGE_MAX_DIMENSION = 1568;
/** 该体积以下的图直接透传；再大的 PNG 转 JPEG（UI 截图肉眼无损）。 */
const IMAGE_PNG_PASS_BYTES = 2 * 1024 * 1024;
/** 模型普遍接受的图片格式；其它格式（HEIC/SVG 等）先尝试转成 PNG。 */
const RAW_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);
/** 单条消息最多携带的文档附件数。 */
const MAX_FILES = 10;
/** 无磁盘来源的文档附件大小上限（base64 经 IPC 落盘，太大容易卡 UI）。 */
const MAX_FILE_BYTES = 20 * 1024 * 1024;

/** 附件选择器的类型范围：图片内联，其余走工作区附件。 */
const ATTACH_ACCEPT = [
  'image/*',
  'application/pdf',
  '.docx',
  '.xlsx',
  '.pptx',
  '.html',
  '.htm',
  '.md',
  '.markdown',
  '.txt',
  '.csv',
  '.json',
  '.xml',
  '.yml',
  '.yaml',
  '.log',
].join(',');

/** 随消息发送的文档附件：有磁盘来源就只记原路径，agent 用 ref 读取。 */
interface FileAttachment {
  path: string;
  /** 工作区内是相对路径，工作区外是绝对路径；无来源的才落在附件目录。 */
  ref: string;
  name: string;
  /** 插件自带的图标（plugin:// 或 data: URL）：chip 显示整张图，文件名靠悬停提示。 */
  icon?: string;
}

/** 剪贴板里的文件：Finder 复制文件时个别平台只填 files，不填 items。 */
function readClipboardFiles(data: DataTransfer): File[] {
  const items = Array.from(data.items)
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile())
    .filter((file): file is File => Boolean(file));
  return items.length > 0 ? items : Array.from(data.files);
}

/** 焦点在可编辑元素时保留原生粘贴，避免和输入框自身的粘贴逻辑重复。 */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  );
}

/** Blob → base64 附件。 */
function readAsAttachment(
  blob: Blob,
  mimeType: string,
): Promise<ImageAttachment | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      if (comma < 0) {
        resolve(null);
        return;
      }
      resolve({ data: result.slice(comma + 1), mimeType });
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}

/**
 * 入库前先在渲染进程压缩：长边压到 1568px、超大的 PNG 转 JPEG。
 * 主进程的 pi 不再做缩放（其 Worker 在打包产物里不可用），尺寸必须在这里保证。
 */
async function readImageAttachment(
  blob: Blob,
): Promise<ImageAttachment | null> {
  const rawType = blob.type || 'image/png';
  try {
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(
      1,
      IMAGE_MAX_DIMENSION / Math.max(bitmap.width, bitmap.height),
    );
    if (
      RAW_IMAGE_TYPES.has(rawType) &&
      scale === 1 &&
      blob.size <= IMAGE_PNG_PASS_BYTES
    ) {
      bitmap.close();
      return readAsAttachment(blob, rawType);
    }
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close();
      return RAW_IMAGE_TYPES.has(rawType)
        ? readAsAttachment(blob, rawType)
        : null;
    }
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const png = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/png'),
    );
    if (png && png.size <= IMAGE_PNG_PASS_BYTES) {
      return readAsAttachment(png, 'image/png');
    }
    const jpeg = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', 0.85),
    );
    return jpeg ? readAsAttachment(jpeg, 'image/jpeg') : null;
  } catch {
    // 解不了的格式（HEIC/SVG 等）交给上层提示，别把原始字节塞给模型。
    return RAW_IMAGE_TYPES.has(rawType)
      ? readAsAttachment(blob, rawType)
      : null;
  }
}

interface PopupItem {
  id: string;
  label: string;
  disabled?: boolean;
}

function Assistant() {
  const shell = useShell();
  const agent = useAgent();
  const { account } = useSimbalinkAccount();
  const connectionState =
    !agent?.configured || agent.provider === SIMBALINK_PROVIDER
      ? account?.connectionState
      : undefined;
  const loginRequired =
    connectionState === 'expired' || connectionState === 'authorizing';
  const task = useAppTask();
  /** 待答卡：Agent 在等人作答，卡片贴在消息流末尾。 */
  const pendingAsk = useAppPendingAsk();
  /** 侧栏「AI 引用」的队列：非空就取走，落进待发附件。 */
  const citations = useAppCitations();
  /** 授权卡：确认即将执行的插件命令，挂在输入区上方。 */
  const pendingPermission = useAppPendingPermission();
  const ui = shell?.ui;
  const activePath = ui?.activePath ?? null;
  const [closedPaths, setClosedPaths] = useState<Set<string>>(new Set());
  const allOpenPaths = ui?.openPaths ?? [];
  const openPaths = allOpenPaths.filter((path) => !closedPaths.has(path));
  const sessions = useSessions(openPaths);
  const currentTitle =
    activePath && sessions.some((session) => session.path === activePath)
      ? tabLabel(sessions, activePath)
      : '新任务';
  const {
    messages,
    streaming,
    optimistic: optimisticText,
    pushOptimistic,
    clearNewTask,
  } = useMessages(activePath);
  const running = Boolean(
    streaming ||
    agent?.isStreaming ||
    task?.status === 'running' ||
    task?.status === 'stopping',
  );
  const showEmpty = messages.length === 0 && !running && !optimisticText;
  const floating = ui?.aiFloating ?? false;
  const [inputExpanded, setInputExpanded] = useState(false);
  const activeTokens = sessions.find((s) => s.path === activePath)?.tokens;
  const contextUsage = agent?.contextUsage;

  const [text, setText] = useState('');
  const [dismissedNextSteps, setDismissedNextSteps] = useState<
    Record<string, string>
  >({});
  const nextStepDraft = useRef<{
    path: string | null;
    original: string;
    filled: string;
  } | null>(null);
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [files, setFiles] = useState<FileAttachment[]>([]);
  const [attaching, setAttaching] = useState(false);
  /** 整块面板都接受拖拽：拖到消息区也落到输入框。 */
  const [dragActive, setDragActive] = useState(false);
  /** dragenter/dragleave 成对计数：relatedTarget 在跨子元素时不可靠。 */
  const dragDepth = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [commandTag, setCommandTag] = useState<string | null>(null);
  const [extensionStatus, setExtensionStatus] = useState<
    Record<string, string | undefined>
  >({});
  const [extensionWidgets, setExtensionWidgets] = useState<
    Record<string, string[] | undefined>
  >({});
  const [workingMessage, setWorkingMessage] = useState<string | undefined>();
  // 模型列表来自状态路径订阅：设置页增删模型后面板立即跟随，不依赖当前模型变化。
  const models = useModels();
  /** 会话展示思考过程与工具调用：设置里的全局开关，默认关闭。 */
  const showActivity = useShowActivity();
  const [thinkingLevels, setThinkingLevels] = useState<ThinkingLevel[]>([]);
  const [menu, setMenu] = useState<'model' | 'thinking' | 'skills' | null>(
    null,
  );
  const { catalog: skills, active: selectedSkills } = useAppSkills();
  const [acIdx, setAcIdx] = useState(0);
  const [acDismissed, setAcDismissed] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const tagRef = useRef<HTMLDivElement | null>(null);
  const [tagWidth, setTagWidth] = useState(0);
  const [inputScrollTop, setInputScrollTop] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const autoScrollRef = useRef(true);
  const commands = useCommands(activePath);
  const acItems = useMemo(() => {
    if (acDismissed || !text.startsWith('/') || text.includes('\n')) return [];
    const fragment = text.slice(1).split(' ')[0] ?? '';
    if (fragment !== text.slice(1)) return [];
    return matchCommands(commands, fragment);
  }, [acDismissed, commandTag, commands, text]);

  useEffect(() => {
    setAcIdx(0);
    setAcDismissed(false);
  }, [text]);

  useLayoutEffect(() => {
    setTagWidth(commandTag ? (tagRef.current?.offsetWidth ?? 0) : 0);
  }, [commandTag]);

  useEffect(() => {
    const onEditor = (event: Event): void => {
      const detail = (event as CustomEvent<{ text: string; paste?: boolean }>)
        .detail;
      setCommandTag(null);
      setText((previous) =>
        detail.paste && previous ? previous + detail.text : detail.text,
      );
    };
    const onUi = (event: Event): void => {
      const detail = (
        event as CustomEvent<{
          type: 'status' | 'widget' | 'working';
          key?: string;
          text?: string;
          lines?: string[];
          message?: string;
        }>
      ).detail;
      if (detail.type === 'working') {
        setWorkingMessage(detail.message);
      } else if (detail.type === 'status' && detail.key) {
        setExtensionStatus((previous) => ({
          ...previous,
          [detail.key!]: detail.text,
        }));
      } else if (detail.type === 'widget' && detail.key) {
        setExtensionWidgets((previous) => ({
          ...previous,
          [detail.key!]: detail.lines,
        }));
      }
    };
    window.addEventListener('wa:editor-text', onEditor);
    window.addEventListener('wa:extension-ui', onUi);
    return () => {
      window.removeEventListener('wa:editor-text', onEditor);
      window.removeEventListener('wa:extension-ui', onUi);
    };
  }, []);

  useEffect(() => {
    void bridge?.cmd('agent.thinkingLevels').then((r) => {
      if (r.ok) setThinkingLevels((r.data as ThinkingLevel[]) ?? []);
    });
  }, [agent?.provider, agent?.modelId]);

  // 从会话列表重新打开已关闭的标签时恢复显示。
  useEffect(() => {
    if (!activePath) return;
    setClosedPaths((previous) => {
      if (!previous.has(activePath)) return previous;
      const next = new Set(previous);
      next.delete(activePath);
      return next;
    });
  }, [activePath]);

  // 自动滚动：距底 <80px 才跟随（待答卡出现时也跟随一次）
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !autoScrollRef.current || showEmpty) return;
    queueMicrotask(() => {
      if (scrollRef.current)
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    });
  }, [
    messages,
    showEmpty,
    pendingAsk?.id,
    pendingPermission?.id,
    task?.tools.length,
    streaming,
  ]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (showEmpty) {
      // 空会话从顶部展示焦点，只有消息流需要跟随底部。
      el.scrollTop = 0;
      return;
    }
    const observer = new ResizeObserver(() => {
      if (autoScrollRef.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [showEmpty]);

  const closeTabs = (paths: string[]): void => {
    const closing = new Set(paths);
    const remaining = openPaths.filter((path) => !closing.has(path));
    setClosedPaths((previous) => {
      const next = new Set(previous);
      for (const path of paths) next.add(path);
      return next;
    });
    void bridge?.cmd('session.closeTabs', { paths });
    if (!activePath || !closing.has(activePath)) return;
    // 关闭活跃标签：优先右侧相邻，其次左侧；全部关闭回到新会话。
    const index = openPaths.indexOf(activePath);
    const nextActive =
      remaining.length > 0
        ? remaining[Math.min(index, remaining.length - 1)]
        : null;
    if (nextActive) {
      void bridge?.cmd('session.openTab', { path: nextActive });
    } else {
      clearNewTask();
      void bridge?.cmd('session.new');
    }
  };

  const onScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    autoScrollRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  const renameTab = async (path: string): Promise<void> => {
    const workspaceId = window.workStudio?.workspaceId;
    if (!workspaceId) return;
    try {
      await renameTask(workspaceId, path, tabLabel(sessions, path));
    } catch (error) {
      notifyError(
        error instanceof Error ? error.message : '任务重命名失败',
        'agent',
      );
    }
  };

  // ── tab 右键菜单（原生 Menu.popup）──
  const runTabAction = (actionId: string): void => {
    // 动作 id 里带着会话路径（Windows 盘符含冒号），只在第一个冒号处切分。
    const { action, value: path } = parsePopupAction(actionId);
    const state = openPaths;
    if (action === 'rename' && path) void renameTab(path);
    else if (action === 'close' && path) closeTabs([path]);
    else if (action === 'closeOthers' && path)
      closeTabs(state.filter((p) => p !== path));
    else if (action === 'closeLeft' && path)
      closeTabs(state.slice(0, state.indexOf(path)));
    else if (action === 'closeRight' && path)
      closeTabs(state.slice(state.indexOf(path) + 1));
    else if (action === 'closeAll') closeTabs([...state]);
  };

  const openTabMenu = (anchor: string): void => {
    const idx = openPaths.indexOf(anchor);
    const items: PopupItem[] = [
      { id: `rename:${anchor}`, label: '重命名' },
      { id: `close:${anchor}`, label: '关闭' },
      {
        id: `closeOthers:${anchor}`,
        label: '关闭其他',
        disabled: openPaths.length <= 1,
      },
      { id: `closeLeft:${anchor}`, label: '关闭左侧', disabled: idx <= 0 },
      {
        id: `closeRight:${anchor}`,
        label: '关闭右侧',
        disabled: idx < 0 || idx >= openPaths.length - 1,
      },
      { id: 'closeAll', label: '关闭全部' },
    ];
    void bridge?.popupMenu({ items }).then((actionId) => {
      if (actionId) runTabAction(actionId);
    });
  };

  /**
   * 挂载文档附件：有真实磁盘路径时交给主进程处理（只记原路径，不复制）；
   * 只有截图 / 合成 File / 粘贴长文本才在渲染层读成 base64 落盘。
   */
  const saveAttachment = async (input: {
    name: string;
    path?: string;
    data?: string;
  }): Promise<void> => {
    if (!bridge) return;
    const result = await bridge
      .cmd<{
        path: string;
        ref: string;
        name: string;
      }>('session.attach', input)
      .catch(() => null);
    if (!result || !result.ok) {
      notifyError(result?.error.message ?? '附件保存失败', 'attachment');
      return;
    }
    setFiles((current) =>
      current.length >= MAX_FILES
        ? current
        : [...current, result.data].slice(0, MAX_FILES),
    );
  };

  const attachFile = async (file: File): Promise<void> => {
    if (!bridge) return;
    const path = bridge.localPathOf(file);
    let data: string | null = null;
    if (!path) {
      // 只有按字节落盘的文件才受体积限制：磁盘文件只记路径，内容不进内存。
      if (file.size > MAX_FILE_BYTES) {
        notifyError(
          `附件过大（单个上限 20MB）：${file.name || '未命名文件'}`,
          'attachment',
        );
        return;
      }
      const attachment = await readAsAttachment(
        file,
        file.type || 'application/octet-stream',
      );
      if (!attachment) {
        notifyError(`读取附件失败：${file.name}`, 'attachment');
        return;
      }
      data = attachment.data;
    }
    await saveAttachment({
      name: file.name,
      ...(path ? { path } : { data: data ?? '' }),
    });
  };

  /** 粘贴长文本：编码为 UTF-8 字节后走既有附件落盘链路（与上传共用 session.attach）。 */
  const attachText = async (text: string, name: string): Promise<void> => {
    if (!bridge) return;
    if (files.length >= MAX_FILES) {
      notifyError(`最多添加 ${MAX_FILES} 个附件`, 'attachment');
      return;
    }
    const bytes = new TextEncoder().encode(text);
    if (bytes.length > MAX_FILE_BYTES) {
      notifyError(`粘贴内容过大（单个上限 20MB）：${name}`, 'attachment');
      return;
    }
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    setAttaching(true);
    try {
      await saveAttachment({ name, data: btoa(binary) });
    } finally {
      setAttaching(false);
    }
  };

  /** 移除待发附件：主进程只删除本次会话物化到附件目录的文件，原路径附件只丢引用。 */
  const removeFile = (file: FileAttachment): void => {
    setFiles((current) => current.filter((item) => item.path !== file.path));
    void bridge
      ?.cmd('session.detach', { ref: file.ref })
      .catch(() => undefined);
  };

  /** 待发附件 chip 的本地文件菜单（打开仅走资源页，故不列「打开」）。 */
  const openInputFileMenu = async (file: FileAttachment): Promise<void> => {
    if (!bridge) return;
    const items = localFileMenuItems(file.ref);
    if (items.length === 0) return;
    const action = await bridge.popupMenu({ items });
    if (!action) return;
    await runLocalFileAction(action, file.ref);
  };

  /** 选择 / 拖拽 / 粘贴共用的入口：图片走内联，其余记原路径为附件。 */
  const ingestFiles = (list: File[]): void => {
    const picked = list.filter(
      (file) => file.size > 0 || file.type.startsWith('image/'),
    );
    const imageFiles = picked.filter((file) => file.type.startsWith('image/'));
    const docFiles = picked.filter((file) => !file.type.startsWith('image/'));
    // 一次拖入的多张图合并处理：逐张调用会各自读到过期的 images 长度，突破上限。
    if (imageFiles.length > 0) void addImages(imageFiles);
    if (docFiles.length > 0) {
      // 先按剩余名额截断，避免落盘后又因超限被丢弃。
      const room = Math.max(0, MAX_FILES - files.length);
      if (docFiles.length > room) {
        notifyError(`最多添加 ${MAX_FILES} 个附件`, 'attachment');
      }
      const accepted = docFiles.slice(0, room);
      if (accepted.length > 0) {
        setAttaching(true);
        void Promise.all(accepted.map((file) => attachFile(file))).finally(() =>
          setAttaching(false),
        );
      }
    }
  };

  /**
   * 粘贴不要求焦点在输入框：焦点不在可编辑元素时，剪贴板里的文件 / 图片
   * 直接进入当前会话的待发附件，并把光标送回输入框。
   */
  const ingestRef = useRef(ingestFiles);
  useEffect(() => {
    ingestRef.current = ingestFiles;
  });
  useEffect(() => {
    const onPaste = (event: ClipboardEvent): void => {
      // 输入框有自己的粘贴逻辑；其它可编辑元素（如待答卡）保留原生行为。
      if (isEditableTarget(event.target)) return;
      const data = event.clipboardData;
      if (!data) return;
      const pasted = readClipboardFiles(data);
      if (pasted.length === 0) return;
      event.preventDefault();
      ingestRef.current(pasted);
      textareaRef.current?.focus();
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);

  /**
   * 侧栏「AI 引用」：引用在主进程排成队列（跨渲染进程），这里取走并落进待发附件。
   *
   * 取走即清空，队列不会堆叠；图片带字节走内联视觉输入，其余只记路径
   * （提交时以 `[附件] ref` 注记给 agent）。
   */
  useEffect(() => {
    if (citations.length === 0) return;
    void (async () => {
      const result = await bridge
        ?.cmd<ChatCitation[]>('session.takeCitations')
        .catch(() => null);
      if (!result?.ok) return;
      const taken = result.data ?? [];
      if (taken.length === 0) return;
      // 引用来的图同样过一遍入库前的压缩：尺寸与格式的保证只在一个地方。
      const citedImages: ImageAttachment[] = [];
      for (const item of taken) {
        if (item.type !== 'image' || !item.data) continue;
        const bytes = Uint8Array.from(atob(item.data), (char) =>
          char.charCodeAt(0),
        );
        const attachment = await readImageAttachment(
          new Blob([bytes], { type: item.mimeType ?? 'image/png' }),
        );
        if (attachment) citedImages.push(attachment);
      }
      const citedFiles = taken.flatMap((item): FileAttachment[] =>
        item.type === 'file'
          ? [
              {
                path: item.path,
                ref: item.ref,
                name: item.name,
                ...(item.icon ? { icon: item.icon } : {}),
              },
            ]
          : [],
      );
      const imageRoom = Math.max(0, MAX_IMAGES - images.length);
      if (citedImages.length > imageRoom) {
        notifyError(`最多添加 ${MAX_IMAGES} 张图片`, 'attachment');
      }
      if (imageRoom > 0) {
        setImages((current) =>
          [...current, ...citedImages].slice(0, MAX_IMAGES),
        );
      }
      const fileRoom = Math.max(0, MAX_FILES - files.length);
      if (citedFiles.length > fileRoom) {
        notifyError(`最多添加 ${MAX_FILES} 个附件`, 'attachment');
      }
      if (fileRoom > 0) {
        if (
          citedFiles
            .slice(0, fileRoom)
            .some((file) => file.ref.startsWith('sites://'))
        ) {
          setText(
            (current) =>
              current ||
              '读取所附网页快照，按来源地址和菜单路径进入实时页面，核对并标出变化。只查询，不修改或提交。',
          );
        }
        // 反复引用同一个文件时不叠成多行。
        setFiles((current) => {
          const fresh = citedFiles.filter(
            (file) => !current.some((kept) => kept.ref === file.ref),
          );
          return [...current, ...fresh].slice(0, MAX_FILES);
        });
      }
      textareaRef.current?.focus();
    })();
  }, [citations]);

  /** 选择文件 / 粘贴截图共用的图片入库路径。 */
  const addImages = async (files: File[]): Promise<void> => {
    const picked = files.filter((file) => file.type.startsWith('image/'));
    if (picked.length === 0) return;
    const accepted: ImageAttachment[] = [];
    for (const file of picked) {
      const image = await readImageAttachment(file);
      if (image) accepted.push(image);
    }
    if (accepted.length < picked.length) {
      notifyError(
        `${picked.length - accepted.length} 张图片无法读取（仅支持 PNG/JPEG/WebP/GIF）`,
        'attachment',
      );
    }
    if (accepted.length === 0) return;
    if (images.length + accepted.length > MAX_IMAGES) {
      notifyError(`最多添加 ${MAX_IMAGES} 张图片`, 'attachment');
    }
    // 并发粘贴时只能在更新函数里按当前值裁剪，闭包里的 images 可能已过期。
    setImages((current) => [...current, ...accepted].slice(0, MAX_IMAGES));
  };

  /** 把一条消息交给会话：乐观气泡先行，发送失败时撤掉气泡并提示。 */
  const dispatch = async (
    full: string,
    attachments: ImageAttachment[],
    mode: 'prompt' | 'steer' | 'followUp',
  ): Promise<boolean> => {
    const api = bridge;
    if (!api) return false;
    const queued = streaming || Boolean(agent?.isStreaming);
    pushOptimistic(full, queued, attachments);
    const payload = {
      text: full,
      ...(attachments.length > 0 ? { images: attachments } : {}),
    };
    // 后台未就绪时 bridge.cmd 会直接 reject，按发送失败处理，别让气泡卡住。
    let result: CommandResponse<unknown>;
    try {
      result = queued
        ? await api.cmd(
            mode === 'followUp' ? 'session.followUp' : 'session.steer',
            payload,
          )
        : await api.cmd('session.prompt', {
            ...payload,
            newSession: !activePath,
            activeSkills: selectedSkills,
          });
    } catch (error) {
      result = {
        ok: false,
        error: {
          code: 'failed',
          message: error instanceof Error ? error.message : '消息发送失败',
        },
      };
    }
    if (result.ok) return true;
    clearNewTask();
    notifyError(result.error.message || '消息发送失败', 'agent');
    return false;
  };

  const submit = async (
    mode: 'prompt' | 'steer' | 'followUp' = 'prompt',
  ): Promise<void> => {
    const attachments = images;
    const value = commandTag
      ? `/${commandTag}${text.trim() ? ` ${text.trim()}` : ''}`
      : text.trim();
    // 文档附件以路径注记交给 agent（它用 read 工具读取）。
    const fileNotes = files.map((file) => `[附件] ${file.ref}`).join('\n');
    const full = fileNotes
      ? value
        ? `${value}\n${fileNotes}`
        : fileNotes
      : value;
    const api = bridge;
    if (!api || (!full && attachments.length === 0)) return;
    if (attaching) {
      notifyError('附件还在保存，请稍候', 'attachment');
      return;
    }
    if (value.startsWith('/')) {
      const consumed = await runBuiltinCommand(value, {
        activePath,
        messages,
        newSession: async () => {
          await api.cmd('session.new');
          clearNewTask();
        },
        openModel: () => setMenu('model'),
        openThinking: () => setMenu('thinking'),
      });
      if (consumed) {
        setText('');
        setCommandTag(null);
        // 内置命令（/model 等）不发送消息，保留待发附件。
        return;
      }
    }
    if (!full && attachments.length === 0) return;
    if (loginRequired) return;
    setText('');
    setCommandTag(null);
    setImages([]);
    setFiles([]);
    if (await dispatch(full, attachments, mode)) return;
    // 发送失败：把内容交还输入框，避免消息卡在“发送中”。
    // 用函数式更新，避免覆盖失败前用户新输入的内容。
    setText((current) => current || value);
    setImages((current) => (current.length > 0 ? current : attachments));
    setFiles((current) => (current.length > 0 ? current : files));
  };

  const applyCompletion = (name: string): void => {
    setCommandTag(name);
    setText('');
    setInputScrollTop(0);
    setAcDismissed(true);
    textareaRef.current?.focus();
  };

  const canFillNextStep =
    agent?.configured &&
    !loginRequired &&
    !commandTag &&
    !text.trimStart().startsWith('/');
  const fillNextStep = (prompt: string): void => {
    const previous = nextStepDraft.current;
    const original =
      previous?.path === activePath && previous.filled === text
        ? previous.original
        : text.trimEnd();
    const filled = original ? original + '\n\n' + prompt : prompt;
    nextStepDraft.current = { path: activePath, original, filled };
    flushSync(() => setText(filled));
    const input = textareaRef.current;
    if (!input) return;
    input.focus();
    input.setSelectionRange(filled.length, filled.length);
    input.scrollTop = input.scrollHeight;
  };

  const canSendSuggestion = Boolean(agent?.configured) && !loginRequired;
  /** 建议选项点击即发：只发这条建议，输入框里的草稿与待发附件原样保留。 */
  const sendSuggestion = async (prompt: string): Promise<void> => {
    if (!canSendSuggestion) return;
    // 建议是「下一步」：上一轮还在跑时排队等它结束，不打断。
    // 失败（含运行中点「停止生成」把排队消息丢掉）只撤气泡并提示，内容不进输入框。
    await dispatch(prompt, [], 'followUp');
  };

  /** 待答卡应答：结果写回会话，等着的工具随之返回。 */
  const answerAsk = (
    status: AskStatus,
    answers: AskAnswer['answers'],
  ): void => {
    if (!pendingAsk) return;
    void bridge?.cmd('session.answerAsk', {
      id: pendingAsk.id,
      status,
      answers: JSON.stringify(answers),
    });
  };

  /** 授权卡应答：scope 只影响授权范围，是否执行仍由主进程重试。 */
  const answerPermission = (decision: PermissionDecision | 'deny'): void => {
    if (!pendingPermission) return;
    void bridge
      ?.cmd('session.answerPermission', {
        id: pendingPermission.id,
        decision,
      })
      .then((response) => {
        if (!response.ok) notifyError(response.error.message, 'agent');
      })
      .catch((e: unknown) => notifyError(String(e), 'agent'));
  };

  useEffect(() => {
    if (!running || task?.status === 'stopping') return;
    const stop = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.isComposing ||
        event.defaultPrevented ||
        event.repeat
      )
        return;
      event.preventDefault();
      void bridge?.cmd('session.abort');
    };
    window.addEventListener('keydown', stop);
    return () => window.removeEventListener('keydown', stop);
  }, [running, task?.status]);
  const latestMessage = messages.at(-1);
  const nextStep = useMemo(() => {
    if (
      !activePath ||
      latestMessage?.role !== 'assistant' ||
      !latestMessage.entryId
    )
      return null;
    const finalText = latestMessage.blocks.findLast(
      (block) => block.type === 'text' && block.text.trim(),
    );
    const first =
      finalText?.type === 'text'
        ? splitAssistantReply(finalText.text).steps[0]
        : null;
    return first
      ? {
          path: activePath,
          entryId: latestMessage.entryId,
          prompt: first.prompt,
        }
      : null;
  }, [activePath, latestMessage]);
  const nextStepPreview =
    nextStep &&
    canFillNextStep &&
    !text &&
    !images.length &&
    !files.length &&
    !attaching &&
    !running &&
    !pendingAsk &&
    !pendingPermission &&
    dismissedNextSteps[nextStep.path] !== nextStep.entryId
      ? nextStep
      : null;
  const { progress, savedPages, webSteps, liveSteps } = useMemo(
    () => conversationActivity(messages, running),
    [messages, running],
  );

  const openSavedPage = (ref: string, compare = false): void => {
    const id = window.workStudio?.workspaceId;
    if (!id) return;
    const action = compare ? prepareSnapshotComparison : openSnapshotView;
    void action(id, ref).catch((error: unknown) =>
      notifyError(
        error instanceof Error ? error.message : String(error),
        'snapshots',
      ),
    );
  };

  const toggleSkill = (name: string): void => {
    // 勾选以后台的 active 为准（订阅会回来），这里只发差量后的完整集合。
    const next = selectedSkills.includes(name)
      ? selectedSkills.filter((item) => item !== name)
      : [...selectedSkills, name];
    void bridge?.cmd('skills.setActive', { names: next });
  };

  const [dragging, setDragging] = useState(false);

  // 发起方拥有完整的拖拽序列（pointerdown 命中的视图会持续收到 move/up）：
  // 主进程几何更新仍以 screen 光标为准，这里只负责“按键仍按下”的节流上报与收尾。
  useEffect(() => {
    const api = bridge;
    if (!dragging || !api) return;
    // 发起方拥有拖拽序列（OS 语义：pointerdown 命中的视图持续收到 move/up）；
    // 这里不做按键过滤（不同平台/事件的 buttons 位不可靠），只上报“仍在拖”。
    let frame = 0;
    const onMove = (): void => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        void api.interaction.move();
      });
    };
    const stop = (): void => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      setDragging(false);
      void api.interaction.end();
    };
    // 注意：不要监听 window blur —— 交互开始后捕获层会抢焦点，blur 是正常现象；
    // 真正的“焦点离开整个窗口”由主进程 win.on('blur') 兜底。
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', stop);
    window.addEventListener('mouseup', stop);
    window.addEventListener('pointercancel', stop);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('mouseup', stop);
      window.removeEventListener('pointercancel', stop);
    };
  }, [dragging]);

  const startDrag = (e: React.PointerEvent): void => {
    if (!floating || !bridge || e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest('button, [data-no-drag]')) return;
    e.preventDefault();
    setDragging(true);
    void bridge.interaction.begin({
      type: 'view-move',
      target: 'assistant',
      anchor: { x: e.clientX, y: e.clientY },
    });
  };

  const startResize = (
    e: React.PointerEvent,
    direction: ResizeDirection,
  ): void => {
    if (!floating || !bridge) return;
    e.preventDefault();
    e.stopPropagation();
    setDragging(true);
    void bridge.interaction.begin({
      type: 'view-resize',
      target: 'assistant',
      direction,
      anchor: { x: e.clientX, y: e.clientY },
    });
  };

  const setUi = (patch: { aiFloating?: boolean; aiOpen?: boolean }): void => {
    void bridge?.cmd('ui.set', { patch });
  };

  const currentModel = useMemo(
    () =>
      models.find(
        (m) => m.provider === agent?.provider && m.modelId === agent?.modelId,
      ),
    [models, agent?.provider, agent?.modelId],
  );

  const imageUnsupported =
    images.length > 0 &&
    currentModel?.input !== undefined &&
    !currentModel.input.includes('image');
  const canSend =
    Boolean(agent?.configured) &&
    !loginRequired &&
    !attaching &&
    (text.trim().length > 0 ||
      commandTag !== null ||
      images.length > 0 ||
      files.length > 0);
  const dingSession = useDingTalkSession();
  const daily = useDailyFocus(dingSession);

  return (
    <div
      className={`relative h-screen w-full flex flex-col bg-white border-r border-zinc-200 dark:border-zinc-800 dark:bg-[#1b1e25] text-zinc-900 dark:text-zinc-100 text-[12px] overflow-hidden ${
        floating
          ? 'rounded-xl border border-zinc-300/80 dark:border-zinc-700/80'
          : ''
      }`}
      onDragEnter={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return;
        dragDepth.current += 1;
        setDragActive(true);
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        setDragActive(true);
      }}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragActive(false);
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        dragDepth.current = 0;
        setDragActive(false);
        ingestFiles(Array.from(event.dataTransfer.files));
      }}
    >
      {!floating && <DockResizeHandle />}
      {/* 会话标签栏（单排；浮动态此排即标题栏：把手/空白处拖拽移动） */}
      <div
        className="shrink-0 flex items-stretch border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#1b1e25] select-none"
        style={{ height: TABBAR_HEIGHT, cursor: floating ? 'move' : undefined }}
        onPointerDown={floating ? startDrag : undefined}
      >
        {floating ? (
          <div
            className="flex items-center pl-2 text-zinc-400"
            title="拖动以移动"
          >
            <GripHorizontal size={15} />
          </div>
        ) : (
          <Sparkles
            className="my-auto ml-4 shrink-0 text-[#4f6bed] dark:text-[#a9b7ff]"
            size={17}
            aria-label="AI 助手"
          />
        )}
        <div
          data-no-drag
          className="flex min-w-0 flex-1 items-center gap-1.5 px-2"
        >
          <div
            title={currentTitle}
            className="min-w-0 truncate px-1 text-[13.5px] font-semibold"
            onContextMenu={(e) => {
              if (activePath) {
                e.preventDefault();
                openTabMenu(activePath);
              }
            }}
          >
            <span
              data-testid={activePath ? 'chat-task-select' : 'chat-tab-new'}
              onDoubleClick={() => {
                if (activePath) void renameTab(activePath);
              }}
            >
              {currentTitle}
            </span>
          </div>
          <button
            type="button"
            aria-haspopup="menu"
            title="切换已打开的任务"
            className="flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-zinc-100 dark:hover:bg-zinc-800 focus-visible:ring-2"
            onClick={() => {
              const items: PopupItem[] = openPaths.map((path, index) => ({
                id: String(index),
                label: tabLabel(sessions, path),
                disabled: path === activePath,
              }));
              items.push({
                id: 'new',
                label: '新建任务',
                disabled: !agent?.configured,
              });
              void bridge?.popupMenu({ items }).then((action) => {
                if (!action) return;
                if (action === 'new') {
                  void bridge?.cmd('session.new').then(() => clearNewTask());
                  return;
                }
                const path = openPaths[Number(action)];
                if (path) void bridge?.cmd('session.openTab', { path });
              });
            }}
          >
            <ChevronDown className="shrink-0 text-zinc-500" size={14} />
          </button>
          {running && (
            <span className="size-1.5 shrink-0 rounded-full bg-[#4f6bed] motion-safe:animate-pulse" />
          )}
        </div>
        {activePath && (
          <button
            type="button"
            data-no-drag
            onClick={() => openTabMenu(activePath)}
            aria-label="任务操作"
            className="px-2 text-zinc-500 hover:text-[#405dde]"
          >
            <Ellipsis size={16} />
          </button>
        )}
        {/* 切换停靠与浮动。 */}
        <Tooltip content={floating ? '停靠到中间' : '浮动为独立面板'}>
          <button
            onClick={() => setUi({ aiFloating: !floating })}
            className="shrink-0 px-2.5 flex items-center border-l border-zinc-200 dark:border-zinc-800 text-zinc-500 dark:text-zinc-300 hover:text-[#4F6BED] dark:hover:text-[#4F6BED] hover:bg-zinc-100 dark:hover:bg-[#252829]"
            aria-label={floating ? '停靠到中间' : '浮动为独立面板'}
          >
            {floating ? (
              <PanelLeft className="w-3.5 h-3.5" />
            ) : (
              <PictureInPicture2 className="w-3.5 h-3.5" />
            )}
          </button>
        </Tooltip>
        {/* 新会话（tabs 栏右端常驻） */}
        <Tooltip content={agent?.configured ? '新建会话' : '配置模型后可用'}>
          <button
            onClick={() => {
              void (async () => {
                await bridge?.cmd('session.new');
                // 新任务桶作废（否则再次新建会看到上一次草稿）
                clearNewTask();
              })();
            }}
            disabled={!agent?.configured}
            className="shrink-0 px-2.5 flex items-center border-l border-zinc-200 dark:border-zinc-800 text-zinc-500 dark:text-zinc-300 hover:text-[#4F6BED] dark:hover:text-[#4F6BED] hover:bg-zinc-100 dark:hover:bg-[#252829] disabled:opacity-40"
            aria-label={agent?.configured ? '新建会话' : '配置模型后可用'}
          >
            <MessageCirclePlus className="w-3.5 h-3.5" />
          </button>
        </Tooltip>
      </div>

      {daily && !showEmpty && (
        <DailyFocus
          key={daily.action?.[0] ?? 'today'}
          focus={daily}
          compact
          fill={canFillNextStep ? fillNextStep : undefined}
        />
      )}
      {/* 消息流 */}
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="flex-1 min-h-0 overflow-y-auto px-5 py-5 space-y-4"
      >
        {daily && showEmpty && (
          <DailyFocus
            key={daily.action?.[0] ?? 'today'}
            focus={daily}
            compact={false}
            fill={canFillNextStep ? fillNextStep : undefined}
          />
        )}
        {!daily && showEmpty && !connectionState && agent?.configured && (
          <div className="mx-auto flex max-w-md flex-col items-start gap-3 pt-5 text-[13px]">
            <div className="flex items-center gap-2 font-semibold">
              <Sparkles className="size-6 rounded-md bg-[#4f6bed]/10 p-1 text-[#4f6bed] dark:text-[#a9b7ff]" />
              Titan 助手
            </div>
            <h2 className="text-base font-semibold">今天想先处理什么？</h2>
            {[
              '梳理今天需要我跟进的工作',
              '汇总当前工作区最近修改的文档',
              '根据项目资料整理本周进展和风险',
            ].map((prompt) => (
              <button
                type="button"
                key={prompt}
                className="rounded-lg border border-zinc-200 px-3 py-2 text-left hover:bg-zinc-50 focus-visible:ring-2 dark:border-zinc-700 dark:hover:bg-zinc-800"
                onClick={() => void sendSuggestion(prompt)}
              >
                {prompt}
              </button>
            ))}
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              点击建议会直接发送。
            </p>
          </div>
        )}
        {showEmpty && !connectionState && !agent?.configured && (
          <div className="h-full flex items-center justify-center text-zinc-400 dark:text-zinc-600">
            ⚠ 未配置模型（请在模型设置中配置）
          </div>
        )}
        {messages.map((message, i) => (
          <MessageRow
            key={i}
            message={message}
            webSteps={webSteps.get(i)}
            showActivity={showActivity}
            savedPages={savedPages.get(i)}
            onOpenSavedPage={openSavedPage}
            showNextSteps={Boolean(message.entryId) || !streaming}
            onSelectNextStep={canSendSuggestion ? sendSuggestion : undefined}
            onFork={(entryId) => {
              if (
                window.confirm('从这条消息创建分支？当前会话会切换为分支会话。')
              ) {
                void bridge?.cmd('session.fork', {
                  entryId,
                  path: activePath,
                });
              }
            }}
          />
        ))}
        {running && (
          <WebSteps
            steps={currentWebSteps(task?.tools, liveSteps)}
            live
            waiting={pendingPermission?.toolCallId}
          />
        )}
        {pendingAsk && <ChoiceCard pending={pendingAsk} onSubmit={answerAsk} />}
        {running && !pendingAsk && !pendingPermission && (
          <div
            role="status"
            data-testid="assistant-progress"
            className="flex items-center gap-2 text-[12px] text-zinc-500 dark:text-zinc-400"
          >
            <span
              className="size-1.5 shrink-0 rounded-full bg-[#4F6BED]"
              aria-hidden
            />
            {task?.status === 'stopping'
              ? '正在停止…'
              : progress === '正在处理…' && workingMessage
                ? workingMessage
                : progress}
          </div>
        )}
      </div>

      {connectionState && (
        <div
          role="status"
          data-testid="simbalink-connection"
          className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-zinc-200 px-4 py-2 text-[12px] text-zinc-700 dark:border-zinc-800 dark:text-zinc-300"
        >
          <span>
            {
              {
                authorizing: '等待钉钉扫码',
                'loading-models': '正在加载模型…',
                'model-error': '暂时无法加载 Simbalink 模型',
                expired: 'Simbalink 登录已失效',
              }[connectionState]
            }
          </span>
          {connectionState !== 'loading-models' && (
            <button
              type="button"
              className="rounded px-1 text-[#3D56E0] hover:underline dark:text-[#8ea2f5]"
              onClick={() =>
                void runSimbalinkAction(
                  connectionState === 'model-error'
                    ? 'refreshModels'
                    : 'openLogin',
                )
              }
            >
              {connectionState === 'expired'
                ? '重新登录'
                : connectionState === 'authorizing'
                  ? '返回扫码页'
                  : '重试加载模型'}
            </button>
          )}
        </div>
      )}

      {task && ['failed', 'stopped', 'unconfirmed'].includes(task.status) && (
        <div className="shrink-0 px-3 pt-1 flex items-center gap-2 text-[10.5px] text-zinc-500 dark:text-zinc-400">
          <span className="min-w-0 flex-1 truncate">
            {task.stage}
            {task.error ? `：${task.error}` : ''}
          </span>
          {(task.status === 'failed' || task.status === 'stopped') && (
            <button
              onClick={() => {
                const confirmed =
                  !task.mayHaveSideEffects ||
                  window.confirm('本轮可能已有文件操作，确认重新执行？');
                if (confirmed)
                  void bridge?.cmd('session.retry', {
                    confirmed: task.mayHaveSideEffects,
                  });
              }}
              className="shrink-0 rounded border border-zinc-300 px-2 py-0.5 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-[#2a2d2e]"
            >
              重试
            </button>
          )}
        </div>
      )}
      {(Object.values(extensionStatus).some(Boolean) ||
        Object.values(extensionWidgets).some((lines) => lines?.length)) && (
        <div className="shrink-0 px-3 pt-1 text-[10.5px] text-zinc-400 dark:text-zinc-500 space-y-0.5">
          {Object.entries(extensionStatus).map(([key, value]) =>
            value ? <div key={key}>{value}</div> : null,
          )}
          {Object.entries(extensionWidgets).map(([key, lines]) =>
            lines?.length ? (
              <div key={key} className="font-mono whitespace-pre-wrap">
                {lines.join('\n')}
              </div>
            ) : null,
          )}
        </div>
      )}

      {/* 用量状态行：会话累计 token + 当前上下文占用（与消息流同源） */}
      {(activeTokens || contextUsage) && (
        <div className="shrink-0 px-3 pt-1 flex justify-end text-[10.5px] text-zinc-400 dark:text-zinc-500">
          <span
            className="tabular-nums cursor-default"
            title={[
              activeTokens
                ? `输入 ${activeTokens.input.toLocaleString()} · 输出 ${activeTokens.output.toLocaleString()} tokens`
                : '',
              contextUsage ? contextStatusTitle(contextUsage) : '',
            ]
              .filter(Boolean)
              .join('\n')}
          >
            {activeTokens && (
              <>
                ↑{formatTokens(activeTokens.input)} · ↓
                {formatTokens(activeTokens.output)}
              </>
            )}
            {activeTokens && contextUsage ? ' · ' : null}
            {contextUsage && (
              <span
                data-testid="context-usage"
                className={
                  (contextUsage.percent ?? 0) >= CONTEXT_WARN_PERCENT
                    ? 'text-amber-500 dark:text-amber-400'
                    : undefined
                }
              >
                {contextStatusText(contextUsage)}
              </span>
            )}
          </span>
        </div>
      )}

      {/* 授权卡：在命令执行前固定在输入区上方，可滚动区域之外 */}
      {pendingPermission && (
        <div className="shrink-0 max-h-[46vh] overflow-auto px-4 pb-2">
          <PermissionCard
            pending={pendingPermission}
            onSubmit={answerPermission}
          />
        </div>
      )}

      <AssessmentRequest
        key={dingSession}
        available={
          !!dingSession && skills.some((skill) => skill.name === 'ledger-today')
        }
        busy={
          streaming ||
          Boolean(agent?.isStreaming) ||
          !agent?.configured ||
          loginRequired
        }
        skills={selectedSkills}
      />
      {/* 输入区：单卡片（textarea + 工具栏） */}
      <div
        className={`shrink-0 px-4 pb-4 pt-1 flex flex-col ${
          inputExpanded ? 'h-1/2 min-h-[180px]' : ''
        }`}
      >
        <div className="border border-[#c6cfee] dark:border-zinc-700 rounded-[14px] bg-white dark:bg-[#232627] shadow-sm focus-within:border-[#4f6bed] dark:focus-within:border-zinc-500 flex flex-col flex-1 min-h-0">
          <input
            ref={fileInputRef}
            type="file"
            accept={ATTACH_ACCEPT}
            multiple
            className="hidden"
            onChange={(event) => {
              const picked = Array.from(event.target.files ?? []);
              event.target.value = '';
              ingestFiles(picked);
            }}
          />
          {(images.length > 0 || files.length > 0) && (
            <div className="flex flex-wrap gap-1.5 px-2 pt-1.5">
              {images.map((image, index) => (
                <div
                  key={`${index}-${image.mimeType}`}
                  className="group relative"
                >
                  <img
                    src={`data:${image.mimeType};base64,${image.data}`}
                    alt={`附件 ${index + 1}`}
                    className="h-14 w-14 rounded border border-zinc-200 object-cover dark:border-zinc-700"
                  />
                  <Tooltip content="移除图片">
                    <button
                      onClick={() =>
                        setImages((current) =>
                          current.filter((_, i) => i !== index),
                        )
                      }
                      className="absolute -right-1.5 -top-1.5 rounded-full bg-zinc-600 p-0.5 text-white opacity-80 transition-opacity hover:opacity-100"
                      aria-label="移除图片"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </Tooltip>
                </div>
              ))}
              {files.map((file) => (
                <div
                  key={file.path}
                  data-file-name={file.name}
                  data-file-ref={file.ref}
                  className="group flex min-w-0 max-w-full items-center gap-1.5 rounded-md bg-[#4f6bed]/10 px-2 py-1 text-[12px] text-[#405dde] dark:text-[#b5c4ff]"
                  onContextMenu={(event) => {
                    event.preventDefault();
                    void openInputFileMenu(file);
                  }}
                >
                  <Tooltip content={readableFileLabel(file.ref)}>
                    <span className="flex min-w-0 cursor-default items-center gap-1.5">
                      {file.icon ? (
                        <img
                          src={file.icon}
                          alt=""
                          width={16}
                          height={16}
                          className="size-4 shrink-0 object-contain"
                        />
                      ) : (
                        <FileText className="size-4 shrink-0" aria-hidden />
                      )}
                      <span className="truncate">{file.name}</span>
                    </span>
                  </Tooltip>
                  <Tooltip content="移除附件">
                    <button
                      onClick={() => removeFile(file)}
                      className="rounded p-1 hover:bg-[#4f6bed]/15 focus-visible:ring-2"
                      aria-label={'移除附件 ' + file.name}
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </Tooltip>
                </div>
              ))}
            </div>
          )}
          {attaching && (
            <div className="px-2 pt-1 text-[10px] text-zinc-400">
              正在保存附件…
            </div>
          )}
          {imageUnsupported && (
            <div className="px-2 pt-1 text-[10px] text-amber-500 dark:text-amber-400">
              当前模型未声明图片输入，可能无法理解图片；请在「设置 →
              模型」中启用 image
            </div>
          )}
          <div className="relative flex items-stretch px-2 pt-1.5 flex-1 min-h-0">
            {acItems.length > 0 && (
              <div className="absolute left-1 right-1 bottom-full z-50 mb-1 max-h-56 overflow-y-auto rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-[#1E2021] shadow-xl">
                {acItems.map((command, index) => (
                  <Tooltip
                    key={command.name}
                    content={`填入命令 /${command.name}`}
                  >
                    <button
                      onMouseDown={(event) => {
                        event.preventDefault();
                      }}
                      onClick={() => applyCompletion(command.name)}
                      className={`w-full text-left px-2.5 py-1.5 text-[12px] flex items-center gap-2 ${
                        index === acIdx
                          ? 'bg-zinc-100 dark:bg-[#2a2d2e]'
                          : 'hover:bg-zinc-100 dark:hover:bg-[#2a2d2e]'
                      }`}
                    >
                      <span className="font-mono text-[#4F6BED]">
                        /{command.name}
                      </span>
                      <span className="truncate text-[10.5px] text-zinc-400 dark:text-zinc-500">
                        {command.description}
                      </span>
                    </button>
                  </Tooltip>
                ))}
              </div>
            )}
            <div className="relative flex-1 min-w-0 min-h-0 overflow-hidden">
              {commandTag && (
                <div
                  ref={tagRef}
                  style={{
                    height: '18.75px',
                    lineHeight: '18.75px',
                    transform: `translateY(${-inputScrollTop}px)`,
                  }}
                  className="absolute left-0 top-0 z-10 flex items-center gap-0.5 rounded-md bg-[#4F6BED]/10 text-[#4F6BED] dark:text-[#8ea2f5] px-1 py-0 text-[10.5px] font-mono"
                >
                  <Terminal className="w-3 h-3" />
                  <span>/{commandTag}</span>
                  <Tooltip content="移除命令">
                    <button
                      onClick={() => setCommandTag(null)}
                      className="ml-0.5 rounded-sm hover:bg-[#4F6BED]/15"
                      aria-label="移除命令"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </Tooltip>
                </div>
              )}
              {nextStepPreview && (
                <div
                  id="assistant-next-step-preview"
                  data-testid="assistant-next-step-preview"
                  className="pointer-events-none absolute inset-x-0 top-0 flex items-start gap-2 pr-5 text-[12.5px] leading-normal text-zinc-500 dark:text-zinc-400"
                >
                  <span className="min-w-0 flex-1 line-clamp-3 break-words">
                    {nextStepPreview.prompt}
                  </span>
                  <kbd className="mt-px shrink-0 rounded border border-zinc-300 px-1 font-sans text-[10px] dark:border-zinc-600">
                    Tab 填入
                  </kbd>
                </div>
              )}
              <textarea
                ref={textareaRef}
                aria-label="助手输入框"
                aria-describedby={
                  nextStepPreview ? 'assistant-next-step-preview' : undefined
                }
                className={`w-full min-w-0 flex-1 resize-none bg-transparent text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 dark:placeholder:text-zinc-600 focus:outline-none text-[13.5px] leading-normal overflow-y-auto pr-5 ${
                  inputExpanded ? 'h-full' : ''
                }`}
                rows={inputExpanded ? undefined : 3}
                placeholder={
                  loginRequired
                    ? '登录后可继续发送'
                    : !agent?.configured
                      ? '未配置模型'
                      : commandTag
                        ? '输入参数…'
                        : nextStepPreview
                          ? undefined
                          : activePath
                            ? '补充要求，或引用文档…'
                            : '描述任务，或 / 命令'
                }
                value={text}
                disabled={!agent?.configured}
                style={{
                  textIndent: commandTag ? `${tagWidth + 6}px` : undefined,
                }}
                onScroll={(event) =>
                  setInputScrollTop(event.currentTarget.scrollTop)
                }
                onPaste={(event) => {
                  const data = event.clipboardData;
                  if (!data) return;
                  const pasted = readClipboardFiles(data);
                  if (pasted.length > 0) {
                    // 非图片文件（Finder 复制的 docx / xlsx / md 等）直接作为附件落盘。
                    if (
                      pasted.some((file) => !file.type.startsWith('image/'))
                    ) {
                      event.preventDefault();
                      ingestFiles(pasted);
                      return;
                    }
                    // Excel / 网页复制会同时带文本与位图：保留文本，避免粘贴丢内容。
                    const plain = data.getData('text/plain');
                    if (plain && plain.trim()) return;
                    event.preventDefault();
                    void addImages(pasted);
                    return;
                  }
                  // 纯文本：长文本转为附件，短文本保持原生粘贴（选区替换与 / 命令参数也保持原样）。
                  const plain = data.getData('text/plain');
                  if (!plain) return;
                  const element = event.currentTarget;
                  const replacing =
                    element.selectionStart !== element.selectionEnd;
                  if (commandTag || replacing) return;
                  const decision = decidePasteFile(plain);
                  if (!decision.fileize || !decision.name) return;
                  event.preventDefault();
                  void attachText(plain, decision.name);
                }}
                onChange={(e) => {
                  const next = e.target.value;
                  const match = /^\/(\S+)\s+([\s\S]*)$/.exec(next);
                  if (match) {
                    setCommandTag(match[1]!);
                    setText(match[2] ?? '');
                    setInputScrollTop(0);
                    setAcDismissed(true);
                    return;
                  }
                  setText(next);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Backspace' && commandTag && !text) {
                    e.preventDefault();
                    setCommandTag(null);
                    return;
                  }
                  if (acItems.length > 0) {
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      setAcIdx((index) =>
                        Math.min(index + 1, acItems.length - 1),
                      );
                      return;
                    }
                    if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      setAcIdx((index) => Math.max(index - 1, 0));
                      return;
                    }
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      setAcDismissed(true);
                      return;
                    }
                    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                      e.preventDefault();
                      const command = acItems[acIdx];
                      if (!command) return;
                      if (
                        e.key === 'Enter' &&
                        '/' + command.name === text.trim()
                      ) {
                        setText('');
                        void submit('prompt');
                        return;
                      }
                      applyCompletion(command.name);
                      return;
                    }
                  }
                  if (
                    nextStepPreview &&
                    !e.nativeEvent.isComposing &&
                    !e.metaKey &&
                    !e.ctrlKey &&
                    !e.altKey &&
                    !e.shiftKey &&
                    (e.key === 'Tab' || e.key === 'Escape')
                  ) {
                    e.preventDefault();
                    setDismissedNextSteps((previous) => ({
                      ...previous,
                      [nextStepPreview.path]: nextStepPreview.entryId,
                    }));
                    if (e.key === 'Tab') fillNextStep(nextStepPreview.prompt);
                    return;
                  }
                  if (
                    e.key === 'Enter' &&
                    (e.metaKey || e.ctrlKey) &&
                    e.shiftKey &&
                    !e.nativeEvent.isComposing
                  ) {
                    e.preventDefault();
                    void submit('followUp');
                    return;
                  }
                  if (
                    e.key === 'Enter' &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing
                  ) {
                    e.preventDefault();
                    void submit(
                      streaming || agent?.isStreaming ? 'steer' : 'prompt',
                    );
                  }
                }}
              />
            </div>
            <Tooltip content={inputExpanded ? '收起输入框' : '展开输入框'}>
              <button
                onClick={() => setInputExpanded((value) => !value)}
                className="absolute right-1.5 top-1 p-1 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-[#2a2d2e] rounded transition-colors"
                aria-label={inputExpanded ? '收起输入框' : '展开输入框'}
              >
                {inputExpanded ? (
                  <Minimize2 className="w-3 h-3" />
                ) : (
                  <Maximize2 className="w-3 h-3" />
                )}
              </button>
            </Tooltip>
          </div>

          {/* 工具栏：思考档位（左）· 队列状态 · 模型 + 发送/停止（右） */}
          <div className="flex items-center gap-1 max-[340px]:gap-0 px-2 pb-1.5 pt-1.5 border-t border-zinc-100 dark:border-zinc-800 text-[11px] text-zinc-500 dark:text-zinc-400 shrink-0">
            <Tooltip content="命令（/）">
              <button
                onClick={() => {
                  setCommandTag(null);
                  setText('/');
                  textareaRef.current?.focus();
                }}
                className="p-1 rounded text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-200/70 dark:hover:bg-[#2a2d2e]"
                aria-label="命令（/）"
              >
                <Terminal className="w-3 h-3" />
              </button>
            </Tooltip>

            <Tooltip content="添加附件（图片直接给模型看；文档保存到工作区交给助手读取）">
              <button
                onClick={() => fileInputRef.current?.click()}
                disabled={!agent?.configured}
                className="p-1 rounded text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-200/70 dark:hover:bg-[#2a2d2e] disabled:opacity-40"
                aria-label="添加附件"
              >
                <Paperclip className="w-3 h-3" />
              </button>
            </Tooltip>

            {/* 技能选择 */}
            <div className="relative">
              <Tooltip content="技能">
                <button
                  className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] text-zinc-500 dark:text-zinc-400 hover:bg-zinc-200/70 dark:hover:bg-[#2a2d2e]"
                  onClick={() => setMenu(menu === 'skills' ? null : 'skills')}
                >
                  <BookOpen className="w-3 h-3" />
                  <span className="hidden whitespace-nowrap min-[380px]:inline">
                    {selectedSkills.length || '技能'}
                  </span>
                </button>
              </Tooltip>
              {menu === 'skills' && (
                <>
                  <div
                    className="fixed inset-0 z-40"
                    onClick={() => setMenu(null)}
                  />
                  <div className="absolute bottom-7 left-0 z-50 w-60 max-h-64 overflow-y-auto rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-[#1E2021] shadow-xl">
                    {skills.length === 0 ? (
                      <div className="px-2.5 py-2 text-[11px] text-zinc-400">
                        暂无技能
                      </div>
                    ) : (
                      skills.map((skill) => {
                        const active = selectedSkills.includes(skill.name);
                        return (
                          <Tooltip
                            key={skill.name}
                            content={`${active ? '停用' : '启用'}技能 ${skill.name}`}
                          >
                            <button
                              className="w-full text-left px-2.5 py-1.5 text-[12px] hover:bg-zinc-100 dark:hover:bg-[#2a2d2e] flex items-start gap-1.5"
                              onClick={() => toggleSkill(skill.name)}
                            >
                              <Check
                                className={`w-3 h-3 mt-0.5 shrink-0 ${
                                  active ? 'text-[#4F6BED]' : 'text-transparent'
                                }`}
                              />
                              <span className="min-w-0">
                                <span className="block truncate">
                                  {skill.name}
                                </span>
                                <span className="block text-[10px] text-zinc-400 truncate">
                                  {skill.description}
                                </span>
                              </span>
                            </button>
                          </Tooltip>
                        );
                      })
                    )}
                  </div>
                </>
              )}
            </div>

            {/* 思考档位 */}
            <div className="relative">
              <Tooltip content="思考档位">
                <button
                  className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] text-zinc-500 dark:text-zinc-400 hover:bg-zinc-200/70 dark:hover:bg-[#2a2d2e]"
                  onClick={() =>
                    setMenu(menu === 'thinking' ? null : 'thinking')
                  }
                >
                  <Brain className="w-3 h-3" />
                  <span>{agent?.thinkingLevel ?? 'off'}</span>
                  <ChevronDown className="w-3 h-3" />
                </button>
              </Tooltip>
              {menu === 'thinking' && (
                <>
                  <div
                    className="fixed inset-0 z-40"
                    onClick={() => setMenu(null)}
                  />
                  <div className="absolute bottom-7 left-0 z-50 w-40 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-[#1E2021] shadow-xl">
                    {(thinkingLevels.length > 0
                      ? thinkingLevels
                      : ([agent?.thinkingLevel ?? 'off'] as ThinkingLevel[])
                    ).map((level) => (
                      <Tooltip key={level} content={`切换思考档位为 ${level}`}>
                        <button
                          className={`w-full text-left px-2.5 py-1.5 text-[12px] hover:bg-zinc-100 dark:hover:bg-[#2a2d2e] ${
                            level === agent?.thinkingLevel
                              ? 'text-[#4F6BED] font-medium'
                              : ''
                          }`}
                          onClick={() => {
                            setMenu(null);
                            void bridge?.cmd('agent.setThinking', { level });
                          }}
                        >
                          {level}
                        </button>
                      </Tooltip>
                    ))}
                  </div>
                </>
              )}
            </div>

            <span className="text-[10.5px] text-zinc-400 dark:text-zinc-500 truncate">
              {agent?.isCompacting
                ? '压缩中…'
                : agent?.pendingMessageCount
                  ? `队列 ${agent.pendingMessageCount}`
                  : ''}
            </span>
            <span className="flex-1" />

            {/* 模型切换（视图内浮层，向上展开且不越界） */}
            <div className="relative min-w-0 max-w-32">
              <Tooltip content="切换模型">
                <button
                  className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] text-zinc-500 dark:text-zinc-400 hover:bg-zinc-200/70 dark:hover:bg-[#2a2d2e] max-w-full"
                  onClick={() => setMenu(menu === 'model' ? null : 'model')}
                >
                  <span className="truncate">
                    {currentModel?.label ??
                      (agent?.configured ? agent?.modelId : '未配置')}
                  </span>
                  <ChevronDown className="w-3 h-3 shrink-0" />
                </button>
              </Tooltip>
              {menu === 'model' && (
                <>
                  <div
                    className="fixed inset-0 z-40"
                    onClick={() => setMenu(null)}
                  />
                  <div className="absolute bottom-7 right-0 z-50 w-60 max-h-64 overflow-y-auto rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-[#1E2021] shadow-xl">
                    {models.length === 0 && (
                      <div className="px-2.5 py-2 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                        还没有可用模型
                        <br />
                        在「设置 → 模型」中添加或登录
                      </div>
                    )}
                    {models.map((m) => (
                      <Tooltip
                        key={`${m.provider}/${m.modelId}`}
                        content={`切换到 ${m.label}（${m.provider}）`}
                      >
                        <button
                          className={`w-full text-left px-2.5 py-1.5 text-[12px] hover:bg-zinc-100 dark:hover:bg-[#2a2d2e] ${
                            m.provider === agent?.provider &&
                            m.modelId === agent?.modelId
                              ? 'text-[#4F6BED] font-medium'
                              : ''
                          }`}
                          onClick={() => {
                            setMenu(null);
                            // 切换是主进程写盘，失败必须回给用户（如模型已被供应商下线）。
                            void bridge
                              ?.cmd('agent.setModel', {
                                provider: m.provider,
                                modelId: m.modelId,
                              })
                              .then((response) => {
                                if (response.ok) return;
                                notifyError(response.error.message, 'model');
                              });
                          }}
                        >
                          {m.label}
                          <span className="ml-1 text-[10px] text-zinc-400">
                            {m.provider}
                          </span>
                        </button>
                      </Tooltip>
                    ))}
                  </div>
                </>
              )}
            </div>

            {/* 发送 / 停止（图标键，与 Pi-Work 一致） */}
            {streaming || agent?.isStreaming ? (
              <Tooltip content="停止生成（Esc）">
                <button
                  className="grid size-7 place-items-center rounded-lg bg-[#4965e9] text-white hover:bg-[#3351de]"
                  onClick={() => void bridge?.cmd('session.abort')}
                  aria-label="停止生成（Esc）"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                </button>
              </Tooltip>
            ) : (
              <Tooltip content="发送（Enter）">
                <button
                  className="grid size-7 shrink-0 place-items-center rounded-lg bg-[#4965e9] text-white hover:bg-[#3351de] disabled:opacity-50 transition-colors focus-visible:ring-2"
                  disabled={!canSend || !bridge}
                  onClick={() => {
                    textareaRef.current?.focus();
                    void submit('prompt');
                  }}
                  aria-label="发送（Enter）"
                >
                  <ArrowUp className="size-4" aria-hidden />
                </button>
              </Tooltip>
            )}
          </div>
        </div>
      </div>

      {dragActive && (
        <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-white/70 backdrop-blur-[1px] dark:bg-[#202124]/75">
          <div className="rounded-lg border-2 border-dashed border-[#4F6BED] px-4 py-3 text-[12px] text-[#4F6BED] dark:text-[#8ea2f5]">
            松开以添加附件（图片直接给模型看，文档保存到工作区）
          </div>
        </div>
      )}

      {floating && <ResizeHandles onStart={startResize} />}
    </div>
  );
}

/** 浮动面板八向缩放把手：四边 8px 带 + 四角 16px（右下角常显抓手，便于发现）。 */
function Root() {
  return (
    <>
      <Assistant />
      <ToastHost />
    </>
  );
}

startRendererProfile('assistant');
const onRender = createReactProfilerCallback('assistant');
const tree = <Root />;
createRoot(document.getElementById('root')!).render(
  onRender ? (
    <Profiler id="assistant" onRender={onRender}>
      {tree}
    </Profiler>
  ) : (
    tree
  ),
);
