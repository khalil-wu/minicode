// Codex Desktop 49173, RoXY.G and v7Vm.em. Actions and tree updates use
// the same native bookmark library as BrowserBookmarksSettings.
import { forwardRef, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { Tip } from "../components/Tooltip";
import { BookmarkStar, BookmarkStarFilled } from "../lib/codex-source-icons";
import {
  browserBookmarkLibraryAction, type BrowserBookmarkLibrary, type BrowserBookmarkLibraryAction,
  type BrowserBookmarkLibraryBookmark,
} from "../desktop/runtime";
import { BookmarkEditor, BookmarkPopover } from "../overlays/BrowserBookmarkForms";
import "../overlays/BrowserBookmarksSettings.css";

export interface BrowserBookmarkHandle { open(): void; dismiss(): void }
type PageDraft = { title: string; url: string; unsaved: true };
type Props = { url: string; title: string; library: BrowserBookmarkLibrary | null; visible: boolean };

export const BrowserBookmarkButton = forwardRef<BrowserBookmarkHandle, Props>(function BrowserBookmarkButton(
  { url, title, library, visible }, ref,
) {
  const { formatMessage } = useI18n();
  const id = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const generation = useRef(0);
  const saving = useRef(false);
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<BrowserBookmarkLibraryBookmark | PageDraft | null>(null);
  const saved = library?.bookmarks.find(bookmark => bookmark.url === url);
  const allowed = !!library && (!!saved || library.defaultFolderChildrenEditable);
  const label = formatMessage({ id: !library ? "browser.bookmarks.unavailable"
    : saved ? "browser.bookmarks.edit" : allowed ? "browser.bookmarks.add" : "browser.bookmarks.savingNotAllowed" });

  // Each page owns its open request. Saving can finish after switching tabs,
  // but the old page must never open a dialog over the new one.
  useLayoutEffect(() => {
    if (!visible || !library) setEditor(null);
    return () => { generation.current++; };
  }, [visible, !!library, url]);

  const act = async (action: BrowserBookmarkLibraryAction) => {
    saving.current = true;
    setBusy(true);
    try {
      return await browserBookmarkLibraryAction(action);
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  const open = async () => {
    if (!allowed || !visible || saving.current) return;
    if (editor) {
      anchor.current?.ownerDocument.getElementById(id)?.querySelector("input")?.focus();
      return;
    }
    if (saved) { setEditor(saved); return; }
    const request = ++generation.current;
    const result = await act({ type: "save", url, title });
    if (request !== generation.current) return;
    setEditor(result.ok && result.value?.kind === "bookmark"
      ? result.value : { url, title: title || url, unsaved: true });
  };
  const dismiss = () => { generation.current++; setEditor(null); };
  useImperativeHandle(ref, () => ({ open: () => void open(), dismiss }));
  const Icon = saved ? BookmarkStarFilled : BookmarkStar;
  return <>
    <Tip side="bottom" content={editor ? null : label}>
      <button type="button" ref={anchor} className="mc-browser-bookmark-toggle"
        aria-label={label} aria-haspopup="dialog" aria-expanded={!!editor}
        aria-controls={editor ? id : undefined} disabled={!allowed || busy}
        data-browser-sidebar-skip-address-commit="true"
        onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
        onMouseDown={event => { event.preventDefault(); event.stopPropagation(); }}
        onClick={event => { event.stopPropagation(); void open(); }}>
        <Icon aria-hidden="true" />
      </button>
    </Tip>
    {visible && library && anchor.current && editor && <BookmarkPopover
      id={id} label={label} offset={7} anchor={anchor.current} onClose={dismiss} pending={busy} restoreFocus={() => {}}>
      <BookmarkEditor bookmark={editor} library={library} onAction={act} onClose={dismiss} />
    </BookmarkPopover>}
  </>;
});
