// Codex Desktop 26.1218.102019 (49173), webview.asar 175306.92d5634262.js
// LkTL.G/B, O and U. The bar is a view of the local bookmarks-bar folder.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useDndMonitor } from "@dnd-kit/core";
import { ContextMenu } from "../components/ContextMenu";
import { Tip } from "../components/Tooltip";
import {
  browserBookmarkLibraryAction, type BrowserBookmarkLibrary, type BrowserBookmarkTreeNode,
} from "../desktop/runtime";
import { useI18n } from "../i18n";
import { ChevronDownSmall, ChevronRight } from "../lib/codex-source-icons";
import { SourceFolderIcon } from "../lib/SourceFolderIcon";
import { BookmarkBarSort, BookmarkDragProvider, BookmarkDragRow, BookmarkDropFolder, useBookmarkDragId } from "../overlays/BrowserBookmarkDrag";
import { pushToast } from "../overlays/ToastContainer";
import { useSidebarModeMenu } from "../shell/SidebarModeMenu";
import { DesktopContextMenu } from "../shell/SidebarNativeMenu";
import { BookmarkDialog } from "./BrowserBookmarkCommands";
import { BookmarkGlobeIcon } from "./BrowserBookmarkIcons";
import { bookmarkRows, canBookmarkPage, type BrowserBookmarkMenuActions } from "./BrowserBookmarkMenu";
import { normalizeBookmarkUrl, saveBookmarksBarVisibility } from "./browser-bookmarks";
import { browserSettings } from "./browser-settings-navigation";
import "./BrowserBookmarkBar.css";

type Props = BrowserBookmarkMenuActions & { url: string; managerEnabled: boolean };
type Entry = BrowserBookmarkLibrary["bookmarks" | "folders"][number];

function localBar(nodes: BrowserBookmarkTreeNode[]): BrowserBookmarkTreeNode | undefined {
  for (const node of nodes) {
    if (node.folderType === "bookmarks-bar" && node.storage === "local") return node;
    const child = node.children && localBar(node.children);
    if (child) return child;
  }
}

function BarDropdown({ actions, nodes, label, clipped, folderId, overflow = false, children }: {
  actions: BrowserBookmarkMenuActions; nodes: BrowserBookmarkTreeNode[]; label: string; clipped?: boolean;
  folderId?: string; overflow?: boolean; children: ReactNode;
}) {
  const { formatMessage } = useI18n();
  const { menu, triggerProps, close, openOnHover } = useSidebarModeMenu();
  const activeId = useBookmarkDragId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [hovered, setHovered] = useState(false);
  const emptyOverflow = overflow && !nodes.length;
  useEffect(() => {
    if (clipped || emptyOverflow || !actions.library) close();
  }, [clipped, emptyOverflow, actions.library, close]);
  useDndMonitor({
    onDragCancel() {
      if (!menu) return;
      close();
      if (folderId === activeId || !menu.anchor.closest("[inert]") && document.activeElement?.closest('[role="menu"]')) {
        menu.anchor.focus({ preventScroll: true });
      }
    },
  });
  // AJTj.k → G6yb.A. Hover opens a folder only while moving a bookmark.
  useEffect(() => {
    const anchor = buttonRef.current;
    if (!activeId || activeId === folderId || !hovered || menu || !anchor || clipped || emptyOverflow) return;
    const timer = window.setTimeout(() => openOnHover(anchor), 200);
    return () => window.clearTimeout(timer);
  }, [activeId, folderId, hovered, menu, clipped, emptyOverflow, openOnHover]);
  const button = <button type="button" ref={buttonRef} className="mc-bookmark-pill" disabled={!actions.library}
    aria-label={overflow ? label : undefined} {...triggerProps}
    onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}>{children}</button>;
  return <>
    {overflow ? button : <Tip side="bottom" content={menu || activeId ? null : label}>{button}</Tip>}
    {menu && !clipped && !emptyOverflow && actions.library && <ContextMenu
      id={menu.id} position={{ x: 0, y: 0 }} anchor={menu.anchor} returnFocusTo={menu.anchor}
      ariaLabel={label} align={overflow ? "end" : "start"} onClose={close}
      className="mc-browser-options-menu mc-bookmark-folder-menu mc-bookmark-bar-menu"
      compactDropdown={menu.keyboard ? "keyboard" : "pointer"} focusFirst={menu.keyboard}
      initialFocus={activeId ? "preserve" : undefined} escapeBehavior="back" menuFlyouts
      items={bookmarkRows(actions.library, actions, formatMessage, { dragging: !!activeId })(nodes, folderId)}
    />}
  </>;
}

function BarEntry({ actions, node, entry, clipped }: {
  actions: BrowserBookmarkMenuActions; node: BrowserBookmarkTreeNode; entry: Entry; clipped: boolean;
}) {
  const { formatMessage } = useI18n();
  const dragging = !!useBookmarkDragId();
  const enabled = entry.kind === "bookmark" && !!normalizeBookmarkUrl(entry.url);
  const content = entry.kind === "folder"
    ? <><SourceFolderIcon /><span className="truncate">{entry.title}</span><ChevronDownSmall size={16} /></>
    : <><BookmarkGlobeIcon size={12} aria-hidden="true" /><span className="truncate">{entry.title}</span></>;
  return <span data-bookmark-pill={node.id} aria-hidden={clipped} {...(clipped ? { inert: "" } : {})}
    onContextMenu={event => event.stopPropagation()}>
    <BookmarkDragRow node={node} reorder horizontal disabled={clipped}
      preview={<button type="button" className="mc-bookmark-pill">{content}</button>}>
      {entry.kind === "folder"
        ? <BarDropdown actions={actions} label={entry.title} folderId={node.id} clipped={clipped} nodes={node.children ?? []}>
            {content}
          </BarDropdown>
        : <Tip side="bottom" content={dragging ? null : <>
            <div className="truncate">{entry.url}</div>
            {!enabled && formatMessage({ id: "browser.bookmarks.unsupportedUrl" })}
          </>}>
            <button type="button" className="mc-bookmark-pill" aria-description={entry.url} disabled={!enabled}
              onFocus={event => event.preventDefault()}
              onContextMenu={event => actions.onContextMenu?.(event, entry)}
              onClick={event => actions.onOpen(entry, event.metaKey || event.ctrlKey || event.shiftKey)}
              onAuxClick={event => {
                if (event.button !== 1 || !enabled) return;
                event.preventDefault();
                actions.onOpen(entry, true);
              }}>
              {content}
            </button>
          </Tip>}
    </BookmarkDragRow>
  </span>;
}

export function BrowserBookmarkBar(actions: Props) {
  const { library, loading, url, managerEnabled, onBookmarkPage } = actions;
  const { formatMessage } = useI18n();
  const row = useRef<HTMLDivElement>(null);
  const [context, setContext] = useState<{ x: number; y: number } | null>(null);
  const [creating, setCreating] = useState(false);
  const [visible, setVisible] = useState<ReadonlySet<string>>(new Set());
  const bar = useMemo(() => library && localBar(library.tree), [library]);
  const entries = useMemo(() => {
    const byId = new Map([...library?.bookmarks ?? [], ...library?.folders ?? []].map(item => [item.id, item]));
    return (bar?.children ?? []).flatMap(node => {
      const entry = byId.get(node.id);
      return entry ? [{ node, entry }] : [];
    });
  }, [bar, library]);

  // One observer shares the same toolbar root and full-visibility threshold
  // across all pills. A clipped item is inert and only available in overflow.
  useLayoutEffect(() => {
    const root = row.current;
    const ids = new Set(entries.map(({ node }) => node.id));
    setVisible(previous => {
      const next = new Set([...previous].filter(id => ids.has(id)));
      return next.size === previous.size ? previous : next;
    });
    if (!root || !entries.length) return;
    const observer = new IntersectionObserver(changes => {
      setVisible(previous => {
        const next = new Set(previous);
        for (const change of changes) {
          const id = (change.target as HTMLElement).dataset.bookmarkPill!;
          if (change.isIntersecting && change.intersectionRatio === 1) next.add(id);
          else next.delete(id);
        }
        return next;
      });
    }, { root, threshold: 1 });
    root.querySelectorAll("[data-bookmark-pill]").forEach(element => observer.observe(element));
    return () => { observer.disconnect(); observer.takeRecords(); };
  }, [entries]);
  const close = useCallback(() => setContext(null), []);
  const label = formatMessage({ id: "browser.bookmarks.bar" });
  const visibleIds = useMemo(() => entries.filter(({ node }) => visible.has(node.id)).map(({ node }) => node.id), [entries, visible]);
  const overflow = entries.filter(({ node }) => !visible.has(node.id)).map(({ node }) => node);
  return <BookmarkDragProvider tree={library?.tree ?? []} available={!!library} onAction={browserBookmarkLibraryAction}
    onMoveError={() => pushToast(formatMessage({ id: "browser.bookmarks.moveError" }), "error")}>
    <div className="mc-browser-library-bar">
      <BookmarkDropFolder parentId={bar?.id ?? ""} horizontal>
        <div ref={row} tabIndex={0} className="mc-bookmark-toolbar" role="toolbar" aria-label={label}
          onContextMenu={event => {
            event.preventDefault();
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            setContext(event.clientX || event.clientY
              ? { x: event.clientX, y: event.clientY } : { x: rect.left, y: rect.bottom });
          }}>
          {entries.length === 0
            ? <div className="mc-bookmark-empty"><span className="truncate">
                {loading ? formatMessage({ id: "browser.bookmarks.loading" })
                  : !library ? formatMessage({ id: "browser.bookmarks.unavailable" }) : null}
              </span></div>
            : <div className="mc-bookmark-flow">
                <span className="mc-bookmark-overflow" onContextMenu={event => event.stopPropagation()}>
                  <span><BarDropdown actions={actions} label={formatMessage({ id: "browser.bookmarks.overflow" })}
                    overflow nodes={overflow}><ChevronRight size={16} /></BarDropdown></span>
                </span>
                <BookmarkBarSort parentId={bar?.id ?? ""} ids={visibleIds}>
                  {entries.map(({ node, entry }) => <BarEntry key={node.id} actions={actions}
                    node={node} entry={entry} clipped={!visible.has(node.id)} />)}
                </BookmarkBarSort>
              </div>}
        </div>
      </BookmarkDropFolder>
    </div>
    {context && row.current && <DesktopContextMenu ariaLabel={label} position={context} anchor={row.current} onClose={close}
      items={[
        { label: formatMessage({ id: "browser.bookmarks.bookmarkTabFromBar" }),
          disabled: !canBookmarkPage(library, url), onClick: onBookmarkPage },
        { label: formatMessage({ id: "browser.bookmarks.newFolderFromBar" }),
          disabled: !library?.defaultFolderChildrenEditable, onClick: () => setCreating(true) },
        { label: formatMessage({ id: "browser.bookmarks.manager" }), disabled: !managerEnabled,
          onClick: () => browserSettings("bookmarks") },
        { label: "", separator: true },
        { label: formatMessage({ id: "browser.bookmarks.showBar" }), checkType: "checkbox", checked: true, onClick: () => {
          if (!saveBookmarksBarVisibility("never")) pushToast(formatMessage({ id: "browser.bookmarks.visibilityError" }), "error");
        } },
      ]} />}
    {creating && library && <BookmarkDialog library={library} bookmark={null} fallbackFocus={row}
      onClose={() => setCreating(false)} />}
  </BookmarkDragProvider>;
}
