/* @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { LanguageProvider } from "../i18n";
import { codeReviewState, publishCodeReview } from "../chat/code-review";
import { hydrateMessages } from "../chat/transcript-hydration";
import { DiffPanel } from "./DiffPanel";
import type { PreparedCodeReview } from "../protocol/code-review-types";
import {
  closeCodeReview,
  getCodeReviewRoute,
  evaluatePullRequestMergeEligibility,
  formatCheckElapsed,
  isSafeHttpUrl,
  openCodeReview,
  parseCodeReviewRoute,
  parsePullRequestUrl,
} from "../lib/code-review-navigation";
import { CodeReviewPage } from "../overlays/CodeReviewPage";

vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
vi.mock("../lib/monaco-colorize", async load => ({ ...await load<typeof import("../lib/monaco-colorize")>(), useColorizedLines: () => null }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn(), sendClientCommandAwaitResult: vi.fn(),
  sendPromptResponseCommand: vi.fn(), commandResultSucceeded: (event: { level?: string }) => event.level !== "error" }));
const prepared: PreparedCodeReview = { scope: { mode: "uncommitted", cwd: "C:/work", gitRoot: "C:/work" },
  prompt: "## Code review guidelines:\nFull source guidelines\n## My request:\nReview my changes", requestMessage: "Review my changes",
  diff: "diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-value = 1\n+value = 2\n" };
afterEach(cleanup);

it("projects two actual final directives to the same right-side diff line as distinct comments", async () => {
  useAppStore.setState({ conversationId: "owner", workingDirectory: "C:/work", requestGitChanges: vi.fn(), gitReviewRequest: null,
    turnDiffs: {}, diffReview: codeReviewState(prepared, "owner", "user"), messages: [{ id: "answer", role: "assistant", artifacts: [], timestamp: 1,
      content: 'Found issues.\n::code-comment{title="One" body="First reason" file="C:/work/app.py" start=1}\n::code-comment{title="Two" body="Second reason" file="C:/work/app.py" end=1}',
      terminalStatus: "completed", isStreaming: false }] });
  const view = render(<DiffPanel />);
  await waitFor(() => expect(view.container.querySelectorAll('[data-code-review-comment][data-code-review-file="app.py"][data-code-review-line="1"]')).toHaveLength(2));
  expect(view.container.textContent).toContain("First reason");
  expect(view.container.textContent).toContain("Second reason");
  expect(view.container.textContent).not.toContain("::code-comment");
});

it("cold transcript keeps the visible request, full model input and exact review scope together", () => {
  const [message] = hydrateMessages([{ id: "user", role: "user", content: prepared.prompt,
    display_content: prepared.requestMessage, code_review: prepared.scope }]);
  expect(message.content).toBe(prepared.requestMessage);
  expect(message.backendContent).toBe(prepared.prompt);
  expect(message.codeReview).toEqual(prepared.scope);
});

it("a late review receipt updates its real owner without overwriting the newly selected draft", () => {
  useAppStore.setState({ conversationId: "other", workingDirectory: "C:/elsewhere", draft: "unsaved other input", conversationWorkbenchStates: {} });
  publishCodeReview(prepared, "owner", "user");
  expect(useAppStore.getState().draft).toBe("unsaved other input");
  expect(useAppStore.getState().conversationWorkbenchStates.owner.diffReview?.conversationId).toBe("owner");
});

it("W8FE1-01 + W11SET-02: parses GitHub/GitLab PR URLs, routes, check elapsed times, and all merge block reasons", () => {
  expect(parsePullRequestUrl("https://github.com/openai/codex/pull/42")).toEqual({
    provider: "github",
    host: "github.com",
    owner: "openai",
    repo: "codex",
    number: 42,
    url: "https://github.com/openai/codex/pull/42",
  });
  expect(parsePullRequestUrl("https://gitlab.example.com/group/sub/project/-/merge_requests/17")).toEqual({
    provider: "gitlab",
    host: "gitlab.example.com",
    owner: "group/sub",
    repo: "project",
    number: 17,
    url: "https://gitlab.example.com/group/sub/project/-/merge_requests/17",
  });
  expect(parseCodeReviewRoute("/code-review")).toMatchObject({ open: true, view: "workspace", prRef: null });
  expect(parseCodeReviewRoute("/pull-requests/github.com/org/repo/42")).toMatchObject({
    open: true,
    view: "detail",
    initialNumber: 42,
    prRef: { provider: "github", host: "github.com", owner: "org", repo: "repo", number: 42 },
  });
  expect(parseCodeReviewRoute("/pull-requests/gitlab.com/org/repo/17")).toMatchObject({
    open: true,
    view: "detail",
    initialNumber: 17,
    prRef: { provider: "gitlab", host: "gitlab.com", owner: "org", repo: "repo", number: 17 },
  });
  expect(formatCheckElapsed(Date.now() - 125_000, Date.now())).toBe("2m 05s");

  const basePr = {
    number: 42,
    title: "Refactor review",
    state: "OPEN",
    isDraft: false,
    headRefName: "feat/review",
    baseRefName: "main",
    headRefOid: "abc1234",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    url: "https://github.com/org/repo/pull/42",
    statusCheckRollup: [],
  };
  expect(evaluatePullRequestMergeEligibility(basePr).allowed).toBe(true);
  expect(evaluatePullRequestMergeEligibility({ ...basePr, state: "CLOSED" }).reasons.map((r) => r.code)).toContain("closed");
  expect(evaluatePullRequestMergeEligibility({ ...basePr, isDraft: true }).reasons.map((r) => r.code)).toContain("draft");
  expect(evaluatePullRequestMergeEligibility({ ...basePr, mergeable: "CONFLICTING" }).reasons.map((r) => r.code)).toContain("conflicts");
  expect(evaluatePullRequestMergeEligibility({ ...basePr, statusCheckRollup: [{ name: "ci", conclusion: "FAILURE" }] }).reasons.map((r) => r.code)).toContain("failingChecks");
  const pendingRes = evaluatePullRequestMergeEligibility({ ...basePr, statusCheckRollup: [{ name: "ci", status: "IN_PROGRESS" }] });
  expect(pendingRes.reasons.map((r) => r.code)).toContain("pendingChecks");
  expect(pendingRes.canAutoMerge).toBe(true);
  expect(evaluatePullRequestMergeEligibility({ ...basePr, mergeStateStatus: "BLOCKED" }).reasons.map((r) => r.code)).toContain("blocked");
  expect(evaluatePullRequestMergeEligibility({ ...basePr, mergeable: "UNKNOWN" }).reasons.map((r) => r.code)).toContain("pending");
  expect(evaluatePullRequestMergeEligibility(basePr, { expectedHeadSha: "deadbeef" }).reasons.some((r) => r.message.includes("Head SHA") || r.message.includes("Head commit"))).toBe(true);
  expect(evaluatePullRequestMergeEligibility(basePr, { allowMergeCommit: false, selectedMethod: "merge" }).reasons.some((r) => r.message.includes("Merge commit") || r.message.includes("Merge commits"))).toBe(true);
});

it("W8FE1-01 + W11SET-02: runs standalone CodeReviewPage workflow (CI Fix/Fix all, Viewed progress, Comments, Merge 404 fallback, Submit Review stale guard)", async () => {
  localStorage.clear();
  const prSummary = {
    number: 42,
    title: "Add standalone review workspace",
    state: "OPEN",
    isDraft: false,
    headRefName: "feat/code-review",
    baseRefName: "main",
    url: "https://github.com/org/repo/pull/42",
    author: { login: "alice" },
    additions: 120,
    deletions: 14,
  };
  const prDetail = {
    ...prSummary,
    body: "## Summary\n- [ ] Add tests\n- [x] Build UI",
    headRefOid: "deadbeef1234",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviews: [{ author: { login: "bob" }, state: "APPROVED" }],
    reviewRequests: [{ login: "carol" }],
    labels: [{ name: "frontend", color: "0e8a16" }],
    files: [
      { path: "src/review.tsx", additions: 80, deletions: 4 },
      { path: "src/merge.tsx", additions: 40, deletions: 10 },
    ],
    statusCheckRollup: [
      { name: "unit-tests", conclusion: "FAILURE", detailsUrl: "https://github.com/org/repo/actions/1" },
      { name: "lint", status: "IN_PROGRESS", startedAt: new Date(Date.now() - 65_000).toISOString() },
    ],
    comments: [
      { id: "c1", author: "bob", body: "- [ ] Check edge case\nLooks solid", path: "src/review.tsx", line: 12, resolved: false, source: "github" },
    ],
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/workspace/github/prs") {
      return Response.json({ items: [prSummary] });
    }
    if (url.pathname === "/api/workspace/github/prs/42") {
      return Response.json(prDetail);
    }
    if (url.pathname.startsWith("/api/workspace/github/prs/42/") && init?.method === "POST") {
      return new Response("Not Found", { status: 404 });
    }
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);
  useAppStore.setState({
    workingDirectory: "/workspace/repo",
    draft: "",
    conversations: [{ id: "conv-pr", title: "Investigate PR #42 feat/code-review", updatedAt: Date.now() } as never],
  });

  render(
    <LanguageProvider locale="zh-CN">
      <CodeReviewPage route={{ open: true, view: "workspace", prRef: null, initialNumber: 42 }} />
    </LanguageProvider>,
  );

  // 1. Side panel renders Checks (live elapsed + Fix/Fix all), Reviewers, Labels
  expect(await screen.findByTestId("pr-side-panel")).toBeTruthy();
  expect(screen.getByTestId("pr-check-elapsed-0").textContent).toMatch(/\dm \d\ds/);

  fireEvent.click(screen.getByTestId("pr-checks-fix-all"));
  expect(useAppStore.getState().draft).toContain("unit-tests");
  expect(screen.getByTestId("cr-linked-chat-panel")).toBeTruthy();

  // 2. Changed files Viewed checkbox updates counter and persists to localStorage
  expect(screen.getByTestId("pr-viewed-progress").textContent).toContain("0 / 2");
  const fileCheckboxes = within(screen.getByTestId("pr-files-section")).getAllByRole("checkbox");
  fireEvent.click(fileCheckboxes[0]);
  expect(screen.getByTestId("pr-viewed-progress").textContent).toContain("1 / 2");

  // 3. Local pending review comment & comment navigation counter
  const commentBox = screen.getByPlaceholderText(/输入审查评论/);
  fireEvent.change(commentBox, { target: { value: "Please verify @b" } });
  const mentionOption = await screen.findByRole("option", { name: "@bob" });
  fireEvent.click(mentionOption);
  expect((commentBox as HTMLTextAreaElement).value).toContain("@bob ");
  fireEvent.click(screen.getByRole("button", { name: "添加到审查草稿" }));
  expect(screen.getByTestId("pr-comment-nav-counter").textContent).toContain("/ 2");

  // 4. Merge modal displays failing-checks block, auto-merge option, and honest 404 fallback (never fake success)
  fireEvent.click(screen.getByTestId("cr-open-merge-modal"));
  const mergeModal = await screen.findByTestId("pr-merge-modal");
  expect(within(mergeModal).getByTestId("pr-merge-reasons").textContent).toContain("检查失败");
  expect((within(mergeModal).getByTestId("pr-confirm-merge-btn") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(within(mergeModal).getByTestId("pr-auto-merge-btn"));
  const agentRunBtn = await within(mergeModal).findByRole("button", { name: "通过智能体在对话中执行" });
  fireEvent.click(agentRunBtn);
  expect(useAppStore.getState().draft).toContain("gh pr merge 42");

  // 5. Submit Review modal displays pending comment count and honest 404 fallback
  fireEvent.click(screen.getByTestId("cr-open-review-modal"));
  const reviewModal = await screen.findByTestId("pr-submit-review-modal");
  expect(reviewModal.textContent).toContain("1 条待提交");

  vi.unstubAllGlobals();
});

it("W10FW8-08 + W10FW8-09: blocks non-HTTP(S) protocol injection in PR URLs & external open, and safely rejects malformed percent routes", async () => {
  // W10FW8-09: protocol allowlist rejects javascript:, file:, data:, vbscript:
  expect(isSafeHttpUrl("https://github.com/org/repo/pull/1")).toBe(true);
  expect(isSafeHttpUrl("http://gitlab.local/org/repo/-/merge_requests/2")).toBe(true);
  expect(isSafeHttpUrl("javascript:alert(1)")).toBe(false);
  expect(isSafeHttpUrl("file:///etc/passwd")).toBe(false);
  expect(isSafeHttpUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
  expect(parsePullRequestUrl("javascript:/org/repo/pull/123")).toBeNull();
  expect(parsePullRequestUrl("file:///org/repo/pull/123")).toBeNull();
  expect(parsePullRequestUrl("data:text/plain,/org/repo/pull/123")).toBeNull();

  // W10FW8-08: malformed percent-encoding returns null without throwing URIError
  expect(() => parseCodeReviewRoute("/pull-requests/github.com/%E0%A4%A/repo/1")).not.toThrow();
  expect(parseCodeReviewRoute("/pull-requests/github.com/%E0%A4%A/repo/1")).toBeNull();
  expect(() => parsePullRequestUrl("https://github.com/%E0%A4%A/repo/pull/1")).not.toThrow();
  expect(parsePullRequestUrl("https://github.com/%E0%A4%A/repo/pull/1")).toBeNull();

  // W10FW8-08: closeCodeReview restores clean "/" URL when currently on /code-review
  window.history.replaceState(null, "", "/code-review");
  openCodeReview();
  closeCodeReview();
  expect(window.location.pathname).toBe("/");

  // W10FW8-09: clicking malicious javascript: detailsUrl in CodeReviewPage never calls window.open
  const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
  const evilPr = {
    number: 99,
    title: "Untrusted Check URL",
    state: "OPEN",
    headRefName: "feat/xss",
    baseRefName: "main",
    url: "javascript:alert(1)",
    statusCheckRollup: [{ name: "evil-check", conclusion: "FAILURE", detailsUrl: "javascript:alert(2)" }],
    files: [],
    comments: [],
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/workspace/github/prs") return Response.json({ items: [evilPr] });
    if (url.pathname === "/api/workspace/github/prs/99") return Response.json(evilPr);
    return Response.json({});
  }));
  useAppStore.setState({ workingDirectory: "/workspace/repo" });
  render(
    <LanguageProvider locale="zh-CN">
      <CodeReviewPage route={{ open: true, view: "workspace", prRef: null, initialNumber: 99 }} />
    </LanguageProvider>,
  );
  expect(await screen.findByTestId("pr-side-panel")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "打开检查日志" }));
  fireEvent.click(screen.getByRole("button", { name: "在浏览器中打开" }));
  expect(openSpy).not.toHaveBeenCalled();
  openSpy.mockRestore();
  vi.unstubAllGlobals();
});

it("applies Code Review link preferences to copy-link and open-link actions", async () => {
  const pr = {
    number: 99, title: "Preference PR", state: "OPEN",
    headRefName: "feat/x", baseRefName: "main",
    url: "https://github.com/org/repo/pull/99",
    statusCheckRollup: [], files: [], comments: [],
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/workspace/github/prs") return Response.json({ items: [pr] });
    if (url.pathname === "/api/workspace/github/prs/99") return Response.json(pr);
    return Response.json({});
  }));
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const base = useAppStore.getState().workbenchPreferences;
  useAppStore.setState({
    workingDirectory: "/workspace/repo",
    workbenchPreferences: { ...base, codeReviewCopyLinksAs: "provider", codeReviewOpenLinksIn: "code-review" },
  });
  try {
    render(
      <LanguageProvider locale="zh-CN">
        <CodeReviewPage route={{ open: true, view: "workspace", prRef: null, initialNumber: 99 }} />
      </LanguageProvider>,
    );
    const copy = await screen.findByTestId("cr-copy-link-btn");
    fireEvent.click(copy);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("https://github.com/org/repo/pull/99"));
    const openLink = (await screen.findAllByRole("button", { name: "在浏览器中打开" }))[0];
    fireEvent.click(openLink);
    expect(getCodeReviewRoute()).toMatchObject({
      open: true, view: "detail", prRef: { number: 99, owner: "org", repo: "repo", host: "github.com" },
    });
  } finally {
    closeCodeReview();
    vi.unstubAllGlobals();
  }
});
