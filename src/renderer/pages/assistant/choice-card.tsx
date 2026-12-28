/**
 * Ask Card（architecture.md §6.3）：对话内的选项式提问。
 *
 * 契约：题目与选项来自 Agent（受技能「提问建议」约束），这里只负责呈现与
 * 如实结算——跳过 / 委托都不伪造答案，只回报 status 与已答题。
 */
import { useEffect, useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import type {
  AskAnswer,
  AskOption,
  AskQuestion,
  AskStatus,
  PendingAsk,
} from '../../../shared/types.ts';
import type { ParsedBlock } from '../../../shared/types.ts';

type Selections = Record<string, { values: string[]; custom?: string }>;

function selectionText(
  question: AskQuestion,
  selection: { values: string[]; custom?: string } | undefined,
): string {
  if (!selection) return '';
  const labels = selection.values.map(
    (value) =>
      question.options.find((option) => option.value === value)?.label ?? value,
  );
  if (selection.custom) labels.push(selection.custom);
  return labels.join('、');
}

function collected(
  questions: AskQuestion[],
  selections: Selections,
): AskAnswer['answers'] {
  const answers: AskAnswer['answers'] = [];
  for (const question of questions) {
    const selection = selections[question.id];
    if (!selection) continue;
    if (selection.values.length === 0 && !selection.custom) continue;
    answers.push({
      questionId: question.id,
      values: selection.values,
      ...(selection.custom ? { custom: selection.custom } : {}),
    });
  }
  return answers;
}

export function ChoiceCard({
  pending,
  onSubmit,
}: {
  pending: PendingAsk;
  onSubmit: (status: AskStatus, answers: AskAnswer['answers']) => void;
}) {
  const questions = pending.request.questions;
  const [step, setStep] = useState(0);
  const [selections, setSelections] = useState<Selections>({});
  const [custom, setCustom] = useState('');
  const [sent, setSent] = useState(false);

  // 换卡（新提问）时重置分页与已选。
  useEffect(() => {
    setStep(0);
    setSelections({});
    setCustom('');
    setSent(false);
  }, [pending.id]);

  const question = questions[Math.min(step, questions.length - 1)];
  const skippable = pending.request.skippable !== false;
  const allowDelegate = pending.request.allowDelegate !== false;
  const last = step >= questions.length - 1;
  const selection = question ? selections[question.id] : undefined;

  const submit = (status: AskStatus): void => {
    if (sent) return;
    setSent(true);
    onSubmit(status, collected(questions, selections));
  };

  const pick = (option: AskOption): void => {
    if (!question) return;
    const current = selections[question.id];
    const chosen = current?.values.includes(option.value) ?? false;
    const values = question.multiple
      ? chosen
        ? (current?.values ?? []).filter((value) => value !== option.value)
        : [...(current?.values ?? []), option.value]
      : [option.value];
    setSelections((previous) => ({
      ...previous,
      [question.id]: {
        values,
        ...(current?.custom ? { custom: current.custom } : {}),
      },
    }));
    if (!question.multiple && !last) setStep((index) => index + 1);
  };

  const commitCustom = (): void => {
    if (!question) return;
    const text = custom.trim();
    setSelections((previous) => ({
      ...previous,
      [question.id]: {
        values: previous[question.id]?.values ?? [],
        ...(text ? { custom: text } : {}),
      },
    }));
    setCustom('');
  };

  const title = useMemo(
    () => pending.request.title ?? questions[0]?.title ?? '确认几个问题',
    [pending.request.title, questions],
  );
  if (!question) return null;

  const answered = Boolean(
    selection && (selection.values.length || selection.custom),
  );

  return (
    <div
      data-testid="ask-card"
      className="rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-[#1E2021] shadow-sm"
    >
      <div className="flex items-center gap-1.5 px-2.5 pt-2">
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium">
          {title}
        </span>
        <span className="shrink-0 text-[10.5px] text-zinc-400 dark:text-zinc-500 tabular-nums">
          {step + 1}/{questions.length}
        </span>
        <button
          type="button"
          className="shrink-0 rounded p-0.5 text-zinc-400 hover:bg-zinc-100 disabled:opacity-30 dark:hover:bg-[#2a2d2e]"
          disabled={step === 0}
          onClick={() => setStep((index) => Math.max(0, index - 1))}
          title="上一题"
        >
          <ChevronLeft className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          className="shrink-0 rounded p-0.5 text-zinc-400 hover:bg-zinc-100 disabled:opacity-30 dark:hover:bg-[#2a2d2e]"
          disabled={last}
          onClick={() =>
            setStep((index) => Math.min(questions.length - 1, index + 1))
          }
          title="下一题"
        >
          <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="px-2.5 pt-1.5">
        <div className="text-[12.5px] font-semibold leading-snug">
          {question.title}
        </div>
        {question.detail && (
          <div className="mt-0.5 text-[10.5px] text-zinc-500 dark:text-zinc-400">
            {question.detail}
          </div>
        )}
      </div>

      <div className="mt-1.5 max-h-52 overflow-y-auto px-2.5 pb-1 space-y-1">
        {question.options.map((option) => {
          const active = selection?.values.includes(option.value) ?? false;
          return (
            <button
              key={option.value}
              type="button"
              data-ask-option={option.value}
              onClick={() => pick(option)}
              className={`w-full text-left rounded-md border px-2 py-1.5 flex items-start gap-1.5 ${
                active
                  ? 'border-[#4F6BED] bg-[#4F6BED]/10'
                  : 'border-zinc-200 hover:bg-zinc-100 dark:border-[#2c3039] dark:hover:bg-[#2a2d2e]'
              }`}
            >
              <span className="min-w-0 flex-1">
                <span className="block text-[12px] leading-snug">
                  {option.label}
                </span>
                {option.detail && (
                  <span className="mt-0.5 block text-[10px] text-zinc-500 dark:text-zinc-400">
                    {option.detail}
                  </span>
                )}
              </span>
              <ChevronRight className="w-3 h-3 mt-0.5 shrink-0 text-zinc-400" />
            </button>
          );
        })}

        {question.allowCustom && (
          <div className="flex items-center gap-1.5">
            <input
              value={custom}
              onChange={(event) => setCustom(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitCustom();
                }
              }}
              placeholder="其他（输入后回车）"
              className="min-w-0 flex-1 rounded-md border border-zinc-200 bg-transparent px-2 py-1 text-[11.5px] outline-none focus:border-[#4F6BED] dark:border-[#2c3039]"
            />
            <button
              type="button"
              className="shrink-0 rounded border border-zinc-200 px-1.5 py-1 text-[10.5px] text-zinc-500 hover:bg-zinc-100 dark:border-[#2c3039] dark:hover:bg-[#2a2d2e]"
              onClick={commitCustom}
            >
              填入
            </button>
          </div>
        )}

        {allowDelegate && last && (
          <button
            type="button"
            data-ask-delegate
            onClick={() => submit('delegated')}
            className="w-full text-left rounded-md border border-dashed border-zinc-300 px-2 py-1.5 text-[12px] text-zinc-500 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-[#2a2d2e]"
          >
            帮我决定
          </button>
        )}
      </div>

      <div className="flex items-center gap-2 border-t border-zinc-200 px-2.5 py-1.5 dark:border-[#2c3039]">
        {skippable && (
          <button
            type="button"
            data-ask-skip
            onClick={() => submit('skipped')}
            className="text-[11px] text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200"
          >
            跳过
          </button>
        )}
        <span className="flex-1" />
        <span className="text-[10px] text-zinc-400 dark:text-zinc-500">
          {selectionText(question, selection) || '未选择'}
        </span>
        <button
          type="button"
          data-ask-submit
          disabled={!answered}
          onClick={() => submit('answered')}
          className="rounded-md bg-[#4F6BED] px-2 py-0.5 text-[11px] text-white disabled:opacity-40"
        >
          {last ? '完成' : '下一步'}
        </button>
      </div>
    </div>
  );
}

/** 历史里 `ask` 工具调用的只读快照：看清当时问了什么、选了什么。 */
export function AskSnapshot({
  block,
}: {
  block: Extract<ParsedBlock, { type: 'tool' }>;
}) {
  const parsed = useMemo(() => {
    let request: { title?: string; questions?: AskQuestion[] } | null = null;
    let answer: AskAnswer | null = null;
    try {
      const args =
        typeof block.args === 'string' ? JSON.parse(block.args) : block.args;
      if (args && typeof args === 'object') request = args;
    } catch {
      request = null;
    }
    try {
      const raw = JSON.parse(block.result) as {
        status?: AskStatus;
        answers?: AskAnswer['answers'];
        details?: AskAnswer;
      };
      const candidate = raw?.details ?? raw;
      if (candidate && typeof candidate === 'object' && 'status' in candidate) {
        answer = candidate as AskAnswer;
      }
    } catch {
      answer = null;
    }
    return { request, answer };
  }, [block.args, block.result]);

  const status = parsed.answer?.status;
  const label =
    status === 'skipped'
      ? '已跳过'
      : status === 'delegated'
        ? '已委托给助手'
        : status === 'cancelled'
          ? '已取消'
          : status === 'timeout'
            ? '已超时'
            : status === 'answered'
              ? '已回答'
              : '';
  const questions = parsed.request?.questions ?? [];
  const rowOf = (questionId: string) =>
    parsed.answer?.answers.find((item) => item.questionId === questionId);
  const rowLabels = (questionId: string): string[] => {
    const row = rowOf(questionId);
    if (!row) return [];
    const question = questions.find((item) => item.id === questionId);
    const labels = row.values.map(
      (value) =>
        question?.options?.find((option) => option.value === value)?.label ??
        value,
    );
    if (row.custom) labels.push(row.custom);
    return labels;
  };
  // 收起时也带上选了什么，选择痕迹不必展开才能看到。
  const picked = questions
    .flatMap((question) => rowLabels(question.id))
    .join('、');

  const title = parsed.request?.title ?? questions[0]?.title ?? '选项式提问';

  return (
    <details
      data-tool="ask"
      className="group rounded-lg border border-zinc-200 bg-zinc-50/60 text-zinc-600 dark:border-zinc-800 dark:bg-white/[0.02] dark:text-zinc-300"
    >
      <summary className="flex cursor-pointer select-none list-none items-start gap-2 rounded-lg px-2.5 py-1.5 hover:bg-zinc-100/70 dark:hover:bg-white/[0.04] [&::-webkit-details-marker]:hidden">
        <span className="mt-0.5 shrink-0 rounded bg-zinc-200/70 px-1 py-px font-mono text-[9.5px] font-medium tracking-wide text-zinc-500 uppercase dark:bg-zinc-700/60 dark:text-zinc-300">
          ask
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-1.5">
            <span className="min-w-0 truncate text-[11.5px] font-medium">
              {title}
            </span>
            {label && (
              <span className="shrink-0 rounded-full bg-[#4F6BED]/10 px-1.5 py-px text-[9.5px] leading-normal text-[#4F6BED]">
                {label}
              </span>
            )}
          </span>
          {picked && (
            <span
              data-ask-picked
              className="mt-1 flex min-w-0 items-center gap-1 text-[10.5px] text-zinc-500 group-open:hidden dark:text-zinc-400"
            >
              <Check className="w-2.5 h-2.5 shrink-0 text-[#4F6BED]" />
              <span className="min-w-0 truncate">{picked}</span>
            </span>
          )}
        </span>
        <ChevronDown className="mt-0.5 w-3 h-3 shrink-0 text-zinc-400 transition-transform group-open:rotate-180" />
      </summary>
      <div className="space-y-2 border-t border-zinc-200/80 px-2.5 py-2 dark:border-zinc-800">
        {questions.map((question) => {
          const row = rowOf(question.id);
          const values = row?.values ?? [];
          const answered = Boolean(values.length || row?.custom);
          return (
            <div key={question.id}>
              <div className="text-[11px] font-medium text-zinc-700 dark:text-zinc-200">
                {question.title}
              </div>
              <div
                data-ask-snapshot-question={question.id}
                className="mt-1 flex flex-wrap items-center gap-1"
              >
                {question.options.map((option) => {
                  const active = values.includes(option.value);
                  return (
                    <span
                      key={option.value}
                      data-ask-chosen={active ? option.value : undefined}
                      className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10.5px] leading-snug ${
                        active
                          ? 'border-[#4F6BED]/40 bg-[#4F6BED]/10 text-[#4F6BED] dark:border-[#4F6BED]/50 dark:bg-[#4F6BED]/15'
                          : 'border-zinc-200 text-zinc-400 dark:border-zinc-800 dark:text-zinc-500'
                      }`}
                    >
                      {active && <Check className="w-2.5 h-2.5 shrink-0" />}
                      {option.label}
                    </span>
                  );
                })}
                {row?.custom && (
                  <span
                    data-ask-chosen-custom
                    className="inline-flex items-center gap-1 rounded-md border border-[#4F6BED]/40 bg-[#4F6BED]/10 px-1.5 py-0.5 text-[10.5px] leading-snug text-[#4F6BED] dark:border-[#4F6BED]/50 dark:bg-[#4F6BED]/15"
                  >
                    <Check className="w-2.5 h-2.5 shrink-0" />
                    {row.custom}
                  </span>
                )}
                {!answered && (
                  <span className="text-[10.5px] text-zinc-400 dark:text-zinc-500">
                    未回答
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </details>
  );
}
