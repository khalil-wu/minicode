import { useAppStore } from "../stores";
import { uniqueMessageId } from "../stores/shared-helpers";
import { loadEarlierConversationMessages } from "./historyPagination";
import type { ChatMessage, ChatSlice } from "../stores/types";

export interface RevealMessageLocator {
  messageId?: string;
  turnId?: string;
  itemId?: string;
}

const revealLocatorMetadata = new Map<string, RevealMessageLocator>();

function messageContainsItemId(message: ChatMessage, itemId: string): boolean {
  if (!itemId) return false;
  if (message.id === itemId) return true;
  for (const block of message.blocks ?? []) {
    if (block.type === "text" && block.itemId === itemId) return true;
    if (block.type === "thinking" && block.item_id === itemId) return true;
    if (block.type === "tool_call" && block.record.id === itemId) return true;
    if (block.type === "progress" && (block.id === itemId || block.toolCallId === itemId)) return true;
  }
  return false;
}

/** Resolve a reveal target by exact messageId, embedded block/tool itemId, or turnId. */
export function resolveRevealedMessage(
  messages: readonly ChatMessage[],
  target: { messageId: string; requestId?: string },
  explicitLocator?: RevealMessageLocator,
): ChatMessage | undefined {
  const locator = explicitLocator ?? (target.requestId ? revealLocatorMetadata.get(target.requestId) : undefined);
  const directMessageId = locator?.messageId?.trim() || target.messageId.trim();
  if (directMessageId) {
    const exact = messages.find((message) => message.id === directMessageId);
    if (exact) return exact;
  }
  const itemId = locator?.itemId?.trim() || target.messageId.trim();
  if (itemId) {
    const byItem = messages.find((message) => messageContainsItemId(message, itemId));
    if (byItem) return byItem;
  }
  const turnId = locator?.turnId?.trim() || target.messageId.trim();
  if (turnId) {
    const byTurn = messages.filter((message) => message.turnId === turnId || message.id === turnId);
    if (byTurn.length > 0) {
      return byTurn.find((message) => message.role === "assistant") ?? byTurn[0];
    }
  }
  return undefined;
}

export function clearRevealMessageLocator(requestId?: string): void {
  if (requestId) revealLocatorMetadata.delete(requestId);
}

export function revealConversationMessage(
  conversationId: string,
  targetOrMessageId: string | RevealMessageLocator,
): void {
  const locator: RevealMessageLocator = typeof targetOrMessageId === "string"
    ? { messageId: targetOrMessageId }
    : targetOrMessageId;
  const fallbackId = locator.messageId?.trim() || locator.itemId?.trim() || locator.turnId?.trim() || "";
  if (!fallbackId) return;
  const state = useAppStore.getState();
  const existingMessages = state.conversationId === conversationId
    ? state.messages
    : (state.conversationMessages[conversationId] ?? []);
  const resolved = resolveRevealedMessage(existingMessages, { messageId: fallbackId }, locator);
  const requestId = uniqueMessageId("reveal");
  if (typeof targetOrMessageId !== "string") {
    revealLocatorMetadata.set(requestId, locator);
  }
  useAppStore.setState({
    messageRevealTarget: {
      conversationId,
      messageId: resolved?.id ?? fallbackId,
      requestId,
    },
  });
  if (state.conversationId !== conversationId) state.requestConversationSwitch(conversationId);
  const chat = useAppStore.getState().panelSlots.find((slot) => slot.kind === "chat");
  if (chat) useAppStore.getState().focusPanel(chat.id);
}

/** Follow the existing history cursor until the actual producing message is loaded. */
export async function loadRevealMessage(target: NonNullable<ChatSlice["messageRevealTarget"]>): Promise<"found" | "missing" | "cancelled" | "failed"> {
  const matchesTarget = (messages: readonly ChatMessage[]): ChatMessage | undefined =>
    resolveRevealedMessage(messages, target);

  for (;;) {
    const state = useAppStore.getState();
    if (state.messageRevealTarget?.requestId !== target.requestId || state.conversationId !== target.conversationId) {
      revealLocatorMetadata.delete(target.requestId);
      return "cancelled";
    }
    const found = matchesTarget(state.messages);
    if (found) {
      if (found.id !== target.messageId) {
        useAppStore.setState({ messageRevealTarget: { ...target, messageId: found.id } });
      }
      return "found";
    }
    const page = state.conversationHistoryPages[target.conversationId];
    if (!page?.hasMore) {
      revealLocatorMetadata.delete(target.requestId);
      return "missing";
    }
    await loadEarlierConversationMessages(target.conversationId);
    const current = useAppStore.getState();
    if (current.messageRevealTarget?.requestId !== target.requestId || current.conversationId !== target.conversationId) {
      revealLocatorMetadata.delete(target.requestId);
      return "cancelled";
    }
    const foundAfterLoad = matchesTarget(current.messages);
    if (foundAfterLoad) {
      if (foundAfterLoad.id !== target.messageId) {
        useAppStore.setState({ messageRevealTarget: { ...target, messageId: foundAfterLoad.id } });
      }
      return "found";
    }
    if (current.conversationHistoryPages[target.conversationId]?.beforeMessageId === page.beforeMessageId) {
      revealLocatorMetadata.delete(target.requestId);
      return "failed";
    }
  }
}
