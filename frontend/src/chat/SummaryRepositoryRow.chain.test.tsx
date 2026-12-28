/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { SummaryRepositoryRow } from "./SummaryRepositoryRow";

vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "summary-session" }) }));

const comparison = (additions: number, deletions = 0) => new Response(JSON.stringify({
  is_git_repo: true, source: "branch", status: "success", diff: "",
  files: [{ path: "tracked.ts", additions, deletions }],
}));

beforeEach(() => {
  localStorage.removeItem("hideDiffWhitespace");
  localStorage.removeItem("last-explicit-review-diff-filter");
  useAppStore.setState({ appMode: "cowork", isConnected: true, conversationId: "summary-A",
    workingDirectory: "C:/MiniCode", pendingConversationSwitchId: null, pendingConversationCreateId: null,
    conversations: [{ id: "summary-A", title: "A", updatedAt: "", workspaceRoot: "C:/MiniCode", executionCwd: "C:/MiniCode" }],
    workspaceGit: { isGitRepo: true, branch: "feature", isWorktree: false, currentPath: "C:/MiniCode" },
    gitOverviewInvalidation: { workspaceRoot: "C:/MiniCode", version: 0 }, fileChanges: [],
    rightPanelOpen: false, rightStackTab: "tasks", gitReviewRequest: null,
    turnDiffs: { "summary-A": { threadId: "summary-A", turnId: "old-turn", updatedAt: 1,
      diff: "old message diff", files: [{ path: "old.ts", additions: 999, deletions: 999 }] } } });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("reads the owned branch comparison and opens the same branch review without using a message diff", async () => {
  const fetch = vi.fn().mockResolvedValue(comparison(2, 1));
  vi.stubGlobal("fetch", fetch);
  render(<SummaryRepositoryRow />);
  const row = await screen.findByRole("button", { name: /MiniCode · feature.*\+2.*-1/ });
  const url = new URL(String(fetch.mock.calls[0][0]));
  expect(url.pathname).toBe("/api/workspace/git/diff");
  expect(Object.fromEntries(url.searchParams)).toMatchObject({ source: "branch", workspace_root: "C:/MiniCode",
    conversation_id: "summary-A", session_id: "summary-session", hide_whitespace: "false" });
  expect(screen.queryByText("+999")).toBeNull();
  fireEvent.click(row);
  expect(useAppStore.getState().gitReviewRequest).toMatchObject({ conversationId: "summary-A", workspaceRoot: "C:/MiniCode",
    path: "", source: "branch", fileOwner: { conversationId: "summary-A", executionCwd: "C:/MiniCode" } });
  expect(useAppStore.getState().rightStackTab).toBe("diff");
});

it("keeps unavailable branch metrics absent and renders the original detached-worktree state", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ is_git_repo: true, source: "branch",
    status: "expected", reason: "default_branch_unavailable", files: [], diff: "" }))));
  useAppStore.setState({ workspaceGit: { isGitRepo: true, branch: "", isWorktree: true, currentPath: "C:/MiniCode" } });
  const view = render(<SummaryRepositoryRow />);
  await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(1));
  expect(view.container.querySelector(".mc-chat-context-change-stats")).toBeNull();
  expect(view.container.querySelector("button")?.textContent).not.toBe("");
});

it("retires old metrics and their request when the selected task changes", async () => {
  let resolveOld!: (value: Response) => void;
  const fetch = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { resolveOld = resolve; }))
    .mockResolvedValueOnce(comparison(7));
  vi.stubGlobal("fetch", fetch);
  render(<SummaryRepositoryRow />);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  act(() => useAppStore.setState({ conversationId: "summary-B", workingDirectory: "C:/Other",
    conversations: [{ id: "summary-B", title: "B", updatedAt: "", executionCwd: "C:/Other", workspaceRoot: "C:/Other" }],
    workspaceGit: { isGitRepo: true, branch: "second", isWorktree: false, currentPath: "C:/Other" } }));
  await screen.findByRole("button", { name: /Other · second.*\+7/ });
  await act(async () => resolveOld(comparison(100)));
  expect(screen.queryByText("+100")).toBeNull();
  expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: /Other · second/ }));
  expect(useAppStore.getState().gitReviewRequest).toMatchObject({ conversationId: "summary-B", workspaceRoot: "C:/Other" });
});

it("does not send a Git read or open a review during a pending owner transition", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  useAppStore.setState({ pendingConversationSwitchId: "summary-B" });
  render(<SummaryRepositoryRow />);
  fireEvent.click(screen.getByRole("button", { name: /MiniCode · feature/ }));
  expect(fetch).not.toHaveBeenCalled();
  expect(useAppStore.getState().gitReviewRequest).toBeNull();
});
