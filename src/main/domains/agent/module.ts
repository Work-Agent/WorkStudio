/**
 * agent 模块：生命周期与依赖。
 *
 * 对外只暴露 `agent` 一个 Domain；sessions / skills / models / tools /
 * prompts / themes / thinking / extensions 都是该服务的 resource。
 */

import {
  app as electronApp,
  dialog,
  webContents,
  type WebContents,
} from 'electron';
import { TITAN_GATEWAY, TitanReports } from './reports.ts';
import type { PluginViewState } from '../plugin/domains.ts';
import { callingWorkspace, inWorkspace } from '../../workspace-context.ts';
import type { WorkspaceMeta } from '../../../shared/app.ts';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  PluginModelCompleteInput,
  PluginSessionSummary,
  PluginTraceMessage,
  PluginTracePage,
  PluginTracePageOptions,
  PluginTraceReadOptions,
} from '@work-studio/sdk';
import { readSessionMessages } from './runtime/session-index.ts';
import { createTurnContextExtension } from './runtime/turn-context-extension.ts';
import type {
  BeforePromptInput,
  TurnEndInput,
} from './runtime/session-agent.ts';
import type { DomainModule } from '../../registry/module.ts';
import type { DomainRegistry } from '../../registry/registry.ts';
import type { ToolSurface } from './tools.ts';
import type { SecretVault } from '../../platform/vault.ts';
import type { TaskNotifier } from '../../platform/task-notify.ts';
import type { StorageLayout } from '../../platform/paths.ts';
import { readJson, writeJson } from '../../platform/json.ts';
import type { SettingsManager } from '@earendil-works/pi-coding-agent';
import type {
  AskAnswer,
  AskRequest,
  PermissionDecision,
  PiEventFrame,
  ProviderCredentialInput,
  SessionMeta,
} from '../../../shared/types.ts';
import { CallFailure } from '../../contract.ts';
import { createLog } from '../../log.ts';
import {
  markStartupEvent,
  measureStartup,
  measureStartupSync,
} from '../../diagnostics/startup-profile.ts';
import type { DialogView } from '../shell/domains.ts';
import type { PluginManager } from '../../plugin/manager.ts';
import type { CommandGrantStore } from '../../registry/grant-store.ts';
import { AgentApp } from './runtime/agent-app.ts';
import type { OpenAuthorizationPage } from './runtime/page-login.ts';
import {
  AskHost,
  AskRejectedError,
  validateAskRequest,
} from './runtime/ask-host.ts';
import { AskMetrics, SkillMetrics } from './runtime/agent-metrics.ts';
import { renderSkillPromptContexts } from './runtime/harness/skills.ts';
import {
  PermissionHost,
  type PermissionOpenInput,
} from './runtime/permission-host.ts';
import {
  SessionAgents,
  type SessionAgentInput,
} from './runtime/session-agents.ts';
import { SessionAgent } from './runtime/session-agent.ts';
import { sweepOrphanAttachments } from './runtime/attachment-sweep.ts';
import { ATTACHMENTS_DIR } from './runtime/attachments.ts';
import { readSessionMeta } from './runtime/session-index.ts';
import { clearSessionListCaches } from './runtime/session-list.ts';
import { SessionListCoordinator } from './runtime/session-list-coordinator.ts';
import { buildSessionTrace, traceRevision } from './runtime/session-trace.ts';
import { PiPackageService } from './runtime/package-service.ts';
import { createAgentToolsExtension } from './runtime/tools-extension.ts';
import { WebToolsBackend } from '../web/tools-api.ts';
import {
  applyActiveSkills,
  createExtensionsState,
  createModelsState,
  createPromptsState,
  createSkillsState,
  createThemesState,
  createThinkingState,
  defineCommandGrantsResource,
  defineExtensionsResource,
  defineModelsResources,
  definePromptsResource,
  defineSessionsResources,
  defineSkillsResource,
  defineThemesResource,
  defineToolsResource,
  reduceSessionFrame,
  sessionEntryOf,
  type SessionsPort,
  type ExtensionsState,
  type ModelsState,
  type ModelResources,
  type PromptsState,
  type SessionsState,
  type SkillsState,
  type ThemesState,
  type ThinkingState,
} from './domains.ts';

/** 只推进流式投影的帧：其余帧重建消息与集合投影。 */
const STREAM_FRAMES = new Set([
  'message_update',
  'tool_execution_start',
  'tool_execution_end',
]);

export class AgentModule implements DomainModule {
  readonly id = 'agent';
  readonly dependencies = ['workspace', 'browser', 'plugin'] as const;

  private readonly sessionsByWorkspace = new Map<string, SessionsState>();
  private sessionResources: ReturnType<typeof defineSessionsResources> | null =
    null;
  private readonly agentKeys = new Map<SessionAgent, string>();
  private readonly registeredWorkspaces = new Set<string>();
  /**
   * 会话列表请求序列：后台刷新与命令刷新的每一次 listItems 共用，
   * 旧请求不得覆盖也拿不到比更新请求更旧的结果。
   */
  private readonly sessionLists = new SessionListCoordinator<SessionMeta[]>(
    () => [],
  );
  /** 已从磁盘恢复过附件允许清单的工作区。 */
  private readonly restoredAttachments = new Set<string>();
  private readonly models: ModelsState = createModelsState();
  private modelResources: ModelResources | null = null;
  private readonly skillsByWorkspace = new Map<string, SkillsState>();
  private get skills(): SkillsState {
    const id = callingWorkspace()?.id ?? this.currentWorkspaceId ?? '';
    let state = this.skillsByWorkspace.get(id);
    if (!state) {
      state = createSkillsState();
      this.skillsByWorkspace.set(id, state);
    }
    return state;
  }
  private cancelSkillPermissions(): void {
    const id = callingWorkspace()?.id ?? this.currentWorkspaceId;
    if (id) this.permissions.cancel(id);
  }
  /** Skill / Ask 运行指标：只存计数与耗时，对外走只读资源。 */
  private readonly askMetrics = new AskMetrics();
  private readonly skillMetrics = new SkillMetrics();
  /** Ask Card：待答卡与结算（一次一卡、fail-closed）。 */
  private readonly asks = new AskHost({
    onChange: (workspaceId) => this.sessionResources?.publish(workspaceId),
    onEvent: (input) => {
      this.askMetrics.record(input);
      this.publishMetrics();
    },
  });

  private publishMetrics(): void {
    this.registry?.domainOf('agent')?.resourceOf('runtimeMetrics')?.publish();
  }
  /** 命令授权卡：与 Ask Card 分开，只确认执行。 */
  private readonly permissions = new PermissionHost({
    onChange: (workspaceId) => this.sessionResources?.publish(workspaceId),
  });
  private readonly prompts: PromptsState = createPromptsState();
  private readonly themes: ThemesState = createThemesState();
  private readonly thinking: ThinkingState = createThinkingState();
  private readonly extensions: ExtensionsState = createExtensionsState();
  private registry: DomainRegistry | null = null;
  private off: (() => void) | null = null;
  private offDialogs: (() => void) | null = null;
  private offPlugins: (() => void) | null = null;
  private pluginReloadTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly handledDialogs = new Set<string>();
  private readonly agents: SessionAgents;
  private app: AgentApp | null = null;
  private readonly reports: TitanReports;
  private readonly onCrash = (
    _event: Electron.Event,
    _wc: WebContents,
    details: Electron.RenderProcessGoneDetails,
  ) => {
    if (details.reason === 'oom') this.reports.issue('renderer_oom');
    else if (details.reason === 'crashed' || details.reason === 'abnormal-exit')
      this.reports.issue('renderer_crash');
  };
  private readonly onException = (error: Error) =>
    this.reports.issue('main_exception', '', error);
  private readonly unresponsive = () => this.reports.issue('unresponsive');
  private readonly loadFailed = (
    _: Electron.Event,
    code: number,
    _desc: string,
    url: string,
    main: boolean,
  ) => {
    if (main && code !== -3 && /^(work|plugin):/.test(url))
      this.reports.issue('load_failed');
  };
  private readonly watchPage = (_: unknown, wc: WebContents) => {
    wc.on('unresponsive', this.unresponsive);
    wc.on('did-fail-load', this.loadFailed);
  };
  private currentWorkspaceId: string | null = null;
  private packages: PiPackageService | null = null;
  /** 分页读取同一会话时复用上次解析结果；文件变化后按时间戳与大小重建。 */
  private sessionTraceCache: {
    file: string;
    mtimeMs: number;
    size: number;
    trace: PluginTraceMessage[];
  } | null = null;

  constructor(
    private readonly tools: ToolSurface,
    private readonly storage: StorageLayout,
    private readonly vault: SecretVault,
    private readonly plugins?: PluginManager,
    /** 打开授权页（宿主接到内置标签页，OAuth 授权链路共用）。 */
    private readonly openUrl?: OpenAuthorizationPage,
    /** 命令授权存储：设置页的授权列表与撤销入口。 */
    private readonly commandGrants?: CommandGrantStore,
    /** 任务收尾提醒（系统通知 + 提示音），由组合根注入。 */
    private readonly notifyTask?: TaskNotifier,
  ) {
    this.reports = new TitanReports(
      storage.dataRoot,
      electronApp.getVersion(),
      () =>
        (this.registry?.snapshot({
          domain: 'plugin',
          resource: 'installed',
        }) as PluginViewState[]) ?? [],
    );
    this.agents = new SessionAgents((input) => this.bootstrapSession(input));
  }

  /** 插件引擎命令的开关：已激活插件技能所属的插件。 */
  activeSkillOwners(): string[] {
    const id = callingWorkspace()?.id ?? this.currentWorkspaceId;
    return id ? (this.app?.skillsFor(id).activeOwners() ?? []) : [];
  }

  /** 插件写凭证：校验 provider 存在 + 落主进程存储 + 刷新投影。 */
  async writeCredential(
    providerId: string,
    input: ProviderCredentialInput,
  ): Promise<void> {
    const app = this.app;
    if (!app) throw new Error('agent runtime 未启动');
    await app.applyCredential(providerId, input);
    this.refreshAppModels();
  }

  /** 插件清凭证：等价于退出登录。 */
  async clearCredential(providerId: string): Promise<void> {
    const app = this.app;
    if (!app) throw new Error('agent runtime 未启动');
    await app.logoutProvider(providerId);
    this.refreshAppModels();
  }

  /** 解析完整会话轨迹：只含文本与工具块，并缓存当前会话的解析结果。 */
  private readPluginSessionTrace(
    workspaceId: string,
    sessionId: string,
  ): PluginTraceMessage[] {
    const file = this.findSessionFile(workspaceId, sessionId);
    if (!file) return [];
    let mtimeMs = 0;
    let size = -1;
    try {
      const info = statSync(file);
      mtimeMs = info.mtimeMs;
      size = info.size;
    } catch {
      // 取不到文件状态时直接按文件内容解析。
    }
    const cached = this.sessionTraceCache;
    if (
      size >= 0 &&
      cached &&
      cached.file === file &&
      cached.mtimeMs === mtimeMs &&
      cached.size === size
    ) {
      return cached.trace;
    }
    const messages = readSessionMessages(file);
    const trace: PluginTraceMessage[] = [];
    for (const message of messages) {
      const blocks: PluginTraceMessage['blocks'] = [];
      for (const block of message.blocks) {
        if (block.type === 'text') {
          blocks.push({
            type: 'text',
            text: block.text.slice(0, MAX_TRACE_TEXT_CHARS),
          });
        } else if (block.type === 'tool') {
          blocks.push({
            type: 'tool',
            toolName: block.toolName,
            args: block.args,
            result: block.result,
            status:
              block.status === 'error' || block.status === 'interrupted'
                ? block.status
                : 'done',
          });
        }
      }
      if (blocks.length > 0) trace.push({ role: message.role, blocks });
    }
    if (size >= 0) {
      this.sessionTraceCache = { file, mtimeMs, size, trace };
    }
    return trace;
  }

  /** 插件读取会话轨迹：只返回近期消息，且只含文本与工具块。 */
  async readSessionTrace(
    workspaceId: string,
    sessionId: string,
    options?: PluginTraceReadOptions,
  ): Promise<PluginTraceMessage[]> {
    const trace = this.readPluginSessionTrace(workspaceId, sessionId);
    const requested = Number(options?.maxMessages);
    const limit = Number.isFinite(requested)
      ? Math.min(MAX_TRACE_SESSION_MESSAGES, Math.max(1, Math.floor(requested)))
      : MAX_TRACE_MESSAGES;
    return trace.slice(-limit);
  }

  /** 插件分页读取完整会话轨迹：从最早消息开始，按游标向后返回。 */
  async readSessionTracePage(
    workspaceId: string,
    sessionId: string,
    options?: PluginTracePageOptions,
  ): Promise<PluginTracePage> {
    const trace = this.readPluginSessionTrace(workspaceId, sessionId);
    const requested = Number(options?.maxMessages);
    const limit = Number.isFinite(requested)
      ? Math.min(MAX_TRACE_SESSION_MESSAGES, Math.max(1, Math.floor(requested)))
      : MAX_TRACE_PAGE_MESSAGES;
    const offset = decodeTraceCursor(options?.cursor);
    const messages = trace.slice(offset, offset + limit);
    const nextOffset = offset + messages.length;
    return {
      messages,
      totalMessages: trace.length,
      ...(nextOffset < trace.length
        ? { nextCursor: encodeTraceCursor(nextOffset) }
        : {}),
    };
  }

  /** 插件列出工作区可提炼的会话摘要（按最近更新倒序，无会话头 id 的跳过）。 */
  async listPluginSessions(
    workspaceId: string,
  ): Promise<PluginSessionSummary[]> {
    const meta = this.workspaceMeta(workspaceId);
    const app = this.app;
    if (!meta || !app) return [];
    const sessions = await app
      .listSessions(workspaceId, meta.path)
      .catch(() => []);
    const result: PluginSessionSummary[] = [];
    for (const session of sessions) {
      const sessionId = session.id?.trim() ?? '';
      if (!sessionId) continue;
      const title = (session.name || session.preview || '未命名会话')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);
      result.push({
        sessionId,
        title: title || '未命名会话',
        createdAt: session.createdAt,
        updatedAt: session.updatedAt ?? session.createdAt,
        messageCount: session.messageCount ?? 0,
      });
      if (result.length >= MAX_PLUGIN_SESSIONS) break;
    }
    return result;
  }

  /** 插件代调模型：交给 App 级运行时，凭证与模型选择不离开宿主。 */
  completeText(input: PluginModelCompleteInput): Promise<string> {
    const app = this.app;
    if (!app) return Promise.reject(new Error('agent runtime 未启动'));
    return app.completeText(input);
  }

  /**
   * 插件运行时技能目录变化：重载所有已打开工作区的会话技能并刷新目录。
   * 插件运行时技能目录属于插件级数据，可能被所有工作区共享。
   */
  async refreshSkillsForPlugin(
    _pluginId: string,
    workspaceId: string,
  ): Promise<void> {
    const registry = this.registry;
    if (!registry) throw new Error('agent runtime 未启动');
    if (!this.workspaceMeta(workspaceId)) {
      throw new CallFailure('not_found', `工作区不存在：${workspaceId}`);
    }
    const targetIds = new Set<string>([workspaceId]);
    for (const [id] of this.agents.entries()) targetIds.add(id);
    for (const id of targetIds) {
      if (!this.workspaceMeta(id)) continue;
      const agents = this.agents.ofWorkspace(id);
      await inWorkspace(
        registry,
        id,
        async () => {
          await Promise.all(agents.map((agent) => agent.reloadResources()));
          this.syncSkills();
        },
        true,
      );
    }
  }

  /** 按会话 id 找到会话文件（只看首行会话头，避免整文件解析）。 */
  private findSessionFile(
    workspaceId: string,
    sessionId: string,
  ): string | null {
    if (!sessionId || !/^[A-Za-z0-9._-]+$/.test(sessionId)) return null;
    const dir = this.storage.sessionsDir(workspaceId);
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return null;
    }
    for (const name of entries) {
      if (!name.endsWith('.jsonl')) continue;
      const file = join(dir, name);
      if (readSessionIdFromHeader(file) === sessionId) return file;
    }
    return null;
  }

  /**
   * Ask Card 闸门：提问授权只来自技能「提问建议」。
   * 缺 about / 技能未激活 / 缺节 → fail-closed；形状与上限不合规也拒。
   * 拒绝以 AskRejectedError 抛出，由 Ask 工具返回结构化 rejected（不建卡）。
   */
  private async openAsk(
    workspaceId: string,
    request: AskRequest,
    options: { signal?: AbortSignal; sessionKey?: string } = {},
  ): Promise<AskAnswer> {
    const rejected = (
      reason: 'invalid' | 'not-allowed',
      message: string,
      skillId?: string | null,
    ): AskRejectedError => {
      this.askMetrics.record({
        event: 'rejected',
        reason,
        ...(skillId ? { skillId } : {}),
      });
      this.publishMetrics();
      return new AskRejectedError(reason, message);
    };
    const problem = validateAskRequest(request);
    if (problem) throw rejected('invalid', problem);
    const skills = this.app?.skillsFor(workspaceId);
    const about = request.about;
    const domain = about?.domain;
    let skill: string | null = null;
    if (about?.skill) {
      skill = about.skill;
      if (!skills?.isVisible(skill)) {
        throw rejected(
          'not-allowed',
          `ask-not-allowed：技能 ${skill} 未激活或不存在`,
          skill,
        );
      }
    } else if (domain) {
      skill = skills?.skillOfDomain(domain) ?? null;
      if (!skill) {
        throw rejected(
          'not-allowed',
          `ask-not-allowed：插件 ${domain} 没有已激活的技能`,
        );
      }
    } else {
      throw rejected(
        'not-allowed',
        'ask-not-allowed：缺少 about.skill 或 about.domain',
      );
    }
    const guide = skill ? skills?.askGuideOf(skill) : null;
    if (!guide || guide.status !== 'ok') {
      throw rejected(
        'not-allowed',
        `ask-not-allowed：技能 ${skill} 缺少「提问建议」节`,
        skill,
      );
    }
    const turnId = options.sessionKey
      ? (this.agents.get(workspaceId, options.sessionKey)?.currentTurnId() ??
        undefined)
      : undefined;
    return this.asks.open(workspaceId, request, {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(turnId ? { turnId } : {}),
      scope: {
        ...(skill ? { skillId: skill } : {}),
        ...(domain ? { domain } : {}),
      },
    });
  }

  /** 授权卡：补齐插件名与当前激活技能，便于用户判断上下文。 */
  private openPermission(
    workspaceId: string,
    input: PermissionOpenInput,
  ): Promise<PermissionDecision> {
    if (
      input.request.webAction &&
      this.sessionResources?.stateOf(workspaceId).current !== input.sessionId
    )
      throw new CallFailure('denied', '会话已切换，已取消网页操作');
    const pluginId = input.request.command.pluginId;
    const plugin = this.plugins?.plugin(pluginId);
    const active = this.skills.active;
    const skills = this.skills.catalog
      .filter((skill) => skill.pluginId === pluginId && active.has(skill.name))
      .map((skill) => skill.name);
    return this.permissions.open(workspaceId, {
      ...input,
      request: {
        ...input.request,
        command: {
          ...input.request.command,
          ...(plugin?.label ? { pluginName: plugin.label } : {}),
        },
        ...(skills.length > 0 ? { skills } : {}),
      },
    });
  }

  /** 当前工作区的活动会话 agent（App 级视图 / 设置用）。 */
  private host(): SessionAgent | null {
    const workspaceId = callingWorkspace()?.id ?? this.currentWorkspaceId;
    if (!workspaceId) return null;
    const key = this.sessionResources?.stateOf(workspaceId).current ?? null;
    return key ? this.agents.get(workspaceId, key) : null;
  }

  private workspaceMeta(
    workspaceId: string,
  ): { id: string; path: string } | null {
    const snapshot = this.registry?.snapshot({
      domain: 'workspace',
      resource: 'registry',
    }) as { workspaces?: Array<{ id: string; path: string }> } | null;
    return (
      snapshot?.workspaces?.find((item) => item.id === workspaceId) ?? null
    );
  }

  private async ensureSessionAgent(
    workspaceId: string,
    input: { sessionFile?: string; draftKey?: string },
  ): Promise<SessionAgent> {
    const meta = this.workspaceMeta(workspaceId);
    if (!meta) {
      throw new CallFailure('not_found', `工作区不存在：${workspaceId}`);
    }
    return this.agents.ensure({
      workspaceId,
      path: meta.path,
      ...(input.sessionFile ? { sessionFile: input.sessionFile } : {}),
      ...(input.draftKey ? { draftKey: input.draftKey } : {}),
    });
  }

  private sessionPort(): SessionsPort {
    return {
      workspacePath: (workspaceId) =>
        this.workspaceMeta(workspaceId)?.path ?? null,
      listItems: (workspaceId) => this.listSessionItems(workspaceId),
      setTaskTags: (workspaceId, path, tags) => {
        const file = this.taskTagsFile(workspaceId);
        const current = readJson(file);
        if (tags.length) current[path] = tags;
        else if (Object.hasOwn(current, path)) delete current[path];
        else return;
        writeJson(file, current);
      },
      agentOf: (workspaceId, key) => this.agents.get(workspaceId, key),
      ensureAgent: (workspaceId, input) =>
        this.ensureSessionAgent(workspaceId, input),
      disposeAgent: (workspaceId, key) => this.agents.dispose(workspaceId, key),
      allowAttachment: (workspaceId, path) =>
        this.allowAttachment(workspaceId, path),
      exportSession: (path) => this.exportSession(path),
      readTrace: (workspaceId, path, name) =>
        buildSessionTrace(path, name, this.storage.tracesDir(workspaceId)),
      readTraceRevision: (workspaceId, path) =>
        traceRevision(path, this.storage.tracesDir(workspaceId)),
      activateSkills: (names) => this.activateSkills(names),
      notifyTask: (workspaceId, outcome, title, error) => {
        this.notifyTask?.({ workspaceId, outcome, title, error });
      },
    };
  }

  private async fetchSessionItems(workspaceId: string): Promise<SessionMeta[]> {
    const meta = this.workspaceMeta(workspaceId);
    const app = this.app;
    if (!meta || !app) return [];
    const sessions = await app
      .listSessions(workspaceId, meta.path)
      .catch(() => []);
    const taskTags = readJson(this.taskTagsFile(workspaceId));
    return sessions.map((session) => {
      const stored = taskTags[session.path];
      const tags = Array.isArray(stored)
        ? stored.filter((tag): tag is string => typeof tag === 'string')
        : [];
      return tags.length ? { ...session, tags } : session;
    });
  }

  /**
   * 发起并等待一次会话列表请求：跟踪期间出现的更新请求，直到返回时
   * 结果仍对应当前最新请求。
   */
  private listSessionItems(workspaceId: string): Promise<SessionMeta[]> {
    const request = this.sessionLists.request(workspaceId, () =>
      this.fetchSessionItems(workspaceId),
    );
    return this.sessionLists.wait(workspaceId, request);
  }

  private taskTagsFile(workspaceId: string): string {
    return join(this.storage.workspaceBase(workspaceId), 'task-tags.json');
  }

  /**
   * 首条消息随带的技能选择：走与 `agent/skills setActive` 相同的写入点，
   * 之后刷新快照，让助手页的勾选状态跟上。每条消息都会调一次，
   * 没变化就直接返回——不能为了同步每轮都重建技能资源。
   */
  private async activateSkills(names: readonly string[]): Promise<void> {
    const next = names.filter((name) => !this.skills.disabled.has(name));
    const current = this.skills.active;
    if (
      next.length === current.size &&
      next.every((name) => current.has(name))
    ) {
      return;
    }
    const started = Date.now();
    const nextSet = new Set(next);
    try {
      await applyActiveSkills(this.skills, next, {
        host: () => this.host(),
        onChanged: () => this.cancelSkillPermissions(),
      });
    } catch (error) {
      this.skillMetrics.record({ event: 'activation_failed' });
      this.publishMetrics();
      throw error;
    }
    const durationMs = Date.now() - started;
    for (const name of nextSet) {
      if (!current.has(name)) {
        this.skillMetrics.record({
          event: 'activated',
          skillId: name,
          durationMs,
        });
      }
    }
    for (const name of current) {
      if (!nextSet.has(name)) {
        this.skillMetrics.record({ event: 'deactivated', skillId: name });
      }
    }
    this.publishMetrics();
    this.registry?.domainOf('agent')?.resourceOf('skills')?.publish();
  }

  /** 附件的原路径落在这里：工作区外文件只有登记过才允许 agent 读取。 */
  private attachmentsFile(workspaceId: string): string {
    return join(this.storage.workspaceBase(workspaceId), 'attachments.json');
  }

  private allowAttachment(workspaceId: string, path: string): void {
    this.tools.allowRead(workspaceId, [path]);
    const file = this.attachmentsFile(workspaceId);
    const existing = readStringList(file);
    const next = [...existing.filter((item) => item !== path), path].slice(
      -MAX_ATTACHMENT_PATHS,
    );
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, 'utf-8');
    } catch (error) {
      console.warn('[agent] attachment allow-list write failed', error);
    }
  }

  /**
   * 导出原始会话文件：弹保存对话框，用户选定后原样拷贝 JSONL。
   * 不修改源会话文件；流式中的会话导出的也是此刻已落盘的内容。
   */
  private async exportSession(path: string): Promise<string | null> {
    if (!existsSync(path)) {
      throw new CallFailure('not_found', '会话文件不存在');
    }
    const name = exportFileName(
      (await readSessionMeta(path, { fresh: true })).name,
    );
    const defaultPath = join(
      electronApp.getPath('downloads'),
      `${name}-${exportStamp(new Date())}.jsonl`,
    );
    const result = await dialog.showSaveDialog({
      title: '导出会话',
      defaultPath,
      filters: [{ name: '会话文件', extensions: ['jsonl'] }],
    });
    if (result.canceled || !result.filePath) return null;
    const target = result.filePath.toLowerCase().endsWith('.jsonl')
      ? result.filePath
      : `${result.filePath}.jsonl`;
    try {
      copyFileSync(path, target);
    } catch (error) {
      throw new CallFailure(
        'failed',
        `导出失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return target;
  }

  /** 打开工作区时恢复允许清单：重载后旧会话里的附件仍然可读；并后台回收孤儿附件。 */
  private restoreAttachments(workspaceId: string, workspacePath: string): void {
    if (this.restoredAttachments.has(workspaceId)) return;
    this.restoredAttachments.add(workspaceId);
    this.tools.allowRead(
      workspaceId,
      readStringList(this.attachmentsFile(workspaceId)),
    );
    // 延迟到启动结束后再扫，失败只记日志，不阻塞工作区打开。
    const timer = setTimeout(() => {
      void sweepOrphanAttachments({
        attachmentsDir: join(workspacePath, ATTACHMENTS_DIR),
        sessionsDir: this.storage.sessionsDir(workspaceId),
      }).catch((error) =>
        console.warn('[agent] attachment sweep failed', error),
      );
    }, 3000);
    timer.unref?.();
  }

  attach(registry: DomainRegistry): void {
    this.registry = registry;
    this.reports.attach(registry);
    this.sessionResources = defineSessionsResources(
      registry,
      this.sessionsByWorkspace,
      this.sessionPort(),
      this.thinking,
      (workspaceId, key) => this.agents.get(workspaceId, key),
      {
        pending: (workspaceId) => this.asks.pendingOf(workspaceId),
        answer: (workspaceId, input) => this.asks.answer(workspaceId, input),
        cancel: (workspaceId) => this.asks.cancel(workspaceId),
        reset: (workspaceId) => this.asks.reset(workspaceId),
        endTurn: (workspaceId, turnId) =>
          this.asks.endTurn(workspaceId, turnId),
      },
      {
        pending: (workspaceId) => this.permissions.pendingOf(workspaceId),
        answer: (workspaceId, input) =>
          this.permissions.answer(workspaceId, input),
        cancel: (workspaceId) => this.permissions.cancel(workspaceId),
      },
    );
    // 命令授权的卡片状态由本模块持有：工具面只负责发起请求。
    this.tools.bindPermission({
      open: (workspaceId, input) => this.openPermission(workspaceId, input),
    });
    this.modelResources = defineModelsResources(registry, this.models, () =>
      this.host(),
    );
    defineSkillsResource(
      registry,
      () => this.skills,
      () => this.host(),
      () => this.cancelSkillPermissions(),
    );
    const metricsResource = registry.define('agent').resource('runtimeMetrics');
    metricsResource.snapshot(() => ({
      ask: this.askMetrics.snapshot(),
      skills: this.skillMetrics.snapshot(),
    }));
    metricsResource.command('reset', {
      summary: '重置 Skill / Ask 运行指标',
      args: {},
      agentExposed: false,
      run: () => {
        this.askMetrics.reset();
        this.skillMetrics.reset();
        metricsResource.publish();
        return {
          ask: this.askMetrics.snapshot(),
          skills: this.skillMetrics.snapshot(),
        };
      },
    });
    defineCommandGrantsResource(registry, this.commandGrants);
    defineToolsResource(registry, this.tools);
    definePromptsResource(registry, this.prompts, () => this.host());
    defineThemesResource(registry, this.themes, () => this.host());
    defineExtensionsResource(
      registry,
      this.extensions,
      () => this.host(),
      () => this.packages,
    );
  }

  async start(): Promise<void> {
    markStartupEvent('agent.start');
    const registry = this.registry;
    if (!registry) return;
    const resolveToolsBaseUrl = () => {
      const envBaseUrl = process.env['WS_WEB_TOOLS_BASE_URL']?.trim();
      return (
        envBaseUrl ||
        this.app?.modelStore
          .readView()
          .providers['simbalink']?.baseUrl?.trim() ||
        ''
      );
    };
    const webTools = new WebToolsBackend({
      resolveAccess: async () => {
        const envApiKey = process.env['WS_WEB_TOOLS_API_KEY']?.trim();
        const baseUrl = resolveToolsBaseUrl();
        if (!baseUrl) return null;
        if (envApiKey) return { baseUrl, apiKey: envApiKey };
        const app = this.app;
        if (!app) return null;
        const credential = await app.credentials.read('simbalink');
        if (!credential || credential.type !== 'api_key' || !credential.key) {
          return null;
        }
        return { baseUrl, apiKey: credential.key };
      },
      resolveHeaders: (): Record<string, string> => {
        if (!this.reports?.active) return {};
        const baseUrl = resolveToolsBaseUrl().replace(/\/+$/, '');
        if (baseUrl !== TITAN_GATEWAY && baseUrl !== TITAN_GATEWAY + '/v1') {
          return {};
        }
        return { 'X-Titan-Client': 'desktop' };
      },
    });
    const snapshot = registry.snapshot({
      domain: 'workspace',
      resource: 'registry',
    }) as { current?: { id?: string; path?: string } | null } | null;
    const current = snapshot?.current;
    process.on('uncaughtExceptionMonitor', this.onException);
    electronApp.on('render-process-gone', this.onCrash);
    electronApp.on('web-contents-created', this.watchPage);
    for (const wc of webContents.getAllWebContents()) this.watchPage(null, wc);
    this.app = await measureStartup('agent.app.create', () =>
      AgentApp.create({
        reports: this.reports,
        storage: this.storage,
        vault: this.vault,
        extensionFactories: ({
          workspaceId,
          sessionKey,
          sessionId,
          turnContext,
        }) => [
          createAgentToolsExtension(
            this.tools,
            workspaceId,
            (req, options) =>
              this.openAsk(workspaceId, req, {
                ...options,
                sessionKey: sessionKey(),
              }),
            sessionKey,
            sessionId,
            this.reports,
            (session, tool, tabId, label) => {
              const task = this.sessionsByWorkspace
                .get(workspaceId)
                ?.sessions.get(session)?.task;
              const step = task?.tools.findLast((t) => t.id === tool);
              if (!step) return;
              step.tabId = tabId;
              step.label = label;
              this.sessionResources?.publish(workspaceId, session);
            },
            webTools,
          ),
          createTurnContextExtension(turnContext),
        ],
        additionalSkillPaths: (workspaceId) =>
          this.plugins?.skillPaths(workspaceId) ?? [],
        skillOwner: (source, workspaceId) =>
          this.plugins?.skillOwner(source, workspaceId) ?? null,
        ...(this.openUrl ? { openUrl: this.openUrl } : {}),
      }),
    );
    this.app.onProviderStateChanged = () => this.refreshAppModels();
    this.app.onChanged = () => {
      this.refreshAppModels();
      for (const [, agents] of this.agents.entries()) {
        for (const agent of agents) {
          void agent.rebuildForModelChange().catch(() => undefined);
        }
      }
    };
    this.off = registry.onUpdate((update) => {
      if (
        update.domain !== 'workspace' ||
        update.resource !== 'registry' ||
        update.type !== 'snapshot'
      ) {
        return;
      }
      const current = (update.data as { current: WorkspaceMeta | null })
        .current;
      if (!current?.id || !current.path) {
        this.currentWorkspaceId = null;
        void this.syncSessionResources();
        return;
      }
      void inWorkspace(registry, current.id, () =>
        this.switchWorkspace(current.id),
      );
    });
    this.app.restoreModelConnections();
    if (current?.id && current.path) {
      const currentId = current.id;
      this.currentWorkspaceId = currentId;
      this.packages = new PiPackageService({
        settingsManager: () => this.currentSettingsManager(),
        cwd: () => this.currentWorkspacePath(),
        agentDir: () => this.storage.dataRoot,
        onChanged: () => this.reloadAfterPackages(),
      });
      this.refreshAppModels();
      measureStartupSync('agent.syncSkills', () => this.syncSkills());
      await measureStartup('agent.syncSessions', () =>
        this.syncSessionResources(),
      );
      await measureStartup('agent.ensureSession', () =>
        this.ensureCurrentSession(currentId),
      );
      // 面板可能比会话就绪得更早（订阅到「没有当前会话」的中间态）：建好后补推一次。
      this.sessionResources?.publish(currentId);
      // 会话创建时 pi 才装载技能；创建完成后再同步一次清单。
      measureStartupSync('agent.syncSkills', () => this.syncSkills());
    }
    this.offDialogs = registry.onUpdate((update) => {
      if (
        update.domain !== 'shell' ||
        update.type !== 'snapshot' ||
        !update.resource.endsWith('/dialogs')
      ) {
        return;
      }
      this.handleDialogUpdate(update.resource.slice(0, -'/dialogs'.length));
    });
    this.offPlugins = registry.onUpdate((update) => {
      if (
        update.domain !== 'plugin' ||
        update.resource !== 'installed' ||
        update.type !== 'snapshot'
      ) {
        return;
      }
      if (this.pluginReloadTimer) clearTimeout(this.pluginReloadTimer);
      this.pluginReloadTimer = setTimeout(() => {
        this.pluginReloadTimer = null;
        for (const [id, agents] of this.agents.entries()) {
          void inWorkspace(registry, id, () =>
            Promise.all(agents.map((agent) => agent.reloadResources()))
              .then(() => this.syncSkills())
              .catch((error) =>
                console.warn('[agent] skill reload failed', error),
              ),
          );
        }
      }, 150);
    });
    markStartupEvent('agent.start.end');
    // 既有 ready 边界：模块 start 完成即 Agent 就绪（后台会话列表不计入）。
    markStartupEvent('agent.ready');
  }

  private currentWorkspacePath(): string {
    const workspaceId = callingWorkspace()?.id ?? this.currentWorkspaceId;
    return workspaceId ? (this.workspaceMeta(workspaceId)?.path ?? '') : '';
  }

  private currentSettingsManager(): SettingsManager | null {
    const workspaceId = callingWorkspace()?.id ?? this.currentWorkspaceId;
    return workspaceId && this.app
      ? this.app.settingsManagerFor(workspaceId)
      : null;
  }

  private async bootstrapSession(
    input: SessionAgentInput,
  ): Promise<SessionAgent> {
    const app = this.app;
    if (!app) throw new Error('agent app 未初始化');
    const { workspaceId, path, sessionFile, draftKey } = input;
    const agent = await SessionAgent.bootstrap({
      app,
      storage: this.storage,
      workspacePath: path,
      workspaceId,
      resourceRoots: () => this.tools.resourceRoots(),
      ...(sessionFile ? { sessionFile } : {}),
      ...(draftKey ? { draftKey } : {}),
      sendEvent: (frame) => this.onSessionFrame(agent, frame),
      beforePrompt: (input) => this.collectTurnContext(input),
      afterTurn: (event) => this.notifyTurnEnd(event),
      ui: {
        onDialogRequest: (request) => {
          void this.dispatchShell(workspaceId, 'dialogs', 'open', {
            id: request.id,
            dialogType: request.dialogType,
            title: request.title,
            ...(request.message ? { message: request.message } : {}),
            ...(request.options ? { options: request.options } : {}),
            ...(request.placeholder
              ? { placeholder: request.placeholder }
              : {}),
            ...(request.prefill ? { prefill: request.prefill } : {}),
            ...(request.secret ? { secret: true } : {}),
            ...(request.modal === false ? { modal: false } : {}),
          });
        },
        onDialogResolved: (id) => {
          void this.dispatchShell(workspaceId, 'dialogs', 'dismiss', { id });
        },
        onNotify: (message, level, source) => {
          void this.dispatchShell(workspaceId, 'notices', 'notify', {
            message,
            level,
            source,
          });
        },
      },
    });
    this.agentKeys.set(agent, agent.sessionKey);
    return agent;
  }

  private onSessionFrame(agent: SessionAgent, frame: PiEventFrame): void {
    const registry = this.registry;
    const workspaceId = agent.workspaceId;
    const state = this.sessionsByWorkspace.get(workspaceId);
    if (!registry || !state) return;
    const previous = this.agentKeys.get(agent);
    const key = agent.sessionKey;
    if (previous && previous !== key) {
      this.agents.rekey(workspaceId, previous, key);
      this.sessionResources?.rekey(workspaceId, previous, key);
    }
    this.agentKeys.set(agent, key);
    // 会话一落盘就登记为标签：草稿期还没有文件，登记了也会被 prune。
    this.sessionResources?.absorb(workspaceId, key);
    const entry = sessionEntryOf(state, key);
    const changed = reduceSessionFrame(entry, frame, agent, () =>
      this.sessionResources?.publish(workspaceId, key),
    );
    if (!changed) return;
    const activeKey = state.current === key ? key : undefined;
    // token 级帧只推 stream：整段历史与集合投影只在边界上重建。
    const ev = frame.event;
    const step =
      ev.type === 'tool_execution_start' || ev.type === 'tool_execution_end'
        ? entry.task?.tools.findLast((tool) => tool.id === ev.toolCallId)
        : undefined;
    if (
      step &&
      ev.type === 'tool_execution_start' &&
      !['browser_tabs', 'browser_open'].includes(step.name)
    ) {
      step.tabId ??= this.tools.activeWebTab(workspaceId) ?? undefined;
    }
    if (STREAM_FRAMES.has(ev.type) && !step) {
      this.sessionResources?.publishStream(workspaceId, activeKey);
    } else {
      this.sessionResources?.publish(workspaceId, activeKey);
    }
  }

  private async switchWorkspace(workspaceId: string): Promise<void> {
    this.currentWorkspaceId = workspaceId;
    this.refreshAppModels();
    this.syncSkills();
    await this.syncSessionResources();
    await this.ensureCurrentSession(workspaceId);
    this.syncSkills();
  }

  private readonly startingSessions = new Map<string, Promise<void>>();
  private ensureCurrentSession(workspaceId: string): Promise<void> {
    let pending = this.startingSessions.get(workspaceId);
    if (!pending) {
      pending = this.createCurrentSession(workspaceId).finally(() =>
        this.startingSessions.delete(workspaceId),
      );
      this.startingSessions.set(workspaceId, pending);
    }
    return pending;
  }
  /** 当前工作区还没有活动会话时，建一个草稿会话供助手使用。 */
  private async createCurrentSession(workspaceId: string): Promise<void> {
    const state = this.sessionResources?.stateOf(workspaceId);
    const registry = this.registry;
    if (!state || !registry || state.current) return;
    await registry.dispatchCommand(
      { domain: 'agent', resource: `${workspaceId}/sessions` },
      'new',
      {},
      {
        origin: { type: 'service', id: 'agent' },
        changed: (ref, type) => registry.changed(ref, type),
        log: createLog('agent'),
      },
    );
  }

  /** 每个已登记工作区一份 `<wsId>/sessions`；会话按需创建。 */
  private async syncSessionResources(): Promise<void> {
    const registry = this.registry;
    const resources = this.sessionResources;
    if (!registry || !resources) return;
    const state = registry.snapshot({
      domain: 'workspace',
      resource: 'registry',
    }) as {
      current?: { id?: string } | null;
      workspaces?: Array<{ id: string; path: string }>;
    } | null;
    const workspaces = state?.workspaces ?? [];
    const known = new Set(workspaces.map((item) => item.id));
    for (const workspaceId of Array.from(this.registeredWorkspaces)) {
      if (known.has(workspaceId)) continue;
      this.registeredWorkspaces.delete(workspaceId);
      this.sessionLists.forget(workspaceId);
      this.permissions.cancel(workspaceId);
      this.asks.disposeWorkspace(workspaceId);
      this.skillsByWorkspace.delete(workspaceId);
      this.restoredAttachments.delete(workspaceId);
      this.tools.forgetWorkspace(workspaceId);
      this.app?.forgetSkills(workspaceId);
      void this.agents.disposeWorkspace(workspaceId);
      resources.remove(workspaceId);
    }
    for (const meta of workspaces) {
      this.registeredWorkspaces.add(meta.id);
      this.restoreAttachments(meta.id, meta.path);
      resources.ensure(meta.id);
    }
    // 新窗口会立即订阅任务列表：资源注册同步完成，磁盘列表在后台读取，
    // 就绪后由 refreshWorkspaceSessions 发布，不阻塞模块启动。
    for (const meta of workspaces) {
      resources.stateOf(meta.id);
      this.refreshWorkspaceSessions(meta.id);
    }
    if (state?.current?.id) resources.publish(state.current.id);
    markStartupEvent('agent.syncSessions.end');
  }

  /**
   * 后台计算会话列表（共享 listSessions 的 in-flight 与缓存）。
   *
   * 代际守卫：同一工作区连续触发（启动 / 切换 / 重新登记）时，
   * 只有最新一轮结果能写回快照，旧结果不覆盖新结果。
   */
  private refreshWorkspaceSessions(workspaceId: string): void {
    const resources = this.sessionResources;
    if (!resources) return;
    const request = this.sessionLists.request(workspaceId, () =>
      this.fetchSessionItems(workspaceId),
    );
    markStartupEvent('session.listItems.start', { workspaceId });
    void measureStartup(
      'session.listItems',
      () => this.sessionLists.wait(workspaceId, request),
      { workspaceId },
    )
      .then((items) => {
        const latest = this.sessionLists.latestToken(workspaceId);
        if (latest !== request.token) {
          // 期间已有更新一轮请求（新建 / 删除 / 重命名 / 切换等）：
          // 由更新一轮负责写回，旧结果直接丢弃。
          markStartupEvent('sessions.initial-load.completed', {
            workspaceId,
            applied: false,
          });
          return;
        }
        if (!this.registeredWorkspaces.has(workspaceId)) return;
        const currentResources = this.sessionResources;
        if (!currentResources) return;
        const state = currentResources.stateOf(workspaceId);
        state.items = items;
        currentResources.publish(workspaceId);
        markStartupEvent('sessions.initial-load.completed', {
          workspaceId,
          count: items.length,
        });
        markStartupEvent('sessions.resources.published', {
          workspaceId,
          count: items.length,
        });
        markStartupEvent('session.listItems.published', {
          workspaceId,
          count: items.length,
        });
      })
      .catch(() => undefined);
  }

  private refreshAppModels(): void {
    const app = this.app;
    if (!app) return;
    const view = app.getModelsView() as {
      providers: ModelsState['providers'];
      catalog: ModelsState['models'];
      config: ModelsState['config'];
    };
    this.models.providers = view.providers;
    this.models.models = view.catalog;
    this.models.available = app.models();
    this.models.config = view.config;
    this.modelResources?.sync();
  }

  private async reloadAfterPackages(): Promise<void> {
    const host = this.host();
    const registry = this.registry;
    if (!host || !registry) return;
    await host.reloadResources();
    const loaded = host.getLoadedResources();
    this.extensions.list = loaded.extensions.map((extension) => ({
      id: extension.path,
      source: extension.path,
    }));
    this.extensions.errors = loaded.errors.map((error) => error.message);
    this.extensions.configured = this.packages?.listConfigured() ?? [];
    registry.define('agent').resource('extensions').publish();
    this.syncSkills();
  }

  private syncSkills(): void {
    const app = this.app;
    if (!app) return;
    const id = callingWorkspace()?.id ?? this.currentWorkspaceId;
    if (!id) return;
    const started = Date.now();
    const manager = app.skillsFor(id);
    // 禁用集以 SkillsState 为准：新建 / 重建的 SkillsManager 也要立刻对齐。
    manager.setDisabled([...this.skills.disabled]);
    this.skills.catalog = manager.getSkillInfos().map((skill) => ({
      name: skill.name,
      description: skill.description,
      ...(skill.pluginId ? { pluginId: skill.pluginId } : {}),
      ...(skill.path ? { path: skill.path } : {}),
      ...(skill.version ? { version: skill.version } : {}),
      ...(skill.tags.length > 0 ? { tags: skill.tags } : {}),
      ...(skill.capabilities.length > 0
        ? { capabilities: skill.capabilities }
        : {}),
      askGuide: skill.askGuide,
    }));
    this.tools.allowRead(
      id,
      this.skills.catalog.flatMap((skill) => (skill.path ? [skill.path] : [])),
    );
    // 技能目录整目录只读放开：references / examples 可按需 read（越界仍拒）。
    this.tools.setReadDirs(
      id,
      this.skills.catalog.flatMap((skill) =>
        skill.path ? [dirname(skill.path)] : [],
      ),
    );
    this.skills.sources = this.plugins?.skillSources(id) ?? [];
    this.skillMetrics.record({
      event: 'resource_loaded',
      durationMs: Date.now() - started,
    });
    const failed = manager
      .getDiagnostics()
      .filter((row) => row.type === 'error').length;
    if (failed > 0) {
      for (let index = 0; index < failed; index += 1) {
        this.skillMetrics.record({
          event: 'resource_load_failed',
          failureCode: 'diagnostics',
        });
      }
    }
    this.skillMetrics.recordPromptContextChars(
      renderSkillPromptContexts(manager.promptContexts()).length,
    );
    this.applyDefaultSkills();
    this.registry?.define('agent').resource('skills').publish();
  }

  /** 回合开始前：把插件返回的上下文拼成一条请求级系统消息。 */
  private async collectTurnContext(
    input: BeforePromptInput,
  ): Promise<string | null> {
    const groups = (await this.plugins?.beforeTurn(input)) ?? [];
    if (groups.length === 0) return null;
    const preamble =
      '以下是宿主在请求前检索并注入的插件上下文（仅本轮有效；与当前任务无关时忽略）：';
    let total = preamble.length;
    const sections: string[] = [];
    for (const group of groups) {
      const blocks: string[] = [];
      for (const context of group.contexts) {
        const heading = `### ${context.title}${context.source ? `（来源：${context.source}）` : ''}`;
        const text = `${heading}\n${context.content}`;
        if (total + text.length > MAX_TURN_CONTEXT_CHARS) break;
        total += text.length;
        blocks.push(text);
      }
      if (blocks.length === 0) continue;
      sections.push(
        `<plugin_context plugin="${escapeAttribute(group.pluginId)}" label="${escapeAttribute(group.pluginName)}">\n${blocks.join('\n\n')}\n</plugin_context>`,
      );
    }
    if (sections.length === 0) return null;
    return [preamble, ...sections].join('\n\n');
  }

  /** 回合结束：只通知插件，不阻塞会话收尾。 */
  private notifyTurnEnd(event: TurnEndInput): void {
    try {
      this.plugins?.afterTurn(event);
    } catch (error) {
      console.warn('[agent] afterTurn notify failed', error);
    }
  }

  /**
   * 技能默认全开：用户还没亲手选过时，把目录里的插件技能全部选中。
   *
   * 系统提示里每个技能只占名字与一句描述（正文按需 read），全开的上下文
   * 成本很小；真正的门是命令闸门，全开等于“都能用”，不会再出现“附了表格
   * 却读不了”这种要先去菜单里勾一下的死局。用户取消勾选（`picked`）之后
   * 默认值不再覆盖他的选择。
   */
  private applyDefaultSkills(): void {
    if (this.skills.picked) return;
    const names = this.skills.catalog
      .filter(
        (skill) => skill.pluginId && !this.skills.disabled.has(skill.name),
      )
      .map((skill) => skill.name);
    if (names.length === 0) return;
    const current = this.skills.active;
    if (names.length === current.size && names.every((n) => current.has(n))) {
      return;
    }
    this.skills.active = new Set(names);
    const runtime = this.host();
    runtime?.skillsRef().setActive(names);
    // 会话刚建好：把新选中集的技能目录重新装进 pi，首轮 system prompt 就带上。
    void runtime?.reloadResources();
  }

  private async dispatchShell(
    workspaceId: string,
    resource: 'dialogs' | 'notices',
    action: string,
    input: Record<string, unknown>,
  ): Promise<void> {
    const registry = this.registry;
    if (!registry || !workspaceId) return;
    const result = await registry.dispatchCommand(
      { domain: 'shell', resource: `${workspaceId}/${resource}` },
      action,
      input,
      {
        origin: { type: 'service', id: 'agent' },
        changed: (ref, type) => registry.changed(ref, type),
        log: createLog('agent'),
      },
    );
    if (!result.ok) {
      console.warn(`[agent] shell/${resource}/${action} failed`, result.error);
    }
  }

  private handleDialogUpdate(workspaceId: string): void {
    const registry = this.registry;
    if (!registry || !workspaceId) return;
    const key = this.sessionResources?.stateOf(workspaceId).current ?? null;
    const host = key ? this.agents.get(workspaceId, key) : null;
    if (!host) return;
    const dialogs = registry.snapshot({
      domain: 'shell',
      resource: `${workspaceId}/dialogs`,
    }) as DialogView[] | null;
    for (const dialog of dialogs ?? []) {
      if (
        dialog.status === 'open' ||
        this.handledDialogs.has(`${workspaceId}:${dialog.id}`)
      ) {
        continue;
      }
      this.handledDialogs.add(`${workspaceId}:${dialog.id}`);
      const response = dialog.response;
      const value =
        typeof response?.value === 'string' ? { value: response.value } : {};
      const confirmed =
        typeof response?.value === 'boolean'
          ? { confirmed: response.value }
          : response?.confirmed === undefined
            ? {}
            : { confirmed: response.confirmed };
      host.handleDialogResponse({
        id: dialog.id,
        ...value,
        ...confirmed,
        ...(dialog.status === 'cancelled' ? { cancelled: true } : {}),
      });
    }
  }

  stop(): void {
    process.off('uncaughtExceptionMonitor', this.onException);
    electronApp.off('render-process-gone', this.onCrash);
    electronApp.off('web-contents-created', this.watchPage);
    for (const wc of webContents.getAllWebContents()) {
      wc.off('unresponsive', this.unresponsive);
      wc.off('did-fail-load', this.loadFailed);
    }
    this.reports.stop();
    this.off?.();
    this.off = null;
    this.offPlugins?.();
    this.offPlugins = null;
    if (this.pluginReloadTimer) {
      clearTimeout(this.pluginReloadTimer);
      this.pluginReloadTimer = null;
    }
    this.offDialogs?.();
    this.offDialogs = null;
    this.handledDialogs.clear();
    for (const workspaceId of Array.from(this.sessionsByWorkspace.keys())) {
      this.sessionResources?.remove(workspaceId);
    }
    this.sessionResources = null;
    this.sessionsByWorkspace.clear();
    this.sessionLists.clear();
    clearSessionListCaches();
    this.models.providers = [];
    this.models.models = [];
    this.models.available = [];
    this.models.config = { providers: {} };
    this.modelResources = null;
    this.skillsByWorkspace.clear();
    this.asks.disposeAll();
    this.permissions.cancelAll();
    this.tools.bindPermission(null);
    this.prompts.prompts = [];
    this.themes.themes = [];
    this.thinking.level = null;
    this.thinking.levels = [];
    this.extensions.list = [];
    this.extensions.errors = [];
    this.restoredAttachments.clear();
    void this.agents.disposeAll();
    this.currentWorkspaceId = null;
    this.app = null;
    this.registry = null;
  }
}

/** 附件允许清单有界：只留最近附加的原路径。 */
const MAX_ATTACHMENT_PATHS = 200;

/** 插件上下文注入上限：超出截断，避免占用过多上下文。 */
const MAX_TURN_CONTEXT_CHARS = 12_000;
/** 会话轨迹读取上限：只取最近消息，单块文本有上限。 */
const MAX_TRACE_MESSAGES = 120;
/** 单次轨迹读取 / 分页的最大消息条数。 */
const MAX_TRACE_SESSION_MESSAGES = 600;
/** 完整轨迹分页读取的默认每页条数。 */
const MAX_TRACE_PAGE_MESSAGES = 200;
const MAX_TRACE_TEXT_CHARS = 16_000;
/** 轨迹分页游标前缀：游标内容为下一页在完整轨迹中的下标。 */
const TRACE_CURSOR_PREFIX = 'v1:';

function encodeTraceCursor(offset: number): string {
  return Buffer.from(`${TRACE_CURSOR_PREFIX}${offset}`, 'utf8').toString(
    'base64url',
  );
}

function decodeTraceCursor(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return 0;
  if (typeof raw !== 'string') {
    throw new CallFailure('invalid', '非法的会话轨迹游标');
  }
  try {
    const decoded = Buffer.from(raw, 'base64url').toString('utf8');
    if (!decoded.startsWith(TRACE_CURSOR_PREFIX)) {
      throw new Error('bad prefix');
    }
    const offset = Number(decoded.slice(TRACE_CURSOR_PREFIX.length));
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('bad offset');
    }
    return offset;
  } catch {
    throw new CallFailure('invalid', '非法的会话轨迹游标');
  }
}
/** 插件会话列表最多返回的条数。 */
const MAX_PLUGIN_SESSIONS = 100;

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** 读会话文件首行（会话头）里的 id。 */
function readSessionIdFromHeader(file: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(64 * 1024);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    const line = buffer.toString('utf8', 0, bytes).split('\n', 1)[0] ?? '';
    const parsed = JSON.parse(line) as { type?: unknown; id?: unknown };
    return parsed.type === 'session' && typeof parsed.id === 'string'
      ? parsed.id
      : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** 导出默认文件名：去掉路径分隔符、保留字与控制字符，并限长。 */
function exportFileName(name: string): string {
  const cleaned = [...name]
    .filter((ch) => ch.charCodeAt(0) >= 0x20)
    .join('')
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 60)
    .trim();
  return cleaned || '会话';
}

/** 导出默认文件名时间戳：本地时间 YYYYMMDD-HHmm。 */
function exportStamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

function readStringList(file: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}
