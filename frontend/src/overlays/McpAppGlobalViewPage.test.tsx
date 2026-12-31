// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  send: vi.fn(() => true),
  awaitResult: vi.fn(),
  confirm: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("../protocol/api", async load => ({
  ...await load<typeof import("../protocol/api")>(),
  apiBase: () => "http://settings.test",
  authHeaders: () => ({ "X-MiniCode-Token": "t" }),
  fetchWithTimeout: mocks.fetch,
}));
vi.mock("../protocol/ws-outbox", async load => ({
  ...await load<typeof import("../protocol/ws-outbox")>(),
  sendClientCommand: mocks.send,
  sendClientCommandAwaitResult: mocks.awaitResult,
}));
vi.mock("./DialogService", async load => ({
  ...await load<typeof import("./DialogService")>(),
  showConfirm: mocks.confirm,
}));
vi.mock("./ToastContainer", () => ({ pushToast: mocks.toast }));

import { useAppStore } from "../stores";
import { McpAppGlobalViewPage } from "./McpAppGlobalViewPage";

const okResult = (command: string, data: Record<string, unknown> = {}) => ({
  type: "command_result",
  command,
  level: "info",
  message: "",
  data,
}) as never;
const failResult = (command: string, message: string) => ({
  type: "command_result",
  command,
  level: "error",
  message,
  data: {},
}) as never;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.confirm.mockResolvedValue(true);
  mocks.send.mockReturnValue(true);
  mocks.awaitResult.mockResolvedValue(okResult("mcp.restart"));
  mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
  useAppStore.setState({
    conversationId: "conv-1",
    workingDirectory: "/work/ws",
    mcpServers: [
      { name: "demo-srv", status: "error" } as never,
      { name: "plugin:acme-tools:server", status: "connected", pluginId: "acme-tools", source: "plugin:acme-tools" } as never,
    ],
    workbenchPreferences: {
      ...useAppStore.getState().workbenchPreferences,
      pinnedMcpApps: [{ server: "demo-srv", toolName: "demo-tool", label: "demo-tool" }],
    },
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("McpAppGlobalViewPage reconnect and uninstall", () => {
  it("reconnect awaits mcp.restart and refreshes the server list on success", async () => {
    let resolveRestart!: (value: unknown) => void;
    mocks.awaitResult.mockReturnValue(new Promise(resolve => { resolveRestart = resolve; }));
    render(<McpAppGlobalViewPage server="demo-srv" toolName="demo-tool" onClose={vi.fn()} />);
    const button = screen.getByTestId("mcp-app-reconnect-button") as HTMLButtonElement;
    fireEvent.click(button);
    await waitFor(() => expect(button.disabled).toBe(true));
    expect(mocks.awaitResult).toHaveBeenCalledWith(
      expect.objectContaining({ type: "mcp.restart", name: "demo-srv", conversation_id: "conv-1", workspace_root: "/work/ws" }),
      "mcp.restart",
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
    await act(async () => { resolveRestart(okResult("mcp.restart")); });
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(mocks.send).toHaveBeenCalledWith({ type: "mcp.list" }, { silent: true });
    expect(mocks.toast).toHaveBeenCalledWith("已重新连接 demo-srv", "success", 2200);
    expect(mocks.toast).not.toHaveBeenCalledWith(expect.stringContaining("失败"), "error", expect.anything());
  });

  it("reconnect surfaces restart failures instead of reporting success", async () => {
    mocks.awaitResult.mockResolvedValue(failResult("mcp.restart", "server failed to start"));
    render(<McpAppGlobalViewPage server="demo-srv" toolName="demo-tool" onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId("mcp-app-reconnect-button"));
    expect(await screen.findByTestId("mcp-app-reconnect-error")).toHaveProperty("textContent", "server failed to start");
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining("server failed to start"), "error", 5000);
    expect(mocks.toast).not.toHaveBeenCalledWith(expect.stringContaining("已重新连接"), "success", expect.anything());
  });

  it("uninstall for a plugin-backed app deletes the plugin and only then reports success", async () => {
    const onClose = vi.fn();
    render(<McpAppGlobalViewPage server="plugin:acme-tools:server" toolName="demo-tool" pluginId="acme-tools" onClose={onClose} />);
    fireEvent.click(screen.getByTestId("mcp-app-more-actions"));
    fireEvent.click(screen.getByRole("menuitem", { name: "卸载插件" }));
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: '卸载插件“acme-tools”？',
      confirmLabel: "卸载插件",
    }));
    const [url, init] = mocks.fetch.mock.calls[0];
    expect(String(url)).toBe("http://settings.test/api/plugins/acme-tools?workspace_root=%2Fwork%2Fws");
    expect(init).toEqual(expect.objectContaining({ method: "DELETE" }));
    expect(mocks.send).toHaveBeenCalledWith({ type: "skills.list" }, { silent: true });
    expect(mocks.send).toHaveBeenCalledWith({ type: "mcp.list" }, { silent: true });
    expect(mocks.awaitResult).not.toHaveBeenCalled();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mocks.toast).toHaveBeenCalledWith("已卸载插件 acme-tools", "success", 2200);
  });

  it("uninstall plugin failures keep the view open and keep the pinned shortcut", async () => {
    const onClose = vi.fn();
    mocks.fetch.mockResolvedValue(new Response("plugin is policy managed", { status: 409 }));
    useAppStore.setState({
      workbenchPreferences: {
        ...useAppStore.getState().workbenchPreferences,
        pinnedMcpApps: [{ server: "plugin:acme-tools:server", toolName: "demo-tool", label: "demo-tool", pluginId: "acme-tools" }],
      },
    });
    render(<McpAppGlobalViewPage server="plugin:acme-tools:server" toolName="demo-tool" pluginId="acme-tools" onClose={onClose} />);
    fireEvent.click(screen.getByTestId("mcp-app-more-actions"));
    fireEvent.click(screen.getByRole("menuitem", { name: "卸载插件" }));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining("plugin is policy managed"), "error", 5000));
    expect(onClose).not.toHaveBeenCalled();
    expect(useAppStore.getState().workbenchPreferences.pinnedMcpApps).toHaveLength(1);
    expect(mocks.toast).not.toHaveBeenCalledWith(expect.stringContaining("已卸载插件"), "success", expect.anything());
  });

  it("uninstall for a plain MCP server awaits mcp.remove and reports failures without closing", async () => {
    const onClose = vi.fn();
    mocks.awaitResult.mockResolvedValueOnce(failResult("mcp.remove", "MCP server 'demo-srv' is not editable"));
    render(<McpAppGlobalViewPage server="demo-srv" toolName="demo-tool" onClose={onClose} />);
    fireEvent.click(screen.getByTestId("mcp-app-more-actions"));
    fireEvent.click(screen.getByRole("menuitem", { name: "卸载" }));
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledWith(
      expect.objectContaining({ type: "mcp.remove", name: "demo-srv", conversation_id: "conv-1", workspace_root: "/work/ws" }),
      "mcp.remove",
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    ));
    expect(await screen.findByTestId("mcp-app-uninstall-error")).toHaveProperty("textContent", "MCP server 'demo-srv' is not editable");
    expect(onClose).not.toHaveBeenCalled();
    expect(useAppStore.getState().workbenchPreferences.pinnedMcpApps).toHaveLength(1);

    mocks.awaitResult.mockResolvedValueOnce(okResult("mcp.remove"));
    fireEvent.click(screen.getByTestId("mcp-app-more-actions"));
    fireEvent.click(screen.getByRole("menuitem", { name: "卸载" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(useAppStore.getState().workbenchPreferences.pinnedMcpApps).toHaveLength(0);
    expect(mocks.toast).toHaveBeenCalledWith("已移除 demo-srv", "success", 2200);
  });
});
