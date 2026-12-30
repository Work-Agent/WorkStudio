/**
 * 技能激活过滤（architecture.md §6.3.3）。
 *
 * 装载走 pi 官方链（additionalSkillPaths + ResourceLoader），本模块只做激活语义：
 *   插件技能只有被选中才注入；非插件（内置）技能始终注入；disabled 一律剔除。
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type {
  ResourceDiagnostic,
  Skill,
} from '@earendil-works/pi-coding-agent';
import type { AskGuideStatus } from '../../../../../shared/types.ts';
import { readAskGuide, type AskGuide } from './ask-guide.ts';

export interface SkillInfoView {
  name: string;
  description: string;
  pluginId: string;
  pluginName: string;
  path: string;
  scope: string;
  source: string;
  manualOnly: boolean;
  builtin: boolean;
  /** 插件技能是否带「提问建议」；非插件技能为 none（不参与闸门）。 */
  askGuide: AskGuideStatus;
  /** 可选元数据：缺省不报错，不影响加载。 */
  version?: string;
  tags: string[];
  capabilities: string[];
  enabled?: boolean;
}

interface SkillMeta {
  version?: string;
  tags: string[];
  capabilities: string[];
}

/** 取可选 frontmatter 元数据（version / tags / capabilities）；缺省或异常一律空。 */
function readSkillMeta(filePath: string | undefined): SkillMeta {
  const empty: SkillMeta = { tags: [], capabilities: [] };
  if (!filePath) return empty;
  let markdown: string;
  try {
    markdown = readFileSync(filePath, 'utf-8');
  } catch {
    return empty;
  }
  const normalized = markdown.replace(/\r\n?/g, '\n');
  if (!normalized.startsWith('---')) return empty;
  const end = normalized.indexOf('\n---', 3);
  if (end < 0) return empty;
  const lines = normalized.slice(3, end).split('\n');
  const meta: SkillMeta = { tags: [], capabilities: [] };
  let listKey: 'tags' | 'capabilities' | null = null;
  const unquote = (value: string): string =>
    value.replace(/^["']|["']$/g, '').trim();
  for (const line of lines) {
    const item = /^\s*-\s+(.+)$/.exec(line);
    if (item && listKey) {
      const value = unquote(item[1] ?? '');
      if (value) meta[listKey].push(value);
      continue;
    }
    const pair = /^\s*([\w-]+):\s*(.*)$/.exec(line);
    if (!pair) continue;
    const key = pair[1] ?? '';
    const value = (pair[2] ?? '').trim();
    if (key === 'tags' || key === 'capabilities') {
      if (!value) {
        listKey = key;
      } else {
        listKey = null;
        if (value.startsWith('[') && value.endsWith(']')) {
          meta[key] = value
            .slice(1, -1)
            .split(',')
            .map((entry) => unquote(entry))
            .filter(Boolean);
        }
      }
      continue;
    }
    listKey = null;
    if (key === 'version' && value) {
      const version = unquote(value);
      if (version) meta.version = version;
    }
  }
  return meta;
}

export class SkillsManager {
  private active = new Set<string>();
  private disabled = new Set<string>();
  setDisabled(names: string[]): void {
    this.disabled = new Set(names);
  }
  private infos: SkillInfoView[] = [];
  private readonly guides = new Map<string, AskGuide>();
  private readonly pluginSkillNames = new Set<string>();
  private diagnostics: Array<{ type: string; message: string; path?: string }> =
    [];

  setActive(names: string[]): void {
    this.active = new Set(names);
  }

  getActive(): string[] {
    return [...this.active];
  }

  /**
   * 已激活的插件技能 → 所属插件 id。
   * 助手能用哪些插件引擎命令由它决定：技能是这些命令的开关层。
   */
  activeOwners(): string[] {
    const owners = new Set<string>();
    for (const info of this.infos) {
      if (!this.isVisible(info.name)) continue;
      if (!info.pluginId || info.pluginId === 'builtin') continue;
      owners.add(info.pluginId);
    }
    return [...owners];
  }

  /** 官方装载结果登记（UI 只读清单数据源 + 装载诊断）。 */
  registerLoaded(
    skills: Skill[],
    diagnostics: ResourceDiagnostic[],
    pluginOf: (source: string) => { id: string; label: string } | null,
  ): void {
    this.guides.clear();
    this.infos = skills.map((s) => {
      const owner = pluginOf(s.filePath ?? s.sourceInfo?.source ?? '');
      const pluginId = owner?.id ?? 'builtin';
      const isPlugin = pluginId !== 'builtin';
      // 只有插件技能需要「提问建议」；用户/内置技能不参与闸门。
      const guide = isPlugin
        ? readAskGuide(s.filePath)
        : ({ status: 'missing', text: '' } as const);
      if (isPlugin) this.guides.set(s.name, guide);
      const meta = readSkillMeta(s.filePath);
      return {
        name: s.name,
        description: s.description ?? '',
        pluginId,
        pluginName: owner?.label ?? '内置',
        path: s.filePath,
        scope: s.sourceInfo?.scope ?? 'user',
        source: s.sourceInfo?.source ?? '',
        manualOnly: s.disableModelInvocation === true,
        builtin: false,
        askGuide: isPlugin ? guide.status : 'none',
        ...(meta.version ? { version: meta.version } : {}),
        tags: meta.tags,
        capabilities: meta.capabilities,
      };
    });
    this.pluginSkillNames.clear();
    for (const skill of this.infos) {
      if (!skill.builtin && skill.pluginId !== 'builtin') {
        this.pluginSkillNames.add(skill.name);
      }
    }
    const missing = this.infos.filter((info) => info.askGuide === 'missing');
    this.diagnostics = [
      ...diagnostics.map((d) => ({
        type: d.type,
        message: d.message,
        ...(d.path ? { path: d.path } : {}),
      })),
      ...missing.map((info) => ({
        type: 'warning',
        message: `SKILL.md 缺少「提问建议」节：${info.name}（该域禁止提问）`,
        ...(info.path ? { path: info.path } : {}),
      })),
    ];
  }

  getSkillInfos(): SkillInfoView[] {
    return this.infos.map((info) => ({
      ...info,
      enabled: !this.disabled.has(info.name),
    }));
  }

  getDiagnostics(): Array<{ type: string; message: string; path?: string }> {
    return this.diagnostics;
  }

  /** 插件技能的「提问建议」：ok 才允许提问，missing 一律拒绝。 */
  askGuideOf(name: string): AskGuide | null {
    return this.guides.get(name) ?? null;
  }

  /** 按插件域反查技能（`ask.about.domain` 的兜底）。 */
  skillOfDomain(domain: string): string | null {
    const row = this.infos.find(
      (info) => info.pluginId === domain && this.isVisible(info.name),
    );
    return row?.name ?? null;
  }

  /**
   * 结构化技能上下文：只列当前可见技能，逐技能给出提问策略入口与授权状态。
   *
   * 不注入「提问建议」全文：正文与参考资料由模型按需 read（技能目录已允许）。
   */
  promptContexts(): SkillPromptContext[] {
    const contexts: SkillPromptContext[] = [];
    for (const info of this.infos) {
      if (!this.isVisible(info.name)) continue;
      const isPlugin = info.pluginId !== 'builtin';
      const guide = isPlugin ? this.guides.get(info.name) : undefined;
      const askPolicy: SkillPromptContext['askPolicy'] = !isPlugin
        ? 'none'
        : guide?.status === 'ok'
          ? 'available'
          : 'forbidden';
      const content =
        askPolicy === 'available'
          ? '提问授权：可用。调用 ask 前用 read 读该技能文件的「## 提问建议」节，遵守其中的条件、默认值与不要问清单。'
          : askPolicy === 'forbidden'
            ? '提问授权：禁止（缺少「## 提问建议」节，ask 会被拒）；缺参数改用技能默认值并在回复里说明。'
            : '非插件技能不参与提问授权：不要以它为 about 调用 ask。';
      contexts.push({
        skillId: info.name,
        version: info.version ?? '',
        path: info.path ? pathToFileURL(info.path).href : '',
        askPolicy,
        content,
      });
    }
    return contexts;
  }

  /** 技能是否进入当前会话：disabled 一律剔除；插件技能必须已被选中。 */
  isVisible(name: string): boolean {
    return (
      !this.disabled.has(name) &&
      (!this.pluginSkillNames.has(name) || this.active.has(name))
    );
  }

  /** skillsOverride 过滤体（命令注册面）：插件技能只有被选中才进入。 */
  filterSkills(
    skills: Skill[],
    diagnostics: ResourceDiagnostic[],
  ): { skills: Skill[]; diagnostics: ResourceDiagnostic[] } {
    return {
      skills: skills.filter((skill) => this.isVisible(skill.name)),
      diagnostics,
    };
  }
}

/** 结构化技能 Prompt 上下文：Runtime 按技能 id 生成，不再用标题正则切分。 */
export interface SkillPromptContext {
  skillId: string;
  version: string;
  path: string;
  askPolicy: 'available' | 'forbidden' | 'none';
  content: string;
}

/** 把结构化上下文渲染为系统提示的一段（无可见技能时返回空串）。 */
export function renderSkillPromptContexts(
  contexts: readonly SkillPromptContext[],
): string {
  if (contexts.length === 0) return '';
  const lines = ['## 激活技能与提问策略', ''];
  for (const context of contexts) {
    lines.push(
      `### 技能 ${context.skillId}${context.version ? `（v${context.version}）` : ''}`,
    );
    if (context.path) lines.push(`位置：${context.path}`);
    lines.push(context.content);
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}
