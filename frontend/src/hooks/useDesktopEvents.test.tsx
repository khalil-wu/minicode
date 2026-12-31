/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { useDesktopEvents } from "./useDesktopEvents";
import { getDraftExtendedOptions } from "../stores/conversation-drafts";
import { activateEmptyWorkspace, activateWorkspaceFolder, openWorkspaceFolder } from "../workspace/open-workspace-folder";
import { __resetOpenWebInBrowserForTests, isBackgroundBrowserPage, openWebInBrowser, subscribeBrowserRequests } from "../chat/open-web-in-browser";
import { readBrowserWorkbench, writeBrowserWorkbench } from "../stores/browser-workbench";
import type { EmbeddedBrowserState, RegionScreenshotSelectionPayload } from "../desktop/runtime";
import { DEFAULT_SHORTCUT_BINDINGS } from "../lib/keyboard-shortcuts";
import { registerImagePreviewZoomHandler, retainImagePreviewContext } from "../lib/image-preview-zoom";
import { bindWorkspaceOwnerRuntime, workspaceRequestOwner } from "../protocol/workspace-owner";

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

const settingsMocks = vi.hoisted(() => ({ openTarget: vi.fn(), toast: vi.fn(), fetchPrDetail: vi.fn() }));
const nativeBrowser = vi.hoisted(() => ({ navigate: vi.fn(), close: vi.fn(), listeners: new Set<(event: EmbeddedBrowserState) => void>() }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: settingsMocks.toast }));
vi.mock("../protocol/workspace-prs", async (load) => ({
  ...await load<typeof import("../protocol/workspace-prs")>(),
  fetchWorkspacePullRequestDetail: (...args: unknown[]) => settingsMocks.fetchPrDetail(...args),
}));

vi.mock("../desktop/runtime", async load => ({
  ...await load<Record<string, unknown>>(),
  isDesktop: () => true,
  desktop: () => null,
  openManagedSettingsTarget: settingsMocks.openTarget,
  embeddedBrowserNavigate: nativeBrowser.navigate,
  embeddedBrowserClose: nativeBrowser.close,
  onEmbeddedBrowserEvent: (listener: (event: EmbeddedBrowserState) => void) => {
    nativeBrowser.listeners.add(listener);
    return () => { nativeBrowser.listeners.delete(listener); };
  },
}));

vi.mock("../workspace/open-workspace-folder", () => ({
  activateEmptyWorkspace: vi.fn(),
  activateWorkspaceFolder: vi.fn(async () => null),
  openWorkspaceFolder: vi.fn(async () => null),
}));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(),
  fetchDraftModelSelection: vi.fn(async (root: string) => ({ provider: "custom", current_model: "fixture-model", model: "fixture-model",
    available_models: ["fixture-model"], models_source: "configured", available_permission_modes: ["confirm"],
    config_version: "fixture", config_cwd: root, feature_flags: {}, composer_commands: [],
    default_model_selection: { provider: "custom", model: "fixture-model", reasoning_effort: "off", conversation_id: "", working_directory: root } })),
}));

const Harness = () => {
  useDesktopEvents();
  return null;
};

const originalActions = {
  createConversation: useAppStore.getState().createConversation,
  requestConversationSwitch: useAppStore.getState().requestConversationSwitch,
};

describe("useDesktopEvents open actions", () => {
  beforeEach(() => {
    __resetOpenWebInBrowserForTests();
    nativeBrowser.listeners.clear();
    nativeBrowser.navigate.mockReset().mockImplementation(async (conversationId: string, id: string, url: string) => ({
      conversationId, id, url, type: "updated", title: "Native background page", loading: false, canGoBack: false, canGoForward: false,
    }));
    nativeBrowser.close.mockReset().mockResolvedValue(true);
    settingsMocks.openTarget.mockReset().mockResolvedValue(true);
    settingsMocks.toast.mockReset();
    useAppStore.setState({
      ...originalActions,
      shortcutKeymap: [],
      shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS },
      settingsOpen: false, modelsOpen: false,
      projectsOpen: false,
      projectEditTarget: null,
      shortcutsHelpOpen: false,
      commandPaletteOpen: false,
      quickOpenVisible: false,
      editorExplorerOpen: true,
      dockCollapsed: true,
      activeBottomTab: "git",
      defaultTerminalLocation: "bottom",
      skillsMarketplaceOpen: false,
      skillsMarketplaceTab: "skills",
      leftSidebarWidth: 320,
      appMode: "cowork",
      workingDirectory: "",
      conversations: [],
      conversationId: "native-current",
      pendingConversationSwitchId: null,
      messages: [{ id: "native-message", role: "user", content: "Current saved message", timestamp: 1, artifacts: [] }],
      draft: "Current unsent 中文",
      attachments: [], selectedMentions: [], selectedSkills: [], quotedMessage: null,
      conversationWorkbenchStates: {},
      isConnected: false, isStreaming: false,
      rightPanelOpen: false, rightPanelExpanded: false, rightStackTab: "tasks", rightStackTabLocked: false,
      compactPanel: null,
    });
  });

  afterEach(() => {
    cleanup();
    window.__MINICODE_RUNTIME__ = undefined;
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("minicode.browserWorkbench:")) localStorage.removeItem(key);
    }
    vi.clearAllMocks();
    useAppStore.setState(originalActions);
  });

  it("keeps open-settings as an open action instead of a toggle", () => {
    render(<Harness />);

    fireEvent(window, new Event("open-settings"));
    expect(useAppStore.getState().settingsOpen).toBe(true);

    fireEvent(window, new Event("open-settings"));
    expect(useAppStore.getState().settingsOpen).toBe(true);
  });

  it("ignores account onboarding and defers explicit workspace selection until settings consent", async () => {
    const { registerSettingsNavigationGuard } = await import("../lib/settings-navigation");
    const { useStandaloneRouteStore } = await import("../lib/standalone-routes");
    const routes = useStandaloneRouteStore.getState();
    const guard = vi.fn((_navigate: () => void) => {});
    const unregister = registerSettingsNavigationGuard(guard);
    const ackDeepLink = vi.fn(async () => true);
    let emit!: (payload: { id: string; target: Record<string, unknown> }) => Promise<void>;
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        menu: { setState: vi.fn(async () => {}) },
        windowControls: { getState: async () => ({ isMaximized: false, isFocused: false }), onStateChanged: () => () => {} },
        hideNotifications: vi.fn(async () => 0),
        onDeepLink: (callback: typeof emit) => { emit = callback; return () => {}; },
        ackDeepLink,
      } as never,
    };
    useAppStore.setState({ settingsOpen: true, settingsTab: "personalization" });
    try {
      render(<Harness />);
      for (const step of ["welcome", "first-run", "select-workspace"]) {
        await act(async () => { await emit({ id: step, target: { kind: "onboarding", step } }); });
        expect(useStandaloneRouteStore.getState().activeRoute).toBeNull();
        expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, draft: "Current unsent 中文" });
      }
      expect(guard).toHaveBeenCalledOnce();
      expect(ackDeepLink).toHaveBeenCalledTimes(3);
      act(() => guard.mock.calls[0][0]());
      expect(useStandaloneRouteStore.getState().activeRoute).toEqual({ kind: "onboarding", step: "select-workspace" });
      expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, draft: "Current unsent 中文" });
    } finally {
      unregister();
      routes.setActiveRoute(routes.activeRoute);
      useAppStore.setState({ settingsOpen: false });
    }
  });

  it("defers the entire native settings destination while preserving an idempotent menu open", async () => {
    const { registerSettingsNavigationGuard, consumePendingSettingsDeepLink, consumePendingIntegrationSearch } = await import("../lib/settings-navigation");
    const guard = vi.fn((_navigate: () => void) => {});
    const unregister = registerSettingsNavigationGuard(guard);
    const ackDeepLink = vi.fn(async () => true);
    let emit!: (payload: { id: string; target: Record<string, unknown> }) => Promise<void>;
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        menu: { setState: vi.fn(async () => {}) },
        windowControls: { getState: async () => ({ isMaximized: false, isFocused: false }), onStateChanged: () => () => {} },
        hideNotifications: vi.fn(async () => 0),
        onDeepLink: (callback: typeof emit) => { emit = callback; return () => {}; },
        ackDeepLink,
      } as never,
    };
    const { settingsTab, browserSettingsSection } = useAppStore.getState();
    useAppStore.setState({ settingsOpen: true, settingsTab: "personalization", browserSettingsSection: "history" });
    try {
      render(<Harness />);
      fireEvent(window, new Event("open-settings"));
      expect(guard).not.toHaveBeenCalled();
      await act(async () => {
        await emit({ id: "cancelled", target: { kind: "settings", section: "open-source-licenses" } });
      });
      expect(guard).toHaveBeenCalledOnce();
      expect(consumePendingSettingsDeepLink()).toBeNull();
      await act(async () => {
        await emit({ id: "accepted", target: { kind: "settings", section: "browser-use", subpath: "bookmarks", params: { q: "example" }, hash: "saved" } });
      });
      expect(guard).toHaveBeenCalledTimes(2);
      expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "personalization", browserSettingsSection: "history" });
      expect(consumePendingSettingsDeepLink()).toBeNull();
      expect(consumePendingIntegrationSearch()).toBeNull();
      act(() => guard.mock.calls[1][0]());
      expect(useAppStore.getState()).toMatchObject({ settingsTab: "browser", browserSettingsSection: "bookmarks" });
      expect(consumePendingSettingsDeepLink()).toMatchObject({ section: "browser", subpath: "bookmarks", hash: "saved" });
      expect(consumePendingIntegrationSearch()).toBe("example");
      expect(ackDeepLink.mock.calls).toEqual([["cancelled"], ["accepted"]]);
    } finally {
      unregister();
      useAppStore.setState({ settingsOpen: false, settingsTab, browserSettingsSection });
    }
  });

  it("routes native Find to the visible settings scope and keeps hidden chat/editor search idle", () => {
    const settings = vi.fn(), chat = vi.fn(), editor = vi.fn();
    window.addEventListener("settings:request-search", settings);
    window.addEventListener("chat:request-search", chat);
    window.addEventListener("editor:find", editor);
    const view = render(<Harness />);
    act(() => useAppStore.setState({ settingsOpen: true }));
    fireEvent(window, new Event("find-in-thread"));
    fireEvent(window, new Event("find-next-in-thread"));
    expect(settings).toHaveBeenCalledTimes(1);
    expect(chat).not.toHaveBeenCalled(); expect(editor).not.toHaveBeenCalled();
    act(() => useAppStore.setState({ settingsOpen: false, modelsOpen: true }));
    fireEvent(window, new Event("find-in-thread"));
    fireEvent(window, new Event("find-next-in-thread"));
    expect(chat).not.toHaveBeenCalled(); expect(editor).not.toHaveBeenCalled();
    act(() => useAppStore.setState({ modelsOpen: false }));
    fireEvent(window, new Event("find-in-thread"));
    expect(chat).toHaveBeenCalledTimes(1);
    view.unmount();
    window.removeEventListener("settings:request-search", settings);
    window.removeEventListener("chat:request-search", chat);
    window.removeEventListener("editor:find", editor);
  });

  it("opens one temporary draft from the native File menu while retaining the ordinary owner", async () => {
    useAppStore.setState({ workingDirectory: "/unrelated", activeConversationDraftId: null, conversationDrafts: {},
      conversations: [{ id: "native-current", title: "Current chat", workspaceRoot: "/owner" }] });
    const original = useAppStore.getState();
    const view = render(<Harness />);
    fireEvent(window, new Event("new-temporary-chat"));
    await waitFor(() => expect(useAppStore.getState().activeConversationDraftId).toBeTruthy());
    const next = useAppStore.getState();
    expect(next.conversationDrafts[next.activeConversationDraftId!]).toMatchObject({
      ephemeral: true, workspaceRoot: "/owner", bindWorkspace: true,
    });
    expect(getDraftExtendedOptions(next.activeConversationDraftId)).toMatchObject({
      ephemeral: true, memoryMode: "disabled", useMemories: false,
    });
    expect(next.conversationWorkbenchStates[original.conversationId!].draft).toBe(original.draft);
    expect(next.draft).toBe("");
    expect(next.conversations).toEqual(original.conversations);
    expect(settingsMocks.toast).not.toHaveBeenCalled();
    for (const block of [{ settingsOpen: true }, { settingsOpen: false, pendingConversationSwitchId: "target" }]) {
      act(() => useAppStore.setState(block));
      fireEvent(window, new Event("new-temporary-chat"));
      await act(async () => { await vi.dynamicImportSettled(); });
      expect(useAppStore.getState().activeConversationDraftId).toBe(next.activeConversationDraftId);
    }
    view.unmount();
    useAppStore.setState(original, true);
  });

  it("keeps open-extensions-marketplace as an open action instead of a toggle", () => {
    const original = useAppStore.getState();
    render(<Harness />);

    fireEvent(window, new Event("open-extensions-marketplace"));
    expect(useAppStore.getState().skillsMarketplaceOpen).toBe(true);
    expect(useAppStore.getState().skillsMarketplaceTab).toBe("plugins");

    fireEvent(window, new Event("open-extensions-marketplace"));
    expect(useAppStore.getState().skillsMarketplaceOpen).toBe(true);
    expect(useAppStore.getState().skillsMarketplaceTab).toBe("plugins");
    expect(useAppStore.getState().conversationId).toBe(original.conversationId);
    expect(useAppStore.getState().draft).toBe(original.draft);
    expect(useAppStore.getState().messages).toBe(original.messages);
  });

  it.each([
    { appMode: "code" as const, workspaceRoot: "C:\\ConversationProject" },
    { appMode: "cowork" as const, workspaceRoot: "C:\\ConversationProject" },
    { appMode: "code" as const, workspaceRoot: "" },
    { appMode: "cowork" as const, workspaceRoot: "" },
  ])("native new-conversation follows its conversation owner in $appMode with root=$workspaceRoot", ({ appMode, workspaceRoot }) => {
    const create = vi.fn(async () => false);
    const file = new File(["Keep the real attachment"], "native-draft.txt", { type: "text/plain" });
    useAppStore.setState({ appMode, workingDirectory: "C:\\EditorProject", createConversation: create, workspaceComposerDrafts: {},
      activeConversationDraftId: null, conversationDrafts: {}, homeConversationDraftIds: {}, recentWorkspaces: [],
      conversations: [{ id: "native-current", title: "Current chat", workspaceRoot, executionCwd: "C:\\ExecutionOnly" }],
      attachments: [{ id: "native-file", name: file.name, size: file.size, type: file.type, status: "ready", localFile: file }],
      conversationMessages: {}, conversationStreaming: {}, conversationAgentStates: {} });
    const original = useAppStore.getState();
    const focus = vi.fn();
    const frames: FrameRequestCallback[] = [];
    const frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { frames.push(callback); return frames.length; });
    window.addEventListener("composer:focus", focus);
    try {
      render(<Harness />);
      fireEvent(window, new Event("new-conversation"));
      expect(create).not.toHaveBeenCalled();
      expect(focus).not.toHaveBeenCalled();
      const state = useAppStore.getState();
      const id = state.activeConversationDraftId!;
      expect(id).toBeTruthy();
      expect(state.conversationDrafts[id]).toMatchObject({ bindWorkspace: Boolean(workspaceRoot), workspaceRoot, appMode: "cowork" });
      expect(state).toMatchObject({ conversationId: null, pendingConversationSwitchId: null, pendingConversationCreateId: null,
        appMode: "cowork", workingDirectory: workspaceRoot, draft: "", messages: [], attachments: [] });
      expect(state.conversations).toEqual(original.conversations);
      expect(state.conversationWorkbenchStates[original.conversationId!].draft).toBe(original.draft);
      expect(state.conversationWorkbenchStates[original.conversationId!].attachments[0].localFile).toBe(file);
      expect(state.conversationMessages[original.conversationId!]).toEqual(original.messages);
      act(() => frames.splice(0).forEach(callback => callback(0)));
      expect(focus).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("composer:focus", focus);
      frame.mockRestore();
    }
  });

  it("native quick-chat stays unbound to the open code project and focuses the composer once", () => {
    const create = vi.fn(async () => false);
    useAppStore.setState({ appMode: "code", workingDirectory: "C:\\CurrentProject", createConversation: create,
      workspaceComposerDrafts: {}, conversationMessages: {}, conversationStreaming: {}, conversationAgentStates: {} });
    const original = useAppStore.getState();
    const focus = vi.fn();
    const frames: FrameRequestCallback[] = [];
    const frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { frames.push(callback); return frames.length; });
    window.addEventListener("composer:focus", focus);
    try {
      render(<Harness />);
      fireEvent(window, new Event("quick-chat"));
      expect(create).not.toHaveBeenCalled();
      expect(focus).not.toHaveBeenCalled();
      const state = useAppStore.getState();
      const id = state.activeConversationDraftId!;
      expect(id).toBeTruthy();
      expect(state.conversationDrafts[id]).toMatchObject({ bindWorkspace: false, workspaceRoot: "", appMode: "cowork" });
      expect(state).toMatchObject({ conversationId: null, pendingConversationSwitchId: null, pendingConversationCreateId: null,
        appMode: "cowork", workingDirectory: "", draft: "", messages: [] });
      expect(state.conversations).toEqual(original.conversations);
      expect(state.conversationWorkbenchStates[original.conversationId!].draft).toBe(original.draft);
      expect(state.conversationMessages[original.conversationId!]).toEqual(original.messages);
      act(() => frames.splice(0).forEach(callback => callback(0)));
      expect(focus).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("composer:focus", focus);
      frame.mockRestore();
    }
  });

  it("docks the requested Quick Chat apart from the main task or opens the full thread", () => {
    const requestConversationSwitch = vi.fn();
    useAppStore.setState({ conversationId: "parent", workingDirectory: "/project", sideChats: {}, requestConversationSwitch,
      conversations: [{ id: "quick", title: "Quick", workspaceRoot: "/other" }] });
    render(<Harness />);
    const open = (target: string) => fireEvent(window, new CustomEvent("open-thread-in-main", { detail: { conversationId: "quick", target } }));
    open("right-panel");
    expect(useAppStore.getState()).toMatchObject({ conversationId: "parent", rightPanelOpen: true, rightStackTab: "sidechat",
      activeSideChatId: "quick", sideChats: { quick: { workspaceRoot: "/other", quickChatDock: { workspaceRoot: "/project", conversationId: "parent" } } } });
    expect(requestConversationSwitch).not.toHaveBeenCalled();
    open("tab");
    expect(requestConversationSwitch).toHaveBeenCalledWith("quick");
    useAppStore.setState({ sideChats: {}, activeSideChatId: null });
  });

  it("native context opens the shared tasks surface from another tab and then toggles it", () => {
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "browser", appMode: "code", workingDirectory: "C:\\CurrentProject" });
    const original = useAppStore.getState();
    render(<Harness />);
    fireEvent(window, new Event("toggle-context"));
    expect(useAppStore.getState().rightStackTab).toBe("tasks");
    expect(useAppStore.getState().rightPanelOpen).toBe(true);
    fireEvent(window, new Event("toggle-context"));
    expect(useAppStore.getState().rightPanelOpen).toBe(false);
    fireEvent(window, new Event("toggle-context"));
    expect(useAppStore.getState().rightPanelOpen).toBe(true);
    expect(useAppStore.getState().rightStackTab).toBe("tasks");
    expect(useAppStore.getState().appMode).toBe(original.appMode);
    expect(useAppStore.getState().conversationId).toBe(original.conversationId);
    expect(useAppStore.getState().workingDirectory).toBe(original.workingDirectory);
    expect(useAppStore.getState().draft).toBe(original.draft);
    expect(useAppStore.getState().messages).toBe(original.messages);
  });

  it("native plugin entry selects plugins even when the skills marketplace was already open", () => {
    useAppStore.setState({ skillsMarketplaceOpen: true, skillsMarketplaceTab: "skills" });
    render(<Harness />);
    fireEvent(window, new Event("open-extensions-marketplace"));
    expect(useAppStore.getState().skillsMarketplaceOpen).toBe(true);
    expect(useAppStore.getState().skillsMarketplaceTab).toBe("plugins");
  });

  it("opens the actual new-project editor and folder picker without replacing the chat draft", () => {
    useAppStore.setState({ settingsOpen: true, workingDirectory: "C:/CurrentProject" });
    const original = useAppStore.getState();
    render(<Harness />);
    fireEvent(window, new Event("new-project"));
    expect(useAppStore.getState()).toMatchObject({ projectsOpen: false, projectEditTarget: "create", settingsOpen: false,
      conversationId: original.conversationId, draft: original.draft, workingDirectory: original.workingDirectory });
    // W10FW2-01 (A11Y-02): while projectEditTarget modal is open, native open-import-modal is blocked.
    fireEvent(window, new Event("open-import-modal"));
    expect(openWorkspaceFolder).not.toHaveBeenCalled();
    act(() => useAppStore.setState({ projectEditTarget: null }));
    fireEvent(window, new Event("open-import-modal"));
    expect(openWorkspaceFolder).toHaveBeenCalledOnce();
  });

  it.each([
    { appMode: "cowork", defaultTerminalLocation: "right" },
    { appMode: "code", defaultTerminalLocation: "bottom" },
  ] as const)("toggles the $defaultTerminalLocation terminal and $appMode file consumer", ({ appMode, defaultTerminalLocation }) => {
    useAppStore.setState({ appMode, defaultTerminalLocation });
    render(<Harness />);
    fireEvent(window, new Event("toggle-terminal"));
    expect(useAppStore.getState()).toMatchObject(defaultTerminalLocation === "bottom"
      ? { appMode, activeBottomTab: "terminal", dockCollapsed: false }
      : { appMode, rightStackTab: "terminal", rightPanelOpen: true, dockCollapsed: true });
    fireEvent(window, new Event("toggle-terminal"));
    expect(defaultTerminalLocation === "bottom" ? useAppStore.getState().dockCollapsed : !useAppStore.getState().rightPanelOpen).toBe(true);
    fireEvent(window, new Event("toggle-file-tree"));
    expect(useAppStore.getState()).toMatchObject(appMode === "code"
      ? { editorExplorerOpen: false } : { rightStackTab: "files", rightPanelOpen: true });
    expect(useAppStore.getState().draft).toBe("Current unsent 中文");
  });

  it.each(["chat", "cowork", "code"] as const)("native Changes opens the real diff in %s without replacing its chat or draft", appMode => {
    useAppStore.setState({ appMode, workingDirectory: "C:/CurrentProject", rightPanelOpen: true, rightStackTab: "browser" });
    const original = useAppStore.getState();
    render(<Harness />);
    fireEvent(window, new Event("toggle-side-panel"));
    expect(useAppStore.getState()).toMatchObject({ appMode, rightPanelOpen: true, rightStackTab: "diff", conversationId: original.conversationId, workingDirectory: original.workingDirectory, draft: original.draft });
    expect(useAppStore.getState().messages).toBe(original.messages);
    expect(useAppStore.getState().attachments).toBe(original.attachments);
    fireEvent(window, new Event("toggle-side-panel"));
    expect(useAppStore.getState()).toMatchObject({ appMode, rightPanelOpen: false, rightStackTab: "diff", draft: original.draft });
    fireEvent(window, new Event("toggle-side-panel"));
    expect(useAppStore.getState()).toMatchObject({ appMode, rightPanelOpen: true, rightStackTab: "diff", draft: original.draft });
  });

  it("reveals Changes from a maximized editor without closing its unsaved editor or changing the chat", () => {
    useAppStore.setState({ appMode: "code", panelSlots: [{ id: "editor", kind: "editor", focused: true, maximized: true, label: "Unsaved editor" }], rightPanelOpen: true, rightStackTab: "diff" });
    const original = useAppStore.getState();
    render(<Harness />);
    fireEvent(window, new Event("toggle-side-panel"));
    expect(useAppStore.getState()).toMatchObject({ appMode: "code", rightPanelOpen: true, rightStackTab: "diff", conversationId: original.conversationId, draft: original.draft });
    expect(useAppStore.getState().panelSlots).toEqual([expect.objectContaining({ id: "editor", kind: "editor", maximized: false, label: "Unsaved editor" })]);
  });

  it("toggles the pinned context summary and the bottom pane in both work modes through their real owners", () => {
    useAppStore.setState({ contextCardCollapsed: false, contextCardPinned: true });
    render(<Harness />);
    fireEvent(window, new Event("toggle-pinned-summary"));
    expect(useAppStore.getState().contextCardCollapsed).toBe(true);
    fireEvent(window, new Event("toggle-pinned-summary"));
    expect(useAppStore.getState().contextCardCollapsed).toBe(false);
    fireEvent(window, new Event("toggle-side-panel"));
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: true, contextCardCollapsed: true, contextCardPinned: true });
    fireEvent(window, new Event("toggle-pinned-summary"));
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: true, contextCardCollapsed: false, contextCardPinned: true });
    fireEvent(window, new Event("toggle-bottom-panel"));
    expect(useAppStore.getState()).toMatchObject({ appMode: "cowork", dockCollapsed: false, activeBottomTab: "terminal" });
    fireEvent(window, new Event("toggle-bottom-panel"));
    expect(useAppStore.getState().dockCollapsed).toBe(true);
    act(() => useAppStore.setState({ appMode: "code" }));
    fireEvent(window, new Event("toggle-bottom-panel"));
    expect(useAppStore.getState().dockCollapsed).toBe(false);
    fireEvent(window, new Event("toggle-bottom-panel"));
    expect(useAppStore.getState().dockCollapsed).toBe(true);
  });

  it("routes native Full View and Cycle Layout menu events through the workspace layout actions", async () => {
    render(<Harness />);
    fireEvent(window, new Event("toggle-full-view"));
    await waitFor(() => expect(useAppStore.getState()).toMatchObject({
      rightPanelOpen: true, rightPanelExpanded: true, draft: "Current unsent 中文",
    }));
    fireEvent(window, new Event("toggle-full-view"));
    await waitFor(() => expect(useAppStore.getState()).toMatchObject({
      rightPanelOpen: true, rightPanelExpanded: false, draft: "Current unsent 中文",
    }));
    fireEvent(window, new Event("cycle-layout"));
    await waitFor(() => expect(useAppStore.getState()).toMatchObject({
      rightPanelOpen: true, rightPanelExpanded: true, draft: "Current unsent 中文",
    }));
    fireEvent(window, new Event("cycle-layout"));
    await waitFor(() => expect(useAppStore.getState()).toMatchObject({
      rightPanelOpen: false, rightPanelExpanded: false,
    }));
    fireEvent(window, new Event("cycle-layout"));
    await waitFor(() => expect(useAppStore.getState()).toMatchObject({
      rightPanelOpen: true, rightPanelExpanded: false,
    }));
    fireEvent(window, new Event("cycle-layout"));
    await waitFor(() => expect(useAppStore.getState()).toMatchObject({
      rightPanelOpen: true, rightPanelExpanded: true,
    }));
    fireEvent(window, new Event("cycle-layout"));
    await waitFor(() => expect(useAppStore.getState()).toMatchObject({
      rightPanelOpen: false, rightPanelExpanded: false,
    }));
  });

  it("ignores native Full View and Cycle Layout events while a modal is blocking", async () => {
    render(<Harness />);
    act(() => useAppStore.setState({ settingsOpen: true }));
    fireEvent(window, new Event("toggle-full-view"));
    fireEvent(window, new Event("cycle-layout"));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: false, rightPanelExpanded: false });
  });

  it("publishes actual browser new-tab and deferred address-focus requests for the same owner", () => {
    render(<Harness />);
    fireEvent(window, new Event("open-browser-tab"));
    fireEvent(window, new Event("focus-browser-address-bar"));
    const requests: unknown[] = [];
    const unsubscribe = subscribeBrowserRequests(request => requests.push(request));
    unsubscribe();
    expect(requests).toEqual([
      expect.objectContaining({ kind: "new", conversationId: "native-current" }),
      expect.objectContaining({ kind: "focus-address", conversationId: "native-current" }),
    ]);
    expect(useAppStore.getState()).toMatchObject({ rightStackTab: "browser", rightPanelOpen: true, draft: "Current unsent 中文" });
  });

  it.each(["cowork", "code"] as const)("routes native Find to only the visible %s consumer", appMode => {
    const chat = vi.fn(), editor = vi.fn(), chatNext = vi.fn(), editorNext = vi.fn();
    useAppStore.setState({ appMode, panelSlots: [{ id: "editor", kind: "editor", label: "Editor", focused: true }] });
    window.addEventListener("chat:request-search", chat); window.addEventListener("editor:find", editor);
    window.addEventListener("chat:find-next", chatNext); window.addEventListener("editor:find-next", editorNext);
    try {
      render(<Harness />);
      fireEvent(window, new Event("find-in-thread"));
      fireEvent(window, new Event("find-next-in-thread"));
      expect(chat).toHaveBeenCalledTimes(appMode === "cowork" ? 1 : 0);
      expect(chatNext).toHaveBeenCalledTimes(appMode === "cowork" ? 1 : 0);
      expect(editor).toHaveBeenCalledTimes(appMode === "code" ? 1 : 0);
      expect(editorNext).toHaveBeenCalledTimes(appMode === "code" ? 1 : 0);
    } finally {
      window.removeEventListener("chat:request-search", chat); window.removeEventListener("editor:find", editor);
      window.removeEventListener("chat:find-next", chatNext); window.removeEventListener("editor:find-next", editorNext);
    }
  });

  it("keeps native Find in the source Code chat while the preserved legacy editor slot is focused", () => {
    const chat = vi.fn(), editor = vi.fn(), chatNext = vi.fn();
    useAppStore.setState({ appMode: "code", panelSlots: [{ id: "editor", kind: "editor", label: "Editor", focused: true }] });
    window.addEventListener("chat:request-search", chat);
    window.addEventListener("chat:find-next", chatNext);
    window.addEventListener("editor:find", editor);
    try {
      const view = render(<><Harness /><aside data-source-code-chat="true"><textarea data-testid="source-chat-input" /></aside></>);
      act(() => view.getByTestId("source-chat-input").focus());
      fireEvent(window, new Event("find-in-thread"));
      fireEvent(window, new Event("find-next-in-thread"));
      expect(chat).toHaveBeenCalledTimes(1);
      expect(chatNext).toHaveBeenCalledTimes(1);
      expect(editor).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("chat:request-search", chat);
      window.removeEventListener("chat:find-next", chatNext);
      window.removeEventListener("editor:find", editor);
    }
  });

  it("opens the existing command, file and shortcut surfaces and navigates real non-archived chats", () => {
    const switchChat = vi.fn(async (_id: string) => {});
    useAppStore.setState({ requestConversationSwitch: switchChat, conversations: [
      { id: "native-current", title: "Current", updatedAt: "2026-10-19" },
      { id: "archived", title: "Hidden", archived: true, updatedAt: "2026-10-19" },
      { id: "next", title: "Next", updatedAt: "2026-10-18" },
    ] });
    const { container } = render(<><Harness />
      <aside data-sidebar-navigation-root="threads">
        <button data-sidebar-cycle-item="" aria-current="page" onClick={() => switchChat("native-current")} />
        <button data-sidebar-cycle-item="" hidden onClick={() => switchChat("archived")} />
        <button data-sidebar-cycle-item="" onClick={() => switchChat("next")} />
      </aside>
    </>);
    for (const row of container.querySelectorAll("aside, button")) {
      vi.spyOn(row, "getClientRects").mockReturnValue([new DOMRect(0, 0, 220, 30)] as unknown as DOMRectList);
    }
    fireEvent(window, new Event("open-command-menu"));
    fireEvent(window, new Event("search-chats"));
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);
    fireEvent(window, new Event("search-files"));
    expect(useAppStore.getState().quickOpenVisible).toBe(true);
    fireEvent(window, new Event("open-shortcuts"));
    expect(useAppStore.getState().shortcutsHelpOpen).toBe(true);
    // W10FW2-01 (A11Y-02): native menu actions do not leak through while modal surfaces are open.
    fireEvent(window, new Event("next-thread"));
    expect(switchChat).not.toHaveBeenCalled();
    act(() => useAppStore.setState({ commandPaletteOpen: false, quickOpenVisible: false, shortcutsHelpOpen: false }));
    fireEvent(window, new Event("next-thread"));
    expect(switchChat).toHaveBeenCalledExactlyOnceWith("next");
    act(() => useAppStore.setState({ conversationId: "next" }));
    fireEvent(window, new Event("previous-thread"));
    expect(switchChat).toHaveBeenLastCalledWith("native-current");
  });

  it("uses the visible presentation while a switch is pending and never falls through to hidden chat owners", () => {
    const switchChat = vi.fn(async () => {});
    const clicked = vi.fn();
    useAppStore.setState({ requestConversationSwitch: switchChat, conversations: [
      { id: "native-current", title: "Current" }, { id: "unlisted", title: "Unlisted" },
    ] });
    const { container, getByText } = render(<><Harness />
      <aside data-sidebar-navigation-root="threads" data-sidebar-collapsed="" aria-hidden="true">
        <button onClick={() => clicked("new")}>New chat</button>
        <button data-sidebar-cycle-item="" aria-current="page">Older current</button>
        <div data-sidebar-cycle-item=""><button data-interactive-row-button="true" aria-current="page"
          aria-haspopup="menu" onClick={() => clicked("project")}>Project row</button></div>
        <div hidden><button data-sidebar-cycle-item="" onClick={() => clicked("hidden")} /></div>
        <button data-sidebar-cycle-item="" disabled onClick={() => clicked("disabled")} />
        <button data-sidebar-cycle-item="" aria-haspopup="menu" onClick={() => clicked("menu")} />
        <button data-sidebar-cycle-item="" style={{ visibility: "hidden" }} onClick={() => clicked("invisible")} />
        <button data-sidebar-cycle-item="" onClick={() => clicked("copy")}>Recent copy</button>
        <button data-sidebar-cycle-item="" onClick={() => clicked("preview")}>Archived preview</button>
      </aside>
    </>);
    for (const row of container.querySelectorAll("aside, button, div")) {
      vi.spyOn(row, "getClientRects").mockReturnValue([new DOMRect(0, 0, 220, 30)] as unknown as DOMRectList);
    }
    const move = (name = "next-thread") => fireEvent(window, new Event(name));
    move(); move(); move(); move("previous-thread");
    expect(clicked.mock.calls.flat()).toEqual(["copy", "preview", "copy"]);
    fireEvent.pointerDown(document.body);
    move();
    expect(clicked.mock.calls.flat()).toEqual(["copy", "preview", "copy", "copy"]);
    getByText("Project row").removeAttribute("aria-current");
    getByText("Older current").removeAttribute("aria-current");
    fireEvent(window, new Event("blur"));
    move("previous-thread");
    expect(clicked).toHaveBeenLastCalledWith("preview");
    container.querySelector("aside")!.hidden = true;
    move();
    expect(clicked).toHaveBeenCalledTimes(5);
    expect(switchChat).not.toHaveBeenCalled();
  });

  it.each([
    { key: "Control", ctrlKey: false },
    { key: "Alt", ctrlKey: true },
  ])("keeps the held shortcut's order across a recent reorder until releasing $key", keyUp => {
    const visit = vi.fn();
    const { container } = render(<><Harness /><aside data-sidebar-navigation-root="threads">
      {["first", "second", "last"].map(label => <button key={label} data-sidebar-cycle-item=""
        aria-current={label === "first" ? "page" : undefined} onClick={e => {
          const button = e.currentTarget;
          button.parentElement!.querySelector('[aria-current="page"]')?.removeAttribute("aria-current");
          button.setAttribute("aria-current", "page");
          button.parentElement!.prepend(button);
          visit(label);
        }}>{label}</button>)}
    </aside></>);
    for (const row of container.querySelectorAll("aside, button")) {
      vi.spyOn(row, "getClientRects").mockReturnValue([new DOMRect(0, 0, 220, 30)] as unknown as DOMRectList);
    }
    fireEvent.keyDown(window, { key: "]", ctrlKey: true, altKey: true });
    fireEvent(window, new Event("next-thread"));
    fireEvent.keyDown(window, { key: "]", ctrlKey: true, altKey: true, repeat: true });
    fireEvent(window, new Event("next-thread"));
    expect(visit.mock.calls.flat()).toEqual(["second", "last"]);
    fireEvent.keyUp(window, keyUp);
    fireEvent.keyDown(window, { key: "]", ctrlKey: true, altKey: true });
    fireEvent(window, new Event("next-thread"));
    expect(visit.mock.calls.flat()).toEqual(["second", "last", "second"]);
  });

  it("W10FW2-01 (A11Y-02): blocks native menu actions while a blocking modal is open", () => {
    const switchChat = vi.fn(async () => {});
    const startDraft = vi.fn(async () => true);
    const chatSearch = vi.fn();
    const chatFindNext = vi.fn();
    const chatFindPrev = vi.fn();
    window.addEventListener("chat:request-search", chatSearch);
    window.addEventListener("chat:find-next", chatFindNext);
    window.addEventListener("chat:find-previous", chatFindPrev);
    useAppStore.setState({
      commandPaletteOpen: true,
      requestConversationSwitch: switchChat,
      startConversationDraft: startDraft,
      conversations: [
        { id: "native-current", title: "Current", updatedAt: "2026-10-19" },
        { id: "next", title: "Next", updatedAt: "2026-10-18" },
      ],
    });
    render(<Harness />);
    try {
      for (const name of [
        "new-conversation",
        "new-temporary-chat",
        "quick-chat",
        "open-browser-tab",
        "open-import-modal",
        "previous-thread",
        "next-thread",
        "find-in-thread",
        "find-next-in-thread",
        "find-previous-in-thread",
      ]) {
        fireEvent(window, new Event(name));
      }
      expect(startDraft).not.toHaveBeenCalled();
      expect(switchChat).not.toHaveBeenCalled();
      expect(openWorkspaceFolder).not.toHaveBeenCalled();
      expect(chatSearch).not.toHaveBeenCalled();
      expect(chatFindNext).not.toHaveBeenCalled();
      expect(chatFindPrev).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("chat:request-search", chatSearch);
      window.removeEventListener("chat:find-next", chatFindNext);
      window.removeEventListener("chat:find-previous", chatFindPrev);
    }
  });

  it("routes both region commands to the native selector and changes the draft only for a returned image", async () => {
    const { runExtendedShortcutAction } = await import("./extended-shortcut-actions");
    const runtime = await import("../desktop/runtime");
    const uploads = await import("../composer/uploads");
    const triggerSelection = vi.fn().mockResolvedValue({ ok: true, cancelled: true });
    const appshot = vi.fn();
    let deliver!: (payload: RegionScreenshotSelectionPayload) => void;
    window.__MINICODE_RUNTIME__ = { desktop: {
      platformInfo: { platform: "darwin" },
      appshots: { frontmostWindow: appshot, capture: appshot },
      regionScreenshot: {
        triggerSelection,
        onSelectionShortcut: (listener: typeof deliver) => { deliver = listener; return () => {}; },
      },
      menu: { setState: vi.fn(async () => {}) },
      windowControls: { getState: async () => ({ isFocused: false }), onStateChanged: () => () => {} },
      onDeepLink: () => () => {}, hideNotifications: vi.fn(async () => 0),
    } } as never;
    const original = useAppStore.getState();
    const draft = vi.fn(() => "new-region-draft");
    useAppStore.setState({ startConversationDraft: draft });
    const upload = vi.spyOn(uploads, "uploadComposerFiles").mockImplementation(() => {});
    const host = vi.spyOn(runtime, "desktop").mockReturnValue(window.__MINICODE_RUNTIME__!.desktop);
    const legacy = vi.fn();
    window.addEventListener("composer:capture-region-screenshot", legacy);
    const view = render(<Harness />);
    try {
      await act(async () => {
        runExtendedShortcutAction("screenshotToCurrentChat", () => []);
        runExtendedShortcutAction("screenshotToNewChat", () => []);
      });
      expect(triggerSelection.mock.calls).toEqual([[{ destination: "current" }], [{ destination: "new" }]]);
      expect(legacy).not.toHaveBeenCalled();
      expect(appshot).not.toHaveBeenCalled();
      expect(settingsMocks.toast).not.toHaveBeenCalled();
      act(() => deliver({ id: "empty", destination: "new" }));
      act(() => deliver({ id: "invalid", destination: "new", imageDataUrl: "broken" }));
      expect(settingsMocks.toast).toHaveBeenCalledExactlyOnceWith("未成功附加截图", "error");
      expect(draft).not.toHaveBeenCalled();
      expect(upload).not.toHaveBeenCalled();
      expect(useAppStore.getState().draft).toBe(original.draft);
      const imageDataUrl = "data:image/png;base64,AQID";
      act(() => deliver({ id: "first", destination: "current", imageDataUrl }));
      expect(draft).not.toHaveBeenCalled();
      expect(upload).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ size: 3, type: "image/png" })]);
      act(() => {
        deliver({ id: "second", destination: "new", imageDataUrl });
        deliver({ id: "second", destination: "new", imageDataUrl });
      });
      expect(draft).toHaveBeenCalledOnce();
      expect(upload).toHaveBeenCalledTimes(2);
      expect(draft.mock.invocationCallOrder[0]).toBeLessThan(upload.mock.invocationCallOrder[1]);
      triggerSelection.mockRejectedValueOnce(new Error("native failure"));
      await act(async () => { runExtendedShortcutAction("screenshotToNewChat", () => []); });
      expect(settingsMocks.toast).toHaveBeenCalledTimes(2);
      expect(draft).toHaveBeenCalledOnce();
      expect(upload).toHaveBeenCalledTimes(2);
      expect(appshot).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      window.removeEventListener("composer:capture-region-screenshot", legacy);
      upload.mockRestore();
      host.mockRestore();
      useAppStore.setState(original, true);
    }
  });

  it("reports actual menu availability and editor focus to the native template", async () => {
    const setState = vi.fn(async () => {});
    window.__MINICODE_RUNTIME__ = { desktop: { menu: { setState },
      windowControls: { getState: async () => ({ isFocused: false }), onStateChanged: () => () => {} },
      onDeepLink: () => () => {}, hideNotifications: vi.fn(async () => 0),
    } } as never;
    render(<><Harness /><div className="monaco-editor"><textarea aria-label="native editor" /></div></>);
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ terminalEnabled: false, bottomPanelToggleEnabled: true, newProjectEnabled: true, temporaryChatEnabled: true, editorFocused: false,
      shortcutRecording: false, accelerators: expect.objectContaining({ terminal: "Ctrl+`", zoomIn: "CommandOrControl+Shift+=" }),
      acceleratorBindings: expect.objectContaining({ zoomIn: ["CommandOrControl+Shift+=", "CommandOrControl+="] }) }));
    act(() => useAppStore.setState({ appMode: "code", isConnected: true }));
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ terminalEnabled: true, bottomPanelToggleEnabled: true }));
    const owner = useAppStore.getState();
    act(() => useAppStore.getState().setWorkingDirectory("C:/NewPopoutProject"));
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceRoot: "C:/NewPopoutProject" }));
    expect(useAppStore.getState()).toMatchObject({ conversationId: owner.conversationId, draft: owner.draft });
    fireEvent.focusIn(document.querySelector("textarea")!);
    (document.querySelector("textarea") as HTMLTextAreaElement).focus();
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ editorFocused: true }));
    act(() => useAppStore.setState({ pendingConversationSwitchId: "another" }));
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ terminalEnabled: false, newProjectEnabled: false, temporaryChatEnabled: false }));
    await act(async () => { (document.querySelector("textarea") as HTMLTextAreaElement).blur(); });
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ editorFocused: false }));
    act(() => useAppStore.getState().setShortcutBinding("terminal", "Mod+Shift+Y"));
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ accelerators: expect.objectContaining({ terminal: "CommandOrControl+Shift+Y" }), shortcutOverrides: expect.arrayContaining(["terminal"]) }));
    const recorder = document.createElement("button");
    recorder.setAttribute("data-shortcut-recording", "true");
    await act(async () => { document.body.appendChild(recorder); });
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ shortcutRecording: true }));
    await act(async () => { recorder.remove(); });
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ shortcutRecording: false }));
    act(() => useAppStore.getState().setShortcutBinding("terminal", ""));
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ accelerators: expect.objectContaining({ terminal: null }) }));
  });

  it("publishes temporary Code ownership through draft adoption and late conversation metadata", () => {
    const setState = vi.fn(async (_state: { activeConversationEphemeral?: boolean }) => {});
    window.__MINICODE_RUNTIME__ = { desktop: { menu: { setState },
      windowControls: { getState: async () => ({ isFocused: false }), onStateChanged: () => () => {} },
      onDeepLink: () => () => {}, hideNotifications: vi.fn(async () => 0),
    } } as never;
    const ordinary = { id: "native-current", title: "Ordinary", updatedAt: "today" };
    const draft = { id: "private-draft", ephemeral: true, workspaceRoot: "/project", bindWorkspace: true,
      appMode: "code", permissionMode: "confirm", permissionEdited: false, modelSelection: { mode: "default" },
      selectionLoading: false, selectionError: null } as const;
    useAppStore.setState({ conversationDrafts: {}, activeConversationDraftId: null, isConnected: true });
    const view = render(<Harness />);
    try {
      const expectOwner = (temporary: boolean | undefined) => {
        expect(setState.mock.lastCall?.[0].activeConversationEphemeral).toBe(temporary);
      };
      expectOwner(undefined);
      act(() => useAppStore.setState({ conversations: [ordinary] }));
      expectOwner(false);
      act(() => useAppStore.setState({ conversations: [{ ...ordinary, ephemeral: true }] }));
      expectOwner(true);
      act(() => useAppStore.setState({ conversations: [ordinary], conversationDrafts: { [draft.id]: { ...draft, requestedConversationId: ordinary.id } } }));
      expectOwner(true);
      act(() => useAppStore.setState({ conversationDrafts: { [draft.id]: draft } }));
      expectOwner(false);
      act(() => useAppStore.setState({ activeConversationDraftId: draft.id, conversationId: null }));
      expectOwner(true);
      act(() => useAppStore.setState({ conversationDrafts: { [draft.id]: { ...draft, ephemeral: false, workspaceRoot: "", bindWorkspace: false } } }));
      expectOwner(false);
      act(() => useAppStore.setState({ conversationDrafts: {} }));
      expectOwner(undefined);
      act(() => useAppStore.setState({ conversationDrafts: {}, conversationId: "unknown", activeConversationDraftId: null }));
      expectOwner(undefined);
    } finally { view.unmount(); }
  });

  it("publishes the original workspace reader's session with task changes and reconnects, then clears it on unmount", () => {
    const setState = vi.fn(async () => {});
    let sessionId = "";
    bindWorkspaceOwnerRuntime(() => ({ session_id: sessionId,
      conversation_id: useAppStore.getState().conversationId ?? "", workspace_root: useAppStore.getState().workingDirectory }));
    window.__MINICODE_RUNTIME__ = { desktop: { menu: { setState },
      windowControls: { getState: async () => ({ isFocused: false }), onStateChanged: () => () => {} },
      onDeepLink: () => () => {}, hideNotifications: vi.fn(async () => 0),
    } } as never;
    const view = render(<Harness />);
    try {
      expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ activeConversationId: "native-current", sessionId: null }));
      sessionId = "original-session-a";
      act(() => useAppStore.setState({ isConnected: true }));
      expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ activeConversationId: "native-current", sessionId: "original-session-a" }));
      act(() => useAppStore.setState({ conversationId: "native-next", workingDirectory: "/original-next-workspace" }));
      expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ activeConversationId: "native-next", workspaceRoot: "/original-next-workspace", sessionId: "original-session-a" }));
      act(() => useAppStore.setState({ isConnected: false }));
      sessionId = "original-session-b";
      act(() => useAppStore.setState({ isConnected: true }));
      expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ activeConversationId: "native-next", sessionId: "original-session-b" }));
      act(() => useAppStore.setState({ conversationId: null, workingDirectory: "", activeConversationDraftId: "original-draft-a", composerDraftsReady: true }));
      expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ activeConversationId: null, sessionId: "original-session-b", activeConversationDraftId: "original-draft-a" }));
      expect(workspaceRequestOwner()).toBeUndefined();
      act(() => useAppStore.setState({ activeConversationDraftId: "original-draft-b" }));
      expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ activeConversationDraftId: "original-draft-b" }));
      act(() => useAppStore.setState({ isConnected: false }));
      expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ activeConversationDraftId: null }));
      act(() => useAppStore.setState({ isConnected: true }));
      act(() => useAppStore.setState({ conversationId: "native-next" }));
      expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "original-session-b" }));
      view.unmount();
      expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ activeConversationId: null, activeConversationDraftId: null, sessionId: null }));
    } finally {
      view.unmount();
      bindWorkspaceOwnerRuntime(() => undefined);
    }
  });

  it("publishes the real image-preview owner, forwards zoom commands, and clears routing on shell unmount", () => {
    const setState = vi.fn(async () => {}), zoom = vi.fn();
    window.__MINICODE_RUNTIME__ = { desktop: { menu: { setState },
      windowControls: { getState: async () => ({ isFocused: false }), onStateChanged: () => () => {} },
      onDeepLink: () => () => {}, hideNotifications: vi.fn(async () => 0),
    } } as never;
    const view = render(<Harness />);
    const releaseHandler = registerImagePreviewZoomHandler(zoom);
    let releaseContext = () => {};
    try {
      expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ imagePreviewOpen: false }));
      act(() => { releaseContext = retainImagePreviewContext(); });
      expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ imagePreviewOpen: true }));
      for (const command of [{ type: "step-zoom", delta: 1 }, { type: "step-zoom", delta: -1 }, { type: "reset-zoom" }] as const) {
        fireEvent(window, new CustomEvent("image-preview-zoom", { detail: command }));
        expect(zoom).toHaveBeenLastCalledWith(command);
      }
      act(() => releaseContext());
      expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ imagePreviewOpen: false }));
      act(() => { releaseContext = retainImagePreviewContext(); });
      expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ imagePreviewOpen: true }));
      view.unmount();
      expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ imagePreviewOpen: false }));
      zoom.mockClear();
      setState.mockClear();
      fireEvent(window, new CustomEvent("image-preview-zoom", { detail: { type: "reset-zoom" } }));
      expect(zoom).not.toHaveBeenCalled();
      act(() => releaseContext());
      expect(setState).not.toHaveBeenCalled();
    } finally {
      releaseContext();
      releaseHandler();
      view.unmount();
    }
  });

  it("sends explicit default-equivalent bindings and provenance-only changes to the native menu", () => {
    const setState = vi.fn(async () => {});
    window.__MINICODE_RUNTIME__ = { desktop: { menu: { setState },
      windowControls: { getState: async () => ({ isFocused: false }), onStateChanged: () => () => {} },
      onDeepLink: () => () => {}, hideNotifications: vi.fn(async () => 0),
    } } as never;
    render(<Harness />);
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ shortcutOverrides: [] }));
    act(() => useAppStore.getState().setShortcutBinding("terminal", DEFAULT_SHORTCUT_BINDINGS.terminal[0]));
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ shortcutOverrides: ["terminal"],
      acceleratorBindings: expect.objectContaining({ terminal: ["Ctrl+`"] }) }));
    const resolved = useAppStore.getState().shortcutBindings;
    act(() => useAppStore.setState({ shortcutKeymap: [] }));
    expect(useAppStore.getState().shortcutBindings).toBe(resolved);
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ shortcutOverrides: [] }));
    act(() => useAppStore.setState({ shortcutKeymap: [{ command: "terminal", key: DEFAULT_SHORTCUT_BINDINGS.terminal[0] }] }));
    expect(useAppStore.getState().shortcutBindings).toBe(resolved);
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ shortcutOverrides: ["terminal"] }));
  });

  it.each(["", "C:/Code + 未信任"])("opens a Code window once after connecting and recovering its own drafts (%s)", async target => {
    const before = useAppStore.getState();
    let session = "new-session";
    bindWorkspaceOwnerRuntime(() => ({ session_id: session, conversation_id: "", workspace_root: "" }));
    vi.mocked(activateEmptyWorkspace).mockReset().mockImplementation(current => {
      if (!current()) return null;
      useAppStore.setState({ activeConversationDraftId: "window-draft", appMode: "code", workingDirectory: "" });
      return "window-draft";
    });
    vi.mocked(activateWorkspaceFolder).mockClear();
    window.__MINICODE_RUNTIME__ = { windowOwnerId: "secondary-1", initialNavigation: { conversationId: null, codeWorkspace: target } };
    useAppStore.setState({ activeConversationDraftId: null, conversationId: null, composerDraftsReady: false, isConnected: false });
    const view = render(<Harness />);
    try {
      act(() => useAppStore.setState({ isConnected: true }));
      expect(activateEmptyWorkspace).not.toHaveBeenCalled();
      act(() => useAppStore.setState({ composerDraftsReady: true }));
      await waitFor(() => expect(activateEmptyWorkspace).toHaveBeenCalledOnce());
      expect(activateWorkspaceFolder).toHaveBeenCalledTimes(target ? 1 : 0);
      expect(useAppStore.getState()).toMatchObject({ appMode: "code", workingDirectory: "", draft: before.draft });
      if (target) {
        const [root, mode, , retried, current, source] = vi.mocked(activateWorkspaceFolder).mock.calls[0];
        expect([root, mode, retried]).toEqual([target, "code", false]);
        expect(source).toEqual({ initialDraft: { session_id: session, draft_id: "window-draft" } });
        expect(current?.()).toBe(true);
        act(() => useAppStore.setState({ activeConversationDraftId: "other" }));
        expect(current?.()).toBe(false);
        act(() => useAppStore.setState({ activeConversationDraftId: "window-draft" }));
        session = "different-session";
        expect(current?.()).toBe(false);
      }
      act(() => useAppStore.setState({ isConnected: false }));
      act(() => useAppStore.setState({ isConnected: true }));
      expect(activateEmptyWorkspace).toHaveBeenCalledOnce();
      expect(activateWorkspaceFolder).toHaveBeenCalledTimes(target ? 1 : 0);
    } finally {
      view.unmount();
      bindWorkspaceOwnerRuntime(() => undefined);
      useAppStore.setState(before);
    }
  });

  it("binds only an empty Popout's initial project without borrowing another window's conversation or draft", () => {
    useAppStore.setState({ isConnected: false, conversationId: null, workingDirectory: "", draft: "", workspaceComposerDrafts: {} });
    window.__MINICODE_RUNTIME__ = { windowOwnerId: "popout", initialNavigation: { conversationId: null, popout: true, workspaceRoot: "C:/PopoutProject", restoreLastConversation: true } };
    render(<Harness />);
    act(() => useAppStore.setState({ isConnected: true }));
    expect(useAppStore.getState()).toMatchObject({ conversationId: null, workingDirectory: "C:/PopoutProject", draft: "" });
    act(() => useAppStore.setState({ isConnected: false, conversationId: "restored-popout", workingDirectory: "C:/RestoredProject", draft: "Kept Popout draft" }));
    act(() => useAppStore.setState({ isConnected: true }));
    expect(useAppStore.getState()).toMatchObject({ conversationId: "restored-popout", workingDirectory: "C:/RestoredProject", draft: "Kept Popout draft" });
  });

  it("opens a settings scope once after its target window owns a connected editor context and retains its draft", async () => {
    const create = vi.fn(async () => false), switchChat = vi.fn(async () => {});
    useAppStore.setState({ createConversation: create, requestConversationSwitch: switchChat, conversationId: null,
      workingDirectory: "", isConnected: false, draft: "Target window authored draft" });
    window.__MINICODE_RUNTIME__ = { windowOwnerId: "target-window", initialNavigation: { conversationId: null, settingsTarget: { scopeId: "user" } },
      remoteHost: { id: "ssh-target", displayName: "Target host", kind: "ssh", platform: "linux", home: "/home/target", generation: "target-generation" } };
    const before = useAppStore.getState();
    render(<Harness />);
    expect(settingsMocks.openTarget).not.toHaveBeenCalled();
    act(() => useAppStore.setState({ isConnected: true }));
    expect(settingsMocks.openTarget).not.toHaveBeenCalled();
    act(() => useAppStore.setState({ workingDirectory: "/home/target/own-editor" }));
    await waitFor(() => expect(settingsMocks.openTarget).toHaveBeenCalledExactlyOnceWith({
      kind: "config", hostId: "ssh-target", workspaceRoot: null, scopeId: "user",
    }));
    act(() => useAppStore.setState({ isConnected: false, draft: "Later target draft" }));
    act(() => useAppStore.setState({ isConnected: true, workingDirectory: "/home/target/other" }));
    expect(settingsMocks.openTarget).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled(); expect(switchChat).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ conversationId: null, draft: "Later target draft", messages: before.messages,
      attachments: before.attachments, workspaceComposerDrafts: before.workspaceComposerDrafts });
  });

  it("reports the actual target-window settings open failure without replacing the draft or retrying on store updates", async () => {
    settingsMocks.openTarget.mockRejectedValue(new Error("Target config registration was rejected"));
    window.__MINICODE_RUNTIME__ = { initialNavigation: { conversationId: null, settingsTarget: { scopeId: "managed" } } };
    useAppStore.setState({ conversationId: null, workingDirectory: "C:/Target owner", isConnected: true });
    const before = useAppStore.getState();
    render(<Harness />);
    await waitFor(() => expect(settingsMocks.toast).toHaveBeenCalledWith("Target config registration was rejected", "error"));
    expect(settingsMocks.openTarget).toHaveBeenCalledExactlyOnceWith({ kind: "config", hostId: "local", workspaceRoot: null, scopeId: "managed" });
    act(() => useAppStore.setState({ draft: "Still authored" }));
    expect(settingsMocks.openTarget).toHaveBeenCalledOnce();
    expect(useAppStore.getState()).toMatchObject({ conversationId: null, draft: "Still authored", attachments: before.attachments });
  });

  it("removes native action listeners when the desktop harness unmounts", () => {
    const create = vi.fn(async () => false);
    useAppStore.setState({ createConversation: create });
    const { unmount } = render(<Harness />);
    unmount();
    fireEvent(window, new Event("new-conversation"));
    fireEvent(window, new Event("quick-chat"));
    fireEvent(window, new Event("toggle-context"));
    fireEvent(window, new Event("open-extensions-marketplace"));
    expect(create).not.toHaveBeenCalled();
    expect(useAppStore.getState().rightPanelOpen).toBe(false);
    expect(useAppStore.getState().skillsMarketplaceOpen).toBe(false);
  });

  it("routes acknowledged conversation deep links", async () => {
    const ackDeepLink = vi.fn(async () => true);
    let onDeepLink: ((payload: { id: string; target: { kind: "conversation"; conversationId: string } }) => void) | undefined;
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        menu: { setState: vi.fn(async () => {}) },
        windowControls: { getState: async () => ({ isMaximized: false, isFocused: false }), onStateChanged: () => () => {} },
        hideNotifications: vi.fn(async () => 0),
        onDeepLink: (callback) => { onDeepLink = callback as typeof onDeepLink; return () => {}; },
        ackDeepLink,
      } as never,
    };
    useAppStore.setState({
      conversations: [{ id: "conv-target", title: "Target", updatedAt: new Date().toISOString() }],
      requestConversationSwitch: vi.fn(async () => {}),
    });
    render(<Harness />);
    await onDeepLink?.({ id: "link-1", target: { kind: "conversation", conversationId: "conv-target" } });
    expect(useAppStore.getState().requestConversationSwitch).toHaveBeenCalledWith("conv-target");
    expect(ackDeepLink).toHaveBeenCalledWith("link-1");
  });

  it("restores saved browser workbench layout for persisted conversations on cold start and initial switch", async () => {
    const { writeBrowserWorkbench, readBrowserWorkbench } = await import("../stores/browser-workbench");
    writeBrowserWorkbench("persisted-cold", {
      activeId: "tab-1",
      tabs: [{ id: "tab-1", title: "Docs", url: "https://example.com/", draftUrl: "https://example.com/" }],
      layout: { rightPanelOpen: true, rightPanelExpanded: false, rightStackTab: "browser", rightStackTabLocked: false },
    });
    writeBrowserWorkbench("persisted-switch", {
      activeId: "tab-2",
      tabs: [{ id: "tab-2", title: "Preview", url: "https://preview.example/", draftUrl: "https://preview.example/" }],
      layout: { rightPanelOpen: true, rightPanelExpanded: true, rightStackTab: "browser", rightStackTabLocked: true },
    });
    useAppStore.setState({
      conversationId: "persisted-cold",
      conversations: [
        { id: "persisted-cold", title: "Cold", updatedAt: new Date().toISOString() },
        { id: "persisted-switch", title: "Switch", updatedAt: new Date().toISOString() },
      ],
      rightPanelOpen: false,
      rightPanelExpanded: false,
      rightStackTab: "tasks",
      rightStackTabLocked: false,
    });
    render(<Harness />);
    expect(useAppStore.getState()).toMatchObject({
      draft: "Current unsent 中文",
      rightPanelOpen: true,
      rightStackTab: "browser",
    });

    act(() => {
      useAppStore.getState().applyConversationSwitched({ conversationId: "persisted-switch" });
    });
    expect(useAppStore.getState()).toMatchObject({
      conversationId: "persisted-switch",
      rightPanelOpen: true,
      rightPanelExpanded: true,
      rightStackTab: "browser",
      rightStackTabLocked: true,
    });
    expect(readBrowserWorkbench("persisted-switch")?.layout).toMatchObject({
      rightPanelOpen: true,
      rightPanelExpanded: true,
      rightStackTab: "browser",
      rightStackTabLocked: true,
    });
  });

  it.each([false, true])("projects raw native background events without selecting a tab or moving focus with savedBlank=%s", async savedBlank => {
    if (savedBlank) writeBrowserWorkbench("native-current", {
      activeId: "authored-blank", tabs: [{ id: "authored-blank", title: "Authored blank", url: "", draftUrl: "Unsubmitted blank address" }],
      layout: { rightPanelOpen: false, rightPanelExpanded: false, rightStackTab: "tasks", rightStackTabLocked: true },
    });
    const view = render(<><Harness /><input aria-label="Authored focus" /></>);
    const focused = view.getByRole("textbox", { name: "Authored focus" });
    act(() => focused.focus());
    let resolve!: (target: EmbeddedBrowserState) => void;
    nativeBrowser.navigate.mockReturnValueOnce(new Promise<EmbeddedBrowserState>(done => { resolve = done; }));
    let target!: EmbeddedBrowserState;
    const phases: string[] = [];
    const unsubscribe = subscribeBrowserRequests(request => {
      if (request.kind === "background") { target = { ...request.target }; phases.push(request.phase); }
    });
    act(() => { expect(openWebInBrowser("https://background.example/", { conversationId: "native-current", disposition: "new-background-tab" })).toBe(true); });
    await waitFor(() => expect(nativeBrowser.navigate).toHaveBeenCalledExactlyOnceWith("native-current", target.id, "https://background.example/"));
    const early: EmbeddedBrowserState = { id: target.id, conversationId: "native-current", url: "https://background.example/",
      title: "Early native background", type: "loading", loading: true, canGoBack: false, canGoForward: false };
    expect(early).not.toHaveProperty("active");
    act(() => { for (const listener of [...nativeBrowser.listeners]) listener(early); });
    expect(readBrowserWorkbench("native-current")?.activeId).toBe(savedBlank ? "authored-blank" : "");
    expect(readBrowserWorkbench("native-current")?.tabs.find(tab => tab.id === target.id)?.title).toBe("Early native background");
    if (savedBlank) expect(readBrowserWorkbench("native-current")?.tabs[0]).toMatchObject({ id: "authored-blank", url: "", draftUrl: "Unsubmitted blank address" });
    await act(async () => { resolve({ ...early, type: "updated", title: "Ready native background", loading: false }); });
    await waitFor(() => expect(phases).toEqual(["pending", "ready"]));
    expect(readBrowserWorkbench("native-current")?.activeId).toBe(savedBlank ? "authored-blank" : "");
    expect(readBrowserWorkbench("native-current")?.tabs).toHaveLength(savedBlank ? 2 : 1);
    expect(useAppStore.getState()).toMatchObject({ conversationId: "native-current", rightPanelOpen: false, rightStackTab: "tasks", draft: "Current unsent 中文" });
    if (savedBlank) expect(readBrowserWorkbench("native-current")?.layout).toMatchObject({ rightPanelOpen: false, rightStackTab: "tasks", rightStackTabLocked: true });
    expect(document.activeElement).toBe(focused);
    expect(settingsMocks.openTarget).not.toHaveBeenCalled();
    act(() => { for (const listener of [...nativeBrowser.listeners]) listener({ ...early, type: "closed", loading: false }); });
    expect(isBackgroundBrowserPage(target)).toBe(false);
    expect(readBrowserWorkbench("native-current")?.activeId).toBe(savedBlank ? "authored-blank" : "");
    expect(readBrowserWorkbench("native-current")?.tabs).toHaveLength(savedBlank ? 1 : 0);
    const replay: unknown[] = [];
    const stopReplay = subscribeBrowserRequests(request => replay.push(request));
    expect(replay).toEqual([]);
    stopReplay(); unsubscribe();
  });

  it("retires an in-flight background request on native Close and ignores its late navigation completion", async () => {
    const view = render(<><Harness /><input aria-label="Current chat focus" /></>);
    const focused = view.getByRole("textbox", { name: "Current chat focus" });
    act(() => focused.focus());
    let resolve!: (target: EmbeddedBrowserState) => void;
    nativeBrowser.navigate.mockReturnValueOnce(new Promise<EmbeddedBrowserState>(done => { resolve = done; }));
    let target!: EmbeddedBrowserState;
    const phases: string[] = [];
    const unsubscribe = subscribeBrowserRequests(request => {
      if (request.kind === "background") { target = { ...request.target }; phases.push(request.phase); }
    });
    act(() => { openWebInBrowser("https://closing-background.example/", { disposition: "new-background-tab" }); });
    await waitFor(() => expect(nativeBrowser.navigate).toHaveBeenCalledTimes(1));
    act(() => { for (const listener of [...nativeBrowser.listeners]) listener({ ...target, type: "closed" }); });
    expect(isBackgroundBrowserPage(target)).toBe(false);
    expect(readBrowserWorkbench("native-current")).toMatchObject({ activeId: "", tabs: [] });
    await act(async () => { resolve({ ...target, type: "updated", title: "Closed late response", loading: false }); });
    expect(phases).toEqual(["pending"]);
    expect(readBrowserWorkbench("native-current")).toMatchObject({ activeId: "", tabs: [] });
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: false, rightStackTab: "tasks", draft: "Current unsent 中文" });
    expect(document.activeElement).toBe(focused);
    const replay: unknown[] = [];
    const stopReplay = subscribeBrowserRequests(request => replay.push(request));
    expect(replay).toEqual([]);
    stopReplay(); unsubscribe();
  });

  it("routes desktop open-command-menu to clear-active-terminal only when a visible terminal is focused and CommandPalette uses Mod+K", () => {
    const clearSpy = vi.fn();
    window.addEventListener("clear-active-terminal", clearSpy);
    try {
      const view = render(
        <>
          <Harness />
          <div className="mc-terminal-panel" data-terminal-visible="true">
            <div className="xterm" tabIndex={0} data-testid="desktop-visible-term" />
          </div>
          <button type="button" data-testid="desktop-outside">Outside</button>
        </>,
      );

      const term = view.getByTestId("desktop-visible-term");
      act(() => term.focus());
      fireEvent(window, new Event("open-command-menu"));
      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);

      // When CommandPalette is rebound away from Mod+K, open-command-menu opens the command palette normally.
      act(() => useAppStore.getState().setShortcutBinding("commandPalette", "Mod+Shift+K"));
      fireEvent(window, new Event("open-command-menu"));
      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().commandPaletteOpen).toBe(true);

      // When focus leaves the terminal, default open-command-menu opens the command palette.
      act(() => {
        useAppStore.setState({ commandPaletteOpen: false, shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS } });
        view.getByTestId("desktop-outside").focus();
      });
      fireEvent(window, new Event("open-command-menu"));
      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().commandPaletteOpen).toBe(true);

      view.unmount();
    } finally {
      window.removeEventListener("clear-active-terminal", clearSpy);
    }
  });

  it("W10SELF-10: consumes settings subpath/params, plugins install, automations/:id, and review?pr deep links", async () => {
    const { getAutomationDeepLinkIntent, getAutomationsPageState } = await import("../lib/automations-navigation");
    const { consumePendingIntegrationSearch, consumePendingSettingsDeepLink } = await import("../lib/settings-navigation");
    const { consumePendingPullRequestSelection } = await import("../lib/changes-panel");

    let emitDeepLink: ((payload: { id: string; target: Record<string, unknown> }) => Promise<void> | void) | null = null;
    const ackDeepLink = vi.fn(async () => true);
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
        menu: { setState: vi.fn(async () => undefined) },
        windowControls: {
          onStateChanged: vi.fn(() => () => {}),
          getState: vi.fn(async () => ({ isMaximized: false, isFocused: true, isFullScreen: false, zoomFactor: 1 })),
        },
        onDeepLink: (cb: (payload: { id: string; target: Record<string, unknown> }) => void) => {
          emitDeepLink = cb;
          return () => { emitDeepLink = null; };
        },
        ackDeepLink,
        hideNotifications: vi.fn(async () => 0),
        openExternal: vi.fn(async () => true),
      } as unknown as NonNullable<Window["__MINICODE_RUNTIME__"]>["desktop"],
    };

    const pluginDeepLinkEvents: CustomEvent[] = [];
    const onPluginDeepLink = (event: Event) => pluginDeepLinkEvents.push(event as CustomEvent);
    window.addEventListener("plugins:deep-link", onPluginDeepLink);
    try {
      render(<Harness />);
      expect(emitDeepLink).toBeTruthy();

      await act(async () => {
        await emitDeepLink!({
          id: "dl-settings",
          target: { kind: "settings", section: "browser", subpath: "passwords", params: { search: "github" }, hash: "autofill" },
        });
      });
      expect(useAppStore.getState().settingsOpen).toBe(true);
      expect(useAppStore.getState().settingsTab).toBe("browser");
      expect(useAppStore.getState().browserSettingsSection).toBe("passwords");
      expect(consumePendingIntegrationSearch()).toBe("github");
      expect(ackDeepLink).toHaveBeenCalledWith("dl-settings");

      for (const [subpath, expected] of [
        ["contact-info", "contacts"], ["site-settings", "sites"], ["contacts", "contacts"], ["sites", "sites"],
        ["link-destinations", "link-destinations"], ["bookmarks", "bookmarks"], ["", "general"],
      ]) {
        const id = "dl-browser-" + subpath;
        await act(async () => {
          await emitDeepLink!({ id, target: { kind: "settings", section: "browser-use", subpath } });
        });
        expect(useAppStore.getState().browserSettingsSection).toBe(expected);
        expect(ackDeepLink).toHaveBeenCalledWith(id);
      }

      // F92: Codex 26.1218 section slugs resolve to their MiniCode Settings tabs.
      for (const [slug, expectedTab] of [
        ["hooks-settings", "hooks"], ["git-settings", "workspaceGit"], ["keyboard-shortcuts", "shortcuts"],
        ["plugins-settings", "plugins"], ["skills-settings", "skills"], ["mcp-settings", "connectors"],
        ["archived-chats", "archived"], ["general-settings", "general"], ["agent", "config"],
        ["accessibility", "appearance"], ["browser-use", "browser"],
      ] as const) {
        const id = "dl-codex-slug-" + slug;
        await act(async () => {
          await emitDeepLink!({ id, target: { kind: "settings", section: slug } });
        });
        expect(useAppStore.getState().settingsTab).toBe(expectedTab);
        expect(ackDeepLink).toHaveBeenCalledWith(id);
      }
      await act(async () => {
        await emitDeepLink!({ id: "dl-open-source-licenses", target: { kind: "settings", section: "open-source-licenses" } });
      });
      expect(useAppStore.getState().settingsTab).toBe("general");
      expect(consumePendingSettingsDeepLink()).toMatchObject({
        section: "general", subpath: "licenses", sectionPath: "open-source-licenses",
      });
      expect(ackDeepLink).toHaveBeenCalledWith("dl-open-source-licenses");

      await act(async () => {
        await emitDeepLink!({
          id: "dl-plugins",
          target: { kind: "plugins", action: "install", pluginId: "acme@official", marketplace: "official" },
        });
      });
      expect(useAppStore.getState().skillsMarketplaceOpen).toBe(true);
      expect(useAppStore.getState().skillsMarketplaceSelectedPluginId).toBe("acme@official");
      expect(useAppStore.getState().skillsMarketplaceSelectedCategoryId).toBe("official");
      expect(pluginDeepLinkEvents.at(-1)?.detail).toMatchObject({ action: "install", pluginId: "acme@official", marketplace: "official" });

      await act(async () => {
        await emitDeepLink!({
          id: "dl-automations",
          target: { kind: "automations", automationId: "auto-42", edit: true },
        });
      });
      expect(getAutomationsPageState().open).toBe(true);
      expect(getAutomationDeepLinkIntent()).toMatchObject({ automationId: "auto-42", edit: true });

      await act(async () => {
        await emitDeepLink!({
          id: "dl-review-pr",
          target: { kind: "review", pullRequest: "https://github.com/org/repo/pull/99" },
        });
      });
      expect(useAppStore.getState().pullRequestsOpen).toBe(true);
      expect(consumePendingPullRequestSelection()).toBe("https://github.com/org/repo/pull/99");
    } finally {
      window.removeEventListener("plugins:deep-link", onPluginDeepLink);
      useAppStore.setState({ pullRequestsOpen: false });
    }
  });

  it("W10SF2-01: routes initialNavigation.settingsTarget with kind='hook' to openManagedSettingsTarget(kind='hook') instead of config.toml", async () => {
    window.__MINICODE_RUNTIME__ = {
      remoteHost: { id: "ssh-prod", displayName: "Prod", kind: "ssh", platform: "linux", home: "/home/prod", generation: "1" },
      initialNavigation: {
        conversationId: null,
        settingsTarget: { kind: "hook", hookKey: "pre-tool-use", workspaceRoot: "/remote/repo" },
      },
    };
    useAppStore.setState({ isConnected: true, workingDirectory: "/remote/repo" });
    render(<Harness />);
    await waitFor(() => expect(settingsMocks.openTarget).toHaveBeenCalledWith({
      kind: "hook",
      hookKey: "pre-tool-use",
      hostId: "ssh-prod",
      workspaceRoot: "/remote/repo",
    }));
  });

  it("W10SF2-04 / FE-012: routes local review?path&line&side deep link into working review without mapping side=left to staged", async () => {
    const { consumePendingReviewDeepLink } = await import("../lib/changes-panel");
    let emitDeepLink: ((payload: { id: string; target: Record<string, unknown> }) => Promise<void> | void) | null = null;
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
        menu: { setState: vi.fn(async () => undefined) },
        windowControls: {
          onStateChanged: vi.fn(() => () => {}),
          getState: vi.fn(async () => ({ isMaximized: false, isFocused: true, isFullScreen: false, zoomFactor: 1 })),
        },
        onDeepLink: (cb: (payload: { id: string; target: Record<string, unknown> }) => void) => {
          emitDeepLink = cb;
          return () => { emitDeepLink = null; };
        },
        ackDeepLink: vi.fn(async () => true),
        hideNotifications: vi.fn(async () => 0),
        openExternal: vi.fn(async () => true),
      } as unknown as NonNullable<Window["__MINICODE_RUNTIME__"]>["desktop"],
    };
    useAppStore.setState({ conversationId: "conv-rev", workingDirectory: "/repo" });
    render(<Harness />);
    await act(async () => {
      await emitDeepLink!({
        id: "dl-review-side",
        target: { kind: "review", path: "src/app.ts", line: 42, side: "left" },
      });
    });
    expect(useAppStore.getState().gitReviewRequest).toMatchObject({
      path: "src/app.ts",
      section: "working",
      workspaceRoot: "/repo",
      conversationId: "conv-rev",
    });
    expect(useAppStore.getState().gitReviewRequest?.source).toBeUndefined();
    expect(consumePendingReviewDeepLink()).toMatchObject({ path: "src/app.ts", line: 42, side: "left" });
  });

  it("AUDIT261205-FE-012: resolves PR review deep link comparison identity, renamed left-side target, cancellation, and failure without touching local staged diff", async () => {
    const { consumePendingReviewDeepLink } = await import("../lib/changes-panel");
    let emitDeepLink: ((payload: { id: string; target: Record<string, unknown> }) => Promise<void> | void) | null = null;
    window.__MINICODE_RUNTIME__ = {
      remoteHost: { id: "ssh-review", displayName: "Review Host", kind: "ssh", platform: "linux", home: "/home/dev", generation: "1" },
      desktop: {
        platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
        menu: { setState: vi.fn(async () => undefined) },
        windowControls: {
          onStateChanged: vi.fn(() => () => {}),
          getState: vi.fn(async () => ({ isMaximized: false, isFocused: true, isFullScreen: false, zoomFactor: 1 })),
        },
        onDeepLink: (cb: (payload: { id: string; target: Record<string, unknown> }) => void) => {
          emitDeepLink = cb;
          return () => { emitDeepLink = null; };
        },
        ackDeepLink: vi.fn(async () => true),
        hideNotifications: vi.fn(async () => 0),
        openExternal: vi.fn(async () => true),
      } as unknown as NonNullable<Window["__MINICODE_RUNTIME__"]>["desktop"],
    };

    settingsMocks.toast.mockReset();
    settingsMocks.fetchPrDetail.mockReset();
    useAppStore.setState({
      conversationId: "conv-pr-dl",
      workingDirectory: "/repo",
      diffReview: null,
      gitReviewRequest: null,
      pullRequestsOpen: false,
      rightPanelOpen: false,
      rightStackTab: "tasks",
    });

    render(<Harness />);

    // 1. Slow first PR request is superseded and aborted by a second PR review deep link.
    let resolveFirst: ((value: unknown) => void) | null = null;
    const seenSignals: AbortSignal[] = [];
    settingsMocks.fetchPrDetail.mockImplementationOnce((_cwd: string, _num: number, signal: AbortSignal) => {
      seenSignals.push(signal);
      return new Promise((resolve) => { resolveFirst = resolve; });
    });
    settingsMocks.fetchPrDetail.mockImplementationOnce(async (_cwd: string, num: number, signal: AbortSignal) => {
      seenSignals.push(signal);
      return {
        provider: "github",
        host: "github.com",
        owner: "org",
        repo: "repo",
        number: num,
        title: "Rename helper",
        state: "OPEN",
        url: `https://github.com/org/repo/pull/${num}`,
        baseRefName: "main",
        headRefName: "feat/rename",
        headRefOid: "head-sha-99",
        diffRefs: { baseSha: "base-sha-99", headSha: "head-sha-99" },
        files: [
          {
            path: "src/new-name.ts",
            previousPath: "src/old-name.ts",
            additions: 1,
            deletions: 1,
            patch: "diff --git a/src/old-name.ts b/src/new-name.ts\nrename from src/old-name.ts\nrename to src/new-name.ts\n@@ -41,2 +41,2 @@\n const keep = 1;\n-const legacy = 42;\n+const modern = 42;\n",
          },
        ],
      };
    });

    let firstPromise: Promise<void> | void;
    await act(async () => {
      firstPromise = emitDeepLink!({
        id: "dl-pr-1",
        target: {
          kind: "review",
          pullRequest: "https://github.com/org/repo/pull/10",
          path: "src/stale.ts",
          line: 5,
          side: "right",
        },
      });
      await emitDeepLink!({
        id: "dl-pr-2",
        target: {
          kind: "review",
          pullRequest: "https://github.com/org/repo/pull/99",
          path: "src/old-name.ts",
          line: 42,
          side: "left",
          account: "octocat",
        },
      });
    });

    expect(seenSignals[0]?.aborted).toBe(true);
    expect(seenSignals[1]?.aborted).toBe(false);

    // Late resolution of first superseded request must NOT overwrite second PR state.
    await act(async () => {
      resolveFirst?.({
        number: 10,
        title: "Stale PR",
        state: "OPEN",
        url: "https://github.com/org/repo/pull/10",
        baseRefName: "main",
        headRefName: "stale",
        files: [{ path: "src/stale.ts", patch: "@@ -1 +1 @@\n+stale\n" }],
      });
      await firstPromise;
    });

    const state = useAppStore.getState();
    expect(state.pullRequestsOpen).toBe(false);
    expect(state.gitReviewRequest).toBeNull();
    expect(state.rightStackTab).toBe("diff");
    expect(state.rightPanelOpen).toBe(true);
    expect(state.diffReview).toMatchObject({
      mode: "view",
      status: "viewing",
      selectedPath: "src/new-name.ts",
    });
    expect(state.diffReview?.requestId).toContain("pr-review:");
    expect(state.diffReview?.requestId).toContain("ssh-review");
    expect(state.diffReview?.requestId).toContain("octocat");
    expect(state.diffReview?.requestId).toContain("base-sha-99");
    expect(state.diffReview?.requestId).toContain("head-sha-99");
    expect(consumePendingReviewDeepLink()).toMatchObject({
      pullRequest: "https://github.com/org/repo/pull/99",
      path: "src/new-name.ts",
      targetPath: "src/old-name.ts",
      line: 42,
      side: "left",
      hostId: "ssh-review",
      account: "octocat",
      baseRevision: "base-sha-99",
      headRevision: "head-sha-99",
      comparisonId: state.diffReview?.requestId,
    });

    // 2. Failed PR detail fetch displays error toast and does NOT open local staged/unstaged review.
    settingsMocks.fetchPrDetail.mockRejectedValueOnce(new Error("PR unavailable"));
    await act(async () => {
      await emitDeepLink!({
        id: "dl-pr-fail",
        target: {
          kind: "review",
          pullRequest: "https://github.com/org/repo/pull/404",
          path: "src/missing.ts",
          line: 10,
          side: "left",
        },
      });
    });
    expect(settingsMocks.toast).toHaveBeenCalledWith(expect.stringContaining("PR unavailable"), "error", 5000);
    expect(useAppStore.getState().gitReviewRequest).toBeNull();
  });

  it("A11Y-01: reports terminalFocused, textInputFocused, and editableFocused to desktop menu.setState on focus changes", async () => {
    const setMenuState = vi.fn(async () => undefined);
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
        menu: { setState: setMenuState },
        windowControls: {
          onStateChanged: vi.fn(() => () => {}),
          getState: vi.fn(async () => ({ isMaximized: false, isFocused: true, isFullScreen: false, zoomFactor: 1 })),
        },
        onDeepLink: vi.fn(() => () => {}),
        ackDeepLink: vi.fn(async () => true),
        hideNotifications: vi.fn(async () => 0),
        openExternal: vi.fn(async () => true),
      } as unknown as NonNullable<Window["__MINICODE_RUNTIME__"]>["desktop"],
    };
    const view = render(
      <>
        <Harness />
        <textarea data-testid="composer-text" />
        <div className="mc-terminal-panel" data-terminal-visible="true">
          <div className="xterm" tabIndex={0} data-testid="term-focus" />
        </div>
        <button type="button" data-testid="neutral-btn">Neutral</button>
      </>,
    );

    act(() => view.getByTestId("composer-text").focus());
    expect(setMenuState).toHaveBeenLastCalledWith(expect.objectContaining({
      terminalFocused: false,
      textInputFocused: true,
      editableFocused: true,
    }));

    act(() => view.getByTestId("term-focus").focus());
    expect(setMenuState).toHaveBeenLastCalledWith(expect.objectContaining({
      terminalFocused: true,
      textInputFocused: false,
      editableFocused: false,
    }));

    act(() => view.getByTestId("neutral-btn").focus());
    expect(setMenuState).toHaveBeenLastCalledWith(expect.objectContaining({
      terminalFocused: false,
      textInputFocused: false,
      editableFocused: false,
    }));
    view.unmount();
  });

  it("W11DESK-06: consumes wake_thread, apply_config, connector_oauth_callback, mcp_app, extended settings, and conversation browserTabId/threadAccess deep links", async () => {
    const {
      consumePendingConnectorOAuthCallback,
      consumePendingMcpAppDeepLink,
      consumePendingSettingsDeepLink,
      consumePendingThreadAccessDeepLink,
    } = await import("../lib/settings-navigation");
    const wsOutbox = await import("../protocol/ws-outbox");
    const sentCommands: Array<{ type: string }> = [];
    wsOutbox.registerWebSocketSender((cmd) => {
      sentCommands.push(cmd);
      return true;
    });
    let emitDeepLink: ((payload: { id: string; target: Record<string, unknown> }) => Promise<void> | void) | null = null;
    const ackDeepLink = vi.fn(async () => true);
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
        menu: { setState: vi.fn(async () => undefined) },
        windowControls: {
          onStateChanged: vi.fn(() => () => {}),
          getState: vi.fn(async () => ({ isMaximized: false, isFocused: true, isFullScreen: false, zoomFactor: 1 })),
        },
        onDeepLink: (cb: (payload: { id: string; target: Record<string, unknown> }) => void) => {
          emitDeepLink = cb;
          return () => { emitDeepLink = null; };
        },
        ackDeepLink,
        hideNotifications: vi.fn(async () => 0),
        openExternal: vi.fn(async () => true),
      } as unknown as NonNullable<Window["__MINICODE_RUNTIME__"]>["desktop"],
    };

    const composerFocusSpy = vi.fn();
    const applyConfigEvents: Event[] = [];
    const accessEvents: CustomEvent[] = [];
    const feedbackEvents: CustomEvent[] = [];
    const onApply = (e: Event) => applyConfigEvents.push(e);
    const onAccess = (e: Event) => accessEvents.push(e as CustomEvent);
    const onFeedback = (e: Event) => feedbackEvents.push(e as CustomEvent);
    window.addEventListener("composer:focus", composerFocusSpy);
    window.addEventListener("settings:apply-config", onApply);
    window.addEventListener("conversation:deep-link-access", onAccess);
    window.addEventListener("send-feedback", onFeedback);
    const switchChat = vi.fn(async (targetId: string) => {
      useAppStore.setState({ pendingConversationSwitchId: targetId });
    });
    useAppStore.setState({
      conversationId: "native-current",
      pendingConversationSwitchId: null,
      requestConversationSwitch: switchChat,
    });
    try {
      render(<Harness />);

      // 1. wake_thread waits for conversation switch to settle before sending real sync/status & focusing composer
      await act(async () => {
        await emitDeepLink!({ id: "dl-wake", target: { kind: "wake_thread", conversationId: "thread-wake-1" } });
      });
      expect(switchChat).toHaveBeenCalledWith("thread-wake-1");
      expect(sentCommands.some((cmd) => cmd.type === "session.sync")).toBe(false);
      expect(composerFocusSpy).not.toHaveBeenCalled();
      act(() => {
        useAppStore.setState({ conversationId: "thread-wake-1", pendingConversationSwitchId: null });
      });
      expect(sentCommands.map((cmd) => cmd.type)).toEqual(expect.arrayContaining(["session.sync", "session.status.inspect"]));
      expect(composerFocusSpy).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(ackDeepLink).toHaveBeenCalledWith("dl-wake"));

      // 2. apply_config dispatches real backend catalog/session refresh commands + settings:apply-config
      sentCommands.length = 0;
      await act(async () => {
        await emitDeepLink!({ id: "dl-apply-config", target: { kind: "apply_config" } });
      });
      expect(sentCommands.map((cmd) => cmd.type)).toEqual(expect.arrayContaining([
        "session.sync",
        "runtime.capabilities.inspect",
        "mcp.list",
        "skills.list",
        "commands.list",
        "env.list",
      ]));
      expect(applyConfigEvents.length).toBe(1);
      expect(ackDeepLink).toHaveBeenCalledWith("dl-apply-config");

      // 3. connector_oauth_callback publishes intent + refreshes mcp.list + opens connectors tab
      await act(async () => {
        await emitDeepLink!({
          id: "dl-oauth",
          target: { kind: "connector_oauth_callback", connectorId: "github", code: "abc", state: "xyz" },
        });
      });
      expect(consumePendingConnectorOAuthCallback()).toMatchObject({ connectorId: "github", code: "abc", state: "xyz" });
      expect(useAppStore.getState().settingsTab).toBe("connectors");

      // 4. mcp_app publishes intent with string params
      await act(async () => {
        await emitDeepLink!({
          id: "dl-mcp-app",
          target: { kind: "mcp_app", server: "sheets", toolName: "open_sheet", view: "table", params: "range=A1:B2" },
        });
      });
      expect(consumePendingMcpAppDeepLink()).toMatchObject({ server: "sheets", toolName: "open_sheet", view: "table", params: "range=A1:B2" });

      // 5. local-environments & personal-vault map to "advanced" (<SourceEnvironmentsTab />), NOT "worktrees"
      await act(async () => {
        await emitDeepLink!({
          id: "dl-vault",
          target: { kind: "settings", section: "local-environments", params: { view: "personal-vault", name: "prod" } },
        });
      });
      expect(useAppStore.getState().settingsTab).toBe("advanced");
      expect(consumePendingSettingsDeepLink()).toMatchObject({ section: "advanced", params: { view: "personal-vault", name: "prod" } });

      // 6. settings/feedback dispatches send-feedback
      await act(async () => {
        await emitDeepLink!({
          id: "dl-feedback",
          target: { kind: "settings", section: "feedback", params: { source: "menu" } },
        });
      });
      expect(feedbackEvents.length).toBe(1);

      // 7. Cross-conversation browserUrl + threadAccess wait until target conversation switch settles
      const browserRequests: Array<Record<string, unknown>> = [];
      const unsubBrowser = subscribeBrowserRequests((req) => browserRequests.push(req as unknown as Record<string, unknown>));
      try {
        await act(async () => {
          await emitDeepLink!({
            id: "dl-conv-cross",
            target: {
              kind: "conversation",
              conversationId: "thread-cross-2",
              browserUrl: "https://example.com/docs",
              threadAccess: "read_only",
            },
          });
        });
        expect(switchChat).toHaveBeenCalledWith("thread-cross-2");
        expect(browserRequests).toHaveLength(0);
        expect(accessEvents).toHaveLength(0);
        act(() => {
          useAppStore.setState({ conversationId: "thread-cross-2", pendingConversationSwitchId: null });
        });
        expect(browserRequests.at(-1)).toMatchObject({
          kind: "open",
          conversationId: "thread-cross-2",
          url: "https://example.com/docs",
        });
        expect(accessEvents.at(-1)?.detail).toEqual({ conversationId: "thread-cross-2", threadAccess: "read_only" });
        expect(consumePendingThreadAccessDeepLink("thread-cross-2")).toEqual({
          conversationId: "thread-cross-2",
          threadAccess: "read_only",
        });
      } finally {
        unsubBrowser();
      }
    } finally {
      wsOutbox.registerWebSocketSender(null);
      window.removeEventListener("composer:focus", composerFocusSpy);
      window.removeEventListener("settings:apply-config", onApply);
      window.removeEventListener("conversation:deep-link-access", onAccess);
      window.removeEventListener("send-feedback", onFeedback);
    }
  });

  it("W11DESK-08 & W11DESK-09: consumes embeddedBrowser.onAttachImage into Composer uploads and help.onTraceStateChanged notifications", async () => {
    const uploadsMod = await import("../composer/uploads");
    const uploadSpy = vi.spyOn(uploadsMod, "uploadComposerFiles").mockImplementation(() => {});
    let emitAttachImage: ((payload: Record<string, unknown>) => void) | null = null;
    let emitTraceState: ((state: Record<string, unknown>) => void) | null = null;
    const focusSpy = vi.fn();
    const traceEvents: CustomEvent[] = [];
    const onTraceEvent = (event: Event) => traceEvents.push(event as CustomEvent);
    window.addEventListener("composer:focus", focusSpy);
    window.addEventListener("desktop:trace-state", onTraceEvent);
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
        menu: { setState: vi.fn(async () => undefined) },
        windowControls: {
          onStateChanged: vi.fn(() => () => {}),
          getState: vi.fn(async () => ({ isMaximized: false, isFocused: true, isFullScreen: false, zoomFactor: 1 })),
        },
        onDeepLink: vi.fn(() => () => {}),
        ackDeepLink: vi.fn(async () => true),
        hideNotifications: vi.fn(async () => 0),
        openExternal: vi.fn(async () => true),
        embeddedBrowser: {
          onAttachImage: (cb: (payload: Record<string, unknown>) => void) => {
            emitAttachImage = cb;
            return () => { emitAttachImage = null; };
          },
        },
        help: {
          onTraceStateChanged: (cb: (state: Record<string, unknown>) => void) => {
            emitTraceState = cb;
            return () => { emitTraceState = null; };
          },
        },
      } as unknown as NonNullable<Window["__MINICODE_RUNTIME__"]>["desktop"],
    };
    try {
      const view = render(<Harness />);
      expect(emitAttachImage).toBeTypeOf("function");
      expect(emitTraceState).toBeTypeOf("function");

      act(() => {
        emitAttachImage!({
          url: "https://example.com/chart.png",
          alt: "Revenue chart",
          mimeType: "image/png",
          dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        });
      });
      expect(uploadSpy).toHaveBeenCalledTimes(1);
      const uploadedFiles = uploadSpy.mock.calls[0][0] as File[];
      expect(uploadedFiles).toHaveLength(1);
      expect(uploadedFiles[0].name).toBe("Revenue chart.png");
      expect(uploadedFiles[0].type).toBe("image/png");
      expect(focusSpy).toHaveBeenCalledTimes(1);

      act(() => {
        emitTraceState!({ state: "recording", startup: true });
      });
      expect(traceEvents.at(-1)?.detail).toEqual({ state: "recording", startup: true });
      expect(settingsMocks.toast).toHaveBeenCalledWith(expect.stringContaining("Trace"), "info", 5000);
      view.unmount();
    } finally {
      uploadSpy.mockRestore();
      window.removeEventListener("composer:focus", focusSpy);
      window.removeEventListener("desktop:trace-state", onTraceEvent);
    }
  });

  it("W11DESK-15: consumes regionScreenshot.onSelectionShortcut for both current chat and new chat draft creation + Composer image upload", async () => {
    const uploadsMod = await import("../composer/uploads");
    const uploadSpy = vi.spyOn(uploadsMod, "uploadComposerFiles").mockImplementation(() => {});
    const startDraftSpy = vi.spyOn(useAppStore.getState(), "startConversationDraft");
    let emitSelection: ((payload: Record<string, unknown>) => void) | null = null;
    const focusSpy = vi.fn();
    window.addEventListener("composer:focus", focusSpy);
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
        menu: { setState: vi.fn(async () => undefined) },
        windowControls: {
          onStateChanged: vi.fn(() => () => {}),
          getState: vi.fn(async () => ({ isMaximized: false, isFocused: true, isFullScreen: false, zoomFactor: 1 })),
        },
        onDeepLink: vi.fn(() => () => {}),
        ackDeepLink: vi.fn(async () => true),
        hideNotifications: vi.fn(async () => 0),
        openExternal: vi.fn(async () => true),
        regionScreenshot: {
          getHotkeys: vi.fn(async () => ({ hotkeys: {}, status: {}, defaults: {}, platform: "darwin" })),
          setHotkeys: vi.fn(async () => ({ hotkeys: {}, status: {}, defaults: {}, platform: "darwin" })),
          triggerSelection: vi.fn(async () => ({ ok: true })),
          onSelectionShortcut: (cb: (payload: Record<string, unknown>) => void) => {
            emitSelection = cb;
            return () => { emitSelection = null; };
          },
        },
      } as unknown as NonNullable<Window["__MINICODE_RUNTIME__"]>["desktop"],
    };
    try {
      const view = render(<Harness />);
      expect(emitSelection).toBeTypeOf("function");

      act(() => {
        emitSelection!({
          destination: "current",
          imageDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          mimeType: "image/png",
          width: 320,
          height: 200,
        });
      });
      expect(startDraftSpy).not.toHaveBeenCalled();
      expect(uploadSpy).toHaveBeenCalledTimes(1);
      expect((uploadSpy.mock.calls[0][0] as File[])[0].type).toBe("image/png");
      expect(focusSpy).toHaveBeenCalledTimes(1);

      act(() => {
        emitSelection!({
          destination: "new",
          imageDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          mimeType: "image/png",
          width: 640,
          height: 480,
        });
      });
      expect(startDraftSpy).toHaveBeenCalledTimes(1);
      expect(uploadSpy).toHaveBeenCalledTimes(2);
      expect(focusSpy).toHaveBeenCalledTimes(2);
      view.unmount();
    } finally {
      uploadSpy.mockRestore();
      startDraftSpy.mockRestore();
      window.removeEventListener("composer:focus", focusSpy);
    }
  });

  it("W10FW4-07 & W8DT1-10: consumes cold-start pending region screenshot with dedupe, isolates onAttachImage by conversationId, and toggles power.setDisplaySleepBlock", async () => {
    const uploadsMod = await import("../composer/uploads");
    const uploadSpy = vi.spyOn(uploadsMod, "uploadComposerFiles").mockImplementation(() => {});
    const setDisplaySleepBlock = vi.fn(async () => null);
    let emitSelection: ((payload: Record<string, unknown>) => void) | null = null;
    let emitAttachImage: ((payload: Record<string, unknown>) => void) | null = null;
    const focusSpy = vi.fn();
    window.addEventListener("composer:focus", focusSpy);

    const pendingShot = {
      id: "cold-shot-1",
      destination: "current",
      imageDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      mimeType: "image/png",
      width: 200,
      height: 100,
    };
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
        menu: { setState: vi.fn(async () => undefined) },
        windowControls: {
          onStateChanged: vi.fn(() => () => {}),
          getState: vi.fn(async () => ({ isMaximized: false, isFocused: true, isFullScreen: false, zoomFactor: 1 })),
        },
        onDeepLink: vi.fn(() => () => {}),
        ackDeepLink: vi.fn(async () => true),
        hideNotifications: vi.fn(async () => 0),
        openExternal: vi.fn(async () => true),
        power: { setDisplaySleepBlock },
        embeddedBrowser: {
          onAttachImage: (cb: (payload: Record<string, unknown>) => void) => {
            emitAttachImage = cb;
            return () => { emitAttachImage = null; };
          },
        },
        regionScreenshot: {
          getHotkeys: vi.fn(async () => ({ hotkeys: {}, status: {}, defaults: {}, platform: "darwin" })),
          setHotkeys: vi.fn(async () => ({ hotkeys: {}, status: {}, defaults: {}, platform: "darwin" })),
          triggerSelection: vi.fn(async () => ({ ok: true })),
          consumePendingSelection: vi.fn(async () => pendingShot),
          onSelectionShortcut: (cb: (payload: Record<string, unknown>) => void) => {
            emitSelection = cb;
            return () => { emitSelection = null; };
          },
          onHotkeysChanged: vi.fn(() => () => {}),
        },
      } as unknown as NonNullable<Window["__MINICODE_RUNTIME__"]>["desktop"],
    };

    useAppStore.setState({
      conversationId: "conv-active",
      workingDirectory: "/repo-active",
      conversations: [
        { id: "conv-active", title: "Active", workspaceRoot: "/repo-active", updatedAt: "2026-12-04" },
        { id: "conv-other", title: "Other", workspaceRoot: "/repo-other", updatedAt: "2026-12-04" },
      ],
      isStreaming: false,
    });

    try {
      const view = render(<Harness />);
      // Cold-start pending screenshot is consumed automatically
      await waitFor(() => expect(uploadSpy).toHaveBeenCalledTimes(1));
      // Replaying the same selection id over onSelectionShortcut is deduplicated
      act(() => emitSelection!(pendingShot));
      expect(uploadSpy).toHaveBeenCalledTimes(1);

      // onAttachImage for a different conversationId binds explicit owner and does NOT steal focus
      focusSpy.mockClear();
      act(() => {
        emitAttachImage!({
          conversationId: "conv-other",
          url: "https://example.com/pic.png",
          fileName: "isolated.png",
          mimeType: "image/png",
          dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        });
      });
      expect(uploadSpy).toHaveBeenCalledTimes(2);
      expect(uploadSpy).toHaveBeenLastCalledWith(
        expect.any(Array),
        undefined,
        { conversationId: "conv-other", draftId: null, workspaceRoot: "/repo-other" },
      );
      expect(focusSpy).not.toHaveBeenCalled();

      // W8DT1-10: streaming toggles power.setDisplaySleepBlock(true -> false) and releases on unmount
      expect(setDisplaySleepBlock).not.toHaveBeenCalled();
      act(() => useAppStore.setState({ isStreaming: true }));
      expect(setDisplaySleepBlock).toHaveBeenCalledTimes(1);
      expect(setDisplaySleepBlock).toHaveBeenLastCalledWith(true);
      act(() => useAppStore.setState({ isStreaming: false }));
      expect(setDisplaySleepBlock).toHaveBeenCalledTimes(2);
      expect(setDisplaySleepBlock).toHaveBeenLastCalledWith(false);
      act(() => useAppStore.setState({ isStreaming: true }));
      expect(setDisplaySleepBlock).toHaveBeenLastCalledWith(true);
      view.unmount();
      expect(setDisplaySleepBlock).toHaveBeenLastCalledWith(false);
    } finally {
      useAppStore.setState({ isStreaming: false });
      uploadSpy.mockRestore();
      window.removeEventListener("composer:focus", focusSpy);
    }
  });

  it("AUDIT261204-W9FDR-05: consumes target.viewId on browser deep link and forwards targetId + claimTransferredView without losing view identity", async () => {
    let emitDeepLink: ((payload: { id: string; target: Record<string, unknown> }) => Promise<void> | void) | null = null;
    const ackDeepLink = vi.fn(async () => true);
    const claimTransferredView = vi.fn(async () => ({ id: "view-handoff-7" }));
    const navigate = vi.fn(async ({ id, conversationId, url }) => ({ id, conversationId, url }));
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
        menu: { setState: vi.fn(async () => undefined) },
        windowControls: {
          onStateChanged: vi.fn(() => () => {}),
          getState: vi.fn(async () => ({ isMaximized: false, isFocused: true, isFullScreen: false, zoomFactor: 1 })),
        },
        embeddedBrowser: { claimTransferredView, navigate },
        onDeepLink: (cb: (payload: { id: string; target: Record<string, unknown> }) => void) => {
          emitDeepLink = cb;
          return () => { emitDeepLink = null; };
        },
        ackDeepLink,
        hideNotifications: vi.fn(async () => 0),
        openExternal: vi.fn(async () => true),
      } as unknown as NonNullable<Window["__MINICODE_RUNTIME__"]>["desktop"],
    };
    useAppStore.setState({ conversationId: "conv-detached", workingDirectory: "/repo", settingsOpen: true });
    const browserRequests: Array<Record<string, unknown>> = [];
    const unsubBrowser = subscribeBrowserRequests((req) => browserRequests.push(req as unknown as Record<string, unknown>));
    try {
      render(<Harness />);
      await act(async () => {
        await emitDeepLink!({
          id: "dl-browser-handoff",
          target: { kind: "browser", url: "https://example.com/dashboard", viewId: "view-handoff-7", transferToken: "tok-1" },
        });
      });
      expect(useAppStore.getState().settingsOpen).toBe(false);
      expect(claimTransferredView).toHaveBeenCalledWith({
        id: "view-handoff-7",
        url: "https://example.com/dashboard",
        conversationId: "conv-detached",
        transferToken: "tok-1",
      });
      expect(browserRequests.at(-1)).toMatchObject({
        kind: "open",
        url: "https://example.com/dashboard",
        conversationId: "conv-detached",
        targetId: "view-handoff-7",
      });
      expect(ackDeepLink).toHaveBeenCalledWith("dl-browser-handoff");

      // Closing the last tab hides the panel. Only the exact page claimed
      // from an explicit native move may override an existing panel lock.
      act(() => useAppStore.setState({ rightPanelOpen: false, rightStackTab: "tasks", rightStackTabLocked: true }));
      const target = { kind: "browser", url: "https://example.com/dashboard", viewId: "view-handoff-7",
        transferToken: "tok-2", conversationId: "conv-detached" };
      const before = browserRequests.length;
      navigate.mockResolvedValueOnce({ id: "wrong-tab", conversationId: target.conversationId, url: target.url });
      await act(async () => { await emitDeepLink!({ id: "declined", target }); });
      expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: false, rightStackTab: "tasks", rightStackTabLocked: true });
      expect(browserRequests.length).toBe(before);
      await act(async () => { await emitDeepLink!({ id: "restored", target: { ...target, transferToken: "tok-3" } }); });
      expect(navigate).toHaveBeenLastCalledWith({
        id: target.viewId, url: target.url, conversationId: target.conversationId, transferToken: "tok-3",
      });
      expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: true, rightStackTab: "browser", rightStackTabLocked: true });
      expect(browserRequests.at(-1)).toMatchObject({ kind: "present", target: { id: target.viewId, url: target.url } });
      expect(ackDeepLink).toHaveBeenCalledWith("restored");
    } finally {
      unsubBrowser();
    }
  });

  it("W10UX-11 & W9FDR-16 (W10FW9B-01): notification conversation deep-link dismisses modals, focuses target prompt card, and drives frontend unread dot state", async () => {
    const {
      hasDotUnreadForConversation,
      resetDotUnreadForTests,
    } = await import("../chat/completion-notifications");
    const { openAutomations, useAutomationsPageState } = await import("../lib/automations-navigation");
    resetDotUnreadForTests();
    let emitDeepLink: ((payload: { id: string; target: Record<string, unknown> }) => void) | null = null;
    let emitDot: ((payload: Record<string, unknown>) => void) | null = null;
    const setMenuState = vi.fn(async () => undefined);
    const ackDeepLink = vi.fn(async () => true);
    const switchChat = vi.fn();
    const originalSwitch = useAppStore.getState().requestConversationSwitch;
    useAppStore.setState({
      conversationId: "conv-current",
      pendingConversationSwitchId: null,
      settingsOpen: true,
      modelsOpen: true,
      projectsOpen: true,
      requestConversationSwitch: switchChat,
    });
    openAutomations();
    expect(useAutomationsPageState.toString()).toBeTruthy();

    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
        menu: { setState: setMenuState },
        onDotNotification: (cb: (payload: Record<string, unknown>) => void) => {
          emitDot = cb;
          return () => { emitDot = null; };
        },
        windowControls: {
          onStateChanged: vi.fn(() => () => {}),
          getState: vi.fn(async () => ({ isMaximized: false, isFocused: true, isFullScreen: false, zoomFactor: 1 })),
        },
        onDeepLink: (cb: (payload: { id: string; target: Record<string, unknown> }) => void) => {
          emitDeepLink = cb;
          return () => { emitDeepLink = null; };
        },
        ackDeepLink,
        hideNotifications: vi.fn(async () => 0),
        openExternal: vi.fn(async () => true),
      } as unknown as NonNullable<Window["__MINICODE_RUNTIME__"]>["desktop"],
    };

    const focusEvents: CustomEvent[] = [];
    const dotEvents: CustomEvent[] = [];
    const onPromptFocus = (event: Event) => focusEvents.push(event as CustomEvent);
    const onDot = (event: Event) => dotEvents.push(event as CustomEvent);
    window.addEventListener("inline-prompt:focus", onPromptFocus);
    window.addEventListener("desktop:dot-notification", onDot);
    try {
      const view = render(<Harness />);
      expect(setMenuState).toHaveBeenCalledWith(expect.objectContaining({ activeConversationId: "conv-current" }));
      await act(async () => { await Promise.resolve(); });
      // onDotNotification delivered -> marks background conversation unread dot; cleared -> removes unread dot
      act(() => emitDot?.({ status: "delivered", dotId: "dot-1", conversationId: "conv-target" }));
      expect(dotEvents.at(-1)?.detail).toEqual({ status: "delivered", dotId: "dot-1", conversationId: "conv-target" });
      expect(hasDotUnreadForConversation("conv-target")).toBe(true);
      act(() => emitDot?.({ status: "cleared", dotId: "dot-1", conversationId: "conv-target" }));
      expect(hasDotUnreadForConversation("conv-target")).toBe(false);

      // preload forwards the main process event unchanged. A scoped clear
      // must keep another active dot, even on the same conversation.
      for (const [dotId, conversationId, unreadDotCount] of [
        ["dot-a", "conv-target", 1], ["dot-b", "conv-target", 2], ["dot-c", "conv-other", 3],
      ] as const) {
        act(() => emitDot?.({ type: "delivered", dotId, conversationId, unreadDotCount }));
      }
      expect(hasDotUnreadForConversation("conv-target")).toBe(true);
      expect(hasDotUnreadForConversation("conv-other")).toBe(true);
      act(() => emitDot?.({ type: "cleared", dotId: "dot-a", conversationId: "conv-target", unreadDotCount: 2 }));
      expect(hasDotUnreadForConversation("conv-target")).toBe(true);
      act(() => emitDot?.({ type: "cleared", dotId: "dot-b", conversationId: null, unreadDotCount: 1 }));
      expect(hasDotUnreadForConversation("conv-target")).toBe(false);
      expect(hasDotUnreadForConversation("conv-other")).toBe(true);
      act(() => emitDot?.({ type: "cleared", conversationId: null, unreadDotCount: 0 }));
      expect(hasDotUnreadForConversation("conv-other")).toBe(false);

      // Re-deliver dot, then verify notification deep-link dismisses modals, switches chat, clears dot, and focuses card
      act(() => emitDot?.({ status: "delivered", dotId: "dot-2", conversationId: "conv-target" }));
      expect(hasDotUnreadForConversation("conv-target")).toBe(true);
      await act(async () => {
        await emitDeepLink!({
          id: "dl-notify-approval",
          target: { kind: "conversation", conversationId: "conv-target", requestId: "req-approval-9", turnId: "turn-9", focusPrompt: true },
        });
      });
      expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, modelsOpen: false, projectsOpen: false });
      expect(switchChat).toHaveBeenCalledWith("conv-target");
      act(() => {
        useAppStore.setState({ conversationId: "conv-target", pendingConversationSwitchId: null });
      });
      expect(hasDotUnreadForConversation("conv-target")).toBe(false);
      expect(focusEvents.at(-1)?.detail).toEqual({
        conversationId: "conv-target",
        requestId: "req-approval-9",
        turnId: "turn-9",
      });
      expect(ackDeepLink).toHaveBeenCalledWith("dl-notify-approval");
      view.unmount();
    } finally {
      resetDotUnreadForTests();
      useAppStore.setState({ requestConversationSwitch: originalSwitch });
      window.removeEventListener("inline-prompt:focus", onPromptFocus);
      window.removeEventListener("desktop:dot-notification", onDot);
    }
  });

  it("W10FW9A-02: handles send-feedback exclusively via FeedbackDiagnosticsModal with mapped category (no duplicate legacy prompt)", async () => {
    const { closeFeedbackDiagnosticsModal, getFeedbackDiagnosticsState } = await import("../lib/feedback-diagnostics-navigation");
    closeFeedbackDiagnosticsModal();
    const view = render(<Harness />);
    try {
      act(() => {
        window.dispatchEvent(new CustomEvent("send-feedback", { detail: { params: { category: "performance", summary: "slow scroll" } } }));
      });
      // Legacy "performance" maps onto Codex's high-ram-usage feedback option.
      expect(getFeedbackDiagnosticsState()).toMatchObject({
        open: true,
        initialCategory: "high-ram-usage",
        initialSummary: "slow scroll",
      });
    } finally {
      closeFeedbackDiagnosticsModal();
      view.unmount();
    }
  });

  it("AUDIT261204-W10CHK-08: syncs showBottomPanel=false to store, disables native toggle menu, blocks toggle-bottom-panel event, and routes toggle-terminal to right sidebar", async () => {
    let emitPrefs: ((prefs: { showBottomPanel?: boolean }) => void) | null = null;
    const setMenuState = vi.fn(async () => undefined);
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
        menu: { setState: setMenuState },
        preferences: {
          get: vi.fn(async () => ({ showBottomPanel: true })),
          onChanged: (cb: (prefs: { showBottomPanel?: boolean }) => void) => {
            emitPrefs = cb;
            return () => { emitPrefs = null; };
          },
        },
        windowControls: {
          onStateChanged: vi.fn(() => () => {}),
          getState: vi.fn(async () => ({ isMaximized: false, isFocused: true, isFullScreen: false, zoomFactor: 1 })),
        },
        onDeepLink: vi.fn(() => () => {}),
        ackDeepLink: vi.fn(async () => true),
        hideNotifications: vi.fn(async () => 0),
        openExternal: vi.fn(async () => true),
      } as unknown as NonNullable<Window["__MINICODE_RUNTIME__"]>["desktop"],
    };

    useAppStore.setState({
      appMode: "code",
      showBottomPanel: true,
      defaultTerminalLocation: "bottom",
      dockCollapsed: false,
      activeBottomTab: "terminal",
      rightPanelOpen: false,
      rightStackTab: "tasks",
      settingsOpen: false,
      modelsOpen: false,
    });

    const view = render(<Harness />);
    try {
      await act(async () => { await Promise.resolve(); });
      act(() => emitPrefs?.({ showBottomPanel: false }));
      expect(useAppStore.getState()).toMatchObject({
        showBottomPanel: false,
        dockCollapsed: true,
      });
      expect(setMenuState).toHaveBeenLastCalledWith(expect.objectContaining({
        bottomPanelToggleEnabled: false,
      }));

      // Dispatching toggle-bottom-panel while disabled must keep dockCollapsed=true.
      act(() => { window.dispatchEvent(new Event("toggle-bottom-panel")); });
      expect(useAppStore.getState().dockCollapsed).toBe(true);

      // Dispatching toggle-terminal while disabled must open right sidebar terminal instead of bottom dock.
      act(() => { window.dispatchEvent(new Event("toggle-terminal")); });
      expect(useAppStore.getState()).toMatchObject({
        dockCollapsed: true,
        rightPanelOpen: true,
        rightStackTab: "terminal",
      });
    } finally {
      useAppStore.getState().setShowBottomPanel(true);
      view.unmount();
    }
  });
});
