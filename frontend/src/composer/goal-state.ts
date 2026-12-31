import { useSyncExternalStore } from "react";
import { useAppStore } from "../stores";
import type { ComposerAttachment, ConversationGoal, MessageContextRef } from "../stores/types";
import { toConversationGoal } from "../stores/types";
import type { GoalInfo } from "../protocol/events";
import {
  cleanupGoalAttachmentDirectory,
  materializeGoalAttachments,
  resolveGoalObjectiveFile,
  type GoalImageAttachmentInput,
  type GoalMaterializeResponse,
  type GoalPastedTextAttachmentInput,
} from "../protocol/api";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { getWebSocket } from "../hooks/useWebSocket";
import { pushToast } from "../overlays/ToastContainer";
import { composerWorkspaceKey, emptyComposerDraft } from "../stores/composer-drafts";
import { isComposerConversationDeleted } from "../stores/composer-drafts";
import { workspaceRootsEqual } from "../lib/workspace-path";
import type { Translate } from "../i18n";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { isConversationDraftMaterializing } from "../stores/conversation-drafts";
import { isConversationMessageAwaitingReceipt } from "../chat/send-chat-message";
import { buildContextPayload } from "./context-payload";
import type { RichComposerDocument } from "./rich-composer-document";

export const GOAL_OBJECTIVE_MAX_CHARS = 4000;
const GOAL_OBJECTIVE_FILE_PREFIX = "Read the Codex goal objective file at ";
const GOAL_OBJECTIVE_FILE_SUFFIX = " before continuing.";

export interface GoalEditorState {
  draft: string;
  document?: RichComposerDocument;
  savedObjective: string;
  sourceObjective: string;
  pendingSourceObjective: string | null;
  savedAtMs: number;
  busy: "save" | "status" | "clear" | null;
  loadingObjective?: boolean;
  loadError?: string | null;
}

const editors = new Map<string, GoalEditorState>();
const listeners = new Set<() => void>();
const resolvedObjectiveCache = new Map<string, string>();
const resolvingObjectives = new Map<string, Promise<void>>();
const dismissedResumeGoals = new Map<string, string>();
const RESUMABLE_GOAL_STATUSES = new Set(["paused", "blocked", "usage_limited"]);
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export const isResumableGoalStatus = (status?: string | null): boolean => Boolean(status && RESUMABLE_GOAL_STATUSES.has(status));

const resumableGoalSignature = (goal: ConversationGoal): string => `${goal.id ?? ""}\0${goal.status}\0${goal.text}`;

export const clearThreadGoalResumeConfirmation = (owner: string) => {
  if (!owner) return;
  dismissedResumeGoals.delete(owner);
};

export const needsResumableThreadGoalConfirmation = (owner: string): boolean => {
  if (!owner) return false;
  const state = useAppStore.getState();
  if (!capabilityFeatureEnabled(state.runtimeCapabilities, "goals")) return false;
  if ((state.conversationId || "") !== owner) return false;
  const goal = state.activeGoal;
  if (!goal || !isResumableGoalStatus(goal.status)) return false;
  return dismissedResumeGoals.get(owner) !== resumableGoalSignature(goal);
};

export async function confirmResumableThreadGoal(owner: string, tr: Translate): Promise<void> {
  if (!needsResumableThreadGoalConfirmation(owner)) return;
  const state = useAppStore.getState();
  const goal = state.activeGoal;
  if (!goal || !isResumableGoalStatus(goal.status)) return;
  const signature = resumableGoalSignature(goal);
  const { showConfirm } = await import("../overlays/DialogService");
  // Codex 647747.79f6dafb28.js rU: paused goals use the paused title + Keep paused,
  // other resumable states use the resumable title + Not now.
  const paused = goal.status === "paused";
  const resume = await showConfirm({
    title: paused ? tr("继续已暂停的目标？") : tr("恢复目标？"),
    message: tr("聊天处于空闲状态时，ChatGPT 会继续推进此目标"),
    preview: goal.text,
    confirmLabel: tr("继续目标"),
    cancelLabel: paused ? tr("保持暂停") : tr("以后再说"),
  });
  if (!resume) {
    dismissedResumeGoals.set(owner, signature);
    return;
  }
  dismissedResumeGoals.delete(owner);
  try {
    await updateThreadGoal(owner, "resume");
  } catch (error) {
    pushToast(error instanceof Error ? error.message : tr("保存目标失败"), "error");
  }
}
export const readGoalEditor = (owner: string) => editors.get(owner);
export const updateGoalEditor = (owner: string, patch: Partial<GoalEditorState>) => {
  const existing = editors.get(owner);
  if (!existing) return;
  editors.set(owner, { ...existing, ...patch });
  listeners.forEach(listener => listener());
};
export const useGoalEditor = (owner: string) => useSyncExternalStore(subscribe, () => editors.get(owner));

const resolvedCacheKey = (owner: string, sourceObjective: string) => `${owner}\0${sourceObjective}`;

export const unicodeCharLength = (text: string): number => Array.from(text).length;

export const isGoalObjectiveFileReference = (objective: string): boolean => (
  objective.startsWith(GOAL_OBJECTIVE_FILE_PREFIX)
  && objective.endsWith(GOAL_OBJECTIVE_FILE_SUFFIX)
  && objective.length > GOAL_OBJECTIVE_FILE_PREFIX.length + GOAL_OBJECTIVE_FILE_SUFFIX.length
);

export const cacheResolvedGoalObjective = (owner: string, sourceObjective: string, fullObjective: string) => {
  if (!owner || !sourceObjective) return;
  resolvedObjectiveCache.set(resolvedCacheKey(owner, sourceObjective), fullObjective);
};

export const clearGoalEditorCacheForTests = () => {
  editors.clear();
  resolvedObjectiveCache.clear();
  resolvingObjectives.clear();
  dismissedResumeGoals.clear();
};

export const isGoalImageAttachment = (attachment: ComposerAttachment): boolean => {
  if (attachment.contextRef) return false;
  const mediaType = String(attachment.type || attachment.attachment?.media_type || "").toLowerCase();
  const kind = String(attachment.attachment?.kind || "").toLowerCase();
  return kind === "image" || mediaType.startsWith("image/");
};

export const isGoalPastedTextAttachment = (attachment: ComposerAttachment): boolean => (
  !attachment.contextRef
  && (attachment.inputSource === "pasted_text" || attachment.attachment?.input_source === "pasted_text")
);

export const isGoalConsumableAttachment = (attachment: ComposerAttachment): boolean => (
  isGoalImageAttachment(attachment) || isGoalPastedTextAttachment(attachment)
);

export const isGoalSelectionReference = (ref: MessageContextRef): boolean => (
  ref.kind === "browser_annotation" || (ref.kind === "file" && Boolean(ref.text))
);

const unescapeGoalMarkdownLabel = (label: string): string => label.replace(/\\([\\[\]])/g, "$1");

const expandComposerGoalLinks = (text: string): string => (
  text.replace(/\[((?:\\.|[^\]])+)\]\((?:plugin|app):\/\/(?:\\.|[^)])+\)/g, (_match, label: string) => (
    unescapeGoalMarkdownLabel(label)
  ))
);

const fileToBase64 = async (file: File): Promise<string> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
};

export async function resolveGoalObjectiveForEditor(owner: string, sourceObjective: string): Promise<void> {
  if (!owner || !isGoalObjectiveFileReference(sourceObjective)) return;
  const key = resolvedCacheKey(owner, sourceObjective);
  const cached = resolvedObjectiveCache.get(key);
  if (cached !== undefined) {
    const current = editors.get(owner);
    if (current && current.sourceObjective === sourceObjective && current.loadingObjective) {
      updateGoalEditor(owner, {
        draft: cached,
        savedObjective: cached,
        document: undefined,
        loadingObjective: false,
        loadError: null,
      });
    }
    return;
  }
  const sessionId = getWebSocket()?.sessionId?.trim() || "";
  if (!sessionId) return;
  const existingRequest = resolvingObjectives.get(key);
  if (existingRequest) {
    await existingRequest;
    return;
  }
  const request = (async () => {
    try {
      const response = await resolveGoalObjectiveFile({
        session_id: sessionId,
        conversation_id: owner,
        objective: sourceObjective,
      });
      resolvedObjectiveCache.set(key, response.objective);
      const latestEditor = editors.get(owner);
      const latestGoal = useAppStore.getState().activeGoal;
      const latestOwner = useAppStore.getState().conversationId || "";
      if (
        latestEditor
        && latestEditor.sourceObjective === sourceObjective
        && (latestOwner !== owner || latestGoal?.text === sourceObjective)
      ) {
        updateGoalEditor(owner, {
          draft: response.objective,
          savedObjective: response.objective,
          document: undefined,
          loadingObjective: false,
          loadError: null,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const latestEditor = editors.get(owner);
      if (latestEditor && latestEditor.sourceObjective === sourceObjective) {
        updateGoalEditor(owner, { loadingObjective: false, loadError: message });
      }
      pushToast(message, "error");
    } finally {
      resolvingObjectives.delete(key);
    }
  })();
  resolvingObjectives.set(key, request);
  await request;
}

export async function materializeGoalDraftForOwner({
  owner,
  objective,
  imageAttachments = [],
  pastedTextAttachments = [],
  disconnectedMessage = "连接已断开，无法准备目标附件。",
}: {
  owner: string;
  objective: string;
  imageAttachments?: ComposerAttachment[];
  pastedTextAttachments?: ComposerAttachment[];
  disconnectedMessage?: string;
}): Promise<GoalMaterializeResponse> {
  const needsMaterialization = (
    imageAttachments.length > 0
    || pastedTextAttachments.length > 0
    || unicodeCharLength(objective) > GOAL_OBJECTIVE_MAX_CHARS
  );
  if (!needsMaterialization) {
    return { objective, attachment_directory: null };
  }
  const sessionId = getWebSocket()?.sessionId?.trim() || "";
  if (!sessionId) {
    if (imageAttachments.length > 0 || pastedTextAttachments.length > 0) {
      throw new Error(disconnectedMessage);
    }
    return { objective, attachment_directory: null };
  }

  const imageInputs: GoalImageAttachmentInput[] = await Promise.all(
    imageAttachments.map(async (item): Promise<GoalImageAttachmentInput> => {
      const artifactId = String(item.artifactId || item.attachment?.artifact_id || "").trim();
      const filename = String(item.attachment?.file_name || item.name || "").trim();
      const mediaType = String(item.attachment?.media_type || item.type || "").trim();
      if (artifactId) {
        return {
          artifact_id: artifactId,
          ...(filename ? { filename } : {}),
          ...(mediaType ? { media_type: mediaType } : {}),
        };
      }
      if (item.remoteSourcePath && /^https?:\/\//i.test(item.remoteSourcePath)) {
        return { url: item.remoteSourcePath, ...(filename ? { filename } : {}) };
      }
      if (item.dataUrl?.startsWith("data:")) {
        return {
          data_url: item.dataUrl,
          ...(filename ? { filename } : {}),
          ...(mediaType ? { media_type: mediaType } : {}),
        };
      }
      if (item.localFile) {
        return {
          contents_base64: await fileToBase64(item.localFile),
          ...(filename ? { filename } : {}),
          ...(mediaType ? { media_type: mediaType } : {}),
        };
      }
      throw new Error(`Goal image attachment '${filename || item.id}' is not ready.`);
    }),
  );

  const pastedInputs: GoalPastedTextAttachmentInput[] = await Promise.all(
    pastedTextAttachments.map(async (item): Promise<GoalPastedTextAttachmentInput> => {
      const artifactId = String(item.artifactId || item.attachment?.artifact_id || "").trim();
      const filename = String(item.attachment?.file_name || item.name || "").trim();
      if (artifactId) {
        return {
          artifact_id: artifactId,
          ...(filename ? { filename } : {}),
        };
      }
      if (item.localFile) {
        return {
          content: await item.localFile.text(),
          ...(filename ? { filename } : {}),
        };
      }
      throw new Error(`Goal pasted text attachment '${filename || item.id}' is not ready.`);
    }),
  );

  return await materializeGoalAttachments({
    session_id: sessionId,
    conversation_id: owner,
    objective,
    image_attachments: imageInputs,
    pasted_text_attachments: pastedInputs,
  });
}

export async function bestEffortCleanupGoalDirectory(
  owner: string,
  attachmentDirectory: string | null | undefined,
): Promise<void> {
  const cleanDir = String(attachmentDirectory || "").trim();
  const sessionId = getWebSocket()?.sessionId?.trim() || "";
  if (!cleanDir || !owner || !sessionId) return;
  await cleanupGoalAttachmentDirectory({
    session_id: sessionId,
    conversation_id: owner,
    attachment_directory: cleanDir,
  }).catch(() => undefined);
}

export function enterComposerGoalMode() {
  const owner = useAppStore.getState();
  if (owner.pendingConversationSwitchId || isConversationDraftMaterializing(owner)
    || (owner.conversationId && isConversationMessageAwaitingReceipt(owner.conversationId))) return false;
  if (!capabilityFeatureEnabled(owner.runtimeCapabilities, "goals")) return false;
  useAppStore.setState({ goalMode: true });
  if (owner.agentMode === "plan") void owner.setAgentMode("build");
  return true;
}

export function prepareGoalEditor(owner: string, goal: ConversationGoal) {
  const previous = editors.get(owner);
  if (
    previous
    && previous.sourceObjective === goal.text
    && (previous.loadingObjective || previous.draft !== previous.savedObjective)
  ) {
    return previous;
  }
  if (
    previous
    && previous.sourceObjective !== goal.text
    && previous.draft !== previous.savedObjective
  ) {
    return previous;
  }
  const savedAtMs = goal.updatedAt ? Date.parse(goal.updatedAt) : Date.now();
  if (isGoalObjectiveFileReference(goal.text)) {
    const cached = resolvedObjectiveCache.get(resolvedCacheKey(owner, goal.text));
    if (cached !== undefined) {
      const next: GoalEditorState = {
        draft: cached,
        savedObjective: cached,
        sourceObjective: goal.text,
        pendingSourceObjective: null,
        savedAtMs,
        busy: null,
        loadingObjective: false,
        loadError: null,
      };
      editors.set(owner, next);
      listeners.forEach(listener => listener());
      return next;
    }
    const next: GoalEditorState = {
      draft: "",
      savedObjective: "",
      sourceObjective: goal.text,
      pendingSourceObjective: null,
      savedAtMs,
      busy: null,
      loadingObjective: true,
      loadError: null,
    };
    editors.set(owner, next);
    listeners.forEach(listener => listener());
    void resolveGoalObjectiveForEditor(owner, goal.text);
    return next;
  }

  const next: GoalEditorState = {
    draft: goal.text,
    savedObjective: goal.text,
    sourceObjective: goal.text,
    pendingSourceObjective: null,
    savedAtMs,
    busy: null,
    loadingObjective: false,
    loadError: null,
  };
  editors.set(owner, next);
  listeners.forEach(listener => listener());
  return next;
}

export function toggleGoalEditor(owner: string, goal: ConversationGoal) {
  const state = useAppStore.getState();
  if (!capabilityFeatureEnabled(state.runtimeCapabilities, "goals")) return;
  if (state.rightPanelOpen && state.rightStackTab === "goal") {
    window.dispatchEvent(new CustomEvent("goal:close-editor", { detail: { conversationId: owner } }));
    return;
  }
  prepareGoalEditor(owner, goal);
  state.setRightStackTab("goal");
}

export async function updateThreadGoal(owner: string, action: "set" | "pause" | "resume" | "clear", text?: string,
  status?: "active") {
  const result = await sendClientCommandAwaitResult({ type: "conversation.goal.set", conversation_id: owner,
    action, ...(text === undefined ? {} : { text }), ...(status === undefined ? {} : { status }), source: "frontend.goal" }, "goal");
  if (!commandResultSucceeded(result)) throw new Error(result.message);
  const data = result.data as { goal: GoalInfo; revision: number };
  clearThreadGoalResumeConfirmation(owner);
  useAppStore.getState().setActiveGoal(toConversationGoal(data.goal), owner, data.revision);
  return result;
}

const acceptGoalAttachmentOwner = async (ownerConversationId: string): Promise<boolean> => {
  const ownerId = ownerConversationId.trim();
  const state = useAppStore.getState();
  if (state.conversationId) return state.conversationId === ownerId;
  const draftId = state.activeConversationDraftId;
  if (!draftId || state.conversationDrafts[draftId]?.conversationId !== ownerId) return false;
  return await state.materializeConversationDraft(draftId) === ownerId
    && useAppStore.getState().conversationId === ownerId;
};

export async function submitComposerGoal(tr: Translate) {
  const captured = useAppStore.getState();
  if (!capabilityFeatureEnabled(captured.runtimeCapabilities, "goals")) return;

  const consumableAttachments = captured.attachments.filter(isGoalConsumableAttachment);
  const blockingAttachment = consumableAttachments.find((attachment) => (
    attachment.status !== "ready"
    || (!attachment.attachment && !attachment.dataUrl && !attachment.localFile && !attachment.remoteSourcePath)
  ));
  if (blockingAttachment) {
    const message = blockingAttachment.capturePhase === "permissionRequired"
      ? tr("“{name}”需要系统权限，请完成授权后再发送。", { name: blockingAttachment.name })
      : blockingAttachment.capturePhase === "capturing"
        ? tr("“{name}”仍在截取应用快照，请等待完成后发送。", { name: blockingAttachment.name })
      : blockingAttachment.status === "uploading"
        ? tr("“{name}”仍在上传，请等待完成后发送。", { name: blockingAttachment.name })
      : blockingAttachment.error
        ? `“${blockingAttachment.name}”${blockingAttachment.error}`
        : tr("“{name}”上传失败，请移除或重试后发送。", { name: blockingAttachment.name });
    pushToast(message, "warning", 3500);
    return;
  }

  const attachmentMissingOwner = consumableAttachments.find((attachment) => (
    Boolean(attachment.attachment) && !String(attachment.conversationId || "").trim()
  ));
  if (attachmentMissingOwner) {
    pushToast(tr("“{name}”没有绑定会话，请重新上传。", { name: attachmentMissingOwner.name }), "error", 4200);
    return;
  }

  const attachmentOwners = new Set(
    consumableAttachments
      .map((attachment) => String(attachment.conversationId || "").trim())
      .filter(Boolean),
  );
  if (attachmentOwners.size > 1) {
    pushToast(tr("这些附件来自不同会话，请移除后在同一会话重新上传。"), "error", 4500);
    return;
  }
  const attachmentConversationId = [...attachmentOwners][0] || "";
  const currentConversationId = String(captured.conversationId || "").trim();
  if (
    attachmentConversationId
    && currentConversationId
    && attachmentConversationId !== currentConversationId
  ) {
    pushToast(tr("附件属于另一个会话，请切回附件所在会话后发送。"), "warning", 4500);
    return;
  }
  if (
    attachmentConversationId
    && !currentConversationId
    && !await acceptGoalAttachmentOwner(attachmentConversationId)
  ) {
    pushToast(tr("附件已绑定到另一个会话，请切回该会话后发送。"), "warning", 4500);
    return;
  }

  const selectionRefs = captured.selectedMentions.filter(isGoalSelectionReference);
  const expandedDraft = expandComposerGoalLinks(captured.draft).trim();
  const selectionPayload = selectionRefs.length > 0 ? await buildContextPayload(selectionRefs) : "";
  const objectiveText = [expandedDraft, selectionPayload].filter(Boolean).join("\n\n").trim();

  const imageAttachments = consumableAttachments.filter(isGoalImageAttachment);
  const pastedTextAttachments = consumableAttachments.filter(isGoalPastedTextAttachment);
  if (!objectiveText && imageAttachments.length === 0 && pastedTextAttachments.length === 0) return;

  const owner = attachmentConversationId
    || useAppStore.getState().conversationId
    || await useAppStore.getState().ensureComposerConversation();
  if (!owner) return;

  if (
    captured.activeGoal
    && (
      captured.activeGoal.text !== objectiveText
      || imageAttachments.length > 0
      || pastedTextAttachments.length > 0
    )
  ) {
    const { showConfirm } = await import("../overlays/DialogService");
    const preview = objectiveText || consumableAttachments.map(item => item.name).join(", ");
    if (!await showConfirm({
      title: tr("替换当前目标？"),
      message: tr("此操作会保留聊天，并用当前输入内容替换已保存的目标。"),
      preview,
      confirmLabel: tr("替换目标"),
      cancelLabel: tr("取消"),
    })) return;
  }

  let materialized: GoalMaterializeResponse | null = null;
  try {
    const needsMaterialization = (
      imageAttachments.length > 0
      || pastedTextAttachments.length > 0
      || unicodeCharLength(objectiveText) > GOAL_OBJECTIVE_MAX_CHARS
    );
    if (needsMaterialization) {
      materialized = await materializeGoalDraftForOwner({
        owner,
        objective: objectiveText,
        imageAttachments,
        pastedTextAttachments,
        disconnectedMessage: tr("连接已断开，无法准备目标附件。"),
      });
    }
    if (isComposerConversationDeleted(owner)) {
      throw new Error(tr("会话已删除，目标未保存。"));
    }
    const targetObjective = materialized?.objective ?? objectiveText;
    await updateThreadGoal(owner, "set", targetObjective, "active");
    materialized = null;

    const consumedAttachmentIds = new Set(consumableAttachments.map(item => item.id));
    const consumedSelectionKeys = new Set(selectionRefs);
    const pruneSlot = <T extends { draft: string; richDraft?: RichComposerDocument; goalMode?: boolean; attachments: ComposerAttachment[]; selectedMentions: typeof captured.selectedMentions }>(
      slot: T,
    ): Partial<T> => {
      const nextAttachments = slot.attachments.filter((item) => {
        if (!consumedAttachmentIds.has(item.id)) return true;
        if (item.dataUrl?.startsWith("blob:")) URL.revokeObjectURL?.(item.dataUrl);
        return false;
      });
      const nextMentions = slot.selectedMentions.filter((ref) => !consumedSelectionKeys.has(ref));
      return {
        ...(slot.draft === captured.draft && slot.goalMode ? { draft: "", richDraft: undefined, goalMode: false } : {}),
        ...(nextAttachments.length !== slot.attachments.length ? { attachments: nextAttachments } : {}),
        ...(nextMentions.length !== slot.selectedMentions.length ? { selectedMentions: nextMentions } : {}),
      } as Partial<T>;
    };

    useAppStore.setState(state => {
      const liveMatchesOwner = state.conversationId === owner && (
        Boolean(captured.activeConversationDraftId)
        || workspaceRootsEqual(state.workingDirectory, captured.workingDirectory)
      );
      if (liveMatchesOwner) {
        const patch = pruneSlot(state);
        return Object.keys(patch).length > 0 ? patch : {};
      }
      const workbench = state.conversationWorkbenchStates[owner];
      if (workbench) {
        const patch = pruneSlot(workbench);
        if (Object.keys(patch).length > 0) {
          return {
            conversationWorkbenchStates: {
              ...state.conversationWorkbenchStates,
              [owner]: { ...workbench, ...patch },
            },
          };
        }
      }
      const key = captured.activeConversationDraftId || composerWorkspaceKey(captured.workingDirectory);
      const workspace = state.workspaceComposerDrafts[key];
      if (!captured.conversationId && workspace) {
        const patch = pruneSlot(workspace);
        if (Object.keys(patch).length > 0) {
          return {
            workspaceComposerDrafts: {
              ...state.workspaceComposerDrafts,
              [key]: { ...workspace, ...patch },
            },
          };
        }
      }
      return {};
    });
    window.dispatchEvent(new Event("composer:focus"));
  } finally {
    if (materialized?.attachment_directory) {
      await bestEffortCleanupGoalDirectory(owner, materialized.attachment_directory);
    }
  }
}

export const resetWorkspaceComposerGoalDraft = emptyComposerDraft;
