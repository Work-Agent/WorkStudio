/**
 * Ask Card 结算（architecture.md §6.3）。
 *
 * 一次一卡、幂等结算、fail-closed：跳过 / 超时 / 取消都不伪造默认答案，
 * 只如实回报 status 与已答题。提问状态不进持久化，真相在 pi 会话记录里。
 */
import type {
  AskAnswer,
  AskRequest,
  PendingAsk,
  AskStatus,
} from '../../../../shared/types.ts';

/** 默认等待上限：防止 turn 永久挂在等人上。 */
export const DEFAULT_ASK_TIMEOUT_MS = 10 * 60 * 1000;

/** 硬闸门：一卡最多几题、每题几个选项（与提示词规则一致）。 */
export const ASK_MAX_QUESTIONS = 4;
export const ASK_MIN_OPTIONS = 2;
export const ASK_MAX_OPTIONS = 6;

/** 请求形状与硬上限；返回错误文案，null 表示通过。 */
export function validateAskRequest(request: AskRequest): string | null {
  const questions = request.questions ?? [];
  if (questions.length === 0) return 'ask-invalid：至少需要一题';
  if (questions.length > ASK_MAX_QUESTIONS) {
    return `ask-invalid：一次最多 ${ASK_MAX_QUESTIONS} 题`;
  }
  const ids = new Set<string>();
  for (const question of questions) {
    if (!question.id || !question.title) {
      return 'ask-invalid：每题需要 id 与题干';
    }
    if (ids.has(question.id)) return `ask-invalid：题 id 重复：${question.id}`;
    ids.add(question.id);
    const count = question.options?.length ?? 0;
    if (count < ASK_MIN_OPTIONS || count > ASK_MAX_OPTIONS) {
      return `ask-invalid：每题 ${ASK_MIN_OPTIONS}–${ASK_MAX_OPTIONS} 个选项（${question.id}）`;
    }
    for (const option of question.options) {
      if (!option.value || !option.label) {
        return `ask-invalid：选项需要 value 与 label（${question.id}）`;
      }
    }
  }
  return null;
}

interface Pending {
  id: string;
  workspaceId: string;
  request: AskRequest;
  createdAt: number;
  expiresAt: number | null;
  resolve: (answer: AskAnswer) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  settled: boolean;
}

export interface AskHostOptions {
  /** 卡片出现 / 结算后通知宿主重发快照（会话资源）。 */
  onChange: (workspaceId: string) => void;
}

/** 同一域连续被跳过几次后本轮不再问（防追着问）。 */
export const ASK_SKIP_LIMIT = 2;

export class AskHost {
  private readonly byId = new Map<string, Pending>();
  private readonly byWorkspace = new Map<string, string>();
  /** `${workspaceId}|${域或技能}` → 连续被跳过次数；一轮开始时清零。 */
  private readonly skips = new Map<string, number>();
  private seq = 0;

  constructor(private readonly options: AskHostOptions) {}

  private muteKey(workspaceId: string, request: AskRequest): string {
    const scope = request.about?.domain ?? request.about?.skill ?? '';
    return `${workspaceId}|${scope}`;
  }

  /** 新一轮开始：跳过计数清零。 */
  reset(workspaceId: string): void {
    for (const key of this.skips.keys()) {
      if (key.startsWith(`${workspaceId}|`)) this.skips.delete(key);
    }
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
    };
  }

  /**
   * 发起一次提问；返回的 Promise 在作答 / 跳过 / 委托 / 取消 / 超时后兑现。
   * 同一工作区已有待答卡时立即失败：不排队、不覆盖。
   */
  open(workspaceId: string, request: AskRequest): Promise<AskAnswer> {
    if (this.byWorkspace.has(workspaceId)) {
      return Promise.reject(new Error('ask-busy：同一会话已有待答卡'));
    }
    const skips = this.skips.get(this.muteKey(workspaceId, request)) ?? 0;
    if (skips >= ASK_SKIP_LIMIT) {
      return Promise.reject(
        new Error(`ask-muted：该域本轮已连续跳过 ${skips} 次，改用技能默认值`),
      );
    }
    const id = `ask-${workspaceId}-${++this.seq}`;
    const timeoutMs = request.timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS;
    const createdAt = Date.now();
    return new Promise<AskAnswer>((resolve) => {
      const entry: Pending = {
        id,
        workspaceId,
        request,
        createdAt,
        expiresAt: timeoutMs > 0 ? createdAt + timeoutMs : null,
        resolve,
        timer: undefined,
        settled: false,
      };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(
          () => this.settle(id, 'timeout', []),
          timeoutMs,
        );
      }
      this.byId.set(id, entry);
      this.byWorkspace.set(workspaceId, id);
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
    for (const id of this.byId.keys()) this.settle(id, 'cancelled', []);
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
    this.byId.delete(id);
    if (this.byWorkspace.get(entry.workspaceId) === id) {
      this.byWorkspace.delete(entry.workspaceId);
    }
    const key = this.muteKey(entry.workspaceId, entry.request);
    if (status === 'skipped') {
      this.skips.set(key, (this.skips.get(key) ?? 0) + 1);
    } else if (status === 'answered') {
      this.skips.delete(key);
    }
    this.options.onChange(entry.workspaceId);
    entry.resolve({ status, answers });
  }
}
