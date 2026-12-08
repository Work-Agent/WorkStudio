/**
 * 授权卡请求：把命令描述与本次输入裁剪成可渲染的参数摘要。
 *
 * 卡片只做文本展示，不把模型原文直接交给渲染层；批量目标有上限，
 * 高危命令（maxGrant 为 once）展示全部目标，普通命令只给前几条。
 */

import { createHash } from 'node:crypto';
import type { ArgDisplay } from '@work-studio/sdk';
import type {
  PermissionInputRow,
  PermissionRequest,
} from '../../../../shared/types.ts';
import type { CommandEntry, CommandInput } from '../../../registry/command.ts';
import { stableStringify } from '../../../registry/command.ts';

/** 一次确认最多允许的目标数：超过直接拒绝，不弹卡。 */
export const PERMISSION_MAX_TARGETS = 20;

const PREVIEW_LIMIT = 5;
const TEXT_LIMIT = 200;
const DIGEST_KEYS = new Set(['content', 'html', 'body', 'text']);
const REF_KEYS = new Set(['ref', 'uri', 'url']);
const LIST_KEYS = new Set(['refs', 'attachments']);
const SECRET_PATTERN = /secret|password|passwd|token|api[-_]?key|credential/i;

function splitTargets(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === 'string' ? item.trim() : String(item)))
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(/[,，\n]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

/** 本次调用会触及的目标数量；用于批量上限判断。 */
export function permissionTargetsOf(input: CommandInput): number {
  let count = 0;
  for (const name of LIST_KEYS) {
    if (input[name] === undefined) continue;
    count += splitTargets(input[name]).length;
  }
  return count;
}

export function permissionRequestOf(
  entry: CommandEntry,
  input: CommandInput,
): PermissionRequest {
  const maxGrant = entry.maxGrant ?? 'always';
  return {
    command: {
      domain: entry.address.domain,
      resource: entry.address.resource,
      action: entry.action,
      summary: entry.decl.summary,
      pluginId: entry.owner,
    },
    input: permissionInputRows(entry, input),
    maxGrant,
    reason: entry.agentExposure === 'allow' ? 'max-grant' : 'default',
    expiresAt: null,
  };
}

export function permissionInputRows(
  entry: CommandEntry,
  input: CommandInput,
): PermissionInputRow[] {
  const rows: PermissionInputRow[] = [];
  const showAll = (entry.maxGrant ?? 'always') === 'once';
  for (const [name, value] of Object.entries(input)) {
    if (value === undefined) continue;
    rows.push(rowOf(entry.decl.args[name], name, value, showAll));
  }
  return rows;
}

function rowOf(
  spec: { display?: ArgDisplay } | undefined,
  name: string,
  value: unknown,
  showAll: boolean,
): PermissionInputRow {
  if (typeof value === 'boolean') {
    return { name, value: value ? '是' : '否', type: 'boolean' };
  }
  if (typeof value === 'number') {
    return { name, value: String(value), type: 'number' };
  }

  const display = spec?.display;
  if (display === 'secret' || (!display && SECRET_PATTERN.test(name))) {
    return { name, value: '（已隐藏）', type: 'redacted' };
  }

  if (LIST_KEYS.has(name)) {
    const targets = splitTargets(value);
    if (targets.length === 0) {
      return { name, value: String(value), type: 'text' };
    }
    const shown = showAll ? targets : targets.slice(0, PREVIEW_LIMIT);
    const lines = shown.join('\n');
    const suffix = `\n共 ${targets.length} 个`;
    return {
      name,
      value: `${lines}${suffix}`,
      type: 'ref',
      ...(shown.length < targets.length ? { truncated: true } : {}),
    };
  }

  if (display === 'digest' || (!display && DIGEST_KEYS.has(name))) {
    return { name, ...digestOf(value), type: 'digest' };
  }

  const text =
    typeof value === 'string'
      ? value
      : (JSON.stringify(value) ?? String(value));
  if (display === 'ref' || (!display && REF_KEYS.has(name))) {
    return {
      name,
      value: text.length > TEXT_LIMIT ? text.slice(0, TEXT_LIMIT) : text,
      type: 'ref',
      ...(text.length > TEXT_LIMIT ? { truncated: true } : {}),
    };
  }
  if (text.length > TEXT_LIMIT) {
    return {
      name,
      value: `${text.slice(0, TEXT_LIMIT)} …（${text.length} 字符）`,
      type: 'text',
      truncated: true,
    };
  }
  return { name, value: text, type: 'text' };
}

function digestOf(value: unknown): { value: string; truncated?: boolean } {
  const text = typeof value === 'string' ? value : stableStringify(value);
  const hash = createHash('sha256').update(text).digest('hex').slice(0, 12);
  return { value: `${text.length} 字符 · sha256:${hash}` };
}
