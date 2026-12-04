import { useI18n } from "../i18n";
import { Search, X } from "../lib/icons";
import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../stores";
import { isImeComposingEvent, useFocusTrap } from "../hooks/useFocusTrap";
import { formatShortcut, isCodeShortcut, SHORTCUT_DEFINITIONS, translateShortcutLabel } from "../lib/keyboard-shortcuts";
import "./KeyboardShortcutsHelp.css";

export const KeyboardShortcutsHelp = () => {
  const { t: tr, locale } = useI18n();
  const [query, setQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const shortcutsHelpOpen = useAppStore((s) => s.shortcutsHelpOpen);
  const toggleShortcutsHelp = useAppStore((s) => s.toggleShortcutsHelp);
  const shortcutBindings = useAppStore((s) => s.shortcutBindings);
  const appMode = useAppStore((s) => s.appMode);
  const sendShortcut = useAppStore((s) => s.sendShortcut);
  const dialogRef = useFocusTrap(shortcutsHelpOpen);

  useEffect(() => {
    if (!shortcutsHelpOpen) {
      setQuery("");
      return;
    }
    const input = searchInputRef.current;
    if (input && document.activeElement !== input) {
      input.focus({ preventScroll: true });
    }
  }, [shortcutsHelpOpen]);

  const shortcuts = [
    ...SHORTCUT_DEFINITIONS
      .filter((definition) => shortcutBindings[definition.id].length > 0 && (appMode === "code" || !isCodeShortcut(definition.id)))
      .map((definition) => ({ keys: shortcutBindings[definition.id].map(formatShortcut), label: translateShortcutLabel(definition, tr, locale) })),
    ...(sendShortcut === "cmdIfMultiline" ? [
      { keys: "Enter", label: tr("发送单行消息") },
      { keys: "Ctrl/Cmd + Enter", label: tr("发送多行消息") },
      { keys: "Shift + Enter", label: tr("输入换行") },
    ] : [
      { keys: sendShortcut === "enter" ? "Enter" : "Ctrl/Cmd + Enter", label: tr("发送消息") },
      { keys: sendShortcut === "enter" ? "Shift + Enter" : "Enter", label: tr("输入换行") },
    ]),
    { keys: "/", label: tr("打开斜杠命令") },
    { keys: "@", label: tr("提及上下文") },
  ];

  if (!shortcutsHelpOpen) return null;

  const trimmedQuery = query.trim().toLowerCase();
  const filteredShortcuts = shortcuts.filter((shortcut) =>
    `${shortcut.label} ${shortcut.keys}`.toLowerCase().includes(trimmedQuery),
  );

  return (
    <div
      className="overlay-backdrop mc-shortcuts-help-backdrop"
      onClick={toggleShortcutsHelp}
    >
      <div
        ref={dialogRef}
        className="mc-shortcuts-help-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={tr("快捷键")}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(event) => {
          if (event.defaultPrevented || isImeComposingEvent(event)) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            toggleShortcutsHelp();
          }
        }}
      >
        <div className="mc-shortcuts-help-header">
          <h2>{tr("快捷键")}</h2>
          <button
            type="button"
            onClick={toggleShortcutsHelp}
            className="btn-ghost mc-shortcuts-help-close"
            aria-label={tr("关闭快捷键")}
          >
            <X size={18} />
          </button>
        </div>
        <label className="settings-shortcut-search mc-shortcuts-help-search">
          <Search size={15} aria-hidden="true" />
          <input
            ref={searchInputRef}
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.defaultPrevented || isImeComposingEvent(event)) return;
              if (event.key === "Escape" && query !== "") {
                event.preventDefault();
                event.stopPropagation();
                setQuery("");
              }
            }}
            aria-label={tr("搜索快捷键")}
            placeholder={tr("搜索快捷键")}
          />
        </label>
        <div className="mc-shortcuts-help-list">
          {filteredShortcuts.length === 0 ? (
            <div className="mc-shortcuts-help-empty" role="status">
              {trimmedQuery.length === 0 ? tr("无活动快捷键") : tr("无匹配快捷键")}
            </div>
          ) : (
            filteredShortcuts.map((shortcut) => (
              <div key={`${shortcut.keys}:${shortcut.label}`} className="mc-shortcuts-help-row">
                <span className="mc-shortcuts-help-label">{shortcut.label}</span>
                <span className="mc-shortcuts-help-keys">{(typeof shortcut.keys === "string" ? [shortcut.keys] : shortcut.keys).map((chord) => <kbd key={chord} className="mc-kbd">{chord}</kbd>)}</span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
