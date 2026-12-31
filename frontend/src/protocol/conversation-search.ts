import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "./api";
import type { ConversationSummaryPayload } from "./conversation-types";
import type { ConversationMeta } from "../stores/types";
import { desktop, runtime } from "../desktop/runtime";

export type ConversationSearchSummary = Pick<ConversationSummaryPayload,
  "id" | "title" | "ephemeral" | "created_at" | "updated_at" | "conversation_type" | "archived"
  | "project_id" | "workspace_root" | "execution_cwd" | "worktree_path" | "git_isolated">;

export interface ConversationSearchResult {
  conversation: ConversationSearchSummary;
  message_id: string;
  snippet: string;
  /** Owning host id ("local" or remote host connection id). */
  host_id?: string;
  /** Human-readable host name from desktop thread catalog / remote host metadata. */
  host_name?: string;
  /** Host transport kind ("local" | "ssh" | "wsl" | ...). */
  host_kind?: string;
}

/**
 * Codex sidebar/search visibility rule shared by CommandPalette and Spotlight:
 * temporary chats, archived chats, side chats and attached sub-agent threads
 * are never presented as top-level search results.
 */
export interface SearchableConversationLike {
  ephemeral?: boolean | null;
  archived?: boolean | null;
  conversationType?: string | null;
  conversation_type?: string | null;
  attachedToThreadId?: string | null;
}

export function isSearchableConversation(conversation: SearchableConversationLike): boolean {
  return !conversation.ephemeral
    && !conversation.archived
    && (conversation.conversationType ?? conversation.conversation_type) !== "side_chat"
    && !conversation.attachedToThreadId;
}

export interface ConversationSearchPage {
  data: ConversationSearchResult[];
  next_cursor: string | null;
}

export type ConversationSearchSort = "updated" | "created" | "alphabetical";

export interface DesktopChatSearchQueryPayload {
  query: string;
  hostIds?: string[];
  includeArchived?: boolean;
  limit?: number;
  offset?: number;
  maxScanRows?: number;
  streamChunks?: boolean;
  chunkSize?: number;
  searchId?: string;
}

export interface DesktopChatSearchWorkerResult {
  query: string;
  results: Array<Record<string, unknown>>;
  total?: number;
  hasMore?: boolean;
  nextOffset?: number | null;
  cancelled?: boolean;
}

export interface DesktopChatSearchChunkPayload {
  searchId?: string | null;
  query?: string;
  items?: Array<Record<string, unknown>>;
}

export interface DesktopChatSearchBridge {
  query(payload: DesktopChatSearchQueryPayload): Promise<DesktopChatSearchWorkerResult>;
  onChunk?: (callback: (payload: DesktopChatSearchChunkPayload) => void) => () => void;
}

export interface DesktopConversationSearchPage {
  data: ConversationSearchResult[];
  total: number;
  hasMore: boolean;
  nextOffset: number | null;
  cancelled: boolean;
}

export function currentSearchHost(): { hostId: string; hostName: string; hostKind: string } {
  const remote = runtime()?.remoteHost;
  if (remote?.id) {
    return {
      hostId: remote.id,
      hostName: remote.displayName || remote.id,
      hostKind: remote.kind || "ssh",
    };
  }
  return { hostId: "local", hostName: "Local", hostKind: "local" };
}

export function searchResultCompositeKey(
  result: Pick<ConversationSearchResult, "conversation" | "host_id">,
  fallbackHostId = "local",
): string {
  const hostId = String(result.host_id || fallbackHostId || "local").trim() || "local";
  return `${hostId}:${result.conversation.id}`;
}

export function getDesktopChatSearchBridge(): DesktopChatSearchBridge | null {
  const raw = desktop()?.chatSearch as DesktopChatSearchBridge | undefined;
  if (!raw || typeof raw.query !== "function") return null;
  return raw;
}

function normalizeWorkerTimestamp(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) {
      return new Date(numeric).toISOString();
    }
    return value.trim();
  }
  return "";
}

export function mapDesktopChatSearchHit(raw: Record<string, unknown>): ConversationSearchResult | null {
  if (!raw || typeof raw !== "object" || raw.ephemeral === true) return null;
  if (raw.metadata && typeof raw.metadata === "object" && "ephemeral" in raw.metadata && raw.metadata.ephemeral === true) return null;
  const id = String(raw.threadId ?? raw.thread_id ?? raw.conversationId ?? raw.id ?? "").trim();
  if (!id) return null;
  const hostId = String(raw.hostId ?? raw.host_id ?? "local").trim() || "local";
  const hostKind = String(raw.hostKind ?? raw.host_kind ?? (hostId === "local" ? "local" : "ssh")).trim() || "local";
  const hostName = String(raw.hostName ?? raw.host_name ?? (hostId === "local" ? "Local" : hostId)).trim() || hostId;
  const updatedAt = normalizeWorkerTimestamp(raw.updatedAt ?? raw.updated_at);
  const createdAt = normalizeWorkerTimestamp(raw.createdAt ?? raw.created_at) || updatedAt;
  const workspaceRoot = String(raw.workspaceRoot ?? raw.workspace_root ?? "").trim();
  const projectIdRaw = raw.projectId ?? raw.project_id;
  const projectId = typeof projectIdRaw === "string" && projectIdRaw.trim() ? projectIdRaw.trim() : null;
  const messageId = String(raw.messageId ?? raw.message_id ?? "").trim();
  const snippet = String(raw.snippet ?? raw.preview ?? "").trim();
  const title = String(raw.title ?? "").trim();
  const conversationType = raw.conversationType === "side_chat" || raw.conversation_type === "side_chat"
    ? "side_chat"
    : "main";
  return {
    conversation: {
      id,
      title,
      created_at: createdAt,
      updated_at: updatedAt,
      conversation_type: conversationType,
      archived: Boolean(raw.archived),
      project_id: projectId,
      workspace_root: workspaceRoot,
      execution_cwd: workspaceRoot,
      worktree_path: "",
      git_isolated: false,
    },
    message_id: messageId,
    snippet,
    host_id: hostId,
    host_name: hostName,
    host_kind: hostKind,
  };
}

export async function queryDesktopChatSearch(options: {
  query: string;
  archived: boolean;
  hostIds?: string[];
  limit?: number;
  offset?: number;
  streamChunks?: boolean;
  chunkSize?: number;
  searchId?: string;
  signal: AbortSignal;
  onChunk?: (hits: ConversationSearchResult[]) => void;
}): Promise<DesktopConversationSearchPage | null> {
  const bridge = getDesktopChatSearchBridge();
  if (!bridge) return null;
  if (options.signal.aborted) {
    return { data: [], total: 0, hasMore: false, nextOffset: null, cancelled: true };
  }

  const streamChunks = Boolean(options.streamChunks && typeof bridge.onChunk === "function" && options.onChunk);
  const searchId = options.searchId || `chat-search-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const mapItems = (items: ReadonlyArray<Record<string, unknown>> | undefined): ConversationSearchResult[] => {
    if (!Array.isArray(items)) return [];
    const mapped: ConversationSearchResult[] = [];
    for (const item of items) {
      const hit = mapDesktopChatSearchHit(item);
      if (!hit) continue;
      if (options.archived ? !hit.conversation.archived : hit.conversation.archived) continue;
      mapped.push(hit);
    }
    return mapped;
  };

  let unsubscribe: (() => void) | undefined;
  const stopListening = () => {
    const fn = unsubscribe;
    unsubscribe = undefined;
    try { fn?.(); } catch { /* ignore listener cleanup error */ }
  };

  if (streamChunks && bridge.onChunk && options.onChunk) {
    unsubscribe = bridge.onChunk((chunk) => {
      if (options.signal.aborted || !chunk || typeof chunk !== "object") return;
      if (chunk.searchId && chunk.searchId !== searchId) return;
      const mapped = mapItems(chunk.items);
      if (mapped.length > 0) options.onChunk?.(mapped);
    });
    options.signal.addEventListener("abort", stopListening, { once: true });
  }

  try {
    const response = await bridge.query({
      query: options.query,
      ...(options.hostIds && options.hostIds.length > 0 ? { hostIds: options.hostIds } : {}),
      includeArchived: options.archived,
      limit: options.limit ?? 50,
      offset: options.offset ?? 0,
      ...(streamChunks ? { streamChunks: true, chunkSize: options.chunkSize ?? 50, searchId } : {}),
    });
    if (options.signal.aborted || response?.cancelled) {
      return { data: [], total: 0, hasMore: false, nextOffset: null, cancelled: true };
    }
    const rawResults = Array.isArray(response?.results) ? response.results : [];
    const mapped = mapItems(rawResults);
    const total = typeof response?.total === "number" && Number.isFinite(response.total)
      ? response.total
      : mapped.length;
    const nextOffset = typeof response?.nextOffset === "number" && Number.isFinite(response.nextOffset)
      ? response.nextOffset
      : null;
    const hasMore = Boolean(response?.hasMore && nextOffset !== null);
    return { data: mapped, total, hasMore, nextOffset, cancelled: false };
  } finally {
    options.signal.removeEventListener("abort", stopListening);
    stopListening();
  }
}

export async function searchConversations({ sessionId, query, archived, project, sort, cursor, signal, limit = 50 }: {
  sessionId: string; query: string; archived: boolean; project: string | null;
  sort: ConversationSearchSort; cursor: string; signal: AbortSignal; limit?: number;
}): Promise<ConversationSearchPage> {
  const url = new URL(`${apiBase()}/api/conversations/search`);
  url.searchParams.set("session_id", sessionId);
  url.searchParams.set("query", query);
  url.searchParams.set("archived", String(archived));
  url.searchParams.set("sort", sort);
  url.searchParams.set("limit", String(limit));
  if (project !== null) url.searchParams.set("project", project);
  if (cursor) url.searchParams.set("cursor", cursor);
  const response = await fetchWithTimeout(url, { headers: authHeaders(), signal });
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  const page = await response.json() as ConversationSearchPage;
  const host = currentSearchHost();
  return {
    ...page,
    data: Array.isArray(page?.data)
      ? page.data.filter(item => !item.conversation.ephemeral).map((item) => item.host_id
        ? item
        : { ...item, host_id: host.hostId, host_name: host.hostName, host_kind: host.hostKind })
      : [],
  };
}

export function searchResultConversation(result: ConversationSearchResult): ConversationMeta {
  const c = result.conversation;
  return { id: c.id, title: c.title || "", updatedAt: c.updated_at || "", createdAt: c.created_at || undefined,
    archived: c.archived, conversationType: c.conversation_type, projectId: c.project_id,
    workspaceRoot: c.workspace_root || undefined, executionCwd: c.execution_cwd || undefined,
    worktreePath: c.worktree_path || undefined, gitIsolated: c.git_isolated };
}
