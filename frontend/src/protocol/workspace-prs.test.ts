/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildPullRequestIdentityKey,
  clearLinkedReviewThreadId,
  clearPendingReviewState,
  deleteWorkspacePullRequestComment,
  fetchWorkspacePullRequests,
  mergeWorkspacePullRequest,
  parseUnifiedDiffPatch,
  postWorkspacePullRequestComment,
  readLinkedReviewThreadId,
  readPendingReviewState,
  submitWorkspacePullRequestReview,
  updateWorkspacePullRequestComment,
  writeLinkedReviewThreadId,
  writePendingReviewState,
  type PullRequestTargetIdentity,
} from "./workspace-prs";

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("workspace-prs protocol & persistence (FE-018 ~ FE-023)", () => {
  it("FE-019: routes GitLab targets exclusively to /api/workspace/gitlab/mrs with target identity and glab CLI fallback", async () => {
    const requests: Array<{ url: string; method: string; body?: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(input),
        method: init?.method || "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response("Not Found", { status: 404 });
    }));

    const gitlabTarget: PullRequestTargetIdentity = {
      provider: "gitlab",
      host: "gitlab.example.com",
      owner: "group/sub",
      repo: "project",
    };

    const res = await mergeWorkspacePullRequest("/ws/github-repo-a", 17, { method: "squash", headSha: "a".repeat(40) }, gitlabTarget);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.suggestedCliCommand).toContain("glab mr merge 17");
      expect(res.suggestedCliCommand).toContain("-R gitlab.example.com/group/sub/project");
      expect(res.suggestedCliCommand).not.toContain("gh pr");
    }

    expect(requests).toHaveLength(1);
    const parsedUrl = new URL(requests[0].url);
    expect(parsedUrl.pathname).toBe("/api/workspace/gitlab/mrs/17/merge");
    expect(parsedUrl.searchParams.get("provider")).toBe("gitlab");
    expect(parsedUrl.searchParams.get("target_host")).toBe("gitlab.example.com");
    expect(parsedUrl.searchParams.get("target_owner")).toBe("group/sub");
    expect(parsedUrl.searchParams.get("target_repo")).toBe("project");
    expect(requests[0].body).toMatchObject({
      method: "squash",
      head_sha: "a".repeat(40),
      target: { provider: "gitlab", host: "gitlab.example.com", owner: "group/sub", repo: "project" },
    });
  });

  it("FE-018: sends real PATCH/DELETE/reply requests for remote PR comments", async () => {
    const calls: Array<{ pathname: string; method: string; body?: unknown; search: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      calls.push({
        pathname: u.pathname,
        method: init?.method || "GET",
        search: u.search,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return Response.json({ ok: true, id: "901" });
    }));

    const target: PullRequestTargetIdentity = { provider: "github", host: "github.com", owner: "org", repo: "repo" };
    const edited = await updateWorkspacePullRequestComment("/ws", 42, "501", { body: "Edited", commentType: "review" }, target);
    expect(edited.ok).toBe(true);
    const replied = await postWorkspacePullRequestComment("/ws", 42, { body: "Reply", inReplyTo: "501", threadId: "PRRT_1", commentType: "review" }, target);
    expect(replied.ok).toBe(true);
    const deleted = await deleteWorkspacePullRequestComment("/ws", 42, "501", { commentType: "review" }, target);
    expect(deleted.ok).toBe(true);

    expect(calls.map((c) => `${c.method} ${c.pathname}`)).toEqual([
      "PATCH /api/workspace/github/prs/42/comments/501",
      "POST /api/workspace/github/prs/42/comments",
      "DELETE /api/workspace/github/prs/42/comments/501",
    ]);
    expect(calls[1].body).toMatchObject({ body: "Reply", inReplyTo: "501", threadId: "PRRT_1" });
    expect(calls[2].search).toContain("comment_type=review");
  });

  it("FE-020: extracts structured head_changed error code and SHAs on review submission conflict", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      detail: {
        message: "Pull request head changed; refresh before submitting a review",
        code: "head_changed",
        expected_head_sha: "aaaa1111",
        current_head_sha: "bbbb2222",
      },
    }), { status: 409, headers: { "content-type": "application/json" } })));

    const res = await submitWorkspacePullRequestReview("/ws", 42, {
      event: "APPROVE",
      body: "LGTM",
      headSha: "aaaa1111",
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(409);
      expect(res.code).toBe("head_changed");
      expect(res.expectedHeadSha).toBe("aaaa1111");
      expect(res.currentHeadSha).toBe("bbbb2222");
    }
  });

  it("FE-021: parses unified diff patch hunks with accurate LEFT/RIGHT line numbers", () => {
    const patch = [
      "@@ -10,4 +10,5 @@ export function demo() {",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const c = 4;",
      " return a + b;",
    ].join("\n");
    const hunks = parseUnifiedDiffPatch(patch);
    expect(hunks).toHaveLength(1);
    expect(hunks[0].lines).toEqual([
      { kind: "context", oldLine: 10, newLine: 10, side: "RIGHT", line: 10, text: "const a = 1;" },
      { kind: "del", oldLine: 11, newLine: null, side: "LEFT", line: 11, text: "const b = 2;" },
      { kind: "add", oldLine: null, newLine: 11, side: "RIGHT", line: 11, text: "const b = 3;" },
      { kind: "add", oldLine: null, newLine: 12, side: "RIGHT", line: 12, text: "const c = 4;" },
      { kind: "context", oldLine: 12, newLine: 13, side: "RIGHT", line: 13, text: "return a + b;" },
    ]);
  });

  it("FE-022 & FE-023: persists pending review comments and linked thread IDs keyed by distinct PR identity", () => {
    const keyGh = buildPullRequestIdentityKey({ provider: "github", host: "github.com", owner: "orgA", repo: "repoA" }, 17, "/ws");
    const keyGl = buildPullRequestIdentityKey({ provider: "gitlab", host: "gitlab.example.com", owner: "group", repo: "project" }, 17, "/ws");
    expect(keyGh).not.toBe(keyGl);

    writePendingReviewState(keyGh, {
      prKey: keyGh,
      provider: "github",
      host: "github.com",
      owner: "orgA",
      repo: "repoA",
      number: 17,
      headRefOid: "abc1234",
      pendingReviewId: "888",
      summary: "Draft summary",
      comments: [{ id: "c1", author: "you", body: "Note A", path: "src/a.ts", line: 12, side: "RIGHT", createdAt: "2026-12-06T00:00:00Z", source: "github", pending: true }],
      updatedAt: 1,
    });
    expect(readPendingReviewState(keyGh)?.comments).toHaveLength(1);
    expect(readPendingReviewState(keyGh)?.summary).toBe("Draft summary");
    expect(readPendingReviewState(keyGl)).toBeNull();

    clearPendingReviewState(keyGh);
    expect(readPendingReviewState(keyGh)).toBeNull();

    writeLinkedReviewThreadId(keyGl, "conv_gl_17");
    expect(readLinkedReviewThreadId(keyGl)).toBe("conv_gl_17");
    expect(readLinkedReviewThreadId(keyGh)).toBeNull();
    clearLinkedReviewThreadId(keyGl);
    expect(readLinkedReviewThreadId(keyGl)).toBeNull();
  });

  it("parses viewer_login, partial, requested_reviewers/reviewers, ci_status/status_rollup, and commentCount backward-compatibly", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      available: true,
      eligible: true,
      authenticated: true,
      provider: "github",
      viewer_login: "Alice",
      partial: true,
      items: [
        {
          number: 7,
          title: "Rich PR",
          state: "OPEN",
          url: "https://github.com/org/repo/pull/7",
          headRefName: "feat/rich",
          baseRefName: "main",
          author: { login: "alice", name: "Alice", avatar_url: "https://avatars.githubusercontent.com/u/1" },
          requested_reviewers: [
            { login: "bob", name: "Bob", avatar_url: "https://avatars.githubusercontent.com/u/2", state: "waiting" },
          ],
          reviewers: [
            { login: "bob", name: "Bob", avatar_url: "https://avatars.githubusercontent.com/u/2", state: "waiting" },
            { login: "carol", state: "APPROVED" },
          ],
          ci_status: "success",
          status_rollup: { state: "success", total: 2, success: 2, failure: 0, pending: 0, neutral: 0 },
          comment_count: 5,
        },
        {
          number: 8,
          title: "Legacy PR with raw checks only",
          state: "OPEN",
          url: "https://github.com/org/repo/pull/8",
          headRefName: "feat/legacy",
          baseRefName: "main",
          statusCheckRollup: [
            { name: "ci", status: "COMPLETED", conclusion: "FAILURE" },
            { name: "lint", status: "COMPLETED", conclusion: "SUCCESS" },
          ],
        },
      ],
      message: "",
    })));

    const res = await fetchWorkspacePullRequests("/ws", "all", 50);
    expect(res.viewerLogin).toBe("Alice");
    expect(res.partial).toBe(true);
    expect(res.items[0].author?.avatarUrl).toBe("https://avatars.githubusercontent.com/u/1");
    expect(res.items[0].requestedReviewers).toEqual([
      { login: "bob", name: "Bob", avatarUrl: "https://avatars.githubusercontent.com/u/2", state: "waiting" },
    ]);
    expect(res.items[0].reviewers).toEqual([
      { login: "bob", name: "Bob", avatarUrl: "https://avatars.githubusercontent.com/u/2", state: "waiting" },
      { login: "carol", state: "approved" },
    ]);
    expect(res.items[0].ciStatus).toBe("success");
    expect(res.items[0].statusRollup).toEqual({
      state: "success",
      total: 2,
      success: 2,
      failure: 0,
      pending: 0,
      neutral: 0,
    });
    expect(res.items[0].commentCount).toBe(5);

    expect(res.items[1].ciStatus).toBe("failure");
    expect(res.items[1].statusRollup).toEqual({
      state: "failure",
      total: 2,
      success: 1,
      failure: 1,
      pending: 0,
      neutral: 0,
    });
  });
});
