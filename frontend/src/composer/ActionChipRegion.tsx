import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { MessageSquareText, MoreHorizontal, X } from "../lib/icons";
import { useAppStore } from "../stores";
import type { BrowserAnnotationContextRef } from "../stores/types";
import { openContextReference } from "../chat/context-reference-actions";
import { browserSnapshot } from "../chat/browser-comment-preview";
import { BrowserSelectionDetails } from "../chat/components/BrowserCommentAttachments";
import { dismissBrowserComment } from "../chat/browser-comment-link";

export const ContextChipRegion = () => {
  const { locale, t: tr, formatMessage } = useI18n();
  const actionChip = useAppStore((s) => s.actionChip);
  const mentionResults = useAppStore((s) => s.mentionResults);
  const selectedMentions = useAppStore((s) => s.selectedMentions);
  const separateMentions = selectedMentions.filter(
    (item): item is BrowserAnnotationContextRef => item.kind === "browser_annotation",
  );
  const setMentionResults = useAppStore((s) => s.setMentionResults);
  const addSelectedMention = useAppStore((s) => s.addSelectedMention);
  const removeSelectedMention = useAppStore((s) => s.removeSelectedMention);
  const openEditorFile = useAppStore((s) => s.openEditorFile);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const overflowRef = useRef<HTMLDivElement>(null);
  const overflowTriggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (separateMentions.length <= 1 && popoverOpen) {
      setPopoverOpen(false);
    }
  }, [separateMentions.length, popoverOpen]);

  useEffect(() => {
    if (!popoverOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!overflowRef.current?.contains(event.target as Node)) {
        setPopoverOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setPopoverOpen(false);
        overflowTriggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [popoverOpen]);

  const visibleActionChip = actionChip && !actionChip.label.toLowerCase().startsWith("skill selected")
    ? actionChip
    : null;
  if (!visibleActionChip && mentionResults.length === 0 && separateMentions.length === 0) return null;

  const getAnnotationLabel = (item: BrowserAnnotationContextRef, index: number) => (
    item.note?.trim()
    || item.name?.trim()
    || item.selector?.trim()
    || formatMessage({ id: "composer.annotationPreview.ordinal" }, { number: index + 1 })
  );

  const removeAnnotation = (item: BrowserAnnotationContextRef) => {
    dismissBrowserComment(item);
    removeSelectedMention(item.path);
  };

  const removeAllAnnotations = () => {
    setPopoverOpen(false);
    for (const item of separateMentions) {
      removeAnnotation(item);
    }
  };

  const annotationsListLabel = formatMessage({ id: "composer.draftAnnotations.list" });
  const viewAllLabel = formatMessage({
    id: "composer.draftAnnotations.viewAllAnnotations",
    defaultMessage: locale === "zh-CN" ? "查看所有批注" : "View all annotations",
  });
  const overflowCountTitle = formatMessage(
    { id: "composer.draftAnnotations.overflowActions" },
    { count: Math.max(0, separateMentions.length - 1) },
  );

  return (
    <div className="composer-context-chip-row">
      {visibleActionChip && (
        <span style={tokenStyle}>
          <span style={tokenNameStyle}>{visibleActionChip.label.startsWith("/") ? visibleActionChip.label : `/${visibleActionChip.label}`}</span>
          {visibleActionChip.description && <span style={tokenDetailStyle}>{visibleActionChip.description}</span>}
        </span>
      )}
      {separateMentions.length > 0 && (
        <div
          className="composer-draft-annotations"
          data-composer-attachments=""
          data-visible-attachments=""
        >
          {separateMentions.map((item, index) => {
            const label = getAnnotationLabel(item, index);
            const thumbnail = browserSnapshot(item)?.dataUrl;
            return (
              <div key={item.path} className="composer-annotation-item">
                <button
                  type="button"
                  className="composer-annotation-pill"
                  data-annotation-attachment="true"
                  data-composer-attachment-pill="true"
                  title={`${item.url}\n${item.note}`}
                  onClick={() => openContextReference(item)}
                >
                  {thumbnail ? <img alt="" src={thumbnail} /> : <MessageSquareText size={14} aria-hidden="true" className="composer-annotation-icon" />}
                  <span className="composer-annotation-label">{label}</span>
                </button>
                <button
                  type="button"
                  className="composer-annotation-remove"
                  aria-label={tr("从上下文中移除 {name}", { name: item.name })}
                  onClick={() => removeAnnotation(item)}
                >
                  <X size={10} strokeWidth={2.2} aria-hidden="true" />
                </button>
              </div>
            );
          })}
          {separateMentions.length > 1 && (
            <div className="composer-annotation-overflow" ref={overflowRef}>
              <button
                ref={overflowTriggerRef}
                type="button"
                className="composer-annotation-overflow-trigger"
                aria-label={viewAllLabel}
                title={overflowCountTitle}
                aria-expanded={popoverOpen}
                aria-haspopup="dialog"
                onClick={() => setPopoverOpen((open) => !open)}
              >
                <MoreHorizontal size={14} aria-hidden="true" />
              </button>
              {popoverOpen && (
                <div
                  role="dialog"
                  className="composer-annotation-popover"
                  aria-label={annotationsListLabel}
                >
                  <div className="composer-annotation-popover-list">
                    {separateMentions.map((item, index) => {
                      const label = getAnnotationLabel(item, index);
                      return (
                        <div key={item.path} className="composer-annotation-popover-row">
                          <button
                            type="button"
                            className="composer-annotation-popover-open"
                            title={`${item.url}\n${item.note}`}
                            onClick={() => {
                              setPopoverOpen(false);
                              openContextReference(item);
                            }}
                          >
                            {item.browserSelections?.length
                              ? <BrowserSelectionDetails item={item} src={browserSnapshot(item)?.dataUrl} />
                              : <MessageSquareText size={14} aria-hidden="true" className="composer-annotation-icon" />}
                            <span className="composer-annotation-label">{label}</span>
                          </button>
                          <button
                            type="button"
                            className="composer-annotation-popover-remove"
                            aria-label={formatMessage(
                              {
                                id: "composer.draftAnnotations.remove",
                                defaultMessage: locale === "zh-CN" ? "移除批注 {number}" : "Remove annotation {number}",
                              },
                              { number: index + 1 },
                            )}
                            onClick={() => removeAnnotation(item)}
                          >
                            <X size={12} aria-hidden="true" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                  <div className="composer-annotation-popover-footer">
                    <button
                      type="button"
                      className="composer-annotation-remove-all"
                      onClick={removeAllAnnotations}
                    >
                      {formatMessage({ id: "composer.draftAnnotations.removeAll" })}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {mentionResults.length > 0 && (
        <>
          {mentionResults.slice(0, 6).map((item) => (
            <button
              key={item.path}
              type="button"
              title={item.path}
              onClick={() => {
                addSelectedMention(item);
                setMentionResults([]);
                if (item.kind === "file") openEditorFile(item.path, item.name, { exact: true });
              }}
              style={searchTokenStyle}
            >
              <span style={mentionNameStyle}>@{item.name}</span>
            </button>
          ))}
          <button type="button" onClick={() => setMentionResults([])} aria-label={tr("清空上下文引用")} style={dismissStyle}>
            <X size={14} />
          </button>
        </>
      )}
    </div>
  );
};

const tokenStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  maxWidth: "100%",
  minHeight: 24,
  padding: "0 7px",
  background: "var(--surface-soft)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm, 6px)",
  fontSize: "var(--text-xs)",
  color: "var(--text-secondary)",
};

const tokenButtonStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  minWidth: 0,
  maxWidth: 220,
  height: 24,
  padding: "0 7px",
  background: "var(--surface-soft)",
  color: "var(--text-secondary)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm, 6px)",
  cursor: "pointer",
  fontSize: "var(--text-xs)",
};

const searchTokenStyle: React.CSSProperties = {
  ...tokenButtonStyle,
  background: "var(--surface-soft)",
  borderColor: "var(--border-subtle)",
};

const tokenNameStyle: React.CSSProperties = {
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  fontFamily: "var(--font-mono)",
  fontWeight: "var(--fw-semibold)",
};

const mentionNameStyle: React.CSSProperties = {
  ...tokenNameStyle,
  fontFamily: "var(--font-ui)",
  fontWeight: "var(--fw-semibold)",
};

const tokenDetailStyle: React.CSSProperties = {
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  color: "var(--text-secondary)",
};

const dismissStyle: React.CSSProperties = {
  background: "transparent",
  color: "var(--text-muted)",
  border: 0,
  cursor: "pointer",
  padding: "0 4px",
  display: "inline-flex",
};
