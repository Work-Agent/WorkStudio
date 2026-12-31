/**
 * AgentHost：pi runtime 的宿主封装。
 *
 * 只负责装配、会话换代与快照；工具/资源层通过后续注入扩展，
 * 不在这个类里引用工作区服务或插件宿主。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  SessionManager,
  SettingsManager,
  createAgentSessionRuntime,
  stripFrontmatter,
  type AgentSession as PiAgentSession,
  type AgentSessionRuntime,
  type CreateAgentSessionRuntimeFactory,
} from '@earendil-works/pi-coding-agent';
import type { ImageContent } from '@earendil-works/pi-ai';
import { splitAssistantReply } from '../../../../shared/assistant-reply.ts';
import type { StorageLayout } from '../../../platform/paths.ts';
import type {
  AgentSnapshot,
  AppInternalEvent,
  ContextUsageView,
  ImageAttachment,
  LoadedResourcesView,
  ModelCatalogItem,
  ModelOption,
  ParsedMessage,
  PiEventFrame,
  ProviderCredentialInput,
  ProviderInfoView,
  SessionMeta,
  ThinkingLevel,
} from '../../../../shared/types.ts';
import { failureCode } from '../reports.ts';
import { EventBridge } from './event-bridge.ts';
import { createHttpTraceExtension } from './http-trace.ts';
import { SettingsService } from './config-service.ts';
import { loadedResources } from './resources-view.ts';
import { listSessions } from './session-list.ts';
import { AppSpaceSettingsStorage } from './settings-storage.ts';
import { readSessionMessages, deleteSessionFile } from './session-index.ts';
import { AgentSession as WorkAgentSession } from './session.ts';
import type { ResourceRoot } from '../../../transport/resource.ts';
import { DialogHost, makeUiContext } from './ui-context.ts';
import type { AgentApp } from './agent-app.ts';

export interface SessionAgentOptions {
  /** App 级共享服务（模型、凭证、设置、技能、扩展工厂）。 */
  app: AgentApp;
  storage: StorageLayout;
  /** 工作区目录（pi 的 cwd）。 */
  workspacePath: string;
  /** 注册表里的工作区 id；缺省按 path 派生（仅兼容旧调用）。 */
  workspaceId?: string;
  /** 打开的会话文件；缺省新建会话。 */
  sessionFile?: string;
  /** 草稿会话的稳定标识（还没有会话文件时用作地址键）。 */
  draftKey?: string;
  sendEvent?: (frame: PiEventFrame) => void;
  onTurnFinished?: () => void;
  onSessionCreated?: (path: string) => void;
  /** 回合开始前收集请求级系统上下文；异常或超时由调用方兜底。 */
  beforePrompt?: (input: BeforePromptInput) => Promise<string | null>;
  /** 回合结束后通知（不阻塞收尾）。 */
  afterTurn?: (event: TurnEndInput) => void;
  /** 会话创建时生成资源地图用的资源根。 */
  resourceRoots?: () => readonly ResourceRoot[];
  ui?: {
    onDialogRequest: (
      request: import('../../../../shared/types.ts').UiDialogRequest,
    ) => void;
    onDialogResolved: (id: string, reason: string) => void;
    onNotify: (
      message: string,
      level: 'info' | 'warning' | 'error',
      source: string,
    ) => void;
  };
}

export interface BeforePromptInput {
  workspaceId: string;
  sessionId: string;
  persisted: boolean;
  prompt: string;
  isNewSession: boolean;
}

export interface TurnEndInput extends BeforePromptInput {
  reason: 'completed' | 'failed' | 'cancelled';
}

export class SessionAgent {
  readonly bridge: EventBridge;
  private runtime!: AgentSessionRuntime;
  private workspacePath: string;
  private settingsStorage!: AppSpaceSettingsStorage;
  private readonly app: AgentApp;
  private runAccount?: string;
  private aborted = false;
  private pendingReason = 'replace';
  private dialogHost: DialogHost | null = null;
  private editorText = '';
  /**
   * 上下文占用缓存：算一次要遍历会话投影，而快照是逐帧取的。
   * 只在产生新 usage / 压缩 / 切会话 / 换模型时失效，其余时候直接复用。
   */
  private contextUsageCache: { view: ContextUsageView | null } | null = null;
  private contextUsageOff: (() => void) | null = null;
  /**
   * 回合进行中被推迟的技能资源重载（模型在 bash 里刚激活了技能）。
   * pi 的会话不能中途重载：不补这一次，新激活的技能文档就永远进不了
   * 后续轮次的 system prompt。
   */
  private pendingReload = false;
  /**
   * 当前运行时交给 pi 的技能目录数组。
   *
   * pi 的 ResourceLoader 在构造时只保存这个数组的引用，reload() 不会重新
   * 询问宿主；插件更新新增 skills/ 目录后，必须把最新路径原地写回同一个
   * 数组，reload() 才能看到新技能。
   */
  private skillPaths: string[] = [];
  /**
   * 本轮请求级系统上下文：回合开始前写入，provider 请求发生时读取，
   * 回合结束后清空；不进会话记录。
   */
  private currentTurnContext: string | null = null;

  private constructor(private readonly options: SessionAgentOptions) {
    this.workspacePath = options.workspacePath;
    this.app = options.app;
    this.bridge = new EventBridge((frame) => options.sendEvent?.(frame));
  }

  static async bootstrap(options: SessionAgentOptions): Promise<SessionAgent> {
    process.env['PI_SKIP_VERSION_CHECK'] = '1';
    mkdirSync(options.storage.dataRoot, { recursive: true });
    const host = new SessionAgent(options);
    const workspaceId =
      options.workspaceId ?? workspaceIdOf(options.workspacePath);
    host.settingsStorage = new AppSpaceSettingsStorage(
      join(options.storage.dataRoot, 'settings.json'),
      join(options.storage.workspaceBase(workspaceId), 'settings.json'),
    );
    // 打包后的主进程加载不了 pi 的图片缩放 Worker（photon 兜底同样失效），
    // 开着自动缩放会把所有图片替换成占位文本。图片改由渲染进程压缩后进入，
    // 这里统一关闭 pi 侧缩放，保证原图原样到达模型。
    new SettingsService(host.settingsStorage).setGlobal(
      'images.autoResize',
      false,
    );
    const sessionsDir = options.storage.sessionsDir(workspaceId);
    const sessionManager =
      options.sessionFile && existsSync(options.sessionFile)
        ? SessionManager.open(
            options.sessionFile,
            sessionsDir,
            options.workspacePath,
          )
        : SessionManager.create(options.workspacePath, sessionsDir);
    host.runtime = await createAgentSessionRuntime(host.createFactory(), {
      cwd: options.workspacePath,
      agentDir: options.app.agentDir,
      sessionManager,
    });
    host.installRebindHooks();
    host.bridge.attach(host.runtime.session);
    host.watchContextUsage(host.runtime.session);
    await host.bindCurrentSessionExtensions();
    host.adoptAvailableModel();
    return host;
  }

  get session(): PiAgentSession {
    return this.runtime.session;
  }

  get services() {
    return this.runtime.services;
  }

  get modelRuntime() {
    return this.app.modelRuntime;
  }

  get settingsManager(): SettingsManager {
    return this.runtime.services.settingsManager;
  }

  getWorkspacePath(): string {
    return this.workspacePath;
  }

  get workspaceId(): string {
    return this.options.workspaceId ?? workspaceIdOf(this.workspacePath);
  }

  /** 会话地址键：URL 编码的会话文件路径，或草稿 id。 */
  get sessionKey(): string {
    const file = this.session.sessionFile;
    if (file) return encodeURIComponent(file);
    return this.options.draftKey ?? `draft-${this.session.sessionId}`;
  }

  skillsRef() {
    return this.app.skillsFor(this.workspaceId);
  }

  resolveSessionsDir(): string {
    const configured = this.settingsManager.getSessionDir?.();
    if (configured) {
      return isAbsolute(configured)
        ? configured
        : join(this.workspacePath, configured);
    }
    return this.app.storage.sessionsDir(this.workspaceId);
  }

  get settingsService(): SettingsService {
    return this.app.settingsServiceFor(this.workspaceId);
  }

  getSnapshot(): AgentSnapshot {
    const s = this.session;
    const model = s.model as
      | { provider: string; id: string; name?: string }
      | undefined;
    const configured =
      model != null && model.provider !== 'unknown' && model.id !== 'unknown';
    const contextUsage = this.contextUsage();
    return {
      configured,
      ...(configured
        ? {
            provider: model.provider,
            modelId: model.id,
            modelName: model.name ?? model.id,
          }
        : {}),
      thinkingLevel: (s.thinkingLevel as ThinkingLevel | undefined) ?? null,
      isStreaming: s.isStreaming,
      isCompacting: s.isCompacting,
      steeringMode: s.steeringMode,
      followUpMode: s.followUpMode,
      sessionFile: s.sessionFile ?? null,
      sessionId: s.sessionId ?? null,
      sessionName: s.sessionName ?? null,
      messageCount: s.messages.length,
      pendingMessageCount: s.pendingMessageCount,
      cwd: this.workspacePath,
      workspacePath: this.workspacePath,
      ...(contextUsage ? { contextUsage } : {}),
    };
  }

  /**
   * 跟随会话的事件失效缓存：新 usage（message_end / turn_end）与压缩会改变
   * 上下文占用，切会话 / 换模型则需要重算窗口，所以也走这里。
   */
  private watchContextUsage(session: PiAgentSession): void {
    this.contextUsageOff?.();
    this.contextUsageCache = null;
    const toolNames = new Map<string, string>();
    this.contextUsageOff = session.subscribe((event) => {
      switch (event.type) {
        case 'tool_execution_start':
          if (event.toolCallId && event.toolName) {
            if (toolNames.size >= 64) toolNames.clear();
            toolNames.set(event.toolCallId, event.toolName);
          }
          break;
        case 'tool_execution_end': {
          const tool = toolNames.get(event.toolCallId);
          toolNames.delete(event.toolCallId);
          if (
            this.runAccount &&
            this.app.reports?.account === this.runAccount
          ) {
            this.app.reports.count('tools');
            if (event.isError) {
              this.app.reports.count('toolFailures');
              this.app.reports.issue(
                'tool_failed',
                '',
                undefined,
                tool ? { command: tool } : undefined,
              );
            }
          }
          break;
        }
        case 'message_end':
        case 'turn_end':
        case 'compaction_end':
          this.contextUsageCache = null;
          break;
        case 'agent_settled':
          this.aborted = event.aborted;
          this.contextUsageCache = null;
          // 出事件分发再重载：reload 会重绑会话，不能在回调里改运行时。
          if (this.pendingReload) {
            setTimeout(() => void this.reloadResources(), 0);
          }
          break;
        default:
          break;
      }
    });
  }

  private contextUsage(): ContextUsageView | null {
    if (!this.contextUsageCache) {
      const usage = this.session.getContextUsage();
      this.contextUsageCache = {
        view: usage
          ? {
              tokens: usage.tokens,
              contextWindow: usage.contextWindow,
              percent: usage.percent,
            }
          : null,
      };
    }
    return this.contextUsageCache.view;
  }

  /** 校验并转换渲染层提交的图片附件（跨进程边界只信任形状完整的项）。 */
  private toImages(
    images: ImageAttachment[] | undefined,
  ): ImageContent[] | undefined {
    if (!images || images.length === 0) return undefined;
    const valid = images.filter(
      (image) =>
        typeof image?.data === 'string' &&
        image.data.length > 0 &&
        typeof image.mimeType === 'string' &&
        image.mimeType.startsWith('image/'),
    );
    if (valid.length === 0) return undefined;
    return valid.map((image) => ({
      type: 'image' as const,
      data: image.data,
      mimeType: image.mimeType,
    }));
  }

  async prompt(params: {
    text: string;
    newSession?: boolean;
    images?: ImageAttachment[];
  }): Promise<void> {
    const isEmpty = this.session.messages.length === 0;
    if (params.newSession && !isEmpty) {
      this.pendingReason = 'new';
      await this.runtime.newSession();
    }
    const session = this.session;
    const sessionId = session.sessionId;
    const isNewSession = isEmpty || Boolean(params.newSession);
    const rawPrompt = params.text;
    const titleEntry = () =>
      session.sessionManager
        .getEntries()
        .findLast((entry) => entry.type === 'session_info');
    let temporaryTitleId: string | undefined;
    if (params.newSession || isEmpty) {
      if (!titleEntry()) {
        session.setSessionName('新任务');
        temporaryTitleId = titleEntry()?.id;
      }
      if (session.sessionFile)
        this.options.onSessionCreated?.(session.sessionFile);
    }
    const images = this.toImages(params.images);
    const provider = this.session.model?.provider;
    const generation = provider
      ? this.app.providerCredentialGeneration(provider)
      : 0;
    const reports = this.app.reports;
    const account = (this.runAccount = reports?.account);
    const start = Date.now();
    this.aborted = false;
    let failed = false;
    if (account) {
      reports?.count('messages');
      if (params.newSession || isEmpty) reports?.count('tasks');
    }
    // 回合开始前：插件检索并注入本轮系统上下文；失败不阻塞本轮对话。
    this.currentTurnContext = null;
    if (this.options.beforePrompt) {
      try {
        const injected = await this.options.beforePrompt({
          workspaceId: this.workspaceId,
          sessionId,
          persisted: Boolean(session.sessionFile),
          prompt: rawPrompt,
          isNewSession,
        });
        this.currentTurnContext =
          typeof injected === 'string' && injected.trim() ? injected : null;
      } catch (error) {
        console.warn('[agent] beforePrompt failed', error);
      }
    }
    try {
      await session.prompt(
        this.expandSkillCommand(params.text),
        images ? { images } : undefined,
      );
      const error = session.agent.state.errorMessage;
      if (error) throw new Error(error);
      // 只替换这轮写入的临时标题。手动命名会新增条目，即使名称碰巧相同也会优先。
      if (
        temporaryTitleId &&
        this.session === session &&
        session.sessionId === sessionId &&
        titleEntry()?.id === temporaryTitleId
      ) {
        const reply = session.messages.find(
          (message) =>
            message.role === 'assistant' && message.stopReason === 'stop',
        );
        const finalText =
          reply?.role === 'assistant'
            ? reply.content.findLast((block) => block.type === 'text')
            : undefined;
        const title = finalText && splitAssistantReply(finalText.text).title;
        if (title) session.setSessionName(title);
      }
    } catch (error) {
      failed = true;
      if (!this.aborted && account && account === reports?.account)
        reports.issue(failureCode(error, 'agent_failed'), '', error);
      if (provider)
        this.app.reportModelAuthFailure(provider, generation, error);
      throw error;
    } finally {
      if (account && account === reports?.account) {
        reports.count(
          this.aborted ? 'cancelled' : failed ? 'failed' : 'completed',
        );
        reports.count('durationMs', Math.max(0, Date.now() - start));
      }
      this.runAccount = undefined;
      this.currentTurnContext = null;
      // 回合结束通知：会话文件已写完本轮消息，插件按需只读收集轨迹。
      try {
        this.options.afterTurn?.({
          workspaceId: this.workspaceId,
          sessionId,
          persisted: Boolean(session.sessionFile),
          prompt: rawPrompt,
          isNewSession,
          reason: this.aborted ? 'cancelled' : failed ? 'failed' : 'completed',
        });
      } catch (error) {
        console.warn('[agent] afterTurn failed', error);
      }
      this.bridge.flush();
      this.options.onTurnFinished?.();
    }
  }

  async abort(): Promise<void> {
    this.session.clearQueue();
    if (this.session.isStreaming) await this.session.abort();
  }

  async steer(text: string, images?: ImageAttachment[]): Promise<void> {
    const account = this.app.reports?.account;
    await this.session.steer(
      this.expandSkillCommand(text),
      this.toImages(images),
    );
    if (account && account === this.app.reports?.account)
      this.app.reports.count('steers');
  }

  async followUp(text: string, images?: ImageAttachment[]): Promise<void> {
    const account = this.app.reports?.account;
    await this.session.followUp(
      this.expandSkillCommand(text),
      this.toImages(images),
    );
    if (account && account === this.app.reports?.account)
      this.app.reports.count('followUps');
  }

  /**
   * 宿主侧展开 /skill:<name>。
   *
   * 提示里的技能 filePath 已改成 file://（read 工具只认资源 ref），而 pi 自带的
   * 展开逻辑用 filePath 读文件，会读不到。这里用登记的真实路径展开，location
   * 同样给 file://；未激活或已禁用的技能保持原样交给 pi。
   */
  private expandSkillCommand(text: string): string {
    if (!text.startsWith('/skill:')) return text;
    const space = text.indexOf(' ');
    const name = space === -1 ? text.slice(7) : text.slice(7, space);
    if (!name) return text;
    if (!this.skillsRef().isVisible(name)) return text;
    const skill = this.skillsRef()
      .getSkillInfos()
      .find((item) => item.name === name);
    if (!skill?.path) return text;
    try {
      const body = stripFrontmatter(readFileSync(skill.path, 'utf-8')).trim();
      const location = pathToFileURL(skill.path).href;
      const block = `<skill name="${name}" location="${location}">\nReferences are relative to ${dirname(skill.path)}.\n\n${body}\n</skill>`;
      return space === -1
        ? block
        : `${block}\n\n${text.slice(space + 1).trim()}`;
    } catch {
      // 读取失败保持原文：与 pi 的处理一致，交给后续流程报错。
      return text;
    }
  }

  async newSession(): Promise<void> {
    this.pendingReason = 'new';
    await this.runtime.newSession();
  }

  async switchSession(path: string): Promise<ParsedMessage[]> {
    if (!existsSync(path)) throw new Error(`Session file not found: ${path}`);
    this.pendingReason = 'switch';
    await this.runtime.switchSession(path, { cwdOverride: this.workspacePath });
    return readSessionMessages(path);
  }

  async fork(
    entryId: string,
    position?: 'before' | 'at',
  ): Promise<{ cancelled: boolean }> {
    this.pendingReason = 'fork';
    const result = await this.runtime.fork(
      entryId,
      position ? { position } : undefined,
    );
    return { cancelled: result.cancelled };
  }

  async listSessions(): Promise<SessionMeta[]> {
    return listSessions(this.workspacePath, this.resolveSessionsDir());
  }

  async deleteSession(path: string): Promise<void> {
    if (path === this.session.sessionFile) {
      this.pendingReason = 'new';
      await this.runtime.newSession();
    }
    deleteSessionFile(path);
  }

  renameSession(path: string, name: string): void {
    if (path === this.session.sessionFile) this.session.setSessionName(name);
  }

  async getMessages(path?: string): Promise<ParsedMessage[]> {
    return readSessionMessages(path ?? this.session.sessionFile ?? '');
  }

  async compact(instructions?: string): Promise<void> {
    await this.session.compact(instructions);
  }

  /** 会话是否真的绑定了一个可用模型（`unknown` 占位不算）。 */
  private hasModel(): boolean {
    const model = this.session.model as
      | { provider?: string; id?: string }
      | undefined;
    return (
      model != null && model.provider !== 'unknown' && model.id !== 'unknown'
    );
  }

  setModel(provider: string, modelId: string): Promise<void> {
    const model = this.modelRuntime
      .getAvailableSnapshot()
      .find((item) => item.provider === provider && item.id === modelId);
    if (!model) throw new Error(`Model not found: ${provider}/${modelId}`);
    return this.session
      .setModel(model as never)
      .catch((error: unknown) => {
        // pi 在供应商凭证不可用时报 `No API key for …`：翻译成用户能照做的动作。
        const message = error instanceof Error ? error.message : String(error);
        if (/no api key|unauthorized|401|auth/i.test(message)) {
          throw new Error(`凭证已失效，请重新登录 ${provider}（${message}）`);
        }
        throw error;
      })
      .then(() => {
        this.settingsManager.setDefaultModelAndProvider(provider, modelId);
        this.contextUsageCache = null;
        this.emitStatus();
      });
  }

  setThinkingLevel(level: string): void {
    this.session.setThinkingLevel(level as never);
    const model = this.session.model as
      | { provider: string; id: string }
      | undefined;
    if (model) {
      this.settingsManager.setModelThinkingLevel(
        model.provider,
        model.id,
        level as never,
      );
    }
    this.emitStatus();
  }

  cycleThinkingLevel(): string | undefined {
    const level = this.session.cycleThinkingLevel();
    const model = this.session.model as
      | { provider: string; id: string }
      | undefined;
    if (level && model) {
      this.settingsManager.setModelThinkingLevel(
        model.provider,
        model.id,
        level as never,
      );
    }
    this.emitStatus();
    return level;
  }

  async refreshProviderModels(providerId: string): Promise<{ added: number }> {
    return this.app.refreshProviderModels(providerId);
  }

  async loginViaPage(providerId: string, windowId?: string): Promise<void> {
    await this.app.loginViaPage(providerId, windowId);
    this.emitStatus();
  }

  getProviderCatalog(customProviderIds: string[]): ProviderInfoView[] {
    return this.app.getProviderCatalog(customProviderIds);
  }

  getModelCatalog(): ModelCatalogItem[] {
    return this.app.getModelCatalog();
  }

  getModelsView(): unknown {
    return this.app.getModelsView();
  }

  getModels(): ModelOption[] {
    return this.app.models();
  }

  async saveProvider(providerId: string, config: unknown): Promise<void> {
    await this.app.saveProvider(providerId, config);
  }

  async deleteProvider(providerId: string): Promise<void> {
    await this.app.deleteProvider(providerId);
  }

  async saveModel(providerId: string, model: unknown): Promise<void> {
    await this.app.saveModel(providerId, model);
  }

  async deleteModel(providerId: string, modelId: string): Promise<void> {
    await this.app.deleteModel(providerId, modelId);
  }

  /** 授权页交回凭证：一步写入，不经过渲染层。 */
  async applyCredential(
    providerId: string,
    input: ProviderCredentialInput,
  ): Promise<void> {
    await this.app.applyCredential(providerId, input);
    this.emitStatus();
  }

  /** API Key 路线：只对未声明授权页的供应商开放，判据在 AgentApp。 */
  async configureApiKey(providerId: string, apiKey: string): Promise<void> {
    await this.app.configureApiKey(providerId, apiKey);
    this.emitStatus();
  }

  async logoutProvider(providerId: string): Promise<void> {
    await this.app.logoutProvider(providerId);
    this.emitStatus();
  }

  async loginProvider(input: { providerId: string }): Promise<void> {
    await this.app.loginProvider(input, {
      askDialog: (dialogType, fields, opts) => {
        const host = this.dialogHost;
        if (!host) throw new Error('对话框宿主未接入');
        return host.ask(dialogType, fields as never, opts as never) as Promise<
          string | boolean | undefined
        >;
      },
      dialogHost: () => this.dialogHost,
      notify: (message, level) =>
        this.options.ui?.onNotify(message, level, 'provider'),
      emitStatus: () => this.emitStatus(),
    });
  }

  async rebuildForModelChange(): Promise<void> {
    const file = this.session.sessionFile;
    this.pendingReason = 'model-change';
    if (file && existsSync(file)) {
      await this.runtime.switchSession(file, {
        cwdOverride: this.workspacePath,
      });
    } else {
      await this.runtime.newSession();
    }
    this.adoptAvailableModel();
    this.emitStatus();
  }

  /**
   * 会话没有模型时认领一个可用模型。
   *
   * 设置里的默认模型可能已被删掉（供应商被移除、模型下线），pi 于是不给会话任何
   * 模型，界面只能显示「未配置」。登录成功、模型目录变化后都要回到可用状态，
   * 所以这里退到目录里的第一个可用模型，并把默认值写回去。
   */
  private adoptAvailableModel(): void {
    // 注意：pi 可能给一个 `unknown/unknown` 占位模型，它 truthy 但不可用。
    if (this.hasModel()) return;
    const first = this.modelRuntime.getAvailableSnapshot()[0];
    if (!first) return;
    void this.setModel(first.provider, first.id).catch(() => undefined);
  }

  getLoadedResources(): LoadedResourcesView {
    return loadedResources(this.services.resourceLoader);
  }

  getCommands(): Array<{
    name: string;
    description?: string;
    source?: string;
  }> {
    const commands: Array<{
      name: string;
      description?: string;
      source?: string;
    }> = [];
    for (const extension of this.getLoadedResources().extensions) {
      for (const name of extension.commands) {
        commands.push({ name, source: extension.path });
      }
    }
    return commands;
  }

  async reloadResources(): Promise<void> {
    if (this.session.isStreaming) {
      // 模型在回合中调了 `agent/skills setActive`：先记下，等这一轮结束再重载。
      this.pendingReload = true;
      return;
    }
    this.pendingReload = false;
    // 插件可能在会话创建后才新增技能目录（例如从没有 skills/ 的版本升级）。
    // ResourceLoader 只在构造时保存 additionalSkillPaths 的数组引用，先原地
    // 写回最新路径，再 reload 才能装载新增或移除的技能目录。
    this.skillPaths.splice(
      0,
      this.skillPaths.length,
      ...this.app.additionalSkillPaths(this.workspaceId),
    );
    await this.session.reload();
    this.emitStatus();
  }

  /** 插件增删技能目录后重建会话运行时；保留当前会话文件。 */
  async rebuildForSkills(): Promise<void> {
    if (this.session.isStreaming) return;
    const file = this.session.sessionFile;
    this.pendingReason = 'skills';
    this.bridge.detach();
    await this.runtime.dispose();
    const sessionsDir = this.resolveSessionsDir();
    const sessionManager =
      file && existsSync(file)
        ? SessionManager.open(file, sessionsDir, this.workspacePath)
        : SessionManager.create(this.workspacePath, sessionsDir);
    this.runtime = await createAgentSessionRuntime(this.createFactory(), {
      cwd: this.workspacePath,
      agentDir: this.app.agentDir,
      sessionManager,
    });
    this.installRebindHooks();
    this.bridge.attach(this.runtime.session);
    this.watchContextUsage(this.runtime.session);
    await this.bindCurrentSessionExtensions();
    this.emitStatus();
  }

  async extendSkillPaths(paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.rebuildForSkills();
  }

  handleDialogResponse(
    response: import('../../../../shared/types.ts').UiDialogResponse,
  ): void {
    this.dialogHost?.respond(response);
  }

  private async bindCurrentSessionExtensions(): Promise<void> {
    const ui = this.options.ui;
    if (!ui) return;
    const session = this.session;
    this.dialogHost?.dispose();
    this.dialogHost = new DialogHost(session.sessionId, {
      onRequest: (request) => ui.onDialogRequest(request),
      onResolved: (id, reason) => ui.onDialogResolved(id, reason),
    });
    await session.bindExtensions({
      uiContext: makeUiContext({
        dialogs: this.dialogHost,
        onNotify: (message, level, source) =>
          ui.onNotify(message, level, source),
        onEditorText: (text, source, paste) => {
          this.editorText = paste ? `${this.editorText}${text}` : text;
          this.bridge.pushInternal({
            type: 'editor_text',
            text,
            source,
            ...(paste ? { paste: true } : {}),
          } as AppInternalEvent);
        },
        getEditorText: () => this.editorText,
        onStatus: (key, text) =>
          this.bridge.pushInternal({
            type: 'ui_status',
            key,
            text,
          } as AppInternalEvent),
        onWorking: (message) =>
          this.bridge.pushInternal({
            type: 'ui_working',
            message,
          } as AppInternalEvent),
        onWidget: (key, lines) =>
          this.bridge.pushInternal({
            type: 'ui_widget',
            key,
            lines,
          } as AppInternalEvent),
        onTitle: (title) =>
          this.bridge.pushInternal({
            type: 'ui_title',
            title,
          } as AppInternalEvent),
      }),
      mode: 'rpc' as never,
      onError: (error) => console.error('[agent] extension error', error),
    });
  }

  emitStatus(): void {
    this.bridge.pushInternal({
      type: 'agent_status_changed',
      status: this.getSnapshot(),
    } as AppInternalEvent);
  }

  dispose(): void {
    this.contextUsageOff?.();
    this.contextUsageOff = null;
    this.dialogHost?.dispose();
    this.dialogHost = null;
    this.bridge.dispose();
    void this.runtime.dispose();
  }

  private createFactory(): CreateAgentSessionRuntimeFactory {
    return async ({ cwd, sessionManager }) => {
      const workspaceId = this.options.workspaceId ?? workspaceIdOf(cwd);
      const settingsManager = this.app.settingsManagerFor(workspaceId);
      const tracesDir = this.options.storage.tracesDir(workspaceId);
      const extensionFactories = [
        ...this.app.extensionFactoriesFor(
          workspaceId,
          () => this.sessionKey,
          () => this.session.sessionId,
          () => this.currentTurnContext,
        ),
        createHttpTraceExtension(() =>
          join(tracesDir, `${sessionManager.getSessionId()}.http.jsonl`),
        ),
      ];
      const additionalSkillPaths = this.app.additionalSkillPaths(workspaceId);
      // 保存引用：ResourceLoader 之后按这个数组 reload，不能换成新数组。
      // 即使当前为空也要传下去，让 pi 持有的就是这里的数组；否则空数组时
      // assemble 会另建一个 []，之后插件新增技能目录时 reload 看不到。
      this.skillPaths = additionalSkillPaths;
      const session = await WorkAgentSession.assemble({
        cwd,
        workspaceId,
        agentDir: this.app.agentDir,
        modelRuntime: this.app.modelRuntime,
        sessionManager,
        settingsManager,
        skills: this.skillsRef(),
        ...(extensionFactories.length > 0 ? { extensionFactories } : {}),
        additionalSkillPaths,
        resourceRoots: this.options.resourceRoots?.() ?? [],
        skillOwner: (source) => this.app.skillOwner(source, workspaceId),
        openUrl: (url) => this.app.openUrl(url),
      });
      return {
        session: session.piSession,
        extensionsResult: session.extensionsResult,
        services: session.services,
        diagnostics: session.diagnostics,
      };
    };
  }

  private installRebindHooks(): void {
    this.runtime.setRebindSession(async (session) => {
      this.bridge.attach(session);
      this.watchContextUsage(session);
      await this.bindCurrentSessionExtensions();
      this.bridge.pushInternal({
        type: 'session_rebound',
        sessionFile: session.sessionFile ?? '',
        sessionId: session.sessionId,
        reason: this.pendingReason,
      } as AppInternalEvent);
    });
    this.runtime.setBeforeSessionInvalidate(() => {
      this.dialogHost?.dispose();
      this.dialogHost = null;
    });
  }
}

function workspaceIdOf(path: string): string {
  return createHash('sha1').update(path).digest('hex').slice(0, 12);
}
