/* @vitest-environment jsdom */
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GitDelivery } from "./GitDelivery";
import { GitPanel } from "./GitPanel";
import { handleDiffEvent } from "../chat/diff-events";
import { useAppStore } from "../stores";
import { showConfirm } from "../overlays/DialogService";
import { bindWorkspaceOwnerRuntime } from "../protocol/workspace-owner";

vi.mock("../overlays/DialogService", () => ({ showConfirm: vi.fn(async () => false) }));
const localStatus = { is_git_repo: true, branch: "feature", repo_root: "C:/project", remotes: ["origin", "backup"], upstream: "origin/feature", commits: [], detached: false,
  preferences: { branch_prefix: "codex/", always_force_push: false, create_draft_pull_requests: true, pull_request_merge_method: "merge", commit_instructions: "", pull_request_instructions: "" } };
const github = { eligible: true, available: true, authenticated: false, host: "github.com", message: "尚未连接。" };
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  useAppStore.setState({ appMode: "cowork", workingDirectory: "C:/project", conversationId: null, settingsOpen: false, settingsTab: "general" });
  vi.stubGlobal("fetch", vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => new Response(JSON.stringify(
    init?.method === "POST" ? { message: "已提交。" } : { ...localStatus, github },
  ))));
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); bindWorkspaceOwnerRuntime(() => undefined); });
const renderDelivery = () => render(<GitDelivery workspaceRoot="C:/project" stagedCount={2} onChanged={() => {}} />);
const expandPR = () => fireEvent.click(screen.getByText("创建草稿 PR", { selector: "summary" }));

it("loads only while active and retains a hidden commit draft", async () => {
  const { rerender } = render(<GitDelivery workspaceRoot="C:/project" active={false} stagedCount={2} onChanged={() => {}} />);
  expect(fetch).not.toHaveBeenCalled();
  rerender(<GitDelivery workspaceRoot="C:/project" active stagedCount={2} onChanged={() => {}} />);
  await screen.findByText("验证 GitHub CLI：运行“gh auth login”");
  fireEvent.change(screen.getByRole("textbox", { name: "提交说明" }), { target: { value: "Keep the commit draft" } });
  rerender(<GitDelivery workspaceRoot="C:/project" active={false} stagedCount={2} onChanged={() => {}} refreshKey={1} />);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect((screen.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement).value).toBe("Keep the commit draft");
  rerender(<GitDelivery workspaceRoot="C:/project" active stagedCount={2} onChanged={() => {}} refreshKey={1} />);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect((screen.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement).value).toBe("Keep the commit draft");
});

it("keeps local commits and push available while GitHub authorization gates draft PR", async () => {
  renderDelivery();
  await screen.findByText("验证 GitHub CLI：运行“gh auth login”");
  fireEvent.change(screen.getByRole("textbox", { name: "提交说明" }), { target: { value: "Fix editor" } });
  expect((screen.getByRole("button", { name: "提交已暂存的 2 个文件" }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByText("分支与推送", { selector: "summary" }));
  expect((screen.getByRole("button", { name: "推送" }) as HTMLButtonElement).disabled).toBe(false);
  expandPR();
  expect((screen.getByRole("textbox", { name: "PR 标题" }) as HTMLInputElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "创建草稿 PR" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByRole("button", { name: "查看 GitHub 连接设置" })).toBeNull();
  expect(useAppStore.getState().settingsOpen).toBe(false);
  expect(showConfirm).not.toHaveBeenCalled();
  expect(vi.mocked(fetch).mock.calls.every(([, init]) => init?.method !== "POST")).toBe(true);
});

it.each([
  { state: { ...github, eligible: false, message: "当前仓库使用 GitLab 远端。" }, explanation: "当前仓库使用 GitLab 远端。" },
  { state: { ...github, authenticated: null, message: "GitHub 连接状态待确认。" }, explanation: "无法确认 GitHub 连接，请刷新 Git 状态。" },
  { state: { ...github, available: false }, explanation: "安装 GitHub CLI (gh) 以创建 PR" },
])("explains unsupported or unconfirmed GitHub state before draft entry: $explanation", async ({ state, explanation }) => {
  vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ...localStatus, github: state })));
  renderDelivery();
  await screen.findByText(explanation);
  expandPR();
  expect((screen.getByRole("textbox", { name: "PR 标题" }) as HTMLInputElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "创建草稿 PR" }) as HTMLButtonElement).disabled).toBe(true);
});

it("explains the missing CLI on the disabled Code Source Control pull request action", async () => {
  useAppStore.setState({ appMode: "code" });
  vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ...localStatus, github: { ...github, available: false } })));
  renderDelivery();
  await waitFor(() => expect(screen.getByRole("button", { name: "刷新 Git 状态" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
  const create = await screen.findByRole("menuitem", { name: "创建草稿 PR", exact: true });
  expect(create).toHaveProperty("disabled", true);
  expect(create.getAttribute("title")).toBe("安装 GitHub CLI (gh) 以创建 PR");
  expect(screen.queryByRole("menuitem", { name: "查看 GitHub 连接设置" })).toBeNull();
  expect(vi.mocked(fetch).mock.calls.every(([, init]) => init?.method !== "POST")).toBe(true);
});

it("uses the shared remote picker and preserves the selected push destination", async () => {
  renderDelivery();
  await screen.findByText("验证 GitHub CLI：运行“gh auth login”");
  fireEvent.click(screen.getByText("分支与推送", { selector: "summary" }));
  fireEvent.click(screen.getByRole("button", { name: "推送远端，当前：origin" }));
  fireEvent.click(screen.getByRole("option", { name: "backup" }));
  expect(screen.getByRole("button", { name: "推送远端，当前：backup" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "推送" }));
  await waitFor(() => expect(showConfirm).toHaveBeenCalledWith(expect.objectContaining({ message: "将 feature 推送到 backup。" })));
  expect(vi.mocked(fetch).mock.calls.every(([, init]) => init?.method !== "POST")).toBe(true);
});

it("requires the original confirmation even when GitHub is ready for a draft PR", async () => {
  vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ...localStatus, github: { ...github, authenticated: true } })));
  renderDelivery();
  await waitFor(() => expect(screen.queryByText("正在读取 GitHub 连接状态…")).toBeNull());
  expandPR();
  fireEvent.change(screen.getByRole("textbox", { name: "PR 标题" }), { target: { value: "Improve editor" } });
  expect((screen.getByRole("button", { name: "创建草稿 PR" }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "创建草稿 PR" }));
  await waitFor(() => expect(showConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: "创建草稿 PR", message: "从 feature 向 main 创建草稿 PR：\nImprove editor" })));
  expect(vi.mocked(fetch).mock.calls.every(([, init]) => init?.method !== "POST")).toBe(true);
});

const targetStatus = (conversation = "one", registration = "original") => ({ ...localStatus,
  session_id: "old-session", conversation_id: conversation, environment_id: "target", registration_id: registration,
  github: { ...github, remote: true, message: "请在所选设备连接 GitHub 后刷新。" } });
function targetOwner() {
  useAppStore.setState({ conversationId: "one" });
  bindWorkspaceOwnerRuntime(() => ({ session_id: "current-session", conversation_id: useAppStore.getState().conversationId ?? "", workspace_root: "C:/project" }));
}

it("keeps target GitHub authorization on the target device", async () => {
  targetOwner();
  vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(targetStatus())));
  renderDelivery();
  await screen.findByText("请在所选设备连接 GitHub 后刷新。");
  expect(screen.queryByRole("button", { name: "查看 GitHub 连接设置" })).toBeNull();
});

it("posts the accepted target registration and environment", async () => {
  targetOwner();
  vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(targetStatus())));
  const changed = vi.fn();
  render(<GitDelivery workspaceRoot="C:/project" stagedCount={2} onChanged={changed} />);
  await screen.findByText("请在所选设备连接 GitHub 后刷新。");
  fireEvent.change(screen.getByRole("textbox", { name: "提交说明" }), { target: { value: "目标提交\n\n真实正文" } });
  fireEvent.click(screen.getByRole("button", { name: "提交已暂存的 2 个文件" }));
  await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  const [url, init] = vi.mocked(fetch).mock.calls.find(([, options]) => options?.method === "POST")!;
  expect(new URL(String(url)).searchParams.get("environment_id")).toBe("target");
  expect(new URL(String(url)).searchParams.get("conversation_id")).toBe("one");
  expect(new URL(String(url)).searchParams.get("session_id")).toBe("current-session");
  expect(JSON.parse(String(init?.body))).toMatchObject({ message: "目标提交\n\n真实正文", expected_registration_id: "original", expected_branch: "feature" });
});

it("does not push after confirmation switches to another conversation at the same cwd", async () => {
  targetOwner();
  let confirm!: (value: boolean) => void;
  vi.mocked(showConfirm).mockImplementationOnce(() => new Promise((resolve) => { confirm = resolve; }));
  vi.mocked(fetch).mockImplementation(async (_url, init) => new Response(JSON.stringify(init?.method === "POST" ? { message: "pushed" } : targetStatus(useAppStore.getState().conversationId ?? ""))));
  renderDelivery();
  await screen.findByText("请在所选设备连接 GitHub 后刷新。");
  fireEvent.click(screen.getByText("分支与推送", { selector: "summary" }));
  fireEvent.click(screen.getByRole("button", { name: "推送" }));
  await waitFor(() => expect(showConfirm).toHaveBeenCalled());
  await act(async () => { useAppStore.setState({ conversationId: "two" }); });
  await screen.findByText("请在所选设备连接 GitHub 后刷新。");
  await act(async () => { confirm(true); });
  expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
});

it("does not clear a new owner's draft when an old commit response arrives", async () => {
  targetOwner();
  let finish!: (value: Response) => void;
  let signal: AbortSignal | null | undefined;
  vi.mocked(fetch).mockImplementation(async (_url, init) => {
    if (init?.method === "POST") { signal = init.signal; return new Promise((resolve) => { finish = resolve; }); }
    return new Response(JSON.stringify(targetStatus(useAppStore.getState().conversationId ?? "")));
  });
  const changed = vi.fn();
  render(<GitDelivery workspaceRoot="C:/project" stagedCount={2} onChanged={changed} />);
  await screen.findByText("请在所选设备连接 GitHub 后刷新。");
  fireEvent.change(screen.getByRole("textbox", { name: "提交说明" }), { target: { value: "original draft" } });
  fireEvent.click(screen.getByRole("button", { name: "提交已暂存的 2 个文件" }));
  await waitFor(() => expect(signal).toBeTruthy());
  await act(async () => { useAppStore.setState({ conversationId: "two" }); });
  await screen.findByText("请在所选设备连接 GitHub 后刷新。");
  fireEvent.change(screen.getByRole("textbox", { name: "提交说明" }), { target: { value: "new owner's unsaved draft" } });
  expect(signal?.aborted).toBe(true);
  await act(async () => { finish(new Response(JSON.stringify({ message: "old commit finished" }))); });
  expect((screen.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement).value).toBe("new owner's unsaved draft");
  expect(screen.queryByText("old commit finished")).toBeNull(); expect(changed).not.toHaveBeenCalled();
});

it("restores each workspace's draft without overwriting the hidden workspace", async () => {
  localStorage.setItem("minicode.git.draft:C:/another", JSON.stringify({ message: "another preserved draft" }));
  const { rerender } = renderDelivery();
  await screen.findByText("验证 GitHub CLI：运行“gh auth login”");
  fireEvent.change(screen.getByRole("textbox", { name: "提交说明" }), { target: { value: "project preserved draft" } });
  await act(async () => { useAppStore.setState({ workingDirectory: "C:/another" }); });
  rerender(<GitDelivery workspaceRoot="C:/another" stagedCount={2} onChanged={() => {}} />);
  expect((screen.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement).value).toBe("another preserved draft");
  await act(async () => { useAppStore.setState({ workingDirectory: "C:/project" }); });
  rerender(<GitDelivery workspaceRoot="C:/project" stagedCount={2} onChanged={() => {}} />);
  expect((screen.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement).value).toBe("project preserved draft");
  expect(JSON.parse(localStorage.getItem("minicode.git.draft:C:/another")!).message).toBe("another preserved draft");
});

it("uses saved force-push and draft preferences only after explicit confirmation", async () => {
  vi.mocked(fetch).mockImplementation(async (_url, init) => new Response(JSON.stringify(init?.method === "POST" ? { message: "Done" } : {
    ...localStatus, github: { ...github, authenticated: true },
    preferences: { ...localStatus.preferences, always_force_push: true, create_draft_pull_requests: false },
  })));
  vi.mocked(showConfirm).mockResolvedValue(true);
  renderDelivery();
  fireEvent.click(await screen.findByText("创建 PR", { selector: "summary" }));
  fireEvent.click(screen.getByText("分支与推送", { selector: "summary" }));
  expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "推送" }));
  await waitFor(() => expect(showConfirm).toHaveBeenCalledWith(expect.objectContaining({ message: "使用 --force-with-lease 将 feature 推送到 origin。" })));
  await waitFor(() => expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1));
  const push = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === "POST")!;
  expect(JSON.parse(String(push[1]?.body))).toMatchObject({ action: "push", force_with_lease: true });
  await waitFor(() => expect((screen.getByRole("textbox", { name: "PR 标题" }) as HTMLInputElement).disabled).toBe(false));
  fireEvent.change(screen.getByRole("textbox", { name: "PR 标题" }), { target: { value: "Explicit PR title" } });
  fireEvent.click(screen.getByRole("button", { name: "创建 PR" }));
  await waitFor(() => expect(showConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: "创建 PR" })));
  await waitFor(() => expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2));
  const create = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST")[1];
  expect(JSON.parse(String(create[1]?.body))).toMatchObject({ action: "create_pr", expected_branch: "feature" });
});

it("preserves edits and rejects an old owner's generated message", async () => {
  targetOwner();
  let finish!: (value: Response) => void;
  let signal: AbortSignal | null | undefined;
  vi.mocked(fetch).mockImplementation(async (_url, init) => {
    if (init?.method === "POST") { signal = init.signal; return new Promise((resolve) => { finish = resolve; }); }
    return new Response(JSON.stringify(targetStatus(useAppStore.getState().conversationId ?? "")));
  });
  renderDelivery();
  await screen.findByText("请在所选设备连接 GitHub 后刷新。");
  const input = screen.getByRole("textbox", { name: "提交说明" });
  fireEvent.change(input, { target: { value: "Original draft" } });
  fireEvent.click(screen.getByRole("button", { name: "生成提交说明" }));
  await waitFor(() => expect(signal).toBeTruthy());
  const [url, init] = vi.mocked(fetch).mock.calls.find(([, options]) => options?.method === "POST")!;
  expect(new URL(String(url)).pathname).toBe("/api/workspace/git/generate-message");
  expect(new URL(String(url)).searchParams.get("environment_id")).toBe("target");
  expect(JSON.parse(String(init?.body))).toMatchObject({ expected_registration_id: "original", expected_branch: "feature" });
  fireEvent.change(input, { target: { value: "Edit while generating" } });
  await act(async () => { finish(new Response(JSON.stringify({ message: "Generated message" }))); });
  expect((input as HTMLTextAreaElement).value).toBe("Edit while generating");
  fireEvent.click(screen.getByRole("button", { name: "生成提交说明" }));
  await waitFor(() => expect(vi.mocked(fetch).mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(2));
  await act(async () => { useAppStore.setState({ conversationId: "two" }); });
  await screen.findByText("请在所选设备连接 GitHub 后刷新。");
  fireEvent.change(input, { target: { value: "New owner draft" } });
  expect(signal?.aborted).toBe(true);
  await act(async () => { finish(new Response(JSON.stringify({ message: "Old owner result" }))); });
  expect((input as HTMLTextAreaElement).value).toBe("New owner draft");
});

it("keeps GitPanel commit controls, commit message draft, and file groups in sync with review stage, unstage, and revert actions", async () => {
  let repoState = { is_git_repo: true, branch: "feature", modified: ["alpha.txt", "beta.txt"], staged: [] as string[], untracked: ["new.txt"] };
  useAppStore.setState({
    workingDirectory: "C:/project",
    conversationId: "conv-git-sync",
    activeBottomTab: "git",
    gitOverviewInvalidation: { workspaceRoot: "", version: 0 },
  });
  vi.mocked(fetch).mockImplementation(async (input) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname.endsWith("/api/workspace/git/status")) return new Response(JSON.stringify(repoState));
    if (pathname.endsWith("/api/workspace/git/worktree")) return new Response(JSON.stringify({ current_path: "C:/project", worktrees: [] }));
    return new Response(JSON.stringify({ ...localStatus, github }));
  });

  render(<GitPanel />);
  expect(await screen.findByRole("button", { name: "已修改 alpha.txt" })).toBeTruthy();
  const messageBox = screen.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement;
  fireEvent.change(messageBox, { target: { value: "Keep commit draft across stage/unstage" } });
  expect((screen.getByRole("button", { name: "提交已暂存的 0 个文件" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "生成提交说明" }) as HTMLButtonElement).disabled).toBe(true);

  repoState = { is_git_repo: true, branch: "feature", modified: [], staged: ["alpha.txt", "beta.txt", "new.txt"], untracked: [] };
  act(() => {
    handleDiffEvent({ type: "diff.git_stage_all", ok: true, workspace_root: "C:/project", conversation_id: "conv-git-sync" } as never);
  });
  const stagedCommitBtn = await screen.findByRole("button", { name: "提交已暂存的 3 个文件" }) as HTMLButtonElement;
  await waitFor(() => expect(stagedCommitBtn.disabled).toBe(false));
  expect((screen.getByRole("button", { name: "生成提交说明" }) as HTMLButtonElement).disabled).toBe(false);
  expect(messageBox.value).toBe("Keep commit draft across stage/unstage");

  repoState = { is_git_repo: true, branch: "feature", modified: ["alpha.txt", "beta.txt"], staged: [], untracked: ["new.txt"] };
  act(() => {
    handleDiffEvent({ type: "diff.git_unstage_all", ok: true, workspace_root: "C:/project", conversation_id: "conv-git-sync" } as never);
  });
  const zeroCommitBtn = await screen.findByRole("button", { name: "提交已暂存的 0 个文件" }) as HTMLButtonElement;
  expect(zeroCommitBtn.disabled).toBe(true);
  expect((screen.getByRole("button", { name: "生成提交说明" }) as HTMLButtonElement).disabled).toBe(true);
  expect(messageBox.value).toBe("Keep commit draft across stage/unstage");

  repoState = { is_git_repo: true, branch: "feature", modified: [], staged: [], untracked: [] };
  act(() => {
    handleDiffEvent({ type: "diff.git_revert_all", ok: true, workspace_root: "C:/project", conversation_id: "conv-git-sync" } as never);
  });
  expect(await screen.findByText("工作树干净")).toBeTruthy();
  expect((screen.getByRole("button", { name: "提交已暂存的 0 个文件" }) as HTMLButtonElement).disabled).toBe(true);
});

it("refreshes expanded commit history after cherry_pick_continue succeeds", async () => {
  let logCalls = 0;
  let cherryPickActive = true;
  useAppStore.setState({ workingDirectory: "C:/project", conversationId: "conv-cp-refresh" });
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname.endsWith("/api/workspace/git/log")) {
      logCalls += 1;
      return new Response(JSON.stringify({
        commits: logCalls === 1
          ? [{ hash: "aaa111", short_hash: "aaa111", subject: "Before cherry-pick", author: "dev", date: "2026-12-04", parents: [], refs: [] }]
          : [
              { hash: "bbb222", short_hash: "bbb222", subject: "Continued cherry-pick commit", author: "dev", date: "2026-12-04", parents: ["aaa111"], refs: [] },
              { hash: "aaa111", short_hash: "aaa111", subject: "Before cherry-pick", author: "dev", date: "2026-12-04", parents: [], refs: [] },
            ],
        tags: [],
        has_more: false,
      }));
    }
    if (init?.method === "POST") {
      const payload = JSON.parse(String(init.body));
      expect(payload.action).toBe("cherry_pick_continue");
      cherryPickActive = false;
      return new Response(JSON.stringify({ message: "Cherry-pick continued" }));
    }
    return new Response(JSON.stringify({ ...localStatus, cherry_pick_in_progress: cherryPickActive, github }));
  });

  render(<GitDelivery workspaceRoot="C:/project" stagedCount={0} onChanged={() => {}} />);
  const continueBtn = await screen.findByRole("button", { name: "继续 Cherry-pick" });

  // Expand commit history details so historyOpen === true.
  const historySummary = screen.getByText("提交历史与标签");
  const historyDetails = historySummary.closest("details") as HTMLDetailsElement;
  historyDetails.open = true;
  fireEvent(historyDetails, new Event("toggle"));
  await screen.findByText("Before cherry-pick");
  expect(logCalls).toBe(1);

  fireEvent.click(continueBtn);
  await screen.findByText("Continued cherry-pick commit");
  expect(logCalls).toBe(2);
});

it("W10UX-04: shows Detached HEAD Work here branch guidance and GitBranchSwitcherModal search, validation, and dirty commit-and-switch flow", async () => {
  const { GitBranchSwitcherModal, validateGitBranchName } = await import("../overlays/GitBranchSwitcherModal");
  const wsOutbox = await import("../protocol/ws-outbox");
  const stageSpy = vi.spyOn(wsOutbox, "sendClientCommandAwaitResult").mockResolvedValue({ ok: true } as never);
  const postedActions: Array<Record<string, unknown>> = [];

  expect(validateGitBranchName("feature/", ["main"], false)).toMatch(/结尾/);
  expect(validateGitBranchName("main", ["main", "dev"], false)).toMatch(/已存在/);
  expect(validateGitBranchName("codex/new-work", ["main"], false)).toBe("");

  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const pathname = url.pathname;
    if (pathname.endsWith("/api/workspace/git/delivery") && init?.method === "POST") {
      const payload = JSON.parse(String(init.body));
      postedActions.push(payload);
      return new Response(JSON.stringify({ message: "ok" }));
    }
    if (pathname.endsWith("/api/workspace/git/delivery")) {
      return new Response(JSON.stringify({ ...localStatus, branch: "", detached: true, github }));
    }
    if (pathname.endsWith("/api/workspace/git/branches")) {
      return new Response(JSON.stringify({ is_git_repo: true, current_branch: "main", branches: ["main", "feature/alpha", "release/v2"] }));
    }
    if (pathname.endsWith("/api/workspace/git/worktree")) {
      return new Response(JSON.stringify({ is_git_repo: true, is_worktree: false, worktrees: [] }));
    }
    if (pathname.endsWith("/api/workspace/git/status")) {
      return new Response(JSON.stringify({ is_git_repo: true, branch: "main", modified: ["src/app.ts"], staged: [], untracked: [] }));
    }
    if (pathname.endsWith("/api/workspace/git/diff")) {
      return new Response(JSON.stringify({ is_git_repo: true, files: [{ path: "src/app.ts", additions: 12, deletions: 3, status: "M" }] }));
    }
    return new Response(JSON.stringify({}));
  });

  try {
    useAppStore.setState({ conversationId: "conv-git-ux", workingDirectory: "C:/project" });
    const deliveryView = render(<GitDelivery workspaceRoot="C:/project" stagedCount={0} onChanged={() => {}} />);
    fireEvent.click(screen.getByText("分支与推送", { selector: "summary" }));
    fireEvent.click(await screen.findByRole("button", { name: "在此创建分支…" }));
    const workHereInput = await screen.findByRole("textbox", { name: "新分支名称" });
    fireEvent.change(workHereInput, { target: { value: "codex/worktree-rescue" } });
    fireEvent.click(screen.getByRole("button", { name: "在此创建分支" }));
    await waitFor(() => expect(postedActions).toContainEqual(expect.objectContaining({
      action: "branch",
      branch: "codex/worktree-rescue",
      expected_branch: "",
    })));
    deliveryView.unmount();

    // Test GitBranchSwitcherModal search + create validation + dirty worktree commit-and-switch
    const onClose = vi.fn();
    render(<GitBranchSwitcherModal workspaceRoot="C:/project" initialMode="switch" onClose={onClose} />);
    const search = await screen.findByRole("textbox", { name: "搜索分支" });
    fireEvent.change(search, { target: { value: "alpha" } });
    expect(screen.getByRole("option", { name: "feature/alpha" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "release/v2" })).toBeNull();

    // Open Create & checkout dialog and test real-time invalid/duplicate validation
    fireEvent.click(screen.getByRole("button", { name: "创建并检出新分支…" }));
    const createInput = await screen.findByRole("textbox", { name: "新分支名称" });
    fireEvent.change(createInput, { target: { value: "main" } });
    expect(await screen.findByText(/已存在/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "创建并检出" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "返回" }));

    // Select feature/alpha -> dirty working tree dialog with +12 / -3 and Commit and switch branch
    fireEvent.click(await screen.findByRole("option", { name: "feature/alpha" }));
    expect(await screen.findByText("src/app.ts")).toBeTruthy();
    expect(screen.getByText("+12")).toBeTruthy();
    expect(screen.getByText("-3")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "提交并切换分支" }));
    await waitFor(() => expect(stageSpy).toHaveBeenCalledWith({
      type: "diff.git_stage_all",
      source: "unstaged",
      snapshot_generation: "standalone",
      workspace: "C:/project",
      workspace_root: "C:/project",
    }, "diff.git_stage_all", { silent: true }));
    await waitFor(() => expect(postedActions).toContainEqual(expect.objectContaining({
      action: "commit",
    })));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  } finally {
    stageSpy.mockRestore();
  }
});

it("W10FW4-02: aborts commit-and-switch when standalone staging fails (even without conversationId) and refreshes new worktree root after switch", async () => {
  const { GitBranchSwitcherModal } = await import("../overlays/GitBranchSwitcherModal");
  const wsOutbox = await import("../protocol/ws-outbox");
  const stageSpy = vi.spyOn(wsOutbox, "sendClientCommandAwaitResult").mockResolvedValue({
    level: "error",
    message: "index.lock exists",
    data: { ok: false },
  } as never);
  const postedActions: Array<Record<string, unknown>> = [];
  const statusRoots: string[] = [];
  let finishWorktreeRefresh!: () => void;
  const pendingWorktreeRefresh = new Promise<void>((resolve) => { finishWorktreeRefresh = resolve; });

  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const pathname = url.pathname;
    if (pathname.endsWith("/api/workspace/git/delivery") && init?.method === "POST") {
      postedActions.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ message: "ok" }));
    }
    if (pathname.endsWith("/api/workspace/git/delivery")) {
      return new Response(JSON.stringify({ ...localStatus, branch: "main", detached: false, github }));
    }
    if (pathname.endsWith("/api/workspace/git/branches")) {
      return new Response(JSON.stringify({ is_git_repo: true, current_branch: "main", branches: ["main", "feature/dirty", "feature/wt"] }));
    }
    if (pathname.endsWith("/api/workspace/git/worktree/switch") && init?.method === "POST") {
      return new Response(JSON.stringify({ project: { root_path: "C:/project-wt-feature" } }));
    }
    if (pathname.endsWith("/api/workspace/git/worktree")) {
      return new Response(JSON.stringify({
        is_git_repo: true,
        is_worktree: false,
        worktrees: [{ path: "C:/project-wt-feature", branch: "feature/wt" }],
      }));
    }
    if (pathname.endsWith("/api/workspace/git/status")) {
      const root = url.searchParams.get("workspace_root") || "";
      statusRoots.push(root);
      if (root === "C:/project-wt-feature") await pendingWorktreeRefresh;
      return new Response(JSON.stringify({
        is_git_repo: true,
        branch: root === "C:/project-wt-feature" ? "feature/wt" : "main",
        modified: root === "C:/project-wt-feature" ? [] : ["src/dirty.ts"],
        staged: [],
        untracked: [],
      }));
    }
    if (pathname.endsWith("/api/workspace/git/diff")) {
      return new Response(JSON.stringify({ is_git_repo: true, files: [{ path: "src/dirty.ts", additions: 4, deletions: 1, status: "M" }] }));
    }
    return new Response(JSON.stringify({}));
  });

  try {
    useAppStore.setState({ conversationId: null, workingDirectory: "C:/project", workspaceGit: { branch: "main", isWorktree: false, currentPath: "C:/project" } });
    const onClose = vi.fn();
    const view1 = render(<GitBranchSwitcherModal workspaceRoot="C:/project" initialMode="switch" onClose={onClose} />);
    fireEvent.click(await screen.findByRole("option", { name: "feature/dirty" }));
    fireEvent.click(await screen.findByRole("button", { name: "提交并切换分支" }));

    await waitFor(() => expect(stageSpy).toHaveBeenCalledWith({
      type: "diff.git_stage_all",
      source: "unstaged",
      snapshot_generation: "standalone",
      workspace: "C:/project",
      workspace_root: "C:/project",
    }, "diff.git_stage_all", { silent: true }));
    expect((await screen.findByRole("alert")).textContent).toContain("index.lock exists");
    expect(postedActions).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();
    view1.unmount();

    // The owner can reopen the switcher while Git status for the new worktree is still loading.
    const onWorktreeSwitcherClose = vi.fn();
    function SwitcherOwner() {
      const [open, setOpen] = useState(true);
      const directory = useAppStore(state => state.workingDirectory);
      return <>
        <button type="button" onClick={() => setOpen(true)}>打开分支切换</button>
        {open && <GitBranchSwitcherModal workspaceRoot={directory} onClose={() => {
          onWorktreeSwitcherClose();
          setOpen(false);
        }} />}
      </>;
    }
    render(<SwitcherOwner />);
    fireEvent.click(await screen.findByRole("option", { name: /feature\/wt/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "切换 Git 分支" })).toBeNull());
    await waitFor(() => expect(statusRoots.at(-1)).toBe("C:/project-wt-feature"));
    expect(useAppStore.getState().workingDirectory).toBe("C:/project-wt-feature");

    fireEvent.click(screen.getByRole("button", { name: "打开分支切换" }));
    await screen.findByRole("dialog", { name: "切换 Git 分支" });
    await act(async () => { finishWorktreeRefresh(); });
    await waitFor(() => expect(useAppStore.getState().workspaceGit).toMatchObject({
      branch: "feature/wt",
      currentPath: "C:/project-wt-feature",
    }));
    expect(screen.getByRole("dialog", { name: "切换 Git 分支" })).toBeTruthy();
    expect(onWorktreeSwitcherClose).toHaveBeenCalledOnce();
  } finally {
    finishWorktreeRefresh();
    stageSpy.mockRestore();
  }
});
