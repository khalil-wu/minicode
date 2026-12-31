import type { StateCreator } from "zustand";
import { matchesTerminalSessionOwner } from "./terminal-session-owner";
import { activeComposerDraftKey, composerDraftOf, composerWorkspaceKey, emptyComposerDraft } from "./composer-drafts";
import type {
  AppStore,
  ArtifactContentState,
  ConversationWorkbenchState,
  DiffReviewState,
  UISlice,
} from "./types";
import {
  commandResultSucceeded,
  createClientCommandId,
  sendClientCommand,
  sendClientCommandAwaitResult,
  sendPromptResponseCommand,
} from "../protocol/ws-outbox";
import {
  isGitBasedReviewBypassActive,
  isGitBasedReviewEnabled,
  subscribeGitBasedReviewEnabled,
} from "../protocol/git-preferences";
import { desktop } from "../desktop/runtime";
import { isMacDesktop } from "../desktop/platform";
import { normalizeArtifactContentState } from "../lib/artifact-projection";
import { buildApprovalResponseCommand } from "../protocol/prompt-responses";
import {
  LS,
  writeLS,
  tryWriteLS,
  readLS,
  removeLS,
  initialTheme,
  initialAppearanceState,
  initialResolvedTheme,
  initialTextScale,
  initialCodeTextScale,
  initialReducedMotion,
  initialReducedMotionPreference,
  initialHighContrast,
  initialHighContrastPreference,
  initialPointerCursors,
  initialCodeFontBase,
  applyHighContrast,
  applyPointerCursors,
  applyDiffMarkerStyle,
  reducedMotionFor,
  highContrastFor,
  initialViewMode,
  initialSendShortcut,
  initialFollowUpBehavior,
  initialShortcutKeymap,
  isCompactWorkbenchViewport,
  applyTheme,
  applyTextScale,
  applyCodeTextScale,
  applyReducedMotion,
  collapseLeftSidebarForCodeEntry,
  ensureCodePanelSlots,
  normalizePanelSlots,
  persistPanelSlots,
  cacheEditorStateForWorkspace,
  editorStateForWorkspace,
  requestWorkspaceTrust,
} from "./shared-helpers";
import { clampTextScale } from "../lib/text-scale";
import { defaultAppearanceColors, effectiveAppearanceColors, type AppearanceVariant } from "../lib/appearance-colors";
import { defaultThemePreferences, hasAdvancedThemeChanges } from "../lib/appearance-themes";
import { mergeThemeFonts, normalizeThemeFonts, prepareThemeFonts } from "../lib/theme-fonts";
import { formatDiffCommentsPrompt, type DiffComment } from "../lib/diff-comments";
import { APPEARANCE_STORAGE_KEYS, readAppearanceStorage, readAppearanceVariant, writeAppearanceVariant, type SavedAppearanceVariant } from "../lib/appearance-storage";
import { loadCodeTheme, type CodeThemeId } from "../lib/code-themes";
import type { ChromeThemeColors } from "../lib/theme-sharing";
import { clamp } from "../lib/clamp";
import { supportsBrowserBinding } from "../lib/keyboard-shortcuts";
import { resolveShortcutKeymap, updateShortcutKeymap } from "../lib/shortcut-keymap";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { diffFileDecisionForPath, diffFilePathsEqual } from "../chat/diff-review-state";
import { openWebInBrowser } from "../chat/open-web-in-browser";
import { pushToast } from "../overlays/ToastContainer";
import { getPreviouslyFocusedElement } from "../hooks/useFocusTrap";
import { isValidSpotlightReturnFocus } from "../overlays/spotlight-store";
import {
  acknowledgeOverlayReturnFocus,
  clearAllOverlayReturnFocus,
  clearOverlayReturnFocus,
  consumePendingOrClearOverlayReturnFocus,
  getOverlayReturnFocus,
  handoffOverlayReturnFocus,
} from "../overlays/CommandPaletteHandoff";
import { readDiffViewPreference } from "../chat/diff/diff-view-preferences";
import { threadSummaryDisplayMode } from "../chat/thread-summary-layout";
import { visitNavigationRoot } from "../lib/page-navigation";

// A same-value mode selection still supersedes pending automatic recovery.
// This is an in-memory action receipt, not another durable mode store.
let appModeActionRevision = 0;
export const currentAppModeActionRevision = () => appModeActionRevision;

const CLOSED_OVERLAYS = {
  commandPaletteOpen: false,
  commandPaletteInitialQuery: "",
  taskRunnerOpen: false,
  testExplorerOpen: false,
  pullRequestsOpen: false,
  settingsOpen: false,
  settingsReturnPlugins: null,
  modelsOpen: false,
  shortcutsHelpOpen: false,
  skillsMarketplaceOpen: false,
  liveArtifactsOpen: false,
  quickOpenVisible: false,
  agentEditorOpen: false,
};

const initialRemoteImagePolicy = (): UISlice["remoteImagePolicy"] => {
  const stored = readLS(LS.remoteImagePolicy);
  return stored === "allow" || stored === "block" ? stored : "ask";
};

function cloneDiffReviewState(state: DiffReviewState | null): DiffReviewState | null {
  if (!state) return null;
  return {
    ...state,
    files: state.files.map((file) => ({ ...file })),
    fileDecisions: { ...state.fileDecisions },
    lineComments: state.lineComments?.map((comment) => ({ ...comment })) ?? [],
  };
}

function cloneArtifactState(state: ArtifactContentState | null): ArtifactContentState | null {
  return state ? { ...normalizeArtifactContentState(state) } : null;
}

export function emptyConversationWorkbenchState(): ConversationWorkbenchState {
  return {
    agentMode: "build",
    goalMode: false,
    diffReview: null,
    gitReviewRequest: null,
    previewArtifact: null,
    livePreviewUrl: null,
    previewServers: [],
    previewLaunchConfigs: [],
    previewLaunchProcesses: [],
    previewVerification: null,
    terminalSessions: [],
    activeTerminalSessionId: null,
    rightStackTab: "tasks",
    rightPanelOpen: false,
    rightPanelExpanded: false,
    rightStackTabLocked: false,
    draft: "",
    richDraft: undefined,
    retainedInputEdit: undefined,
    attachments: [],
    quotedMessage: null,
    selectedMentions: [],
    selectedSkills: [],
    allowedRemoteImageDomains: [],
  };
}

function cloneConversationWorkbenchState(state: ConversationWorkbenchState): ConversationWorkbenchState {
  return {
    ...state,
    agentMode: state.agentMode ?? "build",
    goalMode: state.goalMode ?? false,
    diffReview: cloneDiffReviewState(state.diffReview),
    previewArtifact: cloneArtifactState(state.previewArtifact),
    previewServers: (state.previewServers ?? []).map((server) => ({ ...server })),
    previewLaunchConfigs: (state.previewLaunchConfigs ?? []).map((config) => ({ ...config })),
    previewLaunchProcesses: (state.previewLaunchProcesses ?? []).map((process) => ({
      ...process,
      stderr_tail: process.stderr_tail ? [...process.stderr_tail] : process.stderr_tail,
      output_tail: process.output_tail?.map((line) => ({ ...line })),
    })),
    previewVerification: state.previewVerification ? { ...state.previewVerification } : null,
    terminalSessions: (state.terminalSessions ?? []).map((session) => ({ ...session })),
    draft: state.draft ?? "",
    attachments: (state.attachments ?? []).map((attachment) => ({ ...attachment })),
    quotedMessage: state.quotedMessage ? { ...state.quotedMessage } : null,
    selectedMentions: (state.selectedMentions ?? []).map((mention) => ({ ...mention })),
    selectedSkills: (state.selectedSkills ?? []).map((skill) => ({ ...skill })),
    allowedRemoteImageDomains: [...(state.allowedRemoteImageDomains ?? [])],
  };
}

export function liveConversationWorkbenchState(s: AppStore): ConversationWorkbenchState {
  return {
    agentMode: s.agentMode,
    goalMode: s.goalMode,
    diffReview: cloneDiffReviewState(s.diffReview),
    gitReviewRequest: s.gitReviewRequest,
    previewArtifact: cloneArtifactState(s.previewArtifact),
    livePreviewUrl: s.livePreviewUrl,
    previewServers: s.previewServers.map((server) => ({ ...server })),
    previewLaunchConfigs: s.previewLaunchConfigs.map((config) => ({ ...config })),
    previewLaunchProcesses: s.previewLaunchProcesses.map((process) => ({
      ...process,
      stderr_tail: process.stderr_tail ? [...process.stderr_tail] : process.stderr_tail,
      output_tail: process.output_tail?.map((line) => ({ ...line })),
    })),
    previewVerification: s.previewVerification ? { ...s.previewVerification } : null,
    terminalSessions: s.terminalSessions
      .filter((session) => session.conversationId === s.conversationId)
      .map((session) => ({ ...session })),
    activeTerminalSessionId: s.activeTerminalSessionId,
    rightStackTab: s.rightStackTab,
    rightPanelOpen: s.rightPanelOpen,
    rightPanelExpanded: s.rightPanelExpanded,
    rightStackTabLocked: s.rightStackTabLocked,
    draft: s.draft,
    queuedEdit: s.queuedEdit,
    retainedInputEdit: s.retainedInputEdit,
    richDraft: s.richDraft,
    attachments: s.attachments.map((attachment) => ({ ...attachment })),
    quotedMessage: s.quotedMessage ? { ...s.quotedMessage } : null,
    selectedMentions: s.selectedMentions.map((mention) => ({ ...mention })),
    selectedSkills: s.selectedSkills.map((skill) => ({ ...skill })),
    allowedRemoteImageDomains: [...s.allowedRemoteImageDomains],
  };
}

function storeConversationWorkbenchState(
  s: AppStore,
  conversationId: string,
  state: ConversationWorkbenchState,
): Record<string, ConversationWorkbenchState> {
  return {
    ...(s.conversationWorkbenchStates ?? {}),
    [conversationId]: cloneConversationWorkbenchState(state),
  };
}

type PreviewWorkbenchPatch = Pick<
  ConversationWorkbenchState,
  "previewArtifact"
  | "livePreviewUrl"
  | "previewServers"
  | "previewLaunchConfigs"
  | "previewLaunchProcesses"
  | "previewVerification"
>;

function updatePreviewWorkbench(
  s: AppStore,
  conversationId: string | undefined,
  patch: Partial<PreviewWorkbenchPatch>,
): Partial<AppStore> {
  const targetId = String(conversationId || s.conversationId || "").trim();
  if (!targetId) return patch as Partial<AppStore>;
  // The first scoped preview update for the active conversation must retain
  // its live mirror. Starting from an empty state loses an already-open image
  // whenever an unrelated preview-server event arrives.
  const current = s.conversationWorkbenchStates?.[targetId]
    ?? (targetId === s.conversationId
      ? liveConversationWorkbenchState(s)
      : emptyConversationWorkbenchState());
  const nextWorkbench: ConversationWorkbenchState = cloneConversationWorkbenchState({
    ...current,
    ...patch,
  });
  return {
    conversationWorkbenchStates: {
      ...(s.conversationWorkbenchStates ?? {}),
      [targetId]: nextWorkbench,
    },
    ...(targetId === s.conversationId ? patch : {}),
} as Partial<AppStore>;
}

function previewStateForConversation(s: AppStore, conversationId: string | undefined): PreviewWorkbenchPatch {
  const targetId = String(conversationId || "").trim();
  const stored = targetId ? s.conversationWorkbenchStates?.[targetId] : undefined;
  if (stored) {
    const next = cloneConversationWorkbenchState(stored);
    return {
      previewArtifact: next.previewArtifact,
      livePreviewUrl: next.livePreviewUrl,
      previewServers: next.previewServers,
      previewLaunchConfigs: next.previewLaunchConfigs,
      previewLaunchProcesses: next.previewLaunchProcesses,
      previewVerification: next.previewVerification,
    };
  }
  if (targetId && targetId === s.conversationId) {
    return {
      previewArtifact: cloneArtifactState(s.previewArtifact),
      livePreviewUrl: s.livePreviewUrl,
      previewServers: s.previewServers.map((server) => ({ ...server })),
      previewLaunchConfigs: s.previewLaunchConfigs.map((config) => ({ ...config })),
      previewLaunchProcesses: s.previewLaunchProcesses.map((process) => ({
        ...process,
        stderr_tail: process.stderr_tail ? [...process.stderr_tail] : process.stderr_tail,
        output_tail: process.output_tail?.map((line) => ({ ...line })),
      })),
      previewVerification: s.previewVerification ? { ...s.previewVerification } : null,
    };
  }
  return {
    previewArtifact: null,
    livePreviewUrl: null,
    previewServers: [],
    previewLaunchConfigs: [],
    previewLaunchProcesses: [],
    previewVerification: null,
  };
}

function panelSlotsEqual(left: AppStore["panelSlots"], right: AppStore["panelSlots"]): boolean {
  return left.length === right.length && left.every((slot, index) => {
    const candidate = right[index];
    if (!candidate) return false;
    return slot.id === candidate.id
      && slot.kind === candidate.kind
      && slot.label === candidate.label
      && slot.size === candidate.size
      && Boolean(slot.focused) === Boolean(candidate.focused)
      && Boolean(slot.maximized) === Boolean(candidate.maximized);
  });
}

let detachGitBasedReviewSubscription: (() => void) | null = null;

export const createUISlice: StateCreator<AppStore, [], [], UISlice> = (set, get) => {
  detachGitBasedReviewSubscription?.();
  detachGitBasedReviewSubscription = subscribeGitBasedReviewEnabled((enabled, previous) => {
    const state = get();
    if (!enabled) {
      if (state.gitChanges.loading) {
        state.setGitChangesLoading(false);
      }
      return;
    }
    if (!previous && state.conversationId && state.workingDirectory) {
      state.requestGitChanges();
    }
  });
  const appearance = initialAppearanceState();
  const shortcutKeymap = initialShortcutKeymap();
  const themeEditRevision = { light: 0, dark: 0 };
  const applySavedAppearance = (appearance: ReturnType<typeof readAppearanceStorage>) => {
    const mode = initialTheme();
    const resolvedTheme = applyTheme(mode, appearance);
    set({ ...appearance, themeMode: mode, resolvedTheme });
  };
  const saveAppearanceTheme = async (variant: AppearanceVariant, snapshot: { codeThemeId: CodeThemeId; theme?: ChromeThemeColors },
    revision: number, previous: SavedAppearanceVariant) => {
    const { prepareCodeHighlighting } = await import("../lib/code-highlighting");
    await prepareCodeHighlighting(snapshot.codeThemeId, variant);
    const theme = snapshot.theme;
    const fonts = theme === undefined ? undefined : normalizeThemeFonts(theme.fonts);
    await prepareThemeFonts(fonts);
    // A newer local edit or another window owns the latest value while the
    // highlighter is loading; its configuration must not be overwritten.
    if (revision !== themeEditRevision[variant]
      || JSON.stringify(previous) !== JSON.stringify(readAppearanceVariant(variant))) return false;
    const saved: SavedAppearanceVariant = theme === undefined ? { colors: null, theme: null } : {
      colors: { accent: theme.accent, surface: theme.surface, ink: theme.ink },
      theme: { codeThemeId: snapshot.codeThemeId, accentSource: theme.accentSource, contrast: theme.contrast,
        opaqueWindows: theme.opaqueWindows, semanticColors: theme.semanticColors, fonts },
    };
    applySavedAppearance(writeAppearanceVariant(variant, saved));
    return true;
  };
  const commitAppearanceTheme: UISlice["importAppearanceTheme"] = async (variant, snapshot) => {
    const revision = ++themeEditRevision[variant];
    return saveAppearanceTheme(variant, snapshot, revision, readAppearanceVariant(variant));
  };
  return ({
  compactPanel: null,
  setCompactPanel: (compactPanel) => set({ compactPanel }),
  contextCardCollapsed: true,
  setContextCardCollapsed: (collapsed) => set({ contextCardCollapsed: collapsed }),
  contextCardPinned: readLS("minicode.summary-pinned") === "1",
  setContextCardPinned: (pinned) => {
    writeLS("minicode.summary-pinned", pinned ? "1" : "0");
    set({ contextCardPinned: pinned, contextCardCollapsed: !pinned });
  },
  toggleContextCard: (width) => {
    const state = get();
    if (threadSummaryDisplayMode(width) === "overlay" || state.contextCardCollapsed && state.contextCardPinned) state.setContextCardCollapsed(!state.contextCardCollapsed);
    else state.setContextCardPinned(!state.contextCardPinned);
  },
  themeMode: initialTheme(),
  resolvedTheme: initialResolvedTheme(),
  ...appearance,
  textScale: initialTextScale(),
  codeTextScale: initialCodeTextScale(),
  codeFontBase: initialCodeFontBase(),
  reducedMotion: initialReducedMotion(),
  reducedMotionPreference: initialReducedMotionPreference(),
  highContrast: initialHighContrast(),
  highContrastPreference: initialHighContrastPreference(),
  pointerCursors: initialPointerCursors(),
  diffMarkerStyle: readLS(LS.diffMarkerStyle) === "symbols" ? "symbols" : "color",
  viewMode: initialViewMode(),
  sendShortcut: initialSendShortcut(),
  followUpBehavior: initialFollowUpBehavior(),
  shortcutKeymap,
  shortcutBindings: resolveShortcutKeymap(shortcutKeymap),
  appMode: "cowork" as const,
  codeModeAutoCollapsedLeftSidebar: false,
  workbenchLayout: readLS(LS.layout.workbench) === "tabs" ? "tabs" : "split",
  // Match the native titlebar's empty-strip action on cold start. The
  // window/draft layout in stores/index.ts still takes precedence.
  rightStackTab: isMacDesktop() && readLS(LS.layout.rightOpen) === "1" ? "newtab" : "tasks",
  rightStackTabLocked: false,
  focusedSubagentId: null,
  focusedSubagentRequest: null,
  contextUsage: null,
  remoteImagePolicy: initialRemoteImagePolicy(),
  allowedRemoteImageDomains: [],
  commandPaletteOpen: false,
  commandPaletteInitialQuery: "",
  taskRunnerOpen: false,
  testExplorerOpen: false,
  pullRequestsOpen: false,
  pageNavigation: { activeRoot: "home", roots: {}, pending: null },
  settingsOpen: false,
  modelsOpen: false,
  settingsTab: "general" as const,
  modelsSearchTarget: null,
  projectsOpen: false,
  projectEditTarget: null,
  browserSettingsSection: "general",
  setBrowserSettingsSection: section => set({ browserSettingsSection: section }),
  shortcutsHelpOpen: false,
  quickOpenVisible: false,
  quickOpenResults: [],
  quickOpenLoading: false,
  defaultTerminalLocation: readLS("minicode.default-terminal-location") === "right" ? "right" : "bottom",
  composerPlainTextMode: readLS("minicode.composer-plain-text") === "true",
  primaryNumberShortcutTarget: "tabs",
  setDefaultTerminalLocation: async location => {
    const native = desktop();
    if (native) await native.preferences.set({ defaultTerminalLocation: location });
    else localStorage.setItem("minicode.default-terminal-location", location);
    set({ defaultTerminalLocation: location });
  },
  setComposerPlainTextMode: async plain => {
    const native = desktop();
    if (native) await native.preferences.set({ composerPlainTextMode: plain });
    else localStorage.setItem("minicode.composer-plain-text", String(plain));
    set({ composerPlainTextMode: plain });
  },
  currentModel: "",
  currentProvider: "",
  currentProviderId: "",
  currentProviderBaseUrl: "",
  currentWireApi: "",
  availableModels: [],
  modelSelectionMode: null,
  defaultModelSelection: null,
  availableModelOptions: [],
  availableModelLabels: {},
  modelsSource: "",
  availableSkills: [],
  marketplaceSkills: [],
  slashCommands: [],
  workingDirectory: "",
  workspaceGit: null,
  diffReview: null,
  conversationWorkbenchStates: {},
  previewArtifact: null,
  livePreviewUrl: null,
  previewServers: [],
  previewLaunchConfigs: [],
  previewLaunchProcesses: [],
  previewVerification: null,
  previewOwnerConversationId: null,
  previewServiceManagerRequest: null,
  fileChanges: [],
  fileTreeVersion: 0,
  fileTreeRevealRequests: [],
  mcpServers: [],
  envVars: [],
  gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
  gitOverviewInvalidation: { workspaceRoot: "", version: 0 },
  focusedBackgroundCommand: null,
  skillsMarketplaceOpen: false,
  skillsMarketplaceTab: "skills",
  skillsMarketplaceSelectedPluginId: null,
  skillsMarketplaceSelectedCategoryId: null,
  skillsMarketplaceReturnTarget: "app",
  skillsMarketplaceReturnSettingsTab: null,
  settingsReturnPlugins: null,
  liveArtifactsOpen: false,
  agentEditorOpen: false,
  toggleAgentEditor: () =>
    set((s) => {
      if (s.agentEditorOpen) {
        return { agentEditorOpen: false };
      }
      clearAllOverlayReturnFocus();
      return {
        ...CLOSED_OVERLAYS,
        agentEditorOpen: true,
      };
    }),
  setThemeMode: (mode) => {
    try {
      localStorage.setItem(APPEARANCE_STORAGE_KEYS.mode, mode);
    } catch {
      return;
    }
    applySavedAppearance(initialAppearanceState());
  },
  setAppearanceColor: (variant, role, value) => {
    ++themeEditRevision[variant];
    const current = readAppearanceVariant(variant);
    const theme = { codeThemeId: "codex" as const, ...defaultThemePreferences(variant), ...current.theme,
      ...(role === "accent" ? { accentSource: "custom" as const } : {}) };
    applySavedAppearance(writeAppearanceVariant(variant, { ...current, theme,
      colors: { ...(current.colors ?? (get().resolvedTheme === variant ? effectiveAppearanceColors() : defaultAppearanceColors[variant])), [role]: value } }));
  },
  setCodeThemeId: async (variant, codeThemeId) => {
    const revision = ++themeEditRevision[variant];
    const previous = readAppearanceVariant(variant);
    const seed = codeThemeId === "codex" ? undefined : (await loadCodeTheme(codeThemeId, variant)).chromeSeed;
    const theme = seed === undefined ? undefined : {
      ...(previous.theme ?? defaultThemePreferences(variant)), ...seed,
      fonts: mergeThemeFonts(normalizeThemeFonts(previous.theme?.fonts), seed.fonts),
    };
    if (revision !== themeEditRevision[variant]) return;
    await saveAppearanceTheme(variant, { codeThemeId, theme }, revision, previous);
  },
  importAppearanceTheme: commitAppearanceTheme,
  patchAppearanceTheme: async (variant, patch) => {
    const revision = ++themeEditRevision[variant];
    const previous = readAppearanceVariant(variant);
    const theme = { codeThemeId: "codex" as const, ...defaultThemePreferences(variant), ...previous.theme, ...patch,
      fonts: mergeThemeFonts(normalizeThemeFonts(previous.theme?.fonts), patch.fonts) };
    await prepareThemeFonts(theme.fonts);
    if (revision !== themeEditRevision[variant] || JSON.stringify(previous) !== JSON.stringify(readAppearanceVariant(variant))) return;
    const colors = previous.colors ?? (patch.contrast !== undefined
      ? get().resolvedTheme === variant ? effectiveAppearanceColors() : defaultAppearanceColors[variant] : null);
    applySavedAppearance(writeAppearanceVariant(variant, { colors, theme }));
  },
  setTextScale: (s) => {
    const v = clampTextScale(s);
    writeLS(LS.textScale, String(v));
    applyTextScale(v);
    set({ textScale: v });
  },
  setCodeTextScale: (s) => {
    const base = get().codeFontBase;
    const value = clamp(8 / base, 24 / base, s);
    writeLS(LS.codeFontBase, String(base));
    writeLS(LS.codeTextScale, String(value));
    applyCodeTextScale(value, base);
    set({ codeTextScale: value });
  },
  setReducedMotion: (reduced) => {
    get().setReducedMotionPreference(reduced ? "on" : "off");
  },
  setReducedMotionPreference: (preference) => {
    writeLS(LS.reducedMotion, preference);
    const reducedMotion = reducedMotionFor(preference);
    applyReducedMotion(reducedMotion);
    set({ reducedMotionPreference: preference, reducedMotion });
  },
  setHighContrastPreference: (preference) => {
    if (!desktop()?.preferences && !writeLS(LS.highContrast, preference)) return;
    const highContrast = highContrastFor(preference);
    applyHighContrast(highContrast);
    set({ highContrastPreference: preference, highContrast });
  },
  setPointerCursors: (enabled) => {
    if (!desktop()?.preferences && !writeLS(LS.pointerCursors, enabled ? "1" : "0")) return;
    applyPointerCursors(enabled); set({ pointerCursors: enabled });
  },
  setDiffMarkerStyle: (style) => {
    writeLS(LS.diffMarkerStyle, style); applyDiffMarkerStyle(style); set({ diffMarkerStyle: style });
  },
  resetAdvancedAppearance: (supportsTranslucency) => {
    get().setTextScale(1);
    writeLS(LS.codeFontBase, "12"); writeLS(LS.codeTextScale, "1");
    applyCodeTextScale(1, 12); set({ codeFontBase: 12, codeTextScale: 1 });
    get().setReducedMotionPreference("system");
    if (!desktop()?.preferences) {
      get().setHighContrastPreference("system");
      if (get().highContrastPreference !== "system") throw new Error("Could not reset high contrast preference");
      get().setPointerCursors(false);
      if (get().pointerCursors) throw new Error("Could not reset pointer cursor preference");
    }
    get().setDiffMarkerStyle("color");
    if (get().setWorkbenchPreferences({ fullWidthPages: false, smartPunctuation: false, ...(!desktop()?.preferences ? { composerSpellCheck: true } : {}) }) === false) {
      throw new Error("Could not reset appearance preferences");
    }
    // 49173 950469.tO resets each variant independently. Keep a failed variant
    // on its last persisted selection and still reset its peer.
    const failures: unknown[] = [];
    for (const variant of ["light", "dark"] as const) {
      ++themeEditRevision[variant];
      const previous = readAppearanceVariant(variant);
      if (!previous.theme || !hasAdvancedThemeChanges(variant, previous.theme, supportsTranslucency)) continue;
      const defaults = defaultThemePreferences(variant);
      try {
        applySavedAppearance(writeAppearanceVariant(variant, { ...previous, theme: { ...previous.theme,
          contrast: defaults.contrast, opaqueWindows: supportsTranslucency ? defaults.opaqueWindows : previous.theme.opaqueWindows,
          fonts: { ui: previous.theme.fonts?.ui ?? null, content: null, code: null },
        } }));
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw failures[0];
  },
  setViewMode: (m) => {
    writeLS(LS.viewMode, m);
    set({ viewMode: m });
  },
  setSendShortcut: (shortcut) => {
    writeLS(LS.sendShortcut, shortcut);
    set({ sendShortcut: shortcut });
  },
  setFollowUpBehavior: (behavior) => {
    writeLS(LS.followUpBehavior, behavior);
    set({ followUpBehavior: behavior });
  },
  setShortcutBinding: (action, binding, index = 0) => {
    const current = get().shortcutBindings[action];
    return get().updateShortcutBinding(action, binding
      ? current[index] ? { type: "replace", previousAccelerator: current[index], accelerator: binding }
        : current.length ? { type: "append", accelerator: binding } : { type: "set", accelerator: binding }
      : current[index] ? { type: "remove", accelerator: current[index] } : { type: "clear" });
  },
  updateShortcutBinding: (action, update) => {
    if ((update.type === "set" || update.type === "append" || update.type === "replace")
      && !supportsBrowserBinding(action, update.accelerator)) {
      return { ok: false, error: "Unsupported browser shortcut" };
    }
    const shortcutKeymap = updateShortcutKeymap(get().shortcutKeymap, action, update, get().primaryNumberShortcutTarget);
    const persisted = tryWriteLS(LS.shortcutBindings, JSON.stringify(shortcutKeymap));
    if (!persisted.ok) {
      return { ok: false, error: persisted.error instanceof Error ? persisted.error.message : String(persisted.error) };
    }
    set({ shortcutKeymap, shortcutBindings: resolveShortcutKeymap(shortcutKeymap, get().primaryNumberShortcutTarget) });
    return { ok: true };
  },
  // early-bootstrap-868.nS resets only the selected group, and restores
  // the previous keymap if the desktop target cannot be saved.
  applyNumberShortcutPreset: async (group, saveTarget) => {
    const { shortcutKeymap, primaryNumberShortcutTarget } = get();
    let next = shortcutKeymap;
    for (const id of group.commandIds) {
      if (next.some(entry => entry.command === id)) {
        next = updateShortcutKeymap(next, id, { type: "reset" }, primaryNumberShortcutTarget);
      }
    }
    if (next === shortcutKeymap) return saveTarget();
    const previous = readLS(LS.shortcutBindings);
    const pending = JSON.stringify(next);
    const stored = tryWriteLS(LS.shortcutBindings, pending);
    if (!stored.ok) throw stored.error;
    try {
      await saveTarget();
    } catch (error) {
      // A different window may already own a newer map. Never overwrite it.
      if (readLS(LS.shortcutBindings) === pending) {
        if (previous === null) removeLS(LS.shortcutBindings);
        else writeLS(LS.shortcutBindings, previous);
      }
      throw error;
    } finally {
      const current = initialShortcutKeymap();
      set({ shortcutKeymap: current, shortcutBindings: resolveShortcutKeymap(current, get().primaryNumberShortcutTarget) });
    }
  },
  resetShortcutBindings: () => {
    const persisted = tryWriteLS(LS.shortcutBindings, "[]");
    if (!persisted.ok) {
      return { ok: false, error: persisted.error instanceof Error ? persisted.error.message : String(persisted.error) };
    }
    set({ shortcutKeymap: [], shortcutBindings: resolveShortcutKeymap([], get().primaryNumberShortcutTarget) });
    return { ok: true };
  },
  setAppMode: (m) => {
    appModeActionRevision += 1;
    set((s) => {
      const context = s.activeConversationDraftId ? s.conversationDrafts[s.activeConversationDraftId]
        : s.conversationId ? Object.values(s.conversationDrafts).find(draft => draft.adopted && draft.conversationId === s.conversationId) : undefined;
      const contextPatch = context && context.appMode !== m
        ? { conversationDrafts: { ...s.conversationDrafts, [context.id]: { ...context, appMode: m } } } : {};
      if (m !== "code") {
        if (s.appMode === m) return Object.keys(contextPatch).length ? contextPatch : s;
        const restoreSidebar =
          s.appMode === "code"
          && m === "cowork"
          && s.codeModeAutoCollapsedLeftSidebar
          && s.leftSidebarWidth === 0
            ? { leftSidebarWidth: s.leftSidebarExpandedWidth }
            : {};
        return { appMode: m, codeModeAutoCollapsedLeftSidebar: false, ...restoreSidebar, ...contextPatch };
      }
      const alreadyHasCodeSlots = s.appMode === "code"
        && s.panelSlots.some((slot) => slot.kind === "chat")
        && s.panelSlots.some((slot) => slot.kind === "editor");
      const panelSlots = alreadyHasCodeSlots ? s.panelSlots : ensureCodePanelSlots(s.panelSlots);
      const layoutChanged = !panelSlotsEqual(s.panelSlots, panelSlots);
      const sidebarPatch = s.appMode !== "code" ? collapseLeftSidebarForCodeEntry(s) : {};
      if (!layoutChanged && s.appMode === m && Object.keys(sidebarPatch).length === 0) return Object.keys(contextPatch).length ? contextPatch : s;
      if (layoutChanged) persistPanelSlots(panelSlots);
      return {
        appMode: m,
        ...(layoutChanged ? { panelSlots } : {}),
        ...sidebarPatch,
        ...contextPatch,
      };
    });
  },
  setWorkbenchLayout: (layout) => {
    writeLS(LS.layout.workbench, layout);
    set({ workbenchLayout: layout });
  },
  setRightStackTab: (t, options) =>
    set((s) => {
      // Legacy callers and replayed command results may still request a
      // separate plan panel. MiniCode surfaces plan state in the task/activity
      // view, so keep one canonical destination instead of storing a tab that
      // SidebarRight cannot render.
      const canonicalTab = t === "plan" ? "tasks" : t;
      writeLS(LS.layout.rightOpen, "1");
      return {
        rightStackTab: canonicalTab,
        ...(canonicalTab === "sidechat" ? { sideChatOpen: true } : {}),
        rightStackTabLocked: options?.automatic ? s.rightStackTabLocked : true,
        rightPanelOpen: true,
        ...(isCompactWorkbenchViewport() ? { compactPanel: "right" as const } : {}),
        ...(canonicalTab === "terminal" && s.activeBottomTab === "terminal" ? { dockCollapsed: true } : {}),
        rightPanelExpanded: s.rightPanelExpanded,
      };
    }),
  setRightStackTabLocked: (locked) => set({ rightStackTabLocked: locked }),
  setFocusedSubagentId: (id, displayName, owner) => set((state) => ({
    focusedSubagentId: id,
    focusedSubagentRequest: id ? { id, displayName, ...(owner ?? { conversationId: state.conversationId, workspaceRoot: state.workingDirectory }) } : null,
  })),
  openBackgroundCommand: (conversationId, commandId) => {
    set({ focusedBackgroundCommand: { conversationId, commandId } });
    get().setRightStackTab("tasks");
  },
  clearFocusedBackgroundCommand: () => set({ focusedBackgroundCommand: null }),
  setContextUsage: (u) => set({ contextUsage: u }),
  setRemoteImagePolicy: (policy) => {
    writeLS(LS.remoteImagePolicy, policy);
    set({ remoteImagePolicy: policy });
  },
  allowRemoteImageDomain: (domain) =>
    set((s) => {
      const normalized = domain.trim().toLowerCase();
      if (!normalized || s.allowedRemoteImageDomains.includes(normalized)) return s;
      return { allowedRemoteImageDomains: [...s.allowedRemoteImageDomains, normalized] };
    }),
  clearAllowedRemoteImageDomains: () => set({ allowedRemoteImageDomains: [] }),
  toggleCommandPalette: () =>
    set((s) => {
      if (s.commandPaletteOpen) {
        clearOverlayReturnFocus("commandPalette", true);
        clearOverlayReturnFocus("fileContentSearch", true);
        return { commandPaletteOpen: false, commandPaletteInitialQuery: "", workspaceSearchTarget: null };
      }
      consumePendingOrClearOverlayReturnFocus("commandPalette");
      clearOverlayReturnFocus("fileContentSearch", true);
      clearOverlayReturnFocus("quickOpen", true);
      clearOverlayReturnFocus("taskRunner", true);
      clearOverlayReturnFocus("testExplorer", true);
      clearOverlayReturnFocus("pullRequests", true);
      // Close all other modals when opening command palette
      return {
        ...CLOSED_OVERLAYS,
        commandPaletteOpen: true,
        commandPaletteInitialQuery: "",
      };
    }),
  openCommandPalette: (initialQuery = "") =>
    set((s) => {
      if (s.commandPaletteOpen && s.workspaceSearchTarget) {
        const handedOff = isValidSpotlightReturnFocus(getOverlayReturnFocus("fileContentSearch"))
          ?? isValidSpotlightReturnFocus(getPreviouslyFocusedElement());
        handoffOverlayReturnFocus("commandPalette", handedOff);
        acknowledgeOverlayReturnFocus("commandPalette");
      } else {
        consumePendingOrClearOverlayReturnFocus("commandPalette");
      }
      clearOverlayReturnFocus("fileContentSearch", true);
      clearOverlayReturnFocus("quickOpen", true);
      clearOverlayReturnFocus("taskRunner", true);
      clearOverlayReturnFocus("testExplorer", true);
      clearOverlayReturnFocus("pullRequests", true);
      return {
        ...CLOSED_OVERLAYS,
        commandPaletteOpen: true,
        commandPaletteInitialQuery: initialQuery,
        workspaceSearchTarget: null,
      };
    }),
  toggleSettings: () =>
    set((s) => {
      if (s.settingsOpen) {
        if (s.settingsReturnPlugins) {
          const restored = s.settingsReturnPlugins;
          return {
            settingsOpen: false,
            settingsReturnPlugins: null,
            skillsMarketplaceOpen: true,
            skillsMarketplaceTab: restored.tab,
            skillsMarketplaceSelectedPluginId: restored.pluginId,
            skillsMarketplaceSelectedCategoryId: restored.categoryId,
            skillsMarketplaceReturnTarget: restored.returnTarget,
            skillsMarketplaceReturnSettingsTab: restored.returnSettingsTab,
          };
        }
        return { settingsOpen: false, settingsReturnPlugins: null };
      }
      const settingsReturnPlugins = s.skillsMarketplaceOpen
        ? {
            tab: s.skillsMarketplaceTab,
            pluginId: s.skillsMarketplaceSelectedPluginId,
            categoryId: s.skillsMarketplaceSelectedCategoryId,
            returnTarget: s.skillsMarketplaceReturnTarget,
            returnSettingsTab: s.skillsMarketplaceReturnSettingsTab,
          }
        : null;
      // Close all other modals when opening settings
      clearAllOverlayReturnFocus();
      return {
        ...CLOSED_OVERLAYS,
        settingsOpen: true,
        settingsReturnPlugins,
      };
    }),
  setSettingsTab: (tab) => set({ settingsTab: tab }),
  setTaskRunnerOpen: (open) =>
    set(() => {
      if (open) consumePendingOrClearOverlayReturnFocus("taskRunner");
      else clearOverlayReturnFocus("taskRunner", true);
      return { taskRunnerOpen: open };
    }),
  setTestExplorerOpen: (open) =>
    set(() => {
      if (open) consumePendingOrClearOverlayReturnFocus("testExplorer");
      else clearOverlayReturnFocus("testExplorer", true);
      return { testExplorerOpen: open };
    }),
  setPullRequestsOpen: (open) =>
    set(() => {
      if (open) consumePendingOrClearOverlayReturnFocus("pullRequests");
      else clearOverlayReturnFocus("pullRequests", true);
      return { pullRequestsOpen: open };
    }),
  openModelsAccounts: (searchTarget) => {
    if (get().pendingConversationSwitchId) return;
    visitNavigationRoot("models");
    if (searchTarget !== undefined) set({ modelsSearchTarget: searchTarget });
  },
  setModelsSearchTarget: (target) => set({ modelsSearchTarget: target }),
  toggleShortcutsHelp: () =>
    set((s) => {
      if (s.shortcutsHelpOpen) {
        return { shortcutsHelpOpen: false };
      }
      // Close all other modals when opening shortcuts help
      clearAllOverlayReturnFocus();
      return {
        ...CLOSED_OVERLAYS,
        shortcutsHelpOpen: true,
      };
    }),
  toggleSkillsMarketplace: (returnTarget = "app", tab = "skills", returnSettingsTab) =>
    set((s) => {
      if (s.skillsMarketplaceOpen) {
        return { skillsMarketplaceOpen: false, skillsMarketplaceReturnTarget: "app", skillsMarketplaceReturnSettingsTab: null, skillsMarketplaceSelectedPluginId: null, skillsMarketplaceSelectedCategoryId: null };
      }
      // Close all other modals when opening skills marketplace
      clearAllOverlayReturnFocus();
      return {
        ...CLOSED_OVERLAYS,
        skillsMarketplaceOpen: true,
        skillsMarketplaceTab: tab,
        skillsMarketplaceSelectedPluginId: null,
        skillsMarketplaceSelectedCategoryId: null,
        skillsMarketplaceReturnTarget: returnTarget,
        skillsMarketplaceReturnSettingsTab: returnTarget === "settings" ? (returnSettingsTab ?? (s.settingsOpen ? s.settingsTab : null)) : null,
      };
    }),
  toggleLiveArtifacts: () =>
    set((s) => {
      if (s.liveArtifactsOpen) {
        return { liveArtifactsOpen: false };
      }
      // Close all other modals when opening live artifacts
      clearAllOverlayReturnFocus();
      return {
        ...CLOSED_OVERLAYS,
        liveArtifactsOpen: true,
      };
    }),
  toggleQuickOpen: () =>
    set((s) => {
      if (s.quickOpenVisible) {
        clearOverlayReturnFocus("quickOpen", true);
        return { quickOpenVisible: false };
      }
      consumePendingOrClearOverlayReturnFocus("quickOpen");
      clearOverlayReturnFocus("commandPalette", true);
      clearOverlayReturnFocus("fileContentSearch", true);
      clearOverlayReturnFocus("taskRunner", true);
      clearOverlayReturnFocus("testExplorer", true);
      clearOverlayReturnFocus("pullRequests", true);
      // Close all other modals when opening quick open
      return {
        ...CLOSED_OVERLAYS,
        quickOpenVisible: true,
      };
    }),
  setCurrentModel: (m) => set({ currentModel: m }),
  setCurrentProvider: (p) => set({ currentProvider: p }),
  setCurrentProviderMeta: (meta) =>
    set({
      currentProviderId: String(meta.providerId || ""),
      currentProviderBaseUrl: String(meta.baseUrl || ""),
      currentWireApi: String(meta.wireApi || ""),
    }),
  setAvailableModels: (models) => set({ availableModels: models }),
  setAvailableModelLabels: (labels) => set({ availableModelLabels: labels }),
  setModelsSource: (source) => set({ modelsSource: source }),
  setAvailableSkills: (skills) => set({ availableSkills: skills }),
  setSlashCommands: (cmds) => set({ slashCommands: cmds }),
  setMarketplaceSkills: (skills) => set({ marketplaceSkills: skills }),
  setWorkingDirectory: (d) => {
    if (get().activeConversationDraftId && !workspaceRootsEqual(d, get().workingDirectory)) {
      get().startConversationDraft({
        bindWorkspace: Boolean(d), workspaceRoot: d || undefined, appMode: get().appMode,
        keepProjectsOpen: get().projectsOpen,
      });
      return;
    }
    set((s) => {
      const workspaceChanged = !workspaceRootsEqual(d, s.workingDirectory);
      const workspaceComposerDrafts = workspaceChanged && !s.conversationId
        ? { ...s.workspaceComposerDrafts, [activeComposerDraftKey(s)]: composerDraftOf(s) }
        : s.workspaceComposerDrafts;
      if (workspaceChanged) {
        cacheEditorStateForWorkspace(
          s.workingDirectory,
          s.editorTabs,
          s.activeTabPath,
          s.activeEditorPath,
        );
      }
      return {
        ...(workspaceChanged ? editorStateForWorkspace(d) : {}),
        workingDirectory: d,
        ...(workspaceChanged && !s.conversationId ? {
          terminalSessions: s.terminalSessions.filter((session) => matchesTerminalSessionOwner(session, { ...s, workingDirectory: d })),
          activeTerminalSessionId: null,
        } : {}),
        ...(workspaceChanged ? {
          availableSkills: [], selectedSkills: [], selectedMentions: [], mentionResults: [],
          slashCommands: [], runtimeCapabilities: null,
          scheduledTasks: [], scheduledTaskRuns: [],
          gitReviewRequest: null, rightPanelExpanded: false,
        } : {}),
        workspaceComposerDrafts,
        ...(workspaceChanged && !s.conversationId
          ? workspaceComposerDrafts[composerWorkspaceKey(d)] ?? emptyComposerDraft()
          : {}),
        workspaceGit: workspaceChanged ? null : s.workspaceGit,
        ...(workspaceChanged ? { gitChanges: { workingTree: [], staged: [], untracked: [], loading: false, workspaceRoot: d } } : {}),
        mcpServers: workspaceChanged ? [] : s.mcpServers,
      };
    });
    if (d) {
      requestWorkspaceTrust(d);
    }
  },
  setWorkspaceGit: (state) => set({ workspaceGit: state }),
  setDiffReviewState: (state) => set((current) => ({
    diffReview: state,
    ...(state && state.requestId !== current.diffReview?.requestId ? { gitReviewRequest: null } : {}),
  })),
  snapshotWorkbenchState: (conversationId) =>
    set((s) => {
      const draftContext = s.activeConversationDraftId ? s.conversationDrafts[s.activeConversationDraftId] : undefined;
      const targetId = conversationId || s.conversationId || (draftContext?.adopted ? draftContext.conversationId : undefined);
      if (!targetId) return { workspaceComposerDrafts: {
        ...s.workspaceComposerDrafts, [activeComposerDraftKey(s)]: composerDraftOf(s),
      } };
      return {
        conversationWorkbenchStates: storeConversationWorkbenchState(
          s,
          targetId,
          !s.conversationId && draftContext?.adopted && draftContext.conversationId === targetId
            ? { ...s.conversationWorkbenchStates[targetId], ...composerDraftOf(s) }
            : liveConversationWorkbenchState(s),
        ),
      };
    }),
  restoreWorkbenchState: (conversationId) =>
    set((s) => {
      const targetId = conversationId || s.conversationId || undefined;
      const stored = targetId
        ? s.conversationWorkbenchStates?.[targetId]
        : undefined;
      const next = cloneConversationWorkbenchState(stored ?? {
        ...emptyConversationWorkbenchState(),
        agentMode: targetId ? s.conversations.find(conversation => conversation.id === targetId)?.agentMode ?? "build" : "build",
        ...(!targetId ? s.workspaceComposerDrafts[activeComposerDraftKey(s)] : {}),
      });
      const terminalSessions = (next.terminalSessions ?? [])
        .filter((session) => session.conversationId === targetId)
        .map((session) => ({ ...session }));
      // Keep the preferred id until the authoritative terminal.list arrives.
      // It may not be present in an older UI cache, but clearing it here would
      // overwrite a valid backend session before reconciliation can occur.
      const activeTerminalSessionId = next.activeTerminalSessionId;
      return {
        diffReview: next.diffReview,
        gitReviewRequest: next.gitReviewRequest ?? null,
        previewArtifact: next.previewArtifact,
        livePreviewUrl: next.livePreviewUrl,
        previewServers: next.previewServers,
        previewLaunchConfigs: next.previewLaunchConfigs,
        previewLaunchProcesses: next.previewLaunchProcesses,
        previewVerification: next.previewVerification,
        previewOwnerConversationId: targetId ?? null,
        terminalSessions,
        activeTerminalSessionId,
        rightStackTab: next.rightStackTab === "sidechat" && !s.sideChatOpen ? "tasks" : next.rightStackTab,
        rightPanelOpen: next.rightPanelOpen,
        rightPanelExpanded: next.rightPanelExpanded ?? false,
        rightStackTabLocked: next.rightStackTabLocked,
        draft: next.draft,
        queuedEdit: next.queuedEdit,
        retainedInputEdit: next.retainedInputEdit,
        richDraft: next.richDraft,
        agentMode: next.agentMode ?? "build",
        goalMode: next.goalMode ?? false,
        attachments: next.attachments,
        quotedMessage: next.quotedMessage,
        selectedMentions: next.selectedMentions,
        selectedSkills: next.selectedSkills,
        allowedRemoteImageDomains: next.allowedRemoteImageDomains,
        ...(targetId
          ? {
              conversationWorkbenchStates: storeConversationWorkbenchState(
                s,
                targetId,
                { ...next, terminalSessions, activeTerminalSessionId },
              ),
            }
          : {}),
      };
    }),
  clearConversationWorkbenchState: (conversationId) =>
    set((s) => {
      const next = { ...(s.conversationWorkbenchStates ?? {}) };
      delete next[conversationId];
      if (s.conversationId !== conversationId) return { conversationWorkbenchStates: next };
      return {
        ...emptyConversationWorkbenchState(),
        previewOwnerConversationId: null,
        conversationWorkbenchStates: next,
      };
    }),
  updateDiffReviewFile: (path, patch) =>
    set((s) => ({
      diffReview: s.diffReview
        ? {
            ...s.diffReview,
            files: s.diffReview.files.map((file) =>
              diffFilePathsEqual(file.path, path, s.workingDirectory) ? { ...file, ...patch } : file,
            ),
            diff: diffFilePathsEqual(s.diffReview.selectedPath, path, s.workingDirectory) && patch.patch != null
              ? patch.patch
              : s.diffReview.diff,
          }
        : null,
    })),
  setDiffReviewSelectedPath: (path) =>
    set((s) => {
      if (!s.diffReview) return s;
      const file = s.diffReview.files.find((item) =>
        diffFilePathsEqual(item.path, path, s.workingDirectory),
      );
      return {
        diffReview: {
          ...s.diffReview,
          selectedPath: file?.path ?? path,
          diff: file?.patch ?? s.diffReview.diff,
        },
      };
    }),
  setDiffFileDecision: (path, decision) =>
    set((s) => {
      if (!s.diffReview) return s;
      const fileDecisions = Object.fromEntries(
        Object.entries(s.diffReview.fileDecisions).filter(([candidate]) =>
          !diffFilePathsEqual(candidate, path, s.workingDirectory),
        ),
      ) as Record<string, "approved" | "rejected">;
      fileDecisions[path] = decision;
      return {
        diffReview: {
          ...s.diffReview,
          fileDecisions,
          files: s.diffReview.files.map((f) =>
            diffFilePathsEqual(f.path, path, s.workingDirectory) ? { ...f, decision } : f,
          ),
        },
      };
    }),
  addDiffLineComment: (comment) =>
    set((s) => {
      if (!s.diffReview) return s;
      const root = s.diffReview.workspaceRoot ?? s.workingDirectory;
      const matches = (current: typeof comment) => diffFilePathsEqual(current.filePath, comment.filePath, root)
        && current.position.side === comment.position.side && current.position.line === comment.position.line;
      const existing = s.diffReview.lineComments ?? [];
      return {
        diffReview: {
          ...s.diffReview,
          lineComments: existing.some(matches) ? existing.map(current => matches(current) ? comment : current) : [...existing, comment],
        },
      };
    }),
  removeDiffLineComment: (position) =>
    set((s) => {
      if (!s.diffReview) return s;
      return {
        diffReview: {
          ...s.diffReview,
          lineComments: (s.diffReview.lineComments ?? []).filter(
            (c) => !(diffFilePathsEqual(c.position.path, position.path, s.diffReview!.workspaceRoot ?? s.workingDirectory)
              && c.position.side === position.side && c.position.line === position.line),
          ),
        },
      };
    }),
  submitDiffReviewWithComments: async () => {
    const s = get();
    if (!s.diffReview) return;
    const { requestId, lineComments, conversationId, turnId, messageId, taskId } = s.diffReview;
    const owner = { conversationId, turnId, messageId, taskId };
    const comments = lineComments ?? [];
    get().updateDiffReviewStatus(requestId, { status: "submitted", error: undefined }, owner);
    const feedbackComments: DiffComment[] = comments.map(comment => ({ type: "comment",
      content: [{ content_type: "text", text: comment.content }], position: comment.position,
      localDiffHunk: comment.localDiffHunk, localWorkspaceRoot: comment.localWorkspaceRoot }));
    const feedback = comments.length > 0
      ? formatDiffCommentsPrompt("Revise the proposed change using these review comments.", feedbackComments)
      : undefined;
    const command = buildApprovalResponseCommand(
      requestId,
      comments.length > 0 ? "reject" : "approve",
      { feedback, owner },
    );
    try {
      const result = await sendPromptResponseCommand(command);
      if (!commandResultSucceeded(result)) throw new Error(result.message || "审批未被后端接受");
      get().clearDiffReview(requestId, owner);
    } catch (error) {
      get().updateDiffReviewStatus(requestId, { status: "error", error: error instanceof Error ? error.message : "审批提交失败" }, owner);
    }
  },
  submitPartialApproval: async () => {
    const s = get();
    if (!s.diffReview) return;
    const { requestId, fileDecisions, files, conversationId, turnId, messageId, taskId } = s.diffReview;
    const owner = { conversationId, turnId, messageId, taskId };
    const approved = files
      .filter((file) => diffFileDecisionForPath(fileDecisions, file.path, s.workingDirectory) === "approved")
      .map((file) => file.path);
    const rejected = files
      .filter((file) => diffFileDecisionForPath(fileDecisions, file.path, s.workingDirectory) === "rejected")
      .map((file) => file.path);
    const action = rejected.length === 0 ? "approve" : "reject";
    const feedback = approved.length > 0 && rejected.length > 0
      ? [
          "The proposed tool call is atomic and was not executed.",
          `Reissue a new tool call containing only these approved files: ${approved.join(", ")}.`,
          `Do not include these rejected files: ${rejected.join(", ")}.`,
        ].join("\n")
      : rejected.length > 0
        ? `Do not modify these rejected files: ${rejected.join(", ")}.`
        : undefined;
    get().updateDiffReviewStatus(requestId, { status: "submitted", error: undefined }, owner);
    const command = buildApprovalResponseCommand(
      requestId,
      action,
      { feedback, owner },
    );
    try {
      const result = await sendPromptResponseCommand(command);
      if (!commandResultSucceeded(result)) throw new Error(result.message || "审批未被后端接受");
      get().clearDiffReview(requestId, owner);
    } catch (error) {
      get().updateDiffReviewStatus(requestId, { status: "error", error: error instanceof Error ? error.message : "审批提交失败" }, owner);
    }
  },
  setPreviewArtifact: (artifact) =>
    set((s) => {
      const value = cloneArtifactState(artifact);
      return {
        ...updatePreviewWorkbench(s, s.conversationId ?? undefined, { previewArtifact: value }),
        previewArtifact: value,
      };
    }),
  setConversationPreviewArtifact: (conversationId, artifact) =>
    set((s) => {
      const targetId = String(conversationId || "").trim();
      if (!targetId) return s;
      return updatePreviewWorkbench(s, targetId, { previewArtifact: cloneArtifactState(artifact) });
    }),
  setPreviewOwnerConversationId: (conversationId) =>
    set({ previewOwnerConversationId: String(conversationId || "").trim() || null }),
  restorePreviewState: (conversationId) =>
    set((s) => {
      const targetId = String(conversationId || s.conversationId || "").trim();
      const preview = previewStateForConversation(s, targetId || undefined);
      return {
        ...preview,
        previewOwnerConversationId: targetId || null,
      };
    }),
  setLivePreviewUrl: (url, conversationId) =>
    set((s) => {
      const targetId = String(conversationId || s.conversationId || "").trim();
      const value = url == null ? null : String(url);
      // Background preview events populate their own conversation cache, but
      // only an active conversation or an explicit open action may take over
      // the visible preview surface.
      const ownerPatch = value && (targetId === s.conversationId || !targetId)
        ? { previewOwnerConversationId: targetId || null }
        : s.previewOwnerConversationId === targetId
          ? { previewOwnerConversationId: null }
          : {};
      return {
        ...updatePreviewWorkbench(s, targetId || undefined, { livePreviewUrl: value }),
        ...(targetId === s.conversationId || !targetId ? { livePreviewUrl: value } : {}),
        ...ownerPatch,
      };
    }),
  openLivePreview: (url, conversationId) => {
    const normalizedUrl = /^https?:\/\//i.test(url.trim()) ? url.trim() : `http://${url.trim()}`;
    const targetId = String(conversationId || get().conversationId || "").trim();
    get().setLivePreviewUrl(normalizedUrl, targetId);
    if (targetId && targetId === get().conversationId) openWebInBrowser(normalizedUrl);
  },
  setPreviewServers: (servers, conversationId) =>
    set((s) => {
      const value = servers.map((server) => ({ ...server }));
      const targetId = String(conversationId || s.conversationId || "").trim();
      return {
        ...updatePreviewWorkbench(s, targetId || undefined, { previewServers: value }),
        ...(targetId === s.conversationId || !targetId ? { previewServers: value } : {}),
      };
    }),
  addPreviewServer: (server, conversationId) =>
    set((s) => {
      const targetId = String(conversationId || s.conversationId || "").trim();
      const current = targetId === s.conversationId
        ? s.previewServers
        : s.conversationWorkbenchStates?.[targetId]?.previewServers ?? [];
      const value = [
        ...current.filter((existing) => existing.port !== server.port),
        { ...server },
      ];
      return {
        ...updatePreviewWorkbench(s, targetId || undefined, { previewServers: value }),
        ...(targetId === s.conversationId || !targetId ? { previewServers: value } : {}),
      };
    }),
  removePreviewServer: (port, conversationId) =>
    set((s) => {
      const targetId = String(conversationId || s.conversationId || "").trim();
      const current = targetId === s.conversationId
        ? s.previewServers
        : s.conversationWorkbenchStates?.[targetId]?.previewServers ?? [];
      const value = current.filter((existing) => existing.port !== port);
      return {
        ...updatePreviewWorkbench(s, targetId || undefined, { previewServers: value }),
        ...(targetId === s.conversationId || !targetId ? { previewServers: value } : {}),
      };
    }),
  setPreviewLaunchConfigs: (configs, conversationId) =>
    set((s) => {
      const value = configs.map((config) => ({ ...config }));
      const targetId = String(conversationId || s.conversationId || "").trim();
      return {
        ...updatePreviewWorkbench(s, targetId || undefined, { previewLaunchConfigs: value }),
        ...(targetId === s.conversationId || !targetId ? { previewLaunchConfigs: value } : {}),
      };
    }),
  setPreviewLaunchProcesses: (processes, conversationId) =>
    set((s) => {
      const value = processes.map((process) => ({
        ...process,
        stderr_tail: process.stderr_tail ? [...process.stderr_tail] : process.stderr_tail,
        output_tail: process.output_tail?.map((line) => ({ ...line })),
      }));
      const targetId = String(conversationId || s.conversationId || "").trim();
      return {
        ...updatePreviewWorkbench(s, targetId || undefined, { previewLaunchProcesses: value }),
        ...(targetId === s.conversationId || !targetId ? { previewLaunchProcesses: value } : {}),
      };
    }),
  upsertPreviewLaunchProcess: (process, conversationId) =>
    set((s) => {
      const targetId = String(conversationId || s.conversationId || "").trim();
      const current = targetId === s.conversationId
        ? s.previewLaunchProcesses
        : s.conversationWorkbenchStates?.[targetId]?.previewLaunchProcesses ?? [];
      const value = [
        {
          ...process,
          stderr_tail: process.stderr_tail ? [...process.stderr_tail] : process.stderr_tail,
          output_tail: process.output_tail?.map((line) => ({ ...line })),
        },
        ...current.filter((existing) => existing.id !== process.id),
      ];
      return {
        ...updatePreviewWorkbench(s, targetId || undefined, { previewLaunchProcesses: value }),
        ...(targetId === s.conversationId || !targetId ? { previewLaunchProcesses: value } : {}),
      };
    }),
  removePreviewLaunchProcess: (id, conversationId) =>
    set((s) => {
      const targetId = String(conversationId || s.conversationId || "").trim();
      const current = targetId === s.conversationId
        ? s.previewLaunchProcesses
        : s.conversationWorkbenchStates?.[targetId]?.previewLaunchProcesses ?? [];
      const value = current.filter((process) => process.id !== id);
      return {
        ...updatePreviewWorkbench(s, targetId || undefined, { previewLaunchProcesses: value }),
        ...(targetId === s.conversationId || !targetId ? { previewLaunchProcesses: value } : {}),
      };
    }),
  setPreviewVerification: (verification, conversationId) =>
    set((s) => {
      const value = verification ? { ...verification } : null;
      const targetId = String(conversationId || s.conversationId || "").trim();
      return {
        ...updatePreviewWorkbench(s, targetId || undefined, { previewVerification: value }),
        ...(targetId === s.conversationId || !targetId ? { previewVerification: value } : {}),
      };
    }),
  setQuickOpenResults: (results) => set({ quickOpenResults: results, quickOpenLoading: false }),
  setQuickOpenLoading: (loading) => set({ quickOpenLoading: loading }),
  addFileChange: (change) =>
    set((s) => {
      const sequence = (s.fileChanges.at(-1)?.sequence ?? 0) + 1;
      return { fileChanges: [...s.fileChanges.slice(-99), { ...change, sequence, workspaceRoot: s.workingDirectory }] };
    }),
  bumpFileTreeVersion: () =>
    set((s) => ({ fileTreeVersion: s.fileTreeVersion + 1 })),
  requestFileTreeReveal: (path, kind = "folder") =>
    set((s) => {
      const panelSlots = ensureCodePanelSlots(s.panelSlots).map((slot) => ({ ...slot, focused: slot.kind === "editor" }));
      persistPanelSlots(panelSlots);
      return {
        appMode: "code",
        panelSlots,
        ...collapseLeftSidebarForCodeEntry(s),
        editorExplorerOpen: true,
        workspaceSearchOpen: false,
        rightPanelExpanded: false,
        settingsOpen: false,
        modelsOpen: false,
        skillsMarketplaceOpen: false,
        fileTreeRevealRequests: [
          ...s.fileTreeRevealRequests,
          {
            id: `reveal-${Date.now().toString(36)}-${s.fileTreeRevealRequests.length}`,
            path,
            kind,
            workspaceRoot: s.workingDirectory,
            task: { conversationId: s.conversationId, draftId: s.activeConversationDraftId },
          },
        ],
      };
    }),
  consumeFileTreeRevealRequest: (id) =>
    set((s) => ({
      fileTreeRevealRequests: s.fileTreeRevealRequests.filter((request) => request.id !== id),
    })),
  setMcpServers: (servers) => set({ mcpServers: servers }),
  setEnvVars: (entries) => set({ envVars: entries }),
  setGitChanges: (changes) =>
    set((s) => ({ gitChanges: { ...s.gitChanges, ...changes } })),
  setGitChangesLoading: (loading) =>
    set((s) => ({ gitChanges: { ...s.gitChanges, loading } })),
  invalidateGitOverview: (workspaceRoot) =>
    set((s) => ({
      gitOverviewInvalidation: {
        workspaceRoot: String(workspaceRoot ?? s.workingDirectory ?? "").trim(),
        version: s.gitOverviewInvalidation.version + 1,
      },
    })),
  requestGitChanges: () => {
    const state = get();
    if (!isGitBasedReviewEnabled() && !isGitBasedReviewBypassActive()) {
      if (state.gitChanges.loading) {
        set((s) => ({ gitChanges: { ...s.gitChanges, loading: false } }));
      }
      return;
    }
    // A requested navigation still leaves the old conversation visible in
    // the store. Its workspace is already being replaced on the server.
    // The mounted Git surfaces retry when that navigation settles.
    if (state.pendingConversationSwitchId || state.pendingConversationCreateId) return;
    const conversationId = String(state.conversationId || "").trim();
    const workspaceRoot = String(state.workingDirectory || "").trim();
    if (!conversationId || !workspaceRoot) {
      set((s) => ({
        gitChanges: {
          ...s.gitChanges,
          isGitRepo: undefined,
          error: undefined,
          workingTree: [],
          staged: [],
          untracked: [],
          loading: false,
          workspaceRoot,
          workingTreeRequestId: undefined,
          stagedRequestId: undefined,
          comparison: undefined,
        },
      }));
      return;
    }
    const workingTreeRequestId = createClientCommandId();
    const stagedRequestId = createClientCommandId();
    const hideWhitespace = readDiffViewPreference("hideWhitespace");
    set((s) => ({
      gitChanges: {
        ...s.gitChanges,
        error: undefined,
        loading: true,
        workspaceRoot,
        workingTreeRequestId,
        stagedRequestId,
        ...(s.gitChanges.comparison && (s.gitChanges.comparison.source === "unstaged" || s.gitChanges.comparison.source === "staged")
          ? { comparison: { ...s.gitChanges.comparison, loading: true, error: undefined,
              requestId: s.gitChanges.comparison.source === "staged" ? stagedRequestId : workingTreeRequestId } } : {}),
      },
    }));
    const workingTreeSent = sendClientCommand({
      type: "diff.git_working_tree",
      source: "unstaged",
      hide_whitespace: hideWhitespace,
      conversation_id: conversationId,
      workspace: workspaceRoot,
      request_id: workingTreeRequestId,
      client_command_id: workingTreeRequestId,
    }, { silent: true });
    const stagedSent = sendClientCommand({
      type: "diff.git_staged",
      hide_whitespace: hideWhitespace,
      conversation_id: conversationId,
      workspace: workspaceRoot,
      request_id: stagedRequestId,
      client_command_id: stagedRequestId,
    }, { silent: true });
    if (!workingTreeSent || !stagedSent) get().setGitChangesLoading(false);
    const comparison = get().gitChanges.comparison;
    if (comparison && comparison.source !== "unstaged" && comparison.source !== "staged") get().requestGitComparison(comparison);
  },
  requestGitComparison: (selection) => {
    const state = get();
    if (state.pendingConversationSwitchId || state.pendingConversationCreateId) return;
    const conversationId = state.conversationId;
    const workspaceRoot = state.workingDirectory;
    if (!conversationId || !workspaceRoot) return;
    const requestId = createClientCommandId();
    const current = state.gitChanges.comparison;
    const same = current?.source === selection.source && current.baseBranch === selection.baseBranch && current.commitSha === selection.commitSha;
    state.setGitChanges({ comparison: {
      ...(same ? current : { files: [] }),
      source: selection.source, baseBranch: selection.baseBranch, commitSha: selection.commitSha,
      loading: true, error: undefined, requestId,
    }, ...(selection.source === "unstaged" ? { workingTreeRequestId: requestId }
      : selection.source === "staged" ? { stagedRequestId: requestId } : {}) });
    const sent = sendClientCommand({
      type: selection.source === "staged" ? "diff.git_staged" : "diff.git_working_tree",
      source: selection.source,
      base_branch: selection.baseBranch, commit_sha: selection.commitSha,
      hide_whitespace: readDiffViewPreference("hideWhitespace"),
      conversation_id: conversationId, workspace: workspaceRoot,
      request_id: requestId, client_command_id: requestId,
    }, { silent: true });
    if (!sent) get().setGitChanges({ comparison: { ...get().gitChanges.comparison!, loading: false } });
  },
  });
};
