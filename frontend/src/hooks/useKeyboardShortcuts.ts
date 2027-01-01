import { useEffect } from "react";
import { toggleChangesPanel } from "../lib/changes-panel";
import { openWorkspaceReviewTab, toggleWorkspaceReviewTab } from "../desktop/workspace-tabs-bridge";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { useAppStore } from "../stores";
import { sendClientCommand } from "../protocol/ws-outbox";
import { pushToast } from "../overlays/ToastContainer";
import { translateApp } from "../i18n";
import { openSettings, requestSettingsNavigation } from "../lib/settings-navigation";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { NATIVE_MENU_SHORTCUT_ACTIONS, allowsShortcutSequences, isCodeShortcut, isModifierOnlyShortcutEvent, matchesShortcut, shortcutChords, type ShortcutActionId } from "../lib/keyboard-shortcuts";
import { dispatchSidebarAction, isSidebarAction } from "../lib/sidebar-navigation";
import { buildInterruptCommand } from "../lib/interrupt-command";
import { dictationController } from "../composer/dictation-controller";
import { NUMBER_SHORTCUT_GROUPS } from "../lib/shortcut-navigation";
import { SHORTCUT_DEFINITIONS } from "../lib/keyboard-shortcuts";
import { queueHistoryShortcutIsStandard, routeQueuedMessageHistory } from "../composer/queued-message-undo";
import { canExecuteThreadAction, captureThreadActionOwner, executeThreadAction, THREAD_ACTION_IDS, type ThreadActionId } from "../lib/thread-actions";
import { canNavigateSidebar, canNavigateSettingsHistory, isEditorTextFocused, isModalTarget, isTerminalClearShortcut, isTopLevelModalOpen, isVisibleTerminalFocused, recordingShortcut, shortcutBindingAllowedInContext } from "../lib/shortcut-context";
import { cancelPendingCodeCopy } from "../chat/copy-last-code-block";
import { focusBrowserAddressBar } from "../chat/open-web-in-browser";
import { handoffConversationWorktree } from "../lib/handoff-worktree";
import { currentNewConversationOptions } from "../lib/new-conversation";
import { useSpotlightStore } from "../overlays/spotlight-store";

const EXTENDED_SHORTCUT_ACTION_IDS = new Set<ShortcutActionId>([
  "temporaryChat", "forkThread", "nextThreadNeedingAttention", "clearAllUnreads",
  "togglePriorityFilter", "searchChatsPrevious", "previousRecentThread", "nextRecentThread",
  "recentThread1", "recentThread2", "recentThread3", "recentThread4", "recentThread5", "recentThread6",
  "copyConversationPath", "toggleWorkspaceTabs", "stepWorkspaceLayout", "showWorkspaceTabView", "closeOtherTabs",
  "reopenClosedTab", "editorNavigateBack", "editorNavigateForward", "focusMainChat", "focusSideChat", "toggleChatFocus",
  "switchToMode1", "switchToMode2", "switchToMode3",
  "environmentAction1", "environmentAction2", "environmentAction3", "environmentAction4",
  "environmentAction5", "environmentAction6", "environmentAction7", "environmentAction8", "environmentAction9",
  "gitCommit", "gitCreatePullRequest", "gitCreateDraftPullRequest", "gitCreateBranch",
  "gitMergePullRequest", "gitOpenPullRequest", "gitToggleBlame",
  "screenshotToCurrentChat", "screenshotToNewChat",
  "browserToggleAnnotationMode", "browserBookmarkPage",
  "composerSubmitInBackground", "composerCaptureAppshot", "composerAddPhotos", "composerAddFiles",
  "composerToggleDictation", "composerStartVoiceMode", "toggleTraceRecording", "toggleDebugModal",
  "forceReloadSkills", "openSkills", "manageTasks", "mcpSettings", "personalitySettings",
  "importExternalAgent", "openAvatarOverlay", "hideMiniOverlay", "wakeMiniOverlay", "tuckAwayMiniOverlay",
  "composer.queue", "composer.steer", "copyConversationMarkdown",
]);

const announceViewMode = (mode: string) => {
  const modeLabel = mode === "summary"
    ? translateApp("viewMode.summary")
    : mode === "normal"
      ? translateApp("viewMode.normal")
      : mode === "verbose"
        ? translateApp("viewMode.verbose")
        : `${mode.charAt(0).toUpperCase()}${mode.slice(1)}`;
  pushToast(translateApp("视图模式：{mode}", { mode: modeLabel }), "info", 1200);
};
const MODAL_SHORTCUT_ACTIONS = new Set<ShortcutActionId>([
  "commandPalette", "spotlightSearch", "settings", "shortcutHelp", "globalSearch", "openGeneralSettings",
]);
const isHistoryAction = (action: ShortcutActionId | undefined) => action === "navigateBack" || action === "navigateForward";
const dispatchHistory = (event: KeyboardEvent, action: "navigateBack" | "navigateForward") => {
  event.preventDefault();
  window.dispatchEvent(new Event(action === "navigateBack" ? "navigate-back" : "navigate-forward"));
};

const recentThreadMru: string[] = [];

function recordRecentThread(conversationId: string | null | undefined) {
  const id = String(conversationId || "").trim();
  if (!id) return;
  const idx = recentThreadMru.indexOf(id);
  if (idx >= 0) recentThreadMru.splice(idx, 1);
  recentThreadMru.unshift(id);
  if (recentThreadMru.length > 32) recentThreadMru.length = 32;
}

export function getRecentThreadIds(): string[] {
  const s = useAppStore.getState();
  const valid = new Set(s.conversations.filter(c => !c.archived).map(c => c.id));
  const merged = [...recentThreadMru.filter(id => valid.has(id))];
  for (const conv of s.conversations) {
    if (!conv.archived && !merged.includes(conv.id)) merged.push(conv.id);
  }
  return merged;
}

export function executeExtendedShortcutAction(action: ShortcutActionId): boolean {
  if (!EXTENDED_SHORTCUT_ACTION_IDS.has(action)) return false;
  void import("./extended-shortcut-actions").then(({ runExtendedShortcutAction }) => {
    runExtendedShortcutAction(action, getRecentThreadIds);
  });
  return true;
}

export const useKeyboardShortcuts = () => {
  useEffect(() => {
    recordRecentThread(useAppStore.getState().conversationId);
    const unsubMru = useAppStore.subscribe((state, prev) => {
      if (state.conversationId && state.conversationId !== prev.conversationId) {
        recordRecentThread(state.conversationId);
      }
    });
    return unsubMru;
  }, []);
  useEffect(() => {
    let pendingSequences: { action: ShortcutActionId; chords: string[] }[] = [];
    let sequenceIndex = 0;
    let sequenceTimer: ReturnType<typeof setTimeout> | null = null;
    const resetSequence = () => {
      pendingSequences = []; sequenceIndex = 0;
      if (sequenceTimer !== null) clearTimeout(sequenceTimer);
      sequenceTimer = null;
    };
    const onFileSearch = (event: KeyboardEvent) => {
      const state = useAppStore.getState();
      if (event.defaultPrevented || recordingShortcut()) return;
      if (event.isComposing || event.keyCode === 229 || event.repeat || !matchesShortcut(event, state.shortcutBindings.globalSearch)) return;
      if (window.__MINICODE_RUNTIME__?.desktop?.menu) {
        event.preventDefault(); event.stopPropagation();
        void window.__MINICODE_RUNTIME__.desktop.menu.execute("globalSearch");
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (capabilityFeatureEnabled(state.runtimeCapabilities, "global_search", true)) state.toggleQuickOpen();
    };
    const onKey = (e: KeyboardEvent, completedAction?: ShortcutActionId) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || recordingShortcut()) return;
      const s = useAppStore.getState();
      const match = (action: ShortcutActionId) => (s.appMode === "code" || !isCodeShortcut(action))
        && (completedAction !== undefined ? completedAction === action
          : s.shortcutBindings[action].some(binding => matchesShortcut(e, binding) && shortcutBindingAllowedInContext(e, binding, action)));
      if (e.repeat && !match("previousConversation") && !match("nextConversation")
        && !match("previousTab") && !match("nextTab")) return;
      const editorFocused = isEditorTextFocused();
      // Monaco owns Code's chord prefix and Delete Line.
      if (!completedAction && s.appMode === "code" && editorFocused
        && !(e.target instanceof Element && e.target.closest(".live-markdown-editor"))
        && (matchesShortcut(e, "Mod+K") || matchesShortcut(e, "Mod+Shift+K"))) return;
      if (editorFocused && (match("saveFile") || match("saveAllFiles"))) {
        e.preventDefault();
        window.dispatchEvent(new Event(match("saveAllFiles") ? "editor:save-all" : "editor:save"));
        return;
      }
      if (match("goToLine")) {
        const targetEl = (e.target instanceof Element ? e.target : document.activeElement instanceof Element ? document.activeElement : null);
        const inBrowser = Boolean(targetEl?.closest(".browser-panel, .mc-browser-panel, .mc-browser-address-input, webview"));
        const inFileViewer = Boolean(targetEl?.closest(".mc-file-viewer"));
        const inEditor = editorFocused || Boolean(targetEl?.closest(".editor-panel, .monaco-editor"));
        if (!inBrowser && (inFileViewer || inEditor)) {
          e.preventDefault();
          e.stopPropagation();
          window.dispatchEvent(new Event(inFileViewer ? "file-viewer:goto-line" : "editor:goto-line"));
          return;
        }
      }
      if (match("undoAppAction") || match("redoAppAction")) {
        const direction = match("undoAppAction") ? "undo" : "redo";
        if (routeQueuedMessageHistory(direction, queueHistoryShortcutIsStandard(e, direction)) === "handled") {
          e.preventDefault(); e.stopPropagation();
        }
        return;
      }
      // Frameless renderer input uses the same owned command as a native menu click.
      const modalOpen = isTopLevelModalOpen(s);
      if (!completedAction && !modalOpen && !isModalTarget(e.target) && isVisibleTerminalFocused(e.target) && isTerminalClearShortcut(e)) {
        e.preventDefault(); e.stopPropagation();
        window.dispatchEvent(new Event("clear-active-terminal"));
        return;
      }
      const threadAction = THREAD_ACTION_IDS.find(match);
      const nativeAction = NATIVE_MENU_SHORTCUT_ACTIONS.find(match);
      if (isSidebarAction(nativeAction)) {
        if (!canNavigateSidebar(s, e.target)) return;
        e.preventDefault();
        const menu = window.__MINICODE_RUNTIME__?.desktop?.menu;
        if (menu) void menu.execute(nativeAction);
        else dispatchSidebarAction(nativeAction);
        return;
      }
      const settingsHistory = isHistoryAction(nativeAction) && canNavigateSettingsHistory(s, e.target);
      if (window.__MINICODE_RUNTIME__?.desktop?.menu && nativeAction) {
        if ((modalOpen || isModalTarget(e.target)) && !MODAL_SHORTCUT_ACTIONS.has(nativeAction) && !settingsHistory) {
          return;
        }
        e.preventDefault();
        void window.__MINICODE_RUNTIME__.desktop.menu.execute(nativeAction);
        return;
      }
      const routeToComposer = (action: () => void) => {
        window.dispatchEvent(new Event("composer:focus"));
        if (s.skillsMarketplaceOpen) useAppStore.setState({ skillsMarketplaceOpen: false, skillsMarketplaceReturnTarget: "app", skillsMarketplaceReturnSettingsTab: null });
        const chat = s.panelSlots.find((slot) => slot.kind === "chat");
        if (s.appMode === "code") {
          s.setAppMode("cowork");
          if (chat) s.focusPanel(chat.id);
        }
        requestAnimationFrame(() => {
          const current = useAppStore.getState();
          if (current.conversationId !== s.conversationId
            || !workspaceRootsEqual(current.workingDirectory, s.workingDirectory)
            || isTopLevelModalOpen(current)) return;
          action();
        });
      };

      // The topmost dialog owns its keyboard context. Individual dialogs
      // handle Enter/Escape and navigation locally. Modal-routing shortcuts
      // remain global so users can close or switch top-level surfaces while a
      // search field is focused; workspace mutations stay blocked.
      if (modalOpen || isModalTarget(e.target)) {
        if (settingsHistory) return dispatchHistory(e, nativeAction);
        if (match("commandPalette")) { e.preventDefault(); s.toggleCommandPalette(); return; }
        if (match("spotlightSearch")) { e.preventDefault(); useSpotlightStore.getState().toggleSpotlight(); return; }
        if (match("settings")) { e.preventDefault(); requestSettingsNavigation(s.toggleSettings); return; }
        if (match("shortcutHelp")) { e.preventDefault(); s.toggleShortcutsHelp(); return; }
        if (match("globalSearch")) {
          e.preventDefault();
          if (capabilityFeatureEnabled(s.runtimeCapabilities, "global_search", true)) s.toggleQuickOpen();
          return;
        }
        if (match("openGeneralSettings")) { e.preventDefault(); openSettings("general"); return; }
        if (match("keyboardShortcuts")) { e.preventDefault(); openSettings("shortcuts"); return; }
        if (match("toggleDebugModal")) { e.preventDefault(); executeExtendedShortcutAction("toggleDebugModal"); return; }
        if (s.settingsOpen && match("find")) { e.preventDefault(); window.dispatchEvent(new Event("find-in-thread")); return; }
        return;
      }

      if (!completedAction && e.key === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (modalOpen || isModalTarget(e.target)) return;
        // Active dictation takes priority over interrupting a streaming turn.
        if (dictationController.cancelActive()) {
          e.preventDefault();
          return;
        }
        // Only an actually-running turn can be interrupted. Without this gate a
        // stray Escape while idle ran finishStreaming with no target message,
        // which cancels the plan and blocks every in-progress todo.
        if (!s.isStreaming) return;
        e.preventDefault();
        const command = buildInterruptCommand(s);
        sendClientCommand(command);
        return;
      }

      // Resolve slots through the same effective bindings as every command.
      // A displaced default must stay disabled even when its new owner cannot
      // run here (for example a sequence prefix inside a text field).
      for (const group of NUMBER_SHORTCUT_GROUPS) {
        if (!group.target) continue;
        const index = group.commandIds.findIndex(match);
        if (index < 0) continue;
        e.preventDefault();
        window.dispatchEvent(new CustomEvent(group.target === "tabs" ? "select-numbered-tab" : "select-numbered-chat", {
          detail: { index, conversationId: s.conversationId },
        }));
        return;
      }

      if (threadAction) {
        e.preventDefault();
        const owner = captureThreadActionOwner();
        if (owner) void executeThreadAction(threadAction, owner);
        return;
      }

      if (match("promptHistory")) {
        e.preventDefault();
        routeToComposer(() => window.dispatchEvent(new Event("composer:history-search")));
        return;
      }
      if (match("clearComposer")) {
        e.preventDefault();
        s.setDraft("");
        routeToComposer(() => document.querySelector<HTMLElement>("[data-composer-input]")?.focus());
        return;
      }
      if (match("processDetail")) {
        e.preventDefault();
        const next = s.viewMode === "normal" ? "verbose" : s.viewMode === "verbose" ? "summary" : "normal";
        s.setViewMode(next);
        announceViewMode(next);
        return;
      }
      if (match("toggleDiff") || match("sidePanel") || match("toggleReviewTab")) {
        e.preventDefault();
        toggleWorkspaceReviewTab();
        return;
      }
      if (match("openReviewTab")) {
        e.preventDefault();
        openWorkspaceReviewTab();
        return;
      }
      if (match("toggleWorkspaceTabs")) {
        e.preventDefault();
        executeExtendedShortcutAction("toggleWorkspaceTabs");
        return;
      }
      if (match("openPreview")) {
        e.preventDefault();
        s.setAppMode("code");
        s.setRightStackTab("preview");
        return;
      }
      if (match("globalSearch")) {
        e.preventDefault();
        if (capabilityFeatureEnabled(s.runtimeCapabilities, "global_search", true)) s.toggleQuickOpen();
        return;
      }
      if (match("workspaceSearch")) {
        e.preventDefault();
        if (capabilityFeatureEnabled(s.runtimeCapabilities, "global_search", true)) s.openWorkspaceSearch();
        return;
      }
      if (match("permissionMenu")) {
        e.preventDefault();
        routeToComposer(() => document.dispatchEvent(new CustomEvent("open-permission-menu")));
        return;
      }
      if (match("modelMenu")) {
        e.preventDefault();
        routeToComposer(() => document.dispatchEvent(new CustomEvent("open-model-menu")));
        return;
      }
      if (match("openModelPicker")) {
        e.preventDefault();
        routeToComposer(() => document.dispatchEvent(new CustomEvent("open-model-menu")));
        return;
      }
      if (match("openRecentModels")) {
        e.preventDefault();
        routeToComposer(() => document.dispatchEvent(new CustomEvent("open-model-menu", { detail: { view: "advanced" } })));
        return;
      }
      if (match("togglePlanMode")) {
        e.preventDefault();
        routeToComposer(() => window.dispatchEvent(new CustomEvent("composer:toggle-plan-mode")));
        return;
      }
      if (match("toggleFastMode")) {
        e.preventDefault();
        routeToComposer(() => window.dispatchEvent(new CustomEvent("composer:toggle-fast-mode")));
        return;
      }
      if (match("increaseReasoningEffort")) {
        e.preventDefault();
        routeToComposer(() => window.dispatchEvent(new CustomEvent("composer:step-reasoning-effort", { detail: { direction: 1, wrap: false } })));
        return;
      }
      if (match("decreaseReasoningEffort")) {
        e.preventDefault();
        routeToComposer(() => window.dispatchEvent(new CustomEvent("composer:step-reasoning-effort", { detail: { direction: -1, wrap: false } })));
        return;
      }
      if (match("cycleReasoningEffort")) {
        e.preventDefault();
        routeToComposer(() => window.dispatchEvent(new CustomEvent("composer:step-reasoning-effort", { detail: { direction: 1, wrap: true } })));
        return;
      }
      if (match("openProjectPicker")) {
        e.preventDefault();
        routeToComposer(() => window.dispatchEvent(new CustomEvent("composer:open-project-picker")));
        return;
      }
      if (match("openEnvironmentPicker")) {
        e.preventDefault();
        routeToComposer(() => window.dispatchEvent(new CustomEvent("composer:open-environment-picker")));
        return;
      }
      if (match("toggleWorktreeMode")) {
        e.preventDefault();
        const owner = captureThreadActionOwner();
        if (owner && owner.isGitRepo && !owner.archived) {
          void handoffConversationWorktree(owner.id, owner.title, owner.gitIsolated ? "local" : "worktree");
        }
        return;
      }
      if (match("openGeneralSettings")) {
        e.preventDefault();
        openSettings("general");
        return;
      }
      if (match("keyboardShortcuts")) {
        e.preventDefault();
        openSettings("shortcuts");
        return;
      }
      if (match("commandPalette")) { e.preventDefault(); s.toggleCommandPalette(); return; }
      if (match("spotlightSearch")) { e.preventDefault(); useSpotlightStore.getState().toggleSpotlight(); return; }
      if (match("newConversation")) { e.preventDefault(); s.startConversationDraft(currentNewConversationOptions(s)); return; }
      if (match("newProjectlessTask")) { e.preventDefault(); s.startConversationDraft({ appMode: "cowork", bindWorkspace: false }); return; }
      if (match("settings")) { e.preventDefault(); requestSettingsNavigation(s.toggleSettings); return; }
      if (match("shortcutHelp")) { e.preventDefault(); s.toggleShortcutsHelp(); return; }
      if (match("terminal")) {
        e.preventDefault();
        s.toggleTerminal();
        return;
      }
      if (match("closePanel")) {
        e.preventDefault();
        const focused = s.panelSlots.find((slot) => slot.focused);
        if (focused && s.panelSlots.length > 1) s.removePanel(focused.id);
        return;
      }
      if (match("leftSidebar")) {
        e.preventDefault();
        s.toggleLeftSidebar();
        return;
      }
      if (match("sideChat")) { e.preventDefault(); s.toggleSideChat(); return; }
      if (match("saveFile")) { e.preventDefault(); window.dispatchEvent(new Event("editor:save")); return; }
      if (match("saveAllFiles")) { e.preventDefault(); window.dispatchEvent(new Event("editor:save-all")); return; }
      if (match("closeEditor") && (editorFocused || !match("closeTab"))) { e.preventDefault(); window.dispatchEvent(new Event("editor:close-tab")); return; }
      if (match("closeTab")) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("close-tab", { detail: { source: "keyboard" } }));
        return;
      }
      if (match("closeWindow")) {
        e.preventDefault();
        const windowControls = window.__MINICODE_RUNTIME__?.desktop?.windowControls;
        if (windowControls?.close) void windowControls.close("keyboard");
        else window.close();
        return;
      }
      if (match("reopenClosedTab")) {
        if (!isVisibleTerminalFocused(e.target) && (!window.dispatchEvent(new Event("workspace:reopen-closed-tab", { cancelable: true }))
          || s.reopenClosedEditorTab())) {
          e.preventDefault(); e.stopPropagation(); return;
        }
      }
      for (const extendedId of [
        "temporaryChat", "forkThread", "nextThreadNeedingAttention", "clearAllUnreads", "togglePriorityFilter",
        "searchChatsPrevious", "previousRecentThread", "nextRecentThread",
        "recentThread1", "recentThread2", "recentThread3", "recentThread4", "recentThread5", "recentThread6",
        "copyConversationPath", "toggleWorkspaceTabs", "stepWorkspaceLayout", "showWorkspaceTabView", "closeOtherTabs",
        "editorNavigateBack", "editorNavigateForward", "focusMainChat", "focusSideChat", "toggleChatFocus",
        "switchToMode1", "switchToMode2", "switchToMode3",
        "environmentAction1", "environmentAction2", "environmentAction3", "environmentAction4", "environmentAction5",
        "environmentAction6", "environmentAction7", "environmentAction8", "environmentAction9",
        "gitCommit", "gitCreatePullRequest", "gitCreateDraftPullRequest", "gitCreateBranch",
        "gitMergePullRequest", "gitOpenPullRequest", "gitToggleBlame",
        "screenshotToCurrentChat", "screenshotToNewChat",
        "browserToggleAnnotationMode", "browserBookmarkPage",
        // Only the focused home composer owns the background submission chord.
        "composerCaptureAppshot", "composerAddPhotos", "composerAddFiles",
        "composerToggleDictation", "composerStartVoiceMode", "toggleTraceRecording", "toggleDebugModal",
        "forceReloadSkills", "openSkills", "manageTasks", "mcpSettings", "personalitySettings",
        "importExternalAgent", "openAvatarOverlay", "hideMiniOverlay", "wakeMiniOverlay", "tuckAwayMiniOverlay",
        "composer.queue", "composer.steer", "copyConversationMarkdown",
      ] as const) {
        if (match(extendedId)) {
          e.preventDefault();
          e.stopPropagation();
          executeExtendedShortcutAction(extendedId);
          return;
        }
      }
      if (match("newProject")) { e.preventDefault(); window.dispatchEvent(new Event("new-project")); return; }
      if (match("openFolder")) { e.preventDefault(); window.dispatchEvent(new Event("open-import-modal")); return; }
      if (match("bottomPanel")) { e.preventDefault(); window.dispatchEvent(new Event("toggle-bottom-panel")); return; }
      if (match("pinnedSummary")) { e.preventDefault(); window.dispatchEvent(new Event("toggle-pinned-summary")); return; }
      if (match("fileTree")) { e.preventDefault(); window.dispatchEvent(new Event("toggle-file-tree")); return; }
      if (match("browserTab")) { e.preventDefault(); window.dispatchEvent(new Event("open-browser-tab")); return; }
      if (match("find")) { e.preventDefault(); window.dispatchEvent(new Event("find-in-thread")); return; }
      if (match("findNext")) { e.preventDefault(); window.dispatchEvent(new Event("find-next-in-thread")); return; }
      if (match("findPrevious")) { e.preventDefault(); window.dispatchEvent(new Event("find-previous-in-thread")); return; }
      if (match("navigateBack")) return dispatchHistory(e, "navigateBack");
      if (match("navigateForward")) return dispatchHistory(e, "navigateForward");
      if (match("previousTab")) { e.preventDefault(); window.dispatchEvent(new Event("previous-tab")); return; }
      if (match("nextTab")) { e.preventDefault(); window.dispatchEvent(new Event("next-tab")); return; }
      if (match("browserAddress")) { e.preventDefault(); focusBrowserAddressBar(); return; }
    };
    const onSequences = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || recordingShortcut()) { resetSequence(); return; }
      if (event.repeat || isModifierOnlyShortcutEvent(event)) return;
      const state = useAppStore.getState();
      const owner = captureThreadActionOwner();
      const modalContext = isTopLevelModalOpen(state) || isModalTarget(event.target);
      const enabled = (action: ShortcutActionId) => action !== "composerSubmitInBackground" && (state.appMode === "code" || !isCodeShortcut(action))
        && (!modalContext || MODAL_SHORTCUT_ACTIONS.has(action) || (isHistoryAction(action) && canNavigateSettingsHistory(state, event.target))
          || (isSidebarAction(action) && canNavigateSidebar(state, event.target)))
        && (!THREAD_ACTION_IDS.includes(action as ThreadActionId)
          || owner !== null && !modalContext && canExecuteThreadAction(action as ThreadActionId, owner));
      const matchesNext = (candidate: { action: ShortcutActionId; chords: string[] }) => enabled(candidate.action)
        && shortcutBindingAllowedInContext(event, candidate.chords.join(" "), candidate.action) && matchesShortcut(event, candidate.chords[sequenceIndex]);
      let candidates = pendingSequences.filter(matchesNext);
      if (!candidates.length) {
        resetSequence();
        candidates = SHORTCUT_DEFINITIONS.flatMap(definition => !allowsShortcutSequences(definition.id) ? []
          : state.shortcutBindings[definition.id].flatMap(binding => {
            const chords = shortcutChords(binding);
            const candidate = { action: definition.id, chords };
            return chords.length > 1 && matchesNext(candidate) ? [candidate] : [];
          }));
      }
      if (!candidates.length) return;
      sequenceIndex += 1;
      const complete = candidates.find(candidate => candidate.chords.length === sequenceIndex);
      if (complete) {
        resetSequence(); onKey(event, complete.action); event.preventDefault(); return;
      }
      event.preventDefault(); pendingSequences = candidates;
      if (sequenceTimer !== null) clearTimeout(sequenceTimer);
      sequenceTimer = setTimeout(resetSequence, 1000);
    };
    const removeSequenceContext = useAppStore.subscribe((state, previous) => {
      if (state.shortcutBindings !== previous.shortcutBindings || state.conversationId !== previous.conversationId
        || state.activeConversationDraftId !== previous.activeConversationDraftId || state.pendingConversationSwitchId !== previous.pendingConversationSwitchId
        || state.appMode !== previous.appMode || !workspaceRootsEqual(state.workingDirectory, previous.workingDirectory)
        || state.settingsOpen !== previous.settingsOpen || state.modelsOpen !== previous.modelsOpen || state.skillsMarketplaceOpen !== previous.skillsMarketplaceOpen) resetSequence();
    });
    const onKeyDown = (event: KeyboardEvent) => onKey(event);
    window.addEventListener("keydown", onSequences, true);
    window.addEventListener("keydown", onFileSearch, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", resetSequence);
    return () => {
      resetSequence(); removeSequenceContext(); cancelPendingCodeCopy();
      window.removeEventListener("keydown", onSequences, true);
      window.removeEventListener("keydown", onFileSearch, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", resetSequence);
    };
  }, []);
};
