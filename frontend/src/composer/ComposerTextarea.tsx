import { useI18n } from "../i18n";
import { X } from "../lib/icons";
import { BrandIcon } from "../components/BrandIcon";
import { useEffect, useLayoutEffect, useRef, type MutableRefObject } from "react";
import { buildPastedTextFile, shouldAttachPastedText } from "./pasted-text";
import { useAppStore } from "../stores";
import { composerSubmitShortcutOverride } from "../lib/shortcut-keymap";
import { matchesShortcut } from "../lib/keyboard-shortcuts";
import { isTopLevelModalOpen, recordingShortcut, shortcutBindingAllowedInContext } from "../lib/shortcut-context";
import type { ComposerSelection } from "./input-selection";
import { RichComposerEditor, type ComposerContextSuggestion, type ComposerInputHandle, type RichComposerInputHandle } from "./RichComposerEditor";
import type { RichComposerDocument } from "./rich-composer-document";
import type { ComposerReferenceInsertion, InlineComposerReference } from "./composer-references";
import { usePanelVisible } from "../shell/panel-visibility";
import { notifyComposerPromptInputActivity, registerComposerPromptInput } from "./composer-prompt-input";

interface Props {
  value: string;
  onChange: (v: string, selection?: ComposerSelection, document?: RichComposerDocument) => void;
  rich?: boolean;
  richDocument?: RichComposerDocument;
  documentKey?: string;
  references?: InlineComposerReference[];
  referenceInsertion?: ComposerReferenceInsertion;
  workspaceRoot?: string;
  onSelectionChange?: (v: string, selection: ComposerSelection) => void;
  inputHandleRef?: MutableRefObject<ComposerInputHandle | null>;
  onContextSuggestionChange?: (suggestion: ComposerContextSuggestion | null) => void;
  selectionRequest?: ComposerSelection;
  onSubmit: () => void | Promise<void>;
  onSubmitInBackground?: () => boolean;
  onAlternateSubmit?: () => void | Promise<void>;
  isResponseInProgress?: boolean;
  menuOpen?: boolean;
  menuEmpty?: boolean;
  onPendingMenuKey?: (key: "Enter" | "Escape") => void;
  onDropFiles?: (files: File[]) => void;
  onPasteText?: (text: string) => boolean;
  minimal?: boolean;
  commandMode?: boolean;
  commandLabel?: string | null;
  onClearCommand?: () => void;
  skillTokens?: { name: string; displayName?: string; description?: string; icon?: string }[];
  onRemoveSkill?: (name: string) => void;
  onRemoveLastSkill?: () => void;
  placeholder?: string;
  onHistorySearch?: () => void;
  // ArrowUp/ArrowDown prompt-history recall. Given the current caret/direction,
  // returns the prompt to fill, or null to do nothing.
  onRecallHistory?: (direction: "up" | "down") => string | { value: string; document?: RichComposerDocument } | null;
  // Escape while focused in the composer: interrupt the running turn (Escape is
  // a global interrupt even while typing). Returns true if it acted.
  onEscape?: () => boolean;
  conversationId?: string;
  ariaLabel?: string;
  ghostPrediction?: string;
  onAcceptGhostPrediction?: () => void;
  onDismissGhostPrediction?: () => void;
}

export const ComposerTextarea = ({
  value,
  onChange,
  onSelectionChange,
  selectionRequest,
  onSubmit,
  onSubmitInBackground,
  onAlternateSubmit,
  isResponseInProgress = false,
  menuOpen,
  menuEmpty = false,
  onPendingMenuKey,
  onDropFiles,
  onPasteText,
  minimal = false,
  commandMode = false,
  commandLabel,
  onClearCommand,
  skillTokens = [],
  onRemoveSkill,
  onRemoveLastSkill,
  placeholder,
  onHistorySearch,
  onRecallHistory,
  onEscape,
  conversationId,
  ariaLabel,
  ghostPrediction,
  onAcceptGhostPrediction,
  onDismissGhostPrediction,
  rich = false,
  richDocument,
  documentKey,
  references,
  referenceInsertion,
  workspaceRoot,
  inputHandleRef,
  onContextSuggestionChange,
}: Props) => {
  const { t: tr, locale, formatMessage } = useI18n();
  const draftsReady = useAppStore(state => state.composerDraftsReady);
  const sendShortcut = useAppStore((state) => state.sendShortcut);
  const shortcutKeymap = useAppStore(state => state.shortcutKeymap);
  const submitBindings = useAppStore(state => state.shortcutBindings.composerSubmit);
  const plainTextMode = useAppStore(state => state.composerPlainTextMode);
  const ref = useRef<ComposerInputHandle | null>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const visible = usePanelVisible();
  const inputActive = useRef(visible && draftsReady);
  inputActive.current = visible && draftsReady;
  const latestChange = useRef(onChange);
  latestChange.current = onChange;
  const composingRef = useRef(false);
  const focusedRef = useRef(true);
  const selectionMemory = useRef<ComposerSelection>({ start: value.length, end: value.length });
  const ownerRef = useRef(documentKey);
  if (ownerRef.current !== documentKey) {
    ownerRef.current = documentKey;
    selectionMemory.current = { start: value.length, end: value.length };
  }
  const rememberSelection = (next: string, selection: ComposerSelection) => {
    selectionMemory.current = selection;
    onSelectionChange?.(next, selection);
  };
  useLayoutEffect(() => {
    const input = frameRef.current!.querySelector<HTMLElement>("[data-composer-input]")!;
    return registerComposerPromptInput({ input, workspaceRoot: workspaceRoot ?? "", isPrimaryComposer: conversationId === undefined,
      isInputActive: () => inputActive.current,
      appendPromptText: text => {
        if (rich) (ref.current as RichComposerInputHandle).appendPromptText(text);
        else {
          const prompt = text.trimStart();
          if (!prompt.length) return;
          const textarea = input as HTMLTextAreaElement;
          const separator = textarea.value && !/\s$/.test(textarea.value) ? " " : "";
          textarea.setRangeText(separator + prompt, textarea.value.length, textarea.value.length, "end");
          const selection = { start: textarea.selectionStart, end: textarea.selectionEnd };
          selectionMemory.current = selection;
          latestChange.current(textarea.value, selection);
          textarea.focus({ preventScroll: true });
        }
      },
      insertTextAtCursor: text => {
        if (!text) return false;
        if (rich) {
          return (ref.current as RichComposerInputHandle | null)?.insertTextAtCursor?.(text) ?? false;
        }
        const textarea = input as HTMLTextAreaElement;
        const start = Number.isFinite(textarea.selectionStart) ? textarea.selectionStart : selectionMemory.current.start;
        const end = Number.isFinite(textarea.selectionEnd) ? textarea.selectionEnd : selectionMemory.current.end;
        const safeStart = Math.max(0, Math.min(start, textarea.value.length));
        const safeEnd = Math.max(safeStart, Math.min(end, textarea.value.length));
        const beforeChar = safeStart > 0 ? textarea.value[safeStart - 1] : "";
        const afterChar = safeEnd < textarea.value.length ? textarea.value[safeEnd] : "";
        const needsLeadingSpace = Boolean(beforeChar && !/\s/.test(beforeChar) && !/^[\s.,!?;:，。！？；：)]/.test(text));
        const needsTrailingSpace = Boolean(afterChar && !/\s/.test(afterChar) && !/\s$/.test(text) && !/^[.,!?;:，。！？；：)]/.test(afterChar));
        const inserted = `${needsLeadingSpace ? " " : ""}${text}${needsTrailingSpace ? " " : ""}`;
        textarea.setRangeText(inserted, safeStart, safeEnd, "end");
        const selection = { start: textarea.selectionStart, end: textarea.selectionEnd };
        selectionMemory.current = selection;
        latestChange.current(textarea.value, selection);
        textarea.focus({ preventScroll: true });
        return true;
      },
    });
  }, [conversationId, documentKey, rich, workspaceRoot]);
  useLayoutEffect(notifyComposerPromptInputActivity, [visible, draftsReady]);
  useLayoutEffect(() => {
    if (!selectionRequest) return;
    selectionMemory.current = selectionRequest;
    ref.current!.setSelectionRange(selectionRequest.start, selectionRequest.end);
    ref.current!.focus({ preventScroll: true });
  }, [selectionRequest]);
  useLayoutEffect(() => {
    const selection = selectionMemory.current;
    ref.current!.setSelectionRange(selection.start, selection.end);
    if (focusedRef.current) ref.current!.focus({ preventScroll: true });
  }, [rich]);

  // Allow external triggers (e.g. message edit/recall) to focus the textarea
  useEffect(() => {
    const handleFocus = () => ref.current?.focus();
    const eventName = conversationId ? `composer:focus:${conversationId}` : "composer:focus";
    window.addEventListener(eventName, handleFocus);
    return () => window.removeEventListener(eventName, handleFocus);
  }, [conversationId]);

  const handlePaste = (e: React.ClipboardEvent | ClipboardEvent) => {
    const items = e.clipboardData!.items;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }

    // File clipboard items take priority (images, dragged files, etc.).
    if (files.length > 0 && onDropFiles) {
      e.preventDefault();
      onDropFiles(files);
      return;
    }

    const pastedText = e.clipboardData!.getData("text");
    if (pastedText && onPasteText?.(pastedText)) {
      e.preventDefault();
      return;
    }

    // Keep ordinary long-form text editable. Only divert a paste when the
    // resulting draft would exceed the composer's safe editing budget.
    if (onDropFiles) {
      const text = pastedText;
      const target = ref.current!;
      const selectionStart = target.selectionStart;
      const selectionEnd = target.selectionEnd;
      if (shouldAttachPastedText(value, text, selectionStart, selectionEnd)) {
        e.preventDefault();
        onDropFiles([buildPastedTextFile(text)]);
      }
    }
  };

  const handleDrop = (e: React.DragEvent | DragEvent) => {
    if (e.dataTransfer!.files && e.dataTransfer!.files.length > 0) {
      e.preventDefault();
      e.stopPropagation();
      const files = Array.from(e.dataTransfer!.files);
      onDropFiles?.(files);
    }
  };

  const handleKeyDown = (e: KeyboardEvent | React.KeyboardEvent, inCodeBlock = false) => {
    if (!inputActive.current || e.defaultPrevented) return;
    const isComposingEvent = Boolean(
      composingRef.current
      || ("nativeEvent" in e ? e.nativeEvent.isComposing : e.isComposing)
      || (e as unknown as { isComposing?: boolean }).isComposing
      || e.keyCode === 229,
    );
    if (isComposingEvent) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "r") {
      e.preventDefault();
      e.stopPropagation();
      onHistorySearch?.();
      return;
    }
    if (menuOpen && !menuEmpty && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey
      && ["ArrowDown", "ArrowUp", "Enter", "Escape"].includes(e.key)) {
      e.preventDefault();
      // A mounted menu consumes these in document capture. On the first
      // keystroke its lazy chunk may not yet have installed that listener.
      if (!e.repeat && (e.key === "Enter" || e.key === "Escape")) onPendingMenuKey?.(e.key);
      return;
    }
    if (menuOpen && !menuEmpty && e.key !== "Enter") return;
    if (ghostPrediction && !menuOpen && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.key === "Tab" && onAcceptGhostPrediction) {
        e.preventDefault();
        e.stopPropagation();
        onAcceptGhostPrediction();
        return;
      }
      if (e.key === "Escape" && onDismissGhostPrediction) {
        e.preventDefault();
        e.stopPropagation();
        onDismissGhostPrediction();
        return;
      }
    }
    // Escape interrupts the running turn even while the composer is focused
    // (Escape is a global interrupt). Only acts when the turn is live;
    // otherwise fall through so normal Escape handling still applies.
    if (e.key === "Escape" && onEscape) {
      if (onEscape()) {
        e.preventDefault();
        return;
      }
    }
    // ArrowUp/ArrowDown prompt-history recall. Only when the collapsed caret is
    // at the document end without modifier keys or active IME composition.
    if (
      (e.key === "ArrowUp" || e.key === "ArrowDown")
      && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey
      && onRecallHistory
    ) {
      const el = ref.current!;
      const richEl = el as Partial<RichComposerInputHandle>;
      const isAtEnd = typeof richEl.isCursorAtEnd === "function"
        ? richEl.isCursorAtEnd()
        : (el.selectionStart === el.selectionEnd && el.selectionStart === value.length);
      if (isAtEnd) {
        const recalled = onRecallHistory(e.key === "ArrowUp" ? "up" : "down");
        if (recalled !== null) {
          e.preventDefault();
          const text = typeof recalled === "string" ? recalled : recalled.value;
          const doc = typeof recalled === "string" ? undefined : recalled.document;
          const nextSelection = { start: text.length, end: text.length };
          onChange(text, nextSelection, doc ? { ...doc, selection: nextSelection } : undefined);
          return;
        }
      }
    }
    if (e.key === "Backspace" && ref.current!.selectionStart === 0 && ref.current!.selectionEnd === 0) {
      if (!rich && skillTokens.length > 0) {
        e.preventDefault();
        onRemoveLastSkill?.();
        return;
      }
      if (commandLabel) {
        e.preventDefault();
        onClearCommand?.();
        return;
      }
    }
    const modifier = e.ctrlKey || e.metaKey;
    if (e.key === "Enter" && modifier && e.repeat && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const native = "nativeEvent" in e ? e.nativeEvent : e;
    const submitOverride = composerSubmitShortcutOverride(native, shortcutKeymap, submitBindings);
    if (submitOverride !== undefined) {
      if (!submitOverride) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) onSubmit();
      return;
    }
    // 586229: the ordinary send preset wins on CmdOrCtrl+Enter when required.
    // Keep this on the focused input so no delayed global handler can submit
    // a different draft after switching conversations or opening a dialog.
    if (onSubmitInBackground && !isResponseInProgress && !e.repeat && !inCodeBlock) {
      const state = useAppStore.getState();
      const binding = state.shortcutBindings.composerSubmitInBackground.find(key => matchesShortcut(native, key));
      if (binding) {
        const input = frameRef.current?.querySelector("[data-composer-input]");
        if (!input || document.activeElement !== input || isTopLevelModalOpen(state) || recordingShortcut()) return;
        const preset = matchesShortcut(native, "Mod+Enter") && (sendShortcut === "mod-enter"
          || sendShortcut === "cmdIfMultiline" && value.includes("\n"));
        if (!preset && shortcutBindingAllowedInContext(native, binding, "composerSubmitInBackground") && onSubmitInBackground()) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
    }
    const alternateFollowUp = sendShortcut === "enter" ? !e.shiftKey : e.shiftKey;
    if (e.key === "Enter" && modifier && !e.altKey && alternateFollowUp && isResponseInProgress && onAlternateSubmit) {
      e.preventDefault();
      e.stopPropagation();
      onAlternateSubmit();
      return;
    }
    const submitWithEnter = e.key === "Enter" && !e.shiftKey && !e.altKey
      && (modifier || sendShortcut === "enter" || (sendShortcut === "cmdIfMultiline" && !value.includes("\n")));
    if (submitWithEnter) {
      // Ignore Enter while an IME composition is active (CJK input commits
      // with Enter); otherwise the half-composed text is sent. Mirrors the
      // Keep IME composition from being mistaken for a submit shortcut.
      e.preventDefault();
      onSubmit();
    }
  };

  const hasContextPrefix = Boolean(commandLabel || !rich && skillTokens.length > 0);
  const textarea = (
    <textarea
      disabled={!draftsReady}
      ref={node => { ref.current = node; if (inputHandleRef) inputHandleRef.current = node; }}
      data-composer-input
      data-enter-behavior={sendShortcut === "mod-enter" ? "cmdAlways" : sendShortcut}
      aria-label={ariaLabel ?? tr("消息输入")}
      value={value}
      onChange={(e) => { const selection = { start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd, composing: composingRef.current }; selectionMemory.current = selection; onChange(e.currentTarget.value, selection); }}
      onSelect={(e) => rememberSelection(e.currentTarget.value, { start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd, composing: composingRef.current })}
      onFocus={() => { focusedRef.current = true; }}
      onBlur={() => { focusedRef.current = false; }}
      onCompositionStart={(e) => { composingRef.current = true; onSelectionChange?.(e.currentTarget.value, { start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd, composing: true }); }}
      onCompositionEnd={(e) => { composingRef.current = false; onSelectionChange?.(e.currentTarget.value, { start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd, composing: false }); }}
      onPaste={handlePaste}
      onDrop={handleDrop}
      onKeyDown={handleKeyDown}
      placeholder={placeholder ?? tr("随心输入")}
      autoFocus={focusedRef.current}
      className="composer-textarea bg-transparent border-0 outline-0 resize-none overflow-y-auto tracking-normal transition-colors duration-[140ms]"
      style={{
        width: "auto",
        minWidth: 0,
        flex: "1 1 140px",
        color: "var(--text-primary)",
        // Share the interface and transcript's mixed-language font stack.
        fontFamily: "var(--font-prose)",
        fontSize: "var(--text-md)",
        lineHeight: "var(--leading-relaxed)",
        letterSpacing: 0,
        padding: 0,
      }}
    />
  );

  return (
    <div ref={frameRef} className="composer-textarea-frame" data-command-mode={commandMode ? "true" : "false"} data-minimal={minimal}>
      {hasContextPrefix && <div className="composer-context-prefix-row">
        {commandLabel && (
          <button
            type="button"
            title={tr("清除命令")}
            aria-label={tr("清除命令")}
            onClick={onClearCommand}
            className="composer-prefix-token"
            style={commandPrefixStyle}
          >
            <span style={prefixGlyphStyle}>/</span>
            <span style={prefixNameStyle}>{commandLabel}</span>
            <X size={14} className="shrink-0 opacity-[0.62]" />
          </button>
        )}
        {!rich && skillTokens.map((skill) => (
          <span
            key={skill.name}
            className="composer-skill-token"
          >
            <BrandIcon value={skill.displayName || skill.name} iconUrl={skill.icon} inferBrand={false} fallback="skill" size={16} />
            <span className="composer-skill-name" title={skill.description || skill.displayName || skill.name}>{skill.displayName || skill.name}</span>
            <button type="button" className="composer-skill-remove"
              title={tr("移除技能 {name}", { name: skill.displayName || skill.name })}
              aria-label={tr("移除技能 {name}", { name: skill.displayName || skill.name })}
              onClick={() => { onRemoveSkill?.(skill.name); ref.current?.focus(); }}>
              <X size={13} aria-hidden="true" />
            </button>
          </span>
        ))}
      </div>}
      {rich ? <RichComposerEditor key={documentKey} ref={node => { ref.current = node; if (inputHandleRef) inputHandleRef.current = node; }} value={value} document={richDocument} disabled={!draftsReady} plainTextMode={plainTextMode}
        references={references} referenceInsertion={referenceInsertion} workspaceRoot={workspaceRoot} conversationId={conversationId}
        placeholder={placeholder ?? tr("随心输入")} ariaLabel={ariaLabel ?? tr("消息输入")}
        enterBehavior={sendShortcut === "mod-enter" ? "cmdAlways" : sendShortcut}
        initialSelection={selectionRequest ?? richDocument?.selection ?? selectionMemory.current} initialFocus={focusedRef.current}
        onFocusChange={focused => { focusedRef.current = focused; }}
        onChange={(next, selection, document) => { selectionMemory.current = selection; onChange(next, selection, document); }}
        onSelectionChange={rememberSelection}
        onContextSuggestionChange={onContextSuggestionChange}
        onKeyDown={handleKeyDown} onPaste={handlePaste} onDrop={handleDrop}
        onCompositionChange={composing => {
          composingRef.current = composing;
          onSelectionChange?.(value, { start: ref.current!.selectionStart, end: ref.current!.selectionEnd, composing });
        }} /> : textarea}
      {ghostPrediction && !menuOpen && (
        <div
          data-testid="composer-ghost-prediction"
          role="status"
          aria-live="polite"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: "2px 4px 0",
            fontSize: "var(--text-xs)",
            color: "var(--text-muted)",
            opacity: 0.78,
            userSelect: "none",
          }}
        >
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontStyle: "italic" }}>
            {ghostPrediction}
          </span>
          <span style={{ flexShrink: 0, fontSize: 10 }}>
            {formatMessage({ id: "composer.prediction.pressTabToAccept", defaultMessage: locale === "en-US" ? "Press Tab to accept" : "Tab 采纳 · Esc 忽略" })}
          </span>
        </div>
      )}
    </div>
  );
};

const prefixBaseStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  maxWidth: 240,
  minHeight: 22,
  padding: "0 7px",
  borderRadius: "var(--radius-sm, 5px)",
  cursor: "pointer",
  fontSize: "var(--text-xs)",
  fontWeight: "var(--fw-semibold)",
};

const commandPrefixStyle: React.CSSProperties = {
  ...prefixBaseStyle,
  border: "1px solid color-mix(in oklch, var(--accent-primary) 28%, var(--border-subtle))",
  background: "color-mix(in oklch, var(--accent-primary) 7%, var(--surface-page))",
  color: "var(--accent-primary)",
};

const prefixGlyphStyle: React.CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontWeight: "var(--fw-bold)",
};

const prefixNameStyle: React.CSSProperties = {
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};
