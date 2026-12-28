import { useEffect, useMemo, useState } from "react";
import { getContentBlocks, getToolCallsFromMessage } from "../lib/content-blocks";
import { getWebSocket } from "../hooks/useWebSocket";
import { pushToast } from "../overlays/ToastContainer";
import { useAppStore } from "../stores";
import { conversationWorkspacePath } from "../stores/shared-helpers";
import type { ChatMessage } from "../stores/types";
import { chatContextInputsKey, collectConversationResourceProvenance } from "./conversation-sources";
import { loadCompleteConversationMessages } from "./conversation-history";
import { conversationSourcesPresentation } from "./conversation-source-details";

/** Full history stays in this read projection; live message/tool owners win. */
export function resourceMessagesWithHistory(history: ChatMessage[], live: ChatMessage[]): ChatMessage[] {
  const messages = new Map(history.map(message => [message.id, message]));
  for (const message of live) {
    const earlier = messages.get(message.id);
    if (!earlier) { messages.set(message.id, message); continue; }
    const records = new Map(getToolCallsFromMessage(earlier).map(record => [record.id, record]));
    for (const record of getToolCallsFromMessage(message)) records.set(record.id, record);
    messages.set(message.id, { ...earlier, ...message,
      blocks: [...getContentBlocks(message).filter(block => block.type !== "tool_call"),
        ...[...records.values()].map(record => ({ type: "tool_call" as const, record }))],
      toolPage: earlier.toolPage?.revision === message.toolPage?.revision ? earlier.toolPage : message.toolPage,
    });
  }
  return [...messages.values()];
}

export function useConversationResources(conversationId: string | null, active = true) {
  const inputsKey = useAppStore(state => chatContextInputsKey(state.getVisibleMessages(conversationId || undefined)));
  const conversation = useAppStore(state => state.conversations.find(item => item.id === conversationId));
  const historyPage = useAppStore(state => conversationId ? state.conversationHistoryPages[conversationId] : undefined);
  const isConnected = useAppStore(state => state.isConnected);
  const sessionId = isConnected ? getWebSocket()?.sessionId || "" : "";
  const workspaceRoot = conversationWorkspacePath(conversation);
  const live = useMemo(() => useAppStore.getState().getVisibleMessages(conversationId || undefined), [conversationId, inputsKey]);
  const [history, setHistory] = useState<{ id: string; sessionId: string; workspaceRoot: string; fetchKey: string; messages: ChatMessage[] } | null>(null);
  const missingMessageCount = Math.max(0, (conversation?.messageCount ?? 0) - live.length);
  const needsHistory = Boolean(historyPage?.hasMore || missingMessageCount > 0
    || live.some(message => (message.toolPage?.remaining ?? 0) > 0));
  const pageKey = JSON.stringify([
    historyPage?.beforeMessageId ?? null,
    Boolean(historyPage?.hasMore),
    historyPage?.hasMore ? 0 : missingMessageCount,
    live.filter(message => (message.toolPage?.remaining ?? 0) > 0).map(message => [message.id, message.toolPage?.before, message.toolPage?.remaining, message.toolPage?.revision]),
  ]);
  useEffect(() => {
    if (!needsHistory || !conversationId || !sessionId) {
      setHistory(null);
      return;
    }
    if (!active || !isConnected) return;
    if (history && history.id === conversationId && history.sessionId === sessionId
      && history.workspaceRoot === workspaceRoot && history.fetchKey === pageKey) {
      return;
    }
    const controller = new AbortController();
    const owner = { id: conversationId, sessionId, messages: live, historyPage, messageCount: conversation?.messageCount };
    void loadCompleteConversationMessages(owner, { signal: controller.signal }).then(messages => {
      if (!controller.signal.aborted) {
        setHistory({ id: owner.id, sessionId: owner.sessionId, workspaceRoot, fetchKey: pageKey, messages });
      }
    }).catch(error => {
      if (!controller.signal.aborted) pushToast(error instanceof Error ? error.message : String(error), "error");
    });
    return () => controller.abort();
  }, [active, conversationId, isConnected, needsHistory, pageKey, sessionId, workspaceRoot]);
  return useMemo(() => {
    const messages = needsHistory && history?.id === conversationId && history.workspaceRoot === workspaceRoot && history.sessionId === sessionId
      ? resourceMessagesWithHistory(history.messages, live) : live;
    const inventory = collectConversationResourceProvenance(messages, { conversationId: conversationId || undefined, workspaceRoot });
    const rank = (source: typeof inventory.sources[number]) => source.kind === "web_search" ? 3 : source.kind === "mcp" ? 2 : source.kind === "url" ? 1 : 0;
    return { ...inventory, sources: conversationSourcesPresentation(inventory.sources, messages).sort((left, right) => rank(left) - rank(right)), messages, workspaceRoot };
  }, [conversationId, history, live, needsHistory, sessionId, workspaceRoot]);
}
