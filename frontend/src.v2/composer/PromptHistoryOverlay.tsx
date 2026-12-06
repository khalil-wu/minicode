import { useI18n } from "../i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { Clock3, Search, Trash2 } from "../lib/icons";
import { fuzzyFilter } from "../lib/fuzzy-match";

interface Props {
  open: boolean;
  items: string[];
  placement?: "above" | "below";
  onSelect: (prompt: string) => void;
  onClose: () => void;
  onClear: () => void;
}

export const PromptHistoryOverlay = ({ open, items, placement = "above", onSelect, onClose, onClear }: Props) => {
  const { t: tr } = useI18n();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const overlayRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const filtered = useMemo(() => fuzzyFilter(items, query, (item) => item), [items, query]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setQuery("");
    setActiveIndex(0);
    queueMicrotask(() => { if (active) inputRef.current?.focus(); });
    return () => { active = false; };
  }, [open]);

  useEffect(() => {
    setActiveIndex((index) => Math.min(index, Math.max(0, filtered.length - 1)));
  }, [filtered.length]);
  useEffect(() => {
    if (open) listRef.current?.querySelector<HTMLElement>('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, filtered, open]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (overlayRef.current && target && !overlayRef.current.contains(target)) {
        onClose();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      const owner = overlayRef.current ?? inputRef.current?.closest(".prompt-history-overlay");
      if (owner && event.target instanceof Node && !owner.contains(event.target)) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveIndex((index) => filtered.length ? (index + 1) % filtered.length : 0);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((index) => filtered.length ? (index - 1 + filtered.length) % filtered.length : 0);
      } else if (event.key === "Enter" && event.target === inputRef.current && filtered[activeIndex]) {
        event.preventDefault();
        onSelect(filtered[activeIndex]);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [activeIndex, filtered, onClose, onSelect, open]);

  if (!open) return null;
  return (
    <div ref={overlayRef} className="prompt-history-overlay" data-placement={placement}>
      <div className="prompt-history-card">
        <div className="prompt-history-search-row">
          <Search size={14} aria-hidden="true" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => { setQuery(event.target.value); setActiveIndex(0); }}
            placeholder={tr("搜索输入历史")}
            aria-label={tr("搜索输入历史")}
          />
          {items.length > 0 && (
            <button type="button" onClick={onClear} title={tr("清空输入历史")} aria-label={tr("清空输入历史")}>
              <Trash2 size={14} />
            </button>
          )}
        </div>
        <div ref={listRef} role="listbox" aria-label={tr("输入历史")} className="prompt-history-list">
          {filtered.length === 0 ? (
            <div className="prompt-history-empty">{items.length === 0 ? tr("此工作区还没有输入记录") : tr("没有匹配的输入记录")}</div>
          ) : filtered.map((item, index) => (
            <button
              type="button"
              role="option"
              aria-selected={index === activeIndex}
              key={`${item}-${index}`}
              data-active={index === activeIndex ? "true" : "false"}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => onSelect(item)}
            >
              <Clock3 size={14} aria-hidden="true" />
              <span>{item}</span>
            </button>
          ))}
        </div>
        <div className="prompt-history-hint">{tr("Ctrl+R · 方向键选择 · Enter 重新使用")}</div>
      </div>
    </div>
  );
};
