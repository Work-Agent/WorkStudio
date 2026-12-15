/**
 * 助手视图的 next 投影：workspace / agent / sessions / shell / messages。
 *
 * 只依赖 window.workStudio 与 domain/resources；不再使用旧路径兼容层。
 */
import { useEffect, useMemo, useState } from 'react';
import { effectiveTheme } from '../../shared/domains/appearance.ts';
import { useWindowWorkspaceId } from '../../shared/domains/workspaces.ts';
import type { WorkspaceMeta } from '../../../shared/app.ts';
import type {
  AgentSnapshot,
  ChatCitation,
  ImageAttachment,
  ModelOption,
  ParsedBlock,
  ParsedMessage,
  PendingAsk,
  PendingPermission,
  SessionMeta,
} from '../../../shared/types.ts';
import type { DomainUpdate } from '@work-studio/sdk';
import type { SessionTask } from '../../../shared/session-task.ts';

interface SessionToolState {
  id: string;
  name: string;
  args: unknown;
  result: string;
  isError: boolean;
  done: boolean;
}

interface SessionStreamState {
  streaming: boolean;
  text: string;
  thinking: string;
  tools: SessionToolState[];
}

export interface AssistantShell {
  ui: {
    theme: 'light' | 'dark';
    aiFloating: boolean;
    inputExpanded: boolean;
    activePath: string | null;
    openPaths: string[];
    selectedSkills: string[];
  };
}

interface SessionsActive {
  sessionId: string | null;
}

/** 单个会话的投影：消息与流式状态各自增量推送。 */
interface SessionProjection {
  sessionId?: string;
  messages?: ParsedMessage[];
  stream?: SessionStreamState;
}

const idleStream = (): SessionStreamState => ({
  streaming: false,
  text: '',
  thinking: '',
  tools: [],
});

function useResource<T>(
  domain: string,
  resource: string | null,
  initial: T,
): T {
  const [value, setValue] = useState<T>(initial);
  useEffect(() => {
    const bridge =
      typeof window !== 'undefined' ? window.workStudio : undefined;
    if (!bridge || !resource) return;
    let alive = true;
    const apply = (current: T, data: unknown): T => {
      if (data === null || data === undefined) return current;
      if (Array.isArray(data)) return data as T;
      if (
        typeof data === 'object' &&
        typeof current === 'object' &&
        current !== null
      ) {
        return { ...current, ...(data as Record<string, unknown>) } as T;
      }
      return data as T;
    };
    const off = bridge.onUpdate((update: DomainUpdate) => {
      if (update.domain !== domain || update.resource !== resource) return;
      if (update.type === 'snapshot' || update.type === 'patch') {
        setValue((current) => apply(current, update.data));
      }
    });
    // 资源按需创建：页面可能比它先就绪。订阅拿不到快照时短暂重试，
    // 否则面板会永远停在初始的空状态（例如「未配置模型」）。
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bind = (attempt: number): void => {
      void bridge.subscribe(domain, resource).then((data) => {
        if (!alive) return;
        if (data === null || data === undefined) {
          if (attempt < 40) timer = setTimeout(() => bind(attempt + 1), 150);
          return;
        }
        setValue((current) => apply(current, data));
      });
    };
    bind(0);
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      off();
      bridge.unsubscribe(domain, resource);
    };
  }, [domain, resource]);
  return value;
}

export function useAppAvailable(): boolean {
  return typeof window !== 'undefined' && Boolean(window.workStudio);
}

/** 会话展示思考过程与工具调用（均折叠）：全局偏好，默认关闭。 */
export function useShowActivity(): boolean {
  const preferences = useResource<{ showActivity?: boolean }>(
    'settings',
    'preferences',
    { showActivity: false },
  );
  return preferences.showActivity === true;
}

interface SessionsAggregate {
  current?: AgentSnapshot | null;
  task?: SessionTask | null;
  items?: SessionMeta[];
  opened?: string[];
  commands?: Array<{ name: string; description?: string; source?: string }>;
  thinking?: { level?: string | null; levels?: string[] };
  active?: SessionsActive;
  /** 待答卡：Agent 正在等人作答时为非空。 */
  pendingAsk?: PendingAsk | null;
  /** 侧栏「AI 引用」队列：非空就取走，落进待发附件。 */
  citations?: ChatCitation[];
  /** 待确认授权卡：只有助手页可应答。 */
  pendingPermission?: PendingPermission | null;
}

function useSessions(): SessionsAggregate {
  const workspaceId = useWindowWorkspaceId();
  return useResource<SessionsAggregate>(
    'agent',
    workspaceId ? `${workspaceId}/sessions` : null,
    {},
  );
}

function useWorkspace(): WorkspaceMeta | null {
  const workspaceId = useWindowWorkspaceId();
  const registry = useResource<{ workspaces?: WorkspaceMeta[] }>(
    'workspace',
    'registry',
    {},
  );
  return (
    registry.workspaces?.find((workspace) => workspace.id === workspaceId) ??
    null
  );
}

/** 单会话投影：地址按会话文件（URL 编码）寻址，token 级只收 stream 增量。 */
function useSessionProjection(sessionId: string | null): SessionProjection {
  const workspaceId = useWindowWorkspaceId();
  return useResource<SessionProjection>(
    'agent',
    workspaceId && sessionId ? `${workspaceId}/session/${sessionId}` : null,
    {},
  );
}

export function useAppAgent(): AgentSnapshot | null {
  return useSessions().current ?? null;
}

export function useAppTask(): SessionTask | null {
  return useSessions().task ?? null;
}

/** 待答的 Ask Card（一次一卡：同一窗口最多一张）。 */
export function useAppPendingAsk(): PendingAsk | null {
  return useSessions().pendingAsk ?? null;
}

/** 待取引用：由助手取走后清空（侧栏「AI 引用」的去向）。 */
export function useAppCitations(): ChatCitation[] {
  return useSessions().citations ?? [];
}

/** 待确认的命令授权卡（同一工作区最多一张）。 */
export function useAppPendingPermission(): PendingPermission | null {
  return useSessions().pendingPermission ?? null;
}

export function useAppModels(): ModelOption[] | null {
  // 只列可用模型：未登录供应商的目录模型不参与选择。
  const models = useResource<ModelOption[]>('agent', 'availableModels', []);
  return useAppAvailable() ? models : null;
}

/**
 * 技能目录与勾选状态。
 *
 * 勾选以后台的 `active` 为唯一真相：模型在 bash 里激活技能、或另一个窗口
 * 改了选择，这里的勾选都会跟着变；界面不再自己存一份（存过就会错位）。
 */
export function useAppSkills(): {
  catalog: Array<{ name: string; description: string; builtin?: boolean }>;
  active: string[];
} {
  const state = useResource<{
    catalog?: Array<{ name: string; description: string; builtin?: boolean }>;
    active?: string[];
  }>('agent', 'skills', {});
  return { catalog: state.catalog ?? [], active: state.active ?? [] };
}

export function useAppSessions(): SessionMeta[] | null {
  const sessions = useSessions().items ?? [];
  return useAppAvailable() ? sessions : null;
}

export function useAppShell(): AssistantShell | null {
  const workspace = useWorkspace();
  const agent = useAppAgent();
  const sessions = useSessions();
  const opened = sessions.opened ?? [];
  const themeState = useResource<{ theme: 'light' | 'dark' }>(
    'shell',
    'appearance',
    { theme: effectiveTheme() },
  );
  const layout = useResource<{
    scene?: { aiFloating?: boolean };
  } | null>('shell', workspace?.id ? `${workspace.id}/layout` : null, null);
  const scene = layout?.scene ?? null;

  if (!useAppAvailable()) return null;
  const activePath = agent?.sessionFile ?? null;
  const openPaths = [
    ...new Set([...opened, ...(activePath ? [activePath] : [])]),
  ];
  return {
    ui: {
      theme: themeState.theme,
      aiFloating: scene?.aiFloating ?? false,
      inputExpanded: false,
      activePath,
      openPaths,
      selectedSkills: [],
    },
  };
}

function toolResult(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function fromStream(stream: SessionStreamState | null): ParsedMessage | null {
  if (!stream) return null;
  const blocks: ParsedBlock[] = [];
  if (stream.thinking) blocks.push({ type: 'thinking', text: stream.thinking });
  if (stream.text) blocks.push({ type: 'text', text: stream.text });
  for (const tool of stream.tools) {
    blocks.push({
      type: 'tool',
      toolCallId: tool.id,
      toolName: tool.name,
      status: tool.done ? (tool.isError ? 'error' : 'done') : 'running',
      args: tool.args,
      result: tool.done ? toolResult(tool.result) : '',
    });
  }
  return blocks.length ? { role: 'assistant', blocks } : null;
}

function textOf(message: ParsedMessage): string {
  return message.blocks
    .map((block) =>
      block.type === 'text' || block.type === 'thinking' ? block.text : '',
    )
    .join('');
}

function userTextOf(message: ParsedMessage | undefined): string {
  if (!message || message.role !== 'user') return '';
  return message.blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
}

function userImageCountOf(message: ParsedMessage): number {
  return message.blocks.filter((block) => block.type === 'image').length;
}

interface PendingUser {
  text: string;
  images: ImageAttachment[];
  queued: boolean;
  base: number;
  sessionId: string | null;
}

export function useAppMessages(activePath: string | null): {
  messages: ParsedMessage[];
  streaming: boolean;
  optimistic: string | undefined;
  pushOptimistic: (
    text: string,
    queued?: boolean,
    images?: ImageAttachment[],
  ) => void;
  clearNewTask: () => void;
} | null {
  const available = useAppAvailable();
  const sessions = useSessions();
  const sessionId = activePath ? encodeURIComponent(activePath) : null;
  const sessionKey = sessions.active?.sessionId ?? null;
  const projection = useSessionProjection(sessionKey);
  const [pending, setPending] = useState<PendingUser | undefined>(undefined);
  // 集合投影与单会话投影都到位才算切到该会话：切页时不会闪现上一条会话。
  const matches = sessionKey !== null && projection.sessionId === sessionKey;
  const history = matches ? (projection.messages ?? []) : [];
  const stream = matches ? (projection.stream ?? idleStream()) : null;

  const matchesSession = (value: PendingUser): boolean =>
    value.sessionId === null || value.sessionId === sessionId;
  // pi 会在图片异常时往消息文本追加占位说明，这里按前缀匹配 + 图片数量一致
  // 判定「已回显」，避免乐观消息和历史消息同时出现（重复气泡）。
  const echoedOf = (value: PendingUser): boolean =>
    history
      .slice(value.sessionId === null ? 0 : value.base)
      .some(
        (message) =>
          message.role === 'user' &&
          userTextOf(message).startsWith(value.text) &&
          userImageCountOf(message) === value.images.length,
      );

  const messages = useMemo(() => {
    const current = pending && matchesSession(pending) ? pending : null;
    const optimisticBlocks: ParsedBlock[] = current
      ? [
          ...current.images.map(
            (image): ParsedBlock => ({ type: 'image', ...image }),
          ),
          ...(current.text
            ? [{ type: 'text' as const, text: current.text }]
            : []),
        ]
      : [];
    const optimistic: ParsedMessage | null =
      current && !echoedOf(current)
        ? { role: 'user', blocks: optimisticBlocks }
        : null;
    const live = fromStream(stream);
    if (!live) return optimistic ? [...history, optimistic] : history;
    if (optimistic && current?.queued) {
      return [...history, live, optimistic];
    }
    if (!optimistic) {
      const last = history.at(-1);
      if (last?.role === 'assistant' && textOf(last) === textOf(live)) {
        return history;
      }
      return [...history, live];
    }
    return [...history, optimistic, live];
  }, [history, stream, pending, sessionId]);

  useEffect(() => {
    if (!pending) return;
    if (!matchesSession(pending) || echoedOf(pending)) setPending(undefined);
  }, [history, pending, sessionId]);

  if (!available) return null;
  return {
    messages,
    streaming: stream?.streaming ?? false,
    optimistic: pending?.text,
    pushOptimistic: (text, queued = false, images = []) =>
      setPending({ text, images, queued, base: history.length, sessionId }),
    clearNewTask: () => setPending(undefined),
  };
}
