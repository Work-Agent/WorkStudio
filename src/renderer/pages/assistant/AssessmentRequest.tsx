import { useEffect, useRef, useState } from 'react';
import { ClipboardCheck } from 'lucide-react';
import { command, workStudio } from '../../shared/api/bridge.ts';
import { instruction, type Step } from './assessment-prompt.ts';
import { bridge } from './bridge.ts';

const domain = 'dingtalk-oa';
const actions = {
  draft: '起草考核',
  explain: '解释评分依据',
  rewrite: '起草评语建议',
  evaluate: '按补充依据复评',
} as const;
type Request = {
  id: string;
  workspaceId: string;
  type: keyof typeof actions;
  count: number;
};

function isRequest(value: unknown, workspaceId: string): value is Request {
  const job = value as Request | undefined;
  return (
    !!job &&
    job.workspaceId === workspaceId &&
    typeof job.id === 'string' &&
    /^[a-f0-9-]{36}$/.test(job.id) &&
    Object.hasOwn(actions, job.type) &&
    Number.isInteger(job.count) &&
    job.count > 0 &&
    job.count <= (job.type === 'draft' ? 200 : 1)
  );
}

export function AssessmentRequest({
  busy,
  skills,
  available,
}: {
  busy: boolean;
  skills: string[];
  available: boolean;
}) {
  const [request, setRequest] = useState<Request | null>(null);
  const [message, setMessage] = useState('');
  const [labels, setLabels] = useState<string[]>([]);
  const [previewReady, setPreviewReady] = useState(false);
  const [running, setRunning] = useState(false);
  const [focus, setFocus] = useState<{
    workspaceId: string;
    id: string;
    label: string;
  } | null>(null);
  const focusId = useRef('');
  const current = useRef<Request | null>(null);
  const active = useRef(false);
  useEffect(() => {
    const api = workStudio();
    const ws = api?.workspaceId;
    if (!api || !ws || !available) return;
    const off = api.onUpdate((update) => {
      if (
        update.type !== 'event' ||
        update.domain !== domain ||
        update.resource !== 'events'
      )
        return;
      const marker = update.data as {
        id?: string;
        workspaceId?: string;
      } | null;
      if (
        marker?.workspaceId === ws &&
        typeof marker.id === 'string' &&
        update.event === 'assessmentFocus'
      ) {
        const id = marker.id;
        focusId.current = id;
        setFocus(null);
        if (!current.current) setMessage('');
        void command<{ label: string }>(domain, domain, 'assessmentFocus', {
          workspaceId: ws,
          id,
          operation: 'get',
        })
          .then(({ label }) => {
            if (
              focusId.current === id &&
              typeof label === 'string' &&
              label.length <= 240
            )
              setFocus({ workspaceId: ws, id, label });
          })
          .catch(() => undefined);
      } else if (
        update.event === 'assessmentBlur' &&
        marker?.workspaceId === ws &&
        marker.id === focusId.current
      ) {
        focusId.current = '';
        setFocus(null);
      } else if (
        update.event === 'assessmentRequest' &&
        isRequest(update.data, ws)
      ) {
        current.current = update.data;
        setRequest(update.data);
        const job = update.data;
        setLabels([]);
        setPreviewReady(false);
        void command<{ labels: string[] }>(domain, domain, 'assessmentStep', {
          workspaceId: ws,
          id: job.id,
          operation: 'preview',
        })
          .then((preview) => {
            if (
              current.current === job &&
              Array.isArray(preview.labels) &&
              preview.labels.length === job.count &&
              preview.labels.every(
                (label) => typeof label === 'string' && label.length <= 240,
              )
            ) {
              setLabels(preview.labels);
              setPreviewReady(true);
            }
          })
          .catch(() => {
            if (current.current === job)
              setMessage('无法核对考核范围，请取消后重新选择。');
          });
        setMessage('');
      } else if (
        [
          'accountChanging',
          'nativeSwitching',
          'nativeReset',
          'assessmentDisconnected',
        ].includes(update.event) ||
        (update.event === 'assessmentStopped' &&
          (update.data as { id?: string } | null)?.id === current.current?.id)
      ) {
        if (update.event !== 'assessmentStopped') {
          focusId.current = '';
          setFocus(null);
        }
        current.current = null;
        setLabels([]);
        setRequest(null);
        setMessage('');
      }
    });
    void api.subscribe(domain, 'events').catch(() => undefined);
    return () => {
      off();
      api.unsubscribe(domain, 'events');
      current.current = null;
      focusId.current = '';
    };
  }, [available]);

  const call = <T,>(
    job: Request,
    operation: string,
    extra: Record<string, unknown> = {},
  ) =>
    command<T>(domain, domain, 'assessmentStep', {
      workspaceId: job.workspaceId,
      id: job.id,
      operation,
      ...extra,
    });
  async function stop(job: Request) {
    if (current.current !== job) return;
    current.current = null;
    setRequest(null);
    setMessage('');
    await call(job, 'stop').catch(() => undefined);
  }

  async function run(job: Request) {
    if (
      !bridge ||
      busy ||
      !previewReady ||
      active.current ||
      current.current !== job
    )
      return;
    active.current = true;
    setRunning(true);
    let completed = 0;
    const activated = [...new Set([...skills, 'ledger-today'])];
    try {
      for (let i = 0; i < job.count && current.current === job; i++) {
        setMessage(`正在处理 ${i + 1} / ${job.count}　${labels[i] ?? ''}`);
        const step = await call<Step>(job, 'next');
        if (current.current !== job) return;
        if (
          step.type !== job.type ||
          !/^[a-f0-9]{64}$/.test(step.key) ||
          !/^[a-f0-9-]{36}$/.test(step.request)
        )
          throw Error();
        const result = await bridge
          .cmd('session.prompt', {
            newSession: true,
            text: instruction(step),
            activeSkills: activated,
          })
          .catch(() => null);
        if (current.current !== job) return;
        const status = await call<{ completed: boolean }>(job, 'finish', {
          request: step.request,
          success: result?.ok === true,
        });
        if (status.completed) completed++;
      }
      if (current.current === job) {
        setRequest(null);
        current.current = null;
        setMessage(
          `${actions[job.type]} · 完成 ${completed} / ${job.count}，${completed < job.count ? '未完成项可在考核页重试' : '请核对结果'}`,
        );
      }
    } catch {
      if (current.current === job) {
        await stop(job);
        setMessage('考核请求已失效，请返回考核页核验并重试。');
      }
    } finally {
      if (!skills.includes('ledger-today')) {
        const live = await command<Array<{ name: string; active: boolean }>>(
          'agent',
          'skills',
          'list',
          {},
        ).catch(() => null);
        const names = Array.isArray(live)
          ? live.filter((skill) => skill.active).map((skill) => skill.name)
          : [];
        if (
          names.length === activated.length &&
          names.every((name) => activated.includes(name))
        ) {
          await bridge
            .cmd('skills.setActive', { names: skills })
            .catch(() => undefined);
        }
      }
      active.current = false;
      setRunning(false);
    }
  }
  if (!available) return null;
  if (!request && !message && focus) {
    const ask = (operation: 'explain' | 'rewrite') => {
      const { id, workspaceId } = focus;
      void command(domain, domain, 'assessmentFocus', {
        id,
        workspaceId,
        operation,
      }).catch(() => {
        if (focusId.current === id) setFocus(null);
      });
    };
    return (
      <div
        data-testid="assessment-focus"
        className="mx-4 mb-2 flex shrink-0 flex-wrap items-center gap-2 rounded-lg bg-indigo-50 px-3 py-2 text-xs text-indigo-700 dark:bg-indigo-400/10 dark:text-indigo-200"
      >
        <ClipboardCheck size={14} />
        <span className="min-w-20 flex-1 truncate" title={focus.label}>
          {focus.label}
        </span>
        <button onClick={() => ask('explain')}>解释依据</button>
        <button onClick={() => ask('rewrite')}>润色评语</button>
      </div>
    );
  }
  if (!request && !message) return null;
  return (
    <div
      data-testid="assessment-request"
      className="mx-4 mb-2 shrink-0 rounded-xl border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-xs leading-5 text-zinc-700 dark:bg-indigo-400/10 dark:border-indigo-400/30 dark:text-zinc-200"
    >
      <div className="flex items-center gap-2 font-medium">
        <ClipboardCheck size={15} />
        {request
          ? `${actions[request.type]} · ${request.count} 份`
          : '智能考核'}
        <button
          className="ml-auto"
          onClick={() => (request ? void stop(request) : setMessage(''))}
        >
          {request ? (running ? '停止后续处理' : '取消') : '关闭'}
        </button>
      </div>
      {message && <div role="status">{message}</div>}
      {request && labels.length > 0 && (
        <div className="my-1 max-h-24 overflow-auto break-words text-zinc-600 dark:text-zinc-300">
          {labels.join('、')}
        </div>
      )}
      {request && !running && (
        <div className="mt-1">
          按人新建任务，使用当前模型和日清技能处理可见指标
          {request.type === 'evaluate'
            ? '及主管补充材料'
            : request.type === 'rewrite'
              ? '及当前评语'
              : ''}
          。仅生成建议。
          <button
            disabled={busy || !previewReady}
            className="mt-1.5 block rounded-md bg-[#435ed0] px-3 py-1 text-white disabled:opacity-60"
            onClick={() => void run(request)}
          >
            {!previewReady
              ? '核对范围中'
              : busy
                ? '等待助手就绪'
                : '开始' + actions[request.type]}
          </button>
        </div>
      )}
    </div>
  );
}
