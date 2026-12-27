import { useI18n } from "../i18n";
import { flushSync } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import { chatFileIcon } from "../lib/chat-file-icons";
import { normalizeWorkspacePath, workspacePathWithin, workspaceRootsEqual } from "../lib/workspace-path";
import { workspaceRequestPath } from "../protocol/workspace-request-path";
import { selectCommandRecentFiles } from "./commandRecentFiles";
import { dispatchSidebarAction, isSidebarAction } from "../lib/sidebar-navigation";
import { Check, ChevronRight, Moon, Sun } from "../lib/icons";
import { projectOwnsConversation } from "../lib/project-registry";
import { canonicalWorkspacePath, workspaceDisplayName } from "../lib/workspace-display";
import { ThreadBubbleIcon } from "../components/ThreadBubbleIcon";
import { SourceNavigationNewChat } from "../components/SourceNavigationButton";
import { SearchFolderOpen } from "./CommandPaletteIcons";
import { codeThemesForVariant } from "../lib/code-themes";
import { defaultAppearanceColors, effectiveAppearanceColors } from "../lib/appearance-colors";
import { CodeThemePreview } from "./AppearanceCodeThemePicker";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { useAppStore } from "../stores";
import { sendClientCommand } from "../protocol/ws-outbox";
import { sendChatMessage } from "../chat/sendChatMessage";
import { toBackendPermissionMode } from "../protocol/permissions";
import { buildRuntimeSlashPaletteItems, executeRuntimeSlashCommand } from "../lib/runtime-commands";
import { buildInterruptCommand } from "../lib/interrupt-command";
import { openSettings } from "../lib/settings-navigation";
import { openCodeReview } from "../lib/code-review-navigation";
import { openFeedbackDiagnosticsModal } from "../lib/feedback-diagnostics-navigation";
import { openArtifactEditor } from "../lib/artifact-editor-navigation";
import { copyConversationSessionId } from "../lib/thread-actions";
import { CAPTURE_APPSHOT_EVENT } from "../desktop/AppshotsBridge";
import {
  selectNumberedTab,
  openWorkspaceReviewTab,
  toggleWorkspaceReviewTab,
  toggleWorkspaceTabsOverview,
} from "../desktop/workspaceTabsBridge";
import { pushToast } from "./ToastContainer";
import { desktop } from "../desktop/runtime";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { getPreviouslyFocusedElement, hasActiveFocusTrap, useFocusTrap } from "../hooks/useFocusTrap";
import { openPreviewServiceManager } from "../lib/preview-server-actions";
import { PreviewServiceCommandDialog } from "../panels/PreviewServerManager";
import { mountDialog } from "./DialogService";
import { openNewBrowserTab, resumeBrowserTab } from "../chat/openWebInBrowser";
import { formatShortcut, formatShortcutForDisplay, matchesShortcut, SHORTCUT_DEFINITIONS, translateShortcutLabel, type ShortcutActionId } from "../lib/keyboard-shortcuts";
import { executeExtendedShortcutAction } from "../hooks/useKeyboardShortcuts";
import { NUMBER_SHORTCUT_GROUPS } from "../lib/shortcut-navigation";
import { shortcutBindingAllowedInContext } from "../lib/shortcut-context";
import { dispatchQueuedMessageHistory, queuedMessageHistorySnapshot, subscribeQueuedMessageHistory } from "../composer/queued-message-undo";
import { useConversationSearch } from "../hooks/useConversationSearch";
import {
  currentSearchHost,
  searchResultCompositeKey,
  searchResultConversation,
  type ConversationSearchResult,
} from "../protocol/conversation-search";
import { navigateToHostConversation, resolveCatalogHostDisplayName } from "../desktop/threadCatalogSync";
import { WorkspaceSearchPanel } from "../panels/WorkspaceSearchPanel";
import { currentFileWorkspaceOwner, fileWorkspaceScope, searchFileWorkspace, workspaceFileAbsolutePath } from "../protocol/file-workspace";
import { searchWorkspaceText, type WorkspaceSearchFile } from "../protocol/workspace-search";
import { openWorkspaceSourceFile } from "../workspace/openWorkspaceFolder";
import { fsSearchFiles, isDesktop, pickDirectory, subscribeRuntimeUpdates } from "../desktop/runtime";
import { browserOwnerId, readBrowserWorkbench, writeBrowserWorkbench } from "../stores/browser-workbench";
import {
  isValidSpotlightReturnFocus,
  readFileMaskHistory,
  rememberFileMask,
  UNIFIED_SEARCH_SCOPES,
  useSpotlightStore,
  type UnifiedSearchScope,
} from "./spotlight-store";
import {
  acknowledgeOverlayReturnFocus,
  clearOverlayReturnFocus,
  getOverlayReturnFocus,
  handoffOverlayReturnFocus,
  type OverlayFocusHandoffKey,
} from "./CommandPaletteHandoff";

type CommandPaletteScope = UnifiedSearchScope | "code" | "images";
const COMMAND_PALETTE_SCOPES: readonly CommandPaletteScope[] = [...UNIFIED_SEARCH_SCOPES, "code", "images"];
const RECENT_SEARCHES_KEY = "minicode.commandPalette.recentSearches";
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|ico|bmp|avif)$/i;
const CODE_MASK_DEFAULT = "*.ts,*.tsx,*.js,*.jsx,*.py,*.rs,*.go,*.java,*.c,*.cpp,*.h,*.css,*.json";

function readRecentSearches(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_SEARCHES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 8)
      : [];
  } catch {
    return [];
  }
}

function writeRecentSearches(items: string[]): void {
  try {
    window.localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(items.slice(0, 8)));
  } catch {
    // Ignore storage quota errors in restricted sandboxes.
  }
}
import type { WorkspaceFileSearchTarget } from "../stores/types";
import { currentNewConversationOptions } from "../lib/new-conversation";
import { setCodeMainChatVisible } from "../shell/code-main-chat";
import { openWorkspaceGitView } from "../shell/codeSidebarStore";
import { cancelEditorTextFocus, requestEditorTextFocus } from "../panels/editorTextFocus";
import { getWorkspaceEditorSurface } from "../panels/applyWorkspaceBufferEdits";
import type { EditorTextSurface } from "../panels/editor-text-surface";
import { editorPathsEqual } from "../stores/shared-helpers";
import "./CommandPalette.css";
import "./UnifiedSearchDialog.css";

const EMPTY_CONVERSATIONS: never[] = [];
const skipHostSubscription = () => () => {};

interface PaletteAction {
  id: string;
  label: string;
  hint?: string;
  description?: string;
  preview?: string;
  keywords?: string;
  codeOnly?: boolean;
  keepOpen?: boolean;
  leading?: ReactNode;
  trailing?: ReactNode;
  groupLabel?: string | false;
  group: "最近会话" | "导航" | "工作区" | "命令";
  run: () => void | Promise<void>;
}

const isEditorCommandSupported = (surface: EditorTextSurface, commandId: string): boolean => {
  if (typeof surface.getAction === "function") {
    const action = surface.getAction(commandId) as ({ run: () => void; isSupported?: () => boolean } | null | undefined);
    if (action) {
      return typeof action.isSupported === "function" ? action.isSupported() : true;
    }
    if (typeof surface.trigger !== "function") return false;
  }
  return typeof surface.trigger === "function";
};

/* Bold the first case-insensitive occurrence of the query inside a label so
   filtering results show WHY each row matched. */
const highlightMatch = (label: string, query: string): React.ReactNode => {
  const q = query.trim();
  if (!q) return label;
  const idx = label.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return label;
  return (
    <>
      {label.slice(0, idx)}
      <strong style={{ color: "var(--accent-primary)", fontWeight: "var(--fw-semibold)" }}>
        {label.slice(idx, idx + q.length)}
      </strong>
      {label.slice(idx + q.length)}
    </>
  );
};

function isImeComposing(event: ReactKeyboardEvent<HTMLElement>): boolean {
  return (
    event.nativeEvent.isComposing
    || Boolean((event as unknown as { isComposing?: boolean }).isComposing)
    || event.keyCode === 229
    || event.nativeEvent.keyCode === 229
    || event.key === "Process"
  );
}

function CommandMenuSurface({ label, close, onKeyDown, onAfterClose, children, unifiedSearch, handoffKey, focusContainerOnMount }: {
  unifiedSearch?: boolean;
  label: string;
  close: () => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  onAfterClose?: () => void;
  handoffKey?: OverlayFocusHandoffKey;
  focusContainerOnMount?: boolean;
  children: ReactNode;
}) {
  const appMode = useAppStore((s) => s.appMode);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  returnFocusRef.current = handoffKey && typeof document !== "undefined"
    ? isValidSpotlightReturnFocus(getOverlayReturnFocus(handoffKey))
    : null;
  const dialogRef = useFocusTrap(true, returnFocusRef);
  const inertedWorkbenchChatRef = useRef<HTMLElement | null>(null);
  // Runs synchronously in commit before useFocusTrap's passive cleanup so a
  // stale #workbench-main-chat focus (captured directly or handed off across
  // overlays) cannot be restored when this menu closes while workbench owns
  // input. Also focuses the container on handoffs lacking autoFocus so the
  // outgoing overlay's trap cleanup does not leak focus transiently.
  useLayoutEffect(() => {
    if (handoffKey) acknowledgeOverlayReturnFocus(handoffKey);
    if (focusContainerOnMount && dialogRef.current && !dialogRef.current.contains(document.activeElement)) {
      dialogRef.current.focus({ preventScroll: true });
    }
    return () => {
      const chat = document.getElementById("workbench-main-chat");
      if (chat && chat.dataset.inputSurface === "workbench" && !chat.inert) {
        chat.inert = true;
        inertedWorkbenchChatRef.current = chat;
      }
      if (returnFocusRef.current && !isValidSpotlightReturnFocus(returnFocusRef.current)) {
        returnFocusRef.current = null;
      }
    };
  }, [dialogRef, focusContainerOnMount, handoffKey]);
  const afterCloseRef = useRef(onAfterClose);
  afterCloseRef.current = onAfterClose;
  useEffect(() => {
    if (handoffKey && !returnFocusRef.current) {
      returnFocusRef.current = isValidSpotlightReturnFocus(getOverlayReturnFocus(handoffKey));
    }
  }, [handoffKey]);
  useEffect(() => () => {
    returnFocusRef.current = null;
    const state = useAppStore.getState();
    if (handoffKey === "commandPalette" && (!state.commandPaletteOpen || state.workspaceSearchTarget)) {
      clearOverlayReturnFocus("commandPalette");
    } else if (handoffKey === "fileContentSearch" && (!state.commandPaletteOpen || !state.workspaceSearchTarget)) {
      clearOverlayReturnFocus("fileContentSearch");
    }
    const chat = inertedWorkbenchChatRef.current;
    inertedWorkbenchChatRef.current = null;
    if (chat && chat.isConnected && !chat.hidden) {
      const overlayStillOpen = state.commandPaletteOpen || state.quickOpenVisible
        || state.shortcutsHelpOpen || state.liveArtifactsOpen || state.taskRunnerOpen
        || state.testExplorerOpen || state.pullRequestsOpen || useSpotlightStore.getState().open;
      if (!overlayStillOpen) chat.inert = false;
    }
    // The trap's earlier cleanup restores its trigger first. Explicit pane
    // navigation then completes against the newly committed shell layout.
    const afterClose = afterCloseRef.current;
    if (afterClose) queueMicrotask(afterClose);
  }, [handoffKey]);
  return <div className="overlay-backdrop unified-search-backdrop" data-code-quick-pick={appMode === "code" ? "true" : undefined} onClick={close}>
    <div ref={dialogRef} className="modal-content command-palette-surface unified-search-dialog" data-unified-search={unifiedSearch || undefined} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}
      onClick={event => event.stopPropagation()} onKeyDown={event => {
        if (event.key === "Escape") {
          if (isImeComposing(event)) {
            event.stopPropagation();
            return;
          }
          if (!event.defaultPrevented) {
            event.preventDefault();
            event.stopPropagation();
            close();
            return;
          }
        }
        onKeyDown?.(event);
      }}>
      {children}
    </div>
  </div>;
}

function FileContentCommandMenu({ target, focusContainerOnMount }: {
  target: WorkspaceFileSearchTarget;
  focusContainerOnMount?: boolean;
}) {
  const { t } = useI18n();
  const scope = useAppStore(state => fileWorkspaceScope(state));
  const close = () => useAppStore.getState().closeWorkspaceSearch();
  useEffect(() => { if (scope !== target.owner.scopeId) close(); }, [scope, target.owner.scopeId]);
  return (
    <CommandMenuSurface
      label={t("files.search.title")}
      close={close}
      handoffKey="fileContentSearch"
      focusContainerOnMount={focusContainerOnMount}
    >
      <WorkspaceSearchPanel target={target} onNavigate={close} />
    </CommandMenuSurface>
  );
}

export const CommandPalette = () => {
  const target = useAppStore(state => state.workspaceSearchTarget);
  const commandPaletteOpen = useAppStore(state => state.commandPaletteOpen);
  const prevTargetRef = useRef<WorkspaceFileSearchTarget | null>(null);
  const prevPaletteOpenRef = useRef(false);
  const switchingToFileSearch = prevPaletteOpenRef.current && commandPaletteOpen && !prevTargetRef.current && Boolean(target);

  useLayoutEffect(() => {
    const prevTarget = prevTargetRef.current;
    const prevOpen = prevPaletteOpenRef.current;
    if (prevOpen && commandPaletteOpen && !prevTarget && target) {
      if (!getOverlayReturnFocus("fileContentSearch")) {
        const handedOff = isValidSpotlightReturnFocus(getOverlayReturnFocus("commandPalette"))
          ?? isValidSpotlightReturnFocus(getPreviouslyFocusedElement());
        if (handedOff) {
          handoffOverlayReturnFocus("fileContentSearch", handedOff);
          acknowledgeOverlayReturnFocus("fileContentSearch");
        }
      }
      clearOverlayReturnFocus("commandPalette", true);
    } else if (prevOpen && commandPaletteOpen && prevTarget && !target) {
      if (!getOverlayReturnFocus("commandPalette")) {
        const handedOff = isValidSpotlightReturnFocus(getOverlayReturnFocus("fileContentSearch"))
          ?? isValidSpotlightReturnFocus(getPreviouslyFocusedElement());
        if (handedOff) {
          handoffOverlayReturnFocus("commandPalette", handedOff);
          acknowledgeOverlayReturnFocus("commandPalette");
        }
      }
      clearOverlayReturnFocus("fileContentSearch", true);
    }
    prevTargetRef.current = target;
    prevPaletteOpenRef.current = commandPaletteOpen;
  }, [target, commandPaletteOpen]);

  const openHandoffModal = (
    key: "taskRunner" | "testExplorer" | "pullRequests",
    setOpen: (open: boolean) => void,
  ) => {
    const validTarget = isValidSpotlightReturnFocus(getOverlayReturnFocus("commandPalette"))
      ?? isValidSpotlightReturnFocus(getPreviouslyFocusedElement());
    handoffOverlayReturnFocus(key, validTarget);
    setOpen(true);
  };

  if (target) return <FileContentCommandMenu target={target} focusContainerOnMount={switchingToFileSearch} />;
  return (
    <CommandPaletteActions
      onOpenTaskRunner={() => openHandoffModal("taskRunner", useAppStore.getState().setTaskRunnerOpen)}
      onOpenTestExplorer={() => openHandoffModal("testExplorer", useAppStore.getState().setTestExplorerOpen)}
      onOpenPullRequests={() => openHandoffModal("pullRequests", useAppStore.getState().setPullRequestsOpen)}
    />
  );
};

const CommandPaletteActions = ({
  onOpenTaskRunner,
  onOpenTestExplorer,
  onOpenPullRequests,
}: {
  onOpenTaskRunner?: () => void;
  onOpenTestExplorer?: () => void;
  onOpenPullRequests?: () => void;
}) => {
  const { t: tr, locale } = useI18n();
  const commandPaletteOpen = useAppStore((s) => s.commandPaletteOpen);
  const commandPaletteInitialQuery = useAppStore((s) => s.commandPaletteInitialQuery);
  const appMode = useAppStore((s) => s.appMode);
  const desktopSearch = appMode !== "code" && isDesktop();
  const recentWorkspaces = useAppStore(s => s.commandPaletteOpen && desktopSearch ? s.recentWorkspaces : undefined);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const activeTabPath = useAppStore((s) => s.activeTabPath);
  const themeVariant = useAppStore((s) => s.resolvedTheme);
  const appearanceThemes = useAppStore((s) => s.appearanceThemes);
  const setCodeThemeId = useAppStore((s) => s.setCodeThemeId);
  const themeChoices = codeThemesForVariant(themeVariant);
  const currentThemeId = appearanceThemes[themeVariant]?.codeThemeId ?? "codex";
  const currentTheme = themeChoices.find(theme => theme.id === currentThemeId) ?? themeChoices.find(theme => theme.id === "codex")!;
  const shortcuts = useAppStore((s) => s.shortcutBindings);
  const [tabSlots, chatSlots] = NUMBER_SHORTCUT_GROUPS;
  const slotHint = (action: ShortcutActionId) => formatShortcutForDisplay(shortcuts[action][0] ?? "");
  const queueHistory = useSyncExternalStore(subscribeQueuedMessageHistory, queuedMessageHistorySnapshot);
  const panelSlots = useAppStore((s) => s.panelSlots);
  const slashCommands = useAppStore((s) => s.slashCommands);
  const toggleCommandPalette = useAppStore((s) => s.toggleCommandPalette);
  const setThemeMode = useAppStore((s) => s.setThemeMode);
  const addPanel = useAppStore((s) => s.addPanel);
  const openLivePreview = useAppStore((s) => s.openLivePreview);
  const togglePanelMaximized = useAppStore((s) => s.togglePanelMaximized);
  const removePanel = useAppStore((s) => s.removePanel);
  const resetPanelLayout = useAppStore((s) => s.resetPanelLayout);
  const openBottomTab = useAppStore((s) => s.openBottomTab);
  const openTerminal = useAppStore(s => s.openTerminal);
  const setRightStackTab = useAppStore((s) => s.setRightStackTab);
  // The palette is mounted while closed. Avoid subscribing to live
  // conversation projections until it is actually open.
  const conversations = useAppStore((s) => s.commandPaletteOpen ? s.conversations : EMPTY_CONVERSATIONS);
  const conversationId = useAppStore((s) => s.conversationId);
  const runtimeCapabilities = useAppStore((s) => s.runtimeCapabilities);
  const globalSearchEnabled = capabilityFeatureEnabled(runtimeCapabilities, "global_search", true);
  const agentEditorEnabled = capabilityFeatureEnabled(runtimeCapabilities, "agent_editor", true);
  const [query, setQuery] = useState("");
  const [themePage, setThemePage] = useState(false);
  const [paletteScope, setPaletteScope] = useState<CommandPaletteScope>("all");
  const themePageActive = themePage && (paletteScope === "all" || paletteScope === "actions");
  const [recentSearches, setRecentSearches] = useState<string[]>(() => readRecentSearches());
  const [fileMask, setFileMask] = useState("");
  const [maskHistory, setMaskHistory] = useState<string[]>(() => readFileMaskHistory());
  const [searchFolder, setSearchFolder] = useState<{ owner: string; path: string } | null>(null);
  // A pending query has no result yet. An empty array is a completed search.
  const [scopeFileHits, setScopeFileHits] = useState<Array<{ path: string; name: string }> | null>(null);
  const [scopeTextHits, setScopeTextHits] = useState<WorkspaceSearchFile[] | null>(null);
  const [scopeSearchError, setScopeSearchError] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const scopeTabsRef = useRef<HTMLDivElement | null>(null);
  const maskInputRef = useRef<HTMLInputElement | null>(null);
  const availableSkills = useAppStore((s) => s.availableSkills);
  const isConnected = useAppStore((s) => s.isConnected);
  const currentHostId = useSyncExternalStore(
    commandPaletteOpen && isDesktop() ? subscribeRuntimeUpdates : skipHostSubscription,
    () => currentSearchHost().hostId,
  );
  const searchOwner = JSON.stringify([currentHostId, conversationId, workingDirectory]);
  const effectiveSearchRoot = searchFolder?.owner === searchOwner ? searchFolder.path : workingDirectory.trim();
  const searchFiles = commandPaletteOpen && !!effectiveSearchRoot && (paletteScope === "files" || paletteScope === "images");
  const searchText = commandPaletteOpen && !!effectiveSearchRoot && !!query.trim() && (paletteScope === "text" || paletteScope === "code");
  useEffect(() => {
    if (!commandPaletteOpen) {
      setPaletteScope("all");
      setScopeSearchError("");
    }
  }, [commandPaletteOpen]);
  useEffect(() => {
    setScopeFileHits(null);
    if (!searchFiles) return;
    let cancelled = false;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const load = async () => {
        try {
          // Both workspace search endpoints require a nonempty query. The native picker accepts an empty one.
          if (!query.trim() && (isConnected || conversationId)) return [];
          if (isConnected) {
            const owner = currentFileWorkspaceOwner(useAppStore.getState());
            const response = await searchFileWorkspace({ ...owner, browserRoot: effectiveSearchRoot }, query.trim(), controller.signal);
            const items = (response.results ?? []).filter((e) => !e.is_dir).map((e) => ({
              path: e.path,
              name: e.name || e.path.split(/[/\\]/).pop() || e.path,
            }));
            return (paletteScope === "images" ? items.filter((e) => IMAGE_EXT_RE.test(e.path)) : items).slice(0, 30);
          }
          const local = await fsSearchFiles(effectiveSearchRoot, query.trim(), 50, "file", controller.signal);
          const mapped = local.map((e) => ({ path: e.path, name: e.name }));
          return (paletteScope === "images" ? mapped.filter((e) => IMAGE_EXT_RE.test(e.path)) : mapped).slice(0, 30);
        } catch {
          return [];
        }
      };
      void load().then((hits) => {
        if (!cancelled) setScopeFileHits(hits);
      });
    }, 100);
    return () => { cancelled = true; window.clearTimeout(timer); controller.abort(); };
  }, [searchFiles, paletteScope, effectiveSearchRoot, searchOwner, conversationId, query, isConnected]);
  useEffect(() => {
    setScopeTextHits(null);
    setScopeSearchError("");
    if (!searchText) return;
    let cancelled = false;
    const controller = new AbortController();
    const activeMask = paletteScope === "code" ? (fileMask.trim() || CODE_MASK_DEFAULT) : fileMask;
    if (fileMask.trim()) setMaskHistory(rememberFileMask(fileMask));
    const timer = window.setTimeout(() => {
      const owner = currentFileWorkspaceOwner(useAppStore.getState());
      void searchWorkspaceText(
        effectiveSearchRoot,
        { query: query.trim(), regex: false, caseSensitive: false, wholeWord: false, include: activeMask, exclude: "" },
        [],
        controller.signal,
        owner.conversationId ? owner : undefined,
      )
        .then((result) => {
          if (!cancelled) setScopeTextHits(result.files ?? []);
        })
        .catch((reason) => {
          if (!cancelled && !controller.signal.aborted) {
            setScopeTextHits([]);
            setScopeSearchError(reason instanceof Error ? reason.message : String(reason));
          }
        });
    }, 150);
    return () => { cancelled = true; window.clearTimeout(timer); controller.abort(); };
  }, [searchText, paletteScope, effectiveSearchRoot, searchOwner, query, fileMask]);
  const [activeIdx, setActiveIdx] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const activeOptionRef = useRef<HTMLButtonElement | null>(null);
  const selectionSourceRef = useRef<"keyboard" | "reset" | "pointer">("reset");
  const keyboardNavigatingRef = useRef(false);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const paneFocusRef = useRef<{ kind: "chat" | "editor"; slotId: string; scope: string } | null>(null);
  const pendingEditorCommandRef = useRef<{ scope: string; workspaceRoot: string; path: string; commandId: string; slotId: string | null } | null>(null);
  const trimmedQuery = query.trim().toLowerCase();
  const searchChatBodies = paletteScope === "chats"
    || (paletteScope === "all" && (!desktopSearch || trimmedQuery.length >= 3 || /^\p{Script=Han}{2}$/u.test(trimmedQuery)));
  const bodySearch = useConversationSearch({
    query, enabled: commandPaletteOpen && globalSearchEnabled && !themePageActive && searchChatBodies, includeCrossHost: true,
  });
  const searchLoading = bodySearch.loading || (searchFiles && scopeFileHits === null) || (searchText && scopeTextHits === null);
  // Closing the palette never dismisses a pending approval; the approval lives
  // in the composer. Esc and outside clicks must return to it.
  const closePaletteIfIdle = () => {
    if (themePageActive) {
      setThemePage(false);
      setQuery("");
      setActiveIdx(0);
      inputRef.current?.focus();
      return;
    }
    toggleCommandPalette();
  };

  useEffect(() => {
    if (commandPaletteOpen) {
      paneFocusRef.current = null;
      pendingEditorCommandRef.current = null;
      selectionSourceRef.current = "reset";
      keyboardNavigatingRef.current = false;
      lastPointerRef.current = null;
      setThemePage(false);
      setQuery(commandPaletteInitialQuery || "");
      setActiveIdx(0);
      sendClientCommand({ type: "commands.list" });
    }
  }, [commandPaletteOpen, commandPaletteInitialQuery]);

  const focusedPane = panelSlots.find((slot) => slot.focused) ?? panelSlots[0];
  const requestPaneFocus = (kind: "chat" | "editor") => {
    let state = useAppStore.getState();
    let slot = state.panelSlots.find(panel => panel.kind === kind);
    if (!slot && kind === "editor") {
      state.addPanel({ id: `editor-${Date.now()}`, kind: "editor", label: "Editor" });
      state = useAppStore.getState();
      slot = state.panelSlots.find(panel => panel.kind === kind);
    }
    if (!slot) return;
    paneFocusRef.current = { kind, slotId: slot.id, scope: fileWorkspaceScope(state) };
    state.focusPanel(slot.id);
  };
  const completePaneFocus = () => {
    const editorCommand = pendingEditorCommandRef.current;
    pendingEditorCommandRef.current = null;
    if (editorCommand) {
      const state = useAppStore.getState();
      if (
        !state.commandPaletteOpen
        && !state.pendingConversationSwitchId
        && !hasActiveFocusTrap()
        && state.appMode === "code"
        && fileWorkspaceScope(state) === editorCommand.scope
        && editorPathsEqual(state.activeTabPath, editorCommand.path, editorCommand.workspaceRoot)
      ) {
        if (editorCommand.slotId && state.panelSlots.some((slot) => slot.id === editorCommand.slotId && slot.kind === "editor")) {
          state.focusPanel(editorCommand.slotId);
        }
        const surface = getWorkspaceEditorSurface(editorCommand.workspaceRoot, editorCommand.path);
        if (surface) {
          surface.focus();
          const action = surface.getAction?.(editorCommand.commandId);
          if (action) void action.run();
          else surface.trigger?.("minicode.editor-action", editorCommand.commandId, {});
        }
      }
      return;
    }
    const request = paneFocusRef.current;
    paneFocusRef.current = null;
    if (!request) return;
    const state = useAppStore.getState();
    if (state.commandPaletteOpen || state.pendingConversationSwitchId || hasActiveFocusTrap() || fileWorkspaceScope(state) !== request.scope
      || !state.panelSlots.some(slot => slot.id === request.slotId && slot.kind === request.kind)) return;
    if (request.kind === "editor") {
      if (state.appMode !== "code") return;
      state.focusPanel(request.slotId);
      requestEditorTextFocus(request.slotId);
      return;
    }
    cancelEditorTextFocus();
    if (state.appMode === "code") {
      // Use the existing return-to-main-chat layout path when a tool pane or
      // the single-page editor has hidden the primary composer.
      if (state.rightPanelOpen) state.setRightPanelOpen(false);
      setCodeMainChatVisible(true);
    } else state.focusPanel(request.slotId);
    requestAnimationFrame(() => {
      const current = useAppStore.getState();
      if (!current.commandPaletteOpen && !current.pendingConversationSwitchId && !hasActiveFocusTrap() && fileWorkspaceScope(current) === request.scope
        && current.panelSlots.some(slot => slot.id === request.slotId && slot.focused)) {
        window.dispatchEvent(new Event("composer:focus"));
      }
    });
  };
  const runRuntimeSlashCommand = async (commandLine: string) => {
    await executeRuntimeSlashCommand(commandLine, {
      getState: useAppStore.getState,
      setState: useAppStore.setState,
      sendClientCommand,
      sendChatMessage,
      confirmClear: async () => {
        const { showConfirm } = await import("./DialogService");
        return showConfirm({
          title: tr("清空会话"),
          message: tr("清空当前会话视图中的所有消息？此操作无法撤销。"),
          confirmLabel: tr("清空"),
          danger: true,
        });
      },
    });
  };
  const runtimeSlashActions: PaletteAction[] = buildRuntimeSlashPaletteItems(slashCommands, {
    exclude: ["clear", "skills", "compact", "new"],
  }).map((command) => ({
    id: command.id,
    label: tr("运行 {v0}", { v0: command.name }),
    hint: command.description || tr("斜杠命令"),
    group: "命令",
    run: () => runRuntimeSlashCommand(command.commandLine),
  }));

  const conversationCandidates = conversations.filter(
    (c) => !c.ephemeral && !c.archived && !c.attachedToThreadId && c.conversationType !== "side_chat",
  );
  const metadataMatches = trimmedQuery && globalSearchEnabled
    ? conversationCandidates.filter((c) =>
        `${c.title ?? ""} ${c.goal?.text ?? ""}`.toLowerCase().includes(trimmedQuery),
      )
    : desktopSearch && !trimmedQuery
      ? conversationCandidates.slice(0, paletteScope === "all" ? 5 : 20)
      : conversationCandidates.filter(c => c.id !== conversationId).slice(0, 9);
  const contentMatches = new Map<string, ConversationSearchResult>(
    bodySearch.results
      .filter((result) => {
        if (result.conversation.ephemeral || result.conversation.archived || result.conversation.conversation_type === "side_chat") return false;
        const resultHostId = result.host_id?.trim() || currentHostId;
        if (resultHostId === currentHostId && conversations.some(c => c.id === result.conversation.id && (c.ephemeral || c.archived))) {
          return false;
        }
        return true;
      })
      .map(result => [searchResultCompositeKey(result, currentHostId), result]),
  );
  type MatchedConversationEntry = {
    key: string;
    conversation: (typeof conversationCandidates)[number];
    hostId: string;
    hostName?: string;
    match?: ConversationSearchResult;
  };
  const matchedEntries: MatchedConversationEntry[] = (() => {
    if (!(trimmedQuery && globalSearchEnabled)) {
      return metadataMatches.map(c => ({
        key: `${currentHostId}:${c.id}`,
        conversation: c,
        hostId: currentHostId,
      }));
    }
    const merged = new Map<string, MatchedConversationEntry>();
    for (const c of metadataMatches) {
      const compositeKey = `${currentHostId}:${c.id}`;
      const match = contentMatches.get(compositeKey);
      merged.set(compositeKey, {
        key: compositeKey,
        conversation: c,
        hostId: currentHostId,
        hostName: match?.host_name,
        match,
      });
    }
    for (const [compositeKey, result] of contentMatches.entries()) {
      if (merged.has(compositeKey)) continue;
      const resultHostId = result.host_id?.trim() || currentHostId;
      const existing = resultHostId === currentHostId
        ? conversationCandidates.find(c => c.id === result.conversation.id)
        : undefined;
      merged.set(compositeKey, {
        key: compositeKey,
        conversation: existing || searchResultConversation(result),
        hostId: resultHostId,
        hostName: result.host_name,
        match: result,
      });
    }
    return [...merged.values()].sort((a, b) => b.conversation.updatedAt.localeCompare(a.conversation.updatedAt));
  })();
  const recentConversationActions: PaletteAction[] = matchedEntries.map((entry, i) => {
    const c = entry.conversation;
    const isForeignHost = entry.hostId !== currentHostId;
    const hostLabel = entry.hostName || resolveCatalogHostDisplayName(entry.hostId);
    const shortcut = desktopSearch || trimmedQuery || i >= chatSlots.commandIds.length ? "" : slotHint(chatSlots.commandIds[i]);
    const project = desktopSearch && !isForeignHost && !c.projectlessOutputDir
      ? recentWorkspaces?.find(item => projectOwnsConversation(item, c)) : undefined;
    const description = !desktopSearch ? undefined : isForeignHost ? hostLabel : c.projectlessOutputDir ? undefined
      : project?.name || workspaceDisplayName(canonicalWorkspacePath(c.worktreePath || c.workspaceRoot || c.executionCwd), "");
    const goal = c.goal?.text ?? "";
    const goalStart = Math.max(0, goal.toLowerCase().indexOf(trimmedQuery) - 20);
    const goalHint = trimmedQuery && goal
      ? `${goalStart ? "…" : ""}${goal.slice(goalStart, goalStart + 80)}` : "";
    const match = entry.match;
    return {
      id: isForeignHost ? `conversation.switch.${entry.hostId}.${c.id}` : `conversation.switch.${c.id}`,
      label: c.title || tr("未命名会话"),
      hint: !desktopSearch && isForeignHost ? hostLabel : shortcut,
      description,
      leading: desktopSearch ? <ThreadBubbleIcon /> : undefined,
      groupLabel: desktopSearch ? tr("聊天") : undefined,
      preview: match?.snippet || goalHint,
      group: "最近会话",
      run: () => {
        void navigateToHostConversation({
          conversationId: c.id,
          hostId: entry.hostId,
          hostName: hostLabel,
          messageId: match?.message_id || undefined,
          expectedSessionId: match && !isForeignHost ? bodySearch.sessionId : undefined,
        });
      },
    };
  });

  const activeEditorSurface = commandPaletteOpen && appMode === "code" && workingDirectory && activeTabPath
    ? getWorkspaceEditorSurface(workingDirectory, activeTabPath)
    : undefined;
  const scheduleEditorCommand = (commandId: string) => {
    const state = useAppStore.getState();
    if (state.appMode !== "code" || !state.workingDirectory || !state.activeTabPath) return;
    const slot = state.panelSlots.find((panel) => panel.kind === "editor" && panel.focused)
      ?? state.panelSlots.find((panel) => panel.kind === "editor");
    pendingEditorCommandRef.current = {
      scope: fileWorkspaceScope(state),
      workspaceRoot: state.workingDirectory,
      path: state.activeTabPath,
      commandId,
      slotId: slot?.id ?? null,
    };
  };
  const editorCommandSpecs: ReadonlyArray<{ id: string; commandId: string; label: string; keywords: string }> = [
    { id: "workbench.action.files.revert", commandId: "workbench.action.files.revert", label: locale === "en-US" ? "File: Revert File" : "文件: 还原文件", keywords: "File Revert File revert 还原文件" },
    { id: "editor.formatDocument", commandId: "editor.action.formatDocument", label: tr("格式化文档"), keywords: "Format Document formatDocument" },
    { id: "editor.gotoLine", commandId: "editor.action.gotoLine", label: tr("跳转到行/列"), keywords: "Go to Line Column gotoLine" },
    { id: "editor.find", commandId: "actions.find", label: tr("查找"), keywords: "Find" },
    { id: "editor.replace", commandId: "editor.action.startFindReplaceAction", label: tr("查找并替换"), keywords: "Find and Replace" },
    { id: "editor.revealDefinition", commandId: "editor.action.revealDefinition", label: tr("转到定义"), keywords: "Go to Definition" },
    { id: "editor.findReferences", commandId: "editor.action.referenceSearch.trigger", label: tr("查找所有引用"), keywords: "Find All References" },
    { id: "editor.rename", commandId: "editor.action.rename", label: tr("重命名符号"), keywords: "Rename Symbol" },
    { id: "editor.foldAll", commandId: "editor.foldAll", label: tr("全部折叠"), keywords: "Fold All Collapse All" },
    { id: "editor.unfoldAll", commandId: "editor.unfoldAll", label: tr("全部展开"), keywords: "Unfold All Expand All" },
  ];
  const activeEditorActions: PaletteAction[] = activeEditorSurface
    ? editorCommandSpecs
        .filter((spec) => isEditorCommandSupported(activeEditorSurface, spec.commandId))
        .map((spec) => ({
          id: spec.id,
          codeOnly: true,
          label: spec.label,
          keywords: spec.keywords,
          group: "命令" as const,
          run: () => scheduleEditorCommand(spec.commandId),
        }))
    : [];

  const unsortedActions: PaletteAction[] = [
    ...recentConversationActions,
    ...activeEditorActions,
    ...(queueHistory.undo ? [{ id: "undoAppAction", label: tr("撤销"), hint: formatShortcut(shortcuts.undoAppAction),
      group: "命令" as const, run: () => { dispatchQueuedMessageHistory("undo"); } }] : []),
    ...(queueHistory.redo ? [{ id: "redoAppAction", label: tr("重做"), hint: formatShortcut(shortcuts.redoAppAction),
      group: "命令" as const, run: () => { dispatchQueuedMessageHistory("redo"); } }] : []),
    {
      id: "conversation.new",
      label: desktopSearch ? tr("新聊天") : tr("新建会话"),
      keywords: desktopSearch ? tr("新建会话") : undefined,
      hint: desktopSearch ? slotHint("newConversation") : formatShortcut(shortcuts.newConversation),
      leading: desktopSearch ? <SourceNavigationNewChat size={16} /> : undefined,
      group: "导航",
      run: () => {
        const state = useAppStore.getState();
        state.startConversationDraft(currentNewConversationOptions(state));
      },
    },
    ...(desktopSearch ? [{
      id: "openFolder",
      label: tr("打开文件夹"),
      keywords: "openFolder",
      group: "导航" as const,
      hint: slotHint("openFolder"),
      leading: <SearchFolderOpen size={16} />,
      run: () => {
        // The same listener as the Open Folder shortcut declines commands under a modal.
        flushSync(() => useAppStore.setState({ commandPaletteOpen: false, commandPaletteInitialQuery: "" }));
        window.dispatchEvent(new Event("open-import-modal"));
      },
    }] : []),
    {
      id: "conversation.new.isolated",
      codeOnly: true,
      label: tr("新建隔离会话"),
      hint: tr("独立分支"),
      group: "导航",
      run: () => {
        const state = useAppStore.getState();
        sendClientCommand({
          type: "conversation.create",
          conversation_type: "main",
          git_isolated: true,
          workspace_root: state.workingDirectory,
          permission_mode: toBackendPermissionMode(state.permissionMode),
        });
      },
    },
    {
      id: "theme",
      label: locale === "en-US" ? "Theme" : "主题",
      preview: currentTheme.label,
      keywords: "theme appearance color preset dark light night 主题 外观 配色",
      group: "导航",
      leading: themeVariant === "dark" ? <Moon size={16} /> : <Sun size={16} />,
      trailing: <ChevronRight size={16} />,
      keepOpen: true,
      run: () => { setThemePage(true); setQuery(""); setActiveIdx(0); inputRef.current?.focus(); },
    },
    {
      id: "settings",
      label: tr("打开设置"),
      hint: formatShortcut(shortcuts.settings),
      group: "导航",
      run: () => openSettings(),
    },
    ...(desktop()?.help ? [
      {
        id: "help.about",
        label: locale === "en-US" ? "About MiniCode" : "关于 MiniCode",
        hint: locale === "en-US" ? "Help" : "帮助",
        group: "导航" as const,
        run: () => { void desktop()?.help?.openAbout(); },
      },
      {
        id: "help.taskManager",
        label: locale === "en-US" ? "Open Process Task Manager" : "打开进程任务管理器",
        hint: locale === "en-US" ? "Help" : "帮助",
        group: "导航" as const,
        run: () => { void desktop()?.help?.openTaskManager(); },
      },
      {
        id: "help.toggleTrace",
        label: locale === "en-US" ? "Toggle Performance Trace Recording" : "切换性能 Trace 录制",
        hint: locale === "en-US" ? "Help" : "帮助",
        group: "导航" as const,
        run: () => { void desktop()?.help?.toggleTrace(); },
      },
      {
        id: "help.restartRecordStartup",
        label: locale === "en-US" ? "Restart and Record Startup Trace" : "重启并录制启动 Trace",
        hint: locale === "en-US" ? "Help" : "帮助",
        group: "导航" as const,
        run: () => { void desktop()?.help?.restartRecordStartup(); },
      },
    ] : []),
    {
      id: "panel.editor",
      codeOnly: true,
      label: tr("打开编辑器"),
      hint: tr("工作区文件"),
      group: "工作区",
      run: () =>
        addPanel({ id: `editor-${Date.now()}`, kind: "editor", label: "Editor" }),
    },
    {
      id: "editor.reopenClosedTab",
      codeOnly: true,
      label: tr("重新打开已关闭的编辑器"),
      hint: formatShortcut("Mod+Shift+T"),
      group: "工作区",
      run: () => { useAppStore.getState().reopenClosedEditorTab(); },
    },
    ...(globalSearchEnabled ? [{
      id: "workspace.search.content",
      codeOnly: true,
      label: tr("搜索项目内容"),
      hint: formatShortcut(shortcuts.workspaceSearch),
      group: "工作区" as const,
      run: () => useAppStore.getState().openWorkspaceSearch(),
    }] : []),
    {
      id: "workspace.problems",
      codeOnly: true,
      label: tr("查看代码问题"),
      hint: tr("诊断与修复"),
      group: "工作区",
      run: () => openBottomTab("problems"),
    },
    {
      id: "preview.servers",
      codeOnly: true,
      label: tr("管理预览服务"),
      hint: tr("启动、停止、日志与配置"),
      group: "工作区",
      run: () => {
        // CodeWorkspaceFrame replaces SidebarRight. Its occlusion observer owns
        // body dialogs, while the panel layout keeps its BrowserPanel anchor.
        if (!document.querySelector('[data-workbench="source-code"]')) return openPreviewServiceManager();
        const { conversationId, workingDirectory } = useAppStore.getState();
        const scope = { conversation_id: conversationId || "", workspace_root: workingDirectory };
        queueMicrotask(() => void mountDialog<void>(close => <PreviewServiceCommandDialog scope={scope} onClose={close} />));
      },
    },
    {
      id: "preview.open",
      codeOnly: true,
      label: tr("打开预览"),
      hint: tr("右侧面板"),
      group: "工作区",
      run: () => setRightStackTab("preview"),
    },
    {
      id: "preview.detect",
      codeOnly: true,
      label: tr("检测开发服务器"),
      hint: tr("预览面板"),
      group: "工作区",
      run: () => {
        useAppStore.getState().setPreviewServers([]);
        setRightStackTab("preview");
        sendClientCommand({ type: "preview.detect" });
      },
    },
    {
      id: "preview.open.current",
      codeOnly: true,
      label: tr("打开当前应用预览"),
      hint: useAppStore.getState().livePreviewUrl ?? tr("暂无地址"),
      group: "工作区",
      run: () => {
        const url = useAppStore.getState().livePreviewUrl;
        if (url) openLivePreview(url);
        else setRightStackTab("preview");
      },
    },
    {
      id: "panel.diff",
      label: tr("打开差异面板"),
      hint: tr("审阅改动"),
      group: "工作区",
      run: () => setRightStackTab("diff"),
    },
    {
      id: "workspace.openReviewTab",
      label: locale === "en-US" ? "Open Review Tab" : "打开审阅标签",
      hint: formatShortcut(shortcuts.openReviewTab) || (locale === "en-US" ? "Workspace" : "审阅"),
      group: "工作区",
      run: () => openWorkspaceReviewTab(),
    },
    {
      id: "workspace.toggleReviewTab",
      label: locale === "en-US" ? "Toggle Review Tab" : "切换审阅标签",
      hint: formatShortcut(shortcuts.toggleReviewTab) || (locale === "en-US" ? "Workspace" : "审阅"),
      group: "工作区",
      run: () => toggleWorkspaceReviewTab(),
    },
    {
      id: "workspace.toggleWorkspaceTabs",
      label: locale === "en-US" ? "Toggle Workspace Tabs Overview" : "工作区标签页总览",
      hint: formatShortcut(shortcuts.toggleWorkspaceTabs) || (locale === "en-US" ? "6-type thumbnails" : "6 类缩略图"),
      group: "工作区",
      run: () => toggleWorkspaceTabsOverview(),
    },
    ...tabSlots.commandIds.map((command, i) => {
      const idx = i + 1;
      return {
        id: `workspace.focusTab${idx}`,
        label: locale === "en-US" ? `Focus Workspace Tab ${idx}` : `聚焦工作区标签页 ${idx}`,
        hint: slotHint(command),
        group: "工作区" as const,
        run: () => {
          selectNumberedTab(idx);
        },
      };
    }),
    {
      id: "artifact.newWorkbook",
      label: locale === "en-US" ? "New Workbook (Spreadsheet Editor)" : "新建电子表格工作簿编辑器",
      hint: "XLSX / CSV",
      group: "工作区",
      run: () => openArtifactEditor({ artifactType: "spreadsheet" }),
    },
    {
      id: "artifact.newPresentation",
      label: locale === "en-US" ? "New Presentation (Slide Editor)" : "新建演示文稿编辑器",
      hint: "PPTX / Slideshow",
      group: "工作区",
      run: () => openArtifactEditor({ artifactType: "presentation" }),
    },
    {
      id: "browser.open",
      label: tr("打开浏览器"),
      hint: tr("新建标签页"),
      group: "工作区",
      run: openNewBrowserTab,
    },
    {
      id: "output.open",
      label: tr("打开上下文"),
      hint: tr("来源与产物"),
      group: "工作区",
      run: () => setRightStackTab("tasks"),
    },
    {
      id: "panel.subagents",
      codeOnly: true,
      label: tr("打开子智能体"),
      hint: "/agents",
      group: "工作区",
      run: () => setRightStackTab("subagents"),
    },
    ...(agentEditorEnabled ? [{
      id: "agent.editor",
      label: tr("智能体编辑器"),
      hint: tr("自定义角色配置"),
      group: "导航" as const,
      run: () => {
        const state = useAppStore.getState();
        if (capabilityFeatureEnabled(state.runtimeCapabilities, "agent_editor", true) && !state.agentEditorOpen) {
          state.toggleAgentEditor();
        }
      },
    }] : []),
    {
      id: "pane.focus.chat",
      label: tr("聚焦对话"),
      hint: tr("工作区"),
      group: "工作区",
      run: () => requestPaneFocus("chat"),
    },
    {
      id: "pane.focus.editor",
      codeOnly: true,
      label: tr("聚焦编辑器"),
      hint: tr("工作区"),
      group: "工作区",
      run: () => requestPaneFocus("editor"),
    },
    {
      id: "pane.maximize",
      codeOnly: true,
      label: focusedPane?.maximized ? tr("还原当前面板") : tr("最大化当前面板"),
      hint: focusedPane?.label ?? focusedPane?.kind,
      group: "工作区",
      run: () => {
        const slot = useAppStore.getState().panelSlots.find((p) => p.focused) ?? useAppStore.getState().panelSlots[0];
        if (slot) togglePanelMaximized(slot.id);
      },
    },
    {
      id: "pane.close",
      codeOnly: true,
      label: tr("关闭当前面板"),
      hint: formatShortcut(shortcuts.closePanel),
      group: "工作区",
      run: () => {
        const state = useAppStore.getState();
        const slot = state.panelSlots.find((p) => p.focused);
        if (slot && state.panelSlots.length > 1) removePanel(slot.id);
      },
    },
    {
      id: "layout.reset",
      codeOnly: true,
      label: tr("重置工作区布局"),
      hint: tr("对话 + 编辑器 + 面板"),
      group: "工作区",
      run: () => resetPanelLayout(),
    },
    {
      id: "dock.git",
      codeOnly: true,
      label: tr("打开 Git"),
      hint: tr("代码改动"),
      group: "工作区",
      run: () => openWorkspaceGitView(),
    },
    {
      id: "dock.terminal",
      label: tr("打开终端"),
      hint: tr("终端与进程"),
      group: "工作区",
      run: openTerminal,
    },
    {
      id: "workspace.run-task",
      codeOnly: true,
      label: tr("运行工作区任务"),
      hint: "npm / tasks.json / make",
      group: "工作区",
      run: () => onOpenTaskRunner?.(),
    },
    {
      id: "workspace.test-explorer",
      codeOnly: true,
      label: tr("测试资源管理器"),
      hint: "pytest / vitest",
      group: "工作区",
      run: () => onOpenTestExplorer?.(),
    },
    {
      id: "workspace.pull-requests",
      codeOnly: true,
      label: tr("Pull Requests"),
      hint: "gh pr / github",
      group: "工作区",
      run: () => onOpenPullRequests?.(),
    },
    {
      id: "workspace.code-review",
      label: locale === "en-US" ? "Open Code Review workspace" : "打开代码审查工作区",
      hint: "/code-review / github / gitlab pr",
      keywords: "code review pull request pr mr merge checks gitlab github",
      group: "工作区",
      run: () => queueMicrotask(() => openCodeReview()),
    },
    {
      id: "composer.captureAppshot",
      label: locale === "en-US" ? "Capture App Snapshot (Appshot)" : "截取应用窗口快照 (Appshot)",
      hint: "appshot / window capture",
      keywords: "appshot capture window screenshot snapshot 应用快照 截屏",
      group: "命令",
      run: () => {
        const api = desktop()?.appshots;
        if (!api || typeof api.capture !== "function") {
          pushToast(
            locale === "en-US"
              ? "Appshot capture is only available in MiniCode Desktop."
              : "应用窗口快照仅可在 MiniCode 桌面端使用。",
            "info",
          );
          return;
        }
        queueMicrotask(() => {
          window.dispatchEvent(new CustomEvent(CAPTURE_APPSHOT_EVENT));
        });
      },
    },
    {
      id: "conversation.copySessionId",
      label: locale === "en-US" ? "Copy session ID" : "复制会话 ID",
      hint: conversationId ? conversationId.slice(0, 12) : "session / thread id",
      keywords: "copy session id conversation thread uuid 复制 会话",
      group: "命令",
      run: () => {
        const activeId = useAppStore.getState().conversationId;
        if (!activeId) {
          pushToast(
            locale === "en-US" ? "No active conversation session to copy." : "当前暂无活动会话可复制 ID。",
            "info",
          );
          return;
        }
        void copyConversationSessionId(activeId);
      },
    },
    {
      id: "app.sendFeedback",
      label: locale === "en-US" ? "Send feedback & diagnostics" : "发送反馈与本地诊断归档",
      hint: "feedback / diagnostics zip",
      keywords: "feedback bug report diagnostics logs trace archive 反馈 诊断 日志",
      group: "命令",
      run: () => queueMicrotask(() => openFeedbackDiagnosticsModal()),
    },
    ...([
      "temporaryChat", "forkThread", "nextThreadNeedingAttention", "clearAllUnreads", "togglePriorityFilter",
      "searchChatsPrevious", "previousConversation", "nextConversation", "previousRecentThread", "nextRecentThread",
      "recentThread1", "recentThread2", "recentThread3", "recentThread4", "recentThread5", "recentThread6",
      "copyConversationPath", "stepWorkspaceLayout", "showWorkspaceTabView", "closeOtherTabs", "reopenClosedTab",
      "editorNavigateBack", "editorNavigateForward", "focusMainChat", "focusSideChat",
      "switchToMode1", "switchToMode2", "switchToMode3",
      "environmentAction1", "environmentAction2", "environmentAction3", "environmentAction4", "environmentAction5",
      "environmentAction6", "environmentAction7", "environmentAction8", "environmentAction9",
      "gitCommit", "gitCreatePullRequest", "gitCreateDraftPullRequest", "gitCreateBranch",
      "gitMergePullRequest", "gitOpenPullRequest", "gitToggleBlame",
      "screenshotToCurrentChat", "screenshotToNewChat",
      "browserToggleAnnotationMode", "browserBookmarkPage",
      "composerSubmitInBackground", "composerAddPhotos", "composerAddFiles",
      "composerToggleDictation", "composerStartVoiceMode", "toggleTraceRecording",
      "forceReloadSkills", "openSkills", "manageTasks", "mcpSettings", "personalitySettings",
      "importExternalAgent", "openAvatarOverlay",
    ] as const satisfies readonly ShortcutActionId[]).map((actionId) => {
      const def = SHORTCUT_DEFINITIONS.find((item) => item.id === actionId)!;
      const defGroup = "group" in def ? def.group : undefined;
      const group: PaletteAction["group"] = defGroup === "navigation" ? "导航"
        : defGroup === "workspace" || defGroup === "panels" ? "工作区"
        : "命令";
      return {
        id: `shortcut.${actionId}`,
        label: translateShortcutLabel(def, tr, locale),
        hint: formatShortcut(shortcuts[actionId]) || def.action,
        keywords: `${def.action} ${def.label} ${def.description} ${"nativeId" in def ? def.nativeId : ""}`,
        group,
        run: () => {
          if (!isSidebarAction(actionId)) { executeExtendedShortcutAction(actionId); return; }
          // Release the palette's focus trap before the sidebar checks modal ownership.
          flushSync(() => useAppStore.setState({ commandPaletteOpen: false, commandPaletteInitialQuery: "" }));
          dispatchSidebarAction(actionId);
        },
      };
    }),
    {
      id: "workspace.dap-debugger",
      codeOnly: true,
      label: tr("打开调试器 (DAP)"),
      hint: "breakpoints / step / stack",
      group: "工作区",
      run: () => openBottomTab("debug"),
    },
    ...(globalSearchEnabled ? [{
      id: "quick.open",
      label: tr("快速打开文件"),
      hint: formatShortcut(shortcuts.globalSearch),
      group: "导航" as const,
      run: () => {
        const validTarget = isValidSpotlightReturnFocus(getOverlayReturnFocus("commandPalette"))
          ?? isValidSpotlightReturnFocus(getPreviouslyFocusedElement());
        handoffOverlayReturnFocus("quickOpen", validTarget);
        useAppStore.getState().toggleQuickOpen();
      },
    }] : []),
    {
      id: "sidebar.toggle",
      label: tr("切换左侧栏"),
      hint: formatShortcut(shortcuts.leftSidebar),
      group: "导航",
      run: () => {
        const store = useAppStore.getState();
        store.toggleLeftSidebar();
      },
    },
    {
      id: "interrupt",
      label: tr("停止当前任务"),
      hint: "Esc",
      group: "命令",
      run: () => {
        const state = useAppStore.getState();
        const command = buildInterruptCommand(state);
        if (state.isStreaming) sendClientCommand(command);
      },
    },
    {
      id: "clear",
      label: tr("清空会话"),
      hint: "/clear",
      group: "命令",
      run: () => runRuntimeSlashCommand("/clear"),
    },
    {
      id: "compact",
      label: tr("压缩上下文"),
      hint: "/compact",
      group: "命令",
      run: () => runRuntimeSlashCommand("/compact"),
    },
    {
      id: "skills.marketplace",
      label: tr("技能市场"),
      hint: tr("浏览与安装"),
      group: "导航",
      run: () => runRuntimeSlashCommand("/skills"),
    },
    {
      id: "spotlight.open",
      label: locale === "en-US" ? "Open Spotlight search" : "打开全局 Spotlight 搜索",
      hint: formatShortcut(shortcuts.spotlightSearch),
      keywords: "spotlight search files text chats browser tabs skills",
      group: "导航",
      run: () => {
        const validTarget = isValidSpotlightReturnFocus(getOverlayReturnFocus("commandPalette"))
          ?? isValidSpotlightReturnFocus(getPreviouslyFocusedElement());
        useSpotlightStore.getState().openSpotlight(validTarget ? { returnFocusTo: validTarget } : undefined);
      },
    },
    {
      id: "settings.gateways",
      label: locale === "en-US" ? "Model Providers & Gateways" : "模型提供商与网关设置",
      keywords: "gateways bedrock mantle runtime gcp vertex ai custom provider",
      group: "导航",
      run: () => openSettings("provider"),
    },
    ...runtimeSlashActions,
  ];
  const groupOrder: PaletteAction["group"][] = ["最近会话", "导航", "工作区", "命令"];
  const actions = commandPaletteOpen
    ? unsortedActions.filter(action => !action.codeOnly || appMode === "code").sort(
      (left, right) => groupOrder.indexOf(left.group) - groupOrder.indexOf(right.group),
    )
    : [];

  const scopedExtraActions: PaletteAction[] = (() => {
    if (!commandPaletteOpen || paletteScope === "all" || paletteScope === "chats" || paletteScope === "actions") return [];
    if (paletteScope === "files" || paletteScope === "images") {
      return (scopeFileHits ?? []).map((hit) => ({
        id: `scope-${paletteScope}:${hit.path}`,
        label: hit.name,
        preview: hit.path,
        hint: paletteScope === "images" ? (locale === "en-US" ? "Image" : "图像") : undefined,
        group: "工作区" as const,
        run: () => {
          if (!desktopSearch || paletteScope !== "files") return openWorkspaceSourceFile(hit.path, effectiveSearchRoot);
          // Codex Desktop 26.1218.51550, 465127.f17369cce3.js: ex → eC opens file_search in the side panel.
          const state = useAppStore.getState();
          if (state.pendingConversationSwitchId || state.conversationId !== conversationId
            || state.workingDirectory !== workingDirectory || currentSearchHost().hostId !== currentHostId) return;
          const owner = currentFileWorkspaceOwner(state);
          const path = workspaceFileAbsolutePath({ browserRoot: effectiveSearchRoot }, hit.path);
          const fileOwner = workspacePathWithin(path, owner.browserRoot) ? owner : { ...owner, browserRoot: effectiveSearchRoot };
          state.openWorkspaceFileTab(fileOwner, path, hit.name);
        },
      }));
    }
    if (paletteScope === "text" || paletteScope === "code") {
      const results: PaletteAction[] = [];
      for (const file of scopeTextHits ?? []) {
        for (const match of file.matches.slice(0, 5)) {
          results.push({
            id: `scope-${paletteScope}:${file.path}:${match.line}:${match.column}`,
            label: `${file.path}:${match.line}`,
            preview: match.snippet.trim(),
            hint: `L${match.line}`,
            group: "工作区" as const,
            run: () => openWorkspaceSourceFile(file.path, effectiveSearchRoot, match.line),
          });
        }
        if (results.length >= 40) break;
      }
      return results;
    }
    if (paletteScope === "browser") {
      const state = useAppStore.getState();
      const owner = browserOwnerId(state);
      const tabs = owner ? (readBrowserWorkbench(owner)?.tabs ?? []) : [];
      return tabs
        .filter((tab) => !trimmedQuery || `${tab.title} ${tab.url}`.toLowerCase().includes(trimmedQuery))
        .map((tab) => ({
          id: `scope-browser:${tab.id}`,
          label: tab.title || tab.url || (locale === "en-US" ? "Untitled tab" : "未命名标签页"),
          preview: tab.url || tab.draftUrl,
          hint: locale === "en-US" ? "Browser" : "浏览器",
          group: "导航" as const,
          run: () => {
            if (owner) {
              const saved = readBrowserWorkbench(owner);
              if (saved) writeBrowserWorkbench(owner, { ...saved, activeId: tab.id });
              void desktop()?.embeddedBrowser?.activate({ id: tab.id, conversationId: owner });
            }
            const resumed = resumeBrowserTab(tab.id, tab.url || tab.draftUrl, owner || undefined);
            if (!resumed) {
              state.setRightStackTab("browser");
              if (!state.rightPanelOpen) state.toggleRightPanel();
            }
          },
        }));
    }
    return availableSkills
      .filter((skill) => !trimmedQuery || `${skill.name} ${skill.description ?? ""}`.toLowerCase().includes(trimmedQuery))
      .map((skill) => ({
        id: `scope-skill:${skill.name}`,
        label: `$${skill.name}`,
        preview: skill.description || skill.path || "",
        hint: locale === "en-US" ? "Skill" : "技能",
        group: "命令" as const,
        run: () => {
          const state = useAppStore.getState();
          const prefix = state.draft.trim() ? `${state.draft.trimEnd()} ` : "";
          state.setDraft(`${prefix}$${skill.name} `);
        },
      }));
  })();

  const themeActions: PaletteAction[] = themePageActive ? [
    {
      id: "switch-theme",
      label: themeVariant === "dark" ? (locale === "en-US" ? "Switch to light theme" : "切换为浅色主题")
        : (locale === "en-US" ? "Switch to dark theme" : "切换为深色主题"),
      keywords: "toggle switch appearance dark light night",
      leading: themeVariant === "dark" ? <Sun size={16} /> : <Moon size={16} />,
      group: "导航", groupLabel: false,
      run: () => setThemeMode(themeVariant === "dark" ? "light" : "dark"),
    },
    ...themeChoices.map(theme => ({
      id: `theme-preset.${theme.id}`, label: theme.label,
      preview: themeVariant === "dark" ? (locale === "en-US" ? "Dark color theme" : "深色配色主题")
        : (locale === "en-US" ? "Light color theme" : "浅色配色主题"),
      keywords: "theme color appearance preset", group: "命令" as const,
      groupLabel: locale === "en-US" ? "Color themes" : "配色主题",
      trailing: <><CodeThemePreview id={theme.id} label={theme.label} variant={themeVariant}
        colors={effectiveAppearanceColors() ?? defaultAppearanceColors[themeVariant]} />
        {theme.id === currentTheme.id && <Check size={16} />}</>,
      run: () => { void setCodeThemeId(themeVariant, theme.id).catch(error => {
        console.error("Code theme selection failed", error);
        pushToast(locale === "en-US" ? "Unable to apply color theme" : "无法应用配色主题", "error");
      }); },
    })),
  ] : [];
  const showSuggestions = commandPaletteOpen && desktopSearch && !themePageActive && paletteScope === "all" && !trimmedQuery;
  // Subscribe only while showing recents. A later workspace switch must invalidate the old result.
  const recentSource = useAppStore(useShallow(state => showSuggestions ? {
    workingDirectory: state.workingDirectory, conversationId: state.conversationId,
    pendingConversationSwitchId: state.pendingConversationSwitchId, conversations: state.conversations,
    editorTabs: state.editorTabs, closedEditorTabs: state.closedEditorTabs, workspaceFileTabs: state.workspaceFileTabs,
    fileChanges: state.fileChanges, gitChanges: state.gitChanges,
  } : null));
  const recentFiles = useMemo(() => recentSource ? selectCommandRecentFiles(recentSource, currentHostId) : [],
    [recentSource, currentHostId]);
  const fileActions = recentFiles.map((file): PaletteAction => {
    const relative = workspaceRequestPath(file.path, normalizeWorkspacePath(workingDirectory));
    return {
      id: "recent-file:" + file.path, label: file.name, leading: chatFileIcon(file.name),
      description: relative.includes("/") ? relative.slice(0, relative.lastIndexOf("/")) : undefined,
      group: "工作区", groupLabel: locale === "en-US" ? "Recent files" : "最近的文件",
      run: () => {
        const state = useAppStore.getState();
        const host = currentSearchHost().hostId;
        if (host !== currentHostId || state.conversationId !== conversationId
          || !workspaceRootsEqual(state.workingDirectory, workingDirectory)
          || !selectCommandRecentFiles(state, host).some(hit => hit.path === file.path)) return;
        state.openWorkspaceFileTab(currentFileWorkspaceOwner(state), file.path, file.name);
      },
    };
  });
  const suggestions = showSuggestions
    ? actions.filter(action => action.id === "conversation.new" || action.id === "openFolder")
    : [];
  const filtered = !commandPaletteOpen
    ? []
    : themePageActive
      ? themeActions.filter(action => !trimmedQuery || `${action.label} ${action.keywords ?? ""}`.toLowerCase().includes(trimmedQuery))
    : paletteScope === "files" || paletteScope === "text" || paletteScope === "code" || paletteScope === "images" || paletteScope === "browser" || paletteScope === "skills"
      ? scopedExtraActions
      : paletteScope === "chats"
        ? actions.filter((a) => a.group === "最近会话" && (!trimmedQuery || globalSearchEnabled || `${a.label} ${a.preview ?? ""}`.toLowerCase().includes(trimmedQuery)))
        : paletteScope === "actions"
          ? actions.filter((a) => a.group !== "最近会话" && (!trimmedQuery || `${a.label} ${a.hint ?? ""} ${a.keywords ?? ""}`.toLowerCase().includes(trimmedQuery)))
          : trimmedQuery
            ? actions.filter((a) => a.group === "最近会话" && globalSearchEnabled
              || `${a.label} ${a.hint ?? ""} ${a.keywords ?? ""}`.toLowerCase().includes(trimmedQuery))
            : showSuggestions
              ? [...suggestions, ...recentConversationActions, ...fileActions]
              : actions;
  const clampedActiveIdx = filtered.length > 0 ? Math.min(activeIdx, filtered.length - 1) : 0;
  const activeOptionId = filtered[clampedActiveIdx] ? `command-palette-option-${filtered[clampedActiveIdx].id}` : undefined;

  useEffect(() => {
    if (activeIdx !== clampedActiveIdx) {
      selectionSourceRef.current = "reset";
      setActiveIdx(clampedActiveIdx);
    }
  }, [activeIdx, clampedActiveIdx]);

  useEffect(() => {
    if (!commandPaletteOpen || selectionSourceRef.current === "pointer") return;
    activeOptionRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [commandPaletteOpen, activeOptionId, clampedActiveIdx, filtered.length]);

  useEffect(() => {
    if (!commandPaletteOpen || !desktopSearch) return;
    const tabs = scopeTabsRef.current;
    if (tabs && tabs.scrollWidth > tabs.clientWidth) {
      tabs.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
    }
  }, [commandPaletteOpen, desktopSearch, paletteScope]);

  if (!commandPaletteOpen) return null;

  const runAction = (idx: number) => {
    if (filtered[idx]) {
      const term = query.trim();
      if (term) {
        setRecentSearches((prev) => {
          const next = [term, ...prev.filter((item) => item !== term)].slice(0, 8);
          writeRecentSearches(next);
          return next;
        });
      }
      filtered[idx].run();
      if (!filtered[idx].keepOpen) useAppStore.setState({ commandPaletteOpen: false, commandPaletteInitialQuery: "" });
    }
  };

  const MODAL_GLOBAL_ACTIONS = ["commandPalette", "spotlightSearch", "settings", "shortcutHelp", "globalSearch", "openGeneralSettings"] as const;
  const cyclePaletteScope = (direction: 1 | -1) => {
    setPaletteScope((current) => {
      const idx = COMMAND_PALETTE_SCOPES.indexOf(current);
      return COMMAND_PALETTE_SCOPES[(idx + direction + COMMAND_PALETTE_SCOPES.length) % COMMAND_PALETTE_SCOPES.length];
    });
    setActiveIdx(0);
  };
  const selectScope = (scope: CommandPaletteScope) => {
    setPaletteScope(scope);
    setActiveIdx(0);
    inputRef.current?.focus();
  };
  // Desktop fdHE.t uses a single tab stop and automatically selects the focused scope.
  const handleScopeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || isImeComposing(event) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const current = tabs.findIndex(tab => tab === event.target);
    if (current < 0) return;
    event.preventDefault();
    event.stopPropagation();
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
    const step = event.key === (rtl ? "ArrowLeft" : "ArrowRight") ? 1 : -1;
    const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
      : (current + step + tabs.length) % tabs.length;
    tabs[next].focus();
    selectScope(COMMAND_PALETTE_SCOPES[next]);
  };
  const handleSurfaceKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229 || e.repeat) return;
    if (e.key === "Tab") {
      if (desktopSearch && (e.target !== inputRef.current || e.ctrlKey || e.metaKey || e.altKey)) return;
      e.preventDefault();
      e.stopPropagation();
      cyclePaletteScope(e.shiftKey ? -1 : 1);
      return;
    }
    if (e.key === "F6") {
      if (desktopSearch && (e.ctrlKey || e.metaKey || e.altKey)) return;
      e.preventDefault();
      e.stopPropagation();
      if (paletteScope === "text" && document.activeElement !== maskInputRef.current && maskInputRef.current) {
        maskInputRef.current.focus();
      } else if (document.activeElement === inputRef.current) {
        scopeTabsRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
      } else {
        inputRef.current?.focus();
      }
      return;
    }
    if (MODAL_GLOBAL_ACTIONS.some((action) => matchesShortcut(e.nativeEvent, shortcuts[action]))) return;
    const index = chatSlots.commandIds.findIndex(command => shortcuts[command].some(binding =>
      matchesShortcut(e.nativeEvent, binding) && shortcutBindingAllowedInContext(e.nativeEvent, binding, command)));
    if (index < 0) return;
    e.preventDefault();
    e.stopPropagation();
    // The standard desktop search shows project names. It has no numbered chat slots.
    if (desktopSearch || trimmedQuery || !filtered.includes(recentConversationActions[index])) return;
    recentConversationActions[index].run();
    useAppStore.setState({ commandPaletteOpen: false, commandPaletteInitialQuery: "" });
  };

  const handlePointerMoveOnList = (clientX: number, clientY: number): boolean => {
    const previous = lastPointerRef.current;
    const moved = previous === null ? false : (clientX !== previous.x || clientY !== previous.y);
    lastPointerRef.current = { x: clientX, y: clientY };
    if (moved) keyboardNavigatingRef.current = false;
    return moved;
  };

  const scopeLabel = (tab: CommandPaletteScope): string => {
    const labels: Record<CommandPaletteScope, [string, string]> = {
      all: ["全部", "All"],
      chats: ["聊天", "Chats"],
      actions: [desktopSearch ? "操作" : "命令", "Actions"],
      files: ["文件", "Files"],
      text: ["文本", "Text"],
      browser: ["浏览器标签页", "Browser tabs"],
      skills: ["技能", "Skills"],
      code: ["代码", "Code"],
      images: ["图像", "Images"],
    };
    return locale === "en-US" ? labels[tab][1] : labels[tab][0];
  };

  const searchPlaceholder = () => {
    if (themePageActive) return locale === "en-US" ? "Search themes…" : "搜索主题…";
    if (!desktopSearch) return tr("搜索命令或会话…");
    switch (paletteScope) {
      case "chats": return locale === "en-US" ? "Search chats" : "搜索聊天";
      case "actions": return locale === "en-US" ? "Search actions" : "搜索操作";
      case "files": case "text": case "code": return locale === "en-US" ? "Search files" : "搜索文件";
      case "images": return locale === "en-US" ? "Search images" : "搜索图像";
      default: return locale === "en-US" ? "Search MiniCode" : "搜索 MiniCode";
    }
  };

  const scopes = (
    <div
      ref={scopeTabsRef}
      className="command-palette-scopes"
      role="tablist"
      tabIndex={desktopSearch ? -1 : undefined}
      onKeyDown={desktopSearch ? handleScopeKeyDown : undefined}
      aria-label={locale === "en-US" ? "Command menu scopes" : "命令菜单搜索作用域"}
    >
      {COMMAND_PALETTE_SCOPES.map((tab) => {
        const active = paletteScope === tab;
        return (
          <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={desktopSearch && !active ? -1 : 0}
            className="command-palette-scope-tab"
            data-active={active ? "true" : undefined}
            onClick={() => selectScope(tab)}
          >
            {scopeLabel(tab)}
          </button>
        );
      })}
    </div>
  );

  return (
    <CommandMenuSurface unifiedSearch={desktopSearch} label={tr("命令面板")} close={closePaletteIfIdle} onKeyDown={handleSurfaceKeyDown} onAfterClose={completePaneFocus} handoffKey="commandPalette">
        <input
          ref={inputRef}
          className="command-palette-input"
          role="combobox"
          autoFocus
          aria-label={locale === "en-US" ? "Search commands or chats" : "搜索命令或会话"}
          aria-expanded="true"
          aria-controls="command-palette-listbox"
          aria-activedescendant={activeOptionId}
          aria-autocomplete="list"
          value={query}
          onChange={(e) => {
            selectionSourceRef.current = "reset";
            keyboardNavigatingRef.current = false;
            setQuery(e.target.value);
            setActiveIdx(0);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "ArrowDown") {
              e.preventDefault();
              selectionSourceRef.current = "keyboard";
              keyboardNavigatingRef.current = true;
              setActiveIdx((i) => filtered.length ? (Math.min(i, filtered.length - 1) + 1) % filtered.length : 0);
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              selectionSourceRef.current = "keyboard";
              keyboardNavigatingRef.current = true;
              setActiveIdx((i) => filtered.length ? (Math.min(i, filtered.length - 1) - 1 + filtered.length) % filtered.length : 0);
            } else if (e.key === "Enter") {
              e.preventDefault();
              runAction(clampedActiveIdx);
            }
          }}
          placeholder={searchPlaceholder()}
        />
        {!desktopSearch && scopes}
        {!themePageActive && recentSearches.length > 0 && !trimmedQuery && (
          <div className="command-palette-scope-options" data-testid="command-palette-recent-searches">
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {locale === "en-US" ? "Recent searches:" : "最近搜索："}
            </span>
            {recentSearches.map((term) => (
              <button
                key={term}
                type="button"
                className="command-palette-mask-chip"
                onClick={() => {
                  setQuery(term);
                  setActiveIdx(0);
                  inputRef.current?.focus();
                }}
              >
                {term}
              </button>
            ))}
            <button
              type="button"
              className="command-palette-mask-chip"
              aria-label={locale === "en-US" ? "Clear recent searches" : "清除最近搜索"}
              onClick={() => {
                setRecentSearches([]);
                writeRecentSearches([]);
              }}
            >
              {locale === "en-US" ? "Clear" : "清除"}
            </button>
          </div>
        )}
        {(paletteScope === "files" || paletteScope === "text" || paletteScope === "code" || paletteScope === "images") && (
          <div className="command-palette-scope-options">
            {(paletteScope === "text" || paletteScope === "code") && (
              <input
                ref={maskInputRef}
                type="text"
                className="command-palette-mask-input"
                aria-label={locale === "en-US" ? "File types mask" : "文件类型掩码"}
                placeholder={locale === "en-US" ? "File types: *.ts, *.tsx" : "文件掩码：*.ts, *.tsx"}
                value={fileMask}
                onChange={(event) => setFileMask(event.target.value)}
              />
            )}
            {(paletteScope === "text" || paletteScope === "code") && maskHistory.slice(0, 4).map((mask) => (
              <button
                key={mask}
                type="button"
                className="command-palette-mask-chip"
                onClick={() => setFileMask(mask)}
              >
                {mask}
              </button>
            ))}
            <button
              type="button"
              className="command-palette-folder-chip"
              onClick={() => {
                if (isDesktop()) {
                  void pickDirectory().then(picked => {
                    const state = useAppStore.getState();
                    if (picked && state.commandPaletteOpen && state.conversationId === conversationId
                      && state.workingDirectory === workingDirectory && currentSearchHost().hostId === currentHostId) {
                      setSearchFolder({ owner: searchOwner, path: picked });
                    }
                  });
                }
              }}
            >
              {effectiveSearchRoot ? effectiveSearchRoot.split(/[/\\]/).filter(Boolean).pop() || effectiveSearchRoot : (locale === "en-US" ? "Choose folder" : "选择目录")}
            </button>
          </div>
        )}
        <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {searchLoading || bodySearch.error || scopeSearchError
            ? null
            : filtered.length === 0
              ? (locale === "en-US" ? "No matching results" : "没有匹配结果")
              : (locale === "en-US"
                ? `${filtered.length} ${filtered.length === 1 ? "result" : "results"} available`
                : `共 ${filtered.length} 条匹配结果`)}
        </div>
        <div
          ref={listRef}
          id="command-palette-listbox"
          className="command-palette-listbox"
          role="listbox"
          aria-label={tr("命令与会话")}
          onMouseMove={desktopSearch ? undefined : (event) => {
            handlePointerMoveOnList(event.clientX, event.clientY);
          }}
          onScroll={event => {
            const list = event.currentTarget;
            if (list.scrollHeight - list.scrollTop - list.clientHeight < 80) bodySearch.loadMore();
          }}
        >
          {filtered.length === 0 && !searchLoading && !bodySearch.error && !scopeSearchError ? (
            <div className="command-palette-state">
              {tr("没有匹配结果 — 试试其他关键词，或按 Esc 关闭")}</div>
          ) : (
            filtered.map((a, i) => (
              <Fragment key={a.id}>
                {a.groupLabel !== false && (i === 0 || filtered[i - 1]?.group !== a.group || (showSuggestions && i === suggestions.length)) && (
                  <div
                    aria-hidden="true"
                    data-palette-group={a.group}
                    className="command-palette-group"
                    style={desktopSearch ? undefined : { padding: i === 0 ? "8px 16px 4px" : "12px 16px 4px" }}
                  >
                    {showSuggestions && i === 0 ? (locale === "en-US" ? "Quick actions" : "快捷操作") : a.groupLabel || tr(a.group)}
                  </div>
                )}
                <button
                ref={i === clampedActiveIdx ? activeOptionRef : undefined}
                type="button"
                id={`command-palette-option-${a.id}`}
                className="command-palette-option"
                role="option"
                aria-selected={i === clampedActiveIdx}
                onClick={() => runAction(i)}
                onPointerMove={desktopSearch ? () => {
                  selectionSourceRef.current = "pointer";
                  setActiveIdx(i);
                } : undefined}
                onMouseMove={desktopSearch ? undefined : (event) => {
                  if (handlePointerMoveOnList(event.clientX, event.clientY) || !keyboardNavigatingRef.current) {
                    selectionSourceRef.current = "pointer";
                    setActiveIdx(i);
                  }
                }}
                onMouseEnter={desktopSearch ? undefined : (event) => {
                  const previous = lastPointerRef.current;
                  const movedFromKnown = previous !== null && (event.clientX !== previous.x || event.clientY !== previous.y);
                  if (keyboardNavigatingRef.current && !movedFromKnown) return;
                  lastPointerRef.current = { x: event.clientX, y: event.clientY };
                  keyboardNavigatingRef.current = false;
                  selectionSourceRef.current = "pointer";
                  setActiveIdx(i);
                }}
              >
                {a.leading && <span className="command-palette-icon" aria-hidden="true">{a.leading}</span>}
                <span style={{ flex: 1, minWidth: 0, display: "grid", gap: 3 }}>
                  <span className="command-palette-label">{highlightMatch(a.label, query)}</span>
                  {a.preview && <span className="command-palette-preview">{highlightMatch(a.preview, query)}</span>}
                </span>
                {a.description && <span className="command-palette-description" title={a.description}>{a.description}</span>}
                {a.trailing && <span aria-hidden="true" style={{ display: "flex", alignItems: "center", gap: 8 }}>{a.trailing}</span>}
                {a.hint && (desktopSearch ? (
                  <span className="command-palette-accessory"><kbd className="mc-kbd"><span>{a.hint}</span></kbd></span>
                ) : (
                  <kbd className="mc-kbd" style={{ color: "var(--text-muted)" }}>{a.hint}</kbd>
                ))}
                </button>
              </Fragment>
            ))
          )}
          {searchLoading && <div role="status" className="command-palette-state">{tr("正在搜索…")}</div>}
          {(bodySearch.error || scopeSearchError) && (
            <div role="alert" style={{ padding: "8px 16px", color: "var(--text-secondary)", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span>{scopeSearchError || bodySearch.error}</span>
              {!scopeSearchError && bodySearch.error && (
                <button
                  type="button"
                  className="command-palette-mask-chip"
                  onClick={() => bodySearch.retry()}
                >
                  {locale === "en-US" ? "Retry" : "重试"}
                </button>
              )}
            </div>
          )}
        </div>
        {desktopSearch ? scopes : <div
          aria-hidden="true"
          className="command-palette-footer"
        >
          <span><kbd className="mc-kbd">Tab</kbd> {locale === "en-US" ? "Switch scope" : "切换作用域"}</span>
          <span><kbd className="mc-kbd">F6</kbd> {locale === "en-US" ? "Options" : "搜索选项"}</span>
          <span><kbd className="mc-kbd">↑↓</kbd> {tr("导航")}</span>
          <span><kbd className="mc-kbd">↵</kbd> {tr("选择")}</span>
          <span><kbd className="mc-kbd">Esc</kbd> {tr("关闭")}</span>
        </div>}
    </CommandMenuSurface>
  );
};
