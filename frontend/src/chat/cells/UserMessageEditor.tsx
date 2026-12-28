import { useRef, useState } from "react";
import { RichComposerEditor, type ComposerContextSuggestion, type RichComposerInputHandle } from "../../composer/RichComposerEditor";
import { MenuOverlay } from "../../composer/MenuOverlay";
import { composerSkillReference, type ComposerReferenceInsertion, type InlineComposerReference } from "../../composer/composer-references";
import { composerTokenAtSelection, type ComposerSelection } from "../../composer/input-selection";
import type { RichComposerDocument } from "../../composer/rich-composer-document";
import { cancelIsolatedUpload, uploadIsolatedFiles } from "../../composer/uploads";
import { useI18n } from "../../i18n";
import { Copy, X } from "../../lib/icons";
import { copyText } from "../../lib/clipboard";
import { workspaceFilePathsEqual } from "../../lib/workspace-path";
import { pushToast } from "../../overlays/ToastContainer";
import { useAppStore } from "../../stores";
import type { ComposerAttachment } from "../../stores/types";
import { userAttachmentFileIcon } from "../components/user-attachment-icons";
import { useUserMessageEditPending } from "../edit-user-message";
import type { LocalUserMessageFormat } from "../local-user-message-formats";
import "./user-message-editor.css";

export type UserMessageEditDraft = {
  message: string;
  format: LocalUserMessageFormat;
  selection?: ComposerSelection;
  document?: RichComposerDocument;
  attachments?: ComposerAttachment[];
};

const revokeBlobUrl = (dataUrl: string | undefined | null): void => {
  if (
    typeof dataUrl === "string"
    && dataUrl.startsWith("blob:")
    && typeof URL !== "undefined"
    && typeof URL.revokeObjectURL === "function"
  ) {
    URL.revokeObjectURL(dataUrl);
  }
};

export function UserMessageEditor({ draft, conversationId, messageId, workspaceRoot, allowEmptyMessage, onDraftChange, onCancel, onSubmit }: {
  draft: UserMessageEditDraft;
  conversationId: string;
  messageId: string;
  workspaceRoot?: string;
  allowEmptyMessage: boolean;
  onDraftChange(draft: UserMessageEditDraft): void;
  onCancel(): void;
  onSubmit(draft: UserMessageEditDraft): Promise<boolean | void>;
}) {
  const { t, locale } = useI18n();
  const pick = (zh: string, en: string) => (locale === "en-US" ? en : zh);
  const draftsReady = useAppStore(state => state.composerDraftsReady);
  const sendShortcut = useAppStore(state => state.sendShortcut);
  const workingDirectory = useAppStore(state => workspaceRoot ?? state.workingDirectory);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [copiedEdited, setCopiedEdited] = useState(false);
  const [menuKind, setMenuKind] = useState<"mention" | "skill" | null>(null);
  const [menuFilter, setMenuFilter] = useState("");
  const [referenceInsertion, setReferenceInsertion] = useState<ComposerReferenceInsertion | undefined>(undefined);
  const draftRef = useRef<UserMessageEditDraft>(draft);
  draftRef.current = draft;
  const selectionRef = useRef<ComposerSelection>(draft.selection ?? { start: draft.message.length, end: draft.message.length });
  const contextSuggestionRef = useRef<ComposerContextSuggestion | null>(null);
  const inputRef = useRef<RichComposerInputHandle | null>(null);
  const pendingRemounted = useUserMessageEditPending(conversationId, messageId);
  const isSubmitting = submitting || pendingRemounted;
  const composing = useRef(false);
  const draftAttachments = draft.attachments ?? [];

  const updateDraft = (updater: (current: UserMessageEditDraft) => UserMessageEditDraft) => {
    const next = updater(draftRef.current);
    draftRef.current = next;
    onDraftChange(next);
  };

  const closeMenu = (dismissedToken?: string) => {
    if (contextSuggestionRef.current || dismissedToken) inputRef.current?.closeContextSuggestions?.(dismissedToken);
    setMenuKind(null);
    setMenuFilter("");
    contextSuggestionRef.current = null;
  };

  const syncCompletionMenu = (message: string, selection: ComposerSelection) => {
    selectionRef.current = selection;
    if (selection.composing || selection.start !== selection.end) {
      closeMenu();
      return;
    }
    const token = composerTokenAtSelection(message, selection, contextSuggestionRef.current);
    if (token?.kind === "skill") {
      setMenuKind("skill");
      setMenuFilter(token.value);
      return;
    }
    if (token?.kind === "mention" && token.start !== inputRef.current?.dismissedMentionStart) {
      setMenuKind("mention");
      setMenuFilter(token.value);
      return;
    }
    closeMenu();
  };

  const handleContextSuggestionChange = (state: ComposerContextSuggestion | null) => {
    contextSuggestionRef.current = state;
    if (state && state.activation !== "synthetic") {
      setMenuKind("mention");
      setMenuFilter(`@${state.query}`);
    } else if (!state) {
      setMenuKind((current) => (current === "mention" ? null : current));
      setMenuFilter((current) => (current.startsWith("@") ? "" : current));
    }
  };

  const handleMenuSelect = (value: string, reference?: InlineComposerReference) => {
    if (!value) {
      closeMenu(menuFilter);
      return;
    }
    const token = composerTokenAtSelection(draftRef.current.message, selectionRef.current);
    const suggestion = contextSuggestionRef.current;
    const range = suggestion
      ? { start: suggestion.replacementRange.from, end: suggestion.replacementRange.to }
      : token
        ? { start: token.start, end: token.end }
        : selectionRef.current;

    const insertInlineReference = (inlineRef: InlineComposerReference) => {
      setReferenceInsertion({ reference: inlineRef, selection: range });
      closeMenu();
    };

    if (menuKind === "skill") {
      const encodedPath = value.match(/^skill-path:(.+)$/)?.[1];
      const encodedName = value.match(/^skill-name:(.+)$/)?.[1];
      const skillPath = encodedPath ? decodeURIComponent(encodedPath) : "";
      const skillName = encodedName ? decodeURIComponent(encodedName) : value.replace(/^\$/, "");
      const skill = useAppStore.getState().availableSkills.find((item) => (
        skillPath
          ? workspaceFilePathsEqual(item.path, skillPath, workingDirectory)
          : item.name === skillName
      ));
      if (skill) {
        insertInlineReference(composerSkillReference(skill));
        return;
      }
      if (skillName) {
        insertInlineReference({ kind: "skill", name: skillName, path: skillPath || undefined });
        return;
      }
      closeMenu();
      return;
    }

    if (reference) {
      insertInlineReference(reference);
      return;
    }
    const encodedPlugin = value.match(/^plugin:(.+)$/)?.[1];
    if (encodedPlugin) {
      const configName = decodeURIComponent(encodedPlugin);
      insertInlineReference({ kind: "plugin", name: configName, configName, path: `plugin://${configName}` });
      return;
    }
    const fileMatch = value.match(/^(file|folder):(.+)$/);
    if (fileMatch) {
      const [, refKind, targetPath] = fileMatch;
      const name = targetPath.split(/[\\/]/).filter(Boolean).pop() || targetPath;
      insertInlineReference({ kind: refKind === "folder" ? "folder" : "file", name, path: targetPath, workspaceRoot: workingDirectory });
      return;
    }
    const cleaned = value.replace(/^@/, "").trim();
    if (cleaned) {
      const name = cleaned.split(/[\\/]/).filter(Boolean).pop() || cleaned;
      insertInlineReference({ kind: "file", name, path: cleaned, workspaceRoot: workingDirectory });
      return;
    }
    closeMenu();
  };

  const attachInlineFiles = (files: File[]) => {
    if (files.length === 0) return;
    uploadIsolatedFiles(files, {
      conversationId,
      workspaceRoot: workingDirectory,
      onAdd: (added) => {
        updateDraft((current) => ({
          ...current,
          attachments: [...(current.attachments ?? []), ...added],
        }));
      },
      onPatch: (id, patch) => {
        updateDraft((current) => {
          const existing = current.attachments ?? [];
          const index = existing.findIndex((item) => item.id === id);
          if (index < 0) return current;
          const next = existing.slice();
          next[index] = { ...next[index], ...patch };
          return { ...current, attachments: next };
        });
      },
    });
  };

  const removeDraftAttachment = (id: string) => {
    cancelIsolatedUpload(id);
    updateDraft((current) => {
      const existing = current.attachments ?? [];
      const removed = existing.find((item) => item.id === id);
      revokeBlobUrl(removed?.dataUrl);
      const next = existing.filter((item) => item.id !== id);
      return { ...current, attachments: next.length > 0 ? next : undefined };
    });
  };

  const cancelEdit = () => {
    for (const attachment of draftRef.current.attachments ?? []) {
      cancelIsolatedUpload(attachment.id);
      revokeBlobUrl(attachment.dataUrl);
    }
    onCancel();
  };

  const handlePaste = (event: ClipboardEvent) => {
    const directFiles = Array.from(event.clipboardData?.files ?? []);
    const files = directFiles.length > 0
      ? directFiles
      : Array.from(event.clipboardData?.items ?? [])
          .filter((item) => item.kind === "file")
          .map((item) => item.getAsFile())
          .filter((file): file is File => file !== null);
    if (files.length > 0) {
      event.preventDefault();
      attachInlineFiles(files);
    }
  };

  const handleDrop = (event: DragEvent) => {
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length > 0) {
      event.preventDefault();
      attachInlineFiles(files);
    }
  };

  const canSubmitWithDraft = Boolean(draft.message.trim() || allowEmptyMessage || draftAttachments.length > 0);

  const submit = async () => {
    const latest = draftRef.current;
    const latestAttachments = latest.attachments ?? [];
    if (isSubmitting || !draftsReady || (!latest.message.trim() && !allowEmptyMessage && latestAttachments.length === 0)) return;
    const blockingAttachment = latestAttachments.find((item) => item.status !== "ready" || !item.attachment);
    if (blockingAttachment) {
      const message = blockingAttachment.status === "uploading"
        ? pick(`“${blockingAttachment.name}”仍在上传，请等待完成后发送。`, `"${blockingAttachment.name}" is still uploading. Wait until it finishes before sending.`)
        : blockingAttachment.error
          ? `“${blockingAttachment.name}”${blockingAttachment.error}`
          : pick(`“${blockingAttachment.name}”上传失败，请移除后重试。`, `"${blockingAttachment.name}" failed to upload. Remove it and try again.`);
      pushToast(message, "warning", 3500);
      return;
    }
    closeMenu();
    setSubmitError("");
    setSubmitting(true);
    try {
      const outcome = await onSubmit(latest);
      if (outcome === false) {
        setSubmitError(t("userMessage.editFailed"));
      }
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : t("userMessage.editFailed");
      setSubmitError(message);
      pushToast(message, "error");
    } finally {
      setSubmitting(false);
    }
  };
  const copyEditedMessage = async () => {
    const text = draftRef.current.message;
    if (!text.trim()) return;
    const ok = await copyText(text, t("userMessage.copyEditedLabel"));
    if (ok) {
      setCopiedEdited(true);
      window.setTimeout(() => setCopiedEdited(false), 1800);
    }
  };
  const keyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || composing.current || event.keyCode === 229) return;
    if (menuKind !== null) {
      if (event.key === "Escape") {
        event.preventDefault();
        closeMenu();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === "Tab") {
        return;
      }
    }
    if (event.key === "Escape") {
      event.preventDefault();
      if (!event.repeat) cancelEdit();
      return;
    }
    const modifier = event.metaKey || event.ctrlKey;
    if (event.key === "Enter" && !event.shiftKey && !event.altKey
      && (modifier || sendShortcut === "enter" || (sendShortcut === "cmdIfMultiline" && !draft.message.includes("\n")))) {
      event.preventDefault();
      if (!event.repeat) void submit();
    }
  };
  return <div className="user-cell-editor-shell" data-completion-menu-owner={`inline-edit:${conversationId}:${messageId}`}>
    <form className="user-cell-editor" data-user-message-edit onSubmit={event => { event.preventDefault(); void submit(); }}>
      {draftAttachments.length > 0 && (
        <div className="user-cell-editor-attachments" data-user-edit-attachments>
          {draftAttachments.map((attachment) => (
            <span
              key={attachment.id}
              className="user-cell-editor-attachment-chip"
              data-status={attachment.status}
              title={attachment.error || attachment.name}
            >
              {attachment.type.startsWith("image/") && attachment.dataUrl ? (
                <img src={attachment.dataUrl} alt={attachment.name} className="user-cell-editor-attachment-thumb" />
              ) : (
                userAttachmentFileIcon(attachment.name, { size: 14, className: "user-cell-attachment-file-icon" }, attachment.type)
              )}
              <span className="user-cell-editor-attachment-name">{attachment.name}</span>
              {attachment.status === "uploading" && (
                <span className="user-cell-editor-attachment-status">
                  {typeof attachment.progress === "number" ? `${Math.round(attachment.progress)}%` : "…"}
                </span>
              )}
              {attachment.status === "error" && (
                <span className="user-cell-editor-attachment-error">{pick("失败", "Failed")}</span>
              )}
              <button
                type="button"
                className="user-cell-editor-attachment-remove"
                aria-label={pick(`移除附件 ${attachment.name}`, `Remove attachment ${attachment.name}`)}
                disabled={isSubmitting}
                onClick={() => removeDraftAttachment(attachment.id)}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="user-cell-editor-input" data-codex-escape-boundary style={{ position: "relative" }}>
        <MenuOverlay
          open={menuKind !== null}
          kind={menuKind ?? "mention"}
          filter={menuFilter}
          workspaceRoot={workingDirectory}
          ownerKey={`inline-edit:${conversationId}:${messageId}`}
          onCompleteQuery={(query, token) => inputRef.current?.completeSuggestionQuery(query, token)}
          onSelect={handleMenuSelect}
          placement="above"
        />
        <RichComposerEditor ref={inputRef} value={draft.message} document={draft.document} disabled={!draftsReady}
          conversationId={conversationId} workspaceRoot={workspaceRoot}
          placeholder={t("编辑消息")} ariaLabel={t("编辑消息")}
          enterBehavior={sendShortcut === "mod-enter" ? "cmdAlways" : sendShortcut} plainTextMode={draft.format === "plain"}
          initialSelection={draft.selection ?? { start: draft.message.length, end: draft.message.length }} initialFocus
          referenceInsertion={referenceInsertion}
          onContextSuggestionChange={handleContextSuggestionChange}
          onFocusChange={() => {}}
          onChange={(message, selection, document) => {
            setReferenceInsertion(undefined);
            syncCompletionMenu(message, selection);
            updateDraft((current) => ({ ...current, message, selection, document }));
          }}
          onSelectionChange={(message, selection) => {
            syncCompletionMenu(message, selection);
            updateDraft((current) => ({ ...current, message, selection }));
          }}
          onKeyDown={keyDown} onPaste={handlePaste} onDrop={handleDrop}
          onCompositionChange={value => { composing.current = value; }} />
      </div>
      {submitError && (
        <div
          role="alert"
          data-testid="user-message-edit-error"
          style={{
            margin: "0 12px 8px",
            padding: "6px 10px",
            borderRadius: "8px",
            border: "1px solid var(--border-subtle)",
            background: "var(--surface-elevated)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
            fontSize: "var(--text-xs)",
            color: "var(--text-danger, var(--text-primary))",
          }}
        >
          <span>{submitError}</span>
          {draft.message.trim().length > 0 && (
            <button
              type="button"
              className="mc-dialog-btn"
              data-variant="ghost"
              data-testid="copy-edited-message-btn"
              style={{ padding: "2px 8px", fontSize: "var(--text-xs)", display: "inline-flex", alignItems: "center", gap: "4px", flexShrink: 0 }}
              onClick={() => void copyEditedMessage()}
            >
              <Copy size={12} aria-hidden="true" />
              <span>{copiedEdited ? t("userMessage.copyEditedSuccess") : t("userMessage.copyEditedLabel")}</span>
            </button>
          )}
        </div>
      )}
      <div className="user-cell-editor-actions">
        <button type="button" className="user-cell-editor-button user-cell-editor-cancel" disabled={isSubmitting}
          onClick={() => { if (!isSubmitting) cancelEdit(); }}>{t("取消")}</button>
        <button type="submit" className="user-cell-editor-button user-cell-editor-send" aria-busy={isSubmitting || undefined}
          disabled={isSubmitting || !draftsReady || !canSubmitWithDraft}>
          {isSubmitting ? <EditorSpinner /> : null}{t("发送")}
        </button>
      </div>
    </form>
  </div>;
}

function EditorSpinner() {
  return <svg className="user-cell-editor-spinner" width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path opacity=".3" d="M18 12C18 8.68629 15.3137 6 12 6C8.68629 6 6 8.68629 6 12C6 15.3137 8.68629 18 12 18C15.3137 18 18 15.3137 18 12ZM20 12C20 16.4183 16.4183 20 12 20C7.58172 20 4 16.4183 4 12C4 7.58172 7.58172 4 12 4C16.4183 4 20 7.58172 20 12Z" fill="currentColor" />
    <path d="M12 4C16.4183 4 20 7.58172 20 12C20 16.4183 16.4183 20 12 20C7.58172 20 4 16.4183 4 12H6C6 15.3137 8.68629 18 12 18C15.3137 18 18 15.3137 18 12C18 8.68629 15.3137 6 12 6V4Z" fill="currentColor" />
  </svg>;
}
