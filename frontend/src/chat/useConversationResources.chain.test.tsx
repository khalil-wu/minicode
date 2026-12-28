/* @vitest-environment jsdom */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolCallRecord } from "../lib/tool-call-reducer";
import { useAppStore } from "../stores";
import type { ChatMessage } from "../stores/types";
import { useConversationResources } from "./useConversationResources";

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "captured-session" }) }));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(), apiBase: () => "http://127.0.0.1:8000", fetchWithTimeout: mocks.fetch }));
const response = (body: unknown) => ({ ok: true, json: async () => body });
const record = (id: string, path: string): ToolCallRecord => ({ id, name: "present_file", args: {}, status: "success", startedAt: 1,
  outputFiles: [{ path, size: 1, isImage: false, purpose: "output" }] });
const input = (id: string, url: string): ChatMessage => ({ id, role: "user", content: url, timestamp: 1 });

beforeEach(() => {
  mocks.fetch.mockReset();
  useAppStore.setState({ conversationId: "active", messages: [], conversations: [], conversationMessages: {}, sideChats: {}, conversationHistoryPages: {},
    isConnected: true, workingDirectory: "/active-workspace", draft: "Unsaved active draft" });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("complete resource read projection", () => {
  it("reads hidden history and every tool page, lets live records win, and preserves readers and drafts", async () => {
    const live: ChatMessage[] = [{ id: "latest", role: "assistant", content: "Live answer", timestamp: 3, terminalStatus: "completed",
      toolPage: { before: 30, remaining: 2, total: 3, revision: "actual-revision" },
      blocks: [{ type: "tool_call", transcriptIndex: 31, record: record("same-call", "reports/live.txt") }] }];
    const sideChats = { hidden: { id: "hidden", messages: live, isStreaming: false, draft: "Unsaved hidden draft", workspaceRoot: "/captured-owner" } };
    const pages = { hidden: { beforeMessageId: "latest", hasMore: true, loading: false } };
    const activeMessages = [input("active-input", "https://active.test/only")];
    useAppStore.setState({ conversations: [{ id: "hidden", title: "Hidden", updatedAt: "", executionCwd: "/captured-owner", messageCount: 3 }],
      messages: activeMessages, sideChats, conversationHistoryPages: pages });
    const hydrate = vi.spyOn(useAppStore.getState(), "hydrateConversationMessages");
    mocks.fetch.mockImplementation(async request => {
      const url = new URL(String(request));
      if (url.pathname.endsWith("/messages")) return response({ transcript: [
        { id: "old-input", role: "user", content: "[Historical source](https://history.test/source)", timestamp: 1 },
        { id: "old-output", role: "assistant", content: "", timestamp: 2, terminal_status: "completed",
          reply_attachments: [{ path: "reports/historical.txt", size: 1, is_image: false, purpose: "output" }] },
      ], transcript_page: { before_message_id: "old-input", has_more: false } });
      if (url.searchParams.get("before") === "30") return response({ blocks: [{ type: "tool_call", transcriptIndex: 20, record: record("same-call", "reports/stale.txt") }],
        tool_page: { before: 20, remaining: 1, total: 3, revision: "actual-revision" } });
      return response({ blocks: [{ type: "tool_call", transcriptIndex: 0, record: record("historical-call", "reports/older-tool.txt") }],
        tool_page: { before: 0, remaining: 0, total: 3, revision: "actual-revision" } });
    });
    const { result } = renderHook(() => useConversationResources("hidden"));
    await waitFor(() => expect(result.current.sources.map(item => item.label)).toContain("Historical source"));
    expect(result.current.outputs.map(item => item.label).sort()).toEqual(["historical.txt", "live.txt", "older-tool.txt"]);
    expect(result.current.outputs.every(item => item.workspaceRoot === "/captured-owner" && item.conversationId === "hidden")).toBe(true);
    expect(hydrate).not.toHaveBeenCalled();
    const state = useAppStore.getState();
    expect(state.messages).toBe(activeMessages);
    expect(state.sideChats).toBe(sideChats);
    expect(state.sideChats.hidden.messages).toBe(live);
    expect(state.sideChats.hidden.draft).toBe("Unsaved hidden draft");
    expect(state.draft).toBe("Unsaved active draft");
    expect(state.conversationHistoryPages).toBe(pages);
    expect(live[0].toolPage?.remaining).toBe(2);
    const requests = mocks.fetch.mock.calls.map(([url]) => new URL(String(url)));
    expect(requests.map(url => url.pathname)).toEqual(["/api/conversations/hidden/messages", "/api/conversations/hidden/messages/latest/tools", "/api/conversations/hidden/messages/latest/tools"]);
    expect(requests.every(url => url.searchParams.get("session_id") === "captured-session")).toBe(true);
    expect(requests.slice(1).map(url => [url.searchParams.get("before"), url.searchParams.get("revision")])).toEqual([["30", "actual-revision"], ["20", "actual-revision"]]);
  });

  it("cancels the old owner and rejects a late resource response after switching", async () => {
    let finish!: (value: ReturnType<typeof response>) => void;
    let oldSignal!: AbortSignal;
    mocks.fetch.mockImplementationOnce((_request, init) => { oldSignal = init.signal; return new Promise(resolve => { finish = resolve; }); });
    useAppStore.setState({ conversations: [{ id: "first", title: "First", updatedAt: "", executionCwd: "/first", messageCount: 2 },
      { id: "second", title: "Second", updatedAt: "", executionCwd: "/second", messageCount: 1 }],
      conversationMessages: { first: [input("first-live", "https://first.test/live")], second: [input("second-live", "https://second.test/live")] },
      conversationHistoryPages: { first: { beforeMessageId: "first-live", hasMore: true, loading: false } } });
    const { result, rerender } = renderHook(({ owner }) => useConversationResources(owner), { initialProps: { owner: "first" } });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    rerender({ owner: "second" });
    expect(oldSignal.aborted).toBe(true);
    await act(async () => finish(response({ transcript: [input("first-old", "https://first.test/late")], transcript_page: { has_more: false, before_message_id: "first-old" } })));
    expect(result.current.workspaceRoot).toBe("/second");
    expect(result.current.sources.map(item => item.url)).toEqual(["https://second.test/live"]);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it("does not read hidden pages while the resource surface is inactive", () => {
    useAppStore.setState({ conversations: [{ id: "hidden", title: "Hidden", updatedAt: "", executionCwd: "/hidden", messageCount: 2 }],
      conversationMessages: { hidden: [input("live", "https://hidden.test/live")] },
      conversationHistoryPages: { hidden: { beforeMessageId: "live", hasMore: true, loading: false } } });
    const { result } = renderHook(() => useConversationResources("hidden", false));
    expect(result.current.sources.map(item => item.url)).toEqual(["https://hidden.test/live"]);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("W7FE2-05: clears stale history immediately after /clear and avoids redundant full-history fetches on new live turns", async () => {
    mocks.fetch.mockResolvedValueOnce(response({
      transcript: [input("old-1", "https://clear.test/old")],
      transcript_page: { has_more: false, before_message_id: "old-1" },
    }));
    useAppStore.setState({
      conversations: [{ id: "clear-owner", title: "Clear", updatedAt: "", executionCwd: "/clear", messageCount: 2 }],
      conversationMessages: { "clear-owner": [input("live-1", "https://clear.test/live")] },
      conversationHistoryPages: { "clear-owner": { beforeMessageId: "live-1", hasMore: true, loading: false } },
    });
    const { result } = renderHook(() => useConversationResources("clear-owner", true));
    await waitFor(() => expect(result.current.sources.map(item => item.url)).toEqual(["https://clear.test/live", "https://clear.test/old"]));
    expect(mocks.fetch).toHaveBeenCalledTimes(1);

    // Simulate a new live message arriving (messageCount grows with live): should NOT refetch history.
    act(() => {
      useAppStore.setState({
        conversations: [{ id: "clear-owner", title: "Clear", updatedAt: "", executionCwd: "/clear", messageCount: 3 }],
        conversationMessages: {
          "clear-owner": [input("live-1", "https://clear.test/live"), input("live-2", "https://clear.test/live2")],
        },
      });
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);

    // Simulate /clear resetting history: ghost resources from prior history must vanish immediately.
    act(() => {
      useAppStore.setState({
        conversations: [{ id: "clear-owner", title: "Clear", updatedAt: "", executionCwd: "/clear", messageCount: 0 }],
        conversationMessages: { "clear-owner": [] },
        conversationHistoryPages: { "clear-owner": { beforeMessageId: "", hasMore: false, loading: false } },
      });
    });
    expect(result.current.sources).toEqual([]);
  });
});
