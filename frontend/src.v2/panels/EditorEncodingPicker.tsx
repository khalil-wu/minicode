import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { encodingPickItems, type EditorEncodingAction, type EditorEncodingId } from "../lib/editor-encoding";
import "../overlays/QuickOpen.css";
import "../overlays/UnifiedSearchDialog.css";

function matchesQuery(text: string, query: string): boolean {
  let offset = 0;
  const haystack = text.toLowerCase();
  for (const char of query.trim().toLowerCase()) {
    offset = haystack.indexOf(char, offset);
    if (offset < 0) return false;
    offset += 1;
  }
  return true;
}

export function EditorEncodingPicker({ currentEncoding, readOnly, onPick, onClose }: {
  currentEncoding?: string;
  readOnly: boolean;
  onPick: (action: EditorEncodingAction, encoding: EditorEncodingId) => void;
  onClose: () => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const [action, setAction] = useState<EditorEncodingAction | null>(readOnly ? "reopen" : null);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useFocusTrap(true, inputRef);
  useWorkbenchFocusGuard(true);
  const listId = useId();
  const catalog = useMemo(() => encodingPickItems(action ?? "save", currentEncoding), [action, currentEncoding]);
  const options = useMemo(() => action ? catalog.items : [
    { id: "reopen", label: isEn ? "Reopen with Encoding" : "通过编码重新打开", description: isEn ? "" : "Reopen with Encoding" },
    { id: "save", label: isEn ? "Save with Encoding" : "通过编码保存", description: isEn ? "" : "Save with Encoding" },
  ], [action, catalog, isEn]);
  const visibleOptions = options.filter(option => matchesQuery(`${option.label} ${option.description}`, query));
  const selectedIndex = Math.max(0, Math.min(activeIndex, visibleOptions.length - 1));
  const placeholder = action === "reopen"
    ? (isEn ? "Select File Encoding to Reopen File" : "选择重新打开文件的编码")
    : action === "save" ? (isEn ? "Select File Encoding to Save with" : "选择保存文件的编码")
      : (isEn ? "Select Action" : "选择操作");
  useEffect(() => { setActiveIndex(action ? catalog.activeIndex : 0); }, [action, catalog.activeIndex]);
  useEffect(() => {
    document.getElementById(`${listId}-${selectedIndex}`)?.scrollIntoView?.({ block: "nearest" });
  }, [listId, selectedIndex]);
  const select = (id: string) => {
    if (!action) {
      setQuery("");
      setAction(id as EditorEncodingAction);
      inputRef.current?.focus();
    } else onPick(action, id as EditorEncodingId);
  };
  return createPortal(
    <div className="overlay-backdrop unified-search-backdrop" data-code-quick-pick="true" onMouseDown={event => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <div ref={dialogRef} className="quick-open-surface unified-search-dialog" role="dialog" aria-modal="true" aria-label={isEn ? "Change File Encoding" : "更改文件编码"}>
        <div className="quick-open-header">
          <input ref={inputRef} className="quick-open-input" autoFocus value={query} placeholder={placeholder}
            role="combobox" aria-label={placeholder} aria-expanded={visibleOptions.length > 0}
            aria-controls={listId} aria-activedescendant={visibleOptions.length ? `${listId}-${selectedIndex}` : undefined}
            onChange={event => { setQuery(event.target.value); setActiveIndex(0); }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.keyCode === 229 || event.key === "Process") {
                event.stopPropagation();
                return;
              }
              if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
              else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setActiveIndex(Math.max(0, Math.min(selectedIndex + (event.key === "ArrowDown" ? 1 : -1), visibleOptions.length - 1)));
              } else if (event.key === "Home" || event.key === "End") {
                event.preventDefault(); setActiveIndex(event.key === "Home" ? 0 : visibleOptions.length - 1);
              } else if (event.key === "Enter" && visibleOptions[selectedIndex]) {
                event.preventDefault(); select(visibleOptions[selectedIndex].id);
              }
            }} />
        </div>
        <div id={listId} className="quick-open-results" role="listbox" aria-label={placeholder}>
          {visibleOptions.map((option, index) => <button key={option.id} id={`${listId}-${index}`}
            type="button" role="option" tabIndex={-1} className="quick-open-option"
            aria-selected={index === selectedIndex} onMouseEnter={() => setActiveIndex(index)}
            onMouseDown={event => event.preventDefault()} onClick={() => select(option.id)}>
            <span className="quick-open-option-name">{option.label}</span>
            {option.description && <span className="quick-open-option-path">{option.description}</span>}
          </button>)}
          {!visibleOptions.length && <div className="quick-open-state">{isEn ? "No matching results" : "无匹配结果"}</div>}
        </div>
      </div>
    </div>, document.body,
  );
}
