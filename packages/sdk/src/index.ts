/**
 * @work-studio/sdk
 *
 * 插件作者只需要两个入口：
 *   - 引擎：`definePlugin` / `locator` / 契约类型
 *   - 页面：`import '@work-studio/sdk/global'`，直接使用 window.workStudio
 */
export type {
  CallError,
  CallErrorCode,
  CallResult,
  ChangeType,
  CommandDenialDetails,
  CommandDenialReason,
  DomainUpdate,
  FileToken,
  WorkStudioBridge,
} from './bridge.ts';
export type { ResourceAccess } from './access.ts';
export type {
  ArgDisplay,
  ArgSpec,
  CommandDecl,
  CommandDescriptor,
} from './command.ts';
export type { GrantScope } from './grant.ts';
export type {
  Log,
  PluginCommandOrigin,
  PluginContext,
  PluginFs,
  PluginSettings,
} from './context.ts';
export type {
  PluginCredentials,
  ProviderCredentialInput,
} from './credentials.ts';
export type {
  PluginCommand,
  PluginCommandExposure,
  PluginCommandInput,
  PluginContribution,
  PluginLifecycle,
} from './contribution.ts';
export type {
  PluginResourceGroup,
  ResourceActionRequest,
  ResourceActionSpec,
  ResourceChildrenRequest,
  ResourceContext,
  ResourceFieldSpec,
  ResourceForest,
  ResourceGroup,
  ResourceGroupDefinition,
  ResourceNode,
  ResourceSection,
  ResourceSource,
  ResourceSourceScope,
} from './resource-tree.ts';
export type {
  PluginCatalogView,
  PluginPermissionView,
  PluginRegistryEntry,
  PluginRegistrySnapshot,
  PluginRegistryState,
  PluginTaskView,
} from './plugin-registry.ts';
export type {
  PluginPermissionRequest,
  PluginPermissionType,
  WorkStudioManifest,
} from './manifest.ts';
export { isPluginPermissionType, PLUGIN_PERMISSION_TYPES } from './manifest.ts';
export type {
  Claim,
  Entry,
  Item,
  ListOptions,
  Locator,
  OpenTarget,
  ReadOptions,
  ResourceAdapter,
  ResourceRoot,
} from './resource.ts';
export type {
  PluginEvents,
  PluginFiles,
  PluginScope,
  PluginScopeSettings,
  PluginSecrets,
  SecretsAvailability,
} from './scope.ts';
export type {
  PluginAgentHooks,
  PluginModel,
  PluginModelCompleteInput,
  PluginModelThinkingLevel,
  PluginRuntimeSkillPaths,
  PluginSessionSummary,
  PluginSessions,
  PluginSkills,
  PluginTraceBlock,
  PluginTraceMessage,
  PluginTracePage,
  PluginTracePageOptions,
  PluginTraceReadOptions,
  PluginTurnContext,
  PluginTurnEnd,
  PluginTurnEndReason,
  PluginTurnStart,
} from './session.ts';
export type {
  PluginPageOpenInput,
  PluginPageSurface,
  PluginPages,
} from './pages.ts';
export type {
  PluginView,
  PluginViewChange,
  PluginViewCloseReason,
  PluginViewEvent,
  PluginViews,
  PluginViewType,
} from './views.ts';
export { locator } from './command.ts';
export { definePlugin } from './contribution.ts';
