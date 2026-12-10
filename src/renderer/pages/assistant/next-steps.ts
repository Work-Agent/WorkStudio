type NextStep = { label: string; prompt: string };

const LANGUAGE = 'workstudio-next-steps';
const FENCE_LINE = /^[ \t]*(`{3,}|~{3,})([^\r\n]*)/gm;

/** 只认回复末尾的顶层专用围栏，保留正文里的列表、引用和代码示例。 */
export function splitNextSteps(text: string): {
  body: string;
  steps: NextStep[];
} {
  if (!text.includes(LANGUAGE)) return { body: text, steps: [] };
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
      opening[2]!.trim() === LANGUAGE &&
      !text.slice(line.index! + line[0].length).trim()
    ) {
      return {
        body: text.slice(0, opening.index).trimEnd(),
        steps: parseSteps(
          text.slice(opening.index! + opening[0].length, line.index),
        ),
      };
    }
    opening = undefined;
  }
  if (opening?.[0].startsWith(opening[1]!) && opening[2]?.trim() === LANGUAGE) {
    return { body: text.slice(0, opening.index).trimEnd(), steps: [] };
  }
  return { body: text, steps: [] };
}

function parseSteps(json: string): NextStep[] {
  // 最多三条单行短文本，先限制待解析体积。
  if (json.length > 8_192) return [];
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return [];
  }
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
