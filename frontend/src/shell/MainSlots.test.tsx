/* @vitest-environment jsdom */

import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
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

vi.mock("../chat/ChatPane", () => ({
  ChatPane: () => {
    const owner = useAppStore((state) => state.conversationId);
    return <div data-testid="chat-owner-fixture" data-conversation-owner={owner}>Chat pane<textarea aria-label="Chat input" /></div>;
  },
}));

vi.mock("../panels/EditorPanel", () => ({
  EditorPanel: () => <div>Editor pane<input aria-label="Editor input" /></div>,
}));
vi.mock("../panels/file-viewer/FileViewerPanel", () => ({
  FileViewerPanel: ({ tabId, active }: { tabId: string; active: boolean }) => <div data-testid={`file-viewer-${tabId}`} data-active={active}>File {tabId}</div>,
}));

import { useAppStore } from "../stores";
import { setCodeMainChatVisible } from "./code-main-chat";
import { MainSlots } from "./MainSlots";
import { HeaderBar } from "./HeaderBar";
import { useArchivedPreviewStore } from "../chat/archived-preview-store";
import { SidebarLeft } from "./SidebarLeft";
import { __resetOpenWebInBrowserForTests, subscribeBrowserRequests } from "../chat/open-web-in-browser";

const chooseMode = (name: "代码" | "协作") => {
  fireEvent.click(screen.getByRole("button", { name: /切换模式，当前模式：/ }));
  fireEvent.click(screen.getByRole("menuitem", { name: name === "代码" ? "Code" : "MiniCode", exact: true }));
};
const expectCodeSelected = () => {
  fireEvent.click(screen.getByRole("button", { name: /切换模式，当前模式：/ }));
  expect(screen.getByRole("menuitem", { name: "Code", exact: true }).getAttribute("aria-current")).toBe("true");
  fireEvent.keyDown(screen.getByRole("menu", { name: "工作模式" }), { key: "Escape" });
};
const LayoutFixture = () => {
  const layout = useAppStore((state) => state.workbenchLayout);
  const appMode = useAppStore((state) => state.appMode);
  return <><SidebarLeft embedded /><MainSlots mode={appMode === "code" ? layout : "tabs"} forceChat={appMode !== "code"} /></>;
};

describe("MainSlots", () => {
  it("opens an explicit Home file reference without changing the current workspace or draft", async () => {
    useAppStore.setState({ conversationId: null, workingDirectory: "/home-B", draft: "Retain Home B draft", workbenchLayout: "split",
      workspaceFileTabs: [{ id: "home-A-file", owner: { scopeId: "home:/home-A", conversationId: null, executionCwd: "/home-A", browserRoot: "/home-A" },
        path: "file.ts", title: "Home A file", open: true, pinned: true, pane: "left" }],
      panelSlots: [{ id: "chat", kind: "chat" }, { id: "home-file", kind: "file", fileTabId: "home-A-file", focused: true }],
    });
    render(<MainSlots mode="split" />);
    const file = await screen.findByTestId("file-viewer-home-A-file");
    expect(file.getAttribute("data-active")).toBe("true");
    fireEvent.mouseDown(screen.getByLabelText("Chat input"));
    expect(file.getAttribute("data-active")).toBe("true");
    expect((await screen.findByRole("tab", { name: "Home A file" })).getAttribute("aria-selected")).toBe("true");
    expect(useAppStore.getState()).toMatchObject({ workingDirectory: "/home-B", draft: "Retain Home B draft" });
  });
  it("keeps the last selected auxiliary file when chatting, and hides other owners without deleting them", async () => {
    const owner = { scopeId: "conversation:owner-A", conversationId: "owner-A", executionCwd: "/a", browserRoot: "/a" };
    useAppStore.setState({ conversationId: "owner-A", workingDirectory: "/a", workbenchLayout: "split",
      editorTabs: [{ path: "unsaved.ts", content: "Keep this unsaved", original: "", language: "typescript" }],
      workspaceFileTabs: ["first", "second"].map(id => ({ id, owner, path: `${id}.ts`, title: id, open: true, pinned: false, pane: "left" as const })),
      panelSlots: [{ id: "chat", kind: "chat" }, { id: "editor", kind: "editor" },
        { id: "file-first", kind: "file", fileTabId: "first" }, { id: "file-second", kind: "file", fileTabId: "second", focused: true }],
    });
    render(<MainSlots mode="split" />);
    const second = await screen.findByTestId("file-viewer-second");
    expect(second.getAttribute("data-active")).toBe("true");
    fireEvent.mouseDown(screen.getByLabelText("Chat input"));
    expect(second.getAttribute("data-active")).toBe("true");
    expect(screen.getByTestId("file-viewer-first").getAttribute("data-active")).toBe("false");
    act(() => useAppStore.setState({ conversationId: "owner-B", workingDirectory: "/b" }));
    expect(second.getAttribute("data-active")).toBe("false");
    expect(useAppStore.getState().workspaceFileTabs).toHaveLength(2);
    expect(useAppStore.getState().editorTabs[0].content).toBe("Keep this unsaved");
  });
  let surfaceWidth = 1200;
  let notifySurfaceResize: () => void;
  beforeEach(() => {
    surfaceWidth = 1200;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, surfaceWidth, 800));
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { notifySurfaceResize = callback; }
      observe() {}
      disconnect() {}
    });
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1200,
    });
    useAppStore.setState({
      appMode: "code",
      settingsOpen: false,
      isConnected: false,
      recentWorkspaces: [],
      projectsOpen: false,
      skillsMarketplaceOpen: false,
      conversationId: null,
      pendingConversationSwitchId: null,
      conversations: [],
      panelSlots: [{ id: "main-chat", kind: "chat", label: "Chat", focused: true }],
      editorTabs: [],
      activeTabPath: null,
      contextCardCollapsed: true,
      contextCardPinned: false,
      compactPanel: null,
      workspaceFileTabs: [],
      rightPanelOpen: false,
      rightPanelExpanded: false,
      rightStackTab: "preview",
      workbenchLayout: "tabs",
      diffReview: null,
    });
  });

  afterEach(() => {
    cleanup();
    __resetOpenWebInBrowserForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("does not duplicate right side panel controls inside the workbench canvas", () => {
    render(<MainSlots />);

    expect(screen.queryByRole("button", { name: "Preview" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Activity" })).toBeNull();
    expect(screen.queryByRole("button", { name: /side panel/i })).toBeNull();
  });

  it("omits the temporary prompt from both the workbench and Code tab titles", () => {
    useAppStore.setState({ appMode: "cowork", conversationId: "private", conversations: [
      { id: "private", title: "Private prompt", ephemeral: true },
    ] });
    const { container } = render(<MainSlots />);
    expect(container.querySelector(".mc-workbench-toolbar .mc-temporary-chat-indicator")?.textContent).toBe("临时聊天");
    expect(container.innerHTML).not.toContain("Private prompt");
    act(() => useAppStore.setState({ appMode: "code", rightPanelOpen: true }));
    expect(container.innerHTML).not.toContain("Private prompt");
  });

  it("keeps the empty home canvas free of conversation-only controls", () => {
    useAppStore.setState({ conversationId: null, pendingConversationSwitchId: null });
    const { container } = render(<MainSlots />);
    expect(container.querySelector(".mc-workbench-toolbar")?.getAttribute("data-home")).toBe("true");
    expect(container.querySelector(".mc-main-surface")?.getAttribute("data-home")).toBe("true");
    expect(screen.queryByRole("button", { name: "聊天操作" })).toBeNull();
    expect(screen.queryByRole("button", { name: "切换摘要" })).toBeNull();
    expect(screen.getByRole("button", { name: "新建标签页" })).toBeTruthy();
    act(() => useAppStore.setState({ pendingConversationSwitchId: "opening-task" }));
    expect(container.querySelector(".mc-main-surface")?.hasAttribute("data-home")).toBe(false);
  });

  it("focuses the floating composer without leaving the full workspace view", () => {
    useAppStore.setState({ rightPanelOpen: true, rightPanelExpanded: true, panelSlots: [
      { id: "main-chat", kind: "chat", label: "Chat", focused: false },
      { id: "editor", kind: "editor", label: "Editor", focused: true },
    ] });
    render(<MainSlots />);
    const input = screen.getByRole("textbox", { name: "Chat input" });
    fireEvent.mouseDown(input);
    fireEvent.focus(input);
    expect(useAppStore.getState().panelSlots.find((slot) => slot.focused)?.id).toBe("main-chat");
    expect(useAppStore.getState().rightPanelExpanded).toBe(true);
    act(() => useAppStore.getState().focusPanel("editor"));
    expect(useAppStore.getState().rightPanelExpanded).toBe(false);
  });

  it("shows the active conversation title and opens the existing chat search", () => {
    useAppStore.setState({
      conversationId: "active-task",
      conversations: [{ id: "active-task", title: "Review the workspace", updatedAt: "2026-09-05" }],
    });
    const onSearch = vi.fn();
    window.addEventListener("chat:request-search", onSearch);
    render(<MainSlots mode="tabs" />);

    expect(screen.getByTitle("Review the workspace")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "搜索当前对话" }));
    expect(onSearch).toHaveBeenCalledTimes(1);
    window.removeEventListener("chat:request-search", onSearch);
  });

  it("shows a pending task title while preserving the canonical owner, messages, and mounted chat", () => {
    const messages = [{ id: "owner-message", role: "user" as const, content: "Owner A", timestamp: 1, artifacts: [] }];
    useAppStore.setState({ conversationId: "owner-A", messages, conversations: [
      { id: "owner-A", title: "Canonical task", updatedAt: "2026-10-05" },
      { id: "owner-B", title: "Requested task", updatedAt: "2026-10-05" },
    ] });
    render(<MainSlots mode="tabs" />);
    const chat = screen.getByTestId("chat-owner-fixture");
    act(() => useAppStore.setState({ pendingConversationSwitchId: "owner-B" }));
    expect(screen.getByTitle("Requested task")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "搜索当前对话" })).toBeNull();
    expect(screen.getByTestId("chat-owner-fixture")).toBe(chat);
    expect(chat.getAttribute("data-conversation-owner")).toBe("owner-A");
    expect(useAppStore.getState().messages).toBe(messages);
    expect(useAppStore.getState().conversationId).toBe("owner-A");
    act(() => useAppStore.setState({ pendingConversationSwitchId: null }));
    expect(screen.getByTitle("Canonical task")).toBeTruthy();
    expect(screen.getByRole("button", { name: "搜索当前对话" })).toBeTruthy();
    expect(screen.getByTestId("chat-owner-fixture")).toBe(chat);
  });

  it("toggles the floating summary and opens actual chat actions without remounting chat", async () => {
    useAppStore.setState({ conversationId: "owner-A", commandPaletteOpen: false,
      conversations: [{ id: "owner-A", title: "Chat actions", updatedAt: "2026-10-05" }],
    });
    render(<MainSlots mode="tabs" />);
    Object.defineProperty(document.querySelector('.mc-main-slot-frame[data-panel-slot-kind="chat"]'), "clientWidth", { value: 1200 });
    const chat = screen.getByTestId("chat-owner-fixture");
    const summary = screen.getByRole("button", { name: "切换摘要" });
    expect(summary.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(summary);
    expect(summary.getAttribute("aria-pressed")).toBe("true");
    expect(useAppStore.getState()).toMatchObject({ contextCardCollapsed: false, rightStackTab: "preview", rightPanelOpen: false, conversationId: "owner-A" });
    fireEvent.click(summary);
    expect(useAppStore.getState().contextCardCollapsed).toBe(true);
    fireEvent.click(await screen.findByRole("button", { name: "聊天操作" }));
    expect(screen.getByRole("menuitem", { name: "重命名" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "复制" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "导出会话树" })).toBeNull();
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    expect(screen.getByTestId("chat-owner-fixture")).toBe(chat);
    expect(chat.getAttribute("data-conversation-owner")).toBe("owner-A");
  });

  it("uses the actual sidebar mode menu while retaining the chat and editor trees", async () => {
    useAppStore.setState({
      panelSlots: [
        { id: "main-chat", kind: "chat", label: "Chat", focused: true },
        { id: "main-editor", kind: "editor", label: "File", focused: false },
      ],
    });
    render(<LayoutFixture />);
    chooseMode("代码");
    expectCodeSelected();
    expect(useAppStore.getState().panelSlots.find((slot) => slot.focused)?.kind).toBe("editor");
    await screen.findByText("Editor pane");
    chooseMode("协作");
    expect(screen.getByText("Chat pane").closest<HTMLElement>('[data-panel-slot-kind="chat"]')?.style.display).toBe("flex");
    expect(screen.queryByRole("tablist", { name: "主工作区" })).toBeNull();
    expect(screen.queryByRole("tablist", { name: "工作模式" })).toBeNull();
  });

  it("shows chat and an opened editor side by side on wide workbench windows", async () => {
    useAppStore.setState({
      panelSlots: [
        { id: "main-chat", kind: "chat", label: "Chat", focused: false, size: 1 },
        { id: "editor-readme", kind: "editor", label: "README.md", focused: true, size: 1 },
      ],
      editorTabs: [{ id: "editor-fixture-1", path: "README.md", content: "", original: "", loading: false, error: null }],
      activeTabPath: "README.md",
    });

    render(<MainSlots />);

    const editorPane = await screen.findByText("Editor pane");
    const chatPane = screen.getByText("Chat pane");
    expect(editorPane).toBeTruthy();
    expect(chatPane).toBeTruthy();
    expect(editorPane.closest<HTMLElement>('[data-panel-slot-kind="editor"]')!.style.order).toBe("0");
    expect(chatPane.closest<HTMLElement>('[data-panel-slot-kind="chat"]')!.style.order).toBe("1");
    expect(screen.getByRole("separator", { name: "调整主面板宽度" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "对话" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "README.md" })).toBeNull();
    expect(useAppStore.getState().panelSlots.some((slot) => slot.kind === "editor")).toBe(true);
    const handle = screen.getByRole("separator", { name: "调整主面板宽度" });
    expect(handle.getAttribute("aria-valuenow")).toBe("50");
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect((useAppStore.getState().panelSlots[1].size ?? 0)).toBeGreaterThan(1);
    fireEvent.keyDown(handle, { key: "Enter" });
    expect(useAppStore.getState().panelSlots[0].size).toBeCloseTo(useAppStore.getState().panelSlots[1].size ?? 0, 5);
  });

  it("keeps compact Code on the editor and switches to chat through the sidebar brand menu", async () => {
    surfaceWidth = 700;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 700,
    });
    useAppStore.setState({
      panelSlots: [
        { id: "main-chat", kind: "chat", label: "Chat", focused: false, size: 1 },
        { id: "editor-readme", kind: "editor", label: "README.md", focused: true, size: 1 },
      ],
      editorTabs: [{ id: "editor-fixture-2", path: "README.md", content: "", original: "", loading: false, error: null }],
      activeTabPath: "README.md",
    });

    render(<LayoutFixture />);

    expect(await screen.findByText("Editor pane")).toBeTruthy();
    expect(screen.getByText("Chat pane").closest<HTMLElement>('[data-panel-slot-kind="chat"]')?.style.display).toBe("none");
    expect(screen.getByRole("button", { name: /切换模式，当前模式：/ })).toBeTruthy();
    expect(screen.queryByRole("tablist", { name: "主工作区" })).toBeNull();
    chooseMode("协作");

    expect(screen.getByText("Chat pane")).toBeTruthy();
    expect(screen.getByText("Editor pane").closest<HTMLElement>('[data-panel-slot-kind="editor"]')?.style.display).toBe("none");
    expect(useAppStore.getState().panelSlots.some((slot) => slot.kind === "editor")).toBe(true);
  });

  it("retains a visited empty editor while the chat is in front", async () => {
    useAppStore.setState({ appMode: "code", editorTabs: [], panelSlots: [
      { id: "main-chat", kind: "chat", focused: false, size: 1 },
      { id: "main-editor", kind: "editor", focused: true, size: 1 },
    ] });
    render(<LayoutFixture />);
    const input = await screen.findByRole("textbox", { name: "Editor input" });
    fireEvent.change(input, { target: { value: "unfinished file search" } });
    chooseMode("协作");
    expect(input.isConnected).toBe(true);
    expect(screen.queryByRole("textbox", { name: "Editor input" })).toBeNull();
    expect(useAppStore.getState().editorTabs).toHaveLength(0);
    chooseMode("代码");
    expect(screen.getByRole("textbox", { name: "Editor input" })).toBe(input);
    expect((input as HTMLInputElement).value).toBe("unfinished file search");
  });

  it("adapts to sidebar space without changing the split preference or remounting either panel", async () => {
    useAppStore.setState({
      workbenchLayout: "split",
      panelSlots: [
        { id: "main-chat", kind: "chat", focused: true, size: 0.8 },
        { id: "main-editor", kind: "editor", focused: false, size: 1.2 },
      ],
      editorTabs: [{ id: "responsive-file", path: "src/main.ts", content: "unsaved", original: "disk", loading: false }],
      activeTabPath: "src/main.ts",
      draft: "Keep this question",
    });
    render(<LayoutFixture />);
    const editor = await screen.findByText("Editor pane");
    const chat = screen.getByText("Chat pane");
    const chatFrame = chat.closest<HTMLElement>('[data-panel-slot-kind="chat"]')!;
    expect(screen.getByRole("separator", { name: "调整主面板宽度" })).toBeTruthy();

    act(() => screen.getByRole("textbox", { name: "Editor input" }).focus());
    expect(useAppStore.getState().panelSlots.find((slot) => slot.focused)?.kind).toBe("editor");
    act(() => { surfaceWidth = 760; notifySurfaceResize(); });
    expect(window.innerWidth).toBe(1200);
    expect(chatFrame.style.display).toBe("none");
    expectCodeSelected();
    expect(screen.queryByRole("separator", { name: "调整主面板宽度" })).toBeNull();
    expect(useAppStore.getState().workbenchLayout).toBe("split");

    act(() => useAppStore.getState().focusPanel("main-chat"));
    expect(chatFrame.style.display).toBe("flex");
    expect(editor.closest<HTMLElement>('[data-panel-slot-kind="editor"]')?.style.display).toBe("none");
    act(() => { surfaceWidth = 1000; notifySurfaceResize(); });
    expect(chatFrame.style.display).toBe("flex");
    expect(screen.getByRole("separator", { name: "调整主面板宽度" })).toBeTruthy();
    expect(screen.getByText("Chat pane")).toBe(chat);
    expect(screen.getByText("Editor pane")).toBe(editor);
    expect(useAppStore.getState().panelSlots.map((slot) => slot.size)).toEqual([0.8, 1.2]);
    expect(useAppStore.getState().editorTabs[0].content).toBe("unsaved");
    expect(useAppStore.getState().draft).toBe("Keep this question");
  });

  it("keeps wide single-page Code on the editor and retains it behind the collaboration chat", async () => {
    useAppStore.setState({
      panelSlots: [
        { id: "main-chat", kind: "chat", label: "Chat", focused: false, size: 1 },
        { id: "main-editor", kind: "editor", label: "File", focused: true, size: 1 },
      ],
      editorTabs: [{ id: "editor-fixture-3", path: "README.md", content: "", original: "", loading: false, error: null }],
      activeTabPath: "README.md",
    });

    render(<LayoutFixture />);

    expect(await screen.findByText("Editor pane")).toBeTruthy();
    expect(screen.getByText("Chat pane").closest<HTMLElement>('[data-panel-slot-kind="chat"]')?.style.display).toBe("none");
    expect(screen.queryByRole("tablist", { name: "主工作区" })).toBeNull();
    expect(screen.queryByRole("separator", { name: "调整主面板宽度" })).toBeNull();

    chooseMode("协作");

    expect(screen.getByText("Chat pane")).toBeTruthy();
    expect(screen.getByText("Editor pane").closest<HTMLElement>('[data-panel-slot-kind="editor"]')?.style.display).toBe("none");
  });

  it("keeps the chat tree mounted when switching between Cowork chat and a Code editor", async () => {
    const messages = [{ id: "retained-owner-message", role: "user" as const, content: "Keep this chat", timestamp: 1, artifacts: [] }];
    useAppStore.setState({
      appMode: "cowork",
      conversationId: "retained-owner",
      conversations: [{ id: "retained-owner", title: "Retained task", updatedAt: "2026-10-05" }],
      messages,
      draft: "unfinished draft",
      panelSlots: [
        { id: "main-chat", kind: "chat", label: "Chat", focused: false, size: 1 },
        { id: "main-editor", kind: "editor", label: "File", focused: true, size: 1 },
      ],
      editorTabs: [{ id: "editor-fixture-4", path: "README.md", content: "", original: "", loading: false, error: null }],
      activeTabPath: "README.md",
    });

    render(<LayoutFixture />);
    const chatPane = screen.getByText("Chat pane");

    expect(screen.queryByRole("tab", { name: "文件" })).toBeNull();
    chooseMode("代码");

    const editorPane = await screen.findByText("Editor pane");
    expect(editorPane.closest<HTMLElement>('[data-panel-slot-kind="editor"]')?.style.display).toBe("flex");
    expect(chatPane.closest<HTMLElement>('[data-panel-slot-kind="chat"]')?.style.display).toBe("flex");
    expect(screen.getByText("Chat pane")).toBe(chatPane);
    expect(useAppStore.getState().appMode).toBe("code");
    expect(chatPane.getAttribute("data-conversation-owner")).toBe("retained-owner");
    expect(useAppStore.getState().messages).toBe(messages);
    expect(useAppStore.getState().draft).toBe("unfinished draft");

    chooseMode("协作");
    expect(screen.getByText("Chat pane")).toBe(chatPane);
    expect(screen.queryByRole("tab", { name: "文件" })).toBeNull();
    expect(chatPane.closest<HTMLElement>('[data-panel-slot-kind="chat"]')?.style.display).toBe("flex");
    expect(editorPane.closest<HTMLElement>('[data-panel-slot-kind="editor"]')?.style.display).toBe("none");
    expect(chatPane.getAttribute("data-conversation-owner")).toBe("retained-owner");
    expect(useAppStore.getState().messages).toBe(messages);
    expect(useAppStore.getState().draft).toBe("unfinished draft");
  });

  it("moves focus and maximization through actual panel and sidebar mode controls while retaining both trees", async () => {
    useAppStore.setState({
      appMode: "code",
      panelSlots: [
        { id: "main-chat", kind: "chat", label: "Chat", focused: false, maximized: false },
        { id: "main-editor", kind: "editor", label: "File", focused: true, maximized: true },
      ],
      editorTabs: [{ id: "editor-maximized-fixture", path: "src/main.ts", content: "draft", original: "disk", loading: false }],
      activeTabPath: "src/main.ts",
    });
    render(<LayoutFixture />);
    const editorPane = await screen.findByText("Editor pane");
    const chatPane = screen.getByText("Chat pane");
    const editorFrame = editorPane.closest<HTMLElement>('[data-panel-slot-kind="editor"]')!;
    const chatFrame = chatPane.closest<HTMLElement>('[data-panel-slot-kind="chat"]')!;
    expect(editorFrame.style.display).toBe("flex");
    expect(chatFrame.style.display).toBe("none");
    fireEvent.click(screen.getByRole("button", { name: "退出专注模式" }));
    act(() => setCodeMainChatVisible(true, { auxiliarySlotId: "main-editor" }));
    fireEvent.mouseDown(chatFrame);
    act(() => useAppStore.getState().togglePanelMaximized("main-chat"));
    expect(chatFrame.style.display).toBe("flex");
    expect(editorFrame.style.display).toBe("none");
    expect(useAppStore.getState().panelSlots).toMatchObject([
      { id: "main-chat", focused: true, maximized: true },
      { id: "main-editor", focused: false, maximized: false },
    ]);

    chooseMode("协作");
    expect(chatFrame.style.display).toBe("flex");
    chooseMode("代码");
    expect(editorFrame.style.display).toBe("flex");
    expect(chatFrame.style.display).toBe("flex");
    expect(useAppStore.getState().panelSlots).toMatchObject([
      { id: "main-chat", focused: false, maximized: false },
      { id: "main-editor", focused: true, maximized: false },
    ]);
    act(() => useAppStore.getState().togglePanelMaximized("main-editor"));
    expect(useAppStore.getState().panelSlots[1].maximized).toBe(true);
    expect(screen.getByText("Editor pane")).toBe(editorPane);
    expect(screen.getByText("Chat pane")).toBe(chatPane);
    expect(useAppStore.getState().editorTabs[0].content).toBe("draft");
  });

  it("lets the single Code editor fill the canvas even when a persisted split size is below one", () => {
    useAppStore.setState({
      panelSlots: [
        { id: "main-chat", kind: "chat", label: "Chat", focused: true, size: 0.45 },
        { id: "main-editor", kind: "editor", label: "File", focused: false, size: 1.55 },
      ],
    });

    const { container } = render(<MainSlots mode="tabs" />);

    const frame = container.querySelector<HTMLElement>('[data-panel-slot-kind="editor"]');
    expect(frame?.style.display).toBe("flex");
    expect(frame?.style.flex).toBe("1 1 0px");
  });

  it("shows the empty Code editor without restoring removed Chat and File tabs", async () => {
    useAppStore.setState({
      panelSlots: [
        { id: "main-chat", kind: "chat", label: "Chat", focused: true, size: 1 },
        { id: "main-editor", kind: "editor", label: "File", focused: false, size: 1 },
      ],
      editorTabs: [],
      activeTabPath: null,
    });

    render(<MainSlots mode="tabs" />);

    expect(screen.getByText("Chat pane")).toBeTruthy();
    expect(await screen.findByRole("textbox", { name: "Editor input" })).toBeTruthy();
    expect(screen.getByText("Chat pane").closest<HTMLElement>('[data-panel-slot-kind="chat"]')?.style.display).toBe("none");
    expect(screen.queryByRole("tablist", { name: "主工作区" })).toBeNull();
  });

  it("opens files from Cowork by switching into Code mode", () => {
    useAppStore.setState({
      appMode: "cowork",
      panelSlots: [{ id: "main-chat", kind: "chat", label: "Chat", focused: true }],
      editorOpenRequests: [],
      activeEditorPath: null,
    });

    useAppStore.getState().openEditorFile("README.md", "README.md");

    const state = useAppStore.getState();
    expect(state.appMode).toBe("code");
    expect(state.panelSlots.some((slot) => slot.kind === "chat")).toBe(true);
    expect(state.panelSlots.some((slot) => slot.kind === "editor")).toBe(true);
    expect(state.activeEditorPath).toBe("README.md");
  });

  it("retains the chat and editor while changing layout and exiting editor focus mode", async () => {
    useAppStore.setState({
      appMode: "code",
      panelSlots: [
        { id: "main-chat", kind: "chat", label: "Chat", focused: false },
        { id: "main-editor", kind: "editor", label: "File", focused: true },
      ],
      editorTabs: [{ id: "layout-buffer", path: "src/main.ts", content: "unsaved", original: "disk", loading: false }],
      activeTabPath: "src/main.ts",
    });
    render(<LayoutFixture />);
    const editor = await screen.findByText("Editor pane");
    const chat = screen.getByText("Chat pane");
    const editorFrame = editor.closest<HTMLElement>('[data-panel-slot-kind="editor"]')!;
    const chatFrame = chat.closest<HTMLElement>('[data-panel-slot-kind="chat"]')!;
    act(() => setCodeMainChatVisible(true, { auxiliarySlotId: "main-editor" }));
    expect(screen.getByRole("separator", { name: "调整主面板宽度" })).toBeTruthy();
    expect(editorFrame.style.display).toBe("flex");
    expect(chatFrame.style.display).toBe("flex");
    expect(localStorage.getItem("minicode.layout.workbench")).toBe("split");
    act(() => useAppStore.getState().togglePanelMaximized("main-editor"));
    expect(editorFrame.style.display).toBe("flex");
    expect(chatFrame.style.display).toBe("none");
    fireEvent.click(screen.getByRole("button", { name: "退出专注模式" }));
    expect(editorFrame.style.display).toBe("flex");
    expect(chatFrame.style.display).toBe("flex");
    expect(screen.getByText("Editor pane")).toBe(editor);
    expect(screen.getByText("Chat pane")).toBe(chat);
    expect(useAppStore.getState().editorTabs[0].content).toBe("unsaved");
  });

  it("returns from source to the review's actual preview page without losing the editor", async () => {
    useAppStore.setState({
      conversationId: "preview-task",
      panelSlots: [{ id: "main-chat", kind: "chat", label: "Chat" }, { id: "main-editor", kind: "editor", label: "File", focused: true }],
      editorTabs: [{ id: "preview-source", path: "src/app.ts", content: "draft", original: "disk", loading: false }],
      activeTabPath: "src/app.ts",
      diffReview: { requestId: "preview-review", conversationId: "preview-task", diff: "", files: [], status: "viewing", fileDecisions: {}, previewReturnTarget: { conversationId: "preview-task", tab: "browser", url: "http://localhost:3000/dashboard", targetId: "page-1" } },
    });
    render(<MainSlots mode="tabs" />);
    const editor = await screen.findByText("Editor pane");
    const onBrowserRequest = vi.fn();
    subscribeBrowserRequests(onBrowserRequest);
    fireEvent.click(screen.getByRole("button", { name: "返回预览" }));
    expect(onBrowserRequest).toHaveBeenCalledWith(expect.objectContaining({
      kind: "resume", conversationId: "preview-task", targetId: "page-1", url: "http://localhost:3000/dashboard",
    }));
    expect(useAppStore.getState().rightStackTab).toBe("browser");
    expect(useAppStore.getState().rightPanelOpen).toBe(true);
    expect(screen.getByText("Editor pane")).toBe(editor);
    expect(useAppStore.getState().editorTabs[0].content).toBe("draft");
  });

  it("retains chat reading state when entering and leaving the empty file page", async () => {
    useAppStore.setState({
      appMode: "cowork",
      panelSlots: [{ id: "main-chat", kind: "chat", label: "Chat", focused: true }, { id: "main-editor", kind: "editor", label: "File", focused: false }],
    });
    render(<LayoutFixture />);
    const chat = screen.getByText("Chat pane");
    chooseMode("代码");
    await screen.findByText("Editor pane");
    expect(screen.getByText("Chat pane")).toBe(chat);
    expect(chat.closest<HTMLElement>('[data-panel-slot-kind="chat"]')!.style.display).toBe("flex");
    chooseMode("协作");
    expect(screen.getByText("Chat pane")).toBe(chat);
    expect(chat.closest<HTMLElement>('[data-panel-slot-kind="chat"]')!.style.display).toBe("flex");
  });

  it.each(["tabs", "split"] as const)("keeps Code on the editor after chat focus and right-panel width changes (%s)", async (layout) => {
    useAppStore.setState({ workbenchLayout: layout, panelSlots: [
      { id: "main-chat", kind: "chat", focused: true, size: 1 },
      { id: "main-editor", kind: "editor", focused: false, size: 1 },
    ], editorTabs: [{ id: "keep-code-file", path: "src/main.ts", content: "retained", original: "disk", loading: false }] });
    render(<LayoutFixture />);
    const editor = await screen.findByText("Editor pane");
    const chat = screen.getByTestId("chat-owner-fixture");
    act(() => {
      useAppStore.getState().setRightStackTab("browser");
      surfaceWidth = 700;
      notifySurfaceResize();
      useAppStore.getState().focusPanel("main-chat");
    });
    expect(useAppStore.getState().appMode).toBe("code");
    expect(editor.closest<HTMLElement>('[data-panel-slot-kind="editor"]')!.style.display).toBe("flex");
    expect(chat.closest<HTMLElement>('[data-panel-slot-kind="chat"]')!.style.display).toBe("none");
    expectCodeSelected();
    expect(screen.queryByRole("tablist", { name: "主工作区" })).toBeNull();
    expect(useAppStore.getState().workbenchLayout).toBe(layout);
    expect(useAppStore.getState().editorTabs[0].content).toBe("retained");
  });

  it("opens and closes the right pane in Chat while retaining the mounted conversation", () => {
    useAppStore.setState({ appMode: "chat", rightPanelOpen: false, contextCardCollapsed: false });
    render(<MainSlots forceChat />);
    const chat = screen.getByTestId("chat-owner-fixture");
    fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: true, appMode: "chat", contextCardCollapsed: true });
    expect(screen.getByTestId("chat-owner-fixture")).toBe(chat);
    act(() => useAppStore.getState().toggleRightPanel());
    expect(screen.getByRole("button", { name: "新建标签页" })).toBeTruthy();
    expect(screen.getByTestId("chat-owner-fixture")).toBe(chat);
  });

  it("opens a narrow summary without replacing the selected right content or mounted chat", () => {
    useAppStore.setState({ appMode: "chat", conversationId: "summary-owner", rightPanelOpen: false, contextCardCollapsed: true });
    render(<MainSlots forceChat />);
    Object.defineProperty(document.querySelector('.mc-main-slot-frame[data-panel-slot-kind="chat"]'), "clientWidth", { value: 600 });
    const chat = screen.getByTestId("chat-owner-fixture");
    fireEvent.click(screen.getByRole("button", { name: "切换摘要" }));
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: false, rightStackTab: "preview", contextCardCollapsed: false });
    expect(screen.getByTestId("chat-owner-fixture")).toBe(chat);
  });

  it.each([
    { viewportWidth: 1000, initialSizes: [1, 1] as const, dragDelta: -60 },
    { viewportWidth: 1440, initialSizes: [1, 1] as const, dragDelta: -60 },
    { viewportWidth: 1800, initialSizes: [0.8, 1.6] as const, dragDelta: 110 },
  ])("maps pointer clientX delta 1:1 to visible pixel boundary at $viewportWidth px", async ({ viewportWidth, initialSizes, dragDelta }) => {
    surfaceWidth = viewportWidth;
    useAppStore.setState({
      appMode: "code",
      workbenchLayout: "split",
      rightPanelOpen: false,
      rightPanelExpanded: false,
      panelSlots: [
        { id: "main-chat", kind: "chat", label: "Chat", focused: true, size: initialSizes[0] },
        { id: "hidden-file", kind: "file", fileTabId: "nonexistent-file", size: 1 },
        { id: "main-editor", kind: "editor", label: "README.md", focused: false, size: initialSizes[1] },
      ],
      editorTabs: [{ id: "editor-1", path: "README.md", content: "Unsaved code", original: "", loading: false, error: null }],
      activeTabPath: "README.md",
    });

    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => {
      callback(0);
      return 1;
    });
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const slotId = this.dataset?.panelSlotId;
      if (slotId === "main-chat" || slotId === "main-editor") {
        const slots = useAppStore.getState().panelSlots;
        const chatSize = slots.find(s => s.id === "main-chat")!.size!;
        const editorSize = slots.find(s => s.id === "main-editor")!.size!;
        const total = chatSize + editorSize;
        const width = ((slotId === "main-chat" ? chatSize : editorSize) / total) * viewportWidth;
        return { x: 0, y: 0, top: 0, left: 0, right: width, bottom: 700, width, height: 700, toJSON: () => ({}) } as DOMRect;
      }
      return { x: 0, y: 0, top: 0, left: 0, right: viewportWidth, bottom: 800, width: viewportWidth, height: 800, toJSON: () => ({}) } as DOMRect;
    });

    render(<MainSlots />);
    await screen.findByText("Editor pane");
    const handle = screen.getByRole("separator", { name: "调整主面板宽度" }) as HTMLDivElement;
    const beforeChat = useAppStore.getState().panelSlots.find(s => s.id === "main-chat")!.size!;
    const beforeEditor = useAppStore.getState().panelSlots.find(s => s.id === "main-editor")!.size!;
    const initialBoundary = (beforeEditor / (beforeChat + beforeEditor)) * viewportWidth;

    fireEvent.pointerDown(handle, { pointerId: 1, clientX: initialBoundary });
    expect(document.body.style.cursor).toBe("col-resize");
    expect(document.body.style.userSelect).toBe("none");
    const moveEvent = new Event("pointermove");
    Object.assign(moveEvent, { pointerId: 1, clientX: initialBoundary + dragDelta });
    act(() => { window.dispatchEvent(moveEvent); });
    const upEvent = new Event("pointerup");
    Object.assign(upEvent, { pointerId: 1, clientX: initialBoundary + dragDelta });
    act(() => { window.dispatchEvent(upEvent); });

    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");

    const afterChat = useAppStore.getState().panelSlots.find(s => s.id === "main-chat")!.size!;
    const afterEditor = useAppStore.getState().panelSlots.find(s => s.id === "main-editor")!.size!;
    const finalBoundary = (afterEditor / (afterChat + afterEditor)) * viewportWidth;
    expect(finalBoundary - initialBoundary).toBeCloseTo(dragDelta, 2);
    expect(afterChat + afterEditor).toBeCloseTo(beforeChat + beforeEditor, 5);
    expect(useAppStore.getState().editorTabs[0].content).toBe("Unsaved code");

    fireEvent.pointerDown(handle, { pointerId: 2, clientX: finalBoundary });
    const extremeMove = new Event("pointermove");
    Object.assign(extremeMove, { pointerId: 2, clientX: finalBoundary - viewportWidth });
    act(() => { window.dispatchEvent(extremeMove); });
    const cancelEvent = new Event("pointercancel");
    Object.assign(cancelEvent, { pointerId: 2, clientX: finalBoundary - viewportWidth });
    act(() => { window.dispatchEvent(cancelEvent); });
    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");
    const clampedChat = useAppStore.getState().panelSlots.find(s => s.id === "main-chat")!.size!;
    const clampedEditor = useAppStore.getState().panelSlots.find(s => s.id === "main-editor")!.size!;
    expect(clampedEditor).toBeCloseTo(0.45, 5);
    expect(clampedChat + clampedEditor).toBeCloseTo(beforeChat + beforeEditor, 5);
    rafSpy.mockRestore();
    rectSpy.mockRestore();
  });
});

it("moves the native overflow to the named title without exposing the previous owner during archived previews", async () => {
  useAppStore.setState({ appMode: "cowork", conversationId: "blank-title", pendingConversationSwitchId: null,
    conversations: [{ id: "blank-title", title: "", updatedAt: "today", workspaceRoot: "/a/project" }], activeConversationDraftId: null,
    messages: [], panelSlots: [{ id: "chat", kind: "chat", focused: true }], rightPanelOpen: false,
    rightPanelExpanded: false, settingsOpen: false, projectsOpen: false });
  function NativeWorkbench() {
    const [actions, setActions] = useState<HTMLDivElement | null>(null);
    return <>
      <HeaderBar nativeTitlebar showConversationTitle chatActionsRef={setActions} leftPanelAvailable leftPanelOpen
        rightPanelAvailable rightPanelOpen={false} onToggleLeftPanel={() => {}} onToggleRightPanel={() => {}} />
      <MainSlots forceChat titlebarActions={actions} />
    </>;
  }
  const view = render(<NativeWorkbench />);
  const overflow = () => screen.queryByRole("button", { name: "聊天操作" });
  const title = () => view.container.querySelector("button.mc-header-thread-title");
  try {
    expect(await screen.findByRole("button", { name: "聊天操作" })).toBeTruthy();
    expect(title()).toBeNull();
    act(() => useAppStore.setState(state => ({ conversations: [{ ...state.conversations[0], title: "Named chat" }] })));
    const trigger = await screen.findByRole("button", { name: "Named chat" });
    expect(title()).toBe(trigger);
    expect(overflow()).toBeNull();
    fireEvent.click(trigger);
    expect(screen.getByRole("menuitem", { name: "重命名" })).toBeTruthy();
    act(() => useArchivedPreviewStore.setState({ conversation: { id: "old", title: "Archive", archived: true, updatedAt: "today" } }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(overflow()).toBeNull();
    expect(title()).toBeNull();
    expect(view.container.querySelector(".mc-header-thread-title-text")?.textContent).toBe("Archive");
    expect(view.container.querySelector(".mc-header-thread-project")).toBeNull();
    act(() => useAppStore.setState(state => ({ conversations: [{ ...state.conversations[0], title: "   " }] })));
    expect(overflow()).toBeNull();
    act(() => useArchivedPreviewStore.setState({ conversation: null }));
    expect(await screen.findByRole("button", { name: "聊天操作" })).toBeTruthy();
    act(() => useAppStore.setState({ conversationId: null }));
    expect(title()).toBeNull();
    expect(overflow()).toBeNull();
  } finally {
    view.unmount();
    useArchivedPreviewStore.setState({ conversation: null });
  }
});

it("FE-CODE-WORKSPACE-EMPTY-TOOLBAR-70: eliminates the extra 70px toolbar under native titlebar across empty, open, focused, and split Code states", async () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 1280, 748));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
  useAppStore.setState({
    appMode: "code",
    workbenchLayout: "split",
    conversationId: "native-toolbar-conv",
    conversations: [{ id: "native-toolbar-conv", title: "Code session", updatedAt: "today" }],
    panelSlots: [
      { id: "main-chat", kind: "chat", label: "Chat", focused: false, size: 1 },
      { id: "main-editor", kind: "editor", label: "File", focused: true, size: 1.4 },
    ],
    editorTabs: [],
    activeTabPath: null,
    rightPanelOpen: false,
    rightPanelExpanded: false,
    diffReview: {
      requestId: "r-preview",
      conversationId: "native-toolbar-conv",
      diff: "",
      files: [],
      status: "viewing",
      fileDecisions: {},
      previewReturnTarget: { conversationId: "native-toolbar-conv", tab: "preview", url: "http://127.0.0.1:4100/" },
    },
  });
  const portalHost = document.createElement("div");
  portalHost.className = "mc-header-chat-actions";
  document.body.append(portalHost);
  const NativeFixture = () => {
    const layout = useAppStore((s) => s.workbenchLayout);
    return <MainSlots mode={layout} titlebarActions={portalHost} />;
  };
  const view = render(<NativeFixture />);
  try {
    await screen.findByText("Editor pane");
    expect(view.container.querySelector(".mc-workbench-toolbar")).toBeNull();
    // W10FW2-06: Code macOS titlebar omits duplicate Columns2/Maximize2 controls while keeping previewReturnTarget.
    expect(portalHost.querySelector('[aria-label="切换为单页显示"]')).toBeNull();
    expect(portalHost.querySelector('[aria-label="专注当前面板"]')).toBeNull();
    expect(portalHost.querySelector('[aria-label="返回预览"]')).toBeTruthy();

    // Open file, maximize focus, restore, and switch single/split: extra toolbar never appears.
    act(() => useAppStore.setState({
      editorTabs: [{ id: "e1", path: "app.ts", content: "export {}", original: "export {}", loading: false }],
      activeTabPath: "app.ts",
    }));
    expect(view.container.querySelector(".mc-workbench-toolbar")).toBeNull();

    act(() => useAppStore.getState().togglePanelMaximized("main-editor"));
    expect(view.container.querySelector(".mc-workbench-toolbar")).toBeNull();
    expect(portalHost.querySelector('[aria-label="退出专注模式"]')).toBeTruthy();
    expect(portalHost.querySelector('[aria-label="打开工具面板"]')).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "退出专注模式" }));
    expect(view.container.querySelector(".mc-workbench-toolbar")).toBeNull();

    act(() => setCodeMainChatVisible(false, { auxiliarySlotId: "main-editor" }));
    expect(view.container.querySelector(".mc-workbench-toolbar")).toBeNull();
    expect(useAppStore.getState().workbenchLayout).toBe("tabs");
    act(() => setCodeMainChatVisible(true, { auxiliarySlotId: "main-editor" }));
    expect(view.container.querySelector(".mc-workbench-toolbar")).toBeNull();
    expect(useAppStore.getState().workbenchLayout).toBe("split");
  } finally {
    view.unmount();
    portalHost.remove();
  }

  // W10FW2-06: Non-native desktop Code mode omits the redundant 36px .mc-workbench-toolbar when no compact/focus strip is needed.
  act(() => useAppStore.setState({ diffReview: null }));
  const nonNative = render(<MainSlots mode="split" />);
  try {
    await screen.findByText("Editor pane");
    expect(nonNative.container.querySelector(".mc-workbench-toolbar")).toBeNull();
  } finally {
    nonNative.unmount();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("FE-CODE-PRIMARY-CHAT-RIGHT-PANE: places main chat to the right of editor, preserves chat across right tool tabs, and supports narrow switching", async () => {
  const resizeListeners: Array<() => void> = [];
  let surfaceWidth = 1280;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, surfaceWidth, 740));
  vi.stubGlobal("ResizeObserver", class {
    constructor(cb: () => void) { resizeListeners.push(cb); }
    observe() {}
    disconnect() {}
  });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });

  const messages = [{ id: "m1", role: "user" as const, content: "Fix layout", timestamp: 1, artifacts: [] }];
  useAppStore.setState({
    appMode: "code",
    workbenchLayout: "split",
    conversationId: "code-main-conv",
    conversations: [{ id: "code-main-conv", title: "Coding Thread", updatedAt: "today" },
      { id: "private", title: "Temporary recent", ephemeral: true, updatedAt: "today" }],
    messages,
    draft: "Retain coding prompt draft",
    rightPanelOpen: false,
    rightPanelExpanded: false,
    rightStackTab: "tasks",
    panelSlots: [
      { id: "main-chat", kind: "chat", label: "Chat", focused: false, size: 1 },
      { id: "main-editor", kind: "editor", label: "app.ts", focused: true, size: 1.4 },
    ],
    editorTabs: [{ id: "tab-app", path: "app.ts", content: "const a = 1;", original: "const a = 1;", loading: false }],
    activeTabPath: "app.ts",
  });

  const CodeMainFixture = () => {
    const layout = useAppStore((s) => s.workbenchLayout);
    const rightOpen = useAppStore((s) => s.rightPanelOpen);
    return <MainSlots mode={layout} rightSidebarInline={rightOpen} />;
  };

  const view = render(<CodeMainFixture />);
  try {
    const editor = await screen.findByText("Editor pane");
    const chat = screen.getByTestId("chat-owner-fixture");
    const editorFrame = editor.closest<HTMLElement>('[data-panel-slot-kind="editor"]')!;
    const chatFrame = chat.closest<HTMLElement>('[data-panel-slot-kind="chat"]')!;

    // Editor on left (order 0), primary coding chat on right (order 1) with shared owner & draft.
    expect(editorFrame.style.display).toBe("flex");
    expect(editorFrame.style.order).toBe("0");
    expect(chatFrame.style.display).toBe("flex");
    expect(chatFrame.style.order).toBe("1");
    expect(chat.getAttribute("data-conversation-owner")).toBe("code-main-conv");
    const header = chatFrame.querySelector(".mc-code-chat-header")!;
    expect(header.textContent).toContain("Coding Thread");
    expect(screen.queryByRole("button", { name: "打开工具面板" })).toBeNull();
    expect(screen.queryByRole("button", { name: "进入完整视图" })).toBeNull();
    // W10VSC-09: History dropdown lists recent chats and switches conversation on click
    fireEvent.click(screen.getByRole("button", { name: "历史对话" }));
    expect(screen.getByRole("menu", { name: "历史对话" })).toBeTruthy();
    expect(screen.queryByText("Temporary recent")).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu", { name: "历史对话" }), { key: "Escape" });

    // Maximize and restore via store action without unmounting ChatPane.
    act(() => useAppStore.getState().togglePanelMaximized("main-chat"));
    expect(editorFrame.style.display).toBe("none");
    expect(chatFrame.style.display).toBe("flex");
    expect(screen.getByTestId("chat-owner-fixture")).toBe(chat);

    act(() => useAppStore.getState().togglePanelMaximized("main-chat"));
    expect(editorFrame.style.display).toBe("flex");
    expect(chatFrame.style.display).toBe("flex");

    // Close and reopen primary chat via code chat header + Code chat visibility helper.
    fireEvent.click(screen.getByRole("button", { name: "关闭主聊天" }));
    expect(useAppStore.getState().workbenchLayout).toBe("tabs");
    expect(chatFrame.style.display).toBe("none");
    act(() => setCodeMainChatVisible(true, { auxiliarySlotId: "main-editor", preserveFocus: true }));
    expect(useAppStore.getState().workbenchLayout).toBe("split");
    expect(chatFrame.style.display).toBe("flex");
    expect(screen.getByTestId("chat-owner-fixture")).toBe(chat);

    // Switching to right-side tool panel (diff) yields right space while retaining mounted chat,
    // and closing tool panel restores right primary chat with quick-return badge.
    act(() => useAppStore.getState().setRightStackTab("diff"));
    expect(editorFrame.style.display).toBe("flex");
    expect(chatFrame.style.display).toBe("none");
    expect(chat.isConnected).toBe(true);

    act(() => useAppStore.getState().toggleRightPanel());
    expect(chatFrame.style.display).toBe("flex");
    expect(chatFrame.style.order).toBe("1");
    expect(screen.getByRole("button", { name: "变更" })).toBeTruthy();

    // Below 900px compact breakpoint, user can explicitly toggle between editor and main chat.
    act(() => {
      surfaceWidth = 760;
      resizeListeners.forEach((cb) => cb());
    });
    expect(editorFrame.style.display).toBe("flex");
    expect(chatFrame.style.display).toBe("none");
    fireEvent.click(screen.getByRole("button", { name: "切换到主聊天" }));
    expect(chatFrame.style.display).toBe("flex");
    expect(editorFrame.style.display).toBe("none");
    expect(useAppStore.getState().workbenchLayout).toBe("split");

    fireEvent.click(screen.getByRole("button", { name: "切换到编辑器" }));
    expect(editorFrame.style.display).toBe("flex");
    expect(chatFrame.style.display).toBe("none");

    act(() => {
      surfaceWidth = 1280;
      resizeListeners.forEach((cb) => cb());
    });
    expect(editorFrame.style.display).toBe("flex");
    expect(chatFrame.style.display).toBe("flex");
    expect(screen.getByTestId("chat-owner-fixture")).toBe(chat);
    expect(useAppStore.getState().draft).toBe("Retain coding prompt draft");
  } finally {
    view.unmount();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("keeps Git actions out of the main chat toolbar while retaining its summary entry", () => {
  useAppStore.setState({ appMode: "cowork", conversationId: "source-header", workingDirectory: "/workspace/repo",
    workspaceGit: { branch: "main", isWorktree: false, currentPath: "/workspace/repo" },
    conversations: [{ id: "source-header", title: "Source header", updatedAt: "2026-12-08" }],
    panelSlots: [{ id: "main-chat", kind: "chat", label: "Chat", focused: true }],
  });
  const host = document.createElement("div");
  document.body.append(host);
  const view = render(<MainSlots mode="tabs" forceChat titlebarActions={host} />);
  try {
    expect(host.querySelector('[data-testid="header-git-actions-button"]')).toBeNull();
    expect(screen.getByRole("button", { name: "切换摘要" }).closest(".mc-main-slots")).toBeNull();
    expect(host.contains(screen.getByRole("button", { name: "切换摘要" }))).toBe(true);
    view.rerender(<MainSlots mode="tabs" forceChat />);
    expect(screen.queryByTestId("header-git-actions-button")).toBeNull();
    expect(screen.getByRole("button", { name: "切换摘要" })).toBeTruthy();
  } finally { view.unmount(); host.remove(); }
});

// The unmounted main-chat header Git menu component was removed after confirming
// zero production mounts (see NOTICE.source-main-chat-actions). Its unmounted
// trigger/dropdown chrome assertions are retired; live Git delivery action
// availability and non-Git hiding (W10FW2-05) are asserted against the live
// GitDelivery panel below.
it("migrates live Git delivery actions and non-Git hiding onto GitDelivery (W10FW2-05)", async () => {
  const { GitDelivery } = await import("../panels/GitDelivery");
  const preferences = {
    branch_prefix: "codex/",
    always_force_push: false,
    create_draft_pull_requests: true,
    pull_request_merge_method: "merge" as const,
    commit_instructions: "",
    pull_request_instructions: "",
  };
  let isGitRepo = true;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/workspace/git/delivery")) {
      return Response.json(isGitRepo
        ? {
            is_git_repo: true,
            branch: "main",
            repo_root: "/workspace/repo",
            remotes: ["origin"],
            upstream: "origin/main",
            commits: [],
            detached: false,
            github: { eligible: true, available: true, authenticated: true, host: "github.com", message: "" },
            preferences,
          }
        : {
            is_git_repo: false,
            branch: "",
            repo_root: "/workspace/repo",
            remotes: [],
            upstream: "",
            commits: [],
            detached: false,
            preferences,
          });
    }
    return Response.json({});
  }));
  useAppStore.setState({
    appMode: "cowork",
    conversationId: "conv-git",
    workingDirectory: "/workspace/repo",
    workspaceGit: { branch: "main", isWorktree: false, currentPath: "/workspace/repo" },
    conversations: [{ id: "conv-git", title: "Git task", updatedAt: "2026-12-04" }],
  });
  const view = render(<GitDelivery workspaceRoot="/workspace/repo" stagedCount={1} onChanged={() => {}} />);
  try {
    expect(await screen.findByRole("button", { name: "提交已暂存的 1 个文件" })).toBeTruthy();
    fireEvent.click(screen.getByText("分支与推送", { selector: "summary" }));
    expect(screen.getByRole("button", { name: "切换 / 新建分支…" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "推送", exact: true })).toBeTruthy();
    expect(screen.getByText("创建草稿 PR", { selector: "summary" })).toBeTruthy();

    // Non-Git directory hides push, branch switcher, and PR creation controls (W10FW2-05).
    isGitRepo = false;
    view.rerender(<GitDelivery workspaceRoot="/workspace/repo" stagedCount={0} onChanged={() => {}} refreshKey={1} />);
    expect(await screen.findByRole("button", { name: "初始化 Git 仓库" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "推送", exact: true })).toBeNull();
    expect(screen.queryByRole("button", { name: "切换 / 新建分支…" })).toBeNull();
    expect(screen.queryByText("创建草稿 PR", { selector: "summary" })).toBeNull();
  } finally {
    view.unmount();
    vi.unstubAllGlobals();
  }
});

it("W10FW2-05 (UI13-02): PullRequestsModal opens Create PR form on requestPullRequestCreate and submits create_pr / draft_pr", async () => {
  const { PullRequestsModal } = await import("../overlays/PullRequestsModal");
  const { requestPullRequestCreate } = await import("../lib/changes-panel");
  const deliveryCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/workspace/git/prs")) {
      return Response.json({ available: true, prs: [] });
    }
    if (url.includes("/api/workspace/git/branches")) {
      return Response.json({ current: "feat/pr-form", branches: ["main", "develop", "feat/pr-form"] });
    }
    if (url.includes("/api/workspace/git/delivery") && init?.method === "POST") {
      deliveryCalls.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json({ ok: true, action: "draft_pr", message: "PR created", url: "https://example.com/pr/42" });
    }
    return Response.json({});
  }));
  useAppStore.setState({
    workingDirectory: "/workspace/repo",
    workspaceGit: { branch: "feat/pr-form", isWorktree: false, currentPath: "/workspace/repo" },
  });
  requestPullRequestCreate(false);
  const view = render(<PullRequestsModal open onClose={() => {}} />);
  try {
    const form = await screen.findByTestId("pr-create-form");
    const titleInput = screen.getByPlaceholderText("概括本次变更") as HTMLInputElement;
    const bodyInput = form.querySelector<HTMLTextAreaElement>("textarea")!;
    const draftCheckbox = form.querySelector<HTMLInputElement>("input[type='checkbox']")!;
    fireEvent.change(titleInput, { target: { value: "feat: real Create PR modal" } });
    fireEvent.change(bodyInput, { target: { value: "Closes W10FW2-05." } });
    fireEvent.click(draftCheckbox);
    await vi.waitFor(() => expect(form.querySelector<HTMLButtonElement>("[type=submit]")?.disabled).toBe(false));
    fireEvent.submit(form);
    await vi.waitFor(() => expect(deliveryCalls).toHaveLength(1));
    expect(deliveryCalls[0].url).toContain("workspace_root=%2Fworkspace%2Frepo");
    expect(deliveryCalls[0].body).toMatchObject({
      action: "draft_pr",
      title: "feat: real Create PR modal",
      body: "Closes W10FW2-05.",
      base: "main",
    });
  } finally {
    view.unmount();
    vi.unstubAllGlobals();
  }
});

it("GIT-10: PullRequestsModal guards checkout with dirty-tab confirmation, refreshes Git/tree state after checkout, and prevents stale PR filter races", async () => {
  const { PullRequestsModal } = await import("../overlays/PullRequestsModal");
  let resolveOpenList!: (res: Response) => void;
  let checkoutCount = 0;
  const openPrListPromise = new Promise<Response>((resolve) => { resolveOpenList = resolve; });
  const requestGitChangesSpy = vi.fn();

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/workspace/github/prs" && url.searchParams.get("state") === "open") {
      return openPrListPromise;
    }
    if (url.pathname === "/api/workspace/github/prs" && url.searchParams.get("state") === "closed") {
      return Response.json({
        available: true,
        eligible: true,
        authenticated: true,
        items: [{ number: 99, title: "Closed PR #99", state: "CLOSED", url: "https://example.com/pr/99", headRefName: "feat/pr-99", baseRefName: "main" }],
        message: "",
      });
    }
    if (url.pathname === "/api/workspace/github/prs/99") {
      return Response.json({ number: 99, title: "Closed PR #99", state: "CLOSED", url: "https://example.com/pr/99", headRefName: "feat/pr-99", baseRefName: "main", body: "Details" });
    }
    if (url.pathname === "/api/workspace/github/prs/99/checkout" && init?.method === "POST") {
      checkoutCount += 1;
      return Response.json({ ok: true, number: 99, output: "Switched to branch feat/pr-99" });
    }
    if (url.pathname === "/api/workspace/git/status") {
      return Response.json({ is_git_repo: true, branch: "feat/pr-99", modified: [], staged: [], untracked: [] });
    }
    return Response.json({});
  }));

  useAppStore.setState({
    workingDirectory: "/workspace/repo",
    editorTabs: [{ id: "dirty-1", path: "src/app.ts", content: "dirty", original: "clean", loading: false }],
    fileTreeVersion: 1,
    gitOverviewInvalidation: { workspaceRoot: "", version: 0 },
    requestGitChanges: requestGitChangesSpy,
  });

  const view = render(<PullRequestsModal open onClose={() => {}} />);
  try {
    // Switch filter to "closed" while "open" list request is still in-flight -> stale "open" response must NOT overwrite "closed" items
    fireEvent.click(screen.getByRole("tab", { name: "已关闭" }));
    expect((await screen.findAllByText(/Closed PR #99/)).length).toBeGreaterThanOrEqual(1);

    resolveOpenList(Response.json({
      available: true,
      eligible: true,
      authenticated: true,
      items: [{ number: 1, title: "Stale Open PR #1", state: "OPEN", url: "https://example.com/pr/1", headRefName: "feat/stale", baseRefName: "main" }],
      message: "",
    }));
    await act(async () => {});
    expect(screen.queryByText(/Stale Open PR #1/)).toBeNull();
    expect(screen.getAllByText(/Closed PR #99/).length).toBeGreaterThanOrEqual(1);

    // Checkout shows dirty-tab confirmation dialog first; confirming runs checkout and refreshes Git branch, changes, overview, and file tree
    fireEvent.click(await screen.findByRole("button", { name: "检出分支" }));
    expect(await screen.findByText(/检测到未保存修改/)).toBeTruthy();
    expect(checkoutCount).toBe(0);
    const confirmBtns = screen.getAllByRole("button", { name: "检出分支" });
    fireEvent.click(confirmBtns[confirmBtns.length - 1]);

    await vi.waitFor(() => expect(checkoutCount).toBe(1));
    await vi.waitFor(() => expect(requestGitChangesSpy).toHaveBeenCalled());
    expect(useAppStore.getState().workspaceGit?.branch).toBe("feat/pr-99");
    expect(useAppStore.getState().fileTreeVersion).toBe(2);
    expect(useAppStore.getState().gitOverviewInvalidation.version).toBe(1);

    // Late fetchWorkspaceGitStatus after workspace switched must NOT overwrite the new workspace's workspaceGit
    let resolveLateStatus!: (res: Response) => void;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/workspace/github/prs") {
        return Response.json({ available: true, eligible: true, authenticated: true, items: [], message: "" });
      }
      if (url.pathname === "/api/workspace/github/prs/99/checkout" && init?.method === "POST") {
        return Response.json({ ok: true, number: 99, output: "ok" });
      }
      if (url.pathname === "/api/workspace/git/status") {
        return new Promise<Response>((resolve) => { resolveLateStatus = resolve; });
      }
      return Response.json({});
    }));
    fireEvent.click(await screen.findByRole("button", { name: "检出分支" }));
    const confirmBtns2 = await screen.findAllByRole("button", { name: "检出分支" });
    fireEvent.click(confirmBtns2[confirmBtns2.length - 1]);
    await vi.waitFor(() => expect(resolveLateStatus).toBeTypeOf("function"));

    act(() => {
      useAppStore.setState({
        workingDirectory: "/workspace/other-repo",
        workspaceGit: { branch: "other-main", isWorktree: false, currentPath: "/workspace/other-repo" },
      });
    });
    resolveLateStatus(Response.json({ is_git_repo: true, branch: "stale-pr-branch", modified: [], staged: [], untracked: [] }));
    await act(async () => {});
    expect(useAppStore.getState().workspaceGit?.branch).toBe("other-main");
  } finally {
    view.unmount();
    vi.unstubAllGlobals();
  }
});
