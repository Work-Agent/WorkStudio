/**
 * 授权审计：结构化日志行，不落参数原文。
 *
 * 只记录事件、工作区、会话、命令地址、请求范围与决定；
 * 写日志失败不影响授权流程。
 */

import { createLog } from '../../log.ts';

export type PermissionAuditEvent =
  | 'requested'
  | 'approved'
  | 'denied'
  | 'timeout'
  | 'busy'
  | 'invalid'
  | 'cancelled'
  | 'revoked';

export interface PermissionAuditInfo {
  workspaceId: string;
  sessionId?: string;
  /** domain/resource/action */
  command?: string;
  scope?: string;
  decision?: string;
  detail?: string;
}

export function auditPermission(
  event: PermissionAuditEvent,
  info: PermissionAuditInfo,
): void {
  try {
    const fields = Object.entries(info)
      .filter(([, value]) => value !== undefined && value !== '')
      .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
      .join(' ');
    createLog('agent:permission').info(`${event} ${fields}`.trim());
  } catch {
    // 审计失败不能阻断授权。
  }
}
