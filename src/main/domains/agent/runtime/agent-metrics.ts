/**
 * Skill / Ask 运行指标（docs/p-1-baseline.md 冻结记录；设计文档 §9）。
 *
 * 只记结构化、最小化的计数与耗时：不记题干、选项、答案或业务内容。
 * 指标驻留内存，随模块生命周期清零；通过只读资源对外暴露。
 */

export type AskMetricEvent =
  | 'opened'
  | 'answered'
  | 'skipped'
  | 'delegated'
  | 'cancelled'
  | 'timeout'
  | 'rejected';

export interface AskMetricInput {
  event: AskMetricEvent;
  /** 解析后的技能 id（可选）：用于识别提问过多的技能。 */
  skillId?: string;
  /** rejected 的原因（invalid / not-allowed / turn-ask-limit / ...）。 */
  reason?: string;
  /** 卡片从打开到结算的等待时长（毫秒）。 */
  waitMs?: number;
}

interface AskSkillCounts {
  opened: number;
  answered: number;
  skipped: number;
  delegated: number;
  cancelled: number;
  timeout: number;
}

export interface AskMetricsView {
  opened: number;
  answered: number;
  skipped: number;
  delegated: number;
  cancelled: number;
  timeout: number;
  rejected: number;
  rejectedByReason: Record<string, number>;
  bySkill: Record<string, AskSkillCounts>;
  averageWaitMs: number;
  /** 占已结算卡片（不含 opened / rejected）的比例。 */
  rates: {
    answered: number;
    skipped: number;
    delegated: number;
    cancelled: number;
    timeout: number;
  };
}

function emptyAskSkill(): AskSkillCounts {
  return {
    opened: 0,
    answered: 0,
    skipped: 0,
    delegated: 0,
    cancelled: 0,
    timeout: 0,
  };
}

export class AskMetrics {
  private counts = {
    opened: 0,
    answered: 0,
    skipped: 0,
    delegated: 0,
    cancelled: 0,
    timeout: 0,
    rejected: 0,
  };
  private rejectedByReason: Record<string, number> = {};
  private bySkill: Record<string, AskSkillCounts> = {};
  private waitMs = 0;
  private waitSamples = 0;

  record(input: AskMetricInput): void {
    if (input.event === 'rejected') {
      this.counts.rejected += 1;
      const reason = input.reason ?? 'unknown';
      this.rejectedByReason[reason] = (this.rejectedByReason[reason] ?? 0) + 1;
      return;
    }
    if (input.event === 'opened') this.counts.opened += 1;
    else this.counts[input.event] += 1;

    if (typeof input.waitMs === 'number' && Number.isFinite(input.waitMs)) {
      this.waitMs += Math.max(0, input.waitMs);
      this.waitSamples += 1;
    }
    if (input.skillId) {
      const row = (this.bySkill[input.skillId] ??= emptyAskSkill());
      row[input.event] += 1;
    }
  }

  snapshot(): AskMetricsView {
    const settled =
      this.counts.answered +
      this.counts.skipped +
      this.counts.delegated +
      this.counts.cancelled +
      this.counts.timeout;
    const rate = (value: number): number =>
      settled === 0 ? 0 : Number((value / settled).toFixed(4));
    const bySkill: Record<string, AskSkillCounts> = {};
    for (const [skillId, counts] of Object.entries(this.bySkill)) {
      bySkill[skillId] = { ...counts };
    }
    return {
      ...this.counts,
      rejectedByReason: { ...this.rejectedByReason },
      bySkill,
      averageWaitMs:
        this.waitSamples === 0 ? 0 : Math.round(this.waitMs / this.waitSamples),
      rates: {
        answered: rate(this.counts.answered),
        skipped: rate(this.counts.skipped),
        delegated: rate(this.counts.delegated),
        cancelled: rate(this.counts.cancelled),
        timeout: rate(this.counts.timeout),
      },
    };
  }

  reset(): void {
    this.counts = {
      opened: 0,
      answered: 0,
      skipped: 0,
      delegated: 0,
      cancelled: 0,
      timeout: 0,
      rejected: 0,
    };
    this.rejectedByReason = {};
    this.bySkill = {};
    this.waitMs = 0;
    this.waitSamples = 0;
  }
}

export type SkillMetricEvent =
  | 'activated'
  | 'deactivated'
  | 'activation_failed'
  | 'resource_loaded'
  | 'resource_load_failed';

export interface SkillMetricInput {
  event: SkillMetricEvent;
  skillId?: string;
  /** 加载 / 激活耗时（毫秒）；只给 activated / resource_loaded 记样本。 */
  durationMs?: number;
  /** 失败码（resource_load_failed 时使用）。 */
  failureCode?: string;
}

export interface SkillMetricsView {
  events: {
    activated: number;
    deactivated: number;
    activation_failed: number;
    resource_loaded: number;
    resource_load_failed: number;
  };
  bySkill: Record<string, { activated: number; deactivated: number }>;
  averageLoadMs: number;
  loadSamples: number;
  /** 最近一次构建的结构化技能 Prompt 上下文字符数（Token 粗略代理）。 */
  promptContextChars: number;
}

export class SkillMetrics {
  private events = {
    activated: 0,
    deactivated: 0,
    activation_failed: 0,
    resource_loaded: 0,
    resource_load_failed: 0,
  };
  private bySkill: Record<string, { activated: number; deactivated: number }> =
    {};
  private loadMs = 0;
  private loadSamples = 0;
  private promptContextChars = 0;

  record(input: SkillMetricInput): void {
    this.events[input.event] += 1;
    if (input.event === 'activated' || input.event === 'deactivated') {
      if (input.skillId) {
        const row = (this.bySkill[input.skillId] ??= {
          activated: 0,
          deactivated: 0,
        });
        row[input.event] += 1;
      }
    }
    if (
      (input.event === 'activated' || input.event === 'resource_loaded') &&
      typeof input.durationMs === 'number' &&
      Number.isFinite(input.durationMs)
    ) {
      this.loadMs += Math.max(0, input.durationMs);
      this.loadSamples += 1;
    }
  }

  /** 记录当前结构化技能 Prompt 上下文的字符数（Token 代理指标）。 */
  recordPromptContextChars(chars: number): void {
    this.promptContextChars = Math.max(0, Math.round(chars));
  }

  snapshot(): SkillMetricsView {
    return {
      events: { ...this.events },
      bySkill: Object.fromEntries(
        Object.entries(this.bySkill).map(([id, row]) => [id, { ...row }]),
      ),
      averageLoadMs:
        this.loadSamples === 0 ? 0 : Math.round(this.loadMs / this.loadSamples),
      loadSamples: this.loadSamples,
      promptContextChars: this.promptContextChars,
    };
  }

  reset(): void {
    this.events = {
      activated: 0,
      deactivated: 0,
      activation_failed: 0,
      resource_loaded: 0,
      resource_load_failed: 0,
    };
    this.bySkill = {};
    this.loadMs = 0;
    this.loadSamples = 0;
    this.promptContextChars = 0;
  }
}
