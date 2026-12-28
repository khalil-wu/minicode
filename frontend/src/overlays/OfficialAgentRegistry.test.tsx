/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OfficialAgentRegistry } from "./OfficialAgentRegistry";
import { OfficialAgentsSettings } from "./OfficialAgentsSettings";
const mocks = vi.hoisted(() => ({ fetch: vi.fn(), open: vi.fn() }));
vi.mock("../protocol/api", async original => ({ ...await original<typeof import("../protocol/api")>(),
  apiBase: () => "http://registry.test", authHeaders: () => ({}), fetchWithTimeout: mocks.fetch }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => undefined }));
vi.mock("../lib/open-preferred-target", () => ({ openPreferredWebLink: mocks.open }));
const agent = { id: "acp/fixture", name: "Fixture Agent", description: "Native coding agent", version: "1.2", installation_url: "https://fixture.example/install", available: true };
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
beforeEach(() => { mocks.fetch.mockReset(); mocks.open.mockReset(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("loads the native directory only after opening and exposes unavailable reasons", async () => {
  mocks.fetch.mockImplementation(async () => response({ agents: [agent, { ...agent, id: "unavailable", name: "Unavailable Agent", available: false, unavailable_reason: "No verified build for this platform" }] }));
  const view = render(<OfficialAgentRegistry active={false} onInstalled={vi.fn()} />);
  expect(mocks.fetch).not.toHaveBeenCalled();
  view.rerender(<OfficialAgentRegistry active onInstalled={vi.fn()} />);
  await screen.findByText("No verified build for this platform");
  expect(screen.getAllByRole("button", { name: "安装", exact: true }).map(button => (button as HTMLButtonElement).disabled)).toEqual([false, true]);
  fireEvent.change(screen.getByRole("searchbox", { name: "搜索智能体目录" }), { target: { value: "search query" } });
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
  expect(mocks.fetch.mock.calls[1][0].searchParams.get("query")).toBe("search query");
  expect(mocks.fetch.mock.calls.every(([, init]) => !init.method)).toBe(true);
});

it("installs only on click and reports the server connection without authenticating or starting a turn", async () => {
  let finish!: (value: Response) => void;
  mocks.fetch.mockImplementation(async (_url, init) => init?.method === "POST"
    ? new Promise<Response>(resolve => { finish = resolve; }) : response({ agents: [agent] }));
  const installed = vi.fn(); render(<OfficialAgentRegistry active onInstalled={installed} />);
  fireEvent.click(await screen.findByRole("button", { name: "安装", exact: true }));
  expect(screen.getByRole("button", { name: "正在安装…" })).toHaveProperty("disabled", true);
  const [url, init, options] = mocks.fetch.mock.calls[1];
  expect(url.pathname).toBe("/api/official-agents/registry/acp%2Ffixture/install");
  expect(init.body).toBeUndefined(); expect(options.timeoutMs).toBe(1200000);
  await act(async () => finish(response({ connection: { id: "installed-connection" } })));
  expect(installed).toHaveBeenCalledExactlyOnceWith({ id: "installed-connection" });
  expect(screen.getByRole("status").textContent).toBe("已安装。请验证连接并按智能体要求登录。");
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
});

it("W5FE2-05: keeps in-flight install alive across accordion collapse, preserves search query, and aborts only on unmount", async () => {
  let finish!: (value: Response) => void;
  mocks.fetch.mockImplementation(async (_url, init) => init?.method === "POST"
    ? new Promise<Response>(resolve => { finish = resolve; }) : response({ agents: [agent] }));
  const installed = vi.fn(), view = render(<OfficialAgentRegistry active onInstalled={installed} />);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "authored query" } });
  fireEvent.click(await screen.findByRole("button", { name: "安装", exact: true }));
  const signal = mocks.fetch.mock.calls.find(([, init]) => init?.method === "POST")![1].signal;
  view.rerender(<OfficialAgentRegistry active={false} onInstalled={installed} />);
  expect(signal.aborted).toBe(false);
  await act(async () => finish(response({ connection: { id: "installed-while-collapsed" } })));
  expect(installed).toHaveBeenCalledExactlyOnceWith({ id: "installed-while-collapsed" });
  view.rerender(<OfficialAgentRegistry active onInstalled={installed} />);
  expect(screen.getByRole("searchbox")).toHaveProperty("value", "authored query");

  // Unmounting aborts any newly started in-flight install
  let finishSecond!: (value: Response) => void;
  mocks.fetch.mockImplementation(async (_url, init) => init?.method === "POST"
    ? new Promise<Response>(resolve => { finishSecond = resolve; }) : response({ agents: [agent] }));
  fireEvent.click(await screen.findByRole("button", { name: "安装", exact: true }));
  const secondSignal = mocks.fetch.mock.calls.filter(([, init]) => init?.method === "POST").at(-1)![1].signal;
  view.unmount();
  expect(secondSignal.aborted).toBe(true);
  await act(async () => finishSecond(response({ connection: { id: "after-unmount" } })));
  expect(installed).toHaveBeenCalledTimes(1);
});

it("keeps installation errors visible and permits an explicit retry", async () => {
  mocks.fetch.mockImplementation(async (_url, init) => init?.method === "POST"
    ? response({ detail: "Package checksum did not match" }, 422) : response({ agents: [agent] }));
  render(<OfficialAgentRegistry active onInstalled={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "安装", exact: true }));
  expect((await screen.findByRole("alert")).textContent).toBe("Package checksum did not match");
  expect(screen.getByRole("button", { name: "安装", exact: true })).toHaveProperty("disabled", false);
  expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "安装" }));
  await screen.findByRole("alert");
  expect(mocks.fetch.mock.calls.map(([, init]) => init.method ?? "GET")).toEqual(["GET", "POST", "POST"]);
});

it("removes old actions while searching and retries only the failed directory query", async () => {
  mocks.fetch.mockResolvedValueOnce(response({ agents: [agent] }))
    .mockResolvedValueOnce(response({ detail: "Directory offline" }, 503))
    .mockResolvedValueOnce(response({ agents: [] }));
  render(<OfficialAgentRegistry active onInstalled={vi.fn()} />);
  await screen.findByText(agent.name);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "another" } });
  expect(screen.getByRole("status").textContent).toBe("正在读取智能体目录…");
  expect(screen.queryByRole("button", { name: "安装" })).toBeNull();
  expect(screen.queryByText("没有找到匹配的智能体。")).toBeNull();
  expect((await screen.findByRole("alert")).textContent).toBe("Directory offline");
  expect(screen.queryByText(agent.name)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByText("没有找到匹配的智能体。");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(mocks.fetch.mock.calls.map(([url, init]) => [url.searchParams.get("query"), init.method ?? "GET"]))
    .toEqual([["", "GET"], ["another", "GET"], ["another", "GET"]]);
});

it("keeps the filter and search on return without exposing stale or superseded results", async () => {
  const builtin = { ...agent, id: "gemini", name: "Gemini", builtin_provider: "gemini" };
  let finish!: (value: Response) => void;
  mocks.fetch.mockResolvedValueOnce(response({ agents: [agent, builtin] }))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(response({ agents: [builtin] }))
    .mockResolvedValueOnce(response({ agents: [agent, builtin] }));
  const installed = vi.fn();
  const view = render(<OfficialAgentRegistry active onInstalled={installed} />);
  await screen.findByText(agent.name);
  expect(screen.queryByText(builtin.name)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "全部" }));
  expect(screen.getByText("内置已支持")).toBeTruthy();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "gemini" } });
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
  view.rerender(<OfficialAgentRegistry active={false} onInstalled={installed} />);
  expect(mocks.fetch.mock.calls[1][1].signal.aborted).toBe(true);
  view.rerender(<OfficialAgentRegistry active onInstalled={installed} />);
  expect(screen.getByRole("searchbox")).toHaveProperty("value", "gemini");
  expect(screen.queryByText(agent.name)).toBeNull();
  await screen.findByText(builtin.name);
  await act(async () => finish(response({ agents: [agent] })));
  expect(screen.queryByText(agent.name)).toBeNull();
  expect(screen.queryByRole("button", { name: "全部" })).toBeNull();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
  await screen.findByText(agent.name);
  expect(screen.getByRole("button", { name: "全部" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText(builtin.name)).toBeTruthy();
});

it("keeps one install through collapse and superseded searches without reporting success for another agent", async () => {
  const other = { ...agent, id: "other", name: "Other Agent", local_available: true };
  const connection = { id: "added", provider: "acp", name: agent.name, registry_agent_id: agent.id,
    binary_path: "fixture", enabled: true, can_run: false, runtime: { available: true }, auth: { status: "unknown" }, models: [] };
  let finishInstall!: (value: Response) => void, finishSearch!: (value: Response) => void;
  mocks.fetch.mockImplementation(async (url: URL) => {
    if (url.pathname === "/api/official-agents") return response({ providers: [], connections: [] });
    if (url.pathname.endsWith("/install")) return new Promise<Response>(resolve => { finishInstall = resolve; });
    if (url.pathname.endsWith("/refresh")) return response({ connection });
    const query = url.searchParams.get("query");
    if (query === "old") return new Promise<Response>(resolve => { finishSearch = resolve; });
    return response({ agents: [query === "other" ? other : agent] });
  });
  render(<OfficialAgentsSettings active />);
  await screen.findByText("尚未添加官方智能体账号。");
  const toggle = screen.getByRole("button", { name: "ACP 目录" });
  fireEvent.click(toggle);
  const install = await screen.findByRole("button", { name: "安装" });
  fireEvent.click(install);
  fireEvent.click(install);
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  expect(await screen.findByRole("button", { name: "正在安装…" })).toHaveProperty("disabled", true);
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "old" } });
  await waitFor(() => expect(finishSearch).toBeDefined());
  fireEvent.change(search, { target: { value: "other" } });
  await screen.findByText(other.name);
  await act(async () => finishSearch(response({ detail: "Stale query" }, 503)));
  expect(screen.queryByRole("alert")).toBeNull();
  const local = screen.getByRole("button", { name: "使用本机" });
  expect(local).toHaveProperty("disabled", true);
  fireEvent.click(local);
  await act(async () => finishInstall(response({ connection })));
  await screen.findByRole("region", { name: connection.name });
  expect(local).toHaveProperty("disabled", false);
  expect(screen.queryByText("已安装。请验证连接并按智能体要求登录。")).toBeNull();
  fireEvent.change(search, { target: { value: "" } });
  expect(await screen.findByRole("button", { name: "已添加" })).toHaveProperty("disabled", true);
  expect(mocks.fetch.mock.calls.filter(([, init]) => init.method === "POST").map(([url]) => url.pathname))
    .toEqual(["/api/official-agents/registry/acp%2Ffixture/install", "/api/official-agents/added/refresh"]);
});

it("keeps a filtered-out install failure with its agent and allows one explicit retry", async () => {
  const builtin = { ...agent, id: "gemini", name: "Gemini", builtin_provider: "gemini" };
  let finish!: (value: Response) => void;
  mocks.fetch.mockResolvedValueOnce(response({ agents: [agent, builtin] }))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(response({ connection: { id: "retry" } }));
  const installed = vi.fn();
  render(<OfficialAgentRegistry active onInstalled={installed} />);
  const all = await screen.findByRole("button", { name: "全部" });
  const install = () => within(screen.getByText(builtin.name).closest<HTMLElement>(".official-agent-registry-entry")!)
    .getByRole("button", { name: "安装" });
  fireEvent.click(all);
  fireEvent.click(install());
  fireEvent.click(screen.getByRole("button", { name: "推荐新增" }));
  await act(async () => finish(response({ detail: "Gemini failed" }, 502)));
  expect(screen.queryByText(builtin.name)).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("button", { name: "安装" })).toHaveProperty("disabled", false);
  fireEvent.click(all);
  expect(screen.getByRole("alert").textContent).toBe("Gemini failed");
  const retry = install();
  fireEvent.click(retry);
  fireEvent.click(retry);
  await waitFor(() => expect(installed).toHaveBeenCalledExactlyOnceWith({ id: "retry" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(mocks.fetch.mock.calls.map(([, init]) => init.method ?? "GET")).toEqual(["GET", "POST", "POST"]);
});

it("ignores an earlier installation guide error after the user attempts a local connection", async () => {
  let rejectGuide!: (reason: Error) => void;
  mocks.open.mockImplementation(() => new Promise((_, reject) => { rejectGuide = reject; }));
  mocks.fetch.mockResolvedValueOnce(response({ agents: [{ ...agent, local_available: true }] }))
    .mockResolvedValueOnce(response({ detail: "CLI missing" }, 409));
  render(<OfficialAgentRegistry active onInstalled={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "安装指南" }));
  fireEvent.click(screen.getByRole("button", { name: "使用本机" }));
  expect((await screen.findByRole("alert")).textContent).toBe("CLI missing");
  await act(async () => rejectGuide(new Error("Old guide failure")));
  expect(screen.getByRole("alert").textContent).toBe("CLI missing");
  expect(mocks.fetch.mock.calls[1][0].pathname).toBe("/api/official-agents/registry/acp%2Ffixture/connect-local");
});

it("does not replay a local binding error after clearing and repeating the same search", async () => {
  let finish!: (value: Response) => void;
  mocks.fetch.mockImplementation(async (_url, init) => init.method === "POST"
    ? new Promise<Response>(resolve => { finish = resolve; }) : response({ agents: [{ ...agent, local_available: true }] }));
  const installed = vi.fn();
  render(<OfficialAgentRegistry active onInstalled={installed} />);
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "fixture" } });
  fireEvent.click(await screen.findByRole("button", { name: "使用本机" }));
  fireEvent.change(search, { target: { value: "" } });
  fireEvent.change(search, { target: { value: "fixture" } });
  expect(await screen.findByRole("button", { name: "正在绑定本机 CLI…" })).toHaveProperty("disabled", true);
  await act(async () => finish(response({ detail: "Previous search" }, 409)));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("button", { name: "使用本机" })).toHaveProperty("disabled", false);
  expect(installed).not.toHaveBeenCalled();
  expect(mocks.fetch.mock.calls.map(([, init]) => init.method ?? "GET")).toEqual(["GET", "POST", "GET"]);
});

it("still shows the current installation failure after viewing its guide", async () => {
  let finish!: (value: Response) => void;
  mocks.open.mockResolvedValue(true);
  mocks.fetch.mockResolvedValueOnce(response({ agents: [agent] }))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
  render(<OfficialAgentRegistry active onInstalled={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "安装" }));
  fireEvent.click(screen.getByRole("button", { name: "安装指南" }));
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith(agent.installation_url);
  await act(async () => finish(response({ detail: "Install failed" }, 502)));
  expect(screen.getByRole("alert").textContent).toBe("Install failed");
  expect(screen.getByRole("button", { name: "安装" })).toHaveProperty("disabled", false);
});

it("allows local binding without a downloadable build and replaces actions when added", async () => {
  const local = { ...agent, id: "local", available: false, local_available: true, unavailable_reason: "No package" };
  const connection = { id: "bound", provider: "acp", name: local.name, registry_agent_id: local.id,
    binary_path: "fixture", enabled: true, can_run: false, runtime: { available: true }, auth: { status: "unknown" as const }, models: [] };
  mocks.fetch.mockImplementation(async (url: URL) => {
    if (url.pathname === "/api/official-agents") return response({ providers: [], connections: [] });
    if (url.pathname === "/api/official-agents/registry") return response({ agents: [local] });
    return response({ connection });
  });
  render(<OfficialAgentsSettings active />);
  await screen.findByText("尚未添加官方智能体账号。");
  const toggle = screen.getByRole("button", { name: "ACP 目录" });
  fireEvent.click(toggle);
  await screen.findByText("本机已装");
  expect(screen.getByRole("button", { name: "安装" })).toHaveProperty("disabled", true);
  fireEvent.click(screen.getByRole("button", { name: "使用本机" }));
  await screen.findByRole("region", { name: connection.name });
  fireEvent.click(toggle);
  expect(screen.queryByRole("searchbox")).toBeNull();
  fireEvent.click(toggle);
  await screen.findByText("本机已装");
  expect(screen.getByRole("button", { name: "已添加" })).toHaveProperty("disabled", true);
  expect(screen.queryByRole("button", { name: "使用本机" })).toBeNull();
  expect(screen.queryByRole("button", { name: "安装" })).toBeNull();
  expect(mocks.fetch.mock.calls.filter(([, init]) => init.method === "POST").map(([url]) => url.pathname))
    .toEqual(["/api/official-agents/registry/local/connect-local", "/api/official-agents/bound/refresh"]);
});

it("shows the added built-in account in All without treating it as an installed ACP package", async () => {
  const provider = { id: "copilot", name: "GitHub Copilot", supports_multi_account: false, can_install_managed: true };
  const builtin = { ...agent, id: "github-copilot-cli", builtin_provider: provider.id, name: "Copilot CLI", local_available: false };
  const other = { ...agent, id: "other", name: "A".repeat(160) };
  const connection = { id: "official", provider: provider.id, name: "Work", binary_path: "", enabled: true, can_run: false,
    runtime: { available: false }, auth: { status: "unknown" }, models: [] };
  mocks.fetch.mockImplementation(async (url: URL, init: RequestInit) => {
    if (url.pathname === "/api/official-agents/registry") return response({ agents: [builtin, other] });
    if (init.method === "POST") return response({ connection });
    return response({ providers: [provider], connections: [] });
  });
  render(<OfficialAgentsSettings active />);
  await screen.findByText("尚未添加官方智能体账号。");
  fireEvent.click(screen.getByRole("button", { name: "ACP 目录" }));
  const directory = within(screen.getByRole("region", { name: "智能体目录" }));
  await directory.findByText(other.name);
  expect(directory.queryByText(builtin.name)).toBeNull();
  fireEvent.click(directory.getByRole("button", { name: "全部" }));
  const row = within(directory.getByText(builtin.name).closest<HTMLElement>(".official-agent-registry-entry")!);
  expect(row.queryByText("已添加")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /^添加官方智能体账号，/ }));
  fireEvent.click(screen.getByRole("option", { name: provider.name }));
  await screen.findByRole("region", { name: connection.name });
  expect(row.getByText("已添加")).toBeTruthy();
  expect(row.queryByText("本机已装")).toBeNull();
  expect(row.queryByRole("button", { name: "使用本机" })).toBeNull();
  expect(row.getByRole("button", { name: "安装" })).toHaveProperty("disabled", false);
  expect(directory.getAllByText("已添加")).toHaveLength(1);
  fireEvent.click(directory.getByRole("button", { name: "推荐新增" }));
  expect(directory.queryByText(builtin.name)).toBeNull();
  expect(directory.getByText(other.name)).toBeTruthy();
  const writes = mocks.fetch.mock.calls.filter(([, init]) => init.method === "POST");
  expect(writes.map(([url]) => url.pathname)).toEqual(["/api/official-agents"]);
  expect(JSON.parse(writes[0][1].body)).toEqual({ provider: provider.id });
});

it("keeps multi-account providers independent of the exact registry connection", async () => {
  const adapter = { ...agent, id: "codex-acp", builtin_provider: "codex", local_available: false };
  const account = { id: "work", provider: "codex", name: "Work", binary_path: "", enabled: true, can_run: true,
    runtime: { available: true }, auth: { status: "signed_in" as const }, models: [] };
  const accounts = [account, { ...account, id: "home" }];
  const adapterAccount = { ...account, id: "adapter", provider: "acp", registry_agent_id: adapter.id };
  mocks.fetch.mockImplementation(async () => response({ agents: [adapter] }));
  const view = render(<OfficialAgentRegistry active installedConnections={accounts} onInstalled={vi.fn()} />);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: adapter.id } });
  await screen.findByText(adapter.name);
  expect(screen.getAllByText("已添加")).toHaveLength(1);
  expect(screen.queryByText("本机已装")).toBeNull();
  expect(screen.getByRole("button", { name: "安装" })).toHaveProperty("disabled", false);
  view.rerender(<OfficialAgentRegistry active installedConnections={[...accounts, adapterAccount]} onInstalled={vi.fn()} />);
  expect(screen.getByRole("button", { name: "已添加" })).toHaveProperty("disabled", true);
  expect(screen.queryByRole("button", { name: "安装" })).toBeNull();
  view.rerender(<OfficialAgentRegistry active installedConnections={[]} onInstalled={vi.fn()} />);
  expect(screen.queryByText("已添加")).toBeNull();
  expect(screen.getByText("内置已支持")).toBeTruthy();
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
});

it("keeps an empty HTTP failure distinct from an empty catalog and allows retry", async () => {
  mocks.fetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(response({ agents: [] }));
  render(<OfficialAgentRegistry active onInstalled={vi.fn()} />);
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(screen.queryByText("没有找到匹配的智能体。")).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain("503");
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByText("没有找到匹配的智能体。");
  expect(screen.queryByRole("alert")).toBeNull();
});
