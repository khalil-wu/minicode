/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFocusTrap } from "../hooks/useFocusTrap";
import type { WorkspaceTreeNode } from "../protocol/workspace";

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    value: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
});

const mocks = vi.hoisted(() => ({
  listWorkspaceTree: vi.fn(),
  fetchWorkspaceGitStatus: vi.fn(),
  requestGitChanges: vi.fn(),
  isDesktop: vi.fn(() => false),
  fsListTree: vi.fn(),
  trustWorkspace: vi.fn(),
  searchWorkspaceFiles: vi.fn(),
  writeWorkspaceFile: vi.fn(),
  createWorkspaceDirectory: vi.fn(),
  renameWorkspacePath: vi.fn(),
  showPrompt: vi.fn(),
  showAlert: vi.fn(),
}));

vi.mock("../protocol/workspace", () => ({
  listWorkspaceTree: (...args: unknown[]) => mocks.listWorkspaceTree(...args),
  fetchWorkspaceGitStatus: (...args: unknown[]) => mocks.fetchWorkspaceGitStatus(...args),
  writeWorkspaceFile: mocks.writeWorkspaceFile,
  createWorkspaceDirectory: mocks.createWorkspaceDirectory,
  renameWorkspacePath: (...args: unknown[]) => mocks.renameWorkspacePath(...args),
  searchWorkspaceFiles: mocks.searchWorkspaceFiles,
}));

vi.mock("../overlays/DialogService", () => ({ showPrompt: mocks.showPrompt, showAlert: mocks.showAlert }));

vi.mock("../desktop/runtime", () => ({
  desktop: () => undefined,
  isDesktop: mocks.isDesktop,
  openPath: vi.fn(),
  fsListTree: mocks.fsListTree,
  fsSearchFiles: vi.fn().mockResolvedValue([]),
  trustWorkspace: mocks.trustWorkspace,
}));

vi.mock("../workspace/open-workspace-folder", () => ({
  openWorkspaceFolder: vi.fn(),
}));

import { useAppStore } from "../stores";
import { FileTree } from "./FileTree";
import { CodeActivityBar } from "./CodeActivityBar";
import { useCodeSidebarStore, type CodeSidebarView } from "./code-sidebar-store";
import { readExpandedPaths, writeExpandedPaths } from "./file-tree-helpers";

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
};

const rootNode = (workspace: string): WorkspaceTreeNode => ({
  name: workspace,
  path: ".",
  is_dir: true,
  children: [{ name: "src", path: "src", is_dir: true, children: [] }],
});

const directoryNode = (fileName: string): WorkspaceTreeNode => ({
  name: "src",
  path: "src",
  is_dir: true,
  children: [{ name: fileName, path: `src/${fileName}`, is_dir: false }],
});

const originalRequestGitChanges = useAppStore.getState().requestGitChanges;

describe("Code activity bar view visibility", () => {
  const previousState = useAppStore.getState();
  const previousView = useCodeSidebarStore.getState().activeView;

  beforeEach(() => {
    useAppStore.setState({
      appMode: "code", editorExplorerOpen: true, workspaceSearchOpen: false,
      skillsMarketplaceOpen: false, modelsOpen: false, settingsOpen: false,
    });
    useCodeSidebarStore.setState({ activeView: "files" });
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState({
      appMode: previousState.appMode, editorExplorerOpen: previousState.editorExplorerOpen,
      workspaceSearchOpen: previousState.workspaceSearchOpen,
      skillsMarketplaceOpen: previousState.skillsMarketplaceOpen,
      modelsOpen: previousState.modelsOpen, settingsOpen: previousState.settingsOpen,
    });
    useCodeSidebarStore.setState({ activeView: previousView });
  });

  it.each([
    ["files", "资源管理器视图"], ["search", "全局搜索视图"],
    ["git", "源代码管理视图"], ["debug", "运行与调试视图"],
    ["testing", "测试资源管理器视图"],
  ] as const)("hides and restores the active %s view, then opens a different view", (view: CodeSidebarView, label) => {
    useCodeSidebarStore.setState({ activeView: view });
    useAppStore.setState({ workspaceSearchOpen: view === "search" });
    render(<CodeActivityBar />);
    const button = screen.getByRole("button", { name: label });

    fireEvent.click(button);
    expect(useAppStore.getState().editorExplorerOpen).toBe(false);
    expect(useCodeSidebarStore.getState().activeView).toBe(view);
    expect(useAppStore.getState().workspaceSearchOpen).toBe(view === "search");
    expect(button.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(button);
    expect(useAppStore.getState().editorExplorerOpen).toBe(true);
    expect(useCodeSidebarStore.getState().activeView).toBe(view);
    expect(button.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(button);
    const nextView = view === "files" ? "git" : "files";
    fireEvent.click(screen.getByRole("button", { name: nextView === "git" ? "源代码管理视图" : "资源管理器视图" }));
    expect(useAppStore.getState().editorExplorerOpen).toBe(true);
    expect(useCodeSidebarStore.getState().activeView).toBe(nextView);
    expect(useAppStore.getState().workspaceSearchOpen).toBe(false);
  });

  it("opens Models & Accounts from CodeActivityBar without duplicating pressed views or losing unsaved edits", () => {
    const dirtyTabs = [{ id: "dirty-1", path: "src/app.ts", content: "unsaved editor change", original: "disk", loading: false }];
    useAppStore.setState({
      appMode: "code",
      editorExplorerOpen: true,
      workspaceSearchOpen: false,
      skillsMarketplaceOpen: false,
      modelsOpen: false,
      settingsOpen: false,
      pendingConversationSwitchId: null,
      pageNavigation: { activeRoot: "home", roots: {}, pending: null },
      draft: "unsaved code chat draft",
      editorTabs: dirtyTabs,
    });
    render(<CodeActivityBar />);
    const explorerButton = screen.getByRole("button", { name: "资源管理器视图" });
    const accountsButton = screen.getByTestId("code-activity-accounts");

    expect(explorerButton.getAttribute("aria-pressed")).toBe("true");
    expect(accountsButton.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(accountsButton);
    expect(useAppStore.getState()).toMatchObject({
      appMode: "code",
      modelsOpen: true,
      settingsOpen: false,
      draft: "unsaved code chat draft",
      pageNavigation: { activeRoot: "models", pending: null },
    });
    expect(useAppStore.getState().editorTabs).toEqual(dirtyTabs);
    expect(accountsButton.getAttribute("aria-pressed")).toBe("true");
    expect(explorerButton.getAttribute("aria-pressed")).toBe("false");

    // Switching to Settings via real toggleSettings() keeps sidebar views unpressed
    act(() => useAppStore.getState().toggleSettings());
    expect(useAppStore.getState()).toMatchObject({ appMode: "code", modelsOpen: false, settingsOpen: true });
    expect(screen.getByRole("button", { name: "设置" }).getAttribute("aria-pressed")).toBe("true");
    expect(accountsButton.getAttribute("aria-pressed")).toBe("false");
    expect(explorerButton.getAttribute("aria-pressed")).toBe("false");

    // Returning via toggleSettings() restores active sidebar view and retains edits
    act(() => useAppStore.getState().toggleSettings());
    expect(useAppStore.getState()).toMatchObject({ appMode: "code", modelsOpen: false, settingsOpen: false, draft: "unsaved code chat draft" });
    expect(useAppStore.getState().editorTabs).toEqual(dirtyTabs);
    expect(explorerButton.getAttribute("aria-pressed")).toBe("true");
  });
});

describe("FileTree directory request ownership", () => {
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
    localStorage.clear();
    mocks.listWorkspaceTree.mockReset();
    mocks.fetchWorkspaceGitStatus.mockReset().mockResolvedValue({ is_git_repo: false, branch: "", modified: [], staged: [], untracked: [] });
    mocks.requestGitChanges.mockReset();
    mocks.isDesktop.mockReturnValue(false);
    mocks.fsListTree.mockReset();
    mocks.trustWorkspace.mockReset().mockResolvedValue(undefined);
    mocks.searchWorkspaceFiles.mockReset().mockResolvedValue([]);
    mocks.writeWorkspaceFile.mockReset();
    mocks.createWorkspaceDirectory.mockReset();
    mocks.renameWorkspacePath.mockReset();
    mocks.showPrompt.mockReset();
    mocks.showAlert.mockReset();
    useAppStore.setState({
      workingDirectory: "workspace-a",
      fileTreeVersion: 0,
      fileTreeRevealRequests: [],
      activeEditorPath: null,
      fileChanges: [],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
      requestGitChanges: mocks.requestGitChanges,
    });
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState({
      workingDirectory: "",
      requestGitChanges: originalRequestGitChanges,
    });
  });

  it("shows the Codex consent trust card when the desktop directory read is untrusted", async () => {
    mocks.isDesktop.mockReturnValue(true);
    mocks.fsListTree.mockRejectedValue(new Error("Workspace folder is not trusted"));
    render(<FileTree />);
    const card = await screen.findByTestId("workspace-trust-card");
    expect(card.getAttribute("aria-label")).toBe("信任此文件夹吗？");
    expect(within(card).getByText(/MiniCode 可以读取、编辑和运行此处的文件/)).toBeTruthy();
    expect(within(card).getByRole("button", { name: "信任文件夹" })).toBeTruthy();
    // Trust is never granted merely by reading the directory; it waits for the consent dialog.
    expect(mocks.trustWorkspace).not.toHaveBeenCalled();
  });

  it("keeps exact whitespace file paths in Git badges and retires same-workspace owner replies", async () => {
    const oldStatus = deferred<{ is_git_repo: boolean; branch: string; modified: string[]; staged: string[]; untracked: string[] }>();
    mocks.listWorkspaceTree.mockResolvedValue({ name: "workspace-a", path: ".", is_dir: true, children: [{ name: " spaced.ts ", path: " spaced.ts ", is_dir: false }] });
    mocks.fetchWorkspaceGitStatus.mockReturnValueOnce(oldStatus.promise).mockResolvedValue({ is_git_repo: true, branch: "main", modified: [" spaced.ts "], staged: [], untracked: [] });
    useAppStore.setState({ conversationId: "badge-A", pendingConversationSwitchId: null, pendingConversationCreateId: null });
    render(<FileTree />);
    await waitFor(() => expect(mocks.fetchWorkspaceGitStatus).toHaveBeenCalledTimes(1));
    act(() => useAppStore.setState({ conversationId: "badge-B" }));
    await waitFor(() => expect(mocks.fetchWorkspaceGitStatus).toHaveBeenCalledTimes(2));
    const row = document.querySelector('[data-tree-path=" spaced.ts "]')!;
    await waitFor(() => expect(within(row as HTMLElement).getByText("M")).toBeTruthy());
    await act(async () => oldStatus.resolve({ is_git_repo: true, branch: "old", modified: [], staged: [], untracked: [" spaced.ts "] }));
    expect(within(row as HTMLElement).queryByText("U")).toBeNull();
    expect(within(row as HTMLElement).getByText("M")).toBeTruthy();
  });

  it("keeps one keyboard tab stop and navigates visible siblings and parents", async () => {
    mocks.listWorkspaceTree.mockResolvedValue({ name: "workspace-a", path: ".", is_dir: true, children: [
      { name: "src", path: "src", is_dir: true, children: [{ name: "main.ts", path: "src/main.ts", is_dir: false }] },
      { name: "README.md", path: "README.md", is_dir: false },
    ] });
    render(<FileTree />);
    const folder = await screen.findByRole("treeitem", { name: /src/ });
    const readme = screen.getByRole("treeitem", { name: /README.md/ });
    expect(folder.tabIndex).toBe(0);
    expect(readme.tabIndex).toBe(-1);
    act(() => folder.focus());
    fireEvent.keyDown(folder, { key: "ArrowRight" });
    const file = screen.getByRole("treeitem", { name: /main.ts/ });
    fireEvent.keyDown(folder, { key: "ArrowRight" });
    expect(document.activeElement).toBe(file);
    expect(file.tabIndex).toBe(0);
    expect(folder.tabIndex).toBe(-1);
    fireEvent.keyDown(file, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(folder);
    fireEvent.keyDown(folder, { key: "End" });
    expect(document.activeElement).toBe(readme);
    fireEvent.keyDown(readme, { key: "ArrowUp" });
    expect(document.activeElement).toBe(file);
    expect(screen.getAllByRole("treeitem").filter((row) => row.tabIndex === 0)).toHaveLength(1);
  });

  it("offers workspace removal on the root title without a file deletion action", async () => {
    mocks.listWorkspaceTree.mockResolvedValue(rootNode("workspace-a"));
    render(<FileTree />);
    await waitFor(() => expect(screen.getByTitle("workspace-a")).toBeTruthy());
    fireEvent.contextMenu(screen.getByTitle("workspace-a"));
    expect(screen.getByRole("menuitem", { name: "移除工作区" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "删除" })).toBeNull();
  });

  it("shows search errors and retries the same query", async () => {
    mocks.listWorkspaceTree.mockResolvedValue(rootNode("workspace-a"));
    mocks.searchWorkspaceFiles.mockRejectedValueOnce(new Error("Search permission denied"))
      .mockResolvedValueOnce([{ path: "needle.ts", name: "needle.ts" }]);
    render(<FileTree />);
    fireEvent.click(await screen.findByRole("button", { name: "在树中查找文件" }));
    fireEvent.change(screen.getByRole("textbox", { name: "搜索工作区文件" }), { target: { value: "needle" } });

    expect((await screen.findByRole("alert")).textContent).toContain("Search permission denied");
    expect(screen.queryByText(/没有与/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试搜索" }));

    expect(await screen.findByText("needle.ts")).toBeTruthy();
    expect(mocks.searchWorkspaceFiles).toHaveBeenLastCalledWith("workspace-a", "needle", 60, "all");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["新建文件", mocks.writeWorkspaceFile],
    ["新建文件夹", mocks.createWorkspaceDirectory],
  ] as const)("preserves the backend error in the %s toolbar flow", async (name, mutation) => {
    mocks.listWorkspaceTree.mockResolvedValue(rootNode("workspace-a"));
    mocks.showPrompt.mockResolvedValueOnce("already-exists");
    mutation.mockRejectedValueOnce(new Error("Path already exists: already-exists"));
    render(<FileTree />);
    fireEvent.click(await screen.findByRole("button", { name: "更多文件操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name }));
    await waitFor(() => expect(mocks.showAlert).toHaveBeenCalledWith({ title: "创建失败", message: "Path already exists: already-exists" }));
  });

  it("ignores a failed search from the previous workspace", async () => {
    const oldSearch = deferred<Array<{ path: string; name: string }>>();
    mocks.listWorkspaceTree.mockResolvedValue(rootNode("workspace-a"));
    mocks.searchWorkspaceFiles.mockReturnValueOnce(oldSearch.promise).mockResolvedValue([{ path: "new-file.ts", name: "new-file.ts" }]);
    render(<FileTree />);
    fireEvent.click(await screen.findByRole("button", { name: "在树中查找文件" }));
    fireEvent.change(screen.getByRole("textbox", { name: "搜索工作区文件" }), { target: { value: "file" } });
    await waitFor(() => expect(mocks.searchWorkspaceFiles).toHaveBeenCalledTimes(1));
    act(() => useAppStore.setState({ workingDirectory: "workspace-b" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "搜索工作区文件" }), { target: { value: "file" } });
    await screen.findByText("new-file.ts");

    await act(async () => oldSearch.reject(new Error("Old workspace offline")));

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("new-file.ts")).toBeTruthy();
  });

  it("discards a directory response from the previous workspace epoch", async () => {
    const workspaceADirectory = deferred<WorkspaceTreeNode | null>();
    const workspaceBDirectory = deferred<WorkspaceTreeNode | null>();
    mocks.listWorkspaceTree.mockImplementation((workspace: string, path: string) => {
      if (path === ".") return Promise.resolve(rootNode(workspace));
      if (workspace === "workspace-a") return workspaceADirectory.promise;
      if (workspace === "workspace-b") return workspaceBDirectory.promise;
      throw new Error(`Unexpected workspace request: ${workspace}:${path}`);
    });

    render(<FileTree />);

    const workspaceAFolder = await screen.findByRole("treeitem", { name: "src" });
    fireEvent.click(workspaceAFolder);
    await waitFor(() => expect(mocks.listWorkspaceTree).toHaveBeenCalledWith("workspace-a", "src"));

    act(() => {
      useAppStore.setState({ workingDirectory: "workspace-b" });
    });

    await screen.findByTitle("workspace-b");
    const workspaceBFolder = await screen.findByRole("treeitem", { name: "src", expanded: false });
    fireEvent.click(workspaceBFolder);
    await waitFor(() => expect(mocks.listWorkspaceTree).toHaveBeenCalledWith("workspace-b", "src"));

    await act(async () => {
      workspaceBDirectory.resolve(directoryNode("workspace-b.ts"));
      await workspaceBDirectory.promise;
    });
    expect(await screen.findByText("workspace-b.ts")).toBeTruthy();

    await act(async () => {
      workspaceADirectory.resolve(directoryNode("workspace-a.ts"));
      await workspaceADirectory.promise;
    });

    expect(screen.getByText("workspace-b.ts")).toBeTruthy();
    expect(screen.queryByText("workspace-a.ts")).toBeNull();
  });

  it("shows a refresh failure beside the existing tree and clears it after retry", async () => {
    mocks.listWorkspaceTree.mockResolvedValue(rootNode("workspace-a"));
    render(<FileTree />);
    await screen.findByRole("treeitem", { name: "src" });

    mocks.listWorkspaceTree.mockRejectedValueOnce(new Error("Permission denied"));
    fireEvent.click(screen.getByRole("button", { name: "刷新文件" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Permission denied");
    expect(screen.getByRole("treeitem", { name: "src" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("does not show the previous project's files while the next project fails to load", async () => {
    const workspaceB = deferred<WorkspaceTreeNode>();
    mocks.listWorkspaceTree.mockImplementation((workspace: string) => (
      workspace === "workspace-a" ? Promise.resolve(rootNode(workspace)) : workspaceB.promise
    ));
    render(<FileTree />);
    await screen.findByRole("treeitem", { name: "src" });
    act(() => useAppStore.setState({ workingDirectory: "workspace-b" }));
    expect(screen.queryByRole("treeitem", { name: "src" })).toBeNull();
    await act(async () => { workspaceB.reject(new Error("Permission denied for workspace-b")); });
    expect((await screen.findByRole("alert")).textContent).toContain("workspace-b");
    expect(screen.queryByRole("tree")).toBeNull();
  });

  it("retains nested expansion after a desktop read error so retry can restore the files", async () => {
    const root = "C:/workspace-a";
    mocks.isDesktop.mockReturnValue(true);
    useAppStore.setState({ workingDirectory: root });
    writeExpandedPaths(root, new Set([`${root}/src`, `${root}/src/nested`]));
    let denied = true;
    mocks.fsListTree.mockImplementation(async (path: string) => {
      if (path === root) return [{ name: "src", path: `${root}/src`, isDirectory: true }];
      if (path === `${root}/src`) return [{ name: "nested", path: `${root}/src/nested`, isDirectory: true }];
      if (denied) throw new Error("Access denied");
      return [{ name: "leaf.ts", path: `${root}/src/nested/leaf.ts`, isDirectory: false }];
    });
    render(<FileTree />);
    expect((await screen.findByRole("alert")).textContent).toContain("Access denied");
    expect(readExpandedPaths(root)).toEqual(new Set([`${root}/src`, `${root}/src/nested`]));

    denied = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("leaf.ts")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not show or persist a missing folder requested by a message link", async () => {
    const root = "C:/Desktop/harness测试";
    mocks.isDesktop.mockReturnValue(true);
    useAppStore.setState({ workingDirectory: root });
    mocks.fsListTree.mockImplementation(async (path: string) => {
      if (path === root) return [{ name: "src", path: `${root}/src`, isDirectory: true }];
      throw new Error(`Directory not found: ${path}`);
    });
    render(<FileTree />);
    await screen.findByRole("treeitem", { name: "src" });

    act(() => useAppStore.getState().requestFileTreeReveal("下载/打开《项目内容概览.md》", "folder"));
    await waitFor(() => expect(mocks.fsListTree).toHaveBeenCalledWith(`${root}/下载`));
    await waitFor(() => expect(useAppStore.getState().fileTreeRevealRequests).toHaveLength(0));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(readExpandedPaths(root)).toEqual(new Set());
  });

  it("loads a nested folder once and consumes its reveal request", async () => {
    const root = "C:/workspace-a";
    mocks.isDesktop.mockReturnValue(true);
    useAppStore.setState({ workingDirectory: root });
    mocks.fsListTree.mockImplementation(async (path: string) => {
      if (path === root) return [{ name: "src", path: `${root}/src`, isDirectory: true }];
      if (path === `${root}/src`) return [{ name: "nested", path: `${root}/src/nested`, isDirectory: true }];
      if (path === `${root}/src/nested`) return [{ name: "leaf.ts", path: `${root}/src/nested/leaf.ts`, isDirectory: false }];
      throw new Error(`Directory not found: ${path}`);
    });
    render(<FileTree />);
    await screen.findByRole("treeitem", { name: "src" });

    act(() => useAppStore.getState().requestFileTreeReveal("src/nested", "folder"));
    await waitFor(() => expect(useAppStore.getState().fileTreeRevealRequests).toHaveLength(0));
    expect(readExpandedPaths(root)).toEqual(new Set([`${root}/src`, `${root}/src/nested`]));
    expect(mocks.fsListTree.mock.calls.filter(([path]) => path === `${root}/src/nested`)).toHaveLength(1);
    expect(await screen.findByText("leaf.ts")).toBeTruthy();
  });

  it("does not apply stale desktop expansion cleanup to the new workspace", async () => {
    const rootA = "C:/workspace-a";
    const rootB = "C:/workspace-b";
    const staleRead = deferred<never>();
    mocks.isDesktop.mockReturnValue(true);
    useAppStore.setState({ workingDirectory: rootA });
    writeExpandedPaths(rootA, new Set([`${rootA}/src`]));
    writeExpandedPaths(rootB, new Set([`${rootB}/src`]));
    mocks.fsListTree.mockImplementation(async (path: string) => {
      if (path === `${rootA}/src`) return staleRead.promise;
      if (path === `${rootB}/src`) return [{ name: "b.ts", path: `${rootB}/src/b.ts`, isDirectory: false }];
      return [{ name: "src", path: `${path}/src`, isDirectory: true }];
    });
    render(<FileTree />);
    await waitFor(() => expect(mocks.fsListTree).toHaveBeenCalledWith(`${rootA}/src`));
    act(() => useAppStore.setState({ workingDirectory: rootB }));
    expect(await screen.findByText("b.ts")).toBeTruthy();
    await act(async () => { staleRead.reject(new Error("Directory not found")); });
    expect(screen.getByText("b.ts")).toBeTruthy();
    expect(screen.getByRole("treeitem", { name: "src", expanded: true })).toBeTruthy();
    expect(readExpandedPaths(rootB)).toEqual(new Set([`${rootB}/src`]));
  });

  it("supports Meta/Ctrl multi-select, Shift range select, Escape clear, and batch context menu ownership", async () => {
    mocks.listWorkspaceTree.mockResolvedValue({
      name: "workspace-a",
      path: ".",
      is_dir: true,
      children: [
        { name: "alpha.ts", path: "alpha.ts", is_dir: false },
        { name: "beta.ts", path: "beta.ts", is_dir: false },
        { name: "gamma.ts", path: "gamma.ts", is_dir: false },
      ],
    });
    render(<FileTree />);
    const alpha = await screen.findByRole("treeitem", { name: /alpha\.ts/ });
    const beta = screen.getByRole("treeitem", { name: /beta\.ts/ });
    const gamma = screen.getByRole("treeitem", { name: /gamma\.ts/ });

    // Click alpha, then Meta-click beta -> both alpha and beta are selected
    fireEvent.click(alpha);
    fireEvent.click(beta, { metaKey: true });
    expect(alpha.getAttribute("data-multi-selected")).toBe("true");
    expect(beta.getAttribute("data-multi-selected")).toBe("true");
    expect(gamma.getAttribute("data-multi-selected")).toBeNull();
    expect(screen.getByText("已选择 2 项")).toBeTruthy();

    // Right-clicking a selected item opens batch context menu scoped to the 2 selected items
    fireEvent.contextMenu(beta, { clientX: 20, clientY: 20 });
    expect(screen.getByRole("menuitem", { name: "在编辑器中打开 (2)" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "复制路径 (2)" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "复制相对路径 (2)" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "删除 (2)" })).toBeTruthy();

    // Shift-clicking gamma from alpha selects the full visible range [alpha, beta, gamma]
    fireEvent.click(alpha);
    fireEvent.click(gamma, { shiftKey: true });
    expect(alpha.getAttribute("data-multi-selected")).toBe("true");
    expect(beta.getAttribute("data-multi-selected")).toBe("true");
    expect(gamma.getAttribute("data-multi-selected")).toBe("true");
    expect(screen.getByText("已选择 3 项")).toBeTruthy();

    // Escape clears multi-selection and stops propagation
    const outerKeyDown = vi.fn();
    document.addEventListener("keydown", outerKeyDown);
    try {
      act(() => gamma.focus());
      fireEvent.keyDown(gamma, { key: "Escape" });
      expect(outerKeyDown).not.toHaveBeenCalled();
      expect(screen.queryByText(/已选择/)).toBeNull();
      expect(alpha.getAttribute("data-multi-selected")).toBeNull();
    } finally {
      document.removeEventListener("keydown", outerKeyDown);
    }

    // Right-clicking an unselected item collapses multi-selection to single-item menu
    fireEvent.click(alpha, { metaKey: true });
    fireEvent.click(beta, { metaKey: true });
    expect(screen.getByText("已选择 2 项")).toBeTruthy();
    fireEvent.contextMenu(gamma, { clientX: 30, clientY: 30 });
    expect(screen.queryByRole("menuitem", { name: "删除 (2)" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "重命名…" })).toBeTruthy();
  });

  it("opens the tree find widget on demand, returns focus to the tree on Escape, and uses 22px VS Code Explorer density", async () => {
    mocks.listWorkspaceTree.mockResolvedValue({
      name: "workspace-a",
      path: ".",
      is_dir: true,
      children: [
        { name: "src", path: "src", is_dir: true, children: [{ name: "index.ts", path: "src/index.ts", is_dir: false }] },
        { name: "README.md", path: "README.md", is_dir: false },
      ],
    });
    useAppStore.setState({
      editorTabs: [
        { id: "t1", path: "README.md", content: "edited", original: "orig", loading: false },
      ],
      activeEditorPath: "README.md",
    });

    const view = render(<FileTree />);
    const srcRow = await screen.findByRole("treeitem", { name: /src/ });

    // Tree find widget is closed by default (not a permanent filter box)
    expect(screen.queryByRole("textbox", { name: "搜索工作区文件" })).toBeNull();

    // VS Code 22px compact tree row density, 4px radius, 8px nested indent
    expect(srcRow.style.height).toBe("22px");
    expect(srcRow.style.borderRadius).toBe("4px");
    expect(srcRow.style.paddingLeft).toBe("6px");
    fireEvent.click(srcRow);
    const childRow = await screen.findByRole("treeitem", { name: /index\.ts/ });
    expect(childRow.style.paddingLeft).toBe("14px");

    // Collapsible root section hides and restores tree rows cleanly
    const rootHeader = view.container.querySelector<HTMLButtonElement>(".file-tree-section-header")!;
    expect(rootHeader.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(rootHeader);
    expect(rootHeader.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("treeitem", { name: /README\.md/ })).toBeNull();
    fireEvent.click(rootHeader);
    expect(screen.getByRole("treeitem", { name: /README\.md/ })).toBeTruthy();

    // Keyboard '/' in tree opens the on-demand find widget; Escape closes it and returns focus to the tree
    const readmeRow = screen.getByRole("treeitem", { name: /README\.md/ });
    act(() => readmeRow.focus());
    fireEvent.keyDown(readmeRow, { key: "/" });
    const findInput = screen.getByRole("textbox", { name: "搜索工作区文件" });
    fireEvent.change(findInput, { target: { value: "index" } });
    fireEvent.keyDown(findInput, { key: "Escape", isComposing: true });
    fireEvent.keyDown(findInput, { key: "Escape", keyCode: 229 });
    fireEvent.keyDown(findInput, { key: "Process" });
    expect(screen.getByRole("textbox", { name: "搜索工作区文件" })).toBeTruthy();
    const preventedFindEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    preventedFindEsc.preventDefault();
    act(() => { findInput.dispatchEvent(preventedFindEsc); });
    expect(screen.getByRole("textbox", { name: "搜索工作区文件" })).toBeTruthy();
    fireEvent.keyDown(findInput, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "搜索工作区文件" })).toBeNull();
    await waitFor(() => expect(document.activeElement?.getAttribute("role")).toBe("treeitem"));
  });

  it("does not steal focus into findInput on rAF when a focus trap is active (keyboard and toolbar)", async () => {
    mocks.listWorkspaceTree.mockResolvedValue({
      name: "workspace-a",
      path: ".",
      is_dir: true,
      children: [{ name: "README.md", path: "README.md", is_dir: false }],
    });
    function TrapOverlay() {
      const ref = useFocusTrap<HTMLDivElement>(true);
      return (
        <div ref={ref} role="dialog" aria-modal="true" aria-label="Trap">
          <button type="button">Trap button</button>
        </div>
      );
    }
    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    try {
      const { rerender } = render(<FileTree />);
      const readmeRow = await screen.findByRole("treeitem", { name: /README\.md/ });
      // Path 1: keyboard '/' in navigateTree queues rAF, then focus trap activates before rAF runs
      act(() => readmeRow.focus());
      fireEvent.keyDown(readmeRow, { key: "/" });
      rerender(<>
        <FileTree />
        <TrapOverlay />
      </>);
      const trapBtn1 = screen.getByRole("button", { name: "Trap button" });
      act(() => trapBtn1.focus());
      act(() => {
        const pending = rafCallbacks.splice(0);
        for (const cb of pending) cb(performance.now());
      });
      expect(document.activeElement).toBe(trapBtn1);

      // Reset find open state and unmount trap
      rerender(<FileTree />);
      const findBtn = screen.getByRole("button", { name: "在树中查找文件" });
      fireEvent.click(findBtn); // closes find widget
      act(() => { rafCallbacks.splice(0); });

      // Path 2: toolbar openTreeFind queues rAF, then focus trap activates before rAF runs
      fireEvent.click(findBtn); // reopens find widget via openTreeFind
      rerender(<>
        <FileTree />
        <TrapOverlay />
      </>);
      const trapBtn2 = screen.getByRole("button", { name: "Trap button" });
      act(() => trapBtn2.focus());
      act(() => {
        const pending = rafCallbacks.splice(0);
        for (const cb of pending) cb(performance.now());
      });
      expect(document.activeElement).toBe(trapBtn2);
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });

  it("W10FW2-08: renders unified 5-view Code Activity Bar with inline Source Control, Testing, and Settings gear", async () => {
    useAppStore.setState({ appMode: "code", workingDirectory: "workspace-a", settingsOpen: false });
    mocks.listWorkspaceTree.mockResolvedValue(rootNode("workspace-a"));
    render(<FileTree />);
    await screen.findByRole("treeitem", { name: "src" });

    expect(screen.getByRole("button", { name: "资源管理器视图" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "全局搜索视图" })).toBeTruthy();
    const gitBtn = screen.getByRole("button", { name: "源代码管理视图" });
    const testBtn = screen.getByRole("button", { name: "测试资源管理器视图" });
    expect(screen.getByRole("button", { name: "运行与调试视图" })).toBeTruthy();
    const settingsBtn = screen.getByRole("button", { name: "设置" });

    fireEvent.click(gitBtn);
    expect(await screen.findByTestId("code-source-control-sidebar")).toBeTruthy();

    fireEvent.click(testBtn);
    expect(await screen.findByTestId("code-testing-sidebar")).toBeTruthy();

    fireEvent.click(settingsBtn);
    expect(useAppStore.getState().settingsOpen).toBe(true);
  });

  it("W8ED-02: mounts collapsible OUTLINE and TIMELINE ViewPanes at Explorer bottom and jumps to symbols", async () => {
    const { publishWorkbenchEditorStatus } = await import("./workbench-status-store");
    useAppStore.setState({
      appMode: "code",
      workingDirectory: "workspace-a",
      activeEditorPath: "src/app.ts",
      editorTabs: [{ id: "tab-app", path: "src/app.ts", content: "function run() {}", original: "function run() {}", loading: false }],
    });
    publishWorkbenchEditorStatus({
      fileName: "app.ts",
      filePath: "src/app.ts",
      dirty: false,
      readOnly: false,
      cursorText: "Ln 1, Col 1",
      canGoToLine: true,
      indentLabel: "Spaces: 2",
      encoding: "UTF-8",
      eol: "LF",
      languageLabel: "TypeScript",
      saveStatus: "idle",
      errorCount: 0,
      warningCount: 0,
      outlineSymbols: [{ name: "run", kind: 11, line: 12, column: 3, depth: 0 }],
      predictionLabel: "",
      predictionPending: false,
      predictionError: false,
    });
    mocks.listWorkspaceTree.mockResolvedValue(rootNode("workspace-a"));
    const view = render(<FileTree />);
    try {
      fireEvent.click(screen.getByRole("button", { name: "资源管理器视图" }));
      await screen.findByRole("treeitem", { name: "src" });
      const panes = screen.getByTestId("explorer-bottom-viewpanes");
      const outlineBtn = within(panes).getByRole("button", { name: /大纲/ });
      const timelineBtn = within(panes).getByRole("button", { name: /时间线/ });
      expect(outlineBtn.getAttribute("aria-expanded")).toBe("false");
      expect(timelineBtn.getAttribute("aria-expanded")).toBe("false");

      fireEvent.click(outlineBtn);
      expect(outlineBtn.getAttribute("aria-expanded")).toBe("true");
      const symBtn = within(panes).getByRole("listitem", { name: /run/ });
      fireEvent.click(symBtn);
      expect(useAppStore.getState().activeEditorPath).toBe("src/app.ts");
    } finally {
      view.unmount();
      publishWorkbenchEditorStatus(null);
    }
  });

  it("TREE-09: collapses a compacted folder chain completely when intermediate ancestor paths were expanded", async () => {
    localStorage.setItem("minicode.files.compactFolders", "true");
    localStorage.setItem("minicode.files.expanded:workspace-a", JSON.stringify(["a", "a/b"]));
    mocks.listWorkspaceTree.mockResolvedValue({
      name: "workspace-a",
      path: ".",
      is_dir: true,
      children: [
        {
          name: "a",
          path: "a",
          is_dir: true,
          children: [
            {
              name: "b",
              path: "a/b",
              is_dir: true,
              children: [
                {
                  name: "c",
                  path: "a/b/c",
                  is_dir: true,
                  children: [{ name: "leaf.ts", path: "a/b/c/leaf.ts", is_dir: false }],
                },
              ],
            },
          ],
        },
      ],
    });
    render(<FileTree />);
    const compactedRow = await screen.findByRole("treeitem", { name: /a\/b\/c/ });
    expect(compactedRow.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("treeitem", { name: /leaf\.ts/ })).toBeTruthy();

    fireEvent.click(compactedRow);
    await waitFor(() => expect(compactedRow.getAttribute("aria-expanded")).toBe("false"));
    expect(screen.queryByRole("treeitem", { name: /leaf\.ts/ })).toBeNull();
    expect(readExpandedPaths("workspace-a")).toEqual(new Set());
  });

  it("guards inline-create rAF focus with active focus traps and stops composing Escape propagation on tree and inline-create", async () => {
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const parentKeyDown = vi.fn();
    mocks.listWorkspaceTree.mockResolvedValue({
      name: "workspace-a",
      path: ".",
      is_dir: true,
      children: [{ name: "alpha.ts", path: "alpha.ts", is_dir: false }],
    });

    function TrapOverlay() {
      const ref = useFocusTrap<HTMLDivElement>(true);
      return (
        <div ref={ref} role="dialog" aria-modal="true" aria-label="Trap">
          <button type="button">Trap action</button>
        </div>
      );
    }

    try {
      const { rerender } = render(
        <div onKeyDown={parentKeyDown}>
          <FileTree />
        </div>,
      );
      const alpha = await screen.findByRole("treeitem", { name: "alpha.ts" });

      // Composing Escape in navigateTree must stop propagation before returning early
      fireEvent.keyDown(alpha, { key: "Escape", isComposing: true });
      fireEvent.keyDown(alpha, { key: "Escape", keyCode: 229 });
      expect(parentKeyDown).not.toHaveBeenCalled();

      // Trigger inline create via Alt+N, then activate a focus trap BEFORE the rAF callback runs
      rafQueue.length = 0;
      fireEvent.keyDown(alpha, { key: "n", altKey: true });
      const createInput = await screen.findByRole("textbox", { name: "新建文件" });

      // Composing Escape on inline-create input must stop propagation and keep input open
      fireEvent.keyDown(createInput, { key: "Escape", isComposing: true });
      fireEvent.keyDown(createInput, { key: "Escape", keyCode: 229 });
      expect(parentKeyDown).not.toHaveBeenCalled();
      expect(screen.getByRole("textbox", { name: "新建文件" })).toBeTruthy();

      rerender(
        <div onKeyDown={parentKeyDown}>
          <FileTree />
          <TrapOverlay />
        </div>,
      );
      const trapBtn = screen.getByRole("button", { name: "Trap action" });
      trapBtn.focus();
      expect(rafQueue.length).toBeGreaterThan(0);
      act(() => {
        for (const cb of rafQueue.splice(0)) cb(0);
      });
      expect(document.activeElement).toBe(trapBtn);
      expect(document.activeElement).not.toBe(createInput);
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it("does not steal focus from an active focus trap when inline-create fails", async () => {
    const createRequest = deferred<void>();
    mocks.writeWorkspaceFile.mockReturnValue(createRequest.promise);
    mocks.listWorkspaceTree.mockResolvedValue({
      name: "workspace-a",
      path: ".",
      is_dir: true,
      children: [{ name: "alpha.ts", path: "alpha.ts", is_dir: false }],
    });

    function TrapOverlay() {
      const ref = useFocusTrap<HTMLDivElement>(true);
      return (
        <div ref={ref} role="dialog" aria-modal="true" aria-label="Trap">
          <button type="button">Trap action</button>
        </div>
      );
    }

    const { rerender } = render(
      <>
        <FileTree />
      </>,
    );
    const alpha = await screen.findByRole("treeitem", { name: "alpha.ts" });
    fireEvent.keyDown(alpha, { key: "n", altKey: true });
    const createInput = await screen.findByRole("textbox", { name: "新建文件" });
    fireEvent.change(createInput, { target: { value: "fail.ts" } });
    fireEvent.keyDown(createInput, { key: "Enter" });
    await waitFor(() => expect(mocks.writeWorkspaceFile).toHaveBeenCalledTimes(1));

    // Activate a focus trap before writeWorkspaceFile rejects
    rerender(
      <>
        <FileTree />
        <TrapOverlay />
      </>,
    );
    const trapBtn = screen.getByRole("button", { name: "Trap action" });
    trapBtn.focus();

    await act(async () => {
      createRequest.reject(new Error("disk error"));
      await createRequest.promise.catch(() => {});
    });

    expect(document.activeElement).toBe(trapBtn);
    expect(document.activeElement).not.toBe(createInput);

    // Without an active focus trap, failure restores focus to the inline-create input
    rerender(
      <>
        <FileTree />
      </>,
    );
    mocks.writeWorkspaceFile.mockRejectedValueOnce(new Error("disk error again"));
    fireEvent.keyDown(createInput, { key: "Enter" });
    await waitFor(() => expect(mocks.writeWorkspaceFile).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(document.activeElement).toBe(createInput));
  });

  it("guards navigateTree, find ArrowDown, scrollToTreePath, and find-in-folder focus against active focus traps", async () => {
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const flushRaf = () => {
      act(() => {
        for (const cb of rafQueue.splice(0)) cb(0);
      });
    };

    mocks.listWorkspaceTree.mockResolvedValue({
      name: "workspace-a",
      path: ".",
      is_dir: true,
      children: [
        { name: "alpha.ts", path: "alpha.ts", is_dir: false },
        { name: "beta.ts", path: "beta.ts", is_dir: false },
      ],
    });

    function TrapOverlay() {
      const ref = useFocusTrap(true);
      return (
        <div ref={ref} tabIndex={-1}>
          <button type="button">Trap action</button>
        </div>
      );
    }

    try {
      const view = render(<FileTree />);
      const alpha = await screen.findByRole("treeitem", { name: "alpha.ts" });
      const beta = await screen.findByRole("treeitem", { name: "beta.ts" });

      // 1. Normal navigateTree works when no trap is active
      alpha.focus();
      fireEvent.keyDown(alpha, { key: "ArrowDown" });
      expect(document.activeElement).toBe(beta);
      fireEvent.keyDown(beta, { key: "ArrowUp" });
      expect(document.activeElement).toBe(alpha);

      // 2. Normal find input ArrowDown focuses first treeitem when no trap is active
      fireEvent.keyDown(alpha, { key: "/" });
      const findInput = await screen.findByRole("textbox", { name: "搜索工作区文件" });
      flushRaf();
      expect(document.activeElement).toBe(findInput);
      fireEvent.keyDown(findInput, { key: "ArrowDown" });
      expect(document.activeElement).toBe(alpha);

      // 3. Activate trap (no aria-modal needed): navigateTree, find ArrowDown, and scrollToTreePath must NOT steal focus
      view.rerender(
        <>
          <FileTree />
          <TrapOverlay />
        </>,
      );
      const trapBtn = screen.getByRole("button", { name: "Trap action" });
      trapBtn.focus();

      fireEvent.keyDown(alpha, { key: "ArrowDown" });
      expect(document.activeElement).toBe(trapBtn);

      fireEvent.keyDown(findInput, { key: "ArrowDown" });
      expect(document.activeElement).toBe(trapBtn);

      act(() => {
        useAppStore.getState().requestFileTreeReveal("beta.ts", "file");
      });
      await waitFor(() => expect(useAppStore.getState().fileTreeRevealRequests).toHaveLength(0));
      expect(document.activeElement).toBe(trapBtn);

      // 4. scrollToTreePath focuses the revealed row when no trap is active
      view.rerender(<FileTree />);
      act(() => {
        useAppStore.getState().requestFileTreeReveal("beta.ts", "file");
      });
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("treeitem", { name: "beta.ts" })));

      // 5. filetree:find-in-folder applyInclude rAF respects active focus trap
      const prevMode = useAppStore.getState().appMode;
      const prevSearchOpen = useAppStore.getState().workspaceSearchOpen;
      const prevSidebarView = useCodeSidebarStore.getState().activeView;
      try {
        act(() => {
          useAppStore.setState({ appMode: "code", workspaceSearchOpen: true });
          useCodeSidebarStore.setState({ activeView: "search" });
        });
        view.rerender(
          <>
            <FileTree />
            <TrapOverlay />
          </>,
        );
        const searchTrapBtn = screen.getByRole("button", { name: "Trap action" });
        searchTrapBtn.focus();
        const searchQueryInput = view.container.querySelector<HTMLInputElement>(".workspace-search-input input");
        expect(searchQueryInput).toBeTruthy();
        const toggleBtn = view.container.querySelector<HTMLButtonElement>('.workspace-search-details-toggle[aria-expanded="false"]');
        if (toggleBtn) {
          fireEvent.click(toggleBtn);
        }
        rafQueue.length = 0;
        act(() => {
          window.dispatchEvent(new CustomEvent("filetree:find-in-folder", {
            detail: { folderGlob: "src/**", workspaceRoot: useAppStore.getState().workingDirectory },
          }));
        });
        flushRaf();
        expect(document.activeElement).toBe(searchTrapBtn);
        expect(document.activeElement).not.toBe(searchQueryInput);

        // Without trap, find-in-folder focuses the search query input
        view.rerender(<FileTree />);
        rafQueue.length = 0;
        act(() => {
          window.dispatchEvent(new CustomEvent("filetree:find-in-folder", {
            detail: { folderGlob: "lib/**", workspaceRoot: useAppStore.getState().workingDirectory },
          }));
        });
        flushRaf();
        expect(document.activeElement).toBe(view.container.querySelector(".workspace-search-input input"));
      } finally {
        act(() => {
          useAppStore.setState({ appMode: prevMode, workspaceSearchOpen: prevSearchOpen });
          useCodeSidebarStore.setState({ activeView: prevSidebarView });
        });
      }
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it("cancels pending applyInclude retry rAFs on unmount", async () => {
    let nextRafId = 1;
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let lastRetryCb: FrameRequestCallback | null = null;
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      lastRetryCb = cb;
      return id;
    });
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      rafCallbacks.delete(id);
    });
    const runNextRaf = () => {
      const first = rafCallbacks.entries().next();
      if (first.done) return false;
      const [id, cb] = first.value;
      rafCallbacks.delete(id);
      act(() => {
        cb(0);
      });
      return true;
    };

    const prevMode = useAppStore.getState().appMode;
    const prevSearchOpen = useAppStore.getState().workspaceSearchOpen;
    const prevSidebarView = useCodeSidebarStore.getState().activeView;
    mocks.listWorkspaceTree.mockResolvedValue({
      name: "workspace-a",
      path: ".",
      is_dir: true,
      children: [{ name: "alpha.ts", path: "alpha.ts", is_dir: false }],
    });

    try {
      act(() => {
        useAppStore.setState({ appMode: "code", workspaceSearchOpen: true });
        useCodeSidebarStore.setState({ activeView: "search" });
      });
      const view = render(<FileTree />);
      // Drain any initial mount rAFs first
      while (rafCallbacks.size > 0) runNextRaf();

      const querySelectorSpy = vi.spyOn(view.container.firstElementChild as HTMLElement, "querySelector").mockImplementation((selector: string) => {
        if (selector === ".workspace-search-details input:first-of-type") return null;
        if (selector === '.workspace-search-details-toggle[aria-expanded="false"]') return null;
        return HTMLElement.prototype.querySelector.call(view.container.firstElementChild, selector);
      });

      act(() => {
        window.dispatchEvent(new CustomEvent("filetree:find-in-folder", {
          detail: { folderGlob: "src/**", workspaceRoot: useAppStore.getState().workingDirectory },
        }));
      });
      // Initial applyInclude rAF is queued
      expect(rafCallbacks.size).toBe(1);
      // Run attempt 0 -> fails to find includeInput -> queues retry attempt 1
      const callsBeforeRetry = querySelectorSpy.mock.calls.length;
      expect(runNextRaf()).toBe(true);
      expect(querySelectorSpy.mock.calls.length).toBeGreaterThan(callsBeforeRetry);
      expect(rafCallbacks.size).toBe(1);
      const retryRafId = rafCallbacks.keys().next().value!;
      const capturedRetryCb = lastRetryCb!;

      // Unmount must cancel the retry rAF (not just the initial rAF)
      view.unmount();
      expect(cancelRafSpy).toHaveBeenCalledWith(retryRafId);
      expect(rafCallbacks.size).toBe(0);

      // Even if a stale retry callback fires after unmount, it is a no-op
      const callsAfterUnmount = querySelectorSpy.mock.calls.length;
      act(() => {
        capturedRetryCb(0);
      });
      expect(querySelectorSpy.mock.calls.length).toBe(callsAfterUnmount);
      querySelectorSpy.mockRestore();
    } finally {
      act(() => {
        useAppStore.setState({ appMode: prevMode, workspaceSearchOpen: prevSearchOpen });
        useCodeSidebarStore.setState({ activeView: prevSidebarView });
      });
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it("cancels pending applyInclude retry rAF scheduled by toggleBtn.click() on unmount", async () => {
    let nextRafId = 1;
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let lastRetryCb: FrameRequestCallback | null = null;
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      lastRetryCb = cb;
      return id;
    });
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      rafCallbacks.delete(id);
    });
    const runNextRaf = () => {
      const first = rafCallbacks.entries().next();
      if (first.done) return false;
      const [id, cb] = first.value;
      rafCallbacks.delete(id);
      act(() => {
        cb(0);
      });
      return true;
    };

    const prevMode = useAppStore.getState().appMode;
    const prevSearchOpen = useAppStore.getState().workspaceSearchOpen;
    const prevSidebarView = useCodeSidebarStore.getState().activeView;
    mocks.listWorkspaceTree.mockResolvedValue({
      name: "workspace-a",
      path: ".",
      is_dir: true,
      children: [{ name: "alpha.ts", path: "alpha.ts", is_dir: false }],
    });

    try {
      act(() => {
        useAppStore.setState({ appMode: "code", workspaceSearchOpen: true });
        useCodeSidebarStore.setState({ activeView: "search" });
      });
      const view = render(<FileTree />);
      // Drain any initial mount rAFs first
      while (rafCallbacks.size > 0) runNextRaf();

      // Ensure the real search details toggle starts collapsed (prior test may have left include populated)
      const existingInclude = view.container.querySelector<HTMLInputElement>(".workspace-search-details input:first-of-type");
      if (existingInclude) {
        const valueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        act(() => {
          if (valueSetter) valueSetter.call(existingInclude, "");
          else existingInclude.value = "";
          existingInclude.dispatchEvent(new Event("input", { bubbles: true }));
        });
        const expandedToggle = view.container.querySelector<HTMLButtonElement>('.workspace-search-details-toggle[aria-expanded="true"]');
        if (expandedToggle) fireEvent.click(expandedToggle);
      }

      const toggleBtn = view.container.querySelector<HTMLButtonElement>('.workspace-search-details-toggle[aria-expanded="false"]');
      expect(toggleBtn).toBeTruthy();
      expect(view.container.querySelector(".workspace-search-details input:first-of-type")).toBeNull();
      const clickSpy = vi.spyOn(toggleBtn!, "click");

      act(() => {
        window.dispatchEvent(new CustomEvent("filetree:find-in-folder", {
          detail: { folderGlob: "packages/**", workspaceRoot: useAppStore.getState().workingDirectory },
        }));
      });
      // Initial applyInclude rAF is queued
      expect(rafCallbacks.size).toBe(1);

      // Run attempt 0 -> takes the toggleBtn.click() branch -> schedules retry attempt 1
      expect(runNextRaf()).toBe(true);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(rafCallbacks.size).toBe(1);
      const retryRafId = rafCallbacks.keys().next().value!;
      const capturedRetryCb = lastRetryCb!;

      // Unmount must cancel the retry rAF scheduled by toggleBtn.click()
      view.unmount();
      expect(cancelRafSpy).toHaveBeenCalledWith(retryRafId);
      expect(rafCallbacks.size).toBe(0);

      // Invoking the stale retry callback after unmount must be a no-op (no DOM mutation / error)
      act(() => {
        capturedRetryCb(0);
      });
      expect(clickSpy).toHaveBeenCalledTimes(1);
      clickSpy.mockRestore();
    } finally {
      act(() => {
        useAppStore.setState({ appMode: prevMode, workspaceSearchOpen: prevSearchOpen });
        useCodeSidebarStore.setState({ activeView: prevSidebarView });
      });
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it("preserves external focus on post-rename scroll, closes inline create when starting rename, keeps rename session path-scoped, and cancels pending scroll timer on unmount", async () => {
    const renameReq = deferred<null>();
    mocks.renameWorkspacePath.mockReturnValueOnce(renameReq.promise);

    let renamed = false;
    mocks.listWorkspaceTree.mockImplementation(async () => ({
      name: "workspace-a",
      path: ".",
      is_dir: true,
      children: [
        { name: renamed ? "alpha-new.ts" : "alpha.ts", path: renamed ? "alpha-new.ts" : "alpha.ts", is_dir: false },
        { name: "beta.ts", path: "beta.ts", is_dir: false },
      ],
    }));

    const externalEditor = document.createElement("button");
    externalEditor.textContent = "External editor";
    document.body.appendChild(externalEditor);

    try {
      const view = render(<FileTree />);
      const alpha = await screen.findByRole("treeitem", { name: "alpha.ts" });

      // 1. Starting inline create, then pressing F2 on a row closes inline create (mutual exclusion).
      fireEvent.keyDown(alpha, { key: "n", altKey: true });
      expect(await screen.findByRole("textbox", { name: "新建文件" })).toBeTruthy();
      fireEvent.keyDown(alpha, { key: "F2" });
      expect(screen.queryByRole("textbox", { name: "新建文件" })).toBeNull();
      const renameInput = await screen.findByRole("textbox", { name: "重命名" });

      // 2. Submit rename, then move focus to external editor while rename is in flight.
      //    When rename succeeds and refreshes, the 80ms post-rename scroll MUST NOT steal focus.
      renameInput.focus();
      fireEvent.change(renameInput, { target: { value: "alpha-new.ts" } });
      fireEvent.keyDown(renameInput, { key: "Enter" });
      await waitFor(() => expect(mocks.renameWorkspacePath).toHaveBeenCalledWith("alpha.ts", "alpha-new.ts", "workspace-a"));

      externalEditor.focus();
      fireEvent.blur(renameInput, { relatedTarget: externalEditor });
      renamed = true;
      await act(async () => {
        renameReq.resolve(null);
        await renameReq.promise;
      });
      await screen.findByRole("treeitem", { name: "alpha-new.ts" });
      await act(async () => {
        await new Promise((resolve) => window.setTimeout(resolve, 120));
      });
      expect(document.activeElement).toBe(externalEditor);

      // 3. Path-scoped cancelInlineRename: failing async rename on alpha-new.ts after blurring to
      //    start renaming beta.ts must NOT cancel beta.ts's active rename input.
      const failRename = deferred<null>();
      mocks.renameWorkspacePath.mockReturnValueOnce(failRename.promise);
      const alphaNew = screen.getByRole("treeitem", { name: "alpha-new.ts" });
      const beta = screen.getByRole("treeitem", { name: "beta.ts" });
      fireEvent.keyDown(alphaNew, { key: "F2" });
      const alphaInput = await screen.findByRole("textbox", { name: "重命名" });
      alphaInput.focus();
      fireEvent.change(alphaInput, { target: { value: "alpha-bad.ts" } });
      fireEvent.keyDown(alphaInput, { key: "Enter" });
      await waitFor(() => expect(mocks.renameWorkspacePath).toHaveBeenCalledTimes(2));

      // Blur alpha's input and start renaming beta
      fireEvent.blur(alphaInput, { relatedTarget: beta });
      fireEvent.keyDown(beta, { key: "F2" });
      const betaInput = (await screen.findByRole("textbox", { name: "重命名" })) as HTMLInputElement;
      betaInput.focus();
      expect(beta.contains(betaInput)).toBe(true);

      await act(async () => {
        failRename.reject(new Error("permission denied"));
        await failRename.promise.catch(() => {});
      });
      // beta's rename input stays open and focused!
      expect(screen.getByRole("textbox", { name: "重命名" })).toBe(betaInput);
      expect(document.activeElement).toBe(betaInput);

      // 4. Unmounting before the 80ms post-rename scroll timer fires cancels it cleanly.
      const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");
      mocks.renameWorkspacePath.mockResolvedValueOnce(null);
      fireEvent.change(betaInput, { target: { value: "beta-new.ts" } });
      fireEvent.keyDown(betaInput, { key: "Enter" });
      await waitFor(() => expect(mocks.renameWorkspacePath).toHaveBeenCalledWith("beta.ts", "beta-new.ts", "workspace-a"));
      await waitFor(() => expect(screen.queryByRole("textbox", { name: "重命名" })).toBeNull());
      view.unmount();
      expect(clearTimeoutSpy).toHaveBeenCalled();
      clearTimeoutSpy.mockRestore();
    } finally {
      externalEditor.remove();
    }
  });

  it("restores focus to the previously focused tree row on inlineCreate Escape unless a focus trap is active", async () => {
    mocks.listWorkspaceTree.mockResolvedValue({
      name: "workspace-a",
      path: ".",
      is_dir: true,
      children: [
        { name: "alpha.ts", path: "alpha.ts", is_dir: false },
        { name: "beta.ts", path: "beta.ts", is_dir: false },
      ],
    });
    function TrapOverlay() {
      const ref = useFocusTrap(true);
      return (
        <div ref={ref} tabIndex={-1}>
          <button type="button">Modal trap action</button>
        </div>
      );
    }

    const view = render(<FileTree />);
    const beta = await screen.findByRole("treeitem", { name: "beta.ts" });

    // 1. Alt+N from beta.ts -> Escape restores focus to beta.ts.
    act(() => beta.focus());
    fireEvent.keyDown(beta, { key: "n", altKey: true });
    const createInput1 = await screen.findByRole("textbox", { name: "新建文件" });
    act(() => createInput1.focus());
    fireEvent.keyDown(createInput1, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "新建文件" })).toBeNull();
    expect(document.activeElement).toBe(beta);

    // 2. Toolbar "New file" after focusing beta.ts -> Escape restores focus to beta.ts.
    fireEvent.click(screen.getByRole("button", { name: "在根目录新建文件" }));
    const createInput2 = await screen.findByRole("textbox", { name: "新建文件" });
    act(() => createInput2.focus());
    fireEvent.keyDown(createInput2, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "新建文件" })).toBeNull();
    expect(document.activeElement).toBe(beta);

    // 3. Active focus trap guards Escape focus restoration (does not steal focus from trap).
    act(() => beta.focus());
    fireEvent.keyDown(beta, { key: "n", altKey: true });
    const createInput3 = await screen.findByRole("textbox", { name: "新建文件" });
    const trap = render(<TrapOverlay />);
    const trapBtn = screen.getByRole("button", { name: "Modal trap action" });
    act(() => trapBtn.focus());
    fireEvent.keyDown(createInput3, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "新建文件" })).toBeNull();
    expect(document.activeElement).toBe(trapBtn);

    trap.unmount();
    view.unmount();
  });

  it("preserves external input focus on nested folder reveal and cancels the pending reveal scroll timer on unmount", async () => {
    mocks.listWorkspaceTree.mockImplementation(async (_root: string, path = ".") => {
      if (path === ".") {
        return {
          name: "workspace-a",
          path: ".",
          is_dir: true,
          children: [
            { name: "src", path: "src", is_dir: true, children: [] },
            { name: "root.ts", path: "root.ts", is_dir: false },
          ],
        };
      }
      return {
        name: "src",
        path: "src",
        is_dir: true,
        children: [{ name: "deep.ts", path: "src/deep.ts", is_dir: false }],
      };
    });

    const composer = document.createElement("textarea");
    composer.setAttribute("data-composer-input", "true");
    document.body.appendChild(composer);
    try {
      const view = render(<FileTree />);
      await screen.findByRole("treeitem", { name: "src" });
      composer.focus();

      // Root-level reveal preserves external input focus.
      act(() => {
        useAppStore.getState().requestFileTreeReveal("root.ts", "file");
      });
      await waitFor(() => expect(useAppStore.getState().fileTreeRevealRequests).toHaveLength(0));
      expect(document.activeElement).toBe(composer);

      // Nested reveal preserves external input focus after the 80ms scroll timer fires.
      act(() => {
        useAppStore.getState().requestFileTreeReveal("src/deep.ts", "file");
      });
      await screen.findByRole("treeitem", { name: "deep.ts" });
      await act(async () => {
        await new Promise((resolve) => window.setTimeout(resolve, 120));
      });
      expect(document.activeElement).toBe(composer);

      // Unmounting while the nested reveal's 80ms scroll timer is pending clears it via clearTimeout.
      const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");
      act(() => {
        useAppStore.getState().requestFileTreeReveal("src/deep.ts", "file");
      });
      await waitFor(() => expect(useAppStore.getState().fileTreeRevealRequests).toHaveLength(0));
      view.unmount();
      expect(clearTimeoutSpy).toHaveBeenCalled();
      clearTimeoutSpy.mockRestore();
    } finally {
      composer.remove();
    }
  });
});
