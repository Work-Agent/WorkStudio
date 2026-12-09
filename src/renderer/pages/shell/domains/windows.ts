import { useWindowWorkspaceId } from '../../../shared/domains/workspaces.ts';

/**
 * 当前工作台视图绑定的工作区。保留的视图仍按自己的标识寻址布局与资料。
 */
export function useActiveWorkspaceId(): string | null {
  return useWindowWorkspaceId();
}
