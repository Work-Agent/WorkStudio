/**
 * 长文本粘贴判定：把超长纯文本转为文件附件（纯函数，渲染层与测试共用）。
 *
 * 短文本保持原生粘贴；超过阈值的文本按内容特征定扩展名，
 * 生成本地文件后走既有 `session.attach` 链路，Agent 用 `read` 读全文。
 */

/** 低于该长度直接粘贴。 */
export const PASTE_DIRECT_LIMIT = 2000;
/** 超过该长度默认文件化。 */
export const PASTE_FILE_LIMIT = 10_000;
/** 超过该长度强制文件化（不再看内容特征）。 */
export const PASTE_FORCE_LIMIT = 50_000;

export type PasteFileType = 'txt' | 'md' | 'json';

export interface PasteFileDecision {
  fileize: boolean;
  type?: PasteFileType;
  name?: string;
}

function looksJson(text: string): boolean {
  const trimmed = text.trim();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

function looksMarkdown(text: string): boolean {
  const lines = text.split('\n');
  const headings = lines.filter((line) => /^#{1,6}\s+\S/.test(line)).length;
  const listItems = lines.filter((line) =>
    /^\s*(?:[-*+]|\d+[.)])\s+\S/.test(line),
  ).length;
  if (/(^|\n)\s*(```|~~~)/.test(text)) return true;
  if (headings >= 1 && (listItems >= 2 || headings >= 2)) return true;
  return listItems >= 8;
}

function looksStructured(text: string): boolean {
  const lines = text.split('\n').filter((line) => line.trim().length > 0);
  if (lines.length >= 30) return true;
  const logLines = lines.filter((line) =>
    /^\s*(?:\[?\d{4}[-/]\d{2}[-/]\d{2}[ T]\d{2}:\d{2}|\[?(?:ERROR|WARN|WARNING|INFO|DEBUG|TRACE)\]?)/i.test(
      line,
    ),
  ).length;
  if (logLines >= 5) return true;
  if (/(^|\n)\s*(```|~~~)/.test(text)) return true;
  const codeLines = lines.filter((line) =>
    /^\s*(?:import|export|const|let|var|function|class|def|return|if \(|for \(|while \(|#!|package |public |private )/.test(
      line,
    ),
  ).length;
  return codeLines >= 5;
}

/** 按内容特征定扩展名：JSON → md → 纯文本。 */
export function classifyPastedText(text: string): PasteFileType {
  if (looksJson(text)) return 'json';
  if (looksMarkdown(text)) return 'md';
  return 'txt';
}

function stamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

export function pastedFileName(
  type: PasteFileType,
  now: Date = new Date(),
): string {
  return `粘贴内容-${stamp(now)}.${type}`;
}

/**
 * 粘贴文本是否文件化：
 * - 少于 2000 字符：直接粘贴；
 * - 2000–10000 字符：内容特征命中（多行 / JSON / 代码 / 日志 / Markdown）才文件化；
 * - 超过 10000 字符：默认文件化；超过 50000 字符：忽略特征强制文件化。
 */
export function decidePasteFile(
  text: string,
  now: Date = new Date(),
): PasteFileDecision {
  const length = text.length;
  if (length < PASTE_DIRECT_LIMIT) return { fileize: false };
  if (length < PASTE_FILE_LIMIT && !looksStructured(text)) {
    return { fileize: false };
  }
  const type = classifyPastedText(text);
  return { fileize: true, type, name: pastedFileName(type, now) };
}
