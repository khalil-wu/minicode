// Codex Desktop 26.1218.102019 (49173), webview.asar 175306 LkTL.k,
// Ektb.v/z, Qbpr.t/v and 853387 zAo5.Z. The desktop library is authoritative.
import type { MouseEvent } from "react";
import type { ContextMenuItem } from "../components/ContextMenu";
import type { BrowserBookmarkLibrary, BrowserBookmarkLibraryBookmark, BrowserBookmarkTreeNode } from "../desktop/runtime";
import type { useI18n } from "../i18n";
import { BookmarkStar, Globe } from "../lib/codex-source-icons";
import { BookmarkDragRow, BookmarkDropFolder } from "../overlays/BrowserBookmarkDrag";
import { SourceFolderIcon } from "../lib/SourceFolderIcon";
import { BookmarkBarIcon, BookmarkManagerIcon } from "./BrowserBookmarkIcons";
import { normalizeBookmarkUrl, type BookmarksBarVisibility } from "./browser-bookmarks";

type FormatMessage = ReturnType<typeof useI18n>["formatMessage"];

export type BrowserBookmarkMenuActions = {
  library: BrowserBookmarkLibrary | null;
  loading: boolean;
  onBookmarkPage: () => void;
  onContextMenu?: (event: MouseEvent<HTMLButtonElement>, bookmark: BrowserBookmarkLibraryBookmark) => void;
  onOpen: (bookmark: BrowserBookmarkLibraryBookmark, newTab: boolean) => void;
};

function rootEntries(nodes: BrowserBookmarkTreeNode[]): BrowserBookmarkTreeNode[] {
  return nodes.flatMap(node => {
    if (node.folderType === "mobile" && node.children?.length === 0) return [];
    if (node.folderType === "root" || (node.folderType === "bookmarks-bar" && node.storage === "local")) {
      return rootEntries(node.children ?? []);
    }
    return [node];
  });
}

export function bookmarkRows(
  library: BrowserBookmarkLibrary,
  { onOpen, onContextMenu }: Pick<BrowserBookmarkMenuActions, "onOpen" | "onContextMenu">,
  formatMessage: FormatMessage,
  bar?: { dragging: boolean },
) {
  const entries = new Map([...library.bookmarks, ...library.folders].map(item => [item.id, item]));
  const rows = (nodes: BrowserBookmarkTreeNode[], folderId?: string): ContextMenuItem[] => {
    const result: ContextMenuItem[] = [];
    for (const node of nodes) {
      const entry = entries.get(node.id);
      if (!entry) continue;
      const icon = entry.kind === "folder" ? <SourceFolderIcon /> : <Globe size={16} aria-hidden="true" />;
      // LkTL.M/C: only the bar and its flyouts are a drag surface.
      const wrapRow: ContextMenuItem["wrapRow"] = bar && ((row, key) => (
        <BookmarkDragRow key={key} node={node} reorder preview={
          <button className="mc-bookmark-pill" type="button">
            <span className="mc-bookmark-preview-icon">{icon}</span>
            <span className="truncate">{entry.title || (entry.kind === "bookmark" && entry.url)}</span>
          </button>
        }>{row}</BookmarkDragRow>
      ));
      if (entry.kind === "folder") {
        result.push({ id: entry.id, label: entry.title, icon, wrapRow,
          submenuClassName: "mc-bookmark-folder-menu", submenu: rows(node.children ?? [], node.id) });
      } else {
        const supported = !!normalizeBookmarkUrl(entry.url);
        result.push({
          id: entry.id, label: entry.title || entry.url, icon, wrapRow,
          disabled: !supported,
          ariaDescription: supported ? entry.url : formatMessage({ id: "browser.bookmarks.unsupportedUrl" }),
          hoverTooltip: bar?.dragging ? undefined : <><div className="truncate">{entry.url}</div>{!supported && formatMessage({ id: "browser.bookmarks.unsupportedUrl" })}</>,
          onContextMenu: event => onContextMenu?.(event, entry),
          onClick: event => onOpen(entry, !!(event?.metaKey || event?.ctrlKey || event?.shiftKey)),
        });
      }
    }
    return result.length ? result : [{
      label: formatMessage({ id: "browser.bookmarks.empty" }), disabled: true,
      wrapRow: bar && folderId ? (row, key) => <BookmarkDropFolder key={key} parentId={folderId}>{row}</BookmarkDropFolder> : undefined,
    }];
  };
  return rows;
}

export function canBookmarkPage(library: BrowserBookmarkLibrary | null, url: string) {
  const page = normalizeBookmarkUrl(url);
  return !!page && !!library && (library.defaultFolderChildrenEditable
    || library.bookmarks.some(bookmark => bookmark.url === page));
}

export function browserBookmarksMenu({
  library, loading, onOpen, onContextMenu, onBookmarkPage, onOpenManager, visibility, onVisibilityChange, url, formatMessage,
}: BrowserBookmarkMenuActions & {
  onOpenManager?: () => void;
  visibility: BookmarksBarVisibility;
  onVisibilityChange: (visibility: BookmarksBarVisibility) => void;
  url: string;
  formatMessage: FormatMessage;
}): ContextMenuItem {
  const label = formatMessage({ id: "browser.bookmarks.menu" });
  const disabled = (id: string): ContextMenuItem => ({ label: formatMessage({ id }), disabled: true });
  const visible = visibility === "always";
  const items: ContextMenuItem[] = [
    { label: formatMessage({ id: "browser.bookmarks.bookmarkTab" }), icon: <BookmarkStar aria-hidden="true" />,
      disabled: !canBookmarkPage(library, url), onClick: onBookmarkPage },
    { label: "", separator: true },
    { label: formatMessage({ id: "browser.bookmarks.showBar" }), icon: <BookmarkBarIcon aria-hidden="true" />,
      checked: visible, checkType: "checkbox", closeOnSelect: true, onClick: () => onVisibilityChange(visible ? "never" : "always") },
    { label: formatMessage({ id: "browser.bookmarks.manager" }),
      icon: <BookmarkManagerIcon aria-hidden="true" opacity={0.75} />,
      disabled: !onOpenManager, onClick: onOpenManager },
    { label: "", separator: true },
    { label, sectionHeader: true },
  ];
  if (!library) items.push(disabled(loading ? "browser.bookmarks.loading" : "browser.bookmarks.libraryUnavailable"));
  else {
    const rows = bookmarkRows(library, { onOpen, onContextMenu }, formatMessage);
    const tree = rootEntries(library.tree);
    const primary = tree.filter(node => node.folderType !== "other");
    const other = tree.filter(node => node.folderType === "other");
    if (primary.length || !other.length) items.push(...rows(primary));
    if (primary.length && other.length) items.push({ label: "", separator: true });
    if (other.length) items.push(...rows(other));
  }
  return { label, submenuClassName: "mc-bookmarks-menu", submenu: items };
}
