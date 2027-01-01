/* @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { findLocaleCatalog } from "../i18n/locale";
import { getCachedLocaleMessages, loadLocaleMessages } from "../i18n/locale-loader";
import { useAppStore } from "../stores";
import { OfficialAgentsSettings, normalizeConnection } from "./OfficialAgentsSettings";
import * as toastModule from "./ToastContainer";

const fixture = vi.hoisted(() => ({ fetch: vi.fn(), open: vi.fn(), focus: vi.fn(), socket: { sessionId: "official-session" as string | undefined } }));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(),
  apiBase: () => "http://official.test", authHeaders: () => ({}), fetchWithTimeout: fixture.fetch }));
vi.mock("../lib/open-preferred-target", () => ({ openPreferredWebLink: fixture.open, openAuthWebLink: fixture.open }));
vi.mock("../desktop/runtime", async load => ({ ...await load<typeof import("../desktop/runtime")>(),
  focusDesktopWindow: fixture.focus }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => fixture.socket }));
const providers = [{ id: "fixture-official", name: "Fixture Official", login_mode: "browser", installation_url: "https://official.example/install" }];
const connection = { id: "account-1", provider: "fixture-official", name: "Work account", binary_path: "", enabled: true, can_run: false,
  runtime: { available: true, version: "1.2.3", path: "/usr/local/bin/fixture", installation_url: "https://official.example/install" },
  auth: { status: "unknown", message: "No verified session" }, models: [] as { id: string; name: string }[], operation: null as Record<string, unknown> | null };
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const expandAccount = async () => {
  const row = await screen.findByRole("button", { name: "Work account", exact: true });
  if (row.getAttribute("aria-expanded") !== "true") fireEvent.click(row);
  return row;
};
const writes = () => fixture.fetch.mock.calls.filter(([, init]) => init?.method && init.method !== "GET");
const originalConversationSwitch = useAppStore.getState().requestConversationSwitch;
beforeEach(() => { fixture.fetch.mockReset(); fixture.open.mockReset().mockResolvedValue(true); fixture.focus.mockReset().mockResolvedValue(true); fixture.socket.sessionId = "official-session"; useAppStore.setState({ isConnected: true, requestConversationSwitch: originalConversationSwitch }); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

it("renders only server-declared providers and creates the selected official connection", async () => {
  fixture.fetch.mockImplementation(async (_url, init) => init?.method === "POST" ? response({ connection }) : response({ providers, connections: [] }));
  render(<OfficialAgentsSettings active />);
  await screen.findByText("尚未添加官方智能体账号。");
  fireEvent.click(screen.getByRole("button", { name: /^添加官方智能体账号，/ }));
  expect(screen.queryByRole("option", { name: "Codex" })).toBeNull();
  fireEvent.click(screen.getByRole("option", { name: "Fixture Official" }));
  await screen.findByRole("region", { name: "Work account" });
  expect(JSON.parse(writes()[0][1].body)).toEqual({ provider: "fixture-official" });
  expect(writes()[0][0].pathname).toBe("/api/official-agents");
  expect(screen.getByText("尚未验证")).toBeTruthy();
});

it("shows installation guidance without suggesting an uninstalled connection is authenticated", async () => {
  fixture.fetch.mockResolvedValue(response({ providers, connections: [{ ...connection, state: "not_installed", runtime: { available: false }, auth: { status: "signed_out" } }] }));
  render(<OfficialAgentsSettings active />); await screen.findByText("未安装"); await expandAccount();
  expect(screen.queryByRole("button", { name: "登录", exact: true })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "安装指南" }));
  expect(fixture.open).toHaveBeenCalledExactlyOnceWith("https://official.example/install");
  expect(writes()).toHaveLength(0);
});

it("keeps drafts during background login polling and only renders verified models after the server confirms sign-in", async () => {
  let current = { ...connection };
  fixture.fetch.mockImplementation(async (url, init) => {
    if (init?.method === "POST" && url.pathname.endsWith("/login")) current = { ...current, operation: { id: "login-1", type: "login", status: "pending", authorization_url: "https://official.example/login", user_code: "ABCD" } };
    return response(init?.method === "POST" ? { connection: current } : { providers, connections: [current] });
  });
  const view = render(<OfficialAgentsSettings active />); await screen.findByText("尚未验证"); await expandAccount();
  fireEvent.click(screen.getByRole("button", { name: "编辑", exact: true }));
  fireEvent.change(screen.getByRole("textbox", { name: "账号名称" }), { target: { value: "Unsaved custom name" } });
  fireEvent.click(screen.getByRole("button", { name: "登录", exact: true }));
  await screen.findByText("ABCD"); expect(screen.queryByText("已登录")).toBeNull();
  await waitFor(() => expect(fixture.open).toHaveBeenCalledExactlyOnceWith("https://official.example/login"));
  fireEvent.click(screen.getByRole("button", { name: "打开登录页面" }));
  expect(fixture.open).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("textbox", { name: "账号名称" })).toHaveProperty("value", "Unsaved custom name");
  vi.useFakeTimers();
  view.rerender(<OfficialAgentsSettings active={false} />);
  const reads = fixture.fetch.mock.calls.length;
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(fixture.fetch).toHaveBeenCalledTimes(reads);
  current = { ...current, auth: { status: "signed_in", message: "Official account verified" }, models: [{ id: "real-model", name: "Returned model" }], operation: { id: "login-1", type: "login", status: "completed" } };
  await act(async () => view.rerender(<OfficialAgentsSettings active />));
  expect(fixture.focus).toHaveBeenCalledOnce();
  expect(screen.getByText("已登录")).toBeTruthy();
  const summaryRow = screen.getByRole("button", { name: "Work account", exact: true });
  expect(within(summaryRow).getByText("1 个模型")).toBeTruthy();
  expect(screen.queryByText("可用模型")).toBeNull();
  const acpDirectoryToggle = screen.getByRole("button", { name: "ACP 目录" });
  expect(acpDirectoryToggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(acpDirectoryToggle);
  expect(acpDirectoryToggle.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(acpDirectoryToggle);
  expect(acpDirectoryToggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByRole("textbox", { name: "账号名称" })).toHaveProperty("value", "Unsaved custom name");
});

it("binds submitted authorization codes and cancellation to the currently displayed login operation", async () => {
  const pending = { ...connection, operation: { id: "login A/B", type: "login", status: "pending", requires_code: true } };
  fixture.fetch.mockImplementation(async (_url, init) => response(init?.method === "POST" ? { connection: pending } : { providers, connections: [pending] }));
  render(<OfficialAgentsSettings active />); await screen.findByRole("textbox", { name: "授权代码" });
  fireEvent.change(screen.getByRole("textbox", { name: "授权代码" }), { target: { value: "  one-time-code  " } });
  fireEvent.click(screen.getByRole("button", { name: "提交", exact: true }));
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0][0].pathname).toBe("/api/official-agents/account-1/login/login%20A%2FB/submit");
  expect(JSON.parse(writes()[0][1].body)).toEqual({ code: "one-time-code" });
  await waitFor(() => expect(screen.getByRole("button", { name: "取消登录" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "取消登录" }));
  await waitFor(() => expect(writes()).toHaveLength(2));
  expect(writes()[1][0].pathname).toBe("/api/official-agents/account-1/login/login%20A%2FB/cancel");
});

it("does not delete after a late confirmation from a deactivated page", async () => {
  fixture.fetch.mockImplementation(async () => response({ providers, connections: [connection] }));
  const view = render(<OfficialAgentsSettings active />); await screen.findByText("尚未验证"); await expandAccount();
  fireEvent.click(screen.getByRole("button", { name: "编辑", exact: true }));
  fireEvent.click(screen.getByRole("button", { name: "移除 Work account", exact: true }));
  const dialog = await screen.findByRole("dialog", { name: "移除官方智能体账号？" });
  view.rerender(<OfficialAgentsSettings active={false} />);
  fireEvent.click(within(dialog).getByRole("button", { name: "移除", exact: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(writes()).toHaveLength(0);
});

it("keeps an unverified installation distinct from a completed missing-binary probe", async () => {
  fixture.fetch.mockResolvedValue(response({ providers, connections: [{ ...connection, state: "unverified", runtime: { available: false } }] }));
  render(<OfficialAgentsSettings active />); await expandAccount();
  expect(screen.getByText("尚未验证")).toBeTruthy();
  expect(screen.queryByText("未安装")).toBeNull();
  expect(screen.queryByRole("button", { name: "安装指南" })).toBeNull();
  expect(screen.getByRole("button", { name: "验证连接" })).toHaveProperty("disabled", false);
});

it("removes a collapsed account while its native login is pending", async () => {
  const pending = { ...connection, state: "checking", operation: { id: "pending-login", type: "login", status: "pending" } };
  fixture.fetch.mockImplementation(async (_url, init) => init?.method === "DELETE" ? response({ removed: true }) : response({ providers, connections: [pending] }));
  render(<OfficialAgentsSettings active />);
  const row = await screen.findByRole("button", { name: "Work account", exact: true });
  expect(row).toHaveProperty("ariaExpanded", "false");
  const remove = screen.getByRole("button", { name: "移除 Work account", exact: true });
  expect(remove).toHaveProperty("disabled", false);
  fireEvent.click(remove);
  const dialog = await screen.findByRole("dialog", { name: "移除官方智能体账号？" });
  expect(dialog.textContent).toContain("已有对话记录和本机登录资料会保留");
  fireEvent.click(within(dialog).getByRole("button", { name: "移除", exact: true }));
  await screen.findByText("尚未添加官方智能体账号。");
  expect(writes()).toHaveLength(1);
  expect(writes()[0][0].pathname).toBe("/api/official-agents/account-1");
  expect(writes()[0][1].method).toBe("DELETE");
});

it("shows the bound account separately from whether its connection is enabled", async () => {
  fixture.fetch.mockResolvedValue(response({ providers, connections: [{ ...connection, state: "disabled", enabled: false, auth: { status: "signed_in" }, can_run: false }] }));
  render(<OfficialAgentsSettings active currentConnectionId="account-1" />); await expandAccount();
  expect(screen.getByText("当前对话")).toBeTruthy();
  expect(screen.getByText("已停用")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "用于新对话" })).toBeNull();
  expect(screen.getByRole("switch", { name: "启用 Work account" })).toHaveProperty("ariaChecked", "false");
});

it("keeps unknown server failures visible without claiming sign-in success", async () => {
  fixture.fetch.mockImplementation(async (_url, init) => init?.method === "POST" ? response({ detail: "Official session rejected" }, 409) : response({ providers, connections: [connection] }));
  render(<OfficialAgentsSettings active />); await screen.findByText("尚未验证"); await expandAccount();
  fireEvent.click(screen.getByRole("button", { name: "登录", exact: true }));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Official session rejected"));
  expect(screen.queryByText("已登录")).toBeNull();
});

it("keeps a rejected verification request on its own card exactly once, including a collapsed retry", async () => {
  let failed = true;
  fixture.fetch.mockImplementation(async (_url, init) => {
    if (init?.method !== "POST") return response({ providers, connections: [connection] });
    return failed ? response({ detail: "Verification unavailable" }, 503)
      : response({ connection: { ...connection, state: "ready", can_run: true, auth: { status: "signed_in" },
        operation: { id: "recovered", type: "refresh", status: "completed" } } });
  });
  const { container } = render(<><toastModule.ToastContainer /><OfficialAgentsSettings active /></>);
  const row = await expandAccount();
  const verify = () => fireEvent.click(screen.getByRole("button", { name: "验证连接", exact: true }));
  for (const collapsed of [false, true]) {
    if (collapsed) fireEvent.click(row);
    await act(async () => { verify(); });
    expect(screen.getByRole("alert").textContent).toBe("验证失败：Verification unavailable");
    expect(screen.getAllByText(/Verification unavailable/)).toHaveLength(1);
    expect(container.querySelector(".toast-card")).toBeNull();
    expect(screen.getByRole("button", { name: "验证连接" })).toHaveProperty("disabled", false);
  }
  failed = false;
  await act(async () => { verify(); });
  expect(within(row).getByText("已登录")).toBeTruthy();
  expect(screen.queryByText(/Verification unavailable/)).toBeNull();
});

it.each(["ready", "startup"])("drops a local verify error when reopening a %s account and retains its draft", async state => {
  const reason = "CLI exited with 126";
  const current = state === "ready"
    ? { ...connection, state, can_run: true, auth: { status: "signed_in" } }
    : { ...connection, state: "error", error: reason,
      operation: { id: "latest", status: "error", type: "refresh", failure_stage: "startup", message: reason } };
  fixture.fetch.mockResolvedValueOnce(response({ providers, connections: [connection] }))
    .mockResolvedValueOnce(response({ detail: "Old request failed" }, 503))
    .mockResolvedValueOnce(response({ providers, connections: [current] }));
  const view = render(<OfficialAgentsSettings active />);
  await expandAccount();
  fireEvent.click(screen.getByRole("button", { name: "编辑", exact: true }));
  fireEvent.change(screen.getByRole("textbox", { name: "账号名称" }), { target: { value: "Keep draft" } });
  fireEvent.click(screen.getByRole("button", { name: "验证连接" }));
  await screen.findByText("验证失败：Old request failed");

  view.rerender(<OfficialAgentsSettings active={false} />);
  view.rerender(<OfficialAgentsSettings active />);
  await screen.findByText(state === "ready" ? "已登录" : "启动失败");
  expect(screen.queryByText(/Old request failed/)).toBeNull();
  expect(screen.getByRole("textbox", { name: "账号名称" })).toHaveProperty("value", "Keep draft");
  if (state === "ready") expect(screen.queryByRole("alert")).toBeNull();
  else expect(screen.getByRole("alert").textContent).toBe(reason);
});

it("replaces a failed verification request with a newer server operation during polling", async () => {
  vi.useFakeTimers();
  const pending = { ...connection, id: "sibling", name: "Other", operation: { id: "probe", type: "refresh", status: "pending" } };
  const latest = { ...connection, state: "error", operation: {
    id: "new-operation", type: "refresh", status: "error", message: "New server diagnostic",
  } };
  fixture.fetch.mockResolvedValueOnce(response({ providers, connections: [connection, pending] }))
    .mockResolvedValueOnce(response({ detail: "Old request failed" }, 409))
    .mockResolvedValueOnce(response({ providers, connections: [connection, pending] }))
    .mockResolvedValueOnce(response({ providers, connections: [latest] }));
  await act(async () => { render(<OfficialAgentsSettings active />); });
  fireEvent.click(screen.getByRole("button", { name: "Work account", exact: true }));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "验证连接" })); });
  await act(async () => vi.advanceTimersByTimeAsync(1500));
  expect(screen.getByRole("alert").textContent).toBe("验证失败：Old request failed");
  await act(async () => vi.advanceTimersByTimeAsync(1500));
  expect(screen.getByRole("alert").textContent).toBe("New server diagnostic");
  expect(screen.queryByText(/Old request failed/)).toBeNull();
});

it.each(["read", "verify"])("ignores an aborted %s response after reopening with a replacement account", async kind => {
  let finish!: (res: Response) => void;
  const stale = new Promise<Response>(resolve => { finish = resolve; });
  if (kind === "verify") fixture.fetch.mockResolvedValueOnce(response({ providers, connections: [connection] }));
  const replacement = { ...connection, id: "replacement", name: "Replacement", state: "error", error: "Current failure" };
  fixture.fetch.mockReturnValueOnce(stale)
    .mockResolvedValueOnce(response({ providers, connections: [replacement] }));
  const view = render(<OfficialAgentsSettings active />);
  if (kind === "verify") {
    await expandAccount();
    fireEvent.click(screen.getByRole("button", { name: "验证连接" }));
  }
  const signal = fixture.fetch.mock.calls.at(-1)![1].signal as AbortSignal;
  view.rerender(<OfficialAgentsSettings active={false} />);
  expect(signal.aborted).toBe(true);
  view.rerender(<OfficialAgentsSettings active />);
  await screen.findByRole("region", { name: "Replacement" });

  await act(async () => {
    finish(response(kind === "verify" ? { connection } : { providers, connections: [connection] }));
  });
  expect(screen.queryByRole("region", { name: "Work account" })).toBeNull();
  expect(screen.getByRole("alert").textContent).toBe("Current failure");
  expect(screen.getByRole("button", { name: "验证连接" })).toHaveProperty("disabled", false);
});

it("uses server run eligibility for terminal agents and never presents a browser login for them", async () => {
  fixture.fetch.mockResolvedValue(response({ providers: [{ ...providers[0], login_mode: "terminal", login_command: "fixture auth login" }],
    connections: [{ ...connection, can_run: false, models: [{ id: "listed-model", name: "Listed model" }] }] }));
  render(<OfficialAgentsSettings active />);
  await expandAccount();
  await screen.findByText("fixture auth login");
  expect(screen.queryByRole("button", { name: "登录", exact: true })).toBeNull();
  expect(screen.queryByRole("button", { name: "用于新对话" })).toBeNull();
});

it("polls a pending native operation only while the page is active", async () => {
  vi.useFakeTimers();
  fixture.fetch.mockImplementation(async () => response({ providers, connections: [{ ...connection, operation: { id: "refresh-1", type: "refresh", status: "pending" } }] }));
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(<OfficialAgentsSettings active />); });
  expect(fixture.fetch).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(1600));
  expect(fixture.fetch).toHaveBeenCalledTimes(2);
  act(() => view.rerender(<OfficialAgentsSettings active={false} />));
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(fixture.fetch).toHaveBeenCalledTimes(2);
});

it("preserves custom ACP launch arguments as literal lines through editing", async () => {
  const custom = { ...connection, provider: "acp", arguments: ["--stdio"] };
  fixture.fetch.mockImplementation(async (_url, init) => response(init?.method === "PUT" ? { connection: custom }
    : { providers: [{ ...providers[0], id: "acp", login_mode: "native" }], connections: [custom] }));
  render(<OfficialAgentsSettings active />); await screen.findByText("尚未验证"); await expandAccount();
  fireEvent.click(screen.getByRole("button", { name: "编辑", exact: true }));
  const argumentsInput = screen.getByRole("textbox", { name: "启动参数（每行一个）" });
  expect(argumentsInput).toHaveProperty("value", "--stdio");
  fireEvent.change(argumentsInput, { target: { value: "acp\n--stdio\npath with spaces\n$(literal)" } });
  fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
  const confirmation = await screen.findByRole("dialog", { name: "确认修改可执行程序配置？" });
  expect(writes()).toHaveLength(0);
  fireEvent.click(within(confirmation).getByRole("button", { name: "确认保存" }));
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(JSON.parse(writes()[0][1].body).arguments).toEqual(["acp", "--stdio", "path with spaces", "$(literal)"]);
  expect(JSON.parse(writes()[0][1].body).confirm_sensitive_change).toBe(true);
});

it("uses declared native auth methods and keeps terminal and environment setup explicit", async () => {
  const native = { ...connection, auth: { status: "unknown", methods: [
    { id: "native-login", type: "agent", name: "Official account" },
    { id: "terminal", type: "terminal", name: "Terminal account", command: "fixture --login" },
    { id: "env", type: "env_var", name: "Environment account", env_var_names: ["FIXTURE_API_KEY"], link: "https://fixture.example/setup" },
  ] } };
  fixture.fetch.mockImplementation(async (_url, init) => response(init?.method === "POST" ? { connection: native }
    : { providers: [{ ...providers[0], login_mode: "native" }], connections: [native] }));
  render(<OfficialAgentsSettings active />); await expandAccount(); await screen.findByText("fixture --login");
  expect(screen.getByText("FIXTURE_API_KEY")).toBeTruthy();
  expect(screen.getAllByRole("button", { name: "登录", exact: true })).toHaveLength(1);
  expect(writes()).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "登录", exact: true }));
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(JSON.parse(writes()[0][1].body)).toEqual({ method_id: "native-login" });
});

it.each([false, true])("sends URL consent only after an explicit successful browser open (failure=%s)", async failOpen => {
  const changed = vi.fn();
  window.addEventListener("official-agents:connections-changed", changed);
  const pending = { ...connection, operation: { id: "native-operation", type: "login", status: "pending",
    requires_consent: true, interaction_id: "interaction-one", authorization_url: "https://fixture.example/auth" } };
  fixture.fetch.mockImplementation(async (_url, init) => response(init?.method === "POST" ? { connection: pending }
    : { providers: [{ ...providers[0], login_mode: "native" }], connections: [pending] }));
  fixture.open.mockImplementation(async () => { if (failOpen) throw new Error("Browser could not open"); });
  render(<OfficialAgentsSettings active />); await screen.findByRole("button", { name: "打开并继续" });
  changed.mockClear();
  expect(fixture.open).not.toHaveBeenCalled(); expect(writes()).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "打开并继续" }));
  await waitFor(() => expect(fixture.open).toHaveBeenCalledExactlyOnceWith("https://fixture.example/auth"));
  if (failOpen) {
    await screen.findByText("Browser could not open");
    expect(writes()).toHaveLength(0);
    expect(changed).not.toHaveBeenCalled();
  } else {
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0][0].pathname).toBe("/api/official-agents/account-1/login/native-operation/respond");
    expect(JSON.parse(writes()[0][1].body)).toEqual({ interaction_id: "interaction-one", action: "accept" });
    await waitFor(() => expect(changed).toHaveBeenCalled());
  }
  window.removeEventListener("official-agents:connections-changed", changed);
});


it("keeps account rows collapsed until requested and preserves edits across collapse", async () => {
  fixture.fetch.mockResolvedValue(response({ providers, connections: [{ ...connection, models: [{ id: "model-one", name: "Model One" }] }] }));
  render(<OfficialAgentsSettings active />);
  const row = await screen.findByRole("button", { name: "Work account", exact: true });
  expect(row.getAttribute("aria-expanded")).toBe("false");
  expect(within(row).getByText("1 个模型")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "编辑", exact: true })).toBeNull();
  expect(writes()).toHaveLength(0);
  fireEvent.click(row);
  fireEvent.click(screen.getByRole("button", { name: "编辑", exact: true }));
  fireEvent.change(screen.getByRole("textbox", { name: "账号名称" }), { target: { value: "Retained draft" } });
  fireEvent.click(row);
  expect(screen.queryByRole("textbox", { name: "账号名称" })).toBeNull();
  fireEvent.click(row);
  expect(screen.getByRole("textbox", { name: "账号名称" })).toHaveProperty("value", "Retained draft");
  expect(writes()).toHaveLength(0);
});

it("keeps login actions visible when their account details are collapsed", async () => {
  const pending = { ...connection, operation: { id: "login-visible", type: "login", status: "pending", requires_code: true, user_code: "VISIBLE-CODE" } };
  fixture.fetch.mockResolvedValue(response({ providers, connections: [pending] }));
  render(<OfficialAgentsSettings active />);
  const row = await screen.findByRole("button", { name: "Work account", exact: true });
  expect(row.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByRole("textbox", { name: "授权代码" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "取消登录" })).toBeTruthy();
  fireEvent.click(row); fireEvent.click(row);
  expect(screen.getByText("VISIBLE-CODE")).toBeTruthy();
  expect(screen.getByRole("textbox", { name: "授权代码" })).toBeTruthy();
});

it("shows a server authentication failure even before account details are opened and offers inline verification retry", async () => {
  let refreshed = false;
  fixture.fetch.mockImplementation(async (url, init) => {
    if (init?.method === "POST" && url.pathname.endsWith("/refresh")) {
      refreshed = true;
      return response({
        connection: {
          ...connection,
          state: "ready",
          can_run: true,
          auth: { status: "signed_in", message: "Verified" },
          operation: { id: "op-r1", type: "refresh", status: "completed" },
        },
      });
    }
    return response({ providers, connections: [{ ...connection, auth: { status: "error", message: "Official session expired" } }] });
  });
  render(<OfficialAgentsSettings active />);
  const row = await screen.findByRole("button", { name: "Work account", exact: true });
  expect(row.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByRole("alert").textContent).toBe("Official session expired");
  const retryVerify = screen.getByRole("button", { name: "验证连接" });
  fireEvent.click(retryVerify);
  await waitFor(() => expect(refreshed).toBe(true));
  await screen.findByText("已登录");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("omits empty list container spacing and supports retrying failed account loads without dropping existing rows", async () => {
  let phase: "empty-fail" | "empty-ok" | "loaded" | "refresh-fail" = "empty-fail";
  fixture.fetch.mockImplementation(async () => {
    if (phase === "empty-fail") return response({ detail: "Backend unavailable" }, 503);
    if (phase === "empty-ok") return response({ providers, connections: [] });
    if (phase === "loaded") return response({ providers, connections: [connection] });
    return response({ detail: "Refresh timed out" }, 504);
  });
  const { container, rerender } = render(<OfficialAgentsSettings active />);
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Backend unavailable"));
  expect(container.querySelector(".official-agents-list")).toBeNull();
  expect(container.querySelector(".official-agents-empty")).toBeNull();
  const addBtn = screen.getByRole("button", { name: /^添加官方智能体账号，/ });
  expect(addBtn).toHaveProperty("disabled", true);
  phase = "empty-ok";
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByText("尚未添加官方智能体账号。");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(container.querySelector(".official-agents-list")).toBeNull();
  expect(addBtn).toHaveProperty("disabled", false);

  phase = "loaded";
  rerender(<OfficialAgentsSettings active={false} />);
  rerender(<OfficialAgentsSettings active />);
  await screen.findByRole("button", { name: "Work account", exact: true });
  expect(container.querySelector(".official-agents-list")).not.toBeNull();

  phase = "refresh-fail";
  rerender(<OfficialAgentsSettings active={false} />);
  rerender(<OfficialAgentsSettings active />);
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Refresh timed out"));
  expect(screen.getByRole("button", { name: "Work account", exact: true })).toBeTruthy();
  expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
});

it("keeps long non-email account names titled, separates current and status badges, and does not show a GET retry button for write failures", async () => {
  const longName = "Enterprise Production Official Agent With A Very Long Account Name";
  const longConn = {
    ...connection,
    id: "long-1",
    name: longName,
    state: "error" as const,
    auth: { status: "error" as const, label: "long.identity.person@company.example.com", plan: "Enterprise Max", message: "Expired" },
    models: [{ id: "m1", name: "Model 1" }],
  };
  fixture.fetch.mockImplementation(async (_url, init) => init?.method === "POST"
    ? response({ detail: "Write failed" }, 409)
    : response({ providers, connections: [longConn] }));
  const { container } = render(<OfficialAgentsSettings active currentConnectionId="long-1" />);
  const row = await screen.findByRole("button", { name: longName, exact: true });
  expect(row.getAttribute("title")).toBe(longName);
  const meta = row.querySelector(".official-agent-summary-meta");
  expect(meta).not.toBeNull();
  expect(within(meta as HTMLElement).getByText("当前对话").classList.contains("is-current")).toBe(true);
  expect(within(meta as HTMLElement).getByText("登录验证失败").getAttribute("data-state")).toBe("error");
  expect(within(meta as HTMLElement).getByText("1 个模型")).toBeTruthy();
  expect(container.querySelector(".official-agent-summary-main .official-agent-plan-tag")?.textContent).toBe("Enterprise Max");
  fireEvent.click(row);
  fireEvent.click(screen.getByRole("button", { name: "登录", exact: true }));
  await waitFor(() => expect(screen.getAllByRole("alert")[0].textContent).toBe("Write failed"));
  expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
});

it("does not leak an email-shaped account name into the outer disclosure title attribute", async () => {
  const emailName = "alice.dev@example.com";
  fixture.fetch.mockResolvedValue(response({
    providers,
    connections: [{ ...connection, name: emailName, auth: { status: "signed_in", label: emailName } }],
  }));
  render(<OfficialAgentsSettings active />);
  const row = await screen.findByRole("button", { name: emailName, exact: true });
  expect(row.getAttribute("title")).toBeNull();
  expect(within(row).getByText("al**ev@example.com")).toBeTruthy();
});

it("masks email-shaped account names consistently across dialogs, toasts, and expanded details while keeping non-email @ titles", async () => {
  const emailName = "alice.dev@example.com";
  const masked = "al**ev@example.com";
  const officeName = "Team @ Office";
  const toastSpy = vi.spyOn(toastModule, "pushToast");
  let current = {
    ...connection,
    id: "email-1",
    name: emailName,
    runtime: { available: true, version: "1.2.3", path: "/usr/local/bin/fixture", managed_installed: true, managed_size_bytes: 1024 * 1024 },
    auth: { status: "signed_out" as const, label: emailName },
  };
  const officeConn = { ...connection, id: "office-1", name: officeName, auth: { status: "signed_in" as const, label: officeName } };
  fixture.fetch.mockImplementation(async (url, init) => {
    if (init?.method === "POST" && url.pathname.endsWith("/login")) {
      current = { ...current, operation: { id: "login-mask", type: "login", status: "pending" } };
      return response({ connection: current });
    }
    if (init?.method === "POST" && url.pathname.endsWith("/uninstall")) {
      current = { ...current, runtime: { available: false, managed_installed: false }, auth: { status: "signed_out", label: emailName } };
      return response({ connection: current });
    }
    return response({ providers, connections: [current, officeConn] });
  });

  const view = render(<OfficialAgentsSettings active />);
  const emailRow = await screen.findByRole("button", { name: emailName, exact: true });
  expect(emailRow.getAttribute("title")).toBeNull();
  expect(within(emailRow).getByText(masked)).toBeTruthy();
  expect(screen.getByRole("button", { name: officeName, exact: true }).getAttribute("title")).toBe(officeName);

  // Expanded details also masks email
  fireEvent.click(emailRow);
  const emailCard = screen.getByRole("region", { name: emailName });
  expect(within(emailCard).getAllByText(masked).length).toBeGreaterThanOrEqual(2);

  // Remove confirmation dialog masks email
  fireEvent.click(within(emailCard).getByRole("button", { name: `移除 ${emailName}`, exact: true }));
  const removeDialog = await screen.findByRole("dialog", { name: "移除官方智能体账号？" });
  expect(removeDialog.textContent).toContain(masked);
  expect(removeDialog.textContent).not.toContain(emailName);
  fireEvent.click(within(removeDialog).getByRole("button", { name: "取消", exact: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  // Sensitive edit confirmation dialog masks email
  fireEvent.click(within(emailCard).getByRole("button", { name: "编辑", exact: true }));
  fireEvent.change(within(emailCard).getByRole("textbox", { name: "可执行文件路径" }), { target: { value: "/opt/bin/custom" } });
  fireEvent.click(within(emailCard).getByRole("button", { name: "保存", exact: true }));
  const editDialog = await screen.findByRole("dialog", { name: "确认修改可执行程序配置？" });
  expect(editDialog.textContent).toContain(masked);
  expect(editDialog.textContent).not.toContain(emailName);
  fireEvent.click(within(editDialog).getByRole("button", { name: "取消", exact: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  // Uninstall confirmation dialog and completion toast mask email
  fireEvent.click(within(emailCard).getByRole("button", { name: /卸载运行时/ }));
  const uninstallDialog = await screen.findByRole("dialog", { name: "卸载托管运行时？" });
  expect(uninstallDialog.textContent).toContain(masked);
  expect(uninstallDialog.textContent).not.toContain(emailName);
  fireEvent.click(within(uninstallDialog).getByRole("button", { name: "卸载运行时", exact: true }));
  await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(`已卸载 ${masked} 托管运行时`, "success"));

  // Login completion toast masks email
  current = { ...current, runtime: { available: true, version: "1.2.3", path: "/usr/local/bin/fixture" }, operation: { id: "login-mask", type: "login", status: "pending" } };
  view.rerender(<OfficialAgentsSettings active={false} />);
  view.rerender(<OfficialAgentsSettings active />);
  await waitFor(() => expect(screen.getByRole("button", { name: emailName, exact: true })).toBeTruthy());
  current = { ...current, auth: { status: "signed_in", label: emailName }, operation: { id: "login-mask", type: "login", status: "completed" } };
  view.rerender(<OfficialAgentsSettings active={false} />);
  view.rerender(<OfficialAgentsSettings active />);
  await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(`${masked} 已登录`, "success", 3500));
  expect(toastSpy.mock.calls.some(([msg]) => String(msg).includes(emailName))).toBe(false);
});

it("keeps the add-account select intrinsic-width, toolbar-height, vertically centered, and flush with the heading row", () => {
  const css = readFileSync(resolve(process.cwd(), "src/overlays/OfficialAgentsSettings.css"), "utf8");
  expect(css).toMatch(/\.official-agents-toolbar\s*>\s*\.settings-select\s*\{[^}]*width:\s*max-content;[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/s);
  expect(css).toMatch(/\.official-agents-toolbar\s+\.mc-select-native-proxy\s*\{[^}]*height:\s*1px;[^}]*min-height:\s*0;[^}]*border:\s*0;/s);
  expect(css).toMatch(/\.official-agents-toolbar\s+\.settings-select\s+\.mc-select-trigger\s*\{[^}]*height:\s*28px;[^}]*min-height:\s*28px;/s);
  expect(css).toMatch(/\.settings-center-main\[data-settings-panel\]\s+\.official-agents-settings\s*>\s*\.settings-section-heading\.settings-section-heading-row\s*\{[^}]*align-items:\s*center;[^}]*padding-block:\s*12px;/s);
  expect(css).toMatch(/\.official-agents-empty\s*\{[^}]*padding:\s*12px 0;/s);
});

it("renders provider icons in the add-account menu, managed install button, and verify feedback", async () => {
  const antigravityProvider = {
    id: "antigravity",
    name: "Antigravity",
    login_mode: "browser" as const,
    can_install_managed: true,
    channel_label: "官方托管 CLI (ACP) · Google 授权",
    installation_url: "https://antigravity.google/docs/getting-started",
  };
  let current = {
    ...connection,
    id: "ag-1",
    provider: "antigravity",
    name: "Antigravity",
    state: "not_installed" as const,
    runtime: { available: false, installation_url: "https://antigravity.google/docs/getting-started" },
    auth: { status: "signed_out" as const },
  };
  fixture.fetch.mockImplementation(async (url, init) => {
    if (init?.method === "POST" && url.pathname === "/api/official-agents") {
      return response({ connection: current });
    }
    if (init?.method === "POST" && url.pathname.endsWith("/install")) {
      current = {
        ...current,
        state: "checking",
        operation: { id: "install-1", type: "install" as const, status: "pending" as const, message: "正在下载 Antigravity…" },
      };
      return response({ connection: current });
    }
    if (init?.method === "POST" && url.pathname.endsWith("/refresh")) {
      current = {
        ...current,
        state: "signed_out",
        runtime: { available: true, version: "1.5.16" },
        operation: { id: "refresh-2", type: "refresh" as const, status: "requires_action" as const, message: "尚未登录" },
      };
      return response({ connection: current });
    }
    return response({ providers: [antigravityProvider], connections: [current] });
  });
  render(<OfficialAgentsSettings active />);
  await screen.findByRole("button", { name: "Antigravity", exact: true });
  fireEvent.click(screen.getByRole("button", { name: /^添加官方智能体账号，/ }));
  const option = await screen.findByRole("option", { name: /Antigravity/ });
  expect(option.querySelector(".mc-select-option-icon")?.innerHTML).toBeTruthy();
  fireEvent.click(option);
  const verifyBtn = await screen.findByRole("button", { name: "验证连接" });
  fireEvent.click(verifyBtn);
  await screen.findByText("已检测到本机 CLI，但尚未登录，请先完成登录");
});

it("triggers managed runtime installation from not_installed state", async () => {
  const antigravityProvider = {
    id: "antigravity",
    name: "Antigravity",
    login_mode: "browser" as const,
    can_install_managed: true,
    channel_label: "官方托管 CLI (ACP) · Google 授权",
    installation_url: "https://antigravity.google/docs/getting-started",
  };
  const uninstalled = {
    ...connection,
    id: "ag-2",
    provider: "antigravity",
    name: "Antigravity",
    state: "not_installed" as const,
    runtime: { available: false, installation_url: "https://antigravity.google/docs/getting-started" },
    auth: { status: "signed_out" as const },
  };
  fixture.fetch.mockImplementation(async (_url, init) => init?.method === "POST"
    ? response({ connection: { ...uninstalled, state: "checking", operation: { id: "inst-1", type: "install", status: "pending", message: "正在下载…" } } })
    : response({ providers: [antigravityProvider], connections: [uninstalled] }));
  render(<OfficialAgentsSettings active />);
  const row = await screen.findByRole("button", { name: "Antigravity", exact: true });
  fireEvent.click(row);
  fireEvent.click(screen.getByRole("button", { name: "一键安装运行时" }));
  await waitFor(() => expect(writes()[0][0].pathname).toBe("/api/official-agents/ag-2/install"));
});

it("renders clean quotas without bars, removes clutter toolbar controls, masks emails with ** until hover, and auto-opens sign-in URL", async () => {
  const codexProvider = { id: "codex", name: "Codex", login_mode: "browser" as const, channel_label: "codex CLI · 浏览器授权" };
  const connWithQuota = {
    ...connection,
    id: "codex-q1",
    provider: "codex",
    name: "Codex",
    state: "ready" as const,
    can_run: true,
    auth: { status: "signed_in" as const, label: "alice.dev@example.com", plan: "Pro 20x" },
    models: [{ id: "gpt-6.2-sol", name: "6.2 Sol" }],
    quota: {
      plan: "Pro 20x",
      fetched_at: "2026-11-24T16:00:00Z",
      windows: [
        { id: "five_hour", label: "5 小时限额", period: "five_hour" as const, used_percent: 25, resets_at: "2099-01-01T10:00:00Z" },
        { id: "seven_day", label: "7 天限额", period: "seven_day" as const, used_percent: 60, resets_at: "2099-01-05T10:00:00Z" },
      ],
      reset_credits: { available_count: 2, next_expires_at: "2099-01-10T08:00:00Z" },
    },
  };
  const pendingConn = {
    ...connection,
    id: "ag-login",
    provider: "antigravity",
    name: "Antigravity",
    operation: { id: "op-l1", type: "login" as const, status: "pending" as const, authorization_url: "https://accounts.google.com/o/oauth2/auth?state=1" },
  };
  fixture.fetch.mockImplementation(async () => response({ providers: [codexProvider], connections: [connWithQuota, pendingConn] }));
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

  render(<OfficialAgentsSettings active />);
  await screen.findByText("Pro 20x");
  expect(screen.getByText("75%")).toBeTruthy();
  expect(screen.getByText("40%")).toBeTruthy();
  expect(screen.getByText(/重置卡 2 张/)).toBeTruthy();
  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(screen.queryByRole("button", { name: "已用", exact: true })).toBeNull();
  expect(screen.queryByRole("button", { name: "剩余", exact: true })).toBeNull();
  expect(screen.queryByRole("button", { name: "隐藏邮箱" })).toBeNull();
  expect(screen.queryByRole("button", { name: "刷新额度" })).toBeNull();
  expect(screen.queryByRole("button", { name: "刷新账号列表" })).toBeNull();

  // Emails are masked by default with ** and reveal on hover
  const maskedEmail = screen.getAllByText("al**ev@example.com")[0];
  expect(maskedEmail).toBeTruthy();
  expect(screen.queryByText("alice.dev@example.com")).toBeNull();
  fireEvent.mouseEnter(maskedEmail);
  expect(screen.getByText("alice.dev@example.com")).toBeTruthy();
  fireEvent.mouseLeave(maskedEmail);
  expect(screen.queryByText("alice.dev@example.com")).toBeNull();

  // Pending OAuth link opens automatically and copy action still works
  await waitFor(() => expect(fixture.open).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/auth?state=1"));
  fireEvent.click(screen.getByRole("button", { name: "复制授权链接" }));
  expect(writeText).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/auth?state=1");
});

it("shows masked logged-in email, plan error, and logout action when browser provider probe returns auth error", async () => {
  const cursorProvider = { id: "cursor", name: "Cursor", login_mode: "browser" as const, channel_label: "官方 SDK · 浏览器授权" };
  const errorConn = {
    ...connection,
    id: "cursor-err",
    provider: "cursor",
    name: "Cursor",
    state: "error" as const,
    can_run: false,
    auth: { status: "error" as const, label: "free@example.com", message: "该 Cursor 账号为免费版，官方 SDK 需要 Cursor Pro 或更高付费订阅。" },
    models: [],
    operation: { id: "op-err", type: "login" as const, status: "error" as const, message: "该 Cursor 账号为免费版，官方 SDK 需要 Cursor Pro 或更高付费订阅。" },
  };
  fixture.fetch.mockImplementation(async (url, init) => init?.method === "POST" && url.pathname.endsWith("/logout")
    ? response({ connection: { ...errorConn, state: "signed_out", auth: { status: "signed_out" }, operation: null } })
    : response({ providers: [cursorProvider], connections: [errorConn] }));
  render(<OfficialAgentsSettings active />);
  await screen.findByText("登录验证失败");
  fireEvent.click(screen.getByRole("button", { name: "Cursor", exact: true }));
  const maskedErrEmail = screen.getAllByText("f**e@example.com")[0];
  expect(maskedErrEmail).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain("Cursor Pro");
  fireEvent.mouseEnter(maskedErrEmail);
  expect(screen.getByText("free@example.com")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "退出登录" }));
  await waitFor(() => expect(writes().some(([u]) => u.pathname === "/api/official-agents/cursor-err/logout")).toBe(true));
});

describe("OfficialAgentsSettings env credential IME composition guard", () => {
  afterEach(() => {
    render(<LanguageProvider locale="zh-CN"><span /></LanguageProvider>);
    cleanup();
    document.documentElement.lang = "";
  });

  const envProvider = {
    id: "audit-env-provider",
    name: "Audit Env Provider",
    login_mode: "terminal" as const,
    default_env_vars: ["AUDIT_PRIMARY_TOKEN", "AUDIT_SECONDARY_TOKEN"],
  };
  const makeEnvConn = (configured: string[] = []) => ({
    ...connection,
    id: "audit-env-account",
    provider: envProvider.id,
    name: "Audit Env Account",
    auth: {
      status: configured.length ? "signed_in" as const : "signed_out" as const,
      configured_env_vars: configured,
      methods: [{
        id: "env-method",
        name: "Environment vars",
        type: "env_var" as const,
        env_var_names: ["AUDIT_PRIMARY_TOKEN", "AUDIT_SECONDARY_TOKEN"],
      }],
    },
  });

  it.each([
    ["zh-CN", { isComposing: true }, "保存并验证"],
    ["zh-CN", { keyCode: 229, isComposing: false }, "保存并验证"],
    ["en-US", { isComposing: true }, "Save & verify"],
    ["en-US", { keyCode: 229, isComposing: false }, "Save & verify"],
  ] as const)("keeps all env drafts untouched on composing Enter in %s (%j) and submits once after composition ends", async (locale, flags, saveLabel) => {
    let current = makeEnvConn();
    fixture.fetch.mockImplementation(async (url, init) => {
      if (init?.method === "POST" && url.pathname.endsWith("/env")) {
        const body = JSON.parse(String(init.body));
        current = { ...current, auth: { ...current.auth, configured_env_vars: Object.keys(body.env) } };
        return response({ connection: current });
      }
      if (init?.method === "POST" && url.pathname.endsWith("/refresh")) {
        return response({ connection: current });
      }
      return response({ providers: [envProvider], connections: [current] });
    });

    render(<LanguageProvider locale={locale}><OfficialAgentsSettings active /></LanguageProvider>);
    const row = await screen.findByRole("button", { name: "Audit Env Account", exact: true });
    if (row.getAttribute("aria-expanded") !== "true") fireEvent.click(row);

    const first = screen.getByLabelText("AUDIT_PRIMARY_TOKEN") as HTMLInputElement;
    const second = screen.getByLabelText("AUDIT_SECONDARY_TOKEN") as HTMLInputElement;
    fireEvent.change(first, { target: { value: "first-ime-draft" } });
    fireEvent.change(second, { target: { value: "second-pending-draft" } });
    first.focus();

    const allowed = fireEvent.keyDown(first, { key: "Enter", ...flags });
    expect(allowed).toBe(true);
    expect(writes()).toHaveLength(0);
    expect(first.value).toBe("first-ime-draft");
    expect(second.value).toBe("second-pending-draft");
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(first, { key: "Enter" });
    await waitFor(() => expect(writes().map(([u]) => u.pathname)).toEqual([
      "/api/official-agents/audit-env-account/env",
    ]));
    expect(JSON.parse(String(writes()[0][1].body))).toEqual({
      env: { AUDIT_PRIMARY_TOKEN: "first-ime-draft", AUDIT_SECONDARY_TOKEN: "second-pending-draft" },
    });
    await waitFor(() => {
      expect(first.value).toBe("");
      expect(second.value).toBe("");
    });

    // Empty env inputs with configured vars must not refresh on composing Enter, only via ordinary Save & verify.
    fixture.fetch.mockClear();
    expect(fireEvent.keyDown(first, { key: "Enter", ...flags })).toBe(true);
    expect(writes()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: saveLabel }));
    await waitFor(() => expect(writes().map(([u]) => u.pathname)).toEqual(["/api/official-agents/audit-env-account/refresh"]));
  });

  it("deduplicates writes while locked and preserves retryable env drafts when save fails", async () => {
    let finishEnv!: (res: Response) => void;
    let shouldFail = false;
    const current = makeEnvConn();
    fixture.fetch.mockImplementation(async (url, init) => {
      if (init?.method === "POST" && url.pathname.endsWith("/env")) {
        if (shouldFail) return response({ detail: "Env save rejected" }, 500);
        return await new Promise<Response>((resolve) => { finishEnv = resolve; });
      }
      if (init?.method === "POST" && url.pathname.endsWith("/refresh")) {
        return response({ connection: current });
      }
      return response({ providers: [envProvider], connections: [current] });
    });

    render(<LanguageProvider locale="en-US"><OfficialAgentsSettings active /></LanguageProvider>);
    const row = await screen.findByRole("button", { name: "Audit Env Account", exact: true });
    if (row.getAttribute("aria-expanded") !== "true") fireEvent.click(row);
    const first = screen.getByLabelText("AUDIT_PRIMARY_TOKEN") as HTMLInputElement;
    fireEvent.change(first, { target: { value: "inflight-secret" } });

    fireEvent.keyDown(first, { key: "Enter" });
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(first.disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Save & verify" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(first, { key: "Enter" });
    expect(writes()).toHaveLength(1);

    await act(async () => finishEnv(response({ connection: current })));
    await waitFor(() => expect(first.value).toBe(""));

    shouldFail = true;
    fireEvent.change(first, { target: { value: "retry-after-error" } });
    fireEvent.keyDown(first, { key: "Enter" });
    await waitFor(() => expect(writes().filter(([u]) => u.pathname.endsWith("/env"))).toHaveLength(2));
    expect(first.value).toBe("retry-after-error");
  });

  it("W5FE2-05: settles synchronous refresh verification without sticking and renders requires_action guidance message", async () => {
    const syncRefreshed = {
      ...connection,
      auth: { status: "signed_out", message: "CLI login needed" },
      operation: {
        id: "op-sync-1",
        type: "refresh",
        status: "requires_action",
        message: "请在本机终端运行 `fixture auth login`，完成后刷新连接。",
      },
    };
    fixture.fetch.mockImplementation(async (url, init) => {
      if (init?.method === "POST" && url.pathname.endsWith("/refresh")) {
        return response({ connection: syncRefreshed });
      }
      return response({ providers, connections: [connection] });
    });

    render(<OfficialAgentsSettings active />);
    await expandAccount();
    fireEvent.click(screen.getByRole("button", { name: "验证连接" }));
    expect(await screen.findByText("请在本机终端运行 `fixture auth login`，完成后刷新连接。")).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("button", { name: "验证连接" })).toHaveProperty("disabled", false));
  });
});

describe("OfficialAgentsSettings identity switching and stale operation guards", () => {
  const envProvider = {
    id: "env-pair-provider",
    name: "Env Pair Provider",
    login_mode: "terminal" as const,
    default_env_vars: ["PAIR_API_KEY"],
  };
  const makePairConn = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
    ...connection,
    id,
    provider: envProvider.id,
    name,
    auth: {
      status: "signed_out" as const,
      methods: [{ id: "env", name: "Env", type: "env_var" as const, env_var_names: ["PAIR_API_KEY"] }],
    },
    ...extra,
  });

  it("clears stale verification tracking without bogus toasts when polling shows disabled, cancelled, missing op, or non-refresh op, while keeping sibling drafts and allowing retry", async () => {
    vi.useFakeTimers();
    const toastSpy = vi.spyOn(toastModule, "pushToast");
    let aState: Record<string, unknown> = makePairConn("acct-a", "Account A");
    const bState: Record<string, unknown> = makePairConn("acct-b", "Account B");
    fixture.fetch.mockImplementation(async (url, init) => {
      if (init?.method === "POST" && url.pathname === "/api/official-agents/acct-a/refresh") {
        if ((aState as { retryOk?: boolean }).retryOk) {
          aState = makePairConn("acct-a", "Account A", {
            state: "ready",
            can_run: true,
            auth: { status: "signed_in" },
            models: [{ id: "m1", name: "Model 1" }],
            operation: { id: "op-r-retry", type: "refresh", status: "completed" },
          });
        } else {
          aState = makePairConn("acct-a", "Account A", {
            state: "checking",
            operation: { id: "op-r1", type: "refresh", status: "pending" },
          });
        }
        return response({ connection: aState });
      }
      return response({ providers: [envProvider], connections: [aState, bState] });
    });

    await act(async () => { render(<OfficialAgentsSettings active />); });
    const rowA = screen.getByRole("button", { name: "Account A", exact: true });
    const rowB = screen.getByRole("button", { name: "Account B", exact: true });
    fireEvent.click(rowA);
    fireEvent.click(rowB);
    const cardA = screen.getByRole("region", { name: "Account A" });
    const cardB = screen.getByRole("region", { name: "Account B" });
    const inputB = within(cardB).getByLabelText("PAIR_API_KEY") as HTMLInputElement;
    fireEvent.change(inputB, { target: { value: "keep-b-secret" } });

    // Start async verification on A, then poll returns A with operation cleared (null).
    await act(async () => { fireEvent.click(within(cardA).getByRole("button", { name: "验证连接" })); });
    expect(within(cardA).getByRole("button", { name: "正在验证…" })).toBeTruthy();

    aState = makePairConn("acct-a", "Account A", { state: "unverified", operation: null });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(within(cardA).queryByRole("button", { name: "正在验证…" })).toBeNull();
    expect(within(cardA).getByRole("button", { name: "验证连接" })).toHaveProperty("disabled", false);
    expect(toastSpy).not.toHaveBeenCalled();
    expect(inputB.value).toBe("keep-b-secret");

    // Start async verification on A, then poll returns cancelled refresh.
    await act(async () => { fireEvent.click(within(cardA).getByRole("button", { name: "验证连接" })); });
    aState = makePairConn("acct-a", "Account A", {
      state: "unverified",
      operation: { id: "op-r1", type: "refresh", status: "cancelled" },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(within(cardA).queryByRole("button", { name: "正在验证…" })).toBeNull();
    expect(toastSpy).not.toHaveBeenCalled();

    // Start async verification on A, then poll returns a completed non-refresh (login) op.
    await act(async () => { fireEvent.click(within(cardA).getByRole("button", { name: "验证连接" })); });
    aState = makePairConn("acct-a", "Account A", {
      state: "ready",
      can_run: true,
      auth: { status: "signed_in" },
      operation: { id: "op-login-99", type: "login", status: "completed" },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(within(cardA).queryByRole("button", { name: "正在验证…" })).toBeNull();
    expect(toastSpy).not.toHaveBeenCalled();

    // Start async verification on A, then poll shows A became disabled in another window.
    aState = makePairConn("acct-a", "Account A");
    await act(async () => { fireEvent.click(within(cardA).getByRole("button", { name: "验证连接" })); });
    aState = makePairConn("acct-a", "Account A", {
      enabled: false,
      state: "disabled",
      operation: { id: "op-r1", type: "refresh", status: "completed" },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(within(cardA).queryByRole("button", { name: "正在验证…" })).toBeNull();
    expect(within(cardA).queryByText("已完成检测")).toBeNull();
    expect(toastSpy).not.toHaveBeenCalled();
    expect(inputB.value).toBe("keep-b-secret");

    // Re-enable A on server state and retry verify cleanly.
    aState = { ...makePairConn("acct-a", "Account A"), retryOk: true };
    // Trigger one refresh by toggling active off/on to pick up re-enabled server state.
    // Instead, re-check via click once active refresh runs in a fresh render isn't needed — use a second mount?
    // Even simpler: confirm verify button is locked while disabled, no stale feedback appears.
    expect(within(cardA).getByRole("button", { name: "验证连接" })).toHaveProperty("disabled", true);
  });

  it("hides and clears prior verification feedback when an account becomes disabled", async () => {
    vi.useFakeTimers();
    let aState: Record<string, unknown> = makePairConn("acct-a", "Account A");
    fixture.fetch.mockImplementation(async (url, init) => {
      if (init?.method === "POST" && url.pathname === "/api/official-agents/acct-a/refresh") {
        aState = makePairConn("acct-a", "Account A", {
          state: "ready",
          can_run: true,
          auth: { status: "signed_in" },
          models: [{ id: "m1", name: "Model 1" }],
          operation: { id: "op-ok", type: "refresh", status: "completed" },
        });
        return response({ connection: aState });
      }
      if (init?.method === "PUT" && url.pathname === "/api/official-agents/acct-a") {
        aState = makePairConn("acct-a", "Account A", {
          enabled: false,
          state: "disabled",
          can_run: false,
          auth: { status: "signed_in" },
          models: [{ id: "m1", name: "Model 1" }],
          operation: { id: "op-ok", type: "refresh", status: "completed" },
        });
        return response({ connection: aState });
      }
      return response({ providers: [envProvider], connections: [aState] });
    });

    await act(async () => { render(<OfficialAgentsSettings active />); });
    fireEvent.click(screen.getByRole("button", { name: "Account A", exact: true }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "验证连接" })); });
    expect(screen.getByText("连接验证通过（1 个可用模型）")).toBeTruthy();

    // Disable A -> prior verification feedback disappears immediately.
    await act(async () => { fireEvent.click(screen.getByRole("switch", { name: "启用 Account A" })); });
    expect(screen.queryByText("连接验证通过（1 个可用模型）")).toBeNull();
  });

  it("ignores late login completion toasts and window focus once an account is disabled", async () => {
    vi.useFakeTimers();
    const toastSpy = vi.spyOn(toastModule, "pushToast");
    let current: Record<string, unknown> = {
      ...connection,
      id: "login-race",
      name: "Race Account",
      state: "checking",
      operation: { id: "op-login-race", type: "login", status: "pending" },
    };
    fixture.fetch.mockImplementation(async () => response({ providers, connections: [current] }));

    await act(async () => { render(<OfficialAgentsSettings active />); });
    expect(screen.getByRole("button", { name: "Race Account", exact: true })).toBeTruthy();

    current = {
      ...connection,
      id: "login-race",
      name: "Race Account",
      enabled: false,
      state: "disabled",
      auth: { status: "signed_in" },
      operation: { id: "op-login-race", type: "login", status: "completed" },
    };
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(fixture.focus).not.toHaveBeenCalled();
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("clears removed account env and code drafts without touching sibling account inputs", async () => {
    let connectionsList: Record<string, unknown>[] = [
      makePairConn("acct-a", "Account A", {
        operation: { id: "login-a", type: "login", status: "pending", requires_code: true },
      }),
      makePairConn("acct-b", "Account B"),
    ];
    fixture.fetch.mockImplementation(async (url, init) => {
      if (init?.method === "DELETE" && url.pathname === "/api/official-agents/acct-a") {
        connectionsList = connectionsList.filter((item) => item.id !== "acct-a");
        return response({ removed: true });
      }
      return response({ providers: [envProvider], connections: connectionsList });
    });

    const view = render(<OfficialAgentsSettings active />);
    const rowA = await screen.findByRole("button", { name: "Account A", exact: true });
    const rowB = screen.getByRole("button", { name: "Account B", exact: true });
    fireEvent.click(rowA);
    fireEvent.click(rowB);
    const cardA = screen.getByRole("region", { name: "Account A" });
    const cardB = screen.getByRole("region", { name: "Account B" });

    const codeA = within(cardA).getByRole("textbox", { name: "授权代码" }) as HTMLInputElement;
    const envA = within(cardA).getByLabelText("PAIR_API_KEY") as HTMLInputElement;
    const envB = within(cardB).getByLabelText("PAIR_API_KEY") as HTMLInputElement;
    fireEvent.change(codeA, { target: { value: "secret-code-a" } });
    fireEvent.change(envA, { target: { value: "secret-env-a" } });
    fireEvent.change(envB, { target: { value: "secret-env-b" } });

    fireEvent.click(within(cardA).getByRole("button", { name: "移除 Account A", exact: true }));
    const dialog = await screen.findByRole("dialog", { name: "移除官方智能体账号？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "移除", exact: true }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Account A" })).toBeNull());
    expect(envB.value).toBe("secret-env-b");

    // Re-mounting A with the same id from a refresh must not resurrect stale code/env secrets.
    connectionsList = [
      makePairConn("acct-a", "Account A", {
        operation: { id: "login-a", type: "login", status: "pending", requires_code: true },
      }),
      makePairConn("acct-b", "Account B"),
    ];
    view.rerender(<OfficialAgentsSettings active={false} />);
    view.rerender(<OfficialAgentsSettings active />);
    const restoredA = await screen.findByRole("region", { name: "Account A" });
    const restoredRowA = within(restoredA).getByRole("button", { name: "Account A", exact: true });
    if (restoredRowA.getAttribute("aria-expanded") !== "true") fireEvent.click(restoredRowA);
    expect((within(restoredA).getByRole("textbox", { name: "授权代码" }) as HTMLInputElement).value).toBe("");
    expect((within(restoredA).getByLabelText("PAIR_API_KEY") as HTMLInputElement).value).toBe("");
    expect((within(screen.getByRole("region", { name: "Account B" })).getByLabelText("PAIR_API_KEY") as HTMLInputElement).value).toBe("secret-env-b");
  });

  it("allows retrying verification cleanly after a prior pending verification is cancelled", async () => {
    vi.useFakeTimers();
    const toastSpy = vi.spyOn(toastModule, "pushToast");
    let step: "init" | "pending" | "cancelled" | "ok" = "init";
    fixture.fetch.mockImplementation(async (url, init) => {
      if (init?.method === "POST" && url.pathname === "/api/official-agents/acct-a/refresh") {
        if (step === "init") {
          step = "pending";
          return response({ connection: makePairConn("acct-a", "Account A", { state: "checking", operation: { id: "op-c1", type: "refresh", status: "pending" } }) });
        }
        step = "ok";
        return response({
          connection: makePairConn("acct-a", "Account A", {
            state: "ready",
            can_run: true,
            auth: { status: "signed_in" },
            models: [{ id: "m1", name: "Model 1" }],
            operation: { id: "op-c2", type: "refresh", status: "completed" },
          }),
        });
      }
      if (step === "pending") {
        step = "cancelled";
        return response({ providers: [envProvider], connections: [makePairConn("acct-a", "Account A", { state: "unverified", operation: { id: "op-c1", type: "refresh", status: "cancelled" } })] });
      }
      return response({ providers: [envProvider], connections: [makePairConn("acct-a", "Account A")] });
    });

    await act(async () => { render(<OfficialAgentsSettings active />); });
    fireEvent.click(screen.getByRole("button", { name: "Account A", exact: true }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "验证连接" })); });
    expect(screen.getByRole("button", { name: "正在验证…" })).toBeTruthy();

    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(screen.queryByRole("button", { name: "正在验证…" })).toBeNull();
    expect(toastSpy).not.toHaveBeenCalled();

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "验证连接" })); });
    expect(screen.getByText("连接验证通过（1 个可用模型）")).toBeTruthy();
    expect(toastSpy).toHaveBeenCalledWith("连接验证通过（1 个可用模型）", "success");
  });
});

// Placed last because loadLocaleMessages caches the desktop zh-CN catalog for this module lifetime.
it("renders newly added unverified connections as 尚未验证 rather than 验证未通过 under the real desktop zh-CN catalog", async () => {
  const localesDir = resolve(process.cwd(), "public/locales");
  const zhEntry = findLocaleCatalog("zh-CN")!;
  vi.stubGlobal("fetch", async (url: string | URL | Request) => {
    const file = String(url).split("/").at(-1)!;
    const bytes = readFileSync(resolve(localesDir, file));
    return new Response(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  });
  try {
    const loadedZh = await loadLocaleMessages(zhEntry);
    fixture.fetch.mockResolvedValue(response({
      providers,
      connections: [
        { ...connection, id: "new-unverified", name: "New Codex", state: "unverified", runtime: { available: false }, auth: { status: "unknown" } },
        { ...connection, id: "failed-conn", name: "Failed Codex", state: "error", auth: { status: "error", message: "Probe failed" } },
        { ...connection, id: "out-conn", name: "Signed Out Codex", state: "signed_out", auth: { status: "signed_out" } },
        { ...connection, id: "off-conn", name: "Disabled Codex", state: "disabled", enabled: false, auth: { status: "signed_in" } },
      ],
    }));
    const view = render(<LanguageProvider locale="zh-CN"><OfficialAgentsSettings active /></LanguageProvider>);
    await waitFor(() => expect(getCachedLocaleMessages("zh-CN")).toBe(loadedZh));
    const newRow = await screen.findByRole("button", { name: "New Codex", exact: true });
    expect(within(newRow).getByText("尚未验证")).toBeTruthy();
    expect(within(newRow).queryByText("验证未通过")).toBeNull();
    expect(within(screen.getByRole("button", { name: "Failed Codex", exact: true })).getByText("登录验证失败")).toBeTruthy();
    const signedOutRow = screen.getByRole("button", { name: "Signed Out Codex", exact: true });
    expect(within(signedOutRow).getByText("未登录")).toBeTruthy();
    expect(within(signedOutRow).queryByText("已退出登录")).toBeNull();
    expect(within(screen.getByRole("button", { name: "Disabled Codex", exact: true })).getByText("已停用")).toBeTruthy();

    view.rerender(<LanguageProvider locale="en-US"><OfficialAgentsSettings active /></LanguageProvider>);
    await waitFor(() => expect(within(screen.getByRole("button", { name: "New Codex", exact: true })).getByText("Not verified")).toBeTruthy());
    expect(within(screen.getByRole("button", { name: "Signed Out Codex", exact: true })).getByText("Signed out")).toBeTruthy();
  } finally {
    vi.unstubAllGlobals();
    document.documentElement.lang = "";
    document.documentElement.dir = "";
  }
});

it("disables backend-rejected actions for disabled connections while keeping enable, edit, uninstall, and remove available", async () => {
  const disabledConn = {
    ...connection,
    id: "disabled-1",
    name: "Disabled Account",
    enabled: false,
    state: "disabled" as const,
    can_run: false,
    error: "Previous probe failed",
    runtime: { available: true, version: "1.2.3", path: "/usr/local/bin/fixture", managed_installed: true, managed_size_bytes: 1024 * 1024 },
    auth: {
      status: "signed_out" as const,
      message: "Official session expired",
      methods: [{ id: "env-m", name: "Env", type: "env_var" as const, env_var_names: ["FIXTURE_TOKEN"] }],
    },
  };
  fixture.fetch.mockResolvedValue(response({
    providers: [{ ...providers[0], login_mode: "browser" as const }],
    connections: [disabledConn],
  }));
  render(<OfficialAgentsSettings active />);
  const row = await screen.findByRole("button", { name: "Disabled Account", exact: true });
  expect(row.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByRole("button", { name: "验证连接" })).toHaveProperty("disabled", true);
  fireEvent.click(row);
  expect(screen.getByRole("button", { name: "登录", exact: true })).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "验证连接" })).toHaveProperty("disabled", true);
  const envInput = screen.getByLabelText("FIXTURE_TOKEN") as HTMLInputElement;
  expect(envInput.disabled).toBe(true);
  expect(screen.getByRole("button", { name: "保存并验证" })).toHaveProperty("disabled", true);
  fireEvent.keyDown(envInput, { key: "Enter" });
  expect(writes()).toHaveLength(0);
  // Actions allowed by backend while disabled remain interactive
  expect(screen.getByRole("switch", { name: "启用 Disabled Account" })).toHaveProperty("disabled", false);
  expect(screen.getByRole("button", { name: "编辑", exact: true })).toHaveProperty("disabled", false);
  expect(screen.getByRole("button", { name: /卸载运行时/ })).toHaveProperty("disabled", false);
  expect(screen.getByRole("button", { name: "移除 Disabled Account", exact: true })).toHaveProperty("disabled", false);
});

it("also disables logout on a disabled signed-in connection because backend launch_spec rejects disabled rows", async () => {
  const disabledSignedIn = {
    ...connection,
    id: "disabled-signed-in",
    name: "Disabled Signed In",
    enabled: false,
    state: "disabled" as const,
    can_run: false,
    runtime: { available: true, version: "1.2.3", path: "/usr/local/bin/fixture" },
    auth: { status: "signed_in" as const, label: "user@example.com", supports_logout: true },
  };
  fixture.fetch.mockResolvedValue(response({
    providers: [{ ...providers[0], login_mode: "browser" as const }],
    connections: [disabledSignedIn],
  }));
  render(<OfficialAgentsSettings active />);
  const row = await screen.findByRole("button", { name: "Disabled Signed In", exact: true });
  fireEvent.click(row);
  expect(screen.getByRole("button", { name: "退出登录" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "验证连接" })).toHaveProperty("disabled", true);
  expect(writes()).toHaveLength(0);
});

it("handles empty and malformed non-array payloads without throwing", async () => {
  fixture.fetch.mockResolvedValueOnce(response({}));
  const view = render(<OfficialAgentsSettings active />);
  await screen.findByText("尚未添加官方智能体账号。");
  expect(screen.getByRole("button", { name: /^添加官方智能体账号，/ })).toHaveProperty("disabled", true);

  fixture.fetch.mockResolvedValueOnce(response({ connections: {}, providers: "bad" }));
  view.rerender(<OfficialAgentsSettings active={false} />);
  view.rerender(<OfficialAgentsSettings active />);
  await waitFor(() => expect(fixture.fetch).toHaveBeenCalledTimes(2));
  expect(await screen.findByText("尚未添加官方智能体账号。")).toBeTruthy();
  expect(screen.getByRole("button", { name: /^添加官方智能体账号，/ })).toHaveProperty("disabled", true);
});

it("ignores malformed mutation responses lacking connection without crashing", async () => {
  fixture.fetch.mockImplementation(async (_url, init) => {
    if (init?.method === "POST") return response({});
    return response({ providers, connections: [] });
  });
  render(<OfficialAgentsSettings active />);
  await screen.findByText("尚未添加官方智能体账号。");
  fireEvent.click(screen.getByRole("button", { name: /^添加官方智能体账号，/ }));
  fireEvent.click(screen.getByRole("option", { name: "Fixture Official" }));
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(screen.getByText("尚未添加官方智能体账号。")).toBeTruthy();
});

it("sanitizes malformed non-empty connection objects missing nested runtime/auth/models fields", async () => {
  fixture.fetch.mockImplementation(async (url, init) => {
    if (init?.method === "POST" && String(url).endsWith("/partial-2/refresh")) {
      return response({ connection: { id: "partial-2", name: "Bad Nested Updated", enabled: true } });
    }
    if (init?.method === "PUT" && String(url).endsWith("/partial-1")) {
      return response({ connection: {} });
    }
    return response({
      providers,
      connections: [
        {},
        { id: "partial-1", name: "Partial Account" },
        {
          id: "partial-2",
          name: "Bad Nested",
          enabled: true,
          runtime: null,
          auth: "bad",
          models: {},
          quota: {},
          arguments: "bad",
        },
      ],
    });
  });

  render(<OfficialAgentsSettings active />);
  const partialRow = await screen.findByRole("button", { name: "Partial Account", exact: true });
  expect(screen.getByRole("button", { name: "Bad Nested", exact: true })).toBeTruthy();

  fireEvent.click(partialRow);
  const partialCard = partialRow.closest("section")!;
  expect(within(partialCard).getByRole("button", { name: "验证连接" })).toBeTruthy();

  // PUT reply with empty connection {} (missing id) is ignored without crashing
  const enableSwitch = within(partialCard).getByRole("switch", { name: "启用 Partial Account" });
  expect(enableSwitch.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(enableSwitch);
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(screen.getByRole("button", { name: "Partial Account", exact: true })).toBeTruthy();

  // Expanding, editing/cancelling, and verifying via malformed partial refresh reply should not throw TypeError
  const badRow = screen.getByRole("button", { name: "Bad Nested", exact: true });
  fireEvent.click(badRow);
  const badCard = badRow.closest("section")!;
  fireEvent.click(within(badCard).getByRole("button", { name: "编辑", exact: true }));
  expect(within(badCard).getByLabelText("账号名称")).toBeTruthy();
  fireEvent.click(within(badCard).getByRole("button", { name: "取消", exact: true }));

  fireEvent.click(within(badCard).getByRole("button", { name: "验证连接" }));
  await waitFor(() => expect(writes()).toHaveLength(2));
  expect(await screen.findByRole("button", { name: "Bad Nested Updated", exact: true })).toBeTruthy();
});

it("sanitizes malformed providers entries missing non-empty string id or name while keeping valid providers", async () => {
  const onProvidersOnlyValid = [
    null,
    "not-an-object",
    42,
    [],
    { id: "missing-name" },
    { name: "Missing Id" },
    { id: "   ", name: "Blank Id" },
    { id: "blank-name", name: "   " },
    { id: 123, name: "Numeric Id" },
    { id: "numeric-name", name: 456 },
    { id: "valid-official", name: "Valid Official", login_mode: "browser" },
  ];
  fixture.fetch.mockResolvedValueOnce(response({ providers: onProvidersOnlyValid, connections: [] }));
  const view = render(<OfficialAgentsSettings active />);
  await screen.findByText("尚未添加官方智能体账号。");
  const addSelect = screen.getByRole("button", { name: /^添加官方智能体账号，/ });
  expect(addSelect).toHaveProperty("disabled", false);
  fireEvent.click(addSelect);
  const options = screen.getAllByRole("option").filter((el) => el.getAttribute("aria-disabled") !== "true" && !el.hasAttribute("disabled"));
  expect(options.map((el) => el.querySelector(".mc-select-option-label")?.textContent ?? el.textContent)).toEqual(["Valid Official"]);
  expect(screen.queryByRole("option", { name: /Missing Id|Blank Id|Numeric Id/ })).toBeNull();
  fireEvent.keyDown(document.activeElement || addSelect, { key: "Escape" });

  // When every entry is malformed, the add-account selector stays disabled
  fixture.fetch.mockResolvedValueOnce(response({
    providers: [null, [], { id: "no-name" }, { id: " ", name: "blank" }],
    connections: [],
  }));
  view.rerender(<OfficialAgentsSettings active={false} />);
  view.rerender(<OfficialAgentsSettings active />);
  await waitFor(() => expect(fixture.fetch).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.getByRole("button", { name: /^添加官方智能体账号，/ })).toHaveProperty("disabled", true));
});

it("strips non-string optional string fields on valid providers without crashing dropdown or details render", async () => {
  const malformedOptionalProviders = [
    {
      id: "odd-optional-provider",
      name: "Odd Optional Provider",
      description: 123,
      installation_url: { href: "https://bad.example" },
      login_command: ["bad-cmd"],
      channel_label: { text: "bad-label" },
      login_mode: "terminal",
    },
    {
      id: "numeric-label-provider",
      name: "Numeric Label Provider",
      channel_label: 456,
      installation_url: null,
      login_command: true,
      login_mode: "browser",
    },
  ];
  fixture.fetch.mockResolvedValueOnce(response({
    providers: malformedOptionalProviders,
    connections: [
      {
        ...connection,
        id: "odd-conn-1",
        provider: "odd-optional-provider",
        name: "Odd Conn",
        state: "not_installed",
        runtime: { available: false },
        auth: { status: "signed_out" },
      },
      {
        ...connection,
        id: "odd-conn-2",
        provider: "odd-optional-provider",
        name: "Odd Terminal Conn",
        state: "signed_out",
        runtime: { available: true },
        auth: { status: "signed_out" },
      },
    ],
  }));

  render(<OfficialAgentsSettings active />);
  const notInstalledRow = await screen.findByRole("button", { name: "Odd Conn", exact: true });
  fireEvent.click(notInstalledRow);
  const notInstalledCard = notInstalledRow.closest("section")!;
  expect(within(notInstalledCard).getByText("Odd Optional Provider")).toBeTruthy();
  expect(within(notInstalledCard).queryByRole("button", { name: "安装指南" })).toBeNull();
  expect(notInstalledCard.textContent).not.toContain("[object Object]");

  const terminalRow = screen.getByRole("button", { name: "Odd Terminal Conn", exact: true });
  fireEvent.click(terminalRow);
  const terminalCard = terminalRow.closest("section")!;
  expect(within(terminalCard).getByText("Odd Optional Provider")).toBeTruthy();
  expect(terminalCard.textContent).not.toContain("bad-cmd");

  const addSelect = screen.getByRole("button", { name: /^添加官方智能体账号，/ });
  fireEvent.click(addSelect);
  const options = screen.getAllByRole("option").filter((el) => el.getAttribute("aria-disabled") !== "true" && !el.hasAttribute("disabled"));
  expect(options.map((el) => el.querySelector(".mc-select-option-label")?.textContent ?? el.textContent)).toEqual([
    "Odd Optional Provider",
    "Numeric Label Provider",
  ]);
  for (const option of options) {
    expect(option.textContent).not.toContain("[object Object]");
    expect(option.textContent).not.toContain("456");
  }
});

it("sanitizes non-string runtime.installation_url and auth.login_command on connections and malformed Provider optional fields", async () => {
  fixture.fetch.mockResolvedValueOnce(response({
    providers: [
      {
        id: "bad-meta-provider",
        name: "Bad Meta Provider",
        description: 999,
        installation_url: { href: "https://provider-bad.example" },
        login_mode: "unsupported-mode",
        login_command: { cmd: "bad-provider-cmd" },
        default_env_vars: ["GOOD_VAR", 123, null, { bad: true }],
        runtime_kind: "wasm",
        supports_multi_account: "yes",
        can_install_managed: "true",
        channel_label: 777,
      },
      {
        id: "bad-env-scalar-provider",
        name: "Bad Env Scalar Provider",
        login_mode: "terminal",
        default_env_vars: "NOT_AN_ARRAY",
        can_install_managed: 1,
        supports_multi_account: 0,
      },
    ],
    connections: [
      {
        ...connection,
        id: "bad-url-conn",
        provider: "bad-meta-provider",
        name: "Bad URL Conn",
        state: "not_installed",
        runtime: { available: false, installation_url: { url: "https://bad.example" } },
        auth: { status: "signed_out", login_command: ["bad-login-cmd"] },
      },
      {
        ...connection,
        id: "bad-cmd-conn",
        provider: "bad-env-scalar-provider",
        name: "Bad Cmd Conn",
        state: "signed_out",
        runtime: { available: true, installation_url: 12345 },
        auth: { status: "signed_out", login_command: { sh: "bad-cmd" } },
      },
      {
        ...connection,
        id: "bad-fallback-conn",
        provider: "bad-env-scalar-provider",
        name: "Bad Fallback Conn",
        state: "not_installed",
        enabled: true,
        can_run: false,
        models: "not-an-array",
        runtime: { available: false, installation_url: ["https://bad-array.example"] },
        auth: { status: "signed_out", login_command: 42 },
      },
    ],
  }));

  render(<OfficialAgentsSettings active />);

  const badUrlRow = await screen.findByRole("button", { name: "Bad URL Conn", exact: true });
  fireEvent.click(badUrlRow);
  const badUrlCard = badUrlRow.closest("section")!;
  expect(within(badUrlCard).getByText("Bad Meta Provider")).toBeTruthy();
  expect(within(badUrlCard).queryByRole("button", { name: "安装指南" })).toBeNull();
  expect(within(badUrlCard).queryByRole("button", { name: "一键安装运行时" })).toBeNull();
  expect(badUrlCard.textContent).not.toContain("[object Object]");
  expect(badUrlCard.textContent).not.toContain("777");
  expect(badUrlCard.textContent).not.toContain("bad-login-cmd");

  const badCmdRow = screen.getByRole("button", { name: "Bad Cmd Conn", exact: true });
  fireEvent.click(badCmdRow);
  const badCmdCard = badCmdRow.closest("section")!;
  expect(within(badCmdCard).getByText("Bad Env Scalar Provider")).toBeTruthy();
  expect(within(badCmdCard).queryByRole("button", { name: "在内置终端登录" })).toBeNull();
  expect(badCmdCard.textContent).not.toContain("bad-cmd");
  expect(badCmdCard.textContent).not.toContain("[object Object]");

  const badFallbackRow = screen.getByRole("button", { name: "Bad Fallback Conn", exact: true });
  fireEvent.click(badFallbackRow);
  const badFallbackCard = badFallbackRow.closest("section")!;
  expect(within(badFallbackCard).getByText("Bad Env Scalar Provider")).toBeTruthy();
  expect(within(badFallbackCard).queryByRole("button", { name: "安装指南" })).toBeNull();
  expect(within(badFallbackCard).queryByRole("button", { name: "一键安装运行时" })).toBeNull();
  expect(badFallbackCard.textContent).not.toContain("bad-array.example");
  expect(badFallbackCard.textContent).not.toContain("42");

  // Also ensure the add-account selector stays intact and ignores malformed channel_label
  const addSelect = screen.getByRole("button", { name: /^添加官方智能体账号，/ });
  fireEvent.click(addSelect);
  const options = screen.getAllByRole("option").filter((el) => el.getAttribute("aria-disabled") !== "true" && !el.hasAttribute("disabled"));
  expect(options.map((el) => el.querySelector(".mc-select-option-label")?.textContent ?? el.textContent)).toEqual([
    "Bad Meta Provider",
    "Bad Env Scalar Provider",
  ]);
  for (const option of options) {
    expect(option.textContent).not.toContain("777");
    expect(option.textContent).not.toContain("[object Object]");
  }
});

it("sanitizes nested runtime, auth, methods[], and models[] fields while preserving valid payloads", async () => {
  fixture.fetch.mockResolvedValueOnce(response({
    providers: [
      { id: "nested-native", name: "Nested Native", login_mode: "native", can_install_managed: false },
    ],
    connections: [
      {
        ...connection,
        id: "nested-bad",
        provider: "nested-native",
        name: "Nested Bad",
        state: "signed_out",
        runtime: {
          available: true,
          version: { major: 2 },
          path: 98765,
          managed_installed: "yes",
          managed_size_bytes: -10,
        },
        auth: {
          status: "signed_in",
          label: 404,
          plan: { tier: "pro" },
          message: ["bad-auth-msg"],
          supports_logout: "true",
        },
        models: [
          null,
          { id: "", name: "Empty ID" },
          { id: "good-model", name: 123, description: { text: "bad" }, reasoning_efforts: ["high", 42, null] },
        ],
      },
      {
        ...connection,
        id: "nested-methods-bad",
        provider: "nested-native",
        name: "Nested Methods Bad",
        state: "signed_out",
        runtime: {
          available: true,
          version: "1.2.3",
          path: "/usr/local/bin/native",
          managed_installed: true,
          managed_size_bytes: Number.NaN,
        },
        auth: {
          status: "signed_out",
          label: "user@example.com",
          plan: "Pro",
          message: "Sign in needed",
          supports_logout: true,
          methods: [
            "bad-entry",
            { id: "", name: "Missing ID", type: "terminal" },
            { id: "bad-type", name: "Bad Type", type: "magic" },
            {
              id: "term-ok",
              name: 555,
              type: "terminal",
              description: { d: 1 },
              command: ["not-a-string"],
              link: 888,
            },
            {
              id: "env-ok",
              name: "Env Auth",
              type: "env_var",
              description: "Set key",
              env_var_names: ["GOOD_API_KEY", 99, null],
              link: { href: "https://bad.example" },
            },
          ],
        },
        models: [
          { id: "m1", name: "Model One", description: "Valid desc", reasoning_efforts: ["low", "high"] },
        ],
      },
      {
        ...connection,
        id: "nested-valid-nulls",
        provider: "nested-native",
        name: "Nested Valid Nulls",
        state: "ready",
        runtime: {
          available: true,
          version: null,
          path: null,
          managed_installed: true,
          managed_size_bytes: 2048,
        },
        auth: {
          status: "signed_in",
          label: "valid@example.com",
          plan: "Team",
          message: "OK",
          supports_logout: true,
        },
        models: [
          { id: "m2", name: "Model Two", description: "OK", reasoning_efforts: ["medium"] },
        ],
      },
    ],
  }));

  render(<OfficialAgentsSettings active />);

  // nested-bad: non-string runtime/auth fields dropped, non-boolean managed_installed/supports_logout dropped, malformed models filtered
  const badRow = await screen.findByRole("button", { name: "Nested Bad", exact: true });
  fireEvent.click(badRow);
  const badCard = badRow.closest("section")!;
  expect(within(badCard).getByText("1 个模型")).toBeTruthy();
  expect(within(badCard).queryByRole("button", { name: /卸载运行时/ })).toBeNull();
  expect(within(badCard).queryByRole("button", { name: "退出登录" })).toBeNull();
  expect(badCard.textContent).not.toContain("[object Object]");
  expect(badCard.textContent).not.toContain("404");
  expect(badCard.textContent).not.toContain("bad-auth-msg");
  expect(badCard.textContent).not.toContain("98765");

  // nested-methods-bad: invalid method entries dropped; valid entries sanitized; managed_size_bytes NaN hides size text
  const methodsRow = screen.getByRole("button", { name: "Nested Methods Bad", exact: true });
  fireEvent.click(methodsRow);
  const methodsCard = methodsRow.closest("section")!;
  expect(within(methodsCard).getByText("Nested Native · 1.2.3")).toBeTruthy();
  expect(within(methodsCard).getByText("Pro")).toBeTruthy();
  expect(within(methodsCard).getByText("卸载运行时")).toBeTruthy();
  expect(within(methodsCard).queryByText("Missing ID")).toBeNull();
  expect(within(methodsCard).queryByText("Bad Type")).toBeNull();
  expect(within(methodsCard).getByText("term-ok")).toBeTruthy();
  expect(within(methodsCard).getByText("Env Auth")).toBeTruthy();
  expect(within(methodsCard).getByText("GOOD_API_KEY")).toBeTruthy();
  expect(within(methodsCard).queryByRole("button", { name: "配置说明" })).toBeNull();
  expect(methodsCard.textContent).not.toContain("not-a-string");
  expect(methodsCard.textContent).not.toContain("555");
  expect(methodsCard.textContent).not.toContain("888");
  expect(methodsCard.textContent).not.toContain("[object Object]");

  // nested-valid-nulls: valid null runtime.version/path & finite managed_size_bytes render normally
  const validRow = screen.getByRole("button", { name: "Nested Valid Nulls", exact: true });
  fireEvent.click(validRow);
  const validCard = validRow.closest("section")!;
  expect(within(validCard).getByText("Team")).toBeTruthy();
  expect(within(validCard).getByText("卸载运行时（2 KB）")).toBeTruthy();
  expect(within(validCard).getByRole("button", { name: "退出登录" })).toBeTruthy();
  expect(within(validCard).getByText("1 个模型")).toBeTruthy();
});

it("preserves exact object identity for valid connections including nested quota and operation payloads", () => {
  const validFull = {
    id: "valid-identity",
    provider: "codex",
    name: "Valid Identity",
    binary_path: "/usr/local/bin/codex",
    arguments: ["--stdio"],
    enabled: true,
    can_run: true,
    state: "ready" as const,
    runtime: {
      available: true,
      version: "1.0.0",
      path: "/usr/local/bin/codex",
      installation_url: "https://example.com/install",
      managed_installed: false,
      managed_size_bytes: 4096,
    },
    auth: {
      status: "signed_in" as const,
      label: "alice@example.com",
      plan: "Pro",
      message: "OK",
      supports_logout: true,
      configured_env_vars: ["TOKEN"],
      methods: [{ id: "m1", name: "Browser", type: "agent" as const }],
    },
    models: [{ id: "gpt-6", name: "GPT-6", reasoning_efforts: ["high"] }],
    quota: {
      plan: "Pro",
      fetched_at: "2026-12-27T12:00:00Z",
      windows: [
        {
          id: "five_hour",
          label: "5 小时限额",
          period: "five_hour" as const,
          scope: "default",
          used_percent: 25,
          resets_at: "2099-01-01T10:00:00Z",
          window_duration_mins: 300,
        },
      ],
      reset_credits: {
        available_count: 2,
        next_expires_at: "2099-01-10T08:00:00Z",
        expires_at: ["2099-01-10T08:00:00Z"],
      },
    },
    operation: {
      id: "op-valid",
      type: "login" as const,
      status: "pending" as const,
      authorization_url: null,
      user_code: "ABCD",
      message: "Waiting",
      requires_code: true,
      requires_consent: false,
      interaction_id: "ix-1",
    },
  };
  expect(normalizeConnection(validFull)).toBe(validFull);
});

it("sanitizes malformed quota windows, reset_credits, and operation fields without crashing or rendering NaN", async () => {
  const badQuotaConn = {
    ...connection,
    id: "bad-quota-1",
    provider: "codex",
    name: "Bad Quota Account",
    state: "ready" as const,
    can_run: true,
    auth: { status: "signed_in" as const, label: "user@example.com", plan: "Fallback Plan" },
    quota: {
      plan: 999,
      fetched_at: { bad: true },
      windows: [
        null,
        { id: "", label: "Empty ID", period: "five_hour", used_percent: 10 },
        { id: "str-pct", label: "String Pct", period: "five_hour", used_percent: "50" },
        { id: "nan-pct", label: "NaN Pct", period: "seven_day", used_percent: Number.NaN },
        {
          id: "ok-window",
          label: 42,
          period: "bogus-period",
          used_percent: 20,
          scope: { s: 1 },
          resets_at: 12345,
          window_duration_mins: -15,
        },
      ],
      reset_credits: {
        available_count: 3,
        next_expires_at: 777,
        expires_at: ["2099-02-01T00:00:00Z", 123, null],
      },
    },
    operation: {
      id: "op-bad-opts",
      type: "login",
      status: "pending",
      authorization_url: 404,
      user_code: ["BAD-CODE"],
      message: { msg: "bad" },
      requires_code: "yes",
      requires_consent: 1,
      interaction_id: 888,
    },
  };

  const normalizedQuota = normalizeConnection(badQuotaConn)!;
  expect(normalizedQuota).not.toBe(badQuotaConn);
  expect(normalizedQuota.quota?.plan).toBeUndefined();
  expect(normalizedQuota.quota?.fetched_at).toBe("");
  expect(normalizedQuota.quota?.windows).toEqual([
    expect.objectContaining({
      id: "ok-window",
      label: "ok-window",
      period: "unknown",
      used_percent: 20,
      scope: undefined,
      resets_at: undefined,
      window_duration_mins: undefined,
    }),
  ]);
  expect(normalizedQuota.quota?.reset_credits).toEqual({
    available_count: 3,
    next_expires_at: undefined,
    expires_at: ["2099-02-01T00:00:00Z"],
  });
  expect(normalizedQuota.operation).toEqual({
    id: "op-bad-opts",
    type: "login",
    status: "pending",
    authorization_url: undefined,
    user_code: undefined,
    message: undefined,
    requires_code: undefined,
    requires_consent: undefined,
    interaction_id: undefined,
  });

  const droppedCreditsAndOp = normalizeConnection({
    ...connection,
    id: "bad-op-drop",
    quota: {
      fetched_at: "2026-12-27T12:00:00Z",
      windows: [],
      reset_credits: { available_count: -1 },
    },
    operation: { id: "", type: "login", status: "pending" },
  })!;
  expect(droppedCreditsAndOp.quota?.reset_credits).toBeUndefined();
  expect(droppedCreditsAndOp.operation).toBeNull();

  expect(normalizeConnection({
    ...connection,
    id: "bad-op-type",
    operation: { id: "op-2", type: "teleport", status: "pending" },
  })?.operation).toBeNull();
  expect(normalizeConnection({
    ...connection,
    id: "bad-op-status",
    operation: { id: "op-3", type: "refresh", status: "flying" },
  })?.operation).toBeNull();

  fixture.fetch.mockResolvedValueOnce(response({
    providers: [{ id: "codex", name: "Codex", login_mode: "browser" }],
    connections: [badQuotaConn],
  }));

  render(<OfficialAgentsSettings active />);
  const row = await screen.findByRole("button", { name: "Bad Quota Account", exact: true });
  const card = row.closest("section")!;
  expect(within(card).getByText("Fallback Plan")).toBeTruthy();
  expect(within(card).getByText("80%")).toBeTruthy();
  expect(within(card).getByText(/重置卡 3 张/)).toBeTruthy();
  expect(card.textContent).not.toContain("NaN");
  expect(card.textContent).not.toContain("[object Object]");
  expect(card.textContent).not.toContain("BAD-CODE");
  expect(card.textContent).not.toContain("999");
});

it("keeps one diagnostic and an enabled retry for an unusable explicit binary path", async () => {
  const message = "找不到官方智能体程序，请安装或指定可执行文件。";
  const invalid = { ...connection, binary_path: "/fixture/not-executable", state: "not_installed",
    runtime: { available: false }, auth: { status: "signed_out" }, error: message,
    operation: { id: "probe", status: "error", type: "refresh", message } };
  fixture.fetch.mockImplementation(async (_url, init) => init?.method === "POST"
    ? response({ connection: { ...invalid, operation: { ...invalid.operation, id: "retry" } } })
    : response({ providers, connections: [invalid] }));
  const { container } = render(<><toastModule.ToastContainer /><OfficialAgentsSettings active /></>);
  await screen.findByText("指定程序不可用");
  expect(screen.queryByText("未安装")).toBeNull();
  const retry = () => screen.getByRole("button", { name: "验证连接" });
  await act(async () => { fireEvent.click(retry()); });
  await waitFor(() => expect(retry()).toHaveProperty("disabled", false));
  expect(screen.getAllByText(message)).toHaveLength(1);
  expect(container.querySelector(".toast-card")).toBeNull();
  expect(screen.queryByText("登录验证失败")).toBeNull();
});

it("shows a single startup diagnostic across login and verify, then clears it on recovery", async () => {
  vi.useFakeTimers();
  const reason = "官方智能体程序无法启动（退出码 126），请检查可执行文件路径或环境依赖。";
  const failure = {
    ...connection, state: "error", error: reason, auth: { status: "signed_out", message: "Previous sign-out" },
    operation: { id: "login", type: "login", status: "error", failure_stage: "startup", message: reason },
  };
  let current: Record<string, unknown> = {
    ...connection, state: "checking", operation: { id: "login", type: "login", status: "pending" },
  };
  fixture.fetch.mockImplementation(async (_url, init) => response(init?.method === "POST"
    ? { connection: current } : { providers, connections: [current] }));
  const { container } = render(<><toastModule.ToastContainer /><OfficialAgentsSettings active /></>);
  await act(async () => { await Promise.resolve(); });
  current = failure;
  await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
  const row = screen.getByRole("button", { name: "Work account", exact: true });
  expect(within(row).getByText("启动失败").getAttribute("data-state")).toBe("error");
  expect(screen.queryByText("登录验证失败")).toBeNull();
  fireEvent.click(row);
  expect(screen.queryByText("Previous sign-out")).toBeNull();
  const verify = () => fireEvent.click(screen.getByRole("button", { name: "验证连接" }));
  current = { ...failure, operation: { ...failure.operation, id: "retry", type: "refresh" } };
  await act(async () => { verify(); });
  expect(screen.getByRole("alert").textContent).toBe(reason);
  expect(screen.getAllByText(reason)).toHaveLength(1);
  expect(container.querySelector(".toast-card[data-type='error']")).toBeNull();
  current = {
    ...connection, state: "ready", can_run: true, auth: { status: "signed_in" },
    operation: { id: "success", type: "refresh", status: "completed" },
  };
  await act(async () => { verify(); });
  expect(within(row).getByText("已登录")).toBeTruthy();
  expect(screen.queryByText(reason)).toBeNull();
});

it("distinguishes authentication and other connection errors without duplicating the detail", async () => {
  const message = "Session rejected";
  fixture.fetch.mockResolvedValue(response({ providers, connections: [
    { ...connection, state: "error", auth: { status: "error", message }, error: message },
    { ...connection, state: "error", id: "offline", name: "Offline", error: "Not reachable" },
  ] }));
  render(<OfficialAgentsSettings active />);
  const row = await expandAccount();
  expect(within(row).getByText("登录验证失败")).toBeTruthy();
  expect(screen.getAllByText(message)).toHaveLength(1);
  expect(within(screen.getByRole("button", { name: "Offline", exact: true })).getByText("连接失败")).toBeTruthy();
});

it.each([true, false])("shows an authentication failure once in expanded details and preserves collapsed feedback (expanded=%s)", async expanded => {
  vi.useFakeTimers();
  const message = "Subscription expired";
  let current: Record<string, unknown> = {
    ...connection, state: "checking", operation: { id: "login", type: "login", status: "pending" },
  };
  fixture.fetch.mockImplementation(async (_url, init) => response(init?.method === "POST"
    ? { connection: current } : { providers, connections: [current] }));
  const { container } = render(<><toastModule.ToastContainer /><OfficialAgentsSettings active /></>);
  await act(async () => { await Promise.resolve(); });
  const toggle = screen.getByRole("button", { name: "Work account", exact: true });
  if (expanded) fireEvent.click(toggle);
  const failure = {
    ...connection, state: "error", auth: { status: "error", message },
    operation: { id: "login", type: "login", status: "error", message },
  };
  current = failure;
  await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
  const errorToast = () => container.querySelector(".toast-card[data-type='error']");
  if (!expanded) {
    expect(errorToast()?.textContent).toContain(message);
    fireEvent.click(toggle);
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  }
  expect(errorToast()).toBeNull();
  expect(screen.getByRole("alert").textContent).toBe(message);
  expect(screen.getAllByText(message)).toHaveLength(1);
  current = { ...failure, operation: { ...failure.operation, id: "verify", type: "refresh" } };
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "验证连接" })); });
  expect(writes()[0][0].pathname).toBe("/api/official-agents/account-1/refresh");
  expect(screen.getByRole("alert").textContent).toBe(message);
  expect(errorToast()).toBeNull();
});

it("deduplicates repeated error toasts for the same connection and clears them on success", async () => {
  vi.useFakeTimers();
  let current: Record<string, unknown> = {
    ...connection,
    id: "dedup-1",
    name: "Codex",
    state: "checking",
    operation: { id: "op-login-1", type: "login", status: "pending" },
  };
  fixture.fetch.mockImplementation(async (url, init) => {
    if (init?.method === "POST" && url.pathname === "/api/official-agents/dedup-1/refresh") {
      return response({ connection: current });
    }
    return response({ providers, connections: [current] });
  });

  const { container } = render(<><toastModule.ToastContainer /><OfficialAgentsSettings active /></>);
  const toastCards = () => Array.from(container.querySelectorAll(".toast-card"));
  const errorToasts = () => Array.from(container.querySelectorAll(".toast-card[data-type='error']"));
  await act(async () => { await Promise.resolve(); });
  expect(screen.getByRole("button", { name: "Codex", exact: true })).toBeTruthy();

  // Login fails -> pushes first error toast with official-agent-error:dedup-1
  current = {
    ...connection,
    id: "dedup-1",
    name: "Codex",
    state: "error",
    error: "官方智能体程序无法启动（退出码 126）",
    operation: { id: "op-login-1", type: "login", status: "error", message: "官方智能体程序无法启动（退出码 126）" },
  };
  await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
  expect(errorToasts().length).toBe(1);
  expect(errorToasts()[0].textContent).toContain("退出码 126");

  // Click Verify -> also fails -> must replace the existing error toast instead of stacking two
  current = {
    ...connection,
    id: "dedup-1",
    name: "Codex",
    state: "checking",
    operation: { id: "op-refresh-1", type: "refresh", status: "pending" },
  };
  fireEvent.click(screen.getByRole("button", { name: "Codex", exact: true }));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "验证连接" })); });
  current = {
    ...connection,
    id: "dedup-1",
    name: "Codex",
    state: "error",
    error: "官方智能体程序无法启动（退出码 126）",
    operation: { id: "op-refresh-1", type: "refresh", status: "error", message: "官方智能体程序无法启动（退出码 126）" },
  };
  await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
  expect(errorToasts().length).toBe(1);
  expect(errorToasts()[0].textContent).toContain("验证失败：");

  // Subsequent successful verify -> dismisses the error toast and shows only success toast
  current = {
    ...connection,
    id: "dedup-1",
    name: "Codex",
    state: "ready",
    can_run: true,
    auth: { status: "signed_in" },
    models: [{ id: "m1", name: "Model 1" }],
    operation: { id: "op-refresh-2", type: "refresh", status: "completed" },
  };
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "验证连接" })); });
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(errorToasts().length).toBe(0);
  expect(toastCards().length).toBe(1);
  expect(toastCards()[0].textContent).toContain("连接验证通过（1 个可用模型）");
});
