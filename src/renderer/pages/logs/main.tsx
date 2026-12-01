/**
 * 日志窗：主进程日志的实时流。
 *
 * 数据面只有 `shell/logs`：主进程把控制台之外的日志收进有界环形缓冲（`logBus`），
 * 这里按快照订阅，命令 / 订阅 / 插件 / 会话的动静都会跟着出现。
 * 宿主自己开一扇独立窗口（菜单「视图 → 日志」），不占壳层标签。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Pause, Play, Trash2 } from 'lucide-react';
import { command, workStudio } from '../../shared/api/bridge.ts';
import { notifyError } from '../../shared/domains/notices.ts';
import { ToastHost } from '../../shared/domains/toast-host.tsx';
import '../../shared/styles/index.css';

type LogLevel = 'info' | 'warn' | 'error';

interface LogIpcFields {
  op: string;
  origin: string;
  address: string;
  action: string;
  durationMs: number;
  outcome: 'ok' | 'error' | 'missing';
  exitCode?: number;
  error?: string;
  /** 入参 / 返回摘要（主进程已脱敏、截断）。 */
  input?: string;
  result?: string;
}

interface LogRecord {
  seq: number;
  at: number;
  level: LogLevel;
  scope: string;
  message: string;
  ipc?: LogIpcFields;
}

const LEVELS: LogLevel[] = ['info', 'warn', 'error'];

/** 命令（call / send）与订阅（watch / unwatch）分开看：订阅是噪声大头。 */
type OpKind = 'command' | 'subscribe';

const opKindOf = (op: string): OpKind =>
  op === 'watch' || op === 'unwatch' ? 'subscribe' : 'command';

const LEVEL_STYLE: Record<LogLevel, string> = {
  info: 'text-zinc-500 dark:text-zinc-400',
  warn: 'text-amber-600 dark:text-amber-400',
  error: 'text-red-600 dark:text-red-400',
};

function clockOf(at: number): string {
  const date = new Date(at);
  const pad = (value: number, size = 2): string =>
    String(value).padStart(size, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

function DetailRow({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone?: string;
}) {
  return (
    <div className="flex gap-3">
      <span className="w-10 shrink-0 text-zinc-400 dark:text-zinc-600">
        {label}
      </span>
      <span
        className={`min-w-0 flex-1 whitespace-pre-wrap break-all ${
          tone ?? 'text-zinc-700 dark:text-zinc-200'
        }`}
      >
        {value}
      </span>
    </div>
  );
}

function LogWindow() {
  const [source, setSource] = useState<LogRecord[]>([]);
  const [levels, setLevels] = useState<Set<LogLevel>>(new Set(LEVELS));
  const [ops, setOps] = useState<Set<OpKind>>(
    new Set<OpKind>(['command', 'subscribe']),
  );
  const [query, setQuery] = useState('');
  const [paused, setPaused] = useState(false);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [follow, setFollow] = useState(true);
  const frozen = useRef<LogRecord[]>([]);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const bridge = workStudio();
    if (!bridge) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const apply = (data: unknown): void => {
      const entries = (data as { entries?: LogRecord[] } | null)?.entries;
      if (Array.isArray(entries)) setSource(entries);
    };
    const off = bridge.onUpdate((update) => {
      if (update.domain !== 'shell' || update.resource !== 'logs') return;
      if (update.type === 'snapshot' || update.type === 'patch') {
        apply(update.data);
      }
    });
    const bind = (attempt: number): void => {
      void bridge.subscribe('shell', 'logs').then((data) => {
        if (!alive) return;
        if (data === null || data === undefined) {
          if (attempt < 40) timer = setTimeout(() => bind(attempt + 1), 150);
          return;
        }
        apply(data);
      });
    };
    bind(0);
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      off();
      bridge.unsubscribe('shell', 'logs');
    };
  }, []);

  // 暂停时冻结画面：新日志继续进缓冲，恢复后一次补上。
  if (!paused) frozen.current = source;
  const view = paused ? frozen.current : source;

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return view.filter((record) => {
      if (!levels.has(record.level)) return false;
      if (record.ipc && !ops.has(opKindOf(record.ipc.op))) return false;
      if (!needle) return true;
      return (
        record.scope.toLowerCase().includes(needle) ||
        record.message.toLowerCase().includes(needle) ||
        (record.ipc?.address ?? '').toLowerCase().includes(needle)
      );
    });
  }, [view, levels, ops, query]);

  useEffect(() => {
    if (follow && !paused) {
      const list = listRef.current;
      if (list) list.scrollTop = list.scrollHeight;
    }
  }, [rows.length, follow, paused]);

  const toggleOp = (kind: OpKind): void => {
    setOps((current) => {
      const next = new Set(current);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  };

  const toggleLevel = (level: LogLevel): void => {
    setLevels((current) => {
      const next = new Set(current);
      if (next.has(level)) next.delete(level);
      else next.add(level);
      return next;
    });
  };

  const clear = (): void => {
    void command('shell', 'logs', 'clear').catch((error: unknown) =>
      notifyError(
        error instanceof Error ? error.message : String(error),
        'logs',
      ),
    );
  };

  return (
    <div className="flex h-screen flex-col bg-zinc-100 text-zinc-900 dark:bg-[#1a1c1d] dark:text-zinc-100">
      <header className="flex shrink-0 items-center gap-2 border-b border-zinc-200 px-3 py-2 dark:border-[#2c3039]">
        <span className="text-[12px] font-semibold">日志</span>
        <span className="text-[11px] text-zinc-500 dark:text-zinc-500">
          {rows.length} / {view.length}
        </span>
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="过滤（域 / 命令 / 关键词）"
          className="ml-2 w-64 rounded border border-zinc-200 bg-white px-2 py-1 text-[12px] outline-none dark:border-[#303436] dark:bg-[#1c1e1f]"
        />
        <div className="flex items-center gap-1">
          {LEVELS.map((level) => (
            <button
              key={level}
              type="button"
              onClick={() => toggleLevel(level)}
              className={`rounded px-1.5 py-0.5 text-[11px] uppercase transition-colors ${
                levels.has(level)
                  ? `bg-zinc-200 dark:bg-[#2a2d2e] ${LEVEL_STYLE[level]}`
                  : 'text-zinc-400 dark:text-zinc-600'
              }`}
            >
              {level}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1 border-l border-zinc-200 pl-2 dark:border-[#2c3039]">
          {(
            [
              ['command', '命令'],
              ['subscribe', '订阅'],
            ] as Array<[OpKind, string]>
          ).map(([kind, label]) => (
            <button
              key={kind}
              type="button"
              onClick={() => toggleOp(kind)}
              className={`rounded px-1.5 py-0.5 text-[11px] transition-colors ${
                ops.has(kind)
                  ? 'bg-zinc-200 text-zinc-700 dark:bg-[#2a2d2e] dark:text-zinc-200'
                  : 'text-zinc-400 dark:text-zinc-600'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="flex-1" />
        <button
          type="button"
          title={paused ? '继续接收' : '暂停'}
          onClick={() => setPaused((value) => !value)}
          className="flex h-7 w-7 items-center justify-center rounded text-zinc-500 hover:bg-zinc-200 dark:text-zinc-400 dark:hover:bg-[#2a2d2e]"
        >
          {paused ? (
            <Play className="h-3.5 w-3.5" />
          ) : (
            <Pause className="h-3.5 w-3.5" />
          )}
        </button>
        <button
          type="button"
          title={follow ? '不再自动滚动' : '跟随最新'}
          onClick={() => setFollow((value) => !value)}
          className={`rounded px-1.5 py-0.5 text-[11px] transition-colors ${
            follow
              ? 'bg-zinc-200 text-zinc-700 dark:bg-[#2a2d2e] dark:text-zinc-200'
              : 'text-zinc-400 dark:text-zinc-500'
          }`}
        >
          跟随
        </button>
        <button
          type="button"
          title="清空"
          onClick={clear}
          className="flex h-7 w-7 items-center justify-center rounded text-zinc-500 hover:bg-zinc-200 dark:text-zinc-400 dark:hover:bg-[#2a2d2e]"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </header>

      <div
        ref={listRef}
        data-testid="log-list"
        onScroll={(event) => {
          const el = event.currentTarget;
          const atBottom =
            el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          if (atBottom !== follow) setFollow(atBottom);
        }}
        className="min-h-0 flex-1 overflow-y-auto font-mono text-[11.5px] leading-[1.55]"
      >
        {rows.length === 0 && (
          <p className="px-3 py-4 text-[12px] text-zinc-500 dark:text-zinc-500">
            还没有日志。其他窗口里的操作会实时出现在这里。
          </p>
        )}
        {rows.map((record) => {
          const detail = record.ipc;
          const open = expanded.has(record.seq);
          const payload = detail?.input ?? detail?.result;
          return (
            <div
              key={record.seq}
              data-testid="log-row"
              data-level={record.level}
              className="border-b border-zinc-200/60 dark:border-[#24282a]"
            >
              <div
                role="button"
                tabIndex={0}
                onClick={() =>
                  setExpanded((current) => {
                    const next = new Set(current);
                    if (next.has(record.seq)) next.delete(record.seq);
                    else next.add(record.seq);
                    return next;
                  })
                }
                className="flex cursor-pointer gap-2 px-3 py-1 hover:bg-zinc-200/40 dark:hover:bg-[#222526]"
              >
                <span className="shrink-0 text-zinc-400 dark:text-zinc-600">
                  {clockOf(record.at)}
                </span>
                <span
                  className={`w-10 shrink-0 uppercase ${LEVEL_STYLE[record.level]}`}
                >
                  {record.level}
                </span>
                <span className="w-24 shrink-0 truncate text-zinc-500 dark:text-zinc-400">
                  {record.scope}
                </span>
                <span className="min-w-0 flex-1 break-all text-zinc-700 dark:text-zinc-200">
                  {record.message}
                  {detail?.error && !open && (
                    <span className="ml-2 text-red-600 dark:text-red-400">
                      {detail.error}
                    </span>
                  )}
                  {payload && !open && (
                    <span className="ml-2 text-zinc-400 dark:text-zinc-600">
                      {payload.slice(0, 120)}
                      {payload.length > 120 ? '…' : ''}
                    </span>
                  )}
                </span>
                {detail && (
                  <span className="shrink-0 text-zinc-400 dark:text-zinc-600">
                    {detail.origin}
                  </span>
                )}
              </div>
              {open && detail && (
                <div
                  data-testid="log-detail"
                  className="space-y-1 bg-zinc-200/30 px-3 py-1.5 pl-4 dark:bg-[#1f2223]"
                >
                  <DetailRow label="地址" value={detail.address} />
                  <DetailRow label="动作" value={detail.action || '（订阅）'} />
                  <DetailRow label="来源" value={detail.origin} />
                  <DetailRow
                    label="耗时"
                    value={`${detail.durationMs}ms · ${detail.outcome}${
                      detail.exitCode === undefined
                        ? ''
                        : ` · exit ${detail.exitCode}`
                    }`}
                  />
                  {detail.error && (
                    <DetailRow
                      label="错误"
                      value={detail.error}
                      tone="text-red-600 dark:text-red-400"
                    />
                  )}
                  {detail.input && (
                    <DetailRow label="入参" value={detail.input} />
                  )}
                  {detail.result && (
                    <DetailRow label="返回" value={detail.result} />
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <ToastHost />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<LogWindow />);
