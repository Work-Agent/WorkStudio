import { command } from '../api/bridge.ts';
import { askInput } from '../api/dialog.ts';

export async function renameTask(
  workspaceId: string,
  path: string,
  currentName: string,
): Promise<void> {
  const name = (
    await askInput(workspaceId, {
      title: '重命名任务',
      prefill: currentName,
    })
  )?.trim();
  if (!name || name === currentName) return;
  await command('agent', `${workspaceId}/sessions`, 'rename', { path, name });
}

export async function editTaskTags(
  workspaceId: string,
  path: string,
  tags: readonly string[],
): Promise<void> {
  const value = await askInput(workspaceId, {
    title: '编辑任务标签',
    message: '用逗号或顿号分隔标签，清空可移除全部标签。',
    prefill: tags.join('、'),
  });
  if (value === null) return;
  await command('agent', `${workspaceId}/sessions`, 'setTaskTags', {
    path,
    tags: value,
  });
}
