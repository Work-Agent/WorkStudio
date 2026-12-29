/** preload / 主进程之间的 bridge 通道单一事实源。 */
export const BRIDGE_CHANNELS = {
  subscribe: 'workstudio:subscribe',
  unsubscribe: 'workstudio:unsubscribe',
  command: 'workstudio:command',
  notify: 'workstudio:notify',
  update: 'workstudio:update',
  fileToken: 'workstudio:file-token',
  /** 页面钩子：登记 onClose、上报收尾完成，以及宿主下发的关闭 / 可见性通知。 */
  viewHook: 'workstudio:view-hook',
} as const;

/** 窗口 → 渲染层的工作区绑定；窗口与工作区 1:1，值即该窗口的 wsId。 */
export const WORKSPACE_ARG = '--work-studio-workspace=';

/** 启动性能诊断开关：渲染层仅在带此参数时启用诊断，缺省不注入。 */
export const STARTUP_PROFILE_ARG = '--wa-startup-profile';

export function workspaceIdOfArgv(
  argv: readonly string[] | null | undefined,
): string | null {
  if (!Array.isArray(argv)) return null;
  const arg = argv.find((item) => item.startsWith(WORKSPACE_ARG));
  return arg ? arg.slice(WORKSPACE_ARG.length) : null;
}

export const FOCUS_WORKSPACE_SEARCH = 'workstudio:focus-workspace-search';

/** 任务结果提示音：主进程 → 活动窗口壳层，由渲染进程合成并播放一次。 */
export const TASK_REMINDER_SOUND = 'workstudio:task-reminder-sound';

export interface TaskReminderSoundDetail {
  outcome: 'done' | 'failed';
}
