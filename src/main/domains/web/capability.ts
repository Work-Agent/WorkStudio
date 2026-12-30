/**
 * Web 能力：网络素材检索（浏览器驱动，零 key）。
 *
 * 设计取舍：搜索走**真实浏览器标签**，不是 HTTP 抓搜索结果页 ——
 *   - 搜索引擎结果页普遍是前端渲染，HTML 里没有稳定结构；
 *   - 浏览器已带用户的代理、cookie 与登录态，内网图库也能复用同一条路。
 * 取图走 `net.request`：Chromium 网络栈 + 能显式带 Referer（很多图片 CDN 的防盗链就看这个）。
 *
 * 这里只产出「候选 + 客观指标」：选哪张、要不要图、图注写什么，都是文档插件的事。
 */

import { net, nativeImage } from 'electron';
import type { BrowserCapability, BrowserImage } from '../browser/capability.ts';
import {
  MAX_IMAGE_BYTES,
  imageMimeOf,
  imageSizeOf,
} from '../../transport/image-bytes.ts';
import {
  DEFAULT_WEB_SEARCH,
  type WebSearchPreferences,
} from '../../platform/preferences.ts';
import { createLog } from '../../log.ts';
import { chromeUserAgent } from '../../platform/user-agent.ts';
import { rankByPreference } from './preference.ts';

const log = createLog('web');

export interface WebArticle {
  title: string;
  url: string;
  domain: string;
  /** 命中 allowedDomains：权威来源优先，不等于"其他不能用"。 */
  preferred?: boolean;
}

export interface ImageCandidate {
  imageUrl: string;
  alt: string;
  width?: number;
  height?: number;
  /** 出处：文章地址，既做来源也做防盗链的 Referer。 */
  pageUrl: string;
  domain: string;
  discoveredBy: 'image-search' | 'page-extract';
  /** 命中 allowedDomains。 */
  preferred?: boolean;
}

export interface CandidateThumb {
  data: string;
  mimeType: string;
}

export interface ImageSearchResult {
  candidates: ImageCandidate[];
  thumbs: CandidateThumb[];
  /** 取缩略图失败的候选数：调用方据此判断"看得少"还是"没有图"。 */
  thumbFailures: number;
  /** 本会话候选预算已用完：只能改用无图版式，不能再检索。 */
  budgetExhausted: boolean;
  /** 预算剩余（0 = 用完；-1 = 不限额）。 */
  budgetRemaining: number;
}

const UA = chromeUserAgent();

/** 检索配置由宿主装配时注入（见 configureWebSearch），默认用内建模板。 */
let webSearchSettings: () => WebSearchPreferences = () => DEFAULT_WEB_SEARCH;

export function configureWebSearch(provider: () => WebSearchPreferences): void {
  webSearchSettings = provider;
}

/** 当前偏好站点（allowedDomains）：网页搜索用它们做 ★ 排序权重。 */
export function preferredWebDomains(): readonly string[] {
  return webSearchSettings().allowedDomains;
}

/** 搜索引擎：模板来自偏好；环境变量优先，便于临时切到内网搜索。 */
function searchUrl(
  kind: 'image' | 'web',
  query: string,
  site?: string,
): string {
  const settings = webSearchSettings();
  const q = site ? `${query} site:${site}` : query;
  const encoded = encodeURIComponent(q);
  const base =
    kind === 'image'
      ? (process.env.WS_IMAGE_SEARCH_URL ?? settings.imageUrl)
      : (process.env.WS_WEB_SEARCH_URL ?? settings.pageUrl);
  return base.replace('{q}', encoded);
}

/** 会话预算：按工作区滑动窗口计数，10 分钟。 */
const BUDGET_WINDOW_MS = 10 * 60 * 1000;
const budgetUsed = new Map<string, { at: number; used: number }>();

function budgetOf(workspaceId: string): {
  used: number;
  limit: number;
  remaining: number;
} {
  const limit = webSearchSettings().sessionBudget;
  const now = Date.now();
  const entry = budgetUsed.get(workspaceId);
  const used = entry && now - entry.at < BUDGET_WINDOW_MS ? entry.used : 0;
  budgetUsed.set(workspaceId, {
    at: entry && now - entry.at < BUDGET_WINDOW_MS ? entry.at : now,
    used,
  });
  return {
    used,
    limit,
    remaining: limit === 0 ? -1 : Math.max(0, limit - used),
  };
}

function spendBudget(workspaceId: string, count: number): void {
  const entry = budgetUsed.get(workspaceId);
  budgetUsed.set(workspaceId, {
    at: entry?.at ?? Date.now(),
    used: (entry?.used ?? 0) + count,
  });
}

/**
 * 风控/验证码页（百度把异常流量接到 wappass 图形验证）：出现这些信号时再等也不会出结果。
 * 探测脚本用 -1 上报，调用方据此把「没结果」和「被拦」分开记。
 */
const BLOCKED_GUARD = `(() => {
  const host = location.hostname;
  if (host === 'wappass.baidu.com' || host.endsWith('.wappass.baidu.com')) return true;
  if (/captcha|wappass/i.test(location.pathname)) return true;
  const text = (document.body ? document.body.innerText : '').slice(0, 1500);
  return /百度安全验证|请输入验证码|异常流量|访问受限|Verify you are human|unusual traffic/i.test(text);
})()`;

/** 结果就绪探测：数量 > 0 才抽，省得抽到空页；-1 表示被拦。 */
const PROBE_IMAGES = `(() => {
  if (${BLOCKED_GUARD}) return -1;
  return document.querySelectorAll('a.iusc[m], img.mimg, img[data-thumbnail-url], img[data-objurl], #imgid img, .imgitem img').length;
})()`;

const PROBE_ARTICLES = `(() => {
  if (${BLOCKED_GUARD}) return -1;
  return document.querySelectorAll('li.b_algo h2 a, #content_left h3 a, .result h3 a, .c-container h3 a').length;
})()`;

/**
 * 候选抽取：不绑定单一站点结构，按「已知结构优先、通用 img 兜底」取。
 * 图片搜索页（必应 a.iusc[m] 的 murl、百度图片的 data-*）优先给可直接取的原图。
 */
const EXTRACT_IMAGE_CANDIDATES = `(() => {
  const out = [];
  const pageOf = (value) => {
    try {
      const url = new URL(value || '', location.href);
      return /^https?:/.test(url.href) ? url.href : location.href;
    } catch { return location.href }
  };
  const decode = (value) => { try { return decodeURIComponent(value) } catch { return '' } };
  // 百度图片的出处藏在详情链的 fromurl 里（双层编码）；解出来才有真实来源页。
  const sourceOf = (node) => {
    const link = node && node.closest ? node.closest('a[href*="fromurl="]') : null;
    if (!link) return '';
    try {
      const raw = new URL(link.href).searchParams.get('fromurl') || '';
      const once = decode(raw);
      return [decode(once), once, raw].find((v) => /^https?:\\/\\//i.test(v)) || '';
    } catch { return '' }
  };
  // 尺寸：代理/回源地址上的 w/h 就是原图尺寸；没声明才退回渲染尺寸。
  const sizeOf = (src, img) => {
    try {
      const url = new URL(src, location.href);
      const w = Number(url.searchParams.get('w')) || 0;
      const h = Number(url.searchParams.get('h')) || 0;
      if (w > 0 && h > 0) return { w, h };
    } catch { /* 不可解析就退回渲染尺寸 */ }
    return { w: img.naturalWidth || 0, h: img.naturalHeight || 0 };
  };
  const push = (imageUrl, alt, width, height, pageUrl) => {
    if (!imageUrl || !/^(https?:)?\\/\\//i.test(imageUrl)) return;
    const page = pageOf(pageUrl);
    out.push({
      imageUrl: imageUrl.startsWith('//') ? location.protocol + imageUrl : imageUrl,
      alt: (alt || '').trim().slice(0, 200),
      width: Number(width) || 0,
      height: Number(height) || 0,
      pageUrl: page,
      domain: (() => { try { return new URL(page).hostname } catch { return location.hostname } })(),
    });
  };
  for (const a of document.querySelectorAll('a.iusc[m]')) {
    try {
      const m = JSON.parse(a.getAttribute('m') || '{}');
      push(m.murl || m.turl, m.t || (a.querySelector('img')?.alt ?? ''), m.mw, m.mh, m.purl);
    } catch { /* 单个条目坏掉不影响其余 */ }
  }
  // 百度图片：原图在 img[data-objurl]，data-thumbnail-url 是同图的百度 CDN 副本。
  // 原图多来自第三方站点，防盗链/IP 策略会 403 取不到，所以优先用可取的副本，
  // 它的 w/h 参数正是原图尺寸，尺寸闸门因此仍然可信。
  for (const img of document.querySelectorAll('img[data-thumbnail-url], img[data-imgurl], img[data-objurl], #imgid img, .imgitem img, img.mimg')) {
    const holder = img.closest('[data-imgurl], [data-objurl], a');
    const original = img.getAttribute('data-objurl') || img.getAttribute('data-imgurl')
      || (holder && (holder.getAttribute('data-imgurl') || holder.getAttribute('data-objurl')))
      || '';
    const src = (img.getAttribute('data-thumbnail-url') || original || img.currentSrc || img.src || '').trim();
    const size = sizeOf(src, img);
    push(src, img.alt || img.title || (holder && holder.getAttribute('data-title')) || '',
      size.w, size.h, sourceOf(img) || (holder ? holder.href : location.href));
  }
  return out;
})()`;

/**
 * 文章抽取：必应 `li.b_algo`、百度 `#content_left` 与通用 `.result` 都覆盖。
 * 百度给的是跳转链，容器上的 mu / data-landurl 才是落地页——优先用它，
 * 否则 domain 全变成 baidu.com，来源、优先站点排序与 Referer 跟着一起废。
 */
const EXTRACT_ARTICLES = `(() => {
  const landing = (a) => {
    const href = a.href || '';
    if (!/^https?:/i.test(href)) return '';
    if (!/\\/link\\?/i.test(href)) return href;
    const holder = a.closest('[mu], [data-landurl]');
    const declared = (holder && (holder.getAttribute('mu') || holder.getAttribute('data-landurl'))) || '';
    if (!/^https?:\\/\\//i.test(declared)) return href;
    // 只为真实落地页解跳转：聚合卡的 mu 是占位或站内页（nourl.* / recommend_list.* / 百度自有域）。
    try {
      const host = new URL(declared).hostname;
      if (/(^|\\.)(nourl|recommend_list|series_live|genui)\\./.test(host)) return href;
      if (/(^|\\.)baidu\\.com$/i.test(host)) return href;
    } catch { return href }
    return declared;
  };
  const out = [];
  const seen = new Set();
  for (const a of document.querySelectorAll('li.b_algo h2 a, #content_left h3 a, .result h3 a, .c-container h3 a')) {
    const url = landing(a);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push({ title: (a.textContent || '').trim().slice(0, 200), url,
      domain: (() => { try { return new URL(url).hostname } catch { return '' } })() });
    if (out.length >= 20) break;
  }
  return out;
})()`;

export class WebCapability {
  constructor(private readonly browser: BrowserCapability) {}

  /** 站内/全网检索文章：给「从文章取图」这条路提供入口页。 */
  async searchArticles(input: {
    workspaceId: string;
    query: string;
    site?: string;
    max?: number;
  }): Promise<WebArticle[]> {
    const settings = webSearchSettings();
    const max = Math.max(1, Math.min(input.max ?? 8, 20));
    const found = await this.articlesOf(
      input.workspaceId,
      input.query,
      input.site,
    );

    let ranked = rankByPreference(found, settings.allowedDomains);
    // 站点优先：没给 site 且一条白名单都没命中时，补一轮站内检索（最多一次）。
    if (
      !input.site &&
      ranked.length > 0 &&
      !ranked.some((item) => item.preferred)
    ) {
      const first = settings.allowedDomains[0];
      if (first) {
        const scoped = await this.articlesOf(
          input.workspaceId,
          input.query,
          first,
        ).catch(() => []);
        ranked = rankByPreference(
          dedupeArticles([...found, ...scoped]),
          settings.allowedDomains,
        );
      }
    }
    return ranked.slice(0, max);
  }

  private async imageRowsOf(
    workspaceId: string,
    query: string,
    site?: string,
  ): Promise<Array<Record<string, unknown>>> {
    const tab = await this.browser.openIn(
      workspaceId,
      searchUrl('image', query, site),
      undefined,
      { background: true },
    );
    this.reportSettle(
      await this.waitFor(workspaceId, tab.id, PROBE_IMAGES),
      tab.url,
    );
    return this.browser.evaluateIn<Array<Record<string, unknown>>>(
      workspaceId,
      tab.id,
      EXTRACT_IMAGE_CANDIDATES,
    );
  }

  private async articlesOf(
    workspaceId: string,
    query: string,
    site?: string,
  ): Promise<WebArticle[]> {
    const tab = await this.browser.openIn(
      workspaceId,
      searchUrl('web', query, site),
      undefined,
      { background: true },
    );
    this.reportSettle(
      await this.waitFor(workspaceId, tab.id, PROBE_ARTICLES),
      tab.url,
    );
    return this.browser.evaluateIn<WebArticle[]>(
      workspaceId,
      tab.id,
      EXTRACT_ARTICLES,
    );
  }

  /** 没拿到结果时至少留一条日志：检索窗里能看出「为什么这次没结果」。 */
  private reportSettle(status: SettleStatus, url: string): void {
    if (status === 'ready') return;
    if (status === 'blocked') {
      log.warn(`search blocked by risk/captcha page: ${url}`);
      return;
    }
    log.warn(`search settled without results (timeout): ${url}`);
  }

  /**
   * 图片搜索：候选 + 缩略图。
   *
   * `withThumbs: false`（无视觉模型）时只回候选清单，让调用方退回无图版式，
   * 而不是让模型「凭 alt 猜画面」。
   */
  async searchImages(input: {
    workspaceId: string;
    query: string;
    site?: string;
    max?: number;
    withThumbs?: boolean;
    thumbWidth?: number;
  }): Promise<ImageSearchResult> {
    const settings = webSearchSettings();
    const budget = budgetOf(input.workspaceId);
    if (budget.remaining === 0) {
      return {
        candidates: [],
        thumbs: [],
        thumbFailures: 0,
        budgetExhausted: true,
        budgetRemaining: 0,
      };
    }
    const requested = Math.max(
      1,
      Math.min(input.max ?? settings.maxCandidates, 12),
    );
    const max =
      budget.remaining > 0 ? Math.min(requested, budget.remaining) : requested;
    const rows = await this.imageRowsOf(
      input.workspaceId,
      input.query,
      input.site,
    );
    let ranked = rankByPreference(
      normalizeCandidates(
        rows.map((row) => ({ ...row, discoveredBy: 'image-search' as const })),
        input.site,
        settings.minWidth,
      ),
      settings.allowedDomains,
    );
    // 站点优先：没给 site 且一条白名单都没命中时，补一轮站内检索（最多一次）。
    if (
      !input.site &&
      ranked.length > 0 &&
      !ranked.some((item) => item.preferred)
    ) {
      const first = settings.allowedDomains[0];
      if (first) {
        const scoped = await this.imageRowsOf(
          input.workspaceId,
          input.query,
          first,
        ).catch(() => []);
        ranked = rankByPreference(
          normalizeCandidates(
            [...rows, ...scoped].map((row) => ({
              ...row,
              discoveredBy: 'image-search' as const,
            })),
            undefined,
            settings.minWidth,
          ),
          settings.allowedDomains,
        );
      }
    }
    const candidates = ranked.slice(0, max);
    spendBudget(input.workspaceId, candidates.length);

    const remaining =
      budget.limit === 0
        ? -1
        : Math.max(0, budget.limit - budget.used - candidates.length);
    if (!input.withThumbs) {
      return {
        candidates,
        thumbs: [],
        thumbFailures: 0,
        budgetExhausted: false,
        budgetRemaining: remaining,
      };
    }

    const { thumbs, failures } = await this.thumbsOf(
      candidates,
      input.thumbWidth ?? settings.thumbWidth,
    );
    return {
      candidates,
      thumbs,
      thumbFailures: failures,
      budgetExhausted: false,
      budgetRemaining: remaining,
    };
  }

  /** 从文章页抽图：`alt` 与 `pageUrl` 就是天然的图注与来源。 */
  async extractFromPage(input: {
    workspaceId: string;
    url: string;
    limit?: number;
    minSide?: number;
  }): Promise<ImageCandidate[]> {
    const tab = await this.browser.openIn(
      input.workspaceId,
      input.url,
      undefined,
      { background: true },
    );
    await this.waitFor(input.workspaceId, tab.id, PROBE_PAGE_IMAGES);
    const images = await this.browser.extractImagesIn(
      input.workspaceId,
      tab.id,
      { limit: input.limit ?? 20, minSide: input.minSide ?? 200 },
    );
    return images.map((image) => ({
      ...toCandidate(image, input.url),
      discoveredBy: 'page-extract' as const,
    }));
  }

  /** 取一张图：带 Referer 与 UA，按魔数校验，超限即弃。 */
  async fetchImage(
    url: string,
    options: { referer?: string } = {},
  ): Promise<{
    data: string;
    mimeType: string;
    width?: number;
    height?: number;
  } | null> {
    const bytes = await this.requestBytes(url, options.referer);
    if (
      !bytes ||
      bytes.byteLength === 0 ||
      bytes.byteLength > MAX_IMAGE_BYTES
    ) {
      return null;
    }
    const mimeType = imageMimeOf(bytes);
    if (!mimeType) return null;
    const size = imageSizeOf(bytes);
    return {
      data: Buffer.from(bytes).toString('base64'),
      mimeType,
      ...(size ? { width: size.width, height: size.height } : {}),
    };
  }

  /** 缩略图：主进程原生缩放，不需要 canvas。 */
  thumbnail(
    data: string,
    mimeType: string,
    width: number,
  ): CandidateThumb | null {
    try {
      const image = nativeImage.createFromBuffer(Buffer.from(data, 'base64'));
      const size = image.getSize();
      if (!size.width || !size.height) return null;
      const target = Math.min(width, size.width);
      const small =
        target === size.width
          ? image
          : image.resize({ width: target, quality: 'good' });
      return { data: small.toPNG().toString('base64'), mimeType: 'image/png' };
    } catch {
      return null;
    }
  }

  private async thumbsOf(
    candidates: readonly ImageCandidate[],
    width: number,
  ): Promise<{ thumbs: CandidateThumb[]; failures: number }> {
    const picked = candidates.slice(0, 6);
    const results = await Promise.all(
      picked.map(async (candidate) => {
        const image = await this.fetchImage(candidate.imageUrl, {
          referer: candidate.pageUrl,
        });
        if (!image) return null;
        return this.thumbnail(image.data, image.mimeType, width);
      }),
    );
    return {
      thumbs: results.filter(
        (thumb): thumb is CandidateThumb => thumb !== null,
      ),
      failures: results.filter((thumb) => thumb === null).length,
    };
  }

  /**
   * 轮询到结果就绪：`evaluateView` 直接跑在页面里，SPA 也适用。
   * 被拦（验证码/风控页）立刻返回，不必白等到超时。
   */
  private async waitFor(
    workspaceId: string,
    id: string,
    probe: string,
    timeoutMs = 15_000,
  ): Promise<SettleStatus> {
    const started = Date.now();
    for (;;) {
      const count = await this.browser
        .evaluateIn<number>(workspaceId, id, probe)
        .catch(() => 0);
      if (count < 0) return 'blocked';
      if (count > 0) return 'ready';
      if (Date.now() - started > timeoutMs) return 'timeout';
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  private requestBytes(
    url: string,
    referer?: string,
  ): Promise<Uint8Array | null> {
    return new Promise((resolve) => {
      const request = net.request({ url, method: 'GET', redirect: 'follow' });
      request.setHeader('accept', 'image/avif,image/webp,image/*,*/*;q=0.8');
      request.setHeader('user-agent', UA);
      if (referer) request.setHeader('Referer', referer);

      const timer = setTimeout(() => {
        request.abort();
        resolve(null);
      }, 20_000);

      request.on('response', (response) => {
        const declared = Number(response.headers['content-length'] ?? '');
        if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
          clearTimeout(timer);
          request.abort();
          resolve(null);
          return;
        }
        const chunks: Uint8Array[] = [];
        let total = 0;
        response.on('data', (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > MAX_IMAGE_BYTES) {
            request.abort();
            return;
          }
          chunks.push(new Uint8Array(chunk));
        });
        response.on('end', () => {
          clearTimeout(timer);
          if (total > MAX_IMAGE_BYTES) {
            resolve(null);
            return;
          }
          const out = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            out.set(chunk, offset);
            offset += chunk.byteLength;
          }
          resolve(out);
        });
        response.on('error', () => {
          clearTimeout(timer);
          resolve(null);
        });
      });
      request.on('error', () => {
        clearTimeout(timer);
        resolve(null);
      });
      request.end();
    });
  }
}

const PROBE_PAGE_IMAGES = `(() => document.querySelectorAll('img').length)()`;

/** 结果页状态：拿到结果 / 被拦 / 超时无结果。 */
type SettleStatus = 'ready' | 'blocked' | 'timeout';

function toCandidate(
  image: BrowserImage,
  pageUrl: string,
): Omit<ImageCandidate, 'discoveredBy'> {
  return {
    imageUrl: image.imageUrl,
    alt: image.alt,
    width: image.width,
    height: image.height,
    pageUrl: image.pageUrl || pageUrl,
    domain: image.domain,
  };
}

function dedupeArticles(items: readonly WebArticle[]): WebArticle[] {
  const seen = new Set<string>();
  const out: WebArticle[] = [];
  for (const item of items) {
    if (!item.url || seen.has(item.url)) continue;
    seen.add(item.url);
    out.push(item);
  }
  return out;
}

/**
 * 归一化：去重、丢小图与怪异比例、站点过滤。
 * 这里刻意保守 —— 前端闸掉比让模型看一堆图标更省。
 */
function normalizeCandidates(
  rows: ReadonlyArray<Record<string, unknown>>,
  site: string | undefined,
  minWidth: number,
): ImageCandidate[] {
  const seen = new Set<string>();
  const out: ImageCandidate[] = [];
  for (const row of rows) {
    const imageUrl = String(row['imageUrl'] ?? '');
    if (!/^https?:/i.test(imageUrl)) continue;
    const key = imageUrl.split('#')[0] ?? imageUrl;
    if (seen.has(key)) continue;
    seen.add(key);

    const width = Number(row['width']) || 0;
    const height = Number(row['height']) || 0;
    // 尺寸未知的保留（取回后再判），已知的卡住下限
    if (width && height) {
      if (width < minWidth || height < Math.round(minWidth / 2)) continue;
      const ratio = width / height;
      if (ratio < 0.4 || ratio > 3.2) continue;
    }
    const domain = String(row['domain'] ?? '');
    if (site && domain && !domain.endsWith(site)) continue;

    out.push({
      imageUrl,
      alt: String(row['alt'] ?? ''),
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      pageUrl: String(row['pageUrl'] ?? ''),
      domain,
      discoveredBy: 'image-search',
    });
  }
  return out;
}
