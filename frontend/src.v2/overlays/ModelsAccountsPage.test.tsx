/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ModelsAccountsPage } from "./ModelsAccountsPage";
vi.mock("./OfficialAgentsSettings", () => ({ OfficialAgentsSettings: () => <div>Official agent settings</div> }));
import { useAppStore } from "../stores";
import type { LLMSettingsPayload } from "./settingsShared";
const mocks = vi.hoisted(() => ({ load: vi.fn(), fetch: vi.fn(), command: vi.fn() }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "models-session" }) }));
vi.mock("../protocol/api", async original => ({ ...await original<typeof import("../protocol/api")>(), fetchLLMSettings: mocks.load, fetchWithTimeout: mocks.fetch }));
vi.mock("../protocol/ws-outbox", async original => ({ ...await original<typeof import("../protocol/ws-outbox")>(), sendClientCommand: mocks.command }));
const payload: LLMSettingsPayload = { provider: "custom", active_model: "local-model", provider_history: [], custom: {
  display_name: "Local gateway", base_url: "http://127.0.0.1:9123/v1", model: "local-model", available_models: ["local-model"], wire_api: "chat", has_api_key: false, auth_header: false,
} };
beforeEach(() => { mocks.fetch.mockReset(); useAppStore.setState({ modelsOpen: false, modelsSearchTarget: null, settingsOpen: false, conversationId: null, isConnected: true, pendingConversationSwitchId: null, isStreaming: false, workingDirectory: "", draft: "authored draft", pageNavigation: { activeRoot: "home", roots: {}, pending: null } }); mocks.load.mockResolvedValue(payload); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("loads only in its independent page and keeps the existing provider card consumer", async () => {
  render(<ModelsAccountsPage />);
  expect(mocks.load).not.toHaveBeenCalled();
  act(() => useAppStore.getState().openModelsAccounts());
  expect(await screen.findByRole("button", { name: "编辑 Local gateway" })).toBeTruthy();
  expect(screen.getByRole("main", { name: "模型与账号" })).toBeTruthy();
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, draft: "authored draft" });
  expect(mocks.load).toHaveBeenCalledOnce();
  expect(mocks.command).toHaveBeenCalledExactlyOnceWith({ type: "runtime.capabilities.inspect", source: "settings.provider" }, { silent: true });
  act(() => useAppStore.setState({ modelsOpen: false }));
  expect((mocks.load.mock.calls[0][0] as AbortSignal).aborted).toBe(true);
});

it("shows the actual official account and keeps API profile saves in their own scope", async () => {
  useAppStore.setState({ modelsOpen: true, conversationId: "official-chat", currentProvider: "api-fixture", currentModel: "api-model" });
  const selection = { binding: { connection_id: "work-account", provider: "codex", label: "Work Codex", model: "native-model" }, models: [{ id: "native-model", name: "Native model" }] };
  mocks.fetch.mockImplementation(async (url: URL | string) => Response.json(String(url).includes("/official-agents/conversations/") ? selection : payload));
  render(<ModelsAccountsPage />);
  await screen.findByText("Work Codex · Native model");
  expect(screen.getByText("保存配置仅更新 API 服务；已登录订阅账号与 API 模型可在输入框模型栏随时切换。")).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: "编辑 Local gateway" }));
  fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
  await waitFor(() => expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true));
  await waitFor(() => expect(screen.getByRole("button", { name: "编辑 Local gateway" })).toHaveProperty("disabled", false));
  expect(useAppStore.getState()).toMatchObject({ conversationId: "official-chat", currentProvider: "api-fixture", currentModel: "api-model", draft: "authored draft" });
  expect(mocks.command.mock.calls.some(([command]) => command.type === "llm.config.set")).toBe(false);
  expect(screen.getByText("Work Codex · Native model")).toBeTruthy();
});

it("does not label an unread account as an API conversation or apply settings to it", async () => {
  useAppStore.setState({ modelsOpen: true, conversationId: "unknown-chat", currentProvider: "old-provider", currentModel: "old-model" });
  mocks.fetch.mockImplementation(async (url: URL | string) => {
    if (String(url).includes("/official-agents/conversations/")) throw new Error("account lookup offline");
    return Response.json(payload);
  });
  render(<ModelsAccountsPage />);
  await screen.findByText("当前对话账号读取失败");
  expect(screen.getByText("当前对话账号尚未确认，保存仅更新 API 配置；已登录账号可在输入框模型栏切换。")).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: "编辑 Local gateway" }));
  fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
  await waitFor(() => expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true));
  await waitFor(() => expect(screen.getByRole("button", { name: "编辑 Local gateway" })).toHaveProperty("disabled", false));
  expect(useAppStore.getState()).toMatchObject({ currentProvider: "old-provider", currentModel: "old-model" });
});

it("retains an authored provider draft when reopening fails", async () => {
  useAppStore.setState({ modelsOpen: true }); render(<ModelsAccountsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "编辑 Local gateway" }));
  const field = screen.getByRole("textbox", { name: "API 密钥" });
  fireEvent.change(field, { target: { value: "unsaved credential" } });
  act(() => useAppStore.setState({ modelsOpen: false }));
  mocks.load.mockRejectedValueOnce(new Error("offline fixture"));
  act(() => useAppStore.setState({ modelsOpen: true }));
  expect(await screen.findByText("模型设置刷新失败，编辑草稿已保留")).toBeTruthy();
  expect(screen.getByRole("textbox", { name: "API 密钥" })).toBe(field);
  expect(field).toHaveProperty("value", "unsaved credential");
});

it.each([false, true])("keeps a saved provider authoritative against a late reopen read (reject=%s)", async reject => {
  useAppStore.setState({ modelsOpen: true }); render(<ModelsAccountsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "编辑 Local gateway" }));
  act(() => useAppStore.setState({ modelsOpen: false }));
  let resolve!: (value: LLMSettingsPayload) => void, fail!: (error: Error) => void;
  mocks.load.mockReturnValueOnce(new Promise<LLMSettingsPayload>((yes, no) => { resolve = yes; fail = no; }));
  act(() => useAppStore.setState({ modelsOpen: true }));
  await waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(2));
  const saved = { ...payload, custom: { ...payload.custom, display_name: "Saved gateway" } };
  mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify(saved)));
  fireEvent.change(screen.getByRole("textbox", { name: "提供商显示名称" }), { target: { value: "Saved gateway" } });
  fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
  await screen.findByRole("button", { name: "编辑 Saved gateway" });
  await act(async () => { if (reject) fail(new Error("obsolete read")); else resolve(payload); });
  expect(screen.getByRole("button", { name: "编辑 Saved gateway" })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect((mocks.load.mock.calls[1][0] as AbortSignal).aborted).toBe(true);
});

it("UI13-09: always renders an accessible in-page Back button even when no conversation is active", () => {
  useAppStore.setState({ modelsOpen: true, conversationId: null });
  render(<ModelsAccountsPage />);
  const backBtn = screen.getByTestId("models-accounts-back-btn");
  expect(backBtn).toBeTruthy();
  fireEvent.click(backBtn);
  expect(useAppStore.getState().modelsOpen).toBe(false);
});
