/**
 * 插件上下文：插件能拿到的全部。
 *
 * 没有绝对路径、没有进程对象、没有窗口；写与改只能通过命令，
 * 变更通过 changed 通知同一 ref 的所有订阅者。
 */

import type { ResourceAccess } from './access.ts';
import type { ChangeType } from './bridge.ts';
import type { PluginCredentials } from './credentials.ts';

export interface Log {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface PluginFs {
  read(ref: string): Promise<Uint8Array>;
  write(ref: string, bytes: Uint8Array): Promise<void>;
}

export interface PluginSettings {
  get<T>(): T;
  watch<T>(callback: (next: T) => void): () => void;
}

/** 本次命令调用的来源：页面、助手工具或内部服务。 */
export interface PluginCommandOrigin {
  type: 'view' | 'tool' | 'service';
  /** 视图窗口或助手工具所属的工作区。 */
  workspaceId?: string;
  /** 助手工具所属的会话真实 id（不是会话地址键）；页面调用没有。 */
  sessionId?: string;
}

export interface PluginContext {
  fs: PluginFs;
  /** 取数与助手、页面同一份实现：插件不必自己扫目录。 */
  access: ResourceAccess;
  settings: PluginSettings;
  /** 供应商凭证：只写不读，范围由清单 `credentials` 声明。 */
  credentials: PluginCredentials;
  /** 本次命令的来源，由宿主注入，页面与助手都不能自行声明。 */
  origin?: PluginCommandOrigin;
  changed(ref: string, type: ChangeType): void;
  log: Log;
}
