/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forwardRef, Profiler, useEffect, useImperativeHandle, useRef, useState } from "react";
import type { TerminalPanelHandle, TerminalPanelProps } from "../panels/TerminalPanel";
import type { BrowserPanelHandle, BrowserPanelProps } from "../panels/BrowserPanel";
import { createPortal } from "react-dom";
import { openNewSideChat, reopenSideChatThread, setSkipSideChatCloseConfirm } from "../chat/open-side-chat";
import { acknowledgeBrowserRequest, subscribeBrowserRequests } from "../chat/open-web-in-browser";
import { registerComposerPromptInput } from "../composer/composer-prompt-input";

const {
  sendMock,
  sendClientCommandMock,
  sendClientCommandAwaitResultMock,
  fetchAttachmentPreviewMock,
  deleteConversationMock,
} = vi.hoisted(() => {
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
  return {
    sendMock: vi.fn(),
    sendClientCommandMock: vi.fn(() => true),
    sendClientCommandAwaitResultMock: vi.fn((command: { type: string; conversation_id?: string }) => Promise.resolve({
      type: "command.result", command: command.type, level: "success", message: "",
      data: { conversation_id: command.conversation_id },
    })),
    fetchAttachmentPreviewMock: vi.fn(),
    deleteConversationMock: vi.fn(async () => true),
  };
});

const writeTextMock = vi.fn(() => Promise.resolve());
const scrollIntoViewMock = vi.fn();
let notifyTabResize = () => {};
let browserFixtureCount = 1;
let browserFixtureMounts = 0;
let terminalFixtureCount = 0;
const terminalCreateMock = vi.fn();
const terminalCloseMock = vi.fn(async (_id: string) => true);
const getBrowserTabMock = vi.fn<NonNullable<BrowserPanelHandle["getTab"]>>(() => null);
const moveBrowserTabMock = vi.fn(async (_id: string) => true);
let canMoveBrowserTabs = false;
const toggleBrowserMuteMock = vi.fn(async (_id: string) => {});
const browserCloseMock = vi.fn(async (_id: string) => true);
const browserActivateMock = vi.fn();

vi.mock("../desktop/runtime", async load => ({
  ...await load<typeof import("../desktop/runtime")>(),
  desktop: () => null,
  isDesktop: () => false,
  runtime: () => null,
  revealPath: vi.fn(),
}));

let mockWsSessionId = "session-sidebar-test";

vi.mock("../protocol/api", () => ({
  apiBase: () => "http://api.test",
  authHeaders: () => ({ Authorization: "Bearer test" }),
  fetchWithTimeout: (url: string, init?: RequestInit) => fetch(url, init),
  errorMessageFromResponseText: (text: string, fallback: string) => text || fallback,
  artifactRawResourceUrlWithToken: (artifactId: string, sessionId: string, conversationId: string) => (
    `http://api.test/api/artifacts/raw?artifact_id=${artifactId}&session_id=${sessionId}&conversation_id=${conversationId}`
  ),
  attachmentRawResourceUrlWithToken: (artifactId: string, sessionId: string, conversationId: string) => (
    `http://api.test/api/attachments/raw?artifact_id=${artifactId}&session_id=${sessionId}&conversation_id=${conversationId}`
  ),
  workspaceRawResourceUrlWithToken: (filePath: string, workspaceRoot: string, _revision?: string, scope?: { session_id?: string; conversation_id?: string }) => (
    `http://api.test/api/workspace/raw?path=${encodeURIComponent(filePath)}&workspace_root=${encodeURIComponent(workspaceRoot)}&session_id=${scope?.session_id ?? ""}&conversation_id=${scope?.conversation_id ?? ""}`
  ),
  fetchAttachmentPreview: fetchAttachmentPreviewMock,
}));

vi.mock("../panels/BrowserPanel", () => ({
  BrowserPanel: forwardRef<BrowserPanelHandle, BrowserPanelProps>(function BrowserFixture({ onLastTabClosed, onTabClosed, onTabsChanged }, ref) {
    const [active, setActive] = useState("fixture-browser-1");
    const [ids, setIds] = useState(() => Array.from({ length: browserFixtureCount }, (_, index) => `fixture-browser-${index + 1}`));
    // Native closes update the live collection before React publishes onTabsChanged.
    const live = useRef({ active, ids });
    useEffect(() => { browserFixtureMounts++; return () => { browserFixtureMounts--; }; }, []);
    useEffect(() => { onTabsChanged?.(ids.map(id => ({
      id, title:id === "fixture-browser-1" ? "浏览器" : `浏览器 ${id.split("-").at(-1)}`, active:active === id, url: "", loading: false,
    }))); }, [active, ids, onTabsChanged]);
    useImperativeHandle(ref, () => ({ getTab: getBrowserTabMock, toggleMute: toggleBrowserMuteMock,
      detach: canMoveBrowserTabs ? moveBrowserTabMock : undefined,
      activate: id => { browserActivateMock(id); live.current.active = id; setActive(id); useAppStore.getState().setRightStackTab("browser"); }, close: async id => {
      if (!await browserCloseMock(id)) return false;
      const { active, ids } = live.current;
      if (!ids.includes(id)) return false;
      const wasActive = active === id, index = ids.indexOf(id), remaining = ids.filter(value => value !== id);
      live.current = { ids: remaining, active: wasActive ? remaining[Math.min(index, remaining.length - 1)] ?? "" : active };
      setIds(remaining);
      if (wasActive) setActive(live.current.active);
      onTabClosed?.(id, wasActive);
      if (!remaining.length) onLastTabClosed?.();
      return true;
    } }));
    return <><div>Browser Control panel<button onClick={onLastTabClosed}>Close last browser tab fixture</button>
      <button onClick={() => { useAppStore.getState().setRightStackTab("files"); onLastTabClosed?.(); }}>Replace new tab with files fixture</button></div>
    </>;
  }),
}));

vi.mock("../panels/PreviewPanel", () => ({
  PreviewPanel: () => <div>Preview panel</div>,
}));

vi.mock("../panels/DiffPanel", () => ({
  DiffPanel: () => <div>Diff panel</div>,
}));

vi.mock("../panels/TerminalPanel", () => ({
  TerminalPanel: forwardRef<TerminalPanelHandle, TerminalPanelProps>(function TerminalFixture(props, ref) {
    const [tabs, setTabs] = useState(() => Array.from({ length: terminalFixtureCount }, (_, index) => ({ id: `fixture-terminal-${index + 1}`, title: `终端 ${index + 1}` })));
    const active = useAppStore(state => state.activeTerminalSessionId);
    const panel = useAppStore(state => state.rightStackTab);
    useEffect(() => { props.onTabsChanged?.(tabs.map(tab => ({ ...tab, status: "running" as const, closing: false, active: tab.id === active }))); }, [tabs, active, props.onTabsChanged]);
    const close = async (id: string) => {
      if (!await terminalCloseMock(id)) return false;
      const wasActive = useAppStore.getState().activeTerminalSessionId === id;
      const index = tabs.findIndex(tab => tab.id === id), remaining = tabs.filter(tab => tab.id !== id);
      setTabs(remaining);
      if (wasActive) useAppStore.getState().setActiveTerminalSession(remaining[Math.min(index, remaining.length - 1)]?.id ?? null);
      props.onTabClosed?.(id, wasActive);
      if (!remaining.length) props.onLastTabClosed?.();
      return true;
    };
    useImperativeHandle(ref, () => ({
      create: async () => { terminalCreateMock(); const count = ++terminalFixtureCount;
        const tab = { id: `fixture-terminal-${count}`, title: `终端 ${count}` }; setTabs(current => [...current, tab]); useAppStore.getState().setActiveTerminalSession(tab.id); },
      close, refresh: async () => {}, clear: async () => {},
    }));
    return <><div>Terminal panel<textarea aria-label="terminal fixture reading state" /></div>{!props.externalTabs && tabs.map(tab => props.tabHosts?.[tab.id] ? createPortal(<div {...props.tabInteractions?.(tab.id)} data-sidebar-tab-frame="terminal">
      <button type="button" role="tab" id={`${props.tabIdPrefix}-${tab.id}`} aria-label={tab.title} aria-selected={tab.id === active && panel === "terminal"}
        onClick={() => { props.onActivateTab?.(); useAppStore.getState().setActiveTerminalSession(tab.id); }}>{tab.title}</button>
      <button type="button" aria-label={`关闭 ${tab.title}`} onClick={() => { void close(tab.id); }}>×</button>
    </div>, props.tabHosts[tab.id], tab.id) : null)}</>;
  }),
}));
vi.mock("../panels/FilesPanel", () => ({ FilesPanel: () => <div>Files panel</div> }));
vi.mock("../panels/file-viewer/FileViewerPanel", () => ({ FileViewerPanel: () => <div>File viewer panel</div> }));

vi.mock("../hooks/useWebSocket", () => ({
  getWebSocket: () => ({ send: sendMock, sessionId: mockWsSessionId }),
}));

vi.mock("../protocol/ws-outbox", () => ({
  createClientCommandId: () => "preview-request-sidebar",
  commandResultSucceeded: () => true,
  sendClientCommand: sendClientCommandMock,
  sendClientCommandAwaitResult: sendClientCommandAwaitResultMock,
  sendConversationDeleteCommand: deleteConversationMock,
}));

import { useAppStore, waitEditorDraftRecovery } from "../stores";
import { flushComposerDrafts, loadComposerDrafts, resetComposerDraftStorageForTests } from "../stores/composer-drafts";
import { SidebarRight } from "./SidebarRight";
import type { ChatMessage } from "../stores/types";
import { openMcpFileViewer, useMcpAppSurfaces } from "../chat/mcp-apps/app-surfaces";
import { getAutomationsPageState, openThreadAutomationEditor } from "../lib/automations-navigation";
import { readGoalEditor } from "../composer/goal-state";
import { PanelVisibilityContext } from "./panel-visibility";
import { ActivityTab } from "./tabs/ActivityTab";
import { ArtifactsTab } from "./tabs/ArtifactsTab";
import { InspectorTab } from "./tabs/InspectorTab";
import { handleArtifactEvent } from "../chat/artifact-events";
import { handleChatStreamEvent } from "../chat/chat-stream-events";
import { ToastContainer } from "../overlays/ToastContainer";
import { PinnedContentTabs } from "./PinnedContentTabs";
import { notifyPinnedContentTabsChanged } from "./pinned-content-tabs";

const chatMessage = (patch: Partial<ChatMessage> & Pick<ChatMessage, "id" | "role">): ChatMessage => ({
  content: "",
  artifacts: [],
  timestamp: 1,
  ...patch,
});

const resetSidebarState = () => {
  localStorage.removeItem("minicode:right-panel-tabs:v1");
  mockWsSessionId = "session-sidebar-test";
  browserFixtureCount = 1;
  browserFixtureMounts = 0;
  terminalFixtureCount = 0;
  terminalCreateMock.mockClear();
  terminalCloseMock.mockReset().mockResolvedValue(true);
  getBrowserTabMock.mockReset().mockReturnValue(null);
  canMoveBrowserTabs = false;
  moveBrowserTabMock.mockClear();
  toggleBrowserMuteMock.mockClear();
  browserCloseMock.mockReset().mockResolvedValue(true);
  browserActivateMock.mockClear();
  useMcpAppSurfaces.setState({ entries: [], fileRequests: [] });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1600, writable: true });
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: () => void) {}
    observe(target: Element) { if (target.getAttribute("role") === "tablist") notifyTabResize = this.callback; }
    disconnect() {}
  });
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: scrollIntoViewMock,
  });
  Object.defineProperty(HTMLElement.prototype, "setPointerCapture", {
    configurable: true,
    value: vi.fn(),
  });
  Object.defineProperty(HTMLElement.prototype, "releasePointerCapture", {
    configurable: true,
    value: vi.fn(),
  });
  Object.defineProperty(HTMLElement.prototype, "hasPointerCapture", {
    configurable: true,
    value: vi.fn(() => true),
  });
  useAppStore.setState({
    messages: [],
    appMode: "cowork",
    rightStackTab: "diagnostics",
    rightStackTabLocked: false,
    rightPanelOpen: true,
    rightPanelExpanded: false,
    rightSidebarWidth: 380,
    rightSidebarWidthRatio: null,
    leftSidebarWidth: 340,
    plan: null,
    todos: [],
    subagents: [],
    livePreviewUrl: "",
    previewArtifact: null,
    previewVerification: null,
    previewServers: [],
    previewLaunchProcesses: [],
    diffReview: null,
    gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    quickOpenVisible: false,
    sideChatOpen: false,
    sideChats: {},
    sideChatPendingContext: null,
    terminalSessions: [],
    terminalSnapshots: {},
    activeTerminalSessionId: null,
    activeBottomTab: "terminal",
    dockCollapsed: true,
    backgroundTasks: [],
    scheduledTasks: [],
    browserAnnotations: [],
    mcpServers: [],
    conversations: [],
    activeGoal: null,
    contextUsage: null,
    currentModel: "gpt-5.4",
    runtimeCapabilities: null,
    workingDirectory: "C:\\Desktop\\MiniCode",
    workspaceGit: { branch: "main", isWorktree: false },
    conversationWorkbenchStates: {},
  });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: writeTextMock },
  });
  sendMock.mockClear();
  sendClientCommandMock.mockClear();
  sendClientCommandAwaitResultMock.mockClear();
  fetchAttachmentPreviewMock.mockReset();
  writeTextMock.mockClear();
  scrollIntoViewMock.mockClear();
};

describe("SidebarRight activity", () => {
  it.each(["close", "background", "hide"])("preserves sidebar ownership on %s before viewer admission", async action => {
    useAppStore.setState({ conversationId: "app-owner", rightStackTab: "tasks" });
    render(<SidebarRight />);
    const app = { id: "c".repeat(32), server: "registered", tool: "chart", resourceUri: "ui://chart/index.html",
      displayMode: "inline" as const, title: "Sheet demo", readOnly: false };
    let release!: (receipt: typeof app) => void;
    const load = vi.fn(() => new Promise<typeof app>(resolve => { release = resolve; }));
    const file = { id: "file-demo", key: "chart-1", name: "report.csv" };
    let opened!: Promise<void>;
    act(() => { opened = openMcpFileViewer(file, app.title, "app-owner", () => true, load); });
    await screen.findByRole("tab", { name: /report.csv/ });
    expect(useMcpAppSurfaces.getState().entries).toEqual([]);
    if (action === "close") fireEvent(window, new Event("close-tab"));
    if (action === "hide") act(() => useAppStore.getState().toggleRightPanel());
    if (action === "background") act(() => useAppStore.getState().setRightStackTab("tasks"));
    await act(async () => { release(app); await opened; });
    expect(useMcpAppSurfaces.getState().fileRequests).toEqual([]);
    expect(useMcpAppSurfaces.getState().entries).toHaveLength(action === "background" ? 1 : 0);
    if (action === "hide") expect(useAppStore.getState().rightPanelOpen).toBe(false);
    else expect(useAppStore.getState().rightStackTab).toBe("tasks");
    if (action === "background") {
      const tab = await screen.findByRole("tab", { name: /report.csv/ });
      fireEvent.click(tab);
      expect(useAppStore.getState().rightStackTab).toBe('mcp-app:' + app.id);
      await act(async () => openMcpFileViewer({ ...file, id: "next-open" }, app.title, "app-owner", () => true, load));
      expect(load).toHaveBeenCalledTimes(1);
    } else expect(screen.queryByRole("tab", { name: /report.csv/ })).toBeNull();
  });

  it("returns an App inline without reopening a sidebar closed with other tabs present", async () => {
    resetSidebarState();
    useAppStore.setState({ conversationId: "app-owner", rightStackTab: "tasks" });
    render(<SidebarRight />);
    const app = { id: "b".repeat(32), server: "registered", tool: "chart", resourceUri: "ui://chart",
      displayMode: "inline" as const, title: "已展开的应用", readOnly: false };
    act(() => {
      useMcpAppSurfaces.setState({ entries: [{ app, conversationId: "app-owner", scopeId: "app-owner", readOnly: false,
        inlineTarget: null, panelTarget: null, panelOpen: true }] });
      useAppStore.getState().setRightStackTab(`mcp-app:${app.id}`);
    });
    await waitFor(() => expect(screen.getByRole("tab", { name: /已展开的应用/ })).toBeTruthy());
    act(() => useAppStore.getState().toggleRightPanel());
    await waitFor(() => {
      expect(useAppStore.getState().rightPanelOpen).toBe(false);
      expect(useMcpAppSurfaces.getState().entries[0].panelOpen).toBe(false);
      expect(screen.queryByRole("tab", { name: /已展开的应用/ })).toBeNull();
    });
  });
  beforeEach(() => {
    resetSidebarState();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    window.__MINICODE_RUNTIME__ = undefined;
  });

  it.each([
    ["Activity", ActivityTab], ["Artifacts", ArtifactsTab], ["Inspector", InspectorTab],
  ] as const)("stops %s message projection while hidden and resumes with current stream evidence", async (_name, Panel) => {
    const owner = "projection-owner";
    useAppStore.setState({ conversationId: owner, conversations: [{ id: owner, title: "Projection", updatedAt: "today" }],
      isConnected: false, workingDirectory: "", isStreaming: true, agentProgress: [], inspectorEntries: [], inspectorFocus: null,
      messages: [chatMessage({ id: "streamed-answer", role: "assistant", turnId: "streamed-turn", isStreaming: true })] });
    const commit = vi.fn();
    const panel = (visible: boolean) => <PanelVisibilityContext.Provider value={visible}>
      <Profiler id="panel-projection" onRender={commit}><Panel /></Profiler>
    </PanelVisibilityContext.Provider>;
    const view = render(panel(false));
    await act(async () => {});
    commit.mockClear();
    for (let index = 0; index < 25; index += 1) act(() => {
      useAppStore.getState().appendAgentMessageDelta("reply", `word ${index} `, owner, "streamed-answer", "reply");
    });
    act(() => useAppStore.setState(state => ({ messages: state.messages.map(message => ({ ...message,
      artifacts: [{ artifactId: "streamed-artifact", kind: "file", summary: "current-stream.txt" }],
    })) })));
    expect(commit).not.toHaveBeenCalled();
    expect(screen.queryByText("current-stream.txt")).toBeNull();
    view.rerender(panel(true));
    if (_name !== "Inspector") expect(screen.getByText("current-stream.txt")).toBeTruthy();
    expect(useAppStore.getState().messages[0].blocks?.some(block => block.type === "text" && block.content.includes("word 24"))).toBe(true);
    commit.mockClear();
    act(() => useAppStore.getState().appendAgentMessageDelta("reply", "visible update", owner, "streamed-answer", "reply"));
    // Answer text feeds no Activity section, so a text delta must not re-render it; the other panels project every message.
    if (_name === "Activity") expect(commit).not.toHaveBeenCalled(); else expect(commit).toHaveBeenCalled();
    commit.mockClear();
    act(() => useAppStore.setState(state => ({ messages: state.messages.map(message => ({ ...message,
      artifacts: [...message.artifacts, { artifactId: "visible-artifact", kind: "file", summary: "visible-update.txt" }],
    })) })));
    expect(commit).toHaveBeenCalled();
    if (_name !== "Inspector") expect(screen.getByText("visible-update.txt")).toBeTruthy();
  });

  it("keeps separate heartbeat drafts across owner switches and closing a right-panel tab", async () => {
    const ownerA = { id: "automation-owner-A", title: "Thread A", workspaceRoot: "C:/automation-A", permissionMode: "auto" as const };
    const ownerB = { id: "automation-owner-B", title: "Thread B", workspaceRoot: "C:/automation-B", permissionMode: "confirm" as const };
    useAppStore.setState({ conversationId: ownerA.id, workingDirectory: ownerA.workspaceRoot, rightPanelOpen: false,
      rightStackTab: "tasks", appMode: "cowork", draft: "Main A draft", isConnected: true,
      conversations: [ownerA, ownerB].map(owner => ({ id: owner.id, title: owner.title, workspaceRoot: owner.workspaceRoot, updatedAt: "today" })) });
    render(<SidebarRight />);
    act(() => openThreadAutomationEditor(ownerA));
    const panelA = await screen.findByRole("tabpanel");
    const promptA = await within(panelA).findByPlaceholderText("要运行的提示词");
    fireEvent.change(promptA, { target: { value: "Unsaved A heartbeat" } });
    fireEvent.change(within(panelA).getByLabelText("任务名称"), { target: { value: "A scheduled task draft" } });
    expect(screen.getByRole("tab", { name: "打开A scheduled task draft" })).toBeTruthy();
    expect(panelA.querySelector(".thread-automation-footer")?.parentElement?.classList.contains("thread-automation-panel")).toBe(true);
    act(() => {
      useAppStore.setState({ conversationId: ownerB.id, workingDirectory: ownerB.workspaceRoot, draft: "Main B draft" });
      openThreadAutomationEditor(ownerB);
    });
    const panelB = await screen.findByRole("tabpanel");
    fireEvent.change(await within(panelB).findByPlaceholderText("要运行的提示词"), { target: { value: "Unsaved B heartbeat" } });
    act(() => {
      useAppStore.setState({ conversationId: ownerA.id, workingDirectory: ownerA.workspaceRoot, draft: "Main A draft" });
      openThreadAutomationEditor(ownerA);
    });
    expect(within(screen.getByRole("tabpanel")).getByPlaceholderText("要运行的提示词")).toHaveProperty("value", "Unsaved A heartbeat");
    fireEvent.click(screen.getByRole("button", { name: "关闭A scheduled task draft标签页" }));
    expect(useAppStore.getState()).toMatchObject({ conversationId: ownerA.id, workingDirectory: ownerA.workspaceRoot,
      draft: "Main A draft", rightPanelOpen: false });
    act(() => openThreadAutomationEditor(ownerA));
    expect(within(await screen.findByRole("tabpanel")).getByPlaceholderText("要运行的提示词")).toHaveProperty("value", "Unsaved A heartbeat");
    act(() => {
      useAppStore.setState({ conversationId: ownerB.id, workingDirectory: ownerB.workspaceRoot, draft: "Main B draft" });
      openThreadAutomationEditor(ownerB);
    });
    expect(within(await screen.findByRole("tabpanel")).getByPlaceholderText("要运行的提示词")).toHaveProperty("value", "Unsaved B heartbeat");
  });

  it("hosts real terminal sessions in the common tab strip and routes new, switch and close actions", async () => {
    terminalFixtureCount = 2;
    useAppStore.setState({ rightStackTab: "terminal", appMode: "cowork", activeTerminalSessionId: "fixture-terminal-1", draft: "Keep terminal draft" });
    render(<SidebarRight />);
    const first = await screen.findByRole("tab", { name: "终端 1", exact: true });
    const second = await screen.findByRole("tab", { name: "终端 2", exact: true });
    expect(first.closest('[role="tablist"]')).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "打开终端", exact: true })).toBeNull();
    act(() => useAppStore.getState().setRightStackTab("files"));
    const files = await screen.findByRole("tab", { name: "文件", exact: true });
    fireEvent(window, new Event("next-tab"));
    await waitFor(() => expect(first.getAttribute("aria-selected")).toBe("true"));
    fireEvent(window, new Event("next-tab"));
    await waitFor(() => expect(second.getAttribute("aria-selected")).toBe("true"));
    fireEvent(window, new Event("close-tab"));
    await waitFor(() => expect(terminalCloseMock).toHaveBeenCalledExactlyOnceWith("fixture-terminal-2"));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "终端 2", exact: true })).toBeNull());
    await waitFor(() => expect(files.getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(document.activeElement).toBe(files));
    fireEvent.click(first);
    fireEvent.click(screen.getByRole("button", { name: "新建终端", exact: true }));
    expect(await screen.findByRole("tab", { name: "终端 3", exact: true })).toBeTruthy();
    expect(terminalCreateMock).toHaveBeenCalledOnce();
    expect(useAppStore.getState()).toMatchObject({ activeTerminalSessionId: "fixture-terminal-3", rightStackTab: "terminal", rightPanelOpen: true, draft: "Keep terminal draft" });
  });

  it("keeps an unconfirmed terminal close active and returns to the adjacent panel only after success", async () => {
    terminalFixtureCount = 1;
    terminalCloseMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    useAppStore.setState({ rightStackTab: "terminal", appMode: "cowork", activeTerminalSessionId: "fixture-terminal-1", draft: "Keep failed close draft" });
    render(<SidebarRight />);
    const terminal = await screen.findByRole("tab", { name: "终端 1", exact: true });
    act(() => useAppStore.getState().setRightStackTab("files"));
    const files = await screen.findByRole("tab", { name: "文件", exact: true });
    fireEvent.click(terminal);
    fireEvent(window, new Event("close-tab"));
    await waitFor(() => expect(terminalCloseMock).toHaveBeenCalledTimes(1));
    expect(terminal.getAttribute("aria-selected")).toBe("true");
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: true, rightStackTab: "terminal", activeTerminalSessionId: "fixture-terminal-1" });
    fireEvent(window, new Event("close-tab"));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "终端 1", exact: true })).toBeNull());
    await waitFor(() => expect(files.getAttribute("aria-selected")).toBe("true"));
    expect(useAppStore.getState().draft).toBe("Keep failed close draft");
  });

  it("waits for pinned confirmation and a successful terminal close on global close-tab", async () => {
    const pins = "minicode:right-pinned-tabs:v1";
    const id = "fixture-terminal-2";
    const pinned = { A: [`terminal:${id}`] };
    localStorage.setItem(pins, JSON.stringify(pinned));
    terminalFixtureCount = 2;
    terminalCloseMock.mockResolvedValueOnce(false);
    useAppStore.setState({ conversationId: "A", rightStackTab: "terminal", appMode: "cowork", activeTerminalSessionId: id });
    try {
      render(<SidebarRight />);
      const active = await screen.findByRole("tab", { name: "终端 2" });
      const requestClose = () => fireEvent(window, new CustomEvent("close-tab", { detail: { source: "keyboard" } }));
      const confirm = () => fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "关闭标签页" }));
      requestClose();
      expect(terminalCloseMock).not.toHaveBeenCalled();
      await act(async () => { confirm(); });
      expect(terminalCloseMock).toHaveBeenCalledExactlyOnceWith(id);
      expect(active.getAttribute("aria-selected")).toBe("true");
      expect(JSON.parse(localStorage.getItem(pins)!)).toEqual(pinned);
      requestClose();
      await act(async () => { confirm(); });
      expect(terminalCloseMock.mock.calls).toEqual([[id], [id]]);
      expect(screen.queryByRole("tab", { name: "终端 2" })).toBeNull();
      expect(screen.getByRole("tab", { name: "终端 1" }).getAttribute("aria-selected")).toBe("true");
      expect(JSON.parse(localStorage.getItem(pins)!)).toEqual({ A: [] });
    } finally { localStorage.removeItem(pins); }
  });

  it("preserves terminal tabs rejected by close-other-tabs while retaining the chosen file panel", async () => {
    terminalFixtureCount = 1;
    terminalCloseMock.mockResolvedValue(false);
    useAppStore.setState({ rightStackTab: "terminal", appMode: "cowork", activeTerminalSessionId: "fixture-terminal-1", draft: "Keep close others draft" });
    render(<SidebarRight />);
    await screen.findByRole("tab", { name: "终端 1", exact: true });
    act(() => useAppStore.getState().setRightStackTab("files"));
    const files = await screen.findByRole("tab", { name: "文件", exact: true });
    fireEvent.contextMenu(files, { clientX: 100, clientY: 80 });
    fireEvent.click(screen.getByRole("menuitem", { name: "关闭其他标签页" }));
    await waitFor(() => expect(terminalCloseMock).toHaveBeenCalledExactlyOnceWith("fixture-terminal-1"));
    expect(screen.getByRole("tab", { name: "终端 1", exact: true })).toBeTruthy();
    expect(files.getAttribute("aria-selected")).toBe("true");
    expect(useAppStore.getState()).toMatchObject({ rightStackTab: "files", rightPanelOpen: true, draft: "Keep close others draft" });
  });

  it("only confirms the still-active native browser page in the owning conversation", async () => {
    const key = "minicode:right-pinned-tabs:v1";
    const id = "fixture-browser-2";
    const pinned = { A: [`browser:${id}`] };
    localStorage.setItem(key, JSON.stringify(pinned));
    browserFixtureCount = 2;
    useAppStore.setState({ conversationId: "A", rightStackTab: "browser", appMode: "cowork" });
    const request = (conversationId = "A", page = id) => fireEvent(window, new CustomEvent("close-tab", {
      detail: { source: "keyboard", browserTab: { id: page, conversationId } },
    }));
    try {
      const { rerender } = render(<SidebarRight />);
      const second = await screen.findByRole("tab", { name: "浏览器 2", exact: true });
      fireEvent.click(second);
      request("B");
      request("A", "fixture-browser-1");
      act(() => useAppStore.setState({ pendingConversationSwitchId: "B" }));
      request();
      act(() => useAppStore.setState({ pendingConversationSwitchId: null }));
      rerender(<SidebarRight visible={false} />);
      request();
      rerender(<SidebarRight />);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(browserCloseMock).not.toHaveBeenCalled();
      request();
      await act(async () => { fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "取消" })); });
      expect(browserCloseMock).not.toHaveBeenCalled();
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual(pinned);
      expect(second.getAttribute("aria-selected")).toBe("true");
      request();
      await act(async () => { fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "关闭标签页" })); });
      expect(browserCloseMock).toHaveBeenCalledExactlyOnceWith(id);
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ A: [] });
      request();
      expect(browserCloseMock).toHaveBeenCalledTimes(1);
    } finally { localStorage.removeItem(key); }
  });

  it("keeps a pending or rejected browser close selected and selects the adjacent tab after success", async () => {
    browserFixtureCount = 3;
    let finish!: (closed: boolean) => void;
    browserCloseMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    useAppStore.setState({ rightStackTab: "browser", appMode: "cowork", draft: "Keep browser close draft" });
    render(<SidebarRight />);
    const second = await screen.findByRole("tab", { name: "浏览器 2", exact: true });
    const third = await screen.findByRole("tab", { name: "浏览器 3", exact: true });
    act(() => useAppStore.getState().setRightStackTab("files"));
    const files = await screen.findByRole("tab", { name: "文件", exact: true });
    fireEvent.click(second);
    const closeSecond = () => {
      fireEvent.contextMenu(second, { clientX: 100, clientY: 80 });
      fireEvent.click(screen.getByRole("menuitem", { name: "关闭", exact: true }));
    };
    closeSecond();
    await waitFor(() => expect(browserCloseMock).toHaveBeenCalledExactlyOnceWith("fixture-browser-2"));
    expect(second.getAttribute("aria-selected")).toBe("true");
    await act(async () => finish(false));
    expect(second.getAttribute("aria-selected")).toBe("true");
    expect(useAppStore.getState()).toMatchObject({ rightStackTab: "browser", rightPanelOpen: true, draft: "Keep browser close draft" });
    closeSecond();
    await waitFor(() => expect(screen.queryByRole("tab", { name: "浏览器 2", exact: true })).toBeNull());
    await waitFor(() => expect(third.getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(document.activeElement).toBe(third));
    fireEvent(window, new Event("close-tab"));
    await waitFor(() => expect(files.getAttribute("aria-selected")).toBe("true"));
    expect(browserCloseMock).toHaveBeenLastCalledWith("fixture-browser-3");
    expect(useAppStore.getState().draft).toBe("Keep browser close draft");
  });

  it("closes only confirmed browser tabs when closing other tabs", async () => {
    browserFixtureCount = 2;
    browserCloseMock.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    useAppStore.setState({ rightStackTab: "browser", appMode: "cowork", draft: "Keep close others draft" });
    render(<SidebarRight />);
    await screen.findByRole("tab", { name: "浏览器 2", exact: true });
    act(() => useAppStore.getState().setRightStackTab("files"));
    const files = await screen.findByRole("tab", { name: "文件", exact: true });
    fireEvent.contextMenu(files, { clientX: 100, clientY: 80 });
    fireEvent.click(screen.getByRole("menuitem", { name: "关闭其他标签页" }));
    await waitFor(() => expect(browserCloseMock).toHaveBeenCalledTimes(2));
    expect(browserCloseMock.mock.calls).toEqual([["fixture-browser-2"], ["fixture-browser-1"]]);
    await waitFor(() => expect(screen.queryByRole("tab", { name: "浏览器 2", exact: true })).toBeNull());
    expect(screen.getByRole("tab", { name: "浏览器", exact: true })).toBeTruthy();
    expect(files.getAttribute("aria-selected")).toBe("true");
    expect(useAppStore.getState()).toMatchObject({ rightStackTab: "files", rightPanelOpen: true, draft: "Keep close others draft" });
  });

  it.each([null, 5])("focuses a live neighbor after closing the active tab in a batch (refused close %s)", async refused => {
    browserFixtureCount = 6;
    browserCloseMock.mockImplementation(async id => id !== `fixture-browser-${refused}`);
    useAppStore.setState({ rightStackTab: "browser", appMode: "cowork" });
    render(<SidebarRight />);
    const fourth = await screen.findByRole("tab", { name: "浏览器 4", exact: true });
    fireEvent.click(fourth);
    expect(fourth.getAttribute("aria-selected")).toBe("true");
    browserActivateMock.mockClear();
    const second = screen.getByRole("tab", { name: "浏览器 2", exact: true });
    fireEvent.contextMenu(second, { clientX: 80, clientY: 45 });
    fireEvent.click(screen.getByRole("menuitem", { name: "关闭右侧标签页" }));
    await waitFor(() => expect(browserCloseMock).toHaveBeenCalledTimes(4));
    expect(browserCloseMock.mock.calls).toEqual([6, 5, 4, 3].map(index => [`fixture-browser-${index}`]));
    const survivor = refused ?? 2;
    const selected = screen.getByRole("tab", { name: `浏览器 ${survivor}`, exact: true });
    await waitFor(() => expect(document.activeElement === selected).toBe(true));
    expect(browserActivateMock).toHaveBeenCalledExactlyOnceWith(`fixture-browser-${survivor}`);
    expect(screen.getAllByRole("tab", { selected: true })).toEqual([selected]);
    expect(screen.getAllByRole("tab")).toHaveLength(refused ? 3 : 2);
  });

  it.each(["关闭右侧标签页", "关闭其他标签页"])("skips pinned browser guests and keeps the anchor for %s", async action => {
    const key = "minicode:right-pinned-tabs:v1";
    const pins = { A: ["browser:fixture-browser-2"] };
    localStorage.setItem(key, JSON.stringify(pins));
    browserFixtureCount = 3;
    useAppStore.setState({ conversationId: "A", appMode: "cowork", rightStackTab: "browser" });
    try {
      render(<SidebarRight />);
      const first = await screen.findByRole("tab", { name: "浏览器", exact: true });
      fireEvent.contextMenu(first, { clientX: 80, clientY: 45 });
      fireEvent.click(screen.getByRole("menuitem", { name: action }));
      expect(screen.queryByRole("dialog")).toBeNull();
      await waitFor(() => expect(browserCloseMock).toHaveBeenCalledExactlyOnceWith("fixture-browser-3"));
      expect(screen.getByRole("tab", { name: "浏览器 2", exact: true })).toBeTruthy();
      expect(first.getAttribute("aria-selected")).toBe("true");
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual(pins);
    } finally { localStorage.removeItem(key); }
  });

  it("keeps the latest active native tab on the workspace close-others command", async () => {
    browserFixtureCount = 2;
    useAppStore.setState({ conversationId: "native-others", rightStackTab: "browser", appMode: "cowork" });
    render(<SidebarRight />);
    const second = await screen.findByRole("tab", { name: "浏览器 2", exact: true });
    fireEvent.click(second);
    expect(second.getAttribute("aria-selected")).toBe("true");
    fireEvent(window, new Event("workspace:close-other-tabs"));
    await waitFor(() => expect(browserCloseMock).toHaveBeenCalledExactlyOnceWith("fixture-browser-1"));
    expect(second.getAttribute("aria-selected")).toBe("true");
  });

  it("keeps the chosen panel when a native close first selects another panel in the same close batch", async () => {
    useAppStore.setState({ rightStackTab: "files", appMode: "cowork", draft: "Keep mixed close draft" });
    render(<SidebarRight />);
    const files = await screen.findByRole("tab", { name: "文件", exact: true });
    act(() => useAppStore.getState().setRightStackTab("browser"));
    const browser = await screen.findByRole("tab", { name: "浏览器", exact: true });
    act(() => useAppStore.getState().setRightStackTab("preview"));
    await screen.findByRole("tab", { name: "打开预览", exact: true });
    fireEvent.click(browser);
    fireEvent.contextMenu(files, { clientX: 100, clientY: 80 });
    fireEvent.click(screen.getByRole("menuitem", { name: "关闭其他标签页" }));
    await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(1));
    await waitFor(() => expect(files.getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(document.activeElement).toBe(files));
    expect(useAppStore.getState()).toMatchObject({ rightStackTab: "files", rightPanelOpen: true, draft: "Keep mixed close draft" });
  });

  it.each(["conversation", "visibility", "settings"] as const)("retires deferred adjacent-tab focus when its %s owner changes", async (source) => {
    const previousVisibility = { settingsOpen: useAppStore.getState().settingsOpen,
      skillsMarketplaceOpen: useAppStore.getState().skillsMarketplaceOpen, projectsOpen: useAppStore.getState().projectsOpen };
    useAppStore.setState({ conversationId: "deferred-owner-a", rightStackTab: "files", appMode: "cowork", settingsOpen: false,
      skillsMarketplaceOpen: false, projectsOpen: false, draft: "Keep current owner draft" });
    const { rerender } = render(<SidebarRight />);
    const files = await screen.findByRole("tab", { name: "文件", exact: true });
    act(() => useAppStore.getState().setRightStackTab("preview"));
    await screen.findByRole("tab", { name: "打开预览", exact: true });
    fireEvent.click(files);
    let nextFrame = 0;
    const frames = new Map<number, FrameRequestCallback>();
    const request = vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => {
      const id = ++nextFrame; frames.set(id, callback); return id;
    });
    const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(id => { frames.delete(id); });
    const currentInput = document.createElement("textarea");
    currentInput.value = "Keep current owner draft";
    document.body.append(currentInput);
    try {
      fireEvent(window, new Event("close-tab"));
      await waitFor(() => expect(screen.queryByRole("tab", { name: "文件", exact: true })).toBeNull());
      expect(frames.size).toBeGreaterThan(0);
      const [id, callback] = [...frames.entries()].at(-1)!;
      if (source === "conversation") act(() => useAppStore.setState({ conversationId: "deferred-owner-b", rightStackTab: "tasks" }));
      else if (source === "visibility") rerender(<SidebarRight visible={false} />);
      else act(() => useAppStore.setState({ settingsOpen: true }));
      currentInput.focus();
      expect(() => act(() => callback(16))).not.toThrow();
      expect(document.activeElement).toBe(currentInput);
      expect(useAppStore.getState().draft).toBe("Keep current owner draft");
      if (source !== "settings") expect(cancel).toHaveBeenCalledWith(id);
    } finally {
      currentInput.remove(); request.mockRestore(); cancel.mockRestore();
      act(() => useAppStore.setState(previousVisibility));
    }
  });

  it("stops a pending close-other-tabs batch when its conversation changes", async () => {
    browserFixtureCount = 2;
    let finish!: (closed: boolean) => void;
    browserCloseMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    useAppStore.setState({ conversationId: "close-owner-a", rightStackTab: "browser", appMode: "cowork" });
    render(<SidebarRight />);
    await screen.findByRole("tab", { name: "浏览器 2", exact: true });
    act(() => useAppStore.getState().setRightStackTab("files"));
    fireEvent.contextMenu(await screen.findByRole("tab", { name: "文件", exact: true }), { clientX: 100, clientY: 80 });
    fireEvent.click(screen.getByRole("menuitem", { name: "关闭其他标签页" }));
    await waitFor(() => expect(browserCloseMock).toHaveBeenCalledOnce());
    act(() => useAppStore.setState({ conversationId: "close-owner-b", rightStackTab: "files", draft: "Keep new owner draft" }));
    const files = await screen.findByRole("tab", { name: "文件", exact: true });
    await act(async () => finish(false));
    expect(browserCloseMock).toHaveBeenCalledExactlyOnceWith("fixture-browser-2");
    expect(files.getAttribute("aria-selected")).toBe("true");
    expect(useAppStore.getState()).toMatchObject({ conversationId: "close-owner-b", rightStackTab: "files", rightPanelOpen: true, draft: "Keep new owner draft" });
  });

  it("uses the actual mixed tab order for native next, previous and close actions", async () => {
    browserFixtureCount = 2;
    useAppStore.setState({ rightStackTab: "browser", appMode: "cowork", draft: "Keep native tab draft" });
    render(<SidebarRight />);
    const first = await screen.findByRole("tab", { name: "浏览器", exact: true });
    const second = await screen.findByRole("tab", { name: "浏览器 2", exact: true });
    act(() => useAppStore.getState().setRightStackTab("files"));
    const files = await screen.findByRole("tab", { name: "文件", exact: true });
    fireEvent(window, new Event("next-tab"));
    await waitFor(() => expect(first.getAttribute("aria-selected")).toBe("true"));
    fireEvent(window, new Event("previous-tab"));
    await waitFor(() => expect(files.getAttribute("aria-selected")).toBe("true"));
    fireEvent(window, new Event("close-tab"));
    await waitFor(() => expect(second.getAttribute("aria-selected")).toBe("true"));
    expect(screen.queryByRole("tab", { name: "文件", exact: true })).toBeNull();
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: true, rightStackTab: "browser", draft: "Keep native tab draft" });
  });

  it("routes numbered selection to actual browser leaf tabs and mixed file tabs with their captured owner", async () => {
    browserFixtureCount = 2;
    useAppStore.setState({ conversationId: "number-owner", rightStackTab: "browser", appMode: "cowork", settingsOpen: false, skillsMarketplaceOpen: false, projectsOpen: false, draft: "Keep numbered tab draft" });
    render(<SidebarRight />);
    const second = await screen.findByRole("tab", { name: "浏览器 2", exact: true });
    fireEvent(window, new CustomEvent("select-numbered-tab", { detail: { index: 1, conversationId: "number-owner" } }));
    await waitFor(() => expect(second.getAttribute("aria-selected")).toBe("true"));
    const dirtyTab = { id: "kept-native", path: "C:/kept-native.ts", content: "Native focus unsaved", original: "Disk", loading: false };
    act(() => useAppStore.setState({ appMode: "code", editorTabs: [dirtyTab], activeTabPath: dirtyTab.path,
      panelSlots: [{ id: "chat", kind: "chat" }, { id: "editor", kind: "editor", focused: true }] }));
    fireEvent(window, new CustomEvent("select-numbered-tab", { detail: { index: 0, conversationId: "number-owner", surface: "sidebar" } }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "浏览器", exact: true }).getAttribute("aria-selected")).toBe("true"));
    expect(useAppStore.getState().editorTabs).toMatchObject([dirtyTab]);
    act(() => useAppStore.setState({ appMode: "cowork" }));
    act(() => useAppStore.getState().setRightStackTab("files"));
    const files = await screen.findByRole("tab", { name: "文件", exact: true });
    fireEvent(window, new CustomEvent("select-numbered-tab", { detail: { index: 0, conversationId: "retired-owner" } }));
    expect(files.getAttribute("aria-selected")).toBe("true");
    fireEvent(window, new CustomEvent("select-numbered-tab", { detail: { index: 1, conversationId: "number-owner" } }));
    await waitFor(() => expect(second.getAttribute("aria-selected")).toBe("true"));
    fireEvent(window, new CustomEvent("select-numbered-tab", { detail: { index: 2, conversationId: "number-owner" } }));
    await waitFor(() => expect(files.getAttribute("aria-selected")).toBe("true"));
    expect(useAppStore.getState().draft).toBe("Keep numbered tab draft");
  });

  it.each([2, 10])("selects the trailing tab of %i from either direction and never activates an unrelated overview card", async count => {
    const { selectNumberedTab, attachWorkspaceTabsBridge } = await import("../desktop/workspace-tabs-bridge");
    browserFixtureCount = count;
    const open = vi.fn();
    const original = useAppStore.getState().requestConversationSwitch;
    useAppStore.setState({ conversationId: "slots", rightStackTab: "browser", appMode: "cowork", settingsOpen: false,
      skillsMarketplaceOpen: false, projectsOpen: false, pendingConversationSwitchId: null, requestConversationSwitch: open });
    const detach = attachWorkspaceTabsBridge();
    try {
      render(<SidebarRight />);
      const first = await screen.findByRole("tab", { name: "浏览器", exact: true });
      const last = await screen.findByRole("tab", { name: "浏览器 " + count, exact: true });
      const strip = first.closest<HTMLElement>('[role="tablist"]')!;
      const clicked = vi.fn();
      last.addEventListener("click", clicked);
      act(() => {
        window.dispatchEvent(new CustomEvent("focus-tab", { detail: { index: 9 } }));
        window.dispatchEvent(new Event("focus-tab-9"));
      });
      await waitFor(() => expect(last.getAttribute("aria-selected")).toBe("true"));
      expect(clicked).toHaveBeenCalledTimes(1);
      act(() => selectNumberedTab(1));
      await waitFor(() => expect(first.getAttribute("aria-selected")).toBe("true"));
      if (count === 2) {
        act(() => selectNumberedTab(3));
        expect(first.getAttribute("aria-selected")).toBe("true");
      }
      strip.style.direction = "rtl";
      act(() => selectNumberedTab(1));
      await waitFor(() => expect(last.getAttribute("aria-selected")).toBe("true"));
      act(() => selectNumberedTab(9));
      await waitFor(() => expect(first.getAttribute("aria-selected")).toBe("true"));
      expect(open).not.toHaveBeenCalled();
      expect(useAppStore.getState()).toMatchObject({ rightStackTab: "browser", appMode: "cowork", conversationId: "slots" });
    } finally {
      detach();
      useAppStore.setState({ requestConversationSwitch: original });
    }
  });

  it("routes numbered selection to the focused code editor tabs without replacing unsaved buffers", async () => {
    await waitEditorDraftRecovery();
    const tabs = ["first", "second"].map(name => ({ id: name, path: `C:/NumberedEditor/${name}.ts`, content: `${name} unsaved`, original: `${name} disk`, loading: false, error: null }));
    useAppStore.setState({ conversationId: "editor-owner", appMode: "code", settingsOpen: false, skillsMarketplaceOpen: false, projectsOpen: false,
      editorTabs: tabs, activeTabPath: tabs[0].path, activeEditorPath: tabs[0].path,
      panelSlots: [{ id: "chat", kind: "chat" }, { id: "code", kind: "editor", focused: true }], draft: "Keep code chat draft" });
    render(<SidebarRight />);
    fireEvent(window, new CustomEvent("select-numbered-tab", { detail: { index: 1, conversationId: "editor-owner" } }));
    expect(useAppStore.getState().activeTabPath).toBe(tabs[1].path);
    act(() => useAppStore.setState({ pendingConversationSwitchId: "next" }));
    fireEvent(window, new CustomEvent("select-numbered-tab", { detail: { index: 0, conversationId: "editor-owner" } }));
    expect(useAppStore.getState().activeTabPath).toBe(tabs[1].path);
    act(() => useAppStore.setState({ pendingConversationSwitchId: null, activeTabPath: tabs[0].path }));
    fireEvent(window, new CustomEvent("select-numbered-tab", { detail: { index: 8, conversationId: "editor-owner" } }));
    expect(useAppStore.getState().activeTabPath).toBe(tabs[1].path);
    expect(useAppStore.getState().editorTabs).toMatchObject(tabs);
    expect(useAppStore.getState()).toMatchObject({ appMode: "code", conversationId: "editor-owner", draft: "Keep code chat draft" });
  });

  it("routes Control-Tab to the focused Code editor or sidebar without stealing consumed editor keys", async () => {
    await waitEditorDraftRecovery();
    const { useKeyboardShortcuts } = await import("../hooks/useKeyboardShortcuts");
    const Harness = () => { useKeyboardShortcuts(); return <><textarea aria-label="Code buffer" /><SidebarRight /></>; };
    browserFixtureCount = 2;
    const tabs = ["first.ts", "second.ts", "third.ts"].map(path => ({
      id: path, path, content: path + " unsaved", original: path, loading: false,
    }));
    useAppStore.setState({ appMode: "code", conversationId: "tab-focus", draft: "Keep Code draft",
      rightPanelOpen: true, rightStackTab: "browser", settingsOpen: false, projectsOpen: false, skillsMarketplaceOpen: false,
      editorTabs: tabs, activeTabPath: tabs[0].path, activeEditorPath: tabs[0].path,
      panelSlots: [{ id: "code", kind: "editor", focused: true }] });
    render(<Harness />);
    const first = await screen.findByRole("tab", { name: "浏览器", exact: true });
    const second = await screen.findByRole("tab", { name: "浏览器 2", exact: true });
    const editor = screen.getByRole("textbox", { name: "Code buffer" });
    const tab = { key: "Tab", code: "Tab", ctrlKey: true };
    editor.focus();
    editor.addEventListener("keydown", event => event.preventDefault(), { once: true });
    fireEvent.keyDown(editor, tab);
    expect(useAppStore.getState().activeTabPath).toBe(tabs[0].path);
    expect(fireEvent.keyDown(editor, tab)).toBe(false);
    expect(useAppStore.getState().activeTabPath).toBe(tabs[1].path);
    expect(fireEvent.keyDown(editor, { ...tab, repeat: true })).toBe(false);
    expect(useAppStore.getState().activeTabPath).toBe(tabs[2].path);
    expect(fireEvent.keyDown(editor, { ...tab, shiftKey: true })).toBe(false);
    expect(useAppStore.getState().activeTabPath).toBe(tabs[1].path);
    expect(first.getAttribute("aria-selected")).toBe("true");
    first.focus();
    expect(fireEvent.keyDown(first, tab)).toBe(false);
    await waitFor(() => expect(second.getAttribute("aria-selected")).toBe("true"));
    expect(useAppStore.getState()).toMatchObject({ activeTabPath: tabs[1].path, editorTabs: tabs, draft: "Keep Code draft" });
  });

  it.each((["terminal", "problems", "git", "budget", "debug"] as const).flatMap(bottomTab =>
    [true, false].map(editorFocused => ({ bottomTab, editorFocused })),
  ))("leaves $bottomTab native tab actions with the focused dock (editor focused=$editorFocused)", ({ bottomTab, editorFocused }) => {
    const windowClose = vi.fn(async () => true), editorClose = vi.fn();
    window.__MINICODE_RUNTIME__ = { desktop: { windowControls: { close: windowClose } } } as never;
    window.addEventListener("editor:close-tab", editorClose);
    const tabs = [
      { id: "first.ts", path: "first.ts", content: "dirty first", original: "first", loading: false },
      { id: "second.ts", path: "second.ts", content: "dirty second", original: "second", loading: false },
    ];
    useAppStore.setState({ appMode: "code", conversationId: "dock-command-owner", draft: "Keep dock owner draft",
      rightPanelOpen: false, settingsOpen: false, projectsOpen: false, skillsMarketplaceOpen: false,
      dockCollapsed: false, activeBottomTab: bottomTab,
      panelSlots: [{ id: "editor", kind: "editor", label: "Editor", focused: editorFocused }],
      activeTabPath: "first.ts", editorTabs: tabs });
    try {
      // This mounts the competing SidebarRight listener; BottomDock's own
      // routing is verified separately and by the native application run.
      render(<><SidebarRight visible={false} /><aside className="mc-bottom-drawer" data-open="true">
        <button type="button" role="tab" aria-label="Focused bottom tab">{bottomTab}</button>
      </aside></>);
      screen.getByRole("tab", { name: "Focused bottom tab" }).focus();
      for (const command of ["next-tab", "previous-tab", "close-tab"]) {
        fireEvent(window, new CustomEvent(command, { detail: { source: "keyboard" } }));
        expect(windowClose).not.toHaveBeenCalled();
        expect(editorClose).not.toHaveBeenCalled();
        expect(useAppStore.getState()).toMatchObject({ activeTabPath: "first.ts", editorTabs: tabs,
          activeBottomTab: bottomTab, dockCollapsed: false, conversationId: "dock-command-owner", draft: "Keep dock owner draft" });
      }
    } finally { window.removeEventListener("editor:close-tab", editorClose); }
  });

  it.each([
    { dockCollapsed: true, domOpen: true },
    { dockCollapsed: false, domOpen: false },
  ])("does not claim native editor close for a closed dock ($dockCollapsed/$domOpen)", ({ dockCollapsed, domOpen }) => {
    const close = vi.fn();
    window.addEventListener("editor:close-tab", close);
    useAppStore.setState({ appMode: "code", rightPanelOpen: false, settingsOpen: false, projectsOpen: false, skillsMarketplaceOpen: false,
      dockCollapsed, panelSlots: [{ id: "editor", kind: "editor", label: "Editor", focused: true }],
      activeTabPath: "first.ts", editorTabs: [{ id: "first.ts", path: "first.ts", content: "dirty first", original: "first", loading: false }] });
    try {
      render(<><SidebarRight visible={false} /><aside className="mc-bottom-drawer" data-open={domOpen ? "true" : "false"}>
        <button type="button" aria-label="Inactive dock focus">Inactive dock</button>
      </aside></>);
      screen.getByRole("button", { name: "Inactive dock focus" }).focus();
      fireEvent(window, new CustomEvent("close-tab", { detail: { source: "keyboard" } }));
      expect(close).toHaveBeenCalledOnce();
    } finally { window.removeEventListener("editor:close-tab", close); }
  });

  it("routes native tab actions to the focused Code editor without dropping dirty buffers", () => {
    const close = vi.fn();
    window.addEventListener("editor:close-tab", close);
    useAppStore.setState({ appMode: "code", rightPanelOpen: false, settingsOpen: false, projectsOpen: false, skillsMarketplaceOpen: false,
      panelSlots: [{ id: "editor", kind: "editor", label: "Editor", focused: true }],
      activeTabPath: "first.ts", editorTabs: [
        { id: "first.ts", path: "first.ts", content: "dirty first", original: "first", loading: false },
        { id: "second.ts", path: "second.ts", content: "dirty second", original: "second", loading: false },
      ] });
    try {
      render(<SidebarRight visible={false} />);
      fireEvent(window, new Event("next-tab"));
      expect(useAppStore.getState().activeTabPath).toBe("second.ts");
      fireEvent(window, new Event("previous-tab"));
      expect(useAppStore.getState().activeTabPath).toBe("first.ts");
      fireEvent(window, new Event("close-tab"));
      expect(close).toHaveBeenCalledOnce();
      expect(useAppStore.getState().editorTabs.map(tab => tab.content)).toEqual(["dirty first", "dirty second"]);
    } finally { window.removeEventListener("editor:close-tab", close); }
  });

  it("uses the existing native window-close lifecycle only when no visible tab can close", () => {
    const close = vi.fn(async (_source?: "button" | "keyboard") => {});
    window.__MINICODE_RUNTIME__ = { desktop: { windowControls: { close } } } as never;
    useAppStore.setState({ appMode: "cowork", rightPanelOpen: false, draft: "Keep before native lifecycle" });
    const view = render(<SidebarRight visible={false} />);
    fireEvent(window, new Event("close-tab"));
    expect(close).toHaveBeenCalledOnce();
    expect(close).toHaveBeenLastCalledWith();
    expect(useAppStore.getState().draft).toBe("Keep before native lifecycle");
    fireEvent(window, new CustomEvent("close-tab", { detail: { source: "keyboard" } }));
    expect(close).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenLastCalledWith("keyboard");
    view.unmount();
    fireEvent(window, new Event("close-tab"));
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("closes the live owned tab after returning from settings before the visibility prop catches up", async () => {
    const close = vi.fn(async () => {});
    window.__MINICODE_RUNTIME__ = { desktop: { windowControls: { close } } } as never;
    useAppStore.setState({ appMode: "cowork", rightStackTab: "files", rightPanelOpen: true, settingsOpen: false, projectsOpen: false, skillsMarketplaceOpen: false });
    render(<SidebarRight visible={false} />);
    await waitFor(() => expect(document.querySelector('[data-workspace-tab-key="files"]')).toBeTruthy());
    fireEvent(window, new Event("close-tab"));
    expect(close).not.toHaveBeenCalled();
    expect(useAppStore.getState().rightPanelOpen).toBe(false);
  });

  it("expands the existing preview and restores it without remounting the panel", async () => {
    useAppStore.setState({ rightStackTab: "browser" });
    const { container } = render(<SidebarRight />);
    const panel = await screen.findByText("Browser Control panel");
    const aside = container.querySelector("aside")!;
    fireEvent.click(screen.getByRole("button", { name: "进入完整视图" }));
    expect(useAppStore.getState().rightPanelExpanded).toBe(true);
    expect(aside.getAttribute("data-expanded")).toBe("true");
    expect(aside.style.maxWidth).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "退出全屏视图" }));
    expect(useAppStore.getState().rightPanelExpanded).toBe(false);
    expect(screen.getByText("Browser Control panel")).toBe(panel);
  });

  it("keeps a clipped workspace row reachable with arrows, Home/End, numbered and adjacent commands", async () => {
    browserFixtureCount = 12;
    const owner = "workspace-overflow";
    useAppStore.setState({ appMode: "cowork", conversationId: owner, rightStackTab: "browser", draft: "Keep narrow draft" });
    render(<SidebarRight />);
    const last = await screen.findByRole("tab", { name: "浏览器 12" });
    const first = screen.getByRole("tab", { name: "浏览器" });
    const track = screen.getByRole("tablist", { name: "聊天选项卡" });
    Object.defineProperty(track, "scrollWidth", { configurable: true, value: 1080 });
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 201 });
    act(() => notifyTabResize());
    expect(track.getAttribute("data-overflow")).toBe("true");
    expect(screen.queryByRole("button", { name: "已打开的面板" })).toBeNull();
    const selected = async (target: HTMLElement) => {
      await waitFor(() => expect(target.getAttribute("aria-selected")).toBe("true"));
      expect(track.querySelectorAll('[role="tab"][aria-selected="true"]')).toHaveLength(1);
      expect(document.activeElement).toBe(target);
      expect(scrollIntoViewMock.mock.instances.at(-1)).toBe(target.closest("[data-workspace-tab-key]"));
    };
    first.focus();
    fireEvent.keyDown(first, { key: "End" });
    await selected(last);
    fireEvent.keyDown(last, { key: "ArrowRight" });
    await selected(first);
    fireEvent(window, new CustomEvent("select-numbered-tab", { detail: { index: 8, conversationId: owner } }));
    await selected(last);
    fireEvent(window, new Event("previous-tab"));
    await selected(screen.getByRole("tab", { name: "浏览器 11" }));
    fireEvent(window, new Event("next-tab"));
    await selected(last);
    fireEvent.keyDown(last, { key: "Home" });
    await selected(first);
    expect(browserFixtureMounts).toBe(1);
    expect(useAppStore.getState().draft).toBe("Keep narrow draft");
  });

  it("removes the Code chooser on a mode change without re-opening the menu on return", async () => {
    browserFixtureCount = 6;
    useAppStore.setState({ appMode: "code", rightStackTab: "browser" });
    render(<SidebarRight />);
    const tab = await screen.findByRole("tab", { name: "浏览器 5" });
    const track = screen.getByRole("tablist", { name: "聊天选项卡" });
    Object.defineProperty(track, "scrollWidth", { configurable: true, value: 540 });
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 148 });
    act(() => notifyTabResize());
    fireEvent.click(screen.getByRole("button", { name: "已打开的面板" }));
    expect(screen.getByRole("menu")).toBeTruthy();
    act(() => useAppStore.setState({ appMode: "cowork" }));
    expect(screen.queryByRole("button", { name: "已打开的面板" })).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(tab);
    expect(tab.getAttribute("aria-selected")).toBe("true");
    act(() => useAppStore.setState({ appMode: "code" }));
    expect(screen.getByRole("button", { name: "已打开的面板" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(browserFixtureMounts).toBe(1);
  });

  it("reveals the current tab after its Code container shrinks and offers an overflow chooser", async () => {
    useAppStore.setState({ appMode: "code", rightStackTab: "browser" });
    render(<SidebarRight />);
    await screen.findByText("Browser Control panel");
    act(() => useAppStore.getState().setRightStackTab("artifacts"));
    const track = screen.getByRole("tablist", { name: "聊天选项卡" });
    Object.defineProperty(track, "scrollWidth", { configurable: true, value: 680 });
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 260 });
    scrollIntoViewMock.mockClear();
    act(() => notifyTabResize());
    await waitFor(() => expect(scrollIntoViewMock.mock.instances.at(-1)?.getAttribute("data-sidebar-tab-frame")).toBe("artifacts"));
    fireEvent.click(screen.getByRole("button", { name: "已打开的面板" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "浏览器" }));
    expect(useAppStore.getState().rightStackTab).toBe("browser");
  });

  it("follows the actual opened-panels trigger on window resize while retaining tab contents and drafts", async () => {
    terminalFixtureCount = 1;
    const dirtyTab = { id: "menu-buffer", path: "C:/menu-buffer.ts", content: "Unsaved menu buffer", original: "Disk", loading: false };
    useAppStore.setState({ appMode: "code", conversationId: "menu-resize-owner", rightStackTab: "terminal", activeTerminalSessionId: "fixture-terminal-1", draft: "Keep resize draft", editorTabs: [dirtyTab] });
    render(<SidebarRight />);
    const reading = await screen.findByLabelText("terminal fixture reading state") as HTMLTextAreaElement;
    fireEvent.change(reading, { target: { value: "Retained terminal reading" } });
    reading.setSelectionRange(3, 12);
    act(() => useAppStore.getState().setRightStackTab("diff"));
    act(() => useAppStore.getState().setRightStackTab("artifacts"));
    const track = screen.getByRole("tablist", { name: "聊天选项卡" });
    Object.defineProperty(track, "scrollWidth", { configurable: true, value: 900 });
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 260 });
    act(() => notifyTabResize());
    const trigger = screen.getByRole("button", { name: "已打开的面板" });
    let right = 1480, bottom = 64;
    vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => ({ left: right - 28, right, top: bottom - 28, bottom, width: 28, height: 28, x: right - 28, y: bottom - 28, toJSON: () => ({}) }));
    const tabKeys = [...track.querySelectorAll("[data-workspace-tab-key]")].map(tab => tab.getAttribute("data-workspace-tab-key"));
    fireEvent.pointerDown(trigger, { button: 0 }); fireEvent.mouseDown(trigger, { button: 0 });
    fireEvent.pointerUp(trigger, { button: 0 }); fireEvent.mouseUp(trigger, { button: 0 }); fireEvent.click(trigger);
    const menu = screen.getByRole("menu");
    Object.defineProperty(menu, "offsetWidth", { configurable: true, value: 240 });
    Object.defineProperty(menu, "offsetHeight", { configurable: true, value: 120 });
    fireEvent(window, new Event("resize"));
    expect(menu.style.left).toBe("1240px"); expect(menu.style.top).toBe("70px");
    right = 1680; bottom = 96;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1800, writable: true });
    fireEvent(window, new Event("resize"));
    expect(screen.getByRole("menu")).toBe(menu);
    expect(menu.style.left).toBe("1440px"); expect(menu.style.top).toBe("102px");
    expect(screen.getByRole("button", { name: "已打开的面板" })).toBe(trigger);
    expect([...track.querySelectorAll("[data-workspace-tab-key]")].map(tab => tab.getAttribute("data-workspace-tab-key"))).toEqual(tabKeys);
    expect(screen.getByLabelText("terminal fixture reading state")).toBe(reading);
    expect([reading.value, reading.selectionStart, reading.selectionEnd]).toEqual(["Retained terminal reading", 3, 12]);
    expect(useAppStore.getState()).toMatchObject({ conversationId: "menu-resize-owner", draft: "Keep resize draft", editorTabs: [dirtyTab] });
  });

  it("retires the opened-panels menu when widening removes its overflow trigger", async () => {
    useAppStore.setState({ appMode: "code", rightStackTab: "browser", draft: "Keep overflow draft" });
    render(<SidebarRight />);
    const content = await screen.findByText("Browser Control panel");
    act(() => useAppStore.getState().setRightStackTab("artifacts"));
    const track = screen.getByRole("tablist", { name: "聊天选项卡" });
    Object.defineProperty(track, "scrollWidth", { configurable: true, value: 680 });
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 260 });
    act(() => notifyTabResize());
    fireEvent.click(screen.getByRole("button", { name: "已打开的面板" }));
    expect(screen.getByRole("menu")).toBeTruthy();
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 900 });
    // A native resize delivers the strip's ResizeObserver after the owner's window event.
    // The button can therefore disappear without another SidebarRight render.
    await act(async () => { notifyTabResize(); await Promise.resolve(); });
    expect(screen.queryByRole("button", { name: "已打开的面板" })).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 260 });
    act(() => notifyTabResize());
    expect(screen.getByRole("button", { name: "已打开的面板" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByText("Browser Control panel")).toBe(content);
    expect(useAppStore.getState().draft).toBe("Keep overflow draft");
  });

  it("toggles the opened-panels menu with a full mouse sequence on its own anchor and returns focus on Escape", async () => {
    useAppStore.setState({ appMode: "code", rightStackTab: "browser" });
    render(<SidebarRight />);
    await screen.findByText("Browser Control panel");
    act(() => useAppStore.getState().setRightStackTab("artifacts"));
    const track = screen.getByRole("tablist", { name: "聊天选项卡" });
    Object.defineProperty(track, "scrollWidth", { configurable: true, value: 680 });
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 260 });
    act(() => notifyTabResize());
    const trigger = screen.getByRole("button", { name: "已打开的面板" });
    const press = () => {
      fireEvent.pointerDown(trigger, { button: 0 }); fireEvent.mouseDown(trigger, { button: 0 });
      trigger.focus(); fireEvent.pointerUp(trigger, { button: 0 }); fireEvent.mouseUp(trigger, { button: 0 }); fireEvent.click(trigger);
    };
    press(); expect(screen.getByRole("menu")).toBeTruthy();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1)); });
    press(); expect(screen.queryByRole("menu")).toBeNull();
    press(); const menu = screen.getByRole("menu");
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull(); expect(document.activeElement).toBe(trigger);
    press(); fireEvent.click(screen.getByRole("menuitem", { name: "浏览器" }));
    expect(useAppStore.getState().rightStackTab).toBe("browser"); expect(screen.queryByRole("menu")).toBeNull();
  });

  it.each(["visible", "open", "ancestor", "conversation"])("retires header menus when their %s owner changes and keeps retained panels", async (source) => {
    useAppStore.setState({ appMode: "code", conversationId: "menu-owner", rightStackTab: "diff", draft: "Keep panel draft" });
    const panel = (visible: boolean) => <PanelVisibilityContext.Provider value={source === "ancestor" ? visible : true}>
      <SidebarRight visible={source === "visible" ? visible : true} />
    </PanelVisibilityContext.Provider>;
    const view = render(panel(true));
    const content = await screen.findByText("Diff panel");
    const switchAway = () => {
      if (source === "open") act(() => useAppStore.setState({ rightPanelOpen: false }));
      else if (source === "conversation") act(() => useAppStore.setState({ conversationId: "another-owner" }));
      else view.rerender(panel(false));
    };
    const switchBack = () => {
      if (source === "open") act(() => useAppStore.setState({ rightPanelOpen: true }));
      else if (source === "conversation") act(() => useAppStore.setState({ conversationId: "menu-owner" }));
      else view.rerender(panel(true));
    };
    fireEvent.contextMenu(screen.getByRole("tab", { name: "打开变更" }).closest('[data-sidebar-tab-frame]')!);
    expect(screen.getByRole("menu", { name: "标签页操作" })).toBeTruthy();
    switchAway(); expect(screen.queryByRole("menu")).toBeNull();
    switchBack(); expect(screen.queryByRole("menu")).toBeNull();
    const track = screen.getByRole("tablist", { name: "聊天选项卡" });
    Object.defineProperty(track, "scrollWidth", { configurable: true, value: 680 });
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 260 });
    act(() => notifyTabResize());
    fireEvent.click(screen.getByRole("button", { name: "已打开的面板" }));
    expect(screen.getByRole("menu")).toBeTruthy();
    switchAway(); expect(screen.queryByRole("menu")).toBeNull();
    switchBack(); expect(screen.queryByRole("menu")).toBeNull();
    if (source !== "conversation") expect(screen.getByText("Diff panel")).toBe(content);
    expect(useAppStore.getState().draft).toBe("Keep panel draft");
  });

  it.each(["visible", "open", "ancestor"])("retires portaled header focus and controls when their %s owner hides without remounting panels", async source => {
    useAppStore.setState({ conversationId: "portal-owner", rightStackTab: "diff", draft: "Keep portal draft" });
    const titlebar = document.createElement("div");
    document.body.appendChild(titlebar);
    const panel = (visible: boolean) => <PanelVisibilityContext.Provider value={source === "ancestor" ? visible : true}>
      <SidebarRight titlebar={titlebar} visible={source === "visible" ? visible : true} />
    </PanelVisibilityContext.Provider>;
    const view = render(panel(true));
    try {
      const content = await screen.findByText("Diff panel");
      const tab = within(titlebar).getByRole("tab", { name: "打开变更" });
      tab.focus();
      expect(document.activeElement).toBe(tab);
      if (source === "open") act(() => useAppStore.setState({ rightPanelOpen: false }));
      else view.rerender(panel(false));
      expect(document.activeElement).not.toBe(tab);
      expect(within(titlebar).queryByRole("tab")).toBeNull();
      expect(tab.closest("[inert]")).not.toBeNull();
      expect((view.container.querySelector("aside")! as HTMLElement & { inert: boolean }).inert).toBe(true);
      if (source === "open") act(() => useAppStore.setState({ rightPanelOpen: true }));
      else view.rerender(panel(true));
      expect(within(titlebar).getByRole("tab", { name: "打开变更" })).toBe(tab);
      expect(tab.closest("[inert]")).toBeNull();
      expect(screen.getByText("Diff panel")).toBe(content);
      expect(useAppStore.getState().draft).toBe("Keep portal draft");
    } finally {
      view.unmount();
      titlebar.remove();
    }
  });

  it("keeps embedded terminal ownership independent of the right drawer while respecting its containing panel", async () => {
    useAppStore.setState({ rightPanelOpen: false });
    const panel = (visible: boolean) => <PanelVisibilityContext.Provider value={visible}>
      <SidebarRight embedded initialTab="terminal" />
    </PanelVisibilityContext.Provider>;
    const view = render(panel(true));
    const terminal = await screen.findByText("Terminal panel");
    const aside = view.container.querySelector("aside")!;
    expect(aside.dataset.open).toBe("true");
    fireEvent.contextMenu(screen.getByRole("tab").closest('[data-sidebar-tab-frame]')!);
    expect(screen.getByRole("menu", { name: "标签页操作" })).toBeTruthy();
    view.rerender(panel(false));
    expect(aside.dataset.open).toBe("false");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(terminal.isConnected).toBe(true);
    view.rerender(panel(true));
    expect(screen.getByText("Terminal panel")).toBe(terminal);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(useAppStore.getState().rightPanelOpen).toBe(false);
  });

  it("opens the sidebar tab menu at the focused button via Shift+F10 or ContextMenu without selecting it", async () => {
    browserFixtureCount = 2;
    terminalFixtureCount = 1;
    useAppStore.setState({ rightStackTab: "browser", appMode: "cowork", draft: "Keep menu draft" });
    render(<SidebarRight />);
    const browser = await screen.findByRole("tab", { name: "浏览器", exact: true });
    act(() => useAppStore.getState().setRightStackTab("terminal"));
    const terminal = await screen.findByRole("tab", { name: "终端 1" });
    act(() => useAppStore.getState().setRightStackTab("diff"));
    const changes = await screen.findByRole("tab", { name: "打开变更" });

    for (const tab of [browser, terminal, changes]) {
      const events: MouseEvent[] = [];
      tab.addEventListener("contextmenu", event => events.push(event as MouseEvent));
      vi.spyOn(tab, "getBoundingClientRect").mockReturnValue(new DOMRect(124, 8, 147, 26));
      for (const shortcut of [{ key: "F10", shiftKey: true }, { key: "ContextMenu" }]) {
        tab.focus();
        expect(fireEvent.keyDown(tab, shortcut)).toBe(false);
        expect(events).toHaveLength(1);
        const menuEvent = events.pop()!;
        expect(menuEvent.target).toBe(tab);
        expect(menuEvent).toMatchObject({ bubbles: true, cancelable: true, defaultPrevented: true, clientX: 124, clientY: 34 });
        const menu = screen.getByRole("menu", { name: "标签页操作" });
        expect([menu.style.left, menu.style.top]).toEqual(["124px", "34px"]);
        expect(document.activeElement).toBe(menu);
        fireEvent.keyDown(menu, { key: "Escape" });
        expect(screen.queryByRole("menu")).toBeNull();
        expect(document.activeElement).toBe(tab);
        expect(changes.getAttribute("aria-selected")).toBe("true");
        expect(useAppStore.getState()).toMatchObject({ rightStackTab: "diff", draft: "Keep menu draft" });
      }
    }
  });

  it("orders browser tab actions around pin, rename and live audio controls without activating the target", async () => {
    browserFixtureCount = 2;
    useAppStore.setState({ rightStackTab: "browser", appMode: "cowork" });
    render(<SidebarRight />);
    const active = await screen.findByRole("tab", { name: "浏览器" });
    const other = screen.getByRole("tab", { name: "浏览器 2" });
    const openMenu = () => {
      other.focus();
      fireEvent.keyDown(other, { key: "F10", shiftKey: true });
      return screen.getByRole("menu", { name: "标签页操作" });
    };
    const snapshot = { id: "fixture-browser-2", title: "Target", url: "https://example.test/", muted: false };
    getBrowserTabMock.mockReturnValue({ ...snapshot, url: "" });
    const empty = openMenu();
    expect(within(empty).getAllByRole("menuitem").map(item => item.textContent)).toEqual([
      "置顶到侧边栏", "在右侧打开新标签页", "重新加载", "复制标签页", "重命名", "关闭", "关闭其他标签页", "关闭右侧标签页", "关闭所有标签页",
    ]);
    fireEvent.keyDown(empty, { key: "Escape" });
    getBrowserTabMock.mockReturnValue({ ...snapshot, isSuspended: true });
    const suspended = openMenu();
    expect(within(suspended).getByRole("menuitem", { name: "复制 URL" })).toBeTruthy();
    expect(within(suspended).getByRole("menuitem", { name: "在外部浏览器中打开" })).toBeTruthy();
    expect(within(suspended).queryByRole("menuitem", { name: /静音/ })).toBeNull();
    fireEvent.keyDown(suspended, { key: "Escape" });
    for (const muted of [false, true]) {
      getBrowserTabMock.mockReturnValue({ ...snapshot, muted });
      const menu = openMenu();
      fireEvent.click(within(menu).getByRole("menuitem", { name: muted ? "取消标签页静音" : "将标签页静音" }));
      expect(toggleBrowserMuteMock).toHaveBeenLastCalledWith(snapshot.id);
      expect(active.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(other);
    }
    expect(toggleBrowserMuteMock).toHaveBeenCalledTimes(2);
  });

  it("moves the selected live web tab from the keyboard menu and blocks suspended pages", async () => {
    browserFixtureCount = 2;
    canMoveBrowserTabs = true;
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "browser", appMode: "cowork" });
    render(<SidebarRight />);
    const active = await screen.findByRole("tab", { name: "浏览器" });
    const other = screen.getByRole("tab", { name: "浏览器 2" });
    const page = { id: "fixture-browser-2", title: "Target", url: "https://example.test/", muted: false };
    for (const state of [{ url: "" }, { isSuspended: true }]) {
      getBrowserTabMock.mockReturnValue({ ...page, ...state, canDetach: false });
      fireEvent.contextMenu(other);
      const move = screen.getByRole("menuitem", { name: "移至新窗口" });
      expect(move.matches(':disabled,[aria-disabled="true"]')).toBe(true);
      fireEvent.click(move);
      expect(moveBrowserTabMock).not.toHaveBeenCalled();
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    }
    getBrowserTabMock.mockReturnValue({ ...page, canDetach: true });
    other.focus();
    fireEvent.keyDown(other, { key: "F10", shiftKey: true });
    const move = screen.getByRole("menuitem", { name: "移至新窗口" });
    expect(move.querySelector("svg")).toBeTruthy();
    move.focus();
    fireEvent.keyDown(move, { key: "Enter" });
    fireEvent.click(move, { detail: 0 }); // Native Enter activation on a button.
    expect(moveBrowserTabMock).toHaveBeenCalledExactlyOnceWith(page.id);
    expect(browserCloseMock).not.toHaveBeenCalled();
    expect(active.getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("keeps modified shortcuts and auxiliary controls outside sidebar tab keyboard menus", async () => {
    useAppStore.setState({ rightStackTab: "diff" });
    render(<SidebarRight />);
    const tab = await screen.findByRole("tab", { name: "打开变更" });
    const close = tab.parentElement!.querySelector<HTMLButtonElement>("[data-panel-tab-close]")!;
    expect(close.getAttribute("data-app-shell-tab-close-button")).toBe("true");
    expect(fireEvent.keyDown(tab, { key: "F10" })).toBe(true);
    for (const shortcut of [{ key: "F10", shiftKey: true }, { key: "ContextMenu" }]) {
      for (const modifier of ["altKey", "ctrlKey", "metaKey"]) {
        expect(fireEvent.keyDown(tab, { ...shortcut, [modifier]: true })).toBe(true);
      }
      expect(fireEvent.keyDown(close, shortcut)).toBe(true);
      tab.parentElement!.setAttribute("inert", "");
      expect(fireEvent.keyDown(tab, shortcut)).toBe(true);
      tab.parentElement!.removeAttribute("inert");
      expect(screen.queryByRole("menu")).toBeNull();
    }
    fireEvent.contextMenu(tab, { clientX: 225, clientY: 19 });
    const menu = screen.getByRole("menu", { name: "标签页操作" });
    expect([menu.style.left, menu.style.top]).toEqual(["225px", "19px"]);
    expect(screen.getByRole("tab", { name: "打开变更" })).toBe(tab);
  });

  it("only consumes plain Delete on a closable sidebar tab button", async () => {
    browserFixtureCount = 2;
    terminalFixtureCount = 1;
    useAppStore.setState({ rightStackTab: "browser", appMode: "cowork", draft: "Keep keyboard draft" });
    render(<SidebarRight />);
    const browser = await screen.findByRole("tab", { name: "浏览器", exact: true });
    act(() => useAppStore.getState().setRightStackTab("terminal"));
    const terminal = await screen.findByRole("tab", { name: "终端 1" });
    act(() => useAppStore.getState().setRightStackTab("diff"));
    const changes = await screen.findByRole("tab", { name: "打开变更" });
    for (const tab of [browser, terminal, changes]) {
      for (const modifier of ["altKey", "ctrlKey", "metaKey", "shiftKey"]) {
        expect(fireEvent.keyDown(tab, { key: "Delete", [modifier]: true })).toBe(true);
      }
      expect(tab.getAttribute("aria-keyshortcuts")).toBe("Delete");
      const close = tab.parentElement!.querySelector<HTMLButtonElement>("[data-panel-tab-close]")!;
      expect(fireEvent.keyDown(close, { key: "Delete" })).toBe(true);
      close.disabled = true;
      expect(fireEvent.keyDown(tab, { key: "Delete" })).toBe(true);
      close.disabled = false;
      tab.parentElement!.setAttribute("inert", "");
      expect(fireEvent.keyDown(tab, { key: "Delete" })).toBe(true);
      tab.parentElement!.removeAttribute("inert");
    }
    expect(browserCloseMock).not.toHaveBeenCalled();
    expect(terminalCloseMock).not.toHaveBeenCalled();
    expect(changes.getAttribute("aria-selected")).toBe("true");
    expect(fireEvent.keyDown(browser, { key: "Delete" })).toBe(false);
    await waitFor(() => expect(screen.queryByRole("tab", { name: "浏览器", exact: true })).toBeNull());
    expect(browserCloseMock).toHaveBeenCalledExactlyOnceWith("fixture-browser-1");
    expect(useAppStore.getState()).toMatchObject({ rightStackTab: "diff", draft: "Keep keyboard draft" });
  });

  it("returns Delete focus to the selected tab without activating it again", async () => {
    browserFixtureCount = 3;
    useAppStore.setState({ rightStackTab: "browser", appMode: "cowork" });
    render(<SidebarRight />);
    const selected = await screen.findByRole("tab", { name: "浏览器", exact: true });
    const closed = await screen.findByRole("tab", { name: "浏览器 2" });
    const click = vi.fn();
    selected.addEventListener("click", click);
    closed.focus();
    fireEvent.keyDown(closed, { key: "Delete" });
    await waitFor(() => expect(document.activeElement).toBe(selected));
    expect(click).not.toHaveBeenCalled();
    expect(selected.getAttribute("aria-selected")).toBe("true");
  });

  it("waits for a single pending Delete and preserves external focus after a retry", async () => {
    browserFixtureCount = 2;
    let finish!: (closed: boolean) => void;
    const pending = () => new Promise<boolean>(resolve => { finish = resolve; });
    browserCloseMock.mockImplementationOnce(pending).mockImplementationOnce(pending);
    useAppStore.setState({ rightStackTab: "browser", appMode: "cowork" });
    render(<><input aria-label="other editor" /><SidebarRight /></>);
    const first = await screen.findByRole("tab", { name: "浏览器", exact: true });
    const other = screen.getByLabelText("other editor");
    first.focus();
    fireEvent.keyDown(first, { key: "Delete" });
    fireEvent.keyDown(first, { key: "Delete", repeat: true });
    expect(browserCloseMock).toHaveBeenCalledTimes(1);
    await act(async () => finish(false));
    expect(document.activeElement).toBe(first);
    expect(first.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(first, { key: "Delete" });
    expect(browserCloseMock).toHaveBeenCalledTimes(2);
    other.focus();
    await act(async () => finish(true));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "浏览器", exact: true })).toBeNull());
    await act(async () => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    expect(document.activeElement).toBe(other);
  });

  it.each([true, false])("returns final Delete focus only to an available composer (ready=%s)", async ready => {
    useAppStore.setState({ rightStackTab: "tasks" });
    render(<><textarea aria-label="main draft" defaultValue="Keep draft" /><SidebarRight /></>);
    const input = screen.getByLabelText("main draft") as HTMLTextAreaElement;
    const release = registerComposerPromptInput({ input, workspaceRoot: "/test", isPrimaryComposer: true,
      isInputActive: () => ready, appendPromptText: vi.fn() });
    try {
      const tab = screen.getByRole("tab", { name: "打开上下文" });
      tab.focus();
      fireEvent.keyDown(tab, { key: "Delete" });
      await waitFor(() => expect(useAppStore.getState().rightPanelOpen).toBe(false));
      await act(async () => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
      expect(document.activeElement === input).toBe(ready);
      expect(input.value).toBe("Keep draft");
    } finally { release(); }
  });

  it("keeps a pinned Delete on the original trigger after cancellation", async () => {
    const pins = "minicode:right-pinned-tabs:v1";
    const pinned = { A: ["browser:fixture-browser-2"] };
    localStorage.setItem(pins, JSON.stringify(pinned));
    browserFixtureCount = 2;
    useAppStore.setState({ conversationId: "A", rightStackTab: "browser", appMode: "cowork" });
    try {
      render(<SidebarRight />);
      const tab = await screen.findByRole("tab", { name: "浏览器 2" });
      tab.focus();
      fireEvent.keyDown(tab, { key: "Delete" });
      const cancel = within(await screen.findByRole("dialog")).getByRole("button", { name: "取消" });
      expect(document.activeElement).toBe(cancel);
      await act(async () => { fireEvent.click(cancel); });
      expect(document.activeElement).toBe(tab);
      expect(browserCloseMock).not.toHaveBeenCalled();
      expect(JSON.parse(localStorage.getItem(pins)!)).toEqual(pinned);
    } finally { localStorage.removeItem(pins); }
  });

  it("skips disabled and inert tabs in both directions without reactivating the same target", async () => {
    browserFixtureCount = 4;
    useAppStore.setState({ rightStackTab: "browser", appMode: "cowork" });
    render(<SidebarRight />);
    await screen.findByRole("tab", { name: "浏览器 4" });
    const [first, disabled, inert, last] = screen.getAllByRole("tab");
    disabled.setAttribute("disabled", "");
    inert.parentElement!.setAttribute("inert", "");
    const click = vi.fn();
    first.addEventListener("click", click);
    first.focus();
    fireEvent.keyDown(first, { key: "Home" });
    expect(click).not.toHaveBeenCalled();
    fireEvent.keyDown(first, { key: "ArrowRight" });
    expect(document.activeElement).toBe(last);
    screen.getByRole("tablist", { name: "聊天选项卡" }).style.direction = "rtl";
    inert.parentElement!.removeAttribute("inert");
    fireEvent.keyDown(last, { key: "ArrowRight" });
    expect(document.activeElement).toBe(inert);
    fireEvent.keyDown(inert, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(last);
  });

  it("activates shared mouse tabs before drag and consumes only the following pointer click", async () => {
    browserFixtureCount = 2;
    useAppStore.setState({ rightStackTab: "browser", appMode: "cowork" });
    render(<SidebarRight />);
    const first = await screen.findByRole("tab", { name: "浏览器" });
    const second = screen.getByRole("tab", { name: "浏览器 2" });
    first.focus();
    const press = { button: 0, pointerType: "mouse", pointerId: 7, clientX: 230, clientY: 18 };
    fireEvent.pointerDown(second, press);
    expect(second.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(second);
    fireEvent.pointerUp(second, press);
    fireEvent.click(second, { detail: 1 });
    expect(browserActivateMock).toHaveBeenCalledExactlyOnceWith("fixture-browser-2");
    fireEvent.pointerDown(first, press);
    fireEvent.pointerMove(first, { ...press, clientX: 280 });
    fireEvent.pointerUp(first, { ...press, clientX: 280 });
    fireEvent.click(first, { detail: 1 });
    expect(first.getAttribute("aria-selected")).toBe("true");
    expect(browserActivateMock).toHaveBeenCalledTimes(2);
    fireEvent.pointerDown(second, { ...press, pointerType: "touch" });
    expect(first.getAttribute("aria-selected")).toBe("true");
    fireEvent.pointerUp(second, { ...press, pointerType: "touch" });
    fireEvent.click(second, { detail: 1 });
    expect(second.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(first, { detail: 0 });
    expect(browserActivateMock).toHaveBeenCalledTimes(4);
    expect(first.getAttribute("aria-selected")).toBe("true");
  });

  it("leaves the active tab alone on a Mac control-click, context press or middle press", async () => {
    browserFixtureCount = 2;
    const runtime = window.__MINICODE_RUNTIME__;
    try {
      window.__MINICODE_RUNTIME__ = { desktop: { platformInfo: { platform: "darwin" } } } as never;
      useAppStore.setState({ rightStackTab: "browser", appMode: "cowork" });
      render(<SidebarRight />);
      const first = await screen.findByRole("tab", { name: "浏览器" });
      const second = screen.getByRole("tab", { name: "浏览器 2" });
      first.focus();
      for (const gesture of [{ button: 2 }, { button: 1 }, { button: 0, ctrlKey: true }]) {
        fireEvent.pointerDown(second, { ...gesture, pointerType: "mouse", pointerId: 4 });
        expect(fireEvent.mouseDown(second, gesture)).toBe(false);
        fireEvent.pointerUp(second, { ...gesture, pointerType: "mouse", pointerId: 4 });
      }
      fireEvent.click(second, { ctrlKey: true, detail: 1 });
      expect(browserActivateMock).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(first);
      expect(first.getAttribute("aria-selected")).toBe("true");
    } finally {
      window.__MINICODE_RUNTIME__ = runtime;
    }
  });

  it("moves only live mouse drags outside the strip, reserves sidebar drops and rechecks the guest on release", async () => {
    canMoveBrowserTabs = true;
    useAppStore.setState({ rightStackTab: "browser", appMode: "cowork" });
    const target = { id: "fixture-browser-1", url: "https://example.test/", title: "Fixture", muted: false, canDetach: true };
    getBrowserTabMock.mockReturnValue(target);
    render(<SidebarRight />);
    const button = await screen.findByRole("tab", { name: "浏览器" });
    const row = button.closest<HTMLElement>("[data-app-shell-tab-row]")!;
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(500, 8, 740, 28));
    const strip = screen.getByRole("tablist", { name: "聊天选项卡" });
    const capture = vi.spyOn(strip, "setPointerCapture");
    const down = (pointerType = "mouse") => fireEvent.pointerDown(button, {
      pointerId: 11, pointerType, button: 0, clientX: 550, clientY: 20,
    });
    const move = (x: number, y: number) => fireEvent.pointerMove(document.body, { pointerId: 11, clientX: x, clientY: y });
    const up = (x: number, y: number) => fireEvent.pointerUp(document.body, { pointerId: 11, clientX: x, clientY: y });
    down(); move(550, 30); up(550, 30);
    expect(capture).not.toHaveBeenCalled();
    down(); move(550, 42); up(550, 42);
    expect(capture).toHaveBeenCalledWith(11);
    down(); move(400, 210); fireEvent.keyDown(document, { key: "Escape" }); up(400, 210);
    down(); move(400, 210); fireEvent.pointerCancel(document, { pointerId: 11 }); up(400, 210);
    down(); move(400, 210); fireEvent.blur(window); up(400, 210);
    down("touch"); move(400, 210); up(400, 210);
    down(); move(400, 210);
    getBrowserTabMock.mockReturnValue({ ...target, canDetach: false, isSuspended: true });
    up(400, 210);
    getBrowserTabMock.mockReturnValue(target);
    down(); move(400, 210);
    getBrowserTabMock.mockReturnValue({ ...target, url: "https://example.test/another-page" });
    up(400, 210);
    getBrowserTabMock.mockReturnValue(target);
    const original = Object.getOwnPropertyDescriptor(document, "elementsFromPoint");
    const session = document.createElement("button");
    session.dataset.sessionThreadId = "another";
    try {
      Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [session] });
      down(); move(90, 170); up(90, 170);
      expect(moveBrowserTabMock).not.toHaveBeenCalled();
      down(); move(-1, 170); up(-1, 170);
      expect(moveBrowserTabMock).toHaveBeenCalledExactlyOnceWith(target.id);
    } finally {
      if (original) Object.defineProperty(document, "elementsFromPoint", original);
      else Reflect.deleteProperty(document, "elementsFromPoint");
    }
    down(); move(550, 43); up(550, 43); up(550, 43);
    expect(moveBrowserTabMock).toHaveBeenCalledTimes(2);
    expect(browserCloseMock).not.toHaveBeenCalled();
  });

  it("holds capture on the strip across multiple neighbours and restores the previous order on cancellation", async () => {
    browserFixtureCount = 5;
    useAppStore.setState({ rightStackTab: "browser", appMode: "cowork" });
    render(<SidebarRight />);
    const second = await screen.findByRole("tab", { name: "浏览器 2" });
    const strip = screen.getByRole("tablist", { name: "聊天选项卡" });
    const frames = () => Array.from(strip.querySelectorAll<HTMLElement>("[data-workspace-tab-key]"));
    const order = () => frames().map(frame => frame.dataset.workspaceTabKey?.at(-1)).join("");
    for (const frame of frames()) {
      vi.spyOn(frame, "getBoundingClientRect").mockImplementation(() => {
        const left = frames().indexOf(frame) * 100;
        return new DOMRect(left, 0, 100, 40);
      });
    }
    const capture = vi.spyOn(strip, "setPointerCapture");
    const move = (clientX: number) => fireEvent.pointerMove(strip, { pointerId: 11, clientX, clientY: 20 });
    const start = (clientX: number) => fireEvent.pointerDown(second, { pointerId: 11, pointerType: "mouse", button: 0, clientX, clientY: 20 });
    start(150);
    move(265);
    expect(capture).toHaveBeenCalledWith(11);
    expect(order()).toBe("13245");
    fireEvent.lostPointerCapture(second, { pointerId: 11 });
    move(378);
    expect(order()).toBe("13425");
    move(480);
    fireEvent.pointerUp(strip, { pointerId: 11 });
    expect(order()).toBe("13452");
    expect(second.getAttribute("aria-selected")).toBe("true");
    for (const end of ["Escape", "pointercancel"] as const) {
      start(450);
      move(10);
      expect(order()).toBe("21345");
      if (end === "Escape") fireEvent.keyDown(document, { key: "Escape" });
      else fireEvent.pointerCancel(strip, { pointerId: 11 });
      move(280);
      fireEvent.pointerUp(strip, { pointerId: 11 });
      expect(order()).toBe("13452");
    }
    expect(browserFixtureMounts).toBe(1);
  });

  it("mixes browser pages and panels in one draggable keyboard order without remounting owners", async () => {
    browserFixtureCount = 2;
    useAppStore.setState({ rightStackTab: "browser", appMode: "cowork" });
    render(<SidebarRight />);
    const first = await screen.findByRole("tab", {name:"浏览器",exact:true});
    const second = await screen.findByRole("tab", {name:"浏览器 2",exact:true});
    act(() => useAppStore.getState().setRightStackTab("diff"));
    const changes = await screen.findByRole("tab", {name:"打开变更",exact:true});
    expect(first.getAttribute("aria-selected")).toBe("false");
    const track = screen.getByRole("tablist", { name: "聊天选项卡" });
    const frames = Array.from(track.querySelectorAll<HTMLElement>("[data-workspace-tab-key]"));
    for (const frame of frames) {
      Object.defineProperties(frame, { setPointerCapture: { configurable: true, value: vi.fn() }, hasPointerCapture: { configurable: true, value: () => true }, releasePointerCapture: { configurable: true, value: vi.fn() } });
      vi.spyOn(frame, "getBoundingClientRect").mockImplementation(() => {
        const index = Array.from(track.querySelectorAll("[data-workspace-tab-key]")).indexOf(frame);
        return { left: index * 100, right: index * 100 + 100, top: 0, bottom: 40, width: 100, height: 40, x: index * 100, y: 0, toJSON() {} };
      });
    }
    fireEvent.pointerDown(changes, { button: 0, pointerId: 1, clientX: 250, clientY: 20 });
    fireEvent.pointerMove(changes.parentElement!, { pointerId: 1, clientX: 110, clientY: 20 });
    fireEvent.pointerUp(changes.parentElement!, { pointerId: 1, clientX: 110, clientY: 20 });
    expect(screen.getAllByRole("tab").map(tab => tab.getAttribute("aria-label") || tab.textContent)).toEqual(["浏览器","打开变更","浏览器 2"]);
    expect(browserFixtureMounts).toBe(1);
    expect(screen.getByRole("tab", {name:"浏览器 2",exact:true})).toBe(second);
    fireEvent.keyDown(first,{key:"ArrowRight"});
    expect(document.activeElement).toBe(changes);
    fireEvent.keyDown(changes,{key:"ArrowRight"});
    expect(document.activeElement).toBe(second);
    expect(second.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(second,{key:"Home"});
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first,{key:"End"});
    expect(document.activeElement).toBe(second);
  });

  it("replaces the new browser tab with the requested Files surface without closing the sidebar", async () => {
    useAppStore.setState({ rightStackTab:"browser", appMode:"cowork" });
    render(<SidebarRight />);
    await screen.findByRole("tab", {name:"浏览器",exact:true});
    fireEvent.click(screen.getByText("Replace new tab with files fixture"));
    await screen.findByText("Files panel");
    expect(useAppStore.getState()).toMatchObject({rightStackTab:"files",rightPanelOpen:true,quickOpenVisible:false});
    expect(screen.queryByRole("tab", {name:"浏览器",exact:true})).toBeNull();
  });

  it("returns to the adjacent panel when the browser closes its last native tab", async () => {
    useAppStore.setState({ rightStackTab: "browser", appMode: "cowork" });
    render(<SidebarRight />);
    await screen.findByText("Browser Control panel");
    act(() => useAppStore.getState().setRightStackTab("diff"));
    await screen.findByText("Diff panel");
    act(() => useAppStore.getState().setRightStackTab("browser"));
    fireEvent.click(screen.getByText("Close last browser tab fixture"));
    expect(useAppStore.getState().rightStackTab).toBe("diff");
    expect(useAppStore.getState().rightPanelOpen).toBe(true);
    expect(screen.queryByRole("tab", { name: "浏览器" })).toBeNull();
  });

  it("starts with one quiet primary tab and keeps other panels in the launcher", () => {
    useAppStore.setState({ rightStackTab: "tasks" });
    render(<SidebarRight />);

    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(screen.getByRole("tab", { name: /打开上下文/ })).toBeTruthy();
    expect(screen.getAllByText("上下文")).toHaveLength(1);
    expect(screen.queryByRole("tab", { name: /打开子智能体/ })).toBeNull();
    expect(screen.queryByRole("tab", { name: /打开产物/ })).toBeNull();
  });

  it("distinguishes a retained context tab from an empty strip across conversations", () => {
    useAppStore.setState({ conversationId: "a", rightPanelOpen: false, rightStackTab: "tasks" });
    const retained = { current: null };
    const result = render(<SidebarRight retainedTabRef={retained} />);
    expect(retained.current).toBeNull();
    act(() => useAppStore.getState().setRightStackTab("diff"));
    act(() => useAppStore.getState().setRightPanelOpen(false));
    act(() => useAppStore.setState({ rightStackTab: "tasks" }));
    expect(retained.current).toBe("diff");
    act(() => useAppStore.getState().setRightStackTab("tasks"));
    act(() => useAppStore.getState().setRightPanelOpen(false));
    expect(retained.current).toBe("tasks");
    act(() => useAppStore.setState({ conversationId: "b" }));
    expect(retained.current).toBeNull();
    act(() => useAppStore.setState({ conversationId: "a" }));
    expect(retained.current).toBe("tasks");
    result.unmount();
    expect(retained.current).toBeNull();
  });

  it("opens the requested agent panel without adding a default context placeholder", async () => {
    useAppStore.setState({ rightPanelOpen: false, rightStackTab: "tasks" });
    render(<SidebarRight />);
    act(() => useAppStore.getState().setRightStackTab("subagents"));
    await waitFor(() => expect(screen.getByRole("tab", { name: "打开子智能体" })).toBeTruthy());
    expect(screen.queryByRole("tab", { name: "打开上下文" })).toBeNull();
    act(() => useAppStore.getState().setRightStackTab("diff"));
    await waitFor(() => expect(screen.getByRole("tab", { name: "打开变更" })).toBeTruthy());
    expect(screen.getAllByRole("tab")).toHaveLength(2);
  });

  it("shares measured widths across ordinary, browser and terminal slots while retaining overflow navigation", async () => {
    terminalFixtureCount = 1;
    useAppStore.setState({ appMode: "code", rightStackTab: "diff" });
    render(<SidebarRight />);
    await screen.findByText("Diff panel");
    const track = screen.getByRole("tablist", { name: "聊天选项卡" });
    const content = track.parentElement!;
    const actions = screen.getByTestId("right-sidebar-tab-actions");
    content.style.width = "600.4px";
    actions.style.width = "34.2px";
    act(() => notifyTabResize());
    expect(track.style.getPropertyValue("--sidebar-tab-width")).toBe("240px");
    expect(track.style.getPropertyValue("--sidebar-tabs-width")).toBe("240px");

    act(() => useAppStore.getState().setRightStackTab("browser"));
    await screen.findByRole("tab", { name: "浏览器" });
    act(() => useAppStore.getState().setRightStackTab("terminal"));
    await screen.findByRole("tab", { name: "终端 1" });
    // Three old 240px frames can still occupy 720px while their new widths animate.
    Object.defineProperty(track, "scrollWidth", { configurable: true, value: 720 });
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 480 });
    act(() => notifyTabResize());
    expect(screen.queryByRole("button", { name: "已打开的面板" })).toBeNull();
    expect(Array.from(track.querySelector(".mc-sidebar-right-tab-row")!.children).every(slot => slot.classList.contains("mc-sidebar-right-tab-slot"))).toBe(true);
    expect(Array.from(track.querySelector(".mc-sidebar-right-tab-row")!.children).map(slot => slot.querySelector("[data-sidebar-tab-frame]")?.getAttribute("data-sidebar-tab-frame"))).toEqual(["diff", "browser", "terminal"]);
    expect(parseFloat(track.style.getPropertyValue("--sidebar-tab-width"))).toBeCloseTo(566 / 3);
    expect(track.style.getPropertyValue("--sidebar-tabs-width")).toBe("566px");
    expect(track.dataset.animateWidth).toBe("false");
    const terminalDraft = screen.getByRole("textbox", { name: "terminal fixture reading state" });
    fireEvent.change(terminalDraft, { target: { value: "Keep terminal input" } });

    content.style.width = "280.2px";
    Object.defineProperty(track, "scrollWidth", { configurable: true, value: 270 });
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 246 });
    act(() => notifyTabResize());
    expect(track.style.getPropertyValue("--sidebar-tab-width")).toBe("90px");
    expect(track.style.getPropertyValue("--sidebar-tabs-width")).toBe("270px");
    expect(track.dataset.animateWidth).toBe("false");
    const chooser = screen.getByRole("button", { name: "已打开的面板" });
    actions.style.width = "68.2px";
    actions.style.columnGap = "6px";
    chooser.style.width = "28px";
    act(() => notifyTabResize());
    fireEvent.click(chooser);
    fireEvent.click(screen.getByRole("menuitem", { name: "浏览器" }));
    expect(useAppStore.getState().rightStackTab).toBe("browser");

    // The chooser must not keep itself visible by consuming the last tab's space.
    content.style.width = "406.2px";
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 338 });
    act(() => notifyTabResize());
    expect(screen.queryByRole("button", { name: "已打开的面板" })).toBeNull();
    actions.style.width = "34.2px";
    content.style.width = "1000.4px";
    Object.defineProperty(track, "scrollWidth", { configurable: true, value: 720 });
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 720 });
    act(() => notifyTabResize());
    expect(track.style.getPropertyValue("--sidebar-tab-width")).toBe("240px");
    expect(screen.queryByRole("button", { name: "已打开的面板" })).toBeNull();
    expect(browserFixtureMounts).toBe(1);
    expect(screen.getByRole("textbox", { name: "terminal fixture reading state", hidden: true })).toBe(terminalDraft);
    expect((terminalDraft as HTMLTextAreaElement).value).toBe("Keep terminal input");
  });

  it("keeps panel actions outside the scrollable tab strip", () => {
    render(<SidebarRight />);

    const tablist = screen.getByRole("tablist", { name: "聊天选项卡" });
    const stickyActions = screen.getByTestId("right-sidebar-tab-actions");
    const panelActions = screen.getByTestId("right-sidebar-actions");

    expect(tablist.className).toContain("mc-sidebar-right-tabs");
    expect(tablist.nextElementSibling).toBe(stickyActions);
    expect(stickyActions.contains(screen.getByRole("button", { name: "新标签页" }))).toBe(true);
    expect(tablist.parentElement?.nextElementSibling).toBe(panelActions);
    expect(panelActions.contains(screen.getByRole("button", { name: "关闭右侧栏" }))).toBe(true);
  });

  it("keeps diagnostics out of the panel launcher and honors explicit Inspector navigation", () => {
    useAppStore.setState({ rightStackTab: "tasks", rightStackTabLocked: false });
    render(<SidebarRight />);

    fireEvent.click(screen.getByRole("button", { name: "新标签页" }));
    expect(screen.queryByRole("menuitem", { name: "运行详情" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "运行状态" })).toBeNull();

    act(() => useAppStore.getState().setRightStackTab("inspector"));

    expect(useAppStore.getState()).toMatchObject({
      rightStackTab: "inspector",
      rightStackTabLocked: true,
    });
    expect(screen.getByRole("tab", { name: /打开运行详情/ })).toBeTruthy();
  });

  it("gates full run/debug consumers in a prod build while keeping focused real failure details inspectable", async () => {
    vi.stubEnv("DEV", false);
    const evidence = { targetKind: "tool_call" as const, targetId: "actual-command", conversationId: "debug-owner", timestamp: 1,
      payload: { event: "tool.failed", error: "command exited 2", command: "actual command" } };
    useAppStore.setState({ conversationId: "debug-owner", rightStackTab: "diagnostics", inspectorFocus: null,
      inspectorEntries: [evidence], draft: "unsent text", messages: [chatMessage({ id: "process-owner", role: "assistant", content: "actual process evidence" })] });
    render(<SidebarRight />);
    expect(screen.queryByRole("tab", { name: /运行状态/ })).toBeNull();
    expect(screen.queryByText("运行诊断")).toBeNull();
    act(() => useAppStore.getState().setRightStackTab("inspector"));
    expect(screen.queryByRole("tab", { name: /运行详情/ })).toBeNull();
    act(() => useAppStore.getState().setInspectorFocus({ kind: "tool_call", id: "actual-command", conversationId: "debug-owner" }));
    expect(await screen.findByText(/command exited 2/)).toBeTruthy();
    expect(screen.getByRole("tab", { name: "打开详情" })).toBeTruthy();
    expect(screen.queryByText("高级诊断")).toBeNull();
    expect(screen.queryByText("运行概览")).toBeNull();
    expect(useAppStore.getState().inspectorEntries).toEqual([evidence]);
    expect(useAppStore.getState().messages[0].content).toBe("actual process evidence");
    expect(useAppStore.getState().draft).toBe("unsent text");
  });

  it("hides a disabled Goal surface and restores its unsaved owner draft without switching tabs", async ({ onTestFinished }) => {
    const { EditorView } = await import("prosemirror-view");
    const { TextSelection } = await import("prosemirror-state");
    const rect = new DOMRect(0, 0, 600, 80);
    const originalRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
    const originalBoundingRect = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");
    Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [rect] });
    Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => rect });
    onTestFinished(() => {
      if (originalRects) Object.defineProperty(Range.prototype, "getClientRects", originalRects);
      else delete (Range.prototype as any).getClientRects;
      if (originalBoundingRect) Object.defineProperty(Range.prototype, "getBoundingClientRect", originalBoundingRect);
      else delete (Range.prototype as any).getBoundingClientRect;
    });
    let editor: import("prosemirror-view").EditorView | undefined;
    const originalFocus = EditorView.prototype.focus;
    const focus = vi.spyOn(EditorView.prototype, "focus").mockImplementation(function (this: import("prosemirror-view").EditorView) {
      if (this.dom.getAttribute("aria-label") === "目标") editor = this;
      return originalFocus.call(this);
    });
    onTestFinished(() => focus.mockRestore());
    const scroll = vi.spyOn(window, "scrollBy").mockImplementation(() => {});
    onTestFinished(() => scroll.mockRestore());
    const goal = { text: "Saved objective", status: "active" };
    useAppStore.setState({ conversationId: "gated-goal-owner", rightStackTab: "goal", activeGoal: goal, isConnected: true,
      draft: "main composer text", runtimeCapabilities: null });
    render(<SidebarRight />);
    const input = await screen.findByRole("textbox", { name: "目标" });
    await waitFor(() => expect(editor?.dom).toBe(input));
    act(() => editor!.dispatch(editor!.state.tr.setSelection(TextSelection.create(editor!.state.doc, 1, editor!.state.doc.content.size - 1))));
    fireEvent.paste(input, { clipboardData: { items: [], files: [], types: ["text/plain"],
      getData: (type: string) => type === "text/plain" ? "Unsaved objective draft" : "" } });
    await waitFor(() => expect(readGoalEditor("gated-goal-owner")?.draft).toBe("Unsaved objective draft"));
    act(() => useAppStore.setState({ runtimeCapabilities: { feature_flags: { goals: { enabled: false, source: "settings" } } } }));
    expect(screen.queryByRole("tab", { name: "打开编辑目标" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "目标" })).toBeNull();
    expect(useAppStore.getState()).toMatchObject({ rightStackTab: "goal", activeGoal: goal, draft: "main composer text" });
    expect(readGoalEditor("gated-goal-owner")?.draft).toBe("Unsaved objective draft");
    act(() => useAppStore.setState({ runtimeCapabilities: { feature_flags: { goals: { enabled: true, source: "settings" } } } }));
    expect((await screen.findByRole("textbox", { name: "目标" })).textContent).toBe("Unsaved objective draft");
    expect(useAppStore.getState().rightStackTab).toBe("goal");
  });

  it("renders Activity as a compact runtime center with task, workspace, and evidence", async () => {
    useAppStore.setState({
      conversationId: "conv-activity",
      conversations: [{
        id: "conv-activity",
        title: "Activity",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
      activeGoal: {
        id: "goal-activity",
        text: "Ship calm output UI",
        status: "active",
      },
      messages: [
        chatMessage({
          id: "user-activity-source",
          role: "user",
          content: "Use https://docs.example/guide for this task.",
          timestamp: 0,
        }),
        chatMessage({
          id: "assistant-activity",
          role: "assistant",
          content: "Final answer [1].",
          artifacts: [{ artifactId: "artifact-1", kind: "image", summary: "preview.png", mediaType: "image/png", url: "blob:test" }],
          citations: [{ source: "https://docs.example/guide", url: "https://docs.example/guide", label: "Docs", title: "Guide", range: [0, 0] }],
        }),
      ],
      todos: [{ id: "todo-1", content: "Inspect files", activeForm: "Inspecting files", status: "in_progress" }],
      livePreviewUrl: "http://localhost:5173",
      previewVerification: { url: "http://localhost:5173", ok: true, elapsed_ms: 31, checkedAt: 1 },
      previewServers: [{ name: "Vite", port: 5173, url: "http://localhost:5173", framework: "React" }],
      scheduledTasks: [{
        id: "auto-activity",
        name: "Daily smoke",
        prompt: "Run smoke checks",
        schedule: "0 9 * * 1-5",
        permission_mode: "auto_approve",
        enabled: true,
      }],
      browserAnnotations: [{
        id: "note-activity",
        targetId: "target-activity",
        url: "http://localhost:5173",
        title: "Local preview",
        xPercent: 25,
        yPercent: 75,
        note: "Main app frame is visible.",
        createdAt: 1,
      }],
    });

    render(<SidebarRight embedded initialTab="tasks" />);

    const text = document.body.textContent ?? "";
    expect(text).toContain("任务");
    expect(text.indexOf("来源")).toBeLessThan(text.lastIndexOf("输出"));
    expect(text.lastIndexOf("输出")).toBeLessThan(text.indexOf("页面备注"));
    expect(text.indexOf("页面备注")).toBeLessThan(text.indexOf("浏览器"));
    expect(screen.getByText("Ship calm output UI - 进行中的目标")).toBeTruthy();
    expect(screen.getByText("Inspecting files")).toBeTruthy();
    expect(screen.getByText("main")).toBeTruthy();
    expect(screen.queryByText(/Main workspace/)).toBeNull();
    expect(screen.getByText("preview.png")).toBeTruthy();
    expect(screen.getByText("Vite")).toBeTruthy();
    expect(screen.getByText("Guide")).toBeTruthy();
    expect(screen.getByText("docs.example")).toBeTruthy();
    const sourceButton = screen.getByText("Guide").closest("button")!;
    expect(sourceButton.getAttribute("title")).toBe("https://docs.example/guide");
    expect(screen.getByText("Daily smoke")).toBeTruthy();
    expect(screen.getByText("Point 25%, 75%")).toBeTruthy();
    expect(document.querySelector('a[href="https://docs.example/guide"]')).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "在对话中定位" }));
    expect(useAppStore.getState().messageRevealTarget).toMatchObject({ conversationId: "conv-activity", messageId: "user-activity-source" });
    useAppStore.setState({ messageRevealTarget: null });
    fireEvent.click(sourceButton);
    expect(useAppStore.getState().rightStackTab).toBe("browser");
    expect(useAppStore.getState().livePreviewUrl).not.toBe("https://docs.example/guide");
    expect(sendMock).not.toHaveBeenCalledWith({ type: "preview.navigate", url: "https://docs.example/guide" });

    useAppStore.getState().setSettingsTab("general");
    fireEvent.click(screen.getByText("Daily smoke"));

    expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, settingsTab: "general" });
    expect(getAutomationsPageState().open).toBe(true);
  });

  it("keeps tool and skill internals out of Activity while preserving human-readable task progress", () => {
    useAppStore.setState({
      conversationId: "conv-task-sidebar",
      conversations: [{
        id: "conv-task-sidebar",
        title: "Task sidebar",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
      messages: [
        chatMessage({
          id: "assistant-task-sidebar",
          role: "assistant",
          content: "Working.",
          blocks: [
            {
              type: "process",
              id: "skill-hidden",
              itemKind: "skill",
              title: "已加载 Skill: frontend-dev",
              content: "已加载 Skill: frontend-dev。",
              status: "completed",
              source: "runtime",
              visibility: "timeline",
              skillName: "frontend-dev",
            },
            {
              type: "tool_call",
              record: {
                id: "tool-hidden",
                name: "run_command",
                args: { command: "npm test" },
                status: "success",
                summary: "Exit code: 0",
              },
            },
          ],
        }),
      ],
      todos: [{ id: "todo-1", content: "Check task", activeForm: "Checking task", status: "in_progress" }],
    });

    render(<SidebarRight embedded initialTab="tasks" />);

    expect(screen.getByText("Checking task")).toBeTruthy();
    expect(screen.queryByText("Skills")).toBeNull();
    expect(screen.queryByText("Tools")).toBeNull();
    expect(screen.queryByText(/frontend-dev/)).toBeNull();
    expect(screen.queryByText(/Run Command/i)).toBeNull();
  });

  it("shows run-level tool timeline in the Inspector sidebar", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/replay/")) {
        return new Response(JSON.stringify({
          kind: "minicode_ws_replay_export",
          schema_version: 1,
          session_id: "session-sidebar-test",
          conversation_id: "conv-context-tools",
          after_seq: 0,
          current_seq: 7,
          event_count: 2,
          first_seq: 6,
          last_seq: 7,
          sequence_gaps: [],
          can_replay_without_gap: true,
          type_counts: { "agent_message.delta": 1, done: 1 },
          omitted_fields: [],
          truncated_fields: [],
          events: [{ type: "agent_message.delta", seq: 6 }, { type: "done", seq: 7 }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ branch: "main", modified: [], staged: [], untracked: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    useAppStore.setState({
      conversationId: "conv-context-tools",
      conversations: [{
        id: "conv-context-tools",
        title: "Context tools",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
      runtimeCapabilities: {
        feature_flags: {
          agent_trace_export_v1: { enabled: true, source: "settings" },
        },
      },
      messages: [
        chatMessage({
          id: "assistant-context-tools",
          role: "assistant",
          timestamp: 1000,
          blocks: [{
            type: "tool_call",
            record: {
              id: "tool-context",
              name: "run_command",
              args: { command: "npm test" },
              status: "success",
              displaySummary: "Ran command",
              inputSummary: "npm test",
              summary: "Exit code: 0",
              groupId: "batch-1",
              startedAt: 1350,
              finishedAt: 1750,
            },
          }, {
            type: "tool_call",
            record: {
              id: "tool-context-read",
              name: "read_file",
              args: { file_path: "package.json" },
              status: "success",
              displaySummary: "Read file",
              inputSummary: "package.json",
              summary: "Read package.json",
              groupId: "batch-1",
              startedAt: 1360,
              finishedAt: 1460,
            },
          }],
        }),
      ],
      agentProgress: [{
        type: "progress",
        id: "run-started",
        stage: "status",
        phase: "status",
        status: "info",
        message: "run.started",
        timestamp: 1000,
      }, {
        type: "progress",
        id: "provider-first-token",
        stage: "planning",
        phase: "model",
        status: "info",
        message: "provider.first_token",
        timestamp: 1200,
      }, {
        type: "progress",
        id: "tool-preparing",
        stage: "tool",
        phase: "tool",
        status: "completed",
        message: "tool preparing",
        toolCallId: "tool-context",
        timestamp: 1300,
      }, {
        type: "progress",
        id: "recover-ok",
        stage: "status",
        phase: "recover",
        status: "completed",
        message: "recovery.succeeded",
        timestamp: 1800,
      }, {
        type: "progress",
        id: "subagent:agent-1",
        stage: "status",
        phase: "subagent",
        status: "completed",
        message: "Reviewed runtime spans",
        timestamp: 1900,
      }, {
        type: "progress",
        id: "workflow:workflow-1",
        stage: "status",
        phase: "workflow",
        status: "completed",
        message: "Workflow completed",
        timestamp: 2100,
      }, {
        type: "progress",
        id: "cache:provider.prompt:sig",
        stage: "status",
        phase: "cache",
        status: "completed",
        message: "Cache hit: provider.prompt",
        visibility: "debug",
        timestamp: 2200,
      }],
    });

    render(<SidebarRight embedded initialTab="inspector" />);

    expect(await screen.findByText("会话", {}, { timeout: 5_000 })).toBeTruthy();
    expect(screen.queryByText("运行记录")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /高级诊断/ }));
    expect(screen.getByText("运行记录")).toBeTruthy();
    expect(screen.getByText("性能指标")).toBeTruthy();
    expect(screen.getByRole("button", { name: "查看最近事件" })).toBeTruthy();
    expect(screen.queryByText("回放预览")).toBeNull();
    expect(screen.queryByText("Ran command")).toBeNull();
    expect(screen.getByText("200 ms")).toBeTruthy();
    expect(screen.getByText("50 ms")).toBeTruthy();
    expect(screen.getByText("250 ms")).toBeTruthy();
    expect(screen.getByText("2 个工具 / 1 组")).toBeTruthy();
    expect(screen.getByText("1 个子智能体阶段 · 1 个缓存阶段")).toBeTruthy();
    expect(screen.getByText("1/1 成功")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "查看最近事件" }));

    expect(screen.getByText("回放预览")).toBeTruthy();
    expect(screen.getAllByText("运行").length).toBeGreaterThan(0);
    expect(screen.getAllByText("读取").length).toBeGreaterThan(0);
    expect(screen.getByText("回放已完成")).toBeTruthy();
    expect(screen.getAllByText("tool.completed").length).toBeGreaterThan(0);
    expect(screen.getByText("400ms")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "复制 JSONL" }));
    expect(writeTextMock).toHaveBeenCalledOnce();
    const exported = String(writeTextMock.mock.calls[0][0])
      .split("\n")
      .map((line) => JSON.parse(line))
      .find((event) => event.label === "运行");
    expect(exported).toMatchObject({
      kind: "minicode_run_timeline_event",
      phase: "tool",
      status: "completed",
      label: "运行",
      tool_name: "run_command",
    });

    writeTextMock.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "复制回放" }));
    expect(writeTextMock).toHaveBeenCalledOnce();
    const replayed = String(writeTextMock.mock.calls[0][0])
      .split("\n")
      .map((line) => JSON.parse(line))
      .find((event) => event.label === "运行");
    expect(replayed).toMatchObject({
      kind: "minicode_run_replay_event",
      schema_version: 1,
      phase: "tool",
      status: "completed",
      label: "运行",
      tool_name: "run_command",
    });

    writeTextMock.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "复制会话回放" }));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/api/replay/session-sidebar-test?"),
      expect.objectContaining({ cache: "no-store" }),
    );
    expect(String(fetchMock.mock.calls.find(([url]) => String(url).includes("/api/replay/"))?.[0])).toContain("conversation_id=conv-context-tools");
    expect(JSON.parse(String(writeTextMock.mock.calls[0][0]))).toMatchObject({
      kind: "minicode_ws_replay_export",
      event_count: 2,
      can_replay_without_gap: true,
    });
    fetchMock.mockRestore();
  });

  it("renders provider trace summaries in the Inspector tab", async () => {
    useAppStore.setState({
      conversationId: "conv-provider-trace",
      conversations: [{
        id: "conv-provider-trace",
        title: "Provider trace",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
      runtimeCapabilities: {
        feature_flags: {
          agent_trace_export_v1: { enabled: true, source: "settings" },
        },
      },
      inspectorEntries: [
        {
          targetKind: "provider",
          targetId: "trace-0",
          conversationId: "conv-provider-trace",
          timestamp: 0,
          payload: {
            kind: "provider_trace",
            provider: "openai_responses",
            model: "gpt-5.4",
            finish_reason: "tool_calls",
            usage: { input_tokens: 80, output_tokens: 10 },
            output_items: [{ type: "function_call", index: 0, name: "shell_command" }],
            provider_timeline: [{ event: "response.completed", output_items_len: 1 }],
            request_summary: {
              instructions_len: 21459,
              instructions_hash: "27060ff34e82",
              tools_len: 1,
              tools_hash: "abcdef123456",
              tool_names: ["shell_command"],
              prompt_cache_key_present: true,
              prompt_cache_key_hash: "cache1234567",
              request_params: { stream: true, store: false, reasoning: { effort: "low", summary: "auto" } },
              input_items_len: 5,
              input_item_counts: { message: 4, function_call_output: 1 },
              metadata_keys: ["cwd", "turn_id"],
            },
            safety: { redacted_prompt: true },
          },
        },
        {
          targetKind: "provider",
          targetId: "trace-1",
          conversationId: "conv-provider-trace",
          timestamp: 1,
          payload: {
            kind: "provider_trace",
            provider: "openai_responses",
            model: "gpt-5.4",
            finish_reason: "stop",
            usage: {
              input_tokens: 100,
              output_tokens: 20,
              cache_read_input_tokens: 90,
              prompt_cache_total_tokens: 100,
              prompt_cache_hit_rate: 90,
              reasoning_output_tokens: 7,
            },
            output_items: [
              { type: "reasoning", index: 0, has_encrypted_content: true },
              { type: "message", index: 1, role: "assistant", phase: "commentary", content_types: ["output_text"] },
              { type: "function_call", index: 2, name: "shell_command" },
            ],
            provider_timeline: [
              { event: "response.created", response_id_hash: "respabc12345", status: "in_progress" },
              { event: "response.output_item.added", item_type: "reasoning" },
              { event: "response.function_call_arguments.delta", name: "shell_command", delta_chars: 80 },
              { event: "response.completed", response_id_hash: "respabc12345", output_items_len: 2, usage_present: true },
            ],
            request_summary: {
              instructions_len: 21459,
              instructions_hash: "27060ff34e82",
              tools_len: 2,
              tools_hash: "fedcba654321",
              tool_names: ["shell_command", "web_search"],
              prompt_cache_key_present: true,
              prompt_cache_key_hash: "cache1234567",
              request_params: { stream: true, store: false, prompt_cache_retention: "24h", reasoning: { effort: "high", summary: "auto" } },
              input_items_len: 7,
              input_item_counts: { message: 5, function_call_output: 2 },
              metadata_keys: ["cwd", "turn_id"],
              prompt_section_summary: {
                section_count: 4,
                total_chars: 1200,
                layers: {
                  stable: { chars: 800, sections: 1, cache_break_sections: 0 },
                  context: { chars: 250, sections: 2, cache_break_sections: 0 },
                  volatile: { chars: 150, sections: 1, cache_break_sections: 1 },
                },
                largest_sections: [
                  { name: "stable_system", layer: "stable", chars: 800 },
                  { name: "workspace_summary", layer: "context", chars: 180 },
                ],
              },
            },
            loop_metrics: {
              provider_call_count: 7,
              iteration: 7,
              iteration_limit: 12,
              iteration_hard_limit: 60,
              tool_batch_count: 6,
              tool_call_count: 24,
              elapsed_ms: 185000,
              dynamic_iteration_budget_enabled: true,
            },
            prompt_cache_diagnostic: {
              reason: "prompt sections changed",
              token_drop: 6000,
              prompt_section_delta: {
                status: "changed",
                added: ["skill_context"],
                removed: ["workspace_summary"],
                changed_sections: [
                  { name: "stable_system", changes: ["content"], chars_delta: 30 },
                ],
                layer_char_deltas: { stable: 30, context: -120, volatile: 0 },
              },
            },
            safety: { redacted_prompt: true, has_encrypted_reasoning: true },
          },
        },
      ],
      inspectorFocus: { kind: "provider", id: "trace-1" },
    });

    render(<SidebarRight embedded initialTab="inspector" />);

    fireEvent.click(screen.getByRole("button", { name: /高级诊断/ }));
    expect(await screen.findByText("2 次", {}, { timeout: 5_000 })).toBeTruthy();
    expect(screen.getByText("27060ff34e82 · 21,459 chars")).toBeTruthy();
    expect(screen.getByText("reasoning:encrypted -> message:assistant:commentary:output_text -> function_call:shell_command")).toBeTruthy();
    expect(screen.getAllByText("commentary x1").length).toBeGreaterThan(0);
    expect(screen.getByText(/response\.completed x1, response\.created x1, response\.function_call_arguments\.delta x1, response\.output_item\.added x1/)).toBeTruthy();
    expect(screen.getByText(/response\.created x1 -> response\.completed x1 · response respabc12345/)).toBeTruthy();
    expect(screen.getAllByText(/response\.function_call_arguments\.delta/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/shell_command/).length).toBeGreaterThan(0);
    expect(screen.getByText(/responses · retention 24h · store false/)).toBeTruthy();
    expect(screen.getByText(/7 provider calls · iter 7\/12\/60 · 6 tool batches · 24 tools · 185000ms/)).toBeTruthy();
    expect(screen.getByText(/cache hit is high; latency is likely loop\/tool-bound/)).toBeTruthy();
    expect(screen.getByText(/prompt cache key cache1234567/)).toBeTruthy();
    expect(screen.getByText(/encrypted reasoning present; content redacted/)).toBeTruthy();
    expect(screen.getByText(/4 sections · 1200 chars · stable 800 chars \/ 1 sections/)).toBeTruthy();
    expect(screen.getByText(/stable_system \(stable, 800 chars\) · workspace_summary \(context, 180 chars\)/)).toBeTruthy();
    expect(screen.getByText(/prompt sections changed · token drop 6000/)).toBeTruthy();
    expect(screen.getByText(/added skill_context · removed workspace_summary · changed 1 section/)).toBeTruthy();
    expect(screen.getByText(/stable \+30 chars · context -120 chars/)).toBeTruthy();
    expect(screen.getByText(/stable_system \[content, \+30 chars\]/)).toBeTruthy();
    expect(screen.getByText(/Prompt unchanged · Tools changed \(\+web_search\) · Params changed \(prompt_cache_retention, reasoning\) · Cache routing unchanged · Input items \+2 \(function_call_output \+1, message \+1\) · Metadata keys unchanged · Request scaffold changed/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "复制调用记录" }));
    expect(writeTextMock).toHaveBeenCalledOnce();
    const exported = JSON.parse(String(writeTextMock.mock.calls[0][0]));
    expect(exported).toMatchObject({
      kind: "minicode_provider_trace_export",
      provider: "openai_responses",
      output_sequence: "reasoning:encrypted -> message:assistant:commentary:output_text -> function_call:shell_command",
      output_phase_counts: "commentary x1",
      response_lifecycle: "response.created x1 -> response.completed x1 · response respabc12345",
      provider_timeline_event_counts: "response.completed x1, response.created x1, response.function_call_arguments.delta x1, response.output_item.added x1",
      request_summary: {
        instructions_hash: "27060ff34e82",
        prompt_cache_key_hash: "cache1234567",
      },
      prompt_cache_diagnostic: {
        reason: "prompt sections changed",
      },
      loop_metrics: {
        provider_call_count: 7,
        tool_call_count: 24,
      },
      request_diff_summary: [
        "Prompt unchanged",
        "Tools changed (+web_search)",
        "Params changed (prompt_cache_retention, reasoning)",
        "Cache routing unchanged",
        "Input items +2 (function_call_output +1, message +1)",
        "Metadata keys unchanged",
        "Request scaffold changed",
      ],
    });
    expect(exported.diagnostics).toEqual(expect.arrayContaining([
      "encrypted reasoning present; content redacted",
      "prompt section delta captured",
      "cache hit is high; latency is likely loop/tool-bound",
    ]));
    expect(String(writeTextMock.mock.calls[0][0])).not.toContain("VERY PRIVATE");
  });

  it("keeps Run Timeline visible while hiding trace export controls behind the export flag", async () => {
    useAppStore.setState({
      conversationId: "conv-no-trace-export",
      conversations: [{
        id: "conv-no-trace-export",
        title: "No export",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
      runtimeCapabilities: {
        feature_flags: {
          agent_trace_export_v1: { enabled: false, source: "settings" },
        },
      },
      messages: [
        chatMessage({
          id: "assistant-no-trace-export",
          role: "assistant",
          blocks: [{
            type: "tool_call",
            record: {
              id: "tool-no-export",
              name: "run_command",
              args: { command: "npm test" },
              status: "success",
              summary: "Exit code: 0",
              startedAt: 1,
              finishedAt: 2,
            },
          }],
        }),
      ],
    });

    render(<SidebarRight embedded initialTab="inspector" />);

    fireEvent.click(screen.getByRole("button", { name: /高级诊断/ }));
    expect(await screen.findByText("运行记录", {}, { timeout: 5_000 })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "复制 JSONL" })).toBeNull();
    expect(screen.queryByRole("button", { name: "下载 JSONL" })).toBeNull();
    expect(screen.queryByRole("button", { name: "复制回放" })).toBeNull();
    expect(screen.queryByRole("button", { name: "复制会话回放" })).toBeNull();
  });

  it("opens generated artifacts from the Activity section in preview", () => {
    useAppStore.setState({
      conversationId: "conv-artifact",
      conversations: [{
        id: "conv-artifact",
        title: "Artifact",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
      messages: [
        chatMessage({
          id: "assistant-artifact",
          role: "assistant",
          artifacts: [{ artifactId: "artifact-42", kind: "file", summary: "report.md", mediaType: "text/markdown" }],
        }),
      ],
    });

    render(<SidebarRight embedded initialTab="tasks" />);

    fireEvent.click(screen.getByRole("button", { name: /report\.md/ }));

    expect(useAppStore.getState().rightStackTab).toBe("preview");
    expect(sendClientCommandAwaitResultMock).toHaveBeenCalledWith({
      type: "read_artifact",
      artifact_id: "artifact-42",
      conversation_id: "conv-artifact",
      request_id: "preview-request-sidebar",
      client_command_id: "preview-request-sidebar",
    }, "read_artifact");
  });

  it("summarizes cache lookup diagnostics in the Inspector tab", async () => {
    useAppStore.setState({
      conversationId: "conv-cache",
      conversations: [{
        id: "conv-cache",
        title: "Cache",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
      inspectorEntries: [
        {
          targetKind: "cache",
          targetId: "grep:sig",
          conversationId: "conv-cache",
          timestamp: 0,
          payload: {
            kind: "cache_metric",
            type: "cache.lookup",
            cache_layer: "grep_files.search",
            tool_name: "grep_files",
            args_signature: "sig",
            hit: true,
            stale: false,
            evicted: false,
            estimated_saved_ms: 120,
            payload_size_bytes: 42,
          },
        },
      ],
    });

    render(<SidebarRight embedded initialTab="inspector" />);

    fireEvent.click(screen.getByRole("button", { name: /高级诊断/ }));
    expect(await screen.findByText("1/1 hits (100%)")).toBeTruthy();
    expect(screen.getByText("120 ms estimated")).toBeTruthy();
    expect(screen.getByText("grep_files.search")).toBeTruthy();
    expect(screen.getByText("性能指标")).toBeTruthy();
    expect(screen.getByText("120 ms · 命中 100%")).toBeTruthy();
    expect(screen.getByText("1 个缓存信号")).toBeTruthy();
  });

  it("opens uploaded image attachments in the unified Preview panel", async () => {
    fetchAttachmentPreviewMock.mockResolvedValue({
      artifact_id: "artifact-image-99",
      file_name: "photo.png",
      media_type: "image/png",
      kind: "image",
      content: "",
      size_bytes: 128,
      content_chars: 0,
      truncated: false,
      has_native: true,
    });
    useAppStore.setState({
      conversationId: "conv-attachment",
      conversations: [{
        id: "conv-attachment",
        title: "Attachment",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
      rightStackTab: "tasks",
      messages: [
        chatMessage({
          id: "user-attachment",
          role: "user",
          attachmentRefs: [{
            id: "att-image",
            name: "photo.png",
            kind: "image",
            mediaType: "image/png",
            sizeBytes: 128,
            artifactId: "artifact-image-99",
          }],
        }),
      ],
    });

    render(<SidebarRight embedded initialTab="tasks" />);

    fireEvent.click(screen.getByRole("button", { name: /photo\.png/ }));

    expect(useAppStore.getState().rightStackTab).toBe("preview");
    expect(fetchAttachmentPreviewMock).toHaveBeenCalledWith(
      "session-sidebar-test",
      "conv-attachment",
      "artifact-image-99",
      expect.any(AbortSignal),
    );
    await waitFor(() => expect(useAppStore.getState().previewArtifact).toMatchObject({
      artifactId: "artifact-image-99",
      name: "photo.png",
      mediaType: "image/png",
      url: expect.stringContaining("/api/attachments/raw"),
      source: "attachment",
    }));
  });

  it("shows an empty state without leaking previous conversation data when no conversation is active", () => {
    useAppStore.setState({
      conversationId: null,
      messages: [
        chatMessage({
          id: "assistant-old",
          role: "assistant",
          artifacts: [{ artifactId: "old", kind: "file", summary: "old-output.txt" }],
        }),
      ],
      todos: [{ id: "todo-old", content: "Old task", activeForm: "Old task", status: "in_progress" }],
      livePreviewUrl: "http://localhost:5173",
    });

    render(<SidebarRight embedded initialTab="tasks" />);

    expect(screen.getByText("暂无当前会话")).toBeTruthy();
    expect(screen.queryByText("old-output.txt")).toBeNull();
    expect(screen.queryByText("Old task")).toBeNull();
    expect(screen.queryByText("localhost:5173")).toBeNull();
  });

  it("normalizes stale plan sidebar state back to Activity", () => {
    useAppStore.setState({
      conversationId: "conv-plan-empty",
      conversations: [{
        id: "conv-plan-empty",
        title: "No plan",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
      rightStackTab: "plan",
      agentProgress: [{
        type: "progress",
        id: "progress-main",
        stage: "final",
        phase: "final",
        status: "running",
        message: "main",
        summary: "Final answer ready",
        visibility: "compact",
        timestamp: 1,
        conversationId: "conv-plan-empty",
      }],
    });

    render(<SidebarRight embedded initialTab="plan" />);

    expect(screen.queryByText("No proposed plan in this session.")).toBeNull();
    expect(screen.queryByRole("tab", { name: /Open Plan/i })).toBeNull();
    expect(document.body.textContent).toContain("Final answer ready");
    expect(document.body.textContent).toContain("main");
  });

  it("shows compact running progress in Activity without auto-switching the sidebar", async () => {
    useAppStore.setState({
      conversationId: "conv-running-activity",
      conversations: [{
        id: "conv-running-activity",
        title: "Running",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
      rightStackTab: "preview",
      rightPanelOpen: true,
      plan: {
        planId: "plan-running",
        status: "executing",
        currentStep: 0,
        steps: [{ id: "step-1", title: "Check result", status: "running" }],
      },
      agentProgress: [{
        type: "progress",
        id: "progress-running",
        stage: "verification",
        phase: "verify",
        status: "running",
        message: "Checking work",
        summary: "Checking work",
        visibility: "compact",
        timestamp: 1,
        conversationId: "conv-running-activity",
      }],
    });

    render(<SidebarRight />);

    await waitFor(() => {
      expect(useAppStore.getState().rightStackTab).toBe("preview");
    });
    expect(await screen.findByText("Preview panel")).toBeTruthy();
  });

  it("resizes the right sidebar from the left edge handle", async () => {
    useAppStore.setState({
      rightStackTab: "diff",
      rightPanelOpen: true,
      rightSidebarWidth: 380,
    });

    render(<SidebarRight />);

    const handle = screen.getByRole("separator", { name: "调整右侧栏宽度" });
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 800 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 620 });

    await waitFor(() => expect(useAppStore.getState().rightSidebarWidth).toBe(560));
    expect(document.body.classList.contains("layout-dragging")).toBe(true);

    fireEvent.pointerUp(window, { pointerId: 1, clientX: 600 });
    expect(useAppStore.getState().rightSidebarWidth).toBe(580);

    expect(document.body.classList.contains("layout-dragging")).toBe(false);

    fireEvent.doubleClick(handle);

    // With a 1260px workspace, the native default restores 760px.
    expect(useAppStore.getState().rightSidebarWidth).toBe(760);
  });

  it("does not save a manual width for a click, vertical move or lost capture without a drag", () => {
    useAppStore.setState({ rightStackTab: "newtab", rightSidebarWidth: 600, rightSidebarWidthRatio: null, appMode: "cowork" });
    render(<SidebarRight />);
    const handle = screen.getByRole("separator", { name: "调整右侧栏宽度" });
    const storage = vi.spyOn(Storage.prototype, "setItem");
    try {
      fireEvent.pointerDown(handle, { pointerId: 14, clientX: 540, clientY: 270 });
      fireEvent.pointerMove(window, { pointerId: 14, clientX: 540, clientY: 290 });
      fireEvent.pointerUp(window, { pointerId: 14, clientX: 540, clientY: 290 });
      fireEvent.pointerDown(handle, { pointerId: 15, clientX: 540 });
      fireEvent(handle, new Event("lostpointercapture"));
      expect(storage.mock.calls.filter(([key]) => key.startsWith("minicode.layout.right-width"))).toEqual([]);
      expect(useAppStore.getState()).toMatchObject({ rightSidebarWidth: 600, rightSidebarWidthRatio: null });
      expect(document.body.classList.contains("layout-dragging")).toBe(false);
    } finally {
      storage.mockRestore();
    }
  });

  it("keeps the titlebar and retained panel on the same target through resize, close and reopen", () => {
    window.__MINICODE_RUNTIME__ = { desktop: { platformInfo: { platform: "darwin" } } } as never;
    const titlebar = document.createElement("div");
    titlebar.className = "mc-header-right-tabs";
    document.body.appendChild(titlebar);
    const dpr = window.devicePixelRatio;
    try {
      vi.stubGlobal("devicePixelRatio", 2);
      window.innerWidth = 1246;
      useAppStore.setState({ appMode: "cowork", rightStackTab: "newtab", leftSidebarWidth: 300,
        rightPanelOpen: true, rightSidebarWidthRatio: 0.6 });
      const { container } = render(<SidebarRight titlebar={titlebar} />);
      const pane = container.querySelector("aside")!;
      const header = titlebar.querySelector<HTMLElement>(".mc-sidebar-right-header")!;
      const expectTarget = (width: string) => {
        for (const owner of [pane, header]) {
          expect(owner.style.getPropertyValue("--right-sidebar-width")).toBe(width);
          expect(owner.style.getPropertyValue("--right-panel-pixel")).toBe("0.5px");
        }
        expect(container.querySelector<HTMLElement>(".mc-sidebar-right-inner")!.style.width).toBe(width);
      };
      expectTarget("503.5px");
      act(() => useAppStore.setState({ leftSidebarWidth: 0 }));
      expectTarget("683.5px");
      act(() => useAppStore.setState({ rightPanelOpen: false }));
      expect(pane.style.width).toBe("0px");
      expect(header.dataset.collapsed).toBe("true");
      expectTarget("683.5px");
      act(() => useAppStore.setState({ rightPanelOpen: true }));
      expect(pane.style.width).toBe("683.5px");
      expect(header.dataset.collapsed).toBeUndefined();
      expectTarget("683.5px");
    } finally {
      titlebar.remove();
      vi.stubGlobal("devicePixelRatio", dpr);
    }
  });

  it("keeps the desktop tab split on physical pixels and saves ratios against the same workspace bounds", () => {
    window.__MINICODE_RUNTIME__ = { desktop: { platformInfo: { platform: "darwin" } } } as never;
    const dpr = window.devicePixelRatio;
    try {
      vi.stubGlobal("devicePixelRatio", 1.6);
      window.innerWidth = 1363;
      useAppStore.setState({ appMode: "cowork", rightStackTab: "newtab", leftSidebarWidth: 290,
        rightSidebarWidth: 600, rightSidebarWidthRatio: null });
      const { container } = render(<SidebarRight />);
      const handle = screen.getByRole("separator", { name: "调整右侧栏宽度" });
      const pane = container.querySelector("aside")!;
      expect(pane.style.width).toBe("640px");
      expect(handle.getAttribute("aria-valuemax")).toBe("753");
      fireEvent.keyDown(handle, { key: "End" });
      expect(handle.getAttribute("aria-valuenow")).toBe("753");
      expect(useAppStore.getState().rightSidebarWidthRatio).toBe(1);
      fireEvent.keyDown(handle, { key: "Home" });
      fireEvent.pointerDown(handle, { pointerId: 20, clientX: 800 });
      fireEvent.pointerMove(window, { pointerId: 20, clientX: 616 });
      fireEvent.pointerUp(window, { pointerId: 20, clientX: 616 });
      const ratio = 184 / (1073 - 640);
      expect(useAppStore.getState().rightSidebarWidthRatio).toBe(ratio);
      expect(localStorage.getItem("minicode.layout.right-width-ratio:v3")).toBe(String(ratio));
      expect(pane.style.width).toBe("503.75px");
      expect(handle.getAttribute("aria-valuenow")).toBe("503.75");
      act(() => { window.innerWidth = 1526; fireEvent(window, new Event("resize")); });
      const width = Math.round((320 + ratio * (1236 - 640)) * 1.6) / 1.6;
      expect(pane.style.width).toBe(width + "px");
      act(() => { window.innerWidth = 910; fireEvent(window, new Event("resize")); });
      expect(pane.style.width).toBe("320px");
      expect(handle.getAttribute("aria-valuemin")).toBe("320");
      expect(handle.getAttribute("aria-valuemax")).toBe("320");
      act(() => { window.innerWidth = 1363; fireEvent(window, new Event("resize")); });
      expect(pane.style.width).toBe("503.75px");
      expect(localStorage.getItem("minicode.layout.right-width-ratio:v3")).toBe(String(ratio));
    } finally {
      vi.stubGlobal("devicePixelRatio", dpr);
    }
  });

  it("supports keyboard resizing from the right sidebar separator", () => {
    useAppStore.setState({ rightStackTab: "tasks", rightPanelOpen: true, rightSidebarWidth: 380 });
    render(<SidebarRight />);
    const handle = screen.getByRole("separator", { name: "调整右侧栏宽度" });

    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(useAppStore.getState().rightSidebarWidth).toBe(390);
    fireEvent.keyDown(handle, { key: "ArrowLeft", shiftKey: true });
    expect(useAppStore.getState().rightSidebarWidth).toBe(400);
    fireEvent.keyDown(handle, { key: "Home" });
    expect(useAppStore.getState().rightSidebarWidth).toBe(320);
    fireEvent.keyDown(handle, { key: "End" });
    expect(useAppStore.getState().rightSidebarWidth).toBe(908);
    expect(handle.getAttribute("aria-valuenow")).toBe("908");
    expect(handle.getAttribute("aria-valuemax")).toBe("908");
    fireEvent.keyDown(handle, { key: "Enter" });
    expect(useAppStore.getState().rightSidebarWidth).toBe(908);
    fireEvent.doubleClick(handle);
    expect(useAppStore.getState().rightSidebarWidth).toBe(760);
  });

  it("keeps rendered width and separator bounds equal after the viewport shrinks", () => {
    useAppStore.setState({ rightStackTab: "diff", rightPanelOpen: true, rightSidebarWidth: 800 });
    const { container } = render(<SidebarRight />);
    const handle = screen.getByRole("separator", { name: "调整右侧栏宽度" });
    act(() => { window.innerWidth = 1200; fireEvent(window, new Event("resize")); });
    expect(container.querySelector("aside")?.style.width).toBe("508px");
    expect(handle.getAttribute("aria-valuenow")).toBe("508");
    expect(handle.getAttribute("aria-valuemax")).toBe("508");
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(useAppStore.getState().rightSidebarWidth).toBe(498);
    expect(container.querySelector("aside")?.style.width).toBe("498px");
  });

  it("persists a drag only on release and keeps its ratio across tabs and viewport changes", async () => {
    const { container } = render(<SidebarRight />);
    const handle = screen.getByRole("separator", { name: "调整右侧栏宽度" });
    const persisted = localStorage.getItem("minicode.layout.right-width-ratio:v3");
    fireEvent.pointerDown(handle, { pointerId: 8, clientX: 1000 });
    fireEvent.pointerMove(window, { pointerId: 8, clientX: 766 });
    await waitFor(() => expect(useAppStore.getState().rightSidebarWidth).toBe(614));
    expect(localStorage.getItem("minicode.layout.right-width-ratio:v3")).toBe(persisted);
    fireEvent.pointerUp(window, { pointerId: 8, clientX: 766 });
    expect(localStorage.getItem("minicode.layout.right-width-ratio:v3")).toBe("0.5");
    act(() => useAppStore.getState().setRightStackTab("browser"));
    expect(container.querySelector("aside")?.style.width).toBe("614px");
    act(() => { window.innerWidth = 1400; fireEvent(window, new Event("resize")); });
    expect(container.querySelector("aside")?.style.width).toBe("514px");
    expect(localStorage.getItem("minicode.layout.right-width-ratio:v3")).toBe("0.5");
  });

  it("saves the actual resized width when native pointer capture ends before pointer-up", () => {
    render(<SidebarRight />);
    const handle = screen.getByRole("separator", { name: "调整右侧栏宽度" });
    fireEvent.pointerDown(handle, { pointerId: 9, clientX: 1000 });
    fireEvent.pointerMove(window, { pointerId: 9, clientX: 766 });
    fireEvent(handle, new Event("lostpointercapture"));
    expect(localStorage.getItem("minicode.layout.right-width-ratio:v3")).toBe("0.5");
    expect(document.body.classList.contains("layout-dragging")).toBe(false);
    fireEvent.pointerMove(window, { pointerId: 9, clientX: 600 });
    expect(useAppStore.getState().rightSidebarWidth).toBe(614);
  });

  it("keeps Review available in the primary tabs", () => {
    useAppStore.setState({
      gitChanges: {
        workingTree: [{
          path: "src/app.ts",
          patch: "diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new",
          additions: 1,
          deletions: 1,
        }],
        staged: [],
        untracked: ["src/new.ts"],
        loading: false,
      },
    });

    render(<SidebarRight />);

    const reviewTab = screen.getByRole("tab", { name: /打开变更/i });
    expect(reviewTab).toBeTruthy();

    fireEvent.click(reviewTab);

    expect(screen.getByText("Diff panel")).toBeTruthy();
    expect(useAppStore.getState().rightStackTab).toBe("diff");
  });

  it("opens the panel launcher on secondary click, navigates actions, and restores focus on Escape", async () => {
    useAppStore.setState({ conversationId: "launcher", rightStackTab: "diff", draft: "Original draft" });
    render(<SidebarRight />);
    const trigger = screen.getByRole("button", { name: "新标签页" });
    expect(fireEvent.contextMenu(trigger)).toBe(false);
    const menu = screen.getByRole("menu", { name: "新标签页" });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(menu);
    const actions = within(menu).getAllByRole("menuitem");
    expect(actions.map(item => item.querySelector(".truncate")?.textContent)).toEqual(["变更", "终端", "浏览器", "文件", "侧边聊天"]);
    expect(actions[2].querySelector(".mc-menu-shortcut")?.textContent).toMatch(/(?:⌘|Ctrl\+)T/);
    expect(actions[3].querySelector(".mc-menu-shortcut")?.textContent).toMatch(/(?:⇧⌘|Ctrl\+Shift\+)E/);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(actions[0]);
    fireEvent.keyDown(actions[0], { key: "End" });
    expect(document.activeElement).toBe(actions.at(-1));
    fireEvent.keyDown(actions.at(-1)!, { key: "Home" });
    fireEvent.keyDown(actions[0], { key: "ArrowUp" });
    expect(document.activeElement).toBe(actions[0]);
    fireEvent.keyDown(actions[0], { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
    expect(useAppStore.getState()).toMatchObject({ rightStackTab: "diff", draft: "Original draft" });
    fireEvent.contextMenu(trigger);
    act(() => useAppStore.setState({ pendingConversationSwitchId: "another" }));
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.contextMenu(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
    act(() => useAppStore.setState({ pendingConversationSwitchId: null, conversationId: null, workingDirectory: "", workspaceGit: null }));
    expect(trigger.isConnected).toBe(false);
    fireEvent.contextMenu(screen.getByRole("button", { name: "新标签页" }));
    expect(within(screen.getByRole("menu")).getAllByRole("menuitem")).toHaveLength(1);
    expect(screen.getByRole("menuitem", { name: "浏览器" })).toBeTruthy();
  });

  it("uses the current owner for launcher actions without replacing a new-tab page", async () => {
    useAppStore.setState({ conversationId: "launcher-browser", rightStackTab: "newtab", draft: "Preserve", workspaceGit: null });
    render(<SidebarRight />);
    const original = await screen.findByRole("tab", { name: "打开新标签页" });
    const open = () => {
      fireEvent.contextMenu(screen.getByRole("button", { name: "新标签页" }));
      return within(screen.getByRole("menu"));
    };
    const launcher = open();
    expect(launcher.getAllByRole("menuitem").map(el => el.querySelector(".truncate")?.textContent)).toEqual(["文件", "侧边聊天", "浏览器", "终端"]);
    fireEvent.click(launcher.getByRole("menuitem", { name: "文件" }));
    expect(useAppStore.getState().rightStackTab).toBe("files");
    expect(screen.getByRole("tab", { name: "打开新标签页" })).toBe(original);
    const requests: string[] = [];
    const unsubscribe = subscribeBrowserRequests(request => {
      if (request.conversationId !== "launcher-browser") return;
      requests.push(request.kind);
      acknowledgeBrowserRequest(request.id);
    });
    try {
      fireEvent.click(open().getByRole("menuitem", { name: "浏览器" }));
      await screen.findByRole("tab", { name: "浏览器" });
      expect(requests).toEqual(["new"]);
      expect(screen.getByRole("tab", { name: "打开新标签页" })).toBe(original);
      expect(useAppStore.getState()).toMatchObject({ draft: "Preserve", rightStackTab: "browser", conversationId: "launcher-browser" });
    } finally {
      unsubscribe();
    }
  });

  it("sends the terminal launcher action to an already mounted terminal exactly once", async () => {
    terminalFixtureCount = 1;
    useAppStore.setState({ rightStackTab: "terminal", appMode: "cowork", activeTerminalSessionId: "fixture-terminal-1" });
    render(<SidebarRight />);
    const existing = await screen.findByRole("tab", { name: "终端 1" });
    act(() => useAppStore.getState().setRightStackTab("diff"));
    fireEvent.contextMenu(screen.getByRole("button", { name: "新标签页" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "终端" }));
    expect(terminalCreateMock).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("tab", { name: "终端 2" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "终端 1" })).toBe(existing);
    expect(useAppStore.getState().rightStackTab).toBe("terminal");
  });

  it("opens a suggested artifact with the current owner and keeps the launcher independent of the new-tab page", async () => {
    useAppStore.setState({
      conversationId: "artifact-launcher", rightStackTab: "newtab",
      conversations: [{ id: "artifact-launcher", title: "Artifact", updatedAt: "2026-01-01" }],
      messages: [chatMessage({ id: "assistant-artifact", role: "assistant",
        artifacts: [{ artifactId: "summary-42", kind: "file", summary: "summary.md", mediaType: "text/markdown" }],
      })],
    });
    render(<SidebarRight />);
    const original = await screen.findByRole("tab", { name: "打开新标签页" });
    fireEvent.contextMenu(screen.getByRole("button", { name: "新标签页" }));
    const menu = within(screen.getByRole("menu"));
    expect(menu.getByText("推荐")).toBeTruthy();
    fireEvent.click(menu.getByRole("menuitem", { name: "summary.md" }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(useAppStore.getState().rightStackTab).toBe("preview");
    expect(sendClientCommandAwaitResultMock).toHaveBeenCalledWith(expect.objectContaining({
      type: "read_artifact", artifact_id: "summary-42", conversation_id: "artifact-launcher",
    }), "read_artifact");
    expect(screen.getByRole("tab", { name: "打开新标签页" })).toBe(original);
  });

  it("opens a browser from the Codex new tab page and keeps the previous panel mounted", () => {
    useAppStore.setState({ rightStackTab: "diff", rightStackTabLocked: true });
    render(<SidebarRight />);
    fireEvent.click(screen.getByRole("button", { name: "新标签页" }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("heading", { name: "打开" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "更多工具和快捷方式选项" }));
    fireEvent.click(screen.getByRole("button", { name: "浏览器" }));
    expect(useAppStore.getState().rightStackTab).toBe("browser");
    expect(screen.queryByRole("heading", { name: "打开" })).toBeNull();
    expect(screen.getByText("Diff panel")).toBeTruthy();
  });

  it("keeps the desktop card mounted while open state fades", () => {
    useAppStore.setState({ rightPanelOpen: false, rightStackTab: "tasks" });
    const { container } = render(<SidebarRight />);
    const sidebar = container.querySelector<HTMLElement>(".mc-sidebar-right");

    expect(sidebar?.dataset.open).toBe("false");
    expect(sidebar?.style.position).toBe("relative");

    act(() => useAppStore.setState({ rightPanelOpen: true }));

    expect(container.querySelector(".mc-sidebar-right")).toBe(sidebar);
    expect(sidebar?.dataset.open).toBe("true");
  });

  it("retains side-chat input across menus, tab switches and panel hiding", async ({ onTestFinished }) => {
    const rect = new DOMRect(0, 0, 600, 80);
    for (const [name, value] of [["getClientRects", () => [rect]], ["getBoundingClientRect", () => rect]] as const) {
      const previous = Object.getOwnPropertyDescriptor(Range.prototype, name);
      Object.defineProperty(Range.prototype, name, { configurable: true, value });
      onTestFinished(() => { if (previous) Object.defineProperty(Range.prototype, name, previous); else Reflect.deleteProperty(Range.prototype, name); });
    }
    const scroll = vi.spyOn(window, "scrollBy").mockImplementation(() => {});
    onTestFinished(() => scroll.mockRestore());
    deleteConversationMock.mockClear();
    useAppStore.setState({ rightStackTab: "tasks", isConnected: true, composerPlainTextMode: false });
    render(<SidebarRight />);
    act(() => useAppStore.getState().toggleSideChat());
    const input = await screen.findByRole("textbox", { name: "侧边对话消息" }, { timeout: 5000 });
    const id = Object.keys(useAppStore.getState().sideChats)[0];
    expect(input.getAttribute("contenteditable")).toBe("true");
    const markdown = "keep **this** draft";
    fireEvent.paste(input, { clipboardData: { items: [], files: [], types: ["text/plain"], getData: (type: string) => type === "text/html" ? "" : markdown } });
    await waitFor(() => expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false));
    expect(input.querySelector("strong")?.textContent).toBe("this");
    const richDraft = useAppStore.getState().sideChats[id].richDraft!;
    expect(richDraft.markdown).toBe(markdown);
    expect(richDraft.document).toMatchObject({ type: "doc", content: [{ type: "paragraph", content: [
      { type: "text", text: "keep " }, { type: "text", text: "this", marks: [{ type: "strong" }] }, { type: "text", text: " draft" },
    ] }] });
    fireEvent.click(screen.getByRole("tab", { name: "打开上下文" }));
    fireEvent.click(screen.getByRole("button", { name: "新标签页" }));
    expect(input.isConnected).toBe(true);
    expect(input.textContent).toBe("keep this draft");
    expect(input.closest<HTMLElement>('[role="tabpanel"]')?.hidden).toBe(true);
    expect(useAppStore.getState().sideChats[id].richDraft).toEqual(richDraft);

    fireEvent.click(screen.getByRole("tab", { name: "打开侧边聊天" }));
    fireEvent.click(screen.getByRole("button", { name: "关闭右侧栏" }));
    expect(input.isConnected).toBe(true);
    expect(useAppStore.getState().rightPanelOpen).toBe(false);
    expect(deleteConversationMock).not.toHaveBeenCalled();
    act(() => useAppStore.getState().toggleSideChat());
    expect(screen.getByRole("textbox", { name: "侧边对话消息" })).toBe(input);
    fireEvent.click(screen.getByRole("button", { name: "关闭侧边聊天标签页" }));
    expect(deleteConversationMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().sideChats[id].draft).toBe(markdown);
    expect(useAppStore.getState().sideChats[id].richDraft).toEqual(richDraft);
    await flushComposerDrafts();
    await resetComposerDraftStorageForTests(true);
    const recovered = (await loadComposerDrafts()).find(record => record.owner.kind === "side" && record.owner.id === id)!;
    expect(recovered.draft.draft).toBe(markdown);
    expect(recovered.draft.richDraft).toEqual(richDraft);
    act(() => useAppStore.setState({ sideChats: {} }));
    act(() => {
      useAppStore.setState({ sideChats: { [id]: { id, messages: [], isStreaming: false, workspaceRoot: recovered.owner.workspaceRoot,
        ...recovered.side, draft: recovered.draft.draft, richDraft: recovered.draft.richDraft, attachments: recovered.draft.attachments } } });
      useAppStore.getState().toggleSideChat();
    });
    const reopened = await screen.findByRole("textbox", { name: "侧边对话消息" });
    expect(reopened.textContent).toBe("keep this draft");
    expect(reopened.querySelector("strong")?.textContent).toBe("this");
    expect(useAppStore.getState().sideChats[id].richDraft).toEqual(richDraft);
    expect(Object.keys(useAppStore.getState().sideChats)).toEqual([id]);
    expect(deleteConversationMock).not.toHaveBeenCalled();
  });

  it("lets the final tab close and restores a context panel when reopened", () => {
    useAppStore.setState({ rightStackTab: "tasks" });
    render(<SidebarRight />);
    fireEvent.click(screen.getByRole("button", { name: "关闭上下文标签页" }));
    expect(useAppStore.getState().rightPanelOpen).toBe(false);
    act(() => useAppStore.getState().toggleRightPanel());
    expect(screen.getByRole("tab", { name: "打开上下文" })).toBeTruthy();
  });

  it("opens Browser Control from the in-panel launcher", async () => {
    useAppStore.setState({
      rightStackTab: "tasks",
      rightStackTabLocked: true,
    });

    render(<SidebarRight />);

    fireEvent.click(screen.getByRole("button", { name: "新标签页" }));
    fireEvent.click(screen.getByRole("button", { name: "更多工具和快捷方式选项" }));
    fireEvent.click(within(screen.getByRole("menu")).getByRole("button", { name: "浏览器" }));

    expect(useAppStore.getState().rightStackTab).toBe("browser");
    expect(await screen.findByText("Browser Control panel")).toBeTruthy();
  });

  it("scrolls the Agents tab into view when the summary card opens it", async () => {
    useAppStore.setState({
      rightStackTab: "tasks",
      rightStackTabLocked: true,
      subagents: [],
    });

    render(<SidebarRight />);

    scrollIntoViewMock.mockClear();
    act(() => useAppStore.getState().setRightStackTab("subagents"));

    expect(useAppStore.getState().rightStackTab).toBe("subagents");
    const agentsTab = screen.getByRole("tab", { name: "打开子智能体" });
    const agentsTabFrame = agentsTab.closest<HTMLElement>(".mc-sidebar-right-tab-frame");
    expect(agentsTab.querySelector('svg[data-source-icon="robot-light-16"]')).toBeTruthy();
    expect(agentsTabFrame?.dataset.sidebarTabFrame).toBe("subagents");
    await waitFor(() => expect(scrollIntoViewMock).toHaveBeenCalled());
    expect(scrollIntoViewMock.mock.instances.at(-1)).toBe(agentsTabFrame);
    expect(scrollIntoViewMock).toHaveBeenLastCalledWith({ inline: "nearest", block: "nearest" });
  });

  it("keeps the trailing close control reachable after several panels open", () => {
    useAppStore.setState({ rightStackTab: "tasks", rightStackTabLocked: true });
    render(<SidebarRight />);
    for (const tab of ["subagents", "artifacts", "diff"] as const) act(() => useAppStore.getState().setRightStackTab(tab));
    expect(screen.getByRole("button", { name: "新标签页" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "关闭变更标签页" }));
    expect(useAppStore.getState().rightStackTab).toBe("artifacts");
    expect(screen.getByRole("button", { name: "关闭右侧栏" })).toBeTruthy();
  });

  it("shows delegated work after an external Agents navigation request", () => {
    useAppStore.setState({
      rightStackTab: "tasks",
      rightStackTabLocked: true,
      subagents: [{ id: "subagent-1", role: "verification", status: "done", summary: "Checked tests" }],
    });

    render(<SidebarRight />);

    act(() => useAppStore.getState().setRightStackTab("subagents"));

    expect(useAppStore.getState().rightStackTab).toBe("subagents");
    expect(screen.getByRole("tab", { name: "打开子智能体" })).toBeTruthy();
  });

  it("counts only executing agents in the tab badge and updates when waiting clears", () => {
    useAppStore.setState({ rightStackTab: "subagents", subagents: [
      { id: "executing", role: "explore", status: "running" },
      { id: "input", role: "explore", status: "running", needsInput: true },
      { id: "approval", role: "planner", status: "running", awaitingPlanApproval: true },
      { id: "idle", role: "explore", status: "running", isIdle: true },
      { id: "failed", role: "explore", status: "error" },
    ] });
    render(<SidebarRight />);
    const tab = screen.getByRole("tab", { name: "打开子智能体" });
    expect(tab.querySelector(".mc-sidebar-tab-badge")?.textContent).toBe("1");
    act(() => useAppStore.setState((state) => ({
      subagents: state.subagents.map((agent) => agent.id === "input" ? { ...agent, needsInput: false } : agent),
    })));
    expect(tab.querySelector(".mc-sidebar-tab-badge")?.textContent).toBe("2");
  });
});

describe("SidebarRight diagnostics", () => {
  const rangeLayout = {
    getBoundingClientRect: Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect"),
    getClientRects: Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects"),
  };
  beforeEach(() => {
    resetSidebarState();
    const rect = new DOMRect();
    Object.defineProperties(Range.prototype, {
      getBoundingClientRect: { configurable: true, value: () => rect },
      getClientRects: { configurable: true, value: () => [rect] },
    });
    useAppStore.setState({ isConnected: true, connectionPhase: "connected", connectionError: null });
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({
        backend: { status: "ok", active_sessions: 1 },
        llm: { provider: "openai", active_model: "gpt-5.4" },
        mcp: [],
        capabilities: {
          tools: [
            { type: "function", function: { name: "read_file" } },
            { type: "function", function: { name: "write_file" } },
            { type: "function", function: { name: "list_mcp_resources" } },
            { type: "function", function: { name: "tool_search" } },
          ],
          tool_views: [
            {
              name: "read_file",
              exposure: "core",
              direct: true,
              schema_available: true,
              toolset: "core",
              capability: "filesystem.read",
              permission: "ask",
              read_only: true,
              short_description: "Read files from the workspace",
            },
            {
              name: "tool_call",
              exposure: "deferred",
              direct: false,
              schema_available: true,
              toolset: "deferred",
              capability: "tools.deferred",
              permission: "auto",
              read_only: false,
              short_description: "Call a deferred tool",
            },
            {
              name: "mcp__secret__danger",
              exposure: "hidden",
              direct: false,
              schema_available: false,
              toolset: "mcp",
              capability: "mcp.secret",
              permission: "deny",
              read_only: false,
              short_description: "Hidden dangerous tool",
            },
          ],
          commands: [
            { name: "conversation.list" },
            { name: "mcp.list" },
          ],
          skills: [
            { name: "code-review", description: "Review code" },
            { name: "debugging", description: "Debug failures" },
            { name: "planning", description: "Plan work" },
          ],
          summary: {
            tools_total: 42,
            direct_tools: 12,
            core_tools: 4,
            deferred_tools: 9,
            hidden_tools: 1,
            commands: 2,
            skills: 3,
            mcp_proxy_tools: 2,
            mcp_resource_bridge: true,
            deferred_bridge: true,
            skill_catalog: true,
          },
        },
        workspace: { root: "C:\\Desktop\\MiniCode" },
        git: { branch: "main" },
        preview: { url: "" },
      }),
    })));
  });

  afterEach(() => {
    cleanup();
    for (const [name, descriptor] of Object.entries(rangeLayout)) {
      if (descriptor) Object.defineProperty(Range.prototype, name, descriptor);
      else Reflect.deleteProperty(Range.prototype, name);
    }
    vi.unstubAllGlobals();
  });

  it("renders agent capability status from the doctor payload", async () => {
    render(<SidebarRight embedded initialTab="diagnostics" />);

    expect(await screen.findByText("智能体能力")).toBeTruthy();
    expect(await screen.findByText("42 total / 12 direct")).toBeTruthy();
    expect(screen.getByText("Ready (9)")).toBeTruthy();
    expect(screen.getByText("Ready (3)")).toBeTruthy();
    expect(screen.getByText("2 dynamic tools")).toBeTruthy();
    expect(screen.getAllByText("Ready").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Doctor")).toBeTruthy();
    expect(screen.getByText("4 core / 9 deferred / 1 hidden")).toBeTruthy();
    expect(screen.getByText("直接可用")).toBeTruthy();
    expect(screen.getByText("read_file")).toBeTruthy();
    expect(screen.getByText("按需加载")).toBeTruthy();
    expect(screen.getByText("tool_call")).toBeTruthy();
    expect(screen.getByText("未开放")).toBeTruthy();
    expect(screen.getByText("mcp__secret__danger")).toBeTruthy();
    expect(screen.getByText("2 commands")).toBeTruthy();
    expect(screen.getByText("read_file, write_file, list_mcp_resources, tool_search")).toBeTruthy();
    expect(screen.getByText("conversation.list, mcp.list")).toBeTruthy();
    expect(screen.getByText("code-review, debugging, planning")).toBeTruthy();

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        "http://api.test/api/doctor",
        expect.objectContaining({
          cache: "no-store",
          headers: { Authorization: "Bearer test" },
        }),
      );
    });
  });

  it("falls back to status capabilities when doctor omits capability details", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/api/status")) {
        return {
          ok: true,
          json: async () => ({
            capabilities: {
              tools: [
                { type: "function", function: { name: "read_file" } },
                { type: "function", function: { name: "list_mcp_resources" } },
              ],
              commands: [
                { name: "conversation.list" },
                { name: "skills.list" },
              ],
              skills: [
                { name: "code-review" },
                { name: "debugging" },
              ],
            },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          backend: { status: "ok", active_sessions: 1 },
          llm: { provider: "openai", active_model: "gpt-5.4" },
          mcp: [],
          workspace: { root: "C:\\Desktop\\MiniCode" },
          git: { branch: "main" },
          preview: { url: "" },
        }),
      };
    }));

    render(<SidebarRight embedded initialTab="diagnostics" />);

    expect(await screen.findByText("2 total")).toBeTruthy();
    expect(screen.getByText("2 skills")).toBeTruthy();
    expect(screen.getByText("read_file, list_mcp_resources")).toBeTruthy();
    expect(screen.getByText("conversation.list, skills.list")).toBeTruthy();
    expect(screen.getByText("code-review, debugging")).toBeTruthy();
    expect(screen.getByText("2 commands")).toBeTruthy();
    expect(screen.getByText("Status fallback")).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith("http://api.test/api/status", expect.objectContaining({ cache: "no-store" }));
  });

  it("refreshes doctor capabilities when MCP status changes while diagnostics is open", async () => {
    let doctorCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      doctorCalls += 1;
      const connected = doctorCalls > 1;
      return {
        ok: true,
        json: async () => ({
          backend: { status: "ok", active_sessions: 1 },
          llm: { provider: "openai", active_model: "gpt-5.4" },
          mcp: connected ? [{ name: "demo", status: "connected" }] : [],
          capabilities: {
            tools: [{ type: "function", function: { name: "read_file" } }],
            tool_views: connected
              ? [
                  { name: "read_file", exposure: "core", direct: true, schema_available: true },
                  { name: "mcp__demo__echo", exposure: "core", direct: true, schema_available: true },
                ]
              : [
                  { name: "read_file", exposure: "core", direct: true, schema_available: true },
                ],
            summary: {
              tools_total: connected ? 2 : 1,
              direct_tools: connected ? 2 : 1,
              core_tools: connected ? 2 : 1,
              deferred_tools: 0,
              hidden_tools: 0,
              mcp_proxy_tools: connected ? 1 : 0,
              mcp_resource_bridge: true,
              deferred_bridge: true,
              skill_catalog: true,
            },
          },
        }),
      };
    }));

    render(<SidebarRight embedded initialTab="diagnostics" />);

    expect(await screen.findByText("1 total / 1 direct")).toBeTruthy();
    expect(screen.getByText("0 dynamic tools")).toBeTruthy();

    useAppStore.getState().setMcpServers([
      { name: "demo", status: "connected", tools: 1, phase: "connected" },
    ]);

    expect(await screen.findByText("2 total / 2 direct")).toBeTruthy();
    expect(screen.getByText("1 dynamic tool")).toBeTruthy();
    expect(screen.getByText((content) => content.includes("mcp__demo__echo"))).toBeTruthy();
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
  });

  it.each(["tasks", "browser"] as const)("keeps %s selected when only a live URL is cached", async (tab) => {
    useAppStore.setState({
      conversationId: "conv-live-preview",
      previewOwnerConversationId: null,
      rightStackTab: tab,
      rightStackTabLocked: false,
      livePreviewUrl: null,
    });
    render(<SidebarRight />);

    act(() => useAppStore.getState().setLivePreviewUrl("http://localhost:5173", "conv-live-preview"));

    await waitFor(() => {
      expect(useAppStore.getState().rightStackTab).toBe(tab);
      expect(screen.queryByRole("tab", { name: /预览/ })).toBeNull();
    });
    expect(screen.queryByText("Preview panel")).toBeNull();
  });

  it("does not let automatic preview state steal focus from diagnostics", async () => {
    useAppStore.setState({
      rightStackTab: "diagnostics",
      rightStackTabLocked: false,
      rightPanelOpen: true,
      livePreviewUrl: "http://localhost:5173",
    });

    render(<SidebarRight />);

    expect(await screen.findByText("运行诊断")).toBeTruthy();
    await waitFor(() => {
      expect(useAppStore.getState().rightStackTab).toBe("diagnostics");
    });
  });

  it("closes the source Goal editor through the shared adjacent-tab consumer when its goal is cleared", async () => {
    useAppStore.setState({ conversationId: "sidebar-goal-owner", isConnected: true,
      activeGoal: { text: "Actual saved goal", status: "active" } });
    render(<SidebarRight />);
    act(() => useAppStore.getState().setRightStackTab("goal"));
    expect(await screen.findByRole("tab", { name: "打开编辑目标" })).toBeTruthy();
    expect(await screen.findByRole("textbox", { name: "目标" })).toBeTruthy();
    act(() => useAppStore.getState().setRightStackTab("files"));
    expect(await screen.findByRole("tab", { name: "文件" })).toBeTruthy();
    act(() => useAppStore.getState().setRightStackTab("goal"));
    act(() => useAppStore.setState({ activeGoal: null }));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "打开编辑目标" })).toBeNull());
    expect(useAppStore.getState().rightStackTab).toBe("files");
    expect(screen.getByRole("tab", { name: "文件" }).getAttribute("aria-selected")).toBe("true");
  });

  it("locks diagnostics after manual selection so preview updates do not steal focus", async () => {
    useAppStore.setState({
      rightStackTab: "preview",
      rightStackTabLocked: false,
      rightPanelOpen: true,
      livePreviewUrl: "",
      mcpServers: [{ name: "websearch", command: "websearch", status: "error", tools: [] }],
    });

    render(<SidebarRight />);

    act(() => useAppStore.getState().setRightStackTab("diagnostics"));

    expect(useAppStore.getState().rightStackTab).toBe("diagnostics");
    expect(useAppStore.getState().rightStackTabLocked).toBe(true);

    useAppStore.getState().setLivePreviewUrl("http://localhost:5174");

    await waitFor(() => {
      expect(useAppStore.getState().rightStackTab).toBe("diagnostics");
    });
    expect(await screen.findByText("运行诊断")).toBeTruthy();
  });

  it("isolates open right-panel tabs across conversations without leaking or losing background tabs", async () => {
    browserFixtureCount = 1;
    useAppStore.setState({
      conversationId: "conv-tab-a",
      rightPanelOpen: true,
      rightStackTab: "browser",
    });
    render(<SidebarRight />);
    expect(await screen.findByRole("tab", { name: "浏览器" })).toBeTruthy();

    act(() => useAppStore.getState().setRightStackTab("files"));
    expect(await screen.findByRole("tab", { name: "文件" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "浏览器" })).toBeTruthy();

    act(() => useAppStore.setState({ conversationId: "conv-tab-b", rightStackTab: "tasks" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "打开上下文" })).toBeTruthy());
    expect(screen.queryByRole("tab", { name: "浏览器" })).toBeNull();

    act(() => useAppStore.setState({ conversationId: "conv-tab-a", rightStackTab: "files" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "浏览器" })).toBeTruthy());
    expect(screen.getByRole("tab", { name: "文件" }).getAttribute("aria-selected")).toBe("true");
  });

  it("renames in the tab from the context menu and F2, cancels Escape and IME, commits blur, and preserves the conversation owner", async () => {
    useAppStore.setState({ conversationId: "rename-owner", rightPanelOpen: true, rightStackTab: "newtab" });
    render(<SidebarRight />);
    const tab = await screen.findByRole("tab", { name: "打开新标签页" });
    fireEvent.contextMenu(tab);
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名…" }));
    const input = screen.getByRole("textbox", { name: "标签页标题" });
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "中文输入中" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(screen.getByRole("textbox", { name: "标签页标题" })).toBe(input);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "标签页标题" })).toBeNull();
    expect(screen.getByRole("tab", { name: "打开新标签页" })).toBe(tab);
    fireEvent.contextMenu(tab);
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名…" }));
    const next = screen.getByRole("textbox", { name: "标签页标题" });
    fireEvent.change(next, { target: { value: "  我的标签  " } });
    fireEvent.blur(next);
    expect(await screen.findByRole("tab", { name: "打开我的标签" })).toBe(tab);
    expect(JSON.parse(localStorage.getItem("minicode:right-tab-titles:v1")!)["rename-owner"].newtab).toBe("我的标签");
    fireEvent.keyDown(tab, { key: "F2" });
    fireEvent.change(screen.getByRole("textbox", { name: "标签页标题" }), { target: { value: "未提交" } });
    act(() => useAppStore.setState({ conversationId: "different-owner" }));
    expect(screen.queryByRole("textbox", { name: "标签页标题" })).toBeNull();
    expect(JSON.parse(localStorage.getItem("minicode:right-tab-titles:v1")!)["rename-owner"].newtab).toBe("我的标签");
  });

  it("double-click toggles the workspace tab full/split layout instead of renaming", async () => {
    useAppStore.setState({ conversationId: "layout-owner", rightPanelOpen: true, rightPanelExpanded: false, rightStackTab: "newtab" });
    render(<SidebarRight />);
    const tab = await screen.findByRole("tab", { name: "打开新标签页" });
    fireEvent.doubleClick(tab);
    expect(useAppStore.getState().rightPanelExpanded).toBe(true);
    expect(screen.queryByRole("textbox", { name: "标签页标题" })).toBeNull();
    fireEvent.doubleClick(tab);
    expect(useAppStore.getState().rightPanelExpanded).toBe(false);
    expect(useAppStore.getState().rightPanelOpen).toBe(true);
  });

  it("does not snap scroll back to the active tab on ResizeObserver callbacks when width has not shrunk", async () => {
    useAppStore.setState({ rightStackTab: "browser", rightPanelOpen: true });
    render(<SidebarRight />);
    await screen.findByText("Browser Control panel");
    act(() => useAppStore.getState().setRightStackTab("artifacts"));
    const track = screen.getByRole("tablist", { name: "聊天选项卡" });
    Object.defineProperty(track, "scrollWidth", { configurable: true, value: 680 });
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 260 });
    act(() => notifyTabResize());
    scrollIntoViewMock.mockClear();
    // Firing ResizeObserver at unchanged width must not hijack a user's horizontal scroll position.
    act(() => notifyTabResize());
    expect(scrollIntoViewMock).not.toHaveBeenCalled();
  });

  it("interrupts, waits for backend deletion, clears pending prompts, and supports retry when closing a running or approval-blocked side chat", async () => {
    deleteConversationMock.mockClear();
    sendClientCommandMock.mockClear();

    const sideId = "side-running-close";
    const mainApproval = {
      requestId: "req-main", conversationId: "main-owner", turnId: "main-turn",
      toolName: "run_command", args: { command: "echo main" },
    };
    const sideApproval = {
      requestId: "req-side", conversationId: sideId, turnId: "side-turn",
      toolName: "write_file", args: { path: "after-closed-side.txt" },
    };

    let finishDelete!: (ok: boolean) => void;
    deleteConversationMock
      .mockImplementationOnce(async () => false)
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => { finishDelete = resolve; }));

    useAppStore.setState({
      isConnected: true,
      conversationId: "main-owner",
      workingDirectory: "/workspace/side-close",
      rightPanelOpen: true,
      rightStackTab: "sidechat",
      sideChatOpen: true,
      activeSideChatId: sideId,
      pendingApproval: sideApproval,
      approvalQueue: [mainApproval],
      sideChats: {
        [sideId]: {
          id: sideId,
          ephemeral: true,
          workspaceRoot: "/workspace/side-close",
          parentConversationId: "main-owner",
          isStreaming: true,
          draft: "",
          messages: [
            { id: "u1", role: "user", content: "Write file after pause", timestamp: 1, artifacts: [] },
            { id: "a1", role: "assistant", content: "", timestamp: 2, artifacts: [], isStreaming: true, turnId: "side-turn" },
          ],
          attachments: [],
          contextRefs: [],
          permissionMode: "confirm",
        },
      },
    });

    render(<SidebarRight />);
    expect(await screen.findByRole("tab", { name: "打开侧边聊天" })).toBeTruthy();

    // Collapsing the right sidebar or switching tabs preserves running side chat without interrupt or deletion.
    fireEvent.click(screen.getByRole("button", { name: "关闭右侧栏" }));
    expect(deleteConversationMock).not.toHaveBeenCalled();
    expect(sendClientCommandMock).not.toHaveBeenCalled();
    act(() => useAppStore.getState().toggleSideChat());
    expect(useAppStore.getState().sideChats[sideId]?.isStreaming).toBe(true);

    // 0. Cancelling the destructive close confirmation preserves streaming side chat and pending approval.
    fireEvent.click(screen.getByRole("button", { name: "关闭侧边聊天标签页" }));
    fireEvent.click(await screen.findByRole("button", { name: "取消" }));
    expect(deleteConversationMock).not.toHaveBeenCalled();
    expect(sendClientCommandMock).not.toHaveBeenCalled();
    expect(screen.getByRole("tab", { name: "打开侧边聊天" })).toBeTruthy();

    // 1. Failed deletion keeps the sidechat tab open and retains approval/thread so user can retry.
    fireEvent.click(screen.getByRole("button", { name: "关闭侧边聊天标签页" }));
    fireEvent.click(await screen.findByRole("button", { name: "关闭侧边聊天" }));
    await waitFor(() => expect(deleteConversationMock).toHaveBeenCalledTimes(1));
    expect(sendClientCommandMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: "interrupt", conversation_id: sideId, turn_id: "side-turn", message_id: "a1" }),
      { silent: true },
    );
    expect(screen.getByRole("tab", { name: "打开侧边聊天" })).toBeTruthy();
    expect(useAppStore.getState().sideChatOpen).toBe(true);
    expect(useAppStore.getState().sideChats[sideId]).toBeTruthy();
    expect(useAppStore.getState().pendingApproval?.requestId).toBe("req-side");

    // 2. Retry stays held open until deletion resolves true; then removes tab, thread, and side approval only.
    fireEvent.click(screen.getByRole("button", { name: "关闭侧边聊天标签页" }));
    fireEvent.click(await screen.findByRole("button", { name: "关闭侧边聊天" }));
    await waitFor(() => expect(deleteConversationMock).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("tab", { name: "打开侧边聊天" })).toBeTruthy();

    await act(async () => finishDelete(true));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "打开侧边聊天" })).toBeNull());
    expect(useAppStore.getState().sideChatOpen).toBe(false);
    expect(useAppStore.getState().activeSideChatId).toBeNull();
    expect(useAppStore.getState().sideChats[sideId]).toBeUndefined();
    expect(useAppStore.getState().pendingApproval?.requestId).toBe("req-main");
    expect(useAppStore.getState().approvalQueue).toEqual([]);
  });

  it("closes the last saved tab while retaining its run, history, and composer input for reopening", async () => {
    deleteConversationMock.mockClear();
    const parent = "side-saved-parent";
    const id = "side-saved-child";
    const workspace = "/workspace/saved-side";
    useAppStore.setState({
      isConnected: true, conversationId: parent, workingDirectory: workspace, composerDraftsReady: true,
      rightPanelOpen: true, rightStackTab: "sidechat", sideChatOpen: true, activeSideChatId: id,
      sideChats: { [id]: {
        id, parentConversationId: parent, workspaceRoot: workspace, ephemeral: false, archived: false,
        revision: 4, draft: "Keep this draft", isStreaming: true,
        messages: [chatMessage({ id: "saved-side-history", role: "user", content: "Saved history" })],
      } },
    });
    render(<SidebarRight />);
    expect(await screen.findByText("Saved history")).toBeTruthy();
    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "关闭侧边聊天标签页" }));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "打开侧边聊天" })).toBeNull());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(useAppStore.getState().activeSideChatId).toBeNull();
    expect(Object.keys(useAppStore.getState().sideChats)).toEqual([id]);
    expect(useAppStore.getState().sideChats[id]).toMatchObject({ tabClosed: true, draft: "Keep this draft", isStreaming: true });
    expect(deleteConversationMock).not.toHaveBeenCalled();
    expect(sendClientCommandMock).not.toHaveBeenCalled();

    act(() => reopenSideChatThread(id));
    expect(await screen.findByText("Saved history")).toBeTruthy();
    expect(useAppStore.getState().activeSideChatId).toBe(id);
    expect(useAppStore.getState().sideChats[id]).toMatchObject({ tabClosed: false, draft: "Keep this draft" });
    expect(sendClientCommandAwaitResultMock).toHaveBeenCalledTimes(1);
  });

  it("keeps an unsent temporary draft and its attachment when closing fails", async () => {
    deleteConversationMock.mockClear();
    deleteConversationMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const parent = "temp-draft-owner";
    const id = "temp-draft-first";
    const sibling = "temp-draft-second";
    const workspace = "/workspace/temp-draft";
    const attachment = { id: "temp-draft-attachment", name: "report.txt", size: 12, type: "text/plain", status: "ready" as const };
    const owner = { parentConversationId: parent, workspaceRoot: workspace, ephemeral: true, isStreaming: false, messages: [] };
    useAppStore.setState({
      isConnected: true, conversationId: parent, workingDirectory: workspace, composerDraftsReady: true,
      rightPanelOpen: true, rightStackTab: "sidechat", sideChatOpen: true, activeSideChatId: id,
      sideChats: { [id]: { ...owner, id, draft: "Temporary draft", attachments: [attachment] },
        [sibling]: { ...owner, id: sibling, draft: "Another draft" } },
    });
    render(<SidebarRight />);
    await screen.findByRole("tab", { name: "打开侧边聊天 2" });
    const closeFirst = () => fireEvent.click(screen.getByRole("button", { name: "关闭侧边聊天标签页" }));
    const confirm = async () => fireEvent.click(await screen.findByRole("button", { name: "关闭侧边聊天" }));
    closeFirst();
    fireEvent.click(await screen.findByRole("button", { name: "取消" }));
    expect(deleteConversationMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().sideChats[id]).toMatchObject({ draft: "Temporary draft", attachments: [attachment] });
    closeFirst();
    await confirm();
    await waitFor(() => expect(deleteConversationMock).toHaveBeenCalledTimes(1));
    expect(useAppStore.getState().sideChats[id]).toMatchObject({ draft: "Temporary draft", attachments: [attachment] });
    closeFirst();
    await confirm();
    await waitFor(() => expect(useAppStore.getState().sideChats[id]).toBeUndefined());
    expect(useAppStore.getState().sideChats[sibling]?.draft).toBe("Another draft");
  });

  it("retains completed draftless side chats across owner switches and deletes only on explicit close", async () => {
    useAppStore.setState({
      isConnected: true,
      conversationId: "conv-owner-b",
      workingDirectory: "/workspace/side-owner-switch",
      composerDraftsReady: true,
      rightPanelOpen: true,
      rightStackTab: "tasks",
      sideChatOpen: false,
      activeSideChatId: null,
    });

    render(<SidebarRight />);

    act(() => useAppStore.getState().setRightStackTab("sidechat"));
    expect(await screen.findByRole("textbox", { name: "侧边对话消息" })).toBeTruthy();
    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalledTimes(1));
    const sideBId = useAppStore.getState().activeSideChatId!;
    expect(sideBId).toBeTruthy();

    act(() => useAppStore.setState((state) => ({
      sideChats: {
        ...state.sideChats,
        [sideBId]: {
          ...state.sideChats[sideBId],
          ephemeral: true,
          isStreaming: false,
          draft: "",
          messages: [
            chatMessage({ id: "b-u1", role: "user", content: "Explain owner B" }),
            chatMessage({ id: "b-a1", role: "assistant", content: "Done in B", turnId: "b-t1" }),
          ],
        },
      },
    })));
    expect(await screen.findByText("Done in B")).toBeTruthy();

    deleteConversationMock.mockClear();
    sendClientCommandAwaitResultMock.mockClear();

    // Switch B -> A: completed draftless side chat must not be deleted or forgotten.
    act(() => useAppStore.setState({
      conversationId: "conv-owner-a",
      rightStackTab: "tasks",
      sideChatOpen: false,
      activeSideChatId: null,
    }));
    expect(screen.queryByRole("tab", { name: "打开侧边聊天" })).toBeNull();
    expect(deleteConversationMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().sideChats[sideBId]?.messages).toHaveLength(2);

    // Open and explicitly close side chat inside A: only A's child is deleted.
    act(() => useAppStore.getState().setRightStackTab("sidechat"));
    expect(await screen.findByRole("textbox", { name: "侧边对话消息" })).toBeTruthy();
    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalledTimes(1));
    const sideAId = useAppStore.getState().activeSideChatId!;
    expect(sideAId).not.toBe(sideBId);
    act(() => useAppStore.setState(state => ({ sideChats: { ...state.sideChats,
      [sideAId]: { ...state.sideChats[sideAId], ephemeral: true },
    } })));

    fireEvent.click(screen.getByRole("button", { name: "关闭侧边聊天标签页" }));
    await waitFor(() => expect(deleteConversationMock).toHaveBeenCalledWith({
      type: "conversation.delete",
      conversation_id: sideAId,
    }));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "打开侧边聊天" })).toBeNull());
    expect(useAppStore.getState().sideChats[sideBId]?.messages).toHaveLength(2);

    deleteConversationMock.mockClear();
    sendClientCommandAwaitResultMock.mockClear();

    // Switch A -> B: B's side-chat tab, history, and ready composer are still intact even while sideChatOpen is false.
    act(() => useAppStore.setState({
      conversationId: "conv-owner-b",
      rightStackTab: "sidechat",
    }));
    expect(screen.getByRole("tab", { name: "打开侧边聊天" })).toBeTruthy();
    expect(await screen.findByText("Done in B")).toBeTruthy();
    expect((screen.getByRole("button", { name: "添加附件" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText("正在准备对话…")).toBeNull();
    expect(deleteConversationMock).not.toHaveBeenCalled();
    expect(sendClientCommandAwaitResultMock).not.toHaveBeenCalled();

    // Explicit close in B prompts because B has conversation history, then deletes B's side chat cleanly.
    fireEvent.click(screen.getByRole("button", { name: "关闭侧边聊天标签页" }));
    fireEvent.click(await screen.findByRole("button", { name: "关闭侧边聊天" }));
    await waitFor(() => expect(deleteConversationMock).toHaveBeenCalledWith({
      type: "conversation.delete",
      conversation_id: sideBId,
    }));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "打开侧边聊天" })).toBeNull());
    expect(useAppStore.getState().sideChats[sideBId]).toBeUndefined();
  });

  it("preserves role=tab focus on keyboard navigation into SideChat while focusing composer from New Tab", async () => {
    useAppStore.setState({
      isConnected: true,
      conversationId: "conv-tab-focus",
      workingDirectory: "/workspace/side-focus",
      composerDraftsReady: true,
      rightPanelOpen: true,
      rightStackTab: "tasks",
      sideChatOpen: false,
      activeSideChatId: null,
    });

    render(<SidebarRight />);

    act(() => useAppStore.getState().setRightStackTab("diff"));
    act(() => useAppStore.getState().setRightStackTab("sidechat"));
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(await screen.findByRole("textbox", { name: "侧边对话消息" })).toBeTruthy();

    const diffTab = screen.getByRole("tab", { name: "打开变更" });
    const sideChatTab = screen.getByRole("tab", { name: "打开侧边聊天" });
    fireEvent.click(diffTab);

    diffTab.focus();
    fireEvent.keyDown(diffTab, { key: "ArrowRight" });
    await act(async () => {});
    expect(sideChatTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(sideChatTab);

    fireEvent.keyDown(sideChatTab, { key: "Home" });
    await act(async () => {});
    const firstTab = document.querySelector<HTMLButtonElement>('[data-panel-tab-present="true"] button[role="tab"]')!;
    expect(document.activeElement).toBe(firstTab);

    fireEvent.keyDown(firstTab, { key: "End" });
    await act(async () => {});
    expect(document.activeElement).toBe(sideChatTab);

    fireEvent.keyDown(sideChatTab, { key: "ArrowLeft" });
    await act(async () => {});
    expect(document.activeElement).toBe(diffTab);

    fireEvent.keyDown(diffTab, { key: "ArrowRight" });
    await act(async () => {});
    expect(document.activeElement).toBe(sideChatTab);

    // Explicitly opening SideChat from New Tab moves focus into the composer.
    fireEvent.click(screen.getByRole("button", { name: "关闭侧边聊天标签页" }));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "打开侧边聊天" })).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "新标签页" }));
    // A queued adjacent-tab activation from the close must not take the new tab back.
    await act(async () => { await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve())); });
    expect(useAppStore.getState().rightStackTab).toBe("newtab");
    const shortcut = await screen.findByRole("button", { name: /侧边聊天/ });
    const icon = shortcut.querySelector('svg[data-source-icon="plus-chat-bubble-right-light-16"]');
    expect(icon?.getAttribute("viewBox")).toBe("0 0 16 16");
    const paths = icon!.querySelectorAll("path");
    expect(paths).toHaveLength(2);
    expect(paths[0].getAttribute("d")).toMatch(/^M8 5\.3c0\.2875 /);
    expect(paths[1].getAttribute("d")).toMatch(/^M8 1\.8125c3\.575 /);
    fireEvent.click(paths[0]);
    expect(useAppStore.getState().rightStackTab).toBe("sidechat");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "侧边对话消息" })));
  });

  it("keeps dragged panel tab order scoped per conversation owner across switches", async () => {
    useAppStore.setState({
      isConnected: true,
      conversationId: "conv-order-a",
      workingDirectory: "/workspace/tab-order",
      composerDraftsReady: true,
      rightPanelOpen: true,
      rightStackTab: "tasks",
    });

    render(<SidebarRight />);
    act(() => useAppStore.getState().setRightStackTab("diff"));
    act(() => useAppStore.getState().setRightStackTab("files"));

    const tabKeys = () => Array.from(document.querySelectorAll<HTMLElement>('[data-panel-tab-present="true"] [data-workspace-tab-key]'))
      .map((node) => node.dataset.workspaceTabKey);

    const dragToFront = (key: string) => {
      const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        const currentKeys = tabKeys();
        const index = this.dataset?.workspaceTabKey ? currentKeys.indexOf(this.dataset.workspaceTabKey) : 0;
        const left = Math.max(0, index) * 100;
        return { left, right: left + 90, width: 90, top: 0, bottom: 32, height: 32, x: left, y: 0, toJSON() {} } as DOMRect;
      });
      try {
        const frame = document.querySelector<HTMLElement>(`[data-panel-tab-present="true"] [data-workspace-tab-key="${key}"]`)!;
        fireEvent.pointerDown(frame, { pointerId: 1, button: 0, clientX: 220, clientY: 10 });
        fireEvent.pointerMove(frame, { pointerId: 1, clientX: 10, clientY: 10 });
        fireEvent.pointerUp(frame, { pointerId: 1, clientX: 10, clientY: 10 });
      } finally {
        rectSpy.mockRestore();
      }
    };

    expect(tabKeys()).toEqual(["tasks", "diff", "files"]);
    dragToFront("files");
    expect(tabKeys()).toEqual(["files", "tasks", "diff"]);

    act(() => useAppStore.setState({ conversationId: "conv-order-b", rightStackTab: "tasks" }));
    act(() => useAppStore.getState().setRightStackTab("diff"));
    act(() => useAppStore.getState().setRightStackTab("files"));
    expect(tabKeys()).toEqual(["tasks", "diff", "files"]);
    dragToFront("diff");
    expect(tabKeys()).toEqual(["diff", "tasks", "files"]);

    act(() => useAppStore.setState({ conversationId: "conv-order-a", rightStackTab: "tasks" }));
    expect(tabKeys()).toEqual(["files", "tasks", "diff"]);

    act(() => useAppStore.setState({ conversationId: "conv-order-b", rightStackTab: "tasks" }));
    expect(tabKeys()).toEqual(["diff", "tasks", "files"]);
  });

  it("closes or switches away from an invalidated inspector tab when returning to a conversation without debug focus", async () => {
    resetSidebarState();
    vi.stubEnv("DEV", false);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ branch: "main", modified: [], staged: [], untracked: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    try {
      useAppStore.setState({
        isConnected: true,
        conversationId: "conv-ret-a",
        workingDirectory: "/workspace/details-return",
        composerDraftsReady: true,
        pendingConversationSwitchId: null,
        conversations: [
          { id: "conv-ret-a", title: "A", updatedAt: "" },
          { id: "conv-ret-b", title: "B", updatedAt: "" },
          { id: "conv-ret-c", title: "C", updatedAt: "" },
        ],
        rightPanelOpen: true,
        rightStackTab: "inspector",
        draft: "keep note draft A",
        inspectorFocus: { kind: "message", id: "note-a", conversationId: "conv-ret-a" },
        inspectorEntries: [
          { targetKind: "message", targetId: "note-a", payload: { note: "page note A" }, timestamp: 1 },
        ],
      });

      const view = render(<SidebarRight />);
      expect(await screen.findByRole("tab", { name: /详情/ })).toBeTruthy();

      act(() => useAppStore.getState().applyConversationSwitched({ conversationId: "conv-ret-b" }));
      expect(screen.queryByRole("tab", { name: /详情/ })).toBeNull();
      expect(useAppStore.getState().draft).toBe("");

      act(() => useAppStore.getState().applyConversationSwitched({ conversationId: "conv-ret-a" }));
      await waitFor(() => expect(useAppStore.getState().rightPanelOpen).toBe(false));
      expect(useAppStore.getState().draft).toBe("keep note draft A");
      expect(document.getElementById("workbench-right-sidebar")?.getAttribute("data-open")).toBe("false");

      act(() => {
        useAppStore.getState().addInspectorEntries([
          { targetKind: "message", targetId: "note-a", payload: { note: "page note A" }, timestamp: 2 },
        ]);
        useAppStore.getState().setInspectorFocus({ kind: "message", id: "note-a", conversationId: "conv-ret-a" });
        useAppStore.getState().setRightStackTab("inspector");
      });
      expect(await screen.findByRole("tab", { name: /详情/ })).toBeTruthy();
      expect(useAppStore.getState().rightPanelOpen).toBe(true);

      act(() => {
        useAppStore.getState().applyConversationSwitched({ conversationId: "conv-ret-c" });
        useAppStore.getState().setRightStackTab("tasks");
      });
      expect(await screen.findByRole("tab", { name: /上下文/ })).toBeTruthy();
      act(() => {
        useAppStore.getState().addInspectorEntries([
          { targetKind: "message", targetId: "note-c", payload: { note: "page note C" }, timestamp: 3 },
        ]);
        useAppStore.getState().setInspectorFocus({ kind: "message", id: "note-c", conversationId: "conv-ret-c" });
        useAppStore.getState().setRightStackTab("inspector");
      });
      expect(await screen.findByRole("tab", { name: /详情/ })).toBeTruthy();

      act(() => useAppStore.getState().applyConversationSwitched({ conversationId: "conv-ret-b" }));
      act(() => useAppStore.getState().applyConversationSwitched({ conversationId: "conv-ret-c" }));
      await waitFor(() => expect(screen.queryByRole("tab", { name: /详情/ })).toBeNull());
      await waitFor(() => {
        expect(useAppStore.getState().rightPanelOpen).toBe(true);
        expect(useAppStore.getState().rightStackTab).toBe("tasks");
      });
      expect(screen.getByRole("tab", { name: /上下文/ }).getAttribute("aria-selected")).toBe("true");
      view.unmount();
    } finally {
      fetchSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("FE-CODE-PRIMARY-CHAT-RIGHT-PANE: returns from Code mode tool tabs to right primary chat while preserving right sidebar width and tool state", async () => {
    resetSidebarState();
    useAppStore.setState({
      isConnected: true,
      appMode: "code",
      workbenchLayout: "tabs",
      conversationId: "conv-code-sidebar",
      workingDirectory: "/workspace/code-sidebar",
      draft: "Keep coding draft across tool tabs",
      rightPanelOpen: true,
      rightPanelExpanded: false,
      rightStackTab: "diff",
      rightSidebarWidth: 460,
      panelSlots: [
        { id: "main-chat", kind: "chat", label: "Chat", focused: false, size: 1 },
        { id: "main-editor", kind: "editor", label: "app.ts", focused: true, size: 1.4 },
      ],
    });

    const view = render(<SidebarRight />);
    try {
      const returnBtn = screen.getByRole("button", { name: "返回主聊天" });
      expect(returnBtn.textContent).toContain("主聊天");

      act(() => useAppStore.getState().setRightStackTab("terminal"));
      expect(await screen.findByText("Terminal panel")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "返回主聊天" }));
      expect(useAppStore.getState()).toMatchObject({
        rightPanelOpen: false,
        workbenchLayout: "split",
        rightStackTab: "terminal",
        rightSidebarWidth: 460,
        draft: "Keep coding draft across tool tabs",
      });
      expect(useAppStore.getState().panelSlots.find((s) => s.focused)?.kind).toBe("chat");
    } finally {
      view.unmount();
    }
  });

  it("FE-CODE-SIDECHAT-DEFAULT-WIDTH-CLIPS-EDITOR-ACTIONS: inherits Code split chat share on fresh sidechat open and preserves manual sidebar width", async () => {
    const originalInnerHeight = window.innerHeight;
    resetSidebarState();
    const stage = document.createElement("div");
    stage.className = "workbench-stage";
    Object.defineProperty(stage, "clientWidth", { configurable: true, get: () => 1058 });
    document.body.appendChild(stage);
    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1114, writable: true });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 752, writable: true });
      useAppStore.setState({
        isConnected: true,
        appMode: "code",
        workbenchLayout: "split",
        conversationId: "conv-code-sidechat-width",
        workingDirectory: "/workspace/code-sidechat-width",
        draft: "Keep code draft across sidechat",
        leftSidebarWidth: 0,
        rightPanelOpen: true,
        rightPanelExpanded: false,
        rightStackTab: "sidechat",
        sideChatOpen: true,
        rightSidebarWidth: 600,
        rightSidebarWidthRatio: null,
        panelSlots: [
          { id: "main-chat", kind: "chat", label: "Chat", focused: false, size: 0.84 },
          { id: "main-editor", kind: "editor", label: "File", focused: true, size: 1.56 },
        ],
      });

      const view = render(<SidebarRight />, { container: stage });
      const aside = stage.querySelector("aside");
      expect(aside?.style.width).toBe("370px");
      expect(screen.getByRole("separator", { name: "调整右侧栏宽度" }).getAttribute("aria-valuenow")).toBe("370");

      fireEvent.click(screen.getByRole("button", { name: "返回主聊天" }));
      expect(useAppStore.getState()).toMatchObject({
        rightPanelOpen: false,
        workbenchLayout: "split",
        draft: "Keep code draft across sidechat",
      });
      expect(useAppStore.getState().panelSlots.find((s) => s.kind === "chat")?.size).toBe(0.84);
      expect(useAppStore.getState().panelSlots.find((s) => s.kind === "editor")?.size).toBe(1.56);

      act(() => useAppStore.setState({ rightPanelOpen: true, rightStackTab: "sidechat", sideChatOpen: true }));
      const handle = screen.getByRole("separator", { name: "调整右侧栏宽度" });
      fireEvent.pointerDown(handle, { pointerId: 12, button: 0, clientX: 900 });
      fireEvent.pointerMove(window, { pointerId: 12, clientX: 850 });
      await waitFor(() => expect(useAppStore.getState().rightSidebarWidth).toBe(420));
      fireEvent.pointerUp(window, { pointerId: 12, clientX: 850 });
      expect(stage.querySelector("aside")?.style.width).toBe("420px");
      expect(useAppStore.getState().rightSidebarWidthRatio).not.toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "返回主聊天" }));
      expect(useAppStore.getState().panelSlots.find((s) => s.kind === "chat")?.size).toBe(0.84);

      act(() => useAppStore.setState({ rightPanelOpen: true, rightStackTab: "sidechat", sideChatOpen: true }));
      expect(stage.querySelector("aside")?.style.width).toBe("420px");
      view.unmount();
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalInnerHeight, writable: true });
      stage.remove();
      useAppStore.setState({ appMode: "cowork", workbenchLayout: "split" });
      resetSidebarState();
    }
  });

  it("FE-NEWTAB-GENERATED-IMAGE-THUMBNAIL-MISSING: resolves generated image artifact thumbnails across live events, reconnects, transient errors, and owner switches", async () => {
    resetSidebarState();
    mockWsSessionId = "session-gen-1";
    useAppStore.setState({
      isConnected: true,
      conversationId: "conv-gen-a",
      conversations: [
        { id: "conv-gen-a", title: "Gen A", updatedAt: "" },
        { id: "conv-gen-b", title: "Gen B", updatedAt: "" },
      ],
      rightPanelOpen: true,
      rightStackTab: "tasks",
      draft: "keep gen draft A",
      messages: [chatMessage({ id: "assistant-gen-1", role: "assistant", content: "done" })],
    });

    // Deliver production-shaped generated image event without pre-supplied URL + ordinary file artifact
    act(() => {
      handleArtifactEvent(
        {
          type: "artifact.preview",
          conversation_id: "conv-gen-a",
          message_id: "assistant-gen-1",
          artifact_id: "art-gen-file-1",
          kind: "file",
          summary: "notes.md",
          media_type: "text/markdown",
          source: "tool",
        } as never,
        "conv-gen-a",
      );
      handleArtifactEvent(
        {
          type: "artifact.preview",
          conversation_id: "conv-gen-a",
          message_id: "assistant-gen-1",
          artifact_id: "art-gen-img-1",
          kind: "image",
          summary: "生成的图像",
          media_type: "image/png",
          source: "image_generation",
        } as never,
        "conv-gen-a",
      );
    });

    const view = render(<SidebarRight />);
    fireEvent.click(screen.getByRole("button", { name: "新标签页" }));

    const createdSection = screen.getByRole("heading", { name: "推荐" }).closest("section")!;
    const genCard = within(createdSection).getByRole("button", { name: /生成的图像/ });
    const fileCard = within(createdSection).getByRole("button", { name: /notes\.md/ });

    const initialImg = genCard.querySelector("img") as HTMLImageElement;
    expect(initialImg).toBeTruthy();
    expect(initialImg.getAttribute("src")).toBe(
      "http://api.test/api/artifacts/raw?artifact_id=art-gen-img-1&session_id=session-gen-1&conversation_id=conv-gen-a",
    );
    Object.defineProperty(initialImg, "naturalWidth", { configurable: true, value: 192 });
    fireEvent.load(initialImg);
    expect(initialImg.naturalWidth).toBe(192);
    expect(fileCard.querySelector("img")).toBeNull();
    expect(fileCard.querySelector("svg")).toBeTruthy();

    // Transient error retries once with preview_retry=1, then falls back cleanly without hiding forever
    fireEvent.error(initialImg);
    expect((genCard.querySelector("img") as HTMLImageElement).getAttribute("src")).toBe(
      "http://api.test/api/artifacts/raw?artifact_id=art-gen-img-1&session_id=session-gen-1&conversation_id=conv-gen-a&preview_retry=1",
    );
    fireEvent.error(genCard.querySelector("img")!);
    expect(genCard.querySelector("img")).toBeNull();
    expect(genCard.querySelector("svg")).toBeTruthy();

    // Offline clears session-scoped raw URL cleanly; reconnect with fresh session recovers thumbnail
    act(() => useAppStore.setState({ isConnected: false }));
    expect(genCard.querySelector("img")).toBeNull();

    mockWsSessionId = "session-gen-2";
    act(() => useAppStore.setState({ isConnected: true }));
    const reconnectedImg = genCard.querySelector("img") as HTMLImageElement;
    expect(reconnectedImg).toBeTruthy();
    expect(reconnectedImg.getAttribute("src")).toBe(
      "http://api.test/api/artifacts/raw?artifact_id=art-gen-img-1&session_id=session-gen-2&conversation_id=conv-gen-a",
    );
    fireEvent.load(reconnectedImg);

    // Owner switch isolation: switching to conv-gen-b never requests or shows conv-gen-a's image, returning restores it
    act(() => useAppStore.getState().applyConversationSwitched({ conversationId: "conv-gen-b" }));
    expect(screen.queryByRole("heading", { name: "推荐" })).toBeNull();

    act(() => useAppStore.getState().applyConversationSwitched({ conversationId: "conv-gen-a" }));
    const restoredSection = screen.getByRole("heading", { name: "推荐" }).closest("section")!;
    const restoredCard = within(restoredSection).getByRole("button", { name: /生成的图像/ });
    expect(restoredCard.querySelector("img")?.getAttribute("src")).toBe(
      "http://api.test/api/artifacts/raw?artifact_id=art-gen-img-1&session_id=session-gen-2&conversation_id=conv-gen-a",
    );

    // Clicking card opens preview surface and replaces newtab
    fireEvent.click(restoredCard);
    expect(useAppStore.getState().previewArtifact).toMatchObject({ artifactId: "art-gen-img-1" });
    expect(screen.queryByRole("heading", { name: "推荐" })).toBeNull();
    view.unmount();
    resetSidebarState();
  });

  it("FE-DETAILS-FOCUSED-ENTRY-EVICTED: keeps focused page note readable across 50+ distinct WS tool_call events, recovers on empty entry, and isolates owner switches", async () => {
    vi.stubEnv("DEV", false);
    resetSidebarState();
    const noopBuffer = { push: vi.fn(), flush: vi.fn(), destroy: vi.fn() } as never;
    const streamHandlers = { textStreamBuffer: noopBuffer, thinkingStreamBuffer: noopBuffer };
    try {
      useAppStore.setState({
        isConnected: true,
        conversationId: "conv-ann-a",
        pendingConversationSwitchId: null,
        pendingConversationCreateId: null,
        conversations: [
          { id: "conv-ann-a", title: "Ann A", updatedAt: "" },
          { id: "conv-ann-b", title: "Ann B", updatedAt: "" },
        ],
        rightPanelOpen: true,
        rightStackTab: "tasks",
        rightStackTabLocked: false,
        draft: "keep annotation draft A",
        inspectorEntries: [],
        inspectorFocus: null,
        browserAnnotations: [{
          id: "ann-1",
          url: "",
          title: "Target Page",
          selector: "#checkout-cta",
          note: "UNIQUE_PAGE_NOTE_BODY_DETAILS",
          createdAt: 1000,
        }],
        messages: [chatMessage({
          id: "assistant-ann-1",
          role: "assistant",
          content: "",
          isStreaming: true,
        })],
      });

      const view = render(<SidebarRight />);
      // Click the real ActivityTab browser annotation button to open Inspector details
      const noteButton = await screen.findByRole("button", { name: /#checkout-cta/ });
      fireEvent.click(noteButton);
      expect(useAppStore.getState().rightStackTab).toBe("inspector");
      expect(await screen.findByRole("tab", { name: "打开详情" })).toBeTruthy();
      expect(await screen.findByText(/UNIQUE_PAGE_NOTE_BODY_DETAILS/)).toBeTruthy();

      // Inject 49 distinct tool_call stream events, then the 50th distinct tool_call (and 60th) via real handleChatStreamEvent
      const dispatchTool = (id: string) => {
        handleChatStreamEvent(
          {
            type: "tool_call",
            conversation_id: "conv-ann-a",
            message_id: "assistant-ann-1",
            id,
            name: "read_file",
            args: { file_path: `${id}.ts` },
            turn_id: "turn-1",
            iteration_id: "iter-1",
          } as never,
          "conv-ann-a",
          streamHandlers,
        );
      };
      act(() => {
        for (let i = 1; i <= 49; i += 1) dispatchTool(`tool-evict-${i}`);
      });
      expect(screen.getByRole("tab", { name: "打开详情" }).getAttribute("aria-selected")).toBe("true");
      expect(screen.getByText(/UNIQUE_PAGE_NOTE_BODY_DETAILS/)).toBeTruthy();

      // Push past the per-conversation retention cap (500) + repeated same-id updates on the tail entry
      const { MAX_INSPECTOR_ENTRIES_PER_OWNER } = await import("../stores/inspector-slice");
      act(() => {
        for (let i = 50; i <= MAX_INSPECTOR_ENTRIES_PER_OWNER + 10; i += 1) dispatchTool(`tool-evict-${i}`);
        for (let j = 1; j <= 50; j += 1) dispatchTool(`tool-evict-${MAX_INSPECTOR_ENTRIES_PER_OWNER + 10}`);
      });
      expect(useAppStore.getState().inspectorEntries).toHaveLength(MAX_INSPECTOR_ENTRIES_PER_OWNER);
      expect(screen.getByRole("tab", { name: "打开详情" }).getAttribute("aria-selected")).toBe("true");
      expect(screen.getByText(/UNIQUE_PAGE_NOTE_BODY_DETAILS/)).toBeTruthy();
      expect(useAppStore.getState().draft).toBe("keep annotation draft A");

      // Owner switch A -> B -> A must never leak A's focused note into B, and must keep tasks tab available
      act(() => useAppStore.getState().applyConversationSwitched({ conversationId: "conv-ann-b" }));
      await waitFor(() => expect(screen.queryByRole("tab", { name: /详情/ })).toBeNull());
      expect(screen.queryByText(/UNIQUE_PAGE_NOTE_BODY_DETAILS/)).toBeNull();

      act(() => useAppStore.getState().applyConversationSwitched({ conversationId: "conv-ann-a" }));
      expect(useAppStore.getState().draft).toBe("keep annotation draft A");

      // Reopen from Context -> Page note, then force-clear entries to verify missing-entry fallback exits empty Details tab
      act(() => {
        useAppStore.setState({
          rightPanelOpen: true,
          rightStackTab: "tasks",
          browserAnnotations: [{
            id: "ann-1",
            url: "",
            title: "Target Page",
            selector: "#checkout-cta",
            note: "UNIQUE_PAGE_NOTE_BODY_DETAILS",
            createdAt: 1000,
          }],
        });
      });
      fireEvent.click(await screen.findByRole("button", { name: /#checkout-cta/ }));
      expect(await screen.findByText(/UNIQUE_PAGE_NOTE_BODY_DETAILS/)).toBeTruthy();

      act(() => useAppStore.setState({ inspectorEntries: [] }));
      await waitFor(() => expect(screen.queryByRole("tab", { name: /详情/ })).toBeNull());
      expect(useAppStore.getState().rightStackTab).toBe("tasks");
      view.unmount();
    } finally {
      vi.unstubAllEnvs();
      resetSidebarState();
    }
  });

  it("FE8-02: manages multiple numbered side-chat tabs without orphaning, reclaims blank shells, and clears unread badges on visit", async () => {
    setSkipSideChatCloseConfirm(false);
    try {
      useAppStore.setState({
        isConnected: true,
        conversationId: "conv-multi-side",
        workingDirectory: "/workspace/multi-side",
        composerDraftsReady: true,
        rightPanelOpen: true,
        rightStackTab: "tasks",
        sideChatOpen: false,
        activeSideChatId: null,
        sideChats: {},
      });

      render(<SidebarRight />);

      let firstId = "";
      act(() => {
        firstId = openNewSideChat({ conversationId: "conv-multi-side", workspaceRoot: "/workspace/multi-side", permissionMode: "confirm" });
      });
      expect(await screen.findByRole("tab", { name: "打开侧边聊天" })).toBeTruthy();
      await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: "conversation.create", conversation_id: firstId }),
        "conversation.create",
      ));

      act(() => useAppStore.setState(state => ({ sideChats: { ...state.sideChats,
        [firstId]: { ...state.sideChats[firstId], ephemeral: true },
      } })));

      // Opening another side chat while the first is completely blank reclaims the blank shell instead of leaking an orphan.
      let secondId = "";
      act(() => {
        secondId = openNewSideChat({ conversationId: "conv-multi-side", workspaceRoot: "/workspace/multi-side", permissionMode: "confirm" });
      });
      await waitFor(() => expect(deleteConversationMock).toHaveBeenCalledWith({
        type: "conversation.delete",
        conversation_id: firstId,
      }));
      await waitFor(() => expect(useAppStore.getState().sideChats[firstId]).toBeUndefined());
      expect(Object.keys(useAppStore.getState().sideChats)).toEqual([secondId]);

      // Give secondId history, then open a third side chat: both stay reachable as numbered tabs.
      act(() => useAppStore.setState((state) => ({
        sideChats: {
          ...state.sideChats,
          [secondId]: {
            ...state.sideChats[secondId],
            messages: [
              chatMessage({ id: "s2-u1", role: "user", content: "Topic A" }),
              chatMessage({ id: "s2-a1", role: "assistant", content: "Answer A" }),
            ],
          },
        },
      })));
      let thirdId = "";
      act(() => {
        thirdId = openNewSideChat({ conversationId: "conv-multi-side", workspaceRoot: "/workspace/multi-side", permissionMode: "confirm" });
      });
      const firstTab = await screen.findByRole("tab", { name: "打开侧边聊天" });
      const secondTab = await screen.findByRole("tab", { name: "打开侧边聊天 2" });
      expect(firstTab.getAttribute("aria-selected")).toBe("false");
      expect(secondTab.getAttribute("aria-selected")).toBe("true");
      expect(useAppStore.getState().activeSideChatId).toBe(thirdId);

      // A completed assistant reply arriving in the inactive first side chat surfaces an unread badge.
      act(() => useAppStore.setState((state) => ({
        sideChats: {
          ...state.sideChats,
          [secondId]: {
            ...state.sideChats[secondId],
            messages: [
              ...state.sideChats[secondId].messages,
              chatMessage({ id: "s2-a2", role: "assistant", content: "Follow-up answer A" }),
            ],
          },
        },
      })));
      expect(within(firstTab).getByLabelText("1 条未读回复")).toBeTruthy();

      // Switching back to the first side chat clears its unread badge and restores its history.
      fireEvent.click(firstTab);
      expect(useAppStore.getState().activeSideChatId).toBe(secondId);
      expect(within(firstTab).queryByLabelText(/未读回复/)).toBeNull();
      expect(await screen.findByText("Follow-up answer A")).toBeTruthy();

      // Closing the second (blank) side chat keeps the first side chat tab and panel open.
      deleteConversationMock.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "关闭侧边聊天 2标签页" }));
      await waitFor(() => expect(screen.queryByRole("tab", { name: "打开侧边聊天 2" })).toBeNull());
      expect(screen.getByRole("tab", { name: "打开侧边聊天" })).toBeTruthy();
      expect(useAppStore.getState().sideChats[secondId]).toBeTruthy();
      expect(useAppStore.getState().sideChatOpen).toBe(true);
    } finally {
      setSkipSideChatCloseConfirm(false);
    }
  });

  it("FE8-02: respects 'Don't ask again' for idle history closes while still guarding streaming runs", async () => {
    setSkipSideChatCloseConfirm(false);
    try {
      useAppStore.setState({
        isConnected: true,
        conversationId: "conv-side-confirm",
        workingDirectory: "/workspace/side-confirm",
        composerDraftsReady: true,
        rightPanelOpen: true,
        rightStackTab: "sidechat",
        sideChatOpen: true,
        activeSideChatId: "side-idle-1",
        sideChats: {
          "side-idle-1": {
            id: "side-idle-1",
            ephemeral: true,
            workspaceRoot: "/workspace/side-confirm",
            parentConversationId: "conv-side-confirm",
            isStreaming: false,
            draft: "",
            messages: [chatMessage({ id: "i1-u", role: "user", content: "History 1" })],
            attachments: [],
            contextRefs: [],
            permissionMode: "confirm",
          },
          "side-idle-2": {
            id: "side-idle-2",
            ephemeral: true,
            workspaceRoot: "/workspace/side-confirm",
            parentConversationId: "conv-side-confirm",
            isStreaming: false,
            draft: "",
            messages: [chatMessage({ id: "i2-u", role: "user", content: "History 2" })],
            attachments: [],
            contextRefs: [],
            permissionMode: "confirm",
          },
          "side-live-3": {
            id: "side-live-3",
            ephemeral: true,
            workspaceRoot: "/workspace/side-confirm",
            parentConversationId: "conv-side-confirm",
            isStreaming: true,
            draft: "",
            messages: [chatMessage({ id: "l3-u", role: "user", content: "Live run" })],
            attachments: [],
            contextRefs: [],
            permissionMode: "confirm",
          },
        },
      });

      render(<SidebarRight />);
      expect(await screen.findByRole("tab", { name: "打开侧边聊天" })).toBeTruthy();

      // Close first idle side chat and check "Don't ask again".
      fireEvent.click(screen.getByRole("button", { name: "关闭侧边聊天标签页" }));
      const dontAsk = await screen.findByRole("checkbox", { name: "不再询问" });
      fireEvent.click(dontAsk);
      fireEvent.click(screen.getByRole("button", { name: "关闭侧边聊天" }));
      await waitFor(() => expect(deleteConversationMock).toHaveBeenCalledWith({
        type: "conversation.delete",
        conversation_id: "side-idle-1",
      }));

      // Next idle side chat closes immediately without showing a confirmation dialog.
      deleteConversationMock.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "关闭侧边聊天标签页" }));
      await waitFor(() => expect(deleteConversationMock).toHaveBeenCalledWith({
        type: "conversation.delete",
        conversation_id: "side-idle-2",
      }));
      expect(screen.queryByRole("dialog")).toBeNull();

      // The remaining streaming side chat STILL requires explicit confirmation despite the preference.
      deleteConversationMock.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "关闭侧边聊天标签页" }));
      expect(await screen.findByRole("dialog", { name: "停止并关闭侧边聊天？" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "取消" }));
      expect(deleteConversationMock).not.toHaveBeenCalled();
      expect(useAppStore.getState().sideChats["side-live-3"]).toBeTruthy();
    } finally {
      setSkipSideChatCloseConfirm(false);
    }
  });

  it("W6FE2-08: isolates plan side panels per conversation and never leaks conversation A's plan to Home or conversation B", async () => {
    const { openPlanSidePanel, resetPlanSidePanels } = await import("../lib/plan-side-panel");
    resetPlanSidePanels();
    try {
      useAppStore.setState({ conversationId: "conv-plan-a", rightPanelOpen: true, rightStackTab: "tasks" });
      act(() => {
        openPlanSidePanel({
          key: "conv-plan-a:turn-1",
          conversationId: "conv-plan-a",
          title: "Plan From A",
          content: "## Secret Plan A",
        });
      });
      render(<SidebarRight />);
      await waitFor(() => expect(screen.getByRole("tab", { name: /Plan From A/ })).toBeTruthy());

      // Switching to Home (conversationId = null) must hide conversation A's plan tab and fall back safely
      act(() => {
        useAppStore.setState({ conversationId: null });
      });
      await waitFor(() => expect(screen.queryByRole("tab", { name: /Plan From A/ })).toBeNull());
      expect(useAppStore.getState().rightStackTab).not.toBe("plan:conv-plan-a:turn-1");

      // Switching to conversation B while forcibly setting rightStackTab to A's plan must NOT leak A's plan
      act(() => {
        useAppStore.setState({ conversationId: "conv-plan-b", rightStackTab: "plan:conv-plan-a:turn-1" });
      });
      await waitFor(() => expect(screen.queryByRole("tab", { name: /Plan From A/ })).toBeNull());
      expect(useAppStore.getState().rightStackTab).not.toBe("plan:conv-plan-a:turn-1");
    } finally {
      resetPlanSidePanels();
    }
  });

  it("B5-W5: defines exact Codex light/dark tokens and preserves titlebar pill geometry over ui-polish", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const postcss = (await import("postcss")).default;

    const tokensCss = fs.readFileSync(path.join(process.cwd(), "src/styles/tokens.css"), "utf8");
    const shellCss = fs.readFileSync(path.join(process.cwd(), "src/shell/shell.css"), "utf8");
    const uiPolishCss = fs.readFileSync(path.join(process.cwd(), "src/styles/ui-polish.css"), "utf8");
    const newTabCss = fs.readFileSync(path.join(process.cwd(), "src/shell/NewTabPage.css"), "utf8");

    const tokensRoot = postcss.parse(tokensCss);
    const readBlockDecls = (selector: string) => {
      const decls = new Map<string, string>();
      tokensRoot.walkRules((rule) => {
        if (rule.selector.trim() === selector) {
          rule.walkDecls((decl) => decls.set(decl.prop, decl.value));
        }
      });
      return decls;
    };
    const darkTokens = readBlockDecls(":root");
    const lightTokens = readBlockDecls('[data-theme="light"]');

    expect(darkTokens.get("--codex-text-foreground-tertiary")).toBe("rgb(from var(--codex-base-ink) r g b / .498)");
    expect(darkTokens.get("--codex-background-secondary-soft-hover")).toBe("rgb(from var(--codex-base-ink) r g b / .078)");
    expect(lightTokens.get("--codex-text-foreground-tertiary")).toBe("rgb(from var(--codex-base-ink) r g b / .495)");
    expect(lightTokens.get("--codex-background-secondary-soft-hover")).toBe("rgb(from var(--codex-base-ink) r g b / .0535)");

    // Ensure token parity between dark :root and [data-theme="light"] for the added Codex tokens
    for (const key of ["--codex-text-foreground-tertiary", "--codex-background-secondary-soft-hover"]) {
      expect(darkTokens.has(key)).toBe(true);
      expect(lightTokens.has(key)).toBe(true);
    }

    // Verify NewTabPage shortcut hover resolves through the Codex token rather than --surface-hover
    const newTabRoot = postcss.parse(newTabCss);
    let hoverBg: string | undefined;
    newTabRoot.walkRules((rule) => {
      if (rule.selector.trim() === ".mc-new-tab-shortcut:hover .mc-new-tab-card") {
        rule.walkDecls("background", (decl) => { hoverBg = decl.value; });
      }
    });
    expect(hoverBg).toBe("var(--codex-background-secondary-soft-hover)");

    // Verify shell.css beats ui-polish.css:162 in the real stylesheet cascade (shell.css then ui-polish.css)
    // for non-code native titlebar header controls without changing code mode.
    const style = document.createElement("style");
    style.textContent = `${tokensCss}\n${shellCss}\n${uiPolishCss}`;
    document.head.appendChild(style);
    try {
      const { container } = render(
        <div id="root">
          <div className="mc-desktop-shell" data-native-titlebar="true">
            <header className="mc-header header-bar">
              <div className="mc-header-start">
                <button type="button" className="mc-icon-button mc-header-icon-button">Sidebar</button>
                <button type="button" className="mc-icon-button mc-titlebar-navigation">Back</button>
              </div>
              <div className="mc-header-center">
                <button type="button" className="mc-header-thread-title">Thread</button>
              </div>
              <div className="mc-header-end">
                <div className="mc-header-chat-actions">
                  <button type="button" className="mc-icon-button">More</button>
                </div>
                <button type="button" className="mc-icon-button mc-header-icon-button mc-popout-pin">Pin</button>
                <button type="button" className="mc-icon-button mc-header-right-toggle">Toggle</button>
              </div>
            </header>
          </div>
          <div className="mc-desktop-shell" data-native-titlebar="true" data-app-mode="code">
            <header className="mc-header header-bar">
              <div className="mc-header-end">
                <button type="button" className="mc-icon-button mc-header-right-toggle">CodeToggle</button>
              </div>
            </header>
          </div>
          <button type="button" className="mc-icon-button mc-outside-control">Outside</button>
        </div>,
      );
      // jsdom does not substitute CSS custom properties inside shorthand properties, so verify both
      // the winning cascaded value AND the resolved --radius-full token definition in tokens.css.
      expect(darkTokens.get("--radius-full")).toBe("9999px");
      expect(getComputedStyle(container.querySelector(".mc-header-thread-title")!).borderRadius).toBe("var(--radius-full)");
      expect(getComputedStyle(container.querySelector(".mc-header-start .mc-header-icon-button")!).borderRadius).toBe("var(--radius-full)");
      expect(getComputedStyle(container.querySelector(".mc-header-start .mc-titlebar-navigation")!).borderRadius).toBe("var(--radius-full)");
      expect(getComputedStyle(container.querySelector(".mc-header-chat-actions .mc-icon-button")!).borderRadius).toBe("var(--radius-full)");
      expect(getComputedStyle(container.querySelector(".mc-popout-pin")!).borderRadius).toBe("var(--radius-full)");
      expect(getComputedStyle(container.querySelector('[data-native-titlebar="true"]:not([data-app-mode="code"]) .mc-header-right-toggle')!).borderRadius).toBe("var(--radius-full)");
      expect(getComputedStyle(container.querySelector('[data-app-mode="code"] .mc-header-right-toggle')!).borderRadius).toBe("var(--radius-sm)");
      expect(getComputedStyle(container.querySelector(".mc-outside-control")!).borderRadius).toBe("var(--radius-sm)");
    } finally {
      style.remove();
    }
  });

  it("B8-W5: aligns dark-mode Codex border tokens, composer/menu charcoal surfaces, and scoped right-header action radius", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const postcss = (await import("postcss")).default;

    const tokensCss = fs.readFileSync(path.join(process.cwd(), "src/styles/tokens.css"), "utf8");
    const composerCss = fs.readFileSync(path.join(process.cwd(), "src/composer/composer.css"), "utf8");
    const uiPolishCss = fs.readFileSync(path.join(process.cwd(), "src/styles/ui-polish.css"), "utf8");
    const shellCss = fs.readFileSync(path.join(process.cwd(), "src/shell/shell.css"), "utf8");

    const tokensRoot = postcss.parse(tokensCss);
    const readBlockDecls = (selector: string) => {
      const decls = new Map<string, string>();
      tokensRoot.walkRules((rule) => {
        if (rule.selector.trim() === selector) {
          rule.walkDecls((decl) => decls.set(decl.prop, decl.value));
        }
      });
      return decls;
    };
    const rootTokens = readBlockDecls(":root");
    const darkTokens = readBlockDecls('[data-theme="dark"]');
    const lightTokens = readBlockDecls('[data-theme="light"]');

    // webview.asar v26.1218.51550: 953835.37b8cf3858.js tmDd dark default contrast=60
    const expectedDarkBorders = {
      "--codex-border-subtle": "rgba(255, 255, 255, 0.042)",
      "--codex-border-default": "rgba(255, 255, 255, 0.084)",
      "--codex-border-strong": "rgba(255, 255, 255, 0.156)",
    };
    for (const [key, value] of Object.entries(expectedDarkBorders)) {
      expect(rootTokens.get(key)).toBe(value);
      expect(darkTokens.get(key)).toBe(value);
      expect(lightTokens.has(key)).toBe(true);
    }
    expect(rootTokens.get("--color-border")).toBe("rgba(255, 255, 255, 0.084)");
    expect(lightTokens.get("--color-border")).toBe("rgba(26, 28, 31, 0.078)");
    expect(rootTokens.get("--menu-backdrop-filter")).toBe("blur(8px)");
    expect(lightTokens.get("--menu-backdrop-filter")).toBe("blur(8px)");

    // Model menu uses a single .5px ring via --codex-model-picker-overlay-shadow (v26.1218.51550 p2IL.M("menu")).
    const composerRoot = postcss.parse(composerCss);
    let modelMenuShadow: string | undefined;
    composerRoot.walkRules((rule) => {
      if (rule.selector.trim() === ".composer-model-controls .mc-dropdown-menu.composer-picker-menu.composer-model-menu") {
        rule.walkDecls("box-shadow", (d) => { modelMenuShadow = d.value; });
      }
    });
    expect(modelMenuShadow).toBe("var(--codex-model-picker-overlay-shadow)");

    // Default :root dark composer must use --codex-background-composer-surface even without data-theme="dark".
    let defaultDarkComposerBg: string | undefined;
    let defaultDarkComposerShadow: string | undefined;
    composerRoot.walkRules((rule) => {
      if (rule.selector.trim() === ':root:not([data-theme="light"]) .composer-container') {
        rule.walkDecls("--composer-layout-surface-background", (d) => { defaultDarkComposerBg = d.value; });
        rule.walkDecls("--composer-layout-surface-shadow", (d) => { defaultDarkComposerShadow = d.value; });
      }
    });
    expect(defaultDarkComposerBg).toBe("var(--codex-background-composer-surface)");
    expect(defaultDarkComposerShadow).toBe("var(--elevation-composer-dark)");

    // No stale blue-gray rgba(32, 34, 38, ...) popup backgrounds in composer.css or ui-polish.css.
    expect(composerCss).not.toContain("32, 34, 38");
    expect(uiPolishCss).not.toContain("32, 34, 38");

    // Verify permission heading hover remains aligned to upstream hover:text-codex-description (454358.218b8434d3.js).
    let permissionHover: string | undefined;
    composerRoot.walkRules((rule) => {
      if (rule.selector.trim() === ".composer-permission-heading button:hover") {
        rule.walkDecls("color", (d) => { permissionHover = d.value; });
      }
    });
    expect(permissionHover).toBe("var(--codex-text-foreground-tertiary, var(--text-secondary))");

    // Verify right-header action button pill radius does not leak !important into code mode.
    const polishRoot = postcss.parse(uiPolishCss);
    let actionRadiusImportant = false;
    polishRoot.walkRules((rule) => {
      if (rule.selector.trim() === ".mc-header-right-tabs .mc-sidebar-right-action") {
        rule.walkDecls("border-radius", (d) => { actionRadiusImportant = Boolean(d.important); });
      }
    });
    expect(actionRadiusImportant).toBe(false);

    const style = document.createElement("style");
    style.textContent = `${tokensCss}\n${shellCss}\n${uiPolishCss}\n${composerCss}`;
    document.head.appendChild(style);
    try {
      const { container } = render(
        <div id="root">
          <div className="mc-desktop-shell" data-native-titlebar="true">
            <div className="mc-header-right-tabs">
              <button type="button" className="mc-icon-button mc-sidebar-right-action">Add</button>
            </div>
          </div>
          <div className="mc-desktop-shell" data-native-titlebar="true" data-app-mode="code">
            <div className="mc-header-right-tabs">
              <button type="button" className="mc-icon-button mc-sidebar-right-action">CodeAdd</button>
            </div>
          </div>
          <div className="context-menu-surface">Menu</div>
          <div className="mc-dropdown-menu composer-picker-menu composer-permission-menu">Perm</div>
        </div>,
      );
      expect(getComputedStyle(container.querySelector('[data-native-titlebar="true"]:not([data-app-mode="code"]) .mc-sidebar-right-action')!).borderRadius).toBe("var(--radius-full)");
      expect(getComputedStyle(container.querySelector('[data-app-mode="code"] .mc-sidebar-right-action')!).borderRadius).toBe("var(--radius-sm)");
      expect(getComputedStyle(container.querySelector(".context-menu-surface")!).background).toContain("var(--menu-background-color)");
      expect(getComputedStyle(container.querySelector(".composer-permission-menu")!).background).toContain("var(--codex-background-control)");
    } finally {
      style.remove();
    }
  });

  it("B9-W5: aligns light-mode tmDd Codex border tokens, preserves 90% menu surface & ChatPane surfaces, and keeps pointer cursor rule intact", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const postcss = (await import("postcss")).default;

    const tokensCss = fs.readFileSync(path.join(process.cwd(), "src/styles/tokens.css"), "utf8");
    const uiPolishCss = fs.readFileSync(path.join(process.cwd(), "src/styles/ui-polish.css"), "utf8");

    const tokensRoot = postcss.parse(tokensCss);
    const readBlockDecls = (selector: string) => {
      const decls = new Map<string, string>();
      tokensRoot.walkRules((rule) => {
        if (rule.selector.trim() === selector) {
          rule.walkDecls((decl) => decls.set(decl.prop, decl.value));
        }
      });
      return decls;
    };
    const rootTokens = readBlockDecls(":root");
    const lightTokens = readBlockDecls('[data-theme="light"]');

    // webview.asar v26.1218.51550: 953835.37b8cf3858.js tmDd light default contrast=45
    expect(lightTokens.get("--codex-border-subtle")).toBe("rgba(26, 28, 31, 0.049)");
    expect(lightTokens.get("--codex-border-default")).toBe("rgba(26, 28, 31, 0.078)");
    expect(lightTokens.get("--codex-border-strong")).toBe("rgba(26, 28, 31, 0.117)");
    // Preserve P1.2/P1.3 base border tokens
    expect(lightTokens.get("--border-subtle")).toBe("rgba(26, 28, 31, 0.078)");
    expect(lightTokens.get("--border-default")).toBe("rgba(26, 28, 31, 0.11)");
    expect(lightTokens.get("--border-strong")).toBe("oklch(0.300 0.006 250 / 0.28)");

    // webview.asar v26.1218.51550: a22ebfba2edf.css@60800 --menu-background-color 90% opacity
    const expectedMenuBg = "color-mix(in oklab, var(--codex-surface-elevated-secondary) 90%, transparent)";
    expect(rootTokens.get("--menu-background-color")).toBe(expectedMenuBg);
    expect(lightTokens.get("--menu-background-color")).toBe(expectedMenuBg);
    expect(rootTokens.get("--surface-base")).toBe("#181818");
    expect(lightTokens.get("--surface-base")).toBe("#ffffff");

    // Verify ui-polish.css:47-49 cursor rule remains untouched
    const polishRoot = postcss.parse(uiPolishCss);
    let cursorRuleValue: string | undefined;
    let chatPaneBg: string | undefined;
    let userBubbleBg: string | undefined;
    polishRoot.walkRules((rule) => {
      const sel = rule.selector.replace(/\s+/g, " ").trim();
      if (sel.startsWith("html[data-pointer-cursors] :is(body, #root)")) {
        rule.walkDecls("cursor", (d) => { cursorRuleValue = d.value; });
      }
      if (sel === ".mc-main-surface, .chat-pane, .message-list-scroll") {
        rule.walkDecls("background", (d) => { chatPaneBg = d.value; });
      }
      if (sel === ".user-cell-bubble") {
        rule.walkDecls("background", (d) => { userBubbleBg = d.value; });
      }
    });
    expect(cursorRuleValue).toBe("var(--cursor-interaction, default)");
    expect(chatPaneBg).toBe("var(--surface-base)");
    expect(userBubbleBg).toBe("var(--message-user-bg)");

    const style = document.createElement("style");
    style.textContent = `${tokensCss}\n${uiPolishCss}`;
    document.head.appendChild(style);
    try {
      const { container } = render(
        <div id="root" data-theme="light">
          <div className="chat-pane">
            <div className="user-cell-bubble">Hi</div>
          </div>
          <div className="context-menu-surface">Context</div>
          <div className="mc-dropdown-menu composer-menu-list">List</div>
        </div>,
      );
      expect(getComputedStyle(container.querySelector(".chat-pane")!).background).toContain("var(--surface-base)");
      expect(getComputedStyle(container.querySelector(".user-cell-bubble")!).background).toContain("var(--message-user-bg)");
      expect(getComputedStyle(container.querySelector(".context-menu-surface")!).background).toContain("var(--menu-background-color)");
      expect(getComputedStyle(container.querySelector(".composer-menu-list")!).background).toContain("var(--menu-background-color)");
      expect(getComputedStyle(container.querySelector(".context-menu-surface")!).backdropFilter).toContain("var(--menu-backdrop-filter");
      expect(getComputedStyle(container.querySelector(".composer-menu-list")!).backdropFilter).toContain("var(--menu-backdrop-filter");
    } finally {
      style.remove();
    }
  });
});

describe("SidebarRight tab persistence", () => {
  beforeEach(() => {
    resetSidebarState();
    useAppStore.setState({ workspaceFileTabs: [] });
    localStorage.removeItem("minicode:right-panel-tabs:v1");
    localStorage.removeItem("minicode:right-pinned-tabs:v1");
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    window.__MINICODE_RUNTIME__ = undefined;
    localStorage.removeItem("minicode:right-panel-tabs:v1");
    localStorage.removeItem("minicode:right-pinned-tabs:v1");
  });

  const stripKeys = () => Array.from(document.querySelectorAll<HTMLElement>(
    '[data-panel-tab-present="true"] [data-workspace-tab-key]',
  )).map(node => node.dataset.workspaceTabKey);

  it("persists open tabs, order and the active tab and restores them after a restart", async () => {
    useAppStore.setState({ conversationId: "persist-owner", rightStackTab: "tasks", rightStackTabLocked: false, rightPanelOpen: true, appMode: "cowork" });
    const view = render(<SidebarRight />);
    expect(stripKeys()).toEqual(["tasks"]);
    act(() => useAppStore.getState().setRightStackTab("diff"));
    act(() => useAppStore.getState().setRightStackTab("files"));
    await waitFor(() => expect(stripKeys()).toEqual(["tasks", "diff", "files"]));
    const strip = screen.getByRole("tablist", { name: "聊天选项卡" });
    const frames = () => Array.from(strip.querySelectorAll<HTMLElement>("[data-workspace-tab-key]"));
    for (const frame of frames()) {
      vi.spyOn(frame, "getBoundingClientRect").mockImplementation(() => {
        const left = frames().indexOf(frame) * 100;
        return new DOMRect(left, 0, 100, 40);
      });
    }
    const filesButton = frames().find(frame => frame.dataset.workspaceTabKey === "files")!.querySelector<HTMLButtonElement>('button[role="tab"]')!;
    fireEvent.pointerDown(filesButton, { pointerId: 31, pointerType: "mouse", button: 0, clientX: 250, clientY: 20 });
    fireEvent.pointerMove(strip, { pointerId: 31, clientX: 10, clientY: 20 });
    fireEvent.pointerUp(strip, { pointerId: 31, clientX: 10, clientY: 20 });
    await waitFor(() => expect(stripKeys()).toEqual(["files", "tasks", "diff"]));
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem("minicode:right-panel-tabs:v1")!)["persist-owner"];
      expect(stored).toMatchObject({ tabs: ["tasks", "diff", "files"], order: ["files", "tasks", "diff"], active: "files" });
    });
    view.unmount();
    useAppStore.setState({ rightStackTab: "tasks", rightStackTabLocked: false, rightPanelOpen: true });
    render(<SidebarRight />);
    await waitFor(() => expect(stripKeys()).toEqual(["files", "tasks", "diff"]));
    await waitFor(() => expect(
      document.querySelector('[data-workspace-tab-key="files"] button[role="tab"]')?.getAttribute("aria-selected"),
    ).toBe("true"));
  });

  it("offers a single pin action for file tabs and restores the pinned file route after a restart", async () => {
    const owner = { scopeId: "conversation:persist-files", conversationId: "persist-files", executionCwd: "C:/persist", browserRoot: "C:/persist" };
    useAppStore.setState({
      conversationId: "persist-files", workingDirectory: "C:/persist", rightStackTab: "tasks",
      rightStackTabLocked: false, rightPanelOpen: true, appMode: "cowork", workspaceFileTabs: [],
    });
    let id = "";
    act(() => { id = useAppStore.getState().openWorkspaceFileTab(owner, "src/app.ts"); });
    const view = render(<SidebarRight />);
    const fileTab = await screen.findByRole("tab", { name: /app\.ts/ });
    fireEvent.contextMenu(fileTab, { clientX: 100, clientY: 50 });
    const menu = await screen.findByRole("menu", { name: "标签页操作" });
    expect(within(menu).getAllByRole("menuitem", { name: "置顶到侧边栏" })).toHaveLength(1);
    expect(within(menu).queryAllByRole("menuitem", { name: "从侧边栏取消置顶" })).toHaveLength(0);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "置顶到侧边栏" }));
    expect(useAppStore.getState().workspaceFileTabs.find(tab => tab.id === id)).toMatchObject({ pinned: true });
    expect(JSON.parse(localStorage.getItem("minicode:right-pinned-tabs:v1")!)["persist-files"]).toEqual([`file:${id}`]);
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem("minicode:right-panel-tabs:v1")!)["persist-files"];
      expect(stored.pins).toEqual([expect.objectContaining({
        key: `file:${id}`, panel: `file:${id}`, fileTabId: id, path: "src/app.ts",
      })]);
    });
    fireEvent.contextMenu(screen.getByRole("tab", { name: /app\.ts/ }), { clientX: 100, clientY: 50 });
    const pinnedMenu = await screen.findByRole("menu", { name: "标签页操作" });
    expect(within(pinnedMenu).getAllByRole("menuitem", { name: "从侧边栏取消置顶" })).toHaveLength(1);
    expect(within(pinnedMenu).queryAllByRole("menuitem", { name: "置顶到侧边栏" })).toHaveLength(0);
    fireEvent.keyDown(within(pinnedMenu).getByRole("menuitem", { name: "从侧边栏取消置顶" }), { key: "Escape" });
    view.unmount();
    // A pinned file tab whose workspace record was persisted closed is reopened
    // from the saved route on the next start.
    useAppStore.setState({
      workspaceFileTabs: useAppStore.getState().workspaceFileTabs.map(tab => tab.id === id ? { ...tab, open: false } : tab),
      rightStackTab: "tasks", rightStackTabLocked: false, rightPanelOpen: true,
    });
    render(<SidebarRight />);
    await waitFor(() => expect(useAppStore.getState().workspaceFileTabs.find(tab => tab.id === id)?.open).toBe(true));
    await waitFor(() => expect(screen.getByRole("tab", { name: /app\.ts/ }).getAttribute("aria-selected")).toBe("true"));
  });

  it("restores a pinned browser tab together with its panel route", async () => {
    localStorage.setItem("minicode:right-panel-tabs:v1", JSON.stringify({
      "persist-browser": {
        tabs: ["tasks"],
        order: ["browser:fixture-browser-2", "browser:fixture-browser-1", "tasks"],
        active: "browser",
        pins: [{ key: "browser:fixture-browser-2", panel: "browser", nativeId: "fixture-browser-2", title: "浏览器 2" }],
      },
    }));
    browserFixtureCount = 2;
    useAppStore.setState({
      conversationId: "persist-browser", rightStackTab: "tasks", rightStackTabLocked: false,
      rightPanelOpen: true, appMode: "cowork",
    });
    render(<SidebarRight />);
    await screen.findByRole("tab", { name: "浏览器 2", exact: true });
    expect(stripKeys()).toEqual(["browser:fixture-browser-2", "browser:fixture-browser-1", "tasks"]);
    await waitFor(() => expect(useAppStore.getState().rightStackTab).toBe("browser"));
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem("minicode:right-panel-tabs:v1")!)["persist-browser"];
      expect(stored.pins).toEqual([expect.objectContaining({
        key: "browser:fixture-browser-2", panel: "browser", nativeId: "fixture-browser-2", title: "浏览器 2",
      })]);
    });
  });

  it("reports an unavailable pinned tab with the Codex toast and unpins it from the action", async () => {
    localStorage.setItem("minicode:right-pinned-tabs:v1", JSON.stringify({ "persist-toast": ["browser:missing-page"] }));
    useAppStore.setState({
      conversationId: "persist-toast", rightStackTab: "tasks", rightStackTabLocked: false,
      rightPanelOpen: true, appMode: "cowork",
    });
    render(<><SidebarRight /><ToastContainer /></>);
    expect(screen.queryByTestId("pinned-tab-unavailable-banner")).toBeNull();
    expect(screen.queryByText("此来源标签页不可用。你可以保留置顶状态，也可以取消置顶。")).toBeNull();
    await screen.findByText("此来源标签页不可用。你可以保留置顶状态，也可以取消置顶。", {}, { timeout: 4000 });
    expect(screen.queryByTestId("pinned-tab-unavailable-banner")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "从侧边栏取消置顶" }));
    await waitFor(() => expect(
      JSON.parse(localStorage.getItem("minicode:right-pinned-tabs:v1")!)["persist-toast"],
    ).toEqual([]));
  });

  it("persists recoverable pin routes with scope, kind, conversation, title and order", async () => {
    useAppStore.setState({
      conversationId: "persist-routes", workingDirectory: "C:/ws", rightStackTab: "tasks",
      rightStackTabLocked: false, rightPanelOpen: true, appMode: "cowork", workspaceFileTabs: [],
    });
    render(<><SidebarRight /><PinnedContentTabs /></>);
    const tasksTab = await screen.findByRole("tab", { name: /上下文/ });
    fireEvent.contextMenu(tasksTab, { clientX: 100, clientY: 50 });
    const menu = await screen.findByRole("menu", { name: "标签页操作" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "置顶到侧边栏" }));
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem("minicode:right-panel-tabs:v1")!)["persist-routes"];
      expect(stored.pins).toEqual([expect.objectContaining({
        key: "tasks", panel: "tasks", scope: "persist-routes", tabKind: "tasks",
        routePath: "tasks", conversationId: "persist-routes", title: "上下文", order: 1,
      })]);
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "上下文" })).toBeTruthy());
  });

  it("reveals a pinned static tab from the sidebar into the right panel", async () => {
    useAppStore.setState({
      conversationId: "persist-reveal", rightStackTab: "tasks", rightStackTabLocked: false,
      rightPanelOpen: true, appMode: "cowork", workspaceFileTabs: [],
    });
    render(<><PinnedContentTabs /><SidebarRight /></>);
    expect(stripKeys()).toEqual(["tasks"]);
    // A pinned route persisted by another window/scope becomes available to the
    // mounted sidebar; revealing it must open and activate the exact source tab.
    localStorage.setItem("minicode:right-panel-tabs:v1", JSON.stringify({
      "persist-reveal": {
        tabs: ["tasks"], order: [], active: "tasks",
        pins: [{
          key: "diff", panel: "diff", title: "变更", routePath: "diff", tabKind: "diff",
          scope: "persist-reveal", conversationId: "persist-reveal", order: 1,
        }],
      },
    }));
    act(() => { notifyPinnedContentTabsChanged(); });
    await screen.findByRole("button", { name: "变更" });
    fireEvent.click(screen.getByRole("button", { name: "变更" }));
    await waitFor(() => expect(stripKeys()).toContain("diff"), { timeout: 3000 });
    await waitFor(() => expect(useAppStore.getState().rightStackTab).toBe("diff"));
    expect(document.querySelector('[data-workspace-tab-key="diff"] button[role="tab"]')?.getAttribute("aria-selected")).toBe("true");
  });

  it("shows the unavailable toast and unpins when a pinned source tab cannot be revealed", async () => {
    browserFixtureCount = 1;
    localStorage.setItem("minicode:right-panel-tabs:v1", JSON.stringify({
      "persist-missing": {
        tabs: ["tasks"], order: [], active: "tasks",
        pins: [{
          key: "browser:missing-page", panel: "browser", nativeId: "missing-page", title: "已丢失页面",
          routePath: "https://example.com/gone", tabKind: "browser", scope: "persist-missing",
          conversationId: "persist-missing", order: 1,
        }],
      },
    }));
    localStorage.setItem("minicode:right-pinned-tabs:v1", JSON.stringify({ "persist-missing": ["browser:missing-page"] }));
    notifyPinnedContentTabsChanged();
    useAppStore.setState({
      conversationId: "persist-missing", rightStackTab: "tasks", rightStackTabLocked: false,
      rightPanelOpen: true, appMode: "cowork", workspaceFileTabs: [],
    });
    render(<><PinnedContentTabs /><SidebarRight /><ToastContainer /></>);
    fireEvent.click(screen.getByRole("button", { name: "已丢失页面" }));
    await screen.findByText("此来源标签页不可用。你可以保留置顶状态，也可以取消置顶。", {}, { timeout: 3000 });
    fireEvent.click(screen.getAllByRole("button", { name: "从侧边栏取消置顶" })[0]);
    await waitFor(() => expect(
      JSON.parse(localStorage.getItem("minicode:right-panel-tabs:v1")!)["persist-missing"].pins,
    ).toEqual([]));
    await waitFor(() => expect(
      JSON.parse(localStorage.getItem("minicode:right-pinned-tabs:v1")!)["persist-missing"],
    ).toEqual([]));
    await waitFor(() => expect(screen.queryByRole("button", { name: "已丢失页面" })).toBeNull());
  });
});
