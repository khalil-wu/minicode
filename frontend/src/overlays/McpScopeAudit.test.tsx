// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectorsTab } from "./ConnectorsTab";
import { useAppStore } from "../stores";
import { handlePeripheralEvent } from "../chat/peripheral-events";
import { handleRuntimeEvent } from "../chat/runtime-events";
import { handleSessionEvent } from "../chat/session-events";
import { createStreamBuffer } from "../lib/stream-buffer";
import { sendClientCommand, sendClientCommandAwaitResult } from "../protocol/ws-outbox";

vi.mock("../protocol/ws-outbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/ws-outbox")>(),
  sendClientCommandAwaitResult: vi.fn(), sendClientCommand: vi.fn(() => true),
}));
vi.mock("./ToastContainer", () => ({ pushToast: vi.fn() }));
beforeEach(() => {
  vi.clearAllMocks();
  useAppStore.setState({ conversationId: "A", workingDirectory: "C:/workspace-A", mcpServers: [{ name: "shared", status: "connected", phase: "connected", capabilities: { resources: true } }] });
});
afterEach(cleanup);

it("ignores old workspace status, lifecycle and progress after a switch", () => {
  useAppStore.setState({ conversationId: "B", workingDirectory: "C:/workspace-B" });
  handlePeripheralEvent({ type: "mcp_status", conversation_id: "A", workspace_root: "C:/workspace-A", servers: [{ name: "old-A", status: "connected" }] });
  handleRuntimeEvent({ type: "mcp.lifecycle", conversation_id: "A", workspace_root: "C:/workspace-A", server_name: "shared", phase: "failed" });
  handleRuntimeEvent({ type: "mcp.progress", conversation_id: "A", workspace_root: "C:/workspace-A", server_name: "shared", operation: "connect", status: "failed" });
  expect(useAppStore.getState().mcpServers).toEqual([{ name: "shared", status: "connected", phase: "connected", capabilities: { resources: true } }]);
  handlePeripheralEvent({ type: "mcp_status", conversation_id: "B", workspace_root: "C:/workspace-B", servers: [{ name: "current-B", status: "connected" }] });
  expect(useAppStore.getState().mcpServers[0].name).toBe("current-B");
});

it("also rejects the old workspace when the conversation identity is unchanged", () => {
  useAppStore.setState({ workingDirectory: "C:/workspace-new" });
  handlePeripheralEvent({ type: "mcp_status", conversation_id: "A", workspace_root: "C:/workspace-A", servers: [{ name: "old-A", status: "connected" }] });
  expect(useAppStore.getState().mcpServers[0].name).toBe("shared");
});

it("clears the previous MCP catalog when one conversation changes workspace", () => {
  useAppStore.getState().setWorkingDirectory("c:\\workspace-A\\");
  expect(useAppStore.getState().mcpServers[0].name).toBe("shared");
  useAppStore.getState().setWorkingDirectory("C:/workspace-empty");
  expect(useAppStore.getState().mcpServers).toEqual([]);
  handlePeripheralEvent({ type: "mcp_status", conversation_id: "A", workspace_root: "C:/workspace-A", servers: [{ name: "late-A", status: "connected" }] });
  expect(useAppStore.getState().mcpServers).toEqual([]);
  handlePeripheralEvent({ type: "mcp_status", conversation_id: "A", workspace_root: "C:/workspace-empty", servers: [] });
  expect(useAppStore.getState().mcpServers).toEqual([]);
});

it("requests the committed owner's catalog when startup precedes the switch event", async () => {
  handlePeripheralEvent({ type: "mcp_status", conversation_id: "B", workspace_root: "C:/workspace-B", servers: [{ name: "current-B", status: "connected" }] });
  expect(useAppStore.getState().mcpServers[0].name).toBe("shared");
  handleSessionEvent({ type: "conversation.switched", conversation_id: "B", conversation: {
    id: "B", title: "B", workspace_root: "C:/workspace-B", transcript: [],
  } }, { textStreamBuffer: createStreamBuffer(() => {}), thinkingStreamBuffer: createStreamBuffer(() => {}) });
  expect(useAppStore.getState()).toMatchObject({ conversationId: "B", workingDirectory: "C:/workspace-B" });
  // Catalog work is deferred until after the new transcript owner commits.
  expect(sendClientCommand).not.toHaveBeenCalled();
  await waitFor(() => expect(sendClientCommand).toHaveBeenCalledWith({
    type: "mcp.list", conversation_id: "B", workspace_root: "C:/workspace-B",
  }, { silent: true }));
  handlePeripheralEvent({ type: "mcp_status", conversation_id: "B", workspace_root: "C:/workspace-B", servers: [{ name: "current-B", status: "connected" }] });
  expect(useAppStore.getState().mcpServers[0].name).toBe("current-B");
});

it.each(["old-first", "current-first"])("keeps same-name MCP configuration and editor drafts with their workspace (%s)", async order => {
  useAppStore.setState({ isConnected: true, draft: "untouched composer draft", mcpServers: [{
    name: "shared", status: "connected", phase: "connected", editable: true, transport: "stdio", command: "A-server",
  }] });
  render(<ConnectorsTab />);
  fireEvent.click(screen.getByRole("button", { name: "编辑 shared" }));
  fireEvent.change(screen.getByRole("textbox", { name: "启动命令" }), { target: { value: "A unsaved command" } });
  const status = (owner: string, command: string) => ({ type: "mcp_status", conversation_id: owner,
    workspace_root: `C:/workspace-${owner}`, servers: [{ name: "shared", status: "connected", phase: "connected",
      editable: true, transport: "stdio", command }] });
  act(() => {
    useAppStore.setState({ conversationId: "B", workingDirectory: "C:/workspace-B" });
    handlePeripheralEvent(status("B", "B-server"));
  });
  fireEvent.click(screen.getByRole("button", { name: "编辑 shared" }));
  expect(screen.getByRole("textbox", { name: "启动命令" })).toHaveProperty("value", "B-server");
  fireEvent.change(screen.getByRole("textbox", { name: "启动命令" }), { target: { value: "B unsaved command" } });
  act(() => {
    for (const owner of order === "old-first" ? ["A", "B"] : ["B", "A"]) {
      handlePeripheralEvent(status(owner, `${owner}-updated-server`));
    }
  });
  expect(useAppStore.getState().mcpServers[0].command).toBe("B-updated-server");
  expect(screen.getByRole("textbox", { name: "启动命令" })).toHaveProperty("value", "B unsaved command");
  act(() => {
    useAppStore.setState({ conversationId: "A", workingDirectory: "C:/workspace-A" });
    handlePeripheralEvent(status("A", "A-server"));
  });
  expect(screen.getByRole("textbox", { name: "启动命令" })).toHaveProperty("value", "A unsaved command");
  expect(useAppStore.getState().mcpServers[0].command).toBe("A-server");
  expect(useAppStore.getState().draft).toBe("untouched composer draft");
  expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
});

it("keeps same-name MCP configuration drafts scoped and preserves a new workspace edit on a late save receipt", async () => {
  const completions: Array<(value: Awaited<ReturnType<typeof sendClientCommandAwaitResult>>) => void> = [];
  vi.mocked(sendClientCommandAwaitResult).mockImplementation(() => new Promise((resolve) => completions.push(resolve)));
  const server = (command: string) => ({ name: "shared", status: "connected" as const, phase: "connected" as const,
    transport: "stdio" as const, command, args: [], editable: true, capabilities: { resources: true } });
  useAppStore.setState({ isConnected: true, mcpServers: [server("workspace-A-command")] });
  render(<ConnectorsTab />);
  fireEvent.click(screen.getByRole("button", { name: "编辑 shared" }));
  fireEvent.change(screen.getByRole("textbox", { name: "启动命令" }), { target: { value: "workspace-A-draft" } });
  fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
  await waitFor(() => expect(completions).toHaveLength(1));
  act(() => useAppStore.setState({ conversationId: "B", workingDirectory: "C:/workspace-B", mcpServers: [server("workspace-B-command")] }));
  fireEvent.click(screen.getByRole("button", { name: "编辑 shared" }));
  expect(screen.getByRole("textbox", { name: "启动命令" })).toHaveProperty("value", "workspace-B-command");
  fireEvent.change(screen.getByRole("textbox", { name: "启动命令" }), { target: { value: "workspace-B-draft" } });
  const result = { type: "command.result" as const, command: "mcp.update", level: "success", message: "Saved", data: { configuration_saved: true } };
  await act(async () => completions[0](result));
  expect(screen.getByRole("textbox", { name: "启动命令" })).toHaveProperty("value", "workspace-B-draft");
  fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
  await waitFor(() => expect(completions).toHaveLength(2));
  expect(vi.mocked(sendClientCommandAwaitResult).mock.calls[0][0]).toMatchObject({
    conversation_id: "A", workspace_root: "C:/workspace-A",
    type: "mcp.update", original_name: "shared", command: "workspace-A-draft", previous_config: { command: "workspace-A-command" },
  });
  expect(vi.mocked(sendClientCommandAwaitResult).mock.calls[1][0]).toMatchObject({
    conversation_id: "B", workspace_root: "C:/workspace-B",
    type: "mcp.update", original_name: "shared", command: "workspace-B-draft", previous_config: { command: "workspace-B-command" },
  });
  await act(async () => completions[1](result));
  expect(screen.queryByRole("textbox", { name: "启动命令" })).toBeNull();
  expect(screen.getByRole("button", { name: "编辑 shared" })).toBeTruthy();
});
