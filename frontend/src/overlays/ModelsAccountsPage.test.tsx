/* @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DesktopWindowState } from "../desktop/runtime";
import { LanguageProvider } from "../i18n";
import { usePageHistory } from "../lib/page-navigation";
import { openModelsAccounts, openSettings } from "../lib/settings-navigation";
import { ModelsAccountsPage } from "./ModelsAccountsPage";
vi.mock("./OfficialAgentsSettings", () => ({ OfficialAgentsSettings: () => <div>Official agent settings</div> }));
import { useAppStore } from "../stores";
import type { LLMSettingsPayload } from "./settings-shared";
const mocks = vi.hoisted(() => ({ load: vi.fn(), fetch: vi.fn(), command: vi.fn() }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "models-session" }), subscribeWebSocketEvents: () => () => {} }));
vi.mock("../protocol/api", async original => ({ ...await original<typeof import("../protocol/api")>(), fetchLLMSettings: mocks.load, fetchWithTimeout: mocks.fetch }));
vi.mock("../protocol/ws-outbox", async original => ({ ...await original<typeof import("../protocol/ws-outbox")>(), sendClientCommand: mocks.command }));
const payload: LLMSettingsPayload = { provider: "custom", active_model: "local-model", provider_history: [], custom: {
  display_name: "Local gateway", base_url: "http://127.0.0.1:9123/v1", model: "local-model", available_models: ["local-model"], wire_api: "chat", has_api_key: false, auth_header: false,
} };
beforeEach(() => { mocks.fetch.mockReset(); useAppStore.setState({ modelsOpen: false, modelsSearchTarget: null, settingsOpen: false, appMode: "cowork", activeConversationDraftId: null, conversationId: null, isConnected: true, pendingConversationSwitchId: null, isStreaming: false, workingDirectory: "", draft: "authored draft", pageNavigation: { activeRoot: "home", roots: {}, pending: null } }); mocks.load.mockResolvedValue(payload); });
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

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
  fireEvent.click(screen.getByRole("button", { name: /^保存$/ }));
  await waitFor(() => expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true));
  await waitFor(() => expect(screen.getByRole("button", { name: "编辑 Local gateway" })).toHaveProperty("disabled", false));
  expect(useAppStore.getState()).toMatchObject({ conversationId: "official-chat", currentProvider: "api-fixture", currentModel: "api-model", draft: "authored draft" });
  expect(mocks.command.mock.calls.some(([command]) => command.type === "llm.config.set")).toBe(false);
  expect(screen.getByText("Work Codex · Native model")).toBeTruthy();
});

it.each([
  ["alice.dev@example.com", "al**ev@example.com"],
  ["Team @ Office", "Team @ Office"],
])("matches the account card's privacy formatting in the restored conversation summary for %s", async (label, expected) => {
  useAppStore.setState({ modelsOpen: true, conversationId: "restored-chat", currentModel: "old-api-model" });
  mocks.fetch.mockResolvedValueOnce(Response.json({
    binding: { connection_id: "work-account", provider: "codex", label, model: "saved-native-model" }, models: [],
  }));
  render(<ModelsAccountsPage />);
  const summary = await screen.findByText(`${expected} · saved-native-model`);
  if (expected !== label) expect(summary.closest('[role="status"]')!.textContent).not.toContain(label);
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
  fireEvent.click(screen.getByRole("button", { name: /^保存$/ }));
  await waitFor(() => expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true));
  await waitFor(() => expect(screen.getByRole("button", { name: "编辑 Local gateway" })).toHaveProperty("disabled", false));
  expect(useAppStore.getState()).toMatchObject({ currentProvider: "old-provider", currentModel: "old-model" });
});

it("keeps saved provider credentials out of the form and omits them on a metadata edit", async () => {
  const saved = { ...payload, custom: {
    ...payload.custom, has_api_key: true, api_key: "legacy-echo", headers: { Authorization: "legacy-header" },
  } };
  mocks.load.mockResolvedValueOnce(saved);
  useAppStore.setState({ modelsOpen: true }); render(<ModelsAccountsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "编辑 Local gateway" }));
  const field = screen.getByLabelText("API 密钥") as HTMLInputElement;
  expect(field.type).toBe("password");
  expect(field.value).toBe("");
  expect(field.placeholder).toBe("••••••••");
  expect(document.body.innerHTML).not.toContain("legacy-echo");
  fireEvent.change(screen.getByRole("textbox", { name: "提供商显示名称" }), { target: { value: "Renamed" } });
  mocks.fetch.mockResolvedValueOnce(Response.json({ ...payload, custom: { ...payload.custom, display_name: "Renamed", has_api_key: true } }));
  fireEvent.click(screen.getByRole("button", { name: /^保存$/ }));
  await screen.findByRole("button", { name: "编辑 Renamed" });
  const requests = mocks.fetch.mock.calls.filter(([, init]) => init?.method === "PUT");
  expect(requests).toHaveLength(1);
  const body = JSON.parse(requests[0][1].body);
  expect(body.custom).not.toHaveProperty("api_key");
  expect(body.custom).not.toHaveProperty("headers");
  expect(JSON.stringify(body)).not.toContain("legacy-");
});

it("does not carry a saved key to a changed address and keeps a rejected replacement for retry", async () => {
  mocks.load.mockResolvedValueOnce({ ...payload, custom: { ...payload.custom, has_api_key: true, api_key: "legacy-echo" } });
  useAppStore.setState({ modelsOpen: true }); render(<ModelsAccountsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "编辑 Local gateway" }));
  const field = screen.getByLabelText("API 密钥") as HTMLInputElement;
  fireEvent.change(screen.getByLabelText("接口地址"), { target: { value: "https://changed.invalid/v1" } });
  expect(field.placeholder).not.toBe("••••••••");
  expect(field.value).toBe("");
  fireEvent.change(field, { target: { value: "new-typed-value" } });
  mocks.fetch.mockResolvedValueOnce(Response.json({ detail: "暂时无法保存" }, { status: 503 }));
  fireEvent.click(screen.getByRole("button", { name: /^保存$/ }));
  expect((await screen.findByRole("alert")).textContent).toContain("暂时无法保存");
  expect(field.value).toBe("new-typed-value");
  expect(JSON.parse(mocks.fetch.mock.calls[0][1].body).custom.api_key).toBe("new-typed-value");
  const saved = { ...payload, custom: {
    ...payload.custom, base_url: "https://changed.invalid/v1", has_api_key: true, display_name: "Updated",
  } };
  mocks.fetch.mockResolvedValueOnce(Response.json(saved));
  fireEvent.click(screen.getByRole("button", { name: /^保存$/ }));
  fireEvent.click(await screen.findByRole("button", { name: "编辑 Updated" }));
  expect(screen.getByLabelText("API 密钥")).toHaveProperty("value", "");
  expect(document.body.innerHTML).not.toContain("new-typed-value");
});

it("retains an authored provider draft when reopening fails", async () => {
  useAppStore.setState({ modelsOpen: true }); render(<ModelsAccountsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "编辑 Local gateway" }));
  const field = screen.getByLabelText("API 密钥");
  fireEvent.change(field, { target: { value: "unsaved credential" } });
  act(() => useAppStore.setState({ modelsOpen: false }));
  mocks.load.mockRejectedValueOnce(new Error("offline fixture"));
  act(() => useAppStore.setState({ modelsOpen: true }));
  expect(await screen.findByText("模型设置刷新失败，编辑草稿已保留")).toBeTruthy();
  expect(screen.getByLabelText("API 密钥")).toBe(field);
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
  fireEvent.click(screen.getByRole("button", { name: /^保存$/ }));
  await screen.findByRole("button", { name: "编辑 Saved gateway" });
  await act(async () => { if (reject) fail(new Error("obsolete read")); else resolve(payload); });
  expect(screen.getByRole("button", { name: "编辑 Saved gateway" })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect((mocks.load.mock.calls[1][0] as AbortSignal).aborted).toBe(true);
});

it.each([
  ["en-US", "Models and accounts", "Return to chat", "Official agents", "API services"],
  ["zh-CN", "模型与账号", "返回对话", "官方智能体", "API 服务"],
] as const)("keeps one return action outside the scrolling settings column in %s", async (locale, title, back, agents, api) => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline locale fixture")));
  const label = "team-".repeat(48);
  const model = "longModelName".repeat(18);
  mocks.fetch.mockResolvedValue(Response.json({
    binding: { connection_id: "work", provider: "codex", label, model }, models: [],
  }));
  useAppStore.setState({ conversationId: "active-chat" });
  useAppStore.getState().openModelsAccounts();
  render(<LanguageProvider locale={locale}><ModelsAccountsPage /></LanguageProvider>);
  const status = (await screen.findByText(`${label} · ${model}`)).closest('[role="status"]')!;
  const heading = screen.getByRole("heading", { level: 1, name: title });
  const button = screen.getByRole("button", { name: back });
  const panel = heading.closest(".settings-center-main")!;
  expect(button.closest(".settings-panel-toolbar")?.nextElementSibling).toBe(panel);
  expect(button.querySelector('[data-source-icon="arrow-left-md-light-16"]')).toBeTruthy();
  expect(heading.closest(".settings-page-heading-copy")?.contains(status)).toBe(true);
  expect(heading.closest("header[style], .settings-page-heading-copy[style]")).toBeNull();
  expect(screen.getByRole("heading", { name: agents, level: 2 }).closest(".settings-center-content")).toBeTruthy();
  expect(screen.getByRole("heading", { name: api, level: 2 }).nextElementSibling?.classList.contains("settings-section-description")).toBe(true);
  fireEvent.click(button);
  expect(useAppStore.getState()).toMatchObject({ modelsOpen: false, conversationId: "active-chat", draft: "authored draft" });
});

function PageHistoryOwner() {
  usePageHistory();
  return null;
}

it.each([true, false])("labels Back for the saved Home destination and preserves history (settings=%s)", async fromSettings => {
  useAppStore.setState({ conversationId: "chat-owner", activeConversationDraftId: null, appMode: "cowork", settingsTab: "general" });
  mocks.fetch.mockResolvedValueOnce(Response.json({ binding: null, models: [] }));
  render(<><PageHistoryOwner /><ModelsAccountsPage /></>);
  if (fromSettings) act(() => openSettings("general"));
  const home = useAppStore.getState().pageNavigation.roots.home!;
  expect(home.entries[home.index].kind).toBe(fromSettings ? "settings" : "conversation");

  act(() => openModelsAccounts(fromSettings ? "显示名称" : undefined));
  if (fromSettings) await screen.findByRole("textbox", { name: "提供商显示名称" });
  const back = screen.getByTestId("models-accounts-back-btn");
  expect(back.textContent).toBe(fromSettings ? "返回" : "返回对话");
  fireEvent.click(back);
  expect(useAppStore.getState()).toMatchObject({
    modelsOpen: false, settingsOpen: fromSettings, conversationId: "chat-owner", draft: "authored draft",
    pageNavigation: { activeRoot: "home", pending: null, roots: { home } },
  });
  if (fromSettings) {
    act(() => useAppStore.getState().toggleSettings());
    expect(useAppStore.getState().pageNavigation.roots.home?.index).toBe(home.index - 1);
    expect(useAppStore.getState().draft).toBe("authored draft");
  }
});

it.each(["click", "Escape"])("returns to Code and its focused editor without switching the chat via %s", async action => {
  useAppStore.setState({ appMode: "code", conversationId: "code-owner", activeConversationDraftId: null,
    panelSlots: [{ id: "editor", kind: "editor", focused: true }, { id: "chat", kind: "chat", focused: false }] });
  const slots = useAppStore.getState().panelSlots;
  mocks.fetch.mockResolvedValueOnce(Response.json({ binding: null, models: [] }));
  render(<><PageHistoryOwner /><ModelsAccountsPage /></>);
  act(() => openModelsAccounts());
  await screen.findByText("Official agent settings");
  const back = screen.getByTestId("models-accounts-back-btn");
  expect(back.textContent).toBe("返回");
  if (action === "click") fireEvent.click(back);
  else fireEvent.keyDown(back, { key: "Escape" });
  expect(useAppStore.getState()).toMatchObject({
    modelsOpen: false, appMode: "code", conversationId: "code-owner",
    pageNavigation: { activeRoot: "home", pending: null }, draft: "authored draft",
  });
  expect(useAppStore.getState().panelSlots).toBe(slots);
});

it("retries a failed account lookup without losing the only way back", async () => {
  useAppStore.setState({ modelsOpen: true, conversationId: "retry-chat", currentProvider: "local", currentModel: "fixture-model" });
  mocks.fetch.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(Response.json({ binding: null, models: [] }));
  render(<ModelsAccountsPage />);
  await screen.findByText("当前对话账号读取失败");
  const back = screen.getByRole("button", { name: "返回对话" });
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByText("API 服务 · local · fixture-model");
  expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  expect(screen.getByRole("button", { name: "返回对话" })).toBe(back);
  fireEvent.keyDown(back, { key: "Escape" });
  expect(useAppStore.getState()).toMatchObject({ modelsOpen: false, draft: "authored draft" });
});

it.each([
  ["显示名称", "提供商显示名称"],
  ["听写模型", "转录模型"],
])("focuses the provider setting %s by its section title after the page loads", async (target, label) => {
  useAppStore.getState().openModelsAccounts(target);
  render(<ModelsAccountsPage />);
  const field = await screen.findByRole("textbox", { name: label });
  if (target === "听写模型") expect(field.closest("details")?.open).toBe(true);
  await waitFor(() => expect(document.activeElement).toBe(field));
  expect(field.closest(".settings-search-highlight")).toBe(field.closest(".settings-section"));
  expect(useAppStore.getState().draft).toBe("authored draft");
});

it.each([
  ["接口地址", "接口地址", "http://127.0.0.1:9011/v1"],
  ["听写模型", "转录模型", "draft-transcription"],
])("reopens the same settings result %s after collapsing the detail and leaving with Escape", async (title, label, draft) => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
  mocks.fetch.mockImplementation(async () => Response.json({}));
  const { SettingsCenter } = await import("./SettingsCenter");
  render(<><PageHistoryOwner /><SettingsCenter /><ModelsAccountsPage /></>);
  act(() => openSettings("general"));
  const search = screen.getByRole("searchbox", { name: "搜索设置" });
  fireEvent.change(search, { target: { value: title } });
  const select = () => fireEvent.click(screen.getByRole("button", { name: `${title}，模型与账号` }));
  select();
  const input = await screen.findByRole("textbox", { name: label });
  await waitFor(() => expect(document.activeElement).toBe(input));
  fireEvent.change(input, { target: { value: draft } });
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.queryByRole("textbox", { name: label })).toBeNull();
  expect(useAppStore.getState().modelsOpen).toBe(true);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, modelsOpen: false });
  expect(screen.getByRole("searchbox", { name: "搜索设置" })).toHaveProperty("value", title);
  select();
  const reopened = await screen.findByRole("textbox", { name: label });
  await waitFor(() => expect(document.activeElement).toBe(reopened));
  expect(reopened).toHaveProperty("value", draft);
  if (title === "听写模型") expect(reopened.closest("details")?.open).toBe(true);
  expect(useAppStore.getState().draft).toBe("authored draft");
});

it("does not reopen a collapsed search result on a direct visit or discard a manual draft", async () => {
  render(<><PageHistoryOwner /><ModelsAccountsPage /></>);
  act(() => openModelsAccounts("接口地址"));
  const url = await screen.findByRole("textbox", { name: "接口地址" });
  fireEvent.keyDown(url, { key: "Escape" });
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(useAppStore.getState()).toMatchObject({ modelsOpen: false, modelsSearchTarget: null });

  act(() => openModelsAccounts());
  const edit = await screen.findByRole("button", { name: "编辑 Local gateway" });
  await waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(2));
  expect(edit.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("textbox", { name: "接口地址" })).toBeNull();
  fireEvent.click(edit);
  const name = screen.getByRole("textbox", { name: "提供商显示名称" });
  fireEvent.change(name, { target: { value: "Unsaved provider name" } });
  fireEvent.click(screen.getByTestId("models-accounts-back-btn"));
  act(() => openModelsAccounts());
  await waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(3));
  expect(screen.getByRole("textbox", { name: "提供商显示名称" })).toBe(name);
  expect(name).toHaveProperty("value", "Unsaved provider name");
  expect(document.activeElement).not.toBe(screen.getByRole("textbox", { name: "接口地址" }));
});

it("opens the advanced network setting and focuses the visible menu trigger", async () => {
  openModelsAccounts("网络连接");
  render(<ModelsAccountsPage />);
  const trigger = await screen.findByRole("button", { name: /^网络连接/ });
  expect(trigger.closest("details")?.open).toBe(true);
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

it("dismisses only the focused menu, replacement dialog, provider detail or page on each Escape", async () => {
  const current = { ...payload.custom, provider: "custom", profile_id: "custom-current" };
  const backup = { ...current, profile_id: "custom-backup", display_name: "Backup", base_url: "https://backup.invalid/v1" };
  mocks.load.mockResolvedValueOnce({ ...payload, active_provider_id: current.profile_id, active_custom_provider_id: current.profile_id,
    custom: current, provider_profiles: { [current.profile_id]: current, [backup.profile_id]: backup }, provider_history: [current, backup] });
  openModelsAccounts();
  render(<ModelsAccountsPage />);
  const edit = await screen.findByRole("button", { name: "编辑 Local gateway" });
  fireEvent.click(edit);
  const actions = screen.getByRole("button", { name: "Local gateway 的操作" });
  const escape = () => fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  actions.focus();
  fireEvent.keyDown(actions, { key: "ArrowDown" });
  const menu = await screen.findByRole("menu");
  await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
  escape();
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(actions);
  expect(edit.getAttribute("aria-expanded")).toBe("true");
  expect(useAppStore.getState().modelsOpen).toBe(true);

  fireEvent.keyDown(actions, { key: "ArrowDown" });
  fireEvent.click(screen.getByRole("menuitem", { name: "删除网关" }));
  const dialog = await screen.findByRole("dialog");
  const replace = screen.getByRole("button", { name: /切换到/ });
  await waitFor(() => expect(document.activeElement).toBe(replace));
  fireEvent.keyDown(replace, { key: "ArrowDown" });
  const option = await screen.findByRole("option", { name: /Backup/ });
  await waitFor(() => expect(document.activeElement).toBe(option));
  escape();
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(screen.getByRole("dialog")).toBe(dialog);
  expect(document.activeElement).toBe(replace);
  escape();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(actions.hasAttribute("disabled")).toBe(false);
  expect(document.activeElement).toBe(actions);
  expect(edit.getAttribute("aria-expanded")).toBe("true");
  expect(useAppStore.getState().modelsOpen).toBe(true);

  // Pointer-opened actions menu -> delete dialog -> Escape must also restore focus to actions.
  fireEvent.click(actions);
  fireEvent.click(await screen.findByRole("menuitem", { name: "删除网关" }));
  const pointerDialog = await screen.findByRole("dialog");
  await waitFor(() => expect(pointerDialog.contains(document.activeElement)).toBe(true));
  escape();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(actions.hasAttribute("disabled")).toBe(false);
  expect(document.activeElement).toBe(actions);
  expect(edit.getAttribute("aria-expanded")).toBe("true");
  expect(useAppStore.getState().modelsOpen).toBe(true);

  const url = screen.getByRole("textbox", { name: "接口地址" });
  url.focus();
  escape();
  await waitFor(() => expect(document.activeElement).toBe(edit));
  expect(edit.getAttribute("aria-expanded")).toBe("false");
  expect(useAppStore.getState().modelsOpen).toBe(true);
  escape();
  expect(useAppStore.getState().modelsOpen).toBe(false);
});

it("keeps focus in a provider menu when a repeated settings search refreshes in the background", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
  mocks.fetch.mockImplementation(async () => Response.json({}));
  const { SettingsCenter } = await import("./SettingsCenter");
  render(<><PageHistoryOwner /><SettingsCenter /><ModelsAccountsPage /></>);
  act(() => openSettings("general"));
  const search = screen.getByRole("searchbox", { name: "搜索设置" });
  fireEvent.change(search, { target: { value: "接口地址" } });
  const select = () => fireEvent.click(screen.getByRole("button", { name: "接口地址，模型与账号" }));
  select();
  const field = await screen.findByRole("textbox", { name: "接口地址" });
  await waitFor(() => expect(document.activeElement).toBe(field));
  fireEvent.click(screen.getByTestId("models-accounts-back-btn"));
  search.focus();
  let refresh!: (next: LLMSettingsPayload) => void;
  mocks.load.mockReturnValueOnce(new Promise<LLMSettingsPayload>(resolve => { refresh = resolve; }));
  select();
  await waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(2));
  expect(document.activeElement).toBe(field);
  const trigger = screen.getByRole("button", { name: /^提供商类型/ });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const list = await screen.findByRole("listbox", { name: "提供商类型" });
  await waitFor(() => expect(list.contains(document.activeElement)).toBe(true));
  const option = document.activeElement;
  await act(async () => refresh({ ...payload }));
  expect(document.activeElement === option).toBe(true);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(screen.getByRole("textbox", { name: "接口地址" })).toBe(field);
  expect(useAppStore.getState().modelsOpen).toBe(true);
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(screen.queryByRole("textbox", { name: "接口地址" })).toBeNull();
  expect(useAppStore.getState().modelsOpen).toBe(true);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(useAppStore.getState()).toMatchObject({ modelsOpen: false, settingsOpen: true });
  expect(screen.getByRole("searchbox", { name: "搜索设置" })).toHaveProperty("value", "接口地址");
});

it("stops waiting for a search result when the user navigates before the first read completes", async () => {
  let finish!: (next: LLMSettingsPayload) => void;
  mocks.load.mockReturnValueOnce(new Promise<LLMSettingsPayload>(resolve => { finish = resolve; }));
  openModelsAccounts("接口地址");
  render(<ModelsAccountsPage />);
  await waitFor(() => expect(mocks.load).toHaveBeenCalledOnce());
  const back = screen.getByTestId("models-accounts-back-btn");
  fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true });
  back.focus();
  await act(async () => finish(payload));
  const field = await screen.findByRole("textbox", { name: "接口地址" });
  expect(document.activeElement === back).toBe(true);
  expect(field.closest(".settings-search-highlight")).toBeNull();
});

it("shares the full settings column and keeps the compact group spacing with long account names", async () => {
  const style = document.createElement("style");
  style.textContent = ["SettingsCenter.css", "ModelsAccountsPage.css"]
    .map(file => readFileSync(resolve(__dirname, file), "utf8")).join("\n");
  document.head.appendChild(style);
  try {
    const model = "long-model-name".repeat(24);
    useAppStore.setState({ modelsOpen: true, conversationId: "long-model", currentProvider: "custom", currentModel: model });
    mocks.fetch.mockResolvedValueOnce(Response.json({ binding: null, models: [] }));
    render(<ModelsAccountsPage />);
    const summary = (await screen.findByText(`API 服务 · custom · ${model}`)).closest("p")!;
    const heading = screen.getByRole("heading", { level: 1 }).closest("header")!;
    const agents = screen.getByRole("heading", { name: "官方智能体" });
    const api = screen.getByRole("heading", { name: "API 服务" });
    // JSDOM drops min(rem, %) widths. Verify both columns use the shared full-page rules.
    const frame = heading.closest(".settings-panel-frame")!;
    expect(frame.querySelector(".settings-page-header > .settings-page-heading")).toBe(heading);
    expect(frame.querySelector(".settings-center-content")?.contains(agents)).toBe(true);
    expect(getComputedStyle(heading.parentElement!).marginBottom).toBe("32px");
    expect(getComputedStyle(agents.closest(".settings-page-body")!).gap).toBe("40px");
    expect(getComputedStyle(agents).minHeight).toBe("0px");
    expect(getComputedStyle(agents).paddingBottom).toBe("2px");
    expect(getComputedStyle(api.parentElement!).gap).toBe("2px");
    expect(getComputedStyle(api.parentElement!).paddingBottom).toBe("12px");
    expect(getComputedStyle(summary).overflowWrap).toBe("anywhere");
    expect(getComputedStyle(summary).flexWrap).toBe("wrap");
    // JSDOM does not evaluate viewport queries. Apply the shared narrow rules
    // in their original position to check the single-column page still wins.
    const rules = Array.from(style.sheet!.cssRules);
    const narrow = (rule: CSSRule): rule is CSSMediaRule =>
      "conditionText" in rule && rule.conditionText === "(max-width: 760px)";
    expect(rules.filter(narrow).some(rule => rule.cssText.includes(".settings-panel-toolbar"))).toBe(true);
    style.textContent = rules.flatMap(rule => narrow(rule)
      ? Array.from(rule.cssRules, child => child.cssText) : rule.cssText).join("\n");
    expect(getComputedStyle(frame).gridArea).toBe("1 / 1");
    expect(getComputedStyle(screen.getByTestId("models-accounts-back-btn").parentElement!).display).toBe("flex");
  } finally {
    style.remove();
  }
});

it("reserves the native window controls at desktop zoom and releases the listener when hidden", async () => {
  let changed!: (state: DesktopWindowState) => void;
  const unsubscribe = vi.fn();
  const state = { isMaximized: false, isFocused: true, isFullScreen: false, zoomFactor: 0.8 };
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 15_6)");
  vi.stubGlobal("__MINICODE_RUNTIME__", { desktop: {
    platformInfo: { platform: "darwin" },
    windowControls: {
      getState: async () => state,
      onStateChanged: (callback: typeof changed) => { changed = callback; return unsubscribe; },
    },
  } });
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  useAppStore.setState({ modelsOpen: true });
  render(<ModelsAccountsPage />);
  const back = screen.getByTestId("models-accounts-back-btn");
  const inset = () => back.parentElement!.style.getPropertyValue("--spacing-token-safe-header-left");
  await waitFor(() => expect(inset()).toBe("121px"));
  act(() => changed({ ...state, isFullScreen: true }));
  expect(inset()).toBe("6px");
  fireEvent.click(back);
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("UI13-09: always renders an accessible in-page Back button even when no conversation is active", () => {
  useAppStore.setState({ modelsOpen: true, conversationId: null });
  render(<ModelsAccountsPage />);
  const backBtn = screen.getByTestId("models-accounts-back-btn");
  expect(backBtn).toBeTruthy();
  fireEvent.click(backBtn);
  expect(useAppStore.getState().modelsOpen).toBe(false);
});

it("mounts the add-provider button inside the API services header row and keeps loading/error/focus semantics", async () => {
  const css = readFileSync(resolve(__dirname, "ProviderTab.css"), "utf8");
  const headerRule = css.match(/\.settings-center-main\[data-settings-panel\]\s+\.models-accounts-body\s*>\s*\.settings-group\s*>\s*\.settings-section-heading\.models-api-header\s*\{([^}]*)\}/s);
  expect(headerRule?.[1]).toMatch(/display:\s*grid;/);
  expect(headerRule?.[1]).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto;/);
  expect(headerRule?.[1]).toMatch(/column-gap:\s*16px;/);
  expect(headerRule?.[1]).toMatch(/row-gap:\s*2px;/);
  expect(headerRule?.[1]).toMatch(/align-items:\s*center;/);
  expect(css).toMatch(/\.models-api-header:has\(>\s*\.models-api-header-actions:empty\)\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/s);
  expect(css).toMatch(/@media\s*\(max-width:\s*760px\)\s*\{[\s\S]*?\.models-api-header-actions\s*\{[^}]*grid-column:\s*1;[^}]*grid-row:\s*3;[^}]*justify-content:\s*flex-start;/);
  for (const block of css.match(/\.models-api-header[^{]*\{[^}]*\}/g) ?? []) {
    expect(block).not.toMatch(/position:\s*absolute/);
    expect(block).not.toMatch(/margin[^:]*:[^;]*-\d/);
  }

  // While initial load is pending, the header action slot stays empty (no dead button).
  let resolveLoad!: (value: LLMSettingsPayload) => void;
  mocks.load.mockReturnValueOnce(new Promise<LLMSettingsPayload>(resolve => { resolveLoad = resolve; }));
  useAppStore.setState({ modelsOpen: true });
  render(<ModelsAccountsPage />);
  const apiHeading = screen.getByRole("heading", { level: 2, name: "API 服务" });
  const header = apiHeading.closest("header")!;
  expect(header.classList.contains("models-api-header")).toBe(true);
  const actionsSlot = header.querySelector(".models-api-header-actions")!;
  expect(actionsSlot.children).toHaveLength(0);
  expect(screen.queryByRole("button", { name: "添加提供商" })).toBeNull();

  // After payload loads, the button mounts inside the header row with no standalone row below the divider.
  await act(async () => { resolveLoad(payload); });
  const addButton = await screen.findByRole("button", { name: "添加提供商" });
  expect(actionsSlot.contains(addButton)).toBe(true);
  expect(header.contains(addButton)).toBe(true);
  expect(document.querySelector(".provider-settings-header")).toBeNull();
  expect(screen.getByRole("heading", { level: 3, name: "模型提供商" })).toBeTruthy();

  // Opening the add form from the header sets aria-expanded/aria-controls; Escape collapses and returns focus.
  fireEvent.click(addButton);
  expect(addButton.getAttribute("aria-expanded")).toBe("true");
  const detailId = addButton.getAttribute("aria-controls")!;
  const detail = document.getElementById(detailId)!;
  expect(detail).toBeTruthy();
  const urlInput = screen.getByRole("textbox", { name: "接口地址" });
  urlInput.focus();
  fireEvent.keyDown(urlInput, { key: "Escape" });
  await waitFor(() => expect(addButton.getAttribute("aria-expanded")).toBe("false"));
  await waitFor(() => expect(document.activeElement).toBe(addButton));

  // Refresh error keeps the loaded button and header intact.
  act(() => useAppStore.setState({ modelsOpen: false }));
  mocks.load.mockRejectedValueOnce(new Error("refresh offline"));
  act(() => useAppStore.setState({ modelsOpen: true }));
  await screen.findByText("模型设置刷新失败，编辑草稿已保留");
  expect(actionsSlot.contains(screen.getByRole("button", { name: "添加提供商" }))).toBe(true);
});

it("leaves the API services header action slot empty when initial load fails", async () => {
  mocks.load.mockRejectedValueOnce(new Error("initial offline"));
  useAppStore.setState({ modelsOpen: true });
  render(<ModelsAccountsPage />);
  await screen.findByText("模型设置暂时不可用");
  const apiHeading = screen.getByRole("heading", { level: 2, name: "API 服务" });
  const actionsSlot = apiHeading.closest("header")!.querySelector(".models-api-header-actions")!;
  expect(actionsSlot.children).toHaveLength(0);
  expect(screen.queryByRole("button", { name: "添加提供商" })).toBeNull();
});

it("scopes outline select trigger weight, borders, hover feedback, focus ring, padding, and chevron to ModelsAccountsPage", () => {
  const css = readFileSync(resolve(process.cwd(), "src/overlays/ModelsAccountsPage.css"), "utf8");
  expect(css).toContain(".models-accounts-workspace .settings-center-main .settings-select .mc-select-trigger");
  expect(css).toContain(":root[data-minicode-window-type=\"electron\"] .models-accounts-workspace .settings-center-main .settings-select:not([data-open=\"true\"]) .mc-select-trigger:hover:not(:active)");
  expect(css).toMatch(/background:\s*var\(--codex-background-neutral-soft-alpha\);\s*border-color:\s*var\(--codex-border-default\);\s*font-weight:\s*var\(--font-ui-weight\);/);
  expect(css).toMatch(/\.models-accounts-workspace \.settings-center-main \.settings-select \.mc-select-trigger\s*\{[^}]*display:\s*flex;[^}]*justify-content:\s*space-between;[^}]*gap:\s*4px;[^}]*padding:\s*0 12px;/s);
  expect(css).toMatch(/\.models-accounts-workspace \.settings-center-main \.settings-select \.mc-select-trigger:active:not\(:disabled\)\s*\{[^}]*background:\s*var\(--codex-background-secondary-ghost-hover\);[^}]*border-color:\s*var\(--codex-border-default\);/s);
  expect(css).toMatch(/#root \.models-accounts-workspace \.settings-center-main \.settings-select \.mc-select-trigger:focus-visible\s*\{[^}]*box-shadow:\s*0 0 0 2px var\(--codex-ring-secondary\);/s);
  expect(css).toMatch(/\.models-accounts-workspace \.settings-center-main \.settings-select \.mc-select-trigger\s*>\s*svg\s*\{[^}]*flex-shrink:\s*0;[^}]*color:\s*var\(--codex-text-foreground-tertiary/s);
  expect(css).not.toMatch(/^\s*\.settings-select\b/m);
});
