import { useEffect, useMemo, useRef, useState } from "react";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { AlertTriangle, Check, MessageSquare, Pin, Search, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { currentSettingsHost } from "../protocol/settings-host";
import {
  addThreadReference,
  clearThreadReferences,
  removeThreadReference,
  useThreadReferences,
  validateThreadReferencesAvailability,
} from "../lib/thread-references";
import "./ThreadReferencePicker.css";

export function ThreadReferenceStrip({
  ownerKey,
  isEphemeral = false,
}: {
  ownerKey: string;
  isEphemeral?: boolean;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const refs = useThreadReferences(ownerKey);
  const runtimeCapabilities = useAppStore((s) => s.runtimeCapabilities);

  if (!refs.length) return null;

  const availability = validateThreadReferencesAvailability(refs, runtimeCapabilities, {
    isEphemeral,
    isEn,
  });

  return (
    <div className="mc-thread-ref-strip" data-testid="thread-reference-strip">
      <div className="mc-thread-ref-chips">
        {refs.map((ref) => (
          <span
            key={`${ref.hostId}:${ref.threadId}`}
            className="mc-thread-ref-chip"
            data-testid={`thread-ref-chip-${ref.threadId}`}
          >
            <button
              type="button"
              className="mc-thread-ref-chip-link"
              title={ref.title}
              onClick={() => useAppStore.getState().requestConversationSwitch(ref.threadId)}
            >
              <MessageSquare size={12} aria-hidden="true" />
              <span className="mc-thread-ref-chip-title">{ref.title}</span>
            </button>
            <button
              type="button"
              className="mc-thread-ref-chip-remove"
              aria-label={isEn ? `Remove reference ${ref.title}` : `移除对话引用 ${ref.title}`}
              onClick={() => removeThreadReference(ownerKey, ref.threadId, ref.hostId)}
            >
              <X size={11} aria-hidden="true" />
            </button>
          </span>
        ))}
      </div>
      {!availability.allowed && (
        <div
          className="mc-thread-ref-blocker"
          role="alert"
          data-testid="thread-reference-unavailable-blocker"
          data-error-code={availability.code}
        >
          <span className="mc-thread-ref-blocker-msg">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{availability.reason}</span>
          </span>
          <button
            type="button"
            className="mc-thread-ref-blocker-clear"
            onClick={() => clearThreadReferences(ownerKey)}
          >
            {isEn ? "Remove all" : "移除全部引用"}
          </button>
        </div>
      )}
    </div>
  );
}

export function ThreadReferencePicker({
  open,
  ownerKey,
  currentConversationId,
  onClose,
}: {
  open: boolean;
  ownerKey: string;
  currentConversationId: string | null;
  onClose: () => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const conversations = useAppStore((s) => s.conversations);
  const refs = useThreadReferences(ownerKey);
  const [query, setQuery] = useState("");
  const pickerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (active && active !== document.body && !pickerRef.current?.contains(active)) {
      previousFocusRef.current = active;
    }
    setQuery("");
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [open]);

  const closeAndRestoreFocus = () => {
    const active = document.activeElement;
    const hadFocus = Boolean(active && pickerRef.current?.contains(active));
    const restoreTarget = previousFocusRef.current;
    onClose();
    if (hadFocus && restoreTarget?.isConnected) {
      queueMicrotask(() => restoreTarget.focus({ preventScroll: true }));
    }
  };

  const { pinnedChats, otherChats } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const candidates = conversations.filter((conv) => {
      if (conv.archived) return false;
      if (currentConversationId && conv.id === currentConversationId) return false;
      if (!q) return true;
      const title = (conv.title || "").toLowerCase();
      const ws = (conv.workspaceRoot || "").toLowerCase();
      return title.includes(q) || ws.includes(q) || conv.id.toLowerCase().includes(q);
    });
    return {
      pinnedChats: candidates.filter((c) => Boolean(c.pinned)),
      otherChats: candidates.filter((c) => !c.pinned),
    };
  }, [conversations, currentConversationId, query]);

  if (!open) return null;

  const hostId = currentSettingsHost().id || "local";
  const isSelected = (threadId: string) => refs.some((r) => r.threadId === threadId);

  const toggleItem = (conv: typeof conversations[number]) => {
    if (isSelected(conv.id)) {
      removeThreadReference(ownerKey, conv.id);
    } else {
      addThreadReference(
        ownerKey,
        {
          threadId: conv.id,
          hostId,
          title: conv.title || conv.id,
          workspaceRoot: conv.workspaceRoot || undefined,
          pinned: Boolean(conv.pinned),
          source: "picker",
        },
        currentConversationId,
      );
    }
  };

  const renderGroup = (title: string, testId: string, list: typeof conversations) => {
    if (!list.length) return null;
    return (
      <div data-testid={testId}>
        <div className="mc-thread-picker-section-title">{title}</div>
        {list.map((conv) => {
          const selected = isSelected(conv.id);
          return (
            <button
              key={conv.id}
              type="button"
              className="mc-thread-picker-item"
              data-selected={selected ? "true" : undefined}
              onClick={() => toggleItem(conv)}
            >
              <span className="mc-thread-ref-chip-title" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                {conv.pinned ? <Pin size={12} aria-hidden="true" /> : <MessageSquare size={12} aria-hidden="true" />}
                <span>{conv.title || (isEn ? "Untitled chat" : "未命名对话")}</span>
              </span>
              <span className="mc-thread-picker-item-meta">
                {selected ? <Check size={13} aria-hidden="true" /> : conv.id.slice(0, 8)}
              </span>
            </button>
          );
        })}
      </div>
    );
  };

  return (
    <div
      ref={pickerRef}
      tabIndex={-1}
      className="mc-thread-picker"
      role="dialog"
      aria-label={isEn ? "Reference another chat" : "引用其他对话"}
      data-testid="thread-reference-picker"
      onKeyDown={(event) => {
        if (isImeComposingEvent(event)) {
          if (event.key === "Escape") event.stopPropagation();
          return;
        }
        if (event.key === "Escape" && !event.defaultPrevented) {
          event.preventDefault();
          event.stopPropagation();
          closeAndRestoreFocus();
        }
      }}
    >
      <div className="mc-thread-picker-head">
        <Search size={13} aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          className="mc-thread-picker-search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={isEn ? "Search chats to reference…" : "搜索要引用的对话…"}
          aria-label={isEn ? "Search chats" : "搜索对话"}
        />
        <button
          type="button"
          className="mc-thread-ref-chip-remove"
          aria-label={isEn ? "Close chat picker" : "关闭对话选择器"}
          onClick={closeAndRestoreFocus}
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
      <div className="mc-thread-picker-list">
        {renderGroup(
          isEn ? "Pinned chats" : "置顶对话",
          "thread-picker-pinned-chats",
          pinnedChats,
        )}
        {renderGroup(
          isEn ? "Other chats" : "其他对话",
          "thread-picker-other-chats",
          otherChats,
        )}
        {pinnedChats.length === 0 && otherChats.length === 0 && (
          <div className="mc-thread-picker-empty">
            {isEn ? "No other chats available to reference." : "暂无其他可引用的对话。"}
          </div>
        )}
      </div>
    </div>
  );
}
