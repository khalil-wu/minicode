/* @vitest-environment jsdom */
import { createServer } from "node:http";
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import {
  registerWebSocketSender,
  resetPendingCommandResultsForTests,
  resolveClientCommandResult,
} from "../protocol/ws-outbox";
import { resetPendingUserMessagesForTests } from "../chat/send-chat-message";
import type { ClientCommand } from "../protocol/events";
import { CodeReviewPage } from "./CodeReviewPage";

const mockShowConfirm = vi.fn(async () => true);
let activeMockWs: { send: ReturnType<typeof vi.fn>; sessionId: string } | null = null;

vi.mock("./DialogService", () => ({
  showConfirm: (...args: unknown[]) => mockShowConfirm(...(args as [])),
}));

vi.mock("../hooks/useWebSocket", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hooks/useWebSocket")>();
  return {
    ...actual,
    getWebSocket: () => activeMockWs,
  };
});

beforeEach(() => {
  localStorage.clear();
  mockShowConfirm.mockReset();
  mockShowConfirm.mockResolvedValue(true);
  activeMockWs = null;
  registerWebSocketSender(null);
  resetPendingCommandResultsForTests();
  resetPendingUserMessagesForTests();
  useAppStore.setState({
    workingDirectory: "/workspace/github-repo-a",
    draft: "",
    composerDraftsReady: true,
    conversationId: "main-conv",
    pendingConversationSwitchId: null,
    pendingConversationCreateId: null,
    conversations: [],
    messages: [],
    conversationMessages: {},
    conversationStreaming: {},
    pendingPermissionModeChanges: {},
    isStreaming: false,
    isConnected: true,
    runtimeSession: null,
    sideChats: {},
  });
});

afterEach(() => {
  cleanup();
  registerWebSocketSender(null);
  resetPendingCommandResultsForTests();
  resetPendingUserMessagesForTests();
  vi.unstubAllGlobals();
});

describe("CodeReviewPage full call-chain parity (FE-018 ~ FE-023)", () => {
  it("FE-018: persists remote comment edit, delete, and reply across reload, and preserves draft/comment on failures", async () => {
    let failEdit = true;
    let failDelete = true;
    let failReply = true;

    const remoteComments: Array<Record<string, unknown>> = [
      {
        id: "501",
        databaseId: "501",
        threadId: "PRRT_501",
        author: "bob",
        body: "Original remote review feedback",
        createdAt: "2026-12-06T00:00:00Z",
        path: "src/app.ts",
        line: 12,
        side: "RIGHT",
        source: "github",
        commentType: "review",
        resolved: false,
        replies: [],
      },
    ];

    const prSummary = {
      number: 42,
      title: "Fix review comment persistence",
      state: "OPEN",
      headRefName: "feat/comments",
      baseRefName: "main",
      url: "https://github.com/orgA/repoA/pull/42",
      author: { login: "alice" },
    };

    const requests: Array<{ method: string; pathname: string; body?: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method || "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method, pathname: url.pathname, body });

      if (url.pathname === "/api/workspace/github/prs") {
        return Response.json({ available: true, eligible: true, authenticated: true, items: [prSummary], message: "" });
      }
      if (url.pathname === "/api/workspace/github/prs/42" && method === "GET") {
        return Response.json({
          ...prSummary,
          headRefOid: "a".repeat(40),
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          files: [{ path: "src/app.ts", additions: 5, deletions: 1 }],
          comments: structuredClone(remoteComments),
        });
      }
      if (url.pathname === "/api/workspace/github/prs/42/pending-review") {
        return Response.json({ provider: "github", number: 42, pendingReviewId: null, body: "", comments: [] });
      }
      if (url.pathname === "/api/workspace/github/prs/42/comments/501" && method === "PATCH") {
        if (failEdit) return new Response(JSON.stringify({ detail: "Forbidden edit" }), { status: 403 });
        remoteComments[0].body = body.body;
        return Response.json({ ok: true, comment_id: "501", body: body.body, updatedAt: "2026-12-06T00:05:00Z" });
      }
      if (url.pathname === "/api/workspace/github/prs/42/comments" && method === "POST" && body?.inReplyTo === "501") {
        if (failReply) return new Response(JSON.stringify({ detail: "Reply rate limited" }), { status: 429 });
        const rep = { id: "502", databaseId: "502", author: "alice", body: body.body, createdAt: "2026-12-06T00:06:00Z", source: "github" };
        (remoteComments[0].replies as Array<Record<string, unknown>>).push(rep);
        return Response.json({ ok: true, ...rep });
      }
      if (url.pathname === "/api/workspace/github/prs/42/comments/501" && method === "DELETE") {
        if (failDelete) return new Response(JSON.stringify({ detail: "Could not delete this comment" }), { status: 403 });
        remoteComments.splice(0, 1);
        return Response.json({ ok: true, deleted: true });
      }
      return Response.json({ ok: true });
    }));

    const view = render(
      <LanguageProvider locale="en-US">
        <CodeReviewPage route={{ open: true, view: "workspace", prRef: null, initialNumber: 42 }} />
      </LanguageProvider>,
    );

    const commentCard = await screen.findByTestId("pr-comment-card:501");
    expect(commentCard.textContent).toContain("Original remote review feedback");

    // 1. Edit failure preserves editing textarea draft and shows error
    fireEvent.click(within(commentCard).getByRole("button", { name: "Edit comment" }));
    const editArea = within(commentCard).getByLabelText("Edit comment body") as HTMLTextAreaElement;
    fireEvent.change(editArea, { target: { value: "Edited remote feedback" } });
    fireEvent.click(within(commentCard).getByRole("button", { name: "Save" }));
    expect(await screen.findByTestId("pr-comment-error:501")).toBeTruthy();
    expect(editArea.value).toBe("Edited remote feedback");

    // Retry edit -> succeeds
    failEdit = false;
    fireEvent.click(within(commentCard).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(commentCard.textContent).toContain("Edited remote feedback"));

    // 2. Reply failure preserves reply input and never appends a fake local reply
    fireEvent.click(within(commentCard).getByRole("button", { name: "Reply" }));
    const replyInput = within(commentCard).getByLabelText("Reply to comment") as HTMLInputElement;
    fireEvent.change(replyInput, { target: { value: "Addressed in commit 2" } });
    fireEvent.submit(replyInput.closest("form")!);
    expect(await screen.findByTestId("pr-comment-error:501")).toBeTruthy();
    expect(replyInput.value).toBe("Addressed in commit 2");
    expect(screen.queryByTestId("pr-comment-reply:502")).toBeNull();

    // Retry reply -> succeeds with remote reply ID
    failReply = false;
    fireEvent.submit(replyInput.closest("form")!);
    expect(await screen.findByTestId("pr-comment-reply:502")).toBeTruthy();

    // 3. Re-mount (re-read remote detail) retains both edit and reply
    view.unmount();
    const view2 = render(
      <LanguageProvider locale="en-US">
        <CodeReviewPage route={{ open: true, view: "workspace", prRef: null, initialNumber: 42 }} />
      </LanguageProvider>,
    );
    const reloadedCard = await screen.findByTestId("pr-comment-card:501");
    expect(reloadedCard.textContent).toContain("Edited remote feedback");
    expect(within(reloadedCard).getByTestId("pr-comment-reply:502").textContent).toContain("Addressed in commit 2");

    // 4. Delete failure preserves original comment and displays error
    fireEvent.click(within(reloadedCard).getByRole("button", { name: "Delete comment" }));
    expect(await screen.findByTestId("pr-comment-error:501")).toBeTruthy();
    expect(screen.getByTestId("pr-comment-card:501")).toBeTruthy();

    // Retry delete -> removes comment remotely
    failDelete = false;
    fireEvent.click(within(reloadedCard).getByRole("button", { name: "Delete comment" }));
    await waitFor(() => expect(screen.queryByTestId("pr-comment-card:501")).toBeNull());
    view2.unmount();

    expect(requests.some((r) => r.method === "PATCH" && r.pathname === "/api/workspace/github/prs/42/comments/501")).toBe(true);
    expect(requests.some((r) => r.method === "DELETE" && r.pathname === "/api/workspace/github/prs/42/comments/501")).toBe(true);
    expect(requests.some((r) => r.method === "POST" && r.pathname === "/api/workspace/github/prs/42/comments")).toBe(true);
  });

  it("FE-019 [P1]: never fakes actionable GitLab MR detail on error and routes all verified GitLab actions strictly to /api/workspace/gitlab/mrs", async () => {
    let gitlabAvailable = false;
    const captured: Array<{ method: string; pathname: string; search: string; body?: unknown }> = [];

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method || "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      captured.push({ method, pathname: url.pathname, search: url.search, body });

      if (url.pathname === "/api/workspace/github/prs") {
        return Response.json({ available: true, eligible: true, authenticated: true, items: [], message: "" });
      }
      if (url.pathname === "/api/workspace/gitlab/mrs") {
        return Response.json({ available: gitlabAvailable, eligible: gitlabAvailable, authenticated: gitlabAvailable, provider: "gitlab", items: [], message: "glab unavailable" });
      }
      if (url.pathname === "/api/workspace/gitlab/mrs/17" && method === "GET") {
        if (!gitlabAvailable) {
          return new Response(JSON.stringify({ detail: "GitLab CLI (glab) is not configured." }), { status: 409 });
        }
        return Response.json({
          provider: "gitlab",
          host: "gitlab.example.com",
          owner: "group",
          repo: "project",
          verifiedRemote: true,
          number: 17,
          title: "Real GitLab MR !17",
          state: "OPEN",
          url: "https://gitlab.example.com/group/project/-/merge_requests/17",
          headRefName: "feat/gl-17",
          baseRefName: "main",
          headRefOid: "e".repeat(40),
          mergeable: "MERGEABLE",
          mergeStateStatus: "MERGEABLE",
          files: [],
          comments: [],
          statusCheckRollup: [],
        });
      }
      if (url.pathname === "/api/workspace/gitlab/mrs/17/pending-review") {
        return Response.json({ provider: "gitlab", number: 17, pendingReviewId: null, body: "", comments: [] });
      }
      if (url.pathname.startsWith("/api/workspace/gitlab/mrs/17/")) {
        return Response.json({ ok: true, provider: "gitlab", number: 17 });
      }
      throw new Error(`Forbidden request path: ${method} ${url.pathname}`);
    }));

    render(
      <LanguageProvider locale="en-US">
        <CodeReviewPage route={{ open: true, view: "workspace", prRef: null }} />
      </LanguageProvider>,
    );

    const urlInput = screen.getByLabelText("Search or paste a review link");
    fireEvent.change(urlInput, { target: { value: "https://gitlab.example.com/group/project/-/merge_requests/17" } });
    fireEvent.keyDown(urlInput, { key: "Enter" });

    // Phase 1: When GitLab backend is unavailable, show honest error and ZERO actionable buttons (no fake OPEN shell)
    expect(await screen.findByTestId("cr-detail-error")).toBeTruthy();
    expect(screen.queryByTestId("cr-open-merge-modal")).toBeNull();
    expect(screen.queryByTestId("cr-open-review-modal")).toBeNull();

    // Phase 2: Once GitLab detail is genuinely loaded, merge & state actions route exclusively to /api/workspace/gitlab/mrs/17/...
    gitlabAvailable = true;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("cr-open-merge-modal")).toBeTruthy();
    expect(screen.getByTestId("cr-detail-target-badge").textContent).toContain("gitlab.example.com/group/project !17");

    fireEvent.click(screen.getByTestId("cr-open-merge-modal"));
    const mergeModal = await screen.findByTestId("pr-merge-modal");
    fireEvent.click(within(mergeModal).getByTestId("pr-confirm-merge-btn"));

    await waitFor(() => {
      expect(captured.some((r) => r.method === "POST" && r.pathname === "/api/workspace/gitlab/mrs/17/merge")).toBe(true);
    });

    const mergeCall = captured.find((r) => r.method === "POST" && r.pathname === "/api/workspace/gitlab/mrs/17/merge")!;
    expect(mergeCall.search).toContain("target_host=gitlab.example.com");
    expect(mergeCall.search).toContain("target_owner=group");
    expect(mergeCall.search).toContain("target_repo=project");
    expect(mergeCall.body).toMatchObject({
      head_sha: "e".repeat(40),
      target: { provider: "gitlab", host: "gitlab.example.com", owner: "group", repo: "project" },
    });

    // Zero writes or detail reads ever touched GitHub PR #17!
    expect(captured.some((r) => r.pathname.includes("/api/workspace/github/prs/17"))).toBe(false);
  });

  it("FE-020: refresh updates active PR detail without clearing drafts, blocks stale head submission, and passes head_sha on approve", async () => {
    const headA = "1111111111111111111111111111111111111111";
    const headB = "2222222222222222222222222222222222222222";
    let remoteHead = headA;
    const reviewRequests: Array<Record<string, unknown>> = [];

    const prSummary = {
      number: 42,
      title: "Head SHA binding test",
      state: "OPEN",
      headRefName: "feat/head-sha",
      baseRefName: "main",
      url: "https://github.com/org/repo/pull/42",
    };

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method || "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (url.pathname === "/api/workspace/github/prs") {
        return Response.json({ available: true, eligible: true, authenticated: true, items: [prSummary], message: "" });
      }
      if (url.pathname === "/api/workspace/github/prs/42" && method === "GET") {
        return Response.json({ ...prSummary, headRefOid: remoteHead, mergeable: "MERGEABLE", files: [], comments: [] });
      }
      if (url.pathname === "/api/workspace/github/prs/42/pending-review") {
        return Response.json({ provider: "github", number: 42, pendingReviewId: null, body: "", comments: [] });
      }
      if (url.pathname === "/api/workspace/github/prs/42/review" && method === "POST") {
        reviewRequests.push(body);
        if (body.head_sha !== remoteHead) {
          return new Response(JSON.stringify({
            detail: {
              message: "Pull request head changed; refresh before submitting a review",
              code: "head_changed",
              expected_head_sha: body.head_sha,
              current_head_sha: remoteHead,
            },
          }), { status: 409, headers: { "content-type": "application/json" } });
        }
        return Response.json({ ok: true, commit_id: body.head_sha });
      }
      return Response.json({ ok: true });
    }));

    render(
      <LanguageProvider locale="en-US">
        <CodeReviewPage route={{ open: true, view: "workspace", prRef: null, initialNumber: 42 }} />
      </LanguageProvider>,
    );

    expect((await screen.findByTestId("cr-detail-head-sha")).textContent).toBe("1111111");

    // Remote pushes commit B while user still views A; clicking Approve sends head A and gets honest 409 head_changed
    remoteHead = headB;
    fireEvent.click(screen.getByTestId("cr-open-review-modal"));
    const modal = await screen.findByTestId("pr-submit-review-modal");
    fireEvent.click(within(modal).getByRole("radio", { name: /Approve/i }));
    const summaryInput = within(modal).getByPlaceholderText("Leave a summary comment…") as HTMLTextAreaElement;
    fireEvent.change(summaryInput, { target: { value: "Looks clean on A" } });
    fireEvent.click(within(modal).getByTestId("pr-submit-review-confirm"));

    expect(await within(modal).findByTestId("pr-review-submit-error")).toBeTruthy();
    expect(reviewRequests[0].head_sha).toBe(headA);
    // Modal stays open and preserves summary text
    expect(summaryInput.value).toBe("Looks clean on A");

    // Clicking Refresh inside modal updates detail to head B and shows head-changed guard blocking submit
    fireEvent.click(within(modal).getByTestId("pr-review-refresh-after-stale"));
    expect(await within(modal).findByTestId("pr-review-head-stale")).toBeTruthy();
    expect((within(modal).getByTestId("pr-submit-review-confirm") as HTMLButtonElement).disabled).toBe(true);

    // Acknowledge reviewed head B -> now submit sends head B and succeeds
    fireEvent.click(within(modal).getByTestId("pr-review-ack-head-btn"));
    expect((within(modal).getByTestId("pr-submit-review-confirm") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(within(modal).getByTestId("pr-submit-review-confirm"));

    await waitFor(() => expect(screen.queryByTestId("pr-submit-review-modal")).toBeNull());
    expect(reviewRequests[1]).toMatchObject({ event: "APPROVE", head_sha: headB, body: "Looks clean on A" });
  });

  it("keeps a rejected inline draft and retries only the pending review mutation over loopback", async () => {
    const pr = { number: 42, title: "Review", state: "OPEN", headRefName: "feat", baseRefName: "main",
      headRefOid: "a".repeat(40), url: "https://github.com/org/repo/pull/42", comments: [],
      files: [{ path: "src/a.ts", additions: 1, deletions: 0, patch: "@@ -1,1 +1,2 @@\n const x = 1;\n+const y = 2;" }] };
    const requests: { route: string; body: unknown }[] = [];
    const server = createServer(async (request, response) => {
      const route = new URL(request.url!, "http://127.0.0.1").pathname;
      let raw = "";
      for await (const chunk of request) raw += chunk;
      requests.push({ route: request.method + " " + route, body: raw && JSON.parse(raw) });
      response.writeHead(requests.length === 1 ? 409 : 200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(requests.length === 1 ? { detail: "Review head conflict" }
        : { pendingReviewId: "review-id", comment: { id: "pending-id" } }));
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a loopback TCP port");
      const send = globalThis.fetch;
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (init?.method === "POST") return send("http://127.0.0.1:" + address.port + url.pathname + url.search, init);
        if (url.pathname.endsWith("/prs")) return Response.json({ available: true, eligible: true, authenticated: true, items: [pr] });
        if (url.pathname.endsWith("/prs/42")) return Response.json(pr);
        return Response.json({ comments: [] });
      });
      render(<LanguageProvider locale="en-US">
        <CodeReviewPage route={{ open: true, view: "workspace", prRef: null, initialNumber: 42 }} />
      </LanguageProvider>);
      fireEvent.click(await screen.findByTestId("pr-file-toggle-diff:src/a.ts"));
      fireEvent.click(await screen.findByTestId("pr-diff-line-comment:src/a.ts:RIGHT:2"));
      const box = screen.getByLabelText<HTMLTextAreaElement>("Add review comment");
      fireEvent.change(box, { target: { value: "Keep this pending" } });
      fireEvent.click(screen.getByRole("button", { name: "Add to review" }));
      await screen.findByText(/Review head conflict/);
      expect(box.value).toBe("Keep this pending");
      expect(screen.getByTestId("cr-open-review-modal").textContent).not.toContain("(1)");
      fireEvent.click(screen.getByRole("button", { name: "Add to review" }));
      await waitFor(() => expect(screen.getByTestId("cr-open-review-modal").textContent).toContain("(1)"));
      expect(box.value).toBe("");
      expect(requests).toHaveLength(2);
      expect(requests[0]).toMatchObject({ route: "POST /api/workspace/github/prs/42/pending-review/comments",
        body: { body: "Keep this pending", path: "src/a.ts", line: 2, side: "RIGHT", subjectType: "line", headSha: pr.headRefOid } });
      expect(requests[1]).toEqual(requests[0]);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("FE-021 + FE-022: creates line & file anchored pending comments, survives PR switching & unmount/remount, and submits exact anchors", async () => {
    const pr42 = {
      number: 42,
      title: "Inline anchors & persistence",
      state: "OPEN",
      headRefName: "feat/anchors",
      baseRefName: "main",
      headRefOid: "a".repeat(40),
      url: "https://github.com/org/repo/pull/42",
      files: [
        { path: "src/a.ts", additions: 2, deletions: 0, patch: "@@ -10,2 +10,3 @@\n const x = 1;\n+const y = 2;\n return x;" },
        { path: "src/b.ts", additions: 1, deletions: 0 },
      ],
      comments: [],
    };
    const pr43 = {
      number: 43,
      title: "Another PR",
      state: "OPEN",
      headRefName: "feat/other",
      baseRefName: "main",
      headRefOid: "b".repeat(40),
      url: "https://github.com/org/repo/pull/43",
      files: [],
      comments: [],
    };
    const submittedReviews: Array<Record<string, unknown>> = [];

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method || "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (url.pathname === "/api/workspace/github/prs") {
        return Response.json({ available: true, eligible: true, authenticated: true, items: [pr42, pr43], message: "" });
      }
      if (url.pathname === "/api/workspace/github/prs/42" && method === "GET") return Response.json(pr42);
      if (url.pathname === "/api/workspace/github/prs/43" && method === "GET") return Response.json(pr43);
      if (url.pathname.endsWith("/pending-review") && method === "GET") {
        return new Response("Not Found", { status: 404 });
      }
      if (url.pathname.endsWith("/pending-review/comments") && method === "POST") {
        return new Response("Not Found", { status: 404 });
      }
      if (url.pathname === "/api/workspace/github/prs/42/review" && method === "POST") {
        submittedReviews.push(body);
        return Response.json({ ok: true, commit_id: body.head_sha });
      }
      return Response.json({ ok: true });
    }));

    const view1 = render(
      <LanguageProvider locale="en-US">
        <CodeReviewPage route={{ open: true, view: "workspace", prRef: null, initialNumber: 42 }} />
      </LanguageProvider>,
    );

    // 1. Expand diff for src/a.ts and pick line 11 (RIGHT)
    const toggleA = await screen.findByTestId("pr-file-toggle-diff:src/a.ts");
    fireEvent.click(toggleA);
    fireEvent.click(await screen.findByTestId("pr-diff-line-comment:src/a.ts:RIGHT:11"));
    const commentBox = screen.getByLabelText("Add review comment");
    fireEvent.change(commentBox, { target: { value: "Rename variable y" } });
    fireEvent.click(screen.getByRole("button", { name: "Add to review" }));
    await waitFor(() => expect(screen.getByTestId("cr-open-review-modal").textContent).toContain("(1)"));

    // 2. Click Comment on src/b.ts (no patch -> switches cleanly to file-level comment)
    fireEvent.click(screen.getByTestId("pr-file-comment:src/b.ts"));
    fireEvent.change(commentBox, { target: { value: "Document module exports" } });
    fireEvent.click(screen.getByRole("button", { name: "Add to review" }));
    await waitFor(() => expect(screen.getByTestId("cr-open-review-modal").textContent).toContain("(2)"));

    // 3. Return to inbox, switch to PR #43, return to inbox, reopen PR #42 -> pending comments must NOT be lost
    fireEvent.click(screen.getByTestId("cr-back-to-inbox-btn"));
    fireEvent.click(await screen.findByTestId("cr-inbox-row:43"));
    await waitFor(() => expect(screen.getByTestId("cr-open-review-modal").textContent).not.toContain("(2)"));
    fireEvent.click(screen.getByTestId("cr-back-to-inbox-btn"));
    fireEvent.click(await screen.findByTestId("cr-inbox-row:42"));
    await waitFor(() => expect(screen.getByTestId("cr-open-review-modal").textContent).toContain("(2)"));

    // 4. Completely unmount and remount page (simulating closing & reopening) -> still restored!
    view1.unmount();
    render(
      <LanguageProvider locale="en-US">
        <CodeReviewPage route={{ open: true, view: "workspace", prRef: null, initialNumber: 42 }} />
      </LanguageProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("cr-open-review-modal").textContent).toContain("(2)"));

    // 5. Submit review and verify exact line/side and file-level anchors are sent
    fireEvent.click(screen.getByTestId("cr-open-review-modal"));
    const modal = await screen.findByTestId("pr-submit-review-modal");
    expect(within(modal).getByTestId("pr-review-pending-preview").textContent).toContain("src/a.ts:11 (RIGHT)");
    expect(within(modal).getByTestId("pr-review-pending-preview").textContent).toContain("src/b.ts (file)");
    fireEvent.click(within(modal).getByTestId("pr-submit-review-confirm"));

    await waitFor(() => expect(submittedReviews).toHaveLength(1));
    expect(submittedReviews[0].comments).toEqual([
      { body: "Rename variable y", path: "src/a.ts", line: 11, side: "RIGHT", subject_type: "line" },
      { body: "Document module exports", path: "src/b.ts", subject_type: "file" },
    ]);
  });

  it("FE-023: creates & persists a real linked review conversation, submits real user_message turns for chat & CI Fix, and renders live assistant responses", async () => {
    const wsCommands: ClientCommand[] = [];
    const metadataRequests: Array<{ url: string; body: unknown }> = [];

    const mockWsSend = vi.fn((command: ClientCommand) => {
      wsCommands.push(command);
      const clientCommandId = command.client_command_id || "";
      if (command.type === "conversation.create") {
        queueMicrotask(() => {
          resolveClientCommandResult({
            type: "command.result",
            command: "conversation.create",
            level: "success",
            message: "Created",
            client_command_id: clientCommandId,
            data: { conversation_id: command.conversation_id, created: true, activated: false },
          });
        });
      }
      if (command.type === "user_message") {
        const convId = command.conversation_id || "";
        queueMicrotask(() => {
          resolveClientCommandResult({
            type: "command.result",
            command: "user_message",
            level: "success",
            message: "Admitted",
            client_command_id: clientCommandId,
            data: { conversation_id: convId, admitted: true, user_message_id: command.user_message_id },
          });
          // Simulate live assistant response arriving in store for this linked thread
          useAppStore.setState((s) => ({
            conversationMessages: {
              ...s.conversationMessages,
              [convId]: [
                ...(s.conversationMessages[convId] ?? []),
                {
                  id: `assistant-${Date.now()}`,
                  role: "assistant",
                  content: `Investigating ${command.display_content}`,
                  artifacts: [],
                  timestamp: Date.now(),
                  isStreaming: false,
                },
              ],
            },
          }));
        });
      }
      return true;
    });

    activeMockWs = { send: mockWsSend, sessionId: "sess-review-1" };
    registerWebSocketSender(mockWsSend);

    const prDetail = {
      number: 42,
      title: "Fix flaky unit tests",
      state: "OPEN",
      headRefName: "feat/ci-fix",
      baseRefName: "main",
      headRefOid: "f".repeat(40),
      url: "https://github.com/org/repo/pull/42",
      files: [],
      comments: [],
      statusCheckRollup: [
        { name: "unit-tests", conclusion: "FAILURE", detailsUrl: "https://github.com/org/repo/actions/99" },
      ],
    };

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/workspace/github/prs") {
        return Response.json({ available: true, eligible: true, authenticated: true, items: [prDetail], message: "" });
      }
      if (url.pathname === "/api/workspace/github/prs/42") return Response.json(prDetail);
      if (url.pathname === "/api/workspace/github/prs/42/pending-review") {
        return Response.json({ provider: "github", number: 42, pendingReviewId: null, body: "", comments: [] });
      }
      if (url.pathname.startsWith("/api/thread-metadata/") && url.pathname.endsWith("/resources")) {
        metadataRequests.push({ url: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return Response.json({ outcome: "added" });
      }
      return Response.json({ ok: true });
    }));

    const view = render(
      <LanguageProvider locale="en-US">
        <CodeReviewPage route={{ open: true, view: "workspace", prRef: null, initialNumber: 42 }} />
      </LanguageProvider>,
    );

    // 1. Clicking CI Fix creates a real review conversation, binds pull_request resource, and dispatches user_message
    expect(await screen.findByTestId("pr-side-panel")).toBeTruthy();
    fireEvent.click(screen.getByTestId("pr-check-fix-0"));

    await waitFor(() => {
      expect(wsCommands.some((c) => c.type === "conversation.create")).toBe(true);
      expect(wsCommands.some((c) => c.type === "user_message")).toBe(true);
    });

    const createCmd = wsCommands.find((c) => c.type === "conversation.create")!;
    const createdThreadId = createCmd.conversation_id!;
    expect(createCmd).toMatchObject({ agent_mode: "review", activate: false });

    const firstMsgCmd = wsCommands.find((c) => c.type === "user_message")!;
    expect(firstMsgCmd).toMatchObject({ conversation_id: createdThreadId, agent_mode: "review" });
    expect(firstMsgCmd.content).toContain("org/repo");
    expect(firstMsgCmd.content).toContain("unit-tests");
    // Did NOT merely dump into main composer draft when connected!
    expect(useAppStore.getState().draft).toBe("");

    await waitFor(() => {
      expect(metadataRequests.some((r) => r.url.includes(createdThreadId))).toBe(true);
    });
    expect(metadataRequests[0].body).toMatchObject({
      attachment_type: "pull_request",
      payload: { provider: "github", number: 42, url: prDetail.url },
    });

    // Assistant response renders inside the linked chat feed
    await waitFor(() => {
      const feed = screen.getByTestId("cr-linked-chat-feed");
      expect(feed.textContent).toContain("Investigating");
    });

    // 2. Re-mount CodeReviewPage -> restores the SAME linked thread and reuses it without creating a duplicate thread
    view.unmount();
    render(
      <LanguageProvider locale="en-US">
        <CodeReviewPage route={{ open: true, view: "workspace", prRef: null, initialNumber: 42 }} />
      </LanguageProvider>,
    );
    await screen.findByTestId("pr-side-panel");
    fireEvent.click(screen.getByTestId("cr-linked-chat-tab"));
    expect((await screen.findByTestId("cr-linked-thread-badge")).textContent).toContain(createdThreadId);

    const chatBox = screen.getByLabelText("Ask about this pull request") as HTMLTextAreaElement;
    fireEvent.change(chatBox, { target: { value: "Follow up on test flake" } });
    fireEvent.submit(chatBox.closest("form")!);

    await waitFor(() => {
      expect(wsCommands.filter((c) => c.type === "user_message")).toHaveLength(2);
    });
    expect(wsCommands.filter((c) => c.type === "conversation.create")).toHaveLength(1);
    expect(wsCommands.filter((c) => c.type === "user_message")[1]).toMatchObject({
      conversation_id: createdThreadId,
      display_content: "Follow up on test flake",
    });
  });

  it("retains an unsent description on return but never shows it on the same PR number in another workspace", async () => {
    const reads: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const root = url.searchParams.get("workspace_root")!;
      const item = { number: 42, title: "Review", state: "OPEN", headRefName: "review", baseRefName: "main" };
      if (url.pathname.endsWith("/prs")) return Response.json({ items: [item] });
      if (url.pathname.endsWith("/pending-review")) return Response.json({ comments: [] });
      if (url.pathname.endsWith("/labels/catalog")) return Response.json({ items: [], page: 1, hasMore: false });
      if (url.pathname.endsWith("/reviewers/search")) return Response.json({ items: [] });
      reads.push(root);
      return Response.json({ ...item, body: root, files: [], comments: [] });
    }));
    const page = (open: boolean) => (
      <LanguageProvider locale="en-US">
        <CodeReviewPage route={{ open, view: "workspace", prRef: null, initialNumber: 42 }} />
      </LanguageProvider>
    );
    const view = render(page(true));
    fireEvent.click(await screen.findByRole("button", { name: "Edit description" }));
    const editor = () => screen.queryByRole("textbox", { name: "Edit PR description" }) as HTMLTextAreaElement | null;
    fireEvent.change(editor()!, { target: { value: "Unsent draft" } });
    view.rerender(page(false));
    view.rerender(page(true));
    expect(editor()?.value).toBe("Unsent draft");
    expect(reads).toEqual(["/workspace/github-repo-a"]);
    view.rerender(page(false));
    act(() => useAppStore.setState({ workingDirectory: "/workspace/github-repo-b" }));
    view.rerender(page(true));
    expect(editor()).toBeNull();
    expect(await screen.findByText("/workspace/github-repo-b")).toBeTruthy();
    expect(reads).toEqual(["/workspace/github-repo-a", "/workspace/github-repo-b"]);
  });

  it("aborts in-flight reads when hidden and resumes against the selected workspace on return", async () => {
    const reads: { folder: string | null; signal: AbortSignal }[] = [];
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init!.signal!;
      reads.push({ folder: new URL(String(input)).searchParams.get("workspace_root"), signal });
      return new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true });
      });
    }));
    const page = (open: boolean) => (
      <LanguageProvider locale="en-US">
        <CodeReviewPage route={{ open, view: "workspace", prRef: null, initialNumber: 42 }} />
      </LanguageProvider>
    );
    const view = render(page(true));
    await waitFor(() => expect(reads).toHaveLength(2));
    expect(reads.every(read => read.folder === "/workspace/github-repo-a" && !read.signal.aborted)).toBe(true);
    view.rerender(page(false));
    expect(reads.every(read => read.signal.aborted)).toBe(true);
    act(() => useAppStore.setState({ workingDirectory: "/workspace/github-repo-b" }));
    expect(reads).toHaveLength(2);
    view.rerender(page(true));
    await waitFor(() => expect(reads).toHaveLength(4));
    expect(reads.slice(-2).every(read => read.folder === "/workspace/github-repo-b" && !read.signal.aborted)).toBe(true);
    view.unmount();
    expect(reads.every(read => read.signal.aborted)).toBe(true);
  });

  it("handles Escape with IME composition guard and restores focus to the opener on close", async () => {
    const opener = document.createElement("button");
    opener.textContent = "Open Code Review";
    document.body.appendChild(opener);
    opener.focus();
    const onClose = vi.fn();

    const route = { open: true, view: "workspace" as const, prRef: null, initialNumber: null };
    const { rerender, unmount } = render(
      <LanguageProvider locale="en-US">
        <CodeReviewPage route={route} onClose={onClose} />
      </LanguageProvider>,
    );

    const page = screen.getByTestId("code-review-page");
    expect(document.activeElement).toBe(page);

    const urlInput = screen.getByLabelText("Search or paste a review link") as HTMLInputElement;
    urlInput.focus();

    // IME composition guards must prevent closing.
    fireEvent.keyDown(urlInput, { key: "Escape", isComposing: true });
    fireEvent.keyDown(urlInput, { key: "Escape", keyCode: 229 });
    fireEvent.keyDown(urlInput, { key: "Process" });
    expect(onClose).not.toHaveBeenCalled();

    // Plain Escape closes CodeReviewPage.
    fireEvent.keyDown(urlInput, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Closing (route.open -> false) restores focus to the opener.
    rerender(
      <LanguageProvider locale="en-US">
        <CodeReviewPage route={{ open: false, view: "workspace", prRef: null, initialNumber: null }} onClose={onClose} />
      </LanguageProvider>,
    );
    expect(document.activeElement).toBe(opener);

    unmount();
    opener.remove();
  });

  it("VQ88 inbox: groups PRs by status, shows recent dropdown, navigates into detail and back on Escape", async () => {
    const items = [
      {
        number: 101,
        title: "Needs changes PR",
        state: "OPEN",
        reviewDecision: "CHANGES_REQUESTED",
        headRefName: "feat/changes",
        baseRefName: "main",
        url: "https://github.com/org/repo/pull/101",
        author: { login: "alice" },
        updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
      },
      {
        number: 102,
        title: "Approved PR",
        state: "OPEN",
        reviewDecision: "APPROVED",
        headRefName: "feat/approved",
        baseRefName: "main",
        url: "https://github.com/org/repo/pull/102",
        author: { login: "bob" },
        updatedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
      },
      {
        number: 103,
        title: "Draft PR",
        state: "OPEN",
        isDraft: true,
        headRefName: "feat/draft",
        baseRefName: "main",
        url: "https://github.com/org/repo/pull/103",
        author: { login: "carol" },
      },
      {
        number: 104,
        title: "Merged PR",
        state: "MERGED",
        headRefName: "feat/merged",
        baseRefName: "main",
        url: "https://github.com/org/repo/pull/104",
        author: { login: "dave" },
      },
    ];

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/workspace/github/prs") {
        return Response.json({
          available: true,
          eligible: true,
          authenticated: true,
          viewer_login: "alice",
          items: items.map((item) => ({
            ...item,
            author: { login: "alice" },
            requested_reviewers: [{ login: "alice", name: "Alice", state: "waiting" }],
          })),
          message: "",
        });
      }
      const match = url.pathname.match(/\/api\/workspace\/github\/prs\/(\d+)$/);
      if (match) {
        const found = items.find((item) => item.number === Number(match[1]))!;
        return Response.json({ ...found, headRefOid: "c".repeat(40), files: [], comments: [] });
      }
      if (url.pathname.endsWith("/pending-review")) {
        return Response.json({ provider: "github", pendingReviewId: null, body: "", comments: [] });
      }
      return Response.json({ ok: true });
    }));

    const onClose = vi.fn();
    render(
      <LanguageProvider locale="en-US">
        <CodeReviewPage route={{ open: true, view: "workspace", prRef: null, initialNumber: null }} onClose={onClose} />
      </LanguageProvider>,
    );

    // Starts in Inbox view without auto-selecting the first PR
    const page = screen.getByTestId("code-review-page");
    expect(page.getAttribute("data-view")).toBe("inbox");
    expect(await screen.findByTestId("cr-inbox-row:101")).toBeTruthy();

    // Grouped collapsible sections on Created tab
    expect(screen.getByRole("region", { name: "Changes requested" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Approved" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Drafts" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Recently merged" })).toBeTruthy();

    // Collapsing a section hides its rows
    const draftsToggle = screen.getByRole("button", { name: "Drafts" });
    expect(draftsToggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(draftsToggle);
    expect(draftsToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("cr-inbox-row:103")).toBeNull();

    // Switch to Reviewing tab shows Author column header
    fireEvent.click(screen.getByTestId("cr-tab-reviewing"));
    expect(screen.getAllByRole("columnheader", { name: "Author" }).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId("cr-tab-created"));

    // Click row enters detail view inside the same page
    fireEvent.click(screen.getByTestId("cr-inbox-row:101"));
    expect(page.getAttribute("data-view")).toBe("detail");
    expect(await screen.findByTestId("cr-back-to-inbox-btn")).toBeTruthy();
    expect(await screen.findByTestId("cr-detail-head-sha")).toBeTruthy();

    // Escape in detail view returns to Inbox (does NOT close the route)
    fireEvent.keyDown(page, { key: "Escape" });
    expect(page.getAttribute("data-view")).toBe("inbox");
    expect(onClose).not.toHaveBeenCalled();

    // Focusing empty search input shows #recent-code-reviews dropdown containing PR #101
    const searchInput = screen.getByLabelText("Search or paste a review link");
    fireEvent.focus(searchInput);
    const listbox = await screen.findByRole("listbox", { name: "Recently viewed" });
    expect(listbox.id).toBe("recent-code-reviews");
    expect(within(listbox).getByRole("option", { name: /Needs changes PR/i })).toBeTruthy();

    // Escape closes dropdown first without closing the page
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "Recently viewed" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("filters Created and Reviewing tabs by viewer_login and renders reviewer avatars and CI rollup dots", async () => {
    const items = [
      {
        number: 201,
        title: "Authored by viewer",
        state: "OPEN",
        reviewDecision: "APPROVED",
        headRefName: "feat/mine",
        baseRefName: "main",
        url: "https://github.com/orgA/repoA/pull/201",
        author: { login: "Alice" },
        updatedAt: "2026-12-29T10:00:00Z",
        reviewers: [
          { login: "bob", name: "Bob", state: "approved" },
          { login: "carol", name: "Carol", state: "changes_requested" },
          { login: "dave", name: "Dave", state: "commented" },
          { login: "eve", name: "Eve", state: "waiting" },
        ],
        ci_status: "success",
        status_rollup: { state: "success", total: 2, success: 2, failure: 0, pending: 0, neutral: 0 },
      },
      {
        number: 202,
        title: "Viewer requested to review",
        state: "OPEN",
        headRefName: "feat/review-me",
        baseRefName: "main",
        url: "https://github.com/orgA/repoA/pull/202",
        author: { login: "bob", name: "Bob" },
        updatedAt: "2026-12-29T09:00:00Z",
        requested_reviewers: [{ login: "ALICE", name: "Alice", state: "waiting" }],
        ci_status: "failure",
        status_rollup: { state: "failure", total: 2, success: 1, failure: 1, pending: 0, neutral: 0 },
      },
      {
        number: 203,
        title: "Unrelated PR",
        state: "OPEN",
        headRefName: "feat/other",
        baseRefName: "main",
        url: "https://github.com/orgA/repoA/pull/203",
        author: { login: "carol", name: "Carol" },
        updatedAt: "2026-12-29T08:00:00Z",
        requested_reviewers: [{ login: "dave", name: "Dave", state: "waiting" }],
        ci_status: "unknown",
        status_rollup: null,
      },
    ];

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/workspace/github/prs") {
        return Response.json({
          available: true,
          eligible: true,
          authenticated: true,
          viewer_login: "alice",
          items,
          message: "",
        });
      }
      return Response.json({ ok: true });
    }));

    render(
      <LanguageProvider locale="en-US">
        <CodeReviewPage route={{ open: true, view: "workspace", prRef: null, initialNumber: null }} />
      </LanguageProvider>,
    );

    // Created tab only includes PR authored by alice (case-insensitive)
    expect(await screen.findByTestId("cr-inbox-row:201")).toBeTruthy();
    expect(screen.queryByTestId("cr-inbox-row:202")).toBeNull();
    expect(screen.queryByTestId("cr-inbox-row:203")).toBeNull();

    // Reviewers column shows 3 avatars + +1 overflow, CI dot shows passing counts
    const reviewersCell = screen.getByTestId("cr-reviewers:201");
    expect(within(reviewersCell).getByRole("img", { name: "Bob, Approved" })).toBeTruthy();
    expect(within(reviewersCell).getByRole("img", { name: "Carol, Changes requested" })).toBeTruthy();
    expect(within(reviewersCell).getByRole("img", { name: "Dave, Commented" })).toBeTruthy();
    expect(reviewersCell.textContent).toContain("+1");
    const ciDot201 = screen.getByTestId("cr-ci-dot:201");
    expect(ciDot201.getAttribute("data-ci-status")).toBe("success");
    expect(ciDot201.getAttribute("aria-label")).toContain("2 passed");

    // Reviewing tab only includes PR where alice is requested (case-insensitive)
    fireEvent.click(screen.getByTestId("cr-tab-reviewing"));
    expect(await screen.findByTestId("cr-inbox-row:202")).toBeTruthy();
    expect(screen.queryByTestId("cr-inbox-row:201")).toBeNull();
    expect(screen.queryByTestId("cr-inbox-row:203")).toBeNull();
    const ciDot202 = screen.getByTestId("cr-ci-dot:202");
    expect(ciDot202.getAttribute("data-ci-status")).toBe("failure");
    expect(ciDot202.getAttribute("aria-label")).toContain("1 failed");
  });

  it("shows honest fallback banners when viewer_login is unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/workspace/github/prs") {
        return Response.json({
          available: true,
          eligible: true,
          authenticated: true,
          viewer_login: null,
          items: [
            {
              number: 301,
              title: "Repo PR when viewer unknown",
              state: "OPEN",
              headRefName: "feat/a",
              baseRefName: "main",
              url: "https://github.com/orgA/repoA/pull/301",
              author: { login: "someone" },
            },
          ],
          message: "",
        });
      }
      return Response.json({ ok: true });
    }));

    render(
      <LanguageProvider locale="en-US">
        <CodeReviewPage route={{ open: true, view: "workspace", prRef: null, initialNumber: null }} />
      </LanguageProvider>,
    );

    // Created tab never silently hides all items; shows honest fallback banner
    expect(await screen.findByTestId("cr-inbox-row:301")).toBeTruthy();
    expect(screen.getByTestId("cr-viewer-fallback-banner")).toBeTruthy();

    // Reviewing tab does not fake assignments; shows honest unavailable hint
    fireEvent.click(screen.getByTestId("cr-tab-reviewing"));
    expect(await screen.findByTestId("cr-viewer-unavailable-hint")).toBeTruthy();
    expect(screen.queryByTestId("cr-inbox-row:301")).toBeNull();
  });
});
