/**
 * 助手回复中的本地文件引用识别（纯函数）。
 *
 * 识别 Markdown 链接 `[name](file://…)` 与裸 `file://…`（含行内代码），
 * 抽出为可点击的文件芯片引用，正文保留可读文字，避免路径铺满气泡。
 */

export interface AssistantFileRef {
  name: string;
  ref: string;
}

function nameOfRef(ref: string): string {
  const clean = (ref.split(/[?#]/, 1)[0] ?? ref).replace(/\/+$/, '');
  const base = clean.split(/[\\/]/).pop() ?? clean;
  try {
    return decodeURIComponent(base) || base;
  } catch {
    return base;
  }
}

const LINK = /\[([^\]]+)\]\((file:\/\/[^\s)]+)\)/g;
const WHOLE_LINK =
  /^\s*(?:[-*+]\s+|\d+[.)]\s+)?\[([^\]]+)\]\((file:\/\/[^\s)]+)\)\s*$/;
const ANGLE_REF = /<(file:\/\/[^\s>]+)>/g;
const CODE_REF = /`(file:\/\/[^`\s]+)`/g;
const BARE_REF =
  /(^|[\s(（「【"'，,：:])(file:\/\/[^\s<>()（）[\]【】，。；：、！？"']+)/g;

/** 正文 → 去掉链接包裹的文本 + 去重后的文件引用。 */
export function extractAssistantFiles(text: string): {
  body: string;
  files: AssistantFileRef[];
} {
  const files: AssistantFileRef[] = [];
  const seen = new Set<string>();
  const push = (ref: string, label?: string): void => {
    if (seen.has(ref)) return;
    seen.add(ref);
    const name = (label ?? '').trim() || nameOfRef(ref);
    files.push({ name, ref });
  };
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const whole = WHOLE_LINK.exec(line);
    if (whole) {
      push(whole[2]!, whole[1]);
      continue;
    }
    let next = line.replace(LINK, (_match, label: string, ref: string) => {
      push(ref, label);
      return label;
    });
    next = next.replace(ANGLE_REF, (_match, ref: string) => {
      push(ref);
      return '';
    });
    next = next.replace(CODE_REF, (_match, ref: string) => {
      push(ref);
      return '';
    });
    next = next.replace(BARE_REF, (_match, prefix: string, ref: string) => {
      push(ref);
      return prefix;
    });
    out.push(next.replace(/[ \t]+$/g, ''));
  }
  const body = out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { body, files };
}
