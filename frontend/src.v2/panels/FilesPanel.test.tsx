// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ tree: vi.fn(), search: vi.fn() }));
vi.mock("../protocol/file-workspace", async load => ({ ...await load<typeof import("../protocol/file-workspace")>(),
  readFileWorkspaceTree: mocks.tree, searchFileWorkspace: mocks.search, readFileWorkspaceBranches: vi.fn(async () => ({ is_git_repo: false, branches: [], commits: [] })) }));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: null }) }));
vi.mock("../desktop/runtime", async load => ({ ...await load<typeof import("../desktop/runtime")>(), desktop: () => null }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn() }));
import { useAppStore } from "../stores";
import { FilesPanel } from "./FilesPanel";
import {
  clearFileBrowserTreeViewCache,
  getFileBrowserTreeViewCacheSize,
  getOrCreateFileBrowserTreeViewStore,
  hasPersistedTreePreference,
  MAX_FILE_BROWSER_TREE_VIEWS,
  useFileBrowserShell,
} from "./file-browser-state";
import { readDiffViewPreference, setDiffViewPreference } from "../chat/diff/diff-view-preferences";

const page = (name: string, workspaceRoot = "D:/browse") => ({ workspace_root: workspaceRoot, requested_path: ".", entries: [{ name, path: name, is_dir: false, size_bytes: 1, modified_at: "", has_children: false }] });
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.removeItem("app-shell-file-tree-open");
  clearFileBrowserTreeViewCache();
  useFileBrowserShell.setState({ treeVisible: false, treeWidth: 250, animateTree: false });
  useAppStore.setState({ conversationId: "A", conversations: [{ id: "A", title: "A", updatedAt: "", executionCwd: "C:/task/A", projectlessBrowserRoot: "D:/browse" }],
    workingDirectory: "C:/different-editor", pendingConversationSwitchId: null, isConnected: true, fileTreeVersion: 1,
    fileBrowserRoots: {}, workspaceFileTabs: [], pendingWorkspaceFileTabId: null, panelSlots: [{ id: "chat", kind: "chat", focused: true }],
    quickOpenVisible: false, draft: "keep my draft", attachments: [{ id: "keep", name: "keep.txt", type: "text/plain", size: 1, status: "ready" }] });
  mocks.tree.mockImplementation(async (owner: { browserRoot: string }) => page("note.txt", owner.browserRoot));
  mocks.search.mockResolvedValue({ results: [{ path: "note.txt" }] });
});
afterEach(cleanup);

it("reads the chat-owned Files tab and previews the selected file without opening Quick Open", async () => {
  render(<FilesPanel />);
  fireEvent.click(await screen.findByText("note.txt"));
  const owner = { scopeId: "conversation:A", conversationId: "A", executionCwd: "C:/task/A", browserRoot: "D:/browse" };
  expect(mocks.tree).toHaveBeenCalledWith(owner, ".", expect.any(AbortSignal));
  expect(useAppStore.getState().workspaceFileTabs).toEqual([expect.objectContaining({ owner, path: "note.txt", title: "note.txt", open: true })]);
  expect(useAppStore.getState().rightStackTab).toBe(`file:${useAppStore.getState().workspaceFileTabs[0].id}`);
  expect(useAppStore.getState()).toMatchObject({ quickOpenVisible: false, workingDirectory: "C:/different-editor", draft: "keep my draft", attachments: [{ name: "keep.txt" }] });
  expect(screen.queryByRole("button", { name: "选择文件树根目录" })).toBeNull();
  const emptyPath = screen.getByText("D:", { selector: ".mc-file-browser-empty-path" });
  expect(emptyPath.closest("nav")?.getAttribute("aria-label")).toBe("文件路径");
});

it("preserves a case-distinct POSIX browser root in the real FilesPanel request owner", async () => {
  useAppStore.setState({
    conversationId: "A",
    conversations: [{ id: "A", title: "A", updatedAt: "", executionCwd: "/workspace/A" }],
    workingDirectory: "/workspace/A",
    fileBrowserRoots: { "conversation:A": "/workspace/a" },
  });
  mocks.tree.mockImplementationOnce(async owner => page("case-distinct.ts", owner.browserRoot));

  render(<FilesPanel />);

  expect(await screen.findByText("case-distinct.ts")).toBeTruthy();
  expect(mocks.tree).toHaveBeenCalledWith({
    scopeId: "conversation:A",
    conversationId: "A",
    executionCwd: "/workspace/A",
    browserRoot: "/workspace/a",
  }, ".", expect.any(AbortSignal));
  expect(useAppStore.getState()).toMatchObject({
    conversationId: "A",
    workingDirectory: "/workspace/A",
    fileBrowserRoots: { "conversation:A": "/workspace/a" },
    draft: "keep my draft",
  });
});

it("reuses file watcher revisions and suspends hidden Files tabs", async () => {
  const view = render(<FilesPanel active={false} />);
  expect(mocks.tree).not.toHaveBeenCalled();
  expect(useFileBrowserShell.getState().treeVisible).toBe(false);
  view.rerender(<FilesPanel active />);
  await screen.findByText("note.txt");
  act(() => useAppStore.setState({ fileTreeVersion: 2 }));
  await waitFor(() => expect(mocks.tree).toHaveBeenCalledTimes(2));
  view.rerender(<FilesPanel active={false} />);
  act(() => useAppStore.setState({ fileTreeVersion: 3 }));
  expect(mocks.tree).toHaveBeenCalledTimes(2);
  act(() => useFileBrowserShell.getState().setTreeVisible(false));
  view.rerender(<FilesPanel active />);
  expect(useFileBrowserShell.getState().treeVisible).toBe(false);
  expect(mocks.tree).toHaveBeenCalledTimes(2);
});

it("does not publish a late file tree from the previous conversation", async () => {
  let finish!: (value: ReturnType<typeof page>) => void;
  mocks.tree.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(<FilesPanel />);
  const signal = mocks.tree.mock.calls[0][2] as AbortSignal;
  act(() => useAppStore.setState({ conversationId: "B", conversations: [{ id: "B", title: "B", updatedAt: "", workspaceRoot: "C:/project/B" }] }));
  await screen.findByText("note.txt");
  await act(async () => finish(page("stale-A.txt")));
  expect(signal.aborted).toBe(true);
  expect(screen.queryByText("stale-A.txt")).toBeNull();
  expect(mocks.tree).toHaveBeenLastCalledWith({ scopeId: "conversation:B", conversationId: "B", executionCwd: "C:/project/B", browserRoot: "C:/project/B" }, ".", expect.any(AbortSignal));
});

it("reads Home's selected directory without retaining a previous conversation owner", async () => {
  useAppStore.setState({ conversationId: null, conversations: [] });
  render(<FilesPanel />);
  await screen.findByText("note.txt");
  expect(mocks.tree).toHaveBeenCalledWith({ scopeId: "home:C:/different-editor", conversationId: null,
    executionCwd: "C:/different-editor", browserRoot: "C:/different-editor" }, ".", expect.any(AbortSignal));
  expect(useAppStore.getState()).toMatchObject({ conversationId: null, workingDirectory: "C:/different-editor", draft: "keep my draft" });
});

it("keeps an absent root distinct from a real filesystem root", async () => {
  useAppStore.setState({ conversationId: null, conversations: [], workingDirectory: "" });
  const view = render(<FilesPanel />);
  expect(screen.getByRole("heading", { name: "打开文件" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "选择文件树根目录" })).toBeNull();
  expect(screen.getByText("/", { selector: ".mc-file-browser-empty-path" })).toBeTruthy();
  expect(mocks.tree).not.toHaveBeenCalled();
  act(() => useAppStore.setState({ workingDirectory: "/" }));
  await screen.findByText("note.txt");
  expect(screen.getByText("/", { selector: ".mc-file-browser-empty-path" })).toBeTruthy();
  expect(mocks.tree).toHaveBeenLastCalledWith({ scopeId: "home:/", conversationId: null, executionCwd: "/", browserRoot: "/" }, ".", expect.any(AbortSignal));
  view.unmount();
});

it("cancels a collapsed tree and retains its root, filter and drafts when reopened", async () => {
  render(<FilesPanel />);
  await screen.findByText("note.txt");
  const signal = mocks.tree.mock.calls[0][2] as AbortSignal;
  fireEvent.change(screen.getByRole("textbox", { name: "筛选文件" }), { target: { value: "note" } });
  await waitFor(() => expect(mocks.search).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "隐藏文件" }));
  expect(signal.aborted).toBe(true);
  act(() => useAppStore.setState({ fileTreeVersion: 2 }));
  expect(mocks.tree).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "显示文件" }));
  await waitFor(() => expect(mocks.tree).toHaveBeenCalledTimes(2));
  expect((screen.getByRole("textbox", { name: "筛选文件" }) as HTMLInputElement).value).toBe("note");
  expect(screen.getByText("D:", { selector: ".mc-file-browser-empty-path" })).toBeTruthy();
  expect(useAppStore.getState()).toMatchObject({ workingDirectory: "C:/different-editor", draft: "keep my draft", attachments: [{ name: "keep.txt" }] });
});

it("W7FE3-02: respects persisted collapsed preference without overwriting storage, syncs with diff-view-preferences in-window, and bounds treeViews with LRU", () => {
  // 1. Default activation opens transiently with persist: false when no preference is stored
  expect(hasPersistedTreePreference()).toBe(false);
  const first = render(<FilesPanel />);
  expect(useFileBrowserShell.getState().treeVisible).toBe(true);
  expect(localStorage.getItem("app-shell-file-tree-open")).toBeNull();
  first.unmount();

  // 2. Explicit persisted collapse ("false") is respected and never overwritten by re-entering FilesPanel
  act(() => useFileBrowserShell.getState().setTreeVisible(false));
  expect(localStorage.getItem("app-shell-file-tree-open")).toBe("false");
  expect(readDiffViewPreference("filesVisible")).toBe(false);
  const second = render(<FilesPanel />);
  expect(useFileBrowserShell.getState().treeVisible).toBe(false);
  expect(localStorage.getItem("app-shell-file-tree-open")).toBe("false");
  second.unmount();

  // 3. Same-window changes via diff-view-preferences immediately synchronize useFileBrowserShell
  act(() => setDiffViewPreference("filesVisible", true));
  expect(useFileBrowserShell.getState().treeVisible).toBe(true);
  act(() => setDiffViewPreference("filesVisible", false));
  expect(useFileBrowserShell.getState().treeVisible).toBe(false);

  // 4. Module-level treeViews map is bounded by MAX_FILE_BROWSER_TREE_VIEWS using LRU eviction
  clearFileBrowserTreeViewCache();
  for (let i = 0; i < MAX_FILE_BROWSER_TREE_VIEWS + 8; i += 1) {
    getOrCreateFileBrowserTreeViewStore(
      { scopeId: `conversation:${i}`, conversationId: `c-${i}`, executionCwd: `/ws/${i}`, browserRoot: `/ws/${i}` },
      `/ws/${i}`,
    );
  }
  expect(getFileBrowserTreeViewCacheSize()).toBe(MAX_FILE_BROWSER_TREE_VIEWS);
});
