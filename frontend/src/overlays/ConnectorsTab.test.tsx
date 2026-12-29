/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { useAppStore } from "../stores";
import { ConnectorsTab } from "./ConnectorsTab";
import { handlePeripheralEvent } from "../chat/peripheral-events";
import { normalizeInboundServerEvent } from "../protocol/server-event-validation";

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
});

const awaitCommandResult = vi.hoisted(() => vi.fn());
const pushToastMock = vi.hoisted(() => vi.fn());
const nativeSandbox = vi.hoisted(() => ({ desktop: vi.fn(), clearData: vi.fn(), openExternal: vi.fn(), wsSender: null as ((command: unknown) => boolean) | null, listeners: new Set<(data: unknown) => void>() }));

vi.mock("../desktop/runtime", async original => ({
  ...await original<typeof import("../desktop/runtime")>(), desktop: nativeSandbox.desktop, openExternal: nativeSandbox.openExternal,
}));

vi.mock("../protocol/ws-outbox", () => ({
  sendClientCommand: vi.fn(() => true),
  sendClientCommandAwaitResult: awaitCommandResult,
  getWebSocketSender: () => nativeSandbox.wsSender,
  commandResultSucceeded: (event: { level?: string }) => event.level !== "error" && event.level !== "failed",
  LONG_COMMAND_RESULT_TIMEOUT_MS: 300_000,
}));

vi.mock("../hooks/useWebSocket", () => ({ subscribeWebSocketEvents: (listener: (data: unknown) => void) => {
  nativeSandbox.listeners.add(listener);
  return () => { nativeSandbox.listeners.delete(listener); };
} }));

const oauthReceipt = (loginId: string, authorizationUrl = `http://127.0.0.1:38731/authorize?login=${loginId}`) => ({
  type: "command.result", command: "mcp.oauth.login", level: "info", message: "",
  data: { authorization_url: authorizationUrl, login_id: loginId, workspace_root: "C:/mcp-test-workspace" },
});
const deliverCompletion = (overrides: Record<string, unknown> = {}) => {
  const event = normalizeInboundServerEvent({ type: "mcp.oauth.login.completed", workspace_root: "C:/mcp-test-workspace",
    name: "needs-login", login_id: "login-current", success: true, error: null, ...overrides });
  expect(event).toBeTruthy();
  expect(handlePeripheralEvent(event!)).toBe(true);
  for (const listener of nativeSandbox.listeners) listener(event);
};

vi.mock("./ToastContainer", () => ({ pushToast: pushToastMock }));

describe("ConnectorsTab MCP lifecycle states", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nativeSandbox.wsSender = null;
    nativeSandbox.desktop.mockReturnValue(undefined);
    nativeSandbox.openExternal.mockReset().mockResolvedValue(true);
    awaitCommandResult.mockResolvedValue({ type: "command.result", command: "mcp.add", level: "info", message: "", data: {} });
    useAppStore.setState({
      conversationId: "mcp-test-owner",
      workingDirectory: "C:/mcp-test-workspace",
      marketplaceConnectors: [],
      mcpServers: [
        {
          name: "needs-login",
          status: "error",
          phase: "auth_required",
          authStatus: "not_logged_in",
          requiresUserAction: true,
          recoverable: false,
          lastError: "Authentication required",
        },
        { name: "down", status: "error", phase: "failed", lastError: "connection refused" },
        { name: "flaky", status: "reconnecting", phase: "reconnecting" },
      ],
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("uses the reported authentication capability and readonly configuration in the server rows", async () => {
    render(<ConnectorsTab />);
    await act(async () => {});
    expect(screen.queryByText("Authentication required")).toBeNull();
    expect(screen.getByRole("button", { name: "登录 needs-login" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "登录 down" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重启 down" })).toBeNull();
    expect(screen.getByRole("button", { name: "编辑 down" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("switch", { name: "停用 down" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "编辑 down" }));
    expect(screen.queryByRole("region", { name: "MCP 服务编辑器" })).toBeNull();
    expect(useAppStore.getState().mcpServers.find(server => server.name === "down")?.lastError).toBe("connection refused");
  });

  it("shows configured MCP services without a static marketplace", async () => {
    render(<ConnectorsTab />);
    await act(async () => {});

    expect(screen.getByRole("region", { name: "MCP 服务" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "服务名称" })).toBeNull();
    expect(screen.queryByRole("tablist", { name: "MCP 视图" })).toBeNull();
    expect(screen.queryByText(/^市场/)).toBeNull();
  });

  it("groups the backend's actual plugin identities with authentication-only controls", async () => {
    const event = normalizeInboundServerEvent({ type: "mcp_status", servers: [
      { name: "node_repl", status: "connected", source: "user", plugin_id: null, plugin_server_name: null },
      { name: "plugin:review@local:code-review", status: "error", source: "plugin:review@local",
        plugin_id: "review@local", plugin_server_name: "code-review", phase: "auth_required", auth_status: "not_logged_in", error: "actual plugin server error" },
      { name: "cua_repl", status: "connected", source: "builtin:cua_repl:local", plugin_id: "computer-use@local", plugin_server_name: "cua_repl" },
    ] });
    expect(event).toBeTruthy();
    expect(handlePeripheralEvent(event!)).toBe(true);
    render(<ConnectorsTab />);
    await act(async () => {});
    const servers = screen.getByRole("region", { name: "MCP 服务" });
    const plugins = screen.getByRole("region", { name: "来自插件" });
    expect(within(servers).getByText("node_repl")).toBeTruthy();
    expect(within(servers).queryByText("code-review")).toBeNull();
    expect(within(plugins).getByText("code-review")).toBeTruthy();
    expect(within(plugins).getByText("cua_repl")).toBeTruthy();
    expect(within(plugins).getByRole("button", { name: "登录 code-review" })).toBeTruthy();
    expect(within(plugins).queryByRole("button", { name: "编辑 code-review" })).toBeNull();
    expect(within(plugins).queryByRole("switch")).toBeNull();
    expect(useAppStore.getState().mcpServers.find(server => server.name === "plugin:review@local:code-review")?.lastError).toBe("actual plugin server error");
  });

  it("offers app data clearing only with its native sandbox and waits for its actual result", async () => {
    let complete!: () => void;
    nativeSandbox.clearData.mockImplementation(() => new Promise<void>(resolve => { complete = resolve; }));
    nativeSandbox.desktop.mockReturnValue({ mcpAppSandbox: { clearData: nativeSandbox.clearData } });
    render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "清除所有应用数据" }));
    expect(nativeSandbox.clearData).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "清除所有应用数据" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "清除所有应用数据" }).getAttribute("aria-busy")).toBe("true");
    expect(pushToastMock).not.toHaveBeenCalled();
    await act(async () => complete());
    expect(pushToastMock).toHaveBeenCalledWith("MCP 应用数据已清除", "success");
    expect(screen.getByRole("button", { name: "清除所有应用数据" })).toHaveProperty("disabled", false);
    expect(screen.getByRole("button", { name: "清除所有应用数据" }).getAttribute("aria-busy")).toBe("false");
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("preserves the real app data clearing failure and does not claim success", async () => {
    nativeSandbox.clearData.mockRejectedValueOnce(new Error("partition file busy"));
    nativeSandbox.desktop.mockReturnValue({ mcpAppSandbox: { clearData: nativeSandbox.clearData } });
    render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "清除所有应用数据" }));
    await waitFor(() => expect(pushToastMock).toHaveBeenCalledWith("无法清除 MCP 应用数据：partition file busy", "error"));
    expect(pushToastMock).toHaveBeenCalledTimes(1);
  });

  it("does not show an app data action in the browser without a native consumer", async () => {
    render(<ConnectorsTab />);
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "清除所有应用数据" })).toBeNull();
  });

  it("starts OAuth only from the explicit login action and waits for its URL request receipt", async () => {
    let finish!: (value: unknown) => void;
    awaitCommandResult.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    render(<ConnectorsTab />);
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "登录 needs-login" }));

    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({
      type: "mcp.oauth.login",
      name: "needs-login",
      conversation_id: "mcp-test-owner",
      workspace_root: "C:/mcp-test-workspace",
    }, "mcp.oauth.login", { timeoutMs: 300_000 }));
    expect(screen.getByRole("button", { name: "登录 needs-login" })).toHaveProperty("disabled", true);
    expect(screen.getByText("启动中…")).toBeTruthy();
    await act(async () => finish({ type: "command.result", command: "mcp.oauth.login", level: "error", message: "provider rejected login" }));
    expect(screen.getByRole("button", { name: "登录 needs-login" })).toHaveProperty("disabled", false);
    expect(useAppStore.getState().mcpServers.find(server => server.name === "needs-login")?.authStatus).toBe("not_logged_in");
    expect(pushToastMock.mock.calls.some(([message]) => String(message).includes("provider rejected login"))).toBe(true);
  });

  it("submits independent STDIO argument rows and the local process fields", async () => {
    useAppStore.setState({ mcpServers: [] });
    render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "添加服务" }));
    fireEvent.change(screen.getByRole("textbox", { name: "服务名称" }), { target: { value: "quoted" } });
    fireEvent.change(screen.getByRole("textbox", { name: "启动命令" }), { target: { value: "node" } });
    fireEvent.change(screen.getByRole("textbox", { name: "命令参数 1" }), { target: { value: "two words" } });
    fireEvent.click(screen.getByRole("button", { name: "添加参数" }));
    fireEvent.change(screen.getByRole("textbox", { name: "命令参数 2" }), { target: { value: '--path="C:\\Program Files\\tool"' } });
    fireEvent.change(screen.getByRole("textbox", { name: "环境变量名称" }), { target: { value: " TOKEN " } });
    fireEvent.change(screen.getByRole("textbox", { name: "TOKEN 的值" }), { target: { value: "local-secret" } });
    fireEvent.change(screen.getByRole("textbox", { name: "透传变量 1" }), { target: { value: "USERPROFILE" } });
    fireEvent.change(screen.getByRole("textbox", { name: "工作目录" }), { target: { value: "C:\\workspace" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({
      type: "mcp.add", name: "quoted", transport: "stdio", command: "node",
      conversation_id: "mcp-test-owner", workspace_root: "C:/mcp-test-workspace",
      args: ["two words", '--path="C:\\Program Files\\tool"'], env: { " TOKEN ": "local-secret" },
      env_vars: ["USERPROFILE"], cwd: "C:\\workspace", auto_start: true,
    }, "mcp.add", { timeoutMs: 300_000 }));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "服务名称" })).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "添加服务" }));
    expect(screen.getByRole("textbox", { name: "服务名称" })).toHaveProperty("value", "");
  });

  it("opens an independent editor on the parent request and returns without losing its draft", async () => {
    const onEditorChange = vi.fn();
    useAppStore.setState({ mcpServers: [{ name: "docs", status: "offline" }] });
    const { rerender } = render(<ConnectorsTab editorRequest={0} search="docs" onEditorChange={onEditorChange} />);
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "添加服务" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "搜索 MCP 服务器" })).toBeNull();
    rerender(<ConnectorsTab editorRequest={1} search="docs" onEditorChange={onEditorChange} />);
    expect(screen.getByRole("heading", { name: "连接到自定义 MCP" })).toBeTruthy();
    expect(screen.queryByText("docs")).toBeNull();
    expect(screen.queryByRole("switch", { name: "自动启动 MCP 服务" })).toBeNull();
    expect(screen.getByRole("button", { name: "STDIO" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.change(screen.getByRole("textbox", { name: "服务名称" }), { target: { value: "unfinished" } });
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    expect(screen.getByText("docs")).toBeTruthy();
    rerender(<ConnectorsTab editorRequest={2} search="docs" onEditorChange={onEditorChange} />);
    expect(screen.getByRole("textbox", { name: "服务名称" })).toHaveProperty("value", "unfinished");
    expect(onEditorChange.mock.calls.map(([open]) => open)).toEqual([false, true, false, true]);
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("opens the actual authorization URL immediately and reopens it while awaiting completion", async () => {
    let finish!: (value: unknown) => void;
    let finishOpen!: (opened: boolean) => void;
    nativeSandbox.openExternal.mockReturnValueOnce(new Promise(resolve => { finishOpen = resolve; }));
    awaitCommandResult.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "登录 needs-login" }));
    expect(screen.getByText("启动中…")).toBeTruthy();
    const receipt = oauthReceipt("login-current");
    await act(async () => finish(receipt));
    await waitFor(() => expect(nativeSandbox.openExternal).toHaveBeenCalledWith(receipt.data.authorization_url));
    expect(screen.queryByText("启动中…")).toBeNull();
    expect(screen.getByRole("button", { name: "登录 needs-login" })).toHaveProperty("disabled", false);
    expect(pushToastMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "登录 needs-login" }));
    await waitFor(() => expect(nativeSandbox.openExternal).toHaveBeenCalledTimes(2));
    expect(awaitCommandResult).toHaveBeenCalledTimes(1);
    await act(async () => finishOpen(true));
    act(() => deliverCompletion());
    act(() => useAppStore.setState({ mcpServers: [{ name: "needs-login", status: "connected", authStatus: "oauth" }] }));
    expect(screen.queryByRole("button", { name: "登录 needs-login" })).toBeNull();
    expect(pushToastMock).not.toHaveBeenCalled();
  });

  it("clears only the completed login URL after a real authorization failure and starts a new request", async () => {
    awaitCommandResult.mockResolvedValueOnce(oauthReceipt("login-current"));
    render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "登录 needs-login" }));
    await waitFor(() => expect(nativeSandbox.openExternal).toHaveBeenCalledTimes(1));
    act(() => deliverCompletion({ success: false, error: "Local MCP fixture denied authorization" }));
    const projection = normalizeInboundServerEvent({ type: "mcp_status", conversation_id: "mcp-test-owner", workspace_root: "C:/mcp-test-workspace",
      servers: [{ name: "needs-login", status: "error", auth_status: "not_logged_in", error: "Local MCP fixture denied authorization" }] });
    act(() => { handlePeripheralEvent(projection!); });
    expect(useAppStore.getState().mcpServers[0].lastError).toBe("Local MCP fixture denied authorization");
    const retry = oauthReceipt("login-retry");
    awaitCommandResult.mockResolvedValueOnce(retry);
    fireEvent.click(screen.getByRole("button", { name: "登录 needs-login" }));
    await waitFor(() => expect(awaitCommandResult).toHaveBeenCalledTimes(2));
    expect(nativeSandbox.openExternal).toHaveBeenLastCalledWith(retry.data.authorization_url);
  });

  it("ignores another workspace or earlier login completion when reopening the current URL", async () => {
    const receipt = oauthReceipt("login-current");
    awaitCommandResult.mockResolvedValueOnce(receipt);
    render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "登录 needs-login" }));
    await waitFor(() => expect(nativeSandbox.openExternal).toHaveBeenCalledTimes(1));
    act(() => {
      deliverCompletion({ workspace_root: "C:/another-workspace" });
      deliverCompletion({ login_id: "login-earlier", success: false, error: "earlier attempt cancelled" });
    });
    fireEvent.click(screen.getByRole("button", { name: "登录 needs-login" }));
    await waitFor(() => expect(nativeSandbox.openExternal).toHaveBeenCalledTimes(2));
    expect(nativeSandbox.openExternal).toHaveBeenLastCalledWith(receipt.data.authorization_url);
    expect(awaitCommandResult).toHaveBeenCalledTimes(1);
  });

  it("does not resurrect a completed URL when the startup receipt arrives after completion notifications", async () => {
    let finish!: (value: unknown) => void;
    awaitCommandResult.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "登录 needs-login" }));
    act(() => {
      deliverCompletion({ success: false, error: "Local MCP fixture denied authorization" });
      deliverCompletion({ login_id: "login-earlier", success: false, error: "earlier attempt cancelled" });
    });
    await act(async () => finish(oauthReceipt("login-current")));
    expect(screen.queryByText("启动中…")).toBeNull();
    expect(nativeSandbox.openExternal).not.toHaveBeenCalled();
    const retry = oauthReceipt("login-new");
    awaitCommandResult.mockResolvedValueOnce(retry);
    fireEvent.click(screen.getByRole("button", { name: "登录 needs-login" }));
    await waitFor(() => expect(awaitCommandResult).toHaveBeenCalledTimes(2));
    expect(nativeSandbox.openExternal).toHaveBeenCalledWith(retry.data.authorization_url);
  });

  it("reports the real browser-open failure without marking OAuth complete or retaining a failed URL", async () => {
    nativeSandbox.openExternal.mockResolvedValueOnce(false);
    awaitCommandResult.mockResolvedValueOnce(oauthReceipt("login-current"));
    render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "登录 needs-login" }));
    await waitFor(() => expect(pushToastMock.mock.calls.some(([message]) => String(message).includes("Unable to open the MCP authorization URL"))).toBe(true));
    expect(useAppStore.getState().mcpServers.find(server => server.name === "needs-login")?.authStatus).toBe("not_logged_in");
    expect(screen.getByRole("button", { name: "登录 needs-login" })).toHaveProperty("disabled", false);
    awaitCommandResult.mockResolvedValueOnce(oauthReceipt("login-new"));
    fireEvent.click(screen.getByRole("button", { name: "登录 needs-login" }));
    await waitFor(() => expect(awaitCommandResult).toHaveBeenCalledTimes(2));
  });

  it("keeps the new login URL when an earlier browser bridge later reports failure", async () => {
    let finishOpen!: (opened: boolean) => void;
    nativeSandbox.openExternal.mockReturnValueOnce(new Promise(resolve => { finishOpen = resolve; }));
    awaitCommandResult.mockResolvedValueOnce(oauthReceipt("login-current"));
    render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "登录 needs-login" }));
    await waitFor(() => expect(nativeSandbox.openExternal).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "登录 needs-login" })).toHaveProperty("disabled", false);
    act(() => deliverCompletion({ success: false, error: "Local MCP fixture denied authorization" }));
    const retry = oauthReceipt("login-new");
    awaitCommandResult.mockResolvedValueOnce(retry);
    fireEvent.click(screen.getByRole("button", { name: "登录 needs-login" }));
    await waitFor(() => expect(nativeSandbox.openExternal).toHaveBeenCalledTimes(2));
    await act(async () => finishOpen(false));
    expect(pushToastMock.mock.calls.some(([message]) => String(message).includes("Unable to open the MCP authorization URL"))).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "登录 needs-login" }));
    await waitFor(() => expect(nativeSandbox.openExternal).toHaveBeenCalledTimes(3));
    expect(nativeSandbox.openExternal).toHaveBeenLastCalledWith(retry.data.authorization_url);
    expect(awaitCommandResult).toHaveBeenCalledTimes(2);
  });

  it("keeps the editor open until the save receipt", async () => {
    let finish!: (value: unknown) => void;
    awaitCommandResult.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    useAppStore.setState({ mcpServers: [] });
    render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "添加服务" }));
    fireEvent.change(screen.getByRole("textbox", { name: "服务名称" }), { target: { value: "local-review" } });
    fireEvent.change(screen.getByRole("textbox", { name: "启动命令" }), { target: { value: "node" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(screen.getByRole("textbox", { name: "服务名称" })).toHaveProperty("value", "local-review");
    expect(screen.getByRole("button", { name: "正在保存…" })).toHaveProperty("disabled", true);
    await act(async () => finish({ type: "command.result", command: "mcp.add", level: "success", message: "saved", data: {} }));
    expect(screen.queryByRole("textbox", { name: "服务名称" })).toBeNull();
    expect(screen.getByRole("button", { name: "添加服务" })).toBeTruthy();
  });

  it("completes the saved MCP form while surfacing a runtime reload warning", async () => {
    awaitCommandResult.mockResolvedValueOnce({ type: "command.result", command: "mcp.add", level: "warning",
      message: "配置已保存，但运行时重载失败：actual reload error", data: { configuration_saved: true, runtime_applied: false, tool_availability: "next_turn" } });
    useAppStore.setState({ mcpServers: [] }); render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "添加服务" }));
    fireEvent.change(screen.getByRole("textbox", { name: "服务名称" }), { target: { value: "saved-server" } });
    fireEvent.change(screen.getByRole("textbox", { name: "启动命令" }), { target: { value: "node" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(pushToastMock).toHaveBeenCalledWith("配置已保存，但运行时重载失败：actual reload error", "warning"));
    expect(screen.queryByRole("textbox", { name: "服务名称" })).toBeNull();
    expect(pushToastMock.mock.calls.some(([, tone]) => tone === "success")).toBe(false);
  });

  it("preserves a newer edit when the previously submitted MCP configuration is saved with a warning", async () => {
    let finish!: (value: unknown) => void;
    awaitCommandResult.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    useAppStore.setState({ mcpServers: [] }); render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "添加服务" }));
    fireEvent.change(screen.getByRole("textbox", { name: "服务名称" }), { target: { value: "submitted-server" } });
    fireEvent.change(screen.getByRole("textbox", { name: "启动命令" }), { target: { value: "node" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    fireEvent.change(screen.getByRole("textbox", { name: "启动命令" }), { target: { value: "new-unsaved-command" } });
    await act(async () => finish({ type: "command.result", command: "mcp.add", level: "warning",
      message: "saved; runtime unavailable", data: { configuration_saved: true, runtime_applied: false } }));
    expect(screen.getByRole("textbox", { name: "启动命令" })).toHaveProperty("value", "new-unsaved-command");
    expect(pushToastMock).toHaveBeenCalledWith("saved; runtime unavailable", "warning");
  });

  it.each(["toggle", "remove"] as const)("shows the actual warning for MCP %s instead of a success toast", async action => {
    useAppStore.setState({ mcpServers: [{ name: "warning-server", status: "connected", phase: "connected", editable: true, autoStart: true }] });
    awaitCommandResult.mockResolvedValueOnce({ type: "command.result", command: `mcp.${action}`, level: "warning",
      message: `actual ${action} runtime warning`, data: { configuration_saved: true, runtime_applied: false } });
    render(<ConnectorsTab />);
    if (action === "toggle") fireEvent.click(screen.getByRole("switch", { name: "停用 warning-server" }));
    else {
      fireEvent.click(screen.getByRole("button", { name: "编辑 warning-server" }));
      fireEvent.click(screen.getByRole("button", { name: "卸载" }));
    }
    await waitFor(() => expect(pushToastMock).toHaveBeenCalledWith(`actual ${action} runtime warning`, "warning"));
    expect(pushToastMock.mock.calls.some(([, tone]) => tone === "success")).toBe(false);
  });

  it("does not reopen or notify on unrelated parent renders and preserves the hidden editor draft", async () => {
    useAppStore.setState({ mcpServers: [] });
    const changes = vi.fn();
    const { rerender } = render(<div><ConnectorsTab search="" editorRequest={0} onEditorChange={open => changes(open)} /></div>);
    await act(async () => {});
    expect(screen.queryByRole("textbox", { name: "服务名称" })).toBeNull();
    rerender(<div><ConnectorsTab search="changed" editorRequest={0} onEditorChange={open => changes(open)} /></div>);
    expect(changes.mock.calls).toEqual([[false]]);
    rerender(<div><ConnectorsTab search="changed" editorRequest={1} onEditorChange={open => changes(open)} /></div>);
    fireEvent.change(screen.getByRole("textbox", { name: "服务名称" }), { target: { value: "hidden-draft" } });
    rerender(<div hidden><ConnectorsTab search="another" editorRequest={1} onEditorChange={open => changes(open)} /></div>);
    rerender(<div><ConnectorsTab search="" editorRequest={1} onEditorChange={open => changes(open)} /></div>);
    expect(screen.getByRole("textbox", { name: "服务名称" })).toHaveProperty("value", "hidden-draft");
    expect(changes.mock.calls).toEqual([[false], [true]]);
  });

  it("preserves the execution environment and remote pass-through source when editing STDIO", async () => {
    useAppStore.setState({ mcpServers: [{
      name: "docs", status: "offline", transport: "stdio", command: "node", args: ["server.js"],
      cwd: "C:\\workspace", env: { TOKEN: "secret" }, envVars: [{ name: "REMOTE_TOKEN", source: "remote" }],
      environmentId: "remote-owner", autoStart: false, editable: true,
    }] });
    render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "编辑 docs" }));
    expect(screen.queryByRole("switch", { name: "自动启动 MCP 服务" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "添加参数" }));
    fireEvent.change(screen.getByRole("textbox", { name: "命令参数 2" }), { target: { value: "--updated" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({
      type: "mcp.update", original_name: "docs", name: "docs", transport: "stdio", command: "node", args: ["server.js", "--updated"],
      cwd: "C:\\workspace", env: { TOKEN: "secret" }, env_vars: [{ name: "REMOTE_TOKEN", source: "remote" }],
      environment_id: "remote-owner", auto_start: false, changed_fields: ["args"],
    }), "mcp.update", { timeoutMs: 300_000 }));
  });

  it.each(["sse", "ws"] as const)("preserves existing %s configuration without offering unsupported creation controls", async transport => {
    useAppStore.setState({ mcpServers: [{
      name: "legacy", status: "offline", transport, url: "https://mcp.example/legacy", editable: true,
      headers: { "X-Region": "cn" }, headersHelper: "node headers.js", autoStart: false,
      ...(transport === "sse" ? { oauth: { clientId: "client-1", callbackPort: 4545 } } : {}),
    }] });
    render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "编辑 legacy" }));
    expect(screen.queryByRole("combobox", { name: "传输方式" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "动态请求头助手" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "OAuth 客户端 ID" })).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "服务地址" }), { target: { value: "https://mcp.example/updated" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({
      type: "mcp.update", original_name: "legacy", name: "legacy", transport,
      url: "https://mcp.example/updated", headers: { "X-Region": "cn" }, auto_start: false, changed_fields: ["url"],
    }), "mcp.update", { timeoutMs: 300_000 }));
    const mutation = awaitCommandResult.mock.calls[0][0];
    expect(mutation).not.toHaveProperty("headers_helper");
    expect(mutation).not.toHaveProperty("oauth");
  });

  it("submits HTTP token and both header forms without STDIO fields", async () => {
    useAppStore.setState({ mcpServers: [] });
    render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "添加服务" }));
    fireEvent.change(screen.getByRole("textbox", { name: "服务名称" }), { target: { value: "modern-http" } });
    fireEvent.change(screen.getByRole("textbox", { name: "启动命令" }), { target: { value: "node" } });
    fireEvent.click(screen.getByRole("button", { name: "Streamable HTTP" }));
    fireEvent.change(screen.getByRole("textbox", { name: "服务地址" }), { target: { value: "https://mcp.example/mcp" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Bearer 令牌环境变量" }), { target: { value: "MCP_TOKEN" } });
    fireEvent.change(screen.getByRole("textbox", { name: "请求头名称" }), { target: { value: "X-Region" } });
    fireEvent.change(screen.getByRole("textbox", { name: "X-Region的值" }), { target: { value: "cn" } });
    fireEvent.change(screen.getByRole("textbox", { name: "环境变量请求头名称" }), { target: { value: "X-Tenant" } });
    fireEvent.change(screen.getByRole("textbox", { name: "X-Tenant的值" }), { target: { value: "TENANT_ID" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({
      type: "mcp.add", name: "modern-http", transport: "http", url: "https://mcp.example/mcp", auto_start: true,
      conversation_id: "mcp-test-owner", workspace_root: "C:/mcp-test-workspace",
      bearer_token_env_var: "MCP_TOKEN", headers: { "X-Region": "cn" }, env_http_headers: { "X-Tenant": "TENANT_ID" },
    }, "mcp.add", { timeoutMs: 300_000 }));
  });

  it("clears configured credential fields and cwd through the backend deletion contract", async () => {
    useAppStore.setState({ mcpServers: [{
      name: "executor-docs", status: "offline", transport: "http", url: "https://executor.example/mcp",
      environmentId: "remote-owner", enabled: false, bearerTokenEnvVar: "EXECUTOR_TOKEN",
      envHttpHeaders: { "x-tenant": "HOST_TENANT" }, autoStart: false, editable: true,
    }] });
    const { unmount } = render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "编辑 executor-docs" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Bearer 令牌环境变量" }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "删除请求头变量" }));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({
      type: "mcp.update", original_name: "executor-docs", name: "executor-docs", transport: "http",
      url: "https://executor.example/mcp", auto_start: false, environment_id: "remote-owner",
      bearer_token_env_var: null, env_http_headers: {},
      changed_fields: ["bearer_token_env_var", "env_http_headers"],
    }), "mcp.update", { timeoutMs: 300_000 }));
    expect(awaitCommandResult.mock.calls[0][0]).not.toHaveProperty("enabled");
    unmount();
    awaitCommandResult.mockClear();
    useAppStore.setState({ mcpServers: [{ name: "local", status: "offline", transport: "stdio", command: "node", cwd: "C:\\old", editable: true }] });
    render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "编辑 local" }));
    fireEvent.change(screen.getByRole("textbox", { name: "工作目录" }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({
      type: "mcp.update", original_name: "local", name: "local", transport: "stdio", command: "node", args: [], cwd: "", auto_start: true,
      changed_fields: ["cwd"],
    }), "mcp.update", { timeoutMs: 300_000 }));
  });

  it("retains each transport draft while switching segments", async () => {
    useAppStore.setState({ mcpServers: [] });
    render(<ConnectorsTab />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "添加服务" }));
    fireEvent.change(screen.getByRole("textbox", { name: "启动命令" }), { target: { value: "node" } });
    fireEvent.change(screen.getByRole("textbox", { name: "命令参数 1" }), { target: { value: "server.js" } });
    fireEvent.change(screen.getByRole("textbox", { name: "工作目录" }), { target: { value: "C:\\tools" } });
    fireEvent.click(screen.getByRole("button", { name: "Streamable HTTP" }));
    fireEvent.change(screen.getByRole("textbox", { name: "服务地址" }), { target: { value: "https://mcp.example/mcp" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Bearer 令牌环境变量" }), { target: { value: "MCP_TOKEN" } });
    fireEvent.click(screen.getByRole("button", { name: "STDIO" }));
    expect(screen.getByRole("textbox", { name: "启动命令" })).toHaveProperty("value", "node");
    expect(screen.getByRole("textbox", { name: "命令参数 1" })).toHaveProperty("value", "server.js");
    expect(screen.getByRole("textbox", { name: "工作目录" })).toHaveProperty("value", "C:\\tools");
    fireEvent.click(screen.getByRole("button", { name: "Streamable HTTP" }));
    expect(screen.getByRole("textbox", { name: "服务地址" })).toHaveProperty("value", "https://mcp.example/mcp");
    expect(screen.getByRole("textbox", { name: "Bearer 令牌环境变量" })).toHaveProperty("value", "MCP_TOKEN");
  });

  it("keeps separate new and existing server drafts when returning to the list", async () => {
    useAppStore.setState({ mcpServers: [{ name: "docs", status: "offline", transport: "stdio", command: "node", editable: true }] });
    render(<ConnectorsTab />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "添加服务" }));
    fireEvent.change(screen.getByRole("textbox", { name: "服务名称" }), { target: { value: "new-draft" } });
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    fireEvent.click(screen.getByRole("button", { name: "编辑 docs" }));
    fireEvent.change(screen.getByRole("textbox", { name: "启动命令" }), { target: { value: "uvx" } });
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    fireEvent.click(screen.getByRole("button", { name: "添加服务" }));
    expect(screen.getByRole("textbox", { name: "服务名称" })).toHaveProperty("value", "new-draft");
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    fireEvent.click(screen.getByRole("button", { name: "编辑 docs" }));
    expect(screen.getByRole("textbox", { name: "启动命令" })).toHaveProperty("value", "uvx");
  });

  it("disables Save for original values and restores the same baseline with its workspace draft", async () => {
    useAppStore.setState({ conversationId: "A", workingDirectory: "C:/A", mcpServers: [
      { name: "docs", status: "offline", command: "node", transport: "stdio", args: ["two words"], editable: true },
    ] });
    render(<ConnectorsTab />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "编辑 docs" }));
    expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox", { name: "启动命令" }), { target: { value: "uvx" } });
    expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", false);
    fireEvent.change(screen.getByRole("textbox", { name: "启动命令" }), { target: { value: "node" } });
    expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", true);
    fireEvent.change(screen.getByRole("textbox", { name: "命令参数 1" }), { target: { value: "changed" } });
    act(() => useAppStore.setState({ conversationId: "B", workingDirectory: "C:/B" }));
    expect(screen.queryByRole("textbox", { name: "启动命令" })).toBeNull();
    act(() => useAppStore.setState({ conversationId: "A", workingDirectory: "C:/A" }));
    expect(screen.getByRole("textbox", { name: "命令参数 1" })).toHaveProperty("value", "changed");
    expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", false);
    fireEvent.change(screen.getByRole("textbox", { name: "命令参数 1" }), { target: { value: "two words" } });
    expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", true);
  });

  it("uses the server switch to persist enabled state", async () => {
    useAppStore.setState({
      marketplaceConnectors: [],
      mcpServers: [{ name: "docs", status: "offline", autoStart: false, enabled: false, editable: true }],
    });
    render(<ConnectorsTab />);

    fireEvent.click(screen.getByRole("switch", { name: "启用 docs" }));

    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({
      type: "mcp.toggle",
      name: "docs",
      enabled: true,
      conversation_id: "mcp-test-owner",
      workspace_root: "C:/mcp-test-workspace",
    }, "mcp.toggle", { timeoutMs: 300_000 }));
  });

  it("uses effective managed disablement to block enablement without adding a settings diagnostics row", async () => {
    useAppStore.setState({
      marketplaceConnectors: [],
      mcpServers: [{
        name: "managed-docs",
        status: "offline",
        phase: "stopped",
        autoStart: true,
        editable: true,
        enabled: false,
        disabledReason: "Disabled by MiniCode MCP requirements (requirements.toml)",
      }],
    });

    render(<ConnectorsTab />);
    await act(async () => {});

    const toggle = screen.getByRole("switch", { name: "启用 managed-docs" }) as HTMLButtonElement;
    expect(toggle.title).toBe("Disabled by MiniCode MCP requirements (requirements.toml)");
    expect(toggle.disabled).toBe(true);
    fireEvent.click(toggle);
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("keeps MCP form values when the backend rejects the server", async () => {
    awaitCommandResult.mockResolvedValueOnce({ type: "command.result", command: "mcp.add", level: "error", message: "invalid", data: {} });
    useAppStore.setState({ mcpServers: [], marketplaceConnectors: [] });
    render(<ConnectorsTab />);

    fireEvent.click(screen.getByRole("button", { name: "添加服务" }));
    fireEvent.change(screen.getByRole("textbox", { name: "服务名称" }), { target: { value: "broken" } });
    fireEvent.change(screen.getByRole("textbox", { name: "启动命令" }), { target: { value: "node" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(awaitCommandResult).toHaveBeenCalled());
    expect((screen.getByRole("textbox", { name: "服务名称" }) as HTMLInputElement).value).toBe("broken");
    expect((screen.getByRole("textbox", { name: "启动命令" }) as HTMLInputElement).value).toBe("node");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("invalid"));
  });

  it("uninstalls directly and waits for the actual removal receipt", async () => {
    let finish!: (value: unknown) => void;
    awaitCommandResult.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    useAppStore.setState({
      marketplaceConnectors: [],
      mcpServers: [{
        name: "docs",
        status: "connected",
        phase: "connected",
        editable: true,
      }],
    });
    render(<ConnectorsTab />);

    fireEvent.click(screen.getByRole("button", { name: "编辑 docs" }));
    fireEvent.click(screen.getByRole("button", { name: "卸载" }));
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({
      type: "mcp.remove",
      name: "docs",
      conversation_id: "mcp-test-owner",
      workspace_root: "C:/mcp-test-workspace",
    }, "mcp.remove", { timeoutMs: 300_000 }));
    expect(screen.getByRole("button", { name: "卸载" })).toHaveProperty("disabled", true);
    await act(async () => finish({ type: "command.result", command: "mcp.remove", level: "error", message: "config file is read-only" }));
    expect(screen.getByRole("alert").textContent).toBe("config file is read-only");
    expect(screen.getByRole("button", { name: "卸载" })).toHaveProperty("disabled", false);
  });

  it("identifies case-insensitive duplicate header keys before submitting and applies the native normalization rules", async () => {
    useAppStore.setState({ mcpServers: [] });
    render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "添加服务" }));
    fireEvent.change(screen.getByRole("textbox", { name: "服务名称" }), { target: { value: "headers" } });
    fireEvent.click(screen.getByRole("button", { name: "Streamable HTTP" }));
    fireEvent.change(screen.getByRole("textbox", { name: "服务地址" }), { target: { value: "  https://mcp.example/mcp  " } });
    fireEvent.change(screen.getByRole("textbox", { name: "请求头名称" }), { target: { value: " x-ID " } });
    fireEvent.change(screen.getByRole("textbox", { name: "x-ID 的值" }), { target: { value: " first " } });
    fireEvent.click(screen.getByRole("button", { name: "添加请求头" }));
    fireEvent.change(screen.getAllByRole("textbox", { name: "请求头名称" })[1], { target: { value: "X-ID" } });
    fireEvent.change(screen.getByRole("textbox", { name: "X-ID的值" }), { target: { value: "second" } });
    expect(screen.getByRole("alert").textContent).toBe("重命名或删除重复的键“X-ID”");
    expect(screen.getAllByRole("textbox", { name: "请求头名称" })[1].getAttribute("aria-invalid")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    fireEvent.change(screen.getAllByRole("textbox", { name: "请求头名称" })[1], { target: { value: " X-User " } });
    fireEvent.change(screen.getByRole("textbox", { name: "环境变量请求头名称" }), { target: { value: " X-Scope " } });
    fireEvent.change(screen.getByRole("textbox", { name: "X-Scope 的值" }), { target: { value: " HOST_SCOPE " } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({
      url: "  https://mcp.example/mcp  ", headers: { "x-ID": " first ", "X-User": "second" }, env_http_headers: { "X-Scope": "HOST_SCOPE" },
    }), "mcp.add", { timeoutMs: 300_000 }));
  });

  it("allows unchanged original duplicate headers and reports them when the user edits those rows", async () => {
    useAppStore.setState({ mcpServers: [{ name: "existing", status: "offline", transport: "http", url: "https://mcp.example/old", headers: { "X-ID": "one", "x-id": "two" }, editable: true }] });
    render(<ConnectorsTab />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "编辑 existing" }));
    fireEvent.change(screen.getByRole("textbox", { name: "服务地址" }), { target: { value: "https://mcp.example/new" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", false);
    fireEvent.change(screen.getByRole("textbox", { name: "X-ID的值" }), { target: { value: "changed" } });
    expect(screen.getByRole("alert").textContent).toBe("重命名或删除重复的键“x-id”");
    expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", true);
  });

  it("finishes a normalized header-only no-op without claiming a new save", async () => {
    awaitCommandResult.mockResolvedValueOnce({ type: "command.result", command: "mcp.update", level: "info", data: { configuration_saved: false, runtime_applied: true } });
    useAppStore.setState({ mcpServers: [{ name: "docs", status: "offline", transport: "http", url: "https://mcp.example/mcp", headers: { "X-ID": "one" }, editable: true }] });
    render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "编辑 docs" }));
    fireEvent.change(screen.getByRole("textbox", { name: "请求头名称" }), { target: { value: " X-ID " } });
    expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", false);
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({
      type: "mcp.update", headers: { "X-ID": "one" }, changed_fields: ["headers"],
    }), "mcp.update", { timeoutMs: 300_000 }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "MCP 服务编辑器" })).toBeNull());
    expect(pushToastMock).not.toHaveBeenCalled();
  });

  it("keeps independent optimistic enablement requests and restores only the failed server", async () => {
    const completions = new Map<string, (value: unknown) => void>();
    awaitCommandResult.mockImplementation(command => new Promise(resolve => completions.set(command.name, resolve)));
    useAppStore.setState({ mcpServers: [
      { name: "first", status: "offline", enabled: true, editable: true },
      { name: "second", status: "offline", enabled: true, editable: true },
    ] });
    render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("switch", { name: "停用 first" }));
    expect(screen.getByRole("switch", { name: "启用 first" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("switch", { name: "停用 second" })).toHaveProperty("disabled", false);
    fireEvent.click(screen.getByRole("switch", { name: "停用 second" }));
    expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2);
    await act(async () => completions.get("first")!({ type: "command.result", command: "mcp.toggle", level: "error", message: "write rejected" }));
    expect(screen.getByRole("switch", { name: "停用 first" }).getAttribute("aria-checked")).toBe("true");
    act(() => useAppStore.setState({ mcpServers: useAppStore.getState().mcpServers.map(server => server.name === "second" ? { ...server, enabled: false } : server) }));
    await act(async () => completions.get("second")!({ type: "command.result", command: "mcp.toggle", level: "success" }));
    expect(screen.getByRole("switch", { name: "启用 second" })).toHaveProperty("disabled", false);
    expect(screen.getByRole("switch", { name: "启用 second" }).getAttribute("aria-checked")).toBe("false");
  });

  it("uses canonical and display names in search and hides the empty standalone section when plugin rows match", async () => {
    useAppStore.setState({ mcpServers: [
      { name: "plugin:review@local:z", pluginId: "review@local", pluginServerName: "Zulu", status: "offline" },
      { name: "plugin:review@local:a", pluginId: "review@local", pluginServerName: "Alpha", status: "offline" },
      { name: "standalone", status: "offline", editable: true },
    ] });
    const { container, rerender } = render(<ConnectorsTab search="review@local" />);
    await act(async () => {});
    expect(screen.queryByRole("region", { name: "MCP 服务" })).toBeNull();
    expect(Array.from(container.querySelectorAll(".settings-mcp-list-name"), node => node.textContent)).toEqual(["Alpha", "Zulu"]);
    rerender(<ConnectorsTab search="ALPHA" />);
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.queryByText("Zulu")).toBeNull();
    rerender(<ConnectorsTab search="missing" />);
    expect(screen.getByText("未找到 MCP 服务器")).toBeTruthy();
  });

  it.each(["save", "remove"] as const)("keeps a reopened editor after the previous %s session receives its result", async action => {
    let finish!: (value: unknown) => void;
    awaitCommandResult.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    useAppStore.setState({ mcpServers: [{ name: "docs", status: "offline", transport: "stdio", command: "node", editable: true }] });
    render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "编辑 docs" }));
    fireEvent.change(screen.getByRole("textbox", { name: "启动命令" }), { target: { value: "uvx" } });
    fireEvent.click(screen.getByRole("button", { name: action === "save" ? "保存" : "卸载" }));
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    fireEvent.click(screen.getByRole("button", { name: "编辑 docs" }));
    if (action === "remove") act(() => useAppStore.setState({ mcpServers: [] }));
    await act(async () => finish({ type: "command.result", command: action === "save" ? "mcp.update" : "mcp.remove", level: "success", data: {} }));
    expect(screen.getByRole("textbox", { name: "启动命令" })).toHaveProperty("value", "uvx");
    expect(screen.getByRole("region", { name: "MCP 服务编辑器" })).toBeTruthy();
  });

  it.each([false, true])("preserves a deliberate empty argument while leaving an untouched placeholder unsaved (%s)", async addEmpty => {
    useAppStore.setState({ mcpServers: [] });
    render(<ConnectorsTab />);
    fireEvent.click(screen.getByRole("button", { name: "添加服务" }));
    expect(screen.getByRole("textbox", { name: "命令参数 1" })).toHaveProperty("value", "");
    expect(screen.getByRole("button", { name: "删除参数 1" })).toHaveProperty("disabled", true);
    if (addEmpty) {
      fireEvent.click(screen.getByRole("button", { name: "添加参数" }));
      expect(screen.getAllByRole("textbox", { name: /命令参数/ })).toHaveLength(1);
      expect(screen.getByRole("button", { name: "删除参数 1" })).toHaveProperty("disabled", false);
    }
    fireEvent.change(screen.getByRole("textbox", { name: "服务名称" }), { target: { value: "empty-arg" } });
    fireEvent.change(screen.getByRole("textbox", { name: "启动命令" }), { target: { value: "  node  " } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({
      type: "mcp.add", command: "  node  ", args: addEmpty ? [""] : [],
    }), "mcp.add", { timeoutMs: 300_000 }));
  });

  it("adds record rows from the displayed placeholder and returns to it after removing the actual last row", async () => {
    useAppStore.setState({ mcpServers: [] });
    render(<ConnectorsTab />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "添加服务" }));
    expect(screen.getByRole("button", { name: "删除环境变量" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "添加环境变量" }));
    expect(screen.getAllByRole("textbox", { name: "环境变量名称" })).toHaveLength(2);
    fireEvent.click(screen.getAllByRole("button", { name: "删除环境变量" })[1]);
    expect(screen.getByRole("button", { name: "删除环境变量" })).toHaveProperty("disabled", false);
    fireEvent.click(screen.getByRole("button", { name: "删除环境变量" }));
    expect(screen.getAllByRole("textbox", { name: "环境变量名称" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "删除环境变量" })).toHaveProperty("disabled", true);
  });

  it("surfaces real server phases without raw inline error text and restarts only connectable needing-attention servers", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const cssText = readFileSync(resolve(process.cwd(), "src/overlays/ConnectorsTab.css"), "utf8");
    expect(cssText).not.toContain("#root");
    expect(cssText).toContain("var(--text-chrome)");
    useAppStore.setState({
      mcpServers: [
        { name: "down", status: "error", phase: "failed", enabled: true, lastError: "connection refused" },
        { name: "disabled-down", status: "error", phase: "failed", enabled: false, lastError: "disabled" },
        { name: "pending-proj", status: "error", phase: "failed", source: "project", approvalStatus: "pending" },
        { name: "flaky", status: "reconnecting", phase: "reconnecting" },
      ],
    });
    render(<ConnectorsTab />);
    expect(screen.getAllByText("连接出错").some(node => node.getAttribute("title") === "connection refused")).toBe(true);
    expect(screen.getByText("等待审批")).toBeTruthy();
    expect(screen.getByText("正在重新连接")).toBeTruthy();
    const restart = screen.getByRole("button", { name: "重启" });
    fireEvent.click(restart);
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(1));
    expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(
      {
        type: "mcp.restart",
        name: "down",
        conversation_id: "mcp-test-owner",
        workspace_root: "C:/mcp-test-workspace",
      },
      "mcp.restart",
      { timeoutMs: 300_000 },
    );
  });
});

describe("ConnectorsTab MCP owner boundary isolation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nativeSandbox.wsSender = null;
    nativeSandbox.desktop.mockReturnValue(undefined);
    nativeSandbox.openExternal.mockReset().mockResolvedValue(true);
    useAppStore.setState({
      conversationId: "conv-A",
      workingDirectory: "C:/ws-A",
      isConnected: true,
      marketplaceConnectors: [],
      mcpServers: [],
    });
  });

  afterEach(() => {
    cleanup();
    nativeSandbox.wsSender = null;
  });

  it("stops batch restart on conversation or workspace switch, isolates B busy state, and binds explicit owners", async () => {
    const receipts: Array<(value: unknown) => void> = [];
    awaitCommandResult.mockImplementation(() => new Promise(resolve => { receipts.push(resolve); }));
    useAppStore.setState({
      mcpServers: [
        { name: "first", status: "error", phase: "failed", enabled: true },
        { name: "second", status: "error", phase: "failed", enabled: true },
      ],
    });
    render(<ConnectorsTab />);

    fireEvent.click(screen.getByRole("button", { name: "重启" }));
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(1));
    expect(sendClientCommandAwaitResult).toHaveBeenNthCalledWith(
      1,
      { type: "mcp.restart", name: "first", conversation_id: "conv-A", workspace_root: "C:/ws-A" },
      "mcp.restart",
      { timeoutMs: 300_000 },
    );

    // Switch conversation & workspace while first restart is in flight
    act(() => {
      useAppStore.setState({
        conversationId: "conv-B",
        workingDirectory: "C:/ws-B",
        mcpServers: [
          { name: "first", status: "connected", phase: "connected", enabled: true },
          { name: "second", status: "connected", phase: "connected", enabled: true },
          { name: "b-down", status: "error", phase: "failed", enabled: true },
        ],
      });
    });
    // B must NOT inherit A's restarting busy state
    const restartBtnB = screen.getByRole("button", { name: "重启" }) as HTMLButtonElement;
    expect(restartBtnB.disabled).toBe(false);

    // Complete A's first receipt -> second must NOT be sent to B
    await act(async () => {
      receipts[0]({ type: "command.result", command: "mcp.restart", level: "info", message: "" });
    });
    expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(1);

    // Switch back to A -> A's remaining server stays restartable and not stuck busy
    act(() => {
      useAppStore.setState({
        conversationId: "conv-A",
        workingDirectory: "C:/ws-A",
        mcpServers: [
          { name: "first", status: "connected", phase: "connected", enabled: true },
          { name: "second", status: "error", phase: "failed", enabled: true },
        ],
      });
    });
    expect((screen.getByRole("button", { name: "重启" }) as HTMLButtonElement).disabled).toBe(false);

    // Same-conversation workspace switch (conv-A: ws-A -> ws-C) must also abort remainder
    receipts.length = 0;
    act(() => {
      useAppStore.setState({
        mcpServers: [
          { name: "first", status: "error", phase: "failed", enabled: true },
          { name: "second", status: "error", phase: "failed", enabled: true },
        ],
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "重启" }));
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2));
    act(() => {
      useAppStore.setState({ workingDirectory: "C:/ws-C" });
    });
    await act(async () => {
      receipts[0]({ type: "command.result", command: "mcp.restart", level: "info", message: "" });
    });
    expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2);
  });

  it("stops batch restart when ws sender host changes or backend returns stale-owner, while continuing normal same-owner batches", async () => {
    const senderA = vi.fn(() => true);
    const senderB = vi.fn(() => true);
    nativeSandbox.wsSender = senderA;
    const receipts: Array<(value: unknown) => void> = [];
    awaitCommandResult.mockImplementation(() => new Promise(resolve => { receipts.push(resolve); }));
    useAppStore.setState({
      mcpServers: [
        { name: "first", status: "error", phase: "failed", enabled: true },
        { name: "second", status: "error", phase: "failed", enabled: true },
      ],
    });
    render(<ConnectorsTab />);

    // Host switch cancels remaining item
    fireEvent.click(screen.getByRole("button", { name: "重启" }));
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(1));
    expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith(
      { type: "mcp.restart", name: "first", conversation_id: "conv-A", workspace_root: "C:/ws-A" },
      "mcp.restart",
      { timeoutMs: 300_000, sender: senderA },
    );
    nativeSandbox.wsSender = senderB;
    await act(async () => {
      receipts[0]({ type: "command.result", command: "mcp.restart", level: "info", message: "" });
    });
    expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(1);

    // Backend stale-owner rejection stops remainder and surfaces error toast
    receipts.length = 0;
    awaitCommandResult.mockResolvedValueOnce({
      type: "command.result",
      command: "mcp.restart",
      level: "error",
      message: "Command conversation owner is stale; switch back to the originating conversation and retry",
    });
    fireEvent.click(screen.getByRole("button", { name: "重启" }));
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(pushToastMock).toHaveBeenCalled());
    expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2);

    // Normal same-owner failure on first item still attempts second sequentially
    receipts.length = 0;
    awaitCommandResult.mockImplementation(() => new Promise(resolve => { receipts.push(resolve); }));
    fireEvent.click(screen.getByRole("button", { name: "重启" }));
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(3));
    await act(async () => {
      receipts[0]({ type: "command.result", command: "mcp.restart", level: "error", message: "connection timeout" });
    });
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(4));
    expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith(
      { type: "mcp.restart", name: "second", conversation_id: "conv-A", workspace_root: "C:/ws-A" },
      "mcp.restart",
      { timeoutMs: 300_000, sender: senderB },
    );
    await act(async () => {
      receipts[1]({ type: "command.result", command: "mcp.restart", level: "info", message: "" });
    });
  });

  it("isolates pending toggles, removals, editor saves, and OAuth completions per owner", async () => {
    const pendingByCmd = new Map<string, (value: unknown) => void>();
    awaitCommandResult.mockImplementation(cmd => new Promise(resolve => {
      pendingByCmd.set(`${cmd.conversation_id}:${cmd.name}:${cmd.type}`, resolve);
    }));
    useAppStore.setState({
      mcpServers: [{ name: "shared", status: "connected", phase: "connected", enabled: true, editable: true }],
    });
    render(<ConnectorsTab />);

    // Pending toggle in A must not bleed to B; B can toggle independently and settle out-of-order
    fireEvent.click(screen.getByRole("switch", { name: "停用 shared" }));
    expect(screen.getByRole("switch", { name: "启用 shared" })).toHaveProperty("disabled", true);

    act(() => {
      useAppStore.setState({
        conversationId: "conv-B",
        workingDirectory: "C:/ws-B",
        mcpServers: [{ name: "shared", status: "connected", phase: "connected", enabled: true, editable: true }],
      });
    });
    const bToggle = screen.getByRole("switch", { name: "停用 shared" }) as HTMLButtonElement;
    expect(bToggle.getAttribute("aria-checked")).toBe("true");
    expect(bToggle.disabled).toBe(false);

    // Other workspace's OAuth completion must NOT add "shared" to B's restart list
    act(() => {
      deliverCompletion({ workspace_root: "C:/ws-OTHER", name: "shared", login_id: "login-other", success: true });
    });
    expect(screen.queryByRole("button", { name: "重启" })).toBeNull();

    // B triggers independent toggle, and A resolves while B is viewed without corrupting B
    fireEvent.click(bToggle);
    expect(screen.getByRole("switch", { name: "启用 shared" })).toHaveProperty("disabled", true);
    await act(async () => {
      pendingByCmd.get("conv-A:shared:mcp.toggle")!({ type: "command.result", command: "mcp.toggle", level: "info", message: "" });
    });
    expect(screen.getByRole("switch", { name: "启用 shared" })).toHaveProperty("disabled", true);
    await act(async () => {
      useAppStore.setState({
        mcpServers: [{ name: "shared", status: "offline", phase: "stopped", enabled: false, editable: true }],
      });
      pendingByCmd.get("conv-B:shared:mcp.toggle")!({ type: "command.result", command: "mcp.toggle", level: "info", message: "" });
    });
    expect(screen.getByRole("switch", { name: "启用 shared" })).toHaveProperty("disabled", false);

    // Pending removal on A must not disable B's uninstall or add button
    act(() => {
      useAppStore.setState({
        conversationId: "conv-A",
        workingDirectory: "C:/ws-A",
        mcpServers: [{ name: "shared", status: "connected", phase: "connected", enabled: true, editable: true }],
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "编辑 shared" }));
    fireEvent.click(screen.getByRole("button", { name: "卸载" }));
    expect(screen.getByRole("button", { name: "卸载" })).toHaveProperty("disabled", true);
    act(() => {
      useAppStore.setState({
        conversationId: "conv-B",
        workingDirectory: "C:/ws-B",
        mcpServers: [{ name: "shared", status: "connected", phase: "connected", enabled: true, editable: true }],
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "编辑 shared" }));
    expect(screen.getByRole("button", { name: "卸载" })).toHaveProperty("disabled", false);
    await act(async () => {
      pendingByCmd.get("conv-A:shared:mcp.remove")!({ type: "command.result", command: "mcp.remove", level: "info", message: "" });
    });
  });
});


it("suspends idle websocket listeners while hidden and retains the editor draft on return", async () => {
  const view = render(<ConnectorsTab active={false} editorRequest={1} />);
  expect(nativeSandbox.listeners.size).toBe(0);
  expect(screen.queryByRole("textbox", {name: "服务名称"})).toBeNull();
  view.rerender(<ConnectorsTab active editorRequest={1} />);
  await act(async () => {});
  expect(nativeSandbox.listeners.size).toBe(1);
  fireEvent.change(screen.getByRole("textbox", {name: "服务名称"}), {target: {value: "unsaved-server"}});
  view.rerender(<ConnectorsTab active={false} editorRequest={1} />);
  expect(nativeSandbox.listeners.size).toBe(0);
  view.rerender(<ConnectorsTab active editorRequest={1} />);
  await act(async () => {});
  expect(screen.getByRole("textbox", {name: "服务名称"})).toHaveProperty("value", "unsaved-server");
  expect(nativeSandbox.listeners.size).toBe(1);
});

it("B39-W4: hydrates, updates, and clears enabled_tools/disabled_tools", async () => {
  cleanup();
  awaitCommandResult.mockReset().mockResolvedValueOnce({ type: "command.result", command: "mcp.update", level: "info", message: "", data: {} });
  act(() => {
    useAppStore.setState({
      conversationId: "conv-tools",
      workingDirectory: "C:/ws-tools",
      mcpServers: [{
        name: "fs-server",
        status: "connected",
        phase: "connected",
        transport: "stdio",
        command: "node",
        args: ["server.js"],
        tools: 4,
        enabled: true,
        editable: true,
        enabledTools: ["read_file", "list_dir"],
        disabledTools: ["delete_file"],
      }],
    });
  });
  const view = render(<ConnectorsTab />);
  await act(async () => {});
  expect(screen.queryByText("4 个工具")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "编辑 fs-server" }));
  const enabledInput = screen.getByRole("textbox", { name: "启用的工具（白名单）" });
  const disabledInput = screen.getByRole("textbox", { name: "禁用的工具（黑名单）" });
  expect(enabledInput).toHaveProperty("value", "read_file, list_dir");
  expect(disabledInput).toHaveProperty("value", "delete_file");

  fireEvent.change(enabledInput, { target: { value: "" } });
  fireEvent.change(disabledInput, { target: { value: "delete_file, exec_cmd, delete_file" } });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(awaitCommandResult).toHaveBeenCalledTimes(1));
  const [updateCmd] = awaitCommandResult.mock.calls[0];
  expect(updateCmd.type).toBe("mcp.update");
  expect(updateCmd.enabled_tools).toBeUndefined();
  expect(updateCmd.disabled_tools).toEqual(["delete_file", "exec_cmd"]);
  expect(updateCmd.changed_fields).toEqual(expect.arrayContaining(["enabled_tools", "disabled_tools"]));
  view.unmount();
});

it("B40-W5: hydrates tool_timeout_sec from mcp_status, validates, updates, clears, and preserves untouched servers", async () => {
  cleanup();
  const { handlePeripheralEvent } = await import("../chat/peripheral-events");
  awaitCommandResult.mockReset()
    .mockResolvedValueOnce({ type: "command.result", command: "mcp.update", level: "info", message: "", data: {} })
    .mockResolvedValueOnce({ type: "command.result", command: "mcp.update", level: "info", message: "", data: {} })
    .mockResolvedValueOnce({ type: "command.result", command: "mcp.update", level: "info", message: "", data: {} });
  act(() => {
    useAppStore.setState({ conversationId: "conv-timeout", workingDirectory: "C:/ws-timeout", mcpServers: [] });
    handlePeripheralEvent({
      type: "mcp_status",
      conversation_id: "conv-timeout",
      workspace_root: "C:/ws-timeout",
      servers: [
        {
          name: "slow-server",
          status: "connected",
          phase: "connected",
          transport: "stdio",
          command: "node",
          args: ["slow.js"],
          enabled: true,
          editable: true,
          tool_timeout_sec: 45,
        },
        {
          name: "default-server",
          status: "connected",
          phase: "connected",
          transport: "http",
          url: "https://mcp.example.com/default",
          enabled: true,
          editable: true,
          tool_timeout_sec: null,
        },
      ],
    });
  });

  expect(useAppStore.getState().mcpServers.find(s => s.name === "slow-server")?.toolTimeoutSec).toBe(45);
  expect(useAppStore.getState().mcpServers.find(s => s.name === "default-server")?.toolTimeoutSec).toBeNull();

  const view = render(<ConnectorsTab />);
  await act(async () => {});

  // 1. Hydrate + validate + update slow-server timeout
  fireEvent.click(screen.getByRole("button", { name: "编辑 slow-server" }));
  const timeoutInput = screen.getByLabelText("工具超时（秒）");
  expect(timeoutInput).toHaveProperty("value", "45");
  fireEvent.change(timeoutInput, { target: { value: "0" } });
  expect(screen.getByRole("alert").textContent).toContain("大于 0");
  expect((screen.getByRole("button", { name: "保存" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(timeoutInput, { target: { value: "120.5" } });
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(awaitCommandResult).toHaveBeenCalledTimes(1));
  const [updateCmd] = awaitCommandResult.mock.calls[0];
  expect(updateCmd.type).toBe("mcp.update");
  expect(updateCmd.tool_timeout_sec).toBe(120.5);
  expect(updateCmd.changed_fields).toEqual(["tool_timeout_sec"]);

  // 2. Clear slow-server timeout sends tool_timeout_sec: null and includes changed_fields
  fireEvent.click(screen.getByRole("button", { name: "编辑 slow-server" }));
  fireEvent.change(screen.getByLabelText("工具超时（秒）"), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(awaitCommandResult).toHaveBeenCalledTimes(2));
  const [clearCmd] = awaitCommandResult.mock.calls[1];
  expect(clearCmd.type).toBe("mcp.update");
  expect(clearCmd.tool_timeout_sec).toBeNull();
  expect(clearCmd.changed_fields).toEqual(["tool_timeout_sec"]);

  // 3. Updating an unrelated field on default-server does not clobber or include tool_timeout_sec
  fireEvent.click(screen.getByRole("button", { name: "编辑 default-server" }));
  expect(screen.getByLabelText("工具超时（秒）")).toHaveProperty("value", "");
  fireEvent.change(screen.getByRole("textbox", { name: "服务地址" }), { target: { value: "https://mcp.example.com/v2" } });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(awaitCommandResult).toHaveBeenCalledTimes(3));
  const [untouchedCmd] = awaitCommandResult.mock.calls[2];
  expect(untouchedCmd.type).toBe("mcp.update");
  expect("tool_timeout_sec" in untouchedCmd).toBe(false);
  expect(untouchedCmd.changed_fields).toEqual(["url"]);
  view.unmount();
});
