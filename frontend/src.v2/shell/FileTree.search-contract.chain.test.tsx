/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceTreeNode } from "../protocol/workspace";

const mocks = vi.hoisted(() => ({ list: vi.fn(), search: vi.fn(), git: vi.fn(), send: vi.fn() }));
vi.mock("../protocol/workspace", async importOriginal => ({
  ...await importOriginal<typeof import("../protocol/workspace")>(),
  listWorkspaceTree: mocks.list, searchWorkspaceFiles: mocks.search,
}));
vi.mock("../protocol/ws-outbox", async importOriginal => ({
  ...await importOriginal<typeof import("../protocol/ws-outbox")>(), sendClientCommand: mocks.send,
}));
vi.mock("../panels/WorkspaceSearchPanel", () => ({ WorkspaceSearchPanel: () => <div data-testid="content-search-panel" /> }));
import { useAppStore } from "../stores";
import { useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { FileTree } from "./FileTree";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";

const bindings = useAppStore.getState().shortcutBindings;
const requestGitChanges = useAppStore.getState().requestGitChanges;
const platform = Object.getOwnPropertyDescriptor(navigator, "platform");
const root = "/filetree-search-contract";
const node: WorkspaceTreeNode = { name: "filetree-search-contract", path: ".", is_dir: true, children: [
  { name: "A.txt", path: "A.txt", is_dir: false }, { name: "B.txt", path: "B.txt", is_dir: false },
  { name: "folder", path: "folder", is_dir: true, children: [] },
] };
function Host() { useKeyboardShortcuts(); return <FileTree />; }
const row = (file: string) => document.querySelector(`[role="treeitem"][data-tree-path="${file}"]`)!;
beforeEach(() => {
  mocks.list.mockReset().mockImplementation(async (path: string) => path === "folder"
    ? { name: "folder", path: "folder", is_dir: true, children: [] } : node);
  mocks.search.mockReset().mockResolvedValue([
    { name: "A.txt", path: "A.txt", kind: "file" }, { name: "B.txt", path: "B.txt", kind: "file" },
    { name: "folder", path: "folder", kind: "folder" },
  ]);
  mocks.git.mockReset(); mocks.send.mockReset();
  useAppStore.setState({ workingDirectory: root, conversationId: "filetree-main", appMode: "code", draft: "FILETREE_MAIN_DRAFT",
    pendingConversationSwitchId: null, pendingConversationCreateId: null, runtimeCapabilities: null,
    shortcutBindings: bindings, workspaceSearchOpen: false, fileTreeRevealRequests: [], fileTreeVersion: 0,
    editorTabs: [], activeTabPath: null, activeEditorPath: null, editorOpenRequests: [], activeEditorOpenRequestId: null,
    requestGitChanges: mocks.git, fileChanges: [], gitChanges: { workingTree: [], staged: [], untracked: [], loading: false } });
});
afterEach(() => {
  cleanup(); useAppStore.setState({ shortcutBindings: bindings, requestGitChanges, workspaceSearchOpen: false });
  if (platform) Object.defineProperty(navigator, "platform", platform); else Reflect.deleteProperty(navigator, "platform");
  vi.restoreAllMocks();
});

describe("FE-FILE-TREE current content-search shortcut", () => {
  it.each([
    ["MacIntel", ["Mod+Shift+F"], { key: "F", code: "KeyF", metaKey: true, shiftKey: true }],
    ["Win32", ["Mod+Shift+F"], { key: "F", code: "KeyF", ctrlKey: true, shiftKey: true }],
    ["Linux x86_64", ["Mod+Alt+Q"], { key: "q", code: "KeyQ", ctrlKey: true, altKey: true }],
  ])("shows the actual %s binding and routes it through the real shortcut hook", async (value, configured, event) => {
    Object.defineProperty(navigator, "platform", { configurable: true, value });
    useAppStore.setState({ shortcutBindings: { ...bindings, workspaceSearch: configured as string[] } });
    render(<Host />); await waitFor(() => expect(row("A.txt")).toBeTruthy());
    const button = screen.getByRole("button", { name: "搜索项目内容", exact: true });
    expect(button.title).toBe(`搜索项目内容 · ${formatShortcutForDisplay(configured as string[])}`);
    fireEvent.keyDown(document.body, event);
    expect(useAppStore.getState().workspaceSearchOpen).toBe(true);
    expect(screen.getByTestId("content-search-panel")).toBeTruthy();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("FILETREE_MAIN_DRAFT");
  });

  it("updates live for a custom or empty binding and stops executing the old shortcut", async () => {
    Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
    render(<Host />); await waitFor(() => expect(row("A.txt")).toBeTruthy());
    act(() => useAppStore.setState({ shortcutBindings: { ...bindings, workspaceSearch: ["Mod+Alt+Q"] } }));
    expect(screen.getByRole("button", { name: "搜索项目内容", exact: true }).title).toBe(`搜索项目内容 · ${formatShortcutForDisplay("Mod+Alt+Q")}`);
    fireEvent.keyDown(document.body, { key: "F", code: "KeyF", metaKey: true, shiftKey: true });
    expect(useAppStore.getState().workspaceSearchOpen).toBe(false);
    act(() => useAppStore.setState({ shortcutBindings: { ...bindings, workspaceSearch: [] } }));
    const button = screen.getByRole("button", { name: "搜索项目内容", exact: true });
    expect(button.title).toBe("搜索项目内容");
    fireEvent.keyDown(document.body, { key: "q", code: "KeyQ", metaKey: true, altKey: true });
    expect(useAppStore.getState().workspaceSearchOpen).toBe(false);
    fireEvent.click(button);
    expect(useAppStore.getState().workspaceSearchOpen).toBe(true);
  });

  it("keeps the button and keyboard gated by the same global-search capability", async () => {
    useAppStore.setState({ runtimeCapabilities: { feature_flags: { global_search: { enabled: false } } } });
    render(<Host />); await waitFor(() => expect(row("A.txt")).toBeTruthy());
    const button = screen.getByRole("button", { name: "搜索项目内容", exact: true }) as HTMLButtonElement;
    expect(button.disabled).toBe(true); fireEvent.click(button);
    fireEvent.keyDown(document.body, { key: "F", code: "KeyF", ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState().workspaceSearchOpen).toBe(false);
  });
});

describe("FE-FILE-TREE search-result double-click request contract", () => {
  it("delivers preview-false through the real file-open action after the complete click/click/dblclick sequence", async () => {
    render(<FileTree />); await waitFor(() => expect(row("A.txt")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "在树中查找文件" }));
    fireEvent.change(screen.getByRole("textbox", { name: "搜索工作区文件" }), { target: { value: "match" } });
    await waitFor(() => expect(mocks.search).toHaveBeenCalled());
    await waitFor(() => expect(row("A.txt")?.getAttribute("title")).toBe("A.txt"));
    fireEvent.click(row("A.txt"), { detail: 1 }); fireEvent.click(row("A.txt"), { detail: 2 }); fireEvent.doubleClick(row("A.txt"));
    expect(useAppStore.getState().editorOpenRequests.at(-1)).toMatchObject({ path: "A.txt", exact: true, preview: false });
    fireEvent.click(row("B.txt"));
    expect(useAppStore.getState().editorOpenRequests.at(-1)).toMatchObject({ path: "B.txt", exact: true, preview: true });
    expect(useAppStore.getState().draft).toBe("FILETREE_MAIN_DRAFT");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("keeps folder search results on the existing reveal path and never queues a file open", async () => {
    const reveals: string[] = [];
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.fileTreeRevealRequests !== previous.fileTreeRevealRequests) for (const request of state.fileTreeRevealRequests) reveals.push(request.path);
    });
    try {
      render(<FileTree />); await waitFor(() => expect(row("A.txt")).toBeTruthy());
      fireEvent.click(screen.getByRole("button", { name: "在树中查找文件" }));
      fireEvent.change(screen.getByRole("textbox", { name: "搜索工作区文件" }), { target: { value: "match" } });
      await waitFor(() => expect(mocks.search).toHaveBeenCalled());
      await waitFor(() => expect(row("folder")?.getAttribute("title")).toBe("folder"));
      fireEvent.click(row("folder")); fireEvent.click(row("folder")); fireEvent.doubleClick(row("folder"));
      expect(reveals).toContain("folder");
      expect(useAppStore.getState().editorOpenRequests).toEqual([]);
    } finally { unsubscribe(); }
  });
});
