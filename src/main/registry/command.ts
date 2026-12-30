/**
 * 命令描述与命令表条目。
 *
 * 一份描述同时供页面调用、助手 CLI、命令手册与授权判断使用；
 * 参数校验、argv 解析与退出码归一由框架完成，插件只实现 run。
 */

import { createHash } from 'node:crypto';
import type {
  ArgSpec,
  CommandDecl,
  CommandDenialDetails,
  CommandDenialReason,
  GrantScope,
} from '@work-studio/sdk';
import type { ChangeType, Origin } from '../contract.ts';
import { notImplemented } from '../contract.ts';
import type { Log } from '../log.ts';
import type { Address } from './address.ts';

export type {
  ArgSpec,
  CommandDecl,
  CommandDenialDetails,
  CommandDenialReason,
  GrantScope,
} from '@work-studio/sdk';

export type CommandInput = { ref?: string } & Record<string, unknown>;

/** 插件命令的暴露三态；系统命令仍用 CommandEntry.agentExposed。 */
export type AgentExposure = 'deny' | 'allow' | 'default';

/** 授权读取端口：registry 只查询，不关心 grant 存在哪里。 */
export interface GrantReader {
  /** 有效的 session / always 常驻授权；实现方已完成版本与签名校验。 */
  standingOf(entry: CommandEntry, workspaceId?: string): GrantScope | null;
  /** 原子消费一次输入指纹对应的 once 授权。 */
  takeOnce(
    entry: CommandEntry,
    fingerprint: string,
    workspaceId?: string,
  ): boolean;
  /** 用户批准后写入授权；超出命令上限或范围非法时返回 false。 */
  grant(
    entry: CommandEntry,
    scope: GrantScope,
    workspaceId?: string,
    fingerprint?: string,
  ): boolean;
  /** 撤销授权；不传 scope 时撤销该命令的全部范围。 */
  revoke(entry: CommandEntry, scope?: GrantScope, workspaceId?: string): void;
}

/** 命令实现可用的上下文；插件实现会拿到扩展后的 PluginContext。 */
export interface CommandContext {
  origin: Origin;
  changed(ref: string, type: ChangeType): void;
  log: Log;
  /** 助手工具面注入；页面调用等不经授权的路径可以缺省。 */
  grants?: GrantReader;
}

export type CommandRun = (
  input: CommandInput,
  ctx: CommandContext,
) => Promise<unknown> | unknown;

export interface CommandSpec {
  summary: string;
  args?: Record<string, ArgSpec>;
  /** 实现归属的类型；缺省 system（内置模块命令）。 */
  ownerType?: 'system' | 'plugin';
  /** 是否暴露给助手命令表；缺省 true。 */
  agentExposed?: boolean;
  run: CommandRun;
}

export interface CommandEntry {
  address: Address;
  action: string;
  decl: CommandDecl;
  /** 实现归属：系统模块 id 或插件 id，撤销注册时按它清理。 */
  owner: string;
  /** 实现归属的类型；缺省 system（内置模块命令）。 */
  ownerType?: 'system' | 'plugin';
  /** 系统命令的助手可见性；缺省 true。插件命令用 agentExposure。 */
  agentExposed?: boolean;
  /** 插件命令的暴露三态；缺省 deny（fail-closed）。 */
  agentExposure?: AgentExposure;
  /** 插件命令允许的授权上限；缺省 always。 */
  maxGrant?: GrantScope;
  /** 插件是否真的带有已加载的技能：只用于拒绝文案。 */
  ownerHasSkills?: boolean;
  /** 命令描述签名：参数或暴露策略变化后旧授权失效。 */
  commandSignature?: string;
  /** 插件版本：升级后旧授权失效。 */
  pluginVersion?: string;
  run: CommandRun;
}

export interface CommandAccess {
  /** 是否进入 command_list / ws --help。 */
  visible: boolean;
  /** 本次 dispatch 是否允许执行。 */
  allowed: boolean;
  reason?: CommandDenialReason;
  maxGrant: GrantScope;
}

export interface CommandAccessOptions {
  activeOwners: readonly string[];
  grants?: GrantReader;
  workspaceId?: string;
  /** 本次 dispatch 实际收到的输入；peek 模式可省略。 */
  input?: CommandInput;
  /** peek：只投影可见性，不消费 once；dispatch：完整准入判断。 */
  mode: 'peek' | 'dispatch';
}

const GRANT_RANK: Record<GrantScope, number> = {
  once: 0,
  session: 1,
  always: 2,
};

/** 记录的范围是否不超过命令声明的授权上限。 */
export function grantWithin(scope: GrantScope, maxGrant: GrantScope): boolean {
  return GRANT_RANK[scope] <= GRANT_RANK[maxGrant];
}

/**
 * 一条命令能否进入 Agent 可调用面（技能暴露门）。
 *
 * 只看暴露策略与活跃 owner，不看 grant：技能激活不等于授权。
 */
export function evaluateSkillExposure(
  entry: CommandEntry,
  activeOwners: readonly string[],
): { exposed: boolean; reason?: 'not-exposed' | 'skill-inactive' } {
  if (entry.ownerType !== 'plugin') {
    return entry.agentExposed === false
      ? { exposed: false, reason: 'not-exposed' }
      : { exposed: true };
  }
  if ((entry.agentExposure ?? 'deny') === 'deny') {
    return { exposed: false, reason: 'not-exposed' };
  }
  if (!activeOwners.includes(entry.owner)) {
    return { exposed: false, reason: 'skill-inactive' };
  }
  return { exposed: true };
}

/**
 * 执行授权门：常驻 grant / 免授权暴露 / 一次性 grant。
 *
 * 可见性与可执行性分开：`peek` 不消费一次性授权。
 */
export function evaluateGrantRequirement(
  entry: CommandEntry,
  options: CommandAccessOptions,
): { granted: boolean; reason?: 'needs-grant' } {
  const maxGrant = entry.maxGrant ?? 'always';
  const standing = options.grants?.standingOf(entry, options.workspaceId);
  if (standing && grantWithin(standing, maxGrant)) {
    return { granted: true };
  }
  if (entry.agentExposure === 'allow' && maxGrant === 'always') {
    return { granted: true };
  }
  // once 只参与 dispatch：help 投影不能顺手消费掉用户的授权。
  if (options.mode === 'dispatch' && options.grants) {
    const fingerprint = commandInputFingerprint(entry, options.input ?? {});
    if (options.grants.takeOnce(entry, fingerprint, options.workspaceId)) {
      return { granted: true };
    }
  }
  return { granted: false, reason: 'needs-grant' };
}

/** 组合暴露门与授权门得到最终访问结果（出口形状不变）。 */
export function evaluateCommandAuthorization(
  entry: CommandEntry,
  options: CommandAccessOptions,
): CommandAccess {
  const maxGrant = entry.maxGrant ?? 'always';
  if (entry.ownerType !== 'plugin') {
    return entry.agentExposed === false
      ? {
          visible: false,
          allowed: false,
          reason: 'not-exposed',
          maxGrant: 'always',
        }
      : { visible: true, allowed: true, maxGrant: 'always' };
  }
  const exposure = evaluateSkillExposure(entry, options.activeOwners);
  if (!exposure.exposed) {
    return {
      visible: false,
      allowed: false,
      reason: exposure.reason ?? 'not-exposed',
      maxGrant,
    };
  }
  const grant = evaluateGrantRequirement(entry, options);
  if (grant.granted) return { visible: true, allowed: true, maxGrant };
  return {
    // 技能激活后，除显式 deny 外的插件命令都可见；执行仍按授权判断。
    visible: true,
    allowed: false,
    reason: 'needs-grant',
    maxGrant,
  };
}

/**
 * 一条命令当前的访问结果。
 *
 * 系统命令沿用旧规则（缺省开放、显式 false 拒绝）；插件命令先过技能门，
 * 再看 expose 三态、常驻 grant 与一次性 grant。内部决策拆为纯函数，出口形状不变。
 */
export function commandAccessOf(
  entry: CommandEntry,
  options: CommandAccessOptions,
): CommandAccess {
  return evaluateCommandAuthorization(entry, options);
}

/**
 * 旧兼容入口：只反映「技能门 + 显式暴露」，不读取 grant。
 *
 * 新的插件命令逻辑一律用 commandAccessOf；系统命令的注册与旧测试可以继续用它。
 */
export function commandAllowedForAgent(
  entry: Pick<CommandEntry, 'owner' | 'ownerType' | 'agentExposed'>,
  activeOwners: readonly string[],
): boolean {
  if (entry.ownerType === 'plugin') {
    return entry.agentExposed === true && activeOwners.includes(entry.owner);
  }
  return entry.agentExposed !== false;
}

/** 对象键排序、数组保序、undefined 省略；用于稳定的哈希与比较。 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(stabilize(value)) ?? 'null';
}

function stabilize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stabilize);
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const next: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      if (source[key] === undefined) continue;
      next[key] = stabilize(source[key]);
    }
    return next;
  }
  return value;
}

/** 一次授权绑定到「命令 + 本次输入」；只存哈希，不落参数原文。 */
export function commandInputFingerprint(
  entry: CommandEntry,
  input: CommandInput,
): string {
  const body =
    `${entry.address.domain}/${entry.address.resource}/${entry.action}\n` +
    stableStringify(input);
  return createHash('sha256').update(body).digest('hex');
}

/** 命令描述签名：文案、参数或暴露策略变化后，旧授权重新确认。 */
export function commandSignatureOf(
  decl: CommandDecl,
  agentExposure: AgentExposure,
  maxGrant: GrantScope,
): string {
  const body = stableStringify({
    summary: decl.summary,
    args: decl.args,
    agentExposure,
    maxGrant,
  });
  return `sha256:${createHash('sha256').update(body).digest('hex')}`;
}

/** 拒绝详情：工具层据此决定弹卡、提示启用技能或直接报错。 */
export function commandDenialDetailsOf(
  entry: CommandEntry,
  reason: CommandDenialReason,
  maxGrant: GrantScope,
): CommandDenialDetails {
  return {
    reason,
    ownerType: entry.ownerType ?? 'system',
    ...(entry.ownerType === 'plugin' ? { pluginId: entry.owner } : {}),
    command: `${entry.address.domain}/${entry.address.resource}/${entry.action}`,
    maxGrant,
    ...(entry.ownerType === 'plugin'
      ? { hasSkills: entry.ownerHasSkills === true }
      : {}),
  };
}

export function commandKey(address: Address, action: string): string {
  return `${address.domain}/${address.resource}/${action}`;
}

/** 结构占位：命令条目已入表，实现留给后续迁移。 */
export function pending(name: string): CommandRun {
  return () => notImplemented(name);
}

/** CLI 的字符串参数按描述归一到声明类型。 */
export function coerceCommandInput(
  decl: CommandDecl,
  input: CommandInput,
): CommandInput {
  const next: CommandInput = { ...input };
  for (const [name, spec] of Object.entries(decl.args)) {
    if (
      next[name] === undefined &&
      'default' in spec &&
      spec.default !== undefined
    ) {
      next[name] = spec.default;
    }
    if (!('type' in spec)) continue;
    const value = next[name];
    if (spec.type === 'number' && typeof value === 'string') {
      const parsed = Number(value);
      if (!Number.isNaN(parsed)) next[name] = parsed;
    }
    if (spec.type === 'boolean' && typeof value === 'string') {
      if (value === 'true') next[name] = true;
      if (value === 'false') next[name] = false;
    }
  }
  return next;
}

export function validateCommandInput(
  decl: CommandDecl,
  input: CommandInput,
): string | null {
  for (const [name, spec] of Object.entries(decl.args)) {
    const value = input[name];
    if (value === undefined) {
      if ('required' in spec && spec.required === true) {
        return `缺少参数：${name}`;
      }
      continue;
    }
    if ('enum' in spec) {
      if (typeof value !== 'string' || !spec.enum.includes(value)) {
        return `参数非法：${name}`;
      }
      continue;
    }
    if (spec.type === 'locator') {
      if (typeof value !== 'string' || !value.startsWith(`${spec.scheme}:`)) {
        return `locator 非法：${name}`;
      }
      continue;
    }
    if (typeof value !== spec.type) return `参数类型非法：${name}`;
  }
  return null;
}

export interface ParsedCommandLine {
  domain: string;
  /** 省略时与 domain 同名：域级命令的地址就是 `<domain>/<domain>`。 */
  resource: string;
  action: string;
  input: CommandInput;
}

/**
 * `ws <domain>/<resource> <action> <ref> [--arg value]` → 命令表入参。
 * 地址与命令表里的 domain / resource 一致，resource 可省略。
 */
export function parseCommandLine(
  argv: readonly string[],
): ParsedCommandLine | null {
  const [head, target, action, ref, ...rest] = argv;
  if (head !== 'ws' || !target || !action || !ref) return null;
  const slash = target.indexOf('/');
  const domain = slash < 0 ? target : target.slice(0, slash);
  const resource = slash < 0 ? target : target.slice(slash + 1);
  if (!domain) return null;

  const input: CommandInput = { ref };
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!;
    if (!token.startsWith('--')) continue;
    const body = token.slice(2);
    const equal = body.indexOf('=');
    const name = equal < 0 ? body : body.slice(0, equal);
    if (!name) continue;
    if (equal >= 0) {
      input[name] = body.slice(equal + 1);
      continue;
    }
    const next = rest[index + 1];
    if (next && !next.startsWith('--')) {
      input[name] = next;
      index += 1;
    } else {
      input[name] = true;
    }
  }
  return { domain, resource: resource || domain, action, input };
}
