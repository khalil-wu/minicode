import { create } from "zustand";
import { readLS, writeLS } from "../stores/shared-helpers";

const THREAD_BOOKMARKS_STORAGE_KEY = "minicode.thread.bookmarks.v1";
const MAX_STORED_CONVERSATIONS = 100;

type BookmarksMap = Record<string, string[]>;

function loadBookmarks(): BookmarksMap {
  const raw = readLS(THREAD_BOOKMARKS_STORAGE_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: BookmarksMap = {};
    for (const [conversationId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!conversationId || !Array.isArray(value)) continue;
      const ids = Array.from(new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0)));
      if (ids.length > 0) result[conversationId] = ids;
    }
    return result;
  } catch {
    return {};
  }
}

function persistBookmarks(map: BookmarksMap): void {
  const entries = Object.entries(map).filter(([, ids]) => ids.length > 0).slice(-MAX_STORED_CONVERSATIONS);
  writeLS(THREAD_BOOKMARKS_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
}

interface ThreadBookmarkState {
  byConversation: BookmarksMap;
  // Never serialize temporary owners when a later ordinary turn is bookmarked.
  temporaryByConversation: BookmarksMap;
}

export const useThreadBookmarkStore = create<ThreadBookmarkState>(() => ({
  byConversation: loadBookmarks(),
  temporaryByConversation: {},
}));

export function toggleThreadBookmark(conversationId: string, itemId: string, bookmarked: boolean, temporary = false): void {
  const cid = conversationId.trim();
  const id = itemId.trim();
  if (!cid || !id) return;
  useThreadBookmarkStore.setState((state) => {
    const map = temporary ? state.temporaryByConversation : state.byConversation;
    const existing = map[cid] ?? [];
    if (existing.includes(id) === bookmarked) return state;
    const nextIds = bookmarked
      ? [...existing, id]
      : existing.filter((entry) => entry !== id);
    const nextMap = { ...map };
    if (nextIds.length > 0) nextMap[cid] = nextIds;
    else delete nextMap[cid];
    if (temporary) return { temporaryByConversation: nextMap };
    persistBookmarks(nextMap);
    return { byConversation: nextMap };
  });
}

export function resetThreadBookmarksForTests(): void {
  useThreadBookmarkStore.setState({ byConversation: {}, temporaryByConversation: {} });
  writeLS(THREAD_BOOKMARKS_STORAGE_KEY, "");
}
