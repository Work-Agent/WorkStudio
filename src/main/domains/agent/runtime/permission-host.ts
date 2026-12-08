/**
 * 命令授权卡结算。
 *
 * 与 Ask Card 分开：这里只确认「是否允许执行」，不向模型收集参数。
 * 一次一工作区、幂等结算、fail-closed：超时 / 取消都按拒绝处理。
 */

import type {
  PendingPermission,
  PermissionDecision,
  PermissionRequest,
} from '../../../../shared/types.ts';
import { CallFailure } from '../../../contract.ts';
import { grantWithin } from '../../../registry/command.ts';
import { auditPermission } from '../permission-audit.ts';

/** 默认等待上限：与 Ask Card 一致。 */
export const DEFAULT_PERMISSION_TIMEOUT_MS = 10 * 60 * 1000;

export interface PermissionOpenInput {
  /** 触发本次授权的助手会话（会话地址键）。 */
  sessionId: string;
  toolCallId?: string;
  commandSignature: string;
  pluginVersion?: string;
  request: PermissionRequest;
}

export interface PermissionHostOptions {
  /** 卡片出现 / 结算后通知宿主重发快照（会话资源）。 */
  onChange: (workspaceId: string) => void;
  now?: () => number;
  timeoutMs?: number;
}

interface PendingEntry extends PendingPermission {
  resolve: (decision: PermissionDecision) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  settled: boolean;
}

export class PermissionHost {
  private readonly byId = new Map<string, PendingEntry>();
  private readonly byWorkspace = new Map<string, string>();
  private seq = 0;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(private readonly options: PermissionHostOptions) {
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
  }

  /** 当前待确认卡（同一工作区最多一张）。 */
  pendingOf(workspaceId: string): PendingPermission | null {
    const id = this.byWorkspace.get(workspaceId);
    const entry = id ? this.byId.get(id) : null;
    if (!entry) return null;
    return {
      id: entry.id,
      workspaceId: entry.workspaceId,
      sessionId: entry.sessionId,
      ...(entry.toolCallId ? { toolCallId: entry.toolCallId } : {}),
      commandSignature: entry.commandSignature,
      ...(entry.pluginVersion !== undefined
        ? { pluginVersion: entry.pluginVersion }
        : {}),
      request: entry.request,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
    };
  }

  /**
   * 发起一次确认；返回的 Promise 在用户选择 / 取消 / 超时后兑现。
   * 同一工作区已有待确认卡时立即失败：不排队、不覆盖。
   */
  open(
    workspaceId: string,
    input: PermissionOpenInput,
  ): Promise<PermissionDecision> {
    if (this.byWorkspace.has(workspaceId)) {
      auditPermission('busy', {
        workspaceId,
        command: commandOf(input.request),
      });
      return Promise.reject(
        new Error('permission-busy：同一工作区已有待确认授权卡'),
      );
    }
    const id = `perm-${workspaceId}-${++this.seq}`;
    const createdAt = this.now();
    const expiresAt = this.timeoutMs > 0 ? createdAt + this.timeoutMs : null;
    const request: PermissionRequest = { ...input.request, expiresAt };
    return new Promise<PermissionDecision>((resolve) => {
      const entry: PendingEntry = {
        id,
        workspaceId,
        sessionId: input.sessionId,
        ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
        commandSignature: input.commandSignature,
        ...(input.pluginVersion !== undefined
          ? { pluginVersion: input.pluginVersion }
          : {}),
        request,
        createdAt,
        expiresAt,
        resolve,
        timer: undefined,
        settled: false,
      };
      if (expiresAt !== null) {
        entry.timer = setTimeout(() => {
          this.settle(entry, 'deny', 'timeout');
        }, this.timeoutMs);
      }
      this.byId.set(id, entry);
      this.byWorkspace.set(workspaceId, id);
      auditPermission('requested', {
        workspaceId,
        sessionId: input.sessionId,
        command: commandOf(request),
        scope: request.maxGrant,
      });
      this.options.onChange(workspaceId);
    });
  }

  /**
   * 人作答。只接受当前待确认卡；越权范围按 invalid 拒绝且卡片保持待答。
   */
  answer(
    workspaceId: string,
    input: { id: string; decision: PermissionDecision; sessionId: string },
  ): void {
    const entry = this.byId.get(input.id);
    if (!entry || entry.workspaceId !== workspaceId) {
      throw new CallFailure('not_found', `待确认授权不存在：${input.id}`);
    }
    if (entry.settled) {
      throw new CallFailure('invalid', `授权卡已结束：${input.id}`);
    }
    if (entry.sessionId !== input.sessionId) {
      throw new CallFailure('denied', '授权卡不属于当前会话');
    }
    if (
      input.decision !== 'deny' &&
      !grantWithin(input.decision, entry.request.maxGrant)
    ) {
      auditPermission('invalid', {
        workspaceId,
        sessionId: entry.sessionId,
        command: commandOf(entry.request),
        decision: input.decision,
      });
      throw new CallFailure('invalid', '授权范围超出命令上限');
    }
    this.settle(entry, input.decision, 'answered');
  }

  cancel(workspaceId: string): void {
    const id = this.byWorkspace.get(workspaceId);
    const entry = id ? this.byId.get(id) : null;
    if (entry) this.settle(entry, 'deny', 'cancelled');
  }

  /** 会话关闭 / 切换：只取消属于该会话的待确认卡。 */
  cancelSession(workspaceId: string, sessionId: string): void {
    const id = this.byWorkspace.get(workspaceId);
    const entry = id ? this.byId.get(id) : null;
    if (entry && entry.sessionId === sessionId) {
      this.settle(entry, 'deny', 'cancelled');
    }
  }

  cancelAll(): void {
    // settle 会删除当前项：Map 迭代器允许边迭代边删。
    for (const entry of this.byId.values()) {
      this.settle(entry, 'deny', 'cancelled');
    }
  }

  private settle(
    entry: PendingEntry,
    decision: PermissionDecision,
    reason: 'answered' | 'timeout' | 'cancelled',
  ): void {
    if (entry.settled) return;
    entry.settled = true;
    if (entry.timer) clearTimeout(entry.timer);
    this.byId.delete(entry.id);
    if (this.byWorkspace.get(entry.workspaceId) === entry.id) {
      this.byWorkspace.delete(entry.workspaceId);
    }
    auditPermission(
      decision === 'deny'
        ? reason === 'timeout'
          ? 'timeout'
          : 'denied'
        : 'approved',
      {
        workspaceId: entry.workspaceId,
        sessionId: entry.sessionId,
        command: commandOf(entry.request),
        decision,
        ...(reason === 'cancelled' ? { detail: 'cancelled' } : {}),
      },
    );
    this.options.onChange(entry.workspaceId);
    entry.resolve(decision);
  }
}

function commandOf(request: PermissionRequest): string {
  const { domain, resource, action } = request.command;
  return `${domain}/${resource}/${action}`;
}
