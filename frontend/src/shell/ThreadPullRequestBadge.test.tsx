/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ThreadPullRequestBadge, useThreadPullRequestStatuses, type LinkedPullRequest } from "./ThreadPullRequestBadge";
import type { ConversationMeta } from "../stores/types";
import { useAppStore } from "../stores";
import { fireConfetti } from "../desktop/confetti";
vi.mock("../desktop/confetti", () => ({ fireConfetti: vi.fn(async () => true) }));

const mocks = vi.hoisted(() => ({ request: vi.fn(), open: vi.fn(), openReviewLink: vi.fn(async () => true), sessionId: "original-session" }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: mocks.sessionId }) }));
vi.mock("../protocol/thread-metadata", () => ({ threadMetadataRequest: mocks.request }));
vi.mock("../desktop/runtime", async load => ({ ...await load<Record<string, unknown>>(), openExternal: mocks.open }));
vi.mock("../lib/code-review-links", () => ({ openCodeReviewLink: mocks.openReviewLink }));
const pr = (number = 1, state: LinkedPullRequest["state"] = "OPEN", isDraft = false): LinkedPullRequest => ({
  number, title: `Actual PR ${number}`, state, isDraft, url: `https://github.enterprise/owner/repo/pull/${number}`,
  headRefName: "original-branch", statusCheckRollup: [],
});
const owner = (id = "original"): ConversationMeta => ({ id, title: id, updatedAt: "2026-10-21", workspaceRoot: "C:/original",
  gitBranch: "original-branch", resourceReferences: [3, 2, 1].map(number => ({ id: `resource-${number}`, attachment_type: "pull_request",
    identity_key: String(number), payload: { url: pr(number).url, root: "C:/original" }, created_at: number })) });
beforeEach(() => { vi.clearAllMocks(); mocks.sessionId = "original-session"; useAppStore.setState({ conversationId: "original", reducedMotion: false }); });
afterEach(() => cleanup());

it("shares a visible owner's query across duplicate rows and chooses a real open PR over a newer closed or draft PR", async () => {
  mocks.request.mockImplementation(async (path: string) => ({ pr: path.includes("resource-3") ? pr(3, "CLOSED") : path.includes("resource-2") ? pr(2, "OPEN", true) : pr(1) }));
  const original = owner();
  const hook = renderHook(() => useThreadPullRequestStatuses([original, original], true));
  await waitFor(() => expect(hook.result.current.original?.pr?.number).toBe(1));
  expect(mocks.request).toHaveBeenCalledTimes(3);
  for (const [path, options, sessionId] of mocks.request.mock.calls) {
    expect(path).toContain("/original/resources/resource-");
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(sessionId).toBe("original-session");
  }
});

it("withdraws an old owner's late response after the visible conversation and session change", async () => {
  let complete!: (value: unknown) => void;
  mocks.request.mockImplementation((path: string) => path.includes("/original/")
    ? new Promise(resolve => { complete = resolve; }) : Promise.resolve({ pr: pr(9) }));
  const first = { ...owner(), resourceReferences: owner().resourceReferences!.slice(0, 1) };
  const second = { ...owner("second"), resourceReferences: owner().resourceReferences!.slice(0, 1) };
  const hook = renderHook(({ current }) => useThreadPullRequestStatuses([current], true), { initialProps: { current: first } });
  await waitFor(() => expect(mocks.request).toHaveBeenCalledOnce());
  const signal = mocks.request.mock.calls[0][1].signal;
  mocks.sessionId = "second-session";
  hook.rerender({ current: second });
  await waitFor(() => expect(hook.result.current.second?.pr?.number).toBe(9));
  await act(async () => complete({ pr: pr(3) }));
  expect(signal.aborted).toBe(true);
  expect(hook.result.current.original).toBeUndefined();
  expect(mocks.request.mock.calls[1][2]).toBe("second-session");
});

it("retains actual lookup failure without inventing a successful PR badge", async () => {
  mocks.request.mockRejectedValue(new Error("Original host permission denied"));
  const hook = renderHook(() => useThreadPullRequestStatuses([owner()], true));
  await waitFor(() => expect(hook.result.current.original?.error).toBe("Original host permission denied"));
  expect(hook.result.current.original.pr).toBeNull();
});

it("celebrates only an active owner's confirmed OPEN to MERGED transition, once", async () => {
  let state: LinkedPullRequest["state"] = "OPEN";
  mocks.request.mockImplementation(async () => ({ pr: pr(1, state) }));
  const conversation = { ...owner(), resourceReferences: owner().resourceReferences!.slice(-1) };
  const hook = renderHook(() => useThreadPullRequestStatuses([conversation], true));
  await waitFor(() => expect(hook.result.current.original?.pr?.state).toBe("OPEN"));
  expect(fireConfetti).not.toHaveBeenCalled();
  state = "MERGED"; fireEvent.focus(window);
  await waitFor(() => expect(hook.result.current.original?.pr?.state).toBe("MERGED"));
  expect(fireConfetti).toHaveBeenCalledExactlyOnceWith(false);
  fireEvent.focus(window); await act(async () => {});
  expect(fireConfetti).toHaveBeenCalledOnce();
});

it("does not celebrate the first observation of an already merged PR", async () => {
  mocks.request.mockResolvedValue({ pr: pr(1, "MERGED") });
  const hook = renderHook(() => useThreadPullRequestStatuses([owner()], true));
  await waitFor(() => expect(hook.result.current.original?.pr?.state).toBe("MERGED"));
  expect(fireConfetti).not.toHaveBeenCalled();
});

it("labels an open non-draft PR with no checks as No CI checks", () => {
  render(<ThreadPullRequestBadge pr={pr(1)} />);
  expect(screen.getByRole("button", { name: "开放的 PR (无 CI 检查): Actual PR 1" })).toBeTruthy();
});

it.each([
  [pr(1), "开放的 PR", "开放的 PR (无 CI 检查): Actual PR 1"],
  [pr(2, "OPEN", true), "草稿 PR", "草稿 PR: Actual PR 2"],
  [pr(3, "MERGED"), "已合并 PR", "已合并 PR: Actual PR 3"],
  [pr(4, "CLOSED"), "已关闭 PR", "已关闭 PR: Actual PR 4"],
] as const)("renders the upstream status and opens its original URL: %s", (status, _label, name) => {
  render(<ThreadPullRequestBadge pr={status} />);
  fireEvent.click(screen.getByRole("button", { name }));
  expect(mocks.openReviewLink).toHaveBeenCalledExactlyOnceWith(status.url);
});
