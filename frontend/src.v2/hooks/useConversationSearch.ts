import { useCallback, useEffect, useRef, useState } from "react";
import { useAppStore } from "../stores";
import { useI18n } from "../i18n";
import { getWebSocket } from "./useWebSocket";
import { searchConversations, type ConversationSearchPage, type ConversationSearchResult, type ConversationSearchSort } from "../protocol/conversation-search";

type SearchState = { key: string; results: ConversationSearchResult[]; cursor: string | null; loading: boolean; error: string };

export const MAX_CONVERSATION_SEARCH_QUERY_LENGTH = 512;

export function useConversationSearch({ query, enabled, archived = false, project = null, sort = "updated" }: {
  query: string; enabled: boolean; archived?: boolean; project?: string | null; sort?: ConversationSearchSort;
}) {
  const { t: tr } = useI18n();
  const offlineError = tr("后端连接尚未就绪，恢复连接后将重新读取。");
  const isConnected = useAppStore(state => state.isConnected);
  const sessionId = getWebSocket()?.sessionId || "";
  const search = query.trim().slice(0, MAX_CONVERSATION_SEARCH_QUERY_LENGTH);
  const active = enabled && search.length > 0;
  const canSearch = active && isConnected && Boolean(sessionId);
  const key = JSON.stringify([sessionId, isConnected, search, active, archived, project, sort]);
  const [state, setState] = useState<SearchState>({ key: "", results: [], cursor: null, loading: false, error: "" });
  const request = useRef<{ key: string; controller: AbortController; loading: boolean } | null>(null);
  const failedRequestRef = useRef<{ key: string; cursor: string; append: boolean } | null>(null);
  const deletedIdsRef = useRef<{ sessionId: string; ids: Set<string> }>({ sessionId: "", ids: new Set() });

  const removeConversationIds = useCallback((ids: Iterable<string>) => {
    if (deletedIdsRef.current.sessionId !== sessionId) {
      deletedIdsRef.current = { sessionId, ids: new Set() };
    }
    const removed = new Set<string>();
    for (const id of ids) {
      if (id) {
        deletedIdsRef.current.ids.add(id);
        removed.add(id);
      }
    }
    if (!removed.size) return;
    setState(current => ({
      ...current,
      results: current.results.filter(result => !removed.has(result.conversation.id)),
    }));
  }, [sessionId]);

  const fetchPage = useCallback(async (cursor: string, append: boolean) => {
    const owner = request.current;
    if (!canSearch || !owner || owner.key !== key || owner.loading || owner.controller.signal.aborted) return;
    owner.loading = true;
    failedRequestRef.current = null;
    setState(current => ({ ...current, loading: true }));
    try {
      const results: ConversationSearchResult[] = [];
      let nextCursor: string | null = cursor;
      do {
        const page: ConversationSearchPage = await searchConversations({ sessionId, query: search, archived, project, sort, cursor: nextCursor,
          limit: 50 - results.length, signal: owner.controller.signal });
        if (owner.controller.signal.aborted || !useAppStore.getState().isConnected || getWebSocket()?.sessionId !== sessionId) return;
        results.push(...page.data);
        nextCursor = page.next_cursor;
      } while (results.length < 50 && nextCursor !== null);
      setState(current => {
        const deleted = deletedIdsRef.current.sessionId === sessionId ? deletedIdsRef.current.ids : null;
        const merged = append ? [...new Map([...current.results, ...results].map(result => [result.conversation.id, result])).values()] : results;
        const visible = deleted && deleted.size ? merged.filter(result => !deleted.has(result.conversation.id)) : merged;
        return { key, results: visible, cursor: nextCursor, loading: false, error: "" };
      });
    } catch (reason) {
      if (!owner.controller.signal.aborted && useAppStore.getState().isConnected && getWebSocket()?.sessionId === sessionId) {
        failedRequestRef.current = { key, cursor, append };
        setState(current => ({ ...current, loading: false, error: reason instanceof Error ? reason.message : String(reason) }));
      }
    } finally { owner.loading = false; }
  }, [canSearch, key, sessionId, search, archived, project, sort]);

  useEffect(() => {
    if (deletedIdsRef.current.sessionId !== sessionId) {
      deletedIdsRef.current = { sessionId, ids: new Set() };
    }
    failedRequestRef.current = null;
    const owner = { key, controller: new AbortController(), loading: false };
    request.current = owner;
    setState({ key, results: [], cursor: null, loading: canSearch,
      error: active && !canSearch ? offlineError : "" });
    const timeout = canSearch ? window.setTimeout(() => { void fetchPage("", false); }, 200) : undefined;
    return () => { window.clearTimeout(timeout); owner.controller.abort(); };
  }, [key, active, canSearch, sessionId, fetchPage, offlineError]);

  const current = state.key === key ? state : { key, results: [], cursor: null, loading: canSearch, error: active && !canSearch ? offlineError : "" };
  const loadMore = useCallback(() => {
    if (canSearch && state.key === key && state.cursor && !state.loading && !state.error) void fetchPage(state.cursor, true);
  }, [canSearch, key, state.key, state.cursor, state.loading, state.error, fetchPage]);
  const retry = useCallback(() => {
    const owner = request.current;
    if (!canSearch || !owner || owner.key !== key || owner.loading || owner.controller.signal.aborted) return;
    const failed = failedRequestRef.current;
    const target = failed && failed.key === key ? failed : { cursor: state.cursor || "", append: Boolean(state.cursor) };
    void fetchPage(target.cursor, target.append);
  }, [canSearch, key, state.cursor, fetchPage]);
  return { results: current.results, loading: current.loading, error: current.error, hasMore: Boolean(current.cursor), loadMore, retry, removeConversationIds, sessionId };
}
