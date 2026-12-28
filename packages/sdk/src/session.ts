/**
 * 会话与模型契约：插件在会话两个关键节点接入，但不持有会话运行时。
 *
 * - 回合开始前：插件只读本轮请求，返回要注入本轮请求的系统上下文；
 * - 回合结束后：插件只拿到落盘后的会话标识，按需经 `sessions` 读取轨迹；
 * - 模型与凭证始终留在宿主：插件只能委托一次文本补全，拿不到密钥。
 */

import type { PluginScope } from './scope.ts';

/** 回合开始前的只读输入。 */
export interface PluginTurnStart {
  workspaceId: string;
  sessionId: string;
  /** 本轮会话是否已经落盘（草稿会话首轮可能还没有文件）。 */
  persisted: boolean;
  /** 用户本轮发出的原始文本（未展开技能命令）。 */
  prompt: string;
  /** 是否是一个全新会话的首轮。 */
  isNewSession: boolean;
}

/** 插件为当前回合提供的系统上下文。 */
export interface PluginTurnContext {
  title: string;
  content: string;
  /** 来源标识（例如技能名），仅用于标注与去重。 */
  source?: string;
}

export type PluginTurnEndReason = 'completed' | 'failed' | 'cancelled';

/** 回合结束事件：会话文件已写完本轮消息。 */
export interface PluginTurnEnd {
  workspaceId: string;
  sessionId: string;
  persisted: boolean;
  prompt: string;
  isNewSession: boolean;
  reason: PluginTurnEndReason;
}

export type PluginTraceBlock =
  | { type: 'text'; text: string }
  | {
      type: 'tool';
      toolName: string;
      args: unknown;
      result: string;
      status: 'done' | 'error' | 'interrupted';
    };

/** 会话轨迹消息：只含用户与助手文本、工具调用，不含思考与图片。 */
export interface PluginTraceMessage {
  role: 'user' | 'assistant';
  blocks: PluginTraceBlock[];
}

/** 会话摘要：供插件列出可提炼的会话（不含文件路径）。 */
export interface PluginSessionSummary {
  sessionId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
}

/** 读取轨迹时的可选限制。 */
export interface PluginTraceReadOptions {
  /** 最多读取最近多少条消息；缺省由宿主决定，超出宿主上限会截断。 */
  maxMessages?: number;
}

/** 分页读取完整轨迹时的可选参数。 */
export interface PluginTracePageOptions extends PluginTraceReadOptions {
  /** 上一页返回的 nextCursor；缺省从最早一条消息开始。 */
  cursor?: string;
}

/** 会话完整轨迹的一页，消息按时间从早到晚排列。 */
export interface PluginTracePage {
  messages: PluginTraceMessage[];
  /** 还有更晚的消息时返回，供下一次继续读取。 */
  nextCursor?: string;
  /** 当前会话可读取的消息总数（只读快照，可能随会话写入变化）。 */
  totalMessages: number;
}

/** 只读会话轨迹：按工作区与会话 id 读取。 */
export interface PluginSessions {
  /** 最多读取最近 maxMessages 条消息；缺省由宿主决定。 */
  messages(
    workspaceId: string,
    sessionId: string,
    options?: PluginTraceReadOptions,
  ): Promise<PluginTraceMessage[]>;
  /**
   * 分页读取完整会话轨迹：缺省从最早消息开始，按 nextCursor 向后翻页；
   * 每页消息的文本与工具块截断规则与 messages 一致。
   */
  messagesPage(
    workspaceId: string,
    sessionId: string,
    options?: PluginTracePageOptions,
  ): Promise<PluginTracePage>;
  /** 列出工作区内的会话摘要，按更新时间倒序。 */
  list(workspaceId: string): Promise<PluginSessionSummary[]>;
}

export type PluginModelThinkingLevel =
  | 'off'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

export interface PluginModelCompleteInput {
  system?: string;
  prompt: string;
  /** 指定供应商与模型；缺省用宿主当前可用模型。 */
  provider?: string;
  modelId?: string;
  /** 思考档位；缺省不指定，`off` 表示关闭思考，模型不支持关闭时退到最低支持档位。 */
  thinkingLevel?: PluginModelThinkingLevel;
  timeoutMs?: number;
}

/** 宿主代调模型：凭证与模型选择留在宿主，插件只拿补全文本。 */
export interface PluginModel {
  complete(input: PluginModelCompleteInput): Promise<string>;
}

/** 运行时技能目录变化后通知宿主重载并刷新技能清单。 */
export interface PluginSkills {
  refresh(workspaceId: string): Promise<void>;
}

/** 插件接入会话的钩子；钩子内抛错只记日志，不影响会话本身。 */
export interface PluginAgentHooks {
  beforeTurn?(
    input: PluginTurnStart,
    scope: PluginScope,
  ): PluginTurnContext[] | void | Promise<PluginTurnContext[] | void>;
  afterTurn?(event: PluginTurnEnd, scope: PluginScope): void | Promise<void>;
}

/**
 * 运行时技能目录：返回插件数据目录内、按工作区动态生成的技能根目录。
 *
 * 宿主会校验目录位于插件数据目录内且真实存在；目录里的技能按插件身份归因。
 */
export type PluginRuntimeSkillPaths = (
  workspaceId: string,
  scope: PluginScope,
) => string[];
