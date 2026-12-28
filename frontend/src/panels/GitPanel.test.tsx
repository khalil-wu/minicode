/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { GitPanel } from "./GitPanel";
import { handleDiffEvent } from "../chat/diff-events";

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  worktree: vi.fn(),
  diff: vi.fn(),
  remove: vi.fn(),
  command: vi.fn(),
  confirm: vi.fn(),
  alert: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("../protocol/workspace", () => ({
  fetchWorkspaceGitStatus: mocks.status,
  fetchWorkspaceGitWorktree: mocks.worktree,
  fetchWorkspaceGitDiff: mocks.diff,
  removeWorkspaceGitWorktree: mocks.remove,
}));
vi.mock("../protocol/ws-outbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/ws-outbox")>(),
  sendClientCommandAwaitResult: mocks.command,
  commandResultSucceeded: (event: { level: string }) => event.level === "success",
}));
vi.mock("../overlays/DialogService", () => ({ showConfirm: mocks.confirm, showAlert: mocks.alert }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: mocks.toast }));
vi.mock("./GitDelivery", () => ({ GitDelivery: () => null }));

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

const root = "C:\\repo-a";
const linked = "C:\\repo-linked";
const status = (files = ["tracked.txt"]) => ({ branch: "main", modified: files, staged: [], untracked: [] });
const worktree = (directory: string) => ({
  current_path: directory,
  worktrees: [
    { path: directory, branch: "main", is_current: true },
    { path: directory === linked ? root : linked, branch: "linked", is_current: false, is_isolated: true, can_remove: true },
  ],
});

describe("GitPanel workspace workflows", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    mocks.status.mockResolvedValue(status());
    mocks.worktree.mockImplementation(async (directory: string) => worktree(directory));
    mocks.diff.mockResolvedValue({ diff: "INITIAL_PATCH" });
    mocks.confirm.mockResolvedValue(true);
    useAppStore.setState({
      workingDirectory: root,
      workspaceGit: null,
      activeBottomTab: "git",
      conversationId: "git-conversation",
      conversations: [{ id: "git-conversation", title: "Git task", updatedAt: "2026-09-06T00:00:00Z", workspaceRoot: root }],
      editorTabs: [],
      activeTabPath: null,
      activeEditorPath: null,
      gitReviewRequest: null,
    });
  });

  afterEach(() => cleanup());

  it("does not mount repository actions or request an empty workspace", () => {
    useAppStore.setState({ workingDirectory: "" });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    try {
      render(<GitPanel />);
      expect(screen.getByText("尚未打开项目")).toBeTruthy();
      expect(screen.queryByRole("region", { name: "Git 交付" })).toBeNull();
      expect(mocks.status).not.toHaveBeenCalled();
      expect(mocks.worktree).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it("retains a hidden overview without fetching and refreshes only after activation", async () => {
    const { rerender } = render(<GitPanel active={false} />);
    expect(mocks.status).not.toHaveBeenCalled();
    expect(mocks.worktree).not.toHaveBeenCalled();
    rerender(<GitPanel active />);
    await screen.findByRole("button", { name: "已修改 tracked.txt" });
    expect(mocks.status).toHaveBeenCalledTimes(1);
    rerender(<GitPanel active={false} />);
    act(() => useAppStore.setState({ activeBottomTab: "budget", conversationId: "another-owner" }));
    expect(mocks.status).toHaveBeenCalledTimes(1);
    rerender(<GitPanel active />);
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(2));
  });

  it("treats ordinary folders as a normal state and detects Git after refresh", async () => {
    mocks.status.mockResolvedValueOnce({ is_git_repo: false, branch: "", modified: [], staged: [], untracked: [] });
    mocks.worktree.mockResolvedValueOnce({ is_git_repo: false, current_path: root, worktrees: [] });
    render(<GitPanel />);
    expect(await screen.findByText("当前文件夹未启用 Git")).toBeTruthy();
    expect(screen.queryByText("工作树干净")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "刷新 Git 状态" }));
    expect(await screen.findByRole("button", { name: "已修改 tracked.txt" })).toBeTruthy();
    expect(screen.queryByText("当前文件夹未启用 Git")).toBeNull();
    expect(mocks.diff).not.toHaveBeenCalled();
  });

  it("routes staged and working changes of the same file into the shared review with their range", async () => {
    mocks.status.mockResolvedValue({ ...status(), staged: ["tracked.txt"] });
    render(<GitPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "已暂存 tracked.txt" }));
    expect(useAppStore.getState().gitReviewRequest).toMatchObject({ path: "tracked.txt", section: "staged", workspaceRoot: root, conversationId: "git-conversation" });
    expect(useAppStore.getState().rightStackTab).toBe("diff");
    const stagedRequest = useAppStore.getState().gitReviewRequest?.id;
    fireEvent.click(screen.getByRole("button", { name: "已修改 tracked.txt" }));
    expect(useAppStore.getState().gitReviewRequest).toMatchObject({ path: "tracked.txt", section: "working", workspaceRoot: root });
    expect(useAppStore.getState().gitReviewRequest?.id).not.toBe(stagedRequest);
    expect(mocks.diff).not.toHaveBeenCalled();
  });

  it("clears the old project's files and ignores its late refresh", async () => {
    const oldStatus = deferred<ReturnType<typeof status>>();
    mocks.status.mockResolvedValueOnce(status(["old-project.txt"])).mockReturnValueOnce(oldStatus.promise).mockResolvedValue(status(["new-project.txt"]));
    render(<GitPanel />);
    await screen.findByRole("button", { name: "已修改 old-project.txt" });
    fireEvent.click(screen.getByRole("button", { name: "刷新 Git 状态" }));
    act(() => useAppStore.getState().setWorkingDirectory("C:\\repo-b"));
    expect(screen.queryByRole("button", { name: "已修改 old-project.txt" })).toBeNull();
    expect(await screen.findByRole("button", { name: "已修改 new-project.txt" })).toBeTruthy();
    await act(async () => { oldStatus.resolve(status(["late-old-project.txt"])); });
    expect(screen.queryByRole("button", { name: "已修改 late-old-project.txt" })).toBeNull();
  });

  it("reports repository request failures and recovers on refresh", async () => {
    mocks.status.mockRejectedValueOnce(new Error("Repository permission denied"));
    render(<GitPanel />);
    expect(await screen.findByText("Repository permission denied")).toBeTruthy();
    expect(screen.queryByText("工作树干净")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "刷新 Git 状态" }));
    expect(await screen.findByRole("button", { name: "已修改 tracked.txt" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("removes stale repository rows when a later refresh fails", async () => {
    mocks.status.mockResolvedValueOnce(status(["old.txt"])).mockRejectedValueOnce(new Error("Repository went offline"));
    render(<GitPanel />);
    expect(await screen.findByRole("button", { name: "已修改 old.txt" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "刷新 Git 状态" }));
    expect(await screen.findByText("Repository went offline")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "已修改 old.txt" })).toBeNull();
    expect(screen.getByText("Git 状态不可用")).toBeTruthy();
  });

  it("switches through the conversation activation command and waits for acknowledgement", async () => {
    const activation = deferred<{ type: string; command: string; level: string; message: string; data: { workspace_root: string } }>();
    mocks.command.mockReturnValueOnce(activation.promise);
    render(<GitPanel />);
    const buttons = await screen.findAllByRole("button", { name: "切换工作区" });
    fireEvent.click(buttons[1]);

    expect(mocks.command).toHaveBeenCalledWith({ type: "workspace.set", path: linked, permission_mode: expect.any(String) }, "workspace.set");
    expect(useAppStore.getState().workingDirectory).toBe(root);
    expect((screen.getByRole("button", { name: "移除隔离工作区" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      useAppStore.setState((state) => ({ conversations: [...state.conversations, { id: "new-worktree", title: "New chat", workspaceRoot: linked, updatedAt: "2026-09-10T00:00:00Z" }] }));
      useAppStore.getState().applyConversationSwitched({ conversationId: "new-worktree" });
      activation.resolve({ type: "command.result", command: "workspace.set", level: "success", message: "Activated", data: { workspace_root: linked } });
    });

    expect(useAppStore.getState().workingDirectory).toBe(linked);
    expect(mocks.status).toHaveBeenLastCalledWith(linked);
  });

  it("leaves the current workspace intact when activation fails", async () => {
    mocks.command.mockResolvedValueOnce({ level: "error", message: "Workspace initialization failed" });
    render(<GitPanel />);
    fireEvent.click((await screen.findAllByRole("button", { name: "切换工作区" }))[1]);

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("Workspace initialization failed", "error", 5000));
    expect(useAppStore.getState().workingDirectory).toBe(root);
    expect((screen.getByRole("button", { name: "移除隔离工作区" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("activates a remote worktree only from its new conversation and preserves visible and hidden drafts", async () => {
    const remoteRoot = "file:///executor/project";
    const remoteLinked = `${remoteRoot}/.minicode/worktrees/owned`;
    const hiddenRoot = "file:///executor/hidden-project";
    const draft = (path: string, content: string) => ({ id: path, path, content, original: "saved", loading: false, error: null });
    useAppStore.setState({ workingDirectory: remoteRoot, conversationId: "remote-old",
      conversations: [{ id: "remote-old", title: "Old remote task", workspaceRoot: remoteRoot, updatedAt: "2026-10-16T00:00:00Z" }],
      editorTabs: [draft("old.ts", "visible unsaved")], activeTabPath: "old.ts", activeEditorPath: "old.ts" });
    useAppStore.getState().setWorkingDirectory(hiddenRoot);
    useAppStore.setState({ editorTabs: [draft("hidden.ts", "hidden unsaved")], activeTabPath: "hidden.ts", activeEditorPath: "hidden.ts" });
    useAppStore.getState().setWorkingDirectory(remoteRoot);
    mocks.worktree.mockResolvedValue({ current_path: remoteRoot, worktrees: [
      { path: remoteRoot, branch: "main", is_current: true },
      { path: remoteLinked, branch: "owned", is_current: false, is_isolated: true, can_remove: true },
    ] });
    const activation = deferred<{ level: string; data: { conversation_id: string; workspace_root: string } }>();
    mocks.command.mockReturnValueOnce(activation.promise);
    render(<GitPanel />);
    fireEvent.click((await screen.findAllByRole("button", { name: "切换工作区" }))[1]);
    expect(mocks.command).toHaveBeenCalledWith({ type: "workspace.set", path: remoteLinked, permission_mode: expect.any(String) }, "workspace.set");
    expect(useAppStore.getState().workingDirectory).toBe(remoteRoot);
    expect(useAppStore.getState().editorTabs[0].content).toBe("visible unsaved");
    await act(async () => {
      useAppStore.setState((state) => ({ conversations: [...state.conversations,
        { id: "remote-new", title: "New worktree task", workspaceRoot: remoteLinked, updatedAt: "2026-10-16T01:00:00Z" }] }));
      useAppStore.getState().applyConversationSwitched({ conversationId: "remote-new" });
      activation.resolve({ level: "success", data: { conversation_id: "remote-new", workspace_root: remoteLinked } });
    });
    expect(useAppStore.getState()).toMatchObject({ conversationId: "remote-new", workingDirectory: remoteLinked });
    act(() => useAppStore.getState().applyConversationSwitched({ conversationId: "remote-old" }));
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ path: "old.ts", content: "visible unsaved", original: "saved" });
    act(() => useAppStore.getState().setWorkingDirectory(hiddenRoot));
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ path: "hidden.ts", content: "hidden unsaved", original: "saved" });
  });

  it("shows a rejected removal without losing the worktree", async () => {
    mocks.remove.mockRejectedValueOnce(new Error("Worktree has local changes"));
    render(<GitPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "移除隔离工作区" }));

    await waitFor(() => expect(mocks.alert).toHaveBeenCalledWith({ title: "移除失败", message: "Worktree has local changes" }));
    expect(screen.getByRole("button", { name: "移除隔离工作区" })).toBeTruthy();
    expect(useAppStore.getState().workingDirectory).toBe(root);
  });

  it("refreshes file groups automatically after accepted review actions while ignoring failed or foreign-workspace events", async () => {
    mocks.status
      .mockResolvedValueOnce({ branch: "main", modified: ["alpha.txt"], staged: [], untracked: ["new.txt"] })
      .mockResolvedValueOnce({ branch: "main", modified: [], staged: ["alpha.txt", "beta.txt", "new.txt"], untracked: [] })
      .mockResolvedValueOnce({ branch: "main", modified: ["alpha.txt", "beta.txt"], staged: [], untracked: ["new.txt"] })
      .mockResolvedValueOnce({ branch: "main", modified: [], staged: [], untracked: [] });

    render(<GitPanel />);
    expect(await screen.findByRole("button", { name: "已修改 alpha.txt" })).toBeTruthy();
    expect(mocks.status).toHaveBeenCalledTimes(1);

    // Foreign workspace stage-all and failed stage-all must not refresh current overview.
    act(() => {
      handleDiffEvent({ type: "diff.git_stage_all", ok: true, workspace_root: "C:\\other-repo", conversation_id: "git-conversation" } as never);
      handleDiffEvent({ type: "diff.git_stage_all", ok: false, message: "Stage failed", workspace_root: root, conversation_id: "git-conversation" } as never);
    });
    expect(mocks.status).toHaveBeenCalledTimes(1);

    // Stage all succeeds -> automatically switches rows to staged without manual refresh.
    act(() => {
      handleDiffEvent({ type: "diff.git_stage_all", ok: true, workspace_root: root, conversation_id: "git-conversation" } as never);
    });
    expect(await screen.findByRole("button", { name: "已暂存 alpha.txt" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "已暂存 beta.txt" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "已暂存 new.txt" })).toBeTruthy();
    expect(mocks.status).toHaveBeenCalledTimes(2);

    // Unstage all -> returns to working/untracked.
    act(() => {
      handleDiffEvent({ type: "diff.git_unstage_all", ok: true, workspace_root: root, conversation_id: "git-conversation" } as never);
    });
    expect(await screen.findByRole("button", { name: "已修改 beta.txt" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "已暂存 alpha.txt" })).toBeNull();
    expect(mocks.status).toHaveBeenCalledTimes(3);

    // Revert all -> shows clean working tree.
    act(() => {
      handleDiffEvent({ type: "diff.git_revert_all", ok: true, workspace_root: root, conversation_id: "git-conversation" } as never);
    });
    expect(await screen.findByText("工作树干净")).toBeTruthy();
    expect(mocks.status).toHaveBeenCalledTimes(4);
  });

  it("W8ED-03: splits Staged/Changes collapsible sections with inline stage/unstage actions and wide inline diff preview", async () => {
    mocks.status.mockResolvedValue({ branch: "main", staged: ["src/staged.ts"], modified: ["src/changed.ts"], untracked: [] });
    mocks.command.mockResolvedValue({ level: "success", message: "ok" });
    mocks.diff.mockResolvedValue({ diff: "@@ -1,1 +1,1 @@\n-old\n+new\n" });

    const { container } = render(<GitPanel />);
    const stagedBtn = await screen.findByRole("button", { name: "已暂存 src/staged.ts" });
    expect(stagedBtn.closest('[data-git-section="staged"]')).toBeTruthy();
    const changedBtn = screen.getByRole("button", { name: "已修改 src/changed.ts" });
    expect(changedBtn.closest('[data-git-section="changes"]')).toBeTruthy();

    // Compact 24px worktree row rendered without legacy 80px card
    expect(container.querySelectorAll(".mc-git-worktree-row").length).toBe(2);

    // Inline stage button sends diff.git_stage_file command with strict backend source="unstaged"
    fireEvent.click(screen.getByRole("button", { name: "暂存更改 src/changed.ts" }));
    await waitFor(() => {
      expect(mocks.command).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "diff.git_stage_file",
          path: "src/changed.ts",
          source: "unstaged",
          snapshot_generation: "standalone",
          workspace_root: root,
        }),
        "diff.git_stage_file",
        { silent: true },
      );
    });

    // Inline unstage button sends diff.git_unstage_file with source="staged"
    fireEvent.click(screen.getByRole("button", { name: "取消暂存更改 src/staged.ts" }));
    await waitFor(() => {
      expect(mocks.command).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "diff.git_unstage_file",
          path: "src/staged.ts",
          source: "staged",
          snapshot_generation: "standalone",
          workspace_root: root,
        }),
        "diff.git_unstage_file",
        { silent: true },
      );
    });

    // Selecting staged file + clicking inline diff passes source="staged" and extracts file patch from response.files
    mocks.diff.mockResolvedValueOnce({
      diff: "@@ ignored @@",
      files: [{ path: "src/staged.ts", patch: "@@ -1,1 +1,1 @@\n-before\n+staged-new\n" }],
    });
    fireEvent.click(stagedBtn);
    fireEvent.click(screen.getByRole("button", { name: "预览行内 Diff" }));
    expect(mocks.diff).toHaveBeenCalledWith(root, "src/staged.ts", "", "staged");
    const stagedDiffPreview = await screen.findByTestId("git-inline-diff-preview");
    expect(stagedDiffPreview.textContent).toContain("+staged-new");
    expect(stagedDiffPreview.querySelector('.mc-git-diff-line[data-kind="add"]')).toBeTruthy();

    // Selecting unstaged file + clicking inline diff passes source="unstaged"
    fireEvent.click(changedBtn);
    fireEvent.click(screen.getByRole("button", { name: "预览行内 Diff" }));
    expect(mocks.diff).toHaveBeenCalledWith(root, "src/changed.ts", "", "unstaged");
    const diffPreview = await screen.findByTestId("git-inline-diff-preview");
    expect(diffPreview.textContent).toContain("+new");
    expect(diffPreview.querySelector('.mc-git-diff-line[data-kind="add"]')).toBeTruthy();
  });

  it("W10FW6-01: binds conversation_id and live snapshot_generation for remote file: executor URIs", async () => {
    const remoteUri = "file:///executor/remote-repo";
    useAppStore.setState({
      workingDirectory: remoteUri,
      conversationId: "remote-conv-1",
      conversations: [{ id: "remote-conv-1", title: "Remote", updatedAt: "2026-10-16T00:00:00Z", workspaceRoot: remoteUri }],
      gitChanges: {
        ...useAppStore.getState().gitChanges,
        workingTreeSnapshot: {
          conversationId: "remote-conv-1",
          workspaceRoot: remoteUri,
          environmentId: "env-ssh-1",
          cwdUri: remoteUri,
          source: "unstaged",
          generation: "gen-remote-42",
          hideWhitespace: false,
        },
      },
    });
    mocks.status.mockResolvedValue({ branch: "main", staged: [], modified: ["src/remote.ts"], untracked: [] });
    mocks.worktree.mockResolvedValue({ current_path: remoteUri, worktrees: [] });
    mocks.command.mockResolvedValue({ level: "success", message: "ok" });

    render(<GitPanel />);
    await screen.findByRole("button", { name: "已修改 src/remote.ts" });
    fireEvent.click(screen.getByRole("button", { name: "暂存更改 src/remote.ts" }));
    await waitFor(() => {
      expect(mocks.command).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "diff.git_stage_file",
          path: "src/remote.ts",
          source: "unstaged",
          conversation_id: "remote-conv-1",
          snapshot_generation: "gen-remote-42",
          environment_id: "env-ssh-1",
          cwd_uri: remoteUri,
          workspace_root: remoteUri,
        }),
        "diff.git_stage_file",
        { silent: true },
      );
    });
  });
});
