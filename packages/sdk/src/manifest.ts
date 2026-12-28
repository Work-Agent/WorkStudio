/**
 * 插件静态声明：package.json 的 workstudio 字段。
 *
 * 扫描期只读，不执行插件代码；动态实现见 definePlugin。
 */

import type { Claim } from './resource.ts';

/** 宿主可代管并逐项授权的插件能力。 */
export const PLUGIN_PERMISSION_TYPES = ['ai', 'sessions'] as const;

export type PluginPermissionType = (typeof PLUGIN_PERMISSION_TYPES)[number];

export function isPluginPermissionType(
  value: unknown,
): value is PluginPermissionType {
  return (PLUGIN_PERMISSION_TYPES as readonly unknown[]).includes(value);
}

/** 清单申请项：宿主据此展示权限说明，用户可在插件列表逐项开关。 */
export interface PluginPermissionRequest {
  /** 权限标识；未声明的权限调用时一律拒绝。 */
  type: PluginPermissionType;
  /** 插件自述用途与关闭影响，显示在权限开关旁。 */
  desc?: string;
}

export interface WorkStudioManifest {
  /** 域前缀与页面 host。 */
  id: string;
  label?: string;
  icon?: string;
  claims?: Claim[];
  pages: {
    /** 内容页入口（相对插件根）。 */
    content: string;
    /** 插件自渲染的设置页；有 settings.schema 时可省。 */
    settings?: string;
  };
  settings?: { schema: string };
  /** 技能目录（相对插件根）；名称 / 描述由 SKILL.md frontmatter 定义。 */
  skills?: string[];
  /** 允许写入凭证的供应商 id；未声明时一律拒绝。 */
  credentials?: string[];
  /** 申请的宿主权限；安装后默认开启，用户可在插件列表逐项关闭。 */
  permissions?: PluginPermissionRequest[];
}
