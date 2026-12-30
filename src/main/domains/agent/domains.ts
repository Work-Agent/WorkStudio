/**
 * agent 服务的资源：
 * sessions · skills · models · tools · prompts · themes · thinking · extensions · context。
 *
 * Domain 是服务边界；每个 resource 对应一个聚合根或读模型。
 * agent 模块只是生命周期，不是地址前缀。
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CallFailure } from '../../contract.ts';
import { MAX_IMAGE_BYTES, imageMimeOf } from '../../transport/image-bytes.ts';
import type { DomainRegistry } from '../../registry/registry.ts';
import type { ToolSurface } from './tools.ts';
import type { SessionAgent } from './runtime/session-agent.ts';
import type {
  AskAnswer,
  AskStatus,
  ChatCitation,
  ImageAttachment,
  ModelCatalogItem,
  ModelConfigView,
  ModelOption,
  ModelsConfigView,
  ParsedMessage,
  PendingAsk,
  PendingPermission,
  PermissionDecision,
  PiEventFrame,
  ProviderInfoView,
  SessionMeta,
  SessionTrace,
} from '../../../shared/types.ts';
import { isPluginManagementPage } from '../../../shared/pages.ts';
import type {
  SessionTask,
  WorkspaceActivity,
} from '../../../shared/session-task.ts';
import {
  ATTACHMENTS_DIR,
  materializedAttachmentPath,
} from './runtime/attachments.ts';
import {
  renameSessionFile,
  stringifyToolResult,
} from './runtime/session-index.ts';
import type { CommandGrantStore } from '../../registry/grant-store.ts';
import type { CommandInput, GrantScope } from '../../registry/command.ts';

/** 命令参数里的图片附件：只接受 data + image/* mimeType。 */
function readImages(value: unknown): ImageAttachment[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const images = value.flatMap((item): ImageAttachment[] => {
    if (typeof item !== 'object' || item === null) return [];
    const record = item as Record<string, unknown>;
    const data = record['data'];
    const mimeType = record['mimeType'];
    if (typeof data !== 'string' || data.length === 0) return [];
    if (typeof mimeType !== 'string' || !mimeType.startsWith('image/')) {
      return [];
    }
    return [{ data, mimeType }];
  });
  return images.length > 0 ? images : undefined;
}

/** 附件文件名：去掉路径分隔与 `..`，截断时保留尾部扩展名。 */
function safeAttachmentName(name: string): string {
  return name.replace(/[/\\]/g, '_').replace(/\.\./g, '_').slice(-80);
}

/** 附件落盘目标：时间戳 + uuid，同一毫秒内的同名文件也不会互相覆盖。 */
function attachmentPath(root: string, name: string): string {
  const dir = join(root, ATTACHMENTS_DIR);
  mkdirSync(dir, { recursive: true });
  return join(
    dir,
    `${Date.now()}-${randomUUID()}-${safeAttachmentName(name) || 'attachment'}`,
  );
}

/** 工作区内的 ref：相对路径、统一 `/` 分隔，工作区搬走后会话仍能定位。 */
function portablePath(root: string, path: string): string {
  return relative(root, path).split(sep).join('/');
}

/** 路径是否在工作区根内（`..` 开头的相对路径不算）。 */
function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  // Windows 的不同盘符或共享目录会返回绝对路径，必须排除。
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

/** 只读文件头认格式：正文可能是 20MB 的 pptx，没必要每次引用都整个读进来。 */
function sniffHead(path: string, length = 16): Uint8Array {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, 0);
    return new Uint8Array(buffer.subarray(0, read));
  } finally {
    closeSync(fd);
  }
}

/**
 * 引用条目：图片带字节当视觉输入，其余只记地址。
 *
 * 超过上限的图按普通文件引用——agent 的 read 会给出「已省略内容」，
 * 而不是把几十兆字节塞进 IPC 与消息体。
 */
function citationOf(input: {
  absolute: string;
  ref: string;
  name: string;
}): ChatCitation {
  const head = { ref: input.ref, path: input.absolute, name: input.name };
  const mime = imageMimeOf(sniffHead(input.absolute));
  if (!mime || statSync(input.absolute).size > MAX_IMAGE_BYTES) {
    return { type: 'file', ...head };
  }
  return {
    type: 'image',
    ...head,
    mimeType: mime,
    data: readFileSync(input.absolute).toString('base64'),
  };
}

// ─── sessions ────────────────────────────────────────────────

export interface SessionToolState {
  id: string;
  name: string;
  args: unknown;
  /** 工具结果文本（已截断）；完整载荷只存在会话文件里。 */
  result: string;
  isError: boolean;
  done: boolean;
}

export interface SessionStreamState {
  streaming: boolean;
  text: string;
  thinking: string;
  tools: SessionToolState[];
}

/** 一个打开会话的增量状态（消息、流式、任务）。 */
export interface SessionEntryState {
  key: string;
  messages: ParsedMessage[];
  stream: SessionStreamState;
  task: SessionTask | null;
}

/** 附件图标只接受可渲染的来源：插件图标走 `plugin://`，其余是内联图。 */
const CITATION_ICON = /^(?:data:image\/|https?:\/\/|plugin:\/\/)/i;

/** 工作区的会话集合：多个会话可以同时打开并各自执行。 */
export interface SessionsState {
  readonly workspaceId: string;
  items: SessionMeta[];
  opened: string[];
  current: string | null;
  readonly sessions: Map<string, SessionEntryState>;
  commands: Array<{ name: string; description?: string; source?: string }>;
  taskSeq: number;
  draftSeq: number;
  /** 侧栏「AI 引用」投进输入框的待取附件：助手取走即清空。 */
  citations: ChatCitation[];
}

export function createSessionsState(workspaceId: string): SessionsState {
  return {
    workspaceId,
    items: [],
    opened: [],
    current: null,
    sessions: new Map(),
    commands: [],
    taskSeq: 0,
    draftSeq: 0,
    citations: [],
  };
}

export function sessionEntryOf(
  state: SessionsState,
  key: string,
): SessionEntryState {
  let entry = state.sessions.get(key);
  if (!entry) {
    entry = {
      key,
      messages: [],
      stream: { streaming: false, text: '', thinking: '', tools: [] },
      task: null,
    };
    state.sessions.set(key, entry);
  }
  return entry;
}

/** 把 pi 事件归约成该会话的消息与流式投影。 */
export function reduceSessionFrame(
  entry: SessionEntryState,
  frame: PiEventFrame,
  host?: SessionAgent | null,
  onSync?: () => void,
): boolean {
  const snapshot = host?.getSnapshot();
  if (frame.event.type === 'agent_status_changed') return true;
  const prev = entry.stream;
  let next: SessionStreamState | null = null;
  let sync = false;

  switch (frame.event.type) {
    case 'message_start':
      next = { streaming: true, text: '', thinking: '', tools: [] };
      if (frame.event.message.role !== 'user') sync = true;
      break;
    case 'message_update': {
      const inner = frame.event.assistantMessageEvent;
      if (inner.type === 'text_delta') {
        next = { ...prev, streaming: true, text: prev.text + inner.delta };
      } else if (inner.type === 'thinking_delta') {
        next = {
          ...prev,
          streaming: true,
          thinking: prev.thinking + inner.delta,
        };
      } else if (
        inner.type === 'text_end' &&
        typeof inner.content === 'string'
      ) {
        next = { ...prev, text: inner.content };
      } else if (
        inner.type === 'thinking_end' &&
        typeof inner.content === 'string'
      ) {
        next = { ...prev, thinking: inner.content };
      }
      break;
    }
    case 'tool_execution_start': {
      const ev = frame.event;
      if (entry.task && ev.toolName.startsWith('browser_')) {
        const arg = ev.args as { id?: unknown } | null;
        entry.task.tools.push({
          id: ev.toolCallId,
          name: ev.toolName,
          done: false,
          error: false,
          tabId: typeof arg?.id === 'string' ? arg.id : undefined,
        });
      }
      next = {
        ...prev,
        streaming: true,
        tools: [
          ...prev.tools,
          {
            id: ev.toolCallId,
            name: ev.toolName,
            args: ev.args,
            result: '',
            isError: false,
            done: false,
          },
        ],
      };
      break;
    }
    case 'tool_execution_end': {
      const ev = frame.event;
      const step = entry.task?.tools.findLast((t) => t.id === ev.toolCallId);
      if (step) {
        step.done = true;
        step.error = ev.isError;
        const result = ev.result as { details?: { id?: unknown } } | null;
        if (
          step.name === 'browser_open' &&
          typeof result?.details?.id === 'string'
        )
          step.tabId = result.details.id;
      }
      // 只留文本：`details` 是给历史留档的原始载荷（网页 HTML、截图 base64），
      // 原样进投影就会跟着每个 token 的快照重复过一遍 IPC。
      const result = stringifyToolResult(ev.result);
      next = {
        ...prev,
        tools: prev.tools.map((tool) =>
          tool.id === ev.toolCallId
            ? {
                ...tool,
                result,
                isError: ev.isError,
                done: true,
              }
            : tool,
        ),
      };
      break;
    }
    case 'message_end':
      sync = true;
      break;
    case 'agent_settled':
      next = { ...prev, streaming: false };
      sync = true;
      break;
    default:
      break;
  }
  if (next) entry.stream = next;
  if (sync && host) {
    void host
      .getMessages()
      .then((messages) => {
        entry.messages = messages;
        onSync?.();
      })
      .catch(() => undefined);
  }
  return Boolean(snapshot) || sync;
}

export interface SessionsPort {
  workspacePath(workspaceId: string): string | null;
  listItems(workspaceId: string): Promise<SessionMeta[]>;
  setTaskTags(workspaceId: string, path: string, tags: string[]): void;
  agentOf(workspaceId: string, key: string): SessionAgent | null;
  ensureAgent(
    workspaceId: string,
    input: { sessionFile?: string; draftKey?: string },
  ): Promise<SessionAgent>;
  disposeAgent(workspaceId: string, key: string): Promise<void>;
  /** 用户显式附加的工作区外文件：登记后本次及后续运行都能读。 */
  allowAttachment(workspaceId: string, path: string): void;
  /** 导出原始会话 JSONL：弹保存对话框并原样拷贝；用户取消返回 null。 */
  exportSession(path: string): Promise<string | null>;
  /** 读取会话 Trace（按原始 JSONL 条目平铺，附带 LLM HTTP 侧车记录）。 */
  readTrace(workspaceId: string, path: string, name?: string): SessionTrace;
  /** 读取会话 Trace 当前修订指纹，供页面轮询判断是否需要重读。 */
  readTraceRevision(workspaceId: string, path: string): string;
  /**
   * 发消息时随带的技能选择：与 `agent/skills setActive` 走同一条写入点。
   *
   * 首条消息必须由这里落地——技能文档要在这一轮的 system prompt 里就位，
   * 只靠 UI 点「技能」菜单的话，直接发消息的用户永远拿不到插件引擎命令。
   */
  activateSkills?(names: readonly string[]): Promise<void>;
  /** 一轮任务收尾（完成 / 失败）后的提醒出口；用户主动停止不回调。 */
  notifyTask?(
    workspaceId: string,
    outcome: 'done' | 'failed',
    title: string,
    error: string | null,
  ): void;
}

/** Ask Card 的结算端口：宿主实现（runtime/ask-host.ts）。 */
export interface AskPort {
  pending(workspaceId: string): PendingAsk | null;
  answer(
    workspaceId: string,
    input: { id: string; status: AskStatus; answers: AskAnswer['answers'] },
  ): void;
  cancel(workspaceId: string): void;
  /** 新一轮开始：清掉跳过计数。 */
  reset(workspaceId: string): void;
  /** 回合结束：释放该回合的 Ask 计数。 */
  endTurn(workspaceId: string, turnId?: string): void;
}

/** 命令授权卡的结算端口：宿主实现（runtime/permission-host.ts）。 */
export interface PermissionPort {
  pending(workspaceId: string): PendingPermission | null;
  answer(
    workspaceId: string,
    input: { id: string; decision: PermissionDecision; sessionId: string },
  ): void;
  cancel(workspaceId: string): void;
}

export function defineSessionsResources(
  registry: DomainRegistry,
  states: Map<string, SessionsState>,
  port: SessionsPort,
  thinking: ThinkingState | undefined,
  resolveAgent: (workspaceId: string, key: string) => SessionAgent | null,
  asks?: AskPort,
  permissions?: PermissionPort,
): {
  ensure: (workspaceId: string) => void;
  remove: (workspaceId: string) => void;
  publish: (workspaceId: string, key?: string) => void;
  /** 流式增量：只推该会话的 stream，不重播消息与集合投影。 */
  publishStream: (workspaceId: string, key?: string) => void;
  event: (
    workspaceId: string,
    key: string,
    name: string,
    data: unknown,
  ) => void;
  stateOf: (workspaceId: string) => SessionsState;
  rekey: (workspaceId: string, from: string, to: string) => void;
  absorb: (workspaceId: string, key: string) => void;
} {
  const domain = registry.define('agent');
  const registered = new Set<string>();

  const stateOf = (workspaceId: string): SessionsState => {
    let state = states.get(workspaceId);
    if (!state) {
      state = createSessionsState(workspaceId);
      states.set(workspaceId, state);
    }
    return state;
  };

  const activity = domain.resource('activity');
  const taskTitleOf = (
    state: SessionsState,
    key: string,
    task: SessionTask,
  ): string => {
    const name = state.items.find(
      (item) => encodeURIComponent(item.path) === key,
    )?.name;
    return name && name !== '新任务'
      ? name
      : task.request.trim().split('\n')[0]?.slice(0, 60) || 'AI 任务';
  };
  const collectActivity = (): WorkspaceActivity[] => {
    const rows: WorkspaceActivity[] = [];
    for (const [workspaceId, state] of states) {
      const card = permissions?.pending(workspaceId);
      const ask = asks?.pending(workspaceId);
      for (const { key, task } of state.sessions.values()) {
        if (!task || !resolveAgent(workspaceId, key)) continue;
        const status =
          card?.sessionId === key
            ? 'permission'
            : ask && state.current === key
              ? 'ask'
              : task.status;
        rows.push({
          workspaceId,
          taskId: task.id,
          status,
          title: taskTitleOf(state, key, task),
        });
      }
    }
    return rows;
  };
  activity.snapshot(collectActivity);
  let lastActivity = '';
  function publishActivity() {
    const next = JSON.stringify(collectActivity());
    if (next === lastActivity) return;
    lastActivity = next;
    activity.publish();
  }
  activity.command('select', {
    summary: '定位到正在处理的工作区任务',
    agentExposed: false,
    args: {
      workspaceId: { type: 'string', required: true },
      taskId: { type: 'number', required: true },
    },
    run: async (input, ctx) => {
      if (ctx.origin.type !== 'view' || ctx.origin.viewType !== 'overlay')
        throw new CallFailure('denied', '请从任务面板打开');
      const id = String(input.workspaceId);
      const state = states.get(id);
      const entry =
        state &&
        [...state.sessions.values()].find(
          (item) => item.task?.id === input.taskId,
        );
      const path = port.workspacePath(id);
      if (!state || !path || !entry || !resolveAgent(id, entry.key))
        throw new CallFailure('not_found', '任务已关闭');
      const opened = await registry.dispatchCommand(
        { domain: 'workspace', resource: 'registry' },
        'open',
        { path },
        ctx,
      );
      if (!opened.ok) throw new CallFailure('failed', opened.error.message);
      state.current = entry.key;
      publish(id, entry.key);
      const shell = async (
        resource: string,
        action: string,
        args: CommandInput,
      ) => {
        const result = await registry.dispatchCommand(
          { domain: 'shell', resource: id + '/' + resource },
          action,
          args,
          { ...ctx, origin: { type: 'service', id: 'agent' } },
        );
        if (!result.ok) throw new CallFailure('failed', result.error.message);
      };
      const views = registry.snapshot({
        domain: 'shell',
        resource: id + '/views',
      }) as { active: boolean; url?: string }[] | null;
      if (views?.some((v) => v.active && isPluginManagementPage(v.url ?? '')))
        await shell('views', 'open', {
          id: 'welcome',
          type: 'page',
          url: 'work://studio/welcome',
          title: '我的工作',
        });
      await shell('layout', 'scene', { patch: { aiOpen: true } });
      return null;
    },
  });

  const publish = (workspaceId: string, key?: string): void => {
    const card = permissions?.pending(workspaceId);
    if (
      card?.request.webAction &&
      card.sessionId !== stateOf(workspaceId).current
    ) {
      permissions?.cancel(workspaceId);
    }
    publishActivity();
    domain.resourceOf(`${workspaceId}/sessions`)?.publish();
    if (key) {
      domain.resourceOf(`${workspaceId}/session/${key}`)?.publish();
    }
  };

  const publishStream = (workspaceId: string, key?: string): void => {
    if (!key) return;
    const entry = stateOf(workspaceId).sessions.get(key);
    if (!entry) return;
    // 消息与集合投影都在边界上发布；token 级只推这一小段。
    domain
      .resourceOf(`${workspaceId}/session/${key}`)
      ?.patch({ stream: entry.stream });
  };

  /**
   * 首条消息通常带着界面上的技能选择（`activeSkills`）：必须在发出去之前
   * 落地，否则这一轮的 system prompt 不会含技能文档，插件命令也仍然锁着。
   * 没带就什么都不做——不能凭这个参数覆盖用户的选择。
   */
  const applyPromptSkills = async (input: CommandInput): Promise<void> => {
    if (!port.activateSkills) return;
    const names = skillNamesOf(input.activeSkills);
    if (!names) return;
    await port.activateSkills(names);
  };

  const entrySnapshot = (state: SessionsState, key: string): unknown => {
    const agent = resolveAgent(state.workspaceId, key);
    if (!agent) return null;
    const entry = state.sessions.get(key) ?? null;
    return {
      sessionId: key,
      workspaceId: state.workspaceId,
      snapshot: agent.getSnapshot(),
      messages: entry?.messages ?? [],
      stream: entry?.stream ?? {
        streaming: false,
        text: '',
        thinking: '',
        tools: [],
      },
      task: entry?.task ?? null,
    };
  };

  const aggregateSnapshot = (
    workspaceId: string,
    /** 工具来源的快照不携带可应答的授权卡 id：卡片只给助手页。 */
    forAgent = false,
  ): unknown => {
    const state = stateOf(workspaceId);
    const key = state.current;
    const agent = key ? resolveAgent(workspaceId, key) : null;
    const entry = key ? (state.sessions.get(key) ?? null) : null;
    return {
      workspaceId,
      current: agent?.getSnapshot() ?? null,
      // 只给会话地址（单个会话资源上的 sessionId）：消息与流式投影都在那个资源上。
      active: agent && key ? { sessionId: key } : null,
      items: state.items,
      opened: state.opened,
      commands: agent?.getCommands() ?? [],
      task: entry?.task ?? null,
      /** 待答卡：助手对话流内嵌渲染它。 */
      pendingAsk: asks?.pending(workspaceId) ?? null,
      /** 侧栏引用队列：助手订阅到就取走。 */
      citations: state.citations,
      /** 待确认授权卡：只有助手页可应答。 */
      pendingPermission: forAgent
        ? null
        : (permissions?.pending(workspaceId) ?? null),
      thinking: {
        level: (agent?.getSnapshot().thinkingLevel ?? null) as string | null,
        levels:
          agent?.session.getAvailableThinkingLevels?.() ??
          thinking?.levels ??
          [],
      },
    };
  };

  /**
   * 打开的标签必须对应真实会话文件：文件被删掉（或从未落盘）时，
   * 把标签清掉并落回一个可用的会话，避免点开时被当成新会话。
   */
  const pruneOpened = (state: SessionsState): boolean => {
    if (state.opened.length === 0) return false;
    const kept = state.opened.filter((file) => existsSync(file));
    if (kept.length === state.opened.length) return false;
    state.opened = kept;
    const current = state.current;
    if (current) {
      let decoded = current;
      try {
        decoded = decodeURIComponent(current);
      } catch {
        /* 保持原值 */
      }
      if (isAbsolute(decoded) && !existsSync(decoded)) {
        state.current = kept[0] ? encodeURIComponent(kept[0]) : null;
      }
    }
    return true;
  };

  const promptSession = async (agent: SessionAgent, input: CommandInput) => {
    const { workspaceId, sessionKey: key } = agent;
    const state = stateOf(workspaceId);
    const entry = sessionEntryOf(state, key);
    const text = String(input.text);
    // 新一轮：上一轮的跳过计数不再延续。
    if (state.current === key) asks?.reset(workspaceId);
    const images = readImages(input.images);
    const task: SessionTask = {
      id: ++state.taskSeq,
      sessionFile: agent.getSnapshot().sessionFile,
      status: 'running',
      request: text,
      attempt: 1,
      stage: '正在执行',
      error: null,
      mayHaveSideEffects: false,
      artifacts: [],
      tools: [],
    };
    entry.task = task;
    publish(workspaceId, agent.sessionKey);
    let outcome: 'done' | 'failed' | null = null;
    // 回合 id：Ask 的 Turn 级限制与授权卡按本轮隔离。
    const turnId = `${key}#turn-${task.id}`;
    try {
      // 技能选择先落地：这一轮的 system prompt 需要技能文档。
      await applyPromptSkills(input);
      await agent.prompt({
        text,
        ...(input.newSession === true ? { newSession: true } : {}),
        ...(images ? { images } : {}),
        turnId,
      });
      if (task.status === 'running') {
        task.status = agent.getSnapshot().isStreaming ? 'unconfirmed' : 'done';
        task.stage = task.status === 'done' ? '本轮结束' : '等待执行结果';
        if (task.status === 'done') outcome = 'done';
      }
    } catch (error) {
      if (task.status !== 'running') throw error;
      task.status = 'failed';
      task.error = error instanceof Error ? error.message : String(error);
      task.stage = '本轮失败';
      outcome = 'failed';
      throw error;
    } finally {
      // 回合结束：释放本轮的 Ask Turn State（已建卡由取消 / 超时自行结算）。
      asks?.endTurn(workspaceId, turnId);
      // 刷新列表投影：首条消息写入的会话名与最新预览要回到会话标签上。
      state.items = await port.listItems(workspaceId).catch(() => state.items);
      publish(workspaceId, agent.sessionKey);
      if (outcome) {
        port.notifyTask?.(
          workspaceId,
          outcome,
          taskTitleOf(state, agent.sessionKey, task),
          task.error,
        );
      }
    }
  };
  const abortSession = async (agent: SessionAgent, input: CommandInput) => {
    const { workspaceId, sessionKey: key } = agent;
    const state = stateOf(workspaceId);
    const entry = sessionEntryOf(state, key);
    if (input.taskId !== undefined && input.taskId !== entry.task?.id)
      throw new CallFailure('invalid', '当前任务已切换');
    // 等人作答 / 等确认的卡片随回合一起作废：工具必须拿到结果，不能挂住。
    if (state.current === key) asks?.cancel(workspaceId);
    if (permissions?.pending(workspaceId)?.sessionId === key)
      permissions?.cancel(workspaceId);
    const task = entry.task;
    if (task) {
      task.status = 'stopping';
      task.stage = '正在停止';
      publish(workspaceId, agent.sessionKey);
    }
    await agent.abort();
    if (task) {
      task.status = agent.getSnapshot().isStreaming ? 'unconfirmed' : 'stopped';
      task.stage = task.status === 'stopped' ? '已停止' : '已请求停止';
    }
    publish(workspaceId, agent.sessionKey);
  };
  const defineSession = (workspaceId: string, key: string): void => {
    const name = `${workspaceId}/session/${key}`;
    if (domain.resourceOf(name)) return;
    const resource = domain.resource(name);
    const state = stateOf(workspaceId);
    resource.snapshot(() => entrySnapshot(state, key));

    const guard = (): SessionAgent => {
      const agent = resolveAgent(workspaceId, key);
      if (!agent) throw new CallFailure('not_found', `会话未运行：${key}`);
      return agent;
    };
    resource.command('prompt', {
      summary: '向该会话发送消息',
      args: { text: { type: 'string', required: true } },
      run: async (input) => {
        const agent = guard();
        await promptSession(agent, input);
        return entrySnapshot(state, agent.sessionKey);
      },
    });
    resource.command('abort', {
      summary: '中止该会话当前回合',
      args: { taskId: { type: 'number' } },
      run: async (input) => {
        await abortSession(guard(), input);
        return null;
      },
    });
    resource.command('steer', {
      summary: '插入该会话当前回合',
      args: { text: { type: 'string', required: true } },
      run: async (input) => {
        await guard().steer(String(input.text), readImages(input.images));
        publish(workspaceId, key);
        return entrySnapshot(state, key);
      },
    });
    resource.command('followUp', {
      summary: '追加该会话下一回合',
      args: { text: { type: 'string', required: true } },
      run: async (input) => {
        await guard().followUp(String(input.text), readImages(input.images));
        publish(workspaceId, key);
        return entrySnapshot(state, key);
      },
    });
    resource.command('compact', {
      summary: '压缩该会话',
      args: { instructions: { type: 'string' } },
      run: async (input) => {
        const instructions = input.instructions;
        await guard().compact(
          typeof instructions === 'string' ? instructions : undefined,
        );
        publish(workspaceId, key);
        return entrySnapshot(state, key);
      },
    });
    resource.command('fork', {
      summary: '从该会话消息分叉',
      args: {
        entryId: { type: 'string', required: true },
        position: { enum: ['before', 'after'] },
      },
      run: async (input) => {
        await guard().fork(
          String(input.entryId),
          input.position === 'before' ? 'before' : 'at',
        );
        publish(workspaceId, key);
        return entrySnapshot(state, key);
      },
    });
    resource.command('rename', {
      summary: '重命名该会话',
      args: { name: { type: 'string', required: true } },
      run: (input) => {
        const agent = guard();
        const id = agent.getSnapshot().sessionFile ?? '';
        if (id) agent.renameSession(id, String(input.name));
        publish(workspaceId, key);
        return entrySnapshot(state, key);
      },
    });
    resource.command('delete', {
      summary: '删除该会话',
      args: {},
      run: async () => {
        const agent = guard();
        const file = agent.getSnapshot().sessionFile;
        if (file) await agent.deleteSession(file);
        await port.disposeAgent(workspaceId, key);
        // opened 存的是文件地址，current 存的是地址键：两者别混着比。
        state.opened = state.opened.filter((item) => item !== (file ?? key));
        if (state.current === key) {
          state.current = state.opened[0]
            ? encodeURIComponent(state.opened[0])
            : null;
        }
        domain.remove(name);
        state.items = await port
          .listItems(workspaceId)
          .catch(() => state.items);
        publish(workspaceId);
        return null;
      },
    });
    resource.command('setModel', {
      summary: '切换该会话模型',
      args: {
        provider: { type: 'string', required: true },
        modelId: { type: 'string', required: true },
      },
      run: (input) => {
        const agent = guard();
        void agent.setModel(String(input.provider), String(input.modelId));
        publish(workspaceId, key);
        return entrySnapshot(state, key);
      },
    });
    resource.command('setThinking', {
      summary: '切换该会话思考等级',
      args: { level: { type: 'string', required: true } },
      run: (input) => {
        const agent = guard();
        agent.setThinkingLevel(String(input.level));
        publish(workspaceId, key);
        return entrySnapshot(state, key);
      },
    });
  };

  const define = (workspaceId: string): void => {
    const name = `${workspaceId}/sessions`;
    if (domain.resourceOf(name)) return;
    const state = stateOf(workspaceId);
    const resource = domain.resource(name);
    resource.snapshot(() => aggregateSnapshot(workspaceId));

    const agentFor = (key: string | null): SessionAgent => {
      const agent = key ? resolveAgent(workspaceId, key) : null;
      if (!agent) throw new CallFailure('failed', '没有运行中的会话');
      return agent;
    };
    const currentKey = (): string => {
      if (!state.current) throw new CallFailure('failed', '没有当前会话');
      return state.current;
    };

    resource.command('attach', {
      agentExposed: false,
      summary:
        '把附件挂到当前消息：有路径的文件只记原路径（工作区内相对、工作区外绝对），无路径的才写入工作区',
      args: {
        name: { type: 'string', required: true },
        path: { type: 'string', required: false },
        data: { type: 'string', required: false },
      },
      run: (input) => {
        const wsPath = port.workspacePath(workspaceId);
        if (!wsPath) throw new CallFailure('failed', '没有工作区');
        const root = resolve(wsPath);
        const name = String(input.name);
        const source =
          typeof input.path === 'string' && input.path ? input.path : '';
        if (source && isAbsolute(source)) {
          const absolute = resolve(source);
          const info = statSync(absolute, { throwIfNoEntry: false });
          if (info?.isFile()) {
            // 工作区内：相对路径引用，工作区整体搬走后会话仍然可用。
            if (isWithin(root, absolute)) {
              return {
                path: absolute,
                ref: portablePath(root, absolute),
                name: basename(absolute),
              };
            }
            // 工作区外：登记后 agent 的 read 才能读到，不复制文件。
            port.allowAttachment(workspaceId, absolute);
            return { path: absolute, ref: absolute, name: basename(absolute) };
          }
        }
        // 没有磁盘来源（网页版 / 虚拟文件）：只能按字节落到工作区。
        if (typeof input.data !== 'string' || !input.data) {
          throw new CallFailure('invalid', '附件内容缺失');
        }
        const safeName = safeAttachmentName(name);
        const target = attachmentPath(root, safeName);
        writeFileSync(target, Buffer.from(input.data, 'base64'));
        return {
          path: target,
          ref: portablePath(root, target),
          name: safeName,
        };
      },
    });
    /**
     * 移除待发附件：只删除本次会话物化到附件目录的文件；
     * 有磁盘原路径的附件只丢引用，不动源文件。
     */
    resource.command('detach', {
      agentExposed: false,
      summary: '移除待发附件（只删附件目录里物化的文件）',
      args: { ref: { type: 'string', required: true } },
      run: (input) => {
        const wsPath = port.workspacePath(workspaceId);
        if (!wsPath) throw new CallFailure('failed', '没有工作区');
        const target = materializedAttachmentPath(
          resolve(wsPath),
          String(input.ref),
        );
        if (!target || !existsSync(target)) return { removed: false };
        try {
          rmSync(target, { force: true });
        } catch {
          return { removed: false };
        }
        return { removed: true };
      },
    });
    /**
     * 侧栏「AI 引用」：把资源挂到待发附件队列。
     *
     * 输入框在助手视图（另一个渲染进程）里，所以只登记不发送：助手订阅到
     * `citations` 后用 takeCitations 取走，落进当前会话的待发附件。
     */
    resource.command('cite', {
      agentExposed: false,
      summary: '把资源引用到助手输入框',
      args: {
        ref: { type: 'string', required: true },
        name: { type: 'string' },
        /** 侧栏节点已经在用的图标（插件自带的 icon.svg）：直接放进 chip。 */
        icon: { type: 'string' },
      },
      run: (input) => {
        const raw = String(input.ref);
        if (raw.startsWith('sites://') && raw.endsWith('.md')) {
          // 引用快照只传资源地址，不把站点文档当作本机文件授权。
          const citation: ChatCitation = {
            type: 'file',
            name: String(input.name || '网页快照'),
            path: raw,
            ref: raw,
          };
          stateOf(workspaceId).citations.push(citation);
          publish(workspaceId);
          return citation;
        }
        const wsPath = port.workspacePath(workspaceId);
        if (!wsPath) throw new CallFailure('failed', '没有工作区');
        const root = resolve(wsPath);
        // 工作区内相对路径按工作区根解，绝对路径原样（reference 侧只给 file:// / 相对）。
        const absolute = raw.startsWith('file://')
          ? fileURLToPath(raw)
          : resolve(root, raw);
        if (!statSync(absolute, { throwIfNoEntry: false })?.isFile()) {
          throw new CallFailure('not_found', `文件不存在：${raw}`);
        }
        // 工作区外：登记后可读（与 attach 同一条路），不复制文件。
        const inside = isWithin(root, absolute);
        if (!inside) port.allowAttachment(workspaceId, absolute);
        const name =
          typeof input.name === 'string' && input.name
            ? input.name
            : basename(absolute);
        const citation = citationOf({
          absolute,
          ref: inside ? portablePath(root, absolute) : absolute,
          name,
        });
        // 图片自己就是画面；其它文件带上插件自带的图标（与侧栏同一个）。
        const icon = typeof input.icon === 'string' ? input.icon.trim() : '';
        if (citation.type === 'file' && CITATION_ICON.test(icon)) {
          citation.icon = icon;
        }
        stateOf(workspaceId).citations.push(citation);
        publish(workspaceId);
        return citation;
      },
    });
    resource.command('takeCitations', {
      summary: '取走待引用资源（取走即清空）',
      args: {},
      run: () => {
        const state = stateOf(workspaceId);
        if (state.citations.length === 0) return [];
        const items = state.citations;
        state.citations = [];
        publish(workspaceId);
        return items;
      },
    });
    resource.command('new', {
      summary: '新建会话',
      args: {},
      run: async (_input, ctx) => {
        const draftKey = `draft-${++state.draftSeq}`;
        const agent = await port.ensureAgent(workspaceId, { draftKey });
        const key = agent.sessionKey;
        sessionEntryOf(state, key);
        state.current = key;
        defineSession(workspaceId, key);
        // 草稿不会写入磁盘，新建本身不改变列表。内部启动路径刚刷新过列表，
        // 不再重复全量读取；界面 / 工具发起的 new 保持原有刷新行为。
        if (ctx.origin.type !== 'service') {
          state.items = await port
            .listItems(workspaceId)
            .catch(() => state.items);
        }
        publish(workspaceId, key);
        return aggregateSnapshot(workspaceId);
      },
    });
    /**
     * 打开/切回一个落盘会话：确保 agent、登记标签，并把磁盘消息灌进投影再发布。
     *
     * `entry.messages` 平时只随实时事件增长（`reduceSessionFrame` 的 sync 会重读）；
     * 打开历史会话时没有任何实时事件，不在这里显式灌一次，标签在而对话是空的。
     */
    const checkSession = (file: string) => {
      if (
        file &&
        !state.items.some((item) => item.path === file) &&
        !state.opened.includes(file) &&
        !resolveAgent(workspaceId, encodeURIComponent(file))
      )
        throw new CallFailure('denied', '会话不属于此工作区');
    };
    const activate = async (file: string): Promise<string> => {
      checkSession(file);
      const agent = await port.ensureAgent(workspaceId, { sessionFile: file });
      const key = agent.sessionKey;
      const entry = sessionEntryOf(state, key);
      state.opened = [...new Set([...state.opened, file])];
      state.current = key;
      defineSession(workspaceId, key);
      // 只在投影还没消息时从磁盘回填：避免在流式回复中被旧快照盖掉，
      // 后续增量由 `reduceSessionFrame` 的 sync 继续维护。
      if (entry.messages.length === 0) {
        const messages = await agent.getMessages().catch(() => null);
        if (messages) entry.messages = messages;
      }
      state.items = await port.listItems(workspaceId).catch(() => state.items);
      publish(workspaceId, key);
      return key;
    };

    resource.command('open', {
      summary: '打开会话',
      args: {
        id: { type: 'string' },
        sessionId: { type: 'string' },
      },
      run: async (input, ctx) => {
        const file = String(input.id ?? input.sessionId ?? '');
        if (!file) throw new CallFailure('invalid', '缺少会话文件');
        // 文件不在了：只清掉这个标签，不新建会话（否则点击等于开新任务）。
        if (!existsSync(file)) {
          state.opened = state.opened.filter((item) => item !== file);
          if (state.current === encodeURIComponent(file)) {
            state.current = state.opened[0]
              ? encodeURIComponent(state.opened[0])
              : null;
          }
          publish(workspaceId);
          throw new CallFailure('not_found', '会话文件不存在');
        }
        await activate(file);
        return aggregateSnapshot(workspaceId, ctx.origin.type === 'tool');
      },
    });
    resource.command('refresh', {
      summary: '刷新会话投影',
      args: {},
      run: async (_input, ctx) => {
        pruneOpened(state);
        state.items = await port
          .listItems(workspaceId)
          .catch(() => state.items);
        publish(workspaceId);
        return aggregateSnapshot(workspaceId, ctx.origin.type === 'tool');
      },
    });
    resource.command('prompt', {
      summary: '发送消息',
      args: {
        text: { type: 'string', required: true },
        newSession: { type: 'boolean' },
      },
      run: async (input) => {
        await promptSession(agentFor(currentKey()), input);
        return aggregateSnapshot(workspaceId);
      },
    });
    resource.command('abort', {
      summary: '中止当前回合',
      args: { taskId: { type: 'number' } },
      run: async (input) => {
        await abortSession(agentFor(currentKey()), input);
        return null;
      },
    });
    resource.command('setModel', {
      summary: '切换当前会话模型',
      args: {
        provider: { type: 'string', required: true },
        modelId: { type: 'string', required: true },
      },
      run: async (input) => {
        await agentFor(currentKey()).setModel(
          String(input.provider),
          String(input.modelId),
        );
        publish(workspaceId, state.current ?? undefined);
        return aggregateSnapshot(workspaceId);
      },
    });
    resource.command('steer', {
      summary: '插入当前回合',
      args: { text: { type: 'string', required: true } },
      run: async (input) => {
        await agentFor(currentKey()).steer(
          String(input.text),
          readImages(input.images),
        );
        publish(workspaceId, state.current ?? undefined);
        return aggregateSnapshot(workspaceId);
      },
    });
    resource.command('answerAsk', {
      summary: '应答待答卡',
      args: {
        id: { type: 'string', required: true },
        status: { enum: ['answered', 'skipped', 'delegated'] },
        answers: { type: 'string' },
      },
      run: (input) => {
        if (!asks) throw new CallFailure('failed', 'Ask Card 未接入');
        const status = (input.status ?? 'answered') as AskStatus;
        let answers: AskAnswer['answers'] = [];
        if (typeof input.answers === 'string' && input.answers) {
          try {
            const parsed = JSON.parse(input.answers) as AskAnswer['answers'];
            if (Array.isArray(parsed)) answers = parsed;
          } catch {
            throw new CallFailure('invalid', 'answers 不是合法 JSON');
          }
        }
        asks.answer(workspaceId, { id: String(input.id), status, answers });
        publish(workspaceId, state.current ?? undefined);
        return aggregateSnapshot(workspaceId);
      },
    });
    resource.command('answerPermission', {
      summary: '应答命令授权卡',
      args: {
        id: { type: 'string', required: true },
        decision: {
          enum: ['once', 'session', 'always', 'deny'],
          required: true,
        },
      },
      // 只能由助手页 UI 发起；模型不能通过 bash 自批授权。
      agentExposed: false,
      run: (input, ctx) => {
        if (!permissions) throw new CallFailure('failed', '授权卡未接入');
        if (ctx.origin.type !== 'view' || ctx.origin.viewType !== 'assistant') {
          throw new CallFailure('denied', '只有助手页可以应答授权卡');
        }
        if (!ctx.origin.workspaceId || ctx.origin.workspaceId !== workspaceId) {
          throw new CallFailure('denied', '授权卡不属于当前工作区');
        }
        const sessionId = state.current;
        if (!sessionId) throw new CallFailure('denied', '没有活动会话');
        permissions.answer(workspaceId, {
          id: String(input.id),
          decision: input.decision as PermissionDecision,
          sessionId,
        });
        publish(workspaceId, state.current ?? undefined);
        return aggregateSnapshot(workspaceId);
      },
    });
    resource.command('followUp', {
      summary: '追加下一回合',
      args: { text: { type: 'string', required: true } },
      run: async (input) => {
        await agentFor(currentKey()).followUp(
          String(input.text),
          readImages(input.images),
        );
        publish(workspaceId, state.current ?? undefined);
        return aggregateSnapshot(workspaceId);
      },
    });
    resource.command('compact', {
      summary: '压缩当前会话',
      args: { instructions: { type: 'string' } },
      run: async (input) => {
        const instructions = input.instructions;
        await agentFor(currentKey()).compact(
          typeof instructions === 'string' ? instructions : undefined,
        );
        publish(workspaceId, state.current ?? undefined);
        return aggregateSnapshot(workspaceId);
      },
    });
    resource.command('retry', {
      summary: '重试上一回合',
      args: { confirmed: { type: 'boolean' } },
      run: async () => {
        throw new CallFailure('failed', '当前 runtime 不支持 retry');
      },
    });
    resource.command('fork', {
      summary: '从消息分叉会话',
      args: {
        entryId: { type: 'string', required: true },
        position: { enum: ['before', 'after'] },
      },
      run: async (input) => {
        await agentFor(currentKey()).fork(
          String(input.entryId),
          input.position === 'before' ? 'before' : 'at',
        );
        publish(workspaceId, state.current ?? undefined);
        return aggregateSnapshot(workspaceId);
      },
    });
    resource.command('rename', {
      summary: '重命名会话',
      args: {
        name: { type: 'string', required: true },
        id: { type: 'string' },
        path: { type: 'string' },
      },
      run: async (input) => {
        const file = String(input.id ?? input.path ?? '');
        checkSession(file);
        const key = file ? encodeURIComponent(file) : currentKey();
        const name = String(input.name);
        // 未打开的会话没有驻留 agent：直接往会话文件追加命名条目。
        const agent = resolveAgent(workspaceId, key);
        if (agent) {
          agent.renameSession(
            file || (agent.getSnapshot().sessionFile ?? ''),
            name,
          );
        } else if (file) {
          renameSessionFile(file, name);
        }
        // 列表名从磁盘读取，改名后必须重读，否则快照里还是旧名。
        state.items = await port
          .listItems(workspaceId)
          .catch(() => state.items);
        publish(workspaceId, key);
        return aggregateSnapshot(workspaceId);
      },
    });
    resource.command('export', {
      summary: '导出会话原始 JSONL',
      agentExposed: false,
      args: {
        id: { type: 'string' },
        path: { type: 'string' },
      },
      run: async (input) => {
        const file = String(input.id ?? input.path ?? '');
        if (!file) throw new CallFailure('invalid', '缺少会话文件');
        checkSession(file);
        if (!existsSync(file)) {
          throw new CallFailure('not_found', '会话文件不存在');
        }
        const target = await port.exportSession(file);
        return target
          ? { cancelled: false, path: target }
          : { cancelled: true };
      },
    });
    resource.command('trace', {
      summary: '读取会话 Trace',
      agentExposed: false,
      args: {
        id: { type: 'string', required: true },
      },
      run: (input) => {
        const key = String(input.id ?? '').trim();
        if (!key) throw new CallFailure('invalid', '缺少会话标识');
        const item = state.items.find(
          (entry) => entry.id === key || entry.path === key,
        );
        const file = item?.path ?? key;
        checkSession(file);
        if (!existsSync(file)) {
          throw new CallFailure('not_found', '会话文件不存在');
        }
        return port.readTrace(workspaceId, file, item?.name);
      },
    });
    resource.command('traceRevision', {
      summary: '读取会话 Trace 文件修订',
      agentExposed: false,
      args: {
        id: { type: 'string', required: true },
      },
      run: (input) => {
        const key = String(input.id ?? '').trim();
        if (!key) throw new CallFailure('invalid', '缺少会话标识');
        const item = state.items.find(
          (entry) => entry.id === key || entry.path === key,
        );
        const file = item?.path ?? key;
        checkSession(file);
        if (!existsSync(file)) return { revision: '' };
        return {
          revision: port.readTraceRevision(workspaceId, file),
        };
      },
    });
    resource.command('setTaskTags', {
      summary: '设置任务标签',
      args: {
        path: { type: 'string', required: true },
        tags: { type: 'string', required: true },
      },
      run: (input) => {
        const path = String(input.path);
        if (!state.items.some((item) => item.path === path)) {
          throw new CallFailure('not_found', '此任务不在当前工作区');
        }
        const unique = new Map<string, string>();
        for (const part of String(input.tags).split(/[、，,]/)) {
          const tag = part.trim();
          if (tag && !unique.has(tag.toLowerCase()))
            unique.set(tag.toLowerCase(), tag);
        }
        const tags = [...unique.values()];
        port.setTaskTags(workspaceId, path, tags);
        state.items = state.items.map((item) =>
          item.path === path ? { ...item, tags } : item,
        );
        publish(workspaceId);
        return aggregateSnapshot(workspaceId);
      },
    });
    resource.command('delete', {
      summary: '删除会话',
      args: {
        id: { type: 'string' },
        path: { type: 'string' },
      },
      run: async (input) => {
        const file = String(input.id ?? input.path ?? '');
        checkSession(file);
        const key = file ? encodeURIComponent(file) : currentKey();
        const agent = resolveAgent(workspaceId, key);
        if (agent) {
          await agent.deleteSession(
            file || (agent.getSnapshot().sessionFile ?? ''),
          );
          await port.disposeAgent(workspaceId, key);
        }
        state.opened = state.opened.filter((item) => item !== file);
        state.sessions.delete(key);
        if (state.current === key) {
          state.current = state.opened[0]
            ? encodeURIComponent(state.opened[0])
            : null;
        }
        domain.remove(`${workspaceId}/session/${key}`);
        state.items = await port
          .listItems(workspaceId)
          .catch(() => state.items);
        publish(workspaceId);
        return null;
      },
    });
    resource.command('setThinking', {
      summary: '切换当前思考等级',
      args: { level: { type: 'string', required: true } },
      run: (input) => {
        const agent = agentFor(currentKey());
        agent.setThinkingLevel(String(input.level));
        publish(workspaceId, state.current ?? undefined);
        return {
          level: String(input.level),
          levels: agent.session.getAvailableThinkingLevels?.() ?? [],
        };
      },
    });
    resource.command('closeOpened', {
      summary: '关闭已打开的会话标签',
      args: {},
      run: async (input) => {
        const paths = Array.isArray(input.paths)
          ? input.paths.filter(
              (item): item is string => typeof item === 'string',
            )
          : [];
        let needsSwitch = false;
        for (const file of paths) {
          const key = encodeURIComponent(file);
          await port.disposeAgent(workspaceId, key);
          state.opened = state.opened.filter((item) => item !== file);
          if (state.current === key) needsSwitch = true;
          state.sessions.delete(key);
          domain.remove(`${workspaceId}/session/${key}`);
        }
        // 关掉的是当前标签：剩下的标签要重新拉起 agent 并回填历史，
        // 否则切过去只是一张空白对话（agent 已被 dispose）。
        if (needsSwitch) {
          const next = state.opened[0];
          if (next) {
            await activate(next);
            return aggregateSnapshot(workspaceId);
          }
          state.current = null;
        }
        publish(workspaceId);
        return aggregateSnapshot(workspaceId);
      },
    });
  };

  /**
   * 会话首次落盘即固化为标签：草稿期标签只由 activePath 撑着，切走就消失。
   * 只在文件真的存在时登记，否则会被 pruneOpened 清掉并把 current 弹走。
   */
  const absorb = (workspaceId: string, key: string): void => {
    const state = stateOf(workspaceId);
    const file = resolveAgent(workspaceId, key)?.getSnapshot().sessionFile;
    if (!file || !existsSync(file) || state.opened.includes(file)) return;
    state.opened = [...state.opened, file];
    publish(workspaceId, key);
    // 顺带刷新列表：标签名才会从「新任务」变成真实会话名。
    void port
      .listItems(workspaceId)
      .then((items) => {
        state.items = items;
        publish(workspaceId);
      })
      .catch(() => undefined);
  };

  const rekey = (workspaceId: string, from: string, to: string): void => {
    const state = stateOf(workspaceId);
    const entry = state.sessions.get(from);
    if (entry) {
      state.sessions.delete(from);
      entry.key = to;
      state.sessions.set(to, entry);
    }
    if (state.current === from) state.current = to;
    absorb(workspaceId, to);
    domain.remove(`${workspaceId}/session/${from}`);
    defineSession(workspaceId, to);
    publish(workspaceId, to);
  };

  return {
    rekey,
    absorb,
    ensure: (workspaceId: string) => {
      const created = !registered.has(workspaceId);
      registered.add(workspaceId);
      stateOf(workspaceId);
      if (!created && domain.resourceOf(`${workspaceId}/sessions`)) return;
      define(workspaceId);
    },
    remove: (workspaceId: string) => {
      registered.delete(workspaceId);
      const state = states.get(workspaceId);
      if (state) {
        for (const key of state.opened) {
          domain.remove(`${workspaceId}/session/${key}`);
        }
      }
      states.delete(workspaceId);
      publishActivity();
      domain.remove(`${workspaceId}/sessions`);
    },
    publish,
    publishStream,
    event: (workspaceId: string, key: string, name: string, data: unknown) => {
      domain.resourceOf(`${workspaceId}/session/${key}`)?.event(name, data);
    },
    stateOf,
  };
}

// ─── providers / models ─────────────────────────────────────

export interface ModelsState {
  providers: ProviderInfoView[];
  models: ModelCatalogItem[];
  /** 可用模型：只有完成登录 / 配置凭证的供应商才在这里。 */
  available: ModelOption[];
  config: ModelsConfigView;
}

/** 供应商作用域的模型视图：目录模型 + 自定义模型，避免前端跨供应商过滤。 */
export interface ProviderModelsView {
  providerId: string;
  catalog: ModelCatalogItem[];
  configured: ModelConfigView[];
}

export interface ModelResources {
  sync(): void;
}

export function createModelsState(): ModelsState {
  return {
    providers: [],
    models: [],
    available: [],
    config: { providers: {} },
  };
}

export function defineModelsResources(
  registry: DomainRegistry,
  state: ModelsState,
  host?: () => SessionAgent | null,
): ModelResources {
  const domain = registry.define('agent');
  const providers = domain.resource('providers');
  providers.snapshot(() => state.providers);

  const models = domain.resource('models');
  models.snapshot(() => state.models);

  // 助手只挑可用的：目录里的模型不代表这个供应商现在能用。
  const available = domain.resource('availableModels');
  available.snapshot(() => state.available);

  const config = domain.resource('modelsConfig');
  config.snapshot(() => state.config);

  const ensureProvider = (providerId: string) => {
    const name = providerResourceName(providerId);
    if (domain.resourceOf(name)) return;
    const modelsOf = domain.resource(`${name}/models`);
    modelsOf.snapshot(
      (): ProviderModelsView => ({
        providerId,
        catalog: state.models.filter((model) => model.provider === providerId),
        configured: state.config.providers[providerId]?.models ?? [],
      }),
    );
    // 模型属于供应商：作用域资源上的命令不需要重复传 providerId。
    modelsOf.command('save', {
      summary: '保存该供应商下的模型',
      args: { modelId: { type: 'string', required: true } },
      run: async (input) => {
        const runtime = host?.();
        if (!runtime) throw new CallFailure('failed', 'agent runtime 未启动');
        await runtime.saveModel(providerId, {
          id: String(input.modelId),
          ...(typeof input.config === 'object' && input.config !== null
            ? input.config
            : {}),
        });
        sync();
        return null;
      },
    });
    modelsOf.command('delete', {
      summary: '删除该供应商下的模型',
      args: { modelId: { type: 'string', required: true } },
      run: async (input) => {
        const runtime = host?.();
        if (!runtime) throw new CallFailure('failed', 'agent runtime 未启动');
        await runtime.deleteModel(providerId, String(input.modelId));
        sync();
        return null;
      },
    });
    modelsOf.command('setDefault', {
      summary: '把该供应商下的模型设为当前模型',
      args: { modelId: { type: 'string', required: true } },
      run: async (input) => {
        const runtime = host?.();
        if (!runtime) throw new CallFailure('failed', 'agent runtime 未启动');
        await runtime.setModel(providerId, String(input.modelId));
        sync();
        return null;
      },
    });
    const resource = domain.resource(name);
    resource.snapshot(
      () =>
        state.providers.find((provider) => provider.id === providerId) ?? null,
    );
    // 两条路线分开：OAuth 叫登录/退出，API Key 只是配置/清除。
    resource.command('login', {
      summary: '登录供应商（OAuth）',
      args: {},
      run: async () => {
        const runtime = host?.();
        if (!runtime) throw new CallFailure('failed', 'agent runtime 未启动');
        await runtime.loginProvider({ providerId });
        resource.publish();
        return null;
      },
    });
    // API Key 只是配置：写入凭证，不产生登录语义。
    resource.command('configureApiKey', {
      summary: '配置供应商 API Key',
      args: { apiKey: { type: 'string', required: true } },
      run: async (input) => {
        const runtime = host?.();
        if (!runtime) throw new CallFailure('failed', 'agent runtime 未启动');
        await runtime.configureApiKey(providerId, String(input.apiKey));
        resource.publish();
        return null;
      },
    });
    resource.command('logout', {
      summary: '退出供应商登录（OAuth）',
      args: {},
      run: () => {
        const runtime = host?.();
        if (!runtime) throw new CallFailure('failed', 'agent runtime 未启动');
        return runtime.logoutProvider(providerId);
      },
    });
    resource.command('save', {
      summary: '保存供应商配置',
      args: {},
      run: async (input) => {
        const runtime = host?.();
        if (!runtime) throw new CallFailure('failed', 'agent runtime 未启动');
        await runtime.saveProvider(providerId, input.config);
        resource.publish();
        return null;
      },
    });
    resource.command('delete', {
      summary: '删除供应商配置',
      args: {},
      run: async () => {
        const runtime = host?.();
        if (!runtime) throw new CallFailure('failed', 'agent runtime 未启动');
        await runtime.deleteProvider(providerId);
        resource.publish();
        return null;
      },
    });
    resource.publish();
    modelsOf.publish();
  };

  const publishProviderModels = (providerId: string): void => {
    domain.resourceOf(`${providerResourceName(providerId)}/models`)?.publish();
  };

  const ensureModel = (providerId: string, modelId: string) => {
    const name = modelResourceName(providerId, modelId);
    if (domain.resourceOf(name)) return;
    const resource = domain.resource(name);
    resource.snapshot(
      () =>
        state.models.find(
          (model) => model.provider === providerId && model.modelId === modelId,
        ) ?? null,
    );
    resource.command('save', {
      summary: '保存模型条目',
      args: {},
      run: async (input) => {
        const runtime = host?.();
        if (!runtime) throw new CallFailure('failed', 'agent runtime 未启动');
        await runtime.saveModel(providerId, {
          id: modelId,
          ...(typeof input.config === 'object' && input.config !== null
            ? input.config
            : {}),
        });
        resource.publish();
        return null;
      },
    });
    resource.command('delete', {
      summary: '删除模型条目',
      args: {},
      run: async () => {
        const runtime = host?.();
        if (!runtime) throw new CallFailure('failed', 'agent runtime 未启动');
        await runtime.deleteModel(providerId, modelId);
        resource.publish();
        return null;
      },
    });
    resource.command('setDefault', {
      summary: '设为当前模型',
      args: {},
      run: async () => {
        const runtime = host?.();
        if (!runtime) throw new CallFailure('failed', 'agent runtime 未启动');
        await runtime.setModel(providerId, modelId);
        resource.publish();
        return null;
      },
    });
    resource.publish();
  };

  const sync = (): void => {
    for (const provider of state.providers) ensureProvider(provider.id);
    // 自定义供应商可能还没进目录，也要能管理它下面的模型。
    for (const providerId of Object.keys(state.config.providers)) {
      ensureProvider(providerId);
    }
    for (const model of state.models) {
      ensureModel(model.provider, model.modelId);
    }
    providers.publish();
    models.publish();
    available.publish();
    config.publish();
    for (const providerId of Object.keys(state.config.providers)) {
      publishProviderModels(providerId);
    }
    for (const provider of state.providers) publishProviderModels(provider.id);
  };

  providers.command('refresh', {
    summary: '刷新供应商目录',
    args: {},
    run: () => {
      sync();
      return state.providers;
    },
  });
  models.command('refresh', {
    summary: '刷新模型目录',
    args: {},
    run: () => {
      sync();
      return state.models;
    },
  });
  // 模型发现：用已存凭证拉 OpenAI 兼容的 /models，写回 models.json。
  providers.command('refreshModels', {
    summary: '按供应商凭证刷新模型目录',
    args: { providerId: { type: 'string', required: true } },
    run: async (input) => {
      const runtime = host?.();
      if (!runtime) throw new CallFailure('failed', 'agent runtime 未启动');
      const result = await runtime.refreshProviderModels(
        String(input.providerId),
      );
      sync();
      return result;
    },
  });
  // 快捷登录：打开供应商登录页，等它回调本机后直接写库（主进程全程处理）。
  providers.command('openLogin', {
    summary: '打开供应商登录页并等待回调',
    args: { providerId: { type: 'string', required: true } },
    run: async (input, ctx) => {
      const runtime = host?.();
      if (!runtime) throw new CallFailure('failed', 'agent runtime 未启动');
      await runtime.loginViaPage(
        String(input.providerId),
        ctx.origin.type === 'view' ? ctx.origin.workspaceId : undefined,
      );
      sync();
      return { ok: true };
    },
  });
  providers.command('save', {
    summary: '保存供应商配置',
    args: { providerId: { type: 'string', required: true } },
    run: async (input) => {
      const runtime = host?.();
      if (!runtime) throw new CallFailure('failed', 'agent runtime 未启动');
      await runtime.saveProvider(String(input.providerId), input.config);
      sync();
      return state.providers;
    },
  });
  providers.command('delete', {
    summary: '删除供应商配置',
    args: { providerId: { type: 'string', required: true } },
    run: async (input) => {
      const runtime = host?.();
      if (!runtime) throw new CallFailure('failed', 'agent runtime 未启动');
      await runtime.deleteProvider(String(input.providerId));
      sync();
      return null;
    },
  });
  models.command('save', {
    summary: '保存模型条目',
    args: {
      providerId: { type: 'string', required: true },
      modelId: { type: 'string', required: true },
    },
    run: async (input) => {
      const runtime = host?.();
      if (!runtime) throw new CallFailure('failed', 'agent runtime 未启动');
      await runtime.saveModel(String(input.providerId), {
        id: String(input.modelId),
        ...(typeof input.config === 'object' && input.config !== null
          ? input.config
          : {}),
      });
      sync();
      return state.models;
    },
  });
  models.command('delete', {
    summary: '删除模型条目',
    args: {
      providerId: { type: 'string', required: true },
      modelId: { type: 'string', required: true },
    },
    run: async (input) => {
      const runtime = host?.();
      if (!runtime) throw new CallFailure('failed', 'agent runtime 未启动');
      await runtime.deleteModel(
        String(input.providerId),
        String(input.modelId),
      );
      sync();
      return null;
    },
  });
  models.command('setDefault', {
    summary: '设为当前模型',
    args: {
      providerId: { type: 'string', required: true },
      modelId: { type: 'string', required: true },
    },
    run: async (input) => {
      const runtime = host?.();
      if (!runtime) throw new CallFailure('failed', 'agent runtime 未启动');
      await runtime.setModel(String(input.providerId), String(input.modelId));
      sync();
      return null;
    },
  });

  if (state.providers.length || state.models.length) sync();
  return { sync };
}

function providerResourceName(providerId: string): string {
  return `provider/${encodeURIComponent(providerId)}`;
}

function modelResourceName(providerId: string, modelId: string): string {
  return `model/${encodeURIComponent(providerId)}/${encodeURIComponent(modelId)}`;
}

// ─── skills ──────────────────────────────────────────────────

export interface SkillInfo {
  name: string;
  description: string;
  pluginId?: string;
  path?: string;
  /** 可选 frontmatter 元数据：缺省不影响目录。 */
  version?: string;
  tags?: string[];
  capabilities?: string[];
}

export interface SkillSourceInfo {
  pluginId: string;
  pluginName: string;
  path: string;
}

export interface SkillsState {
  active: Set<string>;
  disabled: Set<string>;
  catalog: SkillInfo[];
  sources: SkillSourceInfo[];
  /**
   * 用户是否亲手选过（含取消全部）。
   *
   * 没选过时取默认值（插件技能全开，见 `applyDefaultSkills`）；选过之后
   * 默认值不再覆盖——否则用户取消勾选后，下一次目录刷新就又全部勾回去了。
   */
  picked: boolean;
}

export function createSkillsState(): SkillsState {
  return {
    active: new Set(),
    disabled: new Set(),
    catalog: [],
    sources: [],
    picked: false,
  };
}

/** 命令授权的只读投影与撤销：授权本体在 registry/grant-store。 */
export function defineCommandGrantsResource(
  registry: DomainRegistry,
  store?: CommandGrantStore,
): void {
  const resource = registry.define('agent').resource('commandGrants');
  resource.snapshot(() => ({ grants: store?.list() ?? [] }));
  // 授权管理只给设置页：模型不能在 bash 里给自己扩权或撤销用户的授权。
  resource.command('revoke', {
    summary: '撤销一条命令授权',
    args: {
      command: { type: 'string', required: true },
      scope: { enum: ['session', 'always'], required: true },
      workspaceId: { type: 'string' },
    },
    agentExposed: false,
    run: (input) => {
      if (!store) throw new CallFailure('failed', '命令授权未接入');
      store.revokeCommand(
        String(input.command),
        input.scope as GrantScope,
        typeof input.workspaceId === 'string' ? input.workspaceId : undefined,
      );
      resource.publish();
      return { grants: store.list() };
    },
  });
  resource.command('revokeAll', {
    summary: '撤销全部命令授权',
    args: {},
    agentExposed: false,
    run: () => {
      if (!store) throw new CallFailure('failed', '命令授权未接入');
      store.revokeAll();
      resource.publish();
      return { grants: store.list() };
    },
  });
}

/**
 * 技能名归一：UI 传数组，CLI 只能传字符串（`--names xlsx,pptx`）。
 *
 * 返回 null = 没给参数（调用方必须报错），空数组 = 显式清空。
 * 别的类型（`--names` 后面没有值会落成 true）也算没给，别当成清空。
 */
export function skillNamesOf(value: unknown): string[] | null {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  return value
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * 技能激活的唯一写入点。
 *
 * `agent/skills setActive` 与「发消息时随带的技能选择」共用它：三份状态
 * （SkillsState 快照 / 运行时技能视图 / 命令闸门）必须一起改，各改各的就会
 * 出现「界面勾了但命令仍不可用」这类错位。
 */
export async function applyActiveSkills(
  state: SkillsState,
  names: readonly string[],
  options: {
    host?: () => SessionAgent | null;
    /** 技能集合变化后回调：授权卡等的等待上下文随之失效。 */
    onChanged?: () => void;
  } = {},
): Promise<{
  active: string[];
  disabled: string[];
  catalog: SkillInfo[];
  sources: SkillSourceInfo[];
}> {
  state.active = new Set(names.filter((name) => !state.disabled.has(name)));
  state.picked = true;
  options.onChanged?.();
  const runtime = options.host?.();
  runtime?.skillsRef().setActive([...state.active]);
  await runtime?.reloadResources();
  return {
    active: [...state.active],
    disabled: [...state.disabled],
    catalog: state.catalog,
    sources: state.sources,
  };
}

export function defineSkillsResource(
  registry: DomainRegistry,
  stateOf: () => SkillsState,
  host?: () => SessionAgent | null,
  /** 技能集合变化后回调：授权卡等的等待上下文随之失效。 */
  onChanged?: () => void,
): void {
  const domain = registry.define('agent');
  const resource = domain.resource('skills');
  resource.snapshot(
    () => ({
      active: [...stateOf().active],
      disabled: [...stateOf().disabled],
      catalog: stateOf().catalog,
      sources: stateOf().sources,
    }),
    'workspace',
  );
  resource.command('list', {
    summary:
      '列出技能目录：名称、所属插件、是否禁用 / 已激活（激活用 setActive）',
    args: {},
    run: () =>
      stateOf().catalog.map((skill) => ({
        name: skill.name,
        description: skill.description,
        ...(skill.pluginId ? { pluginId: skill.pluginId } : {}),
        ...(skill.version ? { version: skill.version } : {}),
        ...(skill.tags?.length ? { tags: skill.tags } : {}),
        ...(skill.capabilities?.length
          ? { capabilities: skill.capabilities }
          : {}),
        enabled: !stateOf().disabled.has(skill.name),
        active: stateOf().active.has(skill.name),
      })),
  });
  resource.command('setActive', {
    // 参数表故意留空：UI 传的是数组，而 ArgSpec 只描述标量，声明成 string
    // 会把界面的调用判成「参数类型非法」。CLI 的写法写进 summary 里。
    summary: '设置激活技能：--names 技能名（逗号分隔，可多个；清空传空数组）',
    args: {},
    run: async (input, ctx) => {
      const names = skillNamesOf(input.names);
      if (!names) {
        throw new CallFailure(
          'invalid',
          '缺少参数：names（技能名，多个用逗号分隔；先用 ws agent/skills list 看名字）',
        );
      }
      // bash 传不了数组：名字为空的调用只可能是拼错的参数，别顺手把用户
      // 已经勾好的技能清空。清空只允许 UI 显式传 []。
      if (names.length === 0 && ctx.origin.type === 'tool') {
        throw new CallFailure('invalid', 'names 不能为空');
      }
      const result = await applyActiveSkills(stateOf(), names, {
        host,
        onChanged,
      });
      resource.publish();
      return result;
    },
  });
  resource.command('setEnabled', {
    summary: '启用 / 禁用技能',
    args: {
      name: { type: 'string', required: true },
      enabled: { type: 'boolean', required: true },
    },
    run: async (input) => {
      const name = String(input.name);
      if (input.enabled === true) stateOf().disabled.delete(name);
      else {
        stateOf().disabled.add(name);
        stateOf().active.delete(name);
      }
      onChanged?.();
      const runtime = host?.();
      runtime?.skillsRef().setDisabled([...stateOf().disabled]);
      // 停用一个已激活的技能时 active 也变了：不一起同步，命令闸门会沿用旧的
      // 激活集合，被禁用的技能仍然能开它的插件引擎。
      runtime?.skillsRef().setActive([...stateOf().active]);
      await runtime?.reloadResources();
      resource.publish();
      return {
        active: [...stateOf().active],
        disabled: [...stateOf().disabled],
        catalog: stateOf().catalog,
        sources: stateOf().sources,
      };
    },
  });
  resource.command('diagnostics', {
    summary: '技能装载诊断',
    args: {},
    run: () => host?.()?.skillsRef().getDiagnostics() ?? [],
  });
  resource.command('askGuide', {
    summary: '查看技能的「提问建议」节（插件作者自检）',
    args: { name: { type: 'string', required: true } },
    run: (input) => {
      const skills = host?.()?.skillsRef();
      if (!skills) throw new CallFailure('failed', 'agent runtime 未启动');
      const guide = skills.askGuideOf(String(input.name));
      return {
        name: String(input.name),
        status: guide?.status ?? 'none',
        text: guide?.text ?? '',
      };
    },
  });
  resource.command('openPlugin', {
    summary: '打开技能所属插件',
    args: { pluginId: { type: 'string', required: true } },
    run: () => null,
  });
  resource.command('reload', {
    summary: '重新加载技能',
    args: {},
    run: async () => {
      const runtime = host?.();
      if (runtime) {
        await runtime.reloadResources();
        stateOf().catalog = runtime
          .skillsRef()
          .getSkillInfos()
          .map((skill) => ({
            name: skill.name,
            description: skill.description,
            ...(skill.pluginId ? { pluginId: skill.pluginId } : {}),
            ...(skill.path ? { path: skill.path } : {}),
            ...(skill.version ? { version: skill.version } : {}),
            ...(skill.tags.length > 0 ? { tags: skill.tags } : {}),
            ...(skill.capabilities.length > 0
              ? { capabilities: skill.capabilities }
              : {}),
          }));
        resource.publish();
        return stateOf().catalog;
      }
      throw new CallFailure('failed', 'agent runtime 未启动');
    },
  });
}

// ─── tools ───────────────────────────────────────────────────

export function defineToolsResource(
  registry: DomainRegistry,
  tools: ToolSurface,
): void {
  const resource = registry.define('agent').resource('tools');
  resource.snapshot(() => tools.list());
}

// ─── prompts ─────────────────────────────────────────────────

export interface PromptInfo {
  name: string;
  description: string;
  path?: string;
}

export interface PromptsState {
  prompts: PromptInfo[];
}

export function createPromptsState(): PromptsState {
  return { prompts: [] };
}

export function definePromptsResource(
  registry: DomainRegistry,
  state: PromptsState,
  host?: () => SessionAgent | null,
): void {
  const resource = registry.define('agent').resource('prompts');
  resource.snapshot(() => state.prompts);
  resource.command('reload', {
    summary: '重新加载提示模板',
    args: {},
    run: async () => {
      const runtime = host?.();
      if (runtime) {
        await runtime.reloadResources();
        state.prompts = runtime.getLoadedResources().prompts.map((item) => ({
          name: item.name,
          description: '',
          path: item.path,
        }));
        resource.publish();
        return state.prompts;
      }
      throw new CallFailure('failed', 'agent runtime 未启动');
    },
  });
}

// ─── themes ──────────────────────────────────────────────────

export interface ThemeInfo {
  id: string;
  label: string;
  path?: string;
}

export interface ThemesState {
  themes: ThemeInfo[];
}

export function createThemesState(): ThemesState {
  return { themes: [] };
}

export function defineThemesResource(
  registry: DomainRegistry,
  state: ThemesState,
  host?: () => SessionAgent | null,
): void {
  const resource = registry.define('agent').resource('themes');
  resource.snapshot(() => state.themes);
  resource.command('reload', {
    summary: '重新加载主题',
    args: {},
    run: async () => {
      const runtime = host?.();
      if (runtime) {
        await runtime.reloadResources();
        state.themes = runtime.getLoadedResources().themes.map((item) => ({
          id: item.name,
          label: item.name,
          path: item.path,
        }));
        resource.publish();
        return state.themes;
      }
      throw new CallFailure('failed', 'agent runtime 未启动');
    },
  });
}

// ─── thinking ────────────────────────────────────────────────

export interface ThinkingState {
  level: string | null;
  levels: string[];
}

export function createThinkingState(): ThinkingState {
  return { level: null, levels: [] };
}

// ─── extensions ──────────────────────────────────────────────

export interface ExtensionInfo {
  id: string;
  source: string;
}

export interface ExtensionsState {
  list: ExtensionInfo[];
  errors: string[];
  configured: Array<{ source: string; scope: string; installedPath?: string }>;
  catalog: Array<{
    name: string;
    description: string;
    author: string;
    types: string[];
    downloads: number;
    updatedAt: number;
    installSource: string;
  }>;
}

export function createExtensionsState(): ExtensionsState {
  return { list: [], errors: [], configured: [], catalog: [] };
}

export interface PackageController {
  searchCatalog(input: {
    query?: string;
    type?: string;
    page?: number;
  }): Promise<{
    packages: ExtensionsState['catalog'];
    total: number;
    page: number;
    pageSize: number;
  }>;
  install(name: string): Promise<void>;
  remove(
    source: string,
    scope: 'user' | 'project',
  ): Promise<{ removed: boolean }>;
  listConfigured(): Array<{
    source: string;
    scope: 'user' | 'project';
    installedPath?: string;
  }>;
}

export function defineExtensionsResource(
  registry: DomainRegistry,
  state: ExtensionsState,
  host?: () => SessionAgent | null,
  packages?: () => PackageController | null,
): void {
  const domain = registry.define('agent');
  const resource = domain.resource('extensions');
  resource.snapshot(() => ({
    list: state.list,
    errors: state.errors,
    configured: state.configured,
    catalog: state.catalog,
  }));
  resource.command('reload', {
    summary: '重新加载扩展',
    args: {},
    run: async () => {
      const runtime = host?.();
      if (runtime) {
        await runtime.reloadResources();
        const loaded = runtime.getLoadedResources();
        state.list = loaded.extensions.map((extension) => ({
          id: extension.path,
          source: extension.path,
        }));
        state.errors = loaded.errors.map((error) => error.message);
        state.configured = packages?.()?.listConfigured() ?? [];
        resource.publish();
        return null;
      }
      throw new CallFailure('failed', 'agent runtime 未启动');
    },
  });
  resource.command('catalog', {
    summary: '搜索扩展目录',
    args: {},
    run: async (input) => {
      const service = packages?.();
      if (!service) throw new CallFailure('failed', '扩展目录未接入');
      const result = await service.searchCatalog({
        ...(typeof input.query === 'string' ? { query: input.query } : {}),
        ...(typeof input.type === 'string' ? { type: input.type } : {}),
        ...(typeof input.page === 'number' ? { page: input.page } : {}),
      });
      state.catalog = result.packages;
      resource.publish();
      return result;
    },
  });
  resource.command('install', {
    summary: '安装扩展包',
    args: { name: { type: 'string', required: true } },
    run: async (input) => {
      const service = packages?.();
      if (!service) throw new CallFailure('failed', '扩展安装未接入');
      await service.install(String(input.name));
      state.configured = service.listConfigured();
      resource.publish();
      return null;
    },
  });
  resource.command('remove', {
    summary: '卸载扩展包',
    args: {
      source: { type: 'string', required: true },
      scope: { enum: ['user', 'project'] },
    },
    run: async (input) => {
      const service = packages?.();
      if (!service) throw new CallFailure('failed', '扩展卸载未接入');
      const result = await service.remove(
        String(input.source),
        input.scope === 'project' ? 'project' : 'user',
      );
      state.configured = service.listConfigured();
      resource.publish();
      return result;
    },
  });
}
