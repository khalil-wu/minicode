/* @vitest-environment jsdom */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import {
  resetOfficialSelectionCacheForTests,
  useOfficialAgentSelection,
  type OfficialAgentSelection,
} from "./useOfficialAgentSelection";

const mocks = vi.hoisted(() => ({
  connection: { sessionId: "official-sess-1" },
  toast: vi.fn(),
}));

vi.mock("./useWebSocket", () => ({ getWebSocket: () => mocks.connection }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: mocks.toast }));

const baseSelection = (effort = "low", unavailable_reason: OfficialAgentSelection["unavailable_reason"] = null): OfficialAgentSelection => ({
  binding: {
    connection_id: "conn-codex",
    provider: "codex",
    label: "Codex",
    model: "gpt-5.4",
    reasoning_effort: effort,
  },
  models: [
    { id: "gpt-5.4", name: "GPT-5.4", reasoning_efforts: ["low", "medium", "high"], default_reasoning_effort: "medium" },
  ],
  connection: { id: "conn-codex", name: "Codex", enabled: true, can_run: !unavailable_reason, state: unavailable_reason && unavailable_reason !== "removed" ? unavailable_reason : "ready" },
  unavailable_reason,
});

describe("useOfficialAgentSelection FE-028 regression suite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetOfficialSelectionCacheForTests();
    mocks.connection.sessionId = "official-sess-1";
    useAppStore.setState({
      conversationId: "conv-official-1",
      isConnected: true,
      isStreaming: false,
      pendingConversationSwitchId: null,
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    resetOfficialSelectionCacheForTests();
  });

  it("AUDIT261205-FE-028: returns false and preserves authoritative low effort on PATCH failure, returns false when blocked, and returns true on success", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "GET") {
        return new Response(JSON.stringify(baseSelection("low")), { status: 200 });
      }
      if (method === "PATCH") {
        return new Response(JSON.stringify({ detail: "Stop the active turn before changing its model" }), { status: 409 });
      }
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const view = renderHook(() => useOfficialAgentSelection(true));
    await waitFor(() => expect(view.result.current.selection?.binding?.reasoning_effort).toBe("low"));

    // 1) PATCH 409 failure returns false and keeps authoritative "low"
    let failedResult = true;
    await act(async () => {
      failedResult = await view.result.current.select("gpt-5.4", "high");
    });
    expect(failedResult).toBe(false);
    expect(view.result.current.selection?.binding?.reasoning_effort).toBe("low");
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining("Stop the active turn"), "error");

    // 2) Streaming blocked returns false without sending a PATCH
    const callsBeforeBlocked = fetchMock.mock.calls.length;
    act(() => { useAppStore.setState({ isStreaming: true }); });
    let blockedResult = true;
    await act(async () => {
      blockedResult = await view.result.current.select("gpt-5.4", "high");
    });
    expect(blockedResult).toBe(false);
    expect(fetchMock.mock.calls.length).toBe(callsBeforeBlocked);
    expect(view.result.current.selection?.binding?.reasoning_effort).toBe("low");

    // 3) Once unblocked and PATCH succeeds, returns true and updates authoritative snapshot to "high"
    act(() => { useAppStore.setState({ isStreaming: false }); });
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify(baseSelection("high")), { status: 200 }));
    let okResult = false;
    await act(async () => {
      okResult = await view.result.current.select("gpt-5.4", "high");
    });
    expect(okResult).toBe(true);
    expect(view.result.current.selection?.binding?.reasoning_effort).toBe("high");
  });

  it("AUDIT261205-FE-028: returns false if conversation switches while official PATCH is in flight", async () => {
    let resolvePatch!: (res: Response) => void;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "PATCH") {
        return new Promise<Response>((resolve) => { resolvePatch = resolve; });
      }
      return new Response(JSON.stringify(baseSelection("low")), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const view = renderHook(() => useOfficialAgentSelection(true));
    await waitFor(() => expect(view.result.current.selection?.binding?.reasoning_effort).toBe("low"));

    let pendingPromise!: Promise<boolean>;
    act(() => {
      pendingPromise = view.result.current.select("gpt-5.4", "high");
    });
    await waitFor(() => expect(resolvePatch).toBeTypeOf("function"));

    // Switch conversation before PATCH resolves
    act(() => { useAppStore.setState({ conversationId: "conv-official-2" }); });
    resolvePatch(new Response(JSON.stringify(baseSelection("high")), { status: 200 }));
    const outcome = await pendingPromise;
    expect(outcome).toBe(false);
  });
});
