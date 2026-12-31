/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ toast: vi.fn() }));

vi.mock("./DialogService", () => ({ showConfirm: vi.fn(async () => true) }));
vi.mock("./ToastContainer", () => ({ pushToast: mocks.toast }));

import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { CodeReviewPage } from "./CodeReviewPage";

const prSummary = {
  number: 42,
  title: "Fix review workflow",
  state: "OPEN",
  headRefName: "feat/review",
  baseRefName: "main",
  url: "https://github.com/org/repo/pull/42",
  author: { login: "alice" },
};

interface MockState {
  labels: Array<{ name: string }>;
  comments: Array<Record<string, unknown>>;
  catalog: Array<{ name: string; color?: string; description?: string }>;
  catalogPages: Record<number, Array<{ name: string; color?: string; description?: string }>>;
  failCatalog: boolean;
  catalogCalls: number[];
  failAddLabel: boolean;
  failRemoveLabel: boolean;
  labelRequests: Array<{ method: string; body: unknown }>;
  failAddReviewer: boolean;
  reviewerRequests: Array<{ method: string; body: unknown }>;
  failReviewerSearch: boolean;
  reviewerSearchQueries: string[];
  reviewerItems: Record<string, Array<{ login: string; name?: string }>>;
  failReaction: boolean;
  reactionRequests: Array<{ pathname: string; body: unknown }>;
  reactions: Record<string, number>;
  viewerReactions: string[];
}

function makeState(): MockState {
  return {
    labels: [{ name: "existing" }],
    comments: [{
      id: "9001",
      databaseId: "9001",
      nodeId: "IC_issue_1",
      commentType: "issue",
      author: "alice",
      body: "Remote comment",
      createdAt: "2026-01-01T00:00:00Z",
      source: "github",
      reactions: { "👍": 1 },
      viewerReactions: [],
    }],
    catalog: [{ name: "bug", color: "#d73a4a", description: "Something is broken" }, { name: "docs", color: "#0075ca" }],
    catalogPages: {
      1: [{ name: "bug", color: "#d73a4a", description: "Something is broken" }, { name: "docs", color: "#0075ca" }],
      2: [{ name: "release", color: "#0e8a16" }],
    },
    failCatalog: false,
    catalogCalls: [],
    failAddLabel: false,
    failRemoveLabel: false,
    labelRequests: [],
    failAddReviewer: false,
    reviewerRequests: [],
    failReviewerSearch: false,
    reviewerSearchQueries: [],
    reviewerItems: {
      "": [{ login: "alice", name: "Alice" }],
      bo: [{ login: "bob", name: "Bob" }],
      carol: [{ login: "carol", name: "Carol" }],
    },
    failReaction: false,
    reactionRequests: [],
    reactions: { "👍": 1 },
    viewerReactions: [],
  };
}

let state: MockState;

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method || "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.pathname === "/api/workspace/github/prs") {
      return Response.json({ available: true, eligible: true, authenticated: true, items: [prSummary], message: "" });
    }
    if (url.pathname === "/api/workspace/github/prs/42" && method === "GET") {
      return Response.json({
        ...prSummary,
        headRefOid: "a".repeat(40),
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        files: [],
        labels: state.labels,
        comments: state.comments.map((comment) => ({
          ...comment,
          reactions: { ...state.reactions },
          viewerReactions: [...state.viewerReactions],
        })),
      });
    }
    if (url.pathname.endsWith("/pending-review")) {
      return Response.json({ provider: "github", number: 42, pendingReviewId: null, body: "", comments: [] });
    }
    if (url.pathname.endsWith("/labels/catalog")) {
      const page = Number(url.searchParams.get("page") || "1");
      state.catalogCalls.push(page);
      if (state.failCatalog) return Response.json({ detail: "labels down" }, { status: 500 });
      const items = state.catalogPages[page] ?? [];
      return Response.json({ provider: "github", items, page, hasMore: Boolean(state.catalogPages[page + 1]) });
    }
    if (url.pathname.endsWith("/labels") && method === "POST") {
      state.labelRequests.push({ method, body });
      if (Array.isArray(body?.add) && state.failAddLabel) {
        return Response.json({ detail: "label add failed" }, { status: 422 });
      }
      if (Array.isArray(body?.remove) && state.failRemoveLabel) {
        return Response.json({ detail: "label remove failed" }, { status: 422 });
      }
      if (Array.isArray(body?.add)) {
        for (const name of body.add as string[]) {
          if (!state.labels.some((label) => label.name === name)) state.labels.push({ name });
        }
      }
      if (Array.isArray(body?.remove)) {
        const remove = new Set(body.remove as string[]);
        state.labels = state.labels.filter((label) => !remove.has(label.name));
      }
      return Response.json({ ok: true, number: 42 });
    }
    if (url.pathname.endsWith("/reviewers/search")) {
      const q = url.searchParams.get("q") || "";
      state.reviewerSearchQueries.push(q);
      if (state.failReviewerSearch) return Response.json({ detail: "reviewer search failed" }, { status: 502 });
      return Response.json({ provider: "github", items: state.reviewerItems[q] ?? [], incomplete: q === "bo" });
    }
    if (url.pathname.endsWith("/reviewers") && method === "POST") {
      state.reviewerRequests.push({ method, body });
      if (state.failAddReviewer) return Response.json({ detail: "reviewer add failed" }, { status: 422 });
      return Response.json({ ok: true, number: 42 });
    }
    if (url.pathname.endsWith("/comments/9001/reactions") && method === "POST") {
      state.reactionRequests.push({ pathname: url.pathname, body });
      if (state.failReaction) return Response.json({ detail: "reaction failed" }, { status: 502 });
      if (body?.action === "add") {
        state.reactions = { "👍": 2 };
        state.viewerReactions = ["👍"];
      } else {
        state.reactions = { "👍": 1 };
        state.viewerReactions = [];
      }
      return Response.json({
        ok: true,
        number: 42,
        comment_id: "9001",
        reactions: state.reactions,
        viewerReactions: state.viewerReactions,
      });
    }
    return Response.json({ detail: `unexpected ${method} ${url.pathname}` }, { status: 404 });
  }));
}

function renderPage() {
  return render(
    <LanguageProvider locale="zh-CN">
      <CodeReviewPage route={{ open: true, view: "workspace", prRef: null, initialNumber: 42 }} />
    </LanguageProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  state = makeState();
  installFetch();
  useAppStore.setState({
    workingDirectory: "/workspace/repo",
    conversationId: "conv-1",
    isConnected: true,
    conversations: [],
    messages: [],
    sideChats: {},
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Code Review labels catalog, reviewer search, and reactions", () => {
  it.each([
    ["zh-CN", "我创建的", "待审查"],
    ["en-US", "Created", "Reviewing"],
  ] as const)("uses Codex inbox tab labels in %s", async (locale, created, reviewing) => {
    render(
      <LanguageProvider locale={locale}>
        <CodeReviewPage route={{ open: true, view: "workspace", prRef: null, initialNumber: null }} />
      </LanguageProvider>,
    );
    await screen.findByTestId("cr-tab-created");
    expect(screen.getByTestId("cr-tab-created").textContent).toBe(created);
    expect(screen.getByTestId("cr-tab-reviewing").textContent).toBe(reviewing);
  });

  it("loads repository labels, paginates, filters, applies and removes with Codex error copy", async () => {
    renderPage();
    await screen.findByTestId("pr-side-panel");
    const catalog = await screen.findByTestId("pr-label-catalog");
    await waitFor(() => expect(within(catalog).getByTestId("pr-label-option:bug")).toBeTruthy());
    expect(catalog.querySelector('[data-testid="pr-label-option:existing"]')).toBeNull();
    expect(state.catalogCalls).toEqual([1]);

    // Load more labels (page 2)
    fireEvent.click(screen.getByTestId("pr-labels-more"));
    expect(await screen.findByTestId("pr-label-option:release")).toBeTruthy();
    expect(state.catalogCalls).toEqual([1, 2]);

    // Client-side catalog search
    fireEvent.change(screen.getByTestId("pr-labels-search"), { target: { value: "doc" } });
    expect(screen.getByTestId("pr-label-option:docs")).toBeTruthy();
    expect(screen.queryByTestId("pr-label-option:release")).toBeNull();
    fireEvent.change(screen.getByTestId("pr-labels-search"), { target: { value: "zzz" } });
    expect(screen.getByTestId("pr-labels-no-matches").textContent).toBe("未找到匹配的标签");
    fireEvent.change(screen.getByTestId("pr-labels-search"), { target: { value: "doc" } });

    // Add failure keeps the option available and shows codeReview.labels.addFailed
    state.failAddLabel = true;
    fireEvent.click(screen.getByTestId("pr-label-option:docs"));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("无法添加 docs", "error", 5000));
    expect(screen.getByTestId("pr-label-option:docs")).toBeTruthy();

    // Successful add removes the option from the catalog and shows the applied chip
    state.failAddLabel = false;
    fireEvent.click(screen.getByTestId("pr-label-option:docs"));
    expect(await screen.findByTestId("pr-label:docs")).toBeTruthy();
    await waitFor(() => expect(screen.queryByTestId("pr-label-option:docs")).toBeNull());
    expect(state.labelRequests.at(-1)?.body).toMatchObject({ add: ["docs"] });

    // Remove failure keeps the applied chip and surfaces removeFailed copy
    state.failRemoveLabel = true;
    fireEvent.click(screen.getByTestId("pr-label-remove:existing"));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("未能移除 existing", "error", 5000));
    expect(screen.getByTestId("pr-label:existing")).toBeTruthy();

    state.failRemoveLabel = false;
    fireEvent.click(screen.getByTestId("pr-label-remove:existing"));
    await waitFor(() => expect(screen.queryByTestId("pr-label:existing")).toBeNull());
    expect(state.labelRequests.at(-1)?.body).toMatchObject({ remove: ["existing"] });
  });

  it("shows catalog failure with retry and recovers fresh input", async () => {
    state.failCatalog = true;
    renderPage();
    await screen.findByTestId("pr-side-panel");
    const error = await screen.findByTestId("pr-labels-error");
    expect(error.textContent).toContain("无法加载代码仓库标签");
    state.failCatalog = false;
    fireEvent.click(screen.getByTestId("pr-labels-retry"));
    expect(await screen.findByTestId("pr-label-option:bug")).toBeTruthy();
  });

  it("searches reviewers, keeps typed input on add failure, and clears it on success", async () => {
    renderPage();
    await screen.findByTestId("pr-side-panel");
    const input = screen.getByTestId("pr-reviewer-search") as HTMLInputElement;
    expect(input.getAttribute("placeholder")).toBe("请求谁来评审…");
    fireEvent.focus(input);
    expect(await screen.findByTestId("pr-reviewer-option:alice")).toBeTruthy();
    expect(state.reviewerSearchQueries[0]).toBe("");

    fireEvent.change(input, { target: { value: "bo" } });
    expect(await screen.findByTestId("pr-reviewer-option:bob")).toBeTruthy();
    expect(screen.getByTestId("pr-reviewer-incomplete").textContent).toBe("审阅者列表不完整");

    // Submit failure keeps the typed text so the user can retry.
    state.failAddReviewer = true;
    fireEvent.change(input, { target: { value: "carol" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("reviewer add failed", "error", 5000));
    expect(input.value).toBe("carol");

    state.failAddReviewer = false;
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(state.reviewerRequests.at(-1)?.body).toMatchObject({ add: ["carol"] }));
    await waitFor(() => expect(input.value).toBe(""));
    const reviewerSection = screen.getByTestId("pr-reviewers-section");
    expect(within(reviewerSection).getByText("@carol")).toBeTruthy();
  });

  it("shows reviewer search error with retry", async () => {
    state.failReviewerSearch = true;
    renderPage();
    await screen.findByTestId("pr-side-panel");
    const input = screen.getByTestId("pr-reviewer-search");
    fireEvent.focus(input);
    expect((await screen.findByTestId("pr-reviewer-error")).textContent).toContain("无法搜索 GitHub 用户");
    state.failReviewerSearch = false;
    fireEvent.change(input, { target: { value: "bo" } });
    fireEvent.click(screen.getByTestId("pr-reviewer-retry"));
    expect(await screen.findByTestId("pr-reviewer-option:bob")).toBeTruthy();
  });

  it("sends comment reactions to the backend, rolls back nothing on failure, and retries", async () => {
    renderPage();
    await screen.findByTestId("pr-side-panel");
    const chip = () => screen.getByTestId("pr-reaction:9001:👍") as HTMLButtonElement;
    expect(chip().getAttribute("aria-pressed")).toBe("false");
    expect(chip().textContent).toContain("👍 1");

    state.failReaction = true;
    fireEvent.click(chip());
    await waitFor(() => expect(state.reactionRequests).toHaveLength(1));
    expect(state.reactionRequests[0].body).toMatchObject({
      emoji: "👍",
      action: "add",
      comment_type: "issue",
      node_id: "IC_issue_1",
    });
    const error = await screen.findByTestId("pr-reaction-error:9001");
    expect(error.textContent).toContain("无法加载或更新表情回应");
    expect(chip().textContent).toContain("👍 1");
    expect(chip().getAttribute("aria-pressed")).toBe("false");

    state.failReaction = false;
    fireEvent.click(screen.getByTestId("pr-reaction-retry:9001"));
    await waitFor(() => expect(chip().getAttribute("aria-pressed")).toBe("true"));
    expect(chip().textContent).toContain("👍 2");
    expect(screen.queryByTestId("pr-reaction-error:9001")).toBeNull();

    fireEvent.click(chip());
    await waitFor(() => expect(chip().getAttribute("aria-pressed")).toBe("false"));
    expect(chip().textContent).toContain("👍 1");
    expect(state.reactionRequests.at(-1)?.body).toMatchObject({
      emoji: "👍",
      action: "remove",
      comment_type: "issue",
      node_id: "IC_issue_1",
    });
  });
});
