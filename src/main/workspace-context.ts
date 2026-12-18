import { AsyncLocalStorage } from 'node:async_hooks';
import { CallFailure } from './contract.ts';
import type { WorkspaceMeta } from '../shared/app.ts';
import type { DomainRegistry } from './registry/registry.ts';

/** 跟随命令、工具及其异步回调，避免并发时借用前台工作区的目录。 */
const context = new AsyncLocalStorage<WorkspaceMeta>();
export function callingWorkspace() {
  return context.getStore();
}
export function inWorkspace<T>(
  registry: DomainRegistry,
  id: string | undefined,
  run: () => T,
  required = false,
): T {
  if (!id) return run();
  const state = registry.snapshot({
    domain: 'workspace',
    resource: 'registry',
  }) as { workspaces: WorkspaceMeta[] } | null;
  const workspace = state?.workspaces.find((item) => item.id === id);
  if (!workspace && required)
    throw new CallFailure('not_found', '工作区已关闭');
  return workspace ? context.run(workspace, run) : run();
}
