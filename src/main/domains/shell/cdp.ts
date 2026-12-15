/**
 * CDP 会话：网页自动化操作（点击 / 输入 / 求值 / 截图）的通道。
 *
 * Electron 的 `webContents.debugger` 就是该 WebContents 的 CDP 客户端，
 * 与 DevTools 同一个后端。约束有三条：
 *   - 一个 WebContents 同时只能挂一个 debugger，DevTools 打开时 attach 会失败，
 *     所以打开 DevTools 时让位，关闭后的下一条命令按需重新 attach；
 *   - `sendCommand` 自身没有超时，页面卡死时不能把调用方挂死，每条命令都封顶；
 *   - 视图销毁前显式 detach，避免留下半挂的会话。
 */
import type { WebContents } from 'electron';

const PROTOCOL_VERSION = '1.3';
const DEFAULT_TIMEOUT_MS = 15_000;

/** CDP `Runtime.evaluate` 的返回：正常取 `result.value`，异常看 `exceptionDetails`。 */
interface EvaluateResponse<T> {
  result: {
    type?: string;
    value?: T;
    description?: string;
    unserializableValue?: string;
  };
  exceptionDetails?: {
    text?: string;
    exception?: { description?: string; value?: unknown };
  };
}

export class CdpClient {
  /** 注册过 devtools 让位监听的 WebContents。 */
  private readonly watched = new WeakSet<WebContents>();

  isAttached(wc: WebContents): boolean {
    return !wc.isDestroyed() && wc.debugger.isAttached();
  }

  /** 显式附加：失败时把 Electron 的原因翻成能看懂的一句话。 */
  attach(wc: WebContents): void {
    if (wc.isDestroyed()) throw new Error('网页已关闭');
    this.watch(wc);
    if (wc.debugger.isAttached()) return;
    try {
      wc.debugger.attach(PROTOCOL_VERSION);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`无法附加页面调试器（DevTools 打开时不可用）：${detail}`);
    }
  }

  detach(wc: WebContents): void {
    if (wc.isDestroyed() || !wc.debugger.isAttached()) return;
    try {
      wc.debugger.detach();
    } catch {
      /* 已经断开：不用再报错 */
    }
  }

  /**
   * 发送一条 CDP 命令：按需 attach，带超时。
   *
   * 页面自己切文档 / DevTools 抢走后 debugger 会掉，掉了就重挂一次再重发——
   * 只有断言式错误才直接抛出，不盲目重试。
   */
  async send<T>(
    wc: WebContents,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<T> {
    if (wc.isDestroyed()) throw new Error('网页已关闭');
    this.attach(wc);
    try {
      return await this.command<T>(wc, method, params, timeoutMs);
    } catch (error) {
      if (wc.isDestroyed() || wc.debugger.isAttached()) throw error;
      this.attach(wc);
      return this.command<T>(wc, method, params, timeoutMs);
    }
  }

  /** 在页面主世界里求值：`returnByValue` + `awaitPromise`，异常栈直接带回。 */
  async evaluate<T>(
    wc: WebContents,
    expression: string,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<T> {
    const response = await this.send<EvaluateResponse<T>>(
      wc,
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      },
      timeoutMs,
    );
    const failure = response.exceptionDetails;
    if (failure) {
      const detail =
        failure.exception?.description ?? failure.text ?? '页面脚本执行失败';
      throw new Error(detail);
    }
    return response.result.value as T;
  }

  private async command<T>(
    wc: WebContents,
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        wc.debugger.sendCommand(method, params) as Promise<T>,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`页面调试命令超时：${method}`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 用户打开 DevTools：debugger 让位，关闭后下一条命令会重新 attach。 */
  private watch(wc: WebContents): void {
    if (this.watched.has(wc)) return;
    this.watched.add(wc);
    wc.on('devtools-opened', () => {
      this.detach(wc);
    });
  }
}
