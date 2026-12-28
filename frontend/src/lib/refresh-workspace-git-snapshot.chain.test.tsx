/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { bindWorkspaceOwnerRuntime } from "../protocol/workspace-owner";
import { GitDelivery } from "../panels/GitDelivery";
import { GitBranchSwitcherModal } from "../overlays/GitBranchSwitcherModal";
import { PullRequestsModal } from "../overlays/PullRequestsModal";
import { captureWorkspaceGitRefreshOwner, refreshWorkspaceGitSnapshot } from "./refresh-workspace-git-snapshot";

const feedback = vi.hoisted(() => ({ toast: vi.fn(), confirm: vi.fn() }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: feedback.toast }));
vi.mock("../overlays/DialogService", () => ({ showConfirm: feedback.confirm }));
const ROOT = "/fixture/manual-git";
const originalActions = {
  requestGitChanges: useAppStore.getState().requestGitChanges,
  invalidateGitOverview: useAppStore.getState().invalidateGitOverview,
  bumpFileTreeVersion: useAppStore.getState().bumpFileTreeVersion,
};
const request = vi.fn(), invalidate = vi.fn(), bump = vi.fn();
let runtime = { session_id: "session-A", conversation_id: "A", workspace_root: ROOT };
let pending: Array<{ url: URL; init: RequestInit; resolve: (response: Response) => void }> = [];
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json" },
});
const status = { is_git_repo: true, branch: "refreshed-A", modified: [], staged: [], untracked: [] };
const selectB = (workingDirectory = ROOT) => {
  runtime = { ...runtime, conversation_id: "B", workspace_root: workingDirectory };
  useAppStore.setState({ conversationId: "B", workingDirectory,
    workspaceGit: { isGitRepo: true, branch: "selected-B", currentPath: workingDirectory, isWorktree: false } });
};

beforeEach(() => {
  localStorage.clear(); pending = []; request.mockClear(); invalidate.mockClear(); bump.mockClear();
  feedback.toast.mockClear(); feedback.confirm.mockReset(); feedback.confirm.mockResolvedValue(true);
  runtime = { session_id: "session-A", conversation_id: "A", workspace_root: ROOT };
  useAppStore.setState({ workingDirectory: ROOT, conversationId: "A", pendingConversationSwitchId: null,
    pendingConversationCreateId: null, isConnected: true, conversations: [{ id: "A", title: "A", updatedAt: "now", environment: "local", executionCwd: ROOT }],
    workspaceGit: { isGitRepo: true, branch: "initial-A", currentPath: ROOT, isWorktree: true, mainRepoPath: "/main", worktreeCount: 3 },
    requestGitChanges: request, invalidateGitOverview: invalidate, bumpFileTreeVersion: bump });
  bindWorkspaceOwnerRuntime(() => runtime);
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => new Promise<Response>(resolve => {
    pending.push({ url: new URL(String(input)), init, resolve });
  })));
});
afterEach(() => {
  cleanup(); vi.unstubAllGlobals(); bindWorkspaceOwnerRuntime(() => undefined);
  useAppStore.setState(originalActions);
});

describe("manual Git refresh transport and selection ownership", () => {
  it.each(["different-root", "same-root", "round-trip", "session", "pending", "executor"])("retires %s without writing or invalidating the new selection", async change => {
    const result = refreshWorkspaceGitSnapshot(ROOT, { invalidateFiles: true });
    expect(pending).toHaveLength(1);
    expect(pending[0].url.searchParams.get("conversation_id")).toBe("A");
    expect(pending[0].url.searchParams.get("session_id")).toBe("session-A");
    if (change === "different-root") selectB("/fixture/other");
    if (change === "same-root") selectB();
    if (change === "round-trip") {
      selectB(); runtime = { ...runtime, conversation_id: "A" };
      useAppStore.setState({ conversationId: "A" });
    }
    if (change === "session") runtime = { ...runtime, session_id: "session-B" };
    if (change === "pending") useAppStore.setState({ pendingConversationSwitchId: "B" });
    if (change === "executor") useAppStore.setState({ conversations: [{ id: "A", title: "A", updatedAt: "now", environment: "remote", executionCwd: "/remote" }] });
    const before = useAppStore.getState().workspaceGit;
    pending[0].resolve(response(status));
    expect(await result).toBe(false);
    expect(useAppStore.getState().workspaceGit).toBe(before);
    expect(request).not.toHaveBeenCalled(); expect(invalidate).not.toHaveBeenCalled(); expect(bump).not.toHaveBeenCalled();
  });

  it("accepts current results and preserves topology refreshed by the same owner", async () => {
    const result = refreshWorkspaceGitSnapshot(ROOT, { invalidateFiles: true });
    useAppStore.setState({ workspaceGit: { ...useAppStore.getState().workspaceGit!, worktreeCount: 7 },
      conversations: [{ id: "A", title: "Renamed while refreshing", updatedAt: "later", environment: "local", executionCwd: ROOT }] });
    pending[0].resolve(response(status));
    expect(await result).toBe(true);
    expect(useAppStore.getState().workspaceGit).toMatchObject({ branch: "refreshed-A", isGitRepo: true, currentPath: ROOT, isWorktree: true, mainRepoPath: "/main", worktreeCount: 7 });
    expect(request).toHaveBeenCalledOnce(); expect(invalidate).toHaveBeenCalledWith(ROOT); expect(bump).toHaveBeenCalledOnce();
  });

  it("does not copy topology from a different root or invent a branch for a non-repository", async () => {
    useAppStore.setState({ workspaceGit: { isGitRepo: true, branch: "foreign", isWorktree: true, currentPath: "/foreign", mainRepoPath: "/foreign-main" } });
    const result = refreshWorkspaceGitSnapshot(ROOT);
    pending[0].resolve(response({ ...status, is_git_repo: false, branch: "" }));
    expect(await result).toBe(true);
    expect(useAppStore.getState().workspaceGit).toMatchObject({ isGitRepo: false, branch: "", isWorktree: false, currentPath: ROOT });
    expect(useAppStore.getState().workspaceGit?.mainRepoPath).toBeUndefined();
  });

  it.each([false, true])("drops a stale transport error, fallback=%s", async ignoreError => {
    const result = refreshWorkspaceGitSnapshot(ROOT, { ignoreError, invalidateFiles: true });
    selectB(); pending[0].resolve(response({ detail: "old request failed" }, 502));
    expect(await result).toBe(false);
    expect(request).not.toHaveBeenCalled(); expect(invalidate).not.toHaveBeenCalled();
  });

  it("keeps the current error contract and only applies an explicitly requested fallback", async () => {
    const failed = refreshWorkspaceGitSnapshot(ROOT);
    const rejected = expect(failed).rejects.toThrow("current failure");
    pending[0].resolve(response({ detail: "current failure" }, 502)); await rejected;
    expect(request).not.toHaveBeenCalled();
    const fallback = refreshWorkspaceGitSnapshot(ROOT, { ignoreError: true, invalidateFiles: true });
    pending[1].resolve(response({ detail: "current failure" }, 502));
    expect(await fallback).toBe(true); expect(request).toHaveBeenCalledOnce(); expect(invalidate).toHaveBeenCalledWith(ROOT);
  });

  it("rejects an operation owner captured before confirmation without sending another request", async () => {
    const captured = captureWorkspaceGitRefreshOwner(ROOT);
    selectB();
    expect(await refreshWorkspaceGitSnapshot(ROOT, { captured, invalidateFiles: true })).toBe(false);
    expect(pending).toHaveLength(0); expect(request).not.toHaveBeenCalled();
  });
});

describe("public manual Git buttons", () => {
  it.each([200, 502])("branch creation refresh ignores a late response after same-directory chat switch, HTTP %s", async code => {
    const changed = vi.fn(), closed = vi.fn();
    render(<GitBranchSwitcherModal workspaceRoot={ROOT} initialMode="create" onChanged={changed} onClose={closed} />);
    await waitFor(() => expect(pending).toHaveLength(3));
    await act(async () => {
      for (const operation of pending) operation.resolve(response(operation.url.pathname.endsWith("/branches")
        ? { branches: ["initial-A"], current_branch: "initial-A" }
        : operation.url.pathname.endsWith("/delivery")
          ? { is_git_repo: true, branch: "initial-A", registration_id: "registration-A" }
          : { is_git_repo: true, current_path: ROOT, worktrees: [] }));
    });
    fireEvent.change(screen.getByRole("textbox", { name: "新分支名称" }), { target: { value: "codex/new" } });
    fireEvent.click(screen.getByRole("button", { name: "创建并检出", exact: true }));
    await waitFor(() => expect(pending).toHaveLength(4));
    await act(async () => pending[3].resolve(response({ ok: true })));
    await waitFor(() => expect(pending).toHaveLength(5));
    expect(pending[4].url.pathname).toBe("/api/workspace/git/status");
    expect(pending[4].url.searchParams.get("conversation_id")).toBe("A");
    expect(pending[4].url.searchParams.get("session_id")).toBe("session-A");
    act(() => selectB());
    await act(async () => pending[4].resolve(response(code === 200 ? status : { detail: "old failure" }, code)));
    await waitFor(() => expect(screen.getByRole("button", { name: "创建并检出", exact: true }).hasAttribute("disabled")).toBe(false));
    expect(useAppStore.getState().workspaceGit?.branch).toBe("selected-B");
    expect(pending).toHaveLength(5); expect(changed).not.toHaveBeenCalled(); expect(closed).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled(); expect(invalidate).not.toHaveBeenCalled(); expect(bump).not.toHaveBeenCalled();
    expect(feedback.toast).not.toHaveBeenCalled();
  });

  it("GitDelivery push retires the delivery read before confirmation and POST when the chat changes", async () => {
    const preferences = {
      branch_prefix: "codex/",
      always_force_push: false,
      create_draft_pull_requests: true,
      pull_request_merge_method: "merge" as const,
      commit_instructions: "",
      pull_request_instructions: "",
    };
    const delivery = (branch: string, conversation_id: string) => ({
      is_git_repo: true,
      branch,
      repo_root: ROOT,
      remotes: ["origin"],
      upstream: `origin/${branch}`,
      commits: [],
      detached: false,
      registration_id: `reg-${conversation_id}`,
      environment_id: "local",
      conversation_id,
      preferences,
    });
    render(<GitDelivery workspaceRoot={ROOT} stagedCount={0} onChanged={request} />);
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(pending[0].url.pathname).toBe("/api/workspace/git/delivery");
    expect(pending[0].url.searchParams.get("conversation_id")).toBe("A");
    expect(pending[0].url.searchParams.get("session_id")).toBe("session-A");
    act(() => selectB());
    await waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[0].init.signal?.aborted).toBe(true);
    expect(pending[1].url.searchParams.get("conversation_id")).toBe("B");
    await act(async () => pending[0].resolve(response(delivery("initial-A", "A"))));
    await act(async () => {});
    expect(screen.queryByText(/initial-A/)).toBeNull();
    expect(feedback.confirm).not.toHaveBeenCalled();
    expect(pending.filter((item) => item.init.method === "POST")).toHaveLength(0);
    expect(request).not.toHaveBeenCalled(); expect(feedback.toast).not.toHaveBeenCalled();

    // Live chat B delivery read succeeds and gates Push behind confirmation for selected-B.
    feedback.confirm.mockResolvedValueOnce(false);
    await act(async () => pending[1].resolve(response(delivery("selected-B", "B"))));
    fireEvent.click(screen.getByText("分支与推送", { selector: "summary" }));
    fireEvent.click(screen.getByRole("button", { name: "推送", exact: true }));
    await waitFor(() => expect(feedback.confirm).toHaveBeenCalledWith(expect.objectContaining({
      message: "将 selected-B 推送到 origin。",
    })));
    expect(pending.filter((item) => item.init.method === "POST")).toHaveLength(0);
  });

  it("branch creation does not refresh or notify the new chat after its POST resolves", async () => {
    const changed = vi.fn(), closed = vi.fn();
    render(<GitBranchSwitcherModal workspaceRoot={ROOT} initialMode="create" onChanged={changed} onClose={closed} />);
    await waitFor(() => expect(pending).toHaveLength(3));
    await act(async () => {
      for (const operation of pending) operation.resolve(response(operation.url.pathname.endsWith("/branches")
        ? { branches: ["initial-A"], current_branch: "initial-A" }
        : operation.url.pathname.endsWith("/delivery")
          ? { is_git_repo: true, branch: "initial-A", registration_id: "registration-A" }
          : { is_git_repo: true, current_path: ROOT, worktrees: [] }));
    });
    fireEvent.change(screen.getByRole("textbox", { name: "新分支名称" }), { target: { value: "codex/new" } });
    fireEvent.click(screen.getByRole("button", { name: "创建并检出", exact: true }));
    await waitFor(() => expect(pending).toHaveLength(4));
    expect(pending[3].url.searchParams.get("conversation_id")).toBe("A");
    act(() => selectB());
    await act(async () => pending[3].resolve(response({ ok: true })));
    await act(async () => {});
    expect(pending).toHaveLength(4); expect(changed).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled(); expect(invalidate).not.toHaveBeenCalled(); expect(bump).not.toHaveBeenCalled();
    expect(feedback.toast).not.toHaveBeenCalled();
  });

  it("PR checkout does not refresh or invalidate the new same-directory chat", async () => {
    render(<PullRequestsModal open onClose={vi.fn()} />);
    await waitFor(() => expect(pending).toHaveLength(1));
    const item = { number: 17, title: "Fixture", headRefName: "pr-A", baseRefName: "main", state: "OPEN", isDraft: false, url: "", author: { login: "fixture" } };
    await act(async () => pending[0].resolve(response({ available: true, eligible: true, authenticated: true, items: [item] })));
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => pending[1].resolve(response({ ...item, body: "", comments: [], files: [], reviews: [] })));
    fireEvent.click(screen.getByRole("button", { name: "检出分支", exact: true }));
    await waitFor(() => expect(pending).toHaveLength(3));
    expect(pending[2].url.searchParams.get("conversation_id")).toBe("A");
    act(() => selectB());
    await act(async () => pending[2].resolve(response({ ok: true, number: 17, output: "" })));
    await act(async () => {});
    expect(pending).toHaveLength(3); expect(useAppStore.getState().workspaceGit?.branch).toBe("selected-B");
    expect(request).not.toHaveBeenCalled(); expect(invalidate).not.toHaveBeenCalled(); expect(bump).not.toHaveBeenCalled();
    expect(feedback.toast).not.toHaveBeenCalled();
  });
});
