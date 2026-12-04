/**
 * 技能「提问建议」抽取（architecture.md §6.3）。
 *
 * 提问的授权来源是插件 SKILL.md 的 `## 提问建议` 节：有则原文进系统提示，
 * 无则禁止该域提问（fail-closed）。这里只做文本处理，不解释语义。
 */
import { readFileSync } from 'node:fs';

export const ASK_GUIDE_HEADING = '## 提问建议';

/** 单节上限：超长截断，避免把系统提示挤爆。 */
const MAX_GUIDE_CHARS = 2048;

export interface AskGuide {
  status: 'ok' | 'missing';
  text: string;
}

/** 从 SKILL.md 原文里取「提问建议」节正文（不含标题行本身）。 */
export function extractAskGuide(markdown: string): AskGuide | null {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const start = lines.findIndex((line) =>
    new RegExp(`^${ASK_GUIDE_HEADING}\\s*$`).test(line.trim()),
  );
  if (start < 0) return null;
  const body: string[] = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    // 同级或更高级标题即本节结束；代码块里的 `## ` 不会出现在模板里。
    if (/^#{1,2}\s/.test(line)) break;
    body.push(line);
  }
  const text = body.join('\n').trim();
  // 空节等于没写：不放行提问（授权必须有可用的内容）。
  if (!text) return null;
  return { status: 'ok', text: text.slice(0, MAX_GUIDE_CHARS) };
}

/** 读技能文件并抽取；读不到按缺失处理（不抛错，装载不能因此失败）。 */
export function readAskGuide(filePath: string | undefined): AskGuide {
  if (!filePath) return { status: 'missing', text: '' };
  let markdown: string;
  try {
    markdown = readFileSync(filePath, 'utf-8');
  } catch {
    return { status: 'missing', text: '' };
  }
  return extractAskGuide(markdown) ?? { status: 'missing', text: '' };
}

/** 注入系统提示的一节：标题 + 原文，标明它约束哪一域。 */
export function renderAskGuideBlock(skill: string, guide: AskGuide): string {
  return [`### 提问建议 · ${skill}`, guide.text].join('\n');
}
