/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { handleControlEvent } from "./control-events";
import { InlineAgentPrompt } from "./InlineAgentPrompt";
import { normalizeInboundServerEvent } from "../protocol/server-event-validation";

const mocks = vi.hoisted(() => ({
  response: vi.fn(),
  install: vi.fn(),
  ws: { current: { sessionId: "window" } as { sessionId: string } | null },
}));
vi.mock("../protocol/ws-outbox", async original => ({ ...await original<Record<string, unknown>>(), sendPromptResponseCommand: mocks.response }));
vi.mock("../protocol/api", async original => ({ ...await original<Record<string, unknown>>(), fetchWithTimeout: mocks.install }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => mocks.ws.current }));

const event = () => ({ type: "control_request", request_id: "request_plugin_install_call", conversation_id: "owner", turn_id: "turn", message_id: "answer", replayed: true,
  workspace_root: "C:/project", request: { subtype: "elicitation", tool_use_id: "request_plugin_install_call", mode: "form",
    question: "Use the requested review plugin", prompt: "Use the requested review plugin", schema: { type: "object", properties: {} },
    _meta: { codex_approval_kind: "tool_suggestion", tool_type: "plugin", suggest_type: "install", tool_id: "review@market",
      tool_name: "Review Plugin", suggest_reason: "Use the requested review plugin", suggestion_id: "request_plugin_install_call", persist: "always" } } });
beforeEach(() => {
  mocks.ws.current = { sessionId: "window" };
  mocks.response.mockReset().mockResolvedValue({ type: "command.result", command: "control_response", level: "success", message: "" });
  mocks.install.mockReset().mockResolvedValue({ ok: true, json: async () => ({ installed: true }) });
  useAppStore.setState({ conversationId: "owner", pendingConversationSwitchId: null, workingDirectory: "C:/project", draft: "Retained draft",
    attachments: [{ id: "attachment", name: "note.txt", type: "text/plain", size: 1, status: "ready" }],
    pendingApproval: null, approvalQueue: [], pendingDiffReview: null, diffReviewQueue: [], pendingAskUser: null, askUserQueue: [],
    promptDrafts: {}, subagents: [], isConnected: true });
  const normalized = normalizeInboundServerEvent(event());
  expect(normalized).not.toBeNull();
  handleControlEvent(normalized!);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("sends Accept only after actual installation and preserves the original draft and attachments", async () => {
  let finish!: (value: unknown) => void;
  mocks.install.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(<InlineAgentPrompt />);
  fireEvent.click(screen.getByRole("button", { name: /安装插件/ }));
  fireEvent.keyDown(document.body, { key: "Enter" });
  expect(mocks.install).toHaveBeenCalledOnce();
  expect(mocks.response).not.toHaveBeenCalled();
  expect(JSON.parse(mocks.install.mock.calls[0][1].body)).toEqual({ session_id: "window", request_id: "request_plugin_install_call",
    conversation_id: "owner", turn_id: "turn", message_id: "answer" });
  await act(async () => finish({ ok: true, json: async () => ({ installed: true }) }));
  await waitFor(() => expect(mocks.response).toHaveBeenCalledOnce());
  expect(mocks.response.mock.calls[0][0]).toMatchObject({ conversation_id: "owner", turn_id: "turn", message_id: "answer",
    response: { response: { action: "accept" } } });
  expect(useAppStore.getState()).toMatchObject({ draft: "Retained draft", attachments: [{ id: "attachment" }], pendingAskUser: null });
});

it("keeps installation failure retryable and never claims success", async () => {
  mocks.install.mockResolvedValueOnce({ ok: false, json: async () => ({ detail: "Plugin source changed" }) });
  render(<InlineAgentPrompt />);
  fireEvent.click(screen.getByRole("button", { name: /安装插件/ }));
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Plugin source changed");
  expect(mocks.response).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /安装插件/ }));
  await waitFor(() => expect(mocks.response).toHaveBeenCalledOnce());
});

it("declines persistently without installing and retains the request when the acknowledgement fails", async () => {
  mocks.response.mockResolvedValueOnce({ level: "error", message: "Original request expired" });
  render(<InlineAgentPrompt />);
  fireEvent.click(screen.getByRole("button", { name: "不再建议此插件" }));
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Original request expired");
  expect(mocks.install).not.toHaveBeenCalled();
  expect(mocks.response.mock.calls[0][0].response.response).toEqual({ action: "decline", _meta: { persist: "always" } });
  expect(useAppStore.getState().pendingAskUser?.requestId).toBe("request_plugin_install_call");
});

it("keeps the installing request bound to its original conversation after navigation", async () => {
  let finish!: (value: unknown) => void;
  mocks.install.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(<InlineAgentPrompt />);
  fireEvent.click(screen.getByRole("button", { name: /安装插件/ }));
  act(() => useAppStore.setState({ conversationId: "other", draft: "Other draft" }));
  await act(async () => finish({ ok: true, json: async () => ({ installed: true }) }));
  await waitFor(() => expect(mocks.response).toHaveBeenCalledOnce());
  expect(mocks.response.mock.calls[0][0].conversation_id).toBe("owner");
  expect(useAppStore.getState().draft).toBe("Other draft");
});

it("W7FE1-06: guards disconnected websocket, handles non-JSON 502 error text, gates persist button, and supports suggest_type=enable", async () => {
  // 1. Disconnected websocket produces a clean inline error without throwing TypeError.
  mocks.ws.current = null;
  const view1 = render(<InlineAgentPrompt />);
  fireEvent.click(screen.getByRole("button", { name: /安装插件/ }));
  expect((await screen.findByRole("alert")).textContent).toContain("连接尚未就绪");
  expect(mocks.install).not.toHaveBeenCalled();
  view1.unmount();

  // 2. Non-JSON 502 error response surfaces HTTP body text instead of JSON SyntaxError.
  mocks.ws.current = { sessionId: "window" };
  mocks.install.mockResolvedValueOnce({
    ok: false,
    status: 502,
    statusText: "Bad Gateway",
    text: async () => "502 Bad Gateway",
  });
  const view2 = render(<InlineAgentPrompt />);
  fireEvent.click(screen.getByRole("button", { name: /安装插件/ }));
  expect((await screen.findByRole("alert")).textContent).toContain("502 Bad Gateway");
  view2.unmount();

  // 3. suggest_type="enable" without persist hides "不再建议此插件", renders icon, and PUTs /api/plugins/{id}/state.
  const enableEvent = {
    type: "control_request",
    request_id: "req_plugin_enable",
    conversation_id: "owner",
    turn_id: "turn",
    message_id: "answer",
    workspace_root: "C:/project",
    request: {
      subtype: "elicitation",
      tool_use_id: "req_plugin_enable",
      mode: "form",
      question: "Enable the review plugin",
      prompt: "Enable the review plugin",
      schema: { type: "object", properties: {} },
      _meta: {
        codex_approval_kind: "tool_suggestion",
        tool_type: "plugin",
        suggest_type: "enable",
        tool_id: "review@market",
        tool_name: "Review Plugin",
        suggest_reason: "Enable already installed plugin",
        suggestion_id: "req_plugin_enable",
      },
    },
  };
  useAppStore.setState({ pendingAskUser: null, askUserQueue: [] });
  const normalized = normalizeInboundServerEvent(enableEvent);
  expect(normalized).not.toBeNull();
  handleControlEvent(normalized!);

  mocks.install.mockResolvedValueOnce({
    ok: true,
    status: 200,
    statusText: "OK",
    text: async () => JSON.stringify({ enabled: true }),
  });
  render(<InlineAgentPrompt />);
  expect(screen.queryByRole("button", { name: "不再建议此插件" })).toBeNull();
  expect(document.querySelector(".inline-prompt-plugin-icon")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /启用插件/ }));
  await waitFor(() => expect(mocks.response).toHaveBeenCalledOnce());
  expect(mocks.install).toHaveBeenCalledWith(
    expect.stringContaining("/api/plugins/review%40market/state"),
    expect.objectContaining({
      method: "PUT",
      body: JSON.stringify({ enabled: true, workspace_root: "C:/project" }),
    }),
    expect.any(Object),
  );
});
