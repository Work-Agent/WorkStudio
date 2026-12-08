/**
 * 技能激活过滤（architecture.md §6.3.3）。
 *
 * 装载走 pi 官方链（additionalSkillPaths + ResourceLoader），本模块只做激活语义：
 *   插件技能只有被选中才注入；非插件（内置）技能始终注入；disabled 一律剔除。
 */
import type {
  ResourceDiagnostic,
  Skill,
} from '@earendil-works/pi-coding-agent';
import type { AskGuideStatus } from '../../../../../shared/types.ts';
import {
  readAskGuide,
  renderAskGuideBlock,
  type AskGuide,
} from './ask-guide.ts';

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
  enabled?: boolean;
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
      if (!this.active.has(info.name)) continue;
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

  /**
   * 技能是否生效：空选中 = 全量生效（pi 默认），有选中 = 只认选中的。
   * 只用于「提问建议」的注入与闸门；命令清单的过滤另有语义。
   */
  private effective(name: string): boolean {
    return this.active.size === 0 || this.active.has(name);
  }

  /** 插件技能的「提问建议」：ok 才允许提问，missing 一律拒绝。 */
  askGuideOf(name: string): AskGuide | null {
    return this.guides.get(name) ?? null;
  }

  /** 按插件域反查技能（`ask.about.domain` 的兜底）。 */
  skillOfDomain(domain: string): string | null {
    const row = this.infos.find(
      (info) => info.pluginId === domain && this.effective(info.name),
    );
    return row?.name ?? null;
  }

  /**
   * 提问建议进系统提示：只注入生效中、且带该节的插件技能。
   * 不依赖 `read` 技能文件（技能目录在工作区外，读工具够不到）。
   */
  askGuideBlocks(): string[] {
    const blocks: string[] = [];
    for (const info of this.infos) {
      if (!this.effective(info.name)) continue;
      const guide = this.guides.get(info.name);
      if (!guide || guide.status !== 'ok' || !guide.text) continue;
      blocks.push(renderAskGuideBlock(info.name, guide));
    }
    return blocks;
  }

  /** 插件技能按需注入；内置技能保持官方默认。 */
  filterAppendSystemPrompt(base: string[]): string[] {
    return base
      .map((block) => this.filterBlock(block))
      .filter((block): block is string => Boolean(block));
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

  private filterBlock(block: string): string {
    const sections = block.split(/(?=## Skill: |### |## )/).filter(Boolean);
    if (sections.length <= 1) return block;
    const kept = sections.filter((section) => {
      const match = section.match(/^##+ .*?\b([\w-]+)\b/);
      const name = match?.[1];
      if (!name || !this.pluginSkillNames.has(name)) return true;
      return this.active.has(name);
    });
    return kept.join('');
  }
}
