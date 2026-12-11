type NextStep = { label: string; prompt: string };

export const ASSISTANT_REPLY_FENCE = 'workstudio-next-steps';
const FENCE_LINE = /^[ \t]*(`{3,}|~{3,})([^\r\n]*)/gm;

/** 只认回复末尾的顶层专用围栏，保留正文里的列表、引用和代码示例。 */
export function splitAssistantReply(text: string): {
  body: string;
  title?: string;
  steps: NextStep[];
} {
  if (!text.includes(ASSISTANT_REPLY_FENCE)) return { body: text, steps: [] };
  let opening: RegExpMatchArray | undefined;
  for (const line of text.matchAll(FENCE_LINE)) {
    if (!opening) {
      opening = line;
      continue;
    }
    const delimiter = line[1]!;
    const startDelimiter = opening[1]!;
    if (
      delimiter[0] !== startDelimiter[0] ||
      delimiter.length < startDelimiter.length ||
      line[2]!.trim()
    )
      continue;
    if (
      opening[0].startsWith(startDelimiter) &&
      opening[2]!.trim() === ASSISTANT_REPLY_FENCE &&
      !text.slice(line.index! + line[0].length).trim()
    ) {
      return {
        body: text.slice(0, opening.index).trimEnd(),
        ...parseMetadata(
          text.slice(opening.index! + opening[0].length, line.index),
        ),
      };
    }
    opening = undefined;
  }
  if (
    opening?.[0].startsWith(opening[1]!) &&
    opening[2]?.trim() === ASSISTANT_REPLY_FENCE
  ) {
    return { body: text.slice(0, opening.index).trimEnd(), steps: [] };
  }
  return { body: text, steps: [] };
}

function parseMetadata(json: string): { title?: string; steps: NextStep[] } {
  if (json.length > 8_192) return { steps: [] };
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return { steps: [] };
  }
  // 已有会话将建议保存在 JSON 数组里。
  if (Array.isArray(data)) return { steps: parseSteps(data) };
  if (!data || typeof data !== 'object') return { steps: [] };
  const metadata = data as { title?: unknown; steps?: unknown };
  const title = typeof metadata.title === 'string' ? metadata.title.trim() : '';
  return {
    ...(title && title.length <= 40 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(title)
      ? { title }
      : {}),
    steps: parseSteps(metadata.steps),
  };
}

function parseSteps(data: unknown): NextStep[] {
  if (!Array.isArray(data)) return [];
  const steps: NextStep[] = [];
  for (const item of data) {
    if (typeof item?.label !== 'string' || typeof item.prompt !== 'string')
      continue;
    const label = item.label.trim();
    const prompt = item.prompt.trim();
    if (
      !label ||
      label.length > 40 ||
      /[\r\n]/.test(label) ||
      !prompt ||
      prompt.length > 500 ||
      /[\r\n]/.test(prompt) ||
      prompt.startsWith('/') ||
      prompt.startsWith('[附件]') ||
      steps.some((step) => step.label === label || step.prompt === prompt)
    )
      continue;
    steps.push({ label, prompt });
    if (steps.length === 3) break;
  }
  return steps;
}
