/**
 * 工具面：ls / find / read / grep / bash + 浏览器工具。
 *
 * 前四个是取数面（与页面 bridge、插件上下文同一份实现），
 * bash 是写与改的唯一通道（技能说明怎么调），browser_* 走 Browser 模块。
 * 没有 write / edit / open / command：写走命令，导航归页面。
 */

import type { ResourceAccess } from '@work-studio/sdk';
import { CallFailure, exitCodeOf, type CallResult } from '../../contract.ts';
import type {
  Entry,
  Item,
  ListOptions,
  ReadOptions,
  ResourceRoot,
} from '../../transport/resource.ts';
import { TransportAccess } from '../../transport/access.ts';
import type { TransportRouter } from '../../transport/router.ts';
import { createLog } from '../../log.ts';
import type { CommandInput } from '../../registry/command.ts';
import { parseCommandLine } from '../../registry/command.ts';
import type { DomainRegistry } from '../../registry/registry.ts';
import type {
  ImageSearchResult,
  WebArticle,
  WebCapability,
} from '../web/capability.ts';
import type {
  BrowserCaptureView,
  BrowserCapability,
  BrowserImage,
  BrowserPageView,
  BrowserTab,
  ExtractImagesOptions,
} from '../browser/capability.ts';

export interface ToolInfo {
  name: string;
  summary: string;
  /** 是否写入：写与改只能经命令通道。 */
  write: boolean;
}

export interface CommandOutcome {
  stdout: string;
  data?: unknown;
  exitCode: number;
}

const TOOLS: readonly ToolInfo[] = [
  { name: 'ls', summary: '结构：认领者并发聚合', write: false },
  { name: 'find', summary: '结构：按名字过滤', write: false },
  { name: 'read', summary: '内容：条目带 locator', write: false },
  { name: 'grep', summary: '内容：按查询匹配', write: false },
  {
    name: 'open',
    summary: '把 locator 交给宿主打开（与侧栏同一入口）',
    write: false,
  },
  { name: 'bash', summary: '写与改：按技能说明执行命令', write: true },
  {
    name: 'ask',
    summary: '选项式提问：按技能「提问建议」向人取参数',
    write: false,
  },
  { name: 'browser_open', summary: '打开网页', write: false },
  { name: 'browser_click', summary: '点击网页元素', write: true },
  { name: 'browser_type', summary: '输入网页文本', write: true },
  { name: 'browser_screenshot', summary: '截取网页画面', write: false },
  { name: 'browser_read', summary: '读当前网页（不落快照）', write: false },
  {
    name: 'browser_extract',
    summary: '抽当前网页的图片候选（带出处）',
    write: false,
  },
  { name: 'web_search', summary: '站内/全网检索文章', write: false },
  { name: 'web_image_search', summary: '搜索图片并回候选', write: false },
];

export class ToolSurface implements ResourceAccess {
  /** 插件引擎命令的开关：已激活的插件技能所属插件。 */
  private skillOwners: () => readonly string[] = () => [];
  /** 取数面：与页面 bridge、插件上下文同一份实现。 */
  private readonly access: TransportAccess;

  constructor(
    private readonly transport: TransportRouter,
    private readonly registry: DomainRegistry,
    private readonly browser: BrowserCapability,
    private readonly web: WebCapability,
    /** 打开入口：与侧栏点击同一条路（点位、插件页、外链都由宿主解释）。 */
    private readonly openLocation?: (
      ref: string,
      locator?: string,
      workspaceId?: string,
    ) => Promise<unknown>,
  ) {
    this.access = new TransportAccess(transport);
  }

  /** 技能在 AgentApp 里才就绪：组合根在装配完成后回填这个开关。 */
  bindSkillOwners(owners: () => readonly string[]): void {
    this.skillOwners = owners;
  }

  list(): readonly ToolInfo[] {
    return TOOLS;
  }

  /** 会话创建时注入资源地图：已登记适配器的资源根。 */
  resourceRoots(): ResourceRoot[] {
    return this.transport.resourceRoots();
  }

  /** 用户显式附加的外部文件：登记后本次运行内可直接读。 */
  allowRead(paths: readonly string[]): void {
    this.transport.allowRead(paths);
  }

  /**
   * 打开：人看到的就是助手打开的那个页面，两种交互共用同一入口。
   * `workspaceId` 是发起会话的工作区——窗口与工作区 1:1，不能用「当前焦点窗口」猜。
   */
  async open(
    ref: string,
    locator?: string,
    workspaceId?: string,
  ): Promise<unknown> {
    if (!this.openLocation) throw new CallFailure('failed', '打开能力未接入');
    return this.openLocation(ref, locator, workspaceId);
  }

  ls(ref: string, options?: ListOptions): Promise<Entry[]> {
    return this.access.ls(ref, options);
  }

  find(ref: string, query: string): Promise<Entry[]> {
    return this.access.find(ref, query);
  }

  read(ref: string, options?: ReadOptions): Promise<Item[]> {
    return this.access.read(ref, options);
  }

  grep(ref: string, query: string): Promise<Item[]> {
    return this.access.grep(ref, query);
  }

  /**
   * bash：argv 由框架解析，落到同一张命令表。
   * 退出码：0 成功、1 失败、2 用法、3 未找到。
   */
  commandList(): Array<{
    domain: string;
    resource: string;
    action: string;
    summary: string;
    args: unknown;
  }> {
    const owners = this.skillOwners();
    return (
      this.registry
        .commandTable()
        // 插件引擎命令随技能开启：选中某个技能，它的域才进命令表。
        .filter(
          (entry) =>
            entry.agentExposed !== false ||
            (entry.address.resource === entry.owner &&
              owners.includes(entry.owner)),
        )
        .map((entry) => ({
          domain: entry.address.domain,
          resource: entry.address.resource,
          action: entry.action,
          summary: entry.decl.summary,
          args: entry.decl.args,
        }))
    );
  }

  async bash(
    argv: readonly string[],
    workspaceId?: string,
  ): Promise<CommandOutcome> {
    const target = argv[1];
    if (argv[0] === 'ws' && (target === '--help' || target === 'help')) {
      return { stdout: this.helpLines(argv[2]), exitCode: 0 };
    }
    const parsed = parseCommandLine(argv);
    if (!parsed) {
      throw new CallFailure(
        'invalid',
        '命令格式：ws <domain>/<resource> <action> <ref> [--arg value]；用 ws --help 看命令表',
      );
    }
    return this.dispatch(
      { domain: parsed.domain, resource: parsed.resource },
      parsed.action,
      parsed.input,
      'bash',
      workspaceId,
    );
  }

  /** `ws --help [domain/resource]`：直接给出命令表，省掉试错。 */
  private helpLines(target?: string): string {
    const scoped = this.commandList().filter(
      (row) =>
        !target ||
        `${row.domain}/${row.resource}` === target ||
        row.domain === target,
    );
    if (scoped.length === 0) {
      return `没有匹配的命令：${target ?? ''}；用 ws --help 看全部命令`;
    }
    return scoped
      .slice(0, 200)
      .map((row) => {
        const args =
          row.args && typeof row.args === 'object'
            ? Object.keys(row.args as Record<string, unknown>)
            : [];
        const suffix = args.length
          ? ' ' + args.map((name) => `--${name}`).join(' ')
          : '';
        return `${row.domain}/${row.resource} ${row.action}${suffix} · ${row.summary}`;
      })
      .join('\n');
  }

  /**
   * 命令分发：未知地址时把命令表里的候选回给模型。
   * 猜 `fs/fs/write` 这类不存在的地址只是一次无信息的往返，
   * 把真实可用的 domain / action 写回 stdout 才能让它自己收敛。
   */
  private async dispatch(
    address: { domain: string; resource: string },
    action: string,
    input: CommandInput,
    tool: 'bash',
    workspaceId?: string,
  ): Promise<CommandOutcome> {
    const result = await this.registry.dispatchCommand(address, action, input, {
      origin: {
        type: 'tool',
        name: tool,
        skills: this.skillOwners(),
        ...(workspaceId ? { workspaceId } : {}),
      },
      changed: (ref, type) => this.registry.changed(ref, type),
      log: createLog(`tool:${tool}:${address.domain}`),
    });
    const outcome = outcomeOf(result);
    if (result.ok || result.error.code !== 'unknown') return outcome;
    return {
      ...outcome,
      stdout: `${outcome.stdout}\n${this.unknownHint(address)}`,
    };
  }

  private unknownHint(address: { domain: string; resource: string }): string {
    const rows = this.commandList();
    const scoped = rows.filter(
      (entry) =>
        entry.domain === address.domain && entry.resource === address.resource,
    );
    if (scoped.length) {
      const actions = [...new Set(scoped.map((entry) => entry.action))];
      return `可用命令（${address.domain}/${address.resource}）：${actions.join(' / ')}`;
    }
    const domains = [...new Set(rows.map((entry) => entry.domain))].sort();
    const shown = domains.slice(0, 24).join(' / ');
    return `可用域：${shown}${domains.length > 24 ? ' …' : ''}；命令形如 <domain>/<domain>/<action>，具体用法见对应技能`;
  }

  /** 浏览器工具同样落在会话所属窗口，不跟随焦点。 */
  async browserOpen(workspaceId: string, url: string): Promise<BrowserTab> {
    return this.browser.openIn(workspaceId, url);
  }

  async browserClick(
    workspaceId: string,
    id: string,
    selector: string,
  ): Promise<void> {
    return this.browser.clickIn(workspaceId, id, selector);
  }

  async browserType(
    workspaceId: string,
    id: string,
    selector: string,
    text: string,
  ): Promise<void> {
    return this.browser.typeIn(workspaceId, id, selector, text);
  }

  async browserScreenshot(
    workspaceId: string,
    id: string,
  ): Promise<Uint8Array> {
    return this.browser.screenshotIn(workspaceId, id);
  }

  /** 抽图：候选自带 alt 与出处，供素材选择使用。 */
  async browserExtractImages(
    workspaceId: string,
    id: string,
    options?: ExtractImagesOptions,
  ): Promise<BrowserImage[]> {
    return this.browser.extractImagesIn(workspaceId, id, options);
  }

  /** 站内/全网检索文章：素材发现的第一步。 */
  async webSearchArticles(input: {
    workspaceId: string;
    query: string;
    site?: string;
    max?: number;
  }): Promise<WebArticle[]> {
    return this.web.searchArticles(input);
  }

  /** 图片搜索：候选 +（有视觉时）缩略图。 */
  async webImageSearch(input: {
    workspaceId: string;
    query: string;
    site?: string;
    max?: number;
    withThumbs?: boolean;
    thumbWidth?: number;
  }): Promise<ImageSearchResult> {
    return this.web.searchImages(input);
  }

  /** 从给定文章页抽图。 */
  async webExtractPageImages(input: {
    workspaceId: string;
    url: string;
    limit?: number;
  }) {
    return this.web.extractFromPage(input);
  }

  /**
   * 读取当前网页：只取回到会话，不写快照。
   * 快照只从采集入口（侧栏「新增采集」/ 显式 capture 命令）产生，
   * 临时浏览过的页面不应该进站点树。
   */
  async browserReadPage(
    workspaceId: string,
    id?: string,
  ): Promise<BrowserCaptureView> {
    return this.browser.captureIn(workspaceId, id);
  }

  async browserRead(
    workspaceId: string,
    id?: string,
  ): Promise<BrowserPageView> {
    return this.browser.readIn(workspaceId, id);
  }
}

function outcomeOf(result: CallResult): CommandOutcome {
  if (result.ok) {
    return {
      stdout:
        typeof result.data === 'string'
          ? result.data
          : JSON.stringify(result.data ?? null),
      data: result.data,
      exitCode: 0,
    };
  }
  return {
    stdout: result.error.message,
    exitCode: exitCodeOf(result.error.code),
  };
}
