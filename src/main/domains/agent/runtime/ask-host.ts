/**
 * Ask Card 结算（architecture.md §6.3；协议见 docs/p-1-baseline.md 冻结记录）。
 *
 * 一次一卡、幂等结算、fail-closed：跳过 / 超时 / 取消都不伪造默认答案，
 * 只如实回报 status 与已答题。提问状态不进持久化，真相在 pi 会话记录里。
 *
 * Host 只管理进入 Pending 后的交互生命周期（五类终态）；校验与闸门失败由
 * Tool Result 层返回 rejected，不创建 Pending、不经过 settle。
 */
import type {
  AskAnswer,
  AskRejectReason,
  AskRequest,
  AskScope,
  AskStatus,
  PendingAsk,
} from '../../../../shared/types.ts';
import type { AskMetricInput } from './agent-metrics.ts';

/** 默认等待上限：防止 turn 永久挂在等人上。 */
export const DEFAULT_ASK_TIMEOUT_MS = 10 * 60 * 1000;
/** 允许的超时上下限：模型不能通过 0 / 负数 / NaN 关掉超时。 */
export const ASK_TIMEOUT_MIN_MS = 1000;
export const ASK_TIMEOUT_MAX_MS = 60 * 60 * 1000;

/** 硬闸门：一卡最多几题、每题几个选项（与提示词规则一致）。 */
export const ASK_MAX_QUESTIONS = 4;
export const ASK_MIN_OPTIONS = 2;
export const ASK_MAX_OPTIONS = 6;
/** 题 id / 题干长度上限：避免日志与卡片被超长文本挤爆。 */
export const ASK_MAX_QUESTION_ID_CHARS = 64;
export const ASK_MAX_QUESTION_TITLE_CHARS = 200;

/** 工具层的结构化拒绝：只表达“没有进入 Pending”，不参与 Host 状态机。 */
export class AskRejectedError extends Error {
  constructor(
    readonly reason: AskRejectReason,
    message: string,
  ) {
    super(message);
    this.name = 'AskRejectedError';
  }
}

/** 请求形状与硬上限；返回错误文案，null 表示通过。 */
export function validateAskRequest(request: AskRequest): string | null {
  if (!request || typeof request !== 'object') {
    return 'ask-invalid：请求需要是对象';
  }
  const questions = request.questions;
  if (!Array.isArray(questions)) return 'ask-invalid：questions 必须是数组';
  if (questions.length === 0) return 'ask-invalid：至少需要一题';
  if (questions.length > ASK_MAX_QUESTIONS) {
    return `ask-invalid：一次最多 ${ASK_MAX_QUESTIONS} 题`;
  }
  const ids = new Set<string>();
  for (const question of questions) {
    const id = typeof question?.id === 'string' ? question.id.trim() : '';
    const title =
      typeof question?.title === 'string' ? question.title.trim() : '';
    if (!id || !title) {
      return 'ask-invalid：每题需要 id 与题干';
    }
    if (id.length > ASK_MAX_QUESTION_ID_CHARS) {
      return `ask-invalid：题 id 过长（上限 ${ASK_MAX_QUESTION_ID_CHARS}）：${id.slice(0, 16)}…`;
    }
    if (title.length > ASK_MAX_QUESTION_TITLE_CHARS) {
      return `ask-invalid：题干过长（上限 ${ASK_MAX_QUESTION_TITLE_CHARS}）：${id}`;
    }
    if (ids.has(id)) return `ask-invalid：题 id 重复：${id}`;
    ids.add(id);
    if (!Array.isArray(question.options)) {
      return `ask-invalid：options 必须是数组（${id}）`;
    }
    const count = question.options.length;
    if (count < ASK_MIN_OPTIONS || count > ASK_MAX_OPTIONS) {
      return `ask-invalid：每题 ${ASK_MIN_OPTIONS}–${ASK_MAX_OPTIONS} 个选项（${id}）`;
    }
    const values = new Set<string>();
    for (const option of question.options) {
      const value =
        typeof option?.value === 'string' ? option.value.trim() : '';
      const label =
        typeof option?.label === 'string' ? option.label.trim() : '';
      if (!value || !label) {
        return `ask-invalid：选项需要 value 与 label（${id}）`;
      }
      if (values.has(value)) {
        return `ask-invalid：选项 value 重复：${value}（${id}）`;
      }
      values.add(value);
    }
  }
  if (request.timeoutMs !== undefined) {
    const timeout = request.timeoutMs;
    if (
      typeof timeout !== 'number' ||
      !Number.isInteger(timeout) ||
      timeout < ASK_TIMEOUT_MIN_MS ||
      timeout > ASK_TIMEOUT_MAX_MS
    ) {
      return `ask-invalid：timeoutMs 必须是 ${ASK_TIMEOUT_MIN_MS}–${ASK_TIMEOUT_MAX_MS} 的整数`;
    }
  }
  return null;
}

/** 规范化请求：拷贝一份，避免调用方在打开后改原对象影响待答卡。 */
function normalizeRequest(request: AskRequest): AskRequest {
  return structuredClone(request);
}

interface Pending {
  id: string;
  workspaceId: string;
  request: AskRequest;
  scope: AskScope;
  turnId?: string;
  createdAt: number;
  expiresAt: number | null;
  resolve: (answer: AskAnswer) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  signal?: AbortSignal;
  onAbort?: () => void;
  settled: boolean;
}

export interface AskHostOptions {
  /** 卡片出现 / 结算后通知宿主重发快照（会话资源）。 */
  onChange: (workspaceId: string) => void;
  /** 结构化运行事件：只含事件名、技能 id、原因与耗时，不含题干与答案。 */
  onEvent?: (input: AskMetricInput) => void;
}

export interface AskOpenOptions {
  /** 回合取消 / 中止时随 Tool AbortSignal 一起结算为 cancelled。 */
  signal?: AbortSignal;
  /** 当前回合 id：Runtime 从会话上下文取，用于 Turn 级提问次数限制。 */
  turnId?: string;
  /** 已解析出的提问归属（技能 / 插件域）；只用于跳过计数分桶。 */
  scope?: { skillId?: string; domain?: string };
}

/** 同一域连续被跳过几次后本轮不再问（防追着问）。 */
export const ASK_SKIP_LIMIT = 2;

export class AskHost {
  private readonly byId = new Map<string, Pending>();
  private readonly byWorkspace = new Map<string, string>();
  /** `${workspaceId}|${skillId或domain}` → 连续被跳过次数；一轮开始时清零。 */
  private readonly skips = new Map<string, number>();
  /** 每工作区当前回合的提问计数；与 Pending、Skip 各自独立。 */
  private readonly turns = new Map<
    string,
    { turnId: string; askCount: number }
  >();
  private seq = 0;

  constructor(private readonly options: AskHostOptions) {}

  private emit(input: AskMetricInput): void {
    this.options.onEvent?.(input);
  }

  private muteKey(
    workspaceId: string,
    scope: { skillId?: string; domain?: string } | undefined,
  ): string {
    const bucket = scope?.skillId ?? scope?.domain ?? '';
    return `${workspaceId}|${bucket}`;
  }

  private clearSkips(workspaceId: string): void {
    for (const key of this.skips.keys()) {
      if (key.startsWith(`${workspaceId}|`)) this.skips.delete(key);
    }
  }

  /** 新一轮开始：跳过计数清零（Turn State 由 beginTurn / endTurn 单独管理）。 */
  reset(workspaceId: string): void {
    this.clearSkips(workspaceId);
  }

  /** 开启回合：回合变化时重置 askCount；同一回合重复调用无效果。 */
  beginTurn(workspaceId: string, turnId: string): void {
    if (this.turns.get(workspaceId)?.turnId === turnId) return;
    this.turns.set(workspaceId, { turnId, askCount: 0 });
  }

  /** 回合结束：释放该回合的 Turn Ask State（不影响其他工作区）。 */
  endTurn(workspaceId: string, turnId?: string): void {
    const current = this.turns.get(workspaceId);
    if (!current) return;
    if (turnId && current.turnId !== turnId) return;
    this.turns.delete(workspaceId);
  }

  /** 当前待答卡（同一工作区最多一张）。 */
  pendingOf(workspaceId: string): PendingAsk | null {
    const id = this.byWorkspace.get(workspaceId);
    const entry = id ? this.byId.get(id) : null;
    if (!entry) return null;
    return {
      id: entry.id,
      workspaceId: entry.workspaceId,
      request: entry.request,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
      scope: entry.scope,
      ...(entry.turnId ? { turnId: entry.turnId } : {}),
    };
  }

  /**
   * 发起一次提问；返回的 Promise 在作答 / 跳过 / 委托 / 取消 / 超时后兑现。
   * 校验失败、Turn 重复提问、已有待答卡、静默中均以 AskRejectedError 拒绝，
   * 不创建 Pending。
   */
  open(
    workspaceId: string,
    request: AskRequest,
    options: AskOpenOptions = {},
  ): Promise<AskAnswer> {
    let normalized: AskRequest;
    try {
      normalized = normalizeRequest(request);
    } catch {
      this.emit({ event: 'rejected', reason: 'invalid' });
      return Promise.reject(
        new AskRejectedError('invalid', 'ask-invalid：请求无法规范化'),
      );
    }
    const problem = validateAskRequest(normalized);
    if (problem) {
      this.emit({
        event: 'rejected',
        reason: 'invalid',
        ...(options.scope?.skillId ? { skillId: options.scope.skillId } : {}),
      });
      return Promise.reject(new AskRejectedError('invalid', problem));
    }
    const skillId = options.scope?.skillId;
    const reject = (reason: AskRejectReason, message: string) => {
      this.emit({ event: 'rejected', reason, ...(skillId ? { skillId } : {}) });
      return Promise.reject(new AskRejectedError(reason, message));
    };
    const turnId = options.turnId;
    if (turnId) {
      this.beginTurn(workspaceId, turnId);
      const turn = this.turns.get(workspaceId);
      if (turn && turn.askCount >= 1) {
        return reject(
          'turn-ask-limit',
          'ask-rejected：本轮已发起过一次提问，先用已有答案或技能默认值继续',
        );
      }
    }
    if (this.byWorkspace.has(workspaceId)) {
      return reject('pending-conflict', 'ask-busy：同一会话已有待答卡');
    }
    const skips = this.skips.get(this.muteKey(workspaceId, options.scope)) ?? 0;
    if (skips >= ASK_SKIP_LIMIT) {
      return reject(
        'muted',
        `ask-muted：该域本轮已连续跳过 ${skips} 次，改用技能默认值`,
      );
    }
    if (options.signal?.aborted) {
      this.emit({
        event: 'cancelled',
        ...(skillId ? { skillId } : {}),
        waitMs: 0,
      });
      return Promise.resolve({ status: 'cancelled', answers: [] });
    }
    const id = `ask-${workspaceId}-${++this.seq}`;
    const timeoutMs = normalized.timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS;
    const createdAt = Date.now();
    const scope: AskScope = {
      workspaceId,
      ...(turnId ? { turnId } : {}),
      ...(options.scope?.skillId ? { skillId: options.scope.skillId } : {}),
      ...(options.scope?.domain ? { domain: options.scope.domain } : {}),
    };
    return new Promise<AskAnswer>((resolve) => {
      const entry: Pending = {
        id,
        workspaceId,
        request: normalized,
        scope,
        ...(turnId ? { turnId } : {}),
        createdAt,
        expiresAt: createdAt + timeoutMs,
        resolve,
        timer: undefined,
        settled: false,
      };
      if (options.signal) {
        entry.signal = options.signal;
        entry.onAbort = () => this.settle(id, 'cancelled', []);
        entry.signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      entry.timer = setTimeout(() => this.settle(id, 'timeout', []), timeoutMs);
      this.byId.set(id, entry);
      this.byWorkspace.set(workspaceId, id);
      if (turnId) {
        const turn = this.turns.get(workspaceId);
        if (turn) turn.askCount += 1;
      }
      this.emit({
        event: 'opened',
        ...(skillId ? { skillId } : {}),
      });
      this.options.onChange(workspaceId);
    });
  }

  /**
   * 人作答。`answers` 只含真正答过的题；跳过 / 委托时缺失即缺失。
   * 已结算的 id 再应答视为非法，不产生第二次结算。
   */
  answer(
    workspaceId: string,
    input: {
      id: string;
      status: AskStatus;
      answers: AskAnswer['answers'];
    },
  ): void {
    const entry = this.byId.get(input.id);
    if (!entry || entry.workspaceId !== workspaceId) {
      throw new Error(`待答卡不存在：${input.id}`);
    }
    if (entry.settled) throw new Error(`待答卡已结束：${input.id}`);
    this.settle(input.id, input.status, input.answers);
  }

  /** 中断：用户停止回合、关闭会话或窗口时按取消结算。 */
  cancel(workspaceId: string): void {
    const id = this.byWorkspace.get(workspaceId);
    if (id) this.settle(id, 'cancelled', []);
  }

  cancelAll(): void {
    for (const id of [...this.byId.keys()]) this.settle(id, 'cancelled', []);
  }

  /** 工作区关闭：清理待答卡、跳过计数与 Turn State，避免状态残留。 */
  disposeWorkspace(workspaceId: string): void {
    this.cancel(workspaceId);
    this.clearSkips(workspaceId);
    this.turns.delete(workspaceId);
  }

  /** 模块卸载：清理全部工作区状态。 */
  disposeAll(): void {
    this.cancelAll();
    this.skips.clear();
    this.turns.clear();
  }

  private settle(
    id: string,
    status: AskStatus,
    answers: AskAnswer['answers'],
  ): void {
    const entry = this.byId.get(id);
    if (!entry || entry.settled) return;
    entry.settled = true;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
    this.byId.delete(id);
    if (this.byWorkspace.get(entry.workspaceId) === id) {
      this.byWorkspace.delete(entry.workspaceId);
    }
    const key = this.muteKey(entry.workspaceId, entry.scope);
    if (status === 'skipped') {
      this.skips.set(key, (this.skips.get(key) ?? 0) + 1);
    } else if (status === 'answered') {
      this.skips.delete(key);
    }
    this.emit({
      event: status,
      ...(entry.scope.skillId ? { skillId: entry.scope.skillId } : {}),
      waitMs: Math.max(0, Date.now() - entry.createdAt),
    });
    this.options.onChange(entry.workspaceId);
    entry.resolve({ status, answers });
  }
}
