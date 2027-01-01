/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import { CommandPalette } from "./CommandPalette";
import { resolveShortcutKeymap } from "../lib/shortcut-keymap";
import { emptyAppearanceThemes } from "../lib/appearance-themes";
import { useAppStore } from "../stores";
import type { SlashCommand } from "../stores/types";
import { sendChatMessage } from "../chat/send-chat-message";
import { sendClientCommand } from "../protocol/ws-outbox";
import { showConfirm } from "./DialogService";
import { __resetOpenWebInBrowserForTests, subscribeBrowserRequests } from "../chat/open-web-in-browser";

const { bodySearchRequest } = vi.hoisted(() => ({ bodySearchRequest: vi.fn() }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "palette-search-owner" }) }));
vi.mock("../protocol/conversation-search", async importOriginal => ({
  ...await importOriginal<typeof import("../protocol/conversation-search")>(), searchConversations: bodySearchRequest,
}));

vi.mock("../protocol/ws-outbox", () => ({
  sendClientCommand: vi.fn(() => true),
}));

vi.mock("../chat/send-chat-message", () => ({
  sendChatMessage: vi.fn(),
}));

vi.mock("./DialogService", () => ({
  showConfirm: vi.fn(async () => true),
}));

describe("CommandPalette pending user action guard", () => {
  it.each([["previousThread", "previous-thread"], ["nextThread", "next-thread"]])("dismisses the palette before activating %s", (keyword, eventName) => {
    const observe = vi.fn(() => [useAppStore.getState().commandPaletteOpen, Boolean(screen.queryByRole("combobox"))]);
    window.addEventListener(eventName, observe);
    try {
      render(<CommandPalette />);
      const search = screen.getByRole("combobox");
      fireEvent.change(search, { target: { value: keyword } });
      fireEvent.click(screen.getByRole("option", { name: /侧边?栏项目/ }));
      expect(observe).toHaveBeenCalledTimes(1);
      expect(observe).toHaveReturnedWith([false, false]);
    } finally {
      window.removeEventListener(eventName, observe);
    }
  });

  it.each([
    { appMode: "cowork" as const, projectId: "named-project", workspaceRoot: "/work/project" },
    { appMode: "code" as const, projectId: undefined, workspaceRoot: "" },
  ])("routes normal new-chat to the actual owner in $appMode", ({ appMode, projectId, workspaceRoot }) => {
    const original = useAppStore.getState().startConversationDraft;
    const start = vi.fn(() => "new-draft");
    useAppStore.setState({ appMode, runtimeSession: null, activeConversationDraftId: null,
      conversationId: "palette-owner", workingDirectory: "/work/editor",
      conversations: [{ id: "palette-owner", title: "Current chat", updatedAt: "2026-11-15", projectId, executionCwd: "/work/execution" }],
      recentWorkspaces: [{ path: "named-project", name: "Project", projectType: "node", lastOpened: 1, sourceFolders: ["/work/project"] }],
      startConversationDraft: start });
    try {
      render(<CommandPalette />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "新建会话" } });
      fireEvent.click(screen.getByRole("option", { name: /新建会话/ }));
      expect(start).toHaveBeenCalledExactlyOnceWith({ appMode: "cowork", bindWorkspace: Boolean(workspaceRoot), workspaceRoot });
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    } finally {
      useAppStore.setState({ startConversationDraft: original });
    }
  });

  it("reopens the sidebar at this window's expanded width through the shared toggle", () => {
    useAppStore.setState({ commandPaletteOpen: true, leftSidebarWidth: 0, leftSidebarExpandedWidth: 373.75 });
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "切换左侧栏" } });
    fireEvent.click(screen.getByRole("option", { name: /切换左侧栏/ }));
    expect(useAppStore.getState().leftSidebarWidth).toBe(373.75);
  });
  it.each([
    ["搜索项目内容", "search"],
    ["查看代码问题", "problems"],
    ["管理预览服务", "preview"],
  ] as const)("opens %s through its concrete workspace entry", (label, target) => {
    useAppStore.setState({ conversationId: "conv-entry", workingDirectory: "C:/Workspace", runtimeSession: null,
      runtimeCapabilities: null, workspaceSearchOpen: false, dockCollapsed: true, rightPanelOpen: false,
      previewServiceManagerRequest: null, appMode: "code" });
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: label } });
    fireEvent.click(screen.getByRole("option", { name: new RegExp(label) }));
    const state = useAppStore.getState();
    expect(state.commandPaletteOpen).toBe(false);
    if (target === "search") {
      expect(state.workspaceSearchOpen).toBe(true);
      expect(state.appMode).toBe("code");
    } else if (target === "problems") {
      expect(state.activeBottomTab).toBe("problems");
      expect(state.dockCollapsed).toBe(false);
    } else {
      expect(state.rightStackTab).toBe("browser");
      expect(state.rightPanelOpen).toBe(true);
      expect(state.previewServiceManagerRequest).toMatchObject({ conversationId: "conv-entry", workspaceRoot: "C:/Workspace" });
    }
  });
  it("finds the end of a long conversation goal using a trimmed query", () => {
    useAppStore.setState({ commandPaletteOpen: true, runtimeSession: null, runtimeCapabilities: null,
      conversationId: "active", conversations: [{ id: "goal-result", title: "Review the project", updatedAt: "2026-11-15", goal: { text: `${"Earlier details ".repeat(8)}needle-at-the-end`, status: "active" } }],
      pendingApproval: null, pendingDiffReview: null, pendingAskUser: null, slashCommands: [] });
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "  needle-at-the-end  " } });
    expect(screen.getByRole("option", { name: /Review the project/ })).toBeTruthy();
    expect(screen.getByText(/needle-at-the-end/)).toBeTruthy();
  });
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    bodySearchRequest.mockResolvedValue({ data: [], next_cursor: null });
    __resetOpenWebInBrowserForTests();
    useAppStore.setState({
      commandPaletteOpen: true,
      primaryNumberShortcutTarget: "tabs", shortcutKeymap: [], shortcutBindings: resolveShortcutKeymap([]),
      appMode: "cowork",
      defaultTerminalLocation: "bottom",
      conversations: [],
      pendingApproval: null,
      pendingDiffReview: null,
      pendingAskUser: null,
      runtimeSession: {
        pending_approval_count: 1,
        pending_approvals: [{ request_id: "ask-1", type: "ask_user" }],
      },
      slashCommands: [],
      runtimeCapabilities: null,
    });
  });

  afterEach(() => {
    cleanup();
    localStorage.removeItem("minicode.commandPalette.recentSearches");
  });

  it("excludes temporary titles and stale body hits without hiding another host's chat", async () => {
    useAppStore.setState({ conversationId: "active-owner", runtimeSession: null, isConnected: true,
      conversations: [{ id: "private", title: "Temporary needle", ephemeral: true, updatedAt: "2026-10-23" }] });
    bodySearchRequest.mockResolvedValueOnce({ data: [
      { conversation: { id: "private", title: "Stale local" }, message_id: "msg", snippet: "local needle" },
      { conversation: { id: "private", title: "Shared remote" }, host_id: "ssh-lab", message_id: "msg", snippet: "remote needle" },
      { conversation: { id: "hidden", title: "Other temporary", ephemeral: true }, message_id: "msg", snippet: "needle" },
    ], next_cursor: null });
    render(<CommandPalette />);
    expect(screen.queryByText("Temporary needle")).toBeNull();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "needle" } });
    expect(await screen.findByRole("option", { name: /Shared remote/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /Temporary needle|Stale local|local needle|Other temporary/ })).toBeNull();
  });

  it("merges body-only results with immediate metadata matches and reveals the producing message without overwriting drafts", async () => {
    bodySearchRequest.mockResolvedValueOnce({ data: [{ conversation: { id: "body-owner", title: "Stored conversation", updated_at: "2026-10-23", archived: false },
      message_id: "old-body-message", snippet: "an earlier needle in the conversation" }], next_cursor: null });
    useAppStore.setState({ conversationId: "active-owner", runtimeSession: null, isConnected: true,
      draft: "unsent composer draft", conversations: [{ id: "metadata-owner", title: "needle title", updatedAt: "2026-10-22" }],
      editorTabs: [{ id: "editor-unchanged", path: "C:/unchanged.ts", content: "unsaved editor text", original: "saved text", loading: false, language: "typescript" }],
      activeTabPath: "C:/unchanged.ts" });
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "needle" } });
    expect(screen.getByRole("option", { name: /needle title/ })).toBeTruthy();
    const result = await screen.findByRole("option", { name: /Stored conversation.*earlier needle/ });
    expect(bodySearchRequest).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "palette-search-owner", query: "needle", archived: false, limit: 50 }));
    fireEvent.click(result);
    expect(useAppStore.getState()).toMatchObject({ conversationId: "active-owner", pendingConversationSwitchId: "body-owner",
      draft: "unsent composer draft", messageRevealTarget: { conversationId: "body-owner", messageId: "old-body-message" } });
    expect(useAppStore.getState().editorTabs[0].content).toBe("unsaved editor text");
  });

  it("finds the current chat title and selects it without switching or changing the draft", () => {
    useAppStore.setState({ conversationId: "active-owner", pendingConversationSwitchId: null, activeConversationDraftId: null,
      conversationDrafts: {}, runtimeSession: null, isConnected: true, draft: "current chat unsent draft",
      conversations: [{ id: "active-owner", title: "Current title needle", updatedAt: "2026-11-15" }] });
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "  title needle  " } });
    fireEvent.click(screen.getByRole("option", { name: /Current title needle/ }));
    expect(useAppStore.getState()).toMatchObject({ commandPaletteOpen: false, conversationId: "active-owner",
      pendingConversationSwitchId: null, draft: "current chat unsent draft" });
    expect(vi.mocked(sendClientCommand).mock.calls.some(([command]) => command.type === "conversation.switch")).toBe(false);
  });

  it("reveals a current chat body match in the same owner while retaining unsaved content", async () => {
    bodySearchRequest.mockResolvedValueOnce({ data: [{ conversation: { id: "active-owner", title: "Current chat", updated_at: "2026-11-15", archived: false },
      message_id: "active-source-message", snippet: "an earlier active body needle" }], next_cursor: null });
    const source = { id: "active-source-message", role: "user" as const, content: "an earlier active body needle", timestamp: 1, artifacts: [] };
    useAppStore.setState({ conversationId: "active-owner", pendingConversationSwitchId: null, activeConversationDraftId: null,
      runtimeSession: null, isConnected: true, messages: [source], messageRevealTarget: null, draft: "current chat unsent draft",
      conversations: [{ id: "active-owner", title: "Current chat", updatedAt: "2026-11-15" }],
      editorTabs: [{ id: "editor-current", path: "C:/unsaved.ts", content: "unsaved current editor", original: "saved editor", loading: false, language: "typescript" }],
      activeTabPath: "C:/unsaved.ts" });
    render(<CommandPalette />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "active body needle" } });
    const result = await screen.findByRole("option", { name: /Current chat.*active body needle/ });
    expect(bodySearchRequest).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "palette-search-owner", query: "active body needle", archived: false, limit: 50 }));
    fireEvent.click(result);
    expect(useAppStore.getState()).toMatchObject({ commandPaletteOpen: false, conversationId: "active-owner", pendingConversationSwitchId: null,
      draft: "current chat unsent draft", messageRevealTarget: { conversationId: "active-owner", messageId: source.id } });
    expect(useAppStore.getState().messages).toEqual([source]);
    expect(useAppStore.getState().editorTabs[0].content).toBe("unsaved current editor");
    expect(vi.mocked(sendClientCommand).mock.calls.some(([command]) => command.type === "conversation.switch")).toBe(false);
  });

  it("keeps the current chat out of the blank recent shortcuts before taking nine results", async () => {
    useAppStore.setState({ conversationId: "active-owner", runtimeSession: null,
      conversations: [{ id: "active-owner", title: "Current chat", updatedAt: "2026-11-15" },
        ...Array.from({ length: 10 }, (_, index) => ({ id: `recent-${index}`, title: `Recent chat ${index}`, updatedAt: "2026-11-14" }))] });
    render(<CommandPalette />);
    const hint1 = "Alt\\+1";
    const hint9 = "Alt\\+9";
    expect(screen.queryByRole("option", { name: /Current chat/ })).toBeNull();
    expect(screen.getByRole("option", { name: new RegExp(`Recent chat 0.*${hint1}`) })).toBeTruthy();
    expect(screen.getByRole("option", { name: new RegExp(`Recent chat 8.*${hint9}`) })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /Recent chat 9/ })).toBeNull();
  });

  it("closes on Escape and leaves the restored pending user action to the composer", () => {
    render(<CommandPalette />);

    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });

    expect(screen.queryByRole("combobox")).toBeNull();
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    expect(useAppStore.getState().runtimeSession?.pending_approvals).toEqual([{ request_id: "ask-1", type: "ask_user" }]);
  });

  it("allows closing when only another conversation is waiting for user action", () => {
    useAppStore.setState({
      conversationId: "conv-active",
      runtimeSession: {
        active_conversation_id: "conv-active",
        pending_approval_count: 1,
        pending_approvals: [{
          request_id: "ask-other",
          type: "ask_user",
          conversation_id: "conv-other",
        }],
      },
    });
    render(<CommandPalette />);

    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });

    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
  });

  it("allows closing when only another conversation has a local pending prompt", () => {
    useAppStore.setState({
      conversationId: "conv-active",
      pendingAskUser: {
        requestId: "ask-other",
        conversationId: "conv-other",
        question: "Continue other conversation?",
      },
      runtimeSession: null,
    });

    render(<CommandPalette />);

    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });

    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
  });

  it("runs backend slash catalog commands from the palette", async () => {
    useAppStore.setState({
      runtimeSession: null,
      slashCommands: [
        {
          name: "status",
          command: "status",
          label: "/status",
          description: "Show runtime status",
          type: "local",
        },
      ],
    });

    render(<CommandPalette />);

    fireEvent.click(screen.getByText("运行 /status"));

    await waitFor(() => expect(sendChatMessage).toHaveBeenCalledWith({
      displayContent: "/status",
      backendContent: "/status",
      skipLocalAppend: true,
    }));
  });

  it("refreshes command metadata when opened and searches slash descriptions", () => {
    useAppStore.setState({
      runtimeSession: null,
      slashCommands: [
        {
          name: "status",
          command: "status",
          label: "/status",
          description: "Show runtime metrics",
          type: "local",
        },
      ],
    });

    render(<CommandPalette />);

    expect(sendClientCommand).toHaveBeenCalledWith({ type: "commands.list" });

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "metrics" } });

    expect(screen.getByText("运行 /status")).toBeTruthy();
  });

  it.each([
    { appMode: "cowork", defaultTerminalLocation: "right" },
    { appMode: "code", defaultTerminalLocation: "bottom" },
  ] as const)("opens the preferred $defaultTerminalLocation Terminal in $appMode", ({ appMode, defaultTerminalLocation }) => {
    useAppStore.setState({
      runtimeSession: null,
      appMode,
      defaultTerminalLocation,
      dockCollapsed: true,
      activeBottomTab: "git",
      rightPanelOpen: false,
      rightStackTab: "tasks",
    });
    render(<CommandPalette />);

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "打开终端" } });
    fireEvent.click(screen.getByText("打开终端"));

    expect(useAppStore.getState()).toMatchObject(defaultTerminalLocation === "bottom" ? {
      appMode, activeBottomTab: "terminal", dockCollapsed: false, rightPanelOpen: false,
    } : { appMode, activeBottomTab: "git", dockCollapsed: true, rightStackTab: "terminal", rightPanelOpen: true });
  });

  it.each(["cowork", "code"] as const)("removes internal launchers and scopes editor commands in %s", (appMode) => {
    useAppStore.setState({ appMode, runtimeSession: null, runtimeCapabilities: null });
    render(<CommandPalette />);
    for (const label of ["打开检查器", "打开运行状态", "运行诊断"]) {
      expect(screen.queryByRole("option", { name: new RegExp(label) })).toBeNull();
    }
    expect(screen.getByRole("option", { name: /^智能体编辑器/ })).toBeTruthy();
    for (const label of ["打开编辑器", "搜索项目内容", "查看代码问题", "管理预览服务", "打开预览",
      "检测开发服务器", "打开当前应用预览", "聚焦编辑器", "最大化当前面板", "关闭当前面板", "重置工作区布局", "打开 Git",
      "新建隔离会话", "打开子智能体"]) {
      expect(Boolean(screen.queryByRole("option", { name: new RegExp(`^${label}`) }))).toBe(appMode === "code");
    }
    expect(screen.getAllByRole("option", { name: /^主题/ })).toHaveLength(1);
    expect(screen.queryByRole("option", { name: /^切换主题/ })).toBeNull();
    for (const label of ["打开差异面板", "打开上下文", "打开浏览器", "打开终端", "快速打开文件"]) {
      expect(screen.getByRole("option", { name: new RegExp(`^${label}`) })).toBeTruthy();
    }
  });

  it.each(["cowork", "code"] as const)("opens the native theme page and returns with Escape without altering appearance in %s", (appMode) => {
    useAppStore.setState({ appMode, themeMode: "system", resolvedTheme: "dark", appearanceThemes: emptyAppearanceThemes(), draft: "Keep draft" });
    render(<CommandPalette />);
    fireEvent.click(screen.getByRole("option", { name: /^主题/ }));
    expect(useAppStore.getState()).toMatchObject({ commandPaletteOpen: true, themeMode: "system", draft: "Keep draft" });
    expect(screen.getByPlaceholderText("搜索主题…")).toBeTruthy();
    expect(screen.getByRole("option", { name: "切换为浅色主题" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /^新建会话/ })).toBeNull();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "Nord" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.getByRole("option", { name: /Nord/ })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    expect(screen.getByRole("option", { name: /^主题/ })).toBeTruthy();
    expect(useAppStore.getState()).toMatchObject({ commandPaletteOpen: true, themeMode: "system", draft: "Keep draft" });
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
  });

  it("persists a color preset through the existing theme owner and switches only the requested appearance", async () => {
    const state = useAppStore.getState();
    state.setThemeMode("light");
    useAppStore.setState({ commandPaletteOpen: true, appMode: "cowork", draft: "Keep theme draft" });
    const previousDark = useAppStore.getState().appearanceThemes.dark;
    render(<CommandPalette />);
    fireEvent.click(screen.getByRole("option", { name: /^主题/ }));
    expect(screen.queryByRole("option", { name: /Nord/ })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: /Linear/ }));
    await waitFor(() => expect(useAppStore.getState().appearanceThemes.light?.codeThemeId).toBe("linear"));
    expect(useAppStore.getState()).toMatchObject({ themeMode: "light", commandPaletteOpen: false, draft: "Keep theme draft" });
    expect(useAppStore.getState().appearanceThemes.dark).toEqual(previousDark);
    act(() => useAppStore.setState({ commandPaletteOpen: true }));
    fireEvent.click(screen.getByRole("option", { name: /^主题/ }));
    fireEvent.click(screen.getByRole("option", { name: "切换为深色主题" }));
    expect(useAppStore.getState()).toMatchObject({ themeMode: "dark", commandPaletteOpen: false, draft: "Keep theme draft" });
  });

  it.each([
    ["cowork", "打开上下文", "tasks"], ["cowork", "打开差异面板", "diff"],
    ["code", "打开上下文", "tasks"], ["code", "打开差异面板", "diff"],
  ] as const)("routes %s / %s without changing the chat, draft, approval or main slots", (appMode, label, tab) => {
    const approval = { requestId: "approval-kept", conversationId: "conv-kept", toolName: "run_command", args: { command: "pwd" } };
    const attachment = { id: "file-kept", name: "notes.txt", type: "text/plain", size: 1, status: "ready" as const };
    const quote = { id: "quote-kept", role: "assistant" as const, content: "Keep quoted text" };
    const panelSlots = [{ id: "main-chat", kind: "chat" as const, label: "Chat", focused: true },
      { id: "main-editor", kind: "editor" as const, label: "Editor" }];
    useAppStore.setState({ appMode, conversationId: "conv-kept", runtimeSession: null, draft: "Keep unsent text",
      attachments: [attachment], quotedMessage: quote, pendingApproval: approval, panelSlots,
      rightPanelOpen: false, rightStackTab: "browser" });
    render(<CommandPalette />);
    fireEvent.click(screen.getByRole("option", { name: new RegExp(`^${label}`) }));
    expect(useAppStore.getState()).toMatchObject({ appMode, conversationId: "conv-kept", draft: "Keep unsent text",
      attachments: [attachment], quotedMessage: quote, pendingApproval: approval, panelSlots,
      rightPanelOpen: true, rightStackTab: tab, commandPaletteOpen: false });
  });

  it("opens a browser tab through the actual request producer without switching the layout", () => {
    useAppStore.setState({ appMode: "cowork", conversationId: "conv-browser", runtimeSession: null,
      rightPanelOpen: false, rightStackTab: "tasks", draft: "Keep browser draft" });
    const requests: unknown[] = [];
    const unsubscribe = subscribeBrowserRequests(request => requests.push(request));
    render(<CommandPalette />);
    fireEvent.click(screen.getByRole("option", { name: /^打开浏览器/ }));
    unsubscribe();
    expect(requests).toEqual([expect.objectContaining({ kind: "new", conversationId: "conv-browser", url: "" })]);
    expect(useAppStore.getState()).toMatchObject({ appMode: "cowork", draft: "Keep browser draft",
      rightPanelOpen: true, rightStackTab: "browser", commandPaletteOpen: false });
  });

  it("toggles conversational plan mode for /plan instead of sending a legacy permission command", async () => {
    useAppStore.setState({
      runtimeSession: null,
      permissionMode: "auto",
      agentMode: "build",
      conversationId: null,
      rightStackTab: "preview",
      rightPanelOpen: false,
      slashCommands: [
        {
          name: "plan",
          command: "plan",
          label: "/plan",
          description: "Switch to plan mode",
          type: "local",
        },
      ],
    });

    render(<CommandPalette />);

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "plan" } });
    // The matched substring is highlighted, so the label spans multiple elements.
    fireEvent.click(screen.getByRole("option", { name: /运行 \/plan/ }));

    await waitFor(() => expect(useAppStore.getState().agentMode).toBe("plan"));
    expect(sendChatMessage).not.toHaveBeenCalled();
    expect(useAppStore.getState().permissionMode).toBe("auto");
    expect(useAppStore.getState().rightStackTab).toBe("preview");
  });

  it("opens Quick Open from the palette without leaving stacked modals", () => {
    useAppStore.setState({
      runtimeSession: null,
      runtimeCapabilities: {
        feature_flags: {
          global_search: { enabled: true, source: "default" },
        },
      },
      commandPaletteOpen: true,
      quickOpenVisible: false,
      settingsOpen: false,
      shortcutsHelpOpen: false,
      skillsMarketplaceOpen: false,
      liveArtifactsOpen: false,
    });

    render(<CommandPalette />);

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "快速打开文件" } });
    fireEvent.click(screen.getByText("快速打开文件"));

    const state = useAppStore.getState();
    expect(state.quickOpenVisible).toBe(true);
    expect(state.commandPaletteOpen).toBe(false);
    expect(state.settingsOpen).toBe(false);
    expect(state.shortcutsHelpOpen).toBe(false);
    expect(state.skillsMarketplaceOpen).toBe(false);
    expect(state.liveArtifactsOpen).toBe(false);
  });

  it("hides feature-flagged palette actions when disabled", () => {
    useAppStore.setState({
      runtimeSession: null,
      runtimeCapabilities: {
        feature_flags: {
          global_search: { enabled: false, source: "settings" },
          agent_editor: { enabled: false, source: "settings" },
        },
      },
      commandPaletteOpen: true,
      slashCommands: [],
    });

    render(<CommandPalette />);

    expect(screen.queryByText("快速打开文件")).toBeNull();
    expect(screen.queryByText("智能体编辑器")).toBeNull();
  });

  it("treats Open settings as an open action instead of a toggle", () => {
    useAppStore.setState({
      runtimeSession: null,
      commandPaletteOpen: true,
      settingsOpen: true,
      shortcutsHelpOpen: false,
      skillsMarketplaceOpen: false,
      liveArtifactsOpen: false,
      slashCommands: [],
    });

    render(<CommandPalette />);

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "打开设置" } });
    fireEvent.click(screen.getByText("打开设置"));

    const state = useAppStore.getState();
    expect(state.settingsOpen).toBe(true);
    expect(state.commandPaletteOpen).toBe(false);
  });

  it("routes first-class slash actions through the backend", async () => {
    useAppStore.setState({
      runtimeSession: null,
      conversationId: "conv-1",
      skillsMarketplaceOpen: false,
    });

    render(<CommandPalette />);

    fireEvent.click(screen.getByText("清空会话"));
    await waitFor(() => expect(sendChatMessage).toHaveBeenCalledWith({
      displayContent: "/clear",
      backendContent: "/clear",
      skipLocalAppend: true,
    }));
    expect(showConfirm).not.toHaveBeenCalled();

    cleanup();
    useAppStore.setState({ commandPaletteOpen: true });
    render(<CommandPalette />);
    fireEvent.click(screen.getByText("压缩上下文"));
    await waitFor(() => expect(sendChatMessage).toHaveBeenCalledWith({
      displayContent: "/compact",
      backendContent: "/compact",
      skipLocalAppend: true,
    }));

    cleanup();
    useAppStore.setState({ commandPaletteOpen: true });
    render(<CommandPalette />);
    fireEvent.click(screen.getByText("技能市场"));
    await waitFor(() => expect(sendChatMessage).toHaveBeenCalledWith({
      displayContent: "/skills",
      backendContent: "/skills",
      skipLocalAppend: true,
    }));
  });

  it("groups localized navigation and workbench actions without duplicate terminal entries", () => {
    useAppStore.setState({ runtimeSession: null, slashCommands: [] });

    render(<CommandPalette />);

    expect(screen.getByPlaceholderText("搜索命令或会话…")).toBeTruthy();
    expect(Array.from(document.querySelectorAll("[data-palette-group]")).map((node) => node.textContent)).toEqual([
      "导航",
      "工作区",
      "命令",
    ]);
    expect(screen.getAllByText("打开终端")).toHaveLength(1);
  });

  it("keeps recent conversation shortcuts free of workspace labels", () => {
    useAppStore.setState({
      runtimeSession: null,
      primaryNumberShortcutTarget: "tabs",
      conversationId: "conv-active",
      conversations: [
        { id: "conv-active", title: "当前会话", updatedAt: "2026-08-07T00:00:00.000Z" },
        {
          id: "conv-recent",
          title: "最近会话",
          updatedAt: "2026-08-06T00:00:00.000Z",
          workspaceRoot: "C:\\Desktop\\冒险岛",
          gitBranch: "main",
        },
      ],
      slashCommands: [],
    });

    render(<CommandPalette />);

    const mac = /Mac/i.test(navigator.platform);
    const expectedHint = mac ? "⌃1" : "Alt+1";
    expect(screen.getByText(expectedHint)).toBeTruthy();
    expect(screen.queryByText(/冒险岛|Computer|main/)).toBeNull();
    expect(document.querySelector(".command-palette-hint, .mc-kbd")?.textContent).toBe(expectedHint);
  });

  it("uses the desktop quick actions above results and the scope rail below, releasing the modal before opening a folder", () => {
    const runtime = window.__MINICODE_RUNTIME__;
    const onFolder = vi.fn(() => [useAppStore.getState().commandPaletteOpen, !!screen.queryByRole("combobox")]);
    window.__MINICODE_RUNTIME__ = { ...runtime, desktop: {
      ...runtime?.desktop, platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
    } as never };
    window.addEventListener("open-import-modal", onFolder);
    try {
      useAppStore.setState({ commandPaletteInitialQuery: "", conversations: [
        { id: "recent-owner", title: "Recent project", updatedAt: "2026-08-06T00:00:00.000Z" },
      ], conversationId: null, draft: "Keep this draft" });
      render(<CommandPalette />);
      const input = screen.getByRole("combobox");
      const results = screen.getByRole("listbox");
      const scopes = screen.getByRole("tablist");
      const [create, folder, chat] = screen.getAllByRole("option");
      expect(input.getAttribute("placeholder")).toBe("搜索 MiniCode");
      expect(results.compareDocumentPosition(scopes) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.queryByText("切换作用域")).toBeNull();
      expect(create.textContent).toContain("新聊天");
      expect(create.querySelector('[data-source-icon="square-and-pencil-light-16"]')).toBeTruthy();
      expect(folder.querySelector('[data-source-icon="folder-open-light-16"]')).toBeTruthy();
      expect(create.querySelector("svg path")?.getAttribute("d")).toMatch(/^M6\.3375 1\.8125/);
      expect(folder.querySelector("svg path")?.getAttribute("d")).toMatch(/^M4\.8125 2\.1375/);
      for (const row of [create, folder]) {
        const hint = row.querySelector("kbd")!;
        expect(hint.textContent).toBeTruthy();
        expect(hint.style.color).toBe("");
        expect(hint.closest(".command-palette-accessory")).toBeTruthy();
      }
      expect(create.getAttribute("aria-selected")).toBe("true");
      expect(folder.getAttribute("aria-selected")).toBe("false");
      expect(chat.textContent).toContain("Recent project");
      expect(screen.getByText("快捷操作")).toBeTruthy();
      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(input.getAttribute("aria-activedescendant")).toBe(folder.id);
      // Entering because of a scroll does not select a different row. The first real move does.
      fireEvent.mouseEnter(create);
      expect(input.getAttribute("aria-activedescendant")).toBe(folder.id);
      fireEvent.pointerMove(create, { clientX: 420, clientY: 240 });
      expect(input.getAttribute("aria-activedescendant")).toBe(create.id);
      fireEvent.keyDown(input, { key: "Tab" });
      expect(within(scopes).getByRole("tab", { name: "聊天" }).getAttribute("aria-selected")).toBe("true");
      expect(screen.queryByText("快捷操作")).toBeNull();
      fireEvent.click(within(scopes).getByRole("tab", { name: "全部" }));
      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(input.getAttribute("aria-activedescendant")).toBe(folder.id);
      expect(document.getElementById(create.id)?.getAttribute("aria-selected")).toBe("false");
      expect(document.getElementById(folder.id)?.getAttribute("aria-selected")).toBe("true");
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onFolder).toHaveBeenCalledOnce();
      expect(onFolder).toHaveReturnedWith([false, false]);
      expect(useAppStore.getState().draft).toBe("Keep this draft");
    } finally {
      window.removeEventListener("open-import-modal", onFolder);
      window.__MINICODE_RUNTIME__ = runtime;
    }
  });

  it("keeps an empty desktop search to quick actions and recent chats, with commands available on demand", () => {
    const runtime = window.__MINICODE_RUNTIME__;
    window.__MINICODE_RUNTIME__ = { ...runtime, desktop: {
      ...runtime?.desktop, platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
    } as never };
    const { recentWorkspaces, isConnected, workingDirectory, editorTabs, closedEditorTabs, workspaceFileTabs } = useAppStore.getState();
    try {
      useAppStore.setState({
        commandPaletteInitialQuery: "", conversationId: "active", isConnected: false,
        workingDirectory: "", editorTabs: [], closedEditorTabs: [], workspaceFileTabs: [],
        recentWorkspaces: [{ path: "custom", name: "Design", projectType: "node", lastOpened: 1, sourceFolders: ["/repo"] }],
        conversations: [
          { id: "hidden", title: "Private", ephemeral: true, updatedAt: "2026-08-12" },
          { id: "archived", title: "Archived", archived: true, updatedAt: "2026-08-11" },
          { id: "active", title: "Active", projectId: "custom", updatedAt: "2026-08-10" },
          ...Array.from({ length: 22 }, (_, i) => ({
            id: "conversation-" + i, title: "Record " + i, workspaceRoot: "/code/team",
            updatedAt: new Date(Date.UTC(2026, 7, 9 - i)).toISOString(),
          })),
        ],
      });
      render(<CommandPalette />);
      const input = screen.getByRole("combobox");
      const rows = screen.getAllByRole("option");
      expect(rows.slice(0, 2).map(el => el.querySelector(".command-palette-label")?.textContent)).toEqual(["新聊天", "打开文件夹"]);
      expect(rows.slice(2).map(el => el.querySelector(".command-palette-label")?.textContent))
        .toEqual(["Active", "Record 0", "Record 1", "Record 2", "Record 3"]);
      expect(within(rows[2]).getByText("Design")).toBeTruthy();
      expect(within(rows[3]).getByText("team")).toBeTruthy();
      expect(rows[2].querySelector("kbd")).toBeNull();
      expect(screen.queryByText("打开设置")).toBeNull();
      fireEvent.keyDown(input, { key: "Tab" });
      expect(input.getAttribute("placeholder")).toBe("搜索聊天");
      expect(screen.getAllByRole("option")).toHaveLength(20);
      fireEvent.keyDown(input, { key: "Tab" });
      expect(input.getAttribute("placeholder")).toBe("搜索操作");
      expect(screen.getByText("打开设置")).toBeTruthy();
      fireEvent.click(screen.getByRole("tab", { name: "全部" }));
      fireEvent.change(input, { target: { value: "打开设置" } });
      expect(screen.getByRole("option", { name: /打开设置/ })).toBeTruthy();
      fireEvent.change(input, { target: { value: "   " } });
      expect(screen.queryByText("打开设置")).toBeNull();
      expect(screen.getAllByRole("option")).toHaveLength(7);
    } finally {
      window.__MINICODE_RUNTIME__ = runtime;
      useAppStore.setState({ recentWorkspaces, isConnected, workingDirectory, editorTabs, closedEditorTabs, workspaceFileTabs });
    }
  });

  it("cancels pending file searches on scope changes and keeps chat shortcuts out of other scopes", () => {
    const runtime = window.__MINICODE_RUNTIME__;
    const previous = useAppStore.getState();
    const requestConversationSwitch = vi.fn();
    window.__MINICODE_RUNTIME__ = { ...runtime, desktop: {
      ...runtime?.desktop, platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
    } as never };
    try {
      useAppStore.setState({
        workingDirectory: "/repo", conversationId: null, commandPaletteInitialQuery: "",
        conversations: ["one", "two"].map(id => ({ id, title: id, updatedAt: "2026-10-31" })),
        shortcutBindings: resolveShortcutKeymap([], "tabs"), requestConversationSwitch,
      });
      render(<CommandPalette />);
      const input = screen.getByRole("combobox");
      const select = (name: string) => fireEvent.click(screen.getByRole("tab", { name }));
      select("文件");
      expect(screen.getByText("正在搜索…")).toBeTruthy();
      select("全部");
      expect(screen.queryByText("正在搜索…")).toBeNull();
      const mac = /Mac/i.test(navigator.platform);
      fireEvent.keyDown(input, { key: "2", code: "Digit2", ctrlKey: mac, altKey: !mac });
      expect(requestConversationSwitch).not.toHaveBeenCalled();
      select("操作");
      fireEvent.keyDown(input, { key: "2", code: "Digit2", ctrlKey: mac, altKey: !mac });
      expect(requestConversationSwitch).not.toHaveBeenCalled();
      expect(screen.getByRole("combobox")).toBe(input);
      select("文件");
      act(() => useAppStore.setState({ workingDirectory: "/changed" }));
      expect(screen.getByRole("button", { name: "changed" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "repo" })).toBeNull();
    } finally {
      window.__MINICODE_RUNTIME__ = runtime;
      useAppStore.setState(previous);
    }
  });

  describe("desktop workspace search", () => {
    const select = (name: string) => fireEvent.click(screen.getByRole("tab", { name }));
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const requests: { url: URL; signal: AbortSignal; reply: (payload: unknown) => void }[] = [];
    const pickDirectory = vi.fn<() => Promise<string | null>>();

    beforeEach(() => {
      const runtime = window.__MINICODE_RUNTIME__;
      const previous = useAppStore.getState();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      requests.length = 0;
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
        new Promise(resolve => requests.push({
          url: new URL(String(input)), signal: init!.signal!,
          reply: payload => resolve(new Response(JSON.stringify(payload))),
        })));
      window.__MINICODE_RUNTIME__ = { desktop: {
        platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" }, pickDirectory,
      } as never };
      useAppStore.setState({ commandPaletteInitialQuery: "", workingDirectory: "/repo",
        conversationId: "first", pendingConversationSwitchId: null, isConnected: true });
      const view = render(<CommandPalette />);
      return () => {
        view.unmount();
        fetch.mockRestore();
        vi.useRealTimers();
        window.__MINICODE_RUNTIME__ = runtime;
        useAppStore.setState(previous);
      };
    });

    it("navigates recent chats from the query and activates only the selected conversation", () => {
      const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
      const requestConversationSwitch = vi.fn();
      try {
        act(() => useAppStore.setState({
          conversations: ["Alpha", "Beta", "Gamma"].map(id => ({ id, title: id, updatedAt: "2026-11-17" })),
          shortcutBindings: resolveShortcutKeymap([]), requestConversationSwitch, draft: "keep draft",
        }));
        select("聊天");
        const input = screen.getByRole("combobox");
        const move = (key: string, name: string, modifiers: KeyboardEventInit = {}) => {
          expect(fireEvent.keyDown(input, { key, ...modifiers })).toBe(false);
          const selected = screen.getByRole("option", { selected: true });
          expect(selected.textContent).toContain(name);
          expect(input.getAttribute("aria-activedescendant")).toBe(selected.id);
          expect(document.activeElement).toBe(input);
        };
        move("End", "Gamma");
        move("Home", "Alpha");
        move("ArrowDown", "Gamma", { metaKey: true });
        move("ArrowUp", "Alpha", { metaKey: true });
        move("p", "Gamma", { ctrlKey: true });
        move("n", "Alpha", { ctrlKey: true });
        move("k", "Gamma", { ctrlKey: true });
        move("j", "Alpha", { ctrlKey: true });
        move("j", "Beta", { ctrlKey: true });
        fireEvent.keyDown(input, { key: "Home", shiftKey: true });
        fireEvent.keyDown(input, { key: "End", shiftKey: true });
        fireEvent.keyDown(input, { key: "Home", isComposing: true });
        fireEvent.keyDown(input, { key: "j", ctrlKey: true, keyCode: 229 });
        expect(requestConversationSwitch).not.toHaveBeenCalled();
        fireEvent.keyDown(input, { key: "Enter" });
        expect(requestConversationSwitch).toHaveBeenCalledExactlyOnceWith("Beta");
        expect(useAppStore.getState()).toMatchObject({ commandPaletteOpen: false, draft: "keep draft" });
      } finally {
        platform.mockRestore();
      }
    });

    it("consumes Enter without a chat selection and keeps Tab inside the theme subpage until Escape", () => {
      select("聊天");
      const input = screen.getByRole("combobox");
      expect(input.hasAttribute("aria-activedescendant")).toBe(false);
      expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
      select("操作");
      fireEvent.click(screen.getByRole("option", { name: /^主题/ }));
      expect(screen.queryByRole("tablist")).toBeNull();
      fireEvent.keyDown(input, { key: "Tab" });
      expect(screen.getByPlaceholderText("搜索主题…")).toBe(input);
      fireEvent.keyDown(input, { key: "Escape" });
      expect(screen.getByRole("tab", { selected: true }).textContent).toBe("操作");
      fireEvent.keyDown(input, { key: "Escape" });
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    });

    it("activates desktop scopes from the focused tab and returns to the query for typing", () => {
      const input = screen.getByRole("combobox");
      const rail = screen.getByRole("tablist");
      const tabs = within(rail).getAllByRole("tab");
      expect(tabs).toHaveLength(9);
      fireEvent.change(input, { target: { value: "needle" } });
      input.focus();
      const move = (key: string, index: number) => {
        fireEvent.keyDown(input, { key: "F6" });
        expect(document.activeElement).toBe(within(rail).getByRole("tab", { selected: true }));
        fireEvent.keyDown(document.activeElement!, { key });
        expect(within(rail).getByRole("tab", { selected: true })).toBe(tabs[index]);
        expect(tabs.filter(tab => tab.tabIndex === 0)).toEqual([tabs[index]]);
        expect(document.activeElement).toBe(input);
        expect((input as HTMLInputElement).value).toBe("needle");
      };
      move("ArrowLeft", 8);
      move("ArrowRight", 0);
      move("End", 8);
      move("Home", 0);
      rail.style.direction = "rtl";
      move("ArrowLeft", 1);
      move("ArrowRight", 0);
    });

    it("leaves modified scope keys and composition alone and keeps input Tab cycling", () => {
      const input = screen.getByRole("combobox");
      const rail = screen.getByRole("tablist");
      const all = within(rail).getByRole("tab", { name: "全部" });
      input.focus();
      for (const modifier of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { isComposing: true }, { keyCode: 229 }]) {
        fireEvent.keyDown(input, { key: "Tab", ...modifier });
        expect(all.getAttribute("aria-selected")).toBe("true");
        fireEvent.keyDown(input, { key: "F6", ...modifier });
        expect(document.activeElement).toBe(input);
      }
      fireEvent.keyDown(input, { key: "F6" });
      for (const modifier of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { shiftKey: true }, { isComposing: true }]) {
        fireEvent.keyDown(all, { key: "ArrowRight", ...modifier });
        expect(all.getAttribute("aria-selected")).toBe("true");
        expect(document.activeElement).toBe(all);
      }
      fireEvent.keyDown(all, { key: "Tab" });
      expect(all.getAttribute("aria-selected")).toBe("true");
      input.focus();
      fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
      expect(within(rail).getByRole("tab", { selected: true }).textContent).toBe("图像");
      fireEvent.keyDown(input, { key: "Tab" });
      expect(all.getAttribute("aria-selected")).toBe("true");
      select("文本");
      fireEvent.keyDown(input, { key: "F6" });
      const mask = screen.getByRole("textbox", { name: "文件类型掩码" });
      expect(document.activeElement).toBe(mask);
      fireEvent.keyDown(mask, { key: "Tab" });
      expect(within(rail).getByRole("tab", { selected: true }).textContent).toBe("文本");
    });

    it("cancels the file debounce and ignores a late response after returning to All", async () => {
      select("文件");
      await advance(99);
      select("全部");
      await advance(100);
      expect(requests).toHaveLength(0);
      select("文件");
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "stale" } });
      await advance(100);
      expect(requests).toHaveLength(1);
      select("全部");
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "" } });
      expect(requests[0].signal.aborted).toBe(true);
      await act(async () => requests[0].reply({ results: [{ path: "stale.md" }] }));
      expect(screen.queryByText("正在搜索…")).toBeNull();
      expect(screen.getByRole("option", { name: /新聊天/ })).toBeTruthy();
      select("文件");
      expect(screen.queryByRole("option", { name: /stale.md/ })).toBeNull();
    });

    it("does not send an empty file query after the debounce", async () => {
      select("文件");
      await advance(100);
      expect(requests).toHaveLength(0);
      expect(screen.queryByText("正在搜索…")).toBeNull();
    });

    it("keeps chat search errors and requests out of the Code file scope", async () => {
      act(() => useAppStore.setState({ appMode: "code" }));
      select("文本");
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "needle" } });
      await advance(200);
      expect(bodySearchRequest).not.toHaveBeenCalled();
      act(() => useAppStore.setState({ isConnected: false }));
      expect(screen.queryByRole("alert")).toBeNull();
      await act(async () => requests[0].reply({ files: [] }));
      expect(screen.queryByText("正在搜索…")).toBeNull();
    });

    it.each(["文本", "代码"])("keeps %s loading across a disconnect and reconnect until its own response", async scope => {
      select(scope);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "needle" } });
      await advance(150);
      expect(requests[0].url.pathname).toBe("/api/workspace/browser-search-content");
      for (const isConnected of [false, true]) {
        act(() => useAppStore.setState({ isConnected }));
        expect(screen.getByText("正在搜索…")).toBeTruthy();
        expect(within(screen.getByRole("listbox")).queryByText(/没有匹配结果/)).toBeNull();
        expect(requests[0].signal.aborted).toBe(false);
      }
      await act(async () => requests[0].reply({ files: [
        { path: "src/result.ts", matches: [{ line: 4, column: 1, snippet: "needle" }] },
      ] }));
      expect(screen.getByText("src/result.ts:4")).toBeTruthy();
      expect(screen.queryByText("正在搜索…")).toBeNull();
      expect(requests).toHaveLength(1);
    });

    it("invalidates the picked folder and in-flight results when the chat or workspace changes", async () => {
      select("文件");
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "md" } });
      pickDirectory.mockResolvedValueOnce("/repo/sub");
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "repo" })); });
      await advance(100);
      expect(requests[0].url.searchParams.get("browser_root")).toBe("/repo/sub");
      act(() => useAppStore.setState({ conversationId: "second" }));
      expect(requests[0].signal.aborted).toBe(true);
      expect(screen.getByRole("button", { name: "repo" })).toBeTruthy();
      await advance(100);
      expect(requests[1].url.searchParams.get("conversation_id")).toBe("second");
      await act(async () => requests[1].reply({ results: [{ path: "current.md" }] }));
      await act(async () => requests[0].reply({ results: [{ path: "late.md" }] }));
      expect(screen.getByRole("option", { name: /current.md/ })).toBeTruthy();
      expect(screen.queryByRole("option", { name: /late.md/ })).toBeNull();
      act(() => useAppStore.setState({ workingDirectory: "/another" }));
      expect(screen.queryByRole("option", { name: /current.md/ })).toBeNull();
      await advance(100);
      expect(requests[2].url.searchParams.get("browser_root")).toBe("/another");
    });

    it.each([
      { action: "Enter", root: "/repo", expectedPath: "src/aurora-file.md" },
      { action: "click", root: "/repo/docs", expectedPath: "docs/src/aurora-file.md" },
    ])("opens a desktop file search result in the chat viewer via $action", async ({ action, root, expectedPath }) => {
      act(() => useAppStore.setState({
        conversations: [{ id: "first", title: "Project Note", executionCwd: "/repo", updatedAt: "2026-12-25" }],
        draft: "Unsent note", workspaceFileTabs: [], rightPanelOpen: false, editorOpenRequests: [],
      }));
      select("文件");
      if (root !== "/repo") {
        pickDirectory.mockResolvedValueOnce(root);
        await act(async () => { fireEvent.click(screen.getByRole("button", { name: "repo" })); });
      }
      const input = screen.getByRole("combobox");
      fireEvent.change(input, { target: { value: "aurora-file" } });
      await advance(100);
      const { url, reply } = requests[0];
      expect(url.pathname).toBe("/api/workspace/browser-search");
      expect(Object.fromEntries(url.searchParams)).toMatchObject({
        conversation_id: "first", execution_cwd: "/repo", browser_root: root, query: "aurora-file",
      });
      await act(async () => reply({ results: [{ path: "src/aurora-file.md", name: "aurora-file.md" }] }));
      if (action === "Enter") fireEvent.keyDown(input, { key: "Enter" });
      else fireEvent.click(screen.getByRole("option", { name: /aurora-file/ }));
      const state = useAppStore.getState();
      expect(state).toMatchObject({
        appMode: "cowork", draft: "Unsent note", workingDirectory: "/repo", conversationId: "first",
        commandPaletteOpen: false, rightPanelOpen: true, editorOpenRequests: [],
      });
      expect(state.workspaceFileTabs).toMatchObject([{
        path: expectedPath, title: "aurora-file.md", open: true, pane: "right",
        owner: { conversationId: "first", executionCwd: "/repo", browserRoot: "/repo" },
      }]);
      expect(state.rightStackTab).toBe(`file:${state.workspaceFileTabs[0].id}`);
    });

    it.each(["web", "code"])("retains editor navigation for a file search result in %s", async mode => {
      const openEditorFile = vi.fn();
      if (mode === "web") window.__MINICODE_RUNTIME__ = undefined;
      act(() => useAppStore.setState({ openEditorFile, appMode: mode === "web" ? "cowork" : "code" }));
      select("文件");
      const input = screen.getByRole("combobox");
      fireEvent.change(input, { target: { value: "code" } });
      await advance(100);
      await act(async () => requests[0].reply({ results: [{ path: "src/code.ts" }] }));
      fireEvent.keyDown(input, { key: "Enter" });
      expect(openEditorFile).toHaveBeenCalledExactlyOnceWith("src/code.ts", "code.ts", { exact: true });
    });

    it("restarts a text query on a host-only runtime change", async () => {
      select("文本");
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "needle" } });
      await advance(150);
      const remoteHost = { id: "ssh-lab", displayName: "Lab", kind: "ssh" as const,
        platform: "linux", home: "/home/lab", generation: "1" };
      window.__MINICODE_RUNTIME__!.remoteHost = remoteHost;
      act(() => { window.dispatchEvent(new CustomEvent("minicode:runtime-updated", { detail: { remoteHost } })); });
      expect(requests[0].signal.aborted).toBe(true);
      await advance(150);
      expect(requests).toHaveLength(2);
      await act(async () => requests[0].reply({ files: [] }));
      expect(screen.getByText("正在搜索…")).toBeTruthy();
      await act(async () => requests[1].reply({ files: [] }));
      expect(screen.queryByText("正在搜索…")).toBeNull();
    });
  });

  it("reveals only recent files for the active desktop owner and opens the selection in the workspace viewer", () => {
    const runtime = window.__MINICODE_RUNTIME__;
    const prev = useAppStore.getState();
    const open = vi.fn(() => "chosen-file");
    window.__MINICODE_RUNTIME__ = { ...runtime, desktop: {
      ...runtime?.desktop, platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
    } as never };
    try {
      useAppStore.setState({
        commandPaletteInitialQuery: "", workingDirectory: "/repo", conversationId: "current", pendingConversationSwitchId: null,
        editorTabs: [], closedEditorTabs: ["/other/hidden.txt", "src/notes.md", "/repo/src/notes.md"],
        workspaceFileTabs: [], fileChanges: [], openWorkspaceFileTab: open,
      });
      render(<CommandPalette />);
      expect(screen.getAllByRole("option")).toHaveLength(3);
      expect(screen.getByText("最近的文件")).toBeTruthy();
      expect(screen.queryByText("hidden.txt")).toBeNull();
      act(() => useAppStore.setState({ pendingConversationSwitchId: "another" }));
      expect(screen.queryByText("notes.md")).toBeNull();
      act(() => useAppStore.setState({ pendingConversationSwitchId: null }));
      fireEvent.click(screen.getByRole("option", { name: /notes\.md/ }));
      expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        conversationId: "current", browserRoot: "/repo", executionCwd: "/repo",
      }), "/repo/src/notes.md", "notes.md");
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    } finally {
      window.__MINICODE_RUNTIME__ = runtime;
      useAppStore.setState(prev);
    }
  });

  it("applies Codex command menu surface classes and updates keyboard aria-selected rows", () => {
    useAppStore.setState({ runtimeSession: null, slashCommands: [] });
    render(<CommandPalette />);

    const dialog = screen.getByRole("dialog", { name: "命令面板" });
    expect(dialog.classList.contains("command-palette-surface")).toBe(true);
    const input = screen.getByRole("combobox");
    expect(input.classList.contains("command-palette-input")).toBe(true);

    const options = screen.getAllByRole("option");
    expect(options.length).toBeGreaterThan(1);
    expect(options[0].getAttribute("aria-selected")).toBe("true");
    expect(options[1].getAttribute("aria-selected")).toBe("false");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(options[0].getAttribute("aria-selected")).toBe("false");
    expect(options[1].getAttribute("aria-selected")).toBe("true");
  });

  it("scrolls keyboard-selected options into view without moving focus or letting a stationary cursor steal selection", async () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
    const deferredSearch = (() => {
      let resolve!: (value: { data: unknown[]; next_cursor: null }) => void;
      const promise = new Promise<{ data: unknown[]; next_cursor: null }>((done) => { resolve = done; });
      return { promise, resolve };
    })();
    bodySearchRequest.mockReturnValue(deferredSearch.promise);
    const originalSwitch = useAppStore.getState().requestConversationSwitch;
    const requestSwitch = vi.fn();
    useAppStore.setState({
      appMode: "code",
      runtimeSession: null,
      draft: "Keep keyboard scroll draft",
      isConnected: true,
      conversationId: "conv-0",
      conversations: Array.from({ length: 12 }, (_, index) => ({
        id: `conv-${index}`,
        title: `会话 ${index}`,
        updatedAt: `2026-08-${String(20 - index).padStart(2, "0")}T00:00:00.000Z`,
      })),
      slashCommands: Array.from({ length: 12 }, (_, index): SlashCommand => ({
        name: `cmd-${index}`,
        command: `cmd-${index}`,
        label: `/cmd-${index}`,
        type: "local",
        description: `Cmd ${index}`,
      })),
      requestConversationSwitch: requestSwitch,
    });
    try {
      render(<CommandPalette />);
      const input = screen.getByRole("combobox") as HTMLInputElement;
      input.focus();
      scrollIntoView.mockClear();

      // ArrowDown 20 times and ArrowUp once; verify every active option scrolls into view while input retains focus.
      for (let step = 0; step < 20; step += 1) {
        fireEvent.keyDown(input, { key: "ArrowDown" });
      }
      fireEvent.keyDown(input, { key: "ArrowUp" });
      const activeId = input.getAttribute("aria-activedescendant");
      expect(activeId).toBeTruthy();
      const activeOption = document.getElementById(activeId!)!;
      expect(activeOption.getAttribute("aria-selected")).toBe("true");
      expect(scrollIntoView).toHaveBeenCalled();
      expect(scrollIntoView.mock.lastCall?.[0]).toEqual({ block: "nearest" });
      expect(scrollIntoView.mock.instances.at(-1)).toBe(activeOption);
      expect(document.activeElement).toBe(input);

      // Synthetic mouseenter/0-delta mousemove under a stationary cursor must not override keyboard selection.
      const firstOption = screen.getAllByRole("option")[0];
      fireEvent.mouseMove(firstOption, { clientX: 0, clientY: 0 });
      fireEvent.mouseEnter(firstOption, { clientX: 0, clientY: 0 });
      expect(input.getAttribute("aria-activedescendant")).toBe(activeId);

      // Real pointer movement updates selection without triggering scrollIntoView.
      scrollIntoView.mockClear();
      const secondOption = screen.getAllByRole("option")[1];
      fireEvent.mouseMove(secondOption, { clientX: 120, clientY: 160 });
      fireEvent.mouseEnter(secondOption, { clientX: 120, clientY: 160 });
      expect(secondOption.getAttribute("aria-selected")).toBe("true");
      expect(scrollIntoView).not.toHaveBeenCalled();

      // Wrap around from first item to last on ArrowUp and back to first on ArrowDown.
      fireEvent.keyDown(input, { key: "ArrowUp" });
      fireEvent.keyDown(input, { key: "ArrowUp" });
      const optionsAfterWrap = screen.getAllByRole("option");
      const lastOption = optionsAfterWrap.at(-1)!;
      expect(lastOption.getAttribute("aria-selected")).toBe("true");
      expect(scrollIntoView.mock.instances.at(-1)).toBe(lastOption);
      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(optionsAfterWrap[0].getAttribute("aria-selected")).toBe("true");
      expect(scrollIntoView.mock.instances.at(-1)).toBe(optionsAfterWrap[0]);

      // Asynchronous body search result updates trigger scrollIntoView for the clamped visible item.
      scrollIntoView.mockClear();
      fireEvent.change(input, { target: { value: "会话 10" } });
      expect(scrollIntoView).toHaveBeenCalled();
      scrollIntoView.mockClear();
      deferredSearch.resolve({
        data: [{
          conversation: { id: "conv-async", title: "异步命中会话", updated_at: "2026-08-22T00:00:00.000Z" },
          message_id: "msg-async",
          snippet: "会话 10 body match",
        }],
        next_cursor: null,
      });
      await waitFor(() => expect(screen.getByRole("option", { name: /异步命中会话/ })).toBeTruthy());
      expect(scrollIntoView).toHaveBeenCalled();

      // Escape restores closed state without mutating draft.
      fireEvent.keyDown(input, { key: "Escape" });
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
      expect(useAppStore.getState().draft).toBe("Keep keyboard scroll draft");

      // Reopen, navigate to a conversation, and press Enter to execute it.
      act(() => { useAppStore.setState({ commandPaletteOpen: true }); });
      const reopenedInput = screen.getByRole("combobox");
      fireEvent.keyDown(reopenedInput, { key: "ArrowDown" });
      fireEvent.keyDown(reopenedInput, { key: "Enter" });
      expect(requestSwitch).toHaveBeenCalledWith("conv-2");
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    } finally {
      useAppStore.setState({ requestConversationSwitch: originalSwitch });
    }
  });

  it("updates the visible chat slot, accepts its other binding and leaves released keys to search", () => {
    const saved = useAppStore.getState();
    const open = vi.fn();
    useAppStore.setState({ requestConversationSwitch: open, conversationId: "current", runtimeSession: null,
      conversations: ["first", "second", "third"].map(id => ({ id, title: id, updatedAt: "2026-10-31" })) });
    const view = render(<CommandPalette />);
    try {
      const input = screen.getByRole("combobox");
      expect(screen.getByRole("option", { name: /first.*Alt\+1/ })).toBeTruthy();
      act(() => {
        expect(saved.setShortcutBinding("thread1", "Alt+Shift+H").ok).toBe(true);
        expect(saved.updateShortcutBinding("thread1", { type: "append", accelerator: "Alt+Shift+U" }).ok).toBe(true);
        expect(saved.setShortcutBinding("thread2", "").ok).toBe(true);
        expect(saved.setShortcutBinding("commandPalette", "Alt+Digit3").ok).toBe(true);
      });
      expect(screen.getByRole("option", { name: /first.*Alt\+Shift\+H/ }).textContent).not.toContain("Shift+U");
      for (const key of "123") {
        expect(screen.queryByText("Alt+" + key)).toBeNull();
        expect(fireEvent.keyDown(input, { key, code: "Digit" + key, altKey: true })).toBe(true);
      }
      const alternate = { key: "U", code: "KeyU", altKey: true, shiftKey: true };
      for (const guard of [{ repeat: true }, { isComposing: true }, { keyCode: 229 }]) fireEvent.keyDown(input, { ...alternate, ...guard });
      expect(open).not.toHaveBeenCalled();
      expect(fireEvent.keyDown(input, alternate)).toBe(false);
      expect(open).toHaveBeenCalledExactlyOnceWith("first");
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    } finally {
      view.unmount();
      saved.resetShortcutBindings();
      useAppStore.setState(saved);
    }
  });

  it.each(["cowork", "code"] as const)("executes only visible recent-conversation numbered shortcuts in %s across platforms and target configs", appMode => {
    const platformSpy = vi.spyOn(navigator, "platform", "get");
    const originalSwitch = useAppStore.getState().requestConversationSwitch;
    const requestSwitch = vi.fn();
    const tabListener = vi.fn();
    window.addEventListener("select-numbered-tab", tabListener);
    try {
      for (const scenario of [
        { platform: "Win32", target: "tabs" as const, expectedHints: ["Alt+1", "Alt+2"], pressValid: { key: "2", altKey: true }, pressWrongGroup: { key: "1", ctrlKey: true } },
        { platform: "Win32", target: "sidebar" as const, expectedHints: ["Ctrl+1", "Ctrl+2"], pressValid: { key: "2", ctrlKey: true }, pressWrongGroup: { key: "1", altKey: true } },
        { platform: "MacIntel", target: "tabs" as const, expectedHints: ["⌃1", "⌃2"], pressValid: { key: "2", ctrlKey: true }, pressWrongGroup: { key: "1", metaKey: true } },
        { platform: "MacIntel", target: "sidebar" as const, expectedHints: ["⌘1", "⌘2"], pressValid: { key: "2", metaKey: true }, pressWrongGroup: { key: "1", ctrlKey: true } },
      ]) {
        platformSpy.mockReturnValue(scenario.platform);
        requestSwitch.mockClear();
        tabListener.mockClear();
        useAppStore.setState({
          commandPaletteOpen: true,
          runtimeSession: null,
          slashCommands: [],
          draft: "Keep shortcut draft",
          appMode,
          primaryNumberShortcutTarget: scenario.target,
          shortcutBindings: resolveShortcutKeymap([], scenario.target),
          conversationId: "conv-current",
          conversations: [
            { id: "conv-current", title: "当前会话", updatedAt: "2026-08-10T00:00:00.000Z" },
            { id: "conv-1", title: "第一会话", updatedAt: "2026-08-09T00:00:00.000Z" },
            { id: "conv-2", title: "第二会话", updatedAt: "2026-08-08T00:00:00.000Z" },
          ],
          requestConversationSwitch: requestSwitch,
        });

        render(<CommandPalette />);
        expect(screen.getByText(scenario.expectedHints[0])).toBeTruthy();
        expect(screen.getByText(scenario.expectedHints[1])).toBeTruthy();
        const input = screen.getByRole("combobox");

        // Wrong-group number key (tabs target) must neither switch recent chat nor trigger background tab switch.
        fireEvent.keyDown(input, scenario.pressWrongGroup);
        expect(requestSwitch).not.toHaveBeenCalled();
        expect(tabListener).not.toHaveBeenCalled();
        expect(useAppStore.getState().commandPaletteOpen).toBe(true);

        // Out-of-range index (>2 recents) does nothing and leaves palette open.
        fireEvent.keyDown(input, { ...scenario.pressValid, key: "9" });
        expect(requestSwitch).not.toHaveBeenCalled();
        expect(useAppStore.getState().commandPaletteOpen).toBe(true);

        // During search filtering, hints are omitted and numbered shortcuts do not jump to stale recents.
        fireEvent.change(input, { target: { value: "第二" } });
        fireEvent.keyDown(input, scenario.pressValid);
        expect(requestSwitch).not.toHaveBeenCalled();
        expect(useAppStore.getState().commandPaletteOpen).toBe(true);

        // Clearing filter restores numbered shortcut execution for the exact conversation ID.
        fireEvent.change(input, { target: { value: "" } });
        fireEvent.click(screen.getByRole("tab", { name: "命令" }));
        fireEvent.keyDown(input, scenario.pressValid);
        expect(requestSwitch).not.toHaveBeenCalled();
        expect(useAppStore.getState().commandPaletteOpen).toBe(true);
        fireEvent.click(screen.getByRole("tab", { name: "聊天" }));
        fireEvent.keyDown(input, scenario.pressValid);
        expect(requestSwitch).toHaveBeenCalledExactlyOnceWith("conv-2");
        expect(useAppStore.getState().commandPaletteOpen).toBe(false);
        expect(useAppStore.getState().draft).toBe("Keep shortcut draft");
        cleanup();
      }
    } finally {
      window.removeEventListener("select-numbered-tab", tabListener);
      useAppStore.setState({ requestConversationSwitch: originalSwitch });
      platformSpy.mockRestore();
    }
  });

  it.each(["cowork", "code"] as const)("opens AgentEditor in %s mode when enabled without altering tasks or draft", (appMode) => {
    useAppStore.setState({
      appMode,
      runtimeSession: null,
      runtimeCapabilities: { feature_flags: { agent_editor: { enabled: true, source: "default" } } },
      commandPaletteOpen: true,
      agentEditorOpen: false,
      rightStackTab: "tasks",
      rightPanelOpen: false,
      draft: "Keep agent editor draft",
      slashCommands: [],
    });
    render(<CommandPalette />);
    const item = screen.getByRole("option", { name: /^智能体编辑器/ });
    expect(item.textContent).toContain("自定义角色配置");
    if (appMode === "code") {
      expect(screen.getByRole("option", { name: /^打开子智能体/ }).textContent).toContain("/agents");
    }
    fireEvent.click(item);
    expect(useAppStore.getState()).toMatchObject({
      agentEditorOpen: true,
      commandPaletteOpen: false,
      rightStackTab: "tasks",
      rightPanelOpen: false,
      draft: "Keep agent editor draft",
    });
  });

  it("uses the shared unified search container classes without !important layout conflicts", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const commandCss = readFileSync(resolve(process.cwd(), "src/overlays/CommandPalette.css"), "utf8");
    const unifiedCss = readFileSync(resolve(process.cwd(), "src/overlays/UnifiedSearchDialog.css"), "utf8");
    const polishCss = readFileSync(resolve(process.cwd(), "src/styles/ui-polish.css"), "utf8");
    const style = document.createElement("style");
    style.textContent = `${commandCss}\n${unifiedCss}`;
    document.head.appendChild(style);
    const root = document.createElement("div");
    root.id = "root";
    document.body.appendChild(root);
    try {
      useAppStore.setState({ commandPaletteOpen: true, slashCommands: [] });
      render(<CommandPalette />, { container: root });
      const dialog = screen.getByRole("dialog", { name: "命令面板" });
      expect(dialog.parentElement?.classList.contains("unified-search-backdrop")).toBe(true);
      expect(dialog.classList.contains("command-palette-surface")).toBe(true);
      expect(dialog.classList.contains("unified-search-dialog")).toBe(true);
      expect(getComputedStyle(dialog).borderRadius).toBe("16px");
      expect(getComputedStyle(dialog).width).toContain("min(48rem");
      expect(commandCss).not.toMatch(/border-radius:[^;]*!important/);
      expect(commandCss).not.toMatch(/width:[^;]*!important/);
      expect(polishCss).not.toContain(".command-palette-surface");
    } finally {
      style.remove();
      root.remove();
    }
  });

  it("W8FE1-04: cycles 7 unified scopes with Tab/Shift+Tab/F6, filters skills & browser tabs, and renders standalone Spotlight with Alt+K shortcut", async () => {
    const { SpotlightPage } = await import("./SpotlightPage");
    const { SHORTCUT_DEFINITIONS } = await import("../lib/keyboard-shortcuts");
    const { writeBrowserWorkbench } = await import("../stores/browser-workbench");

    expect(SHORTCUT_DEFINITIONS.find((d) => d.id === "spotlightSearch")?.defaultBinding).toBe("Alt+K");

    useAppStore.setState({
      commandPaletteOpen: true,
      conversationId: "conv-spot",
      workingDirectory: "/repo",
      availableSkills: [{ name: "review-pr", description: "Review pull requests", path: "/repo/skills/review-pr/SKILL.md" } as never],
      draft: "",
    });
    writeBrowserWorkbench("conv-spot", {
      tabs: [{ id: "bt-1", title: "Local Docs", url: "https://docs.example.com", draftUrl: "https://docs.example.com" }],
      activeId: "bt-1",
    });

    const view = render(<CommandPalette />);
    const dialog = screen.getByRole("dialog", { name: "命令面板" });
    const tabs = within(dialog).getAllByRole("tab");
    expect(tabs).toHaveLength(9);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");

    // Tab cycles All -> Chats -> Actions -> Files -> Text -> Browser tabs -> Skills
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(within(dialog).getByRole("tab", { name: "聊天" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(within(dialog).getByRole("tab", { name: "全部" }).getAttribute("aria-selected")).toBe("true");

    // Switch to Text scope -> exposes file types glob mask and F6 focuses it
    fireEvent.click(within(dialog).getByRole("tab", { name: "文本" }));
    const maskInput = within(dialog).getByRole("textbox", { name: "文件类型掩码" });
    fireEvent.keyDown(dialog, { key: "F6" });
    expect(document.activeElement).toBe(maskInput);

    // Switch to Browser tabs & Skills scopes — clicking an open browser tab dispatches kind="resume" (never kind="open")
    const { subscribeBrowserRequests, acknowledgeBrowserRequest, __resetOpenWebInBrowserForTests } = await import("../chat/open-web-in-browser");
    __resetOpenWebInBrowserForTests();
    const browserEvents: Array<{ kind: string; targetId?: string; url: string }> = [];
    const unsubscribe = subscribeBrowserRequests((req) => {
      browserEvents.push({ kind: req.kind, targetId: "targetId" in req ? req.targetId : undefined, url: req.url });
      acknowledgeBrowserRequest(req.id);
    });
    try {
      fireEvent.click(within(dialog).getByRole("tab", { name: "浏览器标签页" }));
      expect(within(dialog).getByText("Local Docs")).toBeTruthy();
      fireEvent.click(within(dialog).getByText("Local Docs"));
      expect(browserEvents.some((ev) => ev.kind === "resume" && ev.targetId === "bt-1")).toBe(true);
      expect(browserEvents.some((ev) => ev.kind === "open")).toBe(false);
    } finally {
      unsubscribe();
      __resetOpenWebInBrowserForTests();
    }

    // Reopen the palette for Skills and the direct Models and accounts action (W10FW7-07).
    act(() => {
      useAppStore.setState({ commandPaletteOpen: true, settingsOpen: false });
    });
    const dialog2 = await screen.findByRole("dialog", { name: "命令面板" });
    fireEvent.click(within(dialog2).getByRole("tab", { name: "技能" }));
    fireEvent.click(within(dialog2).getByText("$review-pr"));
    expect(useAppStore.getState().draft).toContain("$review-pr");

    const { consumePendingSettingsDeepLink } = await import("../lib/settings-navigation");
    act(() => {
      useAppStore.setState({ commandPaletteOpen: true, settingsOpen: false });
    });
    const dialog3 = await screen.findByRole("dialog", { name: "命令面板" });
    fireEvent.click(within(dialog3).getByRole("tab", { name: "全部" }));
    fireEvent.change(within(dialog3).getByRole("combobox"), { target: { value: "gateways" } });
    fireEvent.click(within(dialog3).getByRole("option", { name: /模型提供商与网关设置/ }));
    expect(useAppStore.getState()).toMatchObject({ modelsOpen: true, settingsOpen: false, commandPaletteOpen: false });
    expect(consumePendingSettingsDeepLink()).toBeNull();

    view.unmount();

    // Standalone Spotlight still queues the Gateways deep link.
    render(<SpotlightPage standalone />);
    const main = screen.getByRole("main", { name: "全局 Spotlight 搜索" });
    expect(within(main).getAllByRole("tab")).toHaveLength(7);
    fireEvent.click(within(main).getByRole("tab", { name: "操作" }));
    fireEvent.click(within(main).getByText("模型提供商与网关"));
    expect(consumePendingSettingsDeepLink()).toEqual({ section: "general", subpath: "gateways" });
  });

  it("W11SET-10 + W7FE4-03 + W10APP-04: wires copySessionId, captureAppshot, and FeedbackDiagnosticsModal archive/progress/reveal/retry flow", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { FeedbackDiagnosticsModal } = await import("./FeedbackDiagnosticsModal");
    const { closeFeedbackDiagnosticsModal, getFeedbackDiagnosticsState } = await import("../lib/feedback-diagnostics-navigation");
    closeFeedbackDiagnosticsModal();

    // 1. CommandPalette exposes copySessionId, captureAppshot, and sendFeedback commands
    useAppStore.setState({ commandPaletteOpen: true, conversationId: "session-uuid-9a1", appMode: "cowork" });
    const paletteView = render(<CommandPalette />);
    const dialog = await screen.findByRole("dialog", { name: "命令面板" });
    fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "copy session id" } });
    fireEvent.click(within(dialog).getByRole("option", { name: /复制会话 ID/ }));
    expect(writeText).toHaveBeenCalledWith("session-uuid-9a1");

    act(() => useAppStore.setState({ commandPaletteOpen: true }));
    const dialog2 = await screen.findByRole("dialog", { name: "命令面板" });
    fireEvent.change(within(dialog2).getByRole("combobox"), { target: { value: "appshot" } });
    expect(within(dialog2).getByRole("option", { name: /截取应用窗口快照/ })).toBeTruthy();

    fireEvent.change(within(dialog2).getByRole("combobox"), { target: { value: "feedback" } });
    fireEvent.click(within(dialog2).getByRole("option", { name: /发送反馈与本地诊断归档/ }));
    await waitFor(() => expect(getFeedbackDiagnosticsState().open).toBe(true));
    paletteView.unmount();
    closeFeedbackDiagnosticsModal();

    // 2. FeedbackDiagnosticsModal end-to-end: system save dialog -> failure -> retry -> saved -> copy ID -> reveal -> safe GitHub Issue link
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/api/feedback/save") && init?.method === "POST") {
        if (fetchMock.mock.calls.filter(([, call]) => String((call as RequestInit | undefined)?.body || "").length > 0).length === 1) {
          return new Response("disk busy", { status: 500, statusText: "disk busy" });
        }
        const body = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ savedPath: body.savePath, threadId: "conv-1", promptHash: "abc123def4567890" }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const pickSavePath = vi.fn(async () => "/tmp/diag/mc-diag-20261205-abcd.zip");
    const revealDiagnosticArchive = vi.fn(async (p: string) => ({ revealed: true, path: p }));
    const openExternalMock = vi.fn(async (_url: string) => true);
    const prevRuntime = window.__MINICODE_RUNTIME__;
    window.__MINICODE_RUNTIME__ = {
      ...(prevRuntime ?? {}),
      desktop: {
        ...(prevRuntime?.desktop ?? {}),
        platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
        openExternal: openExternalMock,
        feedback: { pickSavePath },
        diagnostics: { revealDiagnosticArchive },
      } as never,
    };

    try {
      const onClose = vi.fn();
      render(<FeedbackDiagnosticsModal onClose={onClose} />);
      fireEvent.change(screen.getByTestId("feedback-summary-input"), { target: { value: "Freeze when switching tab" } });
      fireEvent.click(screen.getByTestId("feedback-export-btn"));
      expect(await screen.findByTestId("feedback-error-panel")).toBeTruthy();
      expect(pickSavePath).toHaveBeenCalledTimes(1);

      // Retry succeeds with the chosen system path and renders the saved archive
      fireEvent.click(screen.getByTestId("feedback-retry-btn"));
      expect(await screen.findByTestId("feedback-archive-ready")).toBeTruthy();
      expect(pickSavePath).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("feedback-report-id").textContent).toBe("fb-abc123def456");
      expect(screen.getByTestId("feedback-saved-path").textContent).toBe("/tmp/diag/mc-diag-20261205-abcd.zip");

      fireEvent.click(screen.getByTestId("feedback-copy-report-id"));
      expect(writeText).toHaveBeenCalledWith("fb-abc123def456");

      fireEvent.click(screen.getByTestId("feedback-reveal-archive"));
      await waitFor(() => expect(revealDiagnosticArchive).toHaveBeenCalledWith("/tmp/diag/mc-diag-20261205-abcd.zip"));

      const text = [
        "Freeze when switching tab api_key=title-only-fixture",
        "Authorization: Basic auth-only-fixture",
        "Cookie: sid=cookie-only-fixture; secondary=another-only-fixture",
        "https://local.invalid/path?access_token=url-only-fixture",
        '{"secretAccessKey":"secret-only-fixture","sessionToken":"session-only-fixture"}',
        "AWS_BEARER_TOKEN_BEDROCK=aws-only-fixture",
        "-----BEGIN PRIVATE KEY-----\nprivate-only-fixture\n-----END PRIVATE KEY-----",
        "status=409",
      ].join("\n");
      fireEvent.change(screen.getByTestId("feedback-summary-input"), { target: { value: text } });
      fireEvent.click(screen.getByTestId("feedback-open-github-issue"));
      expect(openExternalMock).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/github\.com\/minicode-ai\/minicode\/issues\/new\?/));
      const issue = new URL(vi.mocked(openExternalMock).mock.calls[0]![0]);
      expect(issue.searchParams.get("title")).toContain("Freeze when switching tab");
      expect(issue.searchParams.get("body")).toContain("status=409");
      expect(issue.searchParams.get("body")).toContain("fb-abc123def456");
      expect(issue.href.includes("only-fixture")).toBe(false);
      expect((screen.getByTestId("feedback-summary-input") as HTMLTextAreaElement).value).toBe(text);
    } finally {
      window.__MINICODE_RUNTIME__ = prevRuntime;
      vi.unstubAllGlobals();
    }
  });

  it("W10FW9A-06: CommandPalette captureAppshot dispatches minicode:capture-appshot via AppshotsBridge without duplicate toasts", async () => {
    const captureEventSpy = vi.fn();
    window.addEventListener("minicode:capture-appshot", captureEventSpy);
    const prevRuntime = window.__MINICODE_RUNTIME__;
    window.__MINICODE_RUNTIME__ = {
      ...(prevRuntime ?? {}),
      desktop: {
        ...(prevRuntime?.desktop ?? {}),
        platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
        appshots: { capture: vi.fn() },
      } as never,
    };
    try {
      useAppStore.setState({ commandPaletteOpen: true, appMode: "cowork" });
      const view = render(<CommandPalette />);
      const dialog = await screen.findByRole("dialog", { name: "命令面板" });
      fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "appshot" } });
      fireEvent.click(within(dialog).getByRole("option", { name: /截取应用窗口快照/ }));
      await waitFor(() => expect(captureEventSpy).toHaveBeenCalledTimes(1));
      view.unmount();
    } finally {
      window.removeEventListener("minicode:capture-appshot", captureEventSpy);
      window.__MINICODE_RUNTIME__ = prevRuntime;
    }
  });

  it("W11DESK-10 + W11SET-03: exposes non-codeOnly workspace review/tabs/focusTab1..9 and rich artifact editor commands in cowork mode", async () => {
    const { closeArtifactEditor, getArtifactEditorRoute } = await import("../lib/artifact-editor-navigation");
    const { closeWorkspaceTabsOverview, getWorkspaceTabsOverviewState } = await import("../desktop/workspace-tabs-bridge");
    closeArtifactEditor();
    closeWorkspaceTabsOverview();

    useAppStore.setState({
      appMode: "cowork",
      commandPaletteOpen: true,
      rightPanelOpen: false,
      rightStackTab: "tasks",
      slashCommands: [],
    });

    const view = render(<CommandPalette />);
    const dialog = await screen.findByRole("dialog", { name: "命令面板" });

    // Non-codeOnly review & tabs overview commands available in cowork mode
    expect(within(dialog).getByRole("option", { name: /打开审阅标签/ })).toBeTruthy();
    expect(within(dialog).getByRole("option", { name: /切换审阅标签/ })).toBeTruthy();
    expect(within(dialog).getByRole("option", { name: /聚焦工作区标签页 1/ })).toBeTruthy();
    expect(within(dialog).getByRole("option", { name: /聚焦工作区标签页 9/ })).toBeTruthy();
    expect(within(dialog).getByRole("option", { name: /在聊天和标签页之间切换/ })).toBeTruthy();

    // toggleWorkspaceTabs is the Codex layout command, not the thumbnail overview.
    const stateBefore = useAppStore.getState();
    expect(stateBefore.rightPanelOpen).toBe(false);
    fireEvent.click(within(dialog).getByRole("option", { name: /在聊天和标签页之间切换/ }));
    await waitFor(() => expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: true, rightPanelExpanded: false }), { timeout: 5000 });

    act(() => useAppStore.setState({ commandPaletteOpen: true }));
    const overviewDialog = await screen.findByRole("dialog", { name: "命令面板" });
    fireEvent.click(within(overviewDialog).getByRole("option", { name: /工作区标签页总览/ }));
    expect(getWorkspaceTabsOverviewState().open).toBe(true);
    closeWorkspaceTabsOverview();

    act(() => useAppStore.setState({ commandPaletteOpen: true }));
    const dialog2 = await screen.findByRole("dialog", { name: "命令面板" });
    fireEvent.click(within(dialog2).getByRole("option", { name: /新建电子表格工作簿编辑器/ }));
    expect(getArtifactEditorRoute()).toMatchObject({ open: true, artifactType: "spreadsheet" });

    act(() => useAppStore.setState({ commandPaletteOpen: true }));
    const dialog3 = await screen.findByRole("dialog", { name: "命令面板" });
    fireEvent.click(within(dialog3).getByRole("option", { name: /新建演示文稿编辑器/ }));
    expect(getArtifactEditorRoute()).toMatchObject({ open: true, artifactType: "presentation" });

    closeArtifactEditor();
    view.unmount();
  });

  it("A11Y-04 & W6CSS-05/06: exposes combobox aria-label, polite result-count live region, full-opacity AA options, and non-overriding ui-polish dialog/pdf/focus rules", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const commandCss = readFileSync(resolve(process.cwd(), "src/overlays/CommandPalette.css"), "utf8");
    const unifiedCss = readFileSync(resolve(process.cwd(), "src/overlays/UnifiedSearchDialog.css"), "utf8");
    const polishCss = readFileSync(resolve(process.cwd(), "src/styles/ui-polish.css"), "utf8");

    expect(commandCss).toMatch(/\.command-palette-option\s*\{[^}]*width:\s*calc\(100% - 10px\)/);
    expect(commandCss).not.toMatch(/\.command-palette-option\s*\{[^}]*opacity:\s*0\.78/);
    expect(unifiedCss).not.toMatch(/opacity:\s*0\.75/);
    expect(polishCss).not.toContain(".mc-pdf-toolbar");
    expect(polishCss).not.toContain(".mc-pdf-icon-button");
    expect(polishCss).not.toContain(".mc-pdf-scale");
    expect(polishCss).not.toContain(".mc-pdf-page-control");
    expect(polishCss).toContain(".personalization-instructions-input");
    expect(polishCss).toContain(".automation-title");
    expect(polishCss).toContain(".source-environment-variables");
    expect(polishCss).toContain(".mc-shortcuts-help-dialog");
    expect(polishCss).toContain(".turn-plan-popover");

    useAppStore.setState({ commandPaletteOpen: true, slashCommands: [] });
    const view = render(<CommandPalette />);
    const input = screen.getByRole("combobox", { name: "搜索命令或会话" });
    expect(input).toBeTruthy();
    const status = view.container.querySelector('[role="status"][aria-live="polite"]');
    expect(status?.textContent).toMatch(/共 \d+ 条匹配结果/);

    fireEvent.change(input, { target: { value: "definitely-no-such-command-xyz" } });
    await waitFor(() => expect(status?.textContent).toContain("没有匹配结果"));
    view.unmount();
  });

  it("ENV-10: saves redacted feedback ZIP without exposing backend paths or /tmp placeholders in Web mode", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/api/feedback/save") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        expect(body.savePath).toBeUndefined();
        expect(body.classification).toBe("bug");
        return new Response(JSON.stringify({ savedPath: "/Users/example/Downloads/minicode-feedback.zip", threadId: "conv-1", promptHash: "abc123" }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { FeedbackDiagnosticsModal } = await import("./FeedbackDiagnosticsModal");
      render(<FeedbackDiagnosticsModal onClose={vi.fn()} />);

      // F160: no editable save path, no backend route or /tmp placeholder in the UI.
      expect(screen.queryByTestId("feedback-save-path-input")).toBeNull();
      expect(document.body.textContent).not.toContain("/api/feedback/save");
      expect(document.body.textContent).not.toContain("/tmp/");
      expect((screen.getByTestId("feedback-export-btn") as HTMLButtonElement).disabled).toBe(true);
      const summaryTextarea = document.querySelector("textarea") as HTMLTextAreaElement;
      expect(summaryTextarea.placeholder).toBe("填写详情（必填）");
      fireEvent.change(summaryTextarea, { target: { value: "Repro steps for export" } });
      expect(screen.getByText("错误")).toBeTruthy();
      expect(screen.getByText("结果异常")).toBeTruthy();
      expect(screen.getByText("RAM 用量过高")).toBeTruthy();
      fireEvent.click(screen.getByTestId("feedback-export-btn"));

      await waitFor(() => {
        expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith("/api/feedback/save") && init?.method === "POST")).toBe(true);
      });
      expect(await screen.findByTestId("feedback-copy-path")).toBeTruthy();
      expect(screen.getByText("/Users/example/Downloads/minicode-feedback.zip")).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("W10APP-14: filters Code & Images scopes and persists Recent searches with click-to-fill and clear", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("search-content")) {
        return new Response(JSON.stringify({
          files: [{
            path: "src/app.ts",
            content: "",
            original: "",
            content_hash: "",
            size_bytes: 20,
            read_only: false,
            from_buffer: false,
            matches: [{ id: "m1", offset: 0, length: 10, line: 12, column: 3, end_line: 12, end_column: 13, snippet: "const tokenMatch = 1;", groups: [], named_groups: {} }],
          }],
        }), { status: 200 });
      }
      if (url.includes("/api/workspace/")) {
        return new Response(JSON.stringify({
          results: [
            { path: "assets/diagram.png", name: "diagram.png", is_dir: false },
            { path: "src/app.ts", name: "app.ts", is_dir: false },
          ],
        }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    useAppStore.setState({
      isConnected: true,
      workingDirectory: "/repo",
      conversationId: "conv-w10app14",
      commandPaletteOpen: true,
      conversations: [],
      slashCommands: [],
    });

    const view = render(<CommandPalette />);
    const dialog = screen.getByRole("dialog", { name: "命令面板" });

    // Switch to Code scope and verify code search results render
    fireEvent.click(within(dialog).getByRole("tab", { name: "代码" }));
    fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "tokenMatch" } });
    expect(await within(dialog).findByText("src/app.ts:12")).toBeTruthy();

    // Switch to Images scope and verify only image assets appear
    fireEvent.click(within(dialog).getByRole("tab", { name: "图像" }));
    fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "diagram" } });
    expect(await within(dialog).findByRole("option", { name: /diagram\.png/ })).toBeTruthy();
    expect(within(dialog).queryByRole("option", { name: /app\.ts/ })).toBeNull();

    // Run a query in Actions scope to persist a recent search
    fireEvent.click(within(dialog).getByRole("tab", { name: "命令" }));
    fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "设置" } });
    fireEvent.click(within(dialog).getByRole("option", { name: /打开设置/ }));

    // Reopen with empty query -> Recent searches bar displays saved term and supports fill + clear
    act(() => useAppStore.setState({ commandPaletteOpen: true }));
    const reopened = await screen.findByRole("dialog", { name: "命令面板" });
    const recentStrip = within(reopened).getByTestId("command-palette-recent-searches");
    fireEvent.click(within(recentStrip).getByRole("button", { name: "设置" }));
    expect((within(reopened).getByRole("combobox") as HTMLInputElement).value).toBe("设置");

    fireEvent.change(within(reopened).getByRole("combobox"), { target: { value: "" } });
    fireEvent.click(within(reopened).getByRole("button", { name: "清除最近搜索" }));
    expect(within(reopened).queryByTestId("command-palette-recent-searches")).toBeNull();
    view.unmount();
  });

  it("AUDIT261205-FE-016: surfaces cross-host desktop worker hits in CommandPalette and opens target remote host on selection", async () => {
    const openConnection = vi.fn(async () => {});
    const workerQuery = vi.fn(async () => ({
      query: "terraform",
      results: [
        {
          hostId: "ssh-ops",
          hostKind: "ssh",
          hostName: "Ops Bastion",
          threadId: "remote-ops-42",
          title: "Terraform State Plan",
          snippet: "terraform apply prod cluster",
          updatedAt: Date.parse("2026-12-05T15:00:00Z"),
          archived: false,
        },
      ],
      total: 1,
      hasMore: false,
      nextOffset: null,
      cancelled: false,
    }));
    const onChunk = vi.fn(() => () => {});
    const switchSpy = vi.fn();
    const originalSwitch = useAppStore.getState().requestConversationSwitch;
    const prevRuntime = window.__MINICODE_RUNTIME__;
    window.__MINICODE_RUNTIME__ = {
      ...(prevRuntime ?? {}),
      desktop: {
        ...(prevRuntime?.desktop ?? {}),
        chatSearch: { query: workerQuery, onChunk },
        connections: { open: openConnection },
      } as never,
    };

    try {
      useAppStore.setState({
        isConnected: true,
        conversationId: "local-active",
        commandPaletteOpen: true,
        conversations: [],
        slashCommands: [],
        requestConversationSwitch: switchSpy,
      });

      render(<CommandPalette />);
      const dialog = screen.getByRole("dialog", { name: "命令面板" });
      fireEvent.click(within(dialog).getByRole("tab", { name: "聊天" }));
      fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "terraform" } });

      const remoteOption = await within(dialog).findByRole("option", { name: /Terraform State Plan/ });
      expect(remoteOption.textContent).toContain("Ops Bastion");

      fireEvent.click(remoteOption);
      await waitFor(() => expect(openConnection).toHaveBeenCalledWith("ssh-ops"));
      expect(switchSpy).not.toHaveBeenCalled();
    } finally {
      window.__MINICODE_RUNTIME__ = prevRuntime;
      useAppStore.setState({ requestConversationSwitch: originalSwitch });
    }
  });
});
