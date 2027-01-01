/* @vitest-environment jsdom */
import { useRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ProviderTab } from "./ProviderTab";
import { useEscapeKey } from "../hooks/useFocusTrap";
import { fetchWithTimeout } from "../protocol/api";
import { dismissToast, pushToast } from "./ToastContainer";
import type { LLMSettingsPayload } from "./settings-shared";
import { useAppStore } from "../stores";

const ws = vi.hoisted(() => ({ apply: vi.fn() }));
vi.mock("../protocol/ws-outbox", async original => ({ ...await original<typeof import("../protocol/ws-outbox")>(), sendClientCommandAwaitResult: ws.apply }));

vi.mock("../protocol/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/api")>(),
  fetchWithTimeout: vi.fn(),
}));
vi.mock("./ToastContainer", () => ({ pushToast: vi.fn(), dismissToast: vi.fn() }));
beforeEach(() => {
  vi.mocked(fetchWithTimeout).mockReset();
  ws.apply.mockReset().mockImplementation(async command => ({ command: command.type, level: "success", data: {} }));
  useAppStore.setState({ conversationId: null, workingDirectory: "", currentProvider: "custom", currentModel: "" });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const disclosurePayload: LLMSettingsPayload = {
  provider: "custom", active_model: "local-model", provider_history: [],
  custom: { display_name: "Local gateway", base_url: "https://fixture.invalid/v1", model: "local-model", available_models: ["local-model"], wire_api: "chat", auth_header: false },
};
const renderDisclosure = () => render(<ProviderTab selectedProvider="custom" settingsPayload={disclosurePayload} settingsPayloadRef={{ current: disclosurePayload }} onProviderChange={vi.fn()} />);

it("expands in its provider row and retains edits through keyboard collapse and reopen", async () => {
  renderDisclosure();
  const trigger = screen.getByRole("button", { name: "编辑 Local gateway" });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(trigger);
  const input = screen.getByRole("textbox", { name: "提供商显示名称" });
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(input.closest(".provider-entry")).toBe(trigger.closest(".provider-entry"));
  fireEvent.change(input, { target: { value: "Unsaved gateway" } });
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.queryByRole("textbox", { name: "提供商显示名称" })).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  fireEvent.click(trigger);
  expect(screen.getByRole("textbox", { name: "提供商显示名称" })).toHaveProperty("value", "Unsaved gateway");
  expect(fetchWithTimeout).not.toHaveBeenCalled();
});

it("keeps the existing list while adding and changes provider type through the shared select", () => {
  renderDisclosure();
  fireEvent.click(screen.getByRole("button", { name: "添加提供商" }));
  expect(screen.getByRole("button", { name: "编辑 Local gateway" }).getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByRole("textbox", { name: "接口地址" })).toHaveProperty("value", "");
  fireEvent.click(screen.getByRole("button", { name: "提供商类型，当前：自定义" }));
  fireEvent.click(screen.getByRole("option", { name: "Anthropic" }));
  expect(screen.getByRole("button", { name: "提供商类型，当前：Anthropic" })).toBeTruthy();
  expect(screen.getByText("Anthropic Messages", { exact: true })).toBeTruthy();
});

it("confirms discarding authored changes while collapse only retains them", async () => {
  renderDisclosure();
  fireEvent.click(screen.getByRole("button", { name: "编辑 Local gateway" }));
  fireEvent.change(screen.getByRole("textbox", { name: "提供商显示名称" }), { target: { value: "Unsaved gateway" } });
  fireEvent.change(screen.getByLabelText("API 密钥"), { target: { value: "fixture-canceled" } });
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("确定放弃对 Unsaved gateway 的更改吗？");
  fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
  expect(screen.getByRole("textbox", { name: "提供商显示名称" })).toHaveProperty("value", "Unsaved gateway");
  expect(screen.getByLabelText("API 密钥")).toHaveProperty("value", "fixture-canceled");
  await waitFor(() => expect(screen.getByRole("button", { name: "取消" })).toHaveProperty("disabled", false));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "取消" })));
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  fireEvent.click(await screen.findByRole("button", { name: "放弃" }));
  await waitFor(() => expect(screen.queryByRole("textbox", { name: "提供商显示名称" })).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "编辑 Local gateway" }));
  expect(screen.getByRole("textbox", { name: "提供商显示名称" })).toHaveProperty("value", "Local gateway");
  expect(screen.getByLabelText("API 密钥")).toHaveProperty("value", "");
  expect(fetchWithTimeout).not.toHaveBeenCalled();
});

it("keeps a failed save expanded and focuses its inline error without losing draft values", async () => {
  vi.mocked(fetchWithTimeout).mockRejectedValueOnce(new Error("Fixture save unavailable"));
  renderDisclosure();
  fireEvent.click(screen.getByRole("button", { name: "编辑 Local gateway" }));
  fireEvent.change(screen.getByRole("textbox", { name: "提供商显示名称" }), { target: { value: "Retry gateway" } });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  const error = await screen.findByRole("alert");
  expect(error.textContent).toContain("Fixture save unavailable");
  await waitFor(() => expect(document.activeElement).toBe(error));
  expect(screen.getByRole("textbox", { name: "提供商显示名称" })).toHaveProperty("value", "Retry gateway");
  expect(screen.getByRole("button", { name: "编辑 Local gateway" }).getAttribute("aria-expanded")).toBe("true");
});

it("preserves the open draft when another visible provider is deleted", async () => {
  const payload: LLMSettingsPayload = { ...disclosurePayload, provider_history: [
    { provider: "openai", provider_id: "openai", display_name: "Other gateway", base_url: "https://other.invalid/v1", model: "other-model" },
  ] };
  vi.mocked(fetchWithTimeout).mockResolvedValueOnce(Response.json(disclosurePayload));
  render(<ProviderTab selectedProvider="custom" settingsPayload={payload} settingsPayloadRef={{ current: payload }} onProviderChange={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "编辑 Local gateway" }));
  fireEvent.change(screen.getByRole("textbox", { name: "提供商显示名称" }), { target: { value: "Retained gateway" } });
  fireEvent.click(screen.getByRole("button", { name: "Other gateway 的操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "删除提供商" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "删除" }));
  await waitFor(() => expect(fetchWithTimeout).toHaveBeenCalledOnce());
  await waitFor(() => expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", false));
  expect(screen.getByRole("textbox", { name: "提供商显示名称" })).toHaveProperty("value", "Retained gateway");
});

it("shows and edits the actual configured provider when it has no saved history entry", () => {
  const payload: LLMSettingsPayload = { provider: "custom", active_model: "local-model", provider_history: [], custom: {
    display_name: "Local gateway", base_url: "http://127.0.0.1:9123/v1", model: "local-model",
    available_models: ["local-model"], wire_api: "chat", has_api_key: false, auth_header: false,
  }};
  render(<ProviderTab selectedProvider="custom" settingsPayload={payload} settingsPayloadRef={{ current: payload }} onProviderChange={vi.fn()} />);

  expect(screen.queryByText("尚未配置提供商")).toBeNull();
  const activeRow = screen.getByRole("button", { name: "Local gateway 的操作" }).closest(".provider-card") as HTMLElement;
  expect(activeRow.dataset.active).toBe("true");
  expect(within(activeRow).getByRole("status").textContent).toBe("未测试");
  fireEvent.click(screen.getByRole("button", { name: "Local gateway 的操作" }));
  expect(screen.getByRole("menuitem", { name: "测试连接" })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: "切换提供商" })).toBeNull();
  fireEvent.keyDown(document, { key: "Escape" });
  fireEvent.click(screen.getByRole("button", { name: "编辑 Local gateway" }));
  expect(screen.getByDisplayValue("http://127.0.0.1:9123/v1")).toBeTruthy();
  expect(screen.getByRole("button", { name: "默认模型，当前：local-model" })).toBeTruthy();
});

it.each([false, true])("persists an API profile without applying it to an official conversation (activate=%s)", async activate => {
  useAppStore.setState({ conversationId: "official-chat", currentProvider: "official", currentModel: "official-model", workingDirectory: "/official-workspace" });
  const payload: LLMSettingsPayload = { ...disclosurePayload, provider: "openai", active_model: "api-model",
    openai: { base_url: "https://openai.fixture.invalid/v1", model: "api-model", available_models: ["api-model"], wire_api: "responses", auth_header: false },
    provider_history: [{ ...disclosurePayload.custom, provider: "custom", provider_id: "custom" }],
  };
  const saved = { ...payload, provider: activate ? "custom" : "openai" } as LLMSettingsPayload;
  vi.mocked(fetchWithTimeout).mockResolvedValueOnce(Response.json(saved));
  const payloadRef = { current: payload };
  render(<ProviderTab selectedProvider="custom" settingsPayload={payload} settingsPayloadRef={payloadRef} onProviderChange={vi.fn()} applyToConversation={false} />);
  if (activate) {
    fireEvent.click(screen.getByRole("button", { name: "Local gateway 的操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "切换提供商" }));
  } else {
    fireEvent.click(screen.getByRole("button", { name: "编辑 Local gateway" }));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
  }
  await waitFor(() => expect(payloadRef.current).toEqual(saved));
  await waitFor(() => expect(screen.getByRole("button", { name: "编辑 Local gateway" })).toHaveProperty("disabled", false));
  expect(ws.apply.mock.calls.filter(([command]) => command.type === "llm.config.set")).toHaveLength(0);
  expect(useAppStore.getState()).toMatchObject({ conversationId: "official-chat", currentProvider: "official", currentModel: "official-model", workingDirectory: "/official-workspace" });
  const [url, init] = vi.mocked(fetchWithTimeout).mock.calls[0];
  expect(String(url)).toContain("/api/llm/settings");
  expect(init?.method).toBe("PUT");
  expect(JSON.parse(String(init?.body)).provider).toBe(activate ? "custom" : undefined);
});

it.each(["openai", "anthropic"] as const)("matches %s built-in history by endpoint and edits the active model", provider => {
  const model = "claude-sonnet-4-6";
  const current = {
    display_name: "Configured", base_url: "https://gateway.invalid/v1", model, available_models: [model],
    wire_api: provider === "openai" ? "responses" as const : "anthropic" as const,
  };
  const history = { ...current, provider, provider_id: provider, profile_id: provider, display_name: "Saved gateway",
    base_url: "https://gateway.invalid/", model: "stale-model", available_models: ["stale-model"] };
  const payload: LLMSettingsPayload = {
    provider, active_provider_id: provider, active_model: model, [provider]: current,
    provider_history: [history, { ...history, display_name: "Independent gateway", base_url: "https://other.invalid/v1", model: "other-model" }],
  };
  render(<ProviderTab selectedProvider={provider} settingsPayload={payload} settingsPayloadRef={{ current: payload }} onProviderChange={vi.fn()} />);
  expect(screen.getAllByRole("button", { name: /^编辑 / })).toHaveLength(2);
  const active = screen.getByRole("button", { name: "编辑 Saved gateway" });
  expect(active.closest(".provider-card")?.getAttribute("data-active")).toBe("true");
  expect(within(active).getByText(model)).toBeTruthy();
  expect(screen.queryByText("stale-model")).toBeNull();
  expect(within(screen.getByRole("button", { name: "编辑 Independent gateway" })).getByText("other-model")).toBeTruthy();
  fireEvent.click(active);
  expect(screen.getByRole("textbox", { name: "接口地址" })).toHaveProperty("value", current.base_url);
  expect(screen.getByRole("spinbutton", { name: model + " 上下文窗口" })).toBeTruthy();
});

it("keeps one provider card for a configured endpoint already present in saved history", () => {
  const section = { display_name: "Configured gateway", base_url: "https://fixture.invalid/v1", model: "alpha", wire_api: "responses" as const };
  const payload: LLMSettingsPayload = { provider: "openai", active_model: "alpha", openai: section,
    provider_history: [{ ...section, display_name: "Saved gateway", provider: "openai", provider_id: "openai" }] };
  render(<ProviderTab selectedProvider="openai" settingsPayload={payload} settingsPayloadRef={{ current: payload }} onProviderChange={vi.fn()} />);

  expect(screen.getAllByRole("button", { name: /^编辑 / })).toHaveLength(1);
  expect(screen.getByRole("button", { name: "编辑 Saved gateway" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "编辑 Configured gateway" })).toBeNull();
});

it.each([
  { levels: ["focused", "high"], defaultEffort: "focused", previous: "max", expected: "focused" },
  { levels: ["focused", "high"], defaultEffort: "focused", previous: "high", expected: "high" },
  { levels: [], defaultEffort: "", previous: "max", expected: "" },
  { levels: ["focused"], defaultEffort: "max", previous: "max", expected: "" },
])("reconciles configured effort with the selected model capability: $expected", async ({ levels, defaultEffort, previous, expected }) => {
  const payload: LLMSettingsPayload = { ...disclosurePayload, custom: { ...disclosurePayload.custom,
    configured_reasoning_effort: previous, available_models: ["local-model", "next-model"],
    model_metadata: {
      "local-model": { reasoning_effort_levels: ["high", "max"] },
      "next-model": { reasoning_effort_levels: levels, default_reasoning_effort: defaultEffort },
    },
  } };
  vi.mocked(fetchWithTimeout).mockResolvedValueOnce(Response.json(payload));
  render(<ProviderTab selectedProvider="custom" settingsPayload={payload} settingsPayloadRef={{ current: payload }} onProviderChange={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "编辑 Local gateway" }));
  fireEvent.click(screen.getByRole("button", { name: "默认模型，当前：local-model" }));
  fireEvent.click(screen.getByRole("option", { name: "next-model" }));
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(fetchWithTimeout).toHaveBeenCalledOnce());
  expect(JSON.parse(String(vi.mocked(fetchWithTimeout).mock.calls[0][1]?.body)).custom).toMatchObject({
    model: "next-model", reasoning_effort: expected, reasoning_effort_levels: levels,
  });
});

it("edits each model independently and submits native tools and prompt settings in the saved profile", async () => {
  const payload: LLMSettingsPayload = { provider: "openai", openai: {
    base_url: "https://fixture.invalid/v1", api_key: "fixture", model: "alpha", wire_api: "responses",
    available_models: ["alpha", "beta"], model_metadata: {
      alpha: { context_window: 128000, model_instructions: "Alpha guidance" },
      beta: { model_instructions: "Beta guidance" },
    },
  }};
  payload.provider_history = [{ ...payload.openai, provider: "openai", provider_id: "openai" }];
  const saved = vi.fn();
  vi.mocked(fetchWithTimeout).mockImplementation(async (_url, options) => {
    const request = JSON.parse(String(options?.body));
    saved(request);
    return new Response(JSON.stringify({ provider: "openai", openai: request.openai }), { status: 200 });
  });
  render(<ProviderTab selectedProvider="openai" settingsPayload={payload} settingsPayloadRef={{ current: payload }} onProviderChange={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: /^编辑 / }));
  fireEvent.click(screen.getByText("高级设置"));
  const instructions = screen.getByLabelText("模型附加指令") as HTMLTextAreaElement;
  expect(instructions.value).toBe("Alpha guidance");
  fireEvent.change(instructions, { target: { value: "Edited alpha guidance" } });
  fireEvent.click(screen.getByLabelText(/原生补丁输入/));
  fireEvent.click(screen.getByLabelText(/WebSocket 增量传输/));
  fireEvent.click(screen.getByRole("button", { name: "上下文压缩方式，当前：自动选择" }));
  fireEvent.click(screen.getByRole("option", { name: "提供商原生压缩" }));
  fireEvent.click(screen.getByRole("button", { name: "工具调用模式，当前：跟随 MiniCode 默认" }));
  fireEvent.click(screen.getByRole("option", { name: "直接工具" }));
  fireEvent.click(screen.getByRole("button", { name: "提供商联网搜索，当前：自动识别官方接口" }));
  fireEvent.click(screen.getByRole("option", { name: "该接口支持联网搜索" }));
  fireEvent.click(screen.getByRole("button", { name: "默认模型，当前：alpha" }));
  fireEvent.click(screen.getByRole("option", { name: "beta" }));
  expect(instructions.value).toBe("Beta guidance");
  expect(screen.getByRole("button", { name: "提供商联网搜索，当前：自动识别官方接口" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "提供商联网搜索，当前：自动识别官方接口" }));
  fireEvent.click(screen.getByRole("option", { name: "禁用" }));
  fireEvent.click(screen.getByRole("button", { name: "工具调用模式，当前：跟随 MiniCode 默认" }));
  fireEvent.click(screen.getByRole("option", { name: "仅代码编排" }));
  expect(screen.getByRole("button", { name: "上下文压缩方式，当前：自动选择" })).toBeTruthy();
  expect((screen.getByLabelText(/原生补丁输入/) as HTMLInputElement).checked).toBe(false);
  expect((screen.getByLabelText(/WebSocket 增量传输/) as HTMLInputElement).checked).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "默认模型，当前：beta" }));
  fireEvent.click(screen.getByRole("option", { name: "alpha" }));
  expect(instructions.value).toBe("Edited alpha guidance");
  expect(screen.getByRole("button", { name: "提供商联网搜索，当前：该接口支持联网搜索" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "工具调用模式，当前：直接工具" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(saved.mock.calls[0][0].openai.model_metadata).toEqual({
    alpha: { context_window: 128000, model_instructions: "Edited alpha guidance", supports_custom_tools: true, responses_websocket: true, native_compaction: true, tool_mode: "direct", supports_hosted_web_search: true },
    beta: { model_instructions: "Beta guidance", tool_mode: "code_mode_only", supports_hosted_web_search: false },
  });
});


it("blocks invalid non-empty endpoints before save or discovery and succeeds after correcting to localhost", async () => {
  const payload: LLMSettingsPayload = {
    provider: "custom",
    active_model: "local-model",
    custom: {
      display_name: "Local gateway",
      base_url: "http://127.0.0.1:9123/v1",
      model: "local-model",
      available_models: ["local-model"],
      wire_api: "chat",
      auth_header: false,
    },
    provider_history: [],
  };
  vi.mocked(fetchWithTimeout).mockImplementation(async (_url, options) => {
    const request = JSON.parse(String(options?.body));
    return new Response(JSON.stringify({ provider: "custom", custom: request.custom, active_model: request.custom.model }), { status: 200 });
  });

  render(<ProviderTab selectedProvider="custom" settingsPayload={payload} settingsPayloadRef={{ current: payload }} onProviderChange={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "编辑 Local gateway" }));

  const endpointInput = screen.getByRole("textbox", { name: "接口地址" });
  const discoverButton = screen.getByRole("button", { name: "获取模型列表" }) as HTMLButtonElement;
  const saveButton = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;

  for (const invalidUrl of ["not-a-valid-url", "ftp://example.com/v1", "http://"]) {
    fireEvent.change(endpointInput, { target: { value: invalidUrl } });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("接口地址必须是以 http:// 或 https:// 开头的有效 URL。");
    expect(endpointInput.getAttribute("aria-invalid")).toBe("true");
    expect(discoverButton.disabled).toBe(true);
    expect(saveButton.disabled).toBe(true);
    fireEvent.click(saveButton);
    fireEvent.click(discoverButton);
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  }

  fireEvent.change(endpointInput, { target: { value: "http://127.0.0.1:9124/v1" } });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(endpointInput.hasAttribute("aria-invalid")).toBe(false);
  expect(discoverButton.disabled).toBe(false);
  expect(saveButton.disabled).toBe(false);

  fireEvent.click(saveButton);
  await waitFor(() => expect(fetchWithTimeout).toHaveBeenCalledOnce());
  expect(JSON.parse(String(vi.mocked(fetchWithTimeout).mock.calls[0][1]?.body)).custom.base_url).toBe("http://127.0.0.1:9124/v1");
});

it("retains manual context windows and behavior across live model discovery, surfaces conflicts, and isolates endpoints", async () => {
  const payload: LLMSettingsPayload = {
    provider: "custom",
    active_model: "alpha",
    custom: {
      display_name: "Gateway A",
      base_url: "https://gateway-a.example/v1",
      model: "alpha",
      available_models: ["alpha", "beta"],
      wire_api: "responses",
      auth_header: false,
    },
    provider_history: [],
  };

  let refreshMode: "ids_only" | "conflict" = "ids_only";
  const savedRequests: Array<Record<string, unknown>> = [];
  const refreshBodies: Array<Record<string, unknown>> = [];
  vi.mocked(fetchWithTimeout).mockImplementation(async (url, options) => {
    const body = JSON.parse(String(options?.body ?? "{}")) as Record<string, unknown>;
    if (String(url).includes("/api/llm/models/refresh")) {
      refreshBodies.push(body);
      if (refreshMode === "ids_only") {
        return new Response(JSON.stringify({
          source: "live",
          models: ["alpha"],
          selected_model: "alpha",
          model_metadata: {},
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        source: "live",
        models: ["alpha"],
        selected_model: "alpha",
        model_metadata: { alpha: { context_window: 200000 } },
      }), { status: 200 });
    }
    savedRequests.push(body);
    return new Response(JSON.stringify({ provider: "custom", custom: body.custom, active_model: "alpha" }), { status: 200 });
  });

  const StatefulProviderTab = () => {
    const [current, setCurrent] = useState(payload);
    const currentRef = useRef(current);
    currentRef.current = current;
    return (
      <ProviderTab
        selectedProvider="custom"
        settingsPayload={current}
        settingsPayloadRef={currentRef}
        onSettingsPayloadChange={setCurrent}
        onProviderChange={vi.fn()}
      />
    );
  };
  render(<StatefulProviderTab />);
  fireEvent.click(screen.getByRole("button", { name: "编辑 Gateway A" }));

  // Author manual context windows for alpha and beta plus behavior fields on alpha.
  fireEvent.change(screen.getByRole("spinbutton", { name: "alpha 上下文窗口" }), { target: { value: "131072" } });
  fireEvent.change(screen.getByRole("spinbutton", { name: "beta 上下文窗口" }), { target: { value: "65536" } });
  fireEvent.click(screen.getByText("高级设置"));
  fireEvent.change(screen.getByLabelText("模型附加指令"), { target: { value: "ROUND29_UNSAVED_MODEL_GUIDANCE_KEEP" } });
  fireEvent.click(screen.getByRole("button", { name: "工具调用模式，当前：跟随 MiniCode 默认" }));
  fireEvent.click(screen.getByRole("option", { name: "仅代码编排" }));

  // 1. Discovery returns IDs only without metadata -> manual context on both models and behavior must survive.
  fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
  await screen.findByText("已获取 1 个候选模型");
  expect((screen.getByRole("spinbutton", { name: "alpha 上下文窗口" }) as HTMLInputElement).value).toBe("131072");
  expect((screen.getByRole("spinbutton", { name: "beta 上下文窗口" }) as HTMLInputElement).value).toBe("65536");
  expect((screen.getByLabelText("模型附加指令") as HTMLTextAreaElement).value).toBe("ROUND29_UNSAVED_MODEL_GUIDANCE_KEEP");
  expect(screen.getByRole("button", { name: "工具调用模式，当前：仅代码编排" })).toBeTruthy();

  // 2. Discovery returns a different server context window (200000) -> keep manual 131072 & show explicit conflict action.
  refreshMode = "conflict";
  fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
  await screen.findByRole("button", { name: "采用 200000" });
  expect(screen.getByText("服务端报告 200000，已保留手动值")).toBeTruthy();
  expect((screen.getByRole("spinbutton", { name: "alpha 上下文窗口" }) as HTMLInputElement).value).toBe("131072");

  // Saving keeps the manual value and strips UI-only conflict marker from payload.
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(savedRequests).toHaveLength(1));
  const savedAlpha = (savedRequests[0].custom as { model_metadata: Record<string, Record<string, unknown>> }).model_metadata.alpha;
  expect(savedAlpha.context_window).toBe(131072);
  expect(savedAlpha.context_window_manual).toBe(true);
  expect(savedAlpha.discovered_context_window).toBeUndefined();

  // Reopen, trigger conflict again, then explicitly adopt server-reported 200000.
  fireEvent.click(screen.getByRole("button", { name: "编辑 Gateway A" }));
  fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
  fireEvent.click(await screen.findByRole("button", { name: "采用 200000" }));
  expect((screen.getByRole("spinbutton", { name: "alpha 上下文窗口" }) as HTMLInputElement).value).toBe("200000");
  expect(screen.queryByRole("button", { name: "采用 200000" })).toBeNull();

  // Switching endpoint to Gateway B must not carry over old endpoint metadata into discovery.
  refreshMode = "ids_only";
  fireEvent.change(screen.getByRole("textbox", { name: "接口地址" }), { target: { value: "https://gateway-b.example/v1" } });
  fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
  await waitFor(() => expect(refreshBodies).toHaveLength(4));
  expect((refreshBodies[3].custom as { model_metadata: Record<string, unknown> }).model_metadata).toEqual({});
});

it("blocks malformed IPv6 and embedded credential endpoint URLs across save and discovery", async () => {
  const payload: LLMSettingsPayload = {
    provider: "custom",
    active_model: "local-model",
    custom: {
      display_name: "Local gateway",
      base_url: "http://127.0.0.1:9123/v1",
      model: "local-model",
      available_models: ["local-model"],
      wire_api: "chat",
      auth_header: false,
    },
    provider_history: [],
  };
  vi.mocked(fetchWithTimeout).mockImplementation(async (_url, options) => {
    const request = JSON.parse(String(options?.body ?? "{}"));
    return new Response(JSON.stringify({ provider: "custom", custom: request.custom, active_model: request.custom.model }), { status: 200 });
  });

  render(<ProviderTab selectedProvider="custom" settingsPayload={payload} settingsPayloadRef={{ current: payload }} onProviderChange={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "编辑 Local gateway" }));

  const endpointInput = screen.getByRole("textbox", { name: "接口地址" });
  const discoverButton = screen.getByRole("button", { name: "获取模型列表" }) as HTMLButtonElement;
  const saveButton = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;

  fireEvent.change(endpointInput, { target: { value: "http://[::1" } });
  expect(screen.getByRole("alert").textContent).toContain("接口地址必须是以 http:// 或 https:// 开头的有效 URL。");
  expect(endpointInput.getAttribute("aria-invalid")).toBe("true");
  expect(discoverButton.disabled).toBe(true);
  expect(saveButton.disabled).toBe(true);
  fireEvent.click(saveButton);
  fireEvent.click(discoverButton);
  expect(fetchWithTimeout).not.toHaveBeenCalled();

  for (const credUrl of [
    "http://audit:fake@127.0.0.1:9123/v1",
    "http://audit@127.0.0.1:9123/v1",
    "http://@127.0.0.1:9123/v1",
  ]) {
    fireEvent.change(endpointInput, { target: { value: credUrl } });
    expect(screen.getByRole("alert").textContent).toContain("接口地址不能包含用户名或密码");
    expect(endpointInput.getAttribute("aria-invalid")).toBe("true");
    expect(discoverButton.disabled).toBe(true);
    expect(saveButton.disabled).toBe(true);
    fireEvent.click(saveButton);
    fireEvent.click(discoverButton);
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  }

  // Path '@' and valid bracketed IPv6 endpoints remain permitted.
  fireEvent.change(endpointInput, { target: { value: "https://example.com/@org/v1" } });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(discoverButton.disabled).toBe(false);
  expect(saveButton.disabled).toBe(false);

  fireEvent.change(endpointInput, { target: { value: "http://[::1]:9123/v1" } });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(endpointInput.hasAttribute("aria-invalid")).toBe(false);
  expect(discoverButton.disabled).toBe(false);
  expect(saveButton.disabled).toBe(false);

  fireEvent.click(saveButton);
  await waitFor(() => expect(fetchWithTimeout).toHaveBeenCalledOnce());
  expect(JSON.parse(String(vi.mocked(fetchWithTimeout).mock.calls[0][1]?.body)).custom.base_url).toBe("http://[::1]:9123/v1");
});

it("blocks query and fragment suffixes on create while allowing query edits with explicit validation_mode", async () => {
  const payload: LLMSettingsPayload = {
    provider: "custom",
    active_model: "local-model",
    custom: {
      display_name: "Local gateway",
      base_url: "http://127.0.0.1:54048/origin-query/v1",
      model: "local-model",
      available_models: ["local-model"],
      wire_api: "chat",
      auth_header: false,
    },
    provider_history: [],
  };

  const requests: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
  vi.mocked(fetchWithTimeout).mockImplementation(async (url, options) => {
    const method = String(options?.method ?? "GET");
    const body = JSON.parse(String(options?.body ?? "{}")) as Record<string, unknown>;
    requests.push({ url: String(url), method, body });
    if (String(url).includes("/api/llm/models/refresh")) {
      return new Response(JSON.stringify({ provider: "custom", source: "live", models: ["r43-model"], selected_model: "r43-model" }), { status: 200 });
    }
    const custom = body.custom as Record<string, unknown>;
    return new Response(JSON.stringify({ provider: "custom", custom, active_model: custom.model, provider_history: [] }), { status: 200 });
  });

  render(<ProviderTab selectedProvider="custom" settingsPayload={payload} settingsPayloadRef={{ current: payload }} onProviderChange={vi.fn()} />);

  // 1. Create mode rejects any query (?) or fragment (#), including trailing empty delimiters.
  fireEvent.click(screen.getByRole("button", { name: "添加提供商" }));
  const createUrlInput = screen.getByRole("textbox", { name: "接口地址" });
  fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
  const createModelInput = screen.getByPlaceholderText("实际请求模型 ID");
  fireEvent.change(createModelInput, { target: { value: "r43-model" } });
  fireEvent.blur(createModelInput);
  const createDiscover = screen.getByRole("button", { name: "获取模型列表" }) as HTMLButtonElement;
  const createSave = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;

  for (const blocked of [
    "http://127.0.0.1:54048/origin-query/v1?region=R43_QUERY#R43_FRAGMENT",
    "http://127.0.0.1:54048/origin-query/v1?region=R43_QUERY",
    "http://127.0.0.1:54048/origin-query/v1?",
    "http://127.0.0.1:54048/origin-query/v1#",
    "http://127.0.0.1:54048/origin-query/v1#R43_FRAGMENT",
    "http://127.0.0.1:54048/origin-query/v1?region=R43_QUERY#",
  ]) {
    fireEvent.change(createUrlInput, { target: { value: blocked } });
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(createUrlInput.getAttribute("aria-invalid")).toBe("true");
    expect(createDiscover.disabled).toBe(true);
    expect(createSave.disabled).toBe(true);
    fireEvent.click(createDiscover);
    fireEvent.click(createSave);
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  }

  fireEvent.change(createUrlInput, { target: { value: "http://127.0.0.1:54048/origin-query/v1" } });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(createDiscover.disabled).toBe(false);
  expect(createSave.disabled).toBe(false);

  fireEvent.click(createDiscover);
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0].body.validation_mode).toBe("create");

  fireEvent.click(createSave);
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[1].method).toBe("PUT");
  expect(requests[1].body.validation_mode).toBe("create");
  expect((requests[1].body.custom as { base_url: string }).base_url).toBe("http://127.0.0.1:54048/origin-query/v1");

  // 2. Edit mode still blocks non-empty fragments while allowing query strings and trailing empty #.
  await waitFor(() => expect(screen.getByRole("button", { name: "编辑 Local gateway" }).getAttribute("aria-expanded")).toBe("false"));
  fireEvent.click(screen.getByRole("button", { name: "编辑 Local gateway" }));
  const editUrlInput = screen.getByRole("textbox", { name: "接口地址" });
  const editDiscover = screen.getByRole("button", { name: "获取模型列表" }) as HTMLButtonElement;
  const editSave = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;

  for (const blockedEdit of [
    "http://127.0.0.1:54048/origin-query/v1#R43_FRAGMENT",
    "http://127.0.0.1:54048/origin-query/v1?region=R43_QUERY#R43_FRAGMENT",
  ]) {
    fireEvent.change(editUrlInput, { target: { value: blockedEdit } });
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(editUrlInput.getAttribute("aria-invalid")).toBe("true");
    expect(editDiscover.disabled).toBe(true);
    expect(editSave.disabled).toBe(true);
  }

  for (const allowedEdit of [
    "http://127.0.0.1:54048/origin-query/v1?",
    "http://127.0.0.1:54048/origin-query/v1#",
    "http://127.0.0.1:54048/origin-query/v1?region=R43_QUERY",
  ]) {
    fireEvent.change(editUrlInput, { target: { value: allowedEdit } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(editDiscover.disabled).toBe(false);
    expect(editSave.disabled).toBe(false);
  }

  fireEvent.click(editDiscover);
  await waitFor(() => expect(requests).toHaveLength(3));
  expect(requests[2].body.validation_mode).toBe("edit");
  expect((requests[2].body.custom as { base_url: string }).base_url).toBe("http://127.0.0.1:54048/origin-query/v1?region=R43_QUERY");

  fireEvent.click(editSave);
  await waitFor(() => expect(requests).toHaveLength(4));
  expect(requests[3].method).toBe("PUT");
  expect(requests[3].body.validation_mode).toBe("edit");
  expect((requests[3].body.custom as { base_url: string }).base_url).toBe("http://127.0.0.1:54048/origin-query/v1?region=R43_QUERY");
});

it("renders multi custom cards independently and isolates create, edit, activate, and delete", async () => {
  useAppStore.setState({ conversationId: "chat-multi", workingDirectory: "/workspace-multi", currentProvider: "custom-a", currentModel: "shared-model" });
  const alphaProfile = {
    profile_id: "custom-a",
    provider: "custom",
    display_name: "Gateway Alpha",
    base_url: "https://shared-gateway.invalid/v1",
    model: "shared-model",
    available_models: ["shared-model"],
    wire_api: "chat" as const,
    auth_header: false,
  };
  const betaProfile = {
    profile_id: "custom-b",
    provider: "custom",
    display_name: "Gateway Beta",
    base_url: "https://shared-gateway.invalid/v1",
    model: "shared-model",
    available_models: ["shared-model"],
    wire_api: "responses" as const,
    auth_header: false,
  };
  const initialPayload: LLMSettingsPayload = {
    provider: "custom",
    active_provider_id: "custom-a",
    active_custom_provider_id: "custom-a",
    active_model: "shared-model",
    custom: alphaProfile,
    provider_profiles: { "custom-a": alphaProfile, "custom-b": betaProfile },
    provider_history: [
      { ...alphaProfile, provider_id: "custom" },
      { ...betaProfile, provider_id: "custom" },
    ],
  };

  const requests: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
  let profilesState: Record<string, Record<string, unknown>> = { "custom-a": alphaProfile, "custom-b": betaProfile };
  let historyState: Array<Record<string, unknown>> = [
    { ...alphaProfile, provider_id: "custom" },
    { ...betaProfile, provider_id: "custom" },
  ];
  let activeProfileState = "custom-a";
  vi.mocked(fetchWithTimeout).mockImplementation(async (url, options) => {
    const method = String(options?.method ?? "GET");
    const body = JSON.parse(String(options?.body ?? "{}")) as Record<string, unknown>;
    requests.push({ url: String(url), method, body });
    if (body.profile_mode === "create") {
      const gammaProfile = { ...(body.custom as Record<string, unknown>), profile_id: "custom-gamma", provider: "custom" };
      profilesState = { ...profilesState, "custom-gamma": gammaProfile };
      historyState = [...historyState, { ...gammaProfile, provider_id: "custom" }];
      return new Response(JSON.stringify({
        ...initialPayload,
        active_provider_id: activeProfileState,
        active_custom_provider_id: activeProfileState,
        saved_profile_id: "custom-gamma",
        custom: profilesState[activeProfileState],
        provider_profiles: profilesState,
        provider_history: historyState,
      }), { status: 200 });
    }
    if (body.profile_mode === "edit") {
      const targetId = String(body.profile_id || "custom-a");
      const edited = { ...(body.custom as Record<string, unknown>), profile_id: targetId, provider: "custom" };
      profilesState = { ...profilesState, [targetId]: edited };
      historyState = historyState.map((item) => (item.profile_id === targetId ? { ...edited, provider_id: "custom" } : item));
      return new Response(JSON.stringify({
        ...initialPayload,
        active_provider_id: activeProfileState,
        active_custom_provider_id: activeProfileState,
        saved_profile_id: targetId,
        custom: profilesState[activeProfileState],
        provider_profiles: profilesState,
        provider_history: historyState,
      }), { status: 200 });
    }
    if (body.profile_mode === "activate") {
      const targetId = String(body.profile_id || "custom-b");
      activeProfileState = targetId;
      return new Response(JSON.stringify({
        ...initialPayload,
        provider: "custom",
        active_provider_id: activeProfileState,
        active_custom_provider_id: activeProfileState,
        saved_profile_id: activeProfileState,
        custom: profilesState[activeProfileState],
        provider_profiles: profilesState,
        provider_history: historyState,
      }), { status: 200 });
    }
    const deletedId = String(body.profile_id || "");
    const nextProfiles = { ...profilesState };
    delete nextProfiles[deletedId];
    profilesState = nextProfiles;
    historyState = historyState.filter((item) => item.profile_id !== deletedId);
    return new Response(JSON.stringify({
      ...initialPayload,
      active_provider_id: activeProfileState,
      active_custom_provider_id: activeProfileState,
      custom: profilesState[activeProfileState] ?? {},
      provider_profiles: profilesState,
      provider_history: historyState,
    }), { status: 200 });
  });

  function Harness() {
    const [state, setState] = useState<LLMSettingsPayload>(initialPayload);
    const ref = useRef<LLMSettingsPayload | null>(initialPayload);
    return (
      <ProviderTab
        selectedProvider="custom"
        settingsPayload={state}
        settingsPayloadRef={ref}
        onProviderChange={vi.fn()}
        onSettingsPayloadChange={(next) => {
          ref.current = next;
          setState(next);
        }}
      />
    );
  }

  render(<Harness />);

  expect(screen.getByRole("button", { name: "编辑 Gateway Alpha" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "编辑 Gateway Beta" })).toBeTruthy();
  const alphaRow = screen.getByRole("button", { name: "Gateway Alpha 的操作" }).closest(".provider-card") as HTMLElement;
  const betaRow = screen.getByRole("button", { name: "Gateway Beta 的操作" }).closest(".provider-card") as HTMLElement;
  expect(alphaRow.dataset.active).toBe("true");
  expect(within(alphaRow).getByRole("status").textContent).toBe("未测试");
  expect(betaRow.dataset.active).toBe("false");
  expect(within(betaRow).queryByRole("status")).toBeNull();

  // 1. 新增卡发送 profile_mode="create" 且不携带 profile_id / provider，并用 saved_profile_id 绑定会话。
  fireEvent.click(screen.getByRole("button", { name: "添加提供商" }));
  fireEvent.change(screen.getByRole("textbox", { name: "提供商显示名称" }), { target: { value: "Gateway Gamma" } });
  fireEvent.change(screen.getByRole("textbox", { name: "接口地址" }), { target: { value: "https://gamma.invalid/v1" } });
  fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
  const modelInput = screen.getByPlaceholderText("实际请求模型 ID");
  fireEvent.change(modelInput, { target: { value: "gamma-1" } });
  fireEvent.blur(modelInput);
  fireEvent.click(screen.getByRole("button", { name: "保存" }));

  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0].body.profile_mode).toBe("create");
  expect(requests[0].body.profile_id).toBeUndefined();
  expect(requests[0].body.provider).toBeUndefined();
  await waitFor(() => expect(ws.apply).toHaveBeenCalledWith(expect.objectContaining({
    type: "llm.config.set",
    provider: "custom-gamma",
    model: "gamma-1",
    conversation_id: "chat-multi",
  }), "llm.config.set", { silent: true }));

  // 2. 编辑卡片改名发送 profile_mode="edit" + 原 profile_id。
  fireEvent.click(screen.getByRole("button", { name: "编辑 Gateway Alpha" }));
  fireEvent.change(screen.getByRole("textbox", { name: "提供商显示名称" }), { target: { value: "Gateway Alpha Edited" } });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));

  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[1].body.profile_mode).toBe("edit");
  expect(requests[1].body.profile_id).toBe("custom-a");
  expect((requests[1].body.custom as { profile_id?: string }).profile_id).toBe("custom-a");

  // 3. 切换提供商发送 profile_mode="activate" + profile_id + provider。
  fireEvent.click(screen.getByRole("button", { name: "Gateway Beta 的操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "切换提供商" }));
  await waitFor(() => expect(requests).toHaveLength(3));
  expect(requests[2].body.profile_mode).toBe("activate");
  expect(requests[2].body.profile_id).toBe("custom-b");
  expect(requests[2].body.provider).toBe("custom");
  await waitFor(() => {
    const nextBetaRow = screen.getByRole("button", { name: "Gateway Beta 的操作" }).closest(".provider-card") as HTMLElement;
    expect(nextBetaRow.dataset.active).toBe("true");
    expect(within(nextBetaRow).getByRole("status").textContent).toBe("未测试");
  });

  // 4. 删除卡片发送精确 profile_id。
  fireEvent.click(screen.getByRole("button", { name: "Gateway Alpha Edited 的操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "删除网关" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "删除" }));
  await waitFor(() => expect(requests).toHaveLength(4));
  expect(requests[3].method).toBe("DELETE");
  expect(requests[3].body.profile_id).toBe("custom-a");
});

it("keeps provider add and edit details open with authored drafts on composing Escape", async () => {
  const exitOuter = vi.fn();
  function Boundary() {
    const ref = useRef<HTMLElement>(null);
    useEscapeKey(exitOuter, true, ref);
    return <section ref={ref}><ProviderTab selectedProvider="custom" settingsPayload={disclosurePayload} settingsPayloadRef={{ current: disclosurePayload }} onProviderChange={vi.fn()} /></section>;
  }
  render(<Boundary />);

  for (const [buttonName, expectedDraft] of [
    ["编辑 Local gateway", "未确认编辑提供商"],
    ["添加提供商", "未确认新增提供商"],
  ] as const) {
    fireEvent.click(screen.getByRole("button", { name: buttonName }));
    const nameInput = screen.getByRole("textbox", { name: "提供商显示名称" }) as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: expectedDraft } });
    nameInput.focus();

    for (const composition of [{ isComposing: true }, { isComposing: false, keyCode: 229 }] as const) {
      expect(fireEvent.keyDown(nameInput, { key: "Escape", ...composition })).toBe(true);
      expect(screen.getByRole("textbox", { name: "提供商显示名称" })).toBe(nameInput);
      expect(nameInput.value).toBe(expectedDraft);
      expect(document.activeElement).toBe(nameInput);
      expect(exitOuter).not.toHaveBeenCalled();
      expect(fetchWithTimeout).not.toHaveBeenCalled();
    }

    expect(fireEvent.keyDown(nameInput, { key: "Escape", isComposing: false })).toBe(false);
    expect(screen.queryByRole("textbox", { name: "提供商显示名称" })).toBeNull();
    expect(exitOuter).not.toHaveBeenCalled();
  }
});

it("UI13-09: renders configuredReasoningEffort selector, runs Test connection check, and toggles per-model visibility", async () => {
  vi.mocked(fetchWithTimeout).mockResolvedValueOnce(
    new Response(JSON.stringify({
      provider: "custom",
      provider_id: "custom",
      source: "live",
      models: ["gpt-5", "gpt-5-mini"],
      selected_model: "gpt-5",
      source_message: "ok",
    }), { status: 200 }),
  );
  const payload = {
    provider: "custom",
    active_model: "gpt-5",
    custom: {
      profile_id: "local-gw",
      display_name: "Local gateway",
      base_url: "https://example.test/v1",
      wire_api: "responses",
      model: "gpt-5",
      available_models: ["gpt-5", "gpt-5-mini"],
      configured_reasoning_effort: "medium",
      reasoning_effort_levels: ["low", "medium", "high"],
    },
  };
  render(
    <ProviderTab
      selectedProvider="custom"
      settingsPayload={payload as never}
      settingsPayloadRef={{ current: payload as never }}
      onProviderChange={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "编辑 Local gateway" }));

  // Test connection button triggers live probe and renders latency status
  fireEvent.click(screen.getByTestId("provider-test-connection-btn"));
  expect((await screen.findByTestId("provider-connection-test-status")).textContent).toContain("连接成功");

  // Per-model visibility switch toggles gpt-5-mini visibility
  const visSwitch = screen.getByTestId("provider-model-visibility-gpt-5-mini");
  expect(visSwitch.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(visSwitch);
  expect(visSwitch.getAttribute("aria-checked")).toBe("false");

  // Default reasoning effort selector is rendered inside Advanced -> Current model behavior
  expect(screen.getByRole("button", { name: /默认推理强度/ })).toBeTruthy();
});

it("keeps the 模型提供商 heading accessible while hiding duplicate text and tightening empty/grid/narrow CSS", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const css = readFileSync(resolve(process.cwd(), "src/overlays/ProviderTab.css"), "utf8");

  // Duplicate heading visually hidden via scoped sr-only rule; empty state removes dead 64px min-height.
  expect(css).toMatch(/\.provider-settings\s+\.provider-settings-heading\s*\{[^}]*position:\s*absolute;[^}]*width:\s*1px;[^}]*height:\s*1px;[^}]*overflow:\s*hidden;/s);
  expect(css).toMatch(/\.provider-settings\s+\.provider-empty-list\s*\{[^}]*min-height:\s*0;[^}]*padding:\s*12px 0;/s);
  // 4-column model mapping grid matches model ID, context window, visibility switch, and remove button.
  expect(css).toMatch(/\.provider-model-labels\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+120px\s+28px\s+28px;/s);
  expect(css).toMatch(/\.provider-settings\s+\.provider-model-mapping\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+120px\s+28px\s+28px;/s);
  expect(css).toMatch(/\.provider-settings\s+\.provider-model-mapping\s*>\s*\.provider-model-remove\s*\{[^}]*grid-column:\s*4;/s);
  // Narrow container query keeps 3 columns (context, visibility, remove) with ID spanning full width.
  expect(css).toMatch(/@container\s*\(max-width:\s*480px\)\s*\{[\s\S]*?\.provider-settings\s+\.provider-model-mapping\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+28px\s+28px;/);
  // Overflow protection for long URLs, model names, display names, and buttons.
  expect(css).toMatch(/\.provider-detail-title\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s);
  expect(css).toMatch(/\.provider-settings\s+\.mc-select-menu\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/s);
  expect(css).toMatch(/\.provider-field-error\s*\{[^}]*overflow-wrap:\s*anywhere;/s);

  const emptyPayload: LLMSettingsPayload = { provider: "custom", active_model: "", provider_history: [] };
  render(<ProviderTab selectedProvider="custom" settingsPayload={emptyPayload} settingsPayloadRef={{ current: emptyPayload }} onProviderChange={vi.fn()} />);

  // Search locator (h3 textContent) and accessible heading remain intact.
  const heading = screen.getByRole("heading", { level: 3, name: "模型提供商" });
  expect(heading.textContent?.trim()).toBe("模型提供商");
  expect(heading.parentElement?.classList.contains("provider-settings-heading")).toBe(true);
  expect(screen.getByText("尚未配置提供商")).toBeTruthy();
  expect(screen.getByRole("button", { name: "添加提供商" })).toBeTruthy();
});

it("shows visible validation hints as required fields are completed and handles long URLs and model names", async () => {
  const emptyPayload: LLMSettingsPayload = { provider: "custom", active_model: "", provider_history: [] };
  render(<ProviderTab selectedProvider="custom" settingsPayload={emptyPayload} settingsPayloadRef={{ current: emptyPayload }} onProviderChange={vi.fn()} />);

  fireEvent.click(screen.getByRole("button", { name: "添加提供商" }));
  const saveButton = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
  expect(saveButton.disabled).toBe(true);
  expect(screen.getByRole("status").textContent).toBe("请先填写接口地址");

  const longInvalidUrl = `not-a-url-${"x".repeat(130)}`;
  const urlInput = screen.getByRole("textbox", { name: "接口地址" });
  fireEvent.change(urlInput, { target: { value: longInvalidUrl } });
  expect(urlInput.getAttribute("aria-invalid")).toBe("true");
  expect(screen.getByRole("alert").textContent).toContain("接口地址必须是以 http:// 或 https:// 开头的有效 URL。");

  const longValidUrl = `https://gateway-${"a".repeat(110)}.example.invalid/v1`;
  fireEvent.change(urlInput, { target: { value: longValidUrl } });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("请先添加模型");
  expect(saveButton.disabled).toBe(true);

  fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
  expect(screen.getByRole("status").textContent).toBe("请完成或删除空模型行");
  expect(saveButton.disabled).toBe(true);

  const longModelId = `vendor/long-reasoning-model-${"m".repeat(110)}`;
  const modelInput = screen.getByPlaceholderText("实际请求模型 ID");
  fireEvent.change(modelInput, { target: { value: longModelId } });
  fireEvent.blur(modelInput);
  expect(screen.queryByRole("status")).toBeNull();
  expect(saveButton.disabled).toBe(false);
  expect(screen.getByRole("button", { name: `移除 ${longModelId}` }).classList.contains("provider-model-remove")).toBe(true);

  // Collapse retains long values, reopen restores them intact.
  fireEvent.click(screen.getByRole("button", { name: "返回提供商列表" }));
  expect(screen.queryByRole("textbox", { name: "接口地址" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "添加提供商" }));
  expect(screen.getByRole("textbox", { name: "接口地址" })).toHaveProperty("value", longValidUrl);
  expect((screen.getByRole("button", { name: "保存" }) as HTMLButtonElement).disabled).toBe(false);
});

it("clears stale connection test and discovery state across add, restored draft, edit, and discard", async () => {
  const payload: LLMSettingsPayload = {
    provider: "custom",
    active_model: "alpha",
    custom: {
      profile_id: "custom-a",
      display_name: "Gateway A",
      base_url: "https://gateway-a.invalid/v1",
      model: "alpha",
      available_models: ["alpha"],
      wire_api: "responses",
      auth_header: false,
    },
    provider_profiles: {
      "custom-a": {
        profile_id: "custom-a",
        provider: "custom",
        display_name: "Gateway A",
        base_url: "https://gateway-a.invalid/v1",
        model: "alpha",
        available_models: ["alpha"],
        wire_api: "responses",
        auth_header: false,
      },
      "custom-b": {
        profile_id: "custom-b",
        provider: "custom",
        display_name: "Gateway B",
        base_url: "https://gateway-b.invalid/v1",
        model: "beta",
        available_models: ["beta"],
        wire_api: "chat",
        auth_header: false,
      },
    },
    provider_history: [],
  };

  vi.mocked(fetchWithTimeout).mockImplementation(async () => new Response(JSON.stringify({
    provider: "custom",
    source: "live",
    models: ["discovered-a1"],
    selected_model: "discovered-a1",
    source_message: "ok",
  }), { status: 200 }));

  render(<ProviderTab selectedProvider="custom" settingsPayload={payload} settingsPayloadRef={{ current: payload }} onProviderChange={vi.fn()} />);

  // Author a draft in Add, then collapse it so later reopen hits the restored-draft branch.
  fireEvent.click(screen.getByRole("button", { name: "添加提供商" }));
  fireEvent.change(screen.getByRole("textbox", { name: "提供商显示名称" }), { target: { value: "Draft New" } });
  fireEvent.click(screen.getByRole("button", { name: "返回提供商列表" }));

  // Run connection test and discovery on Gateway A.
  fireEvent.click(screen.getByRole("button", { name: "编辑 Gateway A" }));
  fireEvent.click(screen.getByTestId("provider-test-connection-btn"));
  expect((await screen.findByTestId("provider-connection-test-status")).textContent).toContain("连接成功");
  fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
  expect(await screen.findByText(/已获取 1 个候选模型/)).toBeTruthy();

  // Reopening the collapsed Add draft must NOT show Gateway A's test/discovery banners or candidate select.
  fireEvent.click(screen.getByRole("button", { name: "添加提供商" }));
  expect(screen.getByRole("textbox", { name: "提供商显示名称" })).toHaveProperty("value", "Draft New");
  expect(screen.queryByTestId("provider-connection-test-status")).toBeNull();
  expect(screen.queryByText(/已获取 1 个候选模型/)).toBeNull();

  // Switch back to Gateway A, run discovery again, then switch to Gateway B -> Gateway B must NOT inherit discovered-a1 select.
  fireEvent.click(screen.getByRole("button", { name: "编辑 Gateway A" }));
  fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
  expect(await screen.findByText(/已获取 1 个候选模型/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "编辑 Gateway B" }));
  expect(screen.queryByText(/已获取 1 个候选模型/)).toBeNull();
  expect(screen.getByRole("textbox", { name: "beta 实际请求模型" })).toBeTruthy();

  // Discarding edits clears stale status banners before the next open.
  fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
  expect(await screen.findByText(/已获取 1 个候选模型/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  const confirmDialog = screen.queryByRole("dialog");
  if (confirmDialog) {
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "放弃" }));
  }
  await waitFor(() => expect(screen.getByRole("button", { name: "编辑 Gateway B" }).getAttribute("aria-expanded")).toBe("false"));
  fireEvent.click(screen.getByRole("button", { name: "编辑 Gateway B" }));
  expect(screen.queryByText(/已获取 1 个候选模型/)).toBeNull();
  expect(screen.getByRole("textbox", { name: "beta 实际请求模型" })).toBeTruthy();
});

it("keeps model mapping DOM nodes mounted when committing a model ID on blur so Tab reaches context window without losing multi-row data", async () => {
  const emptyPayload: LLMSettingsPayload = { provider: "custom", active_model: "", provider_history: [] };
  render(<ProviderTab selectedProvider="custom" settingsPayload={emptyPayload} settingsPayloadRef={{ current: emptyPayload }} onProviderChange={vi.fn()} />);

  fireEvent.click(screen.getByRole("button", { name: "添加提供商" }));
  fireEvent.click(screen.getByRole("button", { name: "添加模型" }));

  const firstIdInput = screen.getByPlaceholderText("实际请求模型 ID") as HTMLInputElement;
  const firstRow = firstIdInput.closest(".provider-model-mapping")!;
  const firstContextInput = firstRow.querySelector('input[type="number"]') as HTMLInputElement;

  // Type model ID, then simulate Tab (blur -> browser moves focus to sibling context input).
  firstIdInput.focus();
  fireEvent.change(firstIdInput, { target: { value: "local-chat-mini" } });
  fireEvent.blur(firstIdInput, { relatedTarget: firstContextInput });
  firstContextInput.focus();

  // Exact same row and inputs must remain mounted (no React key remount dropping focus to document.body).
  expect(firstIdInput.isConnected).toBe(true);
  expect(firstContextInput.isConnected).toBe(true);
  expect(document.activeElement).toBe(firstContextInput);
  expect(screen.getByRole("textbox", { name: "local-chat-mini 实际请求模型" })).toBe(firstIdInput);
  expect(screen.getByRole("spinbutton", { name: "local-chat-mini 上下文窗口" })).toBe(firstContextInput);

  // Enter context window, Shift+Tab back to model ID, verify round-trip works on same mounted node.
  fireEvent.change(firstContextInput, { target: { value: "65536" } });
  fireEvent.blur(firstContextInput, { relatedTarget: firstIdInput });
  firstIdInput.focus();
  expect(document.activeElement).toBe(firstIdInput);
  expect(firstIdInput.value).toBe("local-chat-mini");
  expect(firstContextInput.value).toBe("65536");

  // Renaming an existing row preserves its context window and keeps a second row untouched.
  fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
  const inputs = screen.getAllByPlaceholderText("实际请求模型 ID") as HTMLInputElement[];
  const secondIdInput = inputs[1];
  const secondRow = secondIdInput.closest(".provider-model-mapping")!;
  const secondContextInput = secondRow.querySelector('input[type="number"]') as HTMLInputElement;
  fireEvent.change(secondIdInput, { target: { value: "local-chat-pro" } });
  fireEvent.blur(secondIdInput, { relatedTarget: secondContextInput });
  fireEvent.change(secondContextInput, { target: { value: "131072" } });

  fireEvent.change(firstIdInput, { target: { value: "local-chat-mini-v2" } });
  fireEvent.blur(firstIdInput, { relatedTarget: firstContextInput });
  expect(firstIdInput.isConnected).toBe(true);
  expect(firstContextInput.isConnected).toBe(true);
  expect((screen.getByRole("spinbutton", { name: "local-chat-mini-v2 上下文窗口" }) as HTMLInputElement).value).toBe("65536");
  expect((screen.getByRole("spinbutton", { name: "local-chat-pro 上下文窗口" }) as HTMLInputElement).value).toBe("131072");

  // Attempting to rename row 2 to a duplicate ID reverts without remounting or clobbering row 1.
  fireEvent.change(secondIdInput, { target: { value: "local-chat-mini-v2" } });
  fireEvent.blur(secondIdInput);
  expect(secondIdInput.isConnected).toBe(true);
  expect(secondIdInput.value).toBe("local-chat-pro");
  expect((screen.getByRole("spinbutton", { name: "local-chat-pro 上下文窗口" }) as HTMLInputElement).value).toBe("131072");
});

it("removes section-heading dividers and tightens add-form spacing inside ProviderTab", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const css = readFileSync(resolve(process.cwd(), "src/overlays/ProviderTab.css"), "utf8");

  expect(css).toMatch(/\.provider-settings\s+\.provider-settings-detail\s+\.settings-section-heading\s*\{[^}]*min-height:\s*0;[^}]*padding-bottom:\s*0;[^}]*border-bottom:\s*0;/s);
  expect(css).toMatch(/\.provider-form-pair\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:/s);
  expect(css).toMatch(/@container\s*\(max-width:\s*520px\)\s*\{[\s\S]*?\.provider-form-pair,\s*\.provider-form-pair-provider,\s*\.provider-form-pair-auth\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/);

  const emptyPayload: LLMSettingsPayload = { provider: "custom", active_model: "", provider_history: [] };
  render(<ProviderTab selectedProvider="custom" settingsPayload={emptyPayload} settingsPayloadRef={{ current: emptyPayload }} onProviderChange={vi.fn()} />);

  fireEvent.click(screen.getByRole("button", { name: "添加提供商" }));
  const detail = screen.getByRole("region");
  expect(detail.querySelectorAll('.settings-section-heading[data-divider="true"]')).toHaveLength(0);
  expect(detail.querySelectorAll(".provider-form-pair").length).toBeGreaterThanOrEqual(2);
});

it("portals the add-provider button into headerActionsContainer without rendering an empty action row", async () => {
  const headerActions = document.createElement("div");
  document.body.appendChild(headerActions);
  try {
    const emptyPayload: LLMSettingsPayload = { provider: "custom", active_model: "", provider_history: [] };
    const { container } = render(
      <ProviderTab
        selectedProvider="custom"
        settingsPayload={emptyPayload}
        settingsPayloadRef={{ current: emptyPayload }}
        onProviderChange={vi.fn()}
        headerActionsContainer={headerActions}
      />,
    );

    const addButton = screen.getByRole("button", { name: "添加提供商" });
    expect(headerActions.contains(addButton)).toBe(true);
    expect(container.querySelector(".provider-settings-header")).toBeNull();
    expect(screen.getByRole("heading", { level: 3, name: "模型提供商" }).parentElement?.classList.contains("provider-settings-heading")).toBe(true);

    fireEvent.click(addButton);
    expect(addButton.getAttribute("aria-expanded")).toBe("true");
    const urlInput = screen.getByRole("textbox", { name: "接口地址" });
    urlInput.focus();
    fireEvent.keyDown(urlInput, { key: "Escape" });
    await waitFor(() => expect(addButton.getAttribute("aria-expanded")).toBe("false"));
    await waitFor(() => expect(document.activeElement).toBe(addButton));
  } finally {
    headerActions.remove();
  }
});

it("drops loaded and probed model metadata on rename while keeping only context windows manually edited in this session", async () => {
  const payloadWithMeta: LLMSettingsPayload = {
    provider: "custom",
    active_model: "loaded-model",
    provider_history: [
      {
        profile_id: "meta-gw",
        provider: "custom",
        display_name: "Meta Gateway",
        base_url: "https://meta.example.invalid/v1",
        model: "loaded-model",
        available_models: ["loaded-model", "edited-model"],
        wire_api: "chat",
        has_api_key: true,
        api_key: "sk-meta",
        model_metadata: {
          "loaded-model": {
            context_window: 128000,
            context_window_manual: true,
            discovered_context_window: 256000,
            reasoning_effort_levels: ["low", "high"],
          },
          "edited-model": {
            context_window: 64000,
            discovered_context_window: 200000,
            reasoning_effort_levels: ["low", "medium", "high"],
          },
        },
      },
    ],
  };

  render(
    <ProviderTab
      selectedProvider="custom"
      settingsPayload={payloadWithMeta}
      settingsPayloadRef={{ current: payloadWithMeta }}
      onProviderChange={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "编辑 Meta Gateway" }));

  // Loaded model (even with persisted context_window_manual: true) drops all old metadata when replaced.
  const loadedIdInput = screen.getByRole("textbox", { name: "loaded-model 实际请求模型" });
  fireEvent.change(loadedIdInput, { target: { value: "fresh-model" } });
  fireEvent.blur(loadedIdInput);
  expect((screen.getByRole("spinbutton", { name: "fresh-model 上下文窗口" }) as HTMLInputElement).value).toBe("");

  // Manually editing context window in this session carries ONLY context_window onto the renamed ID.
  const editedContextInput = screen.getByRole("spinbutton", { name: "edited-model 上下文窗口" }) as HTMLInputElement;
  fireEvent.change(editedContextInput, { target: { value: "98304" } });
  const editedIdInput = screen.getByRole("textbox", { name: "edited-model 实际请求模型" });
  fireEvent.change(editedIdInput, { target: { value: "edited-model-v2" } });
  fireEvent.blur(editedIdInput);
  expect((screen.getByRole("spinbutton", { name: "edited-model-v2 上下文窗口" }) as HTMLInputElement).value).toBe("98304");
  expect(screen.queryByText(/200000|200,000|200k/i)).toBeNull();

  // Save and inspect outgoing PUT payload to confirm probed/old capabilities were dropped on edited-model-v2.
  vi.mocked(fetchWithTimeout).mockResolvedValueOnce(Response.json(payloadWithMeta));
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(fetchWithTimeout).toHaveBeenCalledTimes(1));
  const putBody = JSON.parse(String((vi.mocked(fetchWithTimeout).mock.calls[0][1] as RequestInit).body));
  const savedMeta = putBody.model_metadata ?? putBody.custom?.model_metadata ?? {};
  expect(savedMeta["fresh-model"] ?? {}).toEqual({});
  expect(savedMeta["edited-model-v2"]).toEqual({
    context_window: 98304,
    context_window_manual: true,
  });
});

it("initializes an existing provider profile on first searchTarget mount and preserves drafts without resetting on repeat locates", async () => {
  const localProfilePayload: LLMSettingsPayload = {
    provider: "custom",
    active_model: "local-chat",
    active_custom_provider_id: "local-gw",
    provider_profiles: {
      "local-gw": {
        profile_id: "local-gw",
        provider: "custom",
        display_name: "local",
        base_url: "http://127.0.0.1:1",
        model: "local-chat",
        available_models: ["local-chat"],
        wire_api: "chat",
        has_api_key: true,
        api_key: "sk-local",
      },
      "other-gw": {
        profile_id: "other-gw",
        provider: "custom",
        display_name: "Gateway B",
        base_url: "https://other.example.invalid/v1",
        model: "other-model",
        available_models: ["other-model"],
        wire_api: "chat",
        has_api_key: true,
        api_key: "sk-other",
      },
    },
    provider_history: [
      {
        profile_id: "local-gw",
        provider: "custom",
        display_name: "local",
        base_url: "http://127.0.0.1:1",
        model: "local-chat",
        available_models: ["local-chat"],
        wire_api: "chat",
        has_api_key: true,
        api_key: "sk-local",
      },
      {
        profile_id: "other-gw",
        provider: "custom",
        display_name: "Gateway B",
        base_url: "https://other.example.invalid/v1",
        model: "other-model",
        available_models: ["other-model"],
        wire_api: "chat",
        has_api_key: true,
        api_key: "sk-other",
      },
    ],
  };
  const payloadRef: { current: LLMSettingsPayload | null } = { current: localProfilePayload };

  const { rerender, unmount } = render(
    <ProviderTab
      selectedProvider="custom"
      settingsPayload={localProfilePayload}
      settingsPayloadRef={payloadRef}
      onProviderChange={vi.fn()}
      searchTarget="接口地址"
    />,
  );

  // First searchTarget mount opens the real active profile populated (not blank placeholders).
  expect(screen.getByRole("button", { name: "编辑 local" }).getAttribute("aria-expanded")).toBe("true");
  expect((screen.getByRole("textbox", { name: "提供商显示名称" }) as HTMLInputElement).value).toBe("local");
  const urlInput = screen.getByRole("textbox", { name: "接口地址" }) as HTMLInputElement;
  expect(urlInput.value).toBe("http://127.0.0.1:1");
  expect((screen.getByRole("textbox", { name: "local-chat 实际请求模型" }) as HTMLInputElement).value).toBe("local-chat");
  expect(screen.queryByText("尚未添加模型")).toBeNull();

  // Authoring an unsaved edit survives payload refresh and repeat searchTarget locate without resetting.
  fireEvent.change(urlInput, { target: { value: "http://127.0.0.1:2222/v1" } });
  const refreshedPayload: LLMSettingsPayload = {
    ...localProfilePayload,
    provider_profiles: {
      ...localProfilePayload.provider_profiles,
      "local-gw": { ...localProfilePayload.provider_profiles!["local-gw"], base_url: "http://127.0.0.1:9999/v1" },
    },
  };
  payloadRef.current = refreshedPayload;
  rerender(
    <ProviderTab
      selectedProvider="custom"
      settingsPayload={refreshedPayload}
      settingsPayloadRef={payloadRef}
      onProviderChange={vi.fn()}
      searchTarget="显示名称"
    />,
  );
  expect((screen.getByRole("textbox", { name: "接口地址" }) as HTMLInputElement).value).toBe("http://127.0.0.1:2222/v1");

  // Saving preserves the real profile_id ("local-gw").
  vi.mocked(fetchWithTimeout).mockResolvedValueOnce(Response.json(refreshedPayload));
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(fetchWithTimeout).toHaveBeenCalledTimes(1));
  const putBody = JSON.parse(String((vi.mocked(fetchWithTimeout).mock.calls[0][1] as RequestInit).body));
  expect(putBody.profile_id).toBe("local-gw");
  await waitFor(() => expect(screen.getByRole("button", { name: "编辑 local" }).getAttribute("aria-expanded")).toBe("false"));
  await waitFor(() => expect(screen.getByRole("button", { name: "编辑 local" })).toHaveProperty("disabled", false));

  // Refresh while searchTarget remains set after save must not reopen the form.
  rerender(
    <ProviderTab
      selectedProvider="custom"
      settingsPayload={{ ...refreshedPayload }}
      settingsPayloadRef={payloadRef}
      onProviderChange={vi.fn()}
      searchTarget="显示名称"
    />,
  );
  expect(screen.getByRole("button", { name: "编辑 local" }).getAttribute("aria-expanded")).toBe("false");

  // Already editing another card with an unsaved draft keeps that card and draft intact on new searchTarget.
  fireEvent.click(screen.getByRole("button", { name: "编辑 Gateway B" }));
  fireEvent.change(screen.getByRole("textbox", { name: "接口地址" }), { target: { value: "https://draft.example.invalid/v1" } });
  rerender(
    <ProviderTab
      selectedProvider="custom"
      settingsPayload={refreshedPayload}
      settingsPayloadRef={payloadRef}
      onProviderChange={vi.fn()}
      searchTarget="接口地址"
    />,
  );
  expect(screen.getByRole("button", { name: "编辑 Gateway B" }).getAttribute("aria-expanded")).toBe("true");
  expect((screen.getByRole("textbox", { name: "接口地址" }) as HTMLInputElement).value).toBe("https://draft.example.invalid/v1");
  unmount();

  // Mounting with searchTarget while settingsPayload is still null waits for payload before initializing/pinning.
  const asyncRef: { current: LLMSettingsPayload | null } = { current: null };
  const asyncView = render(
    <ProviderTab
      selectedProvider="custom"
      settingsPayload={null}
      settingsPayloadRef={asyncRef}
      onProviderChange={vi.fn()}
      searchTarget="接口地址"
    />,
  );
  asyncRef.current = localProfilePayload;
  asyncView.rerender(
    <ProviderTab
      selectedProvider="custom"
      settingsPayload={localProfilePayload}
      settingsPayloadRef={asyncRef}
      onProviderChange={vi.fn()}
      searchTarget="接口地址"
    />,
  );
  expect(screen.getByRole("button", { name: "编辑 local" }).getAttribute("aria-expanded")).toBe("true");
  expect((screen.getByRole("textbox", { name: "接口地址" }) as HTMLInputElement).value).toBe("http://127.0.0.1:1");
  expect((screen.getByRole("textbox", { name: "local-chat 实际请求模型" }) as HTMLInputElement).value).toBe("local-chat");
});

it("invalidates connection test results on endpoint, API format, key, or proxy edits while keeping display name edits valid and rejecting cached hits", async () => {
  const payload: LLMSettingsPayload = {
    provider: "custom",
    active_model: "alpha",
    active_custom_provider_id: "gw-a",
    provider_profiles: {
      "gw-a": {
        profile_id: "gw-a",
        provider: "custom",
        display_name: "Gateway A",
        base_url: "https://a.example.invalid/v1",
        model: "alpha",
        available_models: ["alpha"],
        wire_api: "chat",
        proxy_mode: "inherit",
        has_api_key: true,
        api_key: "sk-a",
      },
    },
    provider_history: [
      {
        profile_id: "gw-a",
        provider: "custom",
        display_name: "Gateway A",
        base_url: "https://a.example.invalid/v1",
        model: "alpha",
        available_models: ["alpha"],
        wire_api: "chat",
        proxy_mode: "inherit",
        has_api_key: true,
        api_key: "sk-a",
      },
    ],
  };

  vi.mocked(fetchWithTimeout).mockImplementation(async (url) => {
    if (String(url).includes("/api/llm/models/refresh")) {
      return Response.json({
        provider: "custom",
        provider_id: "gw-a",
        models: ["alpha"],
        selected_model: "alpha",
        source: "live",
        source_message: "ok",
        cache_status: "miss",
      }, { status: 200 });
    }
    throw new Error(`unexpected fetch: ${String(url)}`);
  });

  render(
    <ProviderTab
      selectedProvider="custom"
      settingsPayload={payload}
      settingsPayloadRef={{ current: payload }}
      onProviderChange={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "编辑 Gateway A" }));

  const runProbeAndExpectOk = async () => {
    fireEvent.click(screen.getByTestId("provider-test-connection-btn"));
    const banner = await screen.findByTestId("provider-connection-test-status");
    await waitFor(() => expect(banner.textContent).toContain("连接成功"));
  };

  await runProbeAndExpectOk();

  // Unrelated display name edit keeps the verified connection result intact.
  const nameInput = screen.getByRole("textbox", { name: "提供商显示名称" }) as HTMLInputElement;
  fireEvent.change(nameInput, { target: { value: "Gateway A Renamed" } });
  expect(screen.getByTestId("provider-connection-test-status").textContent).toContain("连接成功");

  // Changing endpoint clears status immediately, and reverting back does NOT resurrect stale success.
  const urlInput = screen.getByRole("textbox", { name: "接口地址" }) as HTMLInputElement;
  fireEvent.change(urlInput, { target: { value: "https://b.example.invalid/v1" } });
  expect(screen.queryByTestId("provider-connection-test-status")).toBeNull();
  fireEvent.change(urlInput, { target: { value: "https://a.example.invalid/v1" } });
  expect(screen.queryByTestId("provider-connection-test-status")).toBeNull();
  expect(nameInput.value).toBe("Gateway A Renamed");

  // Changing API format invalidates a passing test.
  await runProbeAndExpectOk();
  fireEvent.click(screen.getByRole("button", { name: /API 格式/ }));
  fireEvent.click(await screen.findByRole("option", { name: "OpenAI Responses" }));
  expect(screen.queryByTestId("provider-connection-test-status")).toBeNull();

  // Changing API key invalidates a passing test.
  await runProbeAndExpectOk();
  const keyInput = screen.getByLabelText("API 密钥") as HTMLInputElement;
  fireEvent.change(keyInput, { target: { value: "sk-fake-updated" } });
  expect(screen.queryByTestId("provider-connection-test-status")).toBeNull();

  // Changing proxy mode invalidates a passing test.
  await runProbeAndExpectOk();
  const advanced = screen.getByText("高级设置").closest("details")!;
  advanced.open = true;
  fireEvent.click(screen.getByRole("button", { name: /网络连接/ }));
  fireEvent.click(await screen.findByRole("option", { name: "直连（忽略代理）" }));
  expect(screen.queryByTestId("provider-connection-test-status")).toBeNull();
  expect(keyInput.value).toBe("sk-fake-updated");
  expect(nameInput.value).toBe("Gateway A Renamed");

  // Failure -> edit clears stale error -> cached hit is not treated as success -> live retry succeeds.
  vi.mocked(fetchWithTimeout).mockResolvedValueOnce(Response.json({
    provider: "custom",
    provider_id: "gw-a",
    models: [],
    selected_model: "alpha",
    source: "manual",
    source_message: "unauthorized",
    failure_kind: "authentication_failed",
    status_code: 401,
  }, { status: 200 }));
  fireEvent.click(screen.getByTestId("provider-test-connection-btn"));
  await waitFor(() => expect(screen.getByTestId("provider-connection-test-status").getAttribute("role")).toBe("alert"));

  fireEvent.change(keyInput, { target: { value: "sk-fake-fixed" } });
  expect(screen.queryByTestId("provider-connection-test-status")).toBeNull();

  vi.mocked(fetchWithTimeout).mockResolvedValueOnce(Response.json({
    provider: "custom",
    provider_id: "gw-a",
    models: ["alpha"],
    selected_model: "alpha",
    source: "live",
    source_message: "cached",
    cache_status: "disk_hit",
  }, { status: 200 }));
  fireEvent.click(screen.getByTestId("provider-test-connection-btn"));
  await waitFor(() => expect(screen.getByTestId("provider-connection-test-status").textContent).toContain("缓存"));
  expect(screen.getByTestId("provider-connection-test-status").getAttribute("role")).toBe("alert");
  expect(screen.getByTestId("provider-connection-test-status").textContent).not.toContain("连接成功");

  await runProbeAndExpectOk();
});

it("ignores late connection test and discovery responses settled after unmount", async () => {
  const payload: LLMSettingsPayload = {
    provider: "custom",
    active_model: "alpha",
    provider_history: [
      {
        profile_id: "gw-late",
        provider: "custom",
        display_name: "Late Gateway",
        base_url: "https://late.example.invalid/v1",
        model: "alpha",
        available_models: ["alpha"],
        wire_api: "chat",
        has_api_key: true,
        api_key: "sk-late",
      },
    ],
  };

  let resolveTest!: (value: Response) => void;
  let resolveDiscover!: (value: Response) => void;
  vi.mocked(fetchWithTimeout)
    .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveTest = resolve; }))
    .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveDiscover = resolve; }));

  const { unmount } = render(
    <ProviderTab
      selectedProvider="custom"
      settingsPayload={payload}
      settingsPayloadRef={{ current: payload }}
      onProviderChange={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "编辑 Late Gateway" }));
  fireEvent.click(screen.getByTestId("provider-test-connection-btn"));
  await waitFor(() => expect(fetchWithTimeout).toHaveBeenCalledTimes(1));
  unmount();
  await act(async () => {
    resolveTest(Response.json({ provider: "custom", provider_id: "gw-late", models: ["alpha"], selected_model: "alpha", source: "live", source_message: "ok" }));
  });
  expect(document.body.textContent).not.toContain("连接成功");
  expect(pushToast).not.toHaveBeenCalled();

  const view2 = render(
    <ProviderTab
      selectedProvider="custom"
      settingsPayload={payload}
      settingsPayloadRef={{ current: payload }}
      onProviderChange={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "编辑 Late Gateway" }));
  fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
  await waitFor(() => expect(fetchWithTimeout).toHaveBeenCalledTimes(2));
  view2.unmount();
  await act(async () => {
    resolveDiscover(Response.json({ provider: "custom", provider_id: "gw-late", models: ["beta"], selected_model: "beta", source: "live", source_message: "ok" }));
  });
  expect(document.body.textContent).not.toContain("已获取");
  expect(pushToast).not.toHaveBeenCalled();
});

it("preserves uncommitted model IDs on Escape before blur and avoids exposing internal draft IDs on duplicate blur", async () => {
  const payload: LLMSettingsPayload = {
    provider: "custom",
    active_model: "alpha",
    active_custom_provider_id: "gw-kbd",
    provider_profiles: {
      "gw-kbd": {
        profile_id: "gw-kbd",
        provider: "custom",
        display_name: "Kbd Gateway",
        base_url: "https://kbd.example.invalid/v1",
        model: "alpha",
        available_models: ["alpha"],
        wire_api: "chat",
        has_api_key: true,
        api_key: "sk-fake-kbd",
      },
    },
    provider_history: [
      {
        profile_id: "gw-kbd",
        provider: "custom",
        display_name: "Kbd Gateway",
        base_url: "https://kbd.example.invalid/v1",
        model: "alpha",
        available_models: ["alpha"],
        wire_api: "chat",
        has_api_key: true,
        api_key: "sk-fake-kbd",
      },
    ],
  };

  render(
    <ProviderTab
      selectedProvider="custom"
      settingsPayload={payload}
      settingsPayloadRef={{ current: payload }}
      onProviderChange={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "编辑 Kbd Gateway" }));

  // Duplicate ID on a new draft row must clear back to "" instead of exposing "__draft_model_*".
  fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
  const draftInput = screen.getAllByPlaceholderText("实际请求模型 ID")[1] as HTMLInputElement;
  draftInput.focus();
  fireEvent.change(draftInput, { target: { value: "alpha" } });
  fireEvent.blur(draftInput);
  expect(draftInput.value).toBe("");
  expect(draftInput.value).not.toContain("__draft_model_");

  // Type into the draft row and press Escape WITHOUT blurring; reopening must keep the typed ID.
  draftInput.focus();
  fireEvent.change(draftInput, { target: { value: "unblurred-draft-model" } });
  fireEvent.keyDown(draftInput, { key: "Escape" });
  await waitFor(() => expect(screen.getByRole("button", { name: "编辑 Kbd Gateway" }).getAttribute("aria-expanded")).toBe("false"));

  fireEvent.click(screen.getByRole("button", { name: "编辑 Kbd Gateway" }));
  expect((screen.getByRole("textbox", { name: "unblurred-draft-model 实际请求模型" }) as HTMLInputElement).value).toBe("unblurred-draft-model");

  // Edit an existing model row and press Escape WITHOUT blurring; reopening must keep the edited ID.
  const existingInput = screen.getByRole("textbox", { name: "alpha 实际请求模型" }) as HTMLInputElement;
  existingInput.focus();
  fireEvent.change(existingInput, { target: { value: "alpha-renamed-on-esc" } });
  fireEvent.keyDown(existingInput, { key: "Escape" });
  await waitFor(() => expect(screen.getByRole("button", { name: "编辑 Kbd Gateway" }).getAttribute("aria-expanded")).toBe("false"));

  fireEvent.click(screen.getByRole("button", { name: "编辑 Kbd Gateway" }));
  expect((screen.getByRole("textbox", { name: "alpha-renamed-on-esc 实际请求模型" }) as HTMLInputElement).value).toBe("alpha-renamed-on-esc");
});

it("isolates manual metadata edit tracking per profile draft across Escape, profile switches, and model removal", async () => {
  const multiPayload: LLMSettingsPayload = {
    provider: "custom",
    active_model: "shared-m",
    active_custom_provider_id: "gw-a",
    provider_profiles: {
      "gw-a": {
        profile_id: "gw-a",
        provider: "custom",
        display_name: "Profile A",
        base_url: "https://a.example.invalid/v1",
        model: "shared-m",
        available_models: ["shared-m"],
        wire_api: "chat",
        has_api_key: true,
        api_key: "sk-fake-a",
        model_metadata: { "shared-m": { context_window: 128000 } },
      },
      "gw-b": {
        profile_id: "gw-b",
        provider: "custom",
        display_name: "Profile B",
        base_url: "https://b.example.invalid/v1",
        model: "shared-m",
        available_models: ["shared-m"],
        wire_api: "chat",
        has_api_key: true,
        api_key: "sk-fake-b",
        model_metadata: { "shared-m": { context_window: 64000, context_window_manual: true } },
      },
      "gw-c": {
        profile_id: "gw-c",
        provider: "custom",
        display_name: "Profile C",
        base_url: "https://c.example.invalid/v1",
        model: "gamma",
        available_models: ["gamma"],
        wire_api: "chat",
        has_api_key: true,
        api_key: "sk-fake-c",
      },
    },
    provider_history: [
      {
        profile_id: "gw-a",
        provider: "custom",
        display_name: "Profile A",
        base_url: "https://a.example.invalid/v1",
        model: "shared-m",
        available_models: ["shared-m"],
        wire_api: "chat",
        has_api_key: true,
        api_key: "sk-fake-a",
        model_metadata: { "shared-m": { context_window: 128000 } },
      },
      {
        profile_id: "gw-b",
        provider: "custom",
        display_name: "Profile B",
        base_url: "https://b.example.invalid/v1",
        model: "shared-m",
        available_models: ["shared-m"],
        wire_api: "chat",
        has_api_key: true,
        api_key: "sk-fake-b",
        model_metadata: { "shared-m": { context_window: 64000, context_window_manual: true } },
      },
      {
        profile_id: "gw-c",
        provider: "custom",
        display_name: "Profile C",
        base_url: "https://c.example.invalid/v1",
        model: "gamma",
        available_models: ["gamma"],
        wire_api: "chat",
        has_api_key: true,
        api_key: "sk-fake-c",
      },
    ],
  };

  render(
    <ProviderTab
      selectedProvider="custom"
      settingsPayload={multiPayload}
      settingsPayloadRef={{ current: multiPayload }}
      onProviderChange={vi.fn()}
    />,
  );

  // Give Profile B a saved draft entry so reopening it hits restoreDetailDraft.
  fireEvent.click(screen.getByRole("button", { name: "编辑 Profile B" }));
  fireEvent.change(screen.getByRole("textbox", { name: "提供商显示名称" }), { target: { value: "Profile B Draft" } });
  fireEvent.keyDown(screen.getByRole("textbox", { name: "提供商显示名称" }), { key: "Escape" });
  await waitFor(() => expect(screen.getByRole("button", { name: "编辑 Profile B" }).getAttribute("aria-expanded")).toBe("false"));

  // Manually edit "shared-m" context window in Profile A.
  fireEvent.click(screen.getByRole("button", { name: "编辑 Profile A" }));
  fireEvent.change(screen.getByRole("spinbutton", { name: "shared-m 上下文窗口" }), { target: { value: "98304" } });

  // Switch to Profile B's saved draft: Profile A's manual edit mark MUST NOT leak onto Profile B.
  fireEvent.click(screen.getByRole("button", { name: "编辑 Profile B" }));
  const bModelInput = screen.getByRole("textbox", { name: "shared-m 实际请求模型" });
  fireEvent.change(bModelInput, { target: { value: "b-renamed" } });
  fireEvent.blur(bModelInput);
  expect((screen.getByRole("spinbutton", { name: "b-renamed 上下文窗口" }) as HTMLInputElement).value).toBe("");

  // Reopen Profile A, Escape, visit fresh Profile C (applyProviderSection), then reopen Profile A.
  // Profile A's manual edit mark MUST survive so renaming "shared-m" keeps 98304.
  fireEvent.click(screen.getByRole("button", { name: "编辑 Profile A" }));
  expect((screen.getByRole("spinbutton", { name: "shared-m 上下文窗口" }) as HTMLInputElement).value).toBe("98304");
  fireEvent.keyDown(screen.getByRole("spinbutton", { name: "shared-m 上下文窗口" }), { key: "Escape" });
  await waitFor(() => expect(screen.getByRole("button", { name: "编辑 Profile A" }).getAttribute("aria-expanded")).toBe("false"));

  fireEvent.click(screen.getByRole("button", { name: "编辑 Profile C" }));
  fireEvent.click(screen.getByRole("button", { name: "编辑 Profile A" }));
  const aModelInput = screen.getByRole("textbox", { name: "shared-m 实际请求模型" });
  fireEvent.change(aModelInput, { target: { value: "a-renamed" } });
  fireEvent.blur(aModelInput);
  expect((screen.getByRole("spinbutton", { name: "a-renamed 上下文窗口" }) as HTMLInputElement).value).toBe("98304");

  // Removing "a-renamed" clears its manual flag so re-adding it on a changed endpoint does not report it as manually edited.
  fireEvent.click(screen.getByRole("button", { name: "移除 a-renamed" }));
  fireEvent.change(screen.getByRole("textbox", { name: "接口地址" }), { target: { value: "https://a-new.example.invalid/v1" } });
  fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
  const readdedInput = screen.getByPlaceholderText("实际请求模型 ID") as HTMLInputElement;
  fireEvent.change(readdedInput, { target: { value: "a-renamed" } });
  fireEvent.blur(readdedInput);
  vi.mocked(fetchWithTimeout).mockResolvedValueOnce(Response.json({
    provider: "custom",
    provider_id: "gw-a",
    models: ["a-renamed"],
    selected_model: "a-renamed",
    source: "live",
    source_message: "ok",
    model_metadata: { "a-renamed": { context_window: 200000 } },
  }, { status: 200 }));
  fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
  await waitFor(() => expect(fetchWithTimeout).toHaveBeenCalledTimes(1));
  const refreshBody = JSON.parse(String((vi.mocked(fetchWithTimeout).mock.calls[0][1] as RequestInit).body));
  expect(refreshBody.custom?.model_metadata?.["a-renamed"]).toBeUndefined();
});

it("dismisses only the previous connection-test toast on retry, connection edits, and exit", async () => {
  let toastSeq = 0;
  let lastDiscToastId = "";
  const connToastIds: string[] = [];
  vi.mocked(pushToast).mockImplementation((message) => {
    toastSeq += 1;
    const text = String(message);
    if (text.includes("连接测试失败") || text.includes("连接成功") || text.includes("仅返回了缓存")) {
      const id = `conn-toast-${connToastIds.length + 1}`;
      connToastIds.push(id);
      return id;
    }
    const id = `other-toast-${toastSeq}`;
    lastDiscToastId = id;
    return id;
  });

  try {
    const { rerender, unmount } = render(
      <ProviderTab
        selectedProvider="custom"
        settingsPayload={disclosurePayload}
        settingsPayloadRef={{ current: disclosurePayload }}
        onProviderChange={vi.fn()}
        isActive
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "编辑 Local gateway" }));

    // Probe 1 returns HTTP 503 -> emits conn-toast-1.
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(new Response(JSON.stringify({ error: "Upstream unavailable" }), {
      status: 503,
      headers: { "content-type": "application/json" },
    }));
    fireEvent.click(screen.getByTestId("provider-test-connection-btn"));
    await waitFor(() => expect(connToastIds).toEqual(["conn-toast-1"]));
    expect(screen.getByTestId("provider-connection-test-status").textContent).toContain("Upstream unavailable");

    // Emit an unrelated toast via model discovery; it must never be dismissed by connection-test actions.
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(Response.json({
      provider: "custom",
      models: ["local-model"],
      selected_model: "local-model",
      source: "live",
      source_message: "ok",
    }, { status: 200 }));
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    await waitFor(() => expect(lastDiscToastId).not.toBe(""));
    expect(dismissToast).not.toHaveBeenCalled();

    // Unrelated display-name edit keeps the connection-test toast intact.
    fireEvent.change(screen.getByRole("textbox", { name: "提供商显示名称" }), { target: { value: "Renamed gateway" } });
    expect(dismissToast).not.toHaveBeenCalled();

    // Retrying immediately dismisses conn-toast-1 BEFORE Probe 2 resolves.
    let resolveProbe2!: (value: Response) => void;
    vi.mocked(fetchWithTimeout).mockImplementationOnce(
      () => new Promise<Response>((resolve) => { resolveProbe2 = resolve; }),
    );
    fireEvent.click(screen.getByTestId("provider-test-connection-btn"));
    await waitFor(() => expect(vi.mocked(dismissToast).mock.calls).toEqual([["conn-toast-1"]]));
    expect(connToastIds).toEqual(["conn-toast-1"]);

    await act(async () => {
      resolveProbe2(Response.json({
        provider: "custom",
        models: ["local-model", "local-model-2"],
        selected_model: "local-model",
        source: "live",
        source_message: "ok",
      }, { status: 200 }));
    });
    await waitFor(() => expect(connToastIds).toEqual(["conn-toast-1", "conn-toast-2"]));

    // Editing base URL dismisses conn-toast-2 immediately.
    fireEvent.change(screen.getByRole("textbox", { name: "接口地址" }), { target: { value: "http://127.0.0.1:2/v1" } });
    await waitFor(() => expect(vi.mocked(dismissToast).mock.calls).toEqual([["conn-toast-1"], ["conn-toast-2"]]));

    // Probe 3 succeeds -> Escape leaves detail view and dismisses conn-toast-3.
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(Response.json({
      provider: "custom",
      models: ["local-model"],
      selected_model: "local-model",
      source: "live",
      source_message: "ok",
    }, { status: 200 }));
    fireEvent.click(screen.getByTestId("provider-test-connection-btn"));
    await waitFor(() => expect(connToastIds).toEqual(["conn-toast-1", "conn-toast-2", "conn-toast-3"]));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "提供商显示名称" }), { key: "Escape" });
    await waitFor(() => expect(vi.mocked(dismissToast).mock.calls).toEqual([
      ["conn-toast-1"],
      ["conn-toast-2"],
      ["conn-toast-3"],
    ]));

    // Reopen, Probe 4 succeeds -> switching tab inactive (isActive=false) dismisses conn-toast-4.
    fireEvent.click(screen.getByRole("button", { name: "编辑 Local gateway" }));
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(Response.json({
      provider: "custom",
      models: ["local-model"],
      selected_model: "local-model",
      source: "live",
      source_message: "ok",
    }, { status: 200 }));
    fireEvent.click(screen.getByTestId("provider-test-connection-btn"));
    await waitFor(() => expect(connToastIds).toEqual(["conn-toast-1", "conn-toast-2", "conn-toast-3", "conn-toast-4"]));
    rerender(
      <ProviderTab
        selectedProvider="custom"
        settingsPayload={disclosurePayload}
        settingsPayloadRef={{ current: disclosurePayload }}
        onProviderChange={vi.fn()}
        isActive={false}
      />,
    );
    await waitFor(() => expect(vi.mocked(dismissToast).mock.calls).toEqual([
      ["conn-toast-1"],
      ["conn-toast-2"],
      ["conn-toast-3"],
      ["conn-toast-4"],
    ]));

    // Reactivate, Probe 5 succeeds -> unmount dismisses conn-toast-5.
    rerender(
      <ProviderTab
        selectedProvider="custom"
        settingsPayload={disclosurePayload}
        settingsPayloadRef={{ current: disclosurePayload }}
        onProviderChange={vi.fn()}
        isActive
      />,
    );
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(Response.json({
      provider: "custom",
      models: ["local-model"],
      selected_model: "local-model",
      source: "live",
      source_message: "ok",
    }, { status: 200 }));
    fireEvent.click(screen.getByTestId("provider-test-connection-btn"));
    await waitFor(() => expect(connToastIds).toEqual([
      "conn-toast-1",
      "conn-toast-2",
      "conn-toast-3",
      "conn-toast-4",
      "conn-toast-5",
    ]));
    unmount();
    expect(vi.mocked(dismissToast).mock.calls).toEqual([
      ["conn-toast-1"],
      ["conn-toast-2"],
      ["conn-toast-3"],
      ["conn-toast-4"],
      ["conn-toast-5"],
    ]);
    expect(dismissToast).not.toHaveBeenCalledWith(lastDiscToastId);
  } finally {
    vi.mocked(pushToast).mockReset();
  }
});

it("blocks late connection-test notifications and clears dangling testing across isActive exits and re-entry", async () => {
  const pushCalls: Array<{ id: string; message: string }> = [];
  let seq = 0;
  let lastDiscToastId = "";
  vi.mocked(pushToast).mockImplementation((message) => {
    seq += 1;
    const text = String(message);
    const id = `t-${seq}`;
    pushCalls.push({ id, message: text });
    if (!text.includes("连接测试失败") && !text.includes("连接成功") && !text.includes("仅返回了缓存")) {
      lastDiscToastId = id;
    }
    return id;
  });

  const renderTab = (isActive: boolean) => (
    <ProviderTab
      selectedProvider="custom"
      settingsPayload={disclosurePayload}
      settingsPayloadRef={{ current: disclosurePayload }}
      onProviderChange={vi.fn()}
      isActive={isActive}
    />
  );

  try {
    const { rerender } = render(renderTab(true));
    fireEvent.click(screen.getByRole("button", { name: "编辑 Local gateway" }));
    fireEvent.change(screen.getByRole("textbox", { name: "提供商显示名称" }), { target: { value: "Draft kept" } });

    // Case 1: in-flight 200 settles while inactive (isActive=false, component kept mounted).
    let resolveProbe1!: (value: Response) => void;
    vi.mocked(fetchWithTimeout).mockImplementationOnce(
      () => new Promise<Response>((resolve) => { resolveProbe1 = resolve; }),
    );
    fireEvent.click(screen.getByTestId("provider-test-connection-btn"));
    expect(screen.getByTestId("provider-connection-test-status").textContent).toContain("正在测试");
    rerender(renderTab(false));
    await act(async () => {
      resolveProbe1(Response.json({
        provider: "custom",
        models: ["local-model"],
        selected_model: "local-model",
        source: "live",
        source_message: "ok",
      }, { status: 200 }));
    });
    expect(pushCalls).toEqual([]);
    expect(screen.queryByTestId("provider-connection-test-status")).toBeNull();

    // Case 2: re-enter -> start Probe 2 -> leave -> re-enter before Probe 2 settles (503) -> start Probe 3.
    rerender(renderTab(true));
    expect((screen.getByRole("textbox", { name: "提供商显示名称" }) as HTMLInputElement).value).toBe("Draft kept");
    expect((screen.getByTestId("provider-test-connection-btn") as HTMLButtonElement).disabled).toBe(false);

    let resolveProbe2!: (value: Response) => void;
    vi.mocked(fetchWithTimeout).mockImplementationOnce(
      () => new Promise<Response>((resolve) => { resolveProbe2 = resolve; }),
    );
    fireEvent.click(screen.getByTestId("provider-test-connection-btn"));
    expect(screen.getByTestId("provider-connection-test-status").textContent).toContain("正在测试");

    rerender(renderTab(false));
    rerender(renderTab(true));
    expect(screen.queryByTestId("provider-connection-test-status")).toBeNull();
    expect((screen.getByTestId("provider-test-connection-btn") as HTMLButtonElement).disabled).toBe(false);

    let resolveProbe3!: (value: Response) => void;
    vi.mocked(fetchWithTimeout).mockImplementationOnce(
      () => new Promise<Response>((resolve) => { resolveProbe3 = resolve; }),
    );
    fireEvent.click(screen.getByTestId("provider-test-connection-btn"));
    expect(screen.getByTestId("provider-connection-test-status").textContent).toContain("正在测试");

    // Late 503 from Probe 2 must not emit a toast or clear Probe 3's active testing lock/status.
    await act(async () => {
      resolveProbe2(new Response(JSON.stringify({ error: "Late 503" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      }));
    });
    expect(pushCalls).toEqual([]);
    expect(screen.getByTestId("provider-connection-test-status").textContent).toContain("正在测试");
    expect((screen.getByTestId("provider-test-connection-btn") as HTMLButtonElement).disabled).toBe(true);

    // Probe 3 resolves 200 live while active -> emits status and toast normally.
    await act(async () => {
      resolveProbe3(Response.json({
        provider: "custom",
        models: ["local-model", "local-model-2"],
        selected_model: "local-model",
        source: "live",
        source_message: "ok",
      }, { status: 200 }));
    });
    await waitFor(() => expect(pushCalls).toHaveLength(1));
    expect(pushCalls[0].message).toContain("连接成功");
    expect(pushCalls[0].message).toContain("模型列表接口可访问");
    expect(pushCalls[0].message).not.toContain("可用模型");
    expect(screen.getByTestId("provider-connection-test-status").textContent).toContain("连接成功");
    expect(screen.getByTestId("provider-connection-test-status").textContent).toContain("模型列表接口可访问");
    expect(screen.getByTestId("provider-connection-test-status").textContent).not.toContain("可用模型");
    const probe3ToastId = pushCalls[0].id;

    // Case 3: completed result, unrelated toast, and draft survive exit + re-entry.
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(Response.json({
      provider: "custom",
      models: ["local-model"],
      selected_model: "local-model",
      source: "live",
      source_message: "ok",
    }, { status: 200 }));
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
    await waitFor(() => expect(lastDiscToastId).not.toBe(""));

    rerender(renderTab(false));
    await waitFor(() => expect(vi.mocked(dismissToast).mock.calls).toEqual([[probe3ToastId]]));
    expect(dismissToast).not.toHaveBeenCalledWith(lastDiscToastId);

    rerender(renderTab(true));
    expect(screen.getByTestId("provider-connection-test-status").textContent).toContain("连接成功");
    expect((screen.getByRole("textbox", { name: "提供商显示名称" }) as HTMLInputElement).value).toBe("Draft kept");
  } finally {
    vi.mocked(pushToast).mockReset();
  }
});

it("uses row Actions menu with isolated saved-config testing, keyboard Escape layering, and stale-response guards", async () => {
  const pushCalls: Array<{ id: string; message: string }> = [];
  let toastSeq = 0;
  vi.mocked(pushToast).mockImplementation((message) => {
    toastSeq += 1;
    const id = `row-t-${toastSeq}`;
    pushCalls.push({ id, message: String(message) });
    return id;
  });

  const multiPayload: LLMSettingsPayload = {
    provider: "custom",
    active_provider_id: "gw-a",
    active_model: "shared-m",
    custom: {
      profile_id: "gw-a",
      provider: "custom",
      display_name: "Alpha GW",
      base_url: "https://alpha.saved.invalid/v1",
      model: "shared-m",
      available_models: ["shared-m"],
      wire_api: "chat",
      has_api_key: true,
      api_key: "",
    },
    provider_history: [
      {
        profile_id: "gw-a",
        provider: "custom",
        display_name: "Alpha GW",
        base_url: "https://alpha.saved.invalid/v1",
        model: "shared-m",
        available_models: ["shared-m"],
        wire_api: "chat",
        has_api_key: true,
      },
      {
        profile_id: "oa-b",
        provider: "openai",
        display_name: "OpenAI Backup",
        base_url: "https://oa.saved.invalid/v1",
        model: "gpt-4.1",
        available_models: ["gpt-4.1", "shared-m"],
        wire_api: "responses",
        has_api_key: true,
      },
    ],
  };

  function Harness({ isActive = true, payloadOverride }: { isActive?: boolean; payloadOverride?: LLMSettingsPayload }) {
    const [state, setState] = useState(multiPayload);
    const ref = useRef<LLMSettingsPayload | null>(multiPayload);
    const activePayload = payloadOverride ?? state;
    return (
      <ProviderTab
        selectedProvider="custom"
        settingsPayload={activePayload}
        settingsPayloadRef={ref}
        onProviderChange={vi.fn()}
        onSettingsPayloadChange={(next) => { ref.current = next; setState(next); }}
        isActive={isActive}
      />
    );
  }

  try {
    const { rerender } = render(<Harness isActive />);

    // Never auto-probes on mount; only active row displays status pill.
    expect(fetchWithTimeout).not.toHaveBeenCalled();
    const alphaRow = screen.getByRole("button", { name: "Alpha GW 的操作" }).closest(".provider-card") as HTMLElement;
    const oaRow = screen.getByRole("button", { name: "OpenAI Backup 的操作" }).closest(".provider-card") as HTMLElement;
    expect(within(alphaRow).getByRole("status").textContent).toBe("未测试");
    expect(within(oaRow).queryByRole("status")).toBeNull();

    // Open active custom row menu with keyboard -> verify exact order and labels.
    const alphaMenuBtn = screen.getByRole("button", { name: "Alpha GW 的操作" });
    fireEvent.keyDown(alphaMenuBtn, { key: "ArrowDown" });
    const alphaMenu = await screen.findByRole("menu", { name: "Alpha GW 的操作" });
    const alphaItems = within(alphaMenu).getAllByRole("menuitem");
    expect(alphaItems.map((el) => el.textContent?.trim())).toEqual(["测试连接", "编辑网关", "删除网关"]);
    expect(document.activeElement).toBe(alphaItems[0]);

    // Escape closes only the menu and restores focus to the trigger.
    fireEvent.keyDown(alphaMenu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(alphaMenuBtn);

    // Open inactive OpenAI row menu -> verify exact order and provider wording.
    const oaMenuBtn = screen.getByRole("button", { name: "OpenAI Backup 的操作" });
    fireEvent.click(oaMenuBtn);
    const oaItems = within(await screen.findByRole("menu", { name: "OpenAI Backup 的操作" })).getAllByRole("menuitem");
    expect(oaItems.map((el) => el.textContent?.trim())).toEqual(["切换提供商", "编辑提供商", "删除提供商"]);
    fireEvent.keyDown(document, { key: "Escape" });

    // Edit OpenAI Backup with an unsaved draft AND hide "shared-m"; then Escape on Alpha menu must NOT collapse OpenAI detail.
    fireEvent.click(screen.getByRole("button", { name: "编辑 OpenAI Backup" }));
    fireEvent.change(screen.getByRole("textbox", { name: "接口地址" }), { target: { value: "https://draft-oa.invalid/v1" } });
    fireEvent.click(screen.getByRole("switch", { name: "隐藏模型 shared-m" }));
    fireEvent.keyDown(alphaMenuBtn, { key: "ArrowDown" });
    await screen.findByRole("menu", { name: "Alpha GW 的操作" });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(alphaMenuBtn);
    expect(screen.getByRole("button", { name: "编辑 OpenAI Backup" }).getAttribute("aria-expanded")).toBe("true");
    expect((screen.getByRole("textbox", { name: "接口地址" }) as HTMLInputElement).value).toBe("https://draft-oa.invalid/v1");

    // Manual row test on active Alpha GW (even while untested) uses Alpha's saved config only, never OpenAI draft.
    window.localStorage.setItem("minicode.hiddenModels.gw-a", JSON.stringify({ ids: [] }));
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(Response.json({
      provider: "custom",
      models: ["shared-m"],
      selected_model: "shared-m",
      source: "live",
      cache_status: "disk_hit",
    }, { status: 200 }));
    fireEvent.click(alphaMenuBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: "测试连接" }));
    await waitFor(() => expect(fetchWithTimeout).toHaveBeenCalledTimes(1));
    const reqBody = JSON.parse(String((vi.mocked(fetchWithTimeout).mock.calls[0][1] as RequestInit).body));
    expect(reqBody.profile_id).toBe("gw-a");
    expect(reqBody.profile_mode).toBe("edit");
    expect(reqBody.provider).toBe("custom");
    expect(reqBody.custom.base_url).toBe("https://alpha.saved.invalid/v1");
    expect(reqBody.custom.available_models).toEqual(["shared-m"]);
    expect((screen.getByRole("textbox", { name: "接口地址" }) as HTMLInputElement).value).toBe("https://draft-oa.invalid/v1");

    // Cached hit must NOT be reported as connected; retry button is shown under active row.
    await waitFor(() => expect(within(alphaRow).getByRole("status").textContent).toBe("未成功"));
    const failureAlert = screen.getByRole("alert");
    expect(failureAlert.textContent).toContain("缓存");

    // Retry succeeds with live 200 -> status pill shows 已连接 with accurate reachability copy (never claiming model count/inference).
    const successPushesBefore = pushCalls.length;
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(Response.json({
      provider: "custom",
      models: ["shared-m"],
      selected_model: "shared-m",
      source: "live",
      cache_status: "fetched",
    }, { status: 200 }));
    fireEvent.click(within(failureAlert).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(within(alphaRow).getByRole("status").textContent).toBe("已连接"));
    expect(within(alphaRow).getByRole("status").getAttribute("title")).toContain("模型列表接口可访问");
    expect(within(alphaRow).getByRole("status").getAttribute("title")).toContain("未执行推理回合");
    expect(within(alphaRow).getByRole("status").getAttribute("title")).not.toContain("可用模型");
    expect(pushCalls[successPushesBefore].message).toContain("模型列表接口可访问");
    expect(pushCalls[successPushesBefore].message).not.toContain("可用模型");

    // Leaving the page resets completed row status so rotated keys/headers under the same name/URL never show stale 已连接.
    rerender(<Harness isActive={false} />);
    rerender(<Harness isActive />);
    expect(within(alphaRow).getByRole("status").textContent).toBe("未测试");

    // Re-test succeeds, then a raw HTTP 503 with secret/URL text must never leak into row status title, alert, or toast.
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(Response.json({
      provider: "custom",
      models: ["shared-m"],
      selected_model: "shared-m",
      source: "live",
      cache_status: "fetched",
    }, { status: 200 }));
    fireEvent.click(alphaMenuBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: "测试连接" }));
    await waitFor(() => expect(within(alphaRow).getByRole("status").textContent).toBe("已连接"));

    const errorPushesBefore = pushCalls.length;
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(new Response(JSON.stringify({
      error: "Upstream secret sk-leak-9999 at https://internal.invalid/v1",
    }), {
      status: 503,
      headers: { "content-type": "application/json" },
    }));
    fireEvent.click(alphaMenuBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: "测试连接" }));
    await waitFor(() => expect(within(alphaRow).getByRole("status").textContent).toBe("未成功"));
    const sanitizedAlert = screen.getByRole("alert");
    const statusTitle = within(alphaRow).getByRole("status").getAttribute("title") || "";
    const rowErrorToast = pushCalls[errorPushesBefore].message;
    for (const surface of [statusTitle, sanitizedAlert.textContent || "", rowErrorToast]) {
      expect(surface).toContain("Provider 暂时不可用");
      expect(surface).toContain("HTTP 503");
      expect(surface).not.toContain("sk-leak-9999");
      expect(surface).not.toContain("internal.invalid");
      expect(surface).not.toContain("Upstream secret");
    }

    // Same-name/same-URL settingsPayload reference replacement (e.g., rotated key/header) resets 已连接 to 未测试.
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(Response.json({
      provider: "custom",
      models: ["shared-m"],
      selected_model: "shared-m",
      source: "live",
      cache_status: "fetched",
    }, { status: 200 }));
    fireEvent.click(within(sanitizedAlert).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(within(alphaRow).getByRole("status").textContent).toBe("已连接"));
    rerender(<Harness isActive payloadOverride={{
      ...multiPayload,
      custom: { ...multiPayload.custom!, headers: { "x-rotated": "1" } },
    }} />);
    expect(within(alphaRow).getByRole("status").textContent).toBe("未测试");

    // In-flight row test followed by isActive=false clears dangling Checking… and blocks late toast/state.
    let resolveLate!: (value: Response) => void;
    vi.mocked(fetchWithTimeout).mockImplementationOnce(
      () => new Promise<Response>((resolve) => { resolveLate = resolve; }),
    );
    const pushesBeforeLate = pushCalls.length;
    fireEvent.click(alphaMenuBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: "测试连接" }));
    expect(within(alphaRow).getByRole("status").textContent).toBe("正在检查…");
    rerender(<Harness isActive={false} />);
    await act(async () => {
      resolveLate(new Response(JSON.stringify({ error: "Late row failure" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      }));
    });
    expect(pushCalls).toHaveLength(pushesBeforeLate);
    rerender(<Harness isActive />);
    expect(within(alphaRow).getByRole("status").textContent).toBe("未测试");
    expect((alphaMenuBtn as HTMLButtonElement).disabled).toBe(false);
    // OpenAI draft survived the entire row test flow.
    expect((screen.getByRole("textbox", { name: "接口地址" }) as HTMLInputElement).value).toBe("https://draft-oa.invalid/v1");

    // Editing via row menu opens detail and closing returns focus to the … button.
    fireEvent.click(alphaMenuBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: "编辑网关" }));
    expect(screen.getByRole("button", { name: "编辑 Alpha GW" }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "返回提供商列表" }));
    await waitFor(() => expect(document.activeElement).toBe(alphaMenuBtn));
  } finally {
    window.localStorage.removeItem("minicode.hiddenModels.gw-a");
    window.localStorage.removeItem("minicode.hiddenModels.oa-b");
    vi.mocked(pushToast).mockReset();
  }
});

it("activates persisted profiles without section payloads and isolates hiddenModelIds on legacy fallback", async () => {
  const puts: Array<Record<string, unknown>> = [];
  const baseProfiles: Record<string, NonNullable<LLMSettingsPayload["custom"]>> = {
    a: {
      profile_id: "a",
      provider: "custom",
      display_name: "本地网关 A",
      base_url: "http://127.0.0.1:4101/v1",
      model: "a-chat",
      available_models: ["a-chat", "same-mini"],
      model_metadata: { "same-mini": { context_window: 64000 } },
      model_labels: { "a-chat": "a-chat", "same-mini": "A Mini" },
      wire_api: "chat",
      has_api_key: true,
      api_key: "",
    },
    b: {
      profile_id: "b",
      provider: "custom",
      display_name: "本地网关 B",
      base_url: "http://127.0.0.1:4102/v1",
      model: "b-chat",
      available_models: ["b-chat", "same-mini"],
      model_metadata: { "same-mini": { context_window: 128000 } },
      model_labels: { "b-chat": "b-chat", "same-mini": "B Mini" },
      wire_api: "chat",
      has_api_key: true,
      api_key: "",
    },
    "br-1": {
      profile_id: "br-1",
      provider: "custom",
      display_name: "Bedrock East",
      base_url: "https://bedrock-runtime.us-east-1.amazonaws.com",
      aws: { region: "us-east-1" },
      model: "claude-br",
      available_models: ["claude-br", "same-mini"],
      model_metadata: { "same-mini": { context_window: 200000 } },
      model_labels: { "claude-br": "claude-br", "same-mini": "BR Mini" },
      wire_api: "anthropic",
      has_api_key: true,
      api_key: "",
    },
  };
  const legacyEntry = {
    provider: "custom",
    provider_id: "custom",
    display_name: "Legacy No Profile",
    base_url: "http://127.0.0.1:4103/v1",
    model: "legacy-chat",
    available_models: ["legacy-chat", "same-mini"],
    wire_api: "chat" as const,
    has_api_key: true,
  };
  const initialPayload: LLMSettingsPayload = {
    provider: "custom",
    active_provider_id: "a",
    active_custom_provider_id: "a",
    active_model: "a-chat",
    custom: baseProfiles.a,
    provider_profiles: baseProfiles,
    provider_history: [
      { ...baseProfiles.a, provider_id: "custom" },
      { ...baseProfiles.b, provider_id: "custom" },
      { ...baseProfiles["br-1"], provider_id: "custom" },
      legacyEntry,
    ],
  };

  vi.mocked(fetchWithTimeout).mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    puts.push(body);
    const pid = String(body.profile_id || "");
    if (pid && baseProfiles[pid]) {
      const target = baseProfiles[pid];
      return Response.json({
        ...initialPayload,
        provider: "custom",
        active_provider_id: pid,
        active_custom_provider_id: pid,
        saved_profile_id: pid,
        active_model: target.model,
        custom: target,
        provider_profiles: baseProfiles,
      }, { status: 200 });
    }
    const customSection = (body.custom ?? {}) as NonNullable<LLMSettingsPayload["custom"]>;
    return Response.json({
      ...initialPayload,
      provider: "custom",
      active_provider_id: "",
      active_custom_provider_id: "",
      active_model: customSection.model || "legacy-chat",
      custom: customSection,
      provider_profiles: baseProfiles,
    }, { status: 200 });
  });

  useAppStore.setState({ conversationId: "chat-ugv", workingDirectory: "/ws-ugv", currentProvider: "a", currentModel: "a-chat" });

  function Harness() {
    const [state, setState] = useState(initialPayload);
    const ref = useRef<LLMSettingsPayload | null>(initialPayload);
    return (
      <ProviderTab
        selectedProvider="custom"
        settingsPayload={state}
        settingsPayloadRef={ref}
        onProviderChange={vi.fn()}
        onSettingsPayloadChange={(next) => { ref.current = next; setState(next); }}
      />
    );
  }

  try {
    render(<Harness />);

    // Hide "same-mini" in A, edit display name draft, collapse via Escape.
    fireEvent.click(screen.getByRole("button", { name: "编辑 本地网关 A" }));
    fireEvent.change(screen.getByRole("textbox", { name: "提供商显示名称" }), { target: { value: "本地网关 A 草稿" } });
    fireEvent.click(screen.getByRole("switch", { name: "隐藏模型 same-mini" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "提供商显示名称" }), { key: "Escape" });
    await waitFor(() => expect(screen.getByRole("button", { name: "编辑 本地网关 A" }).getAttribute("aria-expanded")).toBe("false"));

    // 1. Switch to persisted profile B -> MUST send section-less activate (preserves B's models, metadata, labels).
    fireEvent.click(screen.getByRole("button", { name: "本地网关 B 的操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "切换提供商" }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({
      confirm_sensitive_change: true,
      validation_mode: "edit",
      profile_mode: "activate",
      profile_id: "b",
      provider: "custom",
    });
    await waitFor(() => expect(ws.apply).toHaveBeenCalledWith(expect.objectContaining({
      type: "llm.config.set",
      provider: "b",
      model: "b-chat",
      conversation_id: "chat-ugv",
    }), "llm.config.set", { silent: true }));

    // Opening B preserves same-mini and its metadata; reopening A preserves A's draft and hidden state.
    fireEvent.click(screen.getByRole("button", { name: "编辑 本地网关 B" }));
    expect(screen.getByRole("switch", { name: "隐藏模型 same-mini" }).getAttribute("aria-checked")).toBe("true");
    expect((screen.getByRole("spinbutton", { name: "same-mini 上下文窗口" }) as HTMLInputElement).value).toBe("128000");
    fireEvent.keyDown(screen.getByRole("spinbutton", { name: "same-mini 上下文窗口" }), { key: "Escape" });
    await waitFor(() => expect(screen.getByRole("button", { name: "编辑 本地网关 B" }).getAttribute("aria-expanded")).toBe("false"));

    fireEvent.click(screen.getByRole("button", { name: "编辑 本地网关 A" }));
    expect((screen.getByRole("textbox", { name: "提供商显示名称" }) as HTMLInputElement).value).toBe("本地网关 A 草稿");
    expect(screen.getByRole("switch", { name: "显示模型 same-mini" }).getAttribute("aria-checked")).toBe("false");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "提供商显示名称" }), { key: "Escape" });
    await waitFor(() => expect(screen.getByRole("button", { name: "编辑 本地网关 A" }).getAttribute("aria-expanded")).toBe("false"));

    // 2. Switch to persisted Bedrock profile while A's "same-mini" is hidden -> section-less activate.
    fireEvent.click(screen.getByRole("button", { name: "Bedrock East 的操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "切换提供商" }));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]).toEqual({
      confirm_sensitive_change: true,
      validation_mode: "edit",
      profile_mode: "activate",
      profile_id: "br-1",
      provider: "custom",
    });

    // 3. Re-enter A so hiddenModelIds has "same-mini", collapse, then switch to no-profile legacy card.
    fireEvent.click(screen.getByRole("button", { name: "编辑 本地网关 A" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "提供商显示名称" }), { key: "Escape" });
    await waitFor(() => expect(screen.getByRole("button", { name: "编辑 本地网关 A" }).getAttribute("aria-expanded")).toBe("false"));
    fireEvent.click(screen.getByRole("button", { name: "Legacy No Profile 的操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "切换提供商" }));
    await waitFor(() => expect(puts).toHaveLength(3));
    expect(puts[2].profile_mode).toBe("activate");
    expect(puts[2].profile_id).toBeUndefined();
    expect((puts[2].custom as { available_models?: string[] }).available_models).toEqual(["legacy-chat", "same-mini"]);
  } finally {
    window.localStorage.removeItem("minicode.hiddenModels.a");
    window.localStorage.removeItem("minicode.hiddenModels.b");
    window.localStorage.removeItem("minicode.hiddenModels.br-1");
  }
});
