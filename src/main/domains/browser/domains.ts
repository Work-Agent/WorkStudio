/**
 * browser 模块的 Domain：browser · automation · capture · web。
 *
 * browser 服务的 resources：tabs · automation · capture；
 * web 是独立的内建 Biz Domain：读快照、检索、采集与保存。
 */

import { snapshotTitle, snapshotTypeOf } from '../../../shared/snapshots.ts';
import { CallFailure } from '../../contract.ts';
import { WebCapability } from '../web/capability.ts';
import type { TransportRouter } from '../../transport/router.ts';
import type { ResourceAdapter } from '../../transport/resource.ts';
import { callingWorkspace } from '../../workspace-context.ts';
import type { WebCache } from '../../transport/web-cache.ts';
import type { CommandContext } from '../../registry/command.ts';
import type { DomainRegistry } from '../../registry/registry.ts';
import type {
  BrowserCapability,
  BrowserCaptureView,
  CrawlProgress,
} from './capability.ts';

// ─── browser ─────────────────────────────────────────────────

export function tabsResourceName(windowId: string): string {
  return `${windowId}/tabs`;
}

export function defineTabsResources(
  registry: DomainRegistry,
  browser: BrowserCapability,
): { ensure: (windowId: string) => void; remove: (windowId: string) => void } {
  const define = (windowId: string): void => {
    const domain = registry.define('browser');
    const name = tabsResourceName(windowId);
    if (domain.resourceOf(name)) return;
    const resource = domain.resource(name);
    resource.snapshot(() => browser.snapshot(windowId));
    resource.command('open', {
      summary: '打开网页',
      args: {
        url: { type: 'string', required: true },
        title: { type: 'string' },
        background: { type: 'boolean' },
      },
      run: (input) =>
        browser.openIn(
          windowId,
          String(input.url),
          typeof input.title === 'string' ? input.title : undefined,
          { background: input.background === true },
        ),
    });
    resource.command('navigate', {
      summary: '导航到新地址',
      args: {
        id: { type: 'string', required: true },
        url: { type: 'string', required: true },
      },
      run: async (input) => {
        await browser.navigateIn(windowId, String(input.id), String(input.url));
        resource.publish();
        return null;
      },
    });
    resource.command('evaluate', {
      agentExposed: false,
      summary: '在网页中执行脚本',
      args: {
        id: { type: 'string', required: true },
        script: { type: 'string', required: true },
      },
      run: (input) =>
        browser.evaluateIn(windowId, String(input.id), String(input.script)),
    });
    resource.command('read', {
      summary: '读取当前网页文本',
      args: {},
      run: () => browser.readIn(windowId),
    });
  };

  return {
    ensure: (windowId: string) => define(windowId),
    remove: (windowId: string) => {
      browser.forgetWindow(windowId);
      registry.define('browser').remove(tabsResourceName(windowId));
    },
  };
}

// ─── automation ──────────────────────────────────────────────

export function automationResourceName(windowId: string): string {
  return `${windowId}/automation`;
}

/** 自动化附加是窗口级状态：直接投影页面调试器的真实挂载状态。 */
export function defineAutomationResources(
  registry: DomainRegistry,
  browser?: BrowserCapability,
): { ensure: (windowId: string) => void; remove: (windowId: string) => void } {
  const define = (windowId: string): void => {
    const domain = registry.define('browser');
    const name = automationResourceName(windowId);
    if (domain.resourceOf(name)) return;
    const resource = domain.resource(name);
    const target = (): BrowserCapability => {
      if (!browser) throw new CallFailure('failed', '浏览器宿主未接入');
      return browser;
    };
    resource.snapshot(() => ({
      attached: browser?.attachedAutomationIn(windowId) ?? [],
    }));
    resource.command('attach', {
      summary: '附加调试协议',
      args: { id: { type: 'string', required: true } },
      run: async (input) => {
        const browserCapability = target();
        await browserCapability.attachAutomationIn(windowId, String(input.id));
        resource.publish();
        return {
          attached: browserCapability.attachedAutomationIn(windowId),
        };
      },
    });
    resource.command('detach', {
      summary: '断开调试协议',
      args: { id: { type: 'string', required: true } },
      run: (input) => {
        const browserCapability = target();
        browserCapability.detachAutomationIn(windowId, String(input.id));
        resource.publish();
        return {
          attached: browserCapability.attachedAutomationIn(windowId),
        };
      },
    });
    resource.command('clearHighlight', {
      summary: '取消网页结果高亮',
      agentExposed: false,
      args: { id: { type: 'string', required: true } },
      run: async (input) => {
        await target().clearHighlightIn(windowId, String(input.id));
        return null;
      },
    });
    resource.command('scroll', {
      agentExposed: false,
      summary: '滚动网页或下拉/列表弹层',
      args: {
        id: { type: 'string', required: true },
        selector: { type: 'string' },
        direction: { type: 'string' },
        amount: { type: 'number' },
        steps: { type: 'number' },
      },
      run: (input) => {
        const direction =
          input.direction === 'up' ||
          input.direction === 'left' ||
          input.direction === 'right'
            ? input.direction
            : 'down';
        return target().scrollIn(windowId, String(input.id), {
          ...(typeof input.selector === 'string' && input.selector
            ? { selector: input.selector }
            : {}),
          direction,
          ...(typeof input.amount === 'number' ? { amount: input.amount } : {}),
          ...(typeof input.steps === 'number' ? { steps: input.steps } : {}),
        });
      },
    });
    resource.command('highlight', {
      agentExposed: false,
      summary: '标出网页目标',
      args: {
        id: { type: 'string', required: true },
        selector: { type: 'string', required: true },
      },
      run: async (input) => {
        await target().highlightIn(
          windowId,
          String(input.id),
          String(input.selector),
          {
            target: () => undefined,
            confirm: async () => undefined,
          },
        );
        return null;
      },
    });
    resource.command('execute', {
      agentExposed: false,
      summary: '执行自动化脚本',
      args: {
        id: { type: 'string', required: true },
        script: { type: 'string', required: true },
      },
      run: (input) =>
        target().evaluateIn(windowId, String(input.id), String(input.script)),
    });
    resource.command('click', {
      agentExposed: false,
      summary: '点击网页元素',
      args: {
        id: { type: 'string', required: true },
        selector: { type: 'string', required: true },
      },
      run: (input) =>
        target().clickIn(windowId, String(input.id), String(input.selector)),
    });
    resource.command('type', {
      agentExposed: false,
      summary: '输入网页文本',
      args: {
        id: { type: 'string', required: true },
        selector: { type: 'string', required: true },
        text: { type: 'string', required: true },
      },
      run: (input) =>
        target().typeIn(
          windowId,
          String(input.id),
          String(input.selector),
          String(input.text),
        ),
    });
    resource.command('upload', {
      agentExposed: false,
      summary: '上传本地文件到文件输入框',
      args: {
        id: { type: 'string', required: true },
        selector: { type: 'string', required: true },
        path: { type: 'string', required: true },
      },
      run: (input) =>
        target().uploadIn(windowId, String(input.id), String(input.selector), [
          String(input.path),
        ]),
    });
  };

  return {
    ensure: (windowId: string) => define(windowId),
    remove: (windowId: string) => {
      registry.define('browser').remove(automationResourceName(windowId));
    },
  };
}

// ─── capture ─────────────────────────────────────────────────

export interface CaptureRecord {
  target: string;
}

export interface CaptureState {
  session: CaptureRecord | null;
}

/** 网页采集（指针捕获）是窗口级会话：`browser/<wsId>/capture`。 */
export interface CaptureStates {
  readonly byWindow: Map<string, CaptureState>;
}

export function createCaptureStates(): CaptureStates {
  return { byWindow: new Map() };
}

export function captureResourceName(windowId: string): string {
  return `${windowId}/capture`;
}

export function defineCaptureResources(
  registry: DomainRegistry,
  states: CaptureStates,
): { ensure: (windowId: string) => void; remove: (windowId: string) => void } {
  const define = (windowId: string): void => {
    const domain = registry.define('browser');
    const name = captureResourceName(windowId);
    if (domain.resourceOf(name)) return;
    let state = states.byWindow.get(windowId);
    if (!state) {
      state = { session: null };
      states.byWindow.set(windowId, state);
    }
    const resource = domain.resource(name);
    resource.snapshot(() => ({ session: state.session }));
    resource.command('begin', {
      summary: '开始指针捕获',
      args: { target: { type: 'string', required: true } },
      run: (input) => {
        state.session = { target: String(input.target) };
        resource.patch({ session: state.session });
        return { session: state.session };
      },
    });
    resource.command('end', {
      summary: '结束指针捕获',
      args: {},
      run: () => {
        state.session = null;
        resource.patch({ session: null });
        return { session: null };
      },
    });
  };

  return {
    ensure: (windowId: string) => define(windowId),
    remove: (windowId: string) => {
      states.byWindow.delete(windowId);
      registry.define('browser').remove(captureResourceName(windowId));
    },
  };
}

function hostOfUrl(value: string): string {
  try {
    return new URL(value).host;
  } catch {
    return value;
  }
}

// ─── web（内建 Biz Domain） ──────────────────────────────────

export function defineWebResource(
  registry: DomainRegistry,
  cache: WebCache,
  browser?: BrowserCapability,
  save?: (
    url: string,
    ref?: string,
    /** 发起方窗口的工作区；缺省（助手 / 服务发起）由调用方落默认工作区。 */
    workspaceId?: string,
    route?: readonly string[],
  ) => Promise<{ ref: string }>,
  removeSite?: (domain: string) => Promise<void>,
): void {
  const resource = registry.define('web').resource('web');
  const search = browser ? new WebCapability(browser) : null;
  /** 快照落到发起窗口的工作区：多窗口下不能用「最近激活」猜。 */
  const writerOf = (ctx: CommandContext): string | undefined =>
    ctx.origin.type === 'service' ? undefined : ctx.origin.workspaceId;
  /** 检索要开标签页：必须有工作区上下文（助手工具与页面都有）。 */
  const workspaceOf = (ctx: CommandContext): string => {
    const id = (ctx.origin as { workspaceId?: string }).workspaceId;
    if (!id)
      throw new CallFailure(
        'invalid',
        '检索需要工作区上下文：请从工作区里发起',
      );
    return id;
  };
  const searchOrFail = (): WebCapability => {
    if (!search) throw new CallFailure('failed', '浏览器宿主未接入');
    return search;
  };
  /** 站点采集的进行中状态：清单与面板都从快照里读。 */
  const crawls = new Map<string, CrawlProgress>();
  resource.snapshot(
    () => ({
      cache: cache.directory,
      crawl: crawls.get(callingWorkspace()?.id ?? '') ?? null,
    }),
    'workspace',
  );

  /** 启动一次站点采集：命令立刻返回，进度靠 `web/web` 快照跟着看。 */
  const startCrawl = (
    rawUrl: string,
    rawMax: unknown,
    ctx: CommandContext,
  ): { started: boolean } => {
    if (!browser) throw new CallFailure('failed', '浏览器宿主未接入');
    if (!save) throw new CallFailure('failed', '工作区写入未接入');
    const crawl = crawls.get(workspaceOf(ctx));
    if (crawl?.status === 'running' || crawl?.status === 'paused') {
      throw new CallFailure('failed', '已有采集任务在运行');
    }
    const writer = workspaceOf(ctx);
    const url = rawUrl;
    const max = Math.min(Math.max(Number(rawMax) || 50, 1), 200);
    // 已经有快照的页面不再抓：再次采集就是接着上次继续。
    // 采集侧按页面身份（不看 query；同 URL 的 SPA 屏看路由）并进「已见」集合。
    const collected = cache.list().map((doc) => ({
      url: doc.url,
      ...(doc.route ? { route: doc.route } : {}),
    }));
    // 采集是持续过程：命令立刻返回，进度靠 `web/web` 快照跟着看，
    // 否则卡在登录页时会连调用方的 Promise 一起挂住。
    crawls.set(writer, {
      url,
      domain: hostOfUrl(url),
      done: 0,
      total: max,
      status: 'running',
      message: '正在打开网页',
    });
    resource.publish();
    void browser
      .crawl(
        url,
        max,
        async (page, done, total) => {
          await cache.save({
            url: page.url,
            title: page.title,
            markdown: page.markdown,
            ...(page.excerpt ? { excerpt: page.excerpt } : {}),
            capturedAt: Date.now(),
            ...(page.icon ? { icon: page.icon } : {}),
            ...(page.route ? { route: page.route } : {}),
            ...(page.entry ? { entry: page.entry } : {}),
            ...(page.steps?.length ? { steps: page.steps } : {}),
            ...(page.fingerprint ? { fingerprint: page.fingerprint } : {}),
          });
          const file = await save(page.url, undefined, writer, page.route);
          cache.attachFile(page.url, file.ref, page.route);
          const latest = crawls.get(writer);
          if (latest) crawls.set(writer, { ...latest, done, total });
          resource.publish();
        },
        {
          workspaceId: writer,
          report: (progress) => {
            crawls.set(writer, progress);
            resource.publish();
          },
          collected,
        },
      )
      .catch((error: unknown) => {
        const latest = crawls.get(writer);
        crawls.set(writer, {
          url,
          domain: hostOfUrl(url),
          done: latest?.done ?? 0,
          total: latest?.total ?? max,
          status: 'error',
          message: error instanceof Error ? error.message : String(error),
        });
        resource.publish();
      });
    return { started: true };
  };
  resource.command('list', {
    summary: '列出网页快照缓存',
    args: {},
    run: async (_input, ctx) => {
      // 老缓存只有 JSON：清单一律补写成工作区里的 .md，打开即 markdown。
      if (save) {
        for (const doc of cache.list()) {
          if (doc.fileRef) continue;
          try {
            const file = await save(
              doc.url,
              undefined,
              writerOf(ctx),
              doc.route,
            );
            cache.attachFile(doc.url, file.ref, doc.route);
          } catch {
            /* 写不进去就保留旧地址，读取不受影响 */
          }
        }
      }
      return cache.list().map((doc) => ({
        url: doc.url,
        title: snapshotTitle(doc),
        capturedAt: doc.capturedAt,
        ref: doc.fileRef ?? cache.refOf(doc.url, doc.route),
        snapshotType: snapshotTypeOf(doc),
        ...(doc.icon ? { icon: doc.icon } : {}),
        ...(doc.route ? { route: doc.route } : {}),
        ...(doc.entry ? { entry: doc.entry } : {}),
        ...(doc.steps?.length ? { steps: doc.steps } : {}),
        ...(doc.fingerprint ? { fingerprint: doc.fingerprint } : {}),
      }));
    },
  });
  resource.command('doc', {
    summary: '读取一份快照的正文',
    args: {
      url: { type: 'string' },
      ref: { type: 'string' },
    },
    run: async (input) => {
      const ref = typeof input.ref === 'string' ? input.ref : '';
      const doc = ref
        ? cache.docByRef(ref)
        : typeof input.url === 'string'
          ? await cache.get(input.url)
          : null;
      if (!doc) throw new CallFailure('not_found', '没有网页快照');
      return {
        ...doc,
        snapshotType: snapshotTypeOf(doc),
        ref: cache.refOfDoc(doc),
      };
    },
  });
  resource.command('openLive', {
    summary: '打开快照对应的实时网页（操作屏按步骤重放）',
    args: {
      ref: { type: 'string' },
      url: { type: 'string' },
    },
    run: async (input, ctx) => {
      if (!browser) throw new CallFailure('failed', '浏览器宿主未接入');
      const ref = typeof input.ref === 'string' ? input.ref : '';
      const doc = ref
        ? cache.docByRef(ref)
        : typeof input.url === 'string'
          ? await cache.get(input.url)
          : null;
      if (!doc) throw new CallFailure('not_found', '没有网页快照');
      const workspaceId = workspaceOf(ctx);
      const tab = await browser.openSavedIn(workspaceId, {
        url: doc.url,
        title: snapshotTitle(doc),
        ...(doc.route ? { route: doc.route } : {}),
        ...(doc.entry ? { entry: doc.entry } : {}),
        ...(doc.steps?.length ? { steps: doc.steps } : {}),
        ...(doc.fingerprint ? { fingerprint: doc.fingerprint } : {}),
      });
      resource.publish();
      return tab;
    },
  });
  resource.command('remove', {
    summary: '删除网页快照',
    args: {
      url: { type: 'string' },
      ref: { type: 'string' },
    },
    run: (input) => {
      const ref = typeof input.ref === 'string' ? input.ref : '';
      const doc = ref ? cache.docByRef(ref) : null;
      if (doc) cache.removeDoc(doc);
      else if (typeof input.url === 'string') cache.remove(input.url);
      resource.publish();
      return null;
    },
  });
  resource.command('crawl', {
    summary: '采集站点（可暂停 / 继续，后台进行）',
    args: {
      url: { type: 'string', required: true },
      max: { type: 'number' },
    },
    run: (input, ctx) => startCrawl(String(input.url), input.max, ctx),
  });
  /**
   * 重新采集：单据先核对原地址，成功后再更新快照。
   *   - 传 ref：只刷新这一条（虚拟 SPA 屏按 route 身份单独重抓）；
   *   - 传 reset: true：清空该域名全部快照后整站重采。
   */
  resource.command('recrawl', {
    summary: '重新采集快照 / 站点（忽略已收录状态）',
    args: {
      url: { type: 'string', required: true },
      ref: { type: 'string' },
      reset: { type: 'boolean' },
      max: { type: 'number' },
    },
    run: async (input, ctx) => {
      if (!browser) throw new CallFailure('failed', '浏览器宿主未接入');
      if (!save) throw new CallFailure('failed', '工作区写入未接入');
      const crawl = crawls.get(workspaceOf(ctx));
      if (crawl?.status === 'running' || crawl?.status === 'paused') {
        throw new CallFailure('failed', '已有采集任务在运行');
      }
      const url = String(input.url);
      if (input.reset === true) {
        const domain = hostOfUrl(url);
        cache.removeDomain(domain);
        await removeSite?.(domain);
      } else if (typeof input.ref === 'string') {
        const ref = input.ref;
        const doc = cache.docByRef(ref);
        if (!doc) throw new CallFailure('not_found', `没有这条快照：${ref}`);
        if (doc.url !== url)
          throw new CallFailure('invalid', '网页地址与保存的快照不一致');
        if (
          snapshotTypeOf(doc) === 'url' &&
          (doc.exactUrl || /[?#]/.test(doc.url))
        ) {
          const windowId = workspaceOf(ctx);
          const page = await browser.refreshSavedIn(windowId, doc);
          await saveCaptured(page, 'url', windowId);
          return { started: true };
        }
        cache.removeDoc(doc);
      }
      resource.publish();
      return startCrawl(url, input.max, ctx);
    },
  });
  resource.command('crawlResume', {
    summary: '继续采集（登录完成后）',
    args: {},
    run: (_, ctx) => {
      browser?.resumeCrawl(workspaceOf(ctx));
      return null;
    },
  });
  resource.command('crawlPause', {
    summary: '暂停采集',
    args: {},
    run: (_, ctx) => {
      browser?.pauseCrawl(workspaceOf(ctx), '点「继续采集」接着走');
      return null;
    },
  });
  resource.command('crawlStop', {
    summary: '停止采集',
    args: {},
    run: (_, ctx) => {
      browser?.stopCrawl(workspaceOf(ctx));
      return null;
    },
  });
  resource.command('removeSite', {
    summary: '删除一个站点的全部快照',
    args: { domain: { type: 'string', required: true } },
    run: async (input) => {
      const domain = String(input.domain);
      cache.removeDomain(domain);
      await removeSite?.(domain);
      resource.publish();
      return null;
    },
  });
  /** 当前网页和单条刷新共用同一套缓存与工作区文件地址。 */
  const saveCaptured = async (
    page: BrowserCaptureView,
    mode: 'page' | 'url',
    workspaceId?: string,
  ): Promise<unknown> => {
    const route = page.route;
    const saved = await cache.save(
      {
        url: page.url,
        title: page.title,
        markdown: page.markdown,
        ...(page.excerpt ? { excerpt: page.excerpt } : {}),
        capturedAt: Date.now(),
        ...(page.icon ? { icon: page.icon } : {}),
        ...(route ? { route } : {}),
        ...(page.entry ? { entry: page.entry } : {}),
        ...(page.steps?.length ? { steps: page.steps } : {}),
        ...(page.fingerprint ? { fingerprint: page.fingerprint } : {}),
      },
      mode,
    );
    if (save) {
      const file = await save(page.url, undefined, workspaceId, route);
      cache.attachFile(page.url, file.ref, route);
      resource.publish();
      const doc = await cache.get(page.url, route);
      return doc
        ? {
            ref: cache.refOfDoc(doc),
            title: snapshotTitle(doc),
            capturedAt: doc.capturedAt,
          }
        : { ref: file.ref };
    }
    resource.publish();
    return saved;
  };

  const capturePage = async (
    ctx: CommandContext,
    mode: 'page' | 'url',
    tabId?: string,
  ): Promise<unknown> => {
    if (!browser) throw new CallFailure('failed', '浏览器宿主未接入');
    const workspaceId = writerOf(ctx);
    const page = workspaceId
      ? await browser.captureIn(workspaceId, tabId)
      : await browser.capture(tabId);
    return saveCaptured(page, mode, workspaceId);
  };

  resource.command('capture', {
    summary: '采集网页为快照',
    args: { url: { type: 'string', required: true } },
    run: (_input, ctx) => capturePage(ctx, 'page'),
  });
  // 「加入当前页」：站点已经采过之后，随手打开的页面也能进快照。
  resource.command('captureActive', {
    summary: '把当前网页加入快照',
    args: { id: { type: 'string' } },
    run: (input, ctx) =>
      capturePage(
        ctx,
        'url',
        typeof input.id === 'string' ? input.id : undefined,
      ),
  });
  resource.command('save', {
    summary: '保存快照为工作区资源',
    args: {
      url: { type: 'string', required: true },
      ref: { type: 'string' },
    },
    run: async (input, ctx) => {
      if (!save) throw new CallFailure('failed', '工作区写入未接入');
      const result = await save(
        String(input.url),
        typeof input.ref === 'string' ? input.ref : undefined,
        writerOf(ctx),
      );
      resource.publish();
      return result;
    },
  });

  /** 站内/全网检索文章：给「从文章取图」这条路提供入口页。 */
  resource.command('search', {
    summary: '检索文章（可限定站点）',
    args: {
      query: { type: 'string', required: true },
      site: { type: 'string' },
      max: { type: 'number' },
    },
    run: async (input, ctx) =>
      searchOrFail().searchArticles({
        workspaceId: workspaceOf(ctx),
        query: String(input['query']),
        ...(input['site'] ? { site: String(input['site']) } : {}),
        ...(input['max'] ? { max: Number(input['max']) } : {}),
      }),
  });
  /**
   * 图片检索：命令行只回候选清单（终端里看不到图）。
   * 要让模型看图，用 web_image_search 工具；这里给脚本与非 agent 场景留入口。
   */
  resource.command('imageSearch', {
    summary: '搜索图片候选（可限定站点；看图用 web_image_search 工具）',
    args: {
      query: { type: 'string', required: true },
      site: { type: 'string' },
      max: { type: 'number' },
    },
    run: async (input, ctx) => {
      const result = await searchOrFail().searchImages({
        workspaceId: workspaceOf(ctx),
        query: String(input['query']),
        ...(input['site'] ? { site: String(input['site']) } : {}),
        ...(input['max'] ? { max: Number(input['max']) } : {}),
        withThumbs: false,
      });
      return {
        candidates: result.candidates,
        budgetExhausted: result.budgetExhausted,
        budgetRemaining: result.budgetRemaining,
        note: result.budgetExhausted
          ? '本会话检索预算已用完：改用无图版式或让用户提供素材'
          : '候选只含地址与出处；看图请用 web_image_search 工具或 open 候选页',
      };
    },
  });
  /** 从一篇文章抽图：alt 当图注，文章地址当来源与防盗链 Referer。 */
  resource.command('extractImages', {
    summary: '从文章页抽图片候选（带出处）',
    args: {
      url: { type: 'string', required: true },
      limit: { type: 'number' },
    },
    run: async (input, ctx) =>
      searchOrFail().extractFromPage({
        workspaceId: workspaceOf(ctx),
        url: String(input['url']),
        ...(input['limit'] ? { limit: Number(input['limit']) } : {}),
      }),
  });
}

export function registerWebAdapter(
  transport: TransportRouter,
  cache: WebCache,
): void {
  transport.register('web', createWebAdapter(cache), [
    { prefixes: ['http://', 'https://'], priority: 10 },
  ]);
}

export function unregisterWebAdapter(transport: TransportRouter): void {
  transport.revoke('web');
}

function createWebAdapter(cache: WebCache): ResourceAdapter {
  return {
    async read(ref) {
      const doc = await cache.get(ref);
      if (!doc) throw new CallFailure('not_found', `没有网页快照：${ref}`);
      return [
        {
          locator: doc.url,
          title: doc.title,
          text: doc.markdown,
        },
      ];
    },
    async grep(ref, query) {
      const doc = await cache.get(ref);
      if (!doc) return [];
      const index = doc.markdown.indexOf(query);
      if (index < 0) return [];
      return [
        {
          locator: doc.url,
          snippet: doc.markdown.slice(index, index + 160),
        },
      ];
    },
  };
}
