import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { Check, Copy, Download, Eye, FileText, Pencil, X } from "../lib/icons";
import { copyText } from "../lib/clipboard";
import {
  downloadPlanMarkdown,
  updatePlanSidePanelContent,
  usePlanSidePanels,
} from "../lib/plan-side-panel";
import { MarkdownRenderer } from "../chat/messages/MarkdownRenderer";
import { isImeComposingEvent } from "../hooks/useFocusTrap";

export function ProposedPlanSidePanel({
  planKey,
  onClose,
}: {
  planKey: string;
  onClose: () => void;
}) {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const entries = usePlanSidePanels();
  const entry = entries.find((item) => item.key === planKey);
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setEditing(false);
  }, [planKey]);

  useEffect(() => {
    if (editing) {
      editorRef.current?.focus();
    }
  }, [editing]);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  const handleToggleEditing = useCallback(() => {
    setEditing((prev) => !prev);
  }, []);

  const handleCopy = useCallback(() => {
    if (!entry) return;
    void copyText(entry.content, tr("方案")).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600);
    });
  }, [entry, tr]);

  const handleDownload = useCallback(() => {
    if (!entry) return;
    downloadPlanMarkdown(entry.content, "PLAN.md");
  }, [entry]);

  if (!entry) return null;

  const toggleEditLabel = editing
    ? (isEn ? "Preview plan" : "预览方案")
    : (isEn ? "Edit plan" : "编辑方案");

  return (
    <div
      className="proposed-plan-side-panel"
      data-plan-key={entry.planKey}
      data-conversation-id={entry.conversationId}
      data-editing={editing ? "true" : "false"}
    >
      <div className="proposed-plan-side-panel-header">
        <span className="proposed-plan-side-panel-title">
          <FileText size={14} aria-hidden="true" />
          <span>{entry.title || tr("方案")}</span>
        </span>
        <div className="proposed-plan-side-panel-actions">
          <button
            type="button"
            className={`proposed-plan-action-btn${editing ? " is-active" : ""}`}
            aria-label={toggleEditLabel}
            aria-pressed={editing}
            title={toggleEditLabel}
            onClick={handleToggleEditing}
          >
            {editing ? <Eye size={14} aria-hidden="true" /> : <Pencil size={14} aria-hidden="true" />}
          </button>
          <button
            type="button"
            className="proposed-plan-action-btn"
            aria-label={tr("下载方案")}
            title={tr("下载方案")}
            onClick={handleDownload}
          >
            <Download size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="proposed-plan-action-btn"
            aria-label={copied ? tr("已复制") : tr("复制方案")}
            title={copied ? tr("已复制") : tr("复制方案")}
            onClick={handleCopy}
          >
            {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
          </button>
          <button
            type="button"
            className="proposed-plan-action-btn"
            aria-label={tr("关闭方案侧栏")}
            title={tr("关闭方案侧栏")}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className={`proposed-plan-side-panel-body${editing ? " is-editing" : " md-prose"}`}>
        {editing ? (
          <textarea
            ref={editorRef}
            className="proposed-plan-side-panel-editor"
            value={entry.content}
            onChange={(event) => updatePlanSidePanelContent(entry.key, event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !event.defaultPrevented && !isImeComposingEvent(event)) {
                event.preventDefault();
                event.stopPropagation();
                setEditing(false);
              }
            }}
            aria-label={isEn ? "Edit plan markdown" : "编辑方案内容"}
            spellCheck={false}
          />
        ) : (
          <MarkdownRenderer
            content={entry.content}
            conversationId={entry.conversationId || undefined}
            turnId={entry.planKey || undefined}
            workspaceRoot={entry.cwd}
            isStreaming={false}
            allowWideBlocks
          />
        )}
      </div>
    </div>
  );
}
