import {
  browserBookmarkAdd,
  browserBookmarkUpdate,
  browserBookmarksClear,
  browserBookmarksImport,
  browserBookmarksList,
  browserBookmarksRemove,
  desktop,
  isDesktop,
  onDesktopBrowserBookmarksChanged,
  type BrowserBookmark as DesktopBrowserBookmark,
} from "../desktop/runtime";

export type BookmarksBarVisibility = "never" | "always" | "new-tab";
export type BookmarksBarMode = BookmarksBarVisibility | "newtab" | "hide";

export const BROWSER_BOOKMARKS_UPDATED_EVENT = "minicode:browser-bookmarks-updated";
export const BROWSER_BOOKMARKS_BAR_MODE_UPDATED_EVENT = "minicode:browser-bookmarks-bar-mode-updated";

export interface BrowserBookmark {
  id: string;
  url: string;
  title: string;
  createdAt: number;
  folder?: string;
}

export function notifyBrowserBookmarksUpdated(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(BROWSER_BOOKMARKS_UPDATED_EVENT));
  }
}

export function hasDesktopBookmarkStore(): boolean {
  if (!isDesktop()) return false;
  const api = desktop();
  return typeof api?.browser?.bookmarks === "function"
    || typeof api?.browserProfileImport?.listBookmarks === "function";
}

function normalizeDesktopBookmark(entry: DesktopBrowserBookmark): BrowserBookmark | null {
  const url = normalizeBookmarkUrl(entry.url);
  if (!url) return null;
  const createdAt = Number(entry.addedAt ?? entry.createdAt);
  return {
    id: typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : `bm:${url}`,
    url,
    title: typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : url,
    createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : Date.now(),
    ...(typeof entry.folder === "string" && entry.folder.trim() ? { folder: entry.folder.trim() } : {}),
  };
}

function normalizeDesktopBookmarkList(rawDesktop: readonly DesktopBrowserBookmark[]): BrowserBookmark[] {
  const merged: BrowserBookmark[] = [];
  const seen = new Set<string>();
  for (const raw of rawDesktop) {
    const normalized = normalizeDesktopBookmark(raw);
    if (!normalized) continue;
    const key = `${(normalized.folder || "").trim().toLowerCase()}\0${normalizeBookmarkUrl(normalized.url)}`;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(normalized);
  }
  return merged;
}

export async function syncDesktopBrowserBookmarks(): Promise<BrowserBookmark[]> {
  const local = loadBrowserBookmarks();
  if (!hasDesktopBookmarkStore()) return local;
  try {
    const rawDesktop = await browserBookmarksList();
    if (!Array.isArray(rawDesktop)) return local;
    const merged = normalizeDesktopBookmarkList(rawDesktop);
    saveBrowserBookmarks(merged);
    return merged;
  } catch {
    return local;
  }
}

export async function addDesktopBrowserBookmark(input: {
  url: string;
  title?: string;
  folder?: string;
}): Promise<BrowserBookmark | null> {
  if (!hasDesktopBookmarkStore()) return null;
  const url = normalizeBookmarkUrl(input.url);
  if (!url) return null;
  try {
    const added = await browserBookmarkAdd({
      url,
      title: (input.title || "").trim() || url,
      ...(input.folder ? { folder: input.folder } : {}),
    });
    return added ? normalizeDesktopBookmark(added) : null;
  } catch {
    return null;
  }
}

export async function updateDesktopBrowserBookmark(
  id: string,
  patch: { title?: string; url?: string; folder?: string },
): Promise<BrowserBookmark | null> {
  if (!hasDesktopBookmarkStore() || !id.trim()) return null;
  const normalizedUrl = patch.url !== undefined ? normalizeBookmarkUrl(patch.url) : undefined;
  if (patch.url !== undefined && !normalizedUrl) {
    throw new Error("Bookmark requires a valid http:// or https:// URL.");
  }
  const updated = await browserBookmarkUpdate(id.trim(), {
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(normalizedUrl !== undefined ? { url: normalizedUrl } : {}),
    ...(patch.folder !== undefined ? { folder: patch.folder } : {}),
  });
  return updated ? normalizeDesktopBookmark(updated) : null;
}

export async function importDesktopBrowserBookmarks(
  items: Array<{ id?: string; title?: string; url: string; folder?: string; createdAt?: number; addedAt?: number; source?: string }>,
  options?: { source?: string },
): Promise<{ imported: number; skippedExisting: number; skippedInvalid: number; total: number; bookmarks: BrowserBookmark[] } | null> {
  if (!hasDesktopBookmarkStore()) return null;
  const result = await browserBookmarksImport(items, options);
  if (!result) return null;
  const normalizedBookmarks = Array.isArray(result.bookmarks)
    ? normalizeDesktopBookmarkList(result.bookmarks)
    : await syncDesktopBrowserBookmarks();
  saveBrowserBookmarks(normalizedBookmarks);
  return {
    imported: Number(result.imported || 0),
    skippedExisting: Number(result.skippedExisting || 0),
    skippedInvalid: Number(result.skippedInvalid || 0),
    total: Number(result.total ?? normalizedBookmarks.length),
    bookmarks: normalizedBookmarks,
  };
}

export async function clearDesktopBrowserBookmarks(): Promise<boolean> {
  if (!hasDesktopBookmarkStore()) return false;
  try {
    const cleared = await browserBookmarksClear();
    if (cleared) saveBrowserBookmarks([]);
    return cleared;
  } catch {
    return false;
  }
}

export function subscribeDesktopBrowserBookmarksChanged(
  callback: (bookmarks: BrowserBookmark[]) => void,
): () => void {
  if (!hasDesktopBookmarkStore()) return () => {};
  return onDesktopBrowserBookmarksChanged((rawItems) => {
    if (!Array.isArray(rawItems)) return;
    const normalized = normalizeDesktopBookmarkList(rawItems);
    saveBrowserBookmarks(normalized);
    callback(normalized);
  });
}

export async function removeDesktopBrowserBookmarks(ids: string[]): Promise<boolean> {
  if (!hasDesktopBookmarkStore() || ids.length === 0) return false;
  try {
    return await browserBookmarksRemove(ids);
  } catch {
    return false;
  }
}

export interface BrowserAutocompleteSource {
  bookmarks: readonly BrowserBookmark[];
  historyVisits: readonly { url: string; title?: string; visitTime?: number }[];
  openTabs: readonly { id: string; url: string; title?: string }[];
  activeTabId?: string;
  limit?: number;
}

export interface BrowserAutocompleteItem {
  kind: "bookmark" | "tab" | "history";
  url: string;
  title: string;
  tabId?: string;
}

const BOOKMARKS_KEY = "minicode.browser.bookmarks.v1";
const BOOKMARKS_BAR_MODE_KEY = "minicode.browser.bookmarksBarMode.v1";

export function normalizeBookmarkUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.href;
  } catch {
    return "";
  }
}

export function loadBrowserBookmarks(): BrowserBookmark[] {
  try {
    const raw = localStorage.getItem(BOOKMARKS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is BrowserBookmark =>
        Boolean(item)
        && typeof item.id === "string"
        && typeof item.url === "string"
        && typeof item.title === "string"
        && typeof item.createdAt === "number",
    );
  } catch {
    return [];
  }
}

export function saveBrowserBookmarks(bookmarks: readonly BrowserBookmark[]): void {
  try {
    localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(bookmarks));
  } catch {}
}

export function loadBookmarksBarMode(): BookmarksBarMode {
  try {
    const raw = localStorage.getItem(BOOKMARKS_BAR_MODE_KEY);
    return raw === "always" || raw === "hide" || raw === "newtab" ? raw : "always";
  } catch {
    return "always";
  }
}

export function normalizeBookmarksBarVisibility(raw: string | null | undefined): BookmarksBarVisibility {
  if (raw === "never" || raw === "hide") return "never";
  if (raw === "new-tab" || raw === "newtab") return "new-tab";
  if (raw === "always") return "always";
  return "new-tab";
}

export function loadBookmarksBarVisibility(): BookmarksBarVisibility {
  try {
    const raw = localStorage.getItem(BOOKMARKS_BAR_MODE_KEY);
    if (!raw) return "new-tab";
    return normalizeBookmarksBarVisibility(raw);
  } catch {
    return "new-tab";
  }
}

export function subscribeBookmarksBarVisibility(listener: (mode: BookmarksBarVisibility) => void): () => void {
  const sync = () => listener(loadBookmarksBarVisibility());
  const storage = (event: StorageEvent) => {
    if (event.key === BOOKMARKS_BAR_MODE_KEY || event.key === null) sync();
  };
  window.addEventListener(BROWSER_BOOKMARKS_BAR_MODE_UPDATED_EVENT, sync);
  window.addEventListener("storage", storage);
  sync();
  return () => {
    window.removeEventListener(BROWSER_BOOKMARKS_BAR_MODE_UPDATED_EVENT, sync);
    window.removeEventListener("storage", storage);
  };
}

export function saveBookmarksBarVisibility(mode: BookmarksBarMode): BookmarksBarVisibility | null {
  const normalized = normalizeBookmarksBarVisibility(mode);
  try {
    localStorage.setItem(BOOKMARKS_BAR_MODE_KEY, normalized);
  } catch {
    // Only notify other surfaces after storage accepted the new mode.
    return null;
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(BROWSER_BOOKMARKS_BAR_MODE_UPDATED_EVENT, { detail: { mode: normalized } }));
  }
  return normalized;
}

export function saveBookmarksBarMode(mode: BookmarksBarMode): void {
  saveBookmarksBarVisibility(mode);
}

export function isUrlBookmarked(bookmarks: readonly BrowserBookmark[], url: string): boolean {
  const normalized = normalizeBookmarkUrl(url);
  if (!normalized) return false;
  return bookmarks.some((bookmark) => normalizeBookmarkUrl(bookmark.url) === normalized);
}

export function toggleBrowserBookmark(
  bookmarks: readonly BrowserBookmark[],
  input: { url: string; title?: string },
): BrowserBookmark[] {
  const normalized = normalizeBookmarkUrl(input.url);
  if (!normalized) return [...bookmarks];
  const exists = bookmarks.some((bookmark) => normalizeBookmarkUrl(bookmark.url) === normalized);
  if (exists) {
    return bookmarks.filter((bookmark) => normalizeBookmarkUrl(bookmark.url) !== normalized);
  }
  const cleanTitle = (input.title || "").trim() || normalized;
  const entry: BrowserBookmark = {
    id: `bm:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
    url: normalized,
    title: cleanTitle,
    createdAt: Date.now(),
  };
  return [entry, ...bookmarks];
}

export function removeBrowserBookmark(bookmarks: readonly BrowserBookmark[], id: string): BrowserBookmark[] {
  return bookmarks.filter((bookmark) => bookmark.id !== id);
}

export function computeBrowserAutocompleteSuggestions(
  rawQuery: string,
  source: BrowserAutocompleteSource,
): BrowserAutocompleteItem[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [];
  const limit = Math.max(1, source.limit ?? 8);
  const results: BrowserAutocompleteItem[] = [];
  const seen = new Set<string>();

  const matches = (url: string, title?: string) => {
    const haystack = `${url} ${title || ""}`.toLowerCase();
    return haystack.includes(query);
  };

  const pushUnique = (item: BrowserAutocompleteItem) => {
    const key = normalizeBookmarkUrl(item.url) || item.url.trim().toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    results.push(item);
  };

  for (const bookmark of source.bookmarks) {
    if (results.length >= limit) break;
    if (matches(bookmark.url, bookmark.title)) {
      pushUnique({ kind: "bookmark", url: bookmark.url, title: bookmark.title || bookmark.url });
    }
  }

  for (const tab of source.openTabs) {
    if (results.length >= limit) break;
    if (!tab.url || tab.id === source.activeTabId) continue;
    if (matches(tab.url, tab.title)) {
      pushUnique({ kind: "tab", url: tab.url, title: tab.title?.trim() || tab.url, tabId: tab.id });
    }
  }

  for (const visit of source.historyVisits) {
    if (results.length >= limit) break;
    if (!visit.url) continue;
    if (matches(visit.url, visit.title)) {
      pushUnique({ kind: "history", url: visit.url, title: visit.title?.trim() || visit.url });
    }
  }

  return results.slice(0, limit);
}
