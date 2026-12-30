/**
 * 命令与订阅的来源鉴权。
 *
 * 系统视图与 service 保持既有能力；插件视图只能调用自己的命令，
 * 以及宿主明确开放的基础能力（另存为、外链、打开资源页）。
 * 助手只能看到明确暴露的命令；插件命令默认对助手关闭。
 */

import { parsePluginUrl } from '../../shared/pages.ts';
import type { CommandDenialDetails, Origin } from '../contract.ts';
import {
  commandAccessOf,
  commandDenialDetailsOf,
  type CommandEntry,
  type CommandInput,
  type GrantReader,
} from './command.ts';

const NATIVE_ALLOW = new Set(['saveFile', 'openExternal']);
function pluginIdOf(origin: Origin): string | null {
  return origin.type === 'view' && origin.pluginId ? origin.pluginId : null;
}

export interface CommandDenial {
  message: string;
  /** 只有 tool 来源带结构化原因；视图鉴权仍只用文案。 */
  details?: CommandDenialDetails;
}

export function outsideWorkspace(
  workspaceId: string,
  domain: string,
  resource: string,
): boolean {
  if (!['shell', 'browser', 'agent', 'workspace'].includes(domain))
    return false;
  if (domain === 'workspace' && /^[^/:]+\/[a-z][a-z0-9+.-]*:/i.test(resource))
    return resource.split('/')[0] !== workspaceId;
  const target =
    /^([^/]+)\/(?:sessions|session\/.*|tabs|automation|capture|views|view\/.*|dialogs|layout|notices|viewMenu|resources|search)$/.exec(
      resource,
    )?.[1];
  return !!target && target !== workspaceId;
}

export function workspaceManagement(entry: CommandEntry) {
  return (
    (entry.address.domain === 'shell' &&
      entry.address.resource === 'windows') ||
    (entry.address.domain === 'workspace' &&
      entry.address.resource === 'registry')
  );
}

/** 工作区归属校验：除 service 外不得越出自身工作区。 */
export function evaluateWorkspaceScope(
  origin: Origin,
  entry: CommandEntry,
): CommandDenial | null {
  if (
    origin.type !== 'service' &&
    origin.workspaceId &&
    outsideWorkspace(
      origin.workspaceId,
      entry.address.domain,
      entry.address.resource,
    )
  ) {
    return { message: '不能操作其他工作区的资源' };
  }
  return null;
}

/**
 * 视图来源的权限判定：网页无权调用、插件只能调自己域与白名单宿主能力。
 *
 * service 与 tool 不在这里处理：tool 走命令授权门。
 */
export function evaluateOriginPermission(
  origin: Origin,
  entry: CommandEntry,
  input?: CommandInput,
): CommandDenial | null {
  // 外部网页只开放「回传授权凭证」：provider 由地址决定，主进程再校验其存在。
  // 外部网页不注入 bridge，也没有任何可调用命令。
  if (origin.type === 'view' && origin.viewType === 'web') {
    return {
      message: `网页视图无权调用命令：${entry.address.domain}/${entry.address.resource}/${entry.action}`,
    };
  }
  const pluginId = pluginIdOf(origin);
  if (!pluginId || origin.type !== 'view') return null;
  if (entry.address.domain === pluginId) return null;
  if (
    entry.address.domain === 'shell' &&
    entry.address.resource === 'native' &&
    NATIVE_ALLOW.has(entry.action)
  ) {
    return null;
  }
  if (
    origin.workspaceId &&
    entry.action === 'action' &&
    entry.address.domain === 'workspace' &&
    entry.address.resource === `${origin.workspaceId}/resources`
  ) {
    return null;
  }
  // 插件可以在本窗口开自己的页面（编辑器的新窗口预览走这条）：目标地址仍限在同一插件域。
  if (
    origin.workspaceId &&
    entry.address.domain === 'shell' &&
    entry.action === 'open' &&
    entry.address.resource === `${origin.workspaceId}/views`
  ) {
    const target = typeof input?.['url'] === 'string' ? input['url'] : '';
    if (parsePluginUrl(target)?.id === pluginId) return null;
  }
  // 插件页面只能更新自己的标签标题或关闭自身：命令内部按 origin.viewId
  // 锁定自身，不接受目标视图 id，也不改变地址。
  if (
    origin.workspaceId &&
    (entry.action === 'title' || entry.action === 'closeSelf') &&
    entry.address.domain === 'shell' &&
    entry.address.resource === `${origin.workspaceId}/views`
  ) {
    return null;
  }
  return {
    message: `插件视图无权调用命令：${entry.address.domain}/${entry.address.resource}/${entry.action}`,
  };
}

export function commandDenialOf(
  origin: Origin,
  entry: CommandEntry,
  input?: CommandInput,
  grants?: GrantReader,
): CommandDenial | null {
  const scopeDenial = evaluateWorkspaceScope(origin, entry);
  if (scopeDenial) return scopeDenial;
  if (origin.type === 'tool') {
    if (workspaceManagement(entry)) {
      return { message: '助手不能切换或管理工作区' };
    }
    // 系统命令沿用旧规则；插件命令先过技能门，再看三态与 grant。
    const access = commandAccessOf(entry, {
      activeOwners: origin.skills ?? [],
      ...(grants ? { grants } : {}),
      ...(origin.workspaceId ? { workspaceId: origin.workspaceId } : {}),
      input: input ?? {},
      mode: 'dispatch',
    });
    if (access.allowed) return null;

    const address = `${entry.address.domain}/${entry.address.resource}/${entry.action}`;
    const reason = access.reason ?? 'not-exposed';
    let message = `命令未向助手开放：${address}`;
    if (reason === 'skill-inactive') {
      // 插件命令的唯一开关是技能：把「怎么开」写进拒绝文案，模型才不用靠猜。
      message =
        entry.ownerType === 'plugin' && entry.ownerHasSkills === false
          ? `插件未提供技能，命令不对助手开放：${address}`
          : `请先启用该插件的技能：${address}` +
            '（ws agent/skills list 看技能名，再用 ws agent/skills setActive <ref> --names <技能名> 激活）';
    } else if (reason === 'needs-grant') {
      message = `命令需要用户授权：${address}`;
    }
    return {
      message,
      details: commandDenialDetailsOf(entry, reason, access.maxGrant),
    };
  }
  return evaluateOriginPermission(origin, entry, input);
}

export function subscriptionDenialOf(
  origin: Origin,
  address: string,
): string | null {
  const slash = address.indexOf('/');
  if (
    origin.type === 'view' &&
    origin.workspaceId &&
    outsideWorkspace(
      origin.workspaceId,
      address.slice(0, slash),
      address.slice(slash + 1),
    )
  )
    return '不能订阅其他工作区的资源';
  // 外部网页不订阅任何资源：凭证只写不读，页面状态归它自己管。
  if (origin.type === 'view' && origin.viewType === 'web') {
    return `网页视图无权订阅：${address}`;
  }
  const pluginId = pluginIdOf(origin);
  if (!pluginId) return null;
  if (address.startsWith(`${pluginId}/`)) return null;
  // 内容页只能读它自己被打开的那个资源，新旧两种地址名都认。
  if (origin.type === 'view' && origin.ref) {
    const names = [`workspace/${origin.ref}`];
    if (origin.workspaceId) {
      names.push(`workspace/${origin.workspaceId}/${origin.ref}`);
    }
    if (names.includes(address)) return null;
  }
  if (address === 'shell/appearance') return null;
  // 只放开已定义的两个读模型（供应商目录与单个供应商 / 其模型列表）；
  // 其他子路径（如凭证、配置）不默认放开。
  if (address === 'agent/providers') return null;
  if (/^agent\/provider\/[^/]+(\/models)?$/.test(address)) return null;
  return `插件视图无权订阅：${address}`;
}
