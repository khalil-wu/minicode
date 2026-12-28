import type { ClientCommand, CommandResultEvent } from "./events";
import { pushToast } from "../overlays/ToastContainer";
import { desktop, isDesktop, runtime } from "../desktop/runtime";
import { confirmedConversationDeleteId } from "./conversation-delete-result";
import { markTurnLocallyInterrupted } from "../chat/local-interrupted-turns";

type Sender = (command: ClientCommand) => boolean;
type SendClientCommandOptions = { silent?: boolean; sender?: Sender };
export type AwaitCommandResultOptions = {
  /** A caller may retain the actual session sender across confirmation. */
  sender?: Sender;
  timeoutMs?: number;
  silent?: boolean;
  /** The local transport accepted this captured command; no server receipt is implied. */
  onSubmitted?: () => void;
  onReceived?: () => void;
};

export const DEFAULT_COMMAND_RESULT_TIMEOUT_MS = 60_000;
export const LONG_COMMAND_RESULT_TIMEOUT_MS = 10 * 60_000;

export const isLiveThreadCommandType = (type: string): boolean =>
  type.startsWith("thread/realtime/") || type === "thread/sample" || type === "thread/sample/cancel"
  || type === "thread/increment_elicitation" || type === "thread/decrement_elicitation";

export class CommandNotSentError extends Error {}
/** The server explicitly rejected the command at the transport receipt boundary. */
export class CommandRejectedError extends Error {}

let sender: Sender | null = null;
let senderFailureReason: (() => string) | null = null;
function deletionHost() {
  const config = runtime();
  return JSON.stringify([config?.windowInstanceId, config?.remoteHost?.id, config?.remoteHost?.generation]);
}

const pendingCommandResults = new Map<string, {
  expectedCommand: string;
  conversationId?: string;
  deletionHost?: string;
  resolve: (event: CommandResultEvent) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  onReceived?: () => void;
}>();

export const notifyClientCommandReceived = (id: string): void => {
  const pending = pendingCommandResults.get(id);
  const received = pending?.onReceived;
  if (pending) pending.onReceived = undefined;
  received?.();
};

export const clientCommandIsAwaitingReceipt = (id: string): boolean =>
  pendingCommandResults.get(id)?.onReceived !== undefined;

export const createClientCommandId = (): string => {
  const randomPart = typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID().replace(/-/g, "")
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  return `cmd_${randomPart}`;
};

export const commandWithClientCommandId = (command: ClientCommand): ClientCommand => {
  if (typeof command.client_command_id === "string" && command.client_command_id) {
    return command;
  }
  return { ...command, client_command_id: createClientCommandId() };
};

export const registerWebSocketSender = (nextSender: Sender | null, failureReason?: () => string) => {
  sender = nextSender;
  senderFailureReason = nextSender && failureReason ? failureReason : null;
};

export const getWebSocketSender = (): Sender | null => sender;

const sendFailureMessage = (): string => senderFailureReason?.() || "连接已断开";

const shouldNotifyOffline = (command: ClientCommand, options?: SendClientCommandOptions): boolean =>
  !options?.silent && !(command as ClientCommand & { silent?: boolean }).silent;

const submitClientCommand = (command: ClientCommand, options?: SendClientCommandOptions): boolean => {
  const transportSender = options?.sender ?? sender;
  if (!transportSender) {
    if (shouldNotifyOffline(command, options)) {
      pushToast("操作失败：连接已断开。", "error", 3000);
    }
    return false;
  }
  const sent = transportSender(command);
  if (!sent && shouldNotifyOffline(command, options)) {
    pushToast(`操作失败：${sendFailureMessage()}。`, "error", 3000);
  }
  return sent;
};

export const sendClientCommand = (command: ClientCommand, options?: SendClientCommandOptions): boolean => {
  if (command.type !== "interrupt") return submitClientCommand(command, options);
  // Escape, palette and side-chat stops share the composer's result registry.
  // Keep returning synchronous transport acceptance to these callers.
  let submitted = false;
  void sendClientCommandAwaitResult(command, "interrupt", { ...options, onSubmitted: () => { submitted = true; } })
    .then(result => {
      if (!commandResultSucceeded(result) && shouldNotifyOffline(command, options)) pushToast(result.message, "error", 4500);
    }, error => {
      if (submitted && shouldNotifyOffline(command, options)) pushToast(String(error.message || error), "error", 4500);
    });
  return submitted;
};

export const sendConversationDeleteCommand = async (
  command: Extract<ClientCommand, { type: "conversation.delete" }>,
): Promise<boolean> => {
  const resultPromise = sendClientCommandAwaitResult(
    { ...command, client_resource_cleanup: isDesktop() },
    "conversation.delete",
    // Isolated-worktree deletion may include a recoverable snapshot and
    // several bounded git operations.  Give that authoritative backend fence
    // the long-operation budget instead of reporting a false failure at the
    // generic 60-second command timeout.
    { silent: true, timeoutMs: LONG_COMMAND_RESULT_TIMEOUT_MS },
  );
  try {
    const result = await resultPromise;
    if (confirmedConversationDeleteId(result) === command.conversation_id) return true;
    pushToast(result.message || "会话删除失败，请稍后重试。", "error", 6000);
    return false;
  } catch (error) {
    pushToast(
      error instanceof Error ? error.message : "会话删除失败，请检查连接后重试。",
      "error",
      6000,
    );
    return false;
  }
};

export const sendClientCommandAwaitResult = (
  command: ClientCommand,
  expectedCommand: string,
  options: AwaitCommandResultOptions = {},
): Promise<CommandResultEvent> => {
  const commandWithId = commandWithClientCommandId(command);
  const clientCommandId = String(commandWithId.client_command_id || "");
  const configuredTimeout = Number(options.timeoutMs ?? DEFAULT_COMMAND_RESULT_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0
    ? configuredTimeout
    : DEFAULT_COMMAND_RESULT_TIMEOUT_MS;
  return new Promise<CommandResultEvent>((resolve, reject) => {
    const previous = pendingCommandResults.get(clientCommandId);
    if (previous) {
      clearTimeout(previous.timer);
      previous.reject(new Error(`命令 ${expectedCommand} 替换了先前的待处理请求`));
    }
    const timer = setTimeout(() => {
      const pending = pendingCommandResults.get(clientCommandId);
      if (!pending || pending.expectedCommand !== expectedCommand) return;
      pendingCommandResults.delete(clientCommandId);
      pending.reject(new Error(
        `操作超时：${expectedCommand} 在 ${Math.ceil(timeoutMs / 1000)} 秒内没有返回结果`,
      ));
    }, timeoutMs);
    pendingCommandResults.set(clientCommandId, {
      expectedCommand,
      ...(commandWithId.type === "conversation.delete" || commandWithId.type === "conversation.archive"
        || commandWithId.type === "conversation.unarchive" ? { conversationId: commandWithId.conversation_id } : {}),
      ...(commandWithId.type === "conversation.delete" ? { deletionHost: deletionHost() } : {}),
      resolve: commandWithId.type !== "interrupt" ? resolve : result => {
        if (commandResultSucceeded(result)) {
          markTurnLocallyInterrupted(commandWithId.turn_id, commandWithId.message_id, commandWithId.conversation_id);
        }
        resolve(result);
      },
      reject,
      timer,
      onReceived: options.onReceived,
    });
    try {
      if (submitClientCommand(commandWithId, { silent: options.silent, sender: options.sender })) {
        options.onSubmitted?.();
        return;
      }
    } catch (error) {
      clearTimeout(timer);
      if (pendingCommandResults.get(clientCommandId)?.timer === timer) pendingCommandResults.delete(clientCommandId);
      reject(error);
      return;
    }
    const pending = pendingCommandResults.get(clientCommandId);
    if (pending) clearTimeout(pending.timer);
    pendingCommandResults.delete(clientCommandId);
    reject(new CommandNotSentError(sendFailureMessage()));
  });
};

/**
 * Wait for the backend's semantic acceptance of a blocking-prompt response.
 * A transport ACK only admits the command durably; it neither settles the
 * prompt nor proves the tool ran. All prompt responses use the existing
 * command-result registry, including control responses and cancellations.
 */
export const sendPromptResponseCommand = async (
  command: ClientCommand,
): Promise<CommandResultEvent> => {
  const result = await sendClientCommandAwaitResult(command, command.type);
  if (isDesktop() && result.level === "success" && (command.type === "control_response" || command.type === "control_cancel_request") && command.conversation_id) {
    void desktop()?.hideNotifications({ requestId: command.request_id, conversationId: command.conversation_id, turnId: command.turn_id, messageId: command.message_id,
      ...(command.type === "control_response" ? { taskId: command.task_id } : {}) });
  }
  return result;
};

/** Control decisions and live thread requests lose their response owner on disconnect. */
export const rejectPendingConnectionResults = (reason: string): string[] => {
  const ids = Array.from(pendingCommandResults.entries())
    .filter(([, pending]) => pending.expectedCommand === "control_response"
      || pending.expectedCommand === "control_cancel_request" || isLiveThreadCommandType(pending.expectedCommand))
    .map(([id]) => id);
  for (const id of ids) rejectClientCommandResult(id, reason);
  return ids;
};

export const commandResultSucceeded = (event: CommandResultEvent): boolean => {
  const level = String(event.level || "").toLowerCase();
  return level !== "error" && level !== "failed";
};

export const resolveClientCommandResult = (event: CommandResultEvent & { client_command_id?: string }): boolean => {
  const clientCommandId = event.client_command_id || (typeof event.data?.client_command_id === "string"
    ? event.data.client_command_id
    : "");
  if (!clientCommandId) return false;
  const pending = pendingCommandResults.get(clientCommandId);
  if (!pending || pending.expectedCommand !== event.command) return false;
  if (pending.conversationId !== undefined) {
    if ((event.data?.client_command_id && event.data.client_command_id !== clientCommandId)
      || (event.conversation_id && event.conversation_id !== pending.conversationId)
      || (event.data?.conversation_id && event.data.conversation_id !== pending.conversationId)) return false;
    if (pending.deletionHost !== undefined && pending.deletionHost !== deletionHost()) {
      rejectClientCommandResult(clientCommandId, "会话所属主机已更改。");
      return false;
    }
    // A previous host may replay a pre-commit checkpoint warning before the final result.
    if (event.command === "conversation.delete" && event.level === "warning" && event.data?.deleted === undefined
      && Array.isArray(event.data?.cleanup_errors) && event.data.cleanup_errors.includes("run_checkpoints")) return false;
  }
  pendingCommandResults.delete(clientCommandId);
  clearTimeout(pending.timer);
  pending.resolve(event);
  return true;
};

export const rejectClientCommandResult = (
  clientCommandId: string,
  reason: string,
  error: Error = new Error(reason || "Command was rejected by the server"),
): boolean => {
  const pending = pendingCommandResults.get(clientCommandId);
  if (!pending) return false;
  pendingCommandResults.delete(clientCommandId);
  clearTimeout(pending.timer);
  pending.reject(error);
  return true;
};

export const rejectAllPendingCommandResults = (reason: string): number => {
  const pendingEntries = Array.from(pendingCommandResults.values());
  pendingCommandResults.clear();
  for (const pending of pendingEntries) {
    clearTimeout(pending.timer);
    pending.reject(new Error(reason || "Connection closed before the operation completed"));
  }
  return pendingEntries.length;
};

export const resetPendingCommandResultsForTests = () => {
  rejectAllPendingCommandResults("Pending command result reset");
};
