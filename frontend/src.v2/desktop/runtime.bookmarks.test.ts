/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import {
  browserBookmarkLibraryAction, browserBookmarkLibraryGet,
  onDesktopBrowserBookmarkLibraryChanged, type BrowserBookmarkLibrary,
} from "./runtime";

afterEach(() => { delete window.__MINICODE_RUNTIME__; });

it("keeps unavailable source library distinct from a ready empty library", async () => {
  expect(await browserBookmarkLibraryGet()).toBeNull();
  expect(await browserBookmarkLibraryAction({ type: "create-folder", title: "Test" })).toEqual({ ok: false, reason: "storage-unavailable" });
  expect(() => onDesktopBrowserBookmarkLibraryChanged(() => {})()).not.toThrow();
  const empty: BrowserBookmarkLibrary = { tree: [], bookmarks: [], folders: [], defaultFolderId: null, defaultFolderChildrenEditable: false };
  window.__MINICODE_RUNTIME__ = { desktop: { browser: { bookmarkLibrary: vi.fn().mockResolvedValue(empty) } } as never };
  expect(await browserBookmarkLibraryGet()).toBe(empty);
});

it("forwards exact source action fields and reports native rejection without success projection", async () => {
  const bookmarkAction = vi.fn().mockResolvedValue({ ok: false, reason: "invalid-destination" });
  window.__MINICODE_RUNTIME__ = { desktop: { browser: { bookmarkAction } } as never };
  const action = { type: "move" as const, id: "folder", parentId: "nested", beforeId: null };
  expect(await browserBookmarkLibraryAction(action)).toEqual({ ok: false, reason: "invalid-destination" });
  expect(bookmarkAction).toHaveBeenCalledWith(action);
  bookmarkAction.mockRejectedValueOnce(new Error("Native owner unavailable"));
  expect(await browserBookmarkLibraryAction({ type: "remove-folder", id: "folder" })).toEqual({ ok: false, reason: "storage-unavailable" });
});

it("subscribes to complete source libraries and releases the native listener", () => {
  let subscriber: ((library: BrowserBookmarkLibrary | null) => void) | undefined;
  const unsubscribe = vi.fn(() => { subscriber = undefined; });
  window.__MINICODE_RUNTIME__ = { desktop: { browser: { onBookmarkLibraryChanged: (callback: typeof subscriber) => { subscriber = callback; return unsubscribe; } } } as never };
  const changed = vi.fn(), dispose = onDesktopBrowserBookmarkLibraryChanged(changed);
  const library: BrowserBookmarkLibrary = { tree: [], bookmarks: [], folders: [], defaultFolderId: "bar", defaultFolderChildrenEditable: true };
  subscriber?.(library); subscriber?.(null);
  expect(changed.mock.calls).toEqual([[library], [null]]);
  dispose(); expect(unsubscribe).toHaveBeenCalledTimes(1); expect(subscriber).toBeUndefined();
});
