/* @vitest-environment jsdom */

import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  deletePath: vi.fn(),
  showConfirm: vi.fn(),
  showAlert: vi.fn(),
  showPrompt: vi.fn(),
  renameWorkspacePath: vi.fn(),
  isDesktop: vi.fn(() => true),
  writeWorkspaceFile: vi.fn(),
  createWorkspaceDirectory: vi.fn(),
  deleteWorkspacePath: vi.fn(),
}));

vi.mock("../desktop/runtime", () => ({
  isDesktop: mocks.isDesktop,
  desktop: () => ({
    preferences: sidebarWidthHost,
    fs: {
      deletePath: mocks.deletePath,
    },
  }),
  revealPath: vi.fn(),
}));

vi.mock("../overlays/DialogService", () => ({
  showConfirm: mocks.showConfirm,
  showPrompt: mocks.showPrompt,
  showAlert: mocks.showAlert,
}));

vi.mock("../protocol/workspace", () => ({
  renameWorkspacePath: mocks.renameWorkspacePath,
  writeWorkspaceFile: mocks.writeWorkspaceFile,
  createWorkspaceDirectory: mocks.createWorkspaceDirectory,
  deleteWorkspacePath: mocks.deleteWorkspacePath,
}));

import { FileContextMenu } from "./FileTreeContextMenu";
import { useAppStore } from "../stores";
import { clearEditorWorkspaceBufferCacheForTests, editorStateForWorkspace, restoreWorkspaceEditorDrafts } from "../stores/shared-helpers";
import { cachedEditorWorkspaceIndex, flushEditorDrafts, loadEditorDrafts, resetEditorDraftStorageForTests } from "../stores/editor-drafts";

describe("FileContextMenu desktop deletion", () => {
  beforeEach(async () => {
    await flushEditorDrafts();
    await resetEditorDraftStorageForTests();
    vi.resetAllMocks();
    mocks.isDesktop.mockReturnValue(true);
    clearEditorWorkspaceBufferCacheForTests();
    localStorage.clear();
    useAppStore.setState({
      workingDirectory: "C:/repo", editorTabs: [], activeTabPath: null,
      activeEditorPath: null, editorOpenRequests: [],
      panelSlots: [{ id: "editor", kind: "editor", label: "Editor", focused: true }],
    });
    await flushEditorDrafts();
  });

  afterEach(async () => {
    cleanup();
    await flushEditorDrafts();
    await resetEditorDraftStorageForTests();
    clearEditorWorkspaceBufferCacheForTests();
    vi.restoreAllMocks();
  });

  it("retries a large directory deletion only after the second confirmation", async () => {
    const onRefresh = vi.fn();
    const onClose = vi.fn();
    mocks.showConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    mocks.deletePath
      .mockResolvedValueOnce({
        needsConfirmation: true,
        path: "C:/repo/vendor",
        entryCount: 51,
      })
      .mockResolvedValueOnce({
        deleted: true,
        path: "C:/repo/vendor",
        is_dir: true,
      });

    render(
      <FileContextMenu
        menu={{ path: "C:/repo/vendor", isDir: true, x: 0, y: 0 }}
        workingDirectory="C:/repo"
        onRefresh={onRefresh}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));

    await waitFor(() => expect(mocks.deletePath).toHaveBeenCalledTimes(2));
    expect(mocks.deletePath).toHaveBeenNthCalledWith(1, "C:/repo/vendor", true, false);
    expect(mocks.deletePath).toHaveBeenNthCalledWith(2, "C:/repo/vendor", true, true);
    expect(mocks.showConfirm).toHaveBeenNthCalledWith(2, expect.objectContaining({
      title: "确认删除大型目录",
      message: expect.stringContaining("51+ 个项目"),
    }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalled();
  });

  it.each([
    ["新建文件…", "创建失败", mocks.writeWorkspaceFile],
    ["新建文件夹…", "创建失败", mocks.createWorkspaceDirectory],
    ["删除", "删除失败", mocks.deleteWorkspacePath],
  ] as const)("shows the actual failure for the web %s action and leaves the tree intact", async (action, title, mutation) => {
    mocks.isDesktop.mockReturnValue(false);
    mocks.showPrompt.mockResolvedValueOnce("same");
    mocks.showConfirm.mockResolvedValueOnce(true);
    mutation.mockRejectedValueOnce(new Error("Workspace folder is not trusted."));
    const onRefresh = vi.fn();
    const onClose = vi.fn();
    render(<FileContextMenu menu={{ path: "src", isDir: true, x: 0, y: 0 }} workingDirectory="C:/repo" onRefresh={onRefresh} onClose={onClose} />);
    fireEvent.click(screen.getByRole("menuitem", { name: action }));
    await waitFor(() => expect(mocks.showAlert).toHaveBeenCalledWith({ title, message: "Workspace folder is not trusted." }));
    expect(onRefresh).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("keeps the directory when the second confirmation is cancelled", async () => {
    const onRefresh = vi.fn();
    const onClose = vi.fn();
    mocks.showConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    mocks.deletePath.mockResolvedValueOnce({
      needsConfirmation: true,
      path: "C:/repo/vendor",
      entryCount: 51,
    });

    render(
      <FileContextMenu
        menu={{ path: "C:/repo/vendor", isDir: true, x: 0, y: 0 }}
        workingDirectory="C:/repo"
        onRefresh={onRefresh}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));

    await waitFor(() => expect(mocks.showConfirm).toHaveBeenCalledTimes(2));
    expect(mocks.deletePath).toHaveBeenCalledTimes(1);
    expect(mocks.deletePath).toHaveBeenCalledWith("C:/repo/vendor", true, false);
    expect(onRefresh).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it.each([false, true])("shows the IPC failure when deletion fails after large-directory confirmation=%s", async (largeDirectory) => {
    const onRefresh = vi.fn();
    const onClose = vi.fn();
    mocks.showConfirm.mockResolvedValue(true);
    if (largeDirectory) {
      mocks.deletePath.mockResolvedValueOnce({ needsConfirmation: true, path: "C:/repo/vendor", entryCount: 51 });
    }
    mocks.deletePath.mockRejectedValueOnce(new Error("Path targets a protected path and cannot be modified."));
    render(
      <FileContextMenu
        menu={{ path: "C:/repo/vendor", isDir: true, x: 0, y: 0 }}
        workingDirectory="C:/repo" onRefresh={onRefresh} onClose={onClose}
      />,
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    await waitFor(() => expect(mocks.showAlert).toHaveBeenCalledWith({
      title: "删除失败", message: "Path targets a protected path and cannot be modified.",
    }));
    expect(onRefresh).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("offers the editor only for editable text files", () => {
    const common = { workingDirectory: "C:/repo", onRefresh: vi.fn(), onClose: vi.fn() };
    const { unmount } = render(
      <FileContextMenu menu={{ path: "src/main.py", isDir: false, x: 0, y: 0 }} {...common} />,
    );
    expect(screen.getByRole("menuitem", { name: "在编辑器中打开" })).toBeTruthy();
    unmount();

    render(
      <FileContextMenu menu={{ path: "paper_draft.docx", isDir: false, x: 0, y: 0 }} {...common} />,
    );
    expect(screen.queryByRole("button", { name: "在编辑器中打开" })).toBeNull();
    expect(screen.queryByRole("button", { name: "在预览面板中打开" })).toBeNull();
  });

  it.each([false, true])("preserves unsaved descendants when a directory rename settles in an inactive workspace=%s", async (switchWorkspace) => {
    let finishRename!: () => void;
    mocks.showPrompt.mockResolvedValueOnce("renamed");
    mocks.renameWorkspacePath.mockImplementationOnce(() => new Promise<void>((resolve) => { finishRename = resolve; }));
    const draft = { id: "editor-fixture-1", path: "src/main.ts", content: "unsaved", original: "disk", contentHash: "disk hash", loading: false };
    useAppStore.setState({
      editorTabs: [draft, { ...draft, id: "child-buffer", path: "src/nested/child.ts" }, { ...draft, id: "unrelated-buffer", path: "src-other/keep.ts" }],
      activeTabPath: draft.path, activeEditorPath: draft.path,
    });
    const onRefresh = vi.fn();
    render(<FileContextMenu menu={{ path: "C:/repo/src", isDir: true, x: 0, y: 0 }} workingDirectory="C:/repo" onRefresh={onRefresh} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名…" }));
    await waitFor(() => expect(mocks.renameWorkspacePath).toHaveBeenCalledWith("C:/repo/src", "C:/repo/renamed", "C:/repo"));
    if (switchWorkspace) act(() => {
      useAppStore.getState().setWorkingDirectory("C:/other");
      useAppStore.setState({ editorTabs: [{ ...draft, id: "other-workspace-buffer", content: "other workspace draft" }], activeTabPath: draft.path });
    });
    await act(async () => finishRename());
    if (switchWorkspace) {
      expect(useAppStore.getState().editorTabs[0]).toMatchObject({ path: "src/main.ts", content: "other workspace draft" });
      act(() => useAppStore.getState().setWorkingDirectory("C:/repo"));
    }
    const state = useAppStore.getState();
    expect(state.editorTabs.map((tab) => tab.path)).toEqual(["renamed/main.ts", "renamed/nested/child.ts", "src-other/keep.ts"]);
    expect(state.editorTabs[0]).toMatchObject({ content: "unsaved", original: "disk", contentHash: "disk hash", loading: false });
    expect(state.activeTabPath).toBe("renamed/main.ts");
    expect(state.activeEditorPath).toBe("renamed/main.ts");
    await flushEditorDrafts();
    expect(cachedEditorWorkspaceIndex("c:/repo")?.paths).toEqual(["renamed/main.ts", "renamed/nested/child.ts", "src-other/keep.ts"]);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("recovers a cold v2 directory draft before renaming, with a workspace switch during recovery=%s", async (switchDuringRecovery) => {
    const draft = { id: "cold-draft", path: "src/main.ts", content: "cold unsaved", original: "disk", loading: false };
    useAppStore.setState({ editorTabs: [draft], activeTabPath: draft.path, activeEditorPath: draft.path });
    await flushEditorDrafts();
    await resetEditorDraftStorageForTests(true);
    clearEditorWorkspaceBufferCacheForTests();
    // A fresh renderer has no in-memory tabs or localStorage index for this root.
    useAppStore.setState({ workingDirectory: "C:/cold-start", editorTabs: [], activeTabPath: null, activeEditorPath: null });
    await flushEditorDrafts();
    expect(localStorage.getItem("minicode.editor.tabs:c:/repo")).toBeNull();
    expect(cachedEditorWorkspaceIndex("c:/repo")).toBeUndefined();
    let resume!: () => void;
    let observed!: () => void;
    const released = new Promise<void>((resolve) => { resume = resolve; });
    const reading = new Promise<void>((resolve) => { observed = resolve; });
    const getAll = IDBIndex.prototype.getAll;
    const read = vi.spyOn(IDBIndex.prototype, "getAll").mockImplementationOnce(function (...args) {
      const request = getAll.apply(this, args);
      Object.defineProperty(request, "onsuccess", { set(callback) {
        request.addEventListener("success", (event) => { observed(); void released.then(() => callback.call(request, event)); });
      } });
      return request;
    });
    const onRefresh = vi.fn();
    mocks.showPrompt.mockResolvedValueOnce("renamed");
    mocks.renameWorkspacePath.mockResolvedValueOnce(undefined);
    try {
      act(() => useAppStore.getState().setWorkingDirectory("C:/repo"));
      await reading;
      expect(useAppStore.getState().editorTabs).toEqual([]);
      render(<FileContextMenu menu={{ path: "C:/repo/src", isDir: true, x: 0, y: 0 }} workingDirectory="C:/repo" onRefresh={onRefresh} onClose={vi.fn()} />);
      fireEvent.click(screen.getByRole("menuitem", { name: "重命名…" }));
      await waitFor(() => expect(mocks.showPrompt).toHaveBeenCalled());
      expect(mocks.renameWorkspacePath).not.toHaveBeenCalled();
      if (switchDuringRecovery) act(() => useAppStore.getState().setWorkingDirectory("C:/switched-while-recovering"));
      resume();
      await act(async () => {
        await restoreWorkspaceEditorDrafts("C:/repo");
        await flushEditorDrafts();
      });
      if (switchDuringRecovery) {
        expect(mocks.renameWorkspacePath).not.toHaveBeenCalled();
        expect(onRefresh).not.toHaveBeenCalled();
        expect(useAppStore.getState().workingDirectory).toBe("C:/switched-while-recovering");
        expect(editorStateForWorkspace("C:/repo").editorTabs).toEqual([expect.objectContaining({ path: "src/main.ts", content: "cold unsaved" })]);
      } else {
        await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
        await flushEditorDrafts();
        expect(mocks.renameWorkspacePath).toHaveBeenCalledWith("C:/repo/src", "C:/repo/renamed", "C:/repo");
        expect(useAppStore.getState().editorTabs).toEqual([expect.objectContaining({ path: "renamed/main.ts", content: "cold unsaved", original: "disk" })]);
      }
      await resetEditorDraftStorageForTests(true);
      clearEditorWorkspaceBufferCacheForTests();
      const saved = await loadEditorDrafts("c:/repo", [], "minicode.editor.drafts:c:/repo");
      const expectedPath = switchDuringRecovery ? "src/main.ts" : "renamed/main.ts";
      expect([...saved.keys()]).toEqual([expectedPath]);
      expect(saved.get(expectedPath)?.content).toBe("cold unsaved");
      expect(cachedEditorWorkspaceIndex("c:/repo")?.paths).toEqual([expectedPath]);
    } finally {
      resume();
      read.mockRestore();
      await flushEditorDrafts();
    }
  });

  it("keeps the original buffer and presents the server's rename error", async () => {
    mocks.showPrompt.mockResolvedValueOnce("exists.ts");
    mocks.renameWorkspacePath.mockRejectedValueOnce(new Error("Target already exists: exists.ts"));
    const tab = { id: "editor-fixture-2", path: "before.ts", content: "unsaved", original: "disk", loading: false };
    useAppStore.setState({ editorTabs: [tab], activeTabPath: tab.path });
    const onRefresh = vi.fn();
    render(<FileContextMenu menu={{ path: "C:/repo/before.ts", isDir: false, x: 0, y: 0 }} workingDirectory="C:/repo" onRefresh={onRefresh} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名…" }));
    await waitFor(() => expect(mocks.showAlert).toHaveBeenCalledWith({ title: "重命名失败", message: "Target already exists: exists.ts" }));
    expect(useAppStore.getState().editorTabs).toEqual([tab]);
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it("synchronizes workspaceOwner.path_uri for renamed files and directory descendants without touching siblings", async () => {
    mocks.showPrompt.mockResolvedValueOnce("second-renamed.ts");
    mocks.renameWorkspacePath.mockResolvedValueOnce({
      path: "second-renamed.ts",
      path_uri: "file:///C:/repo/second-renamed.ts",
      session_id: "sess-a",
      conversation_id: "conv-a",
      environment_id: "local",
      is_dir: false,
    });
    useAppStore.setState({
      editorTabs: [{
        id: "tab-file",
        path: "created.ts",
        content: "R26_NEW_DIRTY_",
        original: "R26_CLEAN_BASELINE",
        contentHash: "hash-1",
        loading: false,
        workspaceOwner: {
          session_id: "sess-a",
          conversation_id: "conv-a",
          environment_id: "local",
          path_uri: "file:///C:/repo/created.ts",
        },
      }],
      activeTabPath: "created.ts",
      activeEditorPath: "created.ts",
    });
    const onRefresh = vi.fn();
    const { unmount } = render(<FileContextMenu menu={{ path: "C:/repo/created.ts", isDir: false, x: 0, y: 0 }} workingDirectory="C:/repo" onRefresh={onRefresh} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名…" }));
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    unmount();
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({
      path: "second-renamed.ts",
      content: "R26_NEW_DIRTY_",
      original: "R26_CLEAN_BASELINE",
      contentHash: "hash-1",
      workspaceOwner: {
        session_id: "sess-a",
        conversation_id: "conv-a",
        environment_id: "local",
        path_uri: "file:///C:/repo/second-renamed.ts",
      },
    });

    // Directory rename with undefined response still rebases child URIs without leaving old path_uri behind.
    mocks.showPrompt.mockResolvedValueOnce("lib");
    mocks.renameWorkspacePath.mockResolvedValueOnce(undefined);
    useAppStore.setState({
      editorTabs: [
        {
          id: "child-1",
          path: "src/sub/child.ts",
          content: "dirty-child",
          original: "clean-child",
          contentHash: "hash-child",
          loading: false,
          workspaceOwner: { session_id: "sess-a", conversation_id: "conv-a", path_uri: "file:///C:/repo/src/sub/child.ts" },
        },
        {
          id: "sibling-1",
          path: "src-other/keep.ts",
          content: "keep",
          original: "keep",
          loading: false,
          workspaceOwner: { session_id: "sess-a", conversation_id: "conv-a", path_uri: "file:///C:/repo/src-other/keep.ts" },
        },
      ],
      activeTabPath: "src/sub/child.ts",
    });
    render(<FileContextMenu menu={{ path: "C:/repo/src", isDir: true, x: 0, y: 0 }} workingDirectory="C:/repo" onRefresh={onRefresh} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名…" }));
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(2));
    expect(useAppStore.getState().editorTabs[0].workspaceOwner?.path_uri).toBe("file:///C:/repo/lib/sub/child.ts");
    expect(useAppStore.getState().editorTabs[1].workspaceOwner?.path_uri).toBe("file:///C:/repo/src-other/keep.ts");
  });

  it.each([
    {
      label: "browser POSIX relative path",
      desktopMode: false,
      workingDirectory: "/tmp/minicode-ws",
      menuPath: "source/moved.txt",
      expectedAbsolute: "/tmp/minicode-ws/source/moved.txt",
      expectedRelative: "source/moved.txt",
    },
    {
      label: "browser POSIX workspace root '.'",
      desktopMode: false,
      workingDirectory: "/tmp/minicode-ws/",
      menuPath: ".",
      expectedAbsolute: "/tmp/minicode-ws",
      expectedRelative: ".",
    },
    {
      label: "desktop absolute POSIX path",
      desktopMode: true,
      workingDirectory: "/tmp/minicode-ws",
      menuPath: "/tmp/minicode-ws/source/moved.txt",
      expectedAbsolute: "/tmp/minicode-ws/source/moved.txt",
      expectedRelative: "source/moved.txt",
    },
    {
      label: "Windows relative path with backslash root",
      desktopMode: false,
      workingDirectory: "C:\\repo",
      menuPath: "src/main.ts",
      expectedAbsolute: "C:/repo/src/main.ts",
      expectedRelative: "src/main.ts",
    },
    {
      label: "desktop absolute Windows path",
      desktopMode: true,
      workingDirectory: "C:/repo",
      menuPath: "C:/repo/src/main.ts",
      expectedAbsolute: "C:/repo/src/main.ts",
      expectedRelative: "src/main.ts",
    },
  ])("FE-EDITOR-TREE-COPY-ABSOLUTE-PATH: copies distinct absolute vs relative paths ($label)", async ({
    desktopMode,
    workingDirectory,
    menuPath,
    expectedAbsolute,
    expectedRelative,
  }) => {
    mocks.isDesktop.mockReturnValue(desktopMode);
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const { unmount } = render(
      <FileContextMenu
        menu={{ path: menuPath, isDir: false, x: 0, y: 0 }}
        workingDirectory={workingDirectory}
        onRefresh={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "复制路径" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expectedAbsolute));
    unmount();

    writeText.mockClear();
    render(
      <FileContextMenu
        menu={{ path: menuPath, isDir: false, x: 0, y: 0 }}
        workingDirectory={workingDirectory}
        onRefresh={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "复制相对路径" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expectedRelative));
  });

  it("tags the portaled explorer context menu with the editor-scoped menu surface class", () => {
    render(
      <FileContextMenu
        menu={{ path: "src/app.ts", isDir: false, x: 10, y: 10 }}
        workingDirectory="C:/repo"
        onRefresh={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const menu = screen.getByRole("menu");
    expect(menu.classList.contains("mc-editor-menu-surface")).toBe(true);
  });

  it("exposes batch open, copy paths, and batch delete actions for multi-selected items", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onDeleteSelected = vi.fn();
    const openEditorFile = vi.fn();
    const originalOpen = useAppStore.getState().openEditorFile;
    useAppStore.setState({ openEditorFile });
    try {
      const common = {
        menu: { path: "src/a.ts", isDir: false, selectedPaths: ["src/a.ts", "src/b.ts", "src/dir"], x: 10, y: 10 },
        workingDirectory: "C:/repo",
        onRefresh: vi.fn(),
        onDeleteSelected,
        isDirPath: (path: string) => path === "src/dir",
        onClose: vi.fn(),
      };
      const first = render(<FileContextMenu {...common} />);
      fireEvent.click(screen.getByRole("menuitem", { name: "在编辑器中打开 (2)" }));
      expect(openEditorFile).toHaveBeenCalledTimes(2);
      expect(openEditorFile).toHaveBeenNthCalledWith(1, "src/a.ts", "a.ts", { exact: true, preview: false });
      expect(openEditorFile).toHaveBeenNthCalledWith(2, "src/b.ts", "b.ts", { exact: true, preview: false });
      first.unmount();

      const second = render(<FileContextMenu {...common} />);
      fireEvent.click(screen.getByRole("menuitem", { name: "复制路径 (3)" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("C:/repo/src/a.ts\nC:/repo/src/b.ts\nC:/repo/src/dir"));
      second.unmount();

      writeText.mockClear();
      const third = render(<FileContextMenu {...common} />);
      fireEvent.click(screen.getByRole("menuitem", { name: "复制相对路径 (3)" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("src/a.ts\nsrc/b.ts\nsrc/dir"));
      third.unmount();

      render(<FileContextMenu {...common} />);
      fireEvent.click(screen.getByRole("menuitem", { name: "删除 (3)" }));
      expect(onDeleteSelected).toHaveBeenCalledTimes(1);
    } finally {
      useAppStore.setState({ openEditorFile: originalOpen });
    }
  });

  it("TREE-12: marks all open child editor tabs externalChanged after deleting a directory", async () => {
    mocks.showConfirm.mockResolvedValueOnce(true);
    mocks.deletePath.mockResolvedValueOnce({ deleted: true, path: "C:/repo/src", is_dir: true });
    useAppStore.setState({
      editorTabs: [
        { id: "t1", path: "src/main.ts", content: "dirty", original: "orig", loading: false, externalChanged: false },
        { id: "t2", path: "src/nested/sub.ts", content: "sub", original: "sub", loading: false, externalChanged: false },
        { id: "t3", path: "src-other/keep.ts", content: "keep", original: "keep", loading: false, externalChanged: false },
      ],
      activeTabPath: "src/main.ts",
      activeEditorPath: "src/main.ts",
    });

    const onRefresh = vi.fn();
    render(
      <FileContextMenu
        menu={{ path: "C:/repo/src", isDir: true, x: 0, y: 0 }}
        workingDirectory="C:/repo"
        onRefresh={onRefresh}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));

    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    const tabs = useAppStore.getState().editorTabs;
    expect(tabs.find((t) => t.path === "src/main.ts")?.externalChanged).toBe(true);
    expect(tabs.find((t) => t.path === "src/nested/sub.ts")?.externalChanged).toBe(true);
    expect(tabs.find((t) => t.path === "src-other/keep.ts")?.externalChanged).toBe(false);
  });
});
