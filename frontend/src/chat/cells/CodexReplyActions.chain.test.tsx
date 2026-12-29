/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../stores";
import { notifyClientCommandReceived, registerWebSocketSender, resetPendingCommandResultsForTests } from "../../protocol/ws-outbox";
import { handleCommandResultEvent } from "../command-result-events";
import type { ClientCommand } from "../../protocol/events";
import { AssistantMarkdownCell } from "./AssistantMarkdownCell";

const mocks = vi.hoisted(() => ({ clipboard: vi.fn(async () => {}), toast: vi.fn() }));
vi.mock("../messages/MarkdownRenderer", async (importOriginal) => ({
  ...await importOriginal<typeof import("../messages/MarkdownRenderer")>(),
  MarkdownRenderer: ({ content }: { content: string }) => <p>{content}</p>,
}));
vi.mock("../../overlays/ToastContainer", () => ({ pushToast: mocks.toast }));
const initial = useAppStore.getState();
const commands: ClientCommand[] = [];
beforeEach(() => {
  commands.length = 0; mocks.clipboard.mockClear(); mocks.toast.mockClear();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: mocks.clipboard } });
  useAppStore.setState({ ...initial, appMode: "cowork", conversationId: "owner", workingDirectory: "C:/project", conversations: [{ id: "owner", title: "owner", updatedAt: "", workspaceRoot: "C:/project" }], isConnected: true,
    messages: [{ id: "user", role: "user", content: "Actual request", timestamp: 1 }, { id: "answer", role: "assistant", content: "Literal answer", timestamp: 2 }],
  }, true);
  registerWebSocketSender(command => { commands.push(command); return true; });
});
afterEach(async () => { cleanup(); await act(async () => resetPendingCommandResultsForTests()); registerWebSocketSender(null); vi.useRealTimers(); });
const view = () => render(<AssistantMarkdownCell conversationId="owner" workspaceRoot="C:/project" cell={{ kind: "assistant_markdown",
  id: "answer-cell", messageId: "answer", markdownSource: "Literal answer", phase: "final", copyable: true, createdAt: 2 }} />);
const settle = async (command: ClientCommand, level = "success") => act(async () => {
  handleCommandResultEvent({ type: "command.result", command: "context.fork", client_command_id: command.client_command_id,
    conversation_id: "owner", level, message: level === "error" ? "Actual fork failure" : "", data: { parent_conversation_id: "owner", branch_conversation_id: "real-branch" } });
});

const openActions = () => {
  fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
  return screen.getByRole("menuitem", { name: "在新聊天中创建分支" }) as HTMLButtonElement;
};

describe("Codex reply actions", () => {
  it("copies the answer and keeps only native work actions in the overflow menu", async () => {
    view();
    expect(screen.getAllByRole("button")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "复制回复" }));
    await waitFor(() => expect(mocks.clipboard).toHaveBeenCalledWith("Literal answer"));
    expect(await screen.findByRole("button", { name: "已复制" })).toBeTruthy();
    openActions();
    expect(screen.getAllByRole("menuitem")).toHaveLength(1);
    expect(screen.queryByRole("menuitem", { name: "重新生成" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "引用回复" })).toBeNull();
  });

  it("keeps the fork disabled until its semantic result, independent of transport receipt", async () => {
    view();
    fireEvent.click(openActions());
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ type: "context.fork", conversation_id: "owner", workspace_root: "C:/project", message_id: "answer", create_branch: true, activate: true });
    const pending = openActions();
    expect(pending.disabled).toBe(true);
    fireEvent.click(pending);
    expect(commands).toHaveLength(1);
    act(() => notifyClientCommandReceived(commands[0].client_command_id!));
    expect(pending.disabled).toBe(true);
    await settle(commands[0]);
    expect(screen.getByRole("menuitem", { name: "在新聊天中创建分支" }).getAttribute("disabled")).toBeNull();
  });

  it("reports a failed fork and permits retry without claiming a branch was created", async () => {
    view(); fireEvent.click(openActions());
    await settle(commands[0], "error");
    expect(mocks.toast).toHaveBeenCalledWith("Actual fork failure", "error");
    expect(useAppStore.getState().conversationId).toBe("owner");
    const retry = openActions();
    expect(retry.disabled).toBe(false);
    fireEvent.click(retry); expect(commands).toHaveLength(2);
    expect(commands[1].client_command_id).not.toBe(commands[0].client_command_id);
    await settle(commands[1]);
  });

  it("offers the existing chat retry and quotation actions only in chat mode", () => {
    useAppStore.setState({ appMode: "chat" }); view(); openActions();
    expect(screen.getByRole("menuitem", { name: "引用回复" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "重新生成" })).toBeTruthy();
  });

  it("does not render an empty overflow trigger for a readonly answer", () => {
    useAppStore.setState({ conversationId: "other" }); view();
    expect(screen.getByRole("button", { name: "复制回复" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "更多操作" })).toBeNull();
  });
});
