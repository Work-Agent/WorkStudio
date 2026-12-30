/**
 * PluginManager：把插件贡献登记进 DomainRegistry 与 TransportRouter。
 *
 * 提供 DomainManager 的五项能力：register / revoke / resolve /
 * dispatchCommand / changed；撤销按 pluginId 一次完成。
 */

import type {
  PluginCommandInput,
  PluginCommandOrigin,
  PluginContribution,
  PluginContext,
  PluginCredentials,
  PluginModelCompleteInput,
  PluginModelThinkingLevel,
  PluginPageOpenInput,
  PluginPermissionType,
  PluginScope,
  PluginSecrets,
  PluginSessionSummary,
  PluginSettings,
  PluginTraceMessage,
  PluginTracePage,
  PluginTracePageOptions,
  PluginTraceReadOptions,
  PluginTurnContext,
  PluginTurnEnd,
  PluginTurnStart,
  PluginView,
  PluginViewEvent,
  PluginViews,
  ProviderCredentialInput,
} from '@work-studio/sdk';
import type { CallResult, ChangeType, Origin } from '../contract.ts';
import { CallFailure } from '../contract.ts';
import { createLog } from '../log.ts';
import type { TransportRouter } from '../transport/router.ts';
import { TransportAccess } from '../transport/access.ts';
import type { Address } from '../registry/address.ts';
import { parseAddress } from '../registry/address.ts';
import {
  commandSignatureOf,
  type AgentExposure,
  type CommandContext,
  type CommandInput,
  type GrantScope,
} from '../registry/command.ts';
import type { DomainRegistry, Target } from '../registry/registry.ts';
import type { Resource } from '../registry/resource.ts';
import type { ResourceForestService } from '../domains/workspace/resources.ts';
import type { ViewEvents } from '../domains/shell/view-events.ts';
import { resolvePluginResourceGroup } from '../domains/workspace/resource-tree.ts';
import { matchesClaim } from '../transport/resource.ts';
import { parsePluginUrl } from '../../shared/pages.ts';
import type { PluginPackage } from './manifest.ts';
import type { PluginFiles } from './files.ts';
import type { SecretVault } from '../platform/vault.ts';
import type { PluginStore } from './store.ts';
import type { PluginPermissionStore } from './permissions.ts';
import { existsSync, readdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

const PLUGIN_THINKING_LEVELS: ReadonlySet<string> =
  new Set<PluginModelThinkingLevel>([
    'off',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
  ]);

/** 供应商凭证端口：由 agent 模块实现，插件只能经这里写入。 */
export interface ProviderCredentialPort {
  write(providerId: string, input: ProviderCredentialInput): Promise<void>;
  clear(providerId: string): Promise<void>;
}

/** 智能体会话端口：由组合根接到 agent 模块，插件只能经 scope 使用。 */
export interface AgentSessionPort {
  trace(
    workspaceId: string,
    sessionId: string,
    options?: PluginTraceReadOptions,
  ): Promise<PluginTraceMessage[]>;
  tracePage(
    workspaceId: string,
    sessionId: string,
    options?: PluginTracePageOptions,
  ): Promise<PluginTracePage>;
  listSessions(workspaceId: string): Promise<PluginSessionSummary[]>;
  complete(input: PluginModelCompleteInput): Promise<string>;
  refreshSkills(pluginId: string, workspaceId: string): Promise<void>;
}

export interface PluginManagerOptions {
  store?: PluginStore;
  resources?: ResourceForestService;
  files?: PluginFiles;
  /** 插件权限授权：清单申请 + 用户关闭记录；未声明按无权限处理。 */
  permissions?: PluginPermissionStore;
  /** App 级密钥库：插件只能拿到 `plugin:<id>` 域。 */
  vault?: SecretVault;
  /**
   * 打开插件自己的页面；由组合根注入。
   * pluginId 由 manager 按 scope 归属固定传入，插件无法指定目标插件。
   */
  openPage?: (pluginId: string, input: PluginPageOpenInput) => Promise<void>;
}

export interface PluginRegistration {
  package: PluginPackage;
  contribution: PluginContribution;
}

/** 非法 maxGrant 按最严格的 once 处理，避免插件笔误放大授权。 */
function normalizeMaxGrant(value: unknown): GrantScope {
  if (value === undefined) return 'always';
  if (value === 'once' || value === 'session' || value === 'always') {
    return value;
  }
  return 'once';
}

function exposureOf(
  command: PluginContribution['commands'][string],
): AgentExposure {
  if (command.expose?.agent === true) return 'allow';
  if (command.expose?.agent === false) return 'deny';
  return 'default';
}

/** 壳层标签投影的只读端口：插件订阅事件，但拿不到发射口。 */
type ViewProjection = Pick<ViewEvents, 'on'> & { list(): PluginView[] };

/** 回合开始前钩子的等待上限：钩子阻塞聊天输入，宁可放弃本次注入。 */
const BEFORE_TURN_TIMEOUT_MS = 2_500;
const MAX_CONTEXTS_PER_PLUGIN = 4;
const MAX_CONTEXT_CHARS = 6_000;
const MAX_PLUGIN_CONTEXT_CHARS = 8_000;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withTimeout<T>(task: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolveTask, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`超时（${timeoutMs}ms）`)),
      timeoutMs,
    );
    task.then(
      (value) => {
        clearTimeout(timer);
        resolveTask(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function normalizeTurnContexts(value: unknown): PluginTurnContext[] {
  if (!Array.isArray(value)) return [];
  const contexts: PluginTurnContext[] = [];
  let total = 0;
  for (const item of value) {
    if (contexts.length >= MAX_CONTEXTS_PER_PLUGIN) break;
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const content =
      typeof raw['content'] === 'string' ? raw['content'].trim() : '';
    if (!content) continue;
    const title =
      (typeof raw['title'] === 'string' ? raw['title'].trim() : '') || '上下文';
    const source =
      typeof raw['source'] === 'string' && raw['source'].trim()
        ? raw['source'].trim()
        : undefined;
    const remaining = MAX_PLUGIN_CONTEXT_CHARS - total;
    if (remaining <= 0) break;
    const clipped = content.slice(0, Math.min(MAX_CONTEXT_CHARS, remaining));
    total += clipped.length;
    contexts.push({
      title: title.slice(0, 160),
      content: clipped,
      ...(source ? { source: source.slice(0, 120) } : {}),
    });
  }
  return contexts;
}

/** 候选目录必须位于插件自己的数据目录内，避免运行时技能越过作用域。 */
function isWithin(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function hasSkillMarkdown(dir: string): boolean {
  try {
    if (existsSync(join(dir, 'SKILL.md'))) return true;
    return readdirSync(dir, { withFileTypes: true }).some(
      (entry) =>
        entry.isDirectory() && existsSync(join(dir, entry.name, 'SKILL.md')),
    );
  } catch {
    return false;
  }
}

export class PluginManager {
  private credentialPort: ProviderCredentialPort | null = null;
  private viewPort: ViewProjection | null = null;
  private agentPort: AgentSessionPort | null = null;
  /** 插件上下文的取数面：与助手 / 页面同源。 */
  private readonly access: TransportAccess;

  /** 组合根绑定凭证端口；未绑定或未声明时插件调用一律拒绝。 */
  bindCredentials(port: ProviderCredentialPort | null): void {
    this.credentialPort = port;
  }

  /** 组合根绑定壳层标签端口；未绑定时插件看不到任何标签。 */
  bindViews(port: ViewProjection | null): void {
    this.viewPort = port;
  }

  /** 组合根绑定智能体会话端口；未绑定时插件拿不到轨迹与模型补全。 */
  bindAgent(port: AgentSessionPort | null): void {
    this.agentPort = port;
  }

  /** 插件密钥域：API 只认 `plugin:<id>`，插件拿不到别人的域。 */
  private vaultScopeFor(pluginId: string): PluginSecrets {
    const scope = this.options.vault?.forPlugin(pluginId);
    return {
      availability: () =>
        scope?.availability() ?? {
          available: false,
          reason: '密钥服务不可用',
        },
      get: async (key) => (scope ? await scope.get(key) : null),
      set: async (key, value) => {
        if (!scope) throw new Error('密钥服务不可用');
        await scope.set(key, value);
      },
    };
  }

  /** 能力权限门：清单必须先申请，且用户在插件列表里打开对应开关。 */
  private assertPermission(
    pkg: PluginPackage,
    permission: PluginPermissionType,
    label: string,
  ): void {
    const declared = (pkg.manifest.permissions ?? []).some(
      (item) => item.type === permission,
    );
    if (!declared) {
      throw new CallFailure(
        'denied',
        `插件未声明「${label}」权限：${pkg.manifest.id}`,
      );
    }
    if (!this.options.permissions?.isGranted(pkg.manifest.id, permission)) {
      const name = pkg.manifest.label ?? pkg.manifest.id;
      throw new CallFailure(
        'denied',
        `「${name}」未获得「${label}」权限，请在插件管理中开启`,
      );
    }
  }

  /** 清单声明的供应商白名单：插件只能写自己声明的 provider。 */
  private credentialsFor(pkg: PluginPackage): PluginCredentials {
    const declared = new Set(pkg.manifest.credentials ?? []);
    const port = (): ProviderCredentialPort => {
      if (!this.credentialPort) {
        throw new CallFailure('failed', '凭证服务不可用');
      }
      return this.credentialPort;
    };
    const guard = (providerId: string): void => {
      if (!declared.has(providerId)) {
        throw new CallFailure(
          'denied',
          `插件未声明凭证权限：${pkg.manifest.id} → ${providerId}`,
        );
      }
    };
    return {
      write: async (providerId, input) => {
        guard(providerId);
        await port().write(providerId, input);
      },
      clear: async (providerId) => {
        guard(providerId);
        await port().clear(providerId);
      },
    };
  }

  private readonly registrations = new Map<string, PluginRegistration>();
  private readonly scopes = new Map<string, PluginScope>();
  private readonly settings = new Map<string, Record<string, unknown>>();
  private readonly settingsListeners = new Map<
    string,
    Set<(next: unknown) => void>
  >();
  /** pluginId → setting key → 值变化回调。 */
  private readonly keyListeners = new Map<
    string,
    Map<string, Set<(value: unknown) => void>>
  >();
  private readonly eventsResources = new Map<string, Resource>();
  private readonly settingsResources = new Map<string, Resource>();

  constructor(
    private readonly registry: DomainRegistry,
    private readonly transport: TransportRouter,
    private readonly options: PluginManagerOptions = {},
  ) {
    this.access = new TransportAccess(this.transport);
  }

  /** 激活期登记：把贡献注册成一个 Biz 域；生命周期归 DomainRegistry。 */
  register(pkg: PluginPackage, contribution: PluginContribution): void {
    const id = pkg.manifest.id;
    const domainName = pkg.manifest.id;
    // Biz 命令地址固定为 <domain>/<domain>/<action>：CLI 只有 domain 与 action，
    // 具体的 ref 放进入参，由域自己解释。
    const commandResource = domainName;
    // 技能门看真实装好的 SKILL.md，不信任清单自述；声明了运行时技能目录的插件
    // 也算有技能（目录本身要等按工作区声明后才能确认）。
    const ownerHasSkills =
      (pkg.manifest.skills ?? []).some((dir) =>
        existsSync(join(pkg.root, dir, 'SKILL.md')),
      ) || typeof contribution.lifecycle?.runtimeSkillPaths === 'function';

    if (!this.settings.has(id)) {
      this.settings.set(id, this.options.store?.readSettings(id) ?? {});
    }

    // 列表 id 全局唯一：冲突在登记任何东西之前拒绝，避免半成品。
    for (const group of contribution.resourceGroups ?? []) {
      if (this.options.resources?.registry.has(group.definition.id)) {
        throw new Error(`资源组重复：${group.definition.id}`);
      }
    }

    try {
      this.registry.registerModule({
        id,
        attach: (registry) => {
          const domain = registry.define(domainName);
          if (!domain.resourceOf(commandResource)) {
            domain.resource(commandResource);
          }

          // 页面 SDK 的 page.settings.watch / set 使用 <domain>/settings。
          const settings = domain.resource('settings');
          settings.snapshot(() => this.settings.get(id) ?? {});
          settings.command('set', {
            summary: '更新插件设置',
            args: {},
            ownerType: 'plugin',
            // 插件命令默认不进助手；设置写入只供插件页面调用。
            // 插件命令不带 agentExposure 时按 deny 处理。
            agentExposed: false,
            run: (input) => {
              const next = this.applySettings(id, input);
              settings.publish();
              return next;
            },
          });
          this.settingsResources.set(id, settings);

          if (contribution.events) {
            const events = domain.resource('events');
            events.snapshot(() => ({ ready: true }));
            this.eventsResources.set(id, events);
          }

          for (const [name, adapter] of Object.entries(
            contribution.resources,
          )) {
            if (!domain.resourceOf(name)) domain.resource(name);
            this.transport.register(
              domainName,
              adapter,
              pkg.manifest.claims ?? [],
            );
          }

          for (const [key, command] of Object.entries(contribution.commands)) {
            const dot = key.indexOf('.');
            const action = dot < 0 ? key : key.slice(dot + 1);
            const decl = { summary: command.summary, args: command.args ?? {} };
            const agentExposure = exposureOf(command);
            // agent:false 优先，maxGrant 无意义，统一按缺省值记录。
            const maxGrant =
              agentExposure === 'deny'
                ? 'always'
                : normalizeMaxGrant(command.expose?.maxGrant);
            registry.declareCommand({
              address: { domain: domainName, resource: commandResource },
              action,
              decl,
              owner: id,
              ownerType: 'plugin',
              agentExposure,
              maxGrant,
              ownerHasSkills,
              commandSignature: commandSignatureOf(
                decl,
                agentExposure,
                maxGrant,
              ),
              pluginVersion: pkg.version,
              run: (input, ctx) =>
                command.run(
                  input as PluginCommandInput,
                  this.contextOf(pkg, ctx),
                ),
            });
          }
        },
      });
    } catch (error) {
      // setup 失败：撤销已登记的数据适配器，域由 registry 自己回滚。
      this.transport.revoke(domainName);
      this.settingsResources.delete(id);
      this.eventsResources.delete(id);
      throw error;
    }

    for (const group of contribution.resourceGroups ?? []) {
      this.options.resources?.registry.register(
        group.definition,
        async (ctx) => [
          await resolvePluginResourceGroup(group, ctx, this.transport),
        ],
        id,
      );
    }

    this.scopes.set(id, this.createScope(pkg));
    this.registrations.set(id, { package: pkg, contribution });
  }

  /** 域已在注册表中登记，这里只触发热激活。 */
  activate(pluginId: string): Promise<void> {
    const registration = this.registrations.get(pluginId);
    if (!registration) return Promise.resolve();
    return this.registry.activate(registration.package.manifest.id);
  }

  /** 激活完成后的收尾：运行时已就绪，重算该插件声明的资源组。 */
  touchResources(pluginId: string): void {
    this.options.resources?.registry.touch(pluginId);
  }

  /** 激活期作用域：只在注册成功后存在，撤销时失效。 */
  scopeOf(pluginId: string): PluginScope | null {
    return this.scopes.get(pluginId) ?? null;
  }

  /** 热卸载：停止并撤销资源、命令与页面注册。 */
  async revoke(pluginId: string): Promise<void> {
    const registration = this.registrations.get(pluginId);
    await this.registry.revoke(pluginId);
    this.transport.revoke(registration?.package.manifest.id ?? pluginId);
    this.options.resources?.registry.revokeOwner(pluginId);
    this.registrations.delete(pluginId);
    this.scopes.delete(pluginId);
    this.settings.delete(pluginId);
    this.settingsListeners.delete(pluginId);
    this.keyListeners.delete(pluginId);
    this.settingsResources.delete(pluginId);
    this.eventsResources.delete(pluginId);
  }

  get(pluginId: string): PluginRegistration | undefined {
    return this.registrations.get(pluginId);
  }

  list(): PluginRegistration[] {
    return [...this.registrations.values()];
  }

  /** 已激活插件声明的技能目录；只返回真实存在的目录。 */
  skillPaths(workspaceId?: string): string[] {
    return this.skillSources(workspaceId).map((source) => source.path);
  }

  /**
   * 技能来源 = 清单静态技能目录 + 插件按工作区声明的运行时技能目录。
   * 运行时目录必须位于插件自己的数据目录内，且真实包含 SKILL.md。
   */
  skillSources(workspaceId?: string): Array<{
    pluginId: string;
    pluginName: string;
    path: string;
  }> {
    const paths: Array<{
      pluginId: string;
      pluginName: string;
      path: string;
    }> = [];
    for (const { package: pkg, contribution } of this.registrations.values()) {
      const pluginId = pkg.manifest.id;
      const pluginName = pkg.manifest.label ?? pluginId;
      for (const dir of pkg.manifest.skills ?? []) {
        const path = join(pkg.root, dir);
        if (!existsSync(join(path, 'SKILL.md'))) continue;
        paths.push({ pluginId, pluginName, path });
      }
      if (!workspaceId) continue;
      const scope = this.scopes.get(pluginId);
      const runtimePaths = contribution.lifecycle?.runtimeSkillPaths;
      if (!scope || !runtimePaths || !scope.dataDir) continue;
      let dirs: string[] = [];
      try {
        dirs = runtimePaths.call(contribution.lifecycle, workspaceId, scope);
      } catch (error) {
        scope.log.warn(`运行时技能目录读取失败：${messageOf(error)}`);
        continue;
      }
      for (const dir of Array.isArray(dirs) ? dirs : []) {
        if (typeof dir !== 'string' || !dir) continue;
        if (!isWithin(scope.dataDir, dir)) {
          scope.log.warn(`运行时技能目录必须在插件数据目录内：${dir}`);
          continue;
        }
        const path = resolve(dir);
        if (!hasSkillMarkdown(path)) continue;
        if (
          paths.some((item) => item.pluginId === pluginId && item.path === path)
        )
          continue;
        paths.push({ pluginId, pluginName, path });
      }
    }
    return paths;
  }

  /** 技能来源 → 插件身份；用于 skills 投影归因。 */
  skillOwner(
    source: string,
    workspaceId?: string,
  ): { id: string; label: string } | null {
    const normalized = source.replace(/\\/g, '/');
    for (const item of this.skillSources(workspaceId)) {
      const root = item.path.replace(/\\/g, '/');
      if (normalized === root || normalized.startsWith(`${root}/`)) {
        return { id: item.pluginId, label: item.pluginName };
      }
    }
    return null;
  }

  /** 回合开始前：并行询问各插件要注入本轮的系统上下文。 */
  async beforeTurn(input: PluginTurnStart): Promise<
    Array<{
      pluginId: string;
      pluginName: string;
      contexts: PluginTurnContext[];
    }>
  > {
    const results: Array<{
      pluginId: string;
      pluginName: string;
      contexts: PluginTurnContext[];
    }> = [];
    await Promise.all(
      [...this.registrations.entries()].map(
        async ([pluginId, registration]) => {
          const hook = registration.contribution.agent?.beforeTurn;
          const scope = this.scopes.get(pluginId);
          if (!hook || !scope) return;
          const pluginName = registration.package.manifest.label ?? pluginId;
          try {
            const value = await withTimeout(
              Promise.resolve().then(() => hook({ ...input }, scope)),
              BEFORE_TURN_TIMEOUT_MS,
            );
            const contexts = normalizeTurnContexts(value);
            if (contexts.length > 0) {
              results.push({ pluginId, pluginName, contexts });
            }
          } catch (error) {
            scope.log.warn(`beforeTurn 失败：${messageOf(error)}`);
          }
        },
      ),
    );
    return results.sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  }

  /** 回合结束后：只通知，不阻塞收尾；插件异常只记日志。 */
  afterTurn(event: PluginTurnEnd): void {
    for (const [pluginId, registration] of this.registrations) {
      const hook = registration.contribution.agent?.afterTurn;
      const scope = this.scopes.get(pluginId);
      if (!hook || !scope) continue;
      void Promise.resolve()
        .then(() => hook({ ...event }, scope))
        .catch((error: unknown) => {
          createLog(`plugin:${pluginId}`).warn(
            `afterTurn 失败：${messageOf(error)}`,
          );
        });
    }
  }

  /** 页面路由用的插件身份投影。 */
  plugin(pluginId: string): { id: string; label: string } | null {
    const pkg = this.registrations.get(pluginId)?.package;
    return pkg
      ? {
          id: pkg.manifest.id,
          label: pkg.manifest.label ?? pkg.manifest.id,
        }
      : null;
  }

  /** ref → 认领插件；冲突按 claims.priority 取最高。 */
  pluginOfRef(ref: string): { id: string; label: string } | null {
    let best: { pkg: PluginPackage; priority: number } | null = null;
    for (const { package: pkg } of this.registrations.values()) {
      for (const claim of pkg.manifest.claims ?? []) {
        if (!matchesClaim(ref, claim)) continue;
        const priority = claim.priority ?? 0;
        if (!best || priority > best.priority) {
          best = { pkg, priority };
        }
      }
    }
    return best
      ? {
          id: best.pkg.manifest.id,
          label: best.pkg.manifest.label ?? best.pkg.manifest.id,
        }
      : null;
  }

  resolve(address: string): Target | null {
    const parsed = parseAddress(address);
    return parsed ? this.registry.resolve(parsed) : null;
  }

  dispatchCommand(
    address: Address,
    action: string,
    input: CommandInput,
    ctx: CommandContext,
  ): Promise<CallResult> {
    return this.registry.dispatchCommand(address, action, input, ctx);
  }

  changed(ref: string, type: ChangeType): void {
    this.registry.changed(ref, type);
  }

  private applySettings(
    pluginId: string,
    patch: Record<string, unknown>,
  ): Record<string, unknown> {
    const previous = this.settings.get(pluginId) ?? {};
    const next = { ...previous, ...patch };
    delete next['ref'];
    this.settings.set(pluginId, next);
    this.options.store?.writeSettings(pluginId, next);
    for (const listener of this.settingsListeners.get(pluginId) ?? []) {
      listener(next);
    }
    for (const [key, listeners] of this.keyListeners.get(pluginId) ?? []) {
      if (Object.is(previous[key], next[key])) continue;
      for (const listener of listeners) listener(next[key]);
    }
    return next;
  }

  /** 单个设置键的变化：只在值真正改变时回调。 */
  private watchSetting<T>(
    pluginId: string,
    key: string,
    callback: (next: T) => void,
  ): () => void {
    let byKey = this.keyListeners.get(pluginId);
    if (!byKey) {
      byKey = new Map();
      this.keyListeners.set(pluginId, byKey);
    }
    let listeners = byKey.get(key);
    if (!listeners) {
      listeners = new Set();
      byKey.set(key, listeners);
    }
    const target = listeners;
    const listener = (next: unknown): void => callback(next as T);
    target.add(listener);
    return () => {
      target.delete(listener);
      if (target.size === 0) byKey.delete(key);
    };
  }

  settingsOf(pluginId: string): PluginSettings {
    if (!this.settings.has(pluginId)) {
      this.settings.set(
        pluginId,
        this.options.store?.readSettings(pluginId) ?? {},
      );
    }
    return {
      get: <T>() => (this.settings.get(pluginId) ?? {}) as T,
      watch: <T>(callback: (next: T) => void) => {
        let listeners = this.settingsListeners.get(pluginId);
        if (!listeners) {
          listeners = new Set();
          this.settingsListeners.set(pluginId, listeners);
        }
        const target = listeners;
        const listener = (next: unknown): void => callback(next as T);
        target.add(listener);
        return () => {
          target.delete(listener);
        };
      },
    };
  }

  /**
   * 插件自己的标签投影：列表与事件都按 pluginId 过滤，别的插件与系统页不可见。
   * 订阅先给全量快照再给增量，处理器永远从完整状态起步。
   */
  private viewsFor(pluginId: string): PluginViews {
    const port = this.viewPort;
    const mine = (view: PluginView): boolean =>
      parsePluginUrl(view.url ?? '')?.id === pluginId;
    return {
      list: () => (port?.list() ?? []).filter(mine),
      onEvent: (handler) => {
        if (!port) return () => undefined;
        // 先订阅再取快照：两步之间没有让出事件循环，不会漏事件也不会重复。
        const off = port.on((events) => {
          const batch: PluginViewEvent[] = [];
          for (const event of events) {
            if (event.type === 'windowClosed') {
              // 整窗关闭只给本插件留下的标签：别人的标签不外泄。
              const own = event.views.filter(mine);
              if (own.length) batch.push({ ...event, views: own });
            } else if (mine(event.view)) {
              batch.push(event);
            }
          }
          if (batch.length) handler(batch);
        });
        const opened: PluginViewEvent[] = port
          .list()
          .filter(mine)
          .map((view) => ({ type: 'opened', view }));
        if (opened.length) handler(opened);
        return off;
      },
    };
  }

  /** 激活期作用域：跨命令、跨后台任务的全局上下文。 */
  private createScope(pkg: PluginPackage): PluginScope {
    const id = pkg.manifest.id;
    const log = createLog(`plugin:${id}`);
    return {
      pluginId: id,
      dataDir: this.options.store?.dataRootOf(id) ?? '',
      tempDir: this.options.store?.tempDirOf(id) ?? '',
      settings: {
        get: <T>(key: string, fallback: T): T => {
          const current = this.settings.get(id) ?? {};
          return key in current ? (current[key] as T) : fallback;
        },
        set: (patch) => {
          this.applySettings(id, patch);
          this.settingsResources.get(id)?.publish();
        },
        watch: <T>(key: string, callback: (next: T) => void) =>
          this.watchSetting(id, key, callback),
      },
      credentials: this.credentialsFor(pkg),
      secrets: this.vaultScopeFor(id),
      events: {
        emit: (name, data) => {
          const resource = this.eventsResources.get(id);
          if (!resource) {
            log.warn(`未声明事件通道，忽略事件：${name}`);
            return;
          }
          resource.event(name, data);
        },
      },
      files: {
        resolveInput: (token) => {
          if (!this.options.files) throw new Error('文件服务不可用');
          return this.options.files.resolveInput(id, token);
        },
        resolveSave: (token) => {
          if (!this.options.files) throw new Error('文件服务不可用');
          return this.options.files.resolveSave(id, token);
        },
      },
      pages: {
        open: async (input = {}) => {
          const port = this.options.openPage;
          if (!port) throw new Error('页面能力未接入');
          // 目标插件固定为当前 scope 的归属，插件无法伪造其他插件 id。
          await port(id, input);
        },
      },
      views: this.viewsFor(id),
      sessions: {
        messages: async (workspaceId, sessionId, options) => {
          this.assertPermission(pkg, 'sessions', '会话读取');
          if (!this.agentPort) {
            throw new CallFailure('failed', '智能体会话服务不可用');
          }
          return this.agentPort.trace(workspaceId, sessionId, options);
        },
        messagesPage: async (workspaceId, sessionId, options) => {
          this.assertPermission(pkg, 'sessions', '会话读取');
          if (!this.agentPort) {
            throw new CallFailure('failed', '智能体会话服务不可用');
          }
          return this.agentPort.tracePage(workspaceId, sessionId, options);
        },
        list: async (workspaceId) => {
          this.assertPermission(pkg, 'sessions', '会话读取');
          if (!this.agentPort) {
            throw new CallFailure('failed', '智能体会话服务不可用');
          }
          return this.agentPort.listSessions(workspaceId);
        },
      },
      model: {
        complete: async (input) => {
          this.assertPermission(pkg, 'ai', 'AI 模型调用');
          if (!this.agentPort) {
            throw new CallFailure('failed', '智能体模型服务不可用');
          }
          if (!input || typeof input.prompt !== 'string') {
            throw new CallFailure('invalid', '缺少 prompt');
          }
          const normalized: PluginModelCompleteInput = {
            prompt: input.prompt,
            ...(typeof input.system === 'string'
              ? { system: input.system }
              : {}),
            ...(typeof input.provider === 'string'
              ? { provider: input.provider }
              : {}),
            ...(typeof input.modelId === 'string'
              ? { modelId: input.modelId }
              : {}),
            ...(typeof input.thinkingLevel === 'string' &&
            PLUGIN_THINKING_LEVELS.has(input.thinkingLevel)
              ? {
                  thinkingLevel:
                    input.thinkingLevel as PluginModelThinkingLevel,
                }
              : {}),
            ...(typeof input.timeoutMs === 'number'
              ? { timeoutMs: input.timeoutMs }
              : {}),
          };
          return this.agentPort.complete(normalized);
        },
      },
      skills: {
        refresh: async (workspaceId) => {
          if (!this.agentPort) {
            throw new CallFailure('failed', '智能体技能服务不可用');
          }
          await this.agentPort.refreshSkills(id, workspaceId);
        },
      },
      log,
    };
  }

  private contextOf(pkg: PluginPackage, ctx: CommandContext): PluginContext {
    const id = pkg.manifest.id;
    return {
      fs: {
        read: (ref) => this.transport.readBytes(ref),
        write: (ref, bytes) => this.transport.writeBytes(ref, bytes),
      },
      access: this.access,
      settings: this.settingsOf(id),
      credentials: this.credentialsFor(pkg),
      origin: pluginOriginOf(ctx.origin),
      changed: (ref, type) => ctx.changed(ref, type),
      log: createLog(`plugin:${id}`),
    };
  }
}

/** 插件只需要知道来源类型与工作区 / 会话定位，不暴露窗口、视图等宿主细节。 */
function pluginOriginOf(origin: Origin): PluginCommandOrigin {
  if (origin.type === 'tool') {
    return {
      type: 'tool',
      ...(origin.workspaceId ? { workspaceId: origin.workspaceId } : {}),
      ...(origin.sessionId ? { sessionId: origin.sessionId } : {}),
    };
  }
  if (origin.type === 'view') {
    return {
      type: 'view',
      ...(origin.workspaceId ? { workspaceId: origin.workspaceId } : {}),
    };
  }
  return { type: 'service' };
}
