import { useI18n } from "../../i18n";
import { Clock3, Folder, ShieldAlert, X } from "../../lib/icons";
import { useCallback, useContext, useMemo, useRef, useState } from "react";
import type { UserMessageCellState } from "./cell-types";
import {
  commandResultSucceeded,
  sendClientCommandAwaitResult,
} from "../../protocol/ws-outbox";
import { useAppStore } from "../../stores";
import { getWebSocket } from "../../hooks/useWebSocket";
import { openAttachmentPreview, openLocalFilePreview } from "../open-attachment-preview";
import { pushToast } from "../../overlays/ToastContainer";
import { MessageQuote } from "../components/MessageQuote";
import { contextReferenceLabel, openContextReference } from "../context-reference-actions";
import "./cells.css";
import { useTranscriptSearch } from "../TranscriptSearchContext";
import { DiffCommentAttachments } from "../../composer/DiffCommentAttachments";
import { restoreRetainedComposerInput } from "../../composer/retained-composer-inputs";
import { composerReferenceTextParts, type InlineComposerReference } from "../../composer/composer-references";
import { browserCommentGroups } from "../browser-comment-preview";
import { BrowserCommentAttachments } from "../components/BrowserCommentAttachments";
import { UserImageAttachments } from "../components/UserImageAttachments";
import { userAttachmentFileIcon } from "../components/user-attachment-icons";
import { DelegatedUserMessageContent, DelegatedUserMessageSource } from "./DelegatedUserMessage";
import { UserMessageText, type UserMessageTextHandle } from "./UserMessageText";
import { ReplyActionIcon } from "../../components/ReplyActionIcon";
import { copyContent } from "../../lib/clipboard";
import { normalizePromptClipboardText } from "../../lib/markdown-clipboard";
import { openSettings } from "../../lib/settings-navigation";
import { editableUserMessage, submitEditedUserMessage } from "../edit-user-message";
import { isPlanImplementationMessage } from "../PlanImplementationPrompt";
import { TranscriptReadingContext, useTranscriptReadingPreference } from "../transcript-reading-state";
import { UserMessageEditor, type UserMessageEditDraft } from "./UserMessageEditor";
import { currentSettingsHost } from "../../protocol/settings-host";
import { useUserMessageFormat } from "../useUserMessageFormat";
import { MarkdownRenderer, renderPromptFileReference } from "../messages/MarkdownRenderer";
import { UserMessagePlainText } from "./UserMessagePlainText";

export function UserMessageCell({
  cell,
  isTranscriptMode = false,
  conversationId,
  turnId,
  workspaceRoot,
}: {
  cell: UserMessageCellState;
  isTranscriptMode?: boolean;
  conversationId?: string;
  turnId?: string;
  workspaceRoot?: string;
}) {
  const { t: tr } = useI18n();
  const isConnected = useAppStore((s) => s.isConnected);
  const [copied, setCopied] = useState(false);
  const copyPending = useRef(false);
  const copyContentRef = useRef<UserMessageTextHandle>(null);
  const transcriptSearch = useTranscriptSearch();
  const [cancelPending, setCancelPending] = useState(false);
  const ownerConversationId = String(conversationId || "").trim();
  const { format: messageFormat, isPending: formatPending } = useUserMessageFormat(currentSettingsHost().id,
    cell.messageSource?.kind === "codex_delegation" || cell.messageSource?.kind === "scheduled_task" ? null : cell.id,
    cell.localComposerFormat);
  const canEdit = useAppStore(state => !isTranscriptMode && Boolean(editableUserMessage(state, ownerConversationId, cell.id, turnId)));
  const canRestoreInput = useAppStore(state => Boolean(state.retainedComposerInputs[cell.id])
    && (!ownerConversationId || state.conversationId === ownerConversationId));
  const editDraftKey = `user-message-edit:${cell.id}`;
  const editPreferences = useContext(TranscriptReadingContext);
  const [editDraft, setEditDraft, editDraftChanged, clearEditDraft] = useTranscriptReadingPreference<UserMessageEditDraft | null>(editDraftKey, null);
  const editDraftRef = useRef(editDraft);
  editDraftRef.current = editDraft;
  const editing = canEdit && editDraft !== null;
  const retainedFailure = useAppStore(s => isTranscriptMode ? undefined : s.retainedComposerInputs[cell.id]?.message.failureMessage);
  const livePendingInput = useAppStore(s => Boolean(s.retainedComposerInputs[cell.id]?.unconfirmed && !s.retainedComposerInputs[cell.id]?.recovered));
  const recoveredUnconfirmedInput = useAppStore(s => Boolean(s.retainedComposerInputs[cell.id]?.unconfirmed && s.retainedComposerInputs[cell.id]?.recovered));

  const cancelQueuedMessage = useCallback(async () => {
    if (!ownerConversationId || !cell.queueMessageId || cancelPending) return;
    setCancelPending(true);
    try {
      const result = await sendClientCommandAwaitResult({
        type: "user_message.queue.cancel",
        conversation_id: ownerConversationId,
        message_id: cell.queueMessageId,
        user_message_id: cell.id,
      }, "user_message.queue.cancel");
      if (!commandResultSucceeded(result)) {
        pushToast(result.message || tr("取消排队消息失败。"), "error", 3500);
      } else if (String(result.level || "").toLowerCase() === "warning" && result.message) {
        pushToast(result.message, "warning", 3000);
      }
    } catch (error) {
      pushToast(error instanceof Error ? error.message : tr("取消排队消息失败。"), "error", 3500);
    } finally {
      setCancelPending(false);
    }
  }, [cancelPending, cell.id, cell.queueMessageId, ownerConversationId, tr]);

  const copy = useCallback(() => {
    if (copyPending.current) return;
    copyPending.current = true;
    const renderedContent = copyContentRef.current?.readClipboard();
    const prompt = normalizePromptClipboardText(cell.content.trim());
    const content = renderedContent ? {
      "text/plain": prompt,
      "text/html": cell.messageSource?.kind === "codex_delegation" || messageFormat === "markdown" ? renderedContent["text/html"]
        : '<div style="white-space: pre-wrap">' + renderedContent["text/html"] + "</div>",
    } : prompt;
    copyContent(content, tr("消息")).then(succeeded => {
      if (succeeded) {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      }
    }).finally(() => {
      copyPending.current = false;
    });
  }, [cell.content, cell.messageSource?.kind, messageFormat, tr]);

  const changeEditDraft = useCallback((draft: UserMessageEditDraft) => {
    editDraftChanged.current = true;
    editDraftRef.current = draft;
    setEditDraft(draft);
  }, [editDraftChanged, setEditDraft]);
  const beginEdit = useCallback(() => {
    if (!editableUserMessage(useAppStore.getState(), ownerConversationId, cell.id, turnId)) return;
    if (editDraftRef.current === null) changeEditDraft({ message: cell.content.trim(), format: messageFormat! });
  }, [cell.content, cell.id, ownerConversationId, turnId, messageFormat, changeEditDraft]);
  const submitEdit = useCallback(async (draft: UserMessageEditDraft): Promise<boolean> => {
    return await submitEditedUserMessage({
      conversationId: ownerConversationId,
      messageId: cell.id,
      turnId: turnId!,
      message: draft.message.trim(),
      userMessageFormat: draft.format,
      document: draft.document,
      newAttachments: draft.attachments,
      workspaceRoot,
      onAccepted: () => {
        for (const attachment of draft.attachments ?? []) {
          if (typeof attachment.dataUrl === "string" && attachment.dataUrl.startsWith("blob:") && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
            URL.revokeObjectURL(attachment.dataUrl);
          }
        }
        const current = (editPreferences ? editPreferences.get(editDraftKey) : editDraftRef.current) as UserMessageEditDraft | null | undefined;
        if (
          current?.message === draft.message
          && current.document === draft.document
          && current.format === draft.format
          && current.attachments === draft.attachments
        ) clearEditDraft(null);
      },
    });
  }, [cell.id, ownerConversationId, turnId, workspaceRoot, editPreferences, editDraftKey, clearEditDraft]);

  const openFilePreview = useCallback((
    attachment: NonNullable<UserMessageCellState["attachments"]>[number],
    index: number,
  ) => {
    if (attachment.artifactId) {
      openAttachmentPreview({
        artifactId: attachment.artifactId,
        name: attachment.name,
        mediaType: attachment.type,
        kind: attachment.type.startsWith("image/") ? "image" : "document",
        conversationId: ownerConversationId || undefined,
      });
      return;
    }
    if (!attachment.dataUrl) return;
    openLocalFilePreview({
      id: attachment.id || attachment.docId || `${cell.id}:${index}`,
      name: attachment.name,
      mediaType: attachment.type,
      kind: attachment.type.startsWith("image/") ? "image" : "document",
      url: attachment.dataUrl,
      conversationId: ownerConversationId || undefined,
    });
  }, [cell.id, ownerConversationId]);

  const textParts = useMemo(() => composerReferenceTextParts(cell.content, (cell.contextRefs ?? []).filter((reference): reference is InlineComposerReference =>
    reference.kind !== "diff_comment" && reference.kind !== "browser_annotation")), [cell.content, cell.contextRefs]);
  const rawDisplayContent = textParts.some(part => typeof part !== "string") ? textParts.filter(part => typeof part === "string").join("").trim() : cell.content;
  const isPlanImplementation = isPlanImplementationMessage(rawDisplayContent);
  const displayContent = isPlanImplementation ? tr("是的，执行这个计划") : rawDisplayContent;
  const visibleContent = displayContent.trim();
  const ordinaryRefs = cell.contextRefs?.filter(ref => ref.kind !== "diff_comment" && ref.kind !== "browser_annotation") ?? [];
  const browserComments = cell.contextRefs?.flatMap(ref => ref.kind === "browser_annotation" ? [ref] : []) ?? [];
  const diffComments = cell.contextRefs?.flatMap(ref => ref.kind === "diff_comment" ? [ref.comment] : []) ?? [];
  const imageAttachments = cell.attachments?.filter(attachment => !attachment.unavailable && attachment.type.startsWith("image/") && (attachment.artifactId || attachment.dataUrl)) ?? [];
  const fileAttachments = cell.attachments?.flatMap((attachment, index) => !attachment.unavailable && !attachment.type.startsWith("image/") && (attachment.artifactId || attachment.dataUrl) ? [{ attachment, index }] : []) ?? [];
  const unavailableAttachments = cell.attachments?.flatMap((attachment, index) => attachment.unavailable || (!attachment.artifactId && !attachment.dataUrl) ? [{ attachment, index }] : []) ?? [];

  if (formatPending) return null;

  return (
    <div className="user-cell-wrap" data-message-id={cell.id} data-message-source={cell.messageSource?.kind} title={recoveredUnconfirmedInput ? tr("未确认发送") : retainedFailure}>
      {cell.messageSource?.kind === "codex_delegation" ? (
        <DelegatedUserMessageSource sourceThreadId={cell.messageSource.sourceThreadId} />
      ) : cell.messageSource?.kind === "scheduled_task" ? (
        <div
          className="user-cell-source"
          data-message-source="scheduled_task"
          title={tr("定时任务")}
        >
          <Clock3 size={13} aria-hidden="true" />
          <span>{tr("定时任务")}</span>
        </div>
      ) : null}
      {imageAttachments.length > 0 && (
        <div className={`user-cell-attachments user-cell-images${visibleContent ? "" : " user-cell-attachments-only"}`}>
          <div className="user-cell-attachment-track">
            <UserImageAttachments attachments={imageAttachments} conversationId={ownerConversationId} isConnected={isConnected} sessionId={getWebSocket()?.sessionId} />
          </div>
        </div>
      )}
      {fileAttachments.length > 0 && (
        <div className={`user-cell-attachments user-cell-files${visibleContent ? "" : " user-cell-attachments-only"}`}>
          {fileAttachments.map(({ attachment, index }) => (
            <span key={attachmentKey(attachment, index)} className="user-cell-attachment-file" data-composer-attachment-pill>
              <button type="button" className="user-cell-attachment-file-trigger" aria-label={attachment.name}
                title={tr("预览 {v0}", { v0: attachment.name })} onClick={() => openFilePreview(attachment, index)} />
              <span className="user-cell-attachment-file-row">
                <span className="user-cell-attachment-file-leading">{userAttachmentFileIcon(attachment.name, { size: 24, className: "user-cell-attachment-file-icon" }, attachment.type)}</span>
                <span className="user-cell-attachment-file-copy">
                  <span className="user-cell-attachment-file-name">{attachment.name}</span>
                  <span className="user-cell-attachment-file-subtitle">
                    <span className="user-cell-attachment-file-extension">{fileExtension(attachment.name)}</span>
                    <span className="user-cell-attachment-file-open">{tr("打开文件")}</span>
                  </span>
                </span>
              </span>
            </span>
          ))}
        </div>
      )}
      {Boolean(ordinaryRefs.length || browserComments.length || unavailableAttachments.length) && (
        <div className={`user-cell-attachments user-cell-references${visibleContent ? "" : " user-cell-attachments-only"}`} aria-label={tr("消息上下文")}>
          <div className="user-cell-attachment-track">
          {browserComments.length > 0 && <BrowserCommentAttachments key={cell.id} comments={browserCommentGroups(browserComments)}
            images={imageAttachments} conversationId={ownerConversationId} />}
          {ordinaryRefs.map((ref, index) => (
            <button type="button" key={ref.kind + ":" + ref.path + ":" + index} className="user-cell-attachment-chip" data-composer-attachment-pill
              onClick={["file", "folder", "url"].includes(ref.kind) ? () => openContextReference(ref, ownerConversationId) : undefined}
              tabIndex={["file", "folder", "url"].includes(ref.kind) ? undefined : -1}
              data-interactive={["file", "folder", "url"].includes(ref.kind) || undefined}
              aria-label={tr("打开引用 {v0}", { v0: contextReferenceLabel(ref) })}
              title={ref.path}>
              {ref.kind === "folder" ? <Folder size={14} className="user-cell-attachment-file-icon" aria-hidden="true" />
                : userAttachmentFileIcon(ref.kind === "skill" ? "SKILL.md" : ref.name, { size: 14, className: "user-cell-attachment-file-icon" })}
              <span>{contextReferenceLabel(ref)}</span>
            </button>
          ))}
          {unavailableAttachments.map(({ attachment, index }) => {
            const unavailableLabel = tr("userMessage.unavailableAttachment", { fileName: attachment.name });
            return (
              <button
                key={attachmentKey(attachment, index)}
                type="button"
                disabled
                aria-disabled="true"
                data-unavailable="true"
                title={unavailableLabel}
                className="user-cell-attachment-chip user-cell-attachment-chip-unavailable"
                data-composer-attachment-pill
                style={{ opacity: 0.58, cursor: "not-allowed" }}
              >
                {userAttachmentFileIcon(attachment.name, { size: 14, className: "user-cell-attachment-file-icon" }, attachment.type)}
                <span>{unavailableLabel}</span>
              </button>
            );
          })}
          </div>
        </div>
      )}
      <DiffCommentAttachments comments={diffComments} />
      {cell.quotedMessage && <div className="user-cell-quote"><MessageQuote message={cell.quotedMessage} /></div>}
      {(visibleContent || cell.queueState || !isTranscriptMode) && <div className="user-cell-text-group">
      {editing ? <UserMessageEditor draft={editDraft} conversationId={ownerConversationId} messageId={cell.id} workspaceRoot={workspaceRoot}
        allowEmptyMessage={Boolean(cell.attachments?.length || cell.contextRefs?.length || cell.quotedMessage)}
        onDraftChange={changeEditDraft} onCancel={() => clearEditDraft(null)} onSubmit={submitEdit} />
      : (visibleContent || cell.queueState) && <div className="edit-bubble-wrap">
        <div className="user-cell-bubble" data-user-message-bubble>
          {visibleContent && cell.messageSource?.kind === "codex_delegation" ? (
            <DelegatedUserMessageContent ref={copyContentRef} key={cell.id} text={displayContent} forceExpanded={transcriptSearch}
              conversationId={ownerConversationId || undefined} workspaceRoot={workspaceRoot} />
          ) : visibleContent ? (
            <UserMessageText ref={copyContentRef} key={cell.id} text={displayContent} forceExpanded={transcriptSearch}
              className={messageFormat === "markdown" ? "user-cell-markdown-content md-prose" : undefined}>
              {messageFormat === "markdown" ? text => <MarkdownRenderer content={text} allowBracketMath={false} serializedParagraphs
                conversationId={ownerConversationId || undefined} workspaceRoot={workspaceRoot} />
                : text => <UserMessagePlainText text={text.replaceAll("](codex-text-link://", "](")}
                  preserveCodeDelimiters={messageFormat === "plain"}
                  renderLink={link => renderPromptFileReference(link, { conversationId: ownerConversationId || undefined, workspaceRoot })} />}
            </UserMessageText>
          ) : null}
          {cell.queueState ? (
            <div className="user-cell-queue-status" data-status={cell.queueState}>
              <Clock3 size={14} />
              <span>
                {cell.queueState === "queued"
                  ? tr("排队中{v0}", { v0: cell.queuePosition ? ` · 第 ${cell.queuePosition} 位` : "" })
                  : tr("排队已取消")}
              </span>
            </div>
          ) : null}
        </div>
        {(cell.hookBlocked || cell.hookFeedback) && (
          <div
            className="user-cell-hook-status"
            data-testid="user-message-hook-status"
            data-hook-blocked={cell.hookBlocked ? "true" : undefined}
            role={cell.hookBlocked ? "alert" : "status"}
            style={{
              marginTop: "6px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "8px",
              padding: "6px 10px",
              borderRadius: "8px",
              border: "1px solid var(--border-subtle)",
              background: "var(--surface-elevated)",
              fontSize: "var(--text-xs)",
              color: cell.hookBlocked ? "var(--text-danger, var(--text-primary))" : "var(--text-secondary)",
            }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", minWidth: 0 }}>
              <ShieldAlert size={13} aria-hidden="true" />
              <span style={{ fontWeight: 500 }}>
                {cell.hookBlocked ? tr("userMessage.hookBlocked") : tr("userMessage.hookFeedback")}
              </span>
              {cell.hookFeedback && (
                <span style={{ color: "var(--text-muted)", overflowWrap: "anywhere" }}>{cell.hookFeedback}</span>
              )}
            </span>
            <button
              type="button"
              className="mc-dialog-btn"
              data-variant="ghost"
              data-testid="user-message-open-hooks"
              style={{ padding: "2px 8px", fontSize: "var(--text-xs)", flexShrink: 0 }}
              onClick={() => openSettings("hooks")}
            >
              {tr("userMessage.openHooksSettings")}
            </button>
          </div>
        )}
      </div>}
      {!isTranscriptMode && !editing && <div className="user-cell-actions">
        {visibleContent && <button type="button" onClick={copied ? undefined : copy} title={copied ? tr("已复制") : tr("复制消息")} aria-label={copied ? tr("已复制") : tr("复制消息")} className="cell-action-btn">
          <ReplyActionIcon name={copied ? "copied" : "copy"} size={16} />
        </button>}
        {cell.queueState === "queued" ? (
          <button type="button" onClick={() => void cancelQueuedMessage()} disabled={cancelPending} aria-busy={cancelPending} title={tr("取消排队消息")} aria-label={tr("取消排队消息")} className="cell-action-btn">
            <X size={14} />
          </button>
        ) : canRestoreInput ? (
          <button type="button" onClick={() => restoreRetainedComposerInput(cell.id)} disabled={livePendingInput}
            title={tr("撤回到输入框编辑")} aria-label={tr("撤回到输入框")} className="cell-action-btn">
            <ReplyActionIcon name="edit" size={16} />
          </button>
        ) : canEdit ? (
          <button type="button" onClick={beginEdit} title={tr("编辑消息")} aria-label={tr("编辑消息")} className="cell-action-btn">
            <ReplyActionIcon name="edit" size={16} />
          </button>
        ) : null}
      </div>}
      </div>}
    </div>
  );
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 || dot === name.length - 1 ? "" : name.slice(dot + 1).toUpperCase();
}

function attachmentKey(
  attachment: NonNullable<UserMessageCellState["attachments"]>[number],
  index: number,
): string {
  return [
    attachment.artifactId,
    attachment.docId,
    attachment.id,
    attachment.name,
    index,
  ].filter(Boolean).join(":");
}
