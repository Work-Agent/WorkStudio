/**
 * 任务结果提醒：系统通知 + 提示音，三平台共用一条链路。
 *
 * 只在用户没看着应用时提醒（有窗口处于前台就跳过）；提示音由活动窗口的
 * 壳层渲染进程播放，系统通知走 Electron Notification（Linux 无通知服务、
 * Windows 缺 AppUserModelID 时探测得到或静默失败，不影响提示音）。
 */

import { Notification, shell } from 'electron';
import type { DomainRegistry } from '../registry/registry.ts';
import type { ShellHost } from '../domains/shell/native.ts';
import type { UserPreferences } from './preferences.ts';

export type TaskOutcome = 'done' | 'failed';

export interface TaskNotice {
  workspaceId: string;
  outcome: TaskOutcome;
  /** 任务标题：会话名或首条请求摘要。 */
  title: string;
  error: string | null;
}

export type TaskNotifier = (notice: TaskNotice) => void;

type TaskNotifyPreferences = Pick<
  UserPreferences,
  'taskNotifyDone' | 'taskNotifyFailed' | 'taskNotifySound' | 'taskNotifySystem'
>;

function bodyOf(notice: TaskNotice): string {
  const title = notice.title.trim() || 'AI 任务';
  if (notice.outcome === 'done') return title.slice(0, 120);
  const reason = notice.error?.trim();
  return (
    reason ? `${title.slice(0, 80)}：${reason.slice(0, 120)}` : title
  ).slice(0, 160);
}

/**
 * 组合根创建的通知入口：偏好从 settings 域当前快照读取，窗口相关动作交给 ShellHost。
 * 任何一步失败都吞掉——提醒不能影响任务收尾本身。
 */
export function createTaskNotifier(
  registry: DomainRegistry,
  host?: ShellHost,
): TaskNotifier {
  const live = new Set<Notification>();
  return (notice) => {
    try {
      const preferences = registry.snapshot({
        domain: 'settings',
        resource: 'preferences',
      }) as Partial<TaskNotifyPreferences> | null;
      const enabled =
        notice.outcome === 'done'
          ? preferences?.taskNotifyDone !== false
          : preferences?.taskNotifyFailed !== false;
      if (!enabled || host?.hasFocusedWindow()) return;

      if (preferences?.taskNotifySound !== false) {
        // 壳层不可用（窗口都关了 / 页面未加载）时退回系统提示音。
        if (host?.playReminderSound(notice.outcome) !== true) {
          try {
            shell.beep();
          } catch {
            // 没有可用的音频设备时忽略。
          }
        }
      }

      if (
        preferences?.taskNotifySystem !== false &&
        Notification.isSupported()
      ) {
        const notification = new Notification({
          title: notice.outcome === 'done' ? '任务完成' : '任务失败',
          body: bodyOf(notice),
          // 提示音由应用自己播，避免系统通知再响一次。
          silent: true,
        });
        const release = (): void => {
          live.delete(notification);
        };
        notification.on('click', () => {
          release();
          host?.revealWorkspace(notice.workspaceId);
        });
        notification.on('close', release);
        notification.on('failed', release);
        live.add(notification);
        notification.show();
      }
    } catch (error) {
      console.warn('[notify] task reminder failed', error);
    }
  };
}
