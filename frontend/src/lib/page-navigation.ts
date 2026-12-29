import { useLayoutEffect } from "react";
import { useAppStore } from "../stores";
import type { AppStore } from "../stores/types";
import { closeAutomations, getAutomationsPageState, openAutomations, useAutomationsPageState } from "./automations-navigation";
import { currentNewConversationOptions } from "./new-conversation";
import { workspaceRootsEqual } from "./workspace-path";
import { handleInstructionsHistory, prepareComputerUseHistoryFocus } from "./settings-navigation";
import { canNavigateSettingsHistory } from "./shortcut-context";

export type NavigationRoot = "home" | "plugins" | "automations" | "projects" | "models";
type PageTarget =
  | { kind: "conversation" | "draft"; id: string }
  | { kind: "home"; options: ReturnType<typeof currentNewConversationOptions> }
  | { kind: "automations" | "projects" | "models" }
  | { kind: "settings"; tab: AppStore["settingsTab"]; browserSection: AppStore["browserSettingsSection"] }
  | { kind: "plugins"; tab: AppStore["skillsMarketplaceTab"]; plugin: string | null; category: string | null; returnTarget: AppStore["skillsMarketplaceReturnTarget"]; returnSettingsTab: AppStore["skillsMarketplaceReturnSettingsTab"] };
type PageHistory = { entries: PageTarget[]; index: number };
export interface PageNavigationState {
  activeRoot: NavigationRoot;
  roots: Partial<Record<NavigationRoot, PageHistory>>;
  areas?: Partial<Record<NavigationRoot, { target: PageTarget; departedAt: number | null }>>;
  pending: { root: NavigationRoot; index: number; target: PageTarget; fromRoot: NavigationRoot; from: PageTarget } | null;
}

const key = (target: PageTarget) => JSON.stringify(target);
const areaOf = (target: PageTarget): NavigationRoot | null => target.kind === "settings" ? null
  : target.kind === "conversation" || target.kind === "draft" ? "home" : target.kind;
function visitedAreas(navigation: PageNavigationState, page: PageTarget) {
  const area = areaOf(page), areas = { ...navigation.areas };
  for (const name of Object.keys(areas) as NavigationRoot[]) {
    if (name !== area && areas[name]!.departedAt === null) areas[name] = { ...areas[name]!, departedAt: Date.now() };
  }
  if (area) areas[area] = { target: page, departedAt: null };
  return areas;
}
function visiblePage(state: AppStore, automationsOpen: boolean): PageTarget {
  if (state.settingsOpen) return { kind: "settings", tab: state.settingsTab, browserSection: state.browserSettingsSection };
  if (state.modelsOpen) return { kind: "models" };
  if (automationsOpen) return { kind: "automations" };
  if (state.projectsOpen) return { kind: "projects" };
  if (state.skillsMarketplaceOpen) return { kind: "plugins", tab: state.skillsMarketplaceTab,
    plugin: state.skillsMarketplaceSelectedPluginId, category: state.skillsMarketplaceSelectedCategoryId, returnTarget: state.skillsMarketplaceReturnTarget,
    returnSettingsTab: state.skillsMarketplaceReturnSettingsTab };
  return workspacePage(state);
}

function workspacePage(state: AppStore): PageTarget {
  if (state.activeConversationDraftId && state.conversationDrafts[state.activeConversationDraftId]) return { kind: "draft", id: state.activeConversationDraftId };
  if (state.conversationId) return { kind: "conversation", id: state.conversationId };
  return { kind: "home", options: currentNewConversationOptions(state) };
}

function resolvedTarget(target: PageTarget, state: AppStore): PageTarget {
  const owner = target.kind === "draft" && state.conversationDrafts[target.id]?.conversationId;
  return owner ? { kind: "conversation", id: owner } : target;
}

function applyPage(target: PageTarget): PageTarget {
  const state = useAppStore.getState();
  if (target.kind === "settings" && target.tab === "computerUse" && state.skillsMarketplaceOpen
    && state.skillsMarketplaceReturnTarget === "settings" && state.skillsMarketplaceReturnSettingsTab === "computerUse"
    && state.skillsMarketplaceSelectedPluginId) {
    prepareComputerUseHistoryFocus(state.skillsMarketplaceSelectedPluginId);
  }
  if (target.kind === "automations") openAutomations();
  else closeAutomations();
  useAppStore.setState({
    settingsOpen: target.kind === "settings",
    settingsReturnPlugins: null,
    modelsOpen: target.kind === "models",
    ...(target.kind === "models" ? { commandPaletteOpen: false, quickOpenVisible: false, shortcutsHelpOpen: false,
      liveArtifactsOpen: false, agentEditorOpen: false } : {}),
    ...(target.kind === "settings" ? { settingsTab: target.tab, browserSettingsSection: target.browserSection } : {}),
    projectsOpen: target.kind === "projects",
    skillsMarketplaceOpen: target.kind === "plugins",
    ...(target.kind === "plugins" ? { skillsMarketplaceTab: target.tab, skillsMarketplaceSelectedPluginId: target.plugin,
      skillsMarketplaceSelectedCategoryId: target.category, skillsMarketplaceReturnTarget: target.returnTarget,
      skillsMarketplaceReturnSettingsTab: target.returnSettingsTab } : {}),
  });
  if (target.kind === "conversation") state.requestConversationSwitch(target.id);
  if (target.kind === "draft") state.selectConversationDraft(target.id);
  if (target.kind === "home") return { kind: "draft", id: state.startConversationDraft(target.options) };
  return target;
}

function requestPage(root: NavigationRoot, index: number, target: PageTarget) {
  const state = useAppStore.getState();
  const navigation = state.pageNavigation;
  const departing = navigation.roots[navigation.activeRoot];
  useAppStore.setState({ pageNavigation: { ...navigation, activeRoot: root, pending: {
    root, index, target: resolvedTarget(target, state), fromRoot: navigation.activeRoot,
    from: departing?.entries[departing.index] ?? visiblePage(state, getAutomationsPageState().open),
  } } });
  const requested = applyPage(resolvedTarget(target, state));
  if (target.kind === "home") useAppStore.setState(current => ({ pageNavigation: {
    ...current.pageNavigation, pending: { ...current.pageNavigation.pending!, target: requested },
  } }));
}

// The native Code titlebar can unmount HeaderBar while the editor changes
// owners. Keep the live workspace unless Home has a settings page to resume.
function modelsReturnTarget(state: AppStore): PageTarget {
  const home = state.pageNavigation.roots.home;
  const saved = home?.entries[home.index];
  if (!saved || (state.appMode === "code" && saved.kind !== "settings")) return workspacePage(state);
  return resolvedTarget(saved, state);
}

export function modelsReturnToChat(state: AppStore) {
  return state.modelsOpen && state.appMode !== "code" && modelsReturnTarget(state).kind === "conversation";
}

export function closeModelsPage() {
  const state = useAppStore.getState();
  const navigation = state.pageNavigation;
  if (!state.modelsOpen || state.pendingConversationSwitchId || navigation.pending) return;
  const home = navigation.roots.home;
  const target = modelsReturnTarget(state);
  if (home && key(target) !== key(workspacePage(state))) {
    requestPage("home", home.index, target);
    return;
  }
  // Keep the live draft and panel focus. Only the Home rail action forces cowork.
  useAppStore.setState({
    modelsOpen: false,
    pageNavigation: { ...navigation, activeRoot: "home", areas: visitedAreas(navigation, target) },
  });
}

/** Rail destinations resume their own route history (native MpDc), rather than pushing a global visit. */
export function visitNavigationRoot(root: NavigationRoot) {
  const state = useAppStore.getState();
  if (state.pendingConversationSwitchId) return;
  const saved = state.pageNavigation.roots[root];
  if (root === "home") state.setAppMode("cowork");
  if (root === "models") {
    const target: PageTarget = { kind: "models" };
    useAppStore.setState({ pageNavigation: { ...state.pageNavigation, activeRoot: root, pending: null,
      areas: visitedAreas(state.pageNavigation, target),
      roots: { ...state.pageNavigation.roots, [root]: saved ?? { entries: [target], index: 0 } } } });
    applyPage(target);
    return;
  }
  if (saved && root === state.pageNavigation.activeRoot) {
    const page = visiblePage(state, getAutomationsPageState().open);
    const area = state.pageNavigation.areas?.[root];
    // Native tY/oB reselect invokes the destination action; only other roots resume history.
    if (areaOf(page) !== root && area && (area.departedAt === null || Date.now() - area.departedAt < 480_000)) {
      applyPage(resolvedTarget(area.target, state));
    } else if (root === "home") {
      state.startConversationDraft(currentNewConversationOptions(state));
    } else applyPage(root === "plugins" ? { kind: "plugins", tab: "plugins", plugin: null, category: null, returnTarget: "app", returnSettingsTab: null } : { kind: root });
  }
  else if (saved) requestPage(root, saved.index, saved.entries[saved.index]);
  else {
    const target: PageTarget = root === "plugins" ? { kind: "plugins", tab: "plugins", plugin: null, category: null, returnTarget: "app", returnSettingsTab: null }
      : root === "home" ? state.activeConversationDraftId ? { kind: "draft", id: state.activeConversationDraftId }
        : state.conversationId ? { kind: "conversation", id: state.conversationId } : { kind: "home", options: currentNewConversationOptions(state) }
        : { kind: root };
    useAppStore.setState({ pageNavigation: { ...state.pageNavigation, activeRoot: root,
      areas: visitedAreas(state.pageNavigation, target),
      roots: { ...state.pageNavigation.roots, [root]: { entries: [target], index: 0 } } } });
    applyPage(target);
  }
}

// BaM2.X exits with replace:true. Keep the existing Back/Forward history around that visit.
export function closeTemporaryChatDraft(draftId: string) {
  const state = useAppStore.getState();
  const draft = state.conversationDrafts[draftId];
  if (state.activeConversationDraftId !== draftId || !draft?.ephemeral || draft.materializing
    || state.conversationId || state.pendingConversationSwitchId || state.pageNavigation.pending) return;
  const { activeRoot: root, roots } = state.pageNavigation;
  const history = roots[root];
  const prior = history && history.entries[history.index - 1];
  const ordinary = prior?.kind === "draft" ? state.conversationDrafts[prior.id] : null;
  if (ordinary && !ordinary.ephemeral && !ordinary.conversationId && !ordinary.materializing
    && workspaceRootsEqual(ordinary.workspaceRoot, draft.workspaceRoot)) {
    state.selectConversationDraft(ordinary.id);
  } else {
    state.startConversationDraft({ ...currentNewConversationOptions(state), sidebarSectionId: draft.sidebarSectionId });
  }
  const current = useAppStore.getState();
  const page = visiblePage(current, getAutomationsPageState().open);
  const entry = history?.entries[history.index];
  if (!history || entry?.kind !== "draft" || entry.id !== draftId || page.kind !== "draft" || page.id === draftId) return;
  const entries = [...history.entries];
  const alreadyPrevious = prior?.kind === "draft" && prior.id === page.id;
  if (alreadyPrevious) entries.splice(history.index, 1);
  else entries[history.index] = page;
  const navigation = current.pageNavigation;
  useAppStore.setState({ pageNavigation: { ...navigation, areas: visitedAreas(navigation, page),
    roots: { ...navigation.roots, [root]: { entries, index: alreadyPrevious ? history.index - 1 : history.index } } } });
}

export function navigatePageHistory(delta: -1 | 1) {
  const state = useAppStore.getState();
  // Native menu clicks/accelerators can arrive without a renderer keydown.
  if (state.settingsOpen) {
    if (!canNavigateSettingsHistory(state)) return;
    if (state.settingsTab === "personalization" && handleInstructionsHistory(document, delta)) return;
  }
  const navigation = state.pageNavigation;
  const history = navigation.roots[navigation.activeRoot];
  if (state.pendingConversationSwitchId || navigation.pending || !history) return;
  const index = history.index + delta;
  if (index < 0 || index >= history.entries.length) return;
  requestPage(navigation.activeRoot, index, history.entries[index]);
}

/**
 * Exit the Projects view back into the Home navigation root without polluting
 * the Projects root history or overriding a freshly selected chat/draft.
 */
export function leaveProjectsToHome() {
  useAppStore.setState(state => {
    const current = state.pageNavigation;
    const projectsRootHistory: PageHistory = { entries: [{ kind: "projects" }], index: 0 };
    const nextAreas = current.areas?.projects
      ? { ...current.areas, projects: { target: { kind: "projects" as const }, departedAt: Date.now() } }
      : current.areas;
    return {
      projectsOpen: false,
      pageNavigation: {
        ...current,
        activeRoot: current.activeRoot === "projects" ? "home" : current.activeRoot,
        pending: current.pending?.root === "projects" ? null : current.pending,
        roots: {
          ...current.roots,
          ...(current.roots.projects ? { projects: projectsRootHistory } : {}),
        },
        ...(nextAreas ? { areas: nextAreas } : {}),
      },
    };
  });
}

/** Record visible pages after React batches navigation actions; conversation IDs remain ACK-owned. */
export function usePageHistory() {
  const { open: automationsOpen } = useAutomationsPageState();
  const pageKey = useAppStore(state => key(visiblePage(state, automationsOpen)));
  const pendingSwitch = useAppStore(state => state.pendingConversationSwitchId);
  const navigation = useAppStore(state => state.pageNavigation);
  useLayoutEffect(() => {
    const state = useAppStore.getState();
    const page = visiblePage(state, automationsOpen);
    const current = state.pageNavigation;
    if (pendingSwitch) return;
    if (current.pending) {
      const pending = current.pending;
      if (key(page) === key(pending.target)) {
        const history = current.roots[pending.root]!;
        const entries = [...history.entries];
        entries[pending.index] = page;
        useAppStore.setState({ pageNavigation: { ...current, pending: null, areas: visitedAreas(current, page),
          roots: { ...current.roots, [pending.root]: { entries, index: pending.index } } } });
      } else {
        // A rejected conversation switch leaves the prior page and history position intact.
        useAppStore.setState({ pageNavigation: { ...current, activeRoot: pending.fromRoot, pending: null } });
        applyPage(pending.from);
      }
      return;
    }
    // Dismissing the catalog or Scheduled can expose the original workspace
    // or a new draft. A switch to a different thread is still a visit within
    // the active root, with its own Back and Forward history.
    const home = current.roots.home;
    const saved = home?.entries[home.index];
    const returningToWorkspace = areaOf(page) === "home" && (
      current.activeRoot === "projects" || current.activeRoot === "models"
      || page.kind !== "conversation" || (saved && key(resolvedTarget(saved, state)) === key(page))
    );
    const root = returningToWorkspace ? "home" : current.activeRoot;
    const history = current.roots[root] ?? { entries: [], index: -1 };
    const previous = history.entries[history.index];
    if (previous && key(previous) === key(page)) {
      if (root !== current.activeRoot) {
        useAppStore.setState({ pageNavigation: { ...current, activeRoot: root, pending: null, areas: visitedAreas(current, page) } });
      }
      return;
    }
    if (previous?.kind === "settings" && page.kind !== "settings") {
      let priorIndex = history.index - 1;
      while (priorIndex >= 0 && history.entries[priorIndex].kind === "settings") priorIndex--;
      if (priorIndex >= 0 && key(history.entries[priorIndex]) === key(page)) {
        useAppStore.setState({ pageNavigation: { activeRoot: root, pending: null, areas: visitedAreas(current, page),
          roots: { ...current.roots, [root]: { entries: history.entries, index: priorIndex } } } });
        return;
      }
    }
    const replace = previous?.kind === "home" && (page.kind === "draft" || page.kind === "conversation")
      || previous?.kind === "draft" && page.kind === "conversation" && state.conversationDrafts[previous.id]?.conversationId === page.id;
    const entries = replace ? history.entries.map((entry, index) => index === history.index ? page : entry)
      : [...history.entries.slice(0, history.index + 1), page];
    useAppStore.setState({ pageNavigation: { activeRoot: root, pending: null, areas: visitedAreas(current, page),
      roots: { ...current.roots, [root]: { entries, index: replace ? history.index : entries.length - 1 } } } });
  }, [pageKey, automationsOpen, pendingSwitch, navigation]);
  const history = navigation.roots[navigation.activeRoot];
  const busy = Boolean(pendingSwitch || navigation.pending);
  return { canGoBack: !busy && Boolean(history && history.index > 0),
    canGoForward: !busy && Boolean(history && history.index + 1 < history.entries.length) };
}
