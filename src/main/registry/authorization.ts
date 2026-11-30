/**
 * 命令与订阅的来源鉴权。
 *
 * 系统视图与 service 保持既有能力；插件视图只能调用自己的命令，
 * 以及宿主明确开放的基础能力（另存为、外链、打开资源页）。
 * 助手只能看到明确暴露的命令；插件命令默认对助手关闭。
 */

import { parsePluginUrl } from '../../shared/pages.ts';
import type { Origin } from '../contract.ts';
import type { CommandEntry, CommandInput } from './command.ts';

const NATIVE_ALLOW = new Set(['saveFile', 'openExternal']);
function pluginIdOf(origin: Origin): string | null {
  return origin.type === 'view' && origin.pluginId ? origin.pluginId : null;
}

export function commandDenialOf(
  origin: Origin,
  entry: CommandEntry,
  input?: CommandInput,
): string | null {
  if (origin.type === 'tool') {
    // 插件引擎命令随技能开启：选中技能 = 授权它的域给助手。
    // 只认域级地址（<plugin>/<plugin>/<action>），插件自己的设置写入不在此列。
    if (entry.agentExposed === false) {
      const engine = entry.address.resource === entry.owner;
      if (engine && origin.skills?.includes(entry.owner)) return null;
      return `命令未向助手开放：${entry.address.domain}/${entry.address.resource}/${entry.action}`;
    }
    return null;
  }
  // 外部网页只开放「回传授权凭证」：provider 由地址决定，主进程再校验其存在。
  // 外部网页不注入 bridge，也没有任何可调用命令。
  if (origin.type === 'view' && origin.viewType === 'web') {
    return `网页视图无权调用命令：${entry.address.domain}/${entry.address.resource}/${entry.action}`;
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
  return `插件视图无权调用命令：${entry.address.domain}/${entry.address.resource}/${entry.action}`;
}

export function subscriptionDenialOf(
  origin: Origin,
  address: string,
): string | null {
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
  if (address === 'agent/providers' || address.startsWith('agent/provider/')) {
    return null;
  }
  return `插件视图无权订阅：${address}`;
}
