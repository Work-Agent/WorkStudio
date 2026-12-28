/**
 * 主进程跨层契约：结果、变更、来源。
 *
 * 线级类型来自 @work-studio/sdk；
 * 具体传输（ipcMain / preload / net）不进入契约。
 */

import type {
  CallErrorCode,
  CallResult,
  ChangeType,
  CommandDenialDetails,
} from '@work-studio/sdk';
export type {
  CallError,
  CallErrorCode,
  CallResult,
  ChangeType,
  CommandDenialDetails,
  CommandDenialReason,
  DomainUpdate,
  GrantScope,
} from '@work-studio/sdk';

/** 系统视图种类：内容页统一归 page。 */
export type ViewType =
  | 'shell'
  | 'assistant'
  | 'overlay'
  | 'capture'
  | 'page'
  | 'web';

/** 请求来源：由主进程按发送方判定，页面不能自行声明。 */
export type Origin =
  | {
      type: 'view';
      viewId: string;
      viewType: ViewType;
      /** 视图所属工作区；由 ShellHost 按窗口登记，页面不能声明。 */
      workspaceId?: string;
      /** 插件视图所属插件；由 URL（plugin://<id>/...）推导，不读取入参。 */
      pluginId?: string;
      /** 内容页打开的那个资源；同样只从 URL 推导，页面改不了。 */
      ref?: string;
    }
  | { type: 'service'; id: string }
  | {
      type: 'tool';
      name: string;
      /** 已激活的插件技能所属插件：引擎命令的开关。 */
      skills?: readonly string[];
      /** 发起调用的会话属于哪个工作区：工具没有页面，由会话注入。 */
      workspaceId?: string;
      /** 发起调用的助手会话真实 id（会话文件头中的 id，不是会话地址键）：插件命令据此定位当前对话。 */
      sessionId?: string;
    };

export interface ChangeEvent {
  ref: string;
  type: ChangeType;
}

export const EXIT_CODE: Record<CallErrorCode, number> = {
  failed: 1,
  denied: 1,
  invalid: 2,
  unknown: 3,
  not_found: 3,
};

export function exitCodeOf(code: CallErrorCode): number {
  return EXIT_CODE[code];
}

export class CallFailure extends Error {
  readonly code: CallErrorCode;
  readonly details?: CommandDenialDetails;

  constructor(
    code: CallErrorCode,
    message: string,
    details?: CommandDenialDetails,
  ) {
    super(message);
    this.name = 'CallFailure';
    this.code = code;
    this.details = details;
  }
}

export function failure(
  code: CallErrorCode,
  message: string,
  details?: CommandDenialDetails,
): CallResult<never> {
  return {
    ok: false,
    error: details ? { code, message, details } : { code, message },
  };
}

export function errorResult(error: unknown): CallResult<never> {
  if (error instanceof CallFailure) {
    return failure(error.code, error.message, error.details);
  }
  return failure(
    'failed',
    error instanceof Error ? error.message : String(error),
  );
}

/** 结构已就位、实现尚待迁移的显式出口。 */
export function notImplemented(name: string): never {
  throw new CallFailure('failed', `${name} 尚未实现`);
}
