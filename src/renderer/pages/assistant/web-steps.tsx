import {
  Check,
  CircleAlert,
  Globe,
  LoaderCircle,
  Sparkles,
} from 'lucide-react';
import {
  browserStepTitle,
  type BrowserStep,
} from '../../../shared/session-task.ts';
import type { WebStep } from './format.ts';

/** 只展示实际执行的网页动作。隐藏选择器、输入值和网页返回的原始数据。 */
export function WebSteps({
  steps,
  live = false,
  waiting,
}: {
  steps: (WebStep & { label?: string })[];
  live?: boolean;
  waiting?: string;
}) {
  if (!steps.length) return null;
  const hasError = steps.some(
    (step) => step.status === 'error' || step.status === 'interrupted',
  );
  const rows = (
    <ol className="relative ml-2.5 border-l border-slate-200 pl-5 dark:border-zinc-700">
      {steps.map((step) => {
        const failed = step.status === 'error' || step.status === 'interrupted';
        const pending = step.status === 'running';
        const Icon = failed ? CircleAlert : pending ? LoaderCircle : Check;
        return (
          <li key={step.id} className="relative my-3.5 text-[13.5px] leading-5">
            <span
              className={
                'absolute -left-[31px] top-0 grid size-5 place-items-center rounded-full ring-[3px] ring-white dark:ring-[#1b1e25] ' +
                (failed
                  ? 'bg-orange-100 text-orange-700'
                  : pending
                    ? 'bg-indigo-100 text-indigo-600'
                    : 'bg-emerald-50 text-emerald-700')
              }
            >
              <Icon
                aria-hidden
                size={13}
                strokeWidth={2.3}
                className={pending ? 'motion-safe:animate-spin' : ''}
              />
            </span>
            <span
              className={
                pending ? 'font-medium text-[#405dde] dark:text-indigo-300' : ''
              }
            >
              {pending ? (waiting === step.id ? '等待确认 · ' : '正在') : ''}
              {browserStepTitle(step)}
            </span>
            {failed && (
              <span className="ml-2 text-xs text-orange-600 dark:text-orange-300">
                {step.status === 'error' ? '未成功' : '未确认完成'}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
  if (live)
    return (
      <div data-testid="browser-steps" className="py-1">
        <div className="flex items-center gap-2 font-semibold text-[13px]">
          <Sparkles className="size-6 rounded-lg bg-indigo-50 p-1 text-indigo-600 dark:bg-indigo-950 dark:text-indigo-300" />
          Titan 助手
        </div>
        {rows}
      </div>
    );
  return (
    <details data-testid="browser-history" className="my-2">
      <summary className="cursor-pointer select-none text-[12.5px] text-slate-500 dark:text-zinc-400">
        <Globe className="mx-1 inline" size={14} />
        网页操作 · {steps.length} 步{hasError ? ' · 有未完成的操作' : ''}
      </summary>
      {rows}
    </details>
  );
}

export function currentWebSteps(
  steps: BrowserStep[] | undefined,
  fallback: WebStep[],
) {
  if (!steps?.length) return fallback;
  return steps.map(
    ({ id, label, name, error, done }): WebStep & { label?: string } => ({
      id,
      name,
      label,
      status: error ? 'error' : done ? 'done' : 'running',
    }),
  );
}
