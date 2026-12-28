import { useCallback, useEffect, useRef, useState } from "react";
import { useAppStore } from "../stores";
import { getWebSocket } from "./useWebSocket";
import { fetchConversationDirectory, publishDirectoryPage, type DirectoryQuery } from "../protocol/conversation-directory";

const MAX_REVISION_RETRIES = 2;

export function useConversationDirectory(enabled: boolean, query: DirectoryQuery, loadEntireDirectory = false) {
  const connected = useAppStore(state => state.isConnected);
  const sessionId = getWebSocket()?.sessionId || "";
  const ready = enabled && connected && Boolean(sessionId);
  const queryKey = JSON.stringify(query);
  const [state, setState] = useState({ cursor: null as string | null, loading: false, error: "" });
  const owner = useRef<{ signal: AbortSignal; busy: boolean } | null>(null);
  const load = useCallback(async (cursor?: string | null) => {
    const captured = owner.current;
    if (!captured || captured.busy || captured.signal.aborted || !sessionId) return;
    captured.busy = true;
    let nextCursor = cursor ?? null;
    let revisionRetries = 0;
    setState(previous => ({ ...previous, loading: true, error: "" }));
    try {
      do {
        const page = await fetchConversationDirectory({ limit: 100, ...JSON.parse(queryKey), cursor: nextCursor, use_state_db_only: true }, sessionId, captured.signal);
        if (captured.signal.aborted || getWebSocket()?.sessionId !== sessionId) return;
        if (!publishDirectoryPage(page, sessionId)) {
          // Concurrent conversation.list bumped inventory revision; restart cleanly from page 1 instead of silently truncating.
          if (revisionRetries < MAX_REVISION_RETRIES) {
            revisionRetries += 1;
            nextCursor = null;
            continue;
          }
          setState({ cursor: nextCursor, loading: false, error: "Directory inventory changed while loading." });
          return;
        }
        nextCursor = page.next_cursor ?? null;
      } while (loadEntireDirectory && nextCursor);
      setState({ cursor: nextCursor, loading: false, error: "" });
    } catch (error) {
      if (!captured.signal.aborted && getWebSocket()?.sessionId === sessionId) {
        setState({ cursor: nextCursor, loading: false, error: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      captured.busy = false;
      if (!captured.signal.aborted && getWebSocket()?.sessionId === sessionId) {
        setState(previous => ({ ...previous, loading: false }));
      }
    }
  }, [queryKey, sessionId, loadEntireDirectory]);
  useEffect(() => {
    const controller = new AbortController();
    owner.current = { signal: controller.signal, busy: false };
    setState({ cursor: null, loading: ready, error: "" });
    if (ready) void load();
    return () => controller.abort();
  }, [ready, load]);
  const loadMore = useCallback(() => {
    if (!ready) return;
    void load(state.cursor);
  }, [ready, load, state.cursor]);
  const retry = useCallback(() => {
    if (!ready) return;
    void load(state.cursor);
  }, [ready, load, state.cursor]);
  return { ...state, loadMore, retry, hasMore: state.cursor !== null };
}
