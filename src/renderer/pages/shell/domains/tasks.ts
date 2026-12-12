import { useActiveWorkspaceId } from './windows.ts';
import { useScene } from './scene.ts';
import { command } from '../../../shared/api/bridge.ts';
import { notifyError } from '../../../shared/domains/notices.ts';
import type { SessionMeta } from '../../../../shared/types.ts';

export function useOpenTask() {
  const workspaceId = useActiveWorkspaceId();
  const { patch } = useScene();

  return (path?: string): void => {
    if (!workspaceId) return;
    void command(
      'agent',
      `${workspaceId}/sessions`,
      path ? 'open' : 'new',
      path ? { id: path } : {},
    )
      .then(() => patch({ aiOpen: true }))
      .catch((error: unknown) =>
        notifyError(
          error instanceof Error ? error.message : String(error),
          'assistant',
        ),
      );
  };
}

export function taskDateGroups(tasks: SessionMeta[]) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const week = new Date(today);
  week.setDate(today.getDate() - ((today.getDay() + 6) % 7));
  const groups = [
    { label: '今天', tasks: [] as SessionMeta[] },
    { label: '本周', tasks: [] as SessionMeta[] },
    { label: '更早', tasks: [] as SessionMeta[] },
  ];
  for (const task of tasks) {
    const latest = task.updatedAt ?? task.createdAt;
    const index =
      latest >= today.getTime() ? 0 : latest >= week.getTime() ? 1 : 2;
    groups[index]!.tasks.push(task);
  }
  return groups.filter((group) => group.tasks.length > 0);
}
