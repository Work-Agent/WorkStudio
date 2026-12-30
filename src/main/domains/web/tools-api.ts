/**
 * 网页工具后端：网页搜索/抓取的唯一网络入口。
 *
 * 工具层只看到 search / fetchPage / availability / settings；
 * 凭据解析、网关地址拼装、超时与取消、搜索限速、响应校验与错误映射都在这里。
 * 密钥只用于请求头，不进入参数、日志或错误消息；上游响应原文不回显给模型。
 */

export interface WebToolsAccess {
  baseUrl: string;
  apiKey: string;
}

export interface WebToolsAvailability {
  search: boolean;
  fetch: boolean;
}

export interface WebToolsSettings {
  searchEnabled: boolean;
  fetchEnabled: boolean;
  maxQueries: number;
  resultLimit: number;
  summaryChars: number;
  fetchChars: number;
  searchTimeoutMs: number;
  fetchTimeoutMs: number;
  searchMinIntervalMs: number;
  maxResponseBytes: number;
}

export interface WebSearchItem {
  title: string;
  url: string;
  snippet: string;
  summary: string;
  content: string;
  date?: string;
  siteName?: string;
  rerankScore?: number;
}

export interface WebSearchResponse {
  items: WebSearchItem[];
  answer?: string;
}

export interface WebFetchResponse {
  title: string;
  content: string;
}

export class WebToolsError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly requestId?: string;

  constructor(
    code: string,
    message: string,
    retryable: boolean,
    requestId?: string,
  ) {
    super(message);
    this.name = 'WebToolsError';
    this.code = code;
    this.retryable = retryable;
    this.requestId = requestId;
  }
}

type FetchLike = typeof fetch;

export interface WebToolsBackendOptions {
  /** 解析可用凭据；返回 null 视为未配置，不抛错。 */
  resolveAccess: () => Promise<WebToolsAccess | null>;
  /** 额外请求头（如桌面端来源标记）；由调用方按条件提供，不覆盖鉴权与内容类型。 */
  resolveHeaders?: () =>
    | Promise<Record<string, string>>
    | Record<string, string>;
  settings?: WebToolsSettings;
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchLike;
}

function envFlag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return fallback;
  return !['0', 'false', 'off', 'no'].includes(normalized);
}

function envInt(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

/** 部署级配置（环境变量），不向模型暴露。 */
export function loadWebToolsSettings(
  env: Record<string, string | undefined> = process.env,
): WebToolsSettings {
  return {
    searchEnabled: envFlag(env['WS_WEB_TOOLS_SEARCH'], true),
    fetchEnabled: envFlag(env['WS_WEB_TOOLS_FETCH'], true),
    maxQueries: envInt(env['WS_WEB_TOOLS_MAX_QUERIES'], 4, 1, 10),
    resultLimit: envInt(env['WS_WEB_TOOLS_RESULT_LIMIT'], 8, 1, 50),
    summaryChars: envInt(env['WS_WEB_TOOLS_SUMMARY_CHARS'], 600, 100, 4000),
    fetchChars: envInt(env['WS_WEB_TOOLS_FETCH_CHARS'], 16000, 1000, 100000),
    searchTimeoutMs: envInt(
      env['WS_WEB_TOOLS_SEARCH_TIMEOUT_MS'],
      20000,
      1000,
      120000,
    ),
    fetchTimeoutMs: envInt(
      env['WS_WEB_TOOLS_FETCH_TIMEOUT_MS'],
      30000,
      1000,
      120000,
    ),
    searchMinIntervalMs: envInt(
      env['WS_WEB_TOOLS_SEARCH_INTERVAL_MS'],
      200,
      0,
      5000,
    ),
    maxResponseBytes: envInt(
      env['WS_WEB_TOOLS_MAX_RESPONSE_BYTES'],
      5 * 1024 * 1024,
      64 * 1024,
      50 * 1024 * 1024,
    ),
  };
}

function parseBaseUrl(baseUrl: string): URL | null {
  try {
    const url = new URL(baseUrl.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname) return null;
    return url;
  } catch {
    return null;
  }
}

/** 网关地址支持带或不带 `/v1` 后缀，两种写法都落到 `/v1/tools/<tool>`。 */
export function toolsEndpoint(
  baseUrl: string,
  tool: 'search' | 'fetch',
): string {
  const url = parseBaseUrl(baseUrl);
  if (!url) {
    throw new WebToolsError('invalid_config', '网页工具网关地址无效', false);
  }
  const basePath = url.pathname.replace(/\/+$/, '');
  const suffix = basePath.endsWith('/v1')
    ? `/tools/${tool}`
    : `/v1/tools/${tool}`;
  url.pathname = `${basePath}${suffix}`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

const PROVIDER_ERROR_MESSAGES: Record<string, string> = {
  '400001': '网页工具请求参数不合法',
  '401002': '网页工具鉴权失败（API Key 无效或已停用）',
  '403001': 'API Key 没有网页工具权限',
  '403006': '网页搜索/网页抓取插件未开通或已停用',
  '404001': '网页正文不可用',
  '413001': '网页工具请求体过大',
  '429002': '网页工具超出 QPS 限额，请稍后再试',
  '429007': '网页工具服务繁忙，请稍后再试',
  '500001': '网页工具平台内部错误',
  '502001': '网页工具服务通信异常',
  '502003': '网页工具服务通信异常',
  '503001': '网页工具服务暂不可用',
  '504001': '网页工具处理超时，请稍后再试',
  '504002': '网页工具服务繁忙，请稍后再试',
};

function isRetryableProviderCode(code: string): boolean {
  return code === '429002' || code === '429007' || code.startsWith('5');
}

function invalidResponse(
  message = '网页工具返回的数据格式不正确',
): WebToolsError {
  return new WebToolsError('invalid_response', message, false);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

async function readResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const body = response.body;
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw invalidResponse('网页工具响应过大');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/** Node fetch 把重定向拒绝包在 `cause` 里（外层只有 "fetch failed"）。 */
function isRedirectFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    if (current instanceof Error && /redirect/i.test(current.message)) {
      return true;
    }
    current =
      current && typeof current === 'object'
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return false;
}

function parseSearchResponse(raw: string): WebSearchResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalidResponse('网页工具返回了无法解析的数据');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw invalidResponse();
  }
  const record = parsed as Record<string, unknown>;
  const rawResults = record['results'];
  if (!Array.isArray(rawResults)) throw invalidResponse();
  const items: WebSearchItem[] = [];
  for (const entry of rawResults) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw invalidResponse();
    }
    const item = entry as Record<string, unknown>;
    const title = item['title'];
    const url = item['url'];
    if (typeof title !== 'string' || typeof url !== 'string' || !url.trim()) {
      throw invalidResponse();
    }
    const normalized: WebSearchItem = {
      title: title.trim(),
      url: url.trim(),
      snippet: typeof item['snippet'] === 'string' ? item['snippet'] : '',
      summary: typeof item['summary'] === 'string' ? item['summary'] : '',
      content: typeof item['content'] === 'string' ? item['content'] : '',
    };
    const date = nonEmptyString(item['date']);
    if (date) normalized.date = date;
    const siteName = nonEmptyString(item['site_name']);
    if (siteName) normalized.siteName = siteName;
    const score = item['rerank_score'];
    if (typeof score === 'number' && Number.isFinite(score)) {
      normalized.rerankScore = score;
    }
    items.push(normalized);
  }
  const answer = nonEmptyString(record['answer']);
  return answer ? { items, answer } : { items };
}

function parseFetchResponse(raw: string): WebFetchResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalidResponse('网页工具返回了无法解析的数据');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw invalidResponse();
  }
  const record = parsed as Record<string, unknown>;
  const title = record['title'];
  const content = record['content'];
  if (typeof title !== 'string' || typeof content !== 'string') {
    throw invalidResponse();
  }
  return { title, content };
}

function waitWithSignal(
  promise: Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      new WebToolsError('cancelled', '网页工具请求已取消', false),
    );
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () =>
      reject(new WebToolsError('cancelled', '网页工具请求已取消', false));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class WebToolsBackend {
  readonly settings: WebToolsSettings;
  private readonly resolveAccess: () => Promise<WebToolsAccess | null>;
  private readonly resolveHeaders?: () =>
    | Promise<Record<string, string>>
    | Record<string, string>;
  private readonly fetchImpl: FetchLike;
  private searchQueue: Promise<void> = Promise.resolve();
  private lastSearchStart = 0;

  constructor(options: WebToolsBackendOptions) {
    this.settings = options.settings ?? loadWebToolsSettings(options.env);
    this.resolveAccess = options.resolveAccess;
    this.resolveHeaders = options.resolveHeaders;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** 每次模型调用前查询：凭据可用且对应工具未被部署配置关闭。 */
  async availability(): Promise<WebToolsAvailability> {
    if (!this.settings.searchEnabled && !this.settings.fetchEnabled) {
      return { search: false, fetch: false };
    }
    const access = await this.resolveUsableAccess();
    if (!access) return { search: false, fetch: false };
    return {
      search: this.settings.searchEnabled,
      fetch: this.settings.fetchEnabled,
    };
  }

  async search(
    query: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<WebSearchResponse> {
    if (!this.settings.searchEnabled) {
      throw new WebToolsError(
        'tool_disabled',
        '网页搜索已在部署配置中关闭',
        false,
      );
    }
    const access = await this.requireAccess();
    await this.paceSearch(options.signal);
    const raw = await this.request(
      access,
      'search',
      {
        query,
        count: this.settings.resultLimit,
        need_content: false,
      },
      options.signal,
      this.settings.searchTimeoutMs,
    );
    return parseSearchResponse(raw);
  }

  async fetchPage(
    url: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<WebFetchResponse> {
    if (!this.settings.fetchEnabled) {
      throw new WebToolsError(
        'tool_disabled',
        '网页抓取已在部署配置中关闭',
        false,
      );
    }
    const access = await this.requireAccess();
    const raw = await this.request(
      access,
      'fetch',
      { url },
      options.signal,
      this.settings.fetchTimeoutMs,
    );
    return parseFetchResponse(raw);
  }

  private async resolveUsableAccess(): Promise<WebToolsAccess | null> {
    let access: WebToolsAccess | null;
    try {
      access = await this.resolveAccess();
    } catch {
      return null;
    }
    if (!access) return null;
    const baseUrl = access.baseUrl?.trim() ?? '';
    const apiKey = access.apiKey?.trim() ?? '';
    if (!baseUrl || !apiKey || !parseBaseUrl(baseUrl)) return null;
    return { baseUrl, apiKey };
  }

  private async requireAccess(): Promise<WebToolsAccess> {
    const access = await this.resolveUsableAccess();
    if (!access) {
      throw new WebToolsError(
        'not_configured',
        '尚未配置网页工具凭据（请先登录或设置 API Key）',
        false,
      );
    }
    return access;
  }

  /** 搜索串行 + 最小间隔：多个查询词不会瞬间打满上游 QPS。 */
  private async paceSearch(signal?: AbortSignal): Promise<void> {
    const previous = this.searchQueue;
    let release!: () => void;
    this.searchQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await waitWithSignal(previous, signal);
      const wait =
        this.settings.searchMinIntervalMs - (Date.now() - this.lastSearchStart);
      if (wait > 0) await waitWithSignal(sleep(wait), signal);
      this.lastSearchStart = Date.now();
    } finally {
      release();
    }
  }

  private async request(
    access: WebToolsAccess,
    tool: 'search' | 'fetch',
    body: unknown,
    callerSignal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<string> {
    const endpoint = toolsEndpoint(access.baseUrl, tool);
    if (callerSignal?.aborted) {
      throw new WebToolsError('cancelled', '网页工具请求已取消', false);
    }
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    callerSignal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const classify = (error: unknown): WebToolsError => {
      if (callerSignal?.aborted) {
        return new WebToolsError('cancelled', '网页工具请求已取消', false);
      }
      if (timedOut) {
        return new WebToolsError(
          'timeout',
          `网页工具请求超时（${timeoutMs}ms）`,
          true,
        );
      }
      if (error instanceof WebToolsError) return error;
      if (isRedirectFailure(error)) {
        return new WebToolsError(
          'redirect_blocked',
          '网页工具服务返回了重定向，已拒绝跟随',
          false,
        );
      }
      return new WebToolsError(
        'network_error',
        '无法连接网页工具服务，请稍后重试',
        true,
      );
    };
    try {
      let extraHeaders: Record<string, string> = {};
      try {
        extraHeaders = (await this.resolveHeaders?.()) ?? {};
      } catch {
        extraHeaders = {};
      }
      let response: Response;
      try {
        response = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            ...extraHeaders,
            Authorization: `Bearer ${access.apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(body),
          redirect: 'error',
          signal: controller.signal,
        });
      } catch (error) {
        throw classify(error);
      }
      if (!response.ok) {
        throw await this.providerHttpError(response);
      }
      try {
        return await readResponseText(response, this.settings.maxResponseBytes);
      } catch (error) {
        throw classify(error);
      }
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onAbort);
    }
  }

  private async providerHttpError(response: Response): Promise<WebToolsError> {
    let code = '';
    let requestId: string | undefined;
    try {
      const raw = await readResponseText(
        response,
        Math.min(this.settings.maxResponseBytes, 256 * 1024),
      );
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        requestId = nonEmptyString(obj['request_id']);
        const error = obj['error'];
        if (error && typeof error === 'object' && !Array.isArray(error)) {
          const value = (error as Record<string, unknown>)['code'];
          if (typeof value === 'string' || typeof value === 'number') {
            code = String(value);
          }
        }
      }
    } catch {
      // 错误响应体不可解析时只用状态码，绝不回显原文。
    }
    const mapped = PROVIDER_ERROR_MESSAGES[code];
    const message =
      mapped ??
      `网页工具服务返回错误（HTTP ${response.status}${code ? `，错误码 ${code}` : ''}）`;
    const retryable =
      isRetryableProviderCode(code) ||
      response.status === 429 ||
      response.status >= 500;
    return new WebToolsError(
      code || `http_${response.status}`,
      message,
      retryable,
      requestId,
    );
  }
}
