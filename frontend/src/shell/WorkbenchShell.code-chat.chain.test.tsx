/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VSCodeWorkbenchChrome, VSCodeWorkbenchShellAction } from "../desktop/runtime";

const mocks = vi.hoisted(() => ({
  pickDirectory: vi.fn<() => Promise<string | null>>(),
  source: vi.fn<(props: {
    workspaceRoot: string;
    onChromeChange: (chrome: VSCodeWorkbenchChrome) => void;
    onShellAction: (action: VSCodeWorkbenchShellAction) => void;
  }) => void>(),
}));

vi.mock("../desktop/runtime", async importOriginal => ({
  ...await importOriginal<typeof import("../desktop/runtime")>(),
  pickWorkspaceDirectory: mocks.pickDirectory,
}));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: {}, error: "", update: vi.fn() }) }));
vi.mock("../composer/useComposerPlugins", () => ({ useComposerPlugins: () => ({ plugins: [], loading: false, error: "", refresh: vi.fn() }) }));
vi.mock("../chat/ChatPane", () => ({ ChatPane: () => {
  const draft = useAppStore(state => state.draft);
  return <textarea data-composer-input aria-label="Main conversation draft" value={draft}
    onChange={event => useAppStore.getState().setDraft(event.target.value)} />;
} }));
// This is the WebContentsView boundary. NativeVSCodeWorkbench and its IPC
// owner checks are exercised separately in CodeWorkspaceFrame.native-toggle-widths.
vi.mock("./NativeVSCodeWorkbench", () => ({ NativeVSCodeWorkbench: (props: Parameters<typeof mocks.source>[0]) => {
  mocks.source(props);
  return <main data-source-workbench="vscode" data-root={props.workspaceRoot} />;
} }));

import { useAppStore } from "../stores";
import { closeAutomations } from "../lib/automations-navigation";
import { WorkbenchShell } from "./WorkbenchShell";
import { pickFilesBrowserDirectory, reuseCodeExplorerForFiles, shouldReuseCodeExplorerForFiles } from "./code-files-navigation";

const workspace = (id: "A" | "B", executionCwd = `/workspace/${id}`) => ({
  id, title: `Workspace ${id}`, updatedAt: "", executionCwd,
});

function setLegacyCodeFilesState({
  conversationId = "A",
  executionCwd = `/workspace/${conversationId}`,
  workingDirectory = executionCwd,
  browserRoot = executionCwd,
  rightStackTab = "files",
}: {
  conversationId?: "A" | "B";
  executionCwd?: string;
  workingDirectory?: string;
  browserRoot?: string;
  rightStackTab?: "files" | "newtab";
} = {}) {
  const conversations = [workspace("A"), workspace("B")].map(item => item.id === conversationId
    ? { ...item, executionCwd } : item);
  useAppStore.setState({
    appMode: "code",
    conversationId,
    conversations,
    workingDirectory,
    pendingConversationSwitchId: null,
    draft: `draft-${conversationId}`,
    fileBrowserRoots: { [`conversation:${conversationId}`]: browserRoot },
    panelSlots: [{ id: "main-editor", kind: "editor", size: 1, focused: true }],
    rightPanelOpen: true,
    rightStackTab,
    fileTreeRevealRequests: [],
  });
}

beforeEach(() => {
  mocks.pickDirectory.mockReset().mockResolvedValue("/comparison");
  setLegacyCodeFilesState();
});

describe("retained Code chat through WorkbenchShell", () => {
  beforeEach(() => {
    closeAutomations();
    mocks.source.mockClear();
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("innerWidth", 1200);
    useAppStore.setState({
      projectsOpen: false, skillsMarketplaceOpen: false, settingsOpen: false, modelsOpen: false,
      rightPanelOpen: false, rightPanelExpanded: false, rightSidebarWidth: 430,
      editorTabs: [{ id: "editor-A", path: "shared.ts", content: "dirty", original: "disk", loading: false }],
      activeTabPath: "shared.ts", attachments: [{ id: "keep", name: "keep.txt", type: "text/plain", size: 1, status: "ready" }],
      panelSlots: [{ id: "main-chat", kind: "chat", size: 0.8, focused: false, maximized: true },
        { id: "main-editor", kind: "editor", size: 1.6, focused: true }],
    });
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it.each(["split", "tabs"] as const)("preserves owner, draft, selection and dirty buffer across titlebar handoff in %s", layout => {
    useAppStore.setState({ workbenchLayout: layout });
    const { container } = render(<WorkbenchShell />);
    const source = container.querySelector<HTMLElement>('[data-source-workbench="vscode"]')!;
    const chat = container.querySelector<HTMLElement>("#workbench-main-chat")!;
    const composer = screen.getByRole("textbox", { name: "Main conversation draft" }) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "Unsent main draft A" } });
    composer.setSelectionRange(3, 8);
    const { panelSlots, editorTabs, attachments } = useAppStore.getState();
    // Explicit reveal transfers keyboard shortcuts to the composer. Retain
    // every other slot field, including which panel was maximized.
    const chatFocused = panelSlots.map(slot => ({ ...slot, focused: slot.kind === "chat" }));
    const expectRetained = (visible: boolean, expectedSlots: typeof panelSlots) => {
      expect(chat.hidden).toBe(!visible);
      expect(chat.inert).toBe(!visible);
      expect(source.dataset.root).toBe("/workspace/A");
      expect(container.querySelector('[data-source-workbench="vscode"]')).toBe(source);
      expect(chat.querySelector("[data-composer-input]")).toBe(composer);
      expect(composer.value).toBe("Unsent main draft A");
      expect([composer.selectionStart, composer.selectionEnd]).toEqual([3, 8]);
      expect(useAppStore.getState()).toMatchObject({ conversationId: "A", workingDirectory: "/workspace/A",
        draft: composer.value, panelSlots: expectedSlots, editorTabs, attachments, activeTabPath: "shared.ts", workbenchLayout: layout,
        rightSidebarWidth: 430, rightPanelOpen: false, rightStackTab: "files", fileTreeRevealRequests: [] });
    };
    const toggle = (visible: boolean) => {
      const control = screen.getByRole("button", { name: visible ? "关闭右侧栏" : "打开右侧栏" });
      expect(control.getAttribute("aria-expanded")).toBe(String(visible));
      fireEvent.click(control);
    };
    expectRetained(true, panelSlots);
    toggle(true);
    expectRetained(false, panelSlots);
    toggle(false);
    expectRetained(true, chatFocused);
    expect(document.activeElement).toBe(composer);
    act(() => mocks.source.mock.lastCall![0].onChromeChange({ height: 35, titleBackground: "#fff", panelBackground: "#fff", foreground: "#111", border: "#ddd" }));
    expect(screen.queryByRole("button", { name: "关闭右侧栏" })).toBeNull();
    const toggleSource = () => act(() => mocks.source.mock.lastCall![0].onShellAction({
      kind: "toggle-chat", workspaceRoot: "/workspace/A", serverPid: 42, presentationId: "source-A",
    }));
    toggleSource();
    for (const width of [900, 899, 840, 841, 1200]) {
      vi.stubGlobal("innerWidth", width);
      fireEvent(window, new Event("resize"));
      expectRetained(false, chatFocused);
      expect(screen.queryByRole("button", { name: /切换到编辑器|切换到主聊天|切换为单页显示/ })).toBeNull();
    }
    toggleSource();
    expectRetained(true, chatFocused);
    expect(document.activeElement).toBe(composer);
  });
});

describe("legacy Code Files helper contracts (not the current Code page route)", () => {
  it.each([
    { directory: "/workspace/A", browserRoot: "file:///workspace/A" },
    { directory: "C:/Work/A", browserRoot: "file:///C:/work/A" },
  ])("recognizes filesystem-equivalent browser roots $browserRoot without rewriting the execution owner", ({ directory, browserRoot }) => {
    setLegacyCodeFilesState({ executionCwd: directory, workingDirectory: directory, browserRoot });

    expect(shouldReuseCodeExplorerForFiles(useAppStore.getState())).toBe(true);
    reuseCodeExplorerForFiles();

    expect(useAppStore.getState()).toMatchObject({
      rightPanelOpen: false,
      workingDirectory: directory,
      fileBrowserRoots: { "conversation:A": browserRoot },
      fileTreeRevealRequests: [{ path: directory, kind: "folder", workspaceRoot: directory }],
    });
    expect(useAppStore.getState().conversations.find(item => item.id === "A")).toMatchObject({ executionCwd: directory });
  });

  it.each(["A", "B"] as const)("keeps same-root Explorer reveal ownership in workspace %s", conversationId => {
    const directory = `/workspace/${conversationId}`;
    setLegacyCodeFilesState({ conversationId, executionCwd: directory, workingDirectory: directory, browserRoot: directory });

    expect(shouldReuseCodeExplorerForFiles(useAppStore.getState())).toBe(true);
    reuseCodeExplorerForFiles();

    expect(useAppStore.getState()).toMatchObject({
      conversationId,
      rightPanelOpen: false,
      workingDirectory: directory,
      fileTreeRevealRequests: [{ path: directory, kind: "folder", workspaceRoot: directory }],
    });
    expect(useAppStore.getState().fileBrowserRoots).toEqual({ [`conversation:${conversationId}`]: directory });
  });

  it.each([
    { conversationId: "A" as const, directory: "/workspace/A", browserRoot: "/workspace/a" },
    { conversationId: "B" as const, directory: "/workspace/B", browserRoot: "/workspace/b" },
  ])("does not reuse a case-distinct POSIX root for owner $conversationId", ({ conversationId, directory, browserRoot }) => {
    setLegacyCodeFilesState({ conversationId, executionCwd: directory, workingDirectory: directory, browserRoot });

    expect(shouldReuseCodeExplorerForFiles(useAppStore.getState())).toBe(false);
    reuseCodeExplorerForFiles();

    expect(useAppStore.getState()).toMatchObject({
      rightPanelOpen: true,
      workingDirectory: directory,
      fileBrowserRoots: { [`conversation:${conversationId}`]: browserRoot },
      fileTreeRevealRequests: [],
    });
  });

  it("keeps browserRoot selection separate from the conversation execution owner", async () => {
    setLegacyCodeFilesState({ executionCwd: "/workspace/A", workingDirectory: "/controller/editor", browserRoot: "/workspace/A" });

    await expect(pickFilesBrowserDirectory()).resolves.toBe(true);

    expect(mocks.pickDirectory).toHaveBeenCalledOnce();
    expect(useAppStore.getState()).toMatchObject({
      conversationId: "A",
      workingDirectory: "/controller/editor",
      draft: "draft-A",
      fileBrowserRoots: { "conversation:A": "/comparison" },
    });
    expect(useAppStore.getState().conversations.find(item => item.id === "A")).toMatchObject({ executionCwd: "/workspace/A" });
  });

  it("leaves the new-tab owner and remembered root unchanged when the picker is cancelled", async () => {
    mocks.pickDirectory.mockResolvedValueOnce(null);
    setLegacyCodeFilesState({ executionCwd: "/workspace/A", workingDirectory: "/controller/editor", browserRoot: "/remembered", rightStackTab: "newtab" });
    const before = useAppStore.getState();

    await expect(pickFilesBrowserDirectory()).resolves.toBe(false);

    expect(useAppStore.getState()).toMatchObject({
      conversationId: "A",
      workingDirectory: "/controller/editor",
      draft: "draft-A",
      fileBrowserRoots: { "conversation:A": "/remembered" },
      rightPanelOpen: true,
      rightStackTab: "newtab",
    });
    expect(useAppStore.getState().fileTreeRevealRequests).toEqual(before.fileTreeRevealRequests);
  });

  it("discards a late picker result after the conversation execution owner changes from A to B", async () => {
    let finish!: (path: string | null) => void;
    mocks.pickDirectory.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    setLegacyCodeFilesState({ rightStackTab: "newtab" });
    const pending = pickFilesBrowserDirectory();
    expect(mocks.pickDirectory).toHaveBeenCalledOnce();

    setLegacyCodeFilesState({ conversationId: "B", executionCwd: "/workspace/B", workingDirectory: "/workspace/B", rightStackTab: "newtab" });
    await finish("/old-owner-comparison");

    await expect(pending).resolves.toBe(false);
    expect(useAppStore.getState()).toMatchObject({
      conversationId: "B",
      workingDirectory: "/workspace/B",
      draft: "draft-B",
      fileBrowserRoots: { "conversation:B": "/workspace/B" },
      rightPanelOpen: true,
      rightStackTab: "newtab",
    });
    expect(useAppStore.getState().fileTreeRevealRequests).toEqual([]);
  });
});
