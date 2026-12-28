// Port aligned to Codex Desktop 26.1218.51550, webview/assets/async/175306.92d5634262.js
// (bookmark-manager / bookmarks.empty; originally ported from 26.1201 gPzM/AWNZ/okCa/UtcH/Oo0n/FkTw).
// RFUB/Nb8b are adapted to the existing authenticated desktop bridge.
import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, ChevronRight, Folder, Globe, MoreHorizontal, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { openWebInBrowser } from "../chat/open-web-in-browser";
import { openRightPanelFromSettings } from "../lib/settings-navigation";
import {
  browserBookmarkLibraryAction, browserBookmarkLibraryGet, onDesktopBrowserBookmarkLibraryChanged,
  type BrowserBookmarkLibrary, type BrowserBookmarkLibraryAction, type BrowserBookmarkTreeNode,
} from "../desktop/runtime";
import { BookmarkEditor, BookmarkFolderEditor, BookmarkPopover } from "./BrowserBookmarkForms";
import { BookmarkDragProvider, BookmarkDragRow, BookmarkDropFolder } from "./BrowserBookmarkDrag";
import "./BrowserBookmarksSettings.css";

// Original pWYp.eD: only navigable web URLs become anchors.
function bookmarkUrl(value: string) {
  try { const url = new URL(value); return url.protocol === "http:" || url.protocol === "https:" ? url.href : null; } catch { return null; }
}
export function bookmarkNodeMap(tree: BrowserBookmarkTreeNode[]) {
  const nodes = new Map<string, BrowserBookmarkTreeNode>();
  const visit = (node: BrowserBookmarkTreeNode) => { nodes.set(node.id, node); node.children?.forEach(visit); };
  tree.forEach(visit);
  return nodes;
}
export function bookmarkAncestors(nodes: Map<string, BrowserBookmarkTreeNode>, id?: string | null) {
  const path: BrowserBookmarkTreeNode[] = [];
  for (let node = id == null ? undefined : nodes.get(id); node; node = node.parentId == null ? undefined : nodes.get(node.parentId)) path.push(node);
  return path.reverse();
}
function EmptyState({ title, description }: { title: string; description: ReactNode }) {
  return <div className="bookmark-empty"><div>
    {/* bVeK.YXT -> YZX1.U, original folder-light-32 artwork. */}
    <svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true"><path d="M11.15 4.425c0.725 0 1.45 0.225 2.05 0.625l2.6 1.725c0.3 0.225 0.675 0.325 1.05 0.325h7.55c2.475 0 4.5 2.025 4.5 4.5v11.325c0 2.575-2.075 4.65-4.625 4.65h-16.55c-2.55 0-4.625-2.075-4.625-4.65v-13.85c0-2.575 2.075-4.65 4.625-4.65h3.425zM27.1 15.575h-22.2v7.35c0 1.575 1.275 2.85 2.825 2.85h16.55c1.55 0 2.825-1.275 2.825-2.85v-7.35zM4.9 13.775h22.2v-2.175c0-1.5-1.2-2.7-2.7-2.7h-7.55c-0.725 0-1.45-0.225-2.05-0.625l-2.6-1.725c-0.3-0.2-0.675-0.325-1.05-0.325h-3.425c-1.55 0-2.825 1.275-2.825 2.85v4.7z" fillRule="evenodd" clipRule="evenodd" fill="currentColor" /></svg>
    <div className="bookmark-empty-copy"><div className="bookmark-empty-title">{title}</div><div>{description}</div></div>
  </div></div>;
}
export function BrowserBookmarksSettings({ active = true, onBack }: { active?: boolean; onBack?: () => void }) {
  const { locale } = useI18n();
  const text = (en: string, zh: string) => locale === "en-US" ? en : zh;
  const [library, setLibrary] = useState<BrowserBookmarkLibrary | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable">("loading");
  const [params, setParams] = useState(() => new URLSearchParams(location.search));
  const [popover, setPopover] = useState<{ id: string; anchor: HTMLButtonElement } | null>(null);
  const [pending, setPending] = useState(false);
  const [moveError, setMoveError] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const nodes = useMemo(() => bookmarkNodeMap(library?.tree ?? []), [library]);
  const entries = useMemo(() => new Map([...(library?.bookmarks ?? []), ...(library?.folders ?? [])].map(entry => [entry.id, entry])), [library]);
  useEffect(() => { if (popover && popover.id !== "new" && !entries.has(popover.id)) setPopover(null); }, [entries, popover]);
  const query = params.get("q") ?? "";
  const folderId = params.has("folder") ? params.get("folder") || null : library?.defaultFolderId ?? null;
  const ancestors = bookmarkAncestors(nodes, folderId).filter(node => node.folderType !== "root");
  const folder = ancestors.at(-1);
  const searching = query.trim() !== "";
  const rows = !library ? [] : searching
    ? library.bookmarks.filter(entry => entry.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()) || entry.url.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).flatMap(entry => nodes.get(entry.id) ?? [])
    : folderId == null ? library.tree.flatMap(node => node.folderType === "root" ? node.children ?? [] : [node]) : nodes.get(folderId)?.children ?? [];
  const restoreFocus = () => search.current?.focus();
  useEffect(() => {
    if (!active) return;
    let alive = true;
    let revision = 0;
    const accept = (next: BrowserBookmarkLibrary | null) => { if (alive) { setLibrary(next); setStatus(next ? "ready" : "unavailable"); } };
    const off = onDesktopBrowserBookmarkLibraryChanged(next => { revision++; accept(next); });
    const requested = revision;
    void browserBookmarkLibraryGet().then(next => { if (revision === requested) accept(next); }).catch(() => { if (revision === requested) accept(null); });
    return () => { alive = false; off(); };
  }, [active]);
  useEffect(() => { if (scroll.current) scroll.current.scrollTop = 0; }, [folderId, searching]);
  useEffect(() => {
    const sync = () => setParams(new URLSearchParams(location.search));
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("popstate", sync);
      const next = new URL(location.href); next.searchParams.delete("q"); next.searchParams.delete("folder");
      history.replaceState(history.state, "", next);
    };
  }, []);
  const updateParams = (next: URLSearchParams, replace = false) => {
    const url = new URL(location.href); url.search = next.toString();
    window.history[replace ? "replaceState" : "pushState"](window.history.state, "", url);
    setParams(next);
  };
  const browse = (id: string | null) => { updateParams(new URLSearchParams({ folder: id ?? "" })); restoreFocus(); };
  const changeQuery = (value: string) => { const next = new URLSearchParams(params); if (value) next.set("q", value); else next.delete("q"); updateParams(next, true); };
  const back = () => { const next = new URL(location.href); next.searchParams.delete("q"); next.searchParams.delete("folder"); history.replaceState(history.state, "", next); onBack?.(); };
  const action = async (value: BrowserBookmarkLibraryAction) => { setPending(true); try { return await browserBookmarkLibraryAction(value); } finally { setPending(false); } };
  const open = (url: string, event?: MouseEvent, newTab = false) => {
    event?.preventDefault();
    const valid = bookmarkUrl(url); if (!valid) return;
    if (status === "ready" && openWebInBrowser(valid, newTab || event?.metaKey || event?.ctrlKey || event?.button === 1 ? { disposition: "new-tab" } : undefined)) openRightPanelFromSettings("browser");
  };
  const activeEntry = popover ? entries.get(popover.id) : undefined;
  const all = text("All bookmarks", "所有书签");
  return <div className="bookmark-manager" data-testid="browser-bookmarks-settings" data-browser-subpage="true">
    <div className="bookmark-navigation">
      <button type="button" className="bookmark-nav-button" data-testid="bookmarks-back" aria-label={text("Back", "返回")} onClick={back}><ArrowLeft size={16} /></button>
      <button type="button" className="bookmark-nav-button" aria-label={text("Forward", "前进")} disabled><ArrowRight size={16} /></button>
      <nav aria-label={text("Breadcrumb", "导航路径")}><button type="button" className="bookmark-button ghost" onClick={back}>{text("Browser", "浏览器")}</button><ChevronRight size={16} /><span aria-current="page">{text("Bookmarks", "书签")}</span></nav>
    </div>
    <BookmarkDragProvider tree={library?.tree ?? []} available={status === "ready" && !pending} onAction={value => { setMoveError(false); return action(value); }} onMoveError={() => setMoveError(true)}>
      <div ref={scroll} className="bookmark-scroll">
        <header className="bookmark-heading"><h1>{text("Bookmarks", "书签")}</h1>{library?.defaultFolderChildrenEditable && (folderId == null || folderId === library.defaultFolderId) && <button type="button" className="bookmark-button" aria-expanded={popover?.id === "new"} aria-haspopup="dialog" onClick={event => setPopover({ id: "new", anchor: event.currentTarget })}>{text("New folder", "新建文件夹")}</button>}</header>
        <div className="bookmark-sticky-controls">
          <div className="bookmark-search"><svg width="18" height="18" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path fillRule="evenodd" clipRule="evenodd" d="M7.33057 1.98535C10.2484 1.98535 12.6136 4.3508 12.6138 7.26855C12.6138 8.58031 12.1346 9.77942 11.3433 10.7031L13.9897 13.3496C14.1655 13.5253 14.1655 13.8106 13.9897 13.9863C13.814 14.1621 13.5288 14.1621 13.353 13.9863L10.7017 11.335C9.78678 12.0942 8.61243 12.5518 7.33057 12.5518C4.41281 12.5516 2.04736 10.1864 2.04736 7.26855C2.04754 4.35091 4.41292 1.98553 7.33057 1.98535ZM7.33057 2.88574C4.90998 2.88592 2.94793 4.84796 2.94775 7.26855C2.94775 9.68929 4.90987 11.6522 7.33057 11.6523C9.75141 11.6523 11.7144 9.6894 11.7144 7.26855C11.7142 4.84786 9.75131 2.88574 7.33057 2.88574Z" fill="currentColor" /></svg><input ref={search} type="text" autoComplete="off" aria-label={text("Search bookmarks", "搜索书签")} placeholder={text("Search bookmarks", "搜索书签")} value={query} onChange={event => changeQuery(event.target.value)} />{query && <button type="button" aria-label={text("Clear search", "清空搜索")} onClick={() => { restoreFocus(); changeQuery(""); }}><X size={16} /></button>}</div>
          {library && <nav className="bookmark-breadcrumbs" aria-label={text("Breadcrumb", "导航路径")}>
            {ancestors.length > 0 && <><BookmarkDropFolder parentId={library.tree[0]?.id ?? ""} onOpen={() => browse(null)}><button type="button" className="bookmark-button ghost" onClick={() => browse(null)}>{all}</button></BookmarkDropFolder><ChevronRight size={16} /></>}
            {ancestors.slice(0, -1).map(node => <span className="bookmark-breadcrumb-part" key={node.id}><BookmarkDropFolder parentId={node.id} onOpen={() => browse(node.id)}><button type="button" className="bookmark-button ghost" onClick={() => browse(node.id)}>{node.title}</button></BookmarkDropFolder><ChevronRight size={16} /></span>)}
            <BookmarkDropFolder parentId={folder?.id ?? library.tree[0]?.id ?? ""}><span aria-current="page">{folder?.title ?? all}</span></BookmarkDropFolder>
          </nav>}
          {moveError && <p role="alert" className="bookmark-error">{text("Could not move bookmark — try again", "未能移动书签。请重试")}</p>}
        </div>
        {status === "loading" && <p role="status">{text("Loading bookmarks", "正在加载书签")}</p>}
        {status === "unavailable" && <EmptyState title={text("Bookmarks unavailable", "书签不可用")} description={text("Reopen this page to try again", "重新打开此页面，然后重试")} />}
        {library && <div className="bookmark-list settings-card">{folderId == null || folder || searching ? <>
          {folder && !folder.childrenEditable && <p className="bookmark-readonly">{text("This folder is read-only", "此文件夹为只读")}</p>}
          {rows.length === 0 && <EmptyState title={searching ? text("No matching bookmarks", "没有匹配的书签") : text("No bookmarks in this folder", "此文件夹中没有书签")} description={searching ? text("Try a different name or address", "试试其他名称或地址") : text("Use the star in the address bar to save a page", "点击地址栏中的星形图标即可保存页面")} />}
          <ul aria-label={text("Bookmarks", "书签")}>{rows.map(node => {
            const entry = entries.get(node.id);
            const url = node.url == null ? null : bookmarkUrl(node.url);
            return <li key={node.id} data-bookmark-id={node.id}><BookmarkDragRow node={node} reorder={!searching}>
              <div className="settings-row"><div className="bookmark-row-label"><span className="bookmark-row-icon">{node.url == null ? <Folder size={16} /> : <Globe size={16} />}</span><div className="settings-row-copy"><div className="settings-row-title">{node.url == null ? <button type="button" onClick={() => browse(node.id)}>{node.title}</button> : <a href={url ?? undefined} aria-disabled={url == null} draggable={false} onClick={event => open(node.url!, event)} onAuxClick={event => { if (event.button === 1) open(node.url!, event); }}>{node.title || node.url}</a>}</div><div className="settings-row-description"><span>{node.url}</span>{searching && <span>{bookmarkAncestors(nodes, node.parentId).filter(parent => parent.folderType !== "root").map(parent => parent.title).join(" / ")}</span>}{!node.editable && !node.childrenEditable && text("Read-only", "只读")}</div></div></div>
                {(entry?.kind === "bookmark" || entry?.editable) && <div className="settings-row-control"><button type="button" className="bookmark-manage" data-bookmark-drag-block="" aria-label={text(`Manage ${node.title || node.url}`, `管理 ${node.title || node.url}`)} aria-haspopup="dialog" aria-expanded={popover?.id === node.id} onClick={event => setPopover({ id: node.id, anchor: event.currentTarget })}><MoreHorizontal size={16} /></button></div>}
              </div>
            </BookmarkDragRow></li>;
          })}</ul>
        </> : <EmptyState title={text("This folder no longer exists", "此文件夹已不存在")} description={<button type="button" className="bookmark-button" onClick={() => browse(null)}>{text("Back to bookmarks", "返回书签")}</button>} />}</div>}
      </div>
    </BookmarkDragProvider>
    {popover && library && <BookmarkPopover anchor={popover.anchor} pending={pending} onClose={() => setPopover(null)} restoreFocus={restoreFocus}>
      {popover.id === "new" ? <><div className="bookmark-popover-title">{text("New folder", "新建文件夹")}</div><BookmarkFolderEditor folder={null} available={!pending} defaultFolderChildrenEditable={library.defaultFolderChildrenEditable} onAction={action} onSaved={entry => { setPopover(null); browse(entry.id); }} onCancel={() => setPopover(null)} /></>
        : activeEntry?.kind === "bookmark" ? <>{bookmarkUrl(activeEntry.url) && <button type="button" className="bookmark-button ghost" disabled={pending} onClick={() => { setPopover(null); open(activeEntry.url, undefined, true); }}>{text("Open in new tab", "在新标签页中打开")}</button>}<BookmarkEditor key={`${activeEntry.id}:${activeEntry.editable}`} bookmark={activeEntry} library={library} onAction={action} onClose={() => setPopover(null)} /></>
          : activeEntry?.kind === "folder" ? <BookmarkFolderEditor key={activeEntry.id} folder={activeEntry} available={!pending} defaultFolderChildrenEditable={library.defaultFolderChildrenEditable} onAction={action} onSaved={() => setPopover(null)} onCancel={() => setPopover(null)} removable={Boolean(nodes.get(nodes.get(activeEntry.id)?.parentId ?? "")?.childrenEditable)} onRemoved={() => setPopover(null)} /> : null}
    </BookmarkPopover>}
  </div>;
}
