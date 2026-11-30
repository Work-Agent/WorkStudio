import { useWindowWorkspaceId } from '../../../shared/domains/workspaces.ts';

/**
 * 本窗口绑定的工作区（窗口与工作区 1:1）。
 *
 * 不读 `workspace/registry.current`：那是最近激活的工作区，多窗口时属于别的窗口，
 * 拿它去寻址布局 / 资源命令会写到别人的工作区。没有注入 id 的页面
 * （设置、欢迎等）由 `useWindowWorkspaceId` 自己退回当前工作区。
 */
export function useActiveWorkspaceId(): string | null {
  return useWindowWorkspaceId();
}
