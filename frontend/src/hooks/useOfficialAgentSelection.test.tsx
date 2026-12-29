/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import {
  resetOfficialSelectionCacheForTests,
  useCachedOfficialAgentSelection,
  useOfficialAgentSelection,
  type OfficialAgentSelection,
} from "./useOfficialAgentSelection";

const mocks = vi.hoisted(() => ({
  connection: { sessionId: "official-sess-1" },
  toast: vi.fn(),
}));

vi.mock("./useWebSocket", () => ({ getWebSocket: () => mocks.connection }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: mocks.toast }));
vi.mock("../overlays/OfficialAgentsSettings", () => ({ OfficialAgentsSettings: () => null }));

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
    vi.restoreAllMocks();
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

  it("keeps a reopened API save global while confirming a new subscription binding", async () => {
    const { ModelsAccountsPage } = await import("../overlays/ModelsAccountsPage");
    const outbox = await import("../protocol/ws-outbox");
    const commands = vi.spyOn(outbox, "sendClientCommandAwaitResult").mockImplementation(async command => ({
      type: "command.result", command: command.type, level: "success", message: "",
    }));
    const profile = { provider: "custom", active_model: "local-model", provider_history: [], custom: {
      display_name: "Local gateway", base_url: "http://127.0.0.1:9123/v1", model: "local-model",
      available_models: ["local-model"], wire_api: "chat", has_api_key: false, auth_header: false,
    } };
    let selection: OfficialAgentSelection = { binding: null, models: [] };
    let confirm!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { confirm = resolve; });
    const saved = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/llm/settings") {
        if (init?.method === "PUT") saved();
        return Response.json(profile);
      }
      if (path === "/api/official-agents/conversations/conv-official-1") {
        if (init?.method === "PUT") {
          selection = baseSelection();
          return Response.json(selection);
        }
        if (selection.binding) return pending;
        return Response.json(selection);
      }
      return new Response("{}", { status: 404 });
    }));
    useAppStore.setState({ modelsOpen: true, currentProvider: "old-provider", currentModel: "old-model",
      workingDirectory: "", draft: "unsent draft" });
    render(<ModelsAccountsPage />);
    await screen.findByText(/API 服务 · old-provider · old-model/);
    fireEvent.click(await screen.findByRole("button", { name: "编辑 Local gateway" }));

    act(() => useAppStore.setState({ modelsOpen: false }));
    const footer = renderHook(() => useOfficialAgentSelection(!useAppStore(state => state.modelsOpen)));
    await waitFor(() => expect(footer.result.current.selection?.binding).toBeNull());
    await act(async () => { expect(await footer.result.current.rebind("conn-codex", "gpt-5.4", "low")).toBe(true); });
    act(() => useAppStore.setState({ modelsOpen: true }));

    fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
    await waitFor(() => expect(saved).toHaveBeenCalledOnce());
    await screen.findByRole("button", { name: "编辑 Local gateway" });
    expect(commands.mock.calls.filter(([command]) => command.type === "llm.config.set")).toEqual([]);
    expect(screen.getByText("正在读取当前对话账号…")).toBeTruthy();
    await act(async () => confirm(Response.json(selection)));
    await screen.findByText("Codex · GPT-5.4");
    expect(useAppStore.getState()).toMatchObject({ currentModel: "old-model", draft: "unsent draft" });
  });

  it("does not reuse the previous session's binding while an identical conversation is loading or denied", async () => {
    const replies: Array<(response: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { replies.push(resolve); })));
    const view = renderHook(() => ({
      owner: useOfficialAgentSelection(true),
      cached: useCachedOfficialAgentSelection("conv-official-1"),
    }));
    await act(async () => replies[0](Response.json(baseSelection("high"))));
    expect(view.result.current.cached?.binding?.reasoning_effort).toBe("high");
    act(() => { useAppStore.setState({ isConnected: false }); });
    expect(view.result.current.cached).toBeUndefined();
    mocks.connection.sessionId = "official-sess-2";
    act(() => { useAppStore.setState({ isConnected: true }); });
    expect(view.result.current.owner.selection).toBeUndefined();
    expect(view.result.current.cached).toBeUndefined();
    await act(async () => replies[1](Response.json({ detail: "declined" }, { status: 403 })));
    expect(view.result.current.owner.error).toBeTruthy();
    expect(view.result.current.cached).toBeUndefined();
    act(() => { useAppStore.setState({ isConnected: false }); });
    act(() => { useAppStore.setState({ isConnected: true }); });
    await act(async () => replies[2](Response.json(baseSelection("low"))));
    expect(view.result.current.cached?.binding?.reasoning_effort).toBe("low");
    act(() => { useAppStore.setState({ isConnected: false }); });
    act(() => { useAppStore.setState({ isConnected: true }); });
    expect(view.result.current.cached).toBeUndefined();
    await act(async () => replies[3](Response.json({ binding: null, models: [] })));
    expect(view.result.current.cached?.binding).toBeNull();
  });


  it("revokes the cached binding on an authoritative refusal, including a late returning page", async () => {
    const replies: Array<(response: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { replies.push(resolve); })));
    const view = renderHook(() => ({
      owner: useOfficialAgentSelection(true),
      cached: useCachedOfficialAgentSelection(useAppStore(state => state.conversationId)),
    }));
    await act(async () => replies[0](Response.json(baseSelection("high"))));
    expect(view.result.current.cached?.binding?.reasoning_effort).toBe("high");
    act(() => { view.result.current.owner.read(); });
    await act(async () => replies[1](Response.json({ detail: "declined" }, { status: 403 })));
    expect(view.result.current.owner.error).toBeTruthy();
    expect(view.result.current.owner.selection).toBeUndefined();
    expect(view.result.current.cached).toBeUndefined();
    act(() => { view.result.current.owner.read(); });
    await act(async () => replies[2](Response.json(baseSelection("low"))));
    expect(view.result.current.cached?.binding?.reasoning_effort).toBe("low");
    act(() => { useAppStore.setState({ conversationId: "conv-official-2" }); });
    act(() => { useAppStore.setState({ conversationId: "conv-official-1" }); });
    expect(view.result.current.cached).toBeUndefined();
    await act(async () => replies[3](Response.json(baseSelection("high"))));
    expect(view.result.current.cached).toBeUndefined();
    await act(async () => replies[4](Response.json({ detail: "not found" }, { status: 404 })));
    expect(view.result.current.owner.error).toBeTruthy();
    expect(view.result.current.cached).toBeUndefined();
  });

  it("rejects callbacks retained by a previous connection and drops a revoked mutation without a stale retry", async () => {
    const calls = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "PATCH"
        ? Response.json({ detail: "expired" }, { status: 401 })
        : Response.json(baseSelection("low")));
    vi.stubGlobal("fetch", calls);
    const view = renderHook(() => ({
      owner: useOfficialAgentSelection(true),
      cached: useCachedOfficialAgentSelection("conv-official-1"),
    }));
    await waitFor(() => expect(view.result.current.cached?.binding).toBeTruthy());
    const old = view.result.current.owner;
    act(() => { useAppStore.setState({ isConnected: false }); });
    act(() => { useAppStore.setState({ isConnected: true }); });
    await waitFor(() => expect(view.result.current.cached?.binding).toBeTruthy());
    await act(async () => {
      old.read();
      expect(await old.rebind("conn-old", "old-model")).toBe(false);
    });
    expect(calls).toHaveBeenCalledTimes(2);
    await act(async () => { expect(await view.result.current.owner.select("gpt-5.4", "high")).toBe(false); });
    expect(calls).toHaveBeenCalledTimes(3);
    expect(view.result.current.owner.error).toBeTruthy();
    expect(view.result.current.owner.selection).toBeUndefined();
    expect(view.result.current.cached).toBeUndefined();
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining("expired"), "error");
  });

  it("rechecks a returning conversation even when the intermediate lookup never settled", async () => {
    const requests: Array<(response: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { requests.push(resolve); })));
    const view = renderHook(() => useOfficialAgentSelection(true));
    await act(async () => requests[0](Response.json({ binding: null, models: [] })));
    expect(view.result.current.selection?.binding).toBeNull();
    act(() => useAppStore.setState({ conversationId: "conv-official-2" }));
    act(() => useAppStore.setState({ conversationId: "conv-official-1" }));
    expect(view.result.current.selection).toBeUndefined();
    await act(async () => requests[2](Response.json(baseSelection("high", "disabled"))));
    await act(async () => requests[1](Response.json(baseSelection("low"))));
    expect(view.result.current.selection?.binding?.reasoning_effort).toBe("high");
    expect(view.result.current.selection?.unavailable_reason).toBe("disabled");
    expect(await view.result.current.select("gpt-5.4", "medium")).toBe(false);
    expect(requests).toHaveLength(3);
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
