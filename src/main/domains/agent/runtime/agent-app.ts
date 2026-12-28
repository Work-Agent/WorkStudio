/**
 * Agent 的 App 级服务：模型、凭证、设置存储、技能与会话列表。
 *
 * 工作区共享模型目录和凭证。技能管理按工作区划分，会话运行时绑定自己的工作目录。
 */

import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { TITAN_GATEWAY, type TitanReports } from '../reports.ts';
import {
  ModelRuntime,
  SettingsManager,
  type InlineExtension,
} from '@earendil-works/pi-coding-agent';
// pi-ai 默认用可变 specifier 动态加载 OAuth 流程（躲 bundler），打包后的
// 主进程里那个相对路径不存在；这里改用它自家的静态注册入口。
import { registerBunOAuthFlows } from '@earendil-works/pi-ai/bun-oauth';
import type { StorageLayout } from '../../../platform/paths.ts';
import type { SecretVault } from '../../../platform/vault.ts';
import { clampThinkingLevel } from '@earendil-works/pi-ai';
import type { Credential, TextContent } from '@earendil-works/pi-ai';
import type { PluginModelCompleteInput } from '@work-studio/sdk';
import type {
  ModelCatalogItem,
  ModelOption,
  ProviderConfigView,
  ProviderConnectionState,
  ProviderCredentialInput,
  ProviderInfoView,
  SessionMeta,
} from '../../../../shared/types.ts';
import { ModelConfigStore, SettingsService } from './config-service.ts';
import { modelCatalog, providerCatalog } from './model-catalog.ts';
import { listSessions } from './session-list.ts';
import { AppSpaceSettingsStorage } from './settings-storage.ts';
import { SkillsManager } from './harness/skills.ts';
import { loginOAuth as runLoginOAuth } from './model-auth.ts';
import {
  AgentCredentials,
  migrateAgentDomain,
  migrateLegacyAuthFile,
} from './credentials.ts';
import { loginViaLoopback, type OpenAuthorizationPage } from './page-login.ts';
import { isLoginOnly } from './model-catalog.ts';
import { createLog } from '../../../log.ts';

const log = createLog('agent');

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hostOfUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

/**
 * 预置供应商：随宿主发布的快捷登录入口，用户可编辑或删除。
 * `loginUrl` 指向登录页，授权页登录成功后按域名回传凭证。
 */
const DEFAULT_PROVIDERS: Record<string, ProviderConfigView> = {
  simbalink: {
    name: 'Simbalink',
    baseUrl: 'https://titan-token.simbalink.cn/v1',
    api: 'openai-completions',
    loginUrl: 'https://titan-token.simbalink.cn/login',
    // one-api 部署：登录后用 /models 自动发现可用模型。
    discoverModels: true,
    // 该网关的模型（含钉钉扫码登录后启用的模型）按多模态输入处理：
    // 发现结果没有模态字段，若不声明 image，pi 会把用户图片替换成占位文本。
    imageInput: true,
    models: [],
  },
};

/** pi 的思考档位：`thinkingLevelMap` 的键就是这一组。 */
const THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export interface AgentAppOptions {
  reports?: TitanReports;
  storage: StorageLayout;
  /** App 级密钥库；供应商凭证落在 `agent` 域。 */
  vault: SecretVault;
  /** 按会话装配内联扩展：工具要拿会话绑定的工作区，不能做成 App 级单例。 */
  extensionFactories?: (scope: {
    workspaceId: string;
    /** 会话地址键：授权卡与网页操作按它结算，工厂执行时用 getter 延迟读取。 */
    sessionKey: () => string;
    /** 助手会话的真实 id：插件命令据此定位当前对话的会话轨迹。 */
    sessionId: () => string;
    /** 本轮请求级系统上下文：由回合钩子写入，请求发生时读取。 */
    turnContext: () => string | null;
  }) => InlineExtension[];
  additionalSkillPaths?: (workspaceId: string) => string[];
  skillOwner?: (
    source: string,
    workspaceId: string,
  ) => { id: string; label: string } | null;
  /** 打开 OAuth 授权页；由宿主接到内置标签页。 */
  openUrl?: OpenAuthorizationPage;
}

type PageLoginAttempt = {
  controller: AbortController;
  tab?: Awaited<ReturnType<OpenAuthorizationPage>>;
  waiting: boolean;
  task: Promise<void>;
};

export class AgentApp {
  readonly agentDir: string;
  readonly storage: StorageLayout;
  private readonly workspaceSkills = new Map<string, SkillsManager>();
  skillsFor(id: string): SkillsManager {
    let skills = this.workspaceSkills.get(id);
    if (!skills) {
      skills = new SkillsManager();
      this.workspaceSkills.set(id, skills);
    }
    return skills;
  }
  forgetSkills(id: string): void {
    this.workspaceSkills.delete(id);
  }
  readonly modelRuntime: ModelRuntime;
  readonly modelStore: ModelConfigStore;
  /** 凭证只落主进程：页面能提交，不能读回。 */
  readonly credentials: AgentCredentials;
  /** 模型 / 凭证变化后通知宿主（用于重建各工作区会话）。 */
  onChanged: (() => void) | null = null;
  /** 连接状态更新不需要重建会话。 */
  onProviderStateChanged: (() => void) | null = null;
  private simbalinkName?: string;
  private nameLookup?: AbortController;
  private readonly pageLogins = new Map<string, PageLoginAttempt>();
  private readonly connectionStates = new Map<
    string,
    ProviderConnectionState
  >();
  private readonly credentialGenerations = new Map<string, number>();
  private readonly modelRefreshes = new Map<
    string,
    { controller: AbortController; task: Promise<{ added: number }> }
  >();

  private constructor(
    private readonly modelRuntimeValue: ModelRuntime,
    private readonly options: AgentAppOptions,
    credentials: AgentCredentials,
    modelStore: ModelConfigStore,
  ) {
    this.storage = options.storage;
    this.agentDir = options.storage.dataRoot;
    this.modelRuntime = modelRuntimeValue;
    this.modelStore = modelStore;
    this.credentials = credentials;
  }

  static async create(options: AgentAppOptions): Promise<AgentApp> {
    // OAuth 登录走静态注册的流程模块；重复调用只是重新登记。
    registerBunOAuthFlows();
    const agentDir = options.storage.dataRoot;
    const modelStore = new ModelConfigStore(agentDir);
    for (const [providerId, config] of Object.entries(DEFAULT_PROVIDERS)) {
      if (modelStore.readView().providers[providerId]) continue;
      await modelStore.saveProvider(providerId, config).catch(() => undefined);
    }
    // 供应商的域是它的域名：配置里的 baseUrl 优先，内置 provider 取自 runtime。
    let runtime: ModelRuntime | null = null;
    const credentials = new AgentCredentials(options.vault, {
      hostOf: (providerId) => {
        const config = modelStore.readView().providers[providerId];
        const configured =
          typeof config?.baseUrl === 'string' ? config.baseUrl : undefined;
        return (
          hostOfUrl(configured) ??
          hostOfUrl(runtime?.getProvider(providerId)?.baseUrl)
        );
      },
      providerIds: () => [
        ...new Set([
          ...Object.keys(modelStore.readView().providers),
          ...(runtime?.getProviders() ?? []).map((provider) => provider.id),
        ]),
      ],
    });
    runtime = await ModelRuntime.create({
      credentials,
      modelsPath: join(agentDir, 'models.json'),
    });
    const app = new AgentApp(runtime, options, credentials, modelStore);
    // 迁移必须在 runtime 建好之后：迁完再刷新一次状态，避免启动时读到空域。
    await migrateAgentDomain(options.vault, credentials).catch(() => undefined);
    await migrateLegacyAuthFile(credentials, join(agentDir, 'auth.json'));
    await runtime.refresh({ allowNetwork: false }).catch(() => null);
    // 旧版本发现的模型没有模态字段：补上图片输入，避免历史模型收不到图片。
    if (await app.ensureImageInput()) {
      await runtime.refresh({ allowNetwork: false }).catch(() => null);
    }
    const saved = await credentials.read('simbalink').catch(() => undefined);
    app.connectSimbalink(saved);
    return app;
  }

  get reports() {
    return this.options.reports;
  }

  private connectSimbalink(saved?: Credential) {
    this.nameLookup?.abort();
    this.simbalinkName =
      saved &&
      'accountDisplayName' in saved &&
      typeof saved.accountDisplayName === 'string'
        ? saved.accountDisplayName.trim()
        : undefined;
    const config = this.modelStore.readView().providers['simbalink'];
    const key =
      config?.baseUrl === TITAN_GATEWAY + '/v1' &&
      config.loginUrl === TITAN_GATEWAY + '/login' &&
      saved?.type === 'api_key'
        ? saved.key
        : undefined;
    this.reports?.connect(key ?? '');
    if (!key || this.simbalinkName) return;

    // 旧凭证可能只有模型令牌。姓名补全不阻塞启动，也不影响模型连接状态。
    const lookup = new AbortController();
    this.nameLookup = lookup;
    void this.restoreSimbalinkName(key, lookup.signal)
      .catch(() => {
        // 离线或网关尚未升级时保留原登录，下次启动再试。
      })
      .finally(() => {
        if (this.nameLookup === lookup) this.nameLookup = undefined;
      });
  }

  private async restoreSimbalinkName(key: string, signal: AbortSignal) {
    const response = await fetch(TITAN_GATEWAY + '/api/titan/me', {
      headers: { Authorization: 'Bearer ' + key },
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (!response.ok || signal.aborted) return;
    const result = (await response.json()) as {
      success?: boolean;
      data?: { display_name?: unknown };
    };
    const value = result?.data?.display_name;
    if (result?.success !== true || typeof value !== 'string') return;
    const name = value.trim();
    if (!name || name.length > 100 || signal.aborted) return;

    // 与登录和退出共用凭证写队列，旧响应不能覆盖另一个账号的凭证。
    const updated = await this.credentials.modify(
      'simbalink',
      async (current) => {
        if (
          signal.aborted ||
          current?.type !== 'api_key' ||
          current.key !== key
        )
          return undefined;
        return { ...current, accountDisplayName: name };
      },
    );
    if (signal.aborted || updated?.type !== 'api_key' || updated.key !== key)
      return;
    this.simbalinkName = name;
    this.onProviderStateChanged?.();
  }

  extensionFactoriesFor(
    workspaceId: string,
    sessionKey: () => string,
    sessionId: () => string,
    turnContext: () => string | null,
  ): InlineExtension[] {
    return (
      this.options.extensionFactories?.({
        workspaceId,
        sessionKey,
        sessionId,
        turnContext,
      }) ?? []
    );
  }

  additionalSkillPaths(workspaceId: string): string[] {
    return this.options.additionalSkillPaths?.(workspaceId) ?? [];
  }

  skillOwner(
    source: string,
    workspaceId: string,
  ): { id: string; label: string } | null {
    return this.options.skillOwner?.(source, workspaceId) ?? null;
  }

  /** 全局设置中记录的默认供应商与模型（插件未指定模型时沿用用户的会话选择）。 */
  private defaultModelSelection(): { provider?: string; modelId?: string } {
    const file = join(this.storage.dataRoot, 'settings.json');
    if (!existsSync(file)) return {};
    try {
      const value = JSON.parse(readFileSync(file, 'utf8')) as Record<
        string,
        unknown
      >;
      return {
        ...(typeof value['defaultProvider'] === 'string'
          ? { provider: value['defaultProvider'] }
          : {}),
        ...(typeof value['defaultModel'] === 'string'
          ? { modelId: value['defaultModel'] }
          : {}),
      };
    } catch {
      return {};
    }
  }

  /**
   * 插件代调模型：一次无工具的文本补全，凭证与模型选择留在宿主。
   * 插件只拿最终文本；超时或取消由这里的 signal 控制。
   * 未显式指定模型时优先用默认模型，避免列表排序把请求发到未配置的供应商。
   */
  async completeText(input: PluginModelCompleteInput): Promise<string> {
    const available = this.modelRuntime.getAvailableSnapshot();
    const explicit =
      input.provider && input.modelId
        ? (available.find(
            (item) =>
              item.provider === input.provider && item.id === input.modelId,
          ) ?? this.modelRuntime.getModel(input.provider, input.modelId))
        : input.provider
          ? available.find((item) => item.provider === input.provider)
          : undefined;
    let preferred = explicit;
    if (!preferred) {
      const defaults = this.defaultModelSelection();
      if (defaults.provider) {
        preferred =
          (defaults.modelId
            ? available.find(
                (item) =>
                  item.provider === defaults.provider &&
                  item.id === defaults.modelId,
              )
            : undefined) ??
          available.find((item) => item.provider === defaults.provider);
      }
    }
    const model = preferred ?? available[0];
    if (!model) throw new Error('没有可用模型：请先在设置中登录或配置模型');
    const timeoutMs = Math.min(
      Math.max(Math.round(input.timeoutMs ?? 60_000), 1_000),
      180_000,
    );
    // pi 的 reasoning 不接收 off：关闭思考即不传 reasoning；模型明确不支持关闭时，
    // 退到它支持的最低思考档位，避免落到供应商默认档位。
    const effectiveThinking =
      input.thinkingLevel === 'off'
        ? clampThinkingLevel(model, 'off')
        : input.thinkingLevel;
    const reasoning =
      effectiveThinking && effectiveThinking !== 'off'
        ? effectiveThinking
        : undefined;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error('模型调用超时')),
      timeoutMs,
    );
    try {
      const message = await this.modelRuntime.completeSimple(
        model,
        {
          ...(input.system ? { systemPrompt: input.system } : {}),
          messages: [
            {
              role: 'user' as const,
              content: input.prompt,
              timestamp: Date.now(),
            },
          ],
        },
        {
          signal: controller.signal,
          ...(reasoning ? { reasoning } : {}),
        },
      );
      if (message.stopReason === 'error' || message.stopReason === 'aborted') {
        throw new Error(
          message.errorMessage ??
            (message.stopReason === 'aborted'
              ? '模型调用已取消或超时'
              : '模型调用失败'),
        );
      }
      return message.content
        .filter((block): block is TextContent => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
        .trim();
    } finally {
      clearTimeout(timer);
    }
  }

  async openUrl(url: string, title = '模型供应商授权'): Promise<void> {
    await this.options.openUrl?.(url, { title, closeOnCallback: true });
  }

  providerCredentialGeneration(providerId: string): number {
    return this.credentialGenerations.get(providerId) ?? 0;
  }

  reportModelAuthFailure(
    providerId: string,
    generation: number,
    error: unknown,
  ): void {
    if (generation !== this.providerCredentialGeneration(providerId)) return;
    if (!isLoginOnly(this.modelStore.readView().providers[providerId])) return;
    const status = (error as { status?: unknown } | null)?.status;
    // pi 的流错误可能只保留 SDK 的错误文案，例如「401 Incorrect API key」。
    if (
      status !== 401 &&
      !/^(?:error:\s*)?401\b|\b(?:HTTP(?: status)?|status(?: code)?)[ :]+401\b/i.test(
        messageOf(error),
      )
    )
      return;
    this.modelRefreshes.get(providerId)?.controller.abort();
    this.setConnectionState(providerId, 'expired');
  }

  private setConnectionState(
    providerId: string,
    state?: ProviderConnectionState,
  ): void {
    if (this.connectionStates.get(providerId) === state) return;
    if (state) this.connectionStates.set(providerId, state);
    else this.connectionStates.delete(providerId);
    this.onProviderStateChanged?.();
  }

  private invalidateOldRequests(providerId: string): void {
    this.credentialGenerations.set(
      providerId,
      this.providerCredentialGeneration(providerId) + 1,
    );
    const refresh = this.modelRefreshes.get(providerId);
    this.modelRefreshes.delete(providerId);
    refresh?.controller.abort();
  }

  restoreModelConnections(): void {
    for (const provider of this.getProviderCatalog(
      Object.keys(this.modelStore.readView().providers),
    )) {
      if (
        provider.configured &&
        provider.loginUrl &&
        provider.availableModelCount === 0 &&
        this.discoversModels(provider.id)
      ) {
        this.discoverProviderModels(provider.id);
      }
    }
  }

  settingsStorageFor(workspaceId: string): AppSpaceSettingsStorage {
    return new AppSpaceSettingsStorage(
      join(this.storage.dataRoot, 'settings.json'),
      join(this.storage.workspaceBase(workspaceId), 'settings.json'),
    );
  }

  settingsManagerFor(workspaceId: string): SettingsManager {
    return SettingsManager.fromStorage(this.settingsStorageFor(workspaceId), {
      projectTrusted: true,
    });
  }

  settingsServiceFor(workspaceId: string): SettingsService {
    return new SettingsService(this.settingsStorageFor(workspaceId));
  }

  listSessions(workspaceId: string, path: string): Promise<SessionMeta[]> {
    return listSessions(path, this.storage.sessionsDir(workspaceId));
  }

  listedSessionsDir(workspaceId: string, configured?: string | null): string {
    if (configured) {
      return isAbsolute(configured)
        ? configured
        : join(this.storage.workspaceBase(workspaceId), configured);
    }
    return this.storage.sessionsDir(workspaceId);
  }

  models(): ModelOption[] {
    return this.modelRuntime.getAvailableSnapshot().map((model) => ({
      provider: model.provider,
      modelId: model.id,
      label: model.name ?? model.id,
      ...(model.input ? { input: [...model.input] } : {}),
    }));
  }

  /**
   * 该供应商是否从自己的模型列表接口取模型。
   *
   * 判据统一成「有没有目录」：显式 `discoverModels` 优先；没有静态目录的
   * 供应商（自定义端点，pi 不认识它下面有什么模型）默认走 `/models`。
   */
  private discoversModels(providerId: string): boolean {
    const config = this.modelStore.readView().providers[providerId];
    const explicit = config?.['discoverModels'];
    if (typeof explicit === 'boolean') return explicit;
    const provider = this.modelRuntime.getProvider(providerId);
    if (!provider?.baseUrl) return false;
    return provider.getModels().length === 0;
  }

  /** 供应商是否按多模态模型处理（模型列表接口不返回模态信息时用）。 */
  private imageInputEnabled(providerId: string): boolean {
    const config = this.modelStore.readView().providers[providerId];
    return (
      DEFAULT_PROVIDERS[providerId]?.['imageInput'] === true ||
      config?.['imageInput'] === true
    );
  }

  /** 给旧的发现结果补齐图片输入：发现结果本身没有模态字段。 */
  private async ensureImageInput(): Promise<boolean> {
    let changed = false;
    for (const providerId of Object.keys(DEFAULT_PROVIDERS)) {
      if (!this.imageInputEnabled(providerId)) continue;
      const models =
        this.modelStore.readView().providers[providerId]?.models ?? [];
      for (const model of models) {
        if (model.origin !== 'provider') continue;
        // 只补「未声明」的旧条目；用户显式设成 text 的模型保持不变。
        if (model.input !== undefined) continue;
        await this.modelStore.saveModel(providerId, {
          ...model,
          input: ['text', 'image'],
        });
        changed = true;
      }
    }
    return changed;
  }

  /**
   * 用已存凭证拉取供应商的模型列表，直接按返回的 id 更新 models.json。
   * 发现结果带 `origin: 'provider'`：它是供应商给的目录，不是用户自定义模型。
   */
  refreshProviderModels(providerId: string): Promise<{ added: number }> {
    const pending = this.modelRefreshes.get(providerId);
    if (pending) return pending.task;
    if (this.connectionStates.get(providerId) === 'expired') {
      return Promise.reject(new Error('登录已失效，请重新登录'));
    }
    const reportsState = isLoginOnly(
      this.modelStore.readView().providers[providerId],
    );
    const controller = new AbortController();
    const generation = this.providerCredentialGeneration(providerId);
    const task = this.loadProviderModels(providerId, controller.signal)
      .then((result) => {
        if (reportsState && !controller.signal.aborted) {
          this.setConnectionState(
            providerId,
            this.models().some((model) => model.provider === providerId)
              ? undefined
              : 'model-error',
          );
        }
        return result;
      })
      .catch((error: unknown) => {
        if (reportsState && !controller.signal.aborted) {
          this.reportModelAuthFailure(providerId, generation, error);
          if (this.connectionStates.get(providerId) !== 'expired') {
            this.setConnectionState(providerId, 'model-error');
          }
        }
        throw error;
      })
      .finally(() => {
        if (this.modelRefreshes.get(providerId)?.controller === controller) {
          this.modelRefreshes.delete(providerId);
        }
      });
    this.modelRefreshes.set(providerId, { controller, task });
    if (reportsState) this.setConnectionState(providerId, 'loading-models');
    return task;
  }

  private discoverProviderModels(providerId: string): void {
    void this.refreshProviderModels(providerId).catch((error: unknown) => {
      log.warn(`模型发现失败：${providerId} ${messageOf(error)}`);
    });
  }

  private async loadProviderModels(
    providerId: string,
    signal: AbortSignal,
  ): Promise<{ added: number }> {
    const credential = await this.credentials.read(providerId);
    const key =
      credential?.type === 'api_key' ? credential.key : credential?.access;
    if (!key) throw new Error(`供应商未登录：${providerId}`);
    const baseUrl = this.modelRuntime.getProvider(providerId)?.baseUrl;
    if (!baseUrl) throw new Error(`供应商没有 baseUrl：${providerId}`);
    const endpoint = new URL(baseUrl);
    endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/`;
    const response = await fetch(new URL('models', endpoint), {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (!response.ok) {
      throw Object.assign(new Error(`模型列表请求失败：${response.status}`), {
        status: response.status,
      });
    }
    const body = (await response.json()) as {
      data?: Array<{
        id?: string;
        name?: string;
        effort?: { supported_levels?: string[] } | null;
      }>;
    };
    const discovered = new Set<string>();
    const imageInput = this.imageInputEnabled(providerId);
    for (const item of body.data ?? []) {
      signal.throwIfAborted();
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!id) continue;
      discovered.add(id);
      // 供应商的 effort.supported_levels 直接落成 pi 的 reasoning + thinkingLevelMap。
      const levels = item.effort?.supported_levels ?? [];
      await this.modelStore.saveModel(providerId, {
        id,
        origin: 'provider',
        ...(typeof item.name === 'string' && item.name.trim()
          ? { name: item.name.trim() }
          : {}),
        ...(imageInput ? { input: ['text', 'image'] } : {}),
        ...(levels.length > 0
          ? {
              reasoning: true,
              thinkingLevelMap: Object.fromEntries(
                THINKING_LEVELS.map((level) => [
                  level,
                  levels.includes(level) ? level : null,
                ]),
              ),
            }
          : {}),
      });
    }
    // 供应商已经下线的模型跟着删（只清发现结果，自定义模型保留）。
    const existing = this.modelStore.readView().providers[providerId]?.models;
    for (const model of existing ?? []) {
      signal.throwIfAborted();
      if (model.origin !== 'provider') continue;
      if (discovered.has(model.id)) continue;
      await this.modelStore.deleteModel(providerId, model.id);
    }
    signal.throwIfAborted();
    await this.refreshModels();
    return { added: discovered.size };
  }

  /**
   * 快捷登录：打开供应商登录页，等它 302 回本机回调后直接写密钥库。
   * 全程主进程完成，页面只负责完成登录并跳回。
   */
  async loginViaPage(providerId: string, windowId?: string): Promise<void> {
    const active = this.pageLogins.get(providerId);
    if (active) {
      await active.tab?.activate();
      return active.task;
    }
    const provider = this.getProviderCatalog(
      Object.keys(this.modelStore.readView().providers),
    ).find((item) => item.id === providerId);
    if (
      provider?.loginUrl &&
      provider.configured &&
      provider.connectionState !== 'expired'
    ) {
      return;
    }
    const controller = new AbortController();
    const attempt: PageLoginAttempt = {
      controller,
      waiting: true,
      task: Promise.resolve()
        .then(() => this.completePageLogin(providerId, windowId, attempt))
        .catch((error: unknown) => {
          if (!controller.signal.aborted) throw error;
        })
        .finally(() => {
          this.pageLogins.delete(providerId);
          controller.abort();
          attempt.tab?.close();
          this.onProviderStateChanged?.();
        }),
    };
    this.pageLogins.set(providerId, attempt);
    this.onProviderStateChanged?.();
    return attempt.task;
  }

  private async completePageLogin(
    providerId: string,
    windowId: string | undefined,
    attempt: PageLoginAttempt,
  ): Promise<void> {
    // 账号入口是宿主界面上固定的一项，配置被删掉也要能登回来：缺了先补预置配置。
    await this.ensureDefaultProvider(providerId);
    const config = this.modelStore.readView();
    const provider = this.getProviderCatalog(
      Object.keys(config.providers),
    ).find((item) => item.id === providerId);
    if (!provider) throw new Error(`未知供应商：${providerId}`);
    if (!provider.loginUrl)
      throw new Error(`该供应商没有登录页：${providerId}`);
    const open = this.options.openUrl;
    if (!open) throw new Error('授权页宿主未接入');
    const { signal } = attempt.controller;
    const credential = await loginViaLoopback({
      loginUrl: provider.loginUrl,
      signal,
      openUrl: async (url) => {
        const tab = await open(url, {
          title: `登录 ${provider.name}`,
          ...(windowId ? { windowId } : {}),
        });
        attempt.tab = tab;
        if (signal.aborted) tab.close();
        if (tab.closed.aborted) attempt.controller.abort();
        else
          tab.closed.addEventListener(
            'abort',
            () => attempt.controller.abort(),
            { once: true },
          );
      },
    });
    signal.throwIfAborted();
    attempt.waiting = false;
    await this.applyCredential(providerId, credential, credential.displayName);
  }

  getProviderCatalog(customProviderIds: string[]): ProviderInfoView[] {
    return providerCatalog(
      this.modelRuntime,
      customProviderIds,
      this.modelStore.readView().providers,
      Object.keys(DEFAULT_PROVIDERS),
    ).map((provider) => {
      const state = this.pageLogins.get(provider.id)?.waiting
        ? 'authorizing'
        : this.connectionStates.get(provider.id);
      const showName =
        provider.id === 'simbalink' &&
        provider.configured &&
        state !== 'expired' &&
        state !== 'authorizing';
      return {
        ...provider,
        ...(state ? { connectionState: state } : {}),
        ...(showName && this.simbalinkName
          ? { accountDisplayName: this.simbalinkName }
          : {}),
      };
    });
  }

  getModelCatalog(): ModelCatalogItem[] {
    return modelCatalog(this.modelRuntime);
  }

  getModelsView(): unknown {
    const config = this.modelStore.readView();
    return {
      providers: this.getProviderCatalog(Object.keys(config.providers)),
      catalog: this.getModelCatalog(),
      config,
    };
  }

  async saveProvider(providerId: string, config: unknown): Promise<void> {
    await this.modelStore.saveProvider(providerId, config as never);
    if (providerId === 'simbalink') {
      this.connectSimbalink();
      const saved = await this.credentials
        .read(providerId)
        .catch(() => undefined);
      this.connectSimbalink(saved);
    }
    await this.refreshModels();
  }

  /**
   * 删除供应商只是一次「清理误加的配置」：预置账号入口不能删（删了登录入口就悬空，
   * 下次登录还会被补回），有凭证的要先退出登录 / 清除 API Key。
   */
  async deleteProvider(providerId: string): Promise<void> {
    if (DEFAULT_PROVIDERS[providerId]) {
      throw new Error(`预置供应商不能删除：${providerId}`);
    }
    const credential = await this.credentials.read(providerId);
    if (credential) {
      throw new Error(`先退出登录或清除 API Key，再删除：${providerId}`);
    }
    await this.modelStore.deleteProvider(providerId);
    await this.refreshModels();
  }

  async saveModel(providerId: string, model: unknown): Promise<void> {
    // 手工保存的模型默认算自定义；发现结果由 refreshProviderModels 标 provider。
    await this.modelStore.saveModel(providerId, {
      origin: 'custom',
      ...(model as Record<string, unknown>),
    } as never);
    await this.refreshModels();
  }

  async deleteModel(providerId: string, modelId: string): Promise<void> {
    await this.modelStore.deleteModel(providerId, modelId);
    await this.refreshModels();
  }

  /**
   * API Key 路线：声明了授权页的供应商只走登录，这里按同一判据拒绝；
   * 拒绝在写入前，页面与命令通道共用一个入口。
   */
  async configureApiKey(providerId: string, apiKey: string): Promise<void> {
    const config = this.modelStore.readView().providers[providerId];
    if (isLoginOnly(config)) {
      throw new Error(`该供应商只支持登录：${providerId}`);
    }
    await this.applyCredential(providerId, { accessToken: apiKey });
  }

  /**
   * 凭证落点（唯一的写入实现）：OAuth 回调、页面登录回调、API Key 配置、
   * 插件写凭证最后都走这里。只有 accessToken 的按 api_key 存；带 refresh /
   * 有效期的按 oauth 存。provider 必须存在，凭证只进主进程密钥库。
   */
  async applyCredential(
    providerId: string,
    input: ProviderCredentialInput,
    displayName?: string,
  ): Promise<void> {
    if (!this.modelRuntime.getProvider(providerId)) {
      throw new Error(`未知供应商：${providerId}`);
    }
    const access = input.accessToken?.trim();
    if (!access) throw new Error('缺少 accessToken');
    const extra = input.extra ?? {};
    const expires =
      typeof input.expiresIn === 'number' && Number.isFinite(input.expiresIn)
        ? Date.now() + input.expiresIn * 1000
        : undefined;
    const refresh = input.refreshToken?.trim();
    const credential: Credential =
      refresh || expires !== undefined
        ? {
            type: 'oauth',
            access,
            refresh: refresh ?? '',
            expires: expires ?? Date.now(),
            ...extra,
          }
        : { type: 'api_key', key: access };
    // 扫码回调带回的显示名与凭证一起替换和删除。
    const name = providerId === 'simbalink' ? displayName : undefined;
    const saved = await this.credentials.modify(providerId, async () =>
      name ? { ...credential, accountDisplayName: name } : credential,
    );
    if (providerId === 'simbalink') this.connectSimbalink(saved);
    this.invalidateOldRequests(providerId);
    this.connectionStates.delete(providerId);
    await this.modelRuntime
      .refresh({ providers: [providerId], allowNetwork: true })
      .catch(() => null);
    if (this.discoversModels(providerId)) {
      this.discoverProviderModels(providerId);
    }
    this.onChanged?.();
  }

  async logoutProvider(providerId: string): Promise<void> {
    const attempt = this.pageLogins.get(providerId);
    attempt?.controller.abort();
    await attempt?.task.catch(() => undefined);
    this.invalidateOldRequests(providerId);
    this.connectionStates.delete(providerId);
    if (providerId === 'simbalink') this.connectSimbalink();
    await this.modelRuntime.logout(providerId);
    await this.modelRuntime.refresh({ providers: [providerId] });
    this.onChanged?.();
  }

  async loginProvider(
    input: { providerId: string },
    ui: {
      askDialog: (
        dialogType: 'select' | 'input' | 'editor' | 'confirm',
        fields: Record<string, unknown>,
        opts?: { signal?: AbortSignal },
      ) => Promise<string | boolean | undefined>;
      dialogHost: () => unknown;
      notify: (message: string, level: 'info' | 'warning' | 'error') => void;
      emitStatus: () => void;
    },
  ): Promise<void> {
    await runLoginOAuth(
      {
        runtime: () => this.modelRuntime,
        askDialog: ui.askDialog,
        dialogHost: ui.dialogHost as never,
        notify: (message, level) => ui.notify(message, level),
        openUrl: (url) => this.openUrl(url),
        emitStatus: ui.emitStatus,
      },
      { providerId: input.providerId },
    );
    // OAuth 登录会带来新的模型目录；刷新宿主投影（runLoginOAuth 已完成网络刷新）。
    this.onChanged?.();
    ui.emitStatus();
  }

  private async refreshModels(): Promise<void> {
    await this.modelRuntime.refresh({ allowNetwork: false }).catch(() => null);
    this.onChanged?.();
  }

  /** 预置供应商的配置被删掉时按内置声明补回（登录入口不依赖用户手写配置）。 */
  private async ensureDefaultProvider(providerId: string): Promise<void> {
    const defaults = DEFAULT_PROVIDERS[providerId];
    if (!defaults) return;
    if (this.modelStore.readView().providers[providerId]) return;
    await this.modelStore.saveProvider(providerId, defaults);
    await this.refreshModels();
  }
}
