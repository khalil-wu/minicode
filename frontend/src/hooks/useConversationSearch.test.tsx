/* @vitest-environment jsdom */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { useConversationSearch } from "./useConversationSearch";

const { search, connection } = vi.hoisted(() => ({ search: vi.fn(), connection: { sessionId: "owner-A" } }));
vi.mock("./useWebSocket", () => ({ getWebSocket: () => connection }));
vi.mock("../protocol/conversation-search", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/conversation-search")>(),
  searchConversations: search,
}));

const hit = (id: string) => ({ conversation: { id, title: id, archived: false }, message_id: `message-${id}`, snippet: "body needle" });
const tick = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(200); }); };

beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks(); connection.sessionId = "owner-A";
  useAppStore.setState({ isConnected: true });
  search.mockResolvedValue({ data: [], next_cursor: null });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("debounces typing and ignores a late response after query replacement and close", async () => {
  let finishOld!: (value: unknown) => void;
  search.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
  const view = renderHook(({ query, enabled }) => useConversationSearch({ query, enabled }), { initialProps: { query: "old", enabled: true } });
  await tick();
  const oldSignal = search.mock.calls[0][0].signal as AbortSignal;
  view.rerender({ query: "n", enabled: true });
  view.rerender({ query: "new", enabled: true });
  expect(oldSignal.aborted).toBe(true);
  expect(view.result.current.results).toEqual([]);
  search.mockResolvedValueOnce({ data: [hit("new")], next_cursor: null });
  await tick();
  await act(async () => { finishOld({ data: [hit("old")], next_cursor: null }); });
  expect(search).toHaveBeenCalledTimes(2);
  expect(search.mock.calls[1][0].query).toBe("new");
  expect(view.result.current.results.map(result => result.conversation.id)).toEqual(["new"]);
  view.rerender({ query: "new", enabled: false });
  expect((search.mock.calls[1][0].signal as AbortSignal).aborted).toBe(true);
  expect(view.result.current.results).toEqual([]);
  await tick();
  expect(search).toHaveBeenCalledTimes(2);
});

it("follows real cursors across empty scan pages and fills only the remaining result quota", async () => {
  search.mockResolvedValueOnce({ data: [], next_cursor: "scan-next" })
    .mockResolvedValueOnce({ data: [hit("first"), hit("second")], next_cursor: "matches-next" })
    .mockResolvedValueOnce({ data: Array.from({ length: 48 }, (_, i) => hit(`page-${i}`)), next_cursor: "more" })
    .mockResolvedValueOnce({ data: [hit("last")], next_cursor: null });
  const view = renderHook(() => useConversationSearch({ query: "needle", enabled: true, archived: true, project: "C:/alpha", sort: "created" }));
  await tick();
  expect(search.mock.calls.map(call => [call[0].cursor, call[0].limit])).toEqual([["", 50], ["scan-next", 50], ["matches-next", 48]]);
  expect(search.mock.calls[2][0]).toMatchObject({ sessionId: "owner-A", archived: true, project: "C:/alpha", sort: "created" });
  expect(view.result.current.results).toHaveLength(50);
  await act(async () => { view.result.current.loadMore(); });
  expect(search.mock.calls[3][0].cursor).toBe("more");
  expect(view.result.current.results).toHaveLength(51);
  expect(view.result.current.hasMore).toBe(false);
});

it("aborts a previous session and keeps its late response out of the new owner", async () => {
  let finishOld!: (value: unknown) => void;
  search.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
  const view = renderHook(() => useConversationSearch({ query: "needle", enabled: true }));
  await tick();
  connection.sessionId = "owner-B";
  view.rerender();
  search.mockResolvedValueOnce({ data: [hit("B")], next_cursor: null });
  await tick();
  await act(async () => { finishOld({ data: [hit("A")], next_cursor: null }); });
  expect((search.mock.calls[0][0].signal as AbortSignal).aborted).toBe(true);
  expect(search.mock.calls[1][0].sessionId).toBe("owner-B");
  expect(view.result.current.results.map(result => result.conversation.id)).toEqual(["B"]);
});

it("shows actual request errors and does not turn failure into an empty successful page", async () => {
  search.mockRejectedValueOnce(new Error("stored transcript is unreadable"));
  const view = renderHook(() => useConversationSearch({ query: "needle", enabled: true }));
  await tick();
  expect(view.result.current.error).toBe("stored transcript is unreadable");
  expect(view.result.current.loading).toBe(false);
  expect(view.result.current.results).toEqual([]);
});

it("does not request bodies when the feature or surface is disabled", async () => {
  const view = renderHook(() => useConversationSearch({ query: "needle", enabled: false }));
  await tick();
  expect(search).not.toHaveBeenCalled();
  expect(view.result.current.loading).toBe(false);
});

it("removes permanently deleted ids immediately, prevents in-flight resurrection, and retries failed pages", async () => {
  let finishPage2!: (value: unknown) => void;
  const page1Fillers = Array.from({ length: 48 }, (_, idx) => hit(`filler-${idx}`));
  search
    .mockResolvedValueOnce({ data: [hit("keep"), hit("del-1"), ...page1Fillers], next_cursor: "page-2" })
    .mockImplementationOnce(() => new Promise(resolve => { finishPage2 = resolve; }));

  const view = renderHook(() => useConversationSearch({ query: "needle", enabled: true, archived: true }));
  await tick();
  expect(view.result.current.results.slice(0, 2).map(r => r.conversation.id)).toEqual(["keep", "del-1"]);
  expect(view.result.current.results).toHaveLength(50);

  // Trigger page-2 load while del-1 is deleted in-flight.
  act(() => { view.result.current.loadMore(); });
  act(() => { view.result.current.removeConversationIds(["del-1"]); });
  expect(view.result.current.results.some(r => r.conversation.id === "del-1")).toBe(false);
  expect(view.result.current.results[0].conversation.id).toBe("keep");

  // Late response carrying del-1 again must not resurrect it.
  await act(async () => { finishPage2({ data: [hit("del-1"), hit("page-2-ok"), ...Array.from({ length: 48 }, (_, idx) => hit(`p2-${idx}`))], next_cursor: "page-3" }); });
  expect(view.result.current.results.some(r => r.conversation.id === "del-1")).toBe(false);
  expect(view.result.current.results.some(r => r.conversation.id === "page-2-ok")).toBe(true);

  // Failed page-3 can be retried using preserved cursor without losing earlier results.
  search.mockRejectedValueOnce(new Error("search page 3 failed"));
  await act(async () => { view.result.current.loadMore(); });
  expect(view.result.current.error).toBe("search page 3 failed");
  expect(view.result.current.results.some(r => r.conversation.id === "page-2-ok")).toBe(true);

  search.mockResolvedValueOnce({ data: [hit("page-3-ok")], next_cursor: null });
  await act(async () => { view.result.current.retry(); });
  expect(view.result.current.error).toBe("");
  expect(view.result.current.results.some(r => r.conversation.id === "page-3-ok")).toBe(true);
  expect(view.result.current.hasMore).toBe(false);
});

it("W7FE4-05: clamps oversized queries to 512 chars and blocks search when disconnected", async () => {
  const { MAX_CONVERSATION_SEARCH_QUERY_LENGTH } = await import("./useConversationSearch");
  search.mockResolvedValue({ data: [], next_cursor: null });
  const oversized = "x".repeat(MAX_CONVERSATION_SEARCH_QUERY_LENGTH + 40);
  renderHook(() => useConversationSearch({ enabled: true, query: oversized }));
  await tick();
  expect(search).toHaveBeenCalledTimes(1);
  expect((search.mock.calls[0][0] as { query: string }).query.length).toBe(MAX_CONVERSATION_SEARCH_QUERY_LENGTH);

  search.mockClear();
  useAppStore.setState({ isConnected: false });
  const disconnected = renderHook(() => useConversationSearch({ enabled: true, query: "offline-check" }));
  await tick();
  expect(search).not.toHaveBeenCalled();
  expect(disconnected.result.current.error).toBeTruthy();
});

it("AUDIT261205-FE-016: integrates desktop cross-host chatSearch worker chunks, hostId dedupe, offset pagination, and error retry", async () => {
  let chunkListener: ((payload: { searchId?: string; items?: Array<Record<string, unknown>> }) => void) | null = null;
  let resolveWorkerPage1!: (value: unknown) => void;
  const workerQuery = vi.fn()
    .mockImplementationOnce(() => new Promise((resolve) => { resolveWorkerPage1 = resolve; }))
    .mockResolvedValueOnce({
      query: "cluster",
      results: [
        {
          hostId: "ssh-gpu",
          hostKind: "ssh",
          hostName: "GPU Box",
          threadId: "gpu-page-2",
          title: "GPU Page 2 Thread",
          snippet: "cluster page 2 snippet",
          updatedAt: Date.parse("2026-12-05T11:00:00Z"),
          archived: false,
        },
      ],
      total: 3,
      hasMore: false,
      nextOffset: null,
      cancelled: false,
    });
  const onChunk = vi.fn((cb: (payload: { searchId?: string; items?: Array<Record<string, unknown>> }) => void) => {
    chunkListener = cb;
    return () => { if (chunkListener === cb) chunkListener = null; };
  });

  const prevRuntime = window.__MINICODE_RUNTIME__;
  window.__MINICODE_RUNTIME__ = {
    ...(prevRuntime ?? {}),
    desktop: {
      ...(prevRuntime?.desktop ?? {}),
      chatSearch: { query: workerQuery, onChunk },
    } as never,
  };

  try {
    search.mockResolvedValueOnce({
      data: [{
        conversation: { id: "shared-id", title: "Local Shared", archived: false, updated_at: "2026-12-05T12:00:00Z" },
        message_id: "msg-local-99",
        snippet: "exact local body needle",
      }],
      next_cursor: null,
    });

    const view = renderHook(() => useConversationSearch({ query: "cluster", enabled: true }));
    await tick();

    expect(workerQuery).toHaveBeenCalledTimes(1);
    const firstCall = workerQuery.mock.calls[0][0] as { query: string; streamChunks: boolean; searchId: string; offset: number };
    expect(firstCall.query).toBe("cluster");
    expect(firstCall.streamChunks).toBe(true);
    expect(firstCall.offset).toBe(0);
    expect(typeof firstCall.searchId).toBe("string");

    // Incremental chunk from matching searchId streams Host B hit immediately before worker resolves;
    // mismatched searchId chunk is ignored.
    act(() => {
      chunkListener?.({
        searchId: "stale-other-search",
        items: [{ hostId: "ssh-stale", threadId: "stale-1", title: "Stale", snippet: "ignore me" }],
      });
      chunkListener?.({
        searchId: firstCall.searchId,
        items: [{
          hostId: "ssh-gpu",
          hostKind: "ssh",
          hostName: "GPU Box",
          threadId: "shared-id",
          title: "Remote GPU Shared",
          snippet: "cluster training logs",
          updatedAt: Date.parse("2026-12-05T11:30:00Z"),
          archived: false,
        }],
      });
    });
    expect(view.result.current.results.some((r) => r.host_id === "ssh-gpu" && r.conversation.id === "shared-id")).toBe(true);
    expect(view.result.current.results.some((r) => r.host_id === "ssh-stale")).toBe(false);

    // Final worker page 1 resolves with same threadId on both local & ssh-gpu + hasMore=true
    await act(async () => {
      resolveWorkerPage1({
        query: "cluster",
        results: [
          {
            hostId: "local",
            hostKind: "local",
            hostName: "Local",
            threadId: "shared-id",
            title: "Local Shared",
            snippet: "catalog preview",
            updatedAt: Date.parse("2026-12-05T12:00:00Z"),
            archived: false,
          },
          {
            hostId: "ssh-gpu",
            hostKind: "ssh",
            hostName: "GPU Box",
            threadId: "shared-id",
            title: "Remote GPU Shared",
            snippet: "cluster training logs",
            updatedAt: Date.parse("2026-12-05T11:30:00Z"),
            archived: false,
          },
        ],
        total: 3,
        hasMore: true,
        nextOffset: 2,
        cancelled: false,
      });
    });

    // Both local:shared-id (keeping exact REST message_id) and ssh-gpu:shared-id are retained with host_id!
    expect(view.result.current.results).toHaveLength(2);
    const localHit = view.result.current.results.find((r) => r.host_id === "local");
    const remoteHit = view.result.current.results.find((r) => r.host_id === "ssh-gpu");
    expect(localHit?.message_id).toBe("msg-local-99");
    expect(remoteHit?.host_name).toBe("GPU Box");
    expect(view.result.current.hasMore).toBe(true);

    // loadMore fetches worker offset=2 without re-running completed REST lane
    await act(async () => { view.result.current.loadMore(); });
    expect(workerQuery).toHaveBeenCalledTimes(2);
    expect(workerQuery.mock.calls[1][0]).toMatchObject({ offset: 2 });
    expect(view.result.current.results.some((r) => r.conversation.id === "gpu-page-2" && r.host_id === "ssh-gpu")).toBe(true);
    expect(view.result.current.hasMore).toBe(false);
  } finally {
    window.__MINICODE_RUNTIME__ = prevRuntime;
  }
});
