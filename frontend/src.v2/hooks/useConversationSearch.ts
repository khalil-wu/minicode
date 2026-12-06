import { useCallback, useEffect, useRef, useState } from "react";
import { useAppStore } from "../stores";
import { useI18n } from "../i18n";
import { getWebSocket } from "./useWebSocket";
import {
  currentSearchHost,
  getDesktopChatSearchBridge,
  queryDesktopChatSearch,
  searchConversations,
  searchResultCompositeKey,
  type ConversationSearchPage,
  type ConversationSearchResult,
  type ConversationSearchSort,
} from "../protocol/conversation-search";

type SearchState = {
  key: string;
  results: ConversationSearchResult[];
  cursor: string | null;
  workerOffset: number | null;
  loading: boolean;
  error: string;
};

type FetchPlan = {
  runRest: boolean;
  restCursor: string;
  runWorker: boolean;
  workerOffset: number;
  append: boolean;
};

export const MAX_CONVERSATION_SEARCH_QUERY_LENGTH = 512;

let nextWorkerSearchSequence = 0;

function matchesProjectFilter(result: ConversationSearchResult, project: string | null): boolean {
  if (project === null) return true;
  const target = project.trim();
  if (!target) return true;
  return result.conversation.project_id === target
    || result.conversation.workspace_root === target
    || result.conversation.execution_cwd === target;
}

function mergeConversationSearchResults(
  existing: readonly ConversationSearchResult[],
  incoming: readonly ConversationSearchResult[],
  currentHostId: string,
  deleted: ReadonlySet<string> | null,
): ConversationSearchResult[] {
  const byKey = new Map<string, ConversationSearchResult>();
  const insert = (raw: ConversationSearchResult) => {
    const hostId = String(raw.host_id || currentHostId || "local").trim() || "local";
    const normalized: ConversationSearchResult = raw.host_id ? raw : { ...raw, host_id: hostId };
    const compositeKey = searchResultCompositeKey(normalized, currentHostId);
    if (
      deleted
      && deleted.size > 0
      && (deleted.has(compositeKey) || (hostId === currentHostId && deleted.has(normalized.conversation.id)))
    ) {
      return;
    }
    const prev = byKey.get(compositeKey);
    if (!prev) {
      byKey.set(compositeKey, normalized);
      return;
    }
    // Prefer exact REST body hit (`message_id` + body snippet) while keeping cross-host metadata.
    const preferIncoming = Boolean(normalized.message_id && !prev.message_id);
    byKey.set(compositeKey, {
      ...(preferIncoming ? prev : normalized),
      ...(preferIncoming ? normalized : prev),
      conversation: {
        ...prev.conversation,
        ...normalized.conversation,
        title: (preferIncoming ? normalized.conversation.title : prev.conversation.title)
          || prev.conversation.title
          || normalized.conversation.title,
        updated_at: prev.conversation.updated_at || normalized.conversation.updated_at,
      },
      message_id: normalized.message_id || prev.message_id,
      snippet: (preferIncoming ? normalized.snippet : prev.snippet) || normalized.snippet || prev.snippet,
      host_id: hostId,
      host_name: normalized.host_name || prev.host_name,
      host_kind: normalized.host_kind || prev.host_kind,
    });
  };
  for (const item of existing) insert(item);
  for (const item of incoming) insert(item);
  return [...byKey.values()];
}

export function useConversationSearch({
  query,
  enabled,
  archived = false,
  project = null,
  sort = "updated",
  includeCrossHost,
  hostIds,
}: {
  query: string;
  enabled: boolean;
  archived?: boolean;
  project?: string | null;
  sort?: ConversationSearchSort;
  includeCrossHost?: boolean;
  hostIds?: string[];
}) {
  const { t: tr } = useI18n();
  const offlineError = tr("后端连接尚未就绪，恢复连接后将重新读取。");
  const isConnected = useAppStore(state => state.isConnected);
  const sessionId = getWebSocket()?.sessionId || "";
  const search = query.trim().slice(0, MAX_CONVERSATION_SEARCH_QUERY_LENGTH);
  const active = enabled && search.length > 0;
  const currentHost = currentSearchHost();
  const desktopBridge = getDesktopChatSearchBridge();
  const crossHostEnabled = Boolean(desktopBridge) && (includeCrossHost ?? (!archived && project === null));
  const canRestSearch = active && isConnected && Boolean(sessionId);
  const canWorkerSearch = active && crossHostEnabled;
  const canSearch = canRestSearch || canWorkerSearch;
  const hostIdsKey = hostIds?.join(",") ?? "";
  const key = JSON.stringify([
    sessionId,
    isConnected,
    currentHost.hostId,
    crossHostEnabled,
    hostIdsKey,
    search,
    active,
    archived,
    project,
    sort,
  ]);
  const [state, setState] = useState<SearchState>({
    key: "",
    results: [],
    cursor: null,
    workerOffset: null,
    loading: false,
    error: "",
  });
  const request = useRef<{ key: string; controller: AbortController; loading: boolean } | null>(null);
  const failedRequestRef = useRef<({ key: string } & FetchPlan) | null>(null);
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
      results: current.results.filter(result => {
        const compositeKey = searchResultCompositeKey(result, currentHost.hostId);
        if (removed.has(compositeKey)) return false;
        const resultHost = result.host_id || currentHost.hostId;
        return !(resultHost === currentHost.hostId && removed.has(result.conversation.id));
      }),
    }));
  }, [sessionId, currentHost.hostId]);

  const fetchPage = useCallback(async (plan: FetchPlan) => {
    const owner = request.current;
    if (!canSearch || !owner || owner.key !== key || owner.loading || owner.controller.signal.aborted) return;
    const runRest = plan.runRest && canRestSearch;
    const runWorker = plan.runWorker && canWorkerSearch;
    if (!runRest && !runWorker) return;

    owner.loading = true;
    failedRequestRef.current = null;
    setState(current => ({ ...current, loading: true, error: "" }));

    const runRestLane = async (): Promise<
      | { ok: true; data: ConversationSearchResult[]; nextCursor: string | null }
      | { ok: false; error: string }
      | null
    > => {
      if (!runRest) return null;
      try {
        const results: ConversationSearchResult[] = [];
        let nextCursor: string | null = plan.restCursor;
        do {
          const page: ConversationSearchPage = await searchConversations({
            sessionId,
            query: search,
            archived,
            project,
            sort,
            cursor: nextCursor,
            limit: 50 - results.length,
            signal: owner.controller.signal,
          });
          if (owner.controller.signal.aborted || !useAppStore.getState().isConnected || getWebSocket()?.sessionId !== sessionId) {
            return null;
          }
          results.push(...page.data.map(item => (
            item.host_id
              ? item
              : { ...item, host_id: currentHost.hostId, host_name: currentHost.hostName, host_kind: currentHost.hostKind }
          )));
          nextCursor = page.next_cursor;
        } while (results.length < 50 && nextCursor !== null);
        return { ok: true, data: results, nextCursor };
      } catch (reason) {
        if (owner.controller.signal.aborted || !useAppStore.getState().isConnected || getWebSocket()?.sessionId !== sessionId) {
          return null;
        }
        return { ok: false, error: reason instanceof Error ? reason.message : String(reason) };
      }
    };

    const runWorkerLane = async (): Promise<
      | { ok: true; data: ConversationSearchResult[]; nextOffset: number | null; cancelled: boolean }
      | { ok: false; error: string }
      | null
    > => {
      if (!runWorker) return null;
      const searchId = `cs-${++nextWorkerSearchSequence}`;
      try {
        const page = await queryDesktopChatSearch({
          query: search,
          archived,
          hostIds,
          limit: 50,
          offset: plan.workerOffset,
          streamChunks: true,
          chunkSize: 50,
          searchId,
          signal: owner.controller.signal,
          onChunk: (chunkHits) => {
            if (owner.controller.signal.aborted || request.current !== owner || owner.key !== key) return;
            const filtered = chunkHits.filter(hit => matchesProjectFilter(hit, project));
            if (filtered.length === 0) return;
            setState(current => {
              if (current.key !== key) return current;
              const deleted = deletedIdsRef.current.sessionId === sessionId ? deletedIdsRef.current.ids : null;
              return {
                ...current,
                results: mergeConversationSearchResults(current.results, filtered, currentHost.hostId, deleted),
              };
            });
          },
        });
        if (!page || page.cancelled || owner.controller.signal.aborted || request.current !== owner) {
          return null;
        }
        const filtered = page.data.filter(hit => matchesProjectFilter(hit, project));
        return { ok: true, data: filtered, nextOffset: page.hasMore ? page.nextOffset : null, cancelled: false };
      } catch (reason) {
        if (owner.controller.signal.aborted || request.current !== owner) return null;
        return { ok: false, error: reason instanceof Error ? reason.message : String(reason) };
      }
    };

    try {
      const [restOutcome, workerOutcome] = await Promise.all([runRestLane(), runWorkerLane()]);
      if (owner.controller.signal.aborted || request.current !== owner || owner.key !== key) return;
      if (runRest && restOutcome === null && !runWorker) return;
      if (runWorker && workerOutcome === null && !runRest) return;
      if (restOutcome === null && workerOutcome === null) return;

      const restFailed = Boolean(restOutcome && !restOutcome.ok);
      const workerFailed = Boolean(workerOutcome && !workerOutcome.ok);
      const errors: string[] = [];
      if (restOutcome && !restOutcome.ok) errors.push(restOutcome.error);
      if (workerOutcome && !workerOutcome.ok) errors.push(workerOutcome.error);
      const errorMessage = errors.join(" · ");

      if (restFailed || workerFailed) {
        failedRequestRef.current = {
          key,
          runRest: restFailed,
          restCursor: plan.restCursor,
          runWorker: workerFailed,
          workerOffset: plan.workerOffset,
          append: plan.append,
        };
      }

      const incoming: ConversationSearchResult[] = [
        ...(restOutcome && restOutcome.ok ? restOutcome.data : []),
        ...(workerOutcome && workerOutcome.ok ? workerOutcome.data : []),
      ];

      setState(current => {
        if (current.key !== key) return current;
        const deleted = deletedIdsRef.current.sessionId === sessionId ? deletedIdsRef.current.ids : null;
        const base = plan.append ? current.results : [];
        const visible = mergeConversationSearchResults(base, incoming, currentHost.hostId, deleted);
        const nextCursor = restOutcome
          ? (restOutcome.ok ? restOutcome.nextCursor : current.cursor)
          : current.cursor;
        const nextWorkerOffset = workerOutcome
          ? (workerOutcome.ok ? workerOutcome.nextOffset : current.workerOffset)
          : current.workerOffset;
        return {
          key,
          results: visible,
          cursor: nextCursor,
          workerOffset: nextWorkerOffset,
          loading: false,
          error: errorMessage,
        };
      });
    } finally {
      owner.loading = false;
    }
  }, [
    canSearch,
    canRestSearch,
    canWorkerSearch,
    key,
    sessionId,
    search,
    archived,
    project,
    sort,
    hostIds,
    currentHost.hostId,
    currentHost.hostName,
    currentHost.hostKind,
  ]);

  useEffect(() => {
    if (deletedIdsRef.current.sessionId !== sessionId) {
      deletedIdsRef.current = { sessionId, ids: new Set() };
    }
    failedRequestRef.current = null;
    const owner = { key, controller: new AbortController(), loading: false };
    request.current = owner;
    setState({
      key,
      results: [],
      cursor: null,
      workerOffset: null,
      loading: canSearch,
      error: active && !canSearch ? offlineError : "",
    });
    const timeout = canSearch
      ? window.setTimeout(() => {
          void fetchPage({
            runRest: canRestSearch,
            restCursor: "",
            runWorker: canWorkerSearch,
            workerOffset: 0,
            append: false,
          });
        }, 200)
      : undefined;
    return () => {
      window.clearTimeout(timeout);
      owner.controller.abort();
    };
  }, [key, active, canSearch, canRestSearch, canWorkerSearch, sessionId, fetchPage, offlineError]);

  const current = state.key === key
    ? state
    : {
        key,
        results: [],
        cursor: null,
        workerOffset: null,
        loading: canSearch,
        error: active && !canSearch ? offlineError : "",
      };

  const hasMore = Boolean(current.cursor !== null || current.workerOffset !== null);

  const loadMore = useCallback(() => {
    if (!canSearch || state.key !== key || state.loading || state.error) return;
    if (state.cursor === null && state.workerOffset === null) return;
    void fetchPage({
      runRest: canRestSearch && state.cursor !== null,
      restCursor: state.cursor ?? "",
      runWorker: canWorkerSearch && state.workerOffset !== null,
      workerOffset: state.workerOffset ?? 0,
      append: true,
    });
  }, [canSearch, canRestSearch, canWorkerSearch, key, state.key, state.cursor, state.workerOffset, state.loading, state.error, fetchPage]);

  const retry = useCallback(() => {
    const owner = request.current;
    if (!canSearch || !owner || owner.key !== key || owner.loading || owner.controller.signal.aborted) return;
    const failed = failedRequestRef.current;
    if (failed && failed.key === key) {
      void fetchPage({
        runRest: failed.runRest,
        restCursor: failed.restCursor,
        runWorker: failed.runWorker,
        workerOffset: failed.workerOffset,
        append: failed.append,
      });
      return;
    }
    const append = Boolean(state.cursor !== null || state.workerOffset !== null);
    void fetchPage({
      runRest: canRestSearch,
      restCursor: state.cursor ?? "",
      runWorker: canWorkerSearch,
      workerOffset: state.workerOffset ?? 0,
      append,
    });
  }, [canSearch, canRestSearch, canWorkerSearch, key, state.cursor, state.workerOffset, fetchPage]);

  return {
    results: current.results,
    loading: current.loading,
    error: current.error,
    hasMore,
    loadMore,
    retry,
    removeConversationIds,
    sessionId,
  };
}
