// Codex Desktop 26.1201.41126: pKMN.h / pKMN.y and gPzM.Y, source chunk
// 140694.a3a96fcec0.js. nzx4.hl supplies the non-modal, end-aligned w-96 popover.
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { ChevronDown } from "../lib/icons";
import { hasActiveFocusTrap, isImeComposingEvent } from "../hooks/useFocusTrap";
import type { BrowserBookmarkActionResult, BrowserBookmarkLibrary, BrowserBookmarkLibraryAction, BrowserBookmarkLibraryBookmark, BrowserBookmarkLibraryFolder } from "../desktop/runtime";

type Action = (action: BrowserBookmarkLibraryAction) => Promise<BrowserBookmarkActionResult>;
type Reason = Extract<BrowserBookmarkActionResult, { ok: false }>["reason"];
const selectable = 'button:not(:disabled),input:not(:disabled),[href],[tabindex="0"]';
export function BookmarkPopover({ anchor, pending, onClose, restoreFocus, children }: {
  anchor: HTMLButtonElement; pending: boolean; onClose: () => void; restoreFocus: () => void; children: ReactNode;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const interactedOutside = useRef(false);
  const callbacks = useRef({ pending, onClose, restoreFocus });
  callbacks.current = { pending, onClose, restoreFocus };
  const [position, setPosition] = useState({ left: 0, top: 0 });
  useLayoutEffect(() => {
    const place = () => {
      const box = anchor.getBoundingClientRect();
      const height = surface.current?.offsetHeight ?? 0;
      const width = surface.current?.offsetWidth ?? 384;
      const below = innerHeight - box.bottom - 6;
      setPosition({ left: Math.max(6, Math.min(box.right - width, innerWidth - width - 6)), top: Math.max(6, below >= height || box.top < below ? box.bottom + 5 : box.top - height - 5) });
    };
    place();
    const observer = new ResizeObserver(place); if (surface.current) observer.observe(surface.current);
    window.addEventListener("resize", place);
    return () => { observer.disconnect(); window.removeEventListener("resize", place); };
  }, [anchor]);
  useEffect(() => {
    const close = () => { if (callbacks.current.pending) return; callbacks.current.onClose(); };
    const pointer = (event: PointerEvent) => {
      if (event.composedPath().includes(surface.current!) || event.composedPath().includes(anchor)) return;
      if (event.target instanceof Element && event.target.closest('[role="menu"],[role="listbox"]')) return;
      interactedOutside.current = true; close();
    };
    const focus = (event: FocusEvent) => {
      if (hasActiveFocusTrap()) return;
      const target = event.target;
      if (!(target instanceof Element) || surface.current?.contains(target) || anchor.contains(target) || target.closest('[role="menu"],[role="listbox"]')) return;
      interactedOutside.current = true; close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const inside = Boolean(surface.current?.contains(event.target as Node) || anchor.contains(event.target as Node));
      if (hasActiveFocusTrap() && !inside) return;
      if (isImeComposingEvent(event)) {
        if (inside) event.stopPropagation();
        return;
      }
      if (document.activeElement instanceof Element && document.activeElement.closest('[role="menu"],[role="listbox"]')) return;
      event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation();
      const cancel = surface.current?.querySelector<HTMLButtonElement>("[data-bookmark-folder-cancel]");
      if (cancel) cancel.click(); else close();
    };
    document.addEventListener("pointerdown", pointer);
    document.addEventListener("focusin", focus);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", pointer); document.removeEventListener("focusin", focus); document.removeEventListener("keydown", key, true);
      queueMicrotask(() => {
        if (hasActiveFocusTrap()) return;
        if (!anchor.isConnected) callbacks.current.restoreFocus();
        else if (!interactedOutside.current) anchor.focus({ preventScroll: true });
      });
    };
  }, [anchor]);
  return createPortal(<div ref={surface} role="dialog" aria-label={useI18n().locale === "en-US" ? "Bookmark" : "书签"} className="bookmark-popover" style={position} onKeyDown={event => {
    if (event.key !== "Tab") return;
    const controls = [...surface.current!.querySelectorAll<HTMLElement>(selectable)].filter(node => !node.hidden);
    const index = controls.indexOf(document.activeElement as HTMLElement);
    if ((!event.shiftKey && index === controls.length - 1) || (event.shiftKey && index === 0)) { event.preventDefault(); controls[event.shiftKey ? controls.length - 1 : 0]?.focus(); }
  }}>{children}</div>, anchor.closest(".settings-center") ?? document.body);
}
function BookmarkError({ reason }: { reason: Reason | null }) {
  const { locale } = useI18n();
  if (reason == null) return null;
  const labels = reason === "missing-bookmark" ? ["This bookmark no longer exists", "此书签已不存在"]
    : reason === "missing-folder" ? ["This folder is unavailable — choose another folder", "此文件夹不可用，请选择其他文件夹"]
      : reason === "not-editable" ? ["These changes are not allowed", "不允许进行这些更改"]
        : ["Changes could not be saved — try again", "未能保存更改，请重试"];
  return <p role="alert" className="bookmark-error">{labels[locale === "en-US" ? 0 : 1]}</p>;
}
export function BookmarkFolderEditor({ folder, available, defaultFolderChildrenEditable, onAction, onSaved, onCancel, removable, onRemoved }: {
  folder: BrowserBookmarkLibraryFolder | null; available: boolean; defaultFolderChildrenEditable: boolean;
  onAction: Action; onSaved: (folder: BrowserBookmarkLibraryFolder) => void; onCancel: () => void;
  removable?: boolean; onRemoved?: () => void;
}) {
  const { locale } = useI18n(); const text = (en: string, zh: string) => locale === "en-US" ? en : zh;
  const id = useId(); const [title, setTitle] = useState(folder?.title ?? "");
  const [pending, setPending] = useState(false); const [reason, setReason] = useState<Reason | null>(null); const [removeError, setRemoveError] = useState(false);
  const editable = folder?.editable ?? defaultFolderChildrenEditable;
  const save = async () => {
    if (pending || !available || !editable || !title.trim()) return;
    setPending(true); setReason(null);
    try {
      const result = await onAction(folder ? { type: "rename-folder", id: folder.id, title } : { type: "create-folder", title });
      if (result.ok && result.value?.kind === "folder") onSaved(result.value); else setReason(result.ok ? "storage-unavailable" : result.reason);
    } catch { setReason("storage-unavailable"); } finally { setPending(false); }
  };
  const remove = async () => {
    if (!folder?.editable || !removable || pending || !available) return;
    setPending(true); setRemoveError(false);
    try { const result = await onAction({ type: "remove-folder", id: folder.id }); if (result.ok) onRemoved?.(); else setRemoveError(true); }
    catch { setRemoveError(true); } finally { setPending(false); }
  };
  return <div className={onRemoved ? "bookmark-folder-management" : "bookmark-folder-form"}>
    {onRemoved && <div className="bookmark-popover-title">{folder?.title}</div>}
    <div className="bookmark-folder-form">
      <label htmlFor={id}>{text("Folder name", "文件夹名称")}</label>
      <input id={id} value={title} autoFocus disabled={pending || !available || !editable} onFocus={event => event.target.select()} onChange={event => setTitle(event.target.value)} onKeyDown={event => {
        if (isImeComposingEvent(event)) {
          if (event.key === "Escape") event.stopPropagation();
          return;
        }
        if (event.defaultPrevented) return;
        if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); void save(); }
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); if (!pending) onCancel(); }
      }} />
      <BookmarkError reason={reason} />
      <div className="bookmark-form-end"><button type="button" className="bookmark-button" data-bookmark-folder-cancel="" disabled={pending} onClick={onCancel}>{text("Cancel", "取消")}</button><button type="button" className="bookmark-button primary" disabled={pending || !available || !editable || !title.trim()} onClick={() => void save()}>{text("Save folder", "保存文件夹")}</button></div>
    </div>
    {onRemoved && <><p className="bookmark-help">{text("Removing a folder moves its bookmarks and subfolders to its parent folder", "移除文件夹后，其中的书签和子文件夹会移至上一级文件夹")}</p>{removeError && <p role="alert" className="bookmark-error">{text("The folder could not be removed — try again", "未能删除文件夹，请重试")}</p>}<button type="button" className="bookmark-button danger ghost" disabled={pending || !available || !removable} onClick={() => void remove()}>{text("Remove folder", "移除文件夹")}</button></>}
  </div>;
}
function folderPath(folder: BrowserBookmarkLibraryFolder, folders: Map<string, BrowserBookmarkLibraryFolder>) {
  const names = [folder.title], visited = new Set([folder.id]); let parent = folder.folderId;
  while (parent != null && !visited.has(parent)) { visited.add(parent); const node = folders.get(parent); if (!node) break; names.push(node.title); parent = node.folderId; }
  return names.reverse().join(" / ");
}
export function BookmarkEditor({ bookmark, library, onAction, onClose }: { bookmark: BrowserBookmarkLibraryBookmark; library: BrowserBookmarkLibrary; onAction: Action; onClose: () => void }) {
  const { locale } = useI18n(); const text = (en: string, zh: string) => locale === "en-US" ? en : zh;
  const nameId = useId(); const folderLabel = useId(); const [title, setTitle] = useState(bookmark.title);
  const folderTrigger = useRef<HTMLButtonElement>(null); const [folderMenu, setFolderMenu] = useState(false);
  const [folderId, setFolderId] = useState<string | null>(bookmark.folderId ?? null);
  const [folderEditor, setFolderEditor] = useState<"new" | BrowserBookmarkLibraryFolder | null>(null);
  const [pending, setPending] = useState(false); const [reason, setReason] = useState<Reason | null>(null);
  const folders = new Map(library.folders.map(folder => [folder.id, folder]));
  const selected = folderId == null ? undefined : folders.get(folderId);
  const destinationEditable = folderId == null ? library.defaultFolderChildrenEditable : selected?.childrenEditable ?? true;
  const parentEditable = selected?.folderId == null ? library.defaultFolderChildrenEditable : folders.get(selected.folderId)?.childrenEditable ?? false;
  const perform = async (action: BrowserBookmarkLibraryAction) => {
    setPending(true); setReason(null);
    try { const result = await onAction(action); if (!result.ok) setReason(result.reason); return result.ok; }
    catch { setReason("storage-unavailable"); return false; } finally { setPending(false); }
  };
  const save = async () => {
    if (pending || folderEditor) return;
    if (!bookmark.editable) { onClose(); return; }
    if (destinationEditable && title.trim() && await perform({ type: "update", id: bookmark.id, title, folderId })) onClose();
  };
  return <form className="bookmark-editor" onSubmit={event => { event.preventDefault(); void save(); }}>
    <div className="bookmark-popover-title">{text("Bookmark", "书签")}</div>
    <div className="bookmark-form-field"><label htmlFor={nameId}>{text("Name", "名称")}</label><input id={nameId} autoFocus required value={title} disabled={pending || !bookmark.editable} onChange={event => setTitle(event.target.value)} onFocus={event => event.target.select()} /></div>
    <div className="bookmark-form-field"><span id={folderLabel} className="bookmark-field-label">{text("Folder", "文件夹")}</span>
      <button ref={folderTrigger} type="button" className="bookmark-folder-trigger" aria-labelledby={folderLabel} aria-haspopup="menu" aria-expanded={folderMenu} disabled={pending || !bookmark.editable || folderEditor != null} onClick={() => setFolderMenu(true)}>
        <span>{selected ? folderPath(selected, folders) : folderId != null ? text("Folder unavailable", "文件夹不可用") : text("All bookmarks", "所有书签")}</span><ChevronDown size={16} />
      </button>
      {folderMenu && <ContextMenu anchor={folderTrigger.current!} returnFocusTo={folderTrigger.current!} side="bottom" align="start" position={{ x: 0, y: 0 }} style={{ minWidth: folderTrigger.current?.getBoundingClientRect().width }} ariaLabel={text("Folder", "文件夹")} className="bookmark-folder-options" onClose={() => setFolderMenu(false)} items={[
        { id: "root", label: text("All bookmarks", "所有书签"), checked: folderId == null, checkType: "radio", disabled: !library.defaultFolderChildrenEditable, onClick: () => setFolderId(null) },
        ...library.folders.map(folder => ({ id: folder.id, label: folderPath(folder, folders), checked: folderId === folder.id, checkType: "radio" as const, disabled: !folder.childrenEditable, onClick: () => setFolderId(folder.id) })),
        { separator: true, label: "" },
        { id: "create", label: text("New folder", "新建文件夹"), disabled: pending || !library.defaultFolderChildrenEditable, onClick: () => setFolderEditor("new") },
        ...(selected?.editable ? [
          { id: "rename", label: text("Rename folder", "重命名文件夹"), disabled: pending, onClick: () => setFolderEditor(selected) },
          { id: "remove", label: text("Remove folder", "移除文件夹"), danger: true, tooltip: text("Removing a folder moves its bookmarks and subfolders to its parent folder", "移除文件夹后，其中的书签和子文件夹会移至上一级文件夹"), disabled: pending || !parentEditable, onClick: () => { void perform({ type: "remove-folder", id: selected.id }).then(ok => { if (ok) setFolderId(selected.folderId ?? null); }); } },
        ] satisfies ContextMenuItem[] : []),
      ]} />}
    </div>
    {folderEditor && <BookmarkFolderEditor key={folderEditor === "new" ? "new" : folderEditor.id} folder={folderEditor === "new" ? null : folderEditor} available={!pending} defaultFolderChildrenEditable={library.defaultFolderChildrenEditable} onAction={onAction} onCancel={() => setFolderEditor(null)} onSaved={folder => { setFolderId(folder.id); setFolderEditor(null); }} />}
    {!bookmark.editable && <p className="bookmark-help">{text("This bookmark cannot be edited", "无法编辑此书签")}</p>}
    <BookmarkError reason={reason} />
    <div className="bookmark-form-actions">{bookmark.editable ? <button type="button" className="bookmark-button ghost danger" disabled={pending || !!folderEditor} onClick={() => { void perform({ type: "remove", id: bookmark.id }).then(ok => { if (ok) onClose(); }); }}>{text("Remove", "移除")}</button> : <span />}
      <div className="bookmark-form-end">{bookmark.editable && <button type="button" className="bookmark-button" aria-label={text("Cancel bookmark changes", "取消对书签所做的更改")} disabled={pending || !!folderEditor} onClick={onClose}>{text("Cancel", "取消")}</button>}<button type="submit" className="bookmark-button primary" aria-label={bookmark.editable ? text("Save bookmark changes", "保存对书签所做的更改") : text("Close bookmark editor", "关闭书签编辑器")} disabled={pending || (bookmark.editable && (!destinationEditable || !title.trim())) || !!folderEditor}>{bookmark.editable ? text("Save", "保存") : text("Close", "关闭")}</button></div>
    </div>
  </form>;
}
