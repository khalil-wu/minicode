/* @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "./index";
import { cachedEditorWorkspaceIndex, flushEditorDrafts } from "./editor-drafts";
import { clearEditorWorkspaceBufferCacheForTests, loadInitialLayout, RIGHT_SIDEBAR_DEFAULT_WIDTH } from "./shared-helpers";

vi.mock("../protocol/ws-outbox", () => ({
  sendClientCommand: vi.fn(),
}));

const storage = new Map<string, string>();

beforeEach(() => {
  window.__MINICODE_RUNTIME__ = { ...window.__MINICODE_RUNTIME__, windowOwnerId: "primary" };
  clearEditorWorkspaceBufferCacheForTests();
  storage.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
  });
  useAppStore.setState({
    workingDirectory: "",
    workspaceGit: null,
    editorTabs: [],
    activeTabPath: null,
    activeEditorPath: null,
    editorOpenRequests: [],
    conversations: [],
    conversationId: null,
    messages: [],
    conversationMessages: {},
    conversationStreaming: {},
    isStreaming: false,
    defaultTerminalLocation: "bottom",
  });
});

describe("editor workspace isolation", () => {
  it("preserves dirty buffers when switching away and back", () => {
    useAppStore.getState().setWorkingDirectory("C:\\projects\\alpha");
    useAppStore.getState().openEditorTab("src/alpha.ts");
    useAppStore.getState().markTabLoaded("src/alpha.ts", "const original = true;", null);
    useAppStore.getState().updateTabContent("src/alpha.ts", "const edited = true;");
    const bufferId = useAppStore.getState().editorTabs[0].id;

    useAppStore.getState().setWorkingDirectory("C:\\projects\\beta");
    useAppStore.getState().setWorkingDirectory("C:\\projects\\alpha");

    expect(useAppStore.getState().editorTabs[0]).toMatchObject({
      id: bufferId,
      path: "src/alpha.ts",
      content: "const edited = true;",
      original: "const original = true;",
      loading: false,
    });
  });

  it("keeps open editor tabs scoped to the active workspace", async () => {
    useAppStore.getState().setWorkingDirectory("C:\\projects\\alpha");
    useAppStore.getState().openEditorTab("src/alpha.ts");
    useAppStore.setState({ activeEditorPath: "src/alpha.ts" });

    expect(useAppStore.getState().editorTabs.map((tab) => tab.path)).toEqual(["src/alpha.ts"]);
    await flushEditorDrafts();
    expect(cachedEditorWorkspaceIndex("c:/projects/alpha")?.paths).toEqual(["src/alpha.ts"]);

    useAppStore.getState().setWorkingDirectory("C:\\projects\\beta");

    expect(useAppStore.getState().editorTabs).toEqual([]);
    expect(useAppStore.getState().activeTabPath).toBeNull();
    expect(useAppStore.getState().activeEditorPath).toBeNull();

    useAppStore.getState().openEditorTab("src/beta.ts");

    expect(useAppStore.getState().editorTabs.map((tab) => tab.path)).toEqual(["src/beta.ts"]);
    await flushEditorDrafts();
    expect(cachedEditorWorkspaceIndex("c:/projects/beta")?.paths).toEqual(["src/beta.ts"]);

    useAppStore.getState().setWorkingDirectory("C:\\projects\\alpha");

    expect(useAppStore.getState().editorTabs.map((tab) => tab.path)).toEqual(["src/alpha.ts"]);
    expect(useAppStore.getState().activeTabPath).toBe("src/alpha.ts");
    expect(useAppStore.getState().activeEditorPath).toBe("src/alpha.ts");
  });

  it("migrates persisted workspace-local absolute tab paths", async () => {
    storage.set(
      "minicode.editor.tabs:C:\\Desktop\\MiniCode",
      JSON.stringify(["C:\\Desktop\\MiniCode\\README.md"]),
    );

    useAppStore.getState().setWorkingDirectory("C:\\Desktop\\MiniCode");

    expect(useAppStore.getState().editorTabs.map((tab) => tab.path)).toEqual(["README.md"]);
    await flushEditorDrafts();
    expect(cachedEditorWorkspaceIndex("c:/desktop/minicode")?.paths).toEqual(["README.md"]);
  });

  it("preserves editor state across equivalent Windows workspace spellings", async () => {
    useAppStore.getState().setWorkingDirectory("C:\\Projects\\Demo");
    useAppStore.getState().openEditorTab("src/app.ts");
    useAppStore.setState({ workspaceGit: { branch: "main", isRepo: true } as never });

    useAppStore.getState().setWorkingDirectory("c:/projects/demo/");

    expect(useAppStore.getState().editorTabs.map((tab) => tab.path)).toEqual(["src/app.ts"]);
    expect(useAppStore.getState().workspaceGit).toMatchObject({ branch: "main", isRepo: true });
    await flushEditorDrafts();
    expect(cachedEditorWorkspaceIndex("c:/projects/demo")?.paths).toEqual(["src/app.ts"]);
  });

  it("resets editor state when POSIX workspace case changes", () => {
    useAppStore.getState().setWorkingDirectory("/tmp/Project");
    useAppStore.getState().openEditorTab("src/app.ts");

    useAppStore.getState().setWorkingDirectory("/tmp/project");

    expect(useAppStore.getState().editorTabs).toEqual([]);
    expect(useAppStore.getState().activeTabPath).toBeNull();
  });

  it("normalizes workspace-local absolute paths when opening files in cowork", () => {
    useAppStore.setState({
      workingDirectory: "C:\\Desktop\\MiniCode",
      panelSlots: [{ id: "main-chat", kind: "chat", label: "Chat", focused: true }],
    });

    useAppStore.getState().openEditorFile("C:\\Desktop\\MiniCode\\src\\app.ts", undefined, { line: 12 });
    const request = useAppStore.getState().editorOpenRequests[0];

    expect(request).toMatchObject({ path: "src/app.ts", line: 12 });
    expect(useAppStore.getState().activeEditorPath).toBe("src/app.ts");

    useAppStore.getState().openEditorTab("C:\\Desktop\\MiniCode\\src\\app.ts");

    expect(useAppStore.getState().editorTabs.map((tab) => tab.path)).toEqual(["src/app.ts"]);
    expect(useAppStore.getState().activeTabPath).toBe("src/app.ts");
  });

  it("does not treat a differently-cased POSIX path as workspace-local", () => {
    useAppStore.setState({
      workingDirectory: "/tmp/Project",
      panelSlots: [{ id: "main-chat", kind: "chat", label: "Chat", focused: true }],
    });

    useAppStore.getState().openEditorFile("/tmp/project/src/app.ts");

    expect(useAppStore.getState().editorOpenRequests[0]?.path).toBe("/tmp/project/src/app.ts");
    expect(useAppStore.getState().activeEditorPath).toBe("/tmp/project/src/app.ts");
  });

  it("switches editor tabs when switching conversations from different workspaces", () => {
    useAppStore.setState({
      conversations: [
        { id: "conv-alpha", title: "Alpha", updatedAt: "2026-05-25T00:00:00.000Z", workspaceRoot: "C:\\projects\\alpha" },
        { id: "conv-beta", title: "Beta", updatedAt: "2026-05-25T00:00:01.000Z", workspaceRoot: "C:\\projects\\beta" },
      ],
      conversationId: "conv-alpha",
      workingDirectory: "C:\\projects\\alpha",
    });

    useAppStore.getState().openEditorTab("src/alpha.ts");
    useAppStore.getState().switchConversation("conv-beta");

    expect(useAppStore.getState().workingDirectory).toBe("C:\\projects\\beta");
    expect(useAppStore.getState().editorTabs).toEqual([]);

    useAppStore.getState().openEditorTab("src/beta.ts");
    useAppStore.getState().switchConversation("conv-alpha");

    expect(useAppStore.getState().workingDirectory).toBe("C:\\projects\\alpha");
    expect(useAppStore.getState().editorTabs.map((tab) => tab.path)).toEqual(["src/alpha.ts"]);
  });

  it("clears the active workspace when switching to a conversation without a workspace", () => {
    useAppStore.setState({
      conversations: [
        { id: "conv-alpha", title: "Alpha", updatedAt: "2026-05-25T00:00:00.000Z", workspaceRoot: "C:\\projects\\alpha" },
        { id: "conv-floating", title: "Floating", updatedAt: "2026-05-25T00:00:01.000Z" },
      ],
      conversationId: "conv-alpha",
      workingDirectory: "C:\\projects\\alpha",
    });
    useAppStore.getState().openEditorTab("src/alpha.ts");

    useAppStore.getState().switchConversation("conv-floating");

    expect(useAppStore.getState().workingDirectory).toBe("");
    expect(useAppStore.getState().workspaceGit).toBeNull();
    expect(useAppStore.getState().editorTabs).toEqual([]);
    expect(useAppStore.getState().activeTabPath).toBeNull();
    expect(useAppStore.getState().activeEditorPath).toBeNull();
  });

  it("keeps editor tabs visible when a file load fails", () => {
    useAppStore.setState({
      workingDirectory: "C:\\projects\\demo",
      editorTabs: [{ id: "editor-fixture-4", path: "missing.txt", content: "", original: "", loading: true, error: null }],
      activeTabPath: "missing.txt",
      activeEditorPath: "missing.txt",
    });

    useAppStore.getState().markTabLoaded("missing.txt", "", "Could not read missing.txt");

    const state = useAppStore.getState();
    expect(state.editorTabs).toHaveLength(1);
    expect(state.editorTabs[0]).toMatchObject({
      path: "missing.txt",
      loading: false,
      error: "Could not read missing.txt",
    });
    expect(state.activeTabPath).toBe("missing.txt");
    expect(state.activeEditorPath).toBe("missing.txt");
  });


  it("clears a stale external-change marker when reopening a media tab", () => {
    useAppStore.setState({
      workingDirectory: "C:\\projects\\demo",
      editorTabs: [{
        id: "editor-fixture-6",
        path: "assets/preview.PNG",
        content: "",
        original: "",
        loading: false,
        error: null,
        externalChanged: true,
      }],
      activeTabPath: null,
    });

    useAppStore.getState().openEditorTab("assets/preview.PNG");

    expect(useAppStore.getState().activeTabPath).toBe("assets/preview.PNG");
    expect(useAppStore.getState().editorTabs[0]?.externalChanged).toBe(false);
  });

  it("does not clear an external-change marker for a text tab when reopening it", () => {
    useAppStore.setState({
      workingDirectory: "C:\\projects\\demo",
      editorTabs: [{
        id: "editor-fixture-7",
        path: "src/app.ts",
        content: "local",
        original: "disk",
        loading: false,
        error: null,
        externalChanged: true,
      }],
      activeTabPath: null,
    });

    useAppStore.getState().openEditorTab("src/app.ts");

    expect(useAppStore.getState().editorTabs[0]?.externalChanged).toBe(true);
  });

  it("FE-CODE-LAST-FILE-EXITS-WORKSPACE: stays in empty Code mode with retained workspace panels when closing last or all tabs", () => {
    useAppStore.setState({
      appMode: "code",
      conversationId: "conv-code-keep",
      draft: "Keep coding draft",
      editorTabs: [
        { id: "editor-fixture-8", path: "README.md", content: "", original: "", loading: false, error: null },
      ],
      activeTabPath: "README.md",
      activeEditorPath: "README.md",
      panelSlots: [
        { id: "main-chat", kind: "chat", label: "Chat", focused: false, size: 0.85 },
        { id: "editor-readme", kind: "editor", label: "README.md", focused: true, size: 1.55 },
      ],
    });

    useAppStore.getState().closeEditorTab("README.md");

    const state = useAppStore.getState();
    expect(state.editorTabs).toEqual([]);
    expect(state.appMode).toBe("code");
    expect(state.activeTabPath).toBeNull();
    expect(state.activeEditorPath).toBeNull();
    expect(state.conversationId).toBe("conv-code-keep");
    expect(state.draft).toBe("Keep coding draft");
    expect(state.panelSlots).toEqual([
      expect.objectContaining({ id: "main-chat", kind: "chat", focused: false, size: 0.85 }),
      expect.objectContaining({ id: "editor-readme", kind: "editor", label: "File", focused: true, size: 1.55 }),
    ]);

    useAppStore.getState().openEditorTab("a.ts");
    useAppStore.getState().openEditorTab("b.ts");
    useAppStore.getState().closeAllEditorTabs();
    const cleared = useAppStore.getState();
    expect(cleared.editorTabs).toEqual([]);
    expect(cleared.appMode).toBe("code");
    expect(cleared.activeTabPath).toBeNull();
    expect(cleared.panelSlots).toEqual([
      expect.objectContaining({ id: "main-chat", kind: "chat", focused: false, size: 0.85 }),
      expect.objectContaining({ id: "editor-readme", kind: "editor", label: "File", focused: true, size: 1.55 }),
    ]);
  });

  it("FE-CODE-ENTER-COLLAPSE-APP-SIDEBAR: collapses app left sidebar on Code entry while keeping expanded width and editor explorer", () => {
    useAppStore.setState({
      appMode: "cowork",
      leftSidebarWidth: 412,
      leftSidebarExpandedWidth: 412,
      codeModeAutoCollapsedLeftSidebar: false,
      editorExplorerOpen: true,
      workbenchLayout: "split",
      draft: "Unsent code entry draft",
      editorTabs: [{ id: "keep-file", path: "src/app.ts", content: "unsaved", original: "disk", loading: false }],
      activeTabPath: "src/app.ts",
    });

    useAppStore.getState().setAppMode("code");
    expect(useAppStore.getState()).toMatchObject({
      appMode: "code",
      leftSidebarWidth: 0,
      leftSidebarExpandedWidth: 412,
      codeModeAutoCollapsedLeftSidebar: true,
      editorExplorerOpen: true,
      draft: "Unsent code entry draft",
    });

    // Returning directly to cowork automatically restores the prior expanded width.
    useAppStore.getState().setAppMode("cowork");
    expect(useAppStore.getState()).toMatchObject({
      appMode: "cowork",
      leftSidebarWidth: 412,
      leftSidebarExpandedWidth: 412,
      codeModeAutoCollapsedLeftSidebar: false,
      editorTabs: [expect.objectContaining({ path: "src/app.ts", content: "unsaved" })],
    });

    // Manual expand in Code mode is preserved across repeat Code selections and cowork return.
    useAppStore.getState().setAppMode("code");
    useAppStore.getState().toggleLeftSidebar();
    expect(useAppStore.getState()).toMatchObject({
      leftSidebarWidth: 412,
      codeModeAutoCollapsedLeftSidebar: false,
    });
    useAppStore.getState().setAppMode("code");
    expect(useAppStore.getState().leftSidebarWidth).toBe(412);
    useAppStore.getState().setLeftSidebarWidth(0);
    useAppStore.getState().setAppMode("cowork");
    expect(useAppStore.getState().leftSidebarWidth).toBe(0);

    // Opening a file from cowork also auto-collapses the app left sidebar.
    useAppStore.setState({ appMode: "cowork", leftSidebarWidth: 380, leftSidebarExpandedWidth: 380 });
    useAppStore.getState().openEditorFile("src/opened.ts");
    expect(useAppStore.getState()).toMatchObject({
      appMode: "code",
      leftSidebarWidth: 0,
      leftSidebarExpandedWidth: 380,
      codeModeAutoCollapsedLeftSidebar: true,
    });
  });

  it("persists clamped right sidebar width for side panel resizing", () => {
    useAppStore.getState().setRightSidebarWidth(999, { mainContentWidth: 1600 });

    expect(useAppStore.getState().rightSidebarWidth).toBe(999);
    expect(storage.get("minicode.layout.right-width")).toBe("999");

    useAppStore.getState().setRightSidebarWidth(1600, { mainContentWidth: 1600 });

    expect(useAppStore.getState().rightSidebarWidth).toBe(1248);
    expect(storage.get("minicode.layout.right-width")).toBe("1248");

    useAppStore.getState().setRightSidebarWidth(100, { mainContentWidth: 1600 });

    expect(useAppStore.getState().rightSidebarWidth).toBe(320);
    expect(storage.get("minicode.layout.right-width")).toBe("320");
  });

  it("persists left sidebar width with collapse, minimum, and max bounds", () => {
    useAppStore.getState().setLeftSidebarWidth(0);

    expect(useAppStore.getState().leftSidebarWidth).toBe(0);
    expect(storage.get("minicode.layout.left-width")).toBe("0");

    useAppStore.getState().setLeftSidebarWidth(50);

    expect(useAppStore.getState().leftSidebarWidth).toBe(240);
    expect(storage.get("minicode.layout.left-width")).toBe("240");

    useAppStore.getState().setLeftSidebarWidth(700);

    expect(useAppStore.getState().leftSidebarWidth).toBe(520);
    expect(storage.get("minicode.layout.left-width")).toBe("520");
  });

  it("restores fractional sidebar widths after restart and collapse", () => {
    expect(loadInitialLayout()).toMatchObject({ leftSidebarWidth: 260, leftSidebarExpandedWidth: 260 });

    useAppStore.getState().setLeftSidebarWidth(333.75);
    expect(storage.get("minicode.layout.left-width")).toBe("333.75");
    expect(loadInitialLayout()).toMatchObject({ leftSidebarWidth: 333.75, leftSidebarExpandedWidth: 333.75 });

    useAppStore.getState().setLeftSidebarWidth(0);
    expect(loadInitialLayout()).toMatchObject({ leftSidebarWidth: 0, leftSidebarExpandedWidth: 333.75 });
  });

  it("keeps left resize previews in memory and commits the expanded width only at the end", () => {
    useAppStore.getState().setLeftSidebarWidth(320);
    useAppStore.getState().setLeftSidebarWidth(400, { persist: false });
    expect(useAppStore.getState()).toMatchObject({ leftSidebarWidth: 400, leftSidebarExpandedWidth: 320 });
    expect(storage.get("minicode.layout.left-width")).toBe("320");
    expect(storage.get("minicode.layout.left-expanded-width")).toBe("320");

    useAppStore.getState().setLeftSidebarWidth(400);
    expect(useAppStore.getState().leftSidebarExpandedWidth).toBe(400);
    expect(storage.get("minicode.layout.left-width")).toBe("400");
    expect(storage.get("minicode.layout.left-expanded-width")).toBe("400");

    useAppStore.getState().setLeftSidebarWidth(0, { persist: false });
    expect(storage.get("minicode.layout.left-width")).toBe("400");
    useAppStore.getState().setLeftSidebarWidth(0);
    expect(storage.get("minicode.layout.left-width")).toBe("0");
    expect(storage.get("minicode.layout.left-expanded-width")).toBe("400");
    expect(useAppStore.getState().leftSidebarExpandedWidth).toBe(400);
  });

  it("persists right sidebar open state when toggled or opened by a tab", () => {
    useAppStore.setState({ rightPanelOpen: false, rightStackTabLocked: false });

    useAppStore.getState().toggleRightPanel();

    expect(useAppStore.getState().rightPanelOpen).toBe(true);
    expect(storage.get("minicode.layout.right-open")).toBe("1");

    useAppStore.getState().toggleRightPanel();

    expect(useAppStore.getState().rightPanelOpen).toBe(false);
    expect(storage.get("minicode.layout.right-open")).toBe("0");

    useAppStore.getState().setRightStackTab("preview");

    expect(useAppStore.getState().rightPanelOpen).toBe(true);
    expect(storage.get("minicode.layout.right-open")).toBe("1");
  });

  it("routes terminal opens to the preferred bottom drawer", () => {
    useAppStore.setState({ rightPanelOpen: false, dockCollapsed: true, activeBottomTab: "git" });

    useAppStore.getState().openTerminal();

    expect(useAppStore.getState()).toMatchObject({
      rightPanelOpen: false,
      activeBottomTab: "terminal",
      dockCollapsed: false,
    });
    expect(storage.get("minicode.layout.dock-tab")).toBe("terminal");
    expect(storage.get("minicode.layout.dock-collapsed")).toBe("0");
  });

  it("routes legacy plan tab requests to the canonical task activity panel", () => {
    useAppStore.setState({ rightPanelOpen: false, rightStackTab: "preview", rightStackTabLocked: false });

    useAppStore.getState().setRightStackTab("plan");

    expect(useAppStore.getState()).toMatchObject({
      rightPanelOpen: true,
      rightStackTab: "tasks",
      rightStackTabLocked: true,
    });
  });

  it("leaves rightSidebarWidthRatio unset on fresh profiles instead of freezing ratio=1 at 1114x752", () => {
    const originalWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
    const originalHeight = Object.getOwnPropertyDescriptor(window, "innerHeight");
    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1114, writable: true });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 752, writable: true });

      expect(loadInitialLayout()).toMatchObject({
        rightSidebarWidth: RIGHT_SIDEBAR_DEFAULT_WIDTH,
        rightSidebarWidthRatio: null,
      });

      storage.set("minicode.layout.right-width", "370");
      expect(loadInitialLayout()).toMatchObject({
        rightSidebarWidth: 370,
        rightSidebarWidthRatio: (370 - 320) / (1114 - 260 - 352 - 320),
      });

      storage.set("minicode.layout.right-width-ratio:v3", "0.25");
      expect(loadInitialLayout()).toMatchObject({
        rightSidebarWidth: 370,
        rightSidebarWidthRatio: 0.25,
      });

      storage.set("minicode.layout.right-width", "0");
      storage.set("minicode.layout.right-width-ratio:v3", "   ");
      expect(loadInitialLayout()).toMatchObject({
        rightSidebarWidth: RIGHT_SIDEBAR_DEFAULT_WIDTH,
        rightSidebarWidthRatio: null,
      });
    } finally {
      if (originalWidth) Object.defineProperty(window, "innerWidth", originalWidth);
      if (originalHeight) Object.defineProperty(window, "innerHeight", originalHeight);
    }
  });
});
