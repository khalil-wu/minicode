import { getWebSocket } from "../../hooks/useWebSocket";
import { saveBlobFile } from "../../lib/save-blob";
import { pushToast } from "../../overlays/ToastContainer";
import { fetchArtifactOriginal, fetchAttachmentOriginal, uploadAttachment } from "../../protocol/api";
import { useAppStore } from "../../stores";
import type { MessageAttachmentRef } from "../../stores/types";
import { conversationWorkspacePath } from "../../stores/shared-helpers";
import { emptyConversationWorkbenchState } from "../../stores/ui-slice";
import { uploadComposerFiles, type CapturedComposerOwner } from "../../composer/uploads";
import { sendChatMessage } from "../../chat/send-chat-message";
import { openLocalFilePreview, openArtifactPreview, openWorkspaceFilePreview } from "../../chat/open-attachment-preview";
import type { ImagePreviewItem } from "./image-preview-state";

export interface ImageCommentEntry {
  id: string;
  x: number;
  y: number;
  text: string;
}

export function formatImageCommentsPrompt(comments: ImageCommentEntry[], extraPrompt = ""): string {
  if (comments.length === 0) return extraPrompt.trim();
  const clampPercent = (value: number) => `${(100 * Math.min(Math.max(value, 0), 1)).toFixed(1)}%`;
  const lines = comments.map(
    (comment, index) => `${index + 1}. (x: ${clampPercent(comment.x)}, y: ${clampPercent(comment.y)}) ${comment.text.trim()}`,
  );
  const trimmedExtra = extraPrompt.trim();
  if (trimmedExtra) {
    lines.push("", trimmedExtra);
  }
  return lines.join("\n");
}

export function suggestedImageFilename(item: Pick<ImagePreviewItem, "downloadFilename" | "alt" | "title" | "src">): string {
  const raw = (item.downloadFilename || item.title || item.alt || "image").trim();
  if (/\.(?:png|jpe?g|webp|gif|bmp|svg|ico|tiff?|avif)$/i.test(raw)) return raw;
  const extMatch = item.src && !item.src.startsWith("data:")
    ? item.src.split(/[?#]/, 1)[0].match(/\.([a-z0-9]{2,5})$/i)?.[1]
    : undefined;
  return `${raw || "image"}.${extMatch || "png"}`;
}

export type ImageDownloadOutcome = "saved" | "cancelled" | "failed";

export function dataUrlToBlob(dataUrl: string): Blob | null {
  const trimmed = dataUrl.trim();
  const match = /^data:([^;,]+)?((?:;[^;,=]+=[^;,]*)*)(;base64)?,(.*)$/is.exec(trimmed);
  if (!match) return null;
  const mimeType = (match[1] || "application/octet-stream").trim();
  const isBase64 = Boolean(match[3]);
  const rawPayload = match[4] ?? "";
  try {
    if (isBase64) {
      const normalized = rawPayload.replace(/\s+/g, "");
      const binary = atob(normalized);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
      }
      return new Blob([bytes], { type: mimeType });
    }
    const decoded = decodeURIComponent(rawPayload);
    return new Blob([new TextEncoder().encode(decoded)], { type: mimeType });
  } catch {
    return null;
  }
}

export async function fetchPreviewImageBlob(src: string, signal?: AbortSignal): Promise<Blob | null> {
  const trimmed = src.trim();
  if (!trimmed || signal?.aborted) return null;
  try {
    const response = signal ? await fetch(trimmed, { signal }) : await fetch(trimmed);
    if (signal?.aborted) return null;
    if (response.ok) return await response.blob();
    return null;
  } catch (error) {
    if (signal?.aborted) return null;
    if (/^data:/i.test(trimmed)) {
      const parsed = dataUrlToBlob(trimmed);
      if (parsed) return parsed;
    }
    throw error;
  }
}

function extractArtifactIdFromItem(
  item: Pick<ImagePreviewItem, "artifactId" | "attachmentId" | "source" | "src">,
): string {
  const explicit = item.artifactId?.trim() || item.attachmentId?.trim();
  if (explicit) return explicit;
  if (!item.src) return "";
  try {
    const parsed = new URL(item.src, "http://localhost");
    const isInternalPath = /^\/api\/(?:artifacts|attachments)\b/.test(parsed.pathname);
    if (isInternalPath || item.source === "artifact" || item.source === "attachment") {
      return parsed.searchParams.get("artifact_id")?.trim() || "";
    }
    return "";
  } catch {
    return "";
  }
}

export async function convertImageBlobToPng(blob: Blob): Promise<Blob> {
  const mimeType = blob.type.trim().toLowerCase().split(";", 1)[0];
  if (mimeType === "image/png") return blob;
  if (typeof createImageBitmap !== "function") {
    throw new Error("Could not decode image for clipboard copy");
  }
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    if (!context) {
      throw new Error("Could not create image clipboard canvas");
    }
    context.drawImage(bitmap, 0, 0);
    const pngBlob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, "image/png");
    });
    if (!pngBlob) {
      throw new Error("Could not encode image for clipboard copy");
    }
    return pngBlob;
  } finally {
    bitmap.close();
  }
}

export async function fetchPreviewImageBlobForItem(
  item: ImagePreviewItem,
  context?: { sessionId?: string; conversationId?: string; signal?: AbortSignal },
): Promise<Blob | null> {
  if (context?.signal?.aborted) return null;
  if (item.src) {
    try {
      const direct = await fetchPreviewImageBlob(item.src, context?.signal);
      if (context?.signal?.aborted) return null;
      if (direct) return direct;
    } catch {
      if (context?.signal?.aborted) return null;
      // Fall through to authenticated owner/session/artifact refresh when available.
    }
  }
  const artifactId = extractArtifactIdFromItem(item);
  const sessionId = (context?.sessionId ?? getWebSocket()?.sessionId ?? "").trim();
  const conversationId = (
    context?.conversationId
    ?? item.conversationId
    ?? useAppStore.getState().conversationId
    ?? ""
  ).trim();
  if (!sessionId || !conversationId || !artifactId) return null;
  try {
    const refreshed = item.source === "artifact"
      ? await fetchArtifactOriginal(sessionId, conversationId, artifactId)
      : await fetchAttachmentOriginal(sessionId, conversationId, artifactId);
    if (context?.signal?.aborted) return null;
    return refreshed;
  } catch {
    return null;
  }
}

export async function downloadImageItem(item: ImagePreviewItem): Promise<ImageDownloadOutcome> {
  if (item.onDownload) {
    try {
      const customResult = await item.onDownload();
      return (customResult as unknown) === false ? "cancelled" : "saved";
    } catch (error) {
      console.warn("Failed to download image", error);
      pushToast("无法下载图片", "error", 3200);
      return "failed";
    }
  }
  try {
    const blob = await fetchPreviewImageBlobForItem(item);
    if (!blob) {
      pushToast("无法下载图片", "error", 3200);
      return "failed";
    }
    const saved = await saveBlobFile(blob, suggestedImageFilename(item));
    return saved ? "saved" : "cancelled";
  } catch (error) {
    console.warn("Failed to download image", error);
    pushToast("无法下载图片", "error", 3200);
    return "failed";
  }
}

export function openPreviewItemInSidePanel(item: ImagePreviewItem): boolean {
  const state = useAppStore.getState();
  const conversationId = item.conversationId ?? state.conversationId ?? undefined;
  if (item.filePath) {
    const ok = openWorkspaceFilePreview({
      path: item.filePath,
      name: item.title || item.alt,
      conversationId,
      workspaceRoot: item.workspaceRoot,
      isPreview: true,
    });
    if (ok) {
      if (!useAppStore.getState().rightPanelOpen) state.toggleRightPanel();
      return true;
    }
  }
  if (item.artifactId && item.source === "artifact" && conversationId) {
    const ok = openArtifactPreview({
      artifactId: item.artifactId,
      name: item.title || item.alt,
      summary: item.alt,
      mediaType: item.mediaType || "image/png",
      kind: "image",
      conversationId,
    });
    if (ok) {
      if (!useAppStore.getState().rightPanelOpen) state.toggleRightPanel();
      return true;
    }
  }
  if (item.src) {
    const ok = openLocalFilePreview({
      id: item.artifactId || item.attachmentId || item.id,
      name: suggestedImageFilename(item),
      mediaType: item.mediaType || "image/png",
      kind: "image",
      url: item.src,
      conversationId,
    });
    if (ok) {
      if (!useAppStore.getState().rightPanelOpen) state.toggleRightPanel();
      return true;
    }
  }
  return false;
}

export interface CapturedImagePreviewOwner {
  sideConversationId?: string;
  composerOwner: CapturedComposerOwner;
}

function resolveCapturedConversationId(
  state: ReturnType<typeof useAppStore.getState>,
  owner: CapturedImagePreviewOwner,
): string {
  const explicit = owner.composerOwner.conversationId.trim();
  if (explicit) return explicit;
  const draftId = owner.composerOwner.draftId;
  return draftId ? String(state.conversationDrafts[draftId]?.conversationId || "").trim() : "";
}

function isCapturedOwnerLive(
  state: ReturnType<typeof useAppStore.getState>,
  owner: CapturedImagePreviewOwner,
): boolean {
  if (owner.sideConversationId) return false;
  const ownerConvId = resolveCapturedConversationId(state, owner);
  const ownerDraftId = owner.composerOwner.draftId;
  if (ownerConvId && state.conversationId === ownerConvId) return true;
  if (ownerDraftId && state.activeConversationDraftId === ownerDraftId) return true;
  return !ownerConvId && !ownerDraftId && !state.conversationId && !state.activeConversationDraftId;
}

export function captureImagePreviewOwner(
  item: Pick<ImagePreviewItem, "conversationId" | "workspaceRoot">,
): CapturedImagePreviewOwner {
  const state = useAppStore.getState();
  const explicitConversationId = item.conversationId?.trim() || "";
  const sideThread = explicitConversationId ? state.sideChats[explicitConversationId] : undefined;
  if (sideThread) {
    return {
      sideConversationId: explicitConversationId,
      composerOwner: {
        conversationId: explicitConversationId,
        draftId: null,
        workspaceRoot: sideThread.workspaceRoot || item.workspaceRoot || state.workingDirectory,
      },
    };
  }
  const liveConversationId = String(state.conversationId || "").trim();
  const ownerConversationId = explicitConversationId || liveConversationId;
  const draftId = !explicitConversationId && !liveConversationId
    ? state.activeConversationDraftId
    : ownerConversationId && liveConversationId === ownerConversationId
      ? state.activeConversationDraftId
      : null;
  const workspaceRoot = conversationWorkspacePath(
    state.conversations.find((itemConv) => itemConv.id === ownerConversationId),
  ) || item.workspaceRoot || state.workingDirectory;
  return {
    composerOwner: {
      conversationId: ownerConversationId,
      draftId,
      workspaceRoot,
    },
  };
}

function isCapturedOwnerReachable(owner: CapturedImagePreviewOwner): boolean {
  const state = useAppStore.getState();
  if (owner.sideConversationId) {
    return Boolean(state.sideChats[owner.sideConversationId]);
  }
  if (isCapturedOwnerLive(state, owner)) return true;
  const ownerConvId = resolveCapturedConversationId(state, owner);
  if (
    ownerConvId
    && (
      state.conversationWorkbenchStates[ownerConvId]
      || state.conversations.some((item) => item.id === ownerConvId)
    )
  ) {
    return true;
  }
  const ownerDraftId = owner.composerOwner.draftId;
  return Boolean(ownerDraftId && state.workspaceComposerDrafts[ownerDraftId]);
}

function appendDraftTextToOwner(owner: CapturedImagePreviewOwner, addition: string): boolean {
  const trimmedAddition = addition.trim();
  if (!trimmedAddition) return true;
  const combine = (existingText: string) => {
    const existing = existingText.trim();
    return existing ? `${existing}\n\n${trimmedAddition}` : trimmedAddition;
  };
  const state = useAppStore.getState();
  if (owner.sideConversationId) {
    const thread = state.sideChats[owner.sideConversationId];
    if (!thread) return false;
    useAppStore.setState((current) => {
      const currentThread = current.sideChats[owner.sideConversationId!];
      if (!currentThread) return current;
      return {
        sideChats: {
          ...current.sideChats,
          [owner.sideConversationId!]: {
            ...currentThread,
            draft: combine(currentThread.draft || ""),
          },
        },
      };
    });
    return true;
  }
  if (isCapturedOwnerLive(state, owner)) {
    state.setDraft(combine(state.draft));
    return true;
  }
  const ownerConvId = resolveCapturedConversationId(state, owner);
  if (
    ownerConvId
    && (
      state.conversationWorkbenchStates[ownerConvId]
      || state.conversations.some((item) => item.id === ownerConvId)
    )
  ) {
    useAppStore.setState((current) => {
      const existingWorkbench = current.conversationWorkbenchStates[ownerConvId];
      if (!existingWorkbench && !current.conversations.some((item) => item.id === ownerConvId)) {
        return current;
      }
      const target = existingWorkbench ?? emptyConversationWorkbenchState();
      return {
        conversationWorkbenchStates: {
          ...current.conversationWorkbenchStates,
          [ownerConvId]: {
            ...target,
            draft: combine(target.draft),
            richDraft: undefined,
          },
        },
      };
    });
    return true;
  }
  const ownerDraftId = owner.composerOwner.draftId;
  if (ownerDraftId && state.workspaceComposerDrafts[ownerDraftId]) {
    useAppStore.setState((current) => {
      const existingDraft = current.workspaceComposerDrafts[ownerDraftId];
      if (!existingDraft) return current;
      return {
        workspaceComposerDrafts: {
          ...current.workspaceComposerDrafts,
          [ownerDraftId]: {
            ...existingDraft,
            draft: combine(existingDraft.draft),
            richDraft: undefined,
          },
        },
      };
    });
    return true;
  }
  return false;
}

export function attachAnnotatedPngToComposer(
  blob: Blob,
  item: Pick<ImagePreviewItem, "downloadFilename" | "alt" | "title" | "src" | "conversationId" | "workspaceRoot">,
  promptText = "",
  options?: { owner?: CapturedImagePreviewOwner; signal?: AbortSignal },
): boolean {
  if (options?.signal?.aborted) return false;
  const owner = options?.owner ?? captureImagePreviewOwner(item);
  if (!isCapturedOwnerReachable(owner)) return false;
  const base = suggestedImageFilename(item).replace(/\.[^.]+$/, "") || "image";
  const blobType = blob.type.toLowerCase();
  const ext = blobType === "image/jpeg" || blobType === "image/jpg"
    ? "jpg"
    : blobType === "image/webp"
      ? "webp"
      : "png";
  const mime = blobType === "image/jpeg" || blobType === "image/jpg"
    ? "image/jpeg"
    : blobType === "image/webp"
      ? "image/webp"
      : "image/png";
  const filename = `${base}-markup.${ext}`;
  const file = new File([blob], filename, { type: mime });
  if (promptText.trim() && !appendDraftTextToOwner(owner, promptText)) {
    return false;
  }
  if (options?.signal?.aborted) return false;
  uploadComposerFiles([file], owner.sideConversationId, owner.composerOwner);
  pushToast("标注图片已添加到输入框。", "success", 2400);
  return true;
}

export async function submitImageCommentsToConversation(
  item: ImagePreviewItem,
  comments: ImageCommentEntry[],
  options?: { signal?: AbortSignal; owner?: CapturedImagePreviewOwner },
): Promise<{ ok: boolean; sentImmediately: boolean }> {
  if (comments.length === 0 || options?.signal?.aborted) {
    return { ok: false, sentImmediately: false };
  }
  const prompt = formatImageCommentsPrompt(comments);
  const state = useAppStore.getState();
  const ws = getWebSocket();
  const capturedOwner = options?.owner ?? captureImagePreviewOwner(item);
  const sessionId = ws?.sessionId?.trim() || "";
  const conversationId = capturedOwner.composerOwner.conversationId;
  const workspaceRoot = capturedOwner.composerOwner.workspaceRoot;
  const wasConnectedAtStart = Boolean(ws && sessionId && state.isConnected && conversationId);

  const requiresSourceImage = Boolean(item.src?.trim() || item.artifactId?.trim() || item.attachmentId?.trim());
  const sourceBlob = requiresSourceImage
    ? await fetchPreviewImageBlobForItem(item, { sessionId, conversationId, signal: options?.signal })
    : null;
  if (options?.signal?.aborted) {
    return { ok: false, sentImmediately: false };
  }
  const resolvedMime = sourceBlob?.type || (item.mediaType?.startsWith("image/") ? item.mediaType : "");
  const validImageBlob = sourceBlob && resolvedMime.startsWith("image/") ? sourceBlob : null;
  if (requiresSourceImage && !validImageBlob) {
    pushToast("无法获取原图，评论未发送，请重试。", "error", 3600);
    return { ok: false, sentImmediately: false };
  }

  const fallbackToComposer = () => {
    if (options?.signal?.aborted || !isCapturedOwnerReachable(capturedOwner)) {
      return { ok: false, sentImmediately: false };
    }
    if (!appendDraftTextToOwner(capturedOwner, prompt)) {
      return { ok: false, sentImmediately: false };
    }
    if (validImageBlob) {
      const file = new File([validImageBlob], suggestedImageFilename(item), { type: resolvedMime || validImageBlob.type });
      uploadComposerFiles([file], capturedOwner.sideConversationId, capturedOwner.composerOwner);
    }
    pushToast("评论已填入输入框。", "info", 2400);
    return { ok: true, sentImmediately: false };
  };

  if (!wasConnectedAtStart || !ws) {
    return fallbackToComposer();
  }

  try {
    const transportAttachments: Record<string, unknown>[] = [];
    const attachmentRefs: MessageAttachmentRef[] = [];
    if (validImageBlob) {
      const filename = suggestedImageFilename(item);
      const file = new File([validImageBlob], filename, { type: resolvedMime || validImageBlob.type });
      const uploaded = await uploadAttachment(
        sessionId,
        conversationId,
        file,
        options?.signal ? { workspaceRoot, signal: options.signal } : { workspaceRoot },
      );
      if (options?.signal?.aborted) {
        return { ok: false, sentImmediately: false };
      }
      const record = uploaded.attachment ?? {};
      const artifactId = String(record.artifact_id || "").trim();
      transportAttachments.push(record);
      attachmentRefs.push({
        id: item.attachmentId || item.id,
        name: filename,
        kind: "image",
        mediaType: resolvedMime || validImageBlob.type,
        sizeBytes: file.size,
        artifactId: artifactId || undefined,
      });
    }
    if (options?.signal?.aborted) {
      return { ok: false, sentImmediately: false };
    }
    const ok = await sendChatMessage({
      transport: ws,
      displayContent: prompt,
      backendContent: prompt,
      attachments: transportAttachments,
      attachmentRefs,
      conversationId,
      allowWhileStreaming: true,
      busyBehavior: "queue",
      awaitAdmission: true,
    });
    if (options?.signal?.aborted) {
      return { ok: false, sentImmediately: false };
    }
    if (!ok) {
      pushToast("发送图片评论失败。", "error", 3200);
      return { ok: false, sentImmediately: false };
    }
    return { ok: true, sentImmediately: true };
  } catch (error) {
    if (options?.signal?.aborted) {
      return { ok: false, sentImmediately: false };
    }
    pushToast(error instanceof Error ? error.message : "发送图片评论失败。", "error", 3200);
    return { ok: false, sentImmediately: false };
  }
}
