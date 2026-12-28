import { useEffect } from "react";
import { useI18n, type Translate } from "../i18n";
import { Folder, LoaderCircle, Pencil, RotateCcw, TriangleAlert, X } from "../lib/icons";
import { chatFileIcon } from "../lib/chat-file-icons";
import { useAppStore } from "../stores";
import { activeComposerOwnerKey } from "../stores/composer-drafts";
import type { ComposerAttachment } from "../stores/types";
import { cancelComposerUpload, retryComposerAttachment } from "./uploads";
import {
  beginPastedTextRestore,
  cancelPastedTextRestore,
  cancelPastedTextRestoresForOwner,
  finishPastedTextRestore,
  isPastedTextAttachment,
  isPastedTextRestoreCancelled,
  readPastedTextContent,
} from "./pasted-text";
import { isSideChatClosing } from "../chat/open-side-chat";
import { openAttachmentPreview, openLocalFilePreview } from "../chat/open-attachment-preview";
import { attachmentRawResourceUrlWithToken } from "../protocol/api";
import { getWebSocket } from "../hooks/useWebSocket";
import { desktop } from "../desktop/runtime";
import { openContextReference } from "../chat/context-reference-actions";
import { FolderFileCountTip } from "./FolderFileCountTip";

const NO_ATTACHMENTS: ComposerAttachment[] = [];
export const AttachmentStrip = ({ conversationId }: { conversationId?: string } = {}) => {
  const attachments = useAppStore((s) => conversationId ? s.sideChats[conversationId]?.attachments ?? NO_ATTACHMENTS : s.attachments);
  const ownerKey = useAppStore((s) => activeComposerOwnerKey(s, conversationId));
  const removeAttachment = useAppStore((s) => s.removeAttachment);
  useEffect(() => () => {
    cancelPastedTextRestoresForOwner(ownerKey);
  }, [ownerKey]);
  const remove = (attachment: ComposerAttachment) => {
    cancelPastedTextRestore(attachment.id);
    cancelComposerUpload(attachment.id);
    if (conversationId) {
      if (attachment.dataUrl?.startsWith("blob:")) URL.revokeObjectURL(attachment.dataUrl);
      useAppStore.setState((state) => {
        const thread = state.sideChats[conversationId];
        if (!thread) return state;
        return {
          sideChats: {
            ...state.sideChats,
            [conversationId]: {
              ...thread,
              attachments: (thread.attachments ?? []).filter((item) => item.id !== attachment.id),
            },
          },
        };
      });
    } else removeAttachment(attachment.id);
  };
  if (attachments.length === 0) return null;
  return (
    <div className="composer-attachment-strip" data-composer-attachments-scroll-container>
      <div className="composer-attachment-row" data-composer-attachments-row>
        {attachments.map((a) =>
          (a.dataUrl || a.artifactId) && a.type.startsWith("image/") ? (
            <ImageChip key={a.id} attachment={a} onRemove={() => remove(a)} />
          ) : (
            <FileChip key={a.id} attachment={a} conversationId={conversationId} onRemove={() => remove(a)} />
          ),
        )}
      </div>
    </div>
  );
};

const ImageChip = ({ attachment: a, onRemove }: { attachment: ComposerAttachment; onRemove: () => void }) => {
  const { t: tr } = useI18n();
  const sessionId = useAppStore(state => state.isConnected ? getWebSocket()?.sessionId ?? "" : "");
  const imageUrl = a.dataUrl ?? (sessionId && a.artifactId && a.conversationId
    ? attachmentRawResourceUrlWithToken(a.artifactId, sessionId, a.conversationId) : undefined);
  const openPreview = () => openComposerAttachment(a);
  const canRetry = a.status === "error" && Boolean(a.localFile || a.remoteSourcePath);
  const problemStatus = a.status === "error" ? tr("上传失败") : tr("上传警告");
  const problemTitle = a.error || problemStatus;

  return (
    <div
      title={attachmentTitle(a, tr)}
      className="composer-attachment-image"
      data-status={a.status}
    >
      <button
        type="button"
        aria-label={tr("预览 {name}", { name: a.name })}
        onClick={openPreview}
        className="composer-attachment-image-preview"
      >
        {imageUrl ? (
          <img
            src={imageUrl}
            alt={a.name}
          />
        ) : (
          <span className="composer-attachment-image-placeholder" aria-label={a.name}>
            {chatFileIcon(a.name, { size: 18, className: "composer-attachment-file-icon" })}
          </span>
        )}
      </button>
      {a.status === "uploading" && (
        <div
          role="status"
          aria-label={`${uploadStatusLabel(a, tr)} ${a.name}`}
          className="composer-attachment-image-upload"
        >
          <LoaderCircle size={16} className="animate-spin" aria-hidden="true" />
          <span>{uploadStatusLabel(a, tr)}</span>
          {a.uploadPhase !== "processing" ? (
            <span
              aria-hidden="true"
              className="composer-attachment-image-progress"
            >
              <span
                style={{ width: `${uploadPercent(a)}%` }}
              />
            </span>
          ) : null}
        </div>
      )}
      {(a.status === "error" || a.error) && (
        canRetry ? (
          <button
            type="button"
            aria-label={tr("{name} {status}", { name: a.name, status: problemStatus })}
            title={problemTitle}
            onClick={(event) => {
              event.stopPropagation();
              retryComposerAttachment(a.id);
            }}
            className="composer-attachment-image-problem"
            data-retry="true"
          >
            <RotateCcw size={12} aria-hidden="true" />
            <span>{tr("重试")}</span>
          </button>
        ) : (
          <span
            role="status"
            aria-label={tr("{name} {status}", { name: a.name, status: problemStatus })}
            title={problemTitle}
            className="composer-attachment-image-problem"
            data-retry="false"
          >
            <TriangleAlert size={12} aria-hidden="true" />
            <span>{a.status === "error" ? tr("上传失败") : tr("警告")}</span>
          </span>
        )
      )}
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onRemove();
        }}
        aria-label={tr("移除 {name}", { name: a.name })}
        className="composer-attachment-image-remove"
      >
        <X size={14} />
      </button>
    </div>
  );
};

const FileChip = ({ attachment: a, conversationId, onRemove }: { attachment: ComposerAttachment; conversationId?: string; onRemove: () => void }) => {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const folder = a.contextRef;
  if (folder) return (
    <FolderFileCountTip folderPath={folder.path}>
      <div className="composer-attachment-file" data-kind="folder">
        <button type="button" aria-label={a.name} className="composer-attachment-file-preview" disabled={!desktop()}
          onClick={() => openContextReference(folder)}>
          <span className="composer-attachment-folder-icon"><Folder size={20} aria-hidden="true" /></span>
          <span className="composer-attachment-folder-label">
            <span className="composer-attachment-name">{a.name}</span>
            <span className="composer-attachment-meta">{tr("文件夹")}</span>
          </span>
        </button>
        <button type="button" aria-label={tr("移除 {name}", { name: a.name })} className="composer-attachment-action"
          onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
          onClick={event => { event.preventDefault(); event.stopPropagation(); onRemove(); }}><X size={14} /></button>
      </div>
    </FolderFileCountTip>
  );
  const problem = a.error || (a.status === "error" ? tr("上传失败") : "");
  const canPreview = Boolean(a.artifactId || a.localFile || a.dataUrl);
  const canRestorePastedText = isPastedTextAttachment(a) && Boolean(a.localFile);
  const restorePastedTextToField = async () => {
    const startState = useAppStore.getState();
    const capturedOwnerKey = activeComposerOwnerKey(startState, conversationId);
    const controller = beginPastedTextRestore(a.id, capturedOwnerKey);
    if (!controller) return;
    try {
      const content = await readPastedTextContent(a, { signal: controller.signal });
      if (content === null || isPastedTextRestoreCancelled(a.id, controller)) return;
      const latestState = useAppStore.getState();
      if (activeComposerOwnerKey(latestState, conversationId) !== capturedOwnerKey) return;
      if (conversationId && isSideChatClosing(conversationId)) return;
      const liveAttachments = conversationId
        ? latestState.sideChats[conversationId]?.attachments ?? NO_ATTACHMENTS
        : latestState.attachments;
      const stillOwned = liveAttachments.some((item) => item.id === a.id && item.localFile === a.localFile);
      if (!stillOwned) return;

      let inserted = false;
      const detail: {
        text: string;
        ownerKey: string;
        attachmentId: string;
        source: "pasted_text_restore";
        rejected?: boolean;
      } = {
        text: content,
        ownerKey: capturedOwnerKey,
        attachmentId: a.id,
        source: "pasted_text_restore",
      };
      if (conversationId) {
        const handled = !window.dispatchEvent(new CustomEvent(`composer:insert-text:${conversationId}`, {
          cancelable: true,
          detail,
        }));
        if (detail.rejected) return;
        if (handled) {
          inserted = true;
        } else {
          useAppStore.setState((state) => {
            const current = state.sideChats[conversationId];
            if (!current || !(current.attachments ?? []).some((item) => item.id === a.id && item.localFile === a.localFile)) {
              return state;
            }
            const prefix = current.draft && !current.draft.endsWith("\n") && !current.draft.endsWith(" ") ? `${current.draft}\n` : current.draft;
            inserted = true;
            return {
              sideChats: {
                ...state.sideChats,
                [conversationId]: { ...current, draft: `${prefix}${content}` },
              },
            };
          });
        }
      } else {
        const handled = !window.dispatchEvent(new CustomEvent("composer:insert-text", {
          cancelable: true,
          detail,
        }));
        if (detail.rejected) return;
        if (handled) {
          inserted = true;
        } else {
          const currentState = useAppStore.getState();
          if (
            activeComposerOwnerKey(currentState) !== capturedOwnerKey
            || !currentState.attachments.some((item) => item.id === a.id && item.localFile === a.localFile)
          ) {
            return;
          }
          const current = currentState.draft;
          const prefix = current && !current.endsWith("\n") && !current.endsWith(" ") ? `${current}\n` : current;
          currentState.setDraft(`${prefix}${content}`);
          inserted = true;
        }
      }
      if (inserted) {
        onRemove();
      }
    } finally {
      finishPastedTextRestore(a.id, controller);
    }
  };

  return (
    <div
      title={attachmentTitle(a, tr)}
      className="composer-attachment-file"
      data-status={a.status}
      data-problem={problem ? a.status === "error" ? "error" : "warning" : undefined}
    >
      <button
        type="button"
        disabled={!canPreview}
        aria-label={tr("预览 {name}", { name: a.name })}
        onClick={() => openComposerAttachment(a)}
        className="composer-attachment-file-preview"
      >
      {a.status === "uploading" ? (
        <LoaderCircle size={14} className="animate-spin shrink-0" aria-hidden="true" />
      ) : problem ? (
        <TriangleAlert size={14} className="composer-attachment-problem-icon" aria-hidden="true" />
      ) : (
        chatFileIcon(a.name, { size: 16, className: "composer-attachment-file-icon" })
      )}
      <span className="composer-attachment-name">{a.name}</span>
      {a.status === "uploading" ? (
        <span
          role="status"
          aria-label={`${uploadStatusLabel(a, tr)} ${a.name}`}
          className="composer-attachment-meta"
        >
          {uploadStatusLabel(a, tr)}
        </span>
      ) : null}
      {a.inputSource === "pasted_text" && a.sourceCharCount ? (
        <span className="composer-attachment-meta">
          {tr("{count} 字符", { count: a.sourceCharCount.toLocaleString() })}
        </span>
      ) : null}
      {problem && (
        <span className="composer-attachment-problem-text">
          {problem}
        </span>
      )}
      </button>
      {canRestorePastedText ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            void restorePastedTextToField();
          }}
          aria-label={isEn ? `Show ${a.name} in text field` : `在输入框中展开编辑 ${a.name}`}
          title={isEn ? "Show in text field" : "在输入框中展开编辑"}
          className="composer-attachment-action"
        >
          <Pencil size={13} aria-hidden="true" />
        </button>
      ) : null}
      {a.status === "error" && (a.localFile || a.remoteSourcePath) ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            retryComposerAttachment(a.id);
          }}
          aria-label={tr("重新上传 {name}", { name: a.name })}
          title={tr("重新上传")}
          className="composer-attachment-action"
        >
          <RotateCcw size={14} />
        </button>
      ) : null}
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onRemove();
        }}
        aria-label={tr("移除 {name}", { name: a.name })}
        className="composer-attachment-action"
      >
        <X size={14} />
      </button>
      {a.status === "uploading" && a.uploadPhase !== "processing" ? (
        <span
          aria-hidden="true"
          className="composer-attachment-file-progress"
        >
          <span
            style={{ width: `${uploadPercent(a)}%` }}
          />
        </span>
      ) : null}
    </div>
  );
};

const uploadPercent = (attachment: ComposerAttachment): number => {
  return Math.round(attachment.progress ?? 0);
};

const openComposerAttachment = (attachment: ComposerAttachment): boolean => {
  if (attachment.status === "ready" && attachment.artifactId) {
    return openAttachmentPreview({
      artifactId: attachment.artifactId,
      name: attachment.name,
      mediaType: attachment.type,
      kind: String(attachment.attachment?.kind || (attachment.type.startsWith("image/") ? "image" : "document")),
      conversationId: attachment.conversationId,
    });
  }
  return openLocalFilePreview({
    id: attachment.id,
    name: attachment.name,
    mediaType: attachment.type,
    kind: String(attachment.attachment?.kind || (attachment.type.startsWith("image/") ? "image" : "document")),
    file: attachment.localFile,
    url: attachment.dataUrl,
    conversationId: attachment.conversationId,
  });
};

const uploadStatusLabel = (attachment: ComposerAttachment, tr: Translate): string => {
  if (attachment.capturePhase === "permissionRequired") return tr("需要系统权限");
  if (attachment.capturePhase === "capturing") return tr("正在截取应用快照");
  return attachment.uploadPhase === "processing" ? tr("处理中")
    : tr("上传中 {percent}%", { percent: uploadPercent(attachment) });
};

const attachmentTitle = (attachment: ComposerAttachment, tr: Translate): string => {
  if (attachment.error) return attachment.error;
  return attachment.name || tr("附件");
};
