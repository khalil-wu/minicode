// 49173 webview.asar 175306, LkTL.T → HklR.t and LkTL.N → rUh1.y.
// Bookmark actions remain owned by the desktop library, including expectedUrl.
import { forwardRef, useImperativeHandle, useRef, useState, type MouseEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  browserBookmarkLibraryAction, type BrowserBookmarkLibrary, type BrowserBookmarkLibraryAction,
  type BrowserBookmarkLibraryBookmark,
} from "../desktop/runtime";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { useI18n } from "../i18n";
import { BookmarkEditor, BookmarkFolderEditor } from "../overlays/BrowserBookmarkForms";
import { CompactDialogClose, SidebarCompactDialog } from "../shell/SidebarCompactDialog";
import { DesktopContextMenu } from "../shell/SidebarNativeMenu";
import { normalizeBookmarkUrl } from "./browser-bookmarks";
import type { BrowserBookmarkMenuActions } from "./BrowserBookmarkMenu";

type Bookmark = BrowserBookmarkLibraryBookmark;
type Context = { bookmark: Bookmark; anchor: HTMLButtonElement; position: { x: number; y: number } };
export interface BookmarkCommands {
  show(event: MouseEvent<HTMLButtonElement>, bookmark: Bookmark): void;
}
type Props = {
  library: BrowserBookmarkLibrary;
  fallbackFocus: RefObject<HTMLButtonElement>;
  closeMenus: () => void;
  onOpen: BrowserBookmarkMenuActions["onOpen"];
};

export const BrowserBookmarkCommands = forwardRef<BookmarkCommands, Props>(function BrowserBookmarkCommands(
  { library, fallbackFocus, closeMenus, onOpen }, ref,
) {
  const { formatMessage } = useI18n();
  const [context, setContext] = useState<Context | null>(null);
  const [editor, setEditor] = useState<Bookmark | null>(null);
  useImperativeHandle(ref, () => ({
    show(event, bookmark) {
      event.preventDefault();
      event.stopPropagation();
      const anchor = event.currentTarget;
      const rect = anchor.getBoundingClientRect();
      const position = event.clientX || event.clientY
        ? { x: event.clientX, y: event.clientY } : { x: rect.left, y: rect.bottom };
      setContext({ bookmark, anchor, position });
    },
  }));
  if (editor) return <BookmarkDialog bookmark={editor} library={library} fallbackFocus={fallbackFocus}
    onClose={() => setEditor(null)} />;
  if (!context) return null;
  const { anchor, position, bookmark } = context;
  const supported = !!normalizeBookmarkUrl(bookmark.url);
  const open = (newTab: boolean) => { closeMenus(); onOpen(bookmark, newTab); };
  return <DesktopContextMenu ariaLabel={bookmark.title || bookmark.url} anchor={anchor} position={position}
    onClose={() => setContext(null)} items={[
      { label: formatMessage({ id: "browser.bookmarks.open" }), disabled: !supported,
        tooltip: supported ? undefined : formatMessage({ id: "browser.bookmarks.unsupportedUrl" }), onClick: () => open(false) },
      { label: formatMessage({ id: "browser.bookmarks.openNewTab" }), disabled: !supported, onClick: () => open(true) },
      { label: formatMessage({ id: "browser.bookmarks.editEntry" }), disabled: !bookmark.editable,
        onClick: () => { closeMenus(); setEditor(bookmark); } },
    ]} />;
});

export function BookmarkDialog({ bookmark, library, fallbackFocus, onClose }: Pick<Props, "library"> & {
  fallbackFocus: RefObject<HTMLElement>;
  bookmark: Bookmark | null; onClose: () => void;
}) {
  const { formatMessage } = useI18n();
  const dialog = useFocusTrap(true, fallbackFocus);
  useWorkbenchFocusGuard(true);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const close = () => { if (!pending.current) onClose(); };
  const act = async (action: BrowserBookmarkLibraryAction) => {
    pending.current = true;
    setBusy(true);
    try { return await browserBookmarkLibraryAction(action); }
    finally { pending.current = false; setBusy(false); }
  };
  return createPortal(<SidebarCompactDialog dialogRef={dialog} pendingRef={pending}
    backdropClassName="bookmark-dialog" title={formatMessage({ id: bookmark ? "browser.bookmarks.editTitle" : "browser.bookmarks.newFolder" })}
    onClose={close} closeButton={<CompactDialogClose disabled={busy} onClose={close} />}>
    {bookmark
      ? <BookmarkEditor presentation="dialog" library={library} bookmark={bookmark} onAction={act} onClose={close} />
      : <BookmarkFolderEditor folder={null} available={!busy} defaultFolderChildrenEditable={library.defaultFolderChildrenEditable}
          onAction={act} onSaved={close} onCancel={close} />}
  </SidebarCompactDialog>, document.body);
}
