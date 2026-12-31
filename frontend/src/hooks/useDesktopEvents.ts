import { useEffect, useRef } from "react";
import { useAppStore } from "../stores";
import { desktop, desktopNotificationConversationVisible, isDesktop, onEmbeddedBrowserEvent, openManagedSettingsTarget, runtime, type BrowserAttachImagePayload, type DesktopHelpTraceState, type ManagedSettingsTarget, type RegionScreenshotSelectionPayload } from "../desktop/runtime";
import { uploadComposerFiles } from "../composer/uploads";
import { claimBrowserComment } from "../chat/browser-comment-submit";
import { discardClosedBrowserPresentation, discardInactiveBrowserPresentation, focusBrowserAddressBar, openNewBrowserTab, openWebInBrowser, presentExistingBrowserPage, projectBrowserRequestEvent } from "../chat/open-web-in-browser";
import { activateEmptyWorkspace, activateWorkspaceFolder, openWorkspaceFolder } from "../workspace/open-workspace-folder";
import { browserSettingsSectionForPath, openSettings, publishConnectorOAuthCallback, publishMcpAppDeepLink, publishPluginDeepLink, publishSettingsDeepLink, publishThreadAccessDeepLink } from "../lib/settings-navigation";
import { CODEX_SETTINGS_SLUG_TABS } from "../lib/settings-route-slugs";
import { openFeedbackDiagnosticsModal, type FeedbackCategory } from "../lib/feedback-diagnostics-navigation";
import { openMcpAppPanel, useMcpAppSurfaces } from "../chat/mcp-apps/app-surfaces";
import { formatSourceMessage, getAppLocale } from "../i18n";
import { closeAutomations, openAutomationById, openAutomations } from "../lib/automations-navigation";
import { useDesktopTerminalMirror } from "./useDesktopTerminalMirror";
import { useDesktopPreferences } from "./useDesktopPreferences";
import { sendClientCommand, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { nativeMenuAccelerators, nativeMenuBindings } from "../lib/keyboard-shortcuts";
import { shortcutKeymapActions } from "../lib/shortcut-keymap";
import { publishReviewDeepLink, requestPullRequestSelection, toggleChangesPanel, type ReviewDeepLinkIntent } from "../lib/changes-panel";
import { parsePullRequestUrl } from "../lib/code-review-navigation";
import { buildPullRequestIdentityKey, fetchWorkspacePullRequestDetail } from "../protocol/workspace-prs";
import type { DiffReviewFile, GitDiffSource } from "../stores/types";
import { isEphemeralConversation } from "../stores/composer-drafts";
import { consumeDictationProviderSettings } from "../lib/dictation-preferences";
import { pushToast } from "../overlays/ToastContainer";
import { routeQueuedMessageHistory } from "../composer/queued-message-undo";
import { getDesktopVoiceControlState, installDesktopVoiceControl, subscribeDesktopVoiceControlState } from "../desktop/voice-control";
import { captureThreadActionOwner, COPY_SESSION_ID_EVENT, copyConversationSessionId, executeThreadAction, THREAD_ACTION_EVENTS, THREAD_ACTION_IDS } from "../lib/thread-actions";
import { applyDesktopDotNotificationEvent, clearDotUnreadForConversation, type DesktopDotNotificationEvent } from "../chat/completion-notifications";
import { latestConversationAttentionTarget } from "../chat/control-events";
import { bindingMatchesTerminalClear, canNavigateSidebar, isEditableElementFocused, isEditorTextFocused, isModalTarget, isTextInputFocused, isTopLevelModalOpen, isVisibleTerminalFocused, recordingShortcut } from "../lib/shortcut-context";
import { browserOwnerId, readBrowserWorkbench, saveBrowserWorkbenchLayout } from "../stores/browser-workbench";
import { reopenSideChatThread } from "../chat/open-side-chat";
import { automaticReadHolds, setThreadReadState } from "../chat/thread-read-state";
import { hasNativeLocalThreadReadState, startNativeThreadReadState } from "../desktop/native-thread-read-state";
import { commandResultSucceeded } from "../protocol/ws-outbox";
import { dispatchImagePreviewZoomCommand, imagePreviewIsOpen, subscribeImagePreviewContext, type ImagePreviewZoomCommand } from "../lib/image-preview-zoom";
import { currentNewConversationOptions } from "../lib/new-conversation";
import { executeExtendedShortcutAction } from "./useKeyboardShortcuts";
import { parseThreadReviewDeepLink, useStandaloneRouteStore } from "../lib/standalone-routes";
import { workspaceSessionId } from "../protocol/workspace-owner";
import { attachSidebarNavigation } from "../lib/sidebar-navigation";

const markViewedConversationRead = (isWindowFocused: () => boolean, pendingReads: Set<string>) => {
  const state = useAppStore.getState();
  const conversationId = state.conversationId;
  const conversation = state.conversations.find(item => item.id === conversationId);
  if (isWindowFocused() && state.isConnected && conversationId
    && conversation?.hasUnreadTurn && (hasNativeLocalThreadReadState() || conversation.readState)
    && !state.conversationHydration[conversationId]?.isHydrating
    && !automaticReadHolds.has(conversationId)
    && desktopNotificationConversationVisible(conversationId, conversationId, state.settingsOpen || state.modelsOpen, state.pendingConversationSwitchId)) {
    if (pendingReads.has(conversationId)) return;
    pendingReads.add(conversationId);
    const revision = conversation.readState?.revision;
    let reschedule = false;
    // Store subscribers run before React paints. A receipt acknowledges the
    // version rendered in this window, after the next paint boundary.
    void new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      .then(async () => {
        const current = useAppStore.getState();
        if (!isWindowFocused() || !current.isConnected || current.conversationId !== conversationId
          || automaticReadHolds.has(conversationId)
          || !desktopNotificationConversationVisible(conversationId, current.conversationId, current.settingsOpen || current.modelsOpen, current.pendingConversationSwitchId)) return;
        const viewed = current.conversations.find(item => item.id === conversationId);
        if (!viewed?.hasUnreadTurn || !hasNativeLocalThreadReadState() && !viewed.readState) return;
        if (current.conversationHydration[conversationId]?.isHydrating) return;
        const reader = document.querySelector<HTMLElement>('.chat-pane [data-testid="message-list-scroll"]');
        if (reader && reader.scrollHeight - reader.scrollTop - reader.clientHeight > 80) return;
        if (!hasNativeLocalThreadReadState() && viewed.readState?.revision !== revision) { reschedule = true; return; }
        const result = await setThreadReadState(conversationId, false, revision);
        if (!commandResultSucceeded(result)) {
          if ((result.data as { reason?: string } | undefined)?.reason !== "readStateConflict") pushToast(result.message, "error");
          return;
        }
        reschedule = useAppStore.getState().conversations.find(item => item.id === conversationId)?.readState?.revision !== revision;
      })
      .catch(error => pushToast(error instanceof Error ? error.message : String(error), "error"))
      .finally(() => {
        pendingReads.delete(conversationId);
        if (reschedule) markViewedConversationRead(isWindowFocused, pendingReads);
      });
  }
};

export const useDesktopEvents = () => {
  useEffect(startNativeThreadReadState, []);
  const pendingReads = useRef(new Set<string>());
  const nativeFocused = useRef(false);
  const initialSettingsTargetOpened = useRef(false);
  const initialCodeWorkspaceOpened = useRef(false);
  const { preferences: sharedDesktopPreferences } = useDesktopPreferences();
  useDesktopTerminalMirror();
  useEffect(() => {
    const visible = sharedDesktopPreferences?.showBottomPanel;
    if (typeof visible === "boolean" && useAppStore.getState().showBottomPanel !== visible) {
      useAppStore.getState().setShowBottomPanel(visible);
    }
  }, [sharedDesktopPreferences]);
  useEffect(() => {
    const resumeReading = (event: Event) => {
      const id = useAppStore.getState().conversationId;
      if (!id || !(event.target instanceof Element)
          || !event.target.closest(".chat-pane, .composer-container")) return;
      if (event.type === "scroll" && automaticReadHolds.has(id)) return;
      automaticReadHolds.delete(id);
      markViewedConversationRead(() => isDesktop() ? nativeFocused.current : document.hasFocus(), pendingReads.current);
    };
    for (const type of ["pointerdown", "keydown", "wheel", "scroll"]) document.addEventListener(type, resumeReading, { capture: true, passive: true });
    return () => { for (const type of ["pointerdown", "keydown", "wheel", "scroll"]) document.removeEventListener(type, resumeReading, true); };
  }, []);
  useEffect(() => {
    const restore = (state: ReturnType<typeof useAppStore.getState>) => {
      const owner = browserOwnerId(state);
      if (!owner) return;
      const layout = readBrowserWorkbench(owner)?.layout;
      if (layout) useAppStore.setState(layout);
    };
    const isInitialWorkbenchInit = (
      state: ReturnType<typeof useAppStore.getState>,
      previous: ReturnType<typeof useAppStore.getState>,
    ) => Boolean(
      state.conversationId
      && state.conversationId === previous.conversationId
      && !previous.conversationWorkbenchStates[state.conversationId]
      && state.conversationWorkbenchStates[state.conversationId],
    );
    const initialState = useAppStore.getState();
    if (!initialState.conversationId || !initialState.conversationWorkbenchStates[initialState.conversationId]) {
      restore(initialState);
    }
    return useAppStore.subscribe((state, previous) => {
      if (browserOwnerId(state) !== browserOwnerId(previous)) {
        saveBrowserWorkbenchLayout(previous);
        if (!state.conversationId || !state.conversationWorkbenchStates[state.conversationId]) restore(state);
      } else if (isInitialWorkbenchInit(state, previous)) {
        restore(state);
      } else if (state.rightPanelOpen !== previous.rightPanelOpen || state.rightPanelExpanded !== previous.rightPanelExpanded
        || state.rightStackTab !== previous.rightStackTab || state.rightStackTabLocked !== previous.rightStackTabLocked) {
        saveBrowserWorkbenchLayout(state);
      }
    });
  }, []);
  useEffect(() => {
    const navigation = window.__MINICODE_RUNTIME__?.initialNavigation;
    if (!navigation?.workspaceRoot) return;
    const current = useAppStore.getState();
    if (current.isConnected && !current.conversationId) current.setWorkingDirectory(navigation.workspaceRoot);
    return useAppStore.subscribe((state, previous) => {
      if (state.isConnected && !previous.isConnected && !state.conversationId) state.setWorkingDirectory(navigation.workspaceRoot!);
    });
  }, []);
  useEffect(() => {
    const target = window.__MINICODE_RUNTIME__?.initialNavigation?.codeWorkspace;
    if (typeof target !== "string") return;
    const open = () => {
      const state = useAppStore.getState(), session = workspaceSessionId();
      if (initialCodeWorkspaceOpened.current || !session || !state.isConnected || !state.composerDraftsReady) return;
      initialCodeWorkspaceOpened.current = true;
      // The source requested a separate Code window. Keep any trust prompt,
      // cancellation and later retry on this window's own projectless draft.
      const current = () => {
        const next = useAppStore.getState();
        return next.isConnected && workspaceSessionId() === session && next.composerDraftsReady
          && !next.conversationId && !next.pendingConversationSwitchId && !next.pendingConversationCreateId;
      };
      const draft = activateEmptyWorkspace(current);
      if (!target || !draft) return;
      const ownsDraft = () => current() && useAppStore.getState().activeConversationDraftId === draft
        && useAppStore.getState().appMode === "code";
      void activateWorkspaceFolder(target, "code", undefined, false, ownsDraft,
        { initialDraft: { session_id: session, draft_id: draft } });
    };
    open();
    return useAppStore.subscribe(open);
  }, []);
  useEffect(() => {
    const target = window.__MINICODE_RUNTIME__?.initialNavigation?.settingsTarget;
    if (!target) return;
    const openTarget = () => {
      const state = useAppStore.getState();
      if (!state.isConnected || (!state.workingDirectory && !target.workspaceRoot) || initialSettingsTargetOpened.current) return;
      initialSettingsTargetOpened.current = true;
      const hostId = target.hostId ?? runtime()?.remoteHost?.id ?? "local";
      const request: ManagedSettingsTarget = target.kind === "hook"
        ? {
            kind: "hook",
            hookKey: target.hookKey,
            hostId,
            ...(target.workspaceRoot ? { workspaceRoot: target.workspaceRoot } : {}),
          }
        : {
            kind: "config",
            hostId,
            workspaceRoot: target.workspaceRoot ?? null,
            scopeId: target.scopeId,
          };
      void openManagedSettingsTarget(request)?.catch(error => pushToast(error instanceof Error ? error.message : String(error), "error"));
    };
    openTarget();
    return useAppStore.subscribe(openTarget);
  }, []);
  useEffect(() => installDesktopVoiceControl(), []);
  useEffect(() => {
    if (isDesktop()) return;
    const readViewedConversation = () => markViewedConversationRead(() => document.hasFocus(), pendingReads.current);
    const focusReader = () => {
      const id = useAppStore.getState().conversationId;
      if (id) automaticReadHolds.delete(id);
      readViewedConversation();
    };
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.conversationId !== previous.conversationId && state.conversationId) automaticReadHolds.delete(state.conversationId);
      if (state.conversations !== previous.conversations || state.conversationId !== previous.conversationId
        || state.settingsOpen !== previous.settingsOpen || state.modelsOpen !== previous.modelsOpen || state.pendingConversationSwitchId !== previous.pendingConversationSwitchId
        || state.conversationHydration !== previous.conversationHydration
        || state.isConnected !== previous.isConnected) readViewedConversation();
      if (state.appMode !== previous.appMode || state.workbenchLayout !== previous.workbenchLayout || state.panelSlots !== previous.panelSlots) requestAnimationFrame(readViewedConversation);
    });
    window.addEventListener("focus", focusReader);
    document.addEventListener("visibilitychange", readViewedConversation);
    readViewedConversation();
    return () => {
      unsubscribe(); window.removeEventListener("focus", focusReader);
      document.removeEventListener("visibilitychange", readViewedConversation);
    };
  }, []);
  useEffect(() => {
    const consumeProviderSettings = () => { void consumeDictationProviderSettings().catch(error => pushToast(error instanceof Error ? error.message : String(error), "error")); };
    const toggleSummary = () => {
      const store = useAppStore.getState();
      store.setContextCardPinned(store.contextCardCollapsed || !store.contextCardPinned);
    };
    const hasBlockingModalOpen = () => {
      const store = useAppStore.getState();
      return isTopLevelModalOpen(store) || isModalTarget(document.activeElement);
    };
    const sidebar = attachSidebarNavigation();
    const navigateThread = (direction: -1 | 1) => {
      if (canNavigateSidebar(useAppStore.getState())) sidebar.navigate(direction);
    };
    const openCommandMenu = () => {
      const store = useAppStore.getState();
      if (
        !isTopLevelModalOpen(store)
        && !isModalTarget(document.activeElement)
        && isVisibleTerminalFocused()
        && store.shortcutBindings.commandPalette.some(binding => bindingMatchesTerminalClear(binding))
      ) {
        window.dispatchEvent(new Event("clear-active-terminal"));
        return;
      }
      if (!store.commandPaletteOpen) store.toggleCommandPalette();
    };
    const findInActivePane = (action: "find" | "find-next" | "find-previous") => {
      const store = useAppStore.getState();
      if (store.settingsOpen) {
        if (action === "find") window.dispatchEvent(new Event("settings:request-search"));
        return;
      }
      if (isTopLevelModalOpen(store) || isModalTarget(document.activeElement)) return;
      const editor = store.appMode === "code" && store.panelSlots.find(slot => slot.focused)?.kind === "editor"
        && !document.activeElement?.closest('.mc-sidebar-right, [data-source-code-chat="true"]');
      window.dispatchEvent(new Event(editor ? `editor:${action}` : action === "find" ? "chat:request-search" : `chat:${action}`));
    };
    const handlers: Record<string, (event: Event) => void> = {
      ...Object.fromEntries(THREAD_ACTION_IDS.map(action => [THREAD_ACTION_EVENTS[action], () => {
        if (isTopLevelModalOpen(useAppStore.getState()) || isModalTarget(document.activeElement)) return;
        const owner = captureThreadActionOwner();
        if (owner) void executeThreadAction(action, owner);
      }])),
      [COPY_SESSION_ID_EVENT]: () => {
        const ownerId = captureThreadActionOwner()?.id || useAppStore.getState().conversationId || "";
        if (ownerId) void copyConversationSessionId(ownerId);
      },
      "undo-app-action": () => {
        const focused = document.activeElement;
        if (focused?.closest('.mc-editor-panel[data-workbench="code"] .monaco-editor')) {
          void import("../panels/native-code-edit-history").then(({ runNativeCodeEditHistory }) => runNativeCodeEditHistory("undo", focused));
          return;
        }
        if (routeQueuedMessageHistory("undo") === "native") void window.__MINICODE_RUNTIME__!.desktop!.menu.execute("nativeTextUndo");
      },
      "redo-app-action": () => {
        const focused = document.activeElement;
        if (focused?.closest('.mc-editor-panel[data-workbench="code"] .monaco-editor')) {
          void import("../panels/native-code-edit-history").then(({ runNativeCodeEditHistory }) => runNativeCodeEditHistory("redo", focused));
          return;
        }
        if (routeQueuedMessageHistory("redo") === "native") void window.__MINICODE_RUNTIME__!.desktop!.menu.execute("nativeTextRedo");
      },
      "new-conversation": () => {
        if (hasBlockingModalOpen()) return;
        const store = useAppStore.getState();
        store.startConversationDraft(currentNewConversationOptions(store));
      },
      "new-temporary-chat": () => {
        if (hasBlockingModalOpen() || recordingShortcut() || useAppStore.getState().pendingConversationSwitchId) return;
        executeExtendedShortcutAction("temporaryChat");
      },
      "quick-chat": () => {
        if (hasBlockingModalOpen()) return;
        useAppStore.getState().startConversationDraft({ appMode: "cowork", bindWorkspace: false });
      },
      "open-settings": (event: Event) => {
        if ((event as CustomEvent<{ tab?: "provider" }>).detail?.tab === "provider") consumeProviderSettings();
        else openSettings();
      },
      "open-pets-settings": () => openSettings("pets"),
      "new-project": () => {
        const store = useAppStore.getState();
        if (store.settingsOpen) store.toggleSettings();
        useAppStore.setState({ modelsOpen: false, skillsMarketplaceOpen: false, projectEditTarget: "create" });
      },
      "open-browser-tab": () => {
        if (hasBlockingModalOpen()) return;
        openNewBrowserTab();
      },
      "focus-browser-address-bar": () => {
        if (isTopLevelModalOpen(useAppStore.getState()) || isModalTarget(document.activeElement)) return;
        focusBrowserAddressBar();
      },
      "toggle-terminal": () => {
        const store = useAppStore.getState();
        if (isTopLevelModalOpen(store) || isModalTarget(document.activeElement)) return;
        store.toggleTerminal();
      },
      "toggle-bottom-panel": () => {
        const store = useAppStore.getState();
        if (isTopLevelModalOpen(store) || isModalTarget(document.activeElement)) return;
        if (!showBottomPanelEnabled || !store.showBottomPanel) {
          if (!store.dockCollapsed) store.closeBottomDock();
          return;
        }
        if (!store.dockCollapsed) store.closeBottomDock();
        else store.openBottomTab(store.appMode === "code" ? store.activeBottomTab : "terminal");
      },
      "toggle-file-tree": () => {
        const store = useAppStore.getState();
        if (isTopLevelModalOpen(store) || isModalTarget(document.activeElement)) return;
        if (store.appMode === "code") store.setEditorExplorerOpen(!store.editorExplorerOpen);
        else if (store.rightPanelOpen && store.rightStackTab === "files") store.toggleRightPanel();
        else store.setRightStackTab("files");
      },
      "toggle-pinned-summary": () => {
        if (isTopLevelModalOpen(useAppStore.getState()) || isModalTarget(document.activeElement)) return;
        toggleSummary();
      },
      "toggle-side-panel": () => {
        if (isTopLevelModalOpen(useAppStore.getState()) || isModalTarget(document.activeElement)) return;
        toggleChangesPanel();
      },
      "toggle-full-view": () => {
        if (isTopLevelModalOpen(useAppStore.getState()) || isModalTarget(document.activeElement)) return;
        executeExtendedShortcutAction("showWorkspaceTabView");
      },
      "cycle-layout": () => {
        if (isTopLevelModalOpen(useAppStore.getState()) || isModalTarget(document.activeElement)) return;
        executeExtendedShortcutAction("stepWorkspaceLayout");
      },
      "toggle-sidebar": () => {
        const store = useAppStore.getState();
        if (isTopLevelModalOpen(store) || isModalTarget(document.activeElement)) return;
        store.toggleLeftSidebar();
      },
      "toggle-context": () => {
        const store = useAppStore.getState();
        if (isTopLevelModalOpen(store) || isModalTarget(document.activeElement)) return;
        if (store.rightPanelOpen && store.rightStackTab === "tasks") store.toggleRightPanel();
        else store.setRightStackTab("tasks");
      },
      "open-import-modal": () => {
        if (hasBlockingModalOpen()) return;
        void openWorkspaceFolder();
      },
      "open-command-menu": openCommandMenu,
      "search-chats": openCommandMenu,
      "search-files": () => {
        const store = useAppStore.getState();
        if (!store.quickOpenVisible) store.toggleQuickOpen();
      },
      "open-shortcuts": () => {
        const store = useAppStore.getState();
        if (!store.shortcutsHelpOpen) store.toggleShortcutsHelp();
      },
      "find-in-thread": () => findInActivePane("find"),
      "find-next-in-thread": () => findInActivePane("find-next"),
      "find-previous-in-thread": () => findInActivePane("find-previous"),
      "previous-thread": () => navigateThread(-1),
      "next-thread": () => navigateThread(1),
      "image-preview-zoom": event => dispatchImagePreviewZoomCommand((event as CustomEvent<ImagePreviewZoomCommand>).detail),
      "open-extensions-marketplace": () => {
        const store = useAppStore.getState();
        if (!store.skillsMarketplaceOpen) store.toggleSkillsMarketplace();
        useAppStore.setState({ skillsMarketplaceTab: "plugins" });
      },
      "open-thread-in-main": (event: Event) => {
        const detail = (event as CustomEvent<{ conversationId?: string; target?: string } | undefined>).detail;
        const conversationId = typeof detail?.conversationId === "string" ? detail.conversationId.trim() : "";
        if (!conversationId) return;
        const store = useAppStore.getState();
        if (detail?.target === "right-panel") {
          reopenSideChatThread(conversationId, { dockQuickChat: true });
          return;
        }
        if (store.conversationId !== conversationId) store.requestConversationSwitch(conversationId);
        requestAnimationFrame(() => {
          document.querySelector<HTMLElement>("[data-composer-input]")?.focus();
        });
      },
      "send-feedback": (event: Event) => {
        const detail = (event as CustomEvent<{ params?: Record<string, string>; category?: string; summary?: string } | undefined>).detail;
        const rawCategory = (detail?.params?.category || detail?.category || "").trim().toLowerCase();
        // Legacy MiniCode categories map onto the Codex feedback.dialog set.
        const legacyCategory: Record<string, FeedbackCategory> = {
          performance: "high-ram-usage", perf: "high-ram-usage", ui: "bug", layout: "bug", suggestion: "other",
        };
        const directCategories: FeedbackCategory[] = [
          "bug", "bad-result", "good-result", "safety_check", "research-failure",
          "high-ram-usage", "other", "good-proactivity", "bad-proactivity",
        ];
        const category: FeedbackCategory = legacyCategory[rawCategory]
          ?? (directCategories.includes(rawCategory as FeedbackCategory) ? rawCategory as FeedbackCategory : "bug");
        const summary = (detail?.params?.summary || detail?.summary || "").trim() || undefined;
        openFeedbackDiagnosticsModal({ category, summary });
      },
    };

    const listener = (e: Event) => {
      const handler = handlers[e.type];
      if (handler) handler(e);
    };

    for (const event of Object.keys(handlers)) {
      window.addEventListener(event, listener);
    }
    consumeProviderSettings();
    const desktopRuntime = window.__MINICODE_RUNTIME__?.desktop;
    let showBottomPanelEnabled = true;
    let lastMenuState = "";
    const updateMenuState = () => {
      if (!desktopRuntime) return;
      const state = useAppStore.getState();
      const workspaceVisible = !isTopLevelModalOpen(state);
      // A conversation id can arrive before its metadata. Only a known
      // ordinary owner can opt into desktop workspace restoration.
      const ephemeral = isEphemeralConversation(state);
      const knownOwner = ephemeral || (state.conversationId
        ? state.conversations.some(item => item.id === state.conversationId)
        : state.activeConversationDraftId && state.conversationDrafts[state.activeConversationDraftId]);
      const menuState = {
        terminalEnabled: workspaceVisible && state.isConnected && Boolean(state.conversationId) && !state.pendingConversationSwitchId,
        bottomPanelToggleEnabled: workspaceVisible && showBottomPanelEnabled && state.showBottomPanel,
        newProjectEnabled: !state.pendingConversationSwitchId,
        temporaryChatEnabled: workspaceVisible && !state.pendingConversationSwitchId && !recordingShortcut(),
        editorFocused: isEditorTextFocused(),
        terminalFocused: isVisibleTerminalFocused(),
        textInputFocused: isTextInputFocused(),
        editableFocused: isEditableElementFocused(),
        imagePreviewOpen: imagePreviewIsOpen(),
        accelerators: nativeMenuAccelerators(state.shortcutBindings),
        acceleratorBindings: nativeMenuBindings(state.shortcutBindings),
        shortcutOverrides: shortcutKeymapActions(state.shortcutKeymap),
        shortcutRecording: recordingShortcut(),
        workspaceRoot: state.workingDirectory,
        activeConversationId: state.conversationId || null,
        ...(knownOwner ? { activeConversationEphemeral: ephemeral } : {}),
        activeConversationDraftId: state.composerDraftsReady && state.isConnected && !state.conversationId ? state.activeConversationDraftId : null,
        sessionId: workspaceSessionId() || null,
      };
      const serialized = JSON.stringify(menuState);
      if (serialized === lastMenuState) return;
      lastMenuState = serialized;
      void desktopRuntime.menu.setState(menuState as Parameters<typeof desktopRuntime.menu.setState>[0]);
    };
    updateMenuState();
    const removeImagePreviewContext = subscribeImagePreviewContext(updateMenuState);
    const updateMenuAfterBlur = () => queueMicrotask(updateMenuState);
    document.addEventListener("focusin", updateMenuState);
    document.addEventListener("focusout", updateMenuAfterBlur);
    const removeMenuState = useAppStore.subscribe((state, previous) => {
      if (state.appMode !== previous.appMode || state.isConnected !== previous.isConnected
        || state.conversationId !== previous.conversationId || state.pendingConversationSwitchId !== previous.pendingConversationSwitchId
        || state.activeConversationDraftId !== previous.activeConversationDraftId || state.composerDraftsReady !== previous.composerDraftsReady
        || state.conversations !== previous.conversations || state.conversationDrafts !== previous.conversationDrafts
        || state.workingDirectory !== previous.workingDirectory
        || state.settingsOpen !== previous.settingsOpen || state.modelsOpen !== previous.modelsOpen || state.skillsMarketplaceOpen !== previous.skillsMarketplaceOpen
        || state.projectsOpen !== previous.projectsOpen || state.commandPaletteOpen !== previous.commandPaletteOpen
        || state.quickOpenVisible !== previous.quickOpenVisible || state.shortcutsHelpOpen !== previous.shortcutsHelpOpen
        || state.liveArtifactsOpen !== previous.liveArtifactsOpen || state.taskRunnerOpen !== previous.taskRunnerOpen
        || state.testExplorerOpen !== previous.testExplorerOpen || state.pullRequestsOpen !== previous.pullRequestsOpen
        || state.projectEditTarget !== previous.projectEditTarget || state.agentEditorOpen !== previous.agentEditorOpen
        || state.showBottomPanel !== previous.showBottomPanel
        || state.shortcutBindings !== previous.shortcutBindings
        || state.shortcutKeymap !== previous.shortcutKeymap) updateMenuState();
    });
    const observeShortcutRecording = new MutationObserver(updateMenuState);
    observeShortcutRecording.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["data-shortcut-recording"], childList: true });
    let isNativeWindowFocused = false;
    const hideViewedNotifications = () => {
      const state = useAppStore.getState();
      const conversationId = state.conversationId;
      if (conversationId && desktopNotificationConversationVisible(conversationId, conversationId, state.settingsOpen || state.modelsOpen, state.pendingConversationSwitchId)) {
        void desktopRuntime?.hideNotifications({ conversationId, onlyIfFocused: true });
        if (isNativeWindowFocused) clearDotUnreadForConversation(conversationId);
        markViewedConversationRead(() => isNativeWindowFocused, pendingReads.current);
      }
    };
    const removeNotificationOwner = useAppStore.subscribe((state, previous) => {
      if (state.conversationId !== previous.conversationId && state.conversationId) automaticReadHolds.delete(state.conversationId);
      if (state.conversationId !== previous.conversationId || state.settingsOpen !== previous.settingsOpen || state.modelsOpen !== previous.modelsOpen || state.pendingConversationSwitchId !== previous.pendingConversationSwitchId
        || state.conversations !== previous.conversations || state.isConnected !== previous.isConnected
        || state.conversationHydration !== previous.conversationHydration) hideViewedNotifications();
      if (state.appMode !== previous.appMode || state.workbenchLayout !== previous.workbenchLayout || state.panelSlots !== previous.panelSlots || state.skillsMarketplaceOpen !== previous.skillsMarketplaceOpen) requestAnimationFrame(hideViewedNotifications);
    });
    const updateNativeFocus = (state: { isFocused: boolean }) => {
      if (state.isFocused && !isNativeWindowFocused) {
        const id = useAppStore.getState().conversationId;
        if (id) automaticReadHolds.delete(id);
      }
      isNativeWindowFocused = state.isFocused;
      nativeFocused.current = state.isFocused;
      if (state.isFocused) hideViewedNotifications();
    };
    const removeWindowFocus = desktopRuntime?.windowControls.onStateChanged(updateNativeFocus);
    void desktopRuntime?.windowControls.getState().then(updateNativeFocus);
    const desktopPrefsExt = desktopRuntime?.preferences as (NonNullable<typeof desktopRuntime>["preferences"] & {
      get?: () => Promise<{ showBottomPanel?: boolean }>;
      onChanged?: (listener: (prefs: { showBottomPanel?: boolean }) => void) => () => void;
    }) | undefined;
    let panelPrefsAlive = true;
    const applyPanelPref = (prefs: { showBottomPanel?: boolean } | null | undefined) => {
      if (!panelPrefsAlive || !prefs) return;
      if (typeof prefs.showBottomPanel === "boolean") {
        showBottomPanelEnabled = prefs.showBottomPanel;
        if (useAppStore.getState().showBottomPanel !== prefs.showBottomPanel) {
          useAppStore.getState().setShowBottomPanel(prefs.showBottomPanel);
        }
        updateMenuState();
      }
    };
    // When desktop().preferences exposes both get() and onChanged(),
    // useDesktopPreferences() owns the deduplicated IPC read/subscription so
    // multiple hooks never double-fetch.
    const sharedDesktopPrefs = desktop()?.preferences;
    const managedBySharedPreferences = Boolean(
      sharedDesktopPrefs
      && sharedDesktopPrefs === desktopPrefsExt
      && typeof sharedDesktopPrefs.get === "function"
      && typeof sharedDesktopPrefs.onChanged === "function",
    );
    const removePanelPrefsListener = managedBySharedPreferences ? undefined : desktopPrefsExt?.onChanged?.(applyPanelPref);
    if (!managedBySharedPreferences) {
      void desktopPrefsExt?.get?.().then(applyPanelPref).catch(() => {});
    }
    const desktopDotExt = desktopRuntime as (NonNullable<typeof desktopRuntime> & {
      onDotNotification?: (listener: (payload: DesktopDotNotificationEvent) => void) => () => void;
    }) | undefined;
    const removeDotNotificationListener = desktopDotExt?.onDotNotification?.((payload) => {
      applyDesktopDotNotificationEvent(payload, { isWindowFocused: isNativeWindowFocused });
      window.dispatchEvent(new CustomEvent("desktop:dot-notification", { detail: payload }));
    });
    document.addEventListener("visibilitychange", hideViewedNotifications);
    const removeBrowserListener = onEmbeddedBrowserEvent((event) => {
      if (event.type === "comment-overlay-direct-submit" && event.commentTransferId) {
        void claimBrowserComment(event);
        return;
      }
      projectBrowserRequestEvent(event);
      if (event.type === "presentation-requested") presentExistingBrowserPage(event);
      if (event.type === "closed") discardClosedBrowserPresentation(event);
    });
    const removeBrowserPresentationState = useAppStore.subscribe(discardInactiveBrowserPresentation);
    const SETTINGS_SECTION_MAP: Record<string, import("../stores/types").SettingsTab> = {
      ...CODEX_SETTINGS_SLUG_TABS,
      general: "general",
      import: "import",
      notifications: "notifications",
      storage: "storage",
      data: "storage",
      config: "config",
      configuration: "config",
      hooks: "hooks",
      codereview: "codeReview",
      "code-review": "codeReview",
      worktrees: "worktrees",
      environments: "advanced",
      "local-environments": "advanced",
      localenvironments: "advanced",
      "personal-vault": "advanced",
      personalvault: "advanced",
      feedback: "general",
      voice: "voice",
      appearance: "appearance",
      personalization: "personalization",
      pets: "pets",
      shortcuts: "shortcuts",
      provider: "provider",
      models: "provider",
      account: "provider",
      plugins: "plugins",
      filetypehandlers: "fileTypeHandlers",
      "file-type-handlers": "fileTypeHandlers",
      marketplace: "marketplace",
      skills: "skills",
      connectors: "connectors",
      mcp: "connectors",
      computeruse: "computerUse",
      "computer-use": "computerUse",
      appshots: "appshots",
      connections: "connections",
      browser: "browser",
      scheduler: "scheduler",
      workspacegit: "workspaceGit",
      git: "workspaceGit",
      features: "features",
      advanced: "advanced",
      archived: "archived",
    };
    let cancelPendingDeepLinkSwitch: (() => void) | null = null;
    const whenConversationSwitchSettled = (targetConversationId: string, onSettled: () => void, timeoutMs = 10_000) => {
      cancelPendingDeepLinkSwitch?.();
      cancelPendingReviewDeepLink();
      cancelPendingDeepLinkSwitch = null;
      const isReady = (state: ReturnType<typeof useAppStore.getState>) =>
        state.conversationId === targetConversationId && !state.pendingConversationSwitchId;
      const initial = useAppStore.getState();
      if (isReady(initial)) {
        onSettled();
        return;
      }
      initial.requestConversationSwitch(targetConversationId);
      const afterRequest = useAppStore.getState();
      if (isReady(afterRequest)) {
        onSettled();
        return;
      }
      let settled = false;
      let timerId: number | undefined;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        unsubscribe();
        if (timerId !== undefined) window.clearTimeout(timerId);
        if (cancelPendingDeepLinkSwitch === cleanup) cancelPendingDeepLinkSwitch = null;
      };
      const unsubscribe = useAppStore.subscribe((next) => {
        if (settled) return;
        if (isReady(next)) {
          cleanup();
          onSettled();
        } else if (next.pendingConversationSwitchId && next.pendingConversationSwitchId !== targetConversationId) {
          cleanup();
        }
      });
      timerId = window.setTimeout(cleanup, timeoutMs);
      cancelPendingDeepLinkSwitch = cleanup;
    };
    const removeTraceListener = desktopRuntime?.help?.onTraceStateChanged?.((trace: DesktopHelpTraceState) => {
      window.dispatchEvent(new CustomEvent("desktop:trace-state", { detail: trace }));
      if (trace.state === "recording") {
        pushToast(
          getAppLocale() === "en-US"
            ? (trace.startup ? "Recording startup performance trace…" : "Recording performance trace…")
            : (trace.startup ? "正在录制启动性能 Trace…" : "正在录制性能 Trace…"),
          "info",
          5000,
        );
      } else if (trace.state === "awaitingDetails") {
        pushToast(
          getAppLocale() === "en-US"
            ? "Performance trace saved. Open Help or Settings to reveal."
            : "性能 Trace 已保存，可在帮助或设置中导出查看。",
          "success",
          5000,
        );
      } else if (trace.lastError) {
        pushToast(trace.lastError, "error", 6000);
      }
    });
    const decodeDataUrlImageFile = (dataUrl: string, mimeHint: string | undefined, defaultBaseName: string): File | null => {
      const match = /^data:([^;,]+)?;base64,(.+)$/i.exec(dataUrl);
      if (!match) return null;
      const mimeType = mimeHint || match[1] || "image/png";
      const ext = mimeType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
      const rawName = defaultBaseName.replace(/[\\/:*?"<>|]/g, "_").trim() || "image";
      const fileName = /\.[a-z0-9]{2,5}$/i.test(rawName) ? rawName : `${rawName}.${ext}`;
      const binary = atob(match[2]);
      const bytes = new Uint8Array(binary.length);
      for (let idx = 0; idx < binary.length; idx += 1) bytes[idx] = binary.charCodeAt(idx);
      return new File([bytes], fileName, { type: mimeType });
    };
    const removeAttachImageListener = desktopRuntime?.embeddedBrowser?.onAttachImage?.((payload: BrowserAttachImagePayload) => {
      if (!payload?.dataUrl || typeof payload.dataUrl !== "string") return;
      try {
        const file = decodeDataUrlImageFile(payload.dataUrl, payload.mimeType, payload.fileName || payload.alt || "browser-image");
        if (!file) return;
        const store = useAppStore.getState();
        const targetCid = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
        if (targetCid) {
          if (store.sideChats[targetCid]) {
            uploadComposerFiles([file], targetCid);
          } else {
            const targetWorkspaceRoot = store.conversations.find((item) => item.id === targetCid)?.workspaceRoot
              ?? (store.conversationId === targetCid ? store.workingDirectory : "");
            uploadComposerFiles([file], undefined, {
              conversationId: targetCid,
              draftId: null,
              workspaceRoot: targetWorkspaceRoot || "",
            });
          }
          if (store.conversationId === targetCid) {
            window.dispatchEvent(new Event("composer:focus"));
          }
        } else {
          uploadComposerFiles([file]);
          window.dispatchEvent(new Event("composer:focus"));
        }
      } catch (reason) {
        pushToast(reason instanceof Error ? reason.message : String(reason), "error");
      }
    });
    const handledSelectionIds = new Set<string>();
    const rememberSelectionId = (key: string) => {
      if (handledSelectionIds.has(key)) return false;
      handledSelectionIds.add(key);
      if (handledSelectionIds.size > 64) {
        const oldest = handledSelectionIds.values().next().value;
        if (oldest !== undefined) handledSelectionIds.delete(oldest);
      }
      return true;
    };
    const handleRegionScreenshot = (payload: RegionScreenshotSelectionPayload | null | undefined) => {
      if (!payload || typeof payload.imageDataUrl !== "string" || !payload.imageDataUrl) return;
      if (payload.destination !== "current" && payload.destination !== "new") return;
      const dedupeKey = payload.id
        || (payload.capturedAt !== undefined
          ? `${payload.capturedAt}:${payload.destination}:${(payload.imageDataUrl ?? "").slice(-24)}`
          : "");
      if (dedupeKey && !rememberSelectionId(dedupeKey)) return;
      try {
        const file = decodeDataUrlImageFile(payload.imageDataUrl, payload.mimeType, `region-screenshot-${Date.now()}`);
        if (!file || !file.size || !file.type.startsWith("image/")) throw new Error("Invalid screenshot");
        const store = useAppStore.getState();
        if (store.settingsOpen) store.toggleSettings();
        if (payload.destination === "new") store.startConversationDraft(currentNewConversationOptions(store));
        uploadComposerFiles([file]);
        window.dispatchEvent(new Event("composer:focus"));
      } catch {
        pushToast(formatSourceMessage(getAppLocale(), { id: "composer.screenshotSelection.error" }), "error");
      }
    };
    const removeRegionScreenshotListener = desktopRuntime?.regionScreenshot?.onSelectionShortcut?.(handleRegionScreenshot);
    let regionScreenshotAlive = true;
    void desktopRuntime?.regionScreenshot?.consumePendingSelection?.()
      .then((pending) => {
        if (!regionScreenshotAlive || !pending) return;
        const items = Array.isArray(pending) ? pending : [pending];
        for (const item of items) handleRegionScreenshot(item);
      })
      .catch(() => {});

    // W8DT1-10: Keep display awake while streaming or an active realtime voice call runs.
    let lastDisplaySleepBlocked = false;
    const syncDisplaySleepBlock = () => {
      const powerApi = desktopRuntime?.power;
      if (!powerApi?.setDisplaySleepBlock) return;
      const state = useAppStore.getState();
      const voiceActive = Boolean(getDesktopVoiceControlState()?.active);
      const shouldBlock = Boolean(state.isStreaming || voiceActive);
      if (shouldBlock === lastDisplaySleepBlocked) return;
      lastDisplaySleepBlocked = shouldBlock;
      void powerApi.setDisplaySleepBlock(shouldBlock)?.catch?.(() => {});
    };
    syncDisplaySleepBlock();
    const removeDisplaySleepStoreSub = useAppStore.subscribe((state, previous) => {
      if (state.isStreaming !== previous.isStreaming) syncDisplaySleepBlock();
    });
    const removeDisplaySleepVoiceSub = subscribeDesktopVoiceControlState(syncDisplaySleepBlock);
    let reviewDeepLinkSeq = 0;
    let reviewDeepLinkAbort: AbortController | null = null;
    const cancelPendingReviewDeepLink = () => {
      reviewDeepLinkSeq += 1;
      reviewDeepLinkAbort?.abort();
      reviewDeepLinkAbort = null;
    };
    const VALID_GIT_DIFF_SOURCES = new Set<GitDiffSource>(["branch", "uncommitted", "unstaged", "staged", "commit"]);
    const normalizeReviewRelPath = (value: string) => value.trim().replaceAll("\\", "/").replace(/^\.\//, "");
    const removeDeepLinkListener = desktopRuntime?.onDeepLink(async (payload) => {
      if (!payload?.id || !payload.target) return;
      const target = payload.target;
      if (target.kind === "conversation" && target.conversationId) {
        const extTarget = target as typeof target & {
          requestId?: string;
          approvalId?: string;
          turnId?: string;
          focusPrompt?: boolean;
        };
        const dismissObscuringModals = () => {
          const store = useAppStore.getState();
          if (store.settingsOpen) store.toggleSettings();
          if (
            store.modelsOpen
            || store.projectsOpen
            || store.skillsMarketplaceOpen
            || store.commandPaletteOpen
            || store.quickOpenVisible
            || store.shortcutsHelpOpen
            || store.pullRequestsOpen
            || store.taskRunnerOpen
            || store.testExplorerOpen
            || store.liveArtifactsOpen
          ) {
            useAppStore.setState({
              modelsOpen: false,
              projectsOpen: false,
              skillsMarketplaceOpen: false,
              commandPaletteOpen: false,
              quickOpenVisible: false,
              shortcutsHelpOpen: false,
              pullRequestsOpen: false,
              taskRunnerOpen: false,
              testExplorerOpen: false,
              liveArtifactsOpen: false,
            });
          }
          closeAutomations();
        };
        dismissObscuringModals();
        const applyConversationDeepLinkActions = () => {
          clearDotUnreadForConversation(target.conversationId);
          if (target.browserUrl && /^https?:\/\//i.test(target.browserUrl)) {
            openWebInBrowser(target.browserUrl, {
              conversationId: target.conversationId,
              ...(target.browserTabId ? { targetId: target.browserTabId } : {}),
              ...(target.browserActive === false ? { disposition: "new-background-tab" } : {}),
            });
          }
          if (target.threadAccess) {
            publishThreadAccessDeepLink({
              conversationId: target.conversationId,
              threadAccess: target.threadAccess,
            });
          }
          const rawDeepLinkUrl = typeof (payload as { rawUrl?: string; url?: string }).rawUrl === "string"
            ? (payload as { rawUrl?: string }).rawUrl
            : typeof (payload as { url?: string }).url === "string"
              ? (payload as { url?: string }).url
              : "";
          const reviewTarget = target as typeof target & { view?: string; diffFilter?: string; path?: string; line?: number };
          const parsedThreadReview = rawDeepLinkUrl ? parseThreadReviewDeepLink(rawDeepLinkUrl) : null;
          const reviewView = reviewTarget.view || parsedThreadReview?.view;
          const reviewDiffFilter = reviewTarget.diffFilter || parsedThreadReview?.diffFilter;
          const reviewPath = reviewTarget.path || parsedThreadReview?.path;
          const reviewLine = typeof reviewTarget.line === "number" ? reviewTarget.line : parsedThreadReview?.line;
          if (reviewView === "plan") {
            useStandaloneRouteStore.getState().openStandalonePlanSummary(target.conversationId);
          } else if (reviewView === "review" || reviewView === "diff" || reviewDiffFilter || reviewPath) {
            const reviewSide = (reviewTarget as { side?: "left" | "right" }).side;
            const requestToken = `thread-review-dl:${++reviewDeepLinkSeq}:${payload.id}`;
            publishReviewDeepLink({
              ...(reviewPath ? { path: reviewPath } : {}),
              ...(reviewDiffFilter ? { diffFilter: reviewDiffFilter } : {}),
              ...(reviewLine ? { line: reviewLine } : {}),
              ...(reviewSide === "left" || reviewSide === "right" ? { side: reviewSide } : {}),
              requestToken,
            } as ReviewDeepLinkIntent);
            const latest = useAppStore.getState();
            if (reviewPath) {
              const explicitSource = reviewDiffFilter && VALID_GIT_DIFF_SOURCES.has(reviewDiffFilter as GitDiffSource)
                ? (reviewDiffFilter as GitDiffSource)
                : undefined;
              latest.openGitReview({
                path: reviewPath,
                section: explicitSource === "staged" ? "staged" : "working",
                ...(explicitSource ? { source: explicitSource } : {}),
                workspaceRoot: latest.workingDirectory,
                conversationId: target.conversationId,
              });
            }
            latest.setRightStackTab("diff");
            if (!useAppStore.getState().rightPanelOpen) useAppStore.getState().toggleRightPanel();
          }
          if (target.prompt) useAppStore.setState({ draft: target.prompt });
          const current = useAppStore.getState();
          const hasPendingPromptInConversation = [
            current.pendingApproval,
            ...current.approvalQueue,
            current.pendingDiffReview,
            ...current.diffReviewQueue,
            current.pendingAskUser,
            ...current.askUserQueue,
          ].some((item) => item && item.conversationId === target.conversationId);
          const remembered = latestConversationAttentionTarget(target.conversationId);
          const focusRequestId = extTarget.requestId || extTarget.approvalId || remembered?.requestId;
          const focusTurnId = extTarget.turnId || remembered?.turnId;
          if (extTarget.focusPrompt || focusRequestId || focusTurnId || hasPendingPromptInConversation) {
            window.dispatchEvent(new CustomEvent("inline-prompt:focus", {
              detail: {
                conversationId: target.conversationId,
                ...(focusRequestId ? { requestId: focusRequestId } : {}),
                ...(focusTurnId ? { turnId: focusTurnId } : {}),
              },
            }));
          }
        };
        whenConversationSwitchSettled(target.conversationId, applyConversationDeepLinkActions);
      } else if (target.kind === "wake_thread" && target.conversationId) {
        whenConversationSwitchSettled(target.conversationId, () => {
          sendClientCommand({ type: "session.sync" }, { silent: true });
          sendClientCommand({ type: "session.status.inspect" }, { silent: true });
          window.dispatchEvent(new Event("composer:focus"));
        });
      } else if (target.kind === "apply_config") {
        sendClientCommand({ type: "session.sync" }, { silent: true });
        sendClientCommand({ type: "runtime.capabilities.inspect" }, { silent: true });
        sendClientCommand({ type: "mcp.list" }, { silent: true });
        sendClientCommand({ type: "skills.list" }, { silent: true });
        sendClientCommand({ type: "commands.list" }, { silent: true });
        sendClientCommand({ type: "env.list" }, { silent: true });
        window.dispatchEvent(new CustomEvent("settings:apply-config"));
        pushToast(getAppLocale() === "en-US" ? "Configuration reloaded" : "已重新加载配置", "info");
      } else if (target.kind === "connector_oauth_callback") {
        publishConnectorOAuthCallback({
          fullRedirectUrl: target.fullRedirectUrl,
          returnTo: target.returnTo,
          code: target.code,
          state: target.state,
          error: target.error,
          errorDescription: target.errorDescription,
          connectorId: target.connectorId,
          provider: target.provider,
          scope: target.scope,
        });
        sendClientCommand({ type: "mcp.list" }, { silent: true });
        if (target.error) {
          pushToast(target.errorDescription || target.error, "error", 6000);
        } else {
          pushToast(getAppLocale() === "en-US" ? "Connector authorization completed" : "已完成连接器授权回调", "success");
        }
        const searchHint = target.connectorId || target.provider || "";
        openSettings("connectors", searchHint ? { integrationSearch: searchHint } : undefined);
      } else if (target.kind === "mcp_app" && target.server) {
        const routeMcpApp = () => {
          publishMcpAppDeepLink({
            server: target.server,
            toolName: target.toolName,
            pluginId: target.pluginId,
            hostId: target.hostId,
            conversationId: target.conversationId,
            view: target.view,
            tab: target.tab,
            params: target.params,
          });
          const entries = useMcpAppSurfaces.getState().entries;
          const matched = entries.find((entry) =>
            entry.app.server.toLowerCase() === target.server.toLowerCase()
            && (!target.toolName || entry.app.tool.toLowerCase() === target.toolName.toLowerCase()),
          ) ?? entries.find((entry) => entry.app.server.toLowerCase() === target.server.toLowerCase());
          if (matched) {
            openMcpAppPanel(matched.app.id);
          } else {
            useStandaloneRouteStore.getState().openMcpApp({
              server: target.server,
              toolName: target.toolName || target.server,
              pluginId: target.pluginId,
            });
          }
        };
        if (target.conversationId) {
          whenConversationSwitchSettled(target.conversationId, routeMcpApp);
        } else {
          routeMcpApp();
        }
      } else if (target.kind === "new_thread") {
        const store = useAppStore.getState();
        const mode = target.mode === "code" || target.mode === "cowork" || target.mode === "chat" ? target.mode : undefined;
        store.startConversationDraft({
          ...currentNewConversationOptions(store),
          ...(mode ? { appMode: mode } : {}),
          ...(target.path ? { workspaceRoot: target.path, bindWorkspace: true } : {}),
        });
        if (target.prompt) useAppStore.setState({ draft: target.prompt });
        if (target.browserUrl && /^https?:\/\//i.test(target.browserUrl)) {
          openWebInBrowser(target.browserUrl, {
            ...(target.browserTabId ? { targetId: target.browserTabId } : {}),
            ...(target.browserActive === false ? { disposition: "new-background-tab" } : {}),
          });
        }
      } else if (target.kind === "settings") {
        const rawSection = String(target.section || "general").trim().toLowerCase();
        if (rawSection === "feedback") {
          window.dispatchEvent(new CustomEvent("send-feedback", { detail: { params: target.params } }));
        } else if (rawSection === "open-source-licenses") {
          publishSettingsDeepLink({
            section: "general",
            subpath: "licenses",
            sectionPath: rawSection,
            params: target.params,
            hash: target.hash,
          });
          openSettings("general");
        } else if (rawSection === "gateways" || rawSection === "debug" || rawSection === "extension" || rawSection === "chronicle") {
          publishSettingsDeepLink({
            section: rawSection === "extension" ? "browser" : "general",
            subpath: rawSection,
            sectionPath: rawSection,
            params: target.params,
            hash: target.hash,
          });
          openSettings(rawSection === "extension" ? "browser" : "general");
        } else {
          const rawSubpath = String(target.subpath || "").trim().replace(/^\/+|\/+$/g, "");
          const subpathFirst = rawSubpath.split("/")[0]?.toLowerCase() || "";
          const mappedTab = rawSection === "browser-use"
            ? "browser"
            : rawSection === "computer-use"
              ? "computerUse"
              : (SETTINGS_SECTION_MAP[rawSection]
                || (subpathFirst ? SETTINGS_SECTION_MAP[subpathFirst] : undefined)
                || "general");
          if (mappedTab === "browser") {
            const section = browserSettingsSectionForPath(subpathFirst || "general");
            if (section) useAppStore.getState().setBrowserSettingsSection(section);
          }
          const searchQuery = target.params?.search || target.params?.q || target.params?.query || "";
          openSettings(mappedTab, searchQuery ? { integrationSearch: searchQuery } : undefined);
          if (rawSubpath || target.sectionPath || target.app || target.params || target.hash) {
            publishSettingsDeepLink({
              section: mappedTab,
              subpath: rawSubpath || undefined,
              sectionPath: target.sectionPath || undefined,
              app: target.app || undefined,
              params: target.params,
              hash: target.hash,
            });
          }
        }
      } else if (target.kind === "plugins") {
        const store = useAppStore.getState();
        if (!store.skillsMarketplaceOpen) store.toggleSkillsMarketplace("app", "plugins");
        const marketplaceCategory = target.marketplace?.trim() || "";
        useAppStore.setState({
          skillsMarketplaceTab: "plugins",
          ...(target.pluginId ? { skillsMarketplaceSelectedPluginId: target.pluginId } : {}),
          ...(marketplaceCategory ? { skillsMarketplaceSelectedCategoryId: marketplaceCategory } : {}),
        });
        if (target.action === "install" || target.marketplace || target.marketplacePath || target.hostId || target.mode) {
          publishPluginDeepLink({
            action: target.action ?? "open",
            pluginId: target.pluginId,
            hostId: target.hostId,
            marketplace: target.marketplace,
            marketplacePath: target.marketplacePath,
            mode: target.mode,
          });
        }
      } else if (target.kind === "skills") {
        const store = useAppStore.getState();
        if (!store.skillsMarketplaceOpen) store.toggleSkillsMarketplace("app", "skills");
        useAppStore.setState({
          skillsMarketplaceTab: "skills",
          ...(target.category ? { skillsMarketplaceSelectedCategoryId: target.category } : {}),
        });
      } else if (target.kind === "automations") {
        if (target.automationId) {
          openAutomationById(target.automationId, {
            edit: target.edit,
            source: target.automationSource,
          });
        } else {
          openAutomations();
        }
      } else if (target.kind === "review") {
        cancelPendingReviewDeepLink();
        const store = useAppStore.getState();
        const reviewTarget = target as typeof target & {
          hostId?: string;
          account?: string;
          baseRevision?: string;
          headRevision?: string;
          diffFilter?: string;
        };
        if (reviewTarget.pullRequest && reviewTarget.path) {
          const prRef = parsePullRequestUrl(reviewTarget.pullRequest);
          if (!prRef) {
            pushToast(
              getAppLocale() === "en-US" ? "Invalid pull request review link" : "无效的 PR 审查链接",
              "error",
              5000,
            );
          } else {
            const requestSeq = ++reviewDeepLinkSeq;
            const controller = new AbortController();
            reviewDeepLinkAbort = controller;
            const resolvedSide: "left" | "right" = reviewTarget.side === "left" ? "left" : "right";
            const hostId = reviewTarget.hostId?.trim() || runtime()?.remoteHost?.id || "local";
            const account = reviewTarget.account?.trim() || undefined;
            const prTargetIdentity = {
              provider: prRef.provider,
              host: prRef.host,
              owner: prRef.owner,
              repo: prRef.repo,
              url: prRef.url,
            };
            const prKey = buildPullRequestIdentityKey(prTargetIdentity, prRef.number, store.workingDirectory);
            try {
              const detail = await fetchWorkspacePullRequestDetail(
                store.workingDirectory,
                prRef.number,
                controller.signal,
                prTargetIdentity,
              );
              if (controller.signal.aborted || requestSeq !== reviewDeepLinkSeq) {
                await desktopRuntime.ackDeepLink(payload.id);
                return;
              }
              const baseRevision = reviewTarget.baseRevision
                || detail.diffRefs?.baseSha
                || detail.diffRefs?.startSha
                || detail.baseRefName
                || "";
              const headRevision = reviewTarget.headRevision
                || detail.diffRefs?.headSha
                || detail.headRefOid
                || detail.headRefName
                || "";
              const comparisonId = `pr-review:${JSON.stringify([
                hostId,
                account ?? "",
                prKey,
                baseRevision,
                headRevision,
              ])}`;
              const detailFiles = Array.isArray(detail.files) ? detail.files : [];
              const normalizedTargetPath = normalizeReviewRelPath(reviewTarget.path);
              const matchedFile = detailFiles.find((file) => {
                const currentPath = normalizeReviewRelPath(file.path);
                const previousPath = file.previousPath ? normalizeReviewRelPath(file.previousPath) : "";
                return currentPath === normalizedTargetPath
                  || (resolvedSide === "left" && previousPath === normalizedTargetPath);
              });
              const resolvedPath = matchedFile?.path ?? reviewTarget.path;
              const reviewFiles: Array<DiffReviewFile & { oldPath?: string }> = detailFiles.map((file) => ({
                path: file.path,
                ...(file.previousPath ? { oldPath: file.previousPath } : {}),
                patch: file.patch ?? "",
                additions: file.additions,
                deletions: file.deletions,
              }));
              const combinedDiff = reviewFiles.map((file) => file.patch ?? "").filter(Boolean).join("\n");
              const latest = useAppStore.getState();
              if (latest.appMode === "chat") latest.setAppMode("code");
              if (latest.settingsOpen) latest.toggleSettings();
              useAppStore.setState({
                pullRequestsOpen: false,
                modelsOpen: false,
                skillsMarketplaceOpen: false,
              });
              latest.setDiffReviewState({
                requestId: comparisonId,
                conversationId: latest.conversationId ?? undefined,
                workspaceRoot: latest.workingDirectory,
                toolName: `${prRef.provider === "gitlab" ? "MR" : "PR"} #${prRef.number} · ${prRef.owner}/${prRef.repo}`,
                diff: combinedDiff,
                files: reviewFiles,
                selectedPath: resolvedPath,
                status: "viewing",
                mode: "view",
                fileDecisions: {},
              });
              latest.setRightStackTab("diff");
              if (!useAppStore.getState().rightPanelOpen) useAppStore.getState().toggleRightPanel();
              const intent: ReviewDeepLinkIntent & {
                requestToken?: string;
                hostId?: string;
                account?: string;
                baseRevision?: string;
                headRevision?: string;
                comparisonId?: string;
                provider?: "github" | "gitlab";
                owner?: string;
                repo?: string;
                pullRequestNumber?: number;
                targetPath?: string;
              } = {
                pullRequest: reviewTarget.pullRequest,
                path: resolvedPath,
                targetPath: reviewTarget.path,
                ...(reviewTarget.line ? { line: reviewTarget.line } : {}),
                side: resolvedSide,
                requestToken: `review-dl:${requestSeq}:${payload.id}`,
                hostId,
                ...(account ? { account } : {}),
                ...(baseRevision ? { baseRevision } : {}),
                ...(headRevision ? { headRevision } : {}),
                comparisonId,
                provider: prRef.provider,
                owner: prRef.owner,
                repo: prRef.repo,
                pullRequestNumber: prRef.number,
              };
              publishReviewDeepLink(intent);
            } catch (error) {
              if (!controller.signal.aborted && requestSeq === reviewDeepLinkSeq) {
                const detailMessage = error instanceof Error && error.message ? `: ${error.message}` : "";
                pushToast(
                  getAppLocale() === "en-US"
                    ? `Could not open this code review${detailMessage}`
                    : `无法打开该代码审查${detailMessage}`,
                  "error",
                  5000,
                );
              }
            } finally {
              if (reviewDeepLinkAbort === controller) {
                reviewDeepLinkAbort = null;
              }
            }
          }
        } else if (reviewTarget.pullRequest) {
          requestPullRequestSelection(reviewTarget.pullRequest);
          store.setPullRequestsOpen(true);
        } else if (reviewTarget.path) {
          const explicitSource = reviewTarget.diffFilter && VALID_GIT_DIFF_SOURCES.has(reviewTarget.diffFilter as GitDiffSource)
            ? (reviewTarget.diffFilter as GitDiffSource)
            : undefined;
          if (reviewTarget.side || explicitSource || reviewTarget.diffFilter) {
            const requestToken = `review-dl:${++reviewDeepLinkSeq}:${payload.id}`;
            publishReviewDeepLink({
              path: reviewTarget.path,
              ...(reviewTarget.line ? { line: reviewTarget.line } : {}),
              ...(reviewTarget.side ? { side: reviewTarget.side } : {}),
              ...(reviewTarget.diffFilter ? { diffFilter: reviewTarget.diffFilter } : {}),
              requestToken,
            } as ReviewDeepLinkIntent);
            // `side` ("left" | "right") selects the old/new diff column, never Git staging section.
            store.openGitReview({
              path: reviewTarget.path,
              section: explicitSource === "staged" ? "staged" : "working",
              ...(explicitSource ? { source: explicitSource } : {}),
              workspaceRoot: store.workingDirectory,
              conversationId: store.conversationId,
            });
          } else {
            store.openEditorFile(reviewTarget.path, undefined, { line: reviewTarget.line, exact: true, preview: false });
          }
        } else {
          toggleChangesPanel();
        }
      } else if (target.kind === "onboarding") {
        const store = useAppStore.getState();
        if (store.settingsOpen) store.toggleSettings();
        useAppStore.setState({ modelsOpen: false, projectsOpen: false, skillsMarketplaceOpen: false });
        useStandaloneRouteStore.getState().openOnboarding(target.step || "welcome");
      } else if (target.kind === "pets") {
        openSettings("pets");
      } else if (target.kind === "file" && target.path) {
        await useAppStore.getState().openEditorFile(target.path, undefined, { exact: true, preview: false });
      } else if (target.kind === "browser" && /^https?:\/\//i.test(target.url)) {
        const browserTarget = target as {
          kind: "browser";
          url: string;
          viewId?: string;
          transferToken?: string;
          conversationId?: string;
        };
        const transferredViewId = typeof browserTarget.viewId === "string" && browserTarget.viewId.trim()
          ? browserTarget.viewId.trim()
          : undefined;
        const store = useAppStore.getState();
        if (store.settingsOpen) store.toggleSettings();
        if (store.modelsOpen || store.projectsOpen || store.skillsMarketplaceOpen) {
          useAppStore.setState({ modelsOpen: false, projectsOpen: false, skillsMarketplaceOpen: false });
        }
        const openBrowserTarget = async () => {
          if (browserTarget.transferToken && transferredViewId && browserTarget.conversationId) {
            // The conversation acknowledgement restores the workbench after
            // notifying subscribers. Present this exact page after that reset.
            await Promise.resolve();
            const owner = browserTarget.conversationId;
            const stillSelected = () => {
              const state = useAppStore.getState();
              return state.conversationId === owner && !state.pendingConversationSwitchId;
            };
            if (!stillSelected()) return;
            const page = await desktopRuntime.embeddedBrowser?.navigate({
              id: transferredViewId, url: browserTarget.url, conversationId: owner, transferToken: browserTarget.transferToken,
            }).catch(() => null);
            if (page?.id === transferredViewId && page.conversationId === owner && stillSelected()) {
              // Restoring the last detached tab explicitly reopens its panel.
              // Only a matching native transfer can override automatic reveal suppression.
              presentExistingBrowserPage(page, "window");
            }
            return;
          }
          const currentState = useAppStore.getState();
          if (!browserOwnerId(currentState)) {
            currentState.startConversationDraft({
              ...currentNewConversationOptions(currentState),
              ...(currentState.workingDirectory ? { workspaceRoot: currentState.workingDirectory, bindWorkspace: true } : {}),
            });
          }
          const resolvedOwner = browserOwnerId(useAppStore.getState());
          const ebApi = desktopRuntime?.embeddedBrowser as (typeof desktopRuntime.embeddedBrowser & {
            claimTransferredView?: (payload: {
              id?: string;
              url: string;
              conversationId?: string;
              transferToken?: string;
            }) => Promise<unknown>;
          }) | undefined;
          if (transferredViewId && typeof ebApi?.claimTransferredView === "function") {
            try {
              await ebApi.claimTransferredView({
                id: transferredViewId,
                url: browserTarget.url,
                ...(resolvedOwner ? { conversationId: resolvedOwner } : {}),
                ...(browserTarget.transferToken ? { transferToken: browserTarget.transferToken } : {}),
              });
            } catch {
              // Fall back to opening via BrowserPanel navigate/create which also claims awaiting handoff views.
            }
          }
          openWebInBrowser(browserTarget.url, {
            ...(resolvedOwner ? { conversationId: resolvedOwner } : {}),
            ...(transferredViewId ? { targetId: transferredViewId } : {}),
          });
        };
        if (browserTarget.conversationId && (browserTarget.conversationId !== store.conversationId || store.pendingConversationSwitchId)) {
          whenConversationSwitchSettled(browserTarget.conversationId, () => {
            void openBrowserTarget();
          });
        } else {
          await openBrowserTarget();
        }
      } else if (target.kind === "url" && /^https?:\/\//i.test(target.url)) {
        await desktopRuntime.openExternal(target.url);
      }
      await desktopRuntime.ackDeepLink(payload.id);
    });

    return () => {
      sidebar.dispose();
      for (const event of Object.keys(handlers)) {
        window.removeEventListener(event, listener);
      }
      regionScreenshotAlive = false;
      removeDeepLinkListener?.();
      removeTraceListener?.();
      removeAttachImageListener?.();
      removeRegionScreenshotListener?.();
      removeDisplaySleepStoreSub();
      removeDisplaySleepVoiceSub();
      if (lastDisplaySleepBlocked) {
        lastDisplaySleepBlocked = false;
        void desktopRuntime?.power?.setDisplaySleepBlock?.(false)?.catch?.(() => {});
      }
      cancelPendingDeepLinkSwitch?.();
      cancelPendingReviewDeepLink();
      removeMenuState();
      removeImagePreviewContext();
      observeShortcutRecording.disconnect();
      if (desktopRuntime) {
        const state = useAppStore.getState();
        void desktopRuntime.menu.setState({ terminalEnabled: false, bottomPanelToggleEnabled: false, newProjectEnabled: false, editorFocused: false, terminalFocused: false, textInputFocused: false, editableFocused: false, imagePreviewOpen: false,
          accelerators: nativeMenuAccelerators(state.shortcutBindings), acceleratorBindings: nativeMenuBindings(state.shortcutBindings), shortcutOverrides: shortcutKeymapActions(state.shortcutKeymap), shortcutRecording: false, workspaceRoot: state.workingDirectory, activeConversationId: null, activeConversationDraftId: null, sessionId: null } as Parameters<typeof desktopRuntime.menu.setState>[0]);
      }
      panelPrefsAlive = false;
      removePanelPrefsListener?.();
      removeDotNotificationListener?.();
      document.removeEventListener("focusin", updateMenuState);
      document.removeEventListener("focusout", updateMenuAfterBlur);
      removeWindowFocus?.();
      removeNotificationOwner();
      document.removeEventListener("visibilitychange", hideViewedNotifications);
      removeBrowserListener?.();
      removeBrowserPresentationState();
    };
  }, []);
};
