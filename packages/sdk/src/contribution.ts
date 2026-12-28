/**
 * 插件动态实现：激活后由 ESM 入口导出。
 *
 * 静态与动态的分界只有一条：不执行代码就能知道的进清单，
 * 必须跑起来才有的进这里。
 */

import type { CommandDecl } from './command.ts';
import type { PluginContext } from './context.ts';
import type { GrantScope } from './grant.ts';
import type { PluginResourceGroup } from './resource-tree.ts';
import type { ResourceAdapter } from './resource.ts';
import type { PluginScope } from './scope.ts';
import type { PluginAgentHooks, PluginRuntimeSkillPaths } from './session.ts';

export type PluginCommandInput = { ref: string } & Record<string, unknown>;

/**
 * 命令对助手的暴露策略；技能未激活时所有插件命令都不可用。
 *
 * - `true`：技能激活后免授权直接执行（仍受 `maxGrant` 收紧）；
 * - `false`：硬拒绝，助手看不到也调不动；
 * - 未声明：技能激活后可见，执行前由用户授权。
 */
export interface PluginCommandExposure {
  agent?: boolean;
  /**
   * 命令级授权上限，缺省 `always`。
   *
   * 声明 `once` 表示每次执行都要确认（如删除类命令）；
   * `session` 表示本次运行内可复用；`always` 允许持久授权。
   */
  maxGrant?: GrantScope;
}

export interface PluginCommand extends CommandDecl {
  run(input: PluginCommandInput, ctx: PluginContext): Promise<unknown>;
  expose?: PluginCommandExposure;
}

export interface PluginLifecycle {
  /** 激活：创建跨命令的运行时；scope 在 deactivate 后失效。 */
  activate?(scope: PluginScope): void | Promise<void>;
  deactivate?(scope: PluginScope): void | Promise<void>;
  /** 按工作区动态生成的技能目录：目录须在插件数据目录内。 */
  runtimeSkillPaths?: PluginRuntimeSkillPaths;
}

export interface PluginContribution {
  /** 资源适配器：键是域内资源名，也是 ref 路由的落点。 */
  resources: Record<string, ResourceAdapter>;
  /** 命令键 `<domain>.<action>`；插件不解析 argv。 */
  commands: Record<string, PluginCommand>;
  /** 插件贡献的文件资源树；owner 由宿主编排。 */
  resourceGroups?: readonly PluginResourceGroup[];
  /** 是否创建 `<pluginId>/events` 事件资源。 */
  events?: boolean;
  lifecycle?: PluginLifecycle;
  /** 会话钩子：回合开始前注入上下文、回合结束后只读收集。 */
  agent?: PluginAgentHooks;
}

/** 插件入口的登记函数：只返回描述，不执行任何副作用。 */
export function definePlugin(
  contribution: PluginContribution,
): PluginContribution {
  return contribution;
}
