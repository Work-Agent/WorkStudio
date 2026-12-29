import type { CaseTag, E2ECase } from './contract.ts';
import browserOpen from '../cases/browser-open.ts';
import browserLinks from '../cases/browser-links.ts';
import browserRedirect from '../cases/browser-redirect.ts';
import dialogOverlay from '../cases/dialog-overlay.ts';
import navigation from '../cases/navigation.ts';
import pathDisplay from '../cases/path-display.ts';
import pluginEntry from '../cases/plugin-entry.ts';
import settingsOpen from '../cases/settings-open.ts';
import snapshotsOpen, {
  captureCase as snapshotsCapture,
} from '../cases/snapshots-open.ts';
import snapshotsCrawl from '../cases/snapshots-crawl.ts';
import snapshotsCrawlLogin from '../cases/snapshots-crawl-login.ts';
import snapshotsCrawlSpa from '../cases/snapshots-crawl-spa.ts';
import snapshotsCrawlSpaLogin from '../cases/snapshots-crawl-spa-login.ts';
import snapshotsRecrawl from '../cases/snapshots-recrawl.ts';
import snapshotsCrawlMenu from '../cases/snapshots-crawl-menu.ts';
import settingsSidebar from '../cases/settings-sidebar.ts';
import siteOpen from '../cases/site-open.ts';
import tabs from '../cases/tabs.ts';
import tabsIdentity from '../cases/tabs-identity.ts';
import tabsRail from '../cases/tabs-rail.ts';
import themeToggle from '../cases/theme-toggle.ts';
import settingsStorage from '../cases/settings-storage.ts';
import browserAutomation from '../cases/browser-automation.ts';
import browserIframe from '../cases/browser-iframe.ts';
import pluginSkills from '../cases/plugin-skills.ts';
import shellCapture from '../cases/shell-capture.ts';
import pluginSave from '../cases/plugin-save.ts';
import pluginContent from '../cases/plugin-content.ts';
import assistantSessions from '../cases/assistant-sessions.ts';
import assistantTabs from '../cases/assistant-tabs.ts';
import pluginInstall from '../cases/plugin-install.ts';
import pluginCatalog from '../cases/plugin-catalog.ts';
import pluginRegistry from '../cases/plugin-registry.ts';
import sidebarResize from '../cases/sidebar-resize.ts';
import sidebarSearch from '../cases/sidebar-search.ts';
import agentOauth from '../cases/agent-oauth.ts';
import agentModels from '../cases/agent-models.ts';
import agentCredentials from '../cases/agent-credentials.ts';
import agentSecretDomains from '../cases/agent-secret-domains.ts';
import agentLoginPage from '../cases/agent-login-page.ts';
import dialogSelect from '../cases/dialog-select.ts';
import settingsPreferences from '../cases/settings-preferences.ts';
import pluginLifecycle from '../cases/plugin-lifecycle.ts';
import assistantFloating from '../cases/assistant-floating.ts';
import layoutPersist from '../cases/layout-persist.ts';
import workspaceSwitch from '../cases/workspace-switch.ts';
import settingsCards from '../cases/settings-cards.ts';
import workspaceRegistry from '../cases/workspace-registry.ts';
import notices from '../cases/notices.ts';
import noticesReplay from '../cases/notices-replay.ts';
import dialogInput from '../cases/dialog-input.ts';
import tabsActions from '../cases/tabs-actions.ts';
import panelToggle from '../cases/panel-toggle.ts';
import windowDefaults from '../cases/window-defaults.ts';
import viewLifecycle from '../cases/view-lifecycle.ts';
import welcome from '../cases/welcome.ts';
import assistantBridge from '../cases/assistant-bridge.ts';
import settingsModels from '../cases/settings-models.ts';
import tabsBulk from '../cases/tabs-bulk.ts';
import tabsCloseOthers from '../cases/tabs-close-others.ts';
import resourcesDiagnostics from '../cases/resources-diagnostics.ts';
import resourcesPluginGroups from '../cases/resources-plugin-groups.ts';
import resourcesCite from '../cases/resources-cite.ts';
import settingsBinding from '../cases/settings-binding.ts';
import assistantThinking from '../cases/assistant-thinking.ts';
import assistantModels from '../cases/assistant-models.ts';
import agentResources from '../cases/agent-resources.ts';
import settingsAppearance from '../cases/settings-appearance.ts';
import newPageTheme from '../cases/new-page-theme.ts';
import settingsAddress from '../cases/settings-address.ts';
import listSidebar from '../cases/list-sidebar.ts';
import agentWorkspace from '../cases/agent-workspace.ts';
import agentSessions from '../cases/agent-sessions.ts';
import agentAsk from '../cases/agent-ask.ts';
import assistantAttachments from '../cases/assistant-attachments.ts';
import fileActions from '../cases/file-actions.ts';

export const cases: readonly E2ECase[] = [
  windowDefaults,
  panelToggle,
  navigation,
  browserOpen,
  browserAutomation,
  browserIframe,
  browserLinks,
  browserRedirect,
  siteOpen,
  dialogOverlay,
  dialogInput,
  dialogSelect,
  notices,
  noticesReplay,
  settingsOpen,
  snapshotsOpen,
  snapshotsCapture,
  snapshotsCrawl,
  snapshotsCrawlLogin,
  snapshotsCrawlSpa,
  snapshotsCrawlSpaLogin,
  snapshotsRecrawl,
  snapshotsCrawlMenu,
  settingsSidebar,
  tabs,
  tabsIdentity,
  tabsRail,
  tabsActions,
  viewLifecycle,
  pathDisplay,
  pluginEntry,
  pluginLifecycle,
  pluginInstall,
  pluginCatalog,
  pluginRegistry,
  sidebarResize,
  sidebarSearch,
  agentOauth,
  agentModels,
  agentCredentials,
  agentSecretDomains,
  agentLoginPage,
  pluginContent,
  pluginSave,
  pluginSkills,
  welcome,
  assistantBridge,
  assistantSessions,
  assistantTabs,
  settingsModels,
  tabsBulk,
  tabsCloseOthers,
  resourcesDiagnostics,
  resourcesPluginGroups,
  resourcesCite,
  settingsBinding,
  assistantThinking,
  assistantModels,
  agentResources,
  settingsAppearance,
  settingsPreferences,
  settingsStorage,
  settingsCards,
  workspaceRegistry,
  listSidebar,
  agentWorkspace,
  agentSessions,
  agentAsk,
  workspaceSwitch,
  layoutPersist,
  shellCapture,
  themeToggle,
  newPageTheme,
  settingsAddress,
  assistantFloating,
  assistantAttachments,
  fileActions,
];

export interface CaseFilter {
  id?: string;
  tag?: CaseTag;
  grep?: string;
  all?: boolean;
}

export function selectCases(
  filter: CaseFilter,
  options: { allowMutating?: boolean } = {},
): E2ECase[] {
  const needle = filter.grep?.trim();
  return cases.filter((testCase) => {
    const tags = testCase.tags ?? [];
    if (filter.id && testCase.id !== filter.id) return false;
    if (filter.tag && !tags.includes(filter.tag)) return false;
    if (needle && !`${testCase.id} ${testCase.title}`.includes(needle)) {
      return false;
    }
    // dev 运行器永远不跑 Playwright 独占用例。
    if (tags.includes('playwright-only')) return false;
    if (!options.allowMutating && tags.includes('mutating')) return false;
    return true;
  });
}
