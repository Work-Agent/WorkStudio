import { useEffect, useRef, useState } from 'react';
import {
  CircleCheck,
  CircleAlert,
  MousePointerClick,
  ShieldCheck,
  Square,
  X,
} from 'lucide-react';
import {
  browserStepTitle,
  type SessionTask,
} from '../../../../../shared/session-task.ts';
import type { PendingPermission } from '../../../../../shared/types.ts';
import { command, useResource } from '../../../../shared/api/bridge.ts';
import { notifyError } from '../../../../shared/domains/notices.ts';
import { useActiveWorkspaceId } from '../../domains/windows.ts';
import { useScene } from '../../domains/scene.ts';

export function useWebActivity(tabId?: string) {
  const id = useActiveWorkspaceId();
  const { patch } = useScene();
  const state = useResource<{
    workspaceId?: string;
    task?: SessionTask;
    current?: { isStreaming?: boolean };
    pendingPermission?: PendingPermission;
  }>('agent', id ? id + '/sessions' : null, {});
  const [dismissed, hide] = useState('');
  const task = state.workspaceId === id ? state.task : null;
  const step = task?.tools.findLast((t) => t.tabId === tabId);
  const marker = task?.tools.findLast(
    (t) =>
      t.tabId === tabId &&
      [
        'browser_highlight',
        'browser_click',
        'browser_type',
        'browser_upload',
      ].includes(t.name),
  );
  const marked =
    marker?.name === 'browser_highlight' && !marker.error && marker.done;
  const key = JSON.stringify([id, task?.id, step?.id]);

  // 资料标签切换保留高亮，离开这一轮任务时清除，避免在新任务里误认旧结果。
  const highlighted = useRef(new Set<string>());
  useEffect(() => {
    const tabs = highlighted.current;
    return () => {
      if (id)
        for (const tab of tabs) {
          void command('browser', id + '/automation', 'clearHighlight', {
            id: tab,
          }).catch(() => undefined);
        }
      tabs.clear();
    };
  }, [id, task?.id]);
  useEffect(() => {
    if (task)
      for (const tool of task.tools) {
        if (
          tool.tabId &&
          tool.name === 'browser_highlight' &&
          tool.done &&
          !tool.error
        )
          highlighted.current.add(tool.tabId);
      }
  }, [task]);
  if (!id || !tabId || !task || !step || dismissed === key) return null;
  const pending = state.pendingPermission?.request.webAction?.tabId === tabId;
  const stopping = task.status === 'stopping';
  const busy =
    stopping || task.status === 'running' || state.current?.isStreaming;
  const failed =
    task.tools.some((t) => t.tabId === tabId && t.error) ||
    task.status === 'failed' ||
    task.status === 'unconfirmed' ||
    task.status === 'stopped';
  const Icon = pending
    ? ShieldCheck
    : busy
      ? MousePointerClick
      : failed
        ? CircleAlert
        : CircleCheck;
  const title = pending
    ? '等待确认'
    : stopping
      ? '正在停止'
      : busy
        ? step.done
          ? '助手正在浏览'
          : browserStepTitle(step)
        : failed
          ? '网页操作未全部完成'
          : marked
            ? '已标出结果'
            : '网页操作结束';
  const run = async () => {
    try {
      if (busy)
        await command('agent', id + '/sessions', 'abort', { taskId: task.id });
      else {
        if (marked)
          await command('browser', id + '/automation', 'clearHighlight', {
            id: tabId,
          });
        hide(key);
      }
    } catch (e) {
      notifyError(e instanceof Error ? e.message : String(e), 'browser');
    }
  };
  return (
    <div
      data-testid="web-activity"
      className={
        'flex h-8 shrink-0 max-w-[57%] items-center gap-2 rounded-lg px-2 text-xs font-medium ' +
        (pending || (!busy && failed)
          ? 'bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-200'
          : busy
            ? 'bg-indigo-50 text-[#3652ca] dark:bg-indigo-950 dark:text-indigo-200'
            : 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200')
      }
    >
      <button
        type="button"
        className="flex min-w-0 items-center gap-1.5 rounded focus-visible:ring-2"
        onClick={() => patch({ aiOpen: true })}
        title={title + ' · 查看助手'}
      >
        <Icon size={15} className="shrink-0" />
        <span role="status" className="truncate">
          {title}
        </span>
      </button>
      <button
        type="button"
        onClick={() => void run()}
        disabled={stopping}
        className="flex shrink-0 items-center gap-1 rounded-md bg-white/80 px-2 py-1 text-xs shadow-sm hover:underline focus-visible:ring-2 dark:bg-black/30"
        aria-label={busy ? '停止操作' : marked ? '取消高亮' : '关闭提示'}
      >
        {busy ? (
          <>
            <Square className="fill-current" size={10} />
            停止操作
          </>
        ) : marked ? (
          '取消高亮'
        ) : (
          <X size={13} />
        )}
      </button>
    </div>
  );
}
