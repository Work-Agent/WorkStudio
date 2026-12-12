/**
 * 页面登录（loopback）：打开供应商登录页，等它 302 回本机回调。
 *
 * 与 pi 的大厂 OAuth 完全同构——回调落在主进程，凭证不经过页面 JS：
 *   1. 起一个 127.0.0.1 临时端口（登录结束即关闭）；
 *   2. 打开 `loginUrl?redirect_uri=…&state=…`；
 *   3. 等 `redirect_uri` 命中：校验 state，取 access_token / refresh_token / expires_in；
 *      90 秒等不到就失败退出，避免 UI 一直挂在登录中；
 *   4. 交给调用方保存凭证并关闭授权页，页面只显示处理进度。
 *
 * 供应商侧只需要在登录成功后把 token（或 code + 可换取的接口）带回来。
 */
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { PRODUCT_NAME } from '../../../../shared/product.ts';

export interface PageLoginCredential {
  accessToken: string;
  displayName?: string;
  refreshToken?: string;
  expiresIn?: number;
}

export interface PageLoginOptions {
  loginUrl: string;
  openUrl(url: string): void | Promise<void>;
  signal: AbortSignal;
  timeoutMs?: number;
}

export type OpenAuthorizationPage = (
  url: string,
  options: { title: string; closeOnCallback?: boolean; windowId?: string },
) => Promise<{ activate(): Promise<void>; close(): void; closed: AbortSignal }>;

/** 回跳页：落地即把带 token 的地址从地址栏 / 历史里抹掉，只留一行结果。 */
const SUCCESS_HTML = `<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>正在完成登录</title>
<script>history.replaceState(null, '', '/login-done')</script>
<body style="font:14px/1.7 system-ui;padding:48px;text-align:center;background:Canvas;color:CanvasText">
<h2>正在完成登录</h2><p>${PRODUCT_NAME} 正在保存授权，完成后会返回原页面。</p></body>`;

const FAILURE_HTML = `<!doctype html><meta charset="utf-8"><title>登录失败</title>
<script>history.replaceState(null, '', '/login-failed')</script>
<body style="font:14px/1.7 system-ui;padding:48px;text-align:center">
<h2>登录失败</h2><p>授权信息不完整，请回到 ${PRODUCT_NAME} 重试。</p></body>`;

/** 回跳页属于一次性结果，别让它进磁盘缓存或被当作 referrer 带出去。 */
const CALLBACK_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
};

export async function loginViaLoopback(
  options: PageLoginOptions,
): Promise<PageLoginCredential> {
  options.signal.throwIfAborted();
  const state = randomUUID();
  const { server, port } = await listen();
  const waiting = new AbortController();

  try {
    options.signal.throwIfAborted();
    const target = new URL(options.loginUrl);
    target.searchParams.set(
      'redirect_uri',
      `http://127.0.0.1:${port}/callback`,
    );
    target.searchParams.set('state', state);
    const [credential] = await Promise.all([
      waitForCallback(server, {
        state,
        timeoutMs: options.timeoutMs ?? 90_000,
        signal: AbortSignal.any([options.signal, waiting.signal]),
      }),
      Promise.resolve().then(() => options.openUrl(target.href)),
    ]);
    return credential;
  } finally {
    waiting.abort();
    server.close();
  }
}

function listen(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('回调端口启动失败'));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

function waitForCallback(
  server: Server,
  input: { state: string; timeoutMs: number; signal: AbortSignal },
): Promise<PageLoginCredential> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      finish(new Error('等待授权超时'));
    }, input.timeoutMs);

    const finish = (error: Error | null, value?: PageLoginCredential): void => {
      clearTimeout(timer);
      input.signal.removeEventListener('abort', cancel);
      server.removeAllListeners('request');
      if (error) reject(error);
      else if (value) resolve(value);
    };
    const cancel = (): void => finish(new Error('登录已取消'));
    input.signal.addEventListener('abort', cancel, { once: true });

    server.on('request', (request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/callback') {
        response.writeHead(404).end();
        return;
      }
      const state = url.searchParams.get('state');
      if (state !== input.state) {
        response.writeHead(400, CALLBACK_HEADERS);
        response.end(FAILURE_HTML);
        finish(new Error('回调 state 校验失败'));
        return;
      }
      const denied = url.searchParams.get('error');
      if (denied) {
        response.writeHead(400, CALLBACK_HEADERS);
        response.end(FAILURE_HTML);
        finish(new Error(`授权被拒绝：${denied}`));
        return;
      }
      const credential = credentialOf(url);
      if (!credential) {
        response.writeHead(400, CALLBACK_HEADERS);
        response.end(FAILURE_HTML);
        finish(new Error('回调缺少 access token'));
        return;
      }
      response.writeHead(200, CALLBACK_HEADERS);
      response.end(SUCCESS_HTML);
      finish(null, credential);
    });
  });
}

/** 兼容常见命名：access_token / accessToken / token / key。 */
function credentialOf(url: URL): PageLoginCredential | null {
  const pick = (...names: string[]): string | undefined => {
    for (const name of names) {
      const value = url.searchParams.get(name);
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return undefined;
  };
  const accessToken = pick('access_token', 'accessToken', 'token', 'key');
  if (!accessToken) return null;
  const displayName = pick('display_name');
  const refreshToken = pick('refresh_token', 'refreshToken');
  const expiresRaw = pick('expires_in', 'expiresIn', 'expires');
  const expiresIn = expiresRaw ? Number(expiresRaw) : undefined;
  return {
    accessToken,
    ...(displayName && displayName.length <= 100 ? { displayName } : {}),
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresIn !== undefined && Number.isFinite(expiresIn)
      ? { expiresIn }
      : {}),
  };
}
