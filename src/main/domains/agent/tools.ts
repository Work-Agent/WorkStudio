/**
 * 工具面：ls / find / read / grep / bash + 浏览器工具。
 *
 * 前四个是取数面（与页面 bridge、插件上下文同一份实现），
 * bash 是写与改的唯一通道（技能说明怎么调），browser_* 走 Browser 模块。
 * 没有 write / edit / open / command：写走命令，导航归页面。
 */

import type { PluginView, ResourceAccess } from '@work-studio/sdk';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PermissionDecision } from '../../../shared/types.ts';
import type { SnapshotStep } from '../../../shared/snapshots.ts';
import {
  CallFailure,
  exitCodeOf,
  failure,
  type CallResult,
} from '../../contract.ts';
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
import type {
  CommandContext,
  CommandInput,
  GrantReader,
} from '../../registry/command.ts';
import {
  coerceCommandInput,
  commandAccessOf,
  commandInputFingerprint,
  parseCommandLine,
  validateCommandInput,
} from '../../registry/command.ts';
import {
  outsideWorkspace,
  workspaceManagement,
} from '../../registry/authorization.ts';
import { inWorkspace } from '../../workspace-context.ts';
import type { DomainRegistry } from '../../registry/registry.ts';
import {
  preferredWebDomains,
  type ImageSearchResult,
  type WebCapability,
} from '../web/capability.ts';
import type {
  BrowserCaptureView,
  BrowserCapability,
  BrowserClickResult,
  BrowserImage,
  BrowserPageView,
  BrowserTab,
  BrowserTabsView,
  ExtractImagesOptions,
} from '../browser/capability.ts';
import type { PermissionOpenInput } from './runtime/permission-host.ts';
import {
  PERMISSION_MAX_TARGETS,
  permissionRequestOf,
  permissionTargetsOf,
} from './runtime/permission-request.ts';

/** 授权卡端口：由 agent 模块实现，卡片状态与结算都不在工具面里。 */
export interface PermissionPort {
  open(
    workspaceId: string,
    input: PermissionOpenInput,
  ): Promise<PermissionDecision>;
}

/** 网页操作确认策略：设置里的「全部允许」与卡片上的「始终允许」共用。 */
export interface WebActionPolicyPort {
  allowAll(): boolean;
  setAllowAll(allow: boolean): Promise<void> | void;
}

type WebToolCall = {
  sessionId: string;
  toolCallId: string;
  expected?: { id: string; url: string; active: boolean; fingerprint?: string };
  signal?: AbortSignal;
  submit?: boolean;
  target: (id: string, label: string) => void;
};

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
  {
    name: 'tabs',
    summary: '列出当前窗口的全部标签（含插件页与系统页）',
    write: false,
  },
  {
    name: 'browser_open',
    summary: '打开网页（或按快照步骤重放已保存的操作屏）',
    write: false,
  },
  { name: 'browser_tabs', summary: '列出网页标签', write: false },
  { name: 'browser_activate', summary: '切换到指定网页标签', write: true },
  { name: 'browser_close', summary: '关闭网页标签', write: true },
  { name: 'browser_highlight', summary: '在网页上标出核对结果', write: false },
  { name: 'browser_click', summary: '点击网页元素', write: true },
  { name: 'browser_type', summary: '输入网页文本', write: true },
  { name: 'browser_upload', summary: '向文件输入框上传本地文件', write: true },
  { name: 'browser_scroll', summary: '滚动网页或下拉/列表弹层', write: false },
  { name: 'browser_screenshot', summary: '截取网页画面', write: false },
  { name: 'browser_read', summary: '读当前网页（不落快照）', write: false },
  { name: 'browser_save', summary: '将网页加入已保存网页', write: true },
  {
    name: 'browser_extract',
    summary: '抽当前网页的图片候选（带出处）',
    write: false,
  },
  { name: 'web_search', summary: '联网搜索网页资料', write: false },
  { name: 'web_fetch', summary: '读取网页正文', write: false },
  { name: 'web_image_search', summary: '搜索图片并回候选', write: false },
];

export class ToolSurface implements ResourceAccess {
  inWorkspace<T>(id: string, run: () => T): T {
    return inWorkspace(this.registry, id, run, true);
  }

  /** 插件引擎命令的开关：已激活的插件技能所属插件。 */
  private skillOwners: () => readonly string[] = () => [];
  /** 授权卡：组合根在 agent 模块装配完成后回填。 */
  private permission: PermissionPort | null = null;
  /** 壳层标签投影：组合根在 shell 模块就绪后回填。 */
  private viewPort: (() => PluginView[]) | null = null;
  /** 取数面：与页面 bridge、插件上下文同一份实现。 */
  private readonly access: TransportAccess;
  /** 用户在确认卡上选了「本会话始终允许」的助手会话：workspaceId + sessionId。 */
  private readonly webActionSessionGrants = new Set<string>();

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
    /** 命令授权读取；缺省时插件命令按未授权处理。 */
    private readonly grants?: GrantReader,
    /** 网页操作确认策略（设置页的全局开关）。 */
    private readonly webActionPolicy?: WebActionPolicyPort,
  ) {
    this.access = new TransportAccess(transport);
  }

  private webActionAllowed(workspaceId: string, sessionId: string): boolean {
    if (this.webActionPolicy?.allowAll() === true) return true;
    return this.webActionSessionGrants.has(`${workspaceId}\u0000${sessionId}`);
  }

  /** 技能在 AgentApp 里才就绪：组合根在装配完成后回填这个开关。 */
  bindSkillOwners(owners: () => readonly string[]): void {
    this.skillOwners = owners;
  }

  /** 授权卡由 agent 模块持有：工具面只发起请求，不管理卡片状态。 */
  bindPermission(permission: PermissionPort | null): void {
    this.permission = permission;
  }

  /** 标签状态归壳层：工具面只读这一份投影，不自己解释视图。 */
  bindViews(list: () => PluginView[]): void {
    this.viewPort = list;
  }

  /** 会话所在窗口的全部标签：网页、插件内容页与系统页都在。 */
  tabs(workspaceId: string): PluginView[] {
    return (this.viewPort?.() ?? []).filter(
      (view) => view.windowId === workspaceId,
    );
  }

  list(): readonly ToolInfo[] {
    return TOOLS;
  }

  /** 会话创建时注入资源地图：已登记适配器的资源根。 */
  resourceRoots(): ResourceRoot[] {
    return this.transport.resourceRoots();
  }

  forgetWorkspace(id: string): void {
    this.transport.forgetWorkspace(id);
    for (const key of this.webActionSessionGrants)
      if (key.startsWith(id + '\u0000'))
        this.webActionSessionGrants.delete(key);
  }

  /** 用户显式附加的外部文件只在所属工作区开放读取。 */
  allowRead(workspaceId: string, paths: readonly string[]): void {
    this.transport.allowRead(workspaceId, paths);
  }

  /** 技能目录整目录只读放开：只限技能自己的目录内。 */
  setReadDirs(workspaceId: string, dirs: readonly string[]): void {
    this.transport.setReadDirs(workspaceId, dirs);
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
    await this.transport.checkLocal(ref);
    return this.openLocation(ref, locator, workspaceId);
  }

  async ls(ref: string, options?: ListOptions): Promise<Entry[]> {
    await this.transport.checkLocal(ref);
    return this.access.ls(ref, options);
  }

  async find(ref: string, query: string): Promise<Entry[]> {
    await this.transport.checkLocal(ref);
    return this.access.find(ref, query);
  }

  async read(ref: string, options?: ReadOptions): Promise<Item[]> {
    await this.transport.checkLocal(ref);
    return this.access.read(ref, options);
  }

  async grep(ref: string, query: string): Promise<Item[]> {
    await this.transport.checkLocal(ref);
    return this.access.grep(ref, query);
  }

  /**
   * bash：argv 由框架解析，落到同一张命令表。
   * 退出码：0 成功、1 失败、2 用法、3 未找到。
   */
  commandList(workspaceId?: string): Array<{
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
        .filter((entry) => !workspaceManagement(entry))
        .filter(
          (entry) =>
            !workspaceId ||
            !outsideWorkspace(
              workspaceId,
              entry.address.domain,
              entry.address.resource,
            ),
        )
        // 系统命令保持缺省开放；插件命令的技能激活后可见，执行时再按授权判断。
        .filter(
          (entry) =>
            commandAccessOf(entry, {
              activeOwners: owners,
              ...(this.grants ? { grants: this.grants } : {}),
              ...(workspaceId ? { workspaceId } : {}),
              mode: 'peek',
            }).visible,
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
    sessionKey?: string,
    toolCallId?: string,
    sessionId?: string,
  ): Promise<CommandOutcome> {
    const target = argv[1];
    if (argv[0] === 'ws' && (target === '--help' || target === 'help')) {
      return { stdout: this.helpLines(argv[2], workspaceId), exitCode: 0 };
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
      sessionKey,
      toolCallId,
      sessionId,
    );
  }

  /** `ws --help [domain[/resource]]`：不给域时只列域与条数，给域时列该域全部命令。 */
  private helpLines(target?: string, workspaceId?: string): string {
    const rows = this.commandList(workspaceId);
    if (!target) {
      // 全量命令已超过 200 行，插件命令会被挤掉：先给域级目录，再按域展开。
      const counts = new Map<string, number>();
      for (const row of rows) {
        counts.set(row.domain, (counts.get(row.domain) ?? 0) + 1);
      }
      const domains = [...counts.entries()].sort(([a], [b]) =>
        a.localeCompare(b),
      );
      return [
        `共 ${rows.length} 条命令，按域列出（ws --help <域> 看该域怎么调）：`,
        ...domains.map(([domain, count]) => `  ${domain} · ${count} 条`),
        '命令形如：ws <domain>/<资源> <action> <ref> [--arg value]',
      ].join('\n');
    }
    const scoped = rows.filter(
      (row) =>
        `${row.domain}/${row.resource}` === target || row.domain === target,
    );
    if (scoped.length === 0) {
      return `没有匹配的命令：${target}；用 ws --help 看全部域`;
    }
    return scoped
      .slice(0, 400)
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
    sessionKey?: string,
    toolCallId?: string,
    sessionId?: string,
  ): Promise<CommandOutcome> {
    input = this.canonicalInput(input);
    if (input.ref) await this.transport.checkLocal(input.ref);
    let result = await this.registry.dispatchCommand(
      address,
      action,
      input,
      this.contextOf(tool, address, workspaceId, sessionId),
    );

    if (needsGrant(result) && this.permission && workspaceId) {
      result = await this.authorizeAndRetry(
        address,
        action,
        input,
        tool,
        workspaceId,
        sessionKey,
        toolCallId,
        sessionId,
      );
    }

    const outcome = outcomeOf(result);
    if (result.ok || result.error.code !== 'unknown') return outcome;
    return {
      ...outcome,
      stdout: `${outcome.stdout}\n${this.unknownHint(address, workspaceId)}`,
    };
  }

  /**
   * 命令输入的 ref 归一：`file://` / 工作区相对路径 / 绝对路径都落到绝对
   * `file://`。插件只认一种写法，助手用哪种写法都不该改变结果。
   */
  private canonicalInput(input: CommandInput): CommandInput {
    const ref = input.ref;
    if (typeof ref !== 'string' || !ref) return input;
    const canonical = this.transport.canonical(ref);
    return canonical === ref ? input : { ...input, ref: canonical };
  }

  /** 工具来源的命令上下文；重试前会用最新的技能集合重建。 */
  private contextOf(
    tool: 'bash',
    address: { domain: string; resource: string },
    workspaceId?: string,
    sessionId?: string,
  ): CommandContext {
    return {
      origin: {
        type: 'tool',
        name: tool,
        skills: this.skillOwners(),
        ...(workspaceId ? { workspaceId } : {}),
        ...(sessionId ? { sessionId } : {}),
      },
      changed: (ref, type) => this.registry.changed(ref, type),
      log: createLog(`tool:${tool}:${address.domain}`),
      ...(this.grants ? { grants: this.grants } : {}),
    };
  }

  /**
   * needs-grant：先归一校验，再弹卡；用户同意后创建 grant 并重试一次。
   *
   * 重试与 grant 使用同一份 coerced 输入，保证 once 指纹一致；
   * 等待期间技能变化或命令描述变化时拒绝，并撤销未被使用的 once。
   */
  private async authorizeAndRetry(
    address: { domain: string; resource: string },
    action: string,
    input: CommandInput,
    tool: 'bash',
    workspaceId: string,
    sessionKey?: string,
    toolCallId?: string,
    sessionId?: string,
  ): Promise<CallResult> {
    const permission = this.permission;
    if (!permission)
      return failure('denied', '命令需要用户授权，但授权卡未接入');
    const entry = this.registry.commandEntry(address, action);
    if (!entry || entry.ownerType !== 'plugin') {
      return failure('denied', '命令需要用户授权');
    }

    // 不拿非法参数去问用户；卡片只展示合法输入。
    const coerced = coerceCommandInput(entry.decl, input);
    const invalid = validateCommandInput(entry.decl, coerced);
    if (invalid) return failure('invalid', invalid);
    if (permissionTargetsOf(coerced) > PERMISSION_MAX_TARGETS) {
      return failure(
        'invalid',
        `一次最多确认 ${PERMISSION_MAX_TARGETS} 个目标`,
      );
    }

    let decision: PermissionDecision;
    try {
      decision = await permission.open(workspaceId, {
        sessionId: sessionKey ?? '',
        ...(toolCallId ? { toolCallId } : {}),
        commandSignature: entry.commandSignature ?? '',
        ...(entry.pluginVersion !== undefined
          ? { pluginVersion: entry.pluginVersion }
          : {}),
        request: permissionRequestOf(entry, coerced),
      });
    } catch (error) {
      return failure(
        'denied',
        error instanceof Error ? error.message : '授权未完成',
      );
    }
    if (decision === 'deny') return failure('denied', '用户拒绝了命令执行');

    const granted = this.grants?.grant(
      entry,
      decision,
      workspaceId,
      commandInputFingerprint(entry, coerced),
    );
    if (!granted) return failure('denied', '授权未生效');

    // 等卡期间技能被取消 / 插件重载：命令签名变化时旧卡作废。
    const current = this.registry.commandEntry(address, action);
    if (!current || current.commandSignature !== entry.commandSignature) {
      if (decision === 'once') {
        this.grants?.revoke(entry, 'once', workspaceId);
      }
      return failure('denied', '命令已变化，请重新发起');
    }

    // 只重试一次；技能门在 registry 里用最新的 skillOwners 重新判断。
    const result = await this.registry.dispatchCommand(
      address,
      action,
      coerced,
      this.contextOf(tool, address, workspaceId, sessionId),
    );
    if (decision === 'once' && !result.ok && result.error.code === 'denied') {
      // 重试未执行：不能把 once 留到技能重新启用后复用。
      this.grants?.revoke(entry, 'once', workspaceId);
    }
    return result;
  }

  private unknownHint(
    address: { domain: string; resource: string },
    workspaceId?: string,
  ): string {
    const rows = this.commandList(workspaceId);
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

  /** 浏览器工具同样落在会话所属窗口，不跟随焦点；标签 id 缺省取活动标签。 */
  async browserOpen(
    workspaceId: string,
    url: string,
    call: WebToolCall,
  ): Promise<BrowserTab> {
    call.signal?.throwIfAborted();
    const tab = await this.browser.openIn(workspaceId, url, undefined, {
      waitForLoad: true,
      signal: call.signal,
    });
    call.target(tab.id, '');
    return tab;
  }

  /**
   * 按已保存网页的 ref 打开实时页面：普通页直达 URL，操作屏按 entry + steps
   * 重放（复用已打开的应用标签，不重载文档），停在快照对应的那一屏。
   */
  async browserOpenSaved(
    workspaceId: string,
    ref: string,
    call: WebToolCall,
  ): Promise<BrowserTab & { fingerprint?: string }> {
    call.signal?.throwIfAborted();
    const outcome = await this.dispatch(
      { domain: 'web', resource: 'web' },
      'doc',
      { ref },
      'bash',
      workspaceId,
    );
    if (outcome.exitCode !== 0) throw new Error(outcome.stdout);
    const doc = outcome.data as {
      url?: string;
      title?: string;
      route?: string[];
      entry?: string;
      steps?: SnapshotStep[];
      fingerprint?: string;
    } | null;
    if (!doc?.url) throw new Error(`没有网页快照：${ref}`);
    const tab = await this.browser.openSavedIn(
      workspaceId,
      {
        url: doc.url,
        ...(doc.title ? { title: doc.title } : {}),
        ...(doc.route ? { route: doc.route } : {}),
        ...(doc.entry ? { entry: doc.entry } : {}),
        ...(doc.steps?.length ? { steps: doc.steps } : {}),
        ...(doc.fingerprint ? { fingerprint: doc.fingerprint } : {}),
      },
      { signal: call.signal },
    );
    call.target(tab.id, doc.title ?? '');
    return doc.steps?.length ? { ...tab, fingerprint: doc.fingerprint } : tab;
  }

  /** 当前窗口的网页标签列表（含活动标签）：多标签任务的入口。 */
  async browserTabs(workspaceId: string): Promise<BrowserTabsView> {
    return this.browser.tabsIn(workspaceId);
  }

  async browserActivate(
    workspaceId: string,
    id: string,
  ): Promise<BrowserTabsView> {
    await this.browser.activateIn(workspaceId, id);
    return this.browser.tabsIn(workspaceId);
  }

  async browserClose(
    workspaceId: string,
    id: string,
  ): Promise<BrowserTabsView> {
    await this.browser.closeIn(workspaceId, id);
    return this.browser.tabsIn(workspaceId);
  }

  activeWebTab(workspaceId: string) {
    return this.browser.tabsIn(workspaceId).activeId;
  }

  private reviewWebAction(
    workspaceId: string,
    id: string,
    call: WebToolCall,
    files?: string[],
  ): import('../shell/web-action.ts').WebActionReview {
    const expected = call.expected;
    return {
      signal: call.signal,
      submit: call.submit,
      verifyTarget: (url) => {
        if (
          !expected ||
          expected.id !== id ||
          url !== expected.url ||
          !this.browser.matchesTarget(workspaceId, id, url, expected.active)
        ) {
          throw new Error(
            '网页目标已变化，请用 browser_read 重新核对单据后再操作',
          );
        }
      },
      verifyScreen: expected?.fingerprint
        ? async () => {
            const page = await this.browser.captureIn(workspaceId, id);
            if (page.fingerprint !== expected.fingerprint)
              throw new Error(
                '网页目标已变化，请用 browser_read 重新核对当前操作页面',
              );
          }
        : undefined,
      target: (label) => call.target(id, label),
      confirm: async ({ origin, label, destination }) => {
        if (!call.sessionId)
          throw new Error('缺少当前会话授权，已停止网页操作');
        const sessionKey = `${workspaceId}\u0000${call.sessionId}`;
        // 设置里打开「全部允许」，或本会话已选过「本会话始终允许」：直接放行。
        if (this.webActionAllowed(workspaceId, call.sessionId)) return;
        if (!this.permission)
          throw new Error('缺少当前会话授权，已停止网页操作');
        const action = files ? 'upload' : 'submit';
        const summary = files
          ? '网站可能在选择文件后立即收到内容。'
          : '操作可能更改网页数据，请核对后再继续。';
        const fileStats = files?.map((file) => statSync(file));
        const decision = await this.permission.open(workspaceId, {
          sessionId: call.sessionId,
          toolCallId: call.toolCallId,
          commandSignature: 'browser/' + id + '/' + action,
          request: {
            webAction: {
              type: action,
              tabId: id,
              origin,
              label,
              destination,
              files: files?.map((path, i) => ({
                name: basename(path),
                path,
                size: fileStats![i].size,
                modified: fileStats![i].mtimeMs,
              })),
            },
            command: {
              domain: 'browser',
              resource: id,
              action,
              summary,
              pluginId: 'browser',
            },
            input: [],
            reason: 'max-grant',
            maxGrant: 'always',
            expiresAt: null,
          },
        });
        if (decision === 'deny')
          throw new Error(
            '未获得本次操作授权。请停止，不要重试或改用其他方式。',
          );
        if (decision === 'session') {
          this.webActionSessionGrants.add(sessionKey);
        } else if (decision === 'always') {
          if (!this.webActionPolicy)
            throw new Error('网页操作确认设置未接入，已停止网页操作');
          await this.webActionPolicy.setAllowAll(true);
        } else if (decision !== 'once') {
          throw new Error(
            '未获得本次操作授权。请停止，不要重试或改用其他方式。',
          );
        }
        if (
          files?.some((file, i) => {
            const before = fileStats![i],
              now = statSync(file);
            return (
              !now.isFile() ||
              before.dev !== now.dev ||
              before.ino !== now.ino ||
              before.size !== now.size ||
              before.mtimeMs !== now.mtimeMs
            );
          })
        )
          throw new Error('授权期间文件发生变化，请重新选择并确认');
      },
    };
  }

  async browserHighlight(
    workspaceId: string,
    id: string | undefined,
    selector: string,
    call: WebToolCall,
  ) {
    const target = this.browser.resolveTargetId(workspaceId, id);
    await this.browser.highlightIn(
      workspaceId,
      target,
      selector,
      this.reviewWebAction(workspaceId, target, call),
    );
    return { id: target };
  }

  async browserClick(
    workspaceId: string,
    id: string | undefined,
    selector: string,
    call: WebToolCall,
  ): Promise<BrowserClickResult> {
    const target = this.browser.resolveTargetId(workspaceId, id);
    return this.browser.clickIn(
      workspaceId,
      target,
      selector,
      this.reviewWebAction(workspaceId, target, call),
    );
  }

  async browserType(
    workspaceId: string,
    id: string | undefined,
    selector: string,
    text: string,
    call: WebToolCall,
  ): Promise<void> {
    const target = this.browser.resolveTargetId(workspaceId, id);
    return this.browser.typeIn(
      workspaceId,
      target,
      selector,
      text,
      this.reviewWebAction(workspaceId, target, call),
    );
  }

  /** 上传本地文件：只交真实存在的文件给页面，页面收到原生 change 事件。 */
  async browserUpload(
    workspaceId: string,
    id: string | undefined,
    selector: string,
    files: readonly string[],
    call: WebToolCall,
  ): Promise<{ id: string; selector: string; files: string[] }> {
    const target = this.browser.resolveTargetId(workspaceId, id);
    if (files.length === 0) throw new Error('至少需要一个文件路径');
    const workspacePath = this.workspacePathOf(workspaceId);
    await Promise.all(
      files.map((file) =>
        this.transport.checkLocal(localFileOf(file, workspacePath)),
      ),
    );
    const resolved = files.map((file) =>
      realpathSync(localFileOf(file, workspacePath)),
    );
    await this.browser.uploadIn(
      workspaceId,
      target,
      selector,
      resolved,
      this.reviewWebAction(workspaceId, target, call, resolved),
    );
    return { id: target, selector, files: resolved };
  }

  private workspacePathOf(workspaceId: string): string | null {
    const snapshot = this.registry.snapshot({
      domain: 'workspace',
      resource: 'registry',
    }) as {
      workspaces?: Array<{ id: string; path: string }>;
    } | null;
    return (
      snapshot?.workspaces?.find((item) => item.id === workspaceId)?.path ??
      null
    );
  }

  async browserScroll(
    workspaceId: string,
    id: string | undefined,
    options: {
      selector?: string;
      direction?: string;
      amount?: number;
      steps?: number;
    },
  ) {
    const target = this.browser.resolveTargetId(workspaceId, id);
    const direction =
      options.direction === 'up' ||
      options.direction === 'left' ||
      options.direction === 'right'
        ? options.direction
        : 'down';
    return this.browser.scrollIn(workspaceId, target, {
      ...(options.selector ? { selector: options.selector } : {}),
      direction,
      ...(options.amount !== undefined ? { amount: options.amount } : {}),
      ...(options.steps !== undefined ? { steps: options.steps } : {}),
    });
  }

  async browserScreenshot(
    workspaceId: string,
    id?: string,
  ): Promise<{ id: string; bytes: Uint8Array }> {
    const target = this.browser.resolveTargetId(workspaceId, id);
    return {
      id: target,
      bytes: await this.browser.screenshotIn(workspaceId, target),
    };
  }

  /** 抽图：候选自带 alt 与出处，供素材选择使用。 */
  async browserExtractImages(
    workspaceId: string,
    id: string | undefined,
    options?: ExtractImagesOptions,
  ): Promise<BrowserImage[]> {
    const target = this.browser.resolveTargetId(workspaceId, id);
    return this.browser.extractImagesIn(workspaceId, target, options);
  }

  /** 偏好站点（allowedDomains）：网页搜索结果按它做 ★ 排序。 */
  webPreferredDomains(): readonly string[] {
    return preferredWebDomains();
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

  async browserSave(workspaceId: string, id?: string): Promise<unknown> {
    const result = await this.dispatch(
      { domain: 'web', resource: 'web' },
      'captureActive',
      id ? { id } : {},
      'bash',
      workspaceId,
    );
    if (result.exitCode !== 0) throw new Error(result.stdout);
    return result.data;
  }

  async browserRead(
    workspaceId: string,
    id?: string,
  ): Promise<BrowserPageView> {
    return this.browser.readIn(workspaceId, id);
  }
}

/**
 * 本地文件归一：支持 `~`、`file://`、相对工作区路径；
 * 不存在 / 不是普通文件在交给浏览器前就报清楚。
 */
function localFileOf(input: string, workspacePath: string | null): string {
  let value = input.trim();
  if (!value) throw new Error('文件路径不能为空');
  if (value.startsWith('file://')) {
    try {
      value = fileURLToPath(value);
    } catch {
      throw new Error(`不是有效的本地文件地址：${input}`);
    }
  } else if (value === '~' || value.startsWith('~/')) {
    value = resolve(homedir(), value.slice(2));
  }
  if (!isAbsolute(value)) {
    if (!workspacePath) throw new Error(`相对路径需要已打开的工作区：${input}`);
    value = resolve(workspacePath, value);
  }
  let stat;
  try {
    stat = statSync(value);
  } catch {
    throw new Error(`文件不存在：${value}`);
  }
  if (!stat.isFile()) throw new Error(`不是文件：${value}`);
  return value;
}

function needsGrant(result: CallResult): boolean {
  return (
    !result.ok &&
    result.error.code === 'denied' &&
    result.error.details?.reason === 'needs-grant'
  );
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
