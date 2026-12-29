// Codex Desktop 26.1218.102019, webview/assets/async/764860.4f73ddce71.js pBBs.K
// (bookmark-manager / bookmarks.empty; originally ported from 26.1201 gPzM/AWNZ/okCa/UtcH/Oo0n/FkTw).
// RFUB/Nb8b are adapted to the existing authenticated desktop bridge.
import { useEffect, useId, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { MoreHorizontal } from "../lib/icons";
import { SourceFolderIcon } from "../lib/SourceFolderIcon";
import { useI18n } from "../i18n";
import { openWebInBrowser } from "../chat/open-web-in-browser";
import { openRightPanelFromSettings } from "../lib/settings-navigation";
import {
  browserBookmarkLibraryAction, type BrowserBookmarkLibraryAction, type BrowserBookmarkTreeNode,
} from "../desktop/runtime";
import { useBrowserBookmarkLibrary } from "../panels/useBrowserBookmarkLibrary";
import { bookmarkUrl, BookmarkEditor, BookmarkFolderEditor, BookmarkPopover } from "./BrowserBookmarkForms";
import { BookmarkDragProvider, BookmarkDragRow, BookmarkDropFolder } from "./BrowserBookmarkDrag";
import { BrowserTabIcon } from "../panels/BrowserTabIcon";
import { BrowserSettingsToolbar } from "./BrowserHistorySettings";
import { SettingsHotkeySourceIcon } from "./SettingsHotkeySourceIcon";
import { SettingsSourceIcon } from "./SettingsSourceIcon";
import "./BrowserBookmarksSettings.css";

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
function EmptyState({ title, description, action }: { title: string; description?: ReactNode; action?: ReactNode }) {
  return <div className="bookmark-empty"><div>
    {/* bVeK.YXT -> YZX1.U, original folder-light-32 artwork. */}
    <svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true"><path d="M11.15 4.425c0.725 0 1.45 0.225 2.05 0.625l2.6 1.725c0.3 0.225 0.675 0.325 1.05 0.325h7.55c2.475 0 4.5 2.025 4.5 4.5v11.325c0 2.575-2.075 4.65-4.625 4.65h-16.55c-2.55 0-4.625-2.075-4.625-4.65v-13.85c0-2.575 2.075-4.65 4.625-4.65h3.425zM27.1 15.575h-22.2v7.35c0 1.575 1.275 2.85 2.825 2.85h16.55c1.55 0 2.825-1.275 2.825-2.85v-7.35zM4.9 13.775h22.2v-2.175c0-1.5-1.2-2.7-2.7-2.7h-7.55c-0.725 0-1.45-0.225-2.05-0.625l-2.6-1.725c-0.3-0.2-0.675-0.325-1.05-0.325h-3.425c-1.55 0-2.825 1.275-2.825 2.85v4.7z" fillRule="evenodd" clipRule="evenodd" fill="currentColor" /></svg>
    <div className="bookmark-empty-copy"><div className="bookmark-empty-title">{title}</div>{description && <div>{description}</div>}</div>
    {action}
  </div></div>;
}

// pBBs.K uses the same locale-aware comparison for titles, addresses and queries.
function bookmarkSearchText(value: string) {
  const lower = value.toLocaleLowerCase();
  return /\P{ASCII}/u.test(lower) ? lower.normalize().replaceAll("ς", "σ") : lower;
}

export function BrowserBookmarksSettings({ active = true, panelToolbar, onBack }: {
  active?: boolean;
  panelToolbar?: HTMLDivElement | null;
  onBack?: () => void;
}) {
  const { locale } = useI18n();
  const text = (en: string, zh: string) => locale === "en-US" ? en : zh;
  const { library, status, refresh } = useBrowserBookmarkLibrary(active);
  const [retrying, setRetrying] = useState(false);
  const [retryFailed, setRetryFailed] = useState(false);
  useEffect(() => { if (status === "ready") setRetryFailed(false); }, [status]);
  const reload = async () => {
    if (retrying) return;
    setRetrying(true);
    setRetryFailed(false);
    try { setRetryFailed(!await refresh()); }
    finally { setRetrying(false); }
  };
  const [params, setParams] = useState(() => new URLSearchParams(location.search));
  const [popover, setPopover] = useState<{ id: string; anchor: HTMLButtonElement } | null>(null);
  const [pending, setPending] = useState(false);
  const popoverId = useId();
  const available = status === "ready" && !pending && !retrying;
  const manage = (id: string, anchor: HTMLButtonElement) => {
    if (available) setPopover(current => current?.anchor === anchor ? null : { id, anchor });
  };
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
  const needle = bookmarkSearchText(query.trim());
  const searching = needle !== "";
  const rows = !library ? [] : searching
    ? library.bookmarks.filter(entry => bookmarkSearchText(entry.title).includes(needle) || bookmarkSearchText(entry.url).includes(needle)).flatMap(entry => nodes.get(entry.id) ?? [])
    : folderId == null ? library.tree.flatMap(node => node.folderType === "root" ? node.children ?? [] : [node]) : nodes.get(folderId)?.children ?? [];
  const restoreFocus = () => search.current?.focus();
  useEffect(() => {
    const target = scroll.current?.closest(".settings-center-main") ?? scroll.current;
    if (target) target.scrollTop = 0;
  }, [folderId, searching]);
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
    const valid = bookmarkUrl(url); if (!available || !valid) return;
    if (openWebInBrowser(valid, newTab || event?.metaKey || event?.ctrlKey || event?.button === 1 ? { disposition: "new-tab" } : undefined)) openRightPanelFromSettings("browser");
  };
  const activeEntry = popover ? entries.get(popover.id) : undefined;
  const all = text("All bookmarks", "所有书签");
  const title = text("Bookmarks", "书签");
  const searchLabel = text("Search bookmarks", "搜索书签");
  const searchTarget = status === "loading" || params.has("folder") ? undefined : "browser-bookmarks";
  return <section className="bookmark-manager" aria-label={title} data-testid="browser-bookmarks-settings" data-browser-subpage="true">
    <BrowserSettingsToolbar active={active} panelToolbar={panelToolbar} current={title} onBack={back} backTestId="bookmarks-back" />
    <BookmarkDragProvider tree={library?.tree ?? []} available={available} onAction={value => { setMoveError(false); return action(value); }} onMoveError={() => setMoveError(true)}>
      <div ref={scroll} className="bookmark-scroll" {...(pending ? { inert: "" } : {})}>
        <header className="bookmark-heading">
          <h1 id={searchTarget} data-settings-search-entry={searchTarget} tabIndex={-1}>{title}</h1>
          {library?.defaultFolderChildrenEditable && (folderId == null || folderId === library.defaultFolderId) &&
            <button type="button" className="settings-action-button" disabled={!available}
              aria-expanded={popover?.id === "new"} aria-haspopup="dialog" aria-controls={popover?.id === "new" ? popoverId : undefined}
              onClick={event => manage("new", event.currentTarget)}>{text("New folder", "新建文件夹")}</button>}
        </header>
        <div className="settings-history-sticky bookmark-sticky-controls">
          <div className="settings-search settings-history-query">
            <SettingsHotkeySourceIcon icon="search" size={18} />
            <input ref={search} type="text" autoComplete="off" autoFocus={active && !location.hash}
              aria-label={searchLabel} placeholder={searchLabel} value={query} onChange={event => changeQuery(event.target.value)} />
            {query && <button type="button" className="settings-history-clear" aria-label={text("Clear search", "清空搜索")}
              onClick={() => { restoreFocus(); changeQuery(""); }}><SettingsHotkeySourceIcon icon="clear" /></button>}
          </div>
          {library && <nav className="bookmark-breadcrumbs" aria-label={text("Breadcrumb", "面包屑导航")}>
            {ancestors.length > 0 && <><BookmarkDropFolder parentId={library.tree[0]?.id ?? ""} onOpen={() => browse(null)}><button type="button" className="bookmark-button ghost" onClick={() => browse(null)}>{all}</button></BookmarkDropFolder><SettingsSourceIcon icon="browserCrumb" /></>}
            {ancestors.slice(0, -1).map(node => <span className="bookmark-breadcrumb-part" key={node.id}><BookmarkDropFolder parentId={node.id} onOpen={() => browse(node.id)}><button type="button" className="bookmark-button ghost" onClick={() => browse(node.id)}>{node.title}</button></BookmarkDropFolder><SettingsSourceIcon icon="browserCrumb" /></span>)}
            <BookmarkDropFolder parentId={folder?.id ?? library.tree[0]?.id ?? ""}><span aria-current="page">{folder?.title ?? all}</span></BookmarkDropFolder>
          </nav>}
          {moveError && <p role="alert" className="bookmark-error">{text("Could not move bookmark — try again", "未能移动书签。请重试")}</p>}
        </div>
        {status === "loading" && <p role="status">{text("Loading bookmarks", "正在加载书签")}</p>}
        {status === "unavailable" && <div className="settings-card">
          <EmptyState title={text("Bookmarks unavailable", "书签不可用")} action={
            <button type="button" className="settings-action-button" disabled={retrying}
              onClick={() => void reload()}>{text("Reload bookmarks", "重新加载书签")}</button>
          } />
          {retryFailed && <p role="alert" className="bookmark-error bookmark-retry-error">
            {text("Bookmarks could not be loaded. Try again.", "未能加载书签。请重试。")}
          </p>}
        </div>}
        {library && <div className="bookmark-list settings-card">{folderId == null || folder || searching ? <>
          {folder && !folder.childrenEditable && <p className="bookmark-readonly">{text("This folder is read-only", "此文件夹为只读")}</p>}
          {rows.length === 0 && <EmptyState title={searching ? text("No matching bookmarks", "没有匹配的书签") : text("No bookmarks in this folder", "此文件夹中没有书签")} description={searching ? text("Try a different name or address", "试试其他名称或地址") : text("Use the star in the address bar to save a page", "点击地址栏中的星形图标即可保存页面")} />}
          <ul aria-label={text("Bookmarks", "书签")}>{rows.map(node => {
            const entry = entries.get(node.id);
            const url = node.url == null ? null : bookmarkUrl(node.url);
            return <li key={node.id} data-bookmark-id={node.id}><BookmarkDragRow node={node} reorder={!searching}>
              <div className="settings-row">
                <div className="bookmark-row-label">
                  <span className="bookmark-row-icon">{node.url == null ? <SourceFolderIcon /> : <BrowserTabIcon title={node.title} loading={false} size={20} />}</span>
                  <div className="settings-row-copy">
                    <div className="settings-row-title">{node.url == null
                      ? <button type="button" disabled={!available} onClick={() => browse(node.id)}>{node.title}</button>
                      : <a href={available && url ? url : undefined} aria-disabled={!available || url == null} draggable={false}
                        onClick={event => open(node.url!, event)} onAuxClick={event => { if (event.button === 1) open(node.url!, event); }}>{node.title || node.url}</a>}</div>
                    <div className="settings-row-description">
                      <span>{node.url}</span>
                      {searching && <span>{bookmarkAncestors(nodes, node.parentId).filter(parent => parent.folderType !== "root").map(parent => parent.title).join(" / ")}</span>}
                      {!node.editable && !node.childrenEditable && text("Read-only", "只读")}
                    </div>
                  </div>
                </div>
                {(entry?.kind === "bookmark" || entry?.editable) && <div className="settings-row-control">
                  <button type="button" className="bookmark-manage" data-bookmark-drag-block="" aria-disabled={!available}
                    aria-label={text(`Manage ${node.title || node.url}`, `管理 ${node.title || node.url}`)} aria-haspopup="dialog"
                    aria-expanded={popover?.id === node.id} aria-controls={popover?.id === node.id ? popoverId : undefined}
                    onClick={event => manage(node.id, event.currentTarget)}><MoreHorizontal size={16} /></button>
                </div>}
              </div>
            </BookmarkDragRow></li>;
          })}</ul>
        </> : <EmptyState title={text("This folder no longer exists", "此文件夹已不存在")} description={<button type="button" className="bookmark-button" onClick={() => browse(null)}>{text("Back to bookmarks", "返回书签")}</button>} />}</div>}
      </div>
    </BookmarkDragProvider>
    {popover && library && <BookmarkPopover id={popoverId} anchor={popover.anchor} pending={pending} onClose={() => setPopover(null)} restoreFocus={restoreFocus}>
      {popover.id === "new" ? <><div className="bookmark-popover-title">{text("New folder", "新建文件夹")}</div><BookmarkFolderEditor folder={null} available={!pending} defaultFolderChildrenEditable={library.defaultFolderChildrenEditable} onAction={action} onSaved={entry => { setPopover(null); browse(entry.id); }} onCancel={() => setPopover(null)} /></>
        : activeEntry?.kind === "bookmark" ? <BookmarkEditor key={activeEntry.id} bookmark={activeEntry} library={library}
          onAction={action} onClose={() => setPopover(null)} onOpenSaved={url => { setPopover(null); open(url, undefined, true); }} />
        : activeEntry?.kind === "folder" ? <BookmarkFolderEditor key={activeEntry.id} folder={activeEntry} available={!pending} defaultFolderChildrenEditable={library.defaultFolderChildrenEditable} onAction={action} onSaved={() => setPopover(null)} onCancel={() => setPopover(null)} removable={Boolean(nodes.get(nodes.get(activeEntry.id)?.parentId ?? "")?.childrenEditable)} onRemoved={() => setPopover(null)} /> : null}
    </BookmarkPopover>}
  </section>;
}
