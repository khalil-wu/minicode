import { type CSSProperties, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "../stores";
import { desktop, type VSCodeWorkbenchChrome, type VSCodeWorkbenchShellAction } from "../desktop/runtime";
import { isMacDesktop } from "../desktop/platform";
import { HeaderBar } from "./HeaderBar";
import { NativeVSCodeWorkbench } from "./NativeVSCodeWorkbench";
import { NativeVSCodeWorkbenchSash } from "./NativeVSCodeWorkbenchSash";
import { ChatPane } from "../chat/ChatPane";
import { OrdinaryVisualizationProvider } from "../chat/visualizations/OrdinaryVisualizationSurface";
import { PanelVisibilityContext } from "./panel-visibility";
import { SafeBoundary } from "./ChunkErrorBoundary";
import { ChatErrorFallback } from "../components/ChatErrorFallback";
import { useSpotlightStore } from "../overlays/spotlight-store";
import { selectWorkbenchAppMode } from "./workbench-mode-switch";
import { useI18n } from "../i18n";
import { CodeSourceThemeContext, codeSourceThemeStyle } from "./code-source-theme";
import { constrainCodeChatWidth, layoutNativeSourceSplit } from "./source-workbench-geometry";
import "./CodeWorkspaceFrame.css";

const noPanelToggle = () => {};

// The CSS viewport can resize before the window-state IPC arrives. Read the
// parent frame in the same turn as layout, before retaining a narrower chat.
function parentZoomFactor(fallback: number): number {
  const zoom = desktop()?.vscodeWorkbench?.getParentZoomFactor?.();
  return zoom !== undefined && Number.isFinite(zoom) && zoom > 0 ? zoom : fallback;
}

// Reuse BrowserPanel's renderer-overlay geometry and observer lifecycle. A
// WebContentsView sits above HTML z-index, including DialogService's body root.
const rendererOverlays = '[role="menu"], [role="listbox"], [role="dialog"], .toast-container, .mc-browser-diagnostic-page, .mc-browser-zoom-banner, .mc-browser-download-peek, .mc-browser-cua-pip-popover';

function useSourceWorkbenchOcclusion(split: RefObject<HTMLDivElement>, chatOpen: boolean) {
  const [occluded, setOccluded] = useState(false);
  useLayoutEffect(() => {
    const surface = split.current?.querySelector<HTMLElement>('[data-source-workbench="vscode"]');
    if (!surface) return;
    const overlays = new Set<HTMLElement>();
    const sync = () => {
      const frame = surface.getBoundingClientRect();
      const obscured = frame.width > 0 && frame.height > 0 && [...overlays].some(overlay => {
        if (!overlay.isConnected || overlay.contains(surface) || overlay.closest('[hidden], [aria-hidden="true"]')) return false;
        const bounds = overlay.getBoundingClientRect();
        const style = getComputedStyle(overlay);
        return bounds.width > 0 && bounds.height > 0 && style.visibility !== "hidden" && style.display !== "none"
          && (overlay.getAttribute("aria-modal") === "true"
            || (bounds.left < frame.right && bounds.right > frame.left && bounds.top < frame.bottom && bounds.bottom > frame.top));
      });
      setOccluded(current => current === obscured ? current : obscured);
    };
    const resize = new ResizeObserver(sync);
    resize.observe(surface);
    const track = (node: Node, added: boolean) => {
      if (!(node instanceof HTMLElement)) return false;
      const matches = [...node.querySelectorAll<HTMLElement>(rendererOverlays)];
      if (node.matches(rendererOverlays)) matches.push(node);
      for (const overlay of matches) {
        if (added) { overlays.add(overlay); resize.observe(overlay); }
        else { overlays.delete(overlay); resize.unobserve(overlay); }
      }
      return matches.length > 0;
    };
    track(document.body, true);
    const mutations = new MutationObserver(records => {
      let changed = false;
      for (const record of records) {
        if (record.type === "attributes" && record.target instanceof HTMLElement) {
          const target = record.target;
          if (target.matches(rendererOverlays) && !overlays.has(target)) {
            overlays.add(target); resize.observe(target); changed = true;
          } else if (overlays.has(target) && !target.matches(rendererOverlays)) {
            overlays.delete(target); resize.unobserve(target); changed = true;
          }
          if ([...overlays].some(overlay => target === overlay || target.contains(overlay))) changed = true;
        }
        for (const node of record.addedNodes) changed = track(node, true) || changed;
        for (const node of record.removedNodes) changed = track(node, false) || changed;
      }
      if (changed) sync();
    });
    // Text mutations do not scan the document or change native visibility.
    mutations.observe(document.body, { childList: true, subtree: true, attributes: true,
      attributeFilter: ["role", "aria-modal", "aria-hidden", "hidden", "style", "class"] });
    const settle = (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLElement && (target.contains(surface)
        || [...overlays].some(overlay => target === overlay || target.contains(overlay) || overlay.contains(target)))) sync();
    };
    window.addEventListener("resize", sync);
    document.addEventListener("scroll", sync, true);
    document.addEventListener("animationend", settle, true);
    document.addEventListener("transitionend", settle, true);
    sync();
    return () => {
      mutations.disconnect(); resize.disconnect(); overlays.clear();
      window.removeEventListener("resize", sync);
      document.removeEventListener("scroll", sync, true);
      document.removeEventListener("animationend", settle, true);
      document.removeEventListener("transitionend", settle, true);
    };
  }, [split, chatOpen]);
  return occluded;
}

/** App-level mode/window chrome surrounds the complete source Code workbench.
 * The existing mode menu remains the return route to MiniCode. */
export function CodeWorkspaceFrame() {
  const { t: tr } = useI18n();
  const workspaceRoot = useAppStore(state => state.workingDirectory);
  const conversationId = useAppStore(state => state.conversationId);
  const activeConversationDraftId = useAppStore(state => state.activeConversationDraftId);
  const spotlightOpen = useSpotlightStore(state => state.open);
  const overlayOpen = useAppStore(state => state.commandPaletteOpen || state.quickOpenVisible
    || state.shortcutsHelpOpen || state.liveArtifactsOpen || state.taskRunnerOpen || state.testExplorerOpen || state.pullRequestsOpen);
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(true);
  const [sourceChrome, setSourceChrome] = useState<VSCodeWorkbenchChrome | null>(null);
  const sourceThemeStyle = useMemo(() => codeSourceThemeStyle(sourceChrome?.theme), [sourceChrome?.theme]);
  const [parentWindow, setParentWindow] = useState({ zoomFactor: 1, isFullScreen: false });
  useEffect(() => {
    const controls = desktop()?.windowControls;
    if (!controls) return;
    let active = true;
    const receive = (state: { zoomFactor: number; isFullScreen: boolean }) => {
      if (active) setParentWindow({ zoomFactor: Number.isFinite(state.zoomFactor) && state.zoomFactor > 0 ? state.zoomFactor : 1,
        isFullScreen: state.isFullScreen });
    };
    let receivedChange = false;
    const unsubscribe = controls.onStateChanged(state => {
      receivedChange = true;
      receive(state);
    });
    void controls.getState().then(state => {
      if (!receivedChange) receive(state);
    }).catch(() => {});
    return () => { active = false; unsubscribe(); };
  }, []);
  useEffect(() => {
    if (!sourceChrome?.title) return;
    document.title = sourceChrome.title;
    const setTitle = desktop()?.windowControls?.setTitle;
    if (typeof setTitle === "function") void setTitle(sourceChrome.title).catch(() => {});
  }, [sourceChrome?.title]);
  const onChromeChange = useCallback((value: VSCodeWorkbenchChrome | null) => {
    setSourceChrome(previous => JSON.stringify(previous) === JSON.stringify(value) ? previous : value);
  }, []);
  const onShellAction = useCallback((action: VSCodeWorkbenchShellAction) => {
    if (action.kind === "mode") selectWorkbenchAppMode(action.mode);
    else setChatOpen(open => !open);
  }, []);
  useEffect(() => {
    void desktop()?.vscodeWorkbench?.setShellState?.({ chatOpen,
      labels: { mode: tr("切换工作模式"), chat: tr("聊天") } }).catch(() => {});
  }, [chatOpen, tr, sourceChrome !== null, parentWindow.zoomFactor, parentWindow.isFullScreen]);
  const [chatWidth, setChatWidth] = useState(() => Math.min(300, window.innerWidth / 4));
  const chatRegion = useRef<HTMLElement>(null);
  const split = useRef<HTMLDivElement>(null);
  const integrated = sourceChrome !== null;
  const card = sourceChrome?.floatingChat;
  const cardScale = (card?.zoom ?? 1) / parentWindow.zoomFactor;
  // ChatHostPart.MINIMUM_WIDTH is local to the chat's renderer. A source
  // zoom update can trail the parent and must not permanently grow the pane.
  const cardMinimumWidth = card && 280 + (card.gap + card.outer) * cardScale;
  const sourceMinimumWidth = sourceChrome?.sourceMinimumWidth;
  const layoutBounds = useCallback((zoomFactor: number) => {
    if (!split.current) return;
    return layoutNativeSourceSplit(split.current, parentZoomFactor(zoomFactor), {
      chatWidth, chatOpen, integrated, sourceMinimumWidth, cardMinimumWidth, onConstrainChat: setChatWidth,
    });
  }, [chatWidth, chatOpen, integrated, sourceMinimumWidth, sourceChrome?.height, card?.top, card?.bottom, cardScale, cardMinimumWidth]);
  useLayoutEffect(() => { layoutBounds(parentWindow.zoomFactor); }, [layoutBounds, parentWindow.zoomFactor]);
  // Expose the live chat pane width so CodeWorkspaceFrame.css can keep global
  // body-level toasts strictly inside the HTML chat pane instead of overlapping
  // the native VS Code WebContentsView.
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (chatOpen) root.style.setProperty("--mc-code-chat-pane-width", `${chatWidth}px`);
    else root.style.removeProperty("--mc-code-chat-pane-width");
    return () => { root.style.removeProperty("--mc-code-chat-pane-width"); };
  }, [chatOpen, chatWidth]);
  const occluded = useSourceWorkbenchOcclusion(split, chatOpen);
  const appOverlayOpen = overlayOpen || spotlightOpen;
  const shellVisible = !headerMenuOpen && !appOverlayOpen;
  // An overlapping chat menu must keep its own consumer active while the
  // native view yields; making chat inactive would dismiss that same menu.
  const chatVisible = chatOpen && shellVisible;
  const chatInputEpoch = useRef(0);
  const chatSurfaceReqSeq = useRef(0);
  const pendingChatSurfaceSeq = useRef(0);
  const markChatInput = useCallback(() => {
    chatInputEpoch.current++;
    const reqSeq = ++chatSurfaceReqSeq.current;
    const region = chatRegion.current;
    const api = desktop()?.vscodeWorkbench;
    // File intents focus the editor slot. Native Code renders outside MainSlots,
    // so return its logical focus too when the user enters the chat pane.
    const state = useAppStore.getState();
    const chat = state.panelSlots.find(slot => slot.kind === "chat");
    // The native pane owns keyboard input independently of the maximized
    // panel in the saved MainSlots layout.
    if (state.appMode === "code" && chat && !chat.focused) {
      state.focusPanel(chat.id, { preserveRightPanelExpanded: true, preserveMaximizedSlot: true });
    }
    if (region) {
      // Update synchronously before async IPC so an in-flight
      // clearStaleChatFocus script cannot blur a newly-clicked chat composer.
      region.dataset.inputSurface = "chat";
      if (api?.setInputSurface) {
        pendingChatSurfaceSeq.current = reqSeq;
        region.dataset.inputSurfacePending = "1";
      }
    }
    const request = api?.setInputSurface("chat");
    if (request) {
      void Promise.resolve(request).catch(() => {}).finally(() => {
        if (pendingChatSurfaceSeq.current === reqSeq) {
          pendingChatSurfaceSeq.current = 0;
          if (chatRegion.current) delete chatRegion.current.dataset.inputSurfacePending;
        }
      });
    }
  }, []);
  const releaseChatInput = useCallback(() => {
    pendingChatSurfaceSeq.current = 0;
    const region = chatRegion.current;
    if (region) {
      region.dataset.inputSurface = "workbench";
      delete region.dataset.inputSurfacePending;
    }
    void desktop()?.vscodeWorkbench?.setInputSurface("workbench").catch(() => {});
  }, []);
  useLayoutEffect(() => {
    const region = chatRegion.current;
    if (region && !region.dataset.inputSurface) region.dataset.inputSurface = "workbench";
  }, []);
  useLayoutEffect(() => {
    const region = chatRegion.current;
    const active = region?.ownerDocument.activeElement;
    // While the window or parent WebContents is unfocused, the shared composer's
    // mount autofocus (initial and on conversation/draft remounts) updates
    // activeElement without firing focusin, bypassing onFocusCapture until the
    // window refocuses. Clear that mount-only focus while workbench owns input.
    if (region && chatInputEpoch.current === 0 && active instanceof HTMLElement
      && region.contains(active) && active.closest("[data-composer-input]")) {
      active.blur();
    }
  }, [conversationId, activeConversationDraftId]);
  useLayoutEffect(() => () => {
    // Leaving Code unmounts this chat pane. Release a prior "chat" input owner
    // so the host can restore native editor focus when Code mounts again.
    if (chatInputEpoch.current > 0) {
      releaseChatInput();
    }
  }, [releaseChatInput]);
  const wasChatOpen = useRef(chatOpen);
  useLayoutEffect(() => {
    const region = chatRegion.current;
    const opened = chatOpen && !wasChatOpen.current;
    const closed = !chatOpen && wasChatOpen.current;
    wasChatOpen.current = chatOpen;
    if (!region) return;
    // Keep an open chat pane non-inert when chat owns input so an opening
    // overlay's useFocusTrap captures previouslyFocusedRef for Esc/outside
    // click return. Mark it inert while an app overlay (including Spotlight)
    // is open and workbench owns input so stale chat DOM focus cannot be
    // stolen back on dismiss.
    if (!chatOpen) {
      region.inert = true;
    } else if (appOverlayOpen && region.dataset.inputSurface !== "chat") {
      region.inert = true;
    } else if (opened && chatVisible) {
      region.inert = false;
    }
    if (closed) {
      // Collapsing chat hides its input. Release a prior "chat" owner so menu
      // shortcuts and later overlay dismissals return focus to the workbench.
      if (chatInputEpoch.current > 0) {
        releaseChatInput();
      }
      return;
    }
    // VS Code ToggleChatAction focuses the input only on explicit reveal.
    // Keep the editor's focus on startup, resize and overlay dismissal.
    if (!opened || !chatVisible) return;
    const input = region.querySelector<HTMLElement>("[data-composer-input]");
    if (!input) return;
    const epoch = chatInputEpoch.current;
    input.focus({ preventScroll: true });
    // The titlebar lives in a child WebContentsView. While it has native
    // focus, the parent can change activeElement without firing focusin.
    if (input.ownerDocument.activeElement === input && chatInputEpoch.current === epoch) markChatInput();
  }, [chatOpen, chatVisible, appOverlayOpen, markChatInput, releaseChatInput]);
  useLayoutEffect(() => {
    const region = chatRegion.current;
    if (!region || !appOverlayOpen || !chatOpen) return;
    const syncOverlayInert = () => {
      const nextInert = region.dataset.inputSurface !== "chat";
      if (region.inert !== nextInert) region.inert = nextInert;
    };
    syncOverlayInert();
    const observer = new MutationObserver(syncOverlayInert);
    observer.observe(region, {
      attributes: true,
      attributeFilter: ["data-input-surface"],
    });
    return () => observer.disconnect();
  }, [appOverlayOpen, chatOpen]);
  useEffect(() => {
    const region = chatRegion.current;
    if (!region) return;
    // Release overlay inertness in a passive effect so unmounting overlays'
    // useFocusTrap cleanups (which run before passive updates) still observe
    // inert=true when workbench owns input.
    if (!appOverlayOpen) region.inert = !chatOpen;
    else if (chatOpen && region.dataset.inputSurface !== "chat") region.inert = true;
  }, [chatOpen, appOverlayOpen]);
  const resizeChat = (width: number) => {
    // Until the source chrome is available, keep the existing drag limits
    // from DEFAULT_EDITOR_MIN_DIMENSIONS and ActivitybarPart.ACTIVITYBAR_WIDTH.
    const available = split.current?.clientWidth ?? window.innerWidth;
    const zoom = parentZoomFactor(parentWindow.zoomFactor);
    const minimum = sourceMinimumWidth === undefined ? 220 + 48 : sourceMinimumWidth / zoom;
    setChatWidth(constrainCodeChatWidth(width, available - minimum, 170, cardMinimumWidth));
  };
  return <OrdinaryVisualizationProvider active={chatVisible}>
  <CodeSourceThemeContext.Provider value={sourceThemeStyle}>
  <div className="mc-desktop-shell mc-native-vscode-frame" data-app-mode="code" data-workbench="source-code"
    data-native-titlebar={isMacDesktop() || undefined} data-source-chrome={sourceChrome ? "integrated" : undefined}
    data-source-floating-chat={card ? (card.compact ? "compact" : "default") : undefined}
    data-source-code-theme={sourceThemeStyle ? "true" : undefined}
    style={sourceChrome ? {
      ...sourceThemeStyle,
      "--source-titlebar-height": `${sourceChrome.height / parentWindow.zoomFactor}px`,
      "--source-titlebar-background": sourceChrome.titleBackground,
      "--source-titlebar-foreground": sourceChrome.titleForeground ?? sourceChrome.foreground,
      "--source-panel-background": sourceChrome.panelBackground,
      "--source-panel-foreground": sourceChrome.foreground,
      "--source-panel-border": sourceChrome.border || "transparent",
      "--source-chat-width": `${chatOpen ? chatWidth : 0}px`,
      ...(card && {
        "--source-chat-gap": `${card.gap * cardScale}px`,
        "--source-chat-outer": `${card.outer * cardScale}px`,
        "--source-chat-top": `${card.top * cardScale}px`,
        "--source-chat-bottom": `${card.bottom * cardScale}px`,
        "--source-chat-radius": `${card.radius * cardScale}px`,
        "--source-chat-stroke": `${card.stroke * cardScale}px`,
        "--source-chat-edge": card.color,
      }),
    } as CSSProperties : undefined}>
    {!sourceChrome && <HeaderBar sourceWorkbench nativeTitlebar={isMacDesktop()} showConversationTitle={false}
      leftPanelControls="workbench-code-explorer" leftPanelAvailable={false} leftPanelOpen={false}
      rightPanelControls="workbench-main-chat" rightPanelAvailable rightPanelOpen={chatOpen}
      onToggleLeftPanel={noPanelToggle} onToggleRightPanel={() => setChatOpen(open => !open)}
      onSourceWorkbenchOverlayChange={setHeaderMenuOpen} />}
    <div ref={split} className="mc-native-vscode-split workbench-stage">
      <NativeVSCodeWorkbench workspaceRoot={workspaceRoot} visible={shellVisible} occluded={occluded} chatInputEpoch={chatInputEpoch}
        layoutBounds={layoutBounds} onChromeChange={onChromeChange} onShellAction={onShellAction} />
      {chatOpen && <NativeVSCodeWorkbenchSash appearance={sourceChrome?.sash} width={chatWidth} onResize={resizeChat}
        onReset={() => resizeChat(Math.min(300, (split.current?.clientWidth ?? window.innerWidth) / 4))} />}
      <aside ref={chatRegion} id="workbench-main-chat" className="mc-native-vscode-chat" data-source-code-chat="true" aria-label="MiniCode"
        aria-hidden={!chatVisible || undefined} hidden={!chatOpen} style={{ width: chatWidth }}
        onPointerDownCapture={markChatInput} onFocusCapture={event => {
          // The shared composer autofocuses before this aside's ref attaches.
          // Keep the host's previous input owner until the user enters chat.
          if (!chatRegion.current && event.target instanceof HTMLElement && event.target.closest("[data-composer-input]")) {
            event.target.blur();
            return;
          }
          markChatInput();
        }}>
        {sourceChrome && <div className="mc-native-vscode-chat-titlebar">MiniCode</div>}
        <PanelVisibilityContext.Provider value={chatVisible}>
          <SafeBoundary fallback={<ChatErrorFallback />}><ChatPane active={chatVisible} /></SafeBoundary>
        </PanelVisibilityContext.Provider>
      </aside>
    </div>
  </div>
  </CodeSourceThemeContext.Provider>
  </OrdinaryVisualizationProvider>;
}
