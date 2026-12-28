/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { clearEditorWorkspaceBufferCacheForTests } from "../stores/shared-helpers";
import { EditorPanel } from "../panels/EditorPanel";
import type { EditorOpenRequest } from "../stores/types";

const io = vi.hoisted(() => ({
  list: vi.fn(),
  search: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  mkdir: vi.fn(),
  git: vi.fn(),
  send: vi.fn(),
  showPrompt: vi.fn(),
  showAlert: vi.fn(),
}));

vi.hoisted(() => {
  document.queryCommandSupported = () => false;
  Object.defineProperty(globalThis, "CSS", {
    configurable: true,
    value: { escape: (value: string) => value.replace(/[^\w-]/g, (c) => `\\${c}`) },
  });
});

vi.mock("../protocol/workspace", async (load) => ({
  ...await load<typeof import("../protocol/workspace")>(),
  listWorkspaceTree: io.list,
  searchWorkspaceFiles: io.search,
  readWorkspaceFile: io.read,
  writeWorkspaceFile: io.write,
  createWorkspaceDirectory: io.mkdir,
}));
vi.mock("../protocol/ws-outbox", async (load) => ({
  ...await load<typeof import("../protocol/ws-outbox")>(),
  sendClientCommand: io.send,
}));
vi.mock("../overlays/DialogService", () => ({
  showPrompt: io.showPrompt,
  showAlert: io.showAlert,
  showConfirm: vi.fn(),
  showChoice: vi.fn(),
}));
vi.mock("../panels/monaco-theme", () => ({
  defineMiniCodeMonacoTheme() {},
  miniCodeMonacoThemeName: () => "vs",
}));
vi.mock("@monaco-editor/react", () => ({
  loader: { config() {} },
  default: ({ value, path }: { value: string; path: string }) => (
    <textarea aria-label="Declared Monaco DOM value surface" data-model-path={path} value={value} readOnly />
  ),
}));

const root = "/create-open-chain";
const owner = "create-owner-a";
const originals = { requestGitChanges: useAppStore.getState().requestGitChanges };
const row = (path: string) => document.querySelector<HTMLElement>(`[role="treeitem"][data-tree-path="${path}"]`)!;

let delivered: EditorOpenRequest[];
let unsubscribe: () => void;

beforeEach(() => {
  clearEditorWorkspaceBufferCacheForTests();
  vi.clearAllMocks();
  localStorage.clear();
  io.list.mockResolvedValue({
    name: "create-open-chain",
    path: ".",
    is_dir: true,
    children: [
      { name: "folder", path: "folder", is_dir: true, children: [] },
      { name: "control.ts", path: "control.ts", is_dir: false },
    ],
  });
  io.search.mockResolvedValue([]);
  io.read.mockImplementation(async (path: string) => ({
    path,
    content: path === "control.ts" ? "export const control = 1;\n" : "",
    session_id: "create-session",
    conversation_id: owner,
  }));
  io.write.mockResolvedValue(undefined);
  io.mkdir.mockResolvedValue(undefined);
  io.showAlert.mockResolvedValue(undefined);

  useAppStore.setState({
    appMode: "code",
    conversationId: owner,
    workingDirectory: root,
    isConnected: false,
    pendingConversationSwitchId: null,
    pendingConversationCreateId: null,
    activeConversationDraftId: null,
    editorOpenRequests: [],
    activeEditorOpenRequestId: null,
    activeEditorPath: null,
    activeTabPath: "kept.txt",
    editorTabs: [
      {
        id: "kept-dirty-tab",
        path: "kept.txt",
        original: "ORIGINAL_DISK",
        content: "UNSAVED_BUFFER",
        loading: false,
        preview: false,
      },
    ],
    editorExplorerOpen: true,
    fileTreeRevealRequests: [],
    fileTreeVersion: 0,
    fileChanges: [],
    workspaceSearchOpen: false,
    requestGitChanges: io.git,
    gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    panelSlots: [{ id: "editor", kind: "editor", label: "Editor", focused: true }],
    sideChats: {},
    turnDiffs: {},
    diffReview: null,
    draft: "KEEP_MAIN_DRAFT",
    messages: [],
    conversationWorkbenchStates: {},
    agentEditReviewKept: {},
  });
  useAppStore.getState().ensureSideChat("kept-side", {
    workspaceRoot: root,
    permissionMode: "confirm",
    parentConversationId: owner,
  });
  useAppStore.getState().setSideChatDraft("kept-side", "KEEP_SIDE_DRAFT");

  delivered = [];
  unsubscribe = useAppStore.subscribe((state, previous) => {
    if (state.editorOpenRequests !== previous.editorOpenRequests) {
      for (const req of state.editorOpenRequests) {
        if (!delivered.includes(req)) delivered.push(req);
      }
    }
  });
});

afterEach(() => {
  unsubscribe();
  cleanup();
  useAppStore.setState(originals);
  vi.restoreAllMocks();
});

async function renderReady() {
  render(<EditorPanel />);
  await waitFor(() => expect(row("control.ts")).toBeTruthy());
}

describe("FE-FILE-TREE-CREATE-NOT-OPENED: creating a text file opens a kept editor tab", () => {
  it("toolbar New File opens the created text file as a non-preview tab and preserves it across subsequent preview clicks", async () => {
    await renderReady();
    io.showPrompt.mockResolvedValueOnce("src/new.ts");

    fireEvent.click(screen.getByRole("button", { name: "更多文件操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "新建文件", exact: true }));

    await waitFor(() => {
      const tab = useAppStore.getState().editorTabs.find((t) => t.path === "src/new.ts");
      expect(tab).toMatchObject({ path: "src/new.ts", content: "", original: "", loading: false, preview: false });
    });
    expect(io.write).toHaveBeenCalledWith("src/new.ts", "", root);
    expect(delivered.at(-1)).toMatchObject({ path: "src/new.ts", exact: true, preview: false });
    expect(useAppStore.getState().activeTabPath).toBe("src/new.ts");
    const surface = (await screen.findByRole(
      "textbox",
      { name: "Declared Monaco DOM value surface" },
      { timeout: 6000 },
    )) as HTMLTextAreaElement;
    expect(surface.value).toBe("");

    // Single-clicking another file opens it in preview without replacing src/new.ts
    fireEvent.click(row("control.ts"));
    await waitFor(() => {
      const previewTab = useAppStore.getState().editorTabs.find((t) => t.path === "control.ts");
      expect(previewTab).toMatchObject({ path: "control.ts", loading: false, preview: true });
    });
    expect(useAppStore.getState().editorTabs.some((t) => t.path === "src/new.ts" && t.preview === false)).toBe(true);
    expect(useAppStore.getState().draft).toBe("KEEP_MAIN_DRAFT");
    expect(useAppStore.getState().sideChats["kept-side"].draft).toBe("KEEP_SIDE_DRAFT");
  });

  it("directory context menu New File opens the created text file as a non-preview tab", async () => {
    await renderReady();
    io.showPrompt.mockResolvedValueOnce("child.ts");

    fireEvent.contextMenu(row("folder"), { clientX: 80, clientY: 80 });
    fireEvent.click(screen.getByRole("menuitem", { name: "新建文件…", exact: true }));

    await waitFor(() => {
      const tab = useAppStore.getState().editorTabs.find((t) => t.path === "folder/child.ts");
      expect(tab).toMatchObject({ path: "folder/child.ts", content: "", original: "", loading: false, preview: false });
    });
    expect(io.write).toHaveBeenCalledWith("folder/child.ts", "", root);
    expect(delivered.at(-1)).toMatchObject({ path: "folder/child.ts", exact: true, preview: false });
    expect(useAppStore.getState().activeTabPath).toBe("folder/child.ts");
  });

  it("creating a folder, cancelling, or failing write does not open an editor tab", async () => {
    await renderReady();

    // New folder
    io.showPrompt.mockResolvedValueOnce("src/sub");
    fireEvent.click(screen.getByRole("button", { name: "更多文件操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "新建文件夹", exact: true }));
    await waitFor(() => expect(io.mkdir).toHaveBeenCalledWith("src/sub", root));
    expect(delivered).toEqual([]);
    expect(useAppStore.getState().activeTabPath).toBe("kept.txt");

    // Cancel
    io.showPrompt.mockResolvedValueOnce(null);
    fireEvent.click(screen.getByRole("button", { name: "更多文件操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "新建文件", exact: true }));
    await waitFor(() => expect(io.showPrompt).toHaveBeenCalledTimes(2));
    expect(io.write).not.toHaveBeenCalled();
    expect(delivered).toEqual([]);

    // Write conflict / permission error
    io.showPrompt.mockResolvedValueOnce("exists.ts");
    io.write.mockRejectedValueOnce(new Error("File already exists."));
    fireEvent.click(screen.getByRole("button", { name: "更多文件操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "新建文件", exact: true }));
    await waitFor(() => expect(io.showAlert).toHaveBeenCalled());
    expect(delivered).toEqual([]);
    expect(useAppStore.getState().activeTabPath).toBe("kept.txt");
  });

  it("late write success after workspace switch does not open tab or disturb new workspace drafts", async () => {
    await renderReady();
    let resolveWrite!: () => void;
    io.write.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveWrite = resolve; }));
    io.showPrompt.mockResolvedValueOnce("stale.ts");

    fireEvent.click(screen.getByRole("button", { name: "更多文件操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "新建文件", exact: true }));
    await waitFor(() => expect(io.write).toHaveBeenCalledWith("stale.ts", "", root));

    // Switch workspace before write resolves
    useAppStore.setState({
      workingDirectory: "/other-workspace",
      conversationId: "other-owner",
      activeTabPath: "other-dirty.txt",
      editorTabs: [
        { id: "other-dirty", path: "other-dirty.txt", original: "B0", content: "B_UNSAVED", loading: false, preview: false },
      ],
      draft: "OTHER_MAIN_DRAFT",
    });
    resolveWrite();
    await new Promise((r) => setTimeout(r, 30));

    expect(delivered).toEqual([]);
    expect(useAppStore.getState().activeTabPath).toBe("other-dirty.txt");
    expect(useAppStore.getState().editorTabs.map((t) => t.path)).toEqual(["other-dirty.txt"]);
    expect(useAppStore.getState().draft).toBe("OTHER_MAIN_DRAFT");
  });
});
