/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  return { fetch: vi.fn(), sessionId: "connected-session" as string | null };
});
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => mocks.sessionId ? { sessionId: mocks.sessionId } : null }));
vi.mock("./api", () => ({ apiBase: () => "http://127.0.0.1:8000", authHeaders: (extra: object) => ({ ...extra, "X-MiniCode-Token": "secret" }),
  fetchWithTimeout: mocks.fetch, errorMessageFromResponseText: (body: string) => JSON.parse(body).detail,
  ApiError: class extends Error { constructor(public status: number, message: string) { super(message); } } }));
import { bindWorkspaceOwnerRuntime } from "./workspace-owner";
import { searchWorkspaceText } from "./workspace-search";
import type { WorkspaceFileOwner } from "../stores/types";

const owner: WorkspaceFileOwner = { scopeId: "conversation:captured", conversationId: "captured", executionCwd: "/tasks/real", browserRoot: "/tasks", environmentId: "source-owner" };
const options = { query: "needle", regex: false, caseSensitive: true, wholeWord: false, include: "**/*.{ts,tsx}, docs/**", exclude: "generated/**\n**/*.test.*" };
const url = () => new URL(String(mocks.fetch.mock.calls[0][0]));

beforeEach(() => {
  mocks.sessionId = "connected-session";
  mocks.fetch.mockReset().mockResolvedValue(new Response(JSON.stringify({ workspace_root: "/tasks/real/selected", files: [], match_count: 0, issues: [], truncated: false })));
  bindWorkspaceOwnerRuntime(() => ({ session_id: "connected-session", conversation_id: "current-other", workspace_root: "/current-other" }));
});
afterEach(() => bindWorkspaceOwnerRuntime(() => undefined));

describe("Files text search request ownership", () => {
  it("uses the browser namespace and captured executor while retaining the chosen search directory", async () => {
    const root = "/tasks/real/selected";
    const controller = new AbortController();
    await searchWorkspaceText(root, options, [], controller.signal, owner);
    expect(url().pathname).toBe("/api/workspace/browser-search-content");
    expect(Object.fromEntries(url().searchParams)).toEqual({ workspace_root: owner.executionCwd, path: root,
      session_id: "connected-session", conversation_id: "captured", environment_id: "source-owner" });
    const request = mocks.fetch.mock.calls[0][1];
    expect(request.signal).toBe(controller.signal);
    expect(JSON.parse(request.body)).toEqual({ query: "needle", regex: false, case_sensitive: true, whole_word: false,
      include: ["**/*.{ts,tsx}", "docs/**"], exclude: ["generated/**", "**/*.test.*"], buffers: [] });
  });

  it("admits the declared projectless browser ancestor through the same captured owner", async () => {
    await searchWorkspaceText(owner.browserRoot, options, [], undefined, owner);
    expect(Object.fromEntries(url().searchParams)).toMatchObject({ workspace_root: owner.executionCwd, path: owner.browserRoot,
      conversation_id: owner.conversationId });
    expect(url().pathname).toBe("/api/workspace/browser-search-content");
  });

  it("searches detached Home without borrowing the current conversation", async () => {
    const home = { scopeId: "home:/detached", conversationId: null, executionCwd: "/detached", browserRoot: "/detached" };
    await searchWorkspaceText("/detached/selected", options, [], undefined, home);
    expect(url().pathname).toBe("/api/workspace/search-content");
    expect(Object.fromEntries(url().searchParams)).toEqual({ workspace_root: "/detached/selected" });
  });

  it("keeps the editor's live-buffer search and actual request error", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ detail: "Workspace folder is not trusted." }), { status: 403 }));
    await expect(searchWorkspaceText("/current-other", options, [{ path: "/current-other/keep.ts", content: "unsaved",
      original: "saved", content_hash: "original-hash", read_only: false }])).rejects.toThrow("Workspace folder is not trusted.");
    expect(Object.fromEntries(url().searchParams)).toEqual({ workspace_root: "/current-other", session_id: "connected-session", conversation_id: "current-other" });
    expect(JSON.parse(mocks.fetch.mock.calls[0][1].body).buffers[0]).toMatchObject({ path: "keep.ts", content: "unsaved", content_hash: "original-hash" });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
});
