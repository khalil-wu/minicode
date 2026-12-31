// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConfigTab, type AgentConfigFields, type AgentConfigSnapshot } from "./ConfigTab";
import { useAppStore } from "../stores";
import { useSettingsHostStore } from "../hooks/useSettingsHost";
import { LanguageProvider } from "../i18n";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), open: vi.fn(), native: null as unknown }));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(),
  apiBase: () => "http://config.test", authHeaders: () => ({}), fetchWithTimeout: mocks.fetch }));
vi.mock("../desktop/runtime", async load => ({ ...await load<typeof import("../desktop/runtime")>(), openManagedSettingsTarget: mocks.open, desktop: () => mocks.native }));

const path = "C:/Profile/config.toml";
const defaults: AgentConfigFields = { approval_policy: "on-request", sandbox_mode: "workspace-write", network_access: false,
  web_search: "cached", model_verbosity: "medium", model_reasoning_summary: "auto" };
const snapshot = (effective: Partial<AgentConfigFields> = {}, values: Partial<AgentConfigFields> = {}): AgentConfigSnapshot => ({
  path, default_scope_id: "user", ...defaults, ...effective, effective: { ...defaults, ...effective }, origins: {}, requirements: {}, warnings: [],
  scopes: [{ id: "user", kind: "user", path, version: "user-v1", values, readonly: false,
    workspace_root: null, disabled_reason: null,
    source: { type: "user", file: path, profile: "review", display: `user (${path}, profile=review)` } }],
});
const projectScope = (workspace: string, values: Partial<AgentConfigFields> = {}, disabledReason: string | null = null): AgentConfigSnapshot["scopes"][number] => ({
  id: `project:${workspace}`, kind: "project", path: `${workspace}/.minicode/config.toml`, workspace_root: workspace,
  version: `project-v1:${workspace}`, disabled_reason: disabledReason, values, readonly: false,
  source: { type: "project", display: `project (${workspace}/.minicode/config.toml)` },
});
const projectSnapshot = (workspace: string, values: Partial<AgentConfigFields> = {}, effective: Partial<AgentConfigFields> = {}): AgentConfigSnapshot => {
  const config = snapshot(effective);
  config.scopes.unshift(projectScope(workspace, values));
  config.default_scope_id = config.scopes[0].id;
  return config;
};
const button = (label: string) => screen.getByRole("button", { name: new RegExp(`^${label}，当前：`) });
const choose = (label: string, option: string) => {
  fireEvent.click(button(label));
  fireEvent.click(screen.getByRole("option", { name: new RegExp(`^${option}`) }));
};
const ready = async () => { await screen.findByRole("button", { name: "配置范围，当前：用户配置" }); await waitFor(() => expect(button("推理摘要")).toHaveProperty("disabled", false)); };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.native = null;
  delete window.__MINICODE_RUNTIME__;
  useSettingsHostStore.setState({ selectedHostId: "local", hosts: [{ id: "local", displayName: "Local", kind: "local" }], error: "" });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  mocks.open.mockResolvedValue(true);
  useAppStore.setState({ workingDirectory: "C:/A", draft: "Unsent chat", attachments: [], availableModelOptions: [] });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete window.__MINICODE_RUNTIME__; });

it("uses raw User/profile values, retains legacy labels and offers only Source approval choices", async () => {
  const config = snapshot({}, { approval_policy: "untrusted", sandbox_mode: "read-only" });
  config.origins.approval_policy = { source: { type: "project", display: "project (C:/A/.codex/config.toml)" }, version: "project-v1" };
  mocks.fetch.mockImplementation(async () => Response.json(config));
  render(<ConfigTab active />); await ready();
  expect(button("批准策略").textContent).toBe("不受信任");
  expect(button("沙箱设置").textContent).toBe("只读");
  expect(screen.queryByRole("switch", { name: "允许网络访问" })).toBeNull();
  fireEvent.click(button("批准策略"));
  expect(screen.getAllByRole("option").map(option => option.querySelector(".mc-select-option-label")?.textContent)).toEqual(["按请求", "从不"]);
  expect(screen.getByRole("listbox").style.width).toBe("360px");
  fireEvent.keyDown(screen.getByRole("option", { name: /^按请求/ }), { key: "Escape" });
  fireEvent.click(button("配置范围"));
  expect(screen.getAllByRole("option").map(option => option.textContent)).toEqual(["用户配置"]);
  expect(screen.getByRole("listbox").style.width).toBe("240px");
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
});

it("shows only actual Admin layers, makes them readonly and locks only managed User fields", async () => {
  const config = snapshot({ model_verbosity: "high" }, { model_verbosity: "low" });
  const source = { type: "mdm", display: "MDM (test-domain:agent-policy)" };
  config.scopes.push({ id: "managed", kind: "managed", path: null, version: "managed-v1", readonly: true,
    workspace_root: null, disabled_reason: null,
    source, values: { web_search: "disabled", sandbox_mode: "workspace-write" } });
  config.origins.model_verbosity = { source, version: "managed-v1" };
  config.requirements.allowed_approval_policies = ["never"];
  config.requirements.allowed_sandbox_modes = [];
  mocks.fetch.mockImplementation(async () => Response.json(config));
  render(<ConfigTab active />); await ready();
  expect(button("输出详细程度")).toHaveProperty("disabled", true);
  expect(button("输出详细程度").textContent).toBe("低");
  expect(button("沙箱设置")).toHaveProperty("disabled", true);
  expect(button("网页搜索")).toHaveProperty("disabled", false);
  expect(screen.getByText("此值由管理员策略管理。")).toBeTruthy();
  choose("批准策略", "从不");
  await waitFor(() => expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true));
  choose("配置范围", "管理员配置");
  for (const name of ["批准策略", "沙箱设置", "网页搜索", "输出详细程度", "推理摘要"]) expect(button(name)).toHaveProperty("disabled", true);
  expect(button("网页搜索").textContent).toBe("已禁用");
  expect(screen.getByRole("button", { name: "打开" })).toHaveProperty("disabled", true);
  expect(mocks.open).not.toHaveBeenCalled();
});

it.each([
  { label: "unconfigured", allowed: undefined, choices: ["已禁用", "缓存", "索引", "实时"] },
  { label: "empty", allowed: [], choices: ["已禁用"] },
  { label: "cached", allowed: ["cached"], choices: ["已禁用", "缓存"] },
  { label: "indexed", allowed: ["indexed"], choices: ["已禁用", "索引"] },
  { label: "live", allowed: ["live"], choices: ["已禁用", "实时"] },
])("keeps Disabled selectable and sends its actual versioned save with $label web requirements", async ({ allowed, choices }) => {
  const config = snapshot();
  if (allowed !== undefined) config.requirements.allowed_web_search_modes = allowed;
  mocks.fetch.mockImplementation(async (_url, init) => {
    if (init?.method !== "PUT") return Response.json(config);
    const next = snapshot({ web_search: "disabled" }, { web_search: "disabled" });
    next.requirements = { ...config.requirements };
    next.scopes[0].version = "user-v2";
    return Response.json(next);
  });
  render(<ConfigTab active />); await ready();
  expect(button("网页搜索")).toHaveProperty("disabled", false);
  fireEvent.click(button("网页搜索"));
  expect(screen.getAllByRole("option").map(option => option.querySelector(".mc-select-option-label")?.textContent)).toEqual(choices);
  fireEvent.click(screen.getByRole("option", { name: /^已禁用/ }));
  await waitFor(() => expect(button("网页搜索").textContent).toBe("已禁用"));
  const writes = mocks.fetch.mock.calls.filter(([, init]) => init?.method === "PUT");
  expect(writes).toHaveLength(1);
  expect(JSON.parse(writes[0][1].body)).toEqual({ workspace_root: "C:/A", scope_id: "user", expected_version: "user-v1", web_search: "disabled" });
  expect(config.requirements.allowed_web_search_modes).toEqual(allowed);
  expect(useAppStore.getState().draft).toBe("Unsent chat");
});

it("writes Model default as null with the real scope version and waits for the actual result", async () => {
  let finish!: (response: Response) => void;
  mocks.fetch.mockImplementation(async (_url, init) => init?.method === "PUT"
    ? new Promise<Response>(resolve => { finish = resolve; }) : Response.json(snapshot()));
  render(<ConfigTab active />); await ready();
  choose("输出详细程度", "模型默认");
  expect(button("输出详细程度").textContent).toBe("中");
  expect(button("输出详细程度")).toHaveProperty("disabled", true);
  await waitFor(() => expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true));
  const request = mocks.fetch.mock.calls.find(([, init]) => init?.method === "PUT")!;
  expect(JSON.parse(request[1].body)).toEqual({ workspace_root: "C:/A", scope_id: "user", expected_version: "user-v1", model_verbosity: null });
  const next = snapshot({ model_verbosity: null });
  next.scopes[0].version = "user-v2";
  next.write = { status: "applied", path, version: "user-v2", fields: { model_verbosity: { requested_value: null, effective_value: null } } };
  await act(async () => finish(Response.json(next)));
  expect(button("输出详细程度").textContent).toBe("模型默认");
  expect(button("输出详细程度")).toHaveProperty("disabled", false);
  expect(useAppStore.getState().draft).toBe("Unsent chat");
});

it("shows a real overridden receipt while preserving the saved raw User value", async () => {
  const origin = { source: { type: "project", display: "project (C:/A/.codex/config.toml)" }, version: "project-v1" };
  mocks.fetch.mockImplementation(async (_url, init) => {
    if (init?.method !== "PUT") return Response.json(snapshot());
    const next = snapshot({ web_search: "cached" }, { web_search: "live" });
    next.origins.web_search = origin;
    next.write = { status: "overridden", path, version: "user-v2", fields: {
      web_search: { requested_value: "live", effective_value: "cached", overriding_source: origin },
    } };
    return Response.json(next);
  });
  render(<ConfigTab active />); await ready();
  choose("网页搜索", "实时");
  expect((await screen.findByRole("status")).textContent).toContain("已保存，但当前生效值由project (C:/A/.codex/config.toml)覆盖。");
  expect(button("网页搜索").textContent).toBe("实时");
  expect(button("网页搜索")).toHaveProperty("disabled", false);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps the existing form and unrelated draft on a version conflict and a failed subsequent read", async () => {
  let reads = 0;
  mocks.fetch.mockImplementation(async (_url, init) => init?.method === "PUT"
    ? new Response(JSON.stringify({ detail: "Config file changed; reload its version" }), { status: 409 })
    : ++reads <= 2 ? Response.json(snapshot()) : new Response("Read failed", { status: 503 }));
  const view = render(<ConfigTab active><textarea aria-label="Unrelated draft" defaultValue="Keep this draft" /></ConfigTab>); await ready();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Unsubmitted draft" } });
  choose("输出详细程度", "高");
  expect((await screen.findByRole("alert")).textContent).toContain("Config file changed");
  expect(button("输出详细程度").textContent).toBe("中");
  await waitFor(() => expect(button("输出详细程度")).toHaveProperty("disabled", false));
  view.rerender(<ConfigTab active={false}><textarea aria-label="Unrelated draft" defaultValue="Keep this draft" /></ConfigTab>);
  view.rerender(<ConfigTab active><textarea aria-label="Unrelated draft" defaultValue="Keep this draft" /></ConfigTab>);
  await screen.findByText("Read failed");
  expect(button("输出详细程度").textContent).toBe("中");
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Unsubmitted draft");
});

it.each([true, false])("keeps a retired workspace's save and errors with that workspace (success=%s)", async success => {
  let finish!: (response: Response) => void;
  mocks.fetch.mockImplementation(async (url, init) => init?.method === "PUT" ? new Promise<Response>(resolve => { finish = resolve; })
    : Response.json(snapshot({ network_access: new URL(url).searchParams.get("workspace_root") === "C:/B" })));
  render(<ConfigTab active />); await ready();
  fireEvent.click(screen.getByRole("switch", { name: "允许网络访问" }));
  await waitFor(() => expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true));
  act(() => useAppStore.setState({ workingDirectory: "C:/B" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "允许网络访问" }).getAttribute("aria-checked")).toBe("true"));
  expect(screen.getByRole("switch", { name: "允许网络访问" })).toHaveProperty("disabled", false);
  await act(async () => finish(success ? Response.json(snapshot({ network_access: false })) : new Response("A write failed", { status: 500 })));
  expect(screen.getByRole("switch", { name: "允许网络访问" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("serializes two captured workspace edits and refreshes the actual User version before each dispatch", async () => {
  let finish!: (response: Response) => void;
  let current = snapshot();
  const writes: Record<string, unknown>[] = [];
  mocks.fetch.mockImplementation(async (_url, init) => {
    if (init?.method !== "PUT") return Response.json(current);
    const body = JSON.parse(init.body);
    writes.push(body);
    if (writes.length === 1) return new Promise<Response>(resolve => { finish = resolve; });
    current = snapshot({ model_verbosity: "high", model_reasoning_summary: "detailed" });
    current.scopes[0].version = "user-v3";
    return Response.json(current);
  });
  render(<ConfigTab active />); await ready();
  choose("输出详细程度", "高");
  choose("推理摘要", "详细");
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(button("输出详细程度")).toHaveProperty("disabled", true);
  expect(button("推理摘要")).toHaveProperty("disabled", true);
  act(() => useAppStore.setState({ workingDirectory: "C:/B" }));
  await ready();
  current = snapshot({ model_verbosity: "high" });
  current.scopes[0].version = "user-v2";
  await act(async () => finish(Response.json(current)));
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(writes).toEqual([
    { workspace_root: "C:/A", scope_id: "user", expected_version: "user-v1", model_verbosity: "high" },
    { workspace_root: "C:/A", scope_id: "user", expected_version: "user-v2", model_reasoning_summary: "detailed" },
  ]);
  await waitFor(() => expect(button("推理摘要").textContent).toBe("详细"));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("retains a granular approval value as readonly and opens the selected registered User file", async () => {
  mocks.fetch.mockResolvedValue(Response.json(snapshot({}, { approval_policy: { granular: { rules: ["keep-real-policy"] } } })));
  render(<ConfigTab active />); await ready();
  expect(button("批准策略").textContent).toBe("自定义");
  expect(button("批准策略")).toHaveProperty("disabled", true);
  expect(screen.queryByText("keep-real-policy")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "打开" }));
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith({ kind: "config", hostId: "local", workspaceRoot: "C:/A", scopeId: "user" });
});

it("localizes the real User/Admin scope and managed origin in English without an account gate", async () => {
  const config = snapshot();
  config.scopes.push({ id: "managed", kind: "managed", path: null, version: "managed-v1", readonly: true,
    workspace_root: null, disabled_reason: null,
    source: { type: "session_flags", display: "session-flags" }, values: {} });
  mocks.fetch.mockResolvedValue(Response.json(config));
  render(<LanguageProvider locale="en-US"><ConfigTab active /></LanguageProvider>);
  fireEvent.click(await screen.findByRole("button", { name: "Configuration scope, current: User config" }));
  fireEvent.click(screen.getByRole("option", { name: "Admin config", exact: true }));
  expect(screen.getAllByText("This config source cannot be edited here.").length).toBeGreaterThan(0);
  expect(within(screen.getByRole("button", { name: "Approval policy, current: On request" })).getByText("On request")).toBeTruthy();
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
});

it("defaults to the actual current project, groups every discovered layer, and uses each layer's raw values and path", async () => {
  const workspace = "C:/Projects/App";
  useAppStore.setState({ workingDirectory: workspace });
  const config = projectSnapshot(workspace, { sandbox_mode: "read-only" }, { web_search: "live" });
  config.scopes.unshift(projectScope("C:/Projects", { web_search: "cached" }));
  mocks.fetch.mockImplementation(async () => Response.json(config));
  render(<ConfigTab active />);
  await screen.findByRole("button", { name: "配置范围，当前：App" });
  await waitFor(() => expect(button("推理摘要")).toHaveProperty("disabled", false));
  expect(button("配置范围").title).toBe(`${workspace}/.minicode/config.toml`);
  expect(button("沙箱设置").textContent).toBe("只读");
  expect(button("网页搜索").textContent).toBe("实时");
  expect(screen.queryByRole("switch", { name: "允许网络访问" })).toBeNull();
  fireEvent.click(button("配置范围"));
  const menu = screen.getByRole("listbox");
  expect(within(menu).getAllByRole("option").map(option => option.textContent)).toEqual(["Projects", "App", "用户配置"]);
  expect(within(menu).getByText("项目配置")).toBeTruthy();
  expect(within(menu).getByText("全局配置")).toBeTruthy();
  expect(within(menu).getAllByRole("separator")).toHaveLength(1);
  expect(within(menu).getByRole("option", { name: "Projects", exact: true }).title).toBe("C:/Projects/.minicode/config.toml");
  fireEvent.click(within(menu).getByRole("option", { name: "Projects", exact: true }));
  expect(button("网页搜索").textContent).toBe("缓存");
  expect(button("沙箱设置").textContent).toBe("工作区写入");
  expect(screen.getByRole("switch", { name: "允许网络访问" })).toHaveProperty("disabled", false);
});

it("retains each workspace's explicit selection across reloads and falls back when a real project scope disappears", async () => {
  let config = projectSnapshot("C:/A");
  config.scopes.unshift(projectScope("C:/", { web_search: "disabled" }));
  mocks.fetch.mockImplementation(async url => Response.json(new URL(url).searchParams.get("workspace_root") === "C:/B" ? projectSnapshot("C:/B") : config));
  const view = render(<ConfigTab active />);
  await screen.findByRole("button", { name: "配置范围，当前：A" });
  choose("配置范围", "用户配置");
  view.rerender(<ConfigTab active={false} />); view.rerender(<ConfigTab active />);
  await ready();
  act(() => useAppStore.setState({ workingDirectory: "C:/B" }));
  await screen.findByRole("button", { name: "配置范围，当前：B" });
  act(() => useAppStore.setState({ workingDirectory: "C:/A" }));
  await ready();
  choose("配置范围", "C:");
  config = projectSnapshot("C:/A");
  view.rerender(<ConfigTab active={false} />); view.rerender(<ConfigTab active />);
  await screen.findByRole("button", { name: "配置范围，当前：A" });
  fireEvent.click(button("配置范围"));
  expect(screen.getAllByRole("option").map(option => option.textContent)).toEqual(["A", "用户配置"]);
});

it("shows a disabled project's original warning once, disables editing, and still opens its registered file", async () => {
  const reason = "Project config files are disabled in this folder because it is not trusted.";
  const config = projectSnapshot("C:/A", { sandbox_mode: "workspace-write", model_verbosity: "low" }, { model_verbosity: "high" });
  config.scopes[0].disabled_reason = reason;
  mocks.fetch.mockImplementation(async () => Response.json(config));
  render(<ConfigTab active />);
  expect((await screen.findByRole("alert")).textContent).toBe(reason);
  expect(screen.getAllByText(reason)).toHaveLength(1);
  for (const label of ["批准策略", "沙箱设置", "网页搜索", "输出详细程度", "推理摘要"]) expect(button(label)).toHaveProperty("disabled", true);
  expect(screen.getByRole("switch", { name: "允许网络访问" })).toHaveProperty("disabled", true);
  expect(button("输出详细程度").textContent).toBe("低");
  const open = screen.getByRole("button", { name: "打开" });
  expect(open).toHaveProperty("disabled", false); fireEvent.click(open);
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith({ kind: "config", hostId: "local", workspaceRoot: "C:/A", scopeId: "project:C:/A" });
  expect(mocks.fetch.mock.calls.every(([, init]) => init?.method !== "PUT")).toBe(true);
  choose("配置范围", "用户配置");
  expect(screen.queryByRole("alert")).toBeNull();
  await waitFor(() => expect(button("输出详细程度")).toHaveProperty("disabled", false));
});

it("unsets the selected project's Model default and uses the inherited effective value after an applied receipt", async () => {
  let finish!: (response: Response) => void;
  const initial = projectSnapshot("C:/A", { model_verbosity: "low" }, { model_verbosity: "high" });
  mocks.fetch.mockImplementation(async (_url, init) => init?.method === "PUT" ? new Promise<Response>(resolve => { finish = resolve; }) : Response.json(initial));
  render(<ConfigTab active />);
  await screen.findByRole("button", { name: "配置范围，当前：A" });
  await waitFor(() => expect(button("输出详细程度")).toHaveProperty("disabled", false));
  choose("输出详细程度", "模型默认");
  await waitFor(() => expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true));
  const request = mocks.fetch.mock.calls.find(([, init]) => init?.method === "PUT")!;
  expect(JSON.parse(request[1].body)).toEqual({ workspace_root: "C:/A", scope_id: "project:C:/A", expected_version: "project-v1:C:/A", model_verbosity: null });
  const next = projectSnapshot("C:/A", {}, { model_verbosity: "high" });
  next.scopes[0].version = "project-v2:C:/A";
  next.write = { status: "applied", path: next.scopes[0].path!, version: next.scopes[0].version, fields: {
    model_verbosity: { requested_value: null, effective_value: "high" },
  } };
  await act(async () => finish(Response.json(next)));
  expect(button("输出详细程度").textContent).toBe("高");
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("queues parent-project edits with their original lookup workspace, actual layer id and refreshed layer versions", async () => {
  const owner = "C:/Projects/App", parent = "C:/Projects";
  useAppStore.setState({ workingDirectory: owner });
  const original = projectSnapshot(owner, { model_reasoning_summary: "auto" }, { model_verbosity: "low" });
  original.scopes.unshift(projectScope(parent, { model_verbosity: "low" }));
  let current = original, finish!: (response: Response) => void;
  const writes: Record<string, unknown>[] = [], reads: string[] = [];
  mocks.fetch.mockImplementation(async (url, init) => {
    if (init?.method !== "PUT") {
      const requested = new URL(url).searchParams.get("workspace_root")!; reads.push(requested);
      return Response.json(requested === owner ? current : projectSnapshot("C:/B"));
    }
    const body = JSON.parse(init.body); writes.push(body);
    if (writes.length === 1) return new Promise<Response>(resolve => { finish = resolve; });
    current.scopes[0] = { ...current.scopes[0], version: "parent-v3", values: { model_verbosity: "high", model_reasoning_summary: "detailed" } };
    const overridingSource = { source: current.scopes[1].source, version: current.scopes[1].version };
    current.origins.model_reasoning_summary = overridingSource;
    current.write = { status: "overridden", path: current.scopes[0].path!, version: "parent-v3", fields: {
      model_reasoning_summary: { requested_value: "detailed", effective_value: "auto", overriding_source: overridingSource },
    } };
    return Response.json(current);
  });
  render(<ConfigTab active />);
  await screen.findByRole("button", { name: "配置范围，当前：App" });
  await waitFor(() => expect(button("推理摘要")).toHaveProperty("disabled", false));
  choose("配置范围", "Projects"); choose("输出详细程度", "高"); choose("推理摘要", "详细");
  await waitFor(() => expect(writes).toHaveLength(1));
  choose("配置范围", "App");
  expect(button("输出详细程度")).toHaveProperty("disabled", false);
  act(() => useAppStore.setState({ workingDirectory: "C:/B" }));
  await screen.findByRole("button", { name: "配置范围，当前：B" });
  current = { ...original, model_verbosity: "high", effective: { ...original.effective, model_verbosity: "high" },
    scopes: original.scopes.map(item => item.id === `project:${parent}` ? { ...item, version: "parent-v2", values: { model_verbosity: "high" } } : item) };
  await act(async () => finish(Response.json(current)));
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(writes).toEqual([
    { workspace_root: owner, scope_id: `project:${parent}`, expected_version: `project-v1:${parent}`, model_verbosity: "high" },
    { workspace_root: owner, scope_id: `project:${parent}`, expected_version: "parent-v2", model_reasoning_summary: "detailed" },
  ]);
  expect(reads.filter(root => root === owner)).toHaveLength(3);
  expect(button("推理摘要").textContent).toBe("自动");
  expect(screen.queryByRole("alert")).toBeNull();
  act(() => useAppStore.setState({ workingDirectory: owner }));
  await screen.findByRole("button", { name: "配置范围，当前：App" });
  choose("配置范围", "Projects");
  await waitFor(() => expect(button("推理摘要").textContent).toBe("详细"));
  expect((await screen.findByRole("status")).textContent).toContain(`${owner}/.minicode/config.toml`);
});

it("keeps a delayed project write failure on its actual scope after selecting User", async () => {
  let finish!: (response: Response) => void;
  mocks.fetch.mockImplementation(async (_url, init) => init?.method === "PUT" ? new Promise<Response>(resolve => { finish = resolve; }) : Response.json(projectSnapshot("C:/A")));
  render(<ConfigTab active />);
  await screen.findByRole("button", { name: "配置范围，当前：A" });
  await waitFor(() => expect(button("网页搜索")).toHaveProperty("disabled", false));
  choose("网页搜索", "实时");
  await waitFor(() => expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true));
  choose("配置范围", "用户配置");
  await act(async () => finish(new Response("Project TOML changed on disk", { status: 409 })));
  expect(screen.queryByRole("alert")).toBeNull();
  choose("配置范围", "A");
  expect((await screen.findByRole("alert")).textContent).toContain("Project TOML changed on disk");
  expect(button("网页搜索").textContent).toBe("缓存");
});

it("uses Source's Chinese indexed label while saving the existing indexed wire value", async () => {
  let current = snapshot();
  mocks.fetch.mockImplementation(async (_url, init) => {
    if (init?.method === "PUT") current = snapshot({ web_search: JSON.parse(String(init.body)).web_search });
    return Response.json(current);
  });
  render(<ConfigTab active />); await ready();
  choose("网页搜索", "索引");
  await waitFor(() => expect(button("网页搜索").textContent).toBe("索引"));
  const [, request] = mocks.fetch.mock.calls.find(([, init]) => init?.method === "PUT")!;
  expect(JSON.parse(String(request.body))).toEqual({ workspace_root: "C:/A", scope_id: "user", expected_version: "user-v1", web_search: "indexed" });
  expect(screen.queryByText("Indexed")).toBeNull();
});

it("shows actual configuration diagnostics and keeps each workspace's warning collection separate", async () => {
  const warning = "Ignored unsupported project-local config keys in C:/A/.minicode/config.toml: llm";
  const configA = { ...snapshot(), warnings: [warning] };
  mocks.fetch.mockImplementation(async input => Response.json(new URL(String(input)).searchParams.get("workspace_root") === "C:/A" ? configA : snapshot()));
  render(<ConfigTab active />); await ready();
  expect(screen.getByRole("alert").textContent).toBe(warning);
  act(() => useAppStore.setState({ workingDirectory: "C:/B" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  act(() => useAppStore.setState({ workingDirectory: "C:/A" }));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(warning));
  expect(useAppStore.getState().draft).toBe("Unsent chat");
});

it("keeps workspace bundle controls absent without a runtime that can diagnose or reinstall the bundle", async () => {
  mocks.fetch.mockImplementation(async () => Response.json(snapshot()));
  render(<ConfigTab active />); await ready();
  expect(screen.queryByTestId("config-workspace-tools")).toBeNull();
  expect(screen.queryByRole("button", { name: /^(诊断|检查工具|重装工具|重新安装)$/ })).toBeNull();
  expect(screen.queryByRole("switch", { name: /依赖项|启用工作区工具/ })).toBeNull();
  expect(mocks.fetch.mock.calls.every(([url]) => new URL(String(url)).pathname === "/api/settings/agent-config")).toBe(true);
});

it("uses the shared remote settings host with null cwd across local workspace changes and opens that host's scope", async () => {
  const hosts = [{ id: "local", displayName: "Local", kind: "local" as const }, { id: "ssh-lab", displayName: "Lab", kind: "ssh" as const }];
  let current = snapshot();
  const request = vi.fn(async (_host: string, action: string, payload: Record<string, unknown>) => {
    if (action === "update-config") current = snapshot({ model_verbosity: payload.model_verbosity as string });
    return current;
  });
  mocks.native = { settings: { listHosts: vi.fn(async () => hosts), request } };
  useSettingsHostStore.setState({ selectedHostId: "ssh-lab", hosts });
  render(<ConfigTab active />); await ready();
  expect(request.mock.calls).toEqual([["ssh-lab", "read-config", { workspace_root: null }]]);
  act(() => useAppStore.setState({ workingDirectory: "C:/B" }));
  expect(request).toHaveBeenCalledOnce();
  choose("输出详细程度", "高");
  await waitFor(() => expect(button("输出详细程度").textContent).toBe("高"));
  expect(request.mock.calls.filter(([, action]) => action === "update-config")).toEqual([
    ["ssh-lab", "update-config", { workspace_root: null, scope_id: "user", expected_version: "user-v1", model_verbosity: "high" }],
  ]);
  fireEvent.click(screen.getByRole("button", { name: "打开" }));
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith({ kind: "config", hostId: "ssh-lab", workspaceRoot: null, scopeId: "user" });
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ workingDirectory: "C:/B", draft: "Unsent chat" });
});

it("keeps local settings projectless when the current window owns a remote workspace", async () => {
  const hosts = [{ id: "local", displayName: "Local", kind: "local" as const }, { id: "remote-window", displayName: "Remote", kind: "ssh" as const }];
  window.__MINICODE_RUNTIME__ = { remoteHost: { id: "remote-window", displayName: "Remote", kind: "ssh", platform: "linux", home: "/home/remote", generation: "actual-generation" } };
  useAppStore.setState({ workingDirectory: "/remote/open-workspace" });
  const request = vi.fn(async (_host: string, action: string) => snapshot(action === "update-config" ? { web_search: "live" } : {}));
  mocks.native = { settings: { listHosts: vi.fn(async () => hosts), request } };
  useSettingsHostStore.setState({ selectedHostId: "local", hosts });
  render(<ConfigTab active />); await ready();
  choose("网页搜索", "实时");
  await waitFor(() => expect(button("网页搜索").textContent).toBe("实时"));
  expect(request).toHaveBeenCalledWith("local", "read-config", { workspace_root: null });
  expect(request).toHaveBeenCalledWith("local", "update-config", { workspace_root: null, scope_id: "user", expected_version: "user-v1", web_search: "live" });
  expect(request.mock.calls.every(([host]) => host === "local")).toBe(true);
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ workingDirectory: "/remote/open-workspace", draft: "Unsent chat" });
});

it("dispatches independent host queues while keeping queued edits on their captured cwd and refreshed versions", async () => {
  const hosts = [{ id: "local", displayName: "Local", kind: "local" as const }, { id: "ssh-lab", displayName: "Lab", kind: "ssh" as const }];
  const current: Record<string, AgentConfigSnapshot> = { local: snapshot(), "ssh-lab": snapshot({ model_verbosity: "low" }) };
  let finishLocal!: (value: AgentConfigSnapshot) => void;
  const writes: { host: string; payload: Record<string, unknown> }[] = [];
  const request = vi.fn(async (host: string, action: string, payload: Record<string, unknown>) => {
    if (action === "read-config") return current[host];
    writes.push({ host, payload });
    if (host === "local" && writes.filter(write => write.host === "local").length === 1) {
      return new Promise<AgentConfigSnapshot>(resolve => { finishLocal = resolve; });
    }
    current[host] = snapshot({ ...current[host].effective, model_reasoning_summary: payload.model_reasoning_summary as string });
    current[host].scopes[0].version = `${host}-v3`;
    return current[host];
  });
  mocks.native = { settings: { listHosts: vi.fn(async () => hosts), request } };
  render(<ConfigTab active />); await ready();
  choose("输出详细程度", "高"); choose("推理摘要", "详细");
  await waitFor(() => expect(writes).toHaveLength(1));
  act(() => useSettingsHostStore.getState().selectHost("ssh-lab"));
  await ready();
  act(() => useAppStore.setState({ workingDirectory: "C:/B" }));
  choose("推理摘要", "简洁");
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1]).toEqual({ host: "ssh-lab", payload: { workspace_root: null, scope_id: "user", expected_version: "user-v1", model_reasoning_summary: "concise" } });
  await waitFor(() => expect(button("推理摘要").textContent).toBe("简洁"));
  current.local = snapshot({ model_verbosity: "high" }); current.local.scopes[0].version = "local-v2";
  await act(async () => finishLocal(current.local));
  await waitFor(() => expect(writes).toHaveLength(3));
  expect(writes.filter(write => write.host === "local")).toEqual([
    { host: "local", payload: { workspace_root: "C:/A", scope_id: "user", expected_version: "user-v1", model_verbosity: "high" } },
    { host: "local", payload: { workspace_root: "C:/A", scope_id: "user", expected_version: "local-v2", model_reasoning_summary: "detailed" } },
  ]);
  expect(button("推理摘要").textContent).toBe("简洁");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(useAppStore.getState().draft).toBe("Unsent chat");
});

it("shows the actual file name and target path for each selected configuration scope", async () => {
  const userSettings = snapshot();
  userSettings.scopes[0] = { ...userSettings.scopes[0], path: "C:\\Profile\\settings.json" };
  userSettings.scopes.push(projectScope("C:/A"), {
    id: "managed", kind: "managed", path: "/etc/minicode/admin-policy.json", version: "managed-v1", readonly: true,
    workspace_root: null, disabled_reason: null,
    source: { type: "policy", file: "/etc/minicode/admin-policy.json", display: "policy" }, values: {},
  });
  mocks.fetch.mockImplementation(async () => Response.json(userSettings));
  render(<ConfigTab active />); await ready();
  expect(screen.getByText("查看当前所选配置对应的 settings.json 文件")).toBeTruthy();
  expect(screen.getByRole("button", { name: "打开" }).getAttribute("title")).toBe("C:\\Profile\\settings.json");
  choose("配置范围", "A");
  expect(screen.getByText("查看当前所选配置对应的 config.toml 文件")).toBeTruthy();
  expect(screen.getByRole("button", { name: "打开" }).getAttribute("title")).toBe("C:/A/.minicode/config.toml");
  choose("配置范围", "管理员配置");
  expect(screen.getByText("查看当前所选配置对应的 admin-policy.json 文件")).toBeTruthy();
  expect(screen.getByRole("button", { name: "打开" }).getAttribute("title")).toBe("/etc/minicode/admin-policy.json");
});

it("keeps the saved config when a read started during the write returns after revisiting settings", async () => {
  let finishWrite!: (response: Response) => void;
  let finishRead!: (response: Response) => void;
  let reads = 0;
  mocks.fetch.mockImplementation(async (_url, init) => {
    if (init?.method === "PUT") return new Promise<Response>(resolve => { finishWrite = resolve; });
    if (++reads > 2) return new Promise<Response>(resolve => { finishRead = resolve; });
    return Response.json(snapshot());
  });
  const view = render(<ConfigTab active />); await ready();
  choose("输出详细程度", "高");
  await waitFor(() => expect(finishWrite).toBeTypeOf("function"));
  view.rerender(<ConfigTab active={false} />);
  view.rerender(<ConfigTab active />);
  await waitFor(() => expect(finishRead).toBeTypeOf("function"));
  await act(async () => finishWrite(Response.json(snapshot({ model_verbosity: "high" }))));
  await act(async () => finishRead(Response.json(snapshot())));
  expect(button("输出详细程度").textContent).toBe("高");
  expect(button("输出详细程度")).toHaveProperty("disabled", false);
  expect(useAppStore.getState().draft).toBe("Unsent chat");
});

it("renders separate Agent configuration scope/file rows above Agent defaults", async () => {
  const config = snapshot();
  config.scopes.push({ id: "managed", kind: "managed", path: null, version: "managed-v1", readonly: true,
    workspace_root: null, disabled_reason: null,
    source: { type: "mdm", display: "MDM" }, values: {} });
  mocks.fetch.mockImplementation(async () => Response.json(config));
  render(<ConfigTab active />); await ready();
  const headings = Array.from(document.querySelectorAll<HTMLElement>(".settings-group > .settings-group-title")).map(node => node.textContent);
  expect(headings.slice(0, 2)).toEqual(["智能体配置", "智能体默认设置"]);
  expect(screen.getByText("配置范围")).toBeTruthy();
  expect(screen.getByText("配置文件")).toBeTruthy();
  expect(screen.getByText("查看当前所选配置对应的 config.toml 文件")).toBeTruthy();
  const openBtn = screen.getByRole("button", { name: "打开" });
  expect(openBtn.classList.contains("settings-action-button")).toBe(true);
  expect(openBtn).toHaveProperty("disabled", false);
  choose("配置范围", "管理员配置");
  expect(screen.getByText("此管理员配置没有可单独打开的本地配置文件。")).toBeTruthy();
  expect(screen.getByRole("button", { name: "打开" })).toHaveProperty("disabled", true);
});

it("opens structured configuration diagnostics at their real location and leaves unrelated local preferences unchanged", async () => {
  const openPreferredPath = vi.fn(async () => {});
  mocks.native = { openPreferredPath };
  const preferences = { ...useAppStore.getState().workbenchPreferences };
  const config = {
    ...snapshot(),
    diagnostics: [{
      path: "C:/user/.codex/config.toml", line: 14, column: 1,
      summary: "sandbox_workspace_write must be a table",
      key: "sandbox_workspace_write", severity: "error" as const,
    }],
  };
  mocks.fetch.mockImplementation(async () => Response.json(config));
  render(<ConfigTab active />);
  await ready();

  const diagList = screen.getByTestId("config-diagnostics-list");
  expect(diagList.textContent).toContain("C:/user/.codex/config.toml");
  expect(diagList.textContent).toContain("(14, 1)");
  const guidance = screen.getByTestId("config-sandbox-table-guidance");
  expect(guidance.textContent).toContain("[sandbox_workspace_write]");
  expect(guidance.textContent).toContain("network_access = true");
  fireEvent.click(within(diagList).getByRole("button", { name: "打开文件" }));
  expect(openPreferredPath).toHaveBeenCalledWith("C:/user/.codex/config.toml", 14);
  fireEvent.click(within(guidance).getByRole("button", { name: "打开配置文件" }));
  await waitFor(() => expect(mocks.open).toHaveBeenCalledWith({ kind: "config", hostId: "local", workspaceRoot: "C:/A", scopeId: "user" }));

  expect(useAppStore.getState().workbenchPreferences).toEqual(preferences);
  expect(useAppStore.getState().draft).toBe("Unsent chat");
  expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "PUT" || init?.method === "POST")).toBe(false);
});

it("W15A-HOLD-01: matches backend 409 inline_sandbox_table error message and renders sandbox guidance", async () => {
  const cfg = snapshot({ sandbox_mode: "workspace-write", network_access: false });
  mocks.fetch.mockImplementation(async (_input, init) => {
    if (init?.method === "PUT") {
      return new Response(
        JSON.stringify({
          detail: {
            message: "This project uses an inline sandbox table. Edit config.toml directly to change network access.",
            code: "inline_sandbox_table",
            path: "C:/user/.codex/config.toml",
          },
        }),
        { status: 409, headers: { "Content-Type": "application/json", "X-MiniCode-Error-Code": "inline_sandbox_table" } },
      );
    }
    return Response.json(cfg);
  });
  render(<ConfigTab active />);
  await ready();
  expect(screen.queryByTestId("config-sandbox-table-guidance")).toBeNull();
  choose("沙箱设置", "只读");
  await waitFor(() => expect(screen.getByTestId("config-sandbox-table-guidance")).toBeTruthy());
  expect(screen.getByText(/inline sandbox table/i)).toBeTruthy();
});

it("renders webview.asar 26.1218.51550 agent default descriptions in zh-CN and en-US with MiniCode branding", async () => {
  mocks.fetch.mockImplementation(async () => Response.json(snapshot({ sandbox_mode: "workspace-write" })));
  const view = render(<LanguageProvider locale="zh-CN"><ConfigTab active /></LanguageProvider>);
  await ready();
  expect(document.getElementById("config-description-approval_policy")?.textContent).toBe("选择 MiniCode 何时请求批准");
  expect(document.getElementById("config-description-sandbox_mode")?.textContent).toBe("选择 MiniCode 运行命令时的权限范围");
  expect(document.getElementById("config-description-network_access")?.textContent).toBe("当沙盒设为工作空间写入时允许网络访问");
  expect(document.getElementById("config-description-web_search")?.textContent).toBe("选择 MiniCode 访问网络的方式");
  expect(document.getElementById("config-description-model_verbosity")?.textContent).toBe("选择 MiniCode 回复包含细节的详细程度");
  expect(document.getElementById("config-description-model_reasoning_summary")?.textContent).toBe("选择 MiniCode 总结其推理的方式");

  view.rerender(<LanguageProvider locale="en-US"><ConfigTab active /></LanguageProvider>);
  await waitFor(() => expect(document.getElementById("config-description-approval_policy")?.textContent).toBe("Choose when MiniCode asks for approval"));
  expect(document.getElementById("config-description-sandbox_mode")?.textContent).toBe("Choose how much MiniCode can do when running commands");
  expect(document.getElementById("config-description-network_access")?.textContent).toBe("Allow network access when the sandbox is set to workspace write");
  expect(document.getElementById("config-description-web_search")?.textContent).toBe("Choose how MiniCode accesses the web");
  expect(document.getElementById("config-description-model_verbosity")?.textContent).toBe("Choose how much detail MiniCode includes in responses");
  expect(document.getElementById("config-description-model_reasoning_summary")?.textContent).toBe("Choose how MiniCode summarizes its reasoning");
});

it("matches 49173 settings.agent sections by omitting non-49173 redirect cards", async () => {
  mocks.fetch.mockImplementation(async () => Response.json(snapshot({ sandbox_mode: "workspace-write" })));
  render(<LanguageProvider locale="zh-CN"><ConfigTab active /></LanguageProvider>);
  await ready();
  const headings = Array.from(document.querySelectorAll<HTMLElement>(".settings-group > .settings-group-title")).map(node => node.textContent);
  expect(headings).toEqual(["智能体配置", "智能体默认设置", "实验性质功能（测试版）"]);
  expect(screen.queryByText("自定义智能体")).toBeNull();
  expect(screen.queryByText("智能体编辑器")).toBeNull();
  expect(screen.queryByText("实验功能")).toBeNull();
  const toggle = screen.getByRole("switch", { name: "允许网络访问" });
  expect(toggle.closest(".settings-row-control")).toBeTruthy();
});

it("F95: renders Codex option descriptions, custom permission profiles, and beta experimental features", async () => {
  const config = snapshot({ web_search: "cached", model_verbosity: "medium", model_reasoning_summary: "auto" });
  config.permission_profiles = [{ id: "review", description: "Review profile", allowed: true,
    rules: { filesystem: { read: ["src"], write: ["docs"] }, network: { allowed_domains: ["example.com"] } } }];
  config.default_permission_profile = "review";
  config.experimental_features = [
    { name: "default_mode_request_user_input", stage: "beta", enabled: true, source: "settings", override: true },
    { name: "network_proxy", stage: "beta", enabled: false, source: "default" },
    { name: "shell_tool", stage: "stable", enabled: true, source: "default" },
  ];
  mocks.fetch.mockImplementation(async (_url: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      return Response.json({ flags: [
        { name: "default_mode_request_user_input", stage: "beta", enabled: false, source: "settings", override: false },
        { name: "network_proxy", stage: "beta", enabled: false, source: "default" },
      ] });
    }
    return Response.json(config);
  });
  render(<LanguageProvider locale="zh-CN"><ConfigTab active /></LanguageProvider>);
  await ready();
  expect(screen.getByText(/权限配置档: review（默认）/)).toBeTruthy();
  expect(screen.getByText(/read: src/)).toBeTruthy();
  expect(screen.getByRole("switch", { name: "请求用户输入" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByRole("switch", { name: "网络代理" }).getAttribute("aria-checked")).toBe("false");
  expect(screen.queryByRole("switch", { name: "shell_tool" })).toBeNull();
  fireEvent.click(screen.getByRole("switch", { name: "请求用户输入" }));
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ method: "PUT" })));
  await waitFor(() => expect(screen.getByRole("switch", { name: "请求用户输入" }).getAttribute("aria-checked")).toBe("false"));
  fireEvent.click(button("网页搜索"));
  expect(screen.getByText("使用内置搜索索引")).toBeTruthy();
  expect(screen.getByText("允许不受限制地访问当前网页")).toBeTruthy();
});
