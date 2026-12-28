import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "./api";
import type { ConversationSummaryPayload } from "./conversation-types";
import { getWebSocket } from "../hooks/useWebSocket";
import { toConversationMeta } from "../chat/session-events";
import { canPublishDirectoryConversation, mergeDirectoryConversation } from "../chat/directory-conversation-state";
import { clearSideChatTabRequests, projectSideChatDirectory } from "../chat/open-side-chat";
import { useAppStore } from "../stores";

export type DirectoryQuery = { cursor?: string | null; limit?: number; archived?: boolean;
  conversation_type?: "main" | "side_chat" | null; attached_to_thread_id?: string; parent_thread_id?: string;
  sort_key?: "created_at" | "updated_at"; project_id?: string | null; cwd?: string | string[];
  sidebar_scope?: "recent" | "project"; sidebar_project?: string; use_state_db_only?: boolean };
export interface DirectoryPage { data: ConversationSummaryPayload[]; next_cursor: string | null;
  backwards_cursor: string | null; inventory_instance_id: string; inventory_revision: number }

export async function fetchConversationDirectory(query: DirectoryQuery, sessionId: string, signal?: AbortSignal): Promise<DirectoryPage> {
  const url = new URL(`${apiBase()}/api/conversations/list`);
  url.searchParams.set("session_id", sessionId);
  const response = await fetchWithTimeout(url, { method: "POST", headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ conversation_type: "main", ...query }), signal });
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  return response.json() as Promise<DirectoryPage>;
}

export function publishDirectoryPage(page: DirectoryPage, sessionId: string, scope?: { projectKey?: string }) {
  if (getWebSocket()?.sessionId !== sessionId) return false;
  const state = useAppStore.getState();
  if (state.conversationInventoryInstanceId && (state.conversationInventoryInstanceId !== page.inventory_instance_id
    || page.inventory_revision < state.conversationInventoryRevision)) return false;
  const existing = new Map(state.conversations.map(item => [item.id, item]));
  const updated: ReturnType<typeof toConversationMeta>[] = [];
  for (const payload of page.data) {
    const incoming = toConversationMeta(payload);
    if (!canPublishDirectoryConversation(incoming.id, page.inventory_revision, state.conversationInventoryRemovedAt)) continue;
    const current = existing.get(incoming.id);
    if (mergeDirectoryConversation(incoming, current, state.sideChats[incoming.id]) !== incoming) continue;
    existing.set(incoming.id, incoming);
    updated.push(incoming);
    if (incoming.archived && state.sideChats[incoming.id]) clearSideChatTabRequests(incoming.id);
  }
  useAppStore.setState({ ...projectSideChatDirectory(state, updated), conversations: [...existing.values()],
    conversationInventoryInstanceId: page.inventory_instance_id,
    ...(scope ? { conversationDirectory: {
      nextCursor: scope.projectKey === undefined ? page.next_cursor : state.conversationDirectory?.nextCursor ?? null,
      projectCursors: { ...state.conversationDirectory?.projectCursors,
        ...(scope.projectKey !== undefined ? { [scope.projectKey]: page.next_cursor } : {}) },
    } } : {}) });
  for (const item of updated) if (item.agentMode !== undefined)
    useAppStore.getState().syncConversationAgentMode(item.agentMode, item.id, undefined, item.revision);
  return true;
}

// 509236.9d5822ab29.js, wxT3. Attached threads are paged independently
// of the main sidebar. Older MiniCode side_chat records store only a parent.
export async function fetchSavedSideChats(parent: string, sessionId: string, signal: AbortSignal) {
  const pages: DirectoryPage[] = [];
  for (const scope of [
    { conversation_type: null, attached_to_thread_id: parent },
    { conversation_type: "side_chat" as const, parent_thread_id: parent },
  ]) {
    let cursor: string | null = null;
    const seen = new Set<string>();
    do {
      signal.throwIfAborted();
      const page = await fetchConversationDirectory({ ...scope, archived: false, cursor, limit: 100, use_state_db_only: true }, sessionId, signal);
      const data = page.data.filter(row => !row.archived && !row.ephemeral && row.id !== parent && (
        row.attached_to_thread_id ? row.attached_to_thread_id === parent
          : row.conversation_type === "side_chat" && row.parent_conversation_id === parent
      ));
      pages.push({ ...page, data });
      cursor = page.next_cursor;
      if (cursor && seen.has(cursor)) throw new Error("Repeated attached thread cursor");
      if (cursor) seen.add(cursor);
    } while (cursor);
  }
  signal.throwIfAborted();
  return pages;
}
