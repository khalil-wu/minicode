import { getWebSocket } from "../hooks/useWebSocket";
import { pushToast } from "../overlays/ToastContainer";
import { translateApp } from "../i18n";
import { deleteUploadedAttachment, uploadAttachment, type UploadResponse } from "../protocol/api";
import { useAppStore } from "../stores";
import { conversationWorkspacePath } from "../stores/shared-helpers";
import type { ComposerAttachment, FileContextRef, MessageAttachmentRef } from "../stores/types";
import { normalizeSourceImageMetadata } from "../components/image-preview/image-preview-source-metadata";
import { getPastedTextMetadata, PASTED_TEXT_INPUT_SOURCE } from "./pasted-text";
import { prepareNativeImageFile } from "./image-preparation";
import { desktop, type AppshotCaptureEvent, type AppshotContext, type AppshotTarget, type DesktopPickedAttachment } from "../desktop/runtime";
import { mediaTypeForPath } from "../lib/media-types";
import { workspaceFilePathsEqual } from "../lib/workspace-path";
import { inlineComposerReferences } from "./rich-composer-document";
import { composerDraftAttachments, composerDraftOf, updateComposerDraftAttachment, type ComposerDraft } from "../stores/composer-drafts";
import { emptyConversationWorkbenchState } from "../stores/ui-slice";
import { modelSupportsImageInputs } from "./image-input-support";

const activeUploads = new Map<string, AbortController>();
const cancelledUploads = new Set<string>();
const activeCaptures = new Map<string, () => void>();
const deletedDraftArtifacts = new Set<string>();

export const MAX_COMPOSER_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_COMPOSER_AUDIO_BYTES = Math.floor(37.5 * 1024 * 1024);

const isArtifactReferencedByTranscript = (
  state: ReturnType<typeof useAppStore.getState>,
  conversationId: string,
  artifactId: string,
): boolean => {
  const lists = [
    ...(state.conversationId === conversationId ? [state.messages] : []),
    ...(state.conversationMessages[conversationId] ? [state.conversationMessages[conversationId]] : []),
    ...(state.sideChats[conversationId]?.messages ? [state.sideChats[conversationId].messages] : []),
  ];
  for (const messages of lists) {
    for (const message of messages) {
      if (message.attachmentRefs?.some((ref) => ref.artifactId === artifactId)) return true;
      if (message.artifacts?.some((art) => art.artifactId === artifactId)) return true;
    }
  }
  return false;
};

const isArtifactReferencedByAnotherDraft = (
  state: ReturnType<typeof useAppStore.getState>,
  artifactId: string,
  excludeAttachmentId?: string,
): boolean => {
  const matches = (items: readonly ComposerAttachment[] | undefined) =>
    Boolean(items?.some((item) => item.artifactId === artifactId && item.id !== excludeAttachmentId));
  const draftReferences = (draft: ComposerDraft): boolean => {
    const { queuedEdit, retainedInputEdit } = draft;
    if (matches(draft.attachments)) return true;
    if (queuedEdit) {
      if (!queuedEdit.completed && queuedEdit.original.attachmentRefs?.some((ref) => ref.artifactId === artifactId)) return true;
      if (draftReferences(queuedEdit.backup)) return true;
    }
    return retainedInputEdit ? draftReferences(retainedInputEdit.backup) : false;
  };
  if (draftReferences(state)) return true;
  for (const thread of Object.values(state.sideChats)) {
    if (matches(thread.attachments)) return true;
  }
  for (const workbench of Object.values(state.conversationWorkbenchStates)) {
    if (draftReferences(workbench)) return true;
  }
  for (const draft of Object.values(state.workspaceComposerDrafts)) {
    if (draftReferences(draft)) return true;
  }
  for (const input of Object.values(state.retainedComposerInputs)) {
    if (draftReferences(input.draft)) return true;
  }
  return false;
};

/** Best-effort server cleanup (`DELETE /api/uploads/{artifact_id}`) for discarded/unsubmitted draft attachments. */
export const deleteDraftUploadedAttachment = (
  target: {
    id?: string;
    artifactId?: string;
    conversationId?: string;
    workspaceRoot?: string;
    queuedMessageId?: string;
  },
): void => {
  const artifactId = String(target.artifactId || "").trim();
  if (!artifactId) return;
  const sessionId = getWebSocket()?.sessionId?.trim() || "";
  const state = useAppStore.getState();
  const conversationId = String(target.conversationId || state.conversationId || "").trim();
  if (!sessionId || !conversationId) return;
  if (isArtifactReferencedByTranscript(state, conversationId, artifactId)) return;
  if (isArtifactReferencedByAnotherDraft(state, artifactId, target.id)) return;
  const dedupeKey = JSON.stringify([conversationId, artifactId, target.queuedMessageId]);
  if (deletedDraftArtifacts.has(dedupeKey)) return;
  deletedDraftArtifacts.add(dedupeKey);
  if (deletedDraftArtifacts.size > 512) {
    const oldest = deletedDraftArtifacts.values().next().value;
    if (oldest) deletedDraftArtifacts.delete(oldest);
  }
  const workspaceRoot = target.workspaceRoot
    ?? conversationWorkspacePath(state.conversations.find((item) => item.id === conversationId))
    ?? state.workingDirectory;
  void deleteUploadedAttachment(sessionId, conversationId, artifactId, { workspaceRoot,
    ...(target.queuedMessageId ? { queuedMessageId: target.queuedMessageId } : {}),
  }).then(result => {
    if (!result.deleted) deletedDraftArtifacts.delete(dedupeKey);
  }).catch(() => {
    deletedDraftArtifacts.delete(dedupeKey);
  });
};

const attachmentId = (): string => {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `att-${crypto.randomUUID()}`;
  }
  return `att-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
};

const uploadWarning = (
  result: { attachment?: Record<string, unknown> },
): string | undefined => {
  const parseError = String(result.attachment?.parse_error ?? "").trim();
  return parseError ? shortUploadError(parseError) : undefined;
};

const shortUploadError = (value: string): string => {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) return translateApp("上传失败");
  if (/413|too\s*large|file\s*size|payload|超出.*限制|文件过大/i.test(normalized)) return translateApp("文件过大，超出上传大小限制");
  if (/session|socket|connect/i.test(normalized)) return translateApp("连接已断开");
  if (/timed?\s*out|超时/i.test(normalized)) return translateApp("上传超时，请重试");
  if (normalized.length > 90) return `${normalized.slice(0, 87)}…`;
  return normalized;
};

const patchAttachment = (
  id: string,
  patch: Partial<ComposerAttachment>,
  ownerConversationId = "",
  seed?: ComposerAttachment,
): void => {
  useAppStore.setState((state) => {
    const patchList = (items: ComposerAttachment[], insert: boolean): ComposerAttachment[] => {
      const index = items.findIndex((item) => item.id === id);
      if (index < 0) {
        return insert && seed ? [...items, { ...seed, ...patch }] : items;
      }
      const next = items.slice();
      next[index] = { ...next[index], ...patch };
      return next;
    };

    const ownerId = ownerConversationId.trim();
    if (ownerId && state.sideChats[ownerId]) {
      const thread = state.sideChats[ownerId];
      return { sideChats: { ...state.sideChats, [ownerId]: { ...thread, attachments: patchList(thread.attachments ?? [], false) } } };
    }
    const liveBelongsToOwner = Boolean(ownerId && state.conversationId === ownerId)
      || Boolean(seed?.draftId && state.activeConversationDraftId === seed.draftId);
    const live = liveBelongsToOwner ? updateComposerDraftAttachment(composerDraftOf(state), id, patch) : state;
    const livePatch = { attachments: live.attachments, queuedEdit: live.queuedEdit, retainedInputEdit: live.retainedInputEdit };
    const draftKey = seed?.draftId;
    const draft = draftKey ? state.workspaceComposerDrafts[draftKey] : undefined;
    const draftPatch = draft ? { workspaceComposerDrafts: { ...state.workspaceComposerDrafts,
      [draftKey!]: updateComposerDraftAttachment(draft, id, patch) } } : {};
    if (!ownerId) return { ...livePatch, ...draftPatch };
    const existingWorkbench = state.conversationWorkbenchStates[ownerId];
    if (!existingWorkbench) return { ...livePatch, ...draftPatch };
    const ownerWorkbench = existingWorkbench;
    return {
      ...livePatch,
      ...draftPatch,
      conversationWorkbenchStates: {
        ...state.conversationWorkbenchStates,
        [ownerId]: updateComposerDraftAttachment(ownerWorkbench, id, patch, seed, !seed?.captureId),
      },
    };
  });
};

export const acceptAttachmentConversationOwner = async (ownerConversationId: string): Promise<boolean> => {
  const ownerId = ownerConversationId.trim();
  const state = useAppStore.getState();
  if (state.conversationId) return state.conversationId === ownerId;
  const draftId = state.activeConversationDraftId;
  if (!draftId || state.conversationDrafts[draftId].conversationId !== ownerId) return false;
  return await state.materializeConversationDraft(draftId) === ownerId
    && useAppStore.getState().conversationId === ownerId;
};

const normalizedTransportAttachment = (
  file: File | undefined,
  result: UploadResponse,
): Record<string, unknown> => {
  const pastedText = file ? getPastedTextMetadata(file) : undefined;
  const transportAttachment = { ...result.attachment };
  delete transportAttachment.data;
  return {
    ...transportAttachment,
    ...(pastedText ? {
      input_source: PASTED_TEXT_INPUT_SOURCE,
      source_char_count: pastedText.charCount,
    } : {}),
  };
};

const performUpload = async (
  attachment: ComposerAttachment,
  sessionId: string,
  ownerConversationId: string,
  workspaceRoot: string,
): Promise<UploadResponse | null> => {
  if ((!attachment.localFile && !attachment.remoteSourcePath) || cancelledUploads.has(attachment.id)) return null;
  const controller = new AbortController();
  activeUploads.get(attachment.id)?.abort();
  activeUploads.set(attachment.id, controller);
  patchAttachment(attachment.id, {
    status: "uploading",
    error: undefined,
    progress: 0,
    uploadPhase: "uploading",
    ...(ownerConversationId ? { conversationId: ownerConversationId } : {}),
  }, ownerConversationId, attachment);

  try {
    let result: UploadResponse;
    if (attachment.remoteSourcePath) {
      result = await desktop()!.attachments.importRemoteFile({
        path: attachment.remoteSourcePath, sessionId, conversationId: ownerConversationId, workspaceRoot,
      });
    } else {
      const localFile = attachment.localFile!;
      const uploadFile = localFile.type.startsWith("image/") ? await prepareNativeImageFile(localFile) : localFile;
      result = await uploadAttachment(
      sessionId,
      ownerConversationId,
      uploadFile,
      {
        signal: controller.signal,
        workspaceRoot,
        onProgress: (progress, uploadPhase) => {
          if (activeUploads.get(attachment.id) !== controller) return;
          patchAttachment(
            attachment.id,
            { progress, uploadPhase },
            ownerConversationId,
            attachment,
          );
        },
      },
      );
    }
    if (activeUploads.get(attachment.id) !== controller || cancelledUploads.has(attachment.id)) {
      if (result.artifact_id) {
        deleteDraftUploadedAttachment({
          id: attachment.id,
          artifactId: result.artifact_id,
          conversationId: String(result.conversation_id || ownerConversationId || ""),
          workspaceRoot,
        });
      }
      return null;
    }
    const actualOwner = String(result.conversation_id || "").trim();
    if (!actualOwner) {
      throw new Error(translateApp("附件上传没有返回所属会话，请重试。"));
    }
    if (ownerConversationId && actualOwner !== ownerConversationId) {
      throw new Error(translateApp("附件所属会话已变化，请重新上传。"));
    }
    activeUploads.delete(attachment.id);
    return result;
  } catch (error: unknown) {
    if (activeUploads.get(attachment.id) !== controller || cancelledUploads.has(attachment.id)) return null;
    activeUploads.delete(attachment.id);
    if (controller.signal.aborted || cancelledUploads.has(attachment.id)) return null;
    const message = error && typeof error === "object" && "message" in error
      ? String((error as { message?: unknown }).message)
      : translateApp("上传失败");
    patchAttachment(attachment.id, {
      status: "error",
      progress: undefined,
      uploadPhase: undefined,
      error: shortUploadError(message),
    }, ownerConversationId, attachment);
    return null;
  }
};

const completeUpload = (
  attachment: ComposerAttachment,
  result: UploadResponse,
  ownerConversationId: string,
): void => {
  cancelledUploads.delete(attachment.id);
  patchAttachment(attachment.id, {
    status: "ready",
    progress: 100,
    uploadPhase: undefined,
    conversationId: ownerConversationId,
    artifactId: result.artifact_id,
    docId: result.doc_id,
    attachment: normalizedTransportAttachment(attachment.localFile, result),
    ...(attachment.appshotContext ? { appshotContext: { ...attachment.appshotContext, imageName: result.file_name } } : {}),
    ...(result.source ? { remoteSourcePath: result.source.path, name: result.source.name,
      type: result.source.mediaType, size: result.source.sizeBytes } : {}),
    error: uploadWarning(result),
  }, ownerConversationId, attachment);
};

type ComposerUploadInput = { file: File } | { remotePath: string; name: string } | { folder: FileContextRef & { kind: "folder" } };

const uploadComposerInputs = (inputs: ComposerUploadInput[], sideConversationId?: string, owner?: CapturedComposerOwner) => {
  const sessionId = getWebSocket()?.sessionId?.trim() || "";
  let initialState = useAppStore.getState();
  if (!initialState.composerDraftsReady) {
    pushToast(translateApp("正在恢复输入草稿，请等待完成后添加附件。"), "warning");
    return () => {};
  }
  if (sideConversationId && !initialState.sideChats[sideConversationId]) {
    return () => {};
  }
  const hasExplicitOwner = Boolean(owner);
  const resolvedOwnerConversationId = sideConversationId
    ?? (owner
      ? owner.conversationId.trim() || (owner.draftId ? initialState.conversationDrafts[owner.draftId]?.conversationId?.trim() || "" : "")
      : String(initialState.conversationId || "").trim());
  const resolvedOwnerDraftId = sideConversationId
    ? null
    : owner
      ? owner.draftId
      : initialState.activeConversationDraftId;
  const isOwnerLive = !hasExplicitOwner
    || Boolean(resolvedOwnerConversationId && initialState.conversationId === resolvedOwnerConversationId)
    || Boolean(resolvedOwnerDraftId && initialState.activeConversationDraftId === resolvedOwnerDraftId)
    || (!resolvedOwnerConversationId && !resolvedOwnerDraftId && !initialState.conversationId && !initialState.activeConversationDraftId);

  if (!sideConversationId && isOwnerLive && !initialState.conversationId && !initialState.activeConversationDraftId) {
    initialState.startConversationDraft({ bindWorkspace: Boolean(initialState.workingDirectory), appMode: initialState.appMode });
    initialState = useAppStore.getState();
  }
  const initialConversationId = sideConversationId
    ?? (owner ? resolvedOwnerConversationId : String(initialState.conversationId || "").trim());
  const initialDraftId = sideConversationId
    ? null
    : owner
      ? owner.draftId ?? (isOwnerLive ? initialState.activeConversationDraftId : null)
      : initialState.activeConversationDraftId;
  const initialWorkspaceRoot = sideConversationId
    ? initialState.sideChats[sideConversationId].workspaceRoot ?? ""
    : owner?.workspaceRoot ?? initialState.workingDirectory;

  const canRouteToWorkbench = !sideConversationId && !isOwnerLive && Boolean(
    initialConversationId && (
      initialState.conversationWorkbenchStates[initialConversationId]
      || initialState.conversations.some((item) => item.id === initialConversationId)
    ),
  );
  const canRouteToWorkspaceDraft = !sideConversationId && !isOwnerLive && !canRouteToWorkbench && Boolean(
    initialDraftId && initialState.workspaceComposerDrafts[initialDraftId],
  );
  if (!sideConversationId && !isOwnerLive && !canRouteToWorkbench && !canRouteToWorkspaceDraft) {
    return () => {};
  }

  // Codex 498882/504810: gate pasted/dropped/picked images on model input modalities.
  const imageInputsSupported = modelSupportsImageInputs(String(initialState.currentModel || ""), {
    providerCapabilities: initialState.runtimeCapabilities?.provider_capabilities,
    availableModelOptions: initialState.availableModelOptions,
  });
  const filteredInputs = imageInputsSupported
    ? inputs
    : inputs.filter(input => !("file" in input && input.file.type.startsWith("image/")));
  if (filteredInputs.length !== inputs.length) {
    pushToast(translateApp("此模型不支持图像输入。请尝试其他模型"), "error");
    if (filteredInputs.length === 0) return () => {};
  }
  const oversized: ComposerAttachment[] = [];
  const created: ComposerAttachment[] = filteredInputs.map((input) => {
    const file = "file" in input ? input.file : undefined;
    const folder = "folder" in input ? input.folder : undefined;
    const isImage = Boolean(file?.type.startsWith("image/"));
    const isAudio = Boolean(file?.type.startsWith("audio/"));
    const sizeLimit = isAudio ? MAX_COMPOSER_AUDIO_BYTES : MAX_COMPOSER_UPLOAD_BYTES;
    const fileTooLarge = Boolean(file && file.size > sizeLimit);
    const pastedText = file ? getPastedTextMetadata(file) : undefined;
    const sizeError = fileTooLarge
      ? (isAudio ? translateApp("音频文件过大，超过 37.5 MB 上限") : translateApp("文件过大，超过 50 MB 上传上限"))
      : undefined;
    const attachment: ComposerAttachment = {
      id: attachmentId(),
      name: "file" in input ? input.file.name || (isImage ? translateApp("粘贴的图片.png") : translateApp("附件")) : "folder" in input ? input.folder.name : input.name,
      type: folder ? "inode/directory" : file?.type || "application/octet-stream",
      size: file?.size ?? 0,
      status: folder ? "ready" : fileTooLarge ? "error" : sessionId ? "uploading" : "error",
      progress: !folder && !fileTooLarge && sessionId ? 0 : undefined,
      uploadPhase: !folder && !fileTooLarge && sessionId ? "uploading" : undefined,
      conversationId: initialConversationId || undefined,
      draftId: initialDraftId || undefined,
      workspaceRoot: initialWorkspaceRoot,
      dataUrl: isImage && !fileTooLarge ? URL.createObjectURL(file!) : undefined,
      inputSource: folder ? undefined : pastedText?.inputSource ?? "upload",
      sourceCharCount: pastedText?.charCount,
      localFile: fileTooLarge ? undefined : file,
      contextRef: folder,
      ...("remotePath" in input ? { remoteSourcePath: input.remotePath } : {}),
      ...(sizeError ? { error: sizeError } : !folder && !sessionId ? { error: translateApp("连接已断开，请在重连后上传。") } : {}),
    };
    if (fileTooLarge) oversized.push(attachment);
    return attachment;
  });
  if (oversized.length > 0) {
    pushToast(
      oversized.length === 1
        ? translateApp("“{name}”{error}", { name: oversized[0].name, error: oversized[0].error ?? "" })
        : translateApp("{count} 个文件超过上传大小限制，已跳过上传。", { count: oversized.length }),
      "warning",
      4500,
    );
  }

  for (const attachment of created) {
    cancelledUploads.delete(attachment.id);
    if (sideConversationId) {
      useAppStore.setState((state) => {
        const thread = state.sideChats[sideConversationId];
        if (!thread) return state;
        return {
          sideChats: {
            ...state.sideChats,
            [sideConversationId]: {
              ...thread,
              attachments: [...(thread.attachments ?? []), attachment],
            },
          },
        };
      });
    } else if (isOwnerLive) {
      useAppStore.getState().addAttachment(attachment);
    } else if (canRouteToWorkbench && initialConversationId) {
      useAppStore.setState((state) => {
        const existing = state.conversationWorkbenchStates[initialConversationId] ?? emptyConversationWorkbenchState();
        return {
          conversationWorkbenchStates: {
            ...state.conversationWorkbenchStates,
            [initialConversationId]: {
              ...existing,
              attachments: [...existing.attachments, attachment],
            },
          },
        };
      });
    } else if (canRouteToWorkspaceDraft && initialDraftId) {
      useAppStore.setState((state) => {
        const existing = state.workspaceComposerDrafts[initialDraftId];
        if (!existing) return state;
        return {
          workspaceComposerDrafts: {
            ...state.workspaceComposerDrafts,
            [initialDraftId]: {
              ...existing,
              attachments: [...existing.attachments, attachment],
            },
          },
        };
      });
    }
    if (attachment.inputSource === "pasted_text" && attachment.sourceCharCount) {
      pushToast(
        translateApp("长文本（{count} 个字符）已作为 {name} 附加，将作为消息内容处理。", {
          count: attachment.sourceCharCount.toLocaleString(),
          name: attachment.name,
        }),
        "info",
        4200,
      );
    }
  }

  const uploads = created.filter(attachment => !attachment.contextRef && attachment.status !== "error");
  if (sessionId && uploads.length > 0) {
    void (async () => {
      const ownerConversationId = initialConversationId || (owner?.resolveConversationId
        ? await owner.resolveConversationId() : initialDraftId
        ? await useAppStore.getState().materializeConversationDraft(initialDraftId) : null);
      if (!ownerConversationId) {
        for (const attachment of uploads) patchAttachment(attachment.id, { status: "error", progress: undefined,
          uploadPhase: undefined, error: translateApp("会话尚未创建，附件已保留，可重试。") }, "", attachment);
        return;
      }
      const workspace = conversationWorkspacePath(useAppStore.getState().conversations.find(item => item.id === ownerConversationId)) || initialWorkspaceRoot;
      await Promise.all(uploads.map(async (attachment) => {
        const result = await performUpload(attachment, sessionId, ownerConversationId, workspace);
        if (result) completeUpload(attachment, result, ownerConversationId);
      }));
    })().catch(error => {
      for (const attachment of uploads) patchAttachment(attachment.id, { status: "error", progress: undefined,
        uploadPhase: undefined, error: error instanceof Error ? error.message : String(error) }, initialConversationId, attachment);
    }).finally(() => {
      for (const attachment of created) cancelledUploads.delete(attachment.id);
    });
  }

  return () => {
    for (const attachment of created) cancelComposerUpload(attachment.id);
  };
};

export const uploadComposerFiles = (files: File[], sideConversationId?: string, owner?: CapturedComposerOwner) =>
  uploadComposerInputs(files.map(file => ({ file })), sideConversationId, owner);

export interface IsolatedAttachmentUploadOptions {
  conversationId: string;
  workspaceRoot?: string;
  onAdd: (attachments: ComposerAttachment[]) => void;
  onPatch: (id: string, patch: Partial<ComposerAttachment>) => void;
}

export const cancelIsolatedUpload = (id: string): void => {
  cancelledUploads.add(id);
  activeUploads.get(id)?.abort();
  activeUploads.delete(id);
};

export const composerAttachmentToTransportAndRef = (
  attachment: ComposerAttachment,
): { transport: Record<string, unknown>; ref: MessageAttachmentRef } | null => {
  if (attachment.status !== "ready" || !attachment.attachment) return null;
  const payload = attachment.attachment as Record<string, unknown>;
  const kind = String(payload.kind || (attachment.type.startsWith("image/") ? "image" : "document"));
  return {
    transport: payload,
    ref: {
      id: String(payload.id || attachment.id),
      name: String(payload.file_name || attachment.name),
      kind: kind === "image" ? "image" : kind === "document" ? "document" : "file",
      mediaType: String(payload.media_type || attachment.type),
      sizeBytes: Number(payload.size_bytes || attachment.size || 0),
      artifactId: String(payload.artifact_id || attachment.artifactId || ""),
      docId: String(payload.doc_id || attachment.docId || ""),
      dataUrl: attachment.type.startsWith("image/") ? attachment.dataUrl : undefined,
      inputSource: payload.input_source === "pasted_text" || attachment.inputSource === "pasted_text"
        ? "pasted_text"
        : "upload",
      sourceCharCount: Number(payload.source_char_count ?? attachment.sourceCharCount ?? 0) || undefined,
      sourceImage: normalizeSourceImageMetadata(payload.sourceImage),
    },
  };
};

/**
 * Upload files into a caller-owned draft (such as an inline user-message edit)
 * without mutating the main Composer draft or any other store attachment list.
 */
export const uploadIsolatedFiles = (
  files: File[],
  options: IsolatedAttachmentUploadOptions,
): (() => void) => {
  const sessionId = getWebSocket()?.sessionId?.trim() || "";
  const ownerConversationId = options.conversationId.trim();
  const state = useAppStore.getState();
  const workspace = conversationWorkspacePath(state.conversations.find((item) => item.id === ownerConversationId))
    || options.workspaceRoot
    || state.workingDirectory;

  const created: ComposerAttachment[] = files.map((file) => {
    const isImage = Boolean(file.type.startsWith("image/"));
    const pastedText = getPastedTextMetadata(file);
    const hasSession = Boolean(sessionId && ownerConversationId);
    return {
      id: attachmentId(),
      name: file.name || (isImage ? translateApp("粘贴的图片.png") : translateApp("附件")),
      type: file.type || "application/octet-stream",
      size: file.size ?? 0,
      status: hasSession ? "uploading" : "error",
      progress: hasSession ? 0 : undefined,
      uploadPhase: hasSession ? "uploading" : undefined,
      conversationId: ownerConversationId || undefined,
      workspaceRoot: workspace,
      dataUrl: isImage && typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(file)
        : undefined,
      inputSource: pastedText?.inputSource ?? "upload",
      sourceCharCount: pastedText?.charCount,
      localFile: file,
      ...(!hasSession ? { error: sessionId ? translateApp("会话尚未创建，无法上传附件。") : translateApp("连接已断开，请在重连后上传。") } : {}),
    };
  });

  for (const attachment of created) {
    cancelledUploads.delete(attachment.id);
  }
  options.onAdd(created);

  if (sessionId && ownerConversationId && created.length > 0) {
    void Promise.all(created.map(async (attachment) => {
      if (!attachment.localFile || cancelledUploads.has(attachment.id)) return;
      const controller = new AbortController();
      activeUploads.get(attachment.id)?.abort();
      activeUploads.set(attachment.id, controller);
      try {
        const uploadFile = attachment.localFile.type.startsWith("image/")
          ? await prepareNativeImageFile(attachment.localFile)
          : attachment.localFile;
        const result = await uploadAttachment(
          sessionId,
          ownerConversationId,
          uploadFile,
          {
            signal: controller.signal,
            workspaceRoot: workspace,
            onProgress: (progress, uploadPhase) => {
              if (activeUploads.get(attachment.id) !== controller || cancelledUploads.has(attachment.id)) {
                return;
              }
              options.onPatch(attachment.id, { progress, uploadPhase });
            },
          },
        );
        if (activeUploads.get(attachment.id) !== controller || cancelledUploads.has(attachment.id)) {
          if (result.artifact_id) {
            deleteDraftUploadedAttachment({
              id: attachment.id,
              artifactId: result.artifact_id,
              conversationId: String(result.conversation_id || ownerConversationId || ""),
              workspaceRoot: options.workspaceRoot,
            });
          }
          return;
        }
        activeUploads.delete(attachment.id);
        const actualOwner = String(result.conversation_id || "").trim();
        if (!actualOwner || actualOwner !== ownerConversationId) {
          throw new Error(translateApp("附件所属会话已变化，请重新上传。"));
        }
        options.onPatch(attachment.id, {
          status: "ready",
          progress: 100,
          uploadPhase: undefined,
          conversationId: ownerConversationId,
          artifactId: result.artifact_id,
          docId: result.doc_id,
          attachment: normalizedTransportAttachment(attachment.localFile, result),
          ...(result.source ? {
            remoteSourcePath: result.source.path,
            name: result.source.name,
            type: result.source.mediaType,
            size: result.source.sizeBytes,
          } : {}),
          error: uploadWarning(result),
        });
      } catch (error: unknown) {
        if (activeUploads.get(attachment.id) !== controller) return;
        activeUploads.delete(attachment.id);
        if (controller.signal.aborted || cancelledUploads.has(attachment.id)) return;
        const message = error && typeof error === "object" && "message" in error
          ? String((error as { message?: unknown }).message)
          : translateApp("上传失败");
        options.onPatch(attachment.id, {
          status: "error",
          progress: undefined,
          uploadPhase: undefined,
          error: shortUploadError(message),
        });
      } finally {
        cancelledUploads.delete(attachment.id);
      }
    }));
  }

  return () => {
    for (const attachment of created) cancelIsolatedUpload(attachment.id);
  };
};

export const addPickedComposerAttachments = (picked: DesktopPickedAttachment[]) => {
  const state = useAppStore.getState();
  const inputs: ComposerUploadInput[] = [];
  const folders = [
    ...state.attachments.flatMap(attachment => attachment.contextRef ? [attachment.contextRef] : []),
    ...(state.richDraft ? inlineComposerReferences(state.richDraft) : state.selectedMentions),
  ].filter((reference): reference is FileContextRef & { kind: "folder" } => reference.kind === "folder");
  let rejectedFolder = false;
  for (const item of picked) {
    if (item.kind === "folder") {
      if (window.__MINICODE_RUNTIME__?.remoteHost) { rejectedFolder = true; continue; }
      if (folders.some(folder => workspaceFilePathsEqual(folder.path, item.path, state.workingDirectory))) continue;
      const folder: FileContextRef & { kind: "folder" } = { kind: "folder", name: item.name, path: item.path, workspaceRoot: state.workingDirectory };
      folders.push(folder);
      inputs.push({ folder });
    } else {
      inputs.push({ file: new File([new Uint8Array(item.bytes)], item.name, { type: mediaTypeForPath(item.path), lastModified: item.lastModified }) });
    }
  }
  if (rejectedFolder) pushToast(translateApp("文件夹只能添加到本地会话。"), "error");
  if (inputs.length) return uploadComposerInputs(inputs);
};

export const uploadComposerRemoteFiles = (paths: string[]) => uploadComposerInputs(paths.map(remotePath => ({
  remotePath, name: remotePath.split(/[\\/]/).at(-1)!,
})));

export const findComposerAttachment = (id: string): ComposerAttachment | undefined => {
  const state = useAppStore.getState();
  return composerDraftAttachments(state).find((item) => item.id === id)
    ?? Object.values(state.sideChats).flatMap((thread) => thread.attachments ?? []).find((item) => item.id === id)
    ?? Object.values(state.conversationWorkbenchStates)
      .flatMap(composerDraftAttachments)
      .find((item) => item.id === id)
    ?? Object.values(state.workspaceComposerDrafts).flatMap(composerDraftAttachments).find(item => item.id === id);
};

export const retryComposerAttachment = (id: string): boolean => {
  const state = useAppStore.getState();
  const attachment = findComposerAttachment(id);
  if (!attachment || (!attachment.localFile && !attachment.remoteSourcePath)) return false;
  const sessionId = getWebSocket()?.sessionId?.trim() || "";
  if (!sessionId) {
    patchAttachment(id, {
      status: "error",
      progress: undefined,
      uploadPhase: undefined,
      error: translateApp("连接已断开，请在重连后上传。"),
    }, attachment.conversationId, attachment);
    return false;
  }

  cancelledUploads.delete(id);
  const draftEntry = Object.entries(state.workspaceComposerDrafts).find(([, body]) => composerDraftAttachments(body).some(item => item.id === id));
  const draftId = attachment.draftId || (draftEntry && state.conversationDrafts[draftEntry[0]] ? draftEntry[0] : undefined);
  const savedOwner = Object.entries(state.conversationWorkbenchStates).find(([, body]) => composerDraftAttachments(body).some(item => item.id === id))?.[0]
    ?? Object.values(state.sideChats).find(thread => thread.attachments?.some(item => item.id === id))?.id;
  const initialConversationId = String(attachment.conversationId || savedOwner
    || (!draftId && state.attachments.some(item => item.id === id) ? state.conversationId : "") || "").trim();
  const initialWorkspaceRoot = attachment.workspaceRoot ?? state.workingDirectory;
  void (async () => {
    const owner = initialConversationId || (draftId ? await useAppStore.getState().materializeConversationDraft(draftId) : null);
    if (!owner) return;
    const seed = { ...attachment, draftId };
    const workspace = conversationWorkspacePath(useAppStore.getState().conversations.find(item => item.id === owner)) || initialWorkspaceRoot;
    const result = await performUpload(seed, sessionId, owner, workspace);
    if (!result) return;
    completeUpload(seed, result, owner);
  })().finally(() => cancelledUploads.delete(id));
  return true;
};

export const cancelComposerUpload = (id: string): void => {
  const existing = findComposerAttachment(id);
  activeCaptures.get(id)?.(); activeCaptures.delete(id);
  const state = useAppStore.getState();
  const pending = composerDraftAttachments(state).some((attachment) => attachment.id === id && attachment.status === "uploading")
    || Object.values(state.sideChats).some((thread) => thread.attachments?.some((attachment) => attachment.id === id && attachment.status === "uploading"))
    || Object.values(state.conversationWorkbenchStates).some((workbench) => (
      composerDraftAttachments(workbench).some((attachment) => attachment.id === id && attachment.status === "uploading")
    )) || Object.values(state.workspaceComposerDrafts).some(draft => composerDraftAttachments(draft).some(attachment => attachment.id === id && attachment.status === "uploading"));
  if (pending || activeUploads.has(id)) cancelledUploads.add(id);
  activeUploads.get(id)?.abort();
  activeUploads.delete(id);
  if (existing?.artifactId) {
    deleteDraftUploadedAttachment(existing);
  }
};

export interface CapturedComposerOwner {
  conversationId: string; draftId: string | null; workspaceRoot: string;
  resolveConversationId?: () => Promise<string | null>;
}

export function captureComposerOwner(): CapturedComposerOwner {
  let state = useAppStore.getState();
  if (!state.conversationId && !state.activeConversationDraftId) {
    state.startConversationDraft({ bindWorkspace: Boolean(state.workingDirectory), appMode: state.appMode });
    state = useAppStore.getState();
  }
  return { conversationId: state.conversationId || "", draftId: state.activeConversationDraftId, workspaceRoot: state.workingDirectory };
}

export function reserveComposerAppshot(id: string, target: AppshotTarget, owner: CapturedComposerOwner, cancel: () => void): boolean {
  const state = useAppStore.getState();
  const context = owner.draftId ? state.conversationDrafts[owner.draftId] : undefined;
  const conversationId = owner.conversationId || context?.conversationId || "";
  const attachment: ComposerAttachment = { id, captureId: id, capturePhase: "capturing", name: target.appName,
    type: "image/png", size: 0, status: "uploading", uploadPhase: "processing",
    conversationId: conversationId || undefined, draftId: owner.draftId || undefined, workspaceRoot: owner.workspaceRoot };
  const live = Boolean(conversationId && state.conversationId === conversationId)
    || Boolean(owner.draftId && state.activeConversationDraftId === owner.draftId);
  if (live) state.addAttachment(attachment);
  else if (conversationId && state.conversationWorkbenchStates[conversationId]) {
    useAppStore.setState(current => ({ conversationWorkbenchStates: { ...current.conversationWorkbenchStates,
      [conversationId]: { ...current.conversationWorkbenchStates[conversationId],
        attachments: [...current.conversationWorkbenchStates[conversationId].attachments, attachment] } } }));
  } else if (owner.draftId && state.workspaceComposerDrafts[owner.draftId]) {
    useAppStore.setState(current => ({ workspaceComposerDrafts: { ...current.workspaceComposerDrafts,
      [owner.draftId!]: { ...current.workspaceComposerDrafts[owner.draftId!],
        attachments: [...current.workspaceComposerDrafts[owner.draftId!].attachments, attachment] } } }));
  } else return false;
  activeCaptures.set(id, cancel);
  return true;
}

export function applyComposerAppshotEvent(event: AppshotCaptureEvent) {
  if (!activeCaptures.has(event.id)) return;
  const attachment = findComposerAttachment(event.id);
  if (!attachment) return;
  const owner = attachment.conversationId || "";
  if (event.phase === "permissionRequired") {
    patchAttachment(event.id, { capturePhase: "permissionRequired" }, owner, attachment);
  } else if (event.phase === "metadata" || event.phase === "accessibility") {
    patchAttachment(event.id, { capturePhase: "capturing" }, owner, attachment);
  } else if (event.phase === "screenshot") {
    patchAttachment(event.id, { dataUrl: event.context.imageDataUrl, name: event.context.appName!, capturePhase: "capturing" }, owner, attachment);
  } else if (event.phase === "failed") failComposerAppshot(event.id, event.error);
  else if (event.phase === "abandoned") failComposerAppshot(event.id, translateApp("应用快照已取消。"));
}

export function failComposerAppshot(id: string, reason: string) {
  activeCaptures.delete(id);
  if (cancelledUploads.delete(id)) return;
  const attachment = findComposerAttachment(id);
  if (!attachment) return;
  patchAttachment(id, { status: "error", capturePhase: undefined, uploadPhase: undefined, error: reason }, attachment.conversationId, attachment);
}

export function attachComposerAppshotContext(id: string, context: AppshotContext): ComposerAttachment | null {
  activeCaptures.delete(id);
  if (cancelledUploads.delete(id)) return null;
  const attachment = findComposerAttachment(id);
  if (!attachment) return null;
  const image = Uint8Array.from(atob(context.imageDataUrl.slice("data:image/png;base64,".length)), character => character.charCodeAt(0));
  const localFile = new File([image], context.imageName, { type: "image/png" });
  patchAttachment(id, { localFile, size: localFile.size, dataUrl: context.imageDataUrl, name: context.appName,
    appshotContext: context, capturePhase: undefined, uploadPhase: "uploading", progress: 0 }, attachment.conversationId, attachment);
  return findComposerAttachment(id) ?? null;
}

export async function uploadComposerAttachmentToOwner(id: string, owner: CapturedComposerOwner): Promise<boolean> {
  let attachment = findComposerAttachment(id);
  if (!attachment) return false;
  const conversationId = owner.conversationId || (owner.draftId
    ? await useAppStore.getState().materializeConversationDraft(owner.draftId) : null);
  attachment = findComposerAttachment(id);
  if (!attachment) return false;
  if (!conversationId) { failComposerAppshot(id, "会话尚未创建，附件已保留，可重试。"); return false; }
  const sessionId = getWebSocket()?.sessionId || "";
  if (!sessionId) { failComposerAppshot(id, "连接已断开，附件已保留，可在重连后重试。"); return false; }
  const workspaceRoot = conversationWorkspacePath(useAppStore.getState().conversations.find(item => item.id === conversationId)) || owner.workspaceRoot;
  const result = await performUpload(attachment, sessionId, conversationId, workspaceRoot);
  if (!result) return false;
  completeUpload(attachment, result, conversationId);
  return true;
}

export async function completeComposerAppshot(id: string, context: AppshotContext, owner: CapturedComposerOwner): Promise<boolean> {
  return attachComposerAppshotContext(id, context) ? uploadComposerAttachmentToOwner(id, owner) : false;
}

export const cancelConversationComposerUploads = (conversationId: string): void => {
  const state = useAppStore.getState();
  const attachments = [
    ...(state.conversationId === conversationId ? composerDraftAttachments(state) : []),
    ...(state.conversationWorkbenchStates[conversationId] ? composerDraftAttachments(state.conversationWorkbenchStates[conversationId]) : []),
    ...(state.sideChats[conversationId]?.attachments ?? []),
    ...Object.values(state.workspaceComposerDrafts).flatMap(draft => composerDraftAttachments(draft).filter(attachment => attachment.conversationId === conversationId)),
  ];
  for (const attachment of attachments) cancelComposerUpload(attachment.id);
};
