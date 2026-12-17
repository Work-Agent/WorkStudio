/**
 * 命令授权卡（architecture.md §6.4）：确认助手要执行的插件命令。
 *
 * 与 Ask Card 分开：这里只确认「是否允许执行」，参数由宿主裁剪后展示。
 * 可选范围由命令的 maxGrant 决定；主进程还会二次校验，越权选项直接拒绝。
 */
import { useEffect, useState } from 'react';
import { ShieldAlert, ShieldCheck, FileText, Globe } from 'lucide-react';
import type {
  PendingPermission,
  PermissionDecision,
} from '../../../shared/types.ts';

const SCOPE_LABEL: Record<string, string> = {
  once: '仅这次',
  session: '本次会话',
  always: '始终允许',
};

const SCOPE_HINT: Record<string, string> = {
  once: '只放行当前这次输入',
  session: '本工作区、本次应用运行内有效',
  always: '写入设置，命令变化或插件升级后失效',
};

/** 过期时间只做提示：真正结算仍以主进程计时器为准。 */
function useRemaining(expiresAt: number | null): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (expiresAt === null) return;
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [expiresAt]);
  if (expiresAt === null) return '';
  const minutes = Math.max(0, Math.ceil((expiresAt - now) / 60_000));
  return minutes > 0 ? `约 ${minutes} 分钟后失效` : '即将失效';
}

function scopesOf(maxGrant: PendingPermission['request']['maxGrant']) {
  if (maxGrant === 'once') return ['once'] as const;
  if (maxGrant === 'session') return ['once', 'session'] as const;
  return ['once', 'session', 'always'] as const;
}

export function PermissionCard({
  pending,
  onSubmit,
}: {
  pending: PendingPermission;
  onSubmit: (decision: PermissionDecision) => void;
}) {
  const [sent, setSent] = useState<PermissionDecision | 'deny' | null>(null);
  const remaining = useRemaining(pending.expiresAt);
  const request = pending.request;

  useEffect(() => {
    setSent(null);
  }, [pending.id]);

  const submit = (decision: PermissionDecision | 'deny'): void => {
    if (sent) return;
    setSent(decision);
    onSubmit(decision);
  };

  const action = request.webAction;
  if (action) {
    const upload = action.type === 'upload';
    return (
      <section
        data-testid="permission-card"
        className="rounded-xl border border-[#cdd8fb] bg-white p-4 text-[13px] text-slate-800 shadow-sm dark:border-indigo-800 dark:bg-zinc-900 dark:text-zinc-100"
      >
        <h3 className="flex items-center gap-2 text-[14px] font-semibold">
          <ShieldCheck className="shrink-0 text-indigo-500" size={18} />
          {upload ? '允许网站接收文件吗？' : '允许执行此网页操作吗？'}
        </h3>
        <div className="mt-2 flex items-start gap-2 break-all font-semibold">
          <Globe size={15} className="mt-0.5 shrink-0" />
          <bdi>{action.origin}</bdi>
        </div>
        {action.destination && (
          <div className="break-all">
            表单将提交至 <bdi>{action.destination}</bdi>
          </div>
        )}
        {!upload && (
          <div className="mt-2 break-all">
            即将点击「<bdi>{action.label || '提交表单'}</bdi>」
          </div>
        )}
        {action.files && (
          <div className="mt-2 max-h-32 overflow-y-auto rounded-lg bg-slate-50 px-3 dark:bg-zinc-800">
            {action.files.map((file, i) => (
              <div key={i} className="flex items-start gap-2 py-2">
                <FileText
                  size={17}
                  className="mt-1 shrink-0 text-emerald-600"
                />
                <div className="min-w-0 break-all">
                  <bdi className="font-medium">{file.name}</bdi>
                  <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                    <bdi>{file.path}</bdi>
                    <br />
                    {file.size.toLocaleString()} 字节 ·{' '}
                    {new Date(file.modified).toLocaleString()} 修改
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
        <p className="my-2.5 text-xs text-slate-600 dark:text-zinc-300">
          {request.command.summary}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-permission-deny
            disabled={!!sent}
            onClick={() => submit('deny')}
            className="rounded-lg border border-slate-200 px-3 py-1.5 hover:bg-slate-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
          >
            取消
          </button>
          <span className="min-w-0 flex-1 truncate text-[11px] text-slate-500">
            {remaining}
          </span>
          {[...scopesOf(request.maxGrant)].reverse().map((scope) => {
            const label =
              scope === 'once'
                ? upload
                  ? '允许本次上传'
                  : '允许本次操作'
                : scope === 'session'
                  ? '本会话始终允许'
                  : '始终允许';
            const hint =
              scope === 'once'
                ? upload
                  ? '只允许这一次上传'
                  : '只允许这一次网页操作'
                : scope === 'session'
                  ? '当前助手会话内，写入类网页操作与文件上传不再确认（应用重启后失效）'
                  : '全部允许：不再确认网页操作，可在「设置 → 偏好设置」重新开启';
            return (
              <button
                key={scope}
                type="button"
                data-permission={scope}
                title={hint}
                disabled={!!sent}
                onClick={() => submit(scope)}
                className={
                  scope === 'once'
                    ? 'rounded-lg bg-[#4965e9] px-3 py-1.5 font-medium text-white hover:bg-[#3652ca] disabled:opacity-50'
                    : 'rounded-lg border border-slate-200 px-3 py-1.5 text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800'
                }
              >
                {label}
              </button>
            );
          })}
        </div>
      </section>
    );
  }
  const scopes = scopesOf(request.maxGrant);

  return (
    <div
      data-testid="permission-card"
      className="rounded-lg border border-amber-300/70 dark:border-amber-500/40 bg-white dark:bg-[#1E2021] shadow-sm"
    >
      <div className="flex items-center gap-1.5 px-2.5 pt-2">
        <ShieldAlert className="w-3.5 h-3.5 shrink-0 text-amber-500" />
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium">
          允许执行命令？
        </span>
        {remaining && (
          <span className="shrink-0 text-[10px] text-zinc-400 dark:text-zinc-500">
            {remaining}
          </span>
        )}
      </div>

      <div className="px-2.5 pt-1.5 space-y-0.5">
        <div className="font-mono text-[11.5px] break-all">
          {request.command.domain}/{request.command.resource}{' '}
          {request.command.action}
        </div>
        <div className="text-[10.5px] text-zinc-500 dark:text-zinc-400">
          {request.command.pluginName ?? request.command.pluginId} ·{' '}
          {request.command.summary}
        </div>
        <div className="text-[10.5px] text-zinc-500 dark:text-zinc-400">
          {request.reason === 'max-grant'
            ? '该命令要求人工确认后才执行。'
            : '该命令未声明可自动执行，需要你授权。'}
          {request.skills?.length
            ? ` 已激活技能：${request.skills.join('、')}`
            : ''}
        </div>
      </div>

      {request.input.length > 0 && (
        <div className="mt-1.5 max-h-44 overflow-y-auto px-2.5 pb-1 space-y-1">
          {request.input.map((row) => (
            <div key={row.name} className="text-[10.5px] leading-snug">
              <span className="text-zinc-500 dark:text-zinc-400">
                {row.name}
              </span>
              {row.truncated && (
                <span className="ml-1 text-amber-600 dark:text-amber-400">
                  （已截断）
                </span>
              )}
              <div className="mt-0.5 whitespace-pre-wrap break-all font-mono text-[10.5px] text-zinc-700 dark:text-zinc-300">
                {row.value}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="mt-1.5 flex items-center gap-1.5 border-t border-zinc-200 px-2.5 py-1.5 dark:border-[#2c3039]">
        <button
          type="button"
          data-permission-deny
          disabled={sent !== null}
          onClick={() => submit('deny')}
          className="text-[11px] text-zinc-500 hover:text-zinc-700 disabled:opacity-40 dark:text-zinc-400 dark:hover:text-zinc-200"
        >
          拒绝
        </button>
        <span className="flex-1" />
        {[...scopes].reverse().map((scope) => (
          <button
            key={scope}
            type="button"
            data-permission={scope}
            title={SCOPE_HINT[scope]}
            disabled={sent !== null}
            onClick={() => submit(scope)}
            className={
              scope === 'once'
                ? 'rounded-md bg-[#4F6BED] px-2 py-0.5 text-[11px] text-white disabled:opacity-40'
                : 'rounded-md border border-zinc-300 px-2 py-0.5 text-[11px] text-zinc-600 hover:bg-zinc-100 disabled:opacity-40 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-[#2a2d2e]'
            }
          >
            {SCOPE_LABEL[scope]}
          </button>
        ))}
      </div>
    </div>
  );
}
