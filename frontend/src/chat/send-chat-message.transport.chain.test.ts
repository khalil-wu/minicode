/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import type { WebSocketHandle } from "../hooks/useWebSocket";
import type { ClientCommand, UserMessageCommand } from "../protocol/events";
import { notifyClientCommandReceived, registerWebSocketSender, resetPendingCommandResultsForTests, resolveClientCommandResult } from "../protocol/ws-outbox";
import { useAppStore, waitComposerDraftRecovery } from "../stores";
import { emptyComposerDraft } from "../stores/composer-drafts";
import { resetPendingUserMessagesForTests, sendChatMessage } from "./send-chat-message";

const wire = vi.hoisted(() => ({ commands: [] as ClientCommand[] }));
vi.mock("../hooks/useWebSocket", () => ({
  getWebSocket: (): WebSocketHandle => ({
    sessionId: "later-session",
    send: command => { wire.commands.push(command); return true; },
    close() {},
    reconnect() {},
    subscribe: () => () => {},
  }),
  subscribeWebSocketEvents: () => () => {},
}));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

const root = "C:/captured-source";
const attachment = { id: "new-draft-file", name: "new.txt", type: "text/plain", size: 3, status: "ready" as const };
const capturedTransport = (accepted = true) => {
  const commands: ClientCommand[] = [];
  const send = vi.fn((command: ClientCommand) => { commands.push(command); return accepted; });
  const handle: WebSocketHandle = {
    sessionId: "captured-session", send, close() {}, reconnect() {}, subscribe: () => () => {},
  };
  return { commands, handle };
};
const holdConfirmation = () => {
  let confirm!: (accepted: boolean) => void;
  const confirmation = new Promise<boolean>(resolve => { confirm = resolve; });
  useAppStore.setState({ pendingPermissionModeChanges: { source: { workspaceRoot: root, confirmation } } });
  return () => {
    useAppStore.setState({ pendingPermissionModeChanges: {} });
    confirm(true);
  };
};

beforeEach(async () => {
  await waitComposerDraftRecovery();
  resetPendingCommandResultsForTests();
  resetPendingUserMessagesForTests();
  wire.commands = [];
  registerWebSocketSender(command => { wire.commands.push(command); return true; });
  useAppStore.setState({
    ...emptyComposerDraft(), conversationId: "source", workingDirectory: root,
    conversations: [{ id: "source", title: "source", workspaceRoot: root }],
    messages: [], conversationMessages: {}, conversationStreaming: {}, sideChats: {},
    retainedComposerInputs: {}, isConnected: true, isStreaming: false, runtimeSession: null,
    composerDraftsReady: true, pendingConversationSwitchId: null, pendingPermissionModeChanges: {},
    draft: "newer unsent draft", attachments: [attachment],
  });
});
afterEach(() => {
  registerWebSocketSender(null);
  resetPendingCommandResultsForTests();
  resetPendingUserMessagesForTests();
  useAppStore.setState({ isConnected: false, pendingPermissionModeChanges: {} });
});

it("sends the original source attachment through its captured connection after confirmation and waits for the real result", async () => {
  const captured = capturedTransport();
  const confirm = holdConfirmation();
  let settled = false;
  const submission = Promise.resolve(sendChatMessage({
    transport: captured.handle, conversationId: "source", displayContent: "image comments",
    attachments: [{ id: "image", artifact_id: "original-image", file_name: "source.png", media_type: "image/png", kind: "image" }],
    allowWhileStreaming: true, awaitAdmission: true,
  })).then(result => { settled = true; return result; });
  expect(captured.commands).toEqual([]);
  confirm();
  await waitFor(() => expect(captured.commands).toHaveLength(1));
  const command = captured.commands[0] as UserMessageCommand;
  expect(command).toMatchObject({ type: "user_message", conversation_id: "source", attachments: [expect.objectContaining({ artifact_id: "original-image" })] });
  expect(wire.commands).toEqual([]);
  notifyClientCommandReceived(command.client_command_id!);
  await Promise.resolve();
  expect(settled).toBe(false);
  expect(resolveClientCommandResult({
    type: "command.result", command: "user_message", client_command_id: command.client_command_id,
    level: "success", message: "", data: { admitted: true, conversation_id: "source" },
  })).toBe(true);
  await expect(submission).resolves.toBe(true);
  expect(useAppStore.getState()).toMatchObject({ draft: "newer unsent draft", attachments: [attachment] });
});

it.each(["aborted", "unmounted"] as const)("does not send an %s source after its confirmation wait", async reason => {
  const captured = capturedTransport();
  const confirm = holdConfirmation();
  const controller = new AbortController();
  const error = new Error("original source closed");
  let active = true;
  const submission = Promise.resolve(sendChatMessage({
    transport: captured.handle, signal: controller.signal, active: () => active,
    conversationId: "source", displayContent: "unsent source", allowWhileStreaming: true,
  }));
  if (reason === "aborted") controller.abort(error);
  else active = false;
  const outcome = reason === "aborted" ? expect(submission).rejects.toBe(error) : expect(submission).resolves.toBe(false);
  confirm();
  await outcome;
  expect(captured.commands).toEqual([]);
  expect(wire.commands).toEqual([]);
  expect(useAppStore.getState()).toMatchObject({ messages: [], draft: "newer unsent draft", attachments: [attachment] });
});

it("preserves the draft when the captured sender refuses the message while a later connection could accept it", async () => {
  const captured = capturedTransport(false);
  const submitted = vi.fn();
  await expect(sendChatMessage({
    transport: captured.handle, conversationId: "source", displayContent: "source input",
    allowWhileStreaming: true, awaitAdmission: true, onSubmitted: submitted,
  })).resolves.toBe(false);
  expect(captured.commands).toHaveLength(1);
  expect(wire.commands).toEqual([]);
  expect(submitted).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ draft: "newer unsent draft", attachments: [attachment] });
});
