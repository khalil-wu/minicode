import { getWebSocket } from "../hooks/useWebSocket";
import { normalizeSourceImageMetadata } from "../components/image-preview/image-preview-source-metadata";
import { pushToast } from "../overlays/ToastContainer";
import type { CommandResultEvent, UserMessageCommand, UserMessageQueueUpdatedEvent } from "../protocol/events";
import { toBackendPermissionMode } from "../protocol/permissions";
import { notifyOfficialAccountsChanged } from "../protocol/official-agents";
import { useAppStore } from "../stores";
import { isComposerConversationDeleted } from "../stores/composer-drafts";
import type { AgentMode, ChatMessage, ComposerQuote, MessageAttachmentRef, MessageContextRef } from "../stores/types";
import { hasRuntimePendingUserAction, hasRuntimePendingUserActionForConversation } from "../lib/runtime-session";
import { hasLocalPendingPromptForConversation } from "../lib/pending-prompts";
import { normalizeAgentErrorMessage } from "./error-messages";
import { conversationWorkspacePath, uniqueMessageId, updateMessagesForConversation } from "../stores/shared-helpers";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { parseRuntimeSlashInput } from "../lib/runtime-commands";
import { CommandNotSentError, CommandRejectedError, clientCommandIsAwaitingReceipt, commandResultSucceeded, notifyClientCommandReceived, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { adoptGeneratedConversation } from "./conversation-adoption";
import { captureSteerTurnId } from "../lib/steer-command";
import { submitQueuedMessageEdit } from "../composer/queued-message-edit";
import { reconcileRetainedInputOutcome } from "../composer/retained-composer-inputs";
import { normalizeMessageSource } from "./transcript-hydration";
import { currentSettingsHost } from "../protocol/settings-host";
import { normalizeUserMessageFormat, readLocalUserMessageFormat, saveLocalUserMessageFormat, type LocalUserMessageFormat } from "./local-user-message-formats";
import { getLostWorktreeBlockReason } from "./WorktreeRestoreBanner";
import {
  buildParentChatBoundaryInstruction,
  getSideChatParentBoundary,
} from "../lib/thread-references";
import { translateApp } from "../i18n";
import { confirmResumableThreadGoal, needsResumableThreadGoalConfirmation } from "../composer/goal-state";
import { runtime } from "../desktop/runtime";
import {
  hasVisualizationStateForThread,
  readVisualizationPassiveContext,
  type VisualizationPassiveContext,
  type VisualizationUntrustedAttachment,
} from "./visualizations/visualization-state-projection";

export interface SendChatMessageOptions {
  /** Captured session transport and live source ownership for app actions. */
  transport?: NonNullable<ReturnType<typeof getWebSocket>>;
  signal?: AbortSignal;
  active?: () => boolean;
  queuedEdit?: import("../stores/composer-drafts").QueuedMessageEdit;
  asyncRequestId?: string;
  displayContent?: string;
  backendContent?: string;
  untrustedAppMessage?: UserMessageCommand["untrusted_app_message"];
  mcpAppModelContextAttachments?: UserMessageCommand["mcp_app_model_context_attachments"];
  executionHostId?: string;
  passiveContext?: VisualizationPassiveContext;
  attachments?: Record<string, unknown>[];
  attachmentRefs?: MessageAttachmentRef[];
  conversationId?: string;
  primaryFile?: string;
  agentMode?: AgentMode;
  codeReview?: import("../protocol/code-review-types").CodeReviewScope;
  contextRefs?: MessageContextRef[];
  quotedMessage?: ComposerQuote | null;
  allowWhileStreaming?: boolean;
  busyBehavior?: "queue" | "steer";
  expectedTurnId?: string | null;
  skipLocalAppend?: boolean;
  assistantMessageId?: string;
  userMessageId?: string;
  retryFromMessageId?: string;
  turnTrigger?: "edit_user_message";
  userMessageFormat?: LocalUserMessageFormat;
  awaitAdmission?: boolean;
  onAdmission?: (event: CommandResultEvent) => void;
  /** The captured input has been durably admitted or entered the turn queue. */
  onModelAccepted?: () => void;
  onSubmitted?: () => void;
  onReceived?: () => void;
  onRejected?: (reason?: string) => void;
  onConversationCreated?: (conversationId: string) => void;
}

const PENDING_INPUT_TTL_MS = 120_000;
const MAX_PENDING_INPUTS = 128;

const pendingInputs = new Map<string, Parameters<typeof appendLocalUserTurn>[0] & {
  workspaceRoot: string;
  queueUpdate?: UserMessageQueueUpdatedEvent;
  onAdmission?: SendChatMessageOptions["onAdmission"];
  onRejected?: (reason: string) => void;
  onModelAccepted?: () => void;
}>();
const pendingInputTimers = new Map<string, ReturnType<typeof setTimeout>>();

const clearPendingInput = (commandId: string): void => {
  const timer = pendingInputTimers.get(commandId);
  if (timer !== undefined) {
    clearTimeout(timer);
    pendingInputTimers.delete(commandId);
  }
  pendingInputs.delete(commandId);
};

const schedulePendingInputExpiry = (commandId: string, ttlMs = PENDING_INPUT_TTL_MS): void => {
  const existing = pendingInputTimers.get(commandId);
  if (existing !== undefined) clearTimeout(existing);
  const timer = setTimeout(() => {
    pendingInputTimers.delete(commandId);
    pendingInputs.delete(commandId);
  }, ttlMs);
  (timer as unknown as { unref?: () => void })?.unref?.();
  pendingInputTimers.set(commandId, timer);
};

const registerPendingInput = (
  commandId: string,
  entry: Parameters<typeof appendLocalUserTurn>[0] & {
    workspaceRoot: string;
    queueUpdate?: UserMessageQueueUpdatedEvent;
    onAdmission?: SendChatMessageOptions["onAdmission"];
    onRejected?: (reason: string) => void;
    onModelAccepted?: () => void;
  },
): void => {
  clearPendingInput(commandId);
  while (pendingInputs.size >= MAX_PENDING_INPUTS) {
    const oldestKey = pendingInputs.keys().next().value;
    if (!oldestKey) break;
    clearPendingInput(oldestKey);
  }
  pendingInputs.set(commandId, entry);
  schedulePendingInputExpiry(commandId);
};

export const resetPendingUserMessagesForTests = () => {
  for (const timer of pendingInputTimers.values()) clearTimeout(timer);
  pendingInputTimers.clear();
  pendingInputs.clear();
};
export const discardPendingUserMessagesForConversation = (conversationId: string): void => {
  for (const [id, input] of pendingInputs) {
    if (input.conversationId === conversationId) clearPendingInput(id);
  }
};
export const isConversationMessageAwaitingReceipt = (conversationId: string): boolean =>
  [...pendingInputs].some(([id, input]) => input.conversationId === conversationId && clientCommandIsAwaitingReceipt(id));

const addSystemNotice = (content: string, conversationId?: string) => {
  useAppStore.getState().upsertSystemMessage(
    uniqueMessageId("send-error"),
    content,
    conversationId ? { conversationId } : undefined,
  );
};

const updateUserDeliveryStatus = (
  conversationId: string | undefined,
  userMessageId: string,
  deliveryStatus: ChatMessage["deliveryStatus"],
) => {
  if (!userMessageId || !deliveryStatus) return;
  useAppStore.setState((state) => updateMessagesForConversation(
    state,
    conversationId || undefined,
    (messages) => {
      let changed = false;
      const next = messages.map((message) => {
        if (message.id !== userMessageId || message.deliveryStatus === deliveryStatus) return message;
        changed = true;
        return { ...message, deliveryStatus };
      });
      return changed ? next : messages;
    },
  ));
};

const isAttachmentRef = (value: unknown): value is MessageAttachmentRef => {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<MessageAttachmentRef>;
  return Boolean(item.id && item.name && item.mediaType);
};

export const attachmentRefFromPayload = (payload: Record<string, unknown>): MessageAttachmentRef | null => {
  const name = String(payload.file_name ?? payload.name ?? "").trim();
  const artifactId = String(payload.artifact_id ?? payload.artifactId ?? "").trim();
  if (!name || !artifactId) return null;
  const mediaType = String(payload.media_type ?? payload.mediaType ?? "application/octet-stream");
  const kind = String(payload.kind ?? (mediaType.startsWith("image/") ? "image" : "document"));
  return {
    id: String(payload.id ?? artifactId),
    name,
    kind: kind === "image" ? "image" : kind === "document" ? "document" : "file",
    mediaType,
    sizeBytes: Number(payload.size_bytes ?? payload.sizeBytes ?? 0),
    artifactId,
    docId: String(payload.doc_id ?? payload.docId ?? ""),
    dataUrl: typeof payload.dataUrl === "string" ? payload.dataUrl : undefined,
    inputSource: payload.input_source === "pasted_text" || payload.inputSource === "pasted_text"
      ? "pasted_text"
      : "upload",
    sourceCharCount: Number(payload.source_char_count ?? payload.sourceCharCount ?? 0) || undefined,
    sourceImage: normalizeSourceImageMetadata(payload.sourceImage),
  };
};

const durableAttachmentRef = (attachment: MessageAttachmentRef): MessageAttachmentRef => {
  if (!attachment.artifactId || !attachment.dataUrl?.startsWith("blob:")) return attachment;
  const durable = { ...attachment };
  delete durable.dataUrl;
  return durable;
};

const attachmentTransportRef = (payload: Record<string, unknown>): Record<string, unknown> => {
  const mediaType = String(payload.media_type ?? payload.mediaType ?? "application/octet-stream");
  return {
    id: String(payload.id ?? ""),
    kind: String(payload.kind ?? (mediaType.startsWith("image/") ? "image" : "document")),
    file_name: String(payload.file_name ?? payload.name ?? ""),
    media_type: mediaType,
    artifact_id: String(payload.artifact_id ?? payload.artifactId ?? ""),
    doc_id: String(payload.doc_id ?? payload.docId ?? ""),
    size_bytes: Number(payload.size_bytes ?? payload.sizeBytes ?? 0),
    title: String(payload.title ?? ""),
    summary: String(payload.summary ?? ""),
    parse_error: String(payload.parse_error ?? ""),
    input_source: String(payload.input_source ?? payload.inputSource ?? ""),
    source_char_count: Number(payload.source_char_count ?? payload.sourceCharCount ?? 0),
    sourceImage: normalizeSourceImageMetadata(payload.sourceImage),
  };
};

const appendLocalUserTurn = ({
  asyncRequestId,
  content,
  backendContent,
  codeReview,
  messageSource,
  quotedMessage,
  conversationId,
  contextRefs,
  attachmentRefs,
  assistantMessageId,
  userMessageId,
  userMessageFormat,
  retryFromMessageId,
  queued,
  includeAssistant = true,
  deliveryStatus,
}: {
  asyncRequestId?: string;
  content: string;
  backendContent: string;
  codeReview?: import("../protocol/code-review-types").CodeReviewScope;
  messageSource?: ChatMessage["messageSource"];
  quotedMessage?: ComposerQuote | null;
  conversationId?: string;
  contextRefs: MessageContextRef[];
  attachmentRefs: MessageAttachmentRef[];
  assistantMessageId: string;
  userMessageId: string;
  userMessageFormat?: LocalUserMessageFormat;
  retryFromMessageId?: string;
  queued: boolean;
  includeAssistant?: boolean;
  deliveryStatus?: ChatMessage["deliveryStatus"];
}) => {
  useAppStore.setState((state) => {
    const targetId = conversationId || state.conversationId || undefined;
    const currentMessages = targetId && state.sideChats[targetId] ? state.sideChats[targetId].messages
      : targetId && targetId !== state.conversationId ? state.conversationMessages[targetId] ?? [] : state.messages;
    // Restore may already have hydrated the durable admission before its reply
    // is replayed. Stable input identity must never append it a second time.
    const retryIndex = retryFromMessageId ? currentMessages.findIndex(message => message.id === retryFromMessageId) : -1;
    const retainedMessages = retryIndex >= 0 ? currentMessages.slice(0, retryIndex) : currentMessages;
    const retainedQueue = retryIndex >= 0 ? currentMessages.slice(retryIndex).filter(message => message.queueState === "queued") : [];
    const existingUser = retainedMessages.find(message => message.id === userMessageId);
    const existingAssistant = retainedMessages.find(message => message.id === assistantMessageId);
    if (existingUser && (!includeAssistant || (existingAssistant && (existingUser.queueState === "queued") === queued))) return state;
    const timestamp = Date.now();
    const userMessage: ChatMessage = {
      id: userMessageId,
      role: "user",
      asyncRequestId,
      content,
      backendContent,
      codeReview,
      messageSource,
      ...(userMessageFormat ? { localComposerFormat: userMessageFormat } : {}),
      quotedMessage: quotedMessage ? { ...quotedMessage } : null,
      contextRefs,
      attachmentRefs,
      artifacts: [],
      timestamp,
      ...(queued ? { queueState: "queued" as const, queueMessageId: assistantMessageId } : {}),
      ...(deliveryStatus ? { deliveryStatus } : {}),
    };
    const assistantMessage: ChatMessage = {
      id: assistantMessageId,
      role: "assistant",
      content: "",
      blocks: [],
      artifacts: [],
      timestamp,
      isStreaming: includeAssistant && !queued,
      ...(queued ? { queueState: "queued" as const, queueMessageId: assistantMessageId } : {}),
    };
    const insertInput = (): ChatMessage[] => {
      if (existingUser) {
        const updated = retainedMessages.map(message => message.id === userMessageId ? { ...message,
          queueState: queued ? "queued" as const : undefined, queueMessageId: queued ? assistantMessageId : undefined,
          ...(deliveryStatus ? { deliveryStatus } : {}),
        } : message);
        return existingAssistant ? [...updated, ...retainedQueue] : [...updated, assistantMessage, ...retainedQueue];
      }
      if (!includeAssistant) return [...retainedMessages, userMessage, ...retainedQueue];
      const assistantIndex = retainedMessages.findIndex(message => message.id === assistantMessageId);
      return assistantIndex < 0 ? [...retainedMessages, userMessage, assistantMessage, ...retainedQueue]
        : [...retainedMessages.slice(0, assistantIndex), userMessage, ...retainedMessages.slice(assistantIndex), ...retainedQueue];
    };

    if (targetId && state.sideChats[targetId]) {
      const thread = state.sideChats[targetId];
      const messages = insertInput();
      return {
        sideChats: {
          ...state.sideChats,
          [targetId]: {
            ...thread,
            isStreaming: queued ? thread.isStreaming : messages.some(message => message.isStreaming || message.isThinkingStreaming),
            messages,
          },
        },
      };
    }

    if (!targetId || targetId === state.conversationId) {
      const nextMessages = insertInput();
      return {
        messages: nextMessages,
        isStreaming: queued ? state.isStreaming : nextMessages.some(message => message.isStreaming || message.isThinkingStreaming),
        ...(state.conversationId
          ? {
              conversationMessages: {
                ...state.conversationMessages,
                [state.conversationId]: nextMessages,
              },
              conversationStreaming: {
                ...state.conversationStreaming,
                [state.conversationId]: queued ? state.conversationStreaming[state.conversationId] ?? state.isStreaming : nextMessages.some(message => message.isStreaming || message.isThinkingStreaming),
              },
            }
          : {}),
      };
    }

    const nextMessages = insertInput();
    return {
      conversationMessages: {
        ...state.conversationMessages,
        [targetId]: nextMessages,
      },
      conversationStreaming: {
        ...state.conversationStreaming,
        [targetId]: queued ? state.conversationStreaming[targetId] ?? false : nextMessages.some(message => message.isStreaming || message.isThinkingStreaming),
      },
    };
  });
};

const conversationSwitchBlockReason = (conversationId?: string): string | null => {
  const state = useAppStore.getState();
  if (!state.pendingConversationSwitchId) return null;
  if (!conversationId || conversationId === state.pendingConversationSwitchId) {
    return translateApp("正在切换会话，请等待加载完成后发送。");
  }
  return null;
};

const getPreSendGuardReason = (
  conversationId: string | undefined,
  options?: { allowWhileStreaming?: boolean; isRetry?: boolean },
): string | null => {
  const switchReason = conversationSwitchBlockReason(conversationId);
  if (switchReason) return switchReason;
  const state = useAppStore.getState();
  if (!state.composerDraftsReady) return translateApp("正在恢复输入草稿，请等待完成后发送。");
  const targetConversationId = conversationId ?? state.conversationId
    ?? (state.activeConversationDraftId ? undefined : state.runtimeSession?.active_conversation_id ?? undefined);
  if (targetConversationId && isComposerConversationDeleted(targetConversationId)) {
    return "";
  }
  const lostWorktreeReason = getLostWorktreeBlockReason(targetConversationId);
  if (lostWorktreeReason) return lostWorktreeReason;
  if (!options?.allowWhileStreaming && !options?.isRetry) {
    return getChatSendBlockReason(conversationId);
  }
  return null;
};

export const getChatSendBlockReason = (conversationId?: string): string | null => {
  const switchReason = conversationSwitchBlockReason(conversationId);
  if (switchReason) return switchReason;
  const state = useAppStore.getState();
  if (!state.composerDraftsReady) return translateApp("正在恢复输入草稿，请等待完成后发送。");
  const targetConversationId = conversationId ?? state.conversationId
    ?? (state.activeConversationDraftId ? undefined : state.runtimeSession?.active_conversation_id ?? undefined);
  if (
    hasLocalPendingPromptForConversation(
      [
        state.pendingApproval,
        ...state.approvalQueue,
        state.pendingDiffReview,
        ...state.diffReviewQueue,
        state.pendingAskUser,
        ...state.askUserQueue,
      ],
      targetConversationId,
    )
  ) {
    return translateApp("请先处理待确认的授权或问题。");
  }
  const hasRuntimePending = targetConversationId
    ? hasRuntimePendingUserActionForConversation(state.runtimeSession, targetConversationId)
    : hasRuntimePendingUserAction(state.runtimeSession);
  if (hasRuntimePending) {
    return translateApp("请先处理待确认的授权或问题。");
  }
  const targetStreaming = conversationId
    ? conversationId === state.conversationId
      ? state.isStreaming
      : state.sideChats[conversationId]?.isStreaming ?? state.conversationStreaming[conversationId] ?? false
    : state.isStreaming;
  if (targetStreaming) {
    return translateApp("当前对话仍在运行，请等待完成或先停止；你也可以在新对话中继续。");
  }
  const lostWorktreeReason = getLostWorktreeBlockReason(targetConversationId);
  if (lostWorktreeReason) {
    return lostWorktreeReason;
  }
  return null;
};

export const sendChatMessage = (options: SendChatMessageOptions): boolean | Promise<boolean> => {
  options.signal?.throwIfAborted();
  if (options.active?.() === false) return false;
  if (options.queuedEdit && !options.queuedEdit.completed) return submitQueuedMessageEdit(options);
  const isRetryEntry = Boolean(options.retryFromMessageId?.trim());
  const preSendReason = getPreSendGuardReason(options.conversationId, {
    allowWhileStreaming: options.allowWhileStreaming,
    isRetry: isRetryEntry,
  });
  if (preSendReason !== null) {
    if (preSendReason) pushToast(preSendReason, "warning");
    return false;
  }
  const before = useAppStore.getState();
  if (!(options.backendContent ?? options.displayContent ?? "").trim() && !(options.attachments?.length)) return false;
  // Preserve the user's original target through permission waits and durable
  // replay. Callers preparing async context supply the value captured earlier.
  const capturedOptions = Object.hasOwn(options, "expectedTurnId") ? options : {
    ...options,
    expectedTurnId: options.allowWhileStreaming && options.busyBehavior === "steer"
      ? captureSteerTurnId(before, options.conversationId) : undefined,
  };
  if (capturedOptions.expectedTurnId === null) {
    pushToast(translateApp("当前任务尚未提供回合标识，无法引导；请稍后重试。"), "warning");
    return false;
  }
  if (!options.conversationId && !before.conversationId) {
    const draftId = before.activeConversationDraftId ?? before.startConversationDraft({ bindWorkspace: Boolean(before.workingDirectory), appMode: before.appMode });
    return before.materializeConversationDraft(draftId).then(owner => {
      if (!owner) return false;
      options.onConversationCreated?.(owner);
      return sendConfirmedChatMessage({ ...capturedOptions, conversationId: owner });
    });
  }
  const conversationId = options.conversationId || before.conversationId || "";
  const shouldCheckResumableGoal = Boolean(
    conversationId
    && !options.retryFromMessageId
    && !options.skipLocalAppend
    && !options.allowWhileStreaming
    && !options.untrustedAppMessage
    && !parseRuntimeSlashInput(options.backendContent ?? options.displayContent ?? "")
    && needsResumableThreadGoalConfirmation(conversationId),
  );
  const change = before.pendingPermissionModeChanges[conversationId];
  if (!change && !shouldCheckResumableGoal) return sendConfirmedChatMessage(capturedOptions);
  if (!change && shouldCheckResumableGoal) {
    return (async () => {
      await confirmResumableThreadGoal(conversationId, translateApp);
      options.signal?.throwIfAborted();
      if (options.active?.() === false) return false;
      return sendConfirmedChatMessage({ ...capturedOptions, conversationId: conversationId || undefined });
    })();
  }
  const conversation = before.conversations.find((item) => item.id === conversationId);
  const workspaceRoot = conversationId === (before.conversationId || "")
    ? before.workingDirectory
    : before.sideChats[conversationId]?.workspaceRoot || conversationWorkspacePath(conversation);
  if (!workspaceRootsEqual(change.workspaceRoot, workspaceRoot)) return false;

  return (async () => {
    let pending = change;
    while (pending) {
      if (!await pending.confirmation) return false;
      pending = useAppStore.getState().pendingPermissionModeChanges[conversationId];
      if (pending && !workspaceRootsEqual(pending.workspaceRoot, workspaceRoot)) return false;
    }
    const current = useAppStore.getState();
    const owner = current.conversations.find((item) => item.id === conversationId);
    const sideOwner = current.sideChats[conversationId];
    if (conversationId === (current.conversationId || "")) {
      if (!workspaceRootsEqual(current.workingDirectory, workspaceRoot)) return false;
    } else if ((!owner && !sideOwner)
      || !workspaceRootsEqual(sideOwner?.workspaceRoot || conversationWorkspacePath(owner), workspaceRoot)) {
      return false;
    }
    if (shouldCheckResumableGoal) {
      await confirmResumableThreadGoal(conversationId, translateApp);
      options.signal?.throwIfAborted();
      if (options.active?.() === false) return false;
    }
    return sendConfirmedChatMessage({ ...capturedOptions, conversationId: conversationId || undefined });
  })();
};

const resolveVisualizationHostId = (options: Pick<SendChatMessageOptions, "executionHostId">): string => {
  if (typeof options.executionHostId === "string" && options.executionHostId) {
    return options.executionHostId;
  }
  const remoteHostId = typeof runtime === "function" ? runtime()?.remoteHost?.id : undefined;
  return typeof remoteHostId === "string" && remoteHostId ? remoteHostId : "local";
};

const sendConfirmedChatMessage = (options: SendChatMessageOptions): boolean | Promise<boolean> => {
  const visualizationHostId = resolveVisualizationHostId(options);
  const state = useAppStore.getState();
  const targetConversationId = options.conversationId || state.conversationId || "";
  const ws = options.transport ?? getWebSocket();
  const sessionId = typeof ws?.sessionId === "string" ? ws.sessionId : "";
  const shouldReadPassiveContext = (
    options.passiveContext === undefined
    && Boolean(targetConversationId)
    && Boolean(sessionId)
    && typeof hasVisualizationStateForThread === "function"
    && hasVisualizationStateForThread(visualizationHostId, targetConversationId)
  );
  const needsUserMessageFormat = options.userMessageFormat != null || Boolean(options.retryFromMessageId);
  if (!needsUserMessageFormat && !shouldReadPassiveContext) return dispatchChatMessage(options);
  const hostId = needsUserMessageFormat ? currentSettingsHost().id : "";
  const userMessageId = needsUserMessageFormat
    ? (options.userMessageId || (options.skipLocalAppend && !options.awaitAdmission ? "" : uniqueMessageId("u")))
    : options.userMessageId;
  return (async () => {
    let format = options.userMessageFormat;
    if (needsUserMessageFormat) {
      // VvpR.J preserves the original editor format; Oo9D.bv reads an existing
      // input's record without inventing a format when that record is absent.
      const resolvedFormat = options.userMessageFormat
        ?? await readLocalUserMessageFormat(hostId, options.retryFromMessageId!).catch(() => null);
      await saveLocalUserMessageFormat(hostId, userMessageId || "", resolvedFormat);
      format = resolvedFormat ?? undefined;
    }
    let passiveContext = options.passiveContext;
    if (shouldReadPassiveContext && typeof readVisualizationPassiveContext === "function") {
      const untrustedAttachments: VisualizationUntrustedAttachment[] | undefined = options.mcpAppModelContextAttachments
        ?.flatMap(attachment => attachment.untrusted === true
          ? [{ untrusted: true as const, id: attachment.id, structuredContent: attachment.structuredContent }]
          : []);
      passiveContext = await readVisualizationPassiveContext(
        { sessionId, displayHostId: visualizationHostId, displayThreadId: targetConversationId },
        untrustedAttachments,
        options.signal,
      ).catch(() => undefined);
    }
    options.signal?.throwIfAborted();
    if (options.active?.() === false) return false;
    return dispatchChatMessage({
      ...options,
      ...(needsUserMessageFormat ? { userMessageId, userMessageFormat: format } : {}),
      executionHostId: visualizationHostId,
      ...(passiveContext !== undefined ? { passiveContext } : {}),
    });
  })();
};

const dispatchChatMessage = ({
  transport,
  signal,
  active,
  asyncRequestId,
  displayContent,
  backendContent,
  untrustedAppMessage,
  mcpAppModelContextAttachments,
  executionHostId,
  passiveContext,
  attachments = [],
  attachmentRefs = [],
  conversationId,
  primaryFile,
  agentMode,
  codeReview,
  contextRefs = [],
  quotedMessage = null,
  allowWhileStreaming = false,
  busyBehavior = "queue",
  expectedTurnId,
  skipLocalAppend = false,
  assistantMessageId: requestedAssistantMessageId,
  userMessageId: requestedUserMessageId,
  userMessageFormat,
  retryFromMessageId,
  turnTrigger,
  awaitAdmission = false,
  onAdmission,
  onModelAccepted,
  onSubmitted,
  onReceived,
  onRejected,
}: SendChatMessageOptions): boolean | Promise<boolean> => {
  signal?.throwIfAborted();
  if (active?.() === false) return false;
  // Permission confirmation can outlive a later navigation request.
  const switchReason = conversationSwitchBlockReason(conversationId);
  if (switchReason) {
    pushToast(switchReason, "warning");
    return false;
  }
  const state = useAppStore.getState();
  const sideChatBoundary = conversationId && state.sideChats[conversationId]
    ? getSideChatParentBoundary(conversationId)
    : null;
  const sideChatPrefix = sideChatBoundary && (state.sideChats[conversationId!]?.messages?.length ?? 0) === 0
    ? buildParentChatBoundaryInstruction(sideChatBoundary)
    : "";
  const rawSubmitted = backendContent ?? displayContent ?? "";
  const submittedContent = sideChatPrefix ? `${sideChatPrefix}\n\n${rawSubmitted}`.trim() : rawSubmitted;
  const contentForBackend = contextRefs.some(ref => ref.kind === "diff_comment") ? submittedContent : submittedContent.trim();
  const contentForDisplay = (displayContent ?? backendContent ?? "").trim();

  const isRetry = Boolean(retryFromMessageId?.trim());
  const guardReason = getPreSendGuardReason(conversationId, { allowWhileStreaming, isRetry });
  if (guardReason !== null) {
    if (guardReason) pushToast(guardReason, "warning");
    return false;
  }
  const targetStreaming = conversationId
    ? conversationId === state.conversationId
      ? state.isStreaming
      : state.sideChats[conversationId]?.isStreaming ?? state.conversationStreaming[conversationId] ?? false
    : state.isStreaming;
  const steering = busyBehavior === "steer" && expectedTurnId != null;
  const queued = !isRetry && allowWhileStreaming && (targetStreaming || steering);
  const displayAttachmentRefs = (attachmentRefs.length > 0
    ? attachmentRefs
    : attachments
        .map(attachmentRefFromPayload)
        .filter((item): item is MessageAttachmentRef => item != null && isAttachmentRef(item)))
    .map(durableAttachmentRef);
  const transportAttachments = attachments.map(attachmentTransportRef);

  const ws = transport ?? getWebSocket();
  if (!ws) {
    const reason = translateApp("尚未连接 MiniCode，请稍后再试。");
    pushToast(reason, "warning");
    return false;
  }

  const targetConversationId = conversationId || state.conversationId || "";
  if (targetConversationId && isComposerConversationDeleted(targetConversationId)) return false;
  const lostWorktreeReason = getLostWorktreeBlockReason(targetConversationId);
  if (lostWorktreeReason) {
    pushToast(lostWorktreeReason, "warning", 5000);
    return false;
  }
  const targetConversation = targetConversationId
    ? state.conversations.find((item) => item.id === targetConversationId)
    : undefined;
  const isMainConversation = !targetConversationId || targetConversationId === state.conversationId;
  const targetWorkspaceRoot = state.sideChats[targetConversationId]?.workspaceRoot || conversationWorkspacePath(targetConversation);
  const targetPrimaryFile = primaryFile || (isMainConversation && targetWorkspaceRoot ? state.activeTabPath : undefined);
  const targetPermissionMode = !targetConversationId
    ? state.permissionMode
    : undefined;
  // Newly created side chats can be absent from the main-only inventory.
  // Without an owned mode projection, let the server use its durable mode.
  const targetAgentMode = agentMode ?? (isMainConversation ? state.agentMode
    : state.conversationWorkbenchStates[targetConversationId]?.agentMode ?? targetConversation?.agentMode);

  const assistantMessageId = requestedAssistantMessageId
    || (skipLocalAppend && !awaitAdmission ? "" : uniqueMessageId("a"));
  const userMessageId = requestedUserMessageId
    || (skipLocalAppend && !awaitAdmission ? "" : uniqueMessageId("u"));

  // A manual right-panel tab selection locks auto-routing for the rest of the
  // current interaction. A new user turn should re-enable auto-routing (so the
  // next diff/preview can open) instead of staying locked forever.
  if (!targetConversationId || targetConversationId === state.conversationId) {
    useAppStore.getState().setRightStackTabLocked(false);
  }

  const resolvedExecutionHostId = resolveVisualizationHostId({ executionHostId });
  const command: UserMessageCommand & {
    client_command_id: string;
    execution_host_id?: string;
    passive_context?: VisualizationPassiveContext;
  } = {
    type: "user_message",
    client_command_id: uniqueMessageId("cmd"),
    content: contentForBackend,
    display_content: contentForDisplay,
    ...(userMessageFormat ? { user_message_format: userMessageFormat } : {}),
    context_refs: contextRefs.map((ref) => ({ ...ref })),
    quoted_message: quotedMessage ? { ...quotedMessage } : null,
    ...(asyncRequestId ? { async_request_id: asyncRequestId } : {}),
    ...(targetWorkspaceRoot ? { workspace_root: targetWorkspaceRoot } : {}),
    ...(targetPrimaryFile ? { primary_file: targetPrimaryFile } : {}),
    ...(isMainConversation && targetWorkspaceRoot && state.activeTabPath ? { active_tab_path: state.activeTabPath } : {}),
    ...(targetPermissionMode ? { permission_mode: toBackendPermissionMode(targetPermissionMode) } : {}),
    ...(codeReview ? { code_review: codeReview } : targetAgentMode ? { agent_mode: targetAgentMode } : {}),
    ...(targetConversationId ? { conversation_id: targetConversationId } : {}),
    ...(transportAttachments.length > 0 ? { attachments: transportAttachments } : {}),
    ...(untrustedAppMessage !== undefined ? { untrusted_app_message: untrustedAppMessage } : {}),
    ...(mcpAppModelContextAttachments !== undefined ? { mcp_app_model_context_attachments: mcpAppModelContextAttachments } : {}),
    ...(passiveContext !== undefined ? { passive_context: passiveContext } : {}),
    ...(passiveContext !== undefined || resolvedExecutionHostId !== "local"
      ? { execution_host_id: resolvedExecutionHostId }
      : {}),
    ...(contextRefs.some((ref) => ref.kind === "skill" && ref.path)
      ? {
          skills: contextRefs
            .filter((ref): ref is Extract<MessageContextRef, { kind: "skill" }> => ref.kind === "skill")
            .filter((ref) => Boolean(ref.path))
            .map((ref) => ({ name: ref.name, path: String(ref.path) })),
        }
      : {}),
    ...(contextRefs.some((ref) => ref.kind === "plugin")
      ? {
          plugins: contextRefs
            .filter((ref): ref is Extract<MessageContextRef, { kind: "plugin" }> => ref.kind === "plugin")
            .map((ref) => ({ config_name: ref.configName, path: ref.path })),
        }
      : {}),
    ...(assistantMessageId ? { assistant_message_id: assistantMessageId } : {}),
    ...(userMessageId ? { user_message_id: userMessageId } : {}),
    ...(retryFromMessageId ? { retry_from_message_id: retryFromMessageId } : {}),
    ...(turnTrigger ? { turn_trigger: turnTrigger } : {}),
    ...(!isRetry && allowWhileStreaming ? { queue_if_busy: true } : {}),
    ...(queued ? { streaming_behavior: steering ? "steer" : "follow_up" } : {}),
    ...(steering ? { expected_turn_id: expectedTurnId } : {}),
  };

  // The event reducer survives a UI wait timeout. Both paths can observe the
  // same receipt, but the captured draft has exactly one definitive outcome.
  let outcomeDelivered = false;
  let modelAccepted = false;
  const acceptModelInput = () => {
    if (modelAccepted || outcomeDelivered) return;
    modelAccepted = true;
    onModelAccepted?.();
  };
  const submittingSessionId = ws.sessionId;
  const acceptInput = (event: CommandResultEvent) => {
    if (outcomeDelivered) return;
    if (event.data?.official_account_verified === true && event.data.admitted === true
      && targetConversationId && event.data.conversation_id === targetConversationId
      && submittingSessionId && getWebSocket()?.sessionId === submittingSessionId) {
      notifyOfficialAccountsChanged();
    }
    onAdmission?.(event);
    if (event.data?.admitted === true || event.data?.queued === true) acceptModelInput();
    outcomeDelivered = true;
  };
  const rejectInput = (reason: string) => {
    if (outcomeDelivered || modelAccepted) return;
    outcomeDelivered = true;
    onRejected?.(reason);
  };

  if (!skipLocalAppend && !isRetry) {
    appendLocalUserTurn({
      asyncRequestId,
      content: contentForDisplay,
      backendContent: contentForBackend,
      quotedMessage,
      conversationId,
      contextRefs,
      attachmentRefs: displayAttachmentRefs,
      codeReview,
      assistantMessageId,
      userMessageId,
      userMessageFormat,
      retryFromMessageId,
      queued,
      includeAssistant: !awaitAdmission,
      ...(awaitAdmission ? { deliveryStatus: "sending" as const } : {}),
    });
    if (!queued && targetConversationId && assistantMessageId) {
      useAppStore.getState().flushPendingProviderProgress(targetConversationId, assistantMessageId);
    }
  }

  try {
    if (awaitAdmission || (isRetry && !skipLocalAppend)) registerPendingInput(command.client_command_id!, {
      content: contentForDisplay, backendContent: contentForBackend, quotedMessage, codeReview, asyncRequestId,
      conversationId: targetConversationId, contextRefs, attachmentRefs: displayAttachmentRefs,
      assistantMessageId, userMessageId, userMessageFormat, retryFromMessageId, queued: isRetry ? false : queued,
      workspaceRoot: state.workingDirectory,
      onAdmission: acceptInput, onRejected: rejectInput, onModelAccepted: acceptModelInput,
    });
    if (awaitAdmission) {
      let received = false;
      let locallySubmitted = false;
      const admission = sendClientCommandAwaitResult(command, "user_message", { silent: true, sender: ws.send, onSubmitted: () => {
        locallySubmitted = true;
        onSubmitted?.();
      }, onReceived: () => {
        received = true;
        onReceived?.();
      } });
      return admission.then(event => {
        handleUserMessageAdmission(event);
        if (commandResultSucceeded(event) && (event.data?.admitted === true || event.data?.queued === true
          || event.data?.native_completion === "completed")) {
          clearPendingInput(command.client_command_id);
          acceptInput(event);
          return true;
        }
        const cancelled = event.data?.cancelled === true;
        if (event.data?.native_completion === "unknown"
          || (!cancelled && commandResultSucceeded(event) && event.data?.admitted !== false)) {
          if (modelAccepted) {
            clearPendingInput(command.client_command_id);
            return true;
          }
          if (!useAppStore.getState().isConnected) {
            clearPendingInput(command.client_command_id);
          } else {
            schedulePendingInputExpiry(command.client_command_id);
          }
          pushToast(received ? translateApp("消息已保存，准入结果尚未确认；等待会话恢复原记录。")
            : locallySubmitted && !skipLocalAppend ? translateApp("消息接收尚未确认，原消息已保留在会话中。请先核对会话再重试。")
              : translateApp("消息接收尚未确认，输入已保留。请先核对会话再重试。"), "warning", 6000);
          return false;
        }
        clearPendingInput(command.client_command_id);
        const reason = event.message || (cancelled ? translateApp("用户已取消本次发送，输入已保留。") : translateApp("消息未被后端接收，输入已保留。"));
        rejectInput(reason);
        const current = useAppStore.getState();
        const owner = !targetConversationId && current.messages.some(message => message.id === assistantMessageId)
          ? current.conversationId || undefined
          : typeof event.data?.conversation_id === "string" ? event.data.conversation_id : targetConversationId;
        updateUserDeliveryStatus(owner || targetConversationId || current.conversationId || undefined, userMessageId, "failed");
        if (assistantMessageId && current.getVisibleMessages(owner || undefined).some(message => message.id === assistantMessageId)) {
          current.finishStreaming(owner || undefined, undefined, cancelled ? "interrupted" : "failed", assistantMessageId,
            reason, true, undefined, cancelled ? String(event.data?.reason || "user_interrupted") : "admission_rejected");
        } else if (!cancelled && received && !skipLocalAppend && !isRetry) {
          addSystemNotice(reason, owner || undefined);
        }
        if (!cancelled && !(skipLocalAppend && parseRuntimeSlashInput(contentForBackend)?.command === "/compact")) {
          pushToast(reason, event.level === "warning" ? "warning" : "error");
        }
        return false;
      }, error => {
        if (modelAccepted) {
          clearPendingInput(command.client_command_id);
          return true;
        }
        if (error instanceof CommandNotSentError || error instanceof CommandRejectedError) {
          clearPendingInput(command.client_command_id);
          rejectInput(error.message);
          updateUserDeliveryStatus(targetConversationId || undefined, userMessageId, "failed");
        } else if (!useAppStore.getState().isConnected) {
          clearPendingInput(command.client_command_id);
        } else {
          // A local wait timeout is neither a transport rejection nor a model
          // admission result. Keep the original owner until its late receipt
          // arrives so that it can settle the retained draft exactly once.
          schedulePendingInputExpiry(command.client_command_id);
        }
        const unconfirmed = locallySubmitted && !skipLocalAppend ? translateApp("消息接收尚未确认，原消息已保留在会话中。重连后请先核对会话再重试。")
          : translateApp("消息接收尚未确认，输入已保留。重连后请先核对会话再重试。");
        pushToast(received ? translateApp("消息已保存，处理结果尚未确认；重连后恢复原记录。")
          : `${unconfirmed}${error instanceof Error ? ` ${error.message}` : ""}`, "warning", 6000);
        return false;
      });
    }
    if (!ws.send(command)) {
      throw new Error("Backend connection is not ready yet.");
    }
    onSubmitted?.();
    return true;
  } catch (err) {
    clearPendingInput(command.client_command_id!);
    const message = normalizeAgentErrorMessage(err instanceof Error ? err.message : translateApp("消息发送失败。"));
    const ownerForCleanup = targetConversationId || conversationId || undefined;
    updateUserDeliveryStatus(ownerForCleanup, userMessageId, "failed");
    if (!isRetry) useAppStore.getState().removeEmptyStreamingAssistant(ownerForCleanup, assistantMessageId);
    if (!queued && !isRetry && assistantMessageId) {
      useAppStore.getState().finishStreaming(ownerForCleanup, undefined, "failed", assistantMessageId, message);
    }
    addSystemNotice(translateApp("错误：{message}", { message }), targetConversationId);
    pushToast(message, "error");
    return false;
  }
};

const publicUserInputPresentation = (input: NonNullable<UserMessageQueueUpdatedEvent["input"]>) => {
  const userMessageFormat = normalizeUserMessageFormat(input.user_message_format);
  return {
    content: input.display_content ?? input.content,
    backendContent: input.content,
    codeReview: input.code_review,
    ...(userMessageFormat ? { userMessageFormat } : {}),
    messageSource: normalizeMessageSource(input.metadata),
  };
};

const appendAdmittedInput = (input: Parameters<typeof appendLocalUserTurn>[0] & { workspaceRoot: string }, owner: string, queued: boolean, started = false) => {
  const state = useAppStore.getState();
  const firstForeground = !input.conversationId && !state.conversationId
    && workspaceRootsEqual(state.workingDirectory, input.workspaceRoot);
  if (firstForeground) {
    const owned = state.conversationMessages[owner];
    if (owned) useAppStore.setState({ messages: owned });
  }
  const appendOwner = firstForeground ? undefined : owner || input.conversationId;
  updateUserDeliveryStatus(appendOwner, input.userMessageId, "sent");
  appendLocalUserTurn({ ...input, conversationId: appendOwner, queued, includeAssistant: queued || started, deliveryStatus: "sent" });
  if (firstForeground) adoptGeneratedConversation(owner, input.assistantMessageId, input.userMessageId);
  if (owner && !queued) useAppStore.getState().flushPendingProviderProgress(owner, input.assistantMessageId);
};

export const capturePendingUserMessageStart = (conversationId: string, assistantMessageId: string): void => {
  for (const [commandId, input] of pendingInputs) {
    if (input.assistantMessageId !== assistantMessageId || (input.conversationId && input.conversationId !== conversationId)) continue;
    notifyClientCommandReceived(commandId);
    appendAdmittedInput(input, conversationId, false, true);
    return;
  }
};

export const captureCommittedUserMessage = (conversationId: string, userMessageId: string): void => {
  for (const [commandId, input] of pendingInputs) {
    if (input.userMessageId !== userMessageId || (input.conversationId && input.conversationId !== conversationId)) continue;
    if (!input.conversationId && conversationId) input.conversationId = conversationId;
    notifyClientCommandReceived(commandId);
    updateUserDeliveryStatus(conversationId || input.conversationId || undefined, userMessageId, "sent");
    input.onModelAccepted?.();
    return;
  }
  reconcileRetainedInputOutcome({ ownerId: conversationId, inputId: userMessageId, accepted: true });
};

/** A transport receipt can arrive after the command-result wait has expired. */
export const capturePendingUserMessageReceipt = (commandId: string, accepted: boolean, reason: string): void => {
  const input = pendingInputs.get(commandId);
  if (!input) return;
  updateUserDeliveryStatus(input.conversationId, input.userMessageId, accepted ? "sent" : "failed");
  if (accepted) return;
  clearPendingInput(commandId);
  if (input.queued) useAppStore.setState(state => updateMessagesForConversation(state, input.conversationId, messages => messages.map(message =>
    (message.id === input.userMessageId || message.id === input.assistantMessageId) && message.queueState === "queued"
      ? { ...message, queueState: undefined, queueMessageId: undefined, queuePosition: undefined, queuePaused: undefined } : message)));
  input.onRejected?.(reason);
};

// Queue updates are already durable input facts. Publish the captured input
// before the normal queue reducer so an immediately following dequeue/item
// frame has its exact UID and assistant to update, even before command.result.
export const capturePendingUserMessageQueueUpdate = (event: UserMessageQueueUpdatedEvent): void => {
  for (const input of pendingInputs.values()) {
    if (input.retryFromMessageId || (input.conversationId && input.conversationId !== event.conversation_id)) continue;
    if (input.assistantMessageId !== event.message_id && input.userMessageId !== event.user_message_id) continue;
    input.queueUpdate = event;
    if (event.input) Object.assign(input, publicUserInputPresentation(event.input));
    if (event.status !== "cancelled") {
      appendAdmittedInput(input, event.conversation_id, true);
      input.onModelAccepted?.();
    }
    return;
  }
  if (event.status !== "cancelled" && event.user_message_id) reconcileRetainedInputOutcome({
    ownerId: event.conversation_id, inputId: event.user_message_id, accepted: true,
  });
};

export const handleUserMessageAdmission = (event: CommandResultEvent & { client_command_id?: string }): void => {
  const id = event.client_command_id || (typeof event.data?.client_command_id === "string" ? event.data.client_command_id : "");
  if (event.command !== "user_message" || !id) return;
  const input = pendingInputs.get(id);
  if (!input) {
    const ownerId = event.data?.conversation_id, inputId = event.data?.user_message_id;
    if (typeof ownerId === "string" && typeof inputId === "string" && event.data?.native_completion !== "unknown") {
      const accepted = commandResultSucceeded(event) && (event.data?.admitted === true || event.data?.queued === true || event.data?.native_completion === "completed");
      if (accepted || event.data?.admitted === false || event.data?.cancelled === true || !commandResultSucceeded(event)) {
        reconcileRetainedInputOutcome({ ownerId, inputId, accepted, reason: event.message });
      }
    }
    return;
  }
  if (!commandResultSucceeded(event) || (event.data?.admitted !== true && event.data?.queued !== true)) {
    if (event.data?.native_completion !== "unknown" && (event.data?.cancelled === true
      || event.data?.native_completion === "completed" || event.data?.native_completion === "refused"
      || event.data?.admitted === false || !commandResultSucceeded(event))) {
      clearPendingInput(id);
      updateUserDeliveryStatus(
        typeof event.data?.conversation_id === "string" ? event.data.conversation_id : input.conversationId || undefined,
        input.userMessageId,
        event.data?.native_completion === "completed" ? "sent" : "failed",
      );
      if (input.queued) {
        // ACK proved receipt, not queue admission. This reducer also receives
        // late outcomes after the awaiting UI operation has timed out.
        const owner = typeof event.data?.conversation_id === "string" ? event.data.conversation_id : input.conversationId;
        useAppStore.setState(state => updateMessagesForConversation(state, owner || undefined, messages => messages.map(message =>
          (message.id === input.userMessageId || message.id === input.assistantMessageId) && message.queueState === "queued"
            ? { ...message, queueState: undefined, queueMessageId: undefined, queuePosition: undefined, queuePaused: undefined }
            : message)));
      }
      if (event.data?.native_completion === "completed") input.onAdmission?.(event);
      else input.onRejected?.(event.message || (event.data?.cancelled === true
        ? translateApp("用户已取消本次发送，输入已保留。") : translateApp("消息未被后端接收，输入已保留。")));
    }
    if (input.retryFromMessageId && event.data?.cancelled !== true && (event.level === "error" || event.level === "failed")) {
      pushToast(event.message || translateApp("重新生成未被后端接受，原记录已保留。"), "error");
    }
    return;
  }
  clearPendingInput(id);
  const owner = typeof event.data?.conversation_id === "string" ? event.data.conversation_id : input.conversationId || "";
  updateUserDeliveryStatus(owner || input.conversationId || undefined, input.userMessageId, "sent");
  input.onAdmission?.(event);
  if (input.queueUpdate) return;
  const admittedInput = event.data?.input as UserMessageQueueUpdatedEvent["input"];
  if (admittedInput) {
    const presentation = publicUserInputPresentation(admittedInput);
    Object.assign(input, presentation);
    useAppStore.setState(state => updateMessagesForConversation(state, owner || undefined, messages => messages.map(message =>
      message.id === input.userMessageId ? { ...message, ...presentation } : message)));
  }
  appendAdmittedInput(input, owner, event.data?.queued === true);
};
