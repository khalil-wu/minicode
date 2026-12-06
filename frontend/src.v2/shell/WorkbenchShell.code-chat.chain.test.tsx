/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceFileOwner } from "../stores/types";

const mocks = vi.hoisted(() => ({
  pickDirectory: vi.fn(), tree: vi.fn(), chatMount: vi.fn(), chatUnmount: vi.fn(), send: vi.fn(),
  preferences: { showBottomPanel: false, fileOpenTargets: [], workspaceOpenTargets: [], fileOpenTarget: "minicode", fileOpenTargetPerPath: {} },
}));

vi.mock("../desktop/runtime", async load => ({
  ...await load<typeof import("../desktop/runtime")>(),
  isDesktop: () => true,
  desktop: () => ({ platformInfo: { platform: "darwin" },
    windowControls: { minimize: vi.fn(), maximize: vi.fn(), close: vi.fn(),
      getState: async () => ({ isMaximized: false }), onStateChanged: () => () => {} },
    preferences: { initializeSidebarWidth: async () => 320, get: async () => mocks.preferences,
      getTargets: async () => mocks.preferences, set: async () => mocks.preferences, onChanged: () => () => {} },
  }),
  runtime: () => ({ runtimeToken: "shell-chain-test", apiBaseUrl: "http://api.test", wsBaseUrl: "ws://api.test" }),
  getDesktopPreferences: async () => mocks.preferences,
  getDesktopPreferenceTargets: async () => mocks.preferences,
  onDesktopPreferencesChanged: () => () => {},
  pickWorkspaceDirectory: mocks.pickDirectory,
  fsListTree: async (path: string) => [{ name: "shared.ts", path: `${path}/shared.ts`, isDirectory: false, size: 20 }],
  trustWorkspace: async () => {},
}));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: mocks.preferences, error: "", update: vi.fn() }) }));
vi.mock("../hooks/useDesktopPreferenceTargets", () => ({ useDesktopPreferenceTargets: () => ({ targets: mocks.preferences }) }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "shell-session", send: mocks.send, reconnect: vi.fn() }) }));
vi.mock("../protocol/ws-outbox", async load => ({ ...await load<typeof import("../protocol/ws-outbox")>(), sendClientCommand: mocks.send }));
vi.mock("../protocol/file-workspace", async load => ({ ...await load<typeof import("../protocol/file-workspace")>(),
  readFileWorkspaceTree: mocks.tree,
  searchFileWorkspace: async () => ({ results: [] }),
  readFileWorkspaceBranches: async () => ({ is_git_repo: false, branches: [], commits: [] }),
}));
vi.mock("../composer/useComposerPlugins", () => ({ useComposerPlugins: () => ({ plugins: [], loading: false, error: "", refresh: vi.fn() }) }));
vi.mock("./BottomDock", () => ({ BottomDock: () => null }));
vi.mock("./LocalEnvironmentActions", () => ({ LocalEnvironmentActions: () => null }));
vi.mock("./ChatActionsButton", () => ({ ChatActionsButton: () => null }));
vi.mock("../panels/DiffPanel", () => ({ DiffPanel: () => <div>Changes fixture</div> }));
vi.mock("../panels/SideChatPanel", () => ({ SideChatPanel: () => <div>Side chat fixture</div> }));
vi.mock("../panels/FileViewerPanel", () => ({ FileViewerPanel: ({ tabId }: { tabId: string }) => {
  const tab = useAppStore(state => state.workspaceFileTabs.find(value => value.id === tabId));
  return <article data-testid="file-preview" data-root={tab?.owner.browserRoot}>{tab?.title}</article>;
} }));
vi.mock("../chat/ChatPane", () => ({ ChatPane: () => {
  const owner = useAppStore(state => state.conversationId);
  const draft = useAppStore(state => state.draft);
  useEffect(() => { mocks.chatMount(); return () => { mocks.chatUnmount(); }; }, []);
  return <div data-testid="main-chat" data-owner={owner}>
    <textarea data-composer-input aria-label="Main conversation draft" value={draft}
      onChange={event => useAppStore.getState().setDraft(event.target.value)} />
  </div>;
} }));
vi.mock("../panels/EditorPanel", () => ({ EditorPanel: () => {
  const open = useAppStore(state => state.editorExplorerOpen);
  const content = useAppStore(state => state.editorTabs[0]?.content ?? "");
  return <div className="mc-editor-panel">
    <aside className="mc-editor-explorer" aria-label="项目文件" style={{ display: open ? "flex" : "none" }}><FileTree /></aside>
    <textarea aria-label="Retained editor buffer" value={content}
      onChange={event => useAppStore.getState().updateTabContent("shared.ts", event.target.value)} />
  </div>;
} }));

import { useAppStore } from "../stores";
import { useFileBrowserShell } from "../panels/file-browser-state";
import { FileTree } from "./FileTree";
import { WorkbenchShell } from "./WorkbenchShell";
import { __resetOpenWebInBrowserForTests } from "../chat/openWebInBrowser";
import { closeAutomations } from "../lib/automations-navigation";

let mainWidth = 1100;
const resizeObservers = new Set<() => void>();
const frame = (kind: "chat" | "editor") => document.querySelector<HTMLElement>(`.mc-main-slot-frame[data-panel-slot-kind="${kind}"]`)!;
const headerToggle = () => screen.getByRole("banner").querySelector<HTMLButtonElement>(".mc-header-right-toggle")!;
const openTools = async () => {
  act(() => useAppStore.getState().setRightStackTab("newtab"));
  await screen.findByRole("button", { name: "文件", exact: true });
};
const browseDirectory = () => {
  fireEvent.click(screen.getByRole("button", { name: "更多工具和快捷方式选项" }));
  fireEvent.click(within(screen.getByRole("menu", { name: "更多工具和快捷方式选项" })).getByRole("button", { name: "浏览另一目录…" }));
};
const dimensions = (windowWidth: number, surfaceWidth: number, leftWidth = 0) => {
  act(() => {
    mainWidth = surfaceWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: windowWidth });
    useAppStore.setState({ leftSidebarWidth: leftWidth });
    window.dispatchEvent(new Event("resize"));
    resizeObservers.forEach(callback => callback());
  });
};
const expectChatVisible = (visible: boolean) => {
  expect(frame("chat").style.display).toBe(visible ? "flex" : "none");
  expect(headerToggle().getAttribute("aria-expanded")).toBe(String(visible));
  expect(headerToggle().getAttribute("aria-label")).toBe(visible ? "关闭右侧栏" : "打开右侧栏");
};
const expectCompactSwitch = (chatVisible: boolean) => {
  const target = chatVisible ? "切换到编辑器" : "切换到主聊天";
  const button = screen.getByRole("button", { name: target });
  expect(button.getAttribute("title")).toBe(target);
  expect(button.getAttribute("aria-pressed")).toBe(String(chatVisible));
  expect(button.querySelector(chatVisible ? 'svg[data-source-icon="code-light-16"]' : 'svg[data-source-icon="chat-bubble-light-16"]')).not.toBeNull();
  expect(button.querySelector(chatVisible ? 'svg[data-source-icon="chat-bubble-light-16"]' : 'svg[data-source-icon="code-light-16"]')).toBeNull();
  return button;
};

beforeEach(() => {
  closeAutomations();
  vi.clearAllMocks();
  resizeObservers.clear();
  mainWidth = 1100;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
  Object.defineProperty(window, "__MINICODE_RUNTIME__", { configurable: true, value: { desktop: { platformInfo: { platform: "darwin" } } } });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
    const width = this.classList.contains("mc-main-surface") || this.classList.contains("workbench-primary")
      ? mainWidth : this.classList.contains("workbench-stage") ? window.innerWidth - 52 - useAppStore.getState().leftSidebarWidth : 600;
    return new DOMRect(0, 0, width, 800);
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function () { return this.getBoundingClientRect().width; });
  vi.stubGlobal("ResizeObserver", class {
    callback: () => void;
    targets = new Set<Element>();
    constructor(callback: ResizeObserverCallback) {
      this.callback = () => callback([...this.targets].map(target => ({ target, contentRect: target.getBoundingClientRect() } as ResizeObserverEntry)), this as unknown as ResizeObserver);
      resizeObservers.add(this.callback);
    }
    observe(target: Element) { this.targets.add(target); }
    unobserve(target: Element) { this.targets.delete(target); }
    disconnect() { resizeObservers.delete(this.callback); }
  });
  mocks.tree.mockImplementation(async (owner: WorkspaceFileOwner) => ({ workspace_root: owner.browserRoot, requested_path: ".",
    entries: [{ name: "compare.ts", path: "compare.ts", is_dir: false, size_bytes: 20, modified_at: "", has_children: false }] }));
  mocks.pickDirectory.mockResolvedValue("/comparison");
  useFileBrowserShell.setState({ treeVisible: false, treeWidth: 260, animateTree: false });
  useAppStore.setState({
    appMode: "code", workbenchLayout: "split", workingDirectory: "/workspace/A",
    conversationId: "A", pendingConversationSwitchId: null,
    conversations: [{ id: "A", title: "Workspace A", updatedAt: "", executionCwd: "/workspace/A" },
      { id: "B", title: "Workspace B", updatedAt: "", executionCwd: "/workspace/B" }],
    messages: [], draft: "Unsent main draft A", attachments: [{ id: "keep", name: "keep.txt", type: "text/plain", size: 1, status: "ready" }],
    panelSlots: [{ id: "main-chat", kind: "chat", size: 0.8, focused: false }, { id: "main-editor", kind: "editor", size: 1.6, focused: true }],
    editorTabs: [{ id: "editor-A", path: "shared.ts", content: "const dirtyA = 2;", original: "const dirtyA = 1;", loading: false }],
    activeTabPath: "shared.ts", activeEditorOpenRequestId: null, editorOpenRequestId: null,
    editorExplorerOpen: true, workspaceSearchOpen: false, workspaceSearchTarget: null,
    workspaceFileTabs: [], pendingWorkspaceFileTabId: null, fileBrowserRoots: {}, fileTreeVersion: 1, fileTreeRevealRequests: [],
    rightPanelOpen: false, rightPanelExpanded: false, compactPanel: null, rightStackTab: "tasks", rightStackTabLocked: true,
    rightSidebarWidth: 430, rightSidebarWidthRatio: null, leftSidebarWidth: 0, leftSidebarExpandedWidth: 320,
    settingsOpen: false, projectsOpen: false, skillsMarketplaceOpen: false, sideChatOpen: false, focusedSubagentId: null,
    contextCardPinned: false, contextCardCollapsed: true, dockCollapsed: true, diffReview: null,
    previewArtifact: null, gitChanges: { workingTree: [], staged: [], untracked: [], loading: false }, isConnected: true, connectionPhase: "connected",
  });
});

afterEach(async () => {
  cleanup();
  __resetOpenWebInBrowserForTests();
  await vi.dynamicImportSettled();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.__MINICODE_RUNTIME__;
});

describe("Code main chat visibility across the real shell", () => {
  it("closes maximized main chat through HeaderBar and restores the retained owner, draft, buffer and selection", async () => {
    render(<WorkbenchShell />);
    const input = await screen.findByRole("textbox", { name: "Retained editor buffer" }) as HTMLTextAreaElement;
    const composer = screen.getByRole("textbox", { name: "Main conversation draft" }) as HTMLTextAreaElement;
    const chat = screen.getByTestId("main-chat");
    input.setSelectionRange(6, 12);
    composer.setSelectionRange(3, 8);
    expectChatVisible(true);
    act(() => useAppStore.getState().togglePanelMaximized("main-chat"));
    expect(frame("editor").style.display).toBe("none");
    fireEvent.click(headerToggle());
    expectChatVisible(false);
    expect(frame("editor").style.display).toBe("flex");
    expect(useAppStore.getState().panelSlots.some(slot => slot.maximized)).toBe(false);
    fireEvent.click(headerToggle());
    expectChatVisible(true);
    expect(screen.getByTestId("main-chat")).toBe(chat);
    expect(screen.getByRole("textbox", { name: "Main conversation draft" })).toBe(composer);
    expect(screen.getByRole("textbox", { name: "Retained editor buffer" })).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([6, 12]);
    expect([composer.selectionStart, composer.selectionEnd]).toEqual([3, 8]);
    expect(useAppStore.getState()).toMatchObject({ conversationId: "A", workingDirectory: "/workspace/A", draft: "Unsent main draft A",
      rightSidebarWidth: 430, editorTabs: [{ content: "const dirtyA = 2;", original: "const dirtyA = 1;" }] });
    expect(useAppStore.getState().panelSlots.map(slot => slot.size)).toEqual([0.8, 1.6]);
    expect(mocks.chatMount).toHaveBeenCalledOnce();
    expect(mocks.chatUnmount).not.toHaveBeenCalled();
  });

  it("labels and closes a main chat maximized from tabs, with local X as a positive control", async () => {
    useAppStore.setState({ workbenchLayout: "tabs" });
    render(<WorkbenchShell />);
    await screen.findByRole("textbox", { name: "Retained editor buffer" });
    act(() => useAppStore.getState().togglePanelMaximized("main-chat"));
    expectChatVisible(true);
    fireEvent.click(headerToggle());
    expectChatVisible(false);
    act(() => { useAppStore.getState().setWorkbenchLayout("split"); useAppStore.getState().togglePanelMaximized("main-chat"); });
    fireEvent.click(screen.getByRole("button", { name: "关闭主聊天" }));
    expectChatVisible(false);
    expect(useAppStore.getState().panelSlots.some(slot => slot.maximized)).toBe(false);
  });

  it.each([
    { windowWidth: 900, surfaceWidth: 848, left: 0 },
    { windowWidth: 1114, surfaceWidth: 742, left: 320 },
    { windowWidth: 841, surfaceWidth: 789, left: 0 },
    { windowWidth: 840, surfaceWidth: 788, left: 0 },
    { windowWidth: 1200, surfaceWidth: 899, left: 0 },
  ])("opens and closes the default editor pane from HeaderBar at $windowWidth/$surfaceWidth", async ({ windowWidth, surfaceWidth, left }) => {
    dimensions(windowWidth, surfaceWidth, left);
    render(<WorkbenchShell />);
    const editor = await screen.findByRole("textbox", { name: "Retained editor buffer" });
    const chat = screen.getByTestId("main-chat");
    expectChatVisible(false);
    fireEvent.click(headerToggle());
    expectChatVisible(true);
    expect(frame("editor").style.display).toBe("none");
    expect(useAppStore.getState().rightPanelOpen).toBe(false);
    fireEvent.click(headerToggle());
    expectChatVisible(false);
    expect(frame("editor").style.display).toBe("flex");
    expect(screen.getByRole("textbox", { name: "Retained editor buffer" })).toBe(editor);
    expect(screen.getByTestId("main-chat")).toBe(chat);
  });

  it("uses the exact 899/900 main-width boundary and keeps local and global switches synchronized", async () => {
    render(<WorkbenchShell />);
    await screen.findByRole("textbox", { name: "Retained editor buffer" });
    dimensions(1200, 900);
    expectChatVisible(true);
    expect(frame("editor").style.display).toBe("flex");
    expect(screen.queryByRole("button", { name: "切换到编辑器" })).toBeNull();
    // W10FW2-06: Code macOS titlebar no longer injects duplicate Columns2 split toggle.
    expect(screen.queryByRole("button", { name: "切换为单页显示" })).toBeNull();
    dimensions(1200, 899);
    expectChatVisible(false);
    fireEvent.click(expectCompactSwitch(false));
    expectChatVisible(true);
    expectCompactSwitch(true);
    fireEvent.click(headerToggle());
    expectChatVisible(false);
    fireEvent.click(headerToggle());
    expectChatVisible(true);
    fireEvent.click(expectCompactSwitch(true));
    expectChatVisible(false);
    expectCompactSwitch(false);
    dimensions(840, 788);
    expectChatVisible(false);
    dimensions(841, 789);
    expectChatVisible(false);
    dimensions(1200, 900);
    expectChatVisible(true);
  });

  it("responds to a real HeaderBar left-sidebar toggle in Code mode without changing the active file or draft", async () => {
    dimensions(1114, 1062);
    useAppStore.setState({ editorExplorerOpen: false });
    render(<WorkbenchShell />);
    const input = await screen.findByRole("textbox", { name: "Retained editor buffer" });
    expectChatVisible(true);
    fireEvent.click(screen.getByRole("button", { name: "打开左侧栏" }));
    expect(useAppStore.getState().editorExplorerOpen).toBe(true);
    dimensions(1114, 742, 0);
    expectChatVisible(false);
    fireEvent.click(headerToggle());
    expectChatVisible(true);
    expect(screen.getByTestId("main-chat").getAttribute("data-owner")).toBe("A");
    expect(input.isConnected).toBe(true);
    expect(useAppStore.getState()).toMatchObject({ workingDirectory: "/workspace/A", draft: "Unsent main draft A", activeTabPath: "shared.ts" });
  });

  it("returns from expanded Code tools to the original chat even when the main pane is narrow", async () => {
    dimensions(900, 848);
    useAppStore.setState({ rightPanelOpen: true, rightPanelExpanded: true, rightStackTab: "diff" });
    render(<WorkbenchShell />);
    const composer = await screen.findByRole("textbox", { name: "Main conversation draft" });
    fireEvent.click(screen.getByRole("button", { name: "返回主聊天" }));
    expectChatVisible(true);
    expect(frame("editor").style.display).toBe("none");
    expect(screen.getByRole("textbox", { name: "Main conversation draft" })).toBe(composer);
    expect(useAppStore.getState()).toMatchObject({ rightPanelExpanded: false, rightPanelOpen: false,
      rightStackTab: "diff", rightSidebarWidth: 430, draft: "Unsent main draft A" });
  });

  it("closes a chat that remains maximized after entering a compact main pane with its target icon", async () => {
    render(<WorkbenchShell />);
    await screen.findByRole("textbox", { name: "Retained editor buffer" });
    act(() => useAppStore.getState().togglePanelMaximized("main-chat"));
    dimensions(1200, 899);
    expectChatVisible(true);
    expectCompactSwitch(true);
    fireEvent.click(headerToggle());
    expectChatVisible(false);
    expect(frame("editor").style.display).toBe("flex");
    expect(useAppStore.getState().panelSlots.some(slot => slot.maximized)).toBe(false);
  });

  it("keeps the compact switch target and icon aligned through both titlebar focus modes", async () => {
    dimensions(1200, 899);
    render(<WorkbenchShell />);
    const editor = await screen.findByRole("textbox", { name: "Retained editor buffer" }) as HTMLTextAreaElement;
    const chat = screen.getByTestId("main-chat");
    const composer = chat.querySelector<HTMLTextAreaElement>("textarea")!;
    editor.setSelectionRange(6, 12);
    composer.setSelectionRange(3, 8);
    expectCompactSwitch(false);
    act(() => useAppStore.getState().togglePanelMaximized("main-editor"));
    expect(useAppStore.getState().panelSlots.find(slot => slot.maximized)?.kind).toBe("editor");
    fireEvent.click(expectCompactSwitch(false));
    expectChatVisible(true);
    expect(useAppStore.getState().panelSlots.some(slot => slot.maximized)).toBe(false);
    act(() => useAppStore.getState().togglePanelMaximized("main-chat"));
    expect(useAppStore.getState().panelSlots.find(slot => slot.maximized)?.kind).toBe("chat");
    fireEvent.click(expectCompactSwitch(true));
    expectChatVisible(false);
    expectCompactSwitch(false);
    expect(frame("editor").style.display).toBe("flex");
    expect(useAppStore.getState().panelSlots.some(slot => slot.maximized)).toBe(false);
    expect(screen.getByRole("textbox", { name: "Retained editor buffer" })).toBe(editor);
    expect(screen.getByTestId("main-chat")).toBe(chat);
    expect(chat.querySelector("textarea")).toBe(composer);
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([6, 12]);
    expect([composer.selectionStart, composer.selectionEnd]).toEqual([3, 8]);
    expect(useAppStore.getState()).toMatchObject({ conversationId: "A", workingDirectory: "/workspace/A", activeTabPath: "shared.ts",
      editorTabs: [{ content: "const dirtyA = 2;", original: "const dirtyA = 1;" }], draft: "Unsent main draft A", rightPanelOpen: false });
  });

  it("hides the compact switch with inline tools and preserves the wide split control", async () => {
    dimensions(1200, 899);
    render(<WorkbenchShell />);
    const editor = await screen.findByRole("textbox", { name: "Retained editor buffer" });
    fireEvent.click(expectCompactSwitch(false));
    await openTools();
    expect(useAppStore.getState().rightPanelOpen).toBe(true);
    expect(screen.queryByRole("button", { name: "切换到编辑器" })).toBeNull();
    expect(screen.queryByRole("button", { name: "切换到主聊天" })).toBeNull();
    dimensions(1200, 900);
    fireEvent.click(headerToggle());
    expect(useAppStore.getState().rightPanelOpen).toBe(false);
    expectChatVisible(true);
    expect(frame("editor").style.display).toBe("flex");
    expect(screen.getByRole("textbox", { name: "Retained editor buffer" })).toBe(editor);
    expect(headerToggle().getAttribute("aria-expanded")).toBe("true");
  });

  it("returns from Files opened through the visible main-chat + after narrowing, using the original composer", async () => {
    useAppStore.setState({ fileBrowserRoots: { "conversation:A": "/comparison" } });
    render(<WorkbenchShell />);
    await screen.findByRole("textbox", { name: "Retained editor buffer" });
    const composer = screen.getByRole("textbox", { name: "Main conversation draft" });
    const chat = screen.getByTestId("main-chat");
    await openTools();
    fireEvent.click(screen.getByRole("button", { name: "文件", exact: true }));
    await screen.findByText("compare.ts");
    dimensions(900, 418);
    expect(frame("chat").style.display).toBe("none");
    expect(useAppStore.getState().panelSlots.find(slot => slot.focused)?.kind).toBe("editor");
    fireEvent.click(screen.getByRole("button", { name: "返回主聊天" }));
    dimensions(900, 848);
    expectChatVisible(true);
    expect(frame("editor").style.display).toBe("none");
    expect(screen.getByRole("textbox", { name: "Main conversation draft" })).toBe(composer);
    expect(screen.getByTestId("main-chat")).toBe(chat);
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: false, rightStackTab: "files", rightSidebarWidth: 430,
      fileBrowserRoots: { "conversation:A": "/comparison" }, draft: "Unsent main draft A" });
  });

  it("preserves the narrow tool drawer when tools have been explicitly opened", async () => {
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "diff", compactPanel: "right" });
    dimensions(840, 788);
    render(<WorkbenchShell />);
    await screen.findByRole("textbox", { name: "Retained editor buffer" });
    expect(headerToggle().getAttribute("aria-controls")).toBe("right-panel-drawer");
    expect(headerToggle().getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(headerToggle());
    expect(headerToggle().getAttribute("aria-expanded")).toBe("false");
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: true, compactPanel: null, rightStackTab: "diff" });
    fireEvent.click(headerToggle());
    expect(headerToggle().getAttribute("aria-expanded")).toBe("true");
    expect(useAppStore.getState().compactPanel).toBe("right");
  });
});

describe("Code Files navigation reuses the workspace Explorer", () => {
  it.each(["A", "B"])("focuses the existing Explorer for explicit same-root Files in workspace %s", async owner => {
    useAppStore.setState({ conversationId: owner, workingDirectory: `/workspace/${owner}`, editorExplorerOpen: false });
    render(<WorkbenchShell />);
    await screen.findByRole("textbox", { name: "Retained editor buffer" });
    const editor = frame("editor");
    await openTools();
    fireEvent.click(screen.getByRole("button", { name: "文件", exact: true }));
    await waitFor(() => expect(useAppStore.getState().rightPanelOpen).toBe(false));
    expect(frame("editor")).toBe(editor);
    expect(editor.style.display).toBe("flex");
    expect(useAppStore.getState()).toMatchObject({ conversationId: owner, workingDirectory: `/workspace/${owner}`,
      editorExplorerOpen: true, rightStackTab: "files", rightSidebarWidth: 430, draft: "Unsent main draft A" });
    expect(document.querySelectorAll('[role="tree"]')).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: "打开文件" })).toBeNull();
    expect(mocks.tree).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement?.closest(".mc-editor-explorer")).toBeTruthy());
  });

  it("handles restored same-root Files without mounting a second tree or replacing a dirty editor", async () => {
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "files" });
    render(<WorkbenchShell />);
    await screen.findByRole("textbox", { name: "Retained editor buffer" });
    await waitFor(() => expect(useAppStore.getState().rightPanelOpen).toBe(false));
    expect(mocks.tree).not.toHaveBeenCalled();
    expect(document.querySelectorAll('[role="tree"]')).toHaveLength(1);
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "const dirtyA = 2;", original: "const dirtyA = 1;" });
  });

  it("keeps an external browser root and its preview owner separate from the executing workspace", async () => {
    useAppStore.setState({ fileBrowserRoots: { "conversation:A": "/comparison" } });
    render(<WorkbenchShell />);
    await screen.findByRole("textbox", { name: "Retained editor buffer" });
    await openTools();
    fireEvent.click(screen.getByRole("button", { name: "文件", exact: true }));
    fireEvent.click(await screen.findByText("compare.ts"));
    expect(await screen.findByTestId("file-preview")).toHaveProperty("dataset.root", "/comparison");
    expect(useAppStore.getState()).toMatchObject({ conversationId: "A", workingDirectory: "/workspace/A", rightPanelOpen: true,
      workspaceFileTabs: [{ owner: { scopeId: "conversation:A", conversationId: "A", executionCwd: "/workspace/A", browserRoot: "/comparison" } }] });
    fireEvent.click(screen.getByRole("tab", { name: "打开文件", exact: true }));
    expect(useAppStore.getState().rightPanelOpen).toBe(true);
    expect(await within(document.querySelector<HTMLElement>(".mc-files-panel")!).findByText("compare.ts")).toBeTruthy();
  });

  it("provides an explicit directory picker in the existing new-tab menu and keeps the executing owner", async () => {
    render(<WorkbenchShell />);
    await screen.findByRole("textbox", { name: "Retained editor buffer" });
    await openTools();
    browseDirectory();
    await screen.findByText("compare.ts");
    expect(mocks.pickDirectory).toHaveBeenCalledOnce();
    expect(mocks.tree).toHaveBeenCalledWith({ scopeId: "conversation:A", conversationId: "A", executionCwd: "/workspace/A", browserRoot: "/comparison" }, ".", expect.any(AbortSignal));
    expect(useAppStore.getState()).toMatchObject({ conversationId: "A", workingDirectory: "/workspace/A", draft: "Unsent main draft A",
      fileBrowserRoots: { "conversation:A": "/comparison" }, rightPanelOpen: true, rightStackTab: "files" });
  });

  it.each([
    { directory: "/workspace/A", browserRoot: "file:///workspace/A" },
    { directory: "C:/Work/A", browserRoot: "file:///C:/work/A" },
  ])("reuses filesystem-equivalent Files roots $browserRoot without rewriting the executing owner", async ({ directory, browserRoot }) => {
    useAppStore.setState({ workingDirectory: directory, conversations: [{ id: "A", title: "A", updatedAt: "", executionCwd: directory }],
      fileBrowserRoots: { "conversation:A": browserRoot }, rightPanelOpen: true, rightStackTab: "files" });
    render(<WorkbenchShell />);
    await screen.findByRole("textbox", { name: "Retained editor buffer" });
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: false, workingDirectory: directory,
      fileBrowserRoots: { "conversation:A": browserRoot }, conversations: [{ executionCwd: directory }] });
    expect(mocks.tree).not.toHaveBeenCalled();
  });

  it("keeps case-distinct POSIX roots and their explicit directory identity", async () => {
    useAppStore.setState({ fileBrowserRoots: { "conversation:A": "/workspace/a" }, rightPanelOpen: true, rightStackTab: "files" });
    render(<WorkbenchShell />);
    await screen.findByText("compare.ts");
    expect(useAppStore.getState().rightPanelOpen).toBe(true);
    expect(screen.getByRole("button", { name: "选择文件树根目录" }).getAttribute("title")).toBe("/workspace/a");
    expect(mocks.tree).toHaveBeenCalledWith(expect.objectContaining({ executionCwd: "/workspace/A", browserRoot: "/workspace/a" }), ".", expect.any(AbortSignal));
  });

  it("keeps the new-tab page and remembered roots after cancelling the directory picker", async () => {
    mocks.pickDirectory.mockResolvedValueOnce(null);
    render(<WorkbenchShell />);
    await screen.findByRole("textbox", { name: "Retained editor buffer" });
    await openTools();
    browseDirectory();
    await act(async () => { await Promise.resolve(); });
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: true, rightStackTab: "newtab", fileBrowserRoots: {},
      conversationId: "A", workingDirectory: "/workspace/A", draft: "Unsent main draft A" });
    expect(mocks.tree).not.toHaveBeenCalled();
  });

  it("does not apply a directory-picker result after the conversation owner changes", async () => {
    let finish!: (path: string | null) => void;
    mocks.pickDirectory.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    render(<WorkbenchShell />);
    await screen.findByRole("textbox", { name: "Retained editor buffer" });
    await openTools();
    browseDirectory();
    act(() => useAppStore.setState({ conversationId: "B", workingDirectory: "/workspace/B", draft: "Retained B draft" }));
    await act(async () => finish("/old-owner-comparison"));
    expect(useAppStore.getState()).toMatchObject({ conversationId: "B", workingDirectory: "/workspace/B", draft: "Retained B draft", fileBrowserRoots: {} });
    expect(mocks.tree).not.toHaveBeenCalled();
  });

  it("keeps a valid same-root FileViewer preview open", async () => {
    const owner = { scopeId: "conversation:A", conversationId: "A", executionCwd: "/workspace/A", browserRoot: "/workspace/A" };
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "file:preview-A",
      workspaceFileTabs: [{ id: "preview-A", owner, path: "shared.ts", title: "Saved shared.ts", open: true, pinned: true, pane: "right" }] });
    render(<WorkbenchShell />);
    expect(await screen.findByTestId("file-preview")).toHaveProperty("dataset.root", "/workspace/A");
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: true, rightStackTab: "file:preview-A", workingDirectory: "/workspace/A" });
    expect(screen.queryByRole("heading", { name: "打开文件" })).toBeNull();
  });
});
