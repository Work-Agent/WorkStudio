/**
 * 目标架构 preload：window.workStudio 的 subscribe / command / notify。
 *
 * 不提供 call / send / watch 兼容面；切换时 renderer 直接使用原三动词。
 */

import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  CallResult,
  DomainUpdate,
  PluginViewCloseReason,
  WorkStudioBridge,
} from '@work-studio/sdk';
import {
  BRIDGE_CHANNELS,
  FOCUS_WORKSPACE_SEARCH,
  STARTUP_PROFILE_ARG,
  TASK_REMINDER_SOUND,
  workspaceIdOfArgv,
} from '../shared/channels.ts';

function argvOf(): readonly string[] {
  try {
    // sandbox preload 里 process 可能没有 argv；拿不到就当未注入。
    return typeof process === 'undefined' || !Array.isArray(process.argv)
      ? []
      : process.argv;
  } catch {
    return [];
  }
}

const workspaceId = workspaceIdOfArgv(argvOf());
// 启动诊断开关：只在主进程显式带参数启动时暴露，正常启动不存在该全局。
if (argvOf().includes(STARTUP_PROFILE_ARG)) {
  contextBridge.exposeInMainWorld('__waStartupProfile', true);
}

/**
 * 取数面直接落到工作区搜索资源：与助手 ls / find / read / grep 同一份实现，
 * 页面不需要自己拼 transport。
 */
function access<T>(action: string, input: unknown): Promise<T> {
  if (!workspaceId) return Promise.reject(new Error('工作区未就绪'));
  return ipcRenderer
    .invoke(
      BRIDGE_CHANNELS.command,
      'workspace',
      `${workspaceId}/search`,
      action,
      input,
    )
    .then((result: CallResult<T>) => {
      if (!result.ok) throw new Error(result.error.message);
      return result.data;
    });
}

const closeHandlers = new Set<
  (reason: PluginViewCloseReason) => void | Promise<void>
>();
const visibilityHandlers = new Set<(visible: boolean) => void>();

ipcRenderer.on(
  BRIDGE_CHANNELS.viewHook,
  (_event: unknown, message: unknown) => {
    if (typeof message !== 'object' || message === null) return;
    const hook = message as {
      type?: unknown;
      reason?: unknown;
      visible?: unknown;
    };
    if (hook.type === 'closing') {
      // 收尾跑完才放行宿主销毁；处理器出错也放行，关闭不能被页面卡住。
      // 包一层 async：处理器同步抛出也算失败，不能连累后面的处理器与放行。
      void Promise.allSettled(
        [...closeHandlers].map(async (handler) =>
          handler(hook.reason as PluginViewCloseReason),
        ),
      ).then(() => {
        ipcRenderer.send(BRIDGE_CHANNELS.viewHook, { type: 'closed' });
      });
      return;
    }
    if (hook.type === 'visibility') {
      for (const handler of visibilityHandlers) {
        try {
          handler(hook.visible === true);
        } catch {
          // 可见性只是通知：一个处理器出错不影响别人，也不影响标签切换。
        }
      }
    }
  },
);

const bridge: WorkStudioBridge = {
  workspaceId,
  ls: (ref, options) => access('ls', { ref, ...options }),
  find: (ref, query) => access('find', { ref, query }),
  read: (ref, options) => access('read', { ref, ...options }),
  grep: (ref, query) => access('grep', { ref, query }),

  subscribe: (domain, resource) =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.subscribe, domain, resource),

  unsubscribe: (domain, resource) => {
    ipcRenderer.send(BRIDGE_CHANNELS.unsubscribe, domain, resource);
  },

  command: <T = unknown>(
    domain: string,
    resource: string,
    action: string,
    input?: unknown,
  ): Promise<CallResult<T>> =>
    ipcRenderer.invoke(
      BRIDGE_CHANNELS.command,
      domain,
      resource,
      action,
      input,
    ),

  notify: (domain, resource, action, value) => {
    ipcRenderer.send(BRIDGE_CHANNELS.notify, domain, resource, action, value);
  },

  fileToken: (file) =>
    ipcRenderer.invoke(
      BRIDGE_CHANNELS.fileToken,
      webUtils.getPathForFile(file),
      file.name,
    ),

  localPathOf: (file) => webUtils.getPathForFile(file),

  onUpdate: (listener) => {
    const handler = (_event: unknown, update: DomainUpdate): void => {
      listener(update);
    };
    ipcRenderer.on(BRIDGE_CHANNELS.update, handler);
    return () => ipcRenderer.removeListener(BRIDGE_CHANNELS.update, handler);
  },

  onClose: (handler) => {
    closeHandlers.add(handler);
    // 登记即告诉宿主：这个页面关闭前要先跑收尾。
    ipcRenderer.send(BRIDGE_CHANNELS.viewHook, { type: 'close' });
    return () => {
      closeHandlers.delete(handler);
    };
  },

  onVisibilityChange: (handler) => {
    visibilityHandlers.add(handler);
    return () => {
      visibilityHandlers.delete(handler);
    };
  },
};

contextBridge.exposeInMainWorld('workStudio', bridge);

ipcRenderer.on(FOCUS_WORKSPACE_SEARCH, () => {
  window.dispatchEvent(new Event(FOCUS_WORKSPACE_SEARCH));
});

ipcRenderer.on(TASK_REMINDER_SOUND, (_event, detail: unknown) => {
  const outcome =
    (detail as { outcome?: unknown } | null)?.outcome === 'failed'
      ? 'failed'
      : 'done';
  window.dispatchEvent(
    new CustomEvent(TASK_REMINDER_SOUND, { detail: { outcome } }),
  );
});
