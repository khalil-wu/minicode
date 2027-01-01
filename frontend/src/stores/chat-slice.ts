import type { StateCreator } from "zustand";
import { mergeRetainedComposerMessages, reconcileRetainedInputOutcome } from "../composer/retained-composer-inputs";
import { inheritMessageTopology, recordStreamingTextUpdate, recordStreamingThinkingUpdate, recordStreamingProgressUpdate, recordStreamingToolUpdate } from "../lib/message-changes";
import type {
  AppStore,
  ArtifactPreview,
  ChatMessage,
  ChatSlice,
  ContentBlock,
  ConversationGoal,
  ConversationWorkbenchState,
  ConnectionPhase,
  MessageContextRef,
  MessageAttachmentRef,
  ProgressContentBlock,
  SkillContextRef,
  DiffCommentContextRef,
  InspectorEntry,
} from "./types";

const MAX_INACTIVE_INLINE_IMAGE_DATA_URL_CHARS = 8_192;

const isOversizedDataImageUrl = (value: unknown): value is string =>
  typeof value === "string"
  && value.startsWith("data:image/")
  && value.length > MAX_INACTIVE_INLINE_IMAGE_DATA_URL_CHARS;

/**
 * Strip re-fetchable large Base64 image dataUrls from inactive background
 * conversation transcripts so switching across many image-heavy sessions does
 * not monotonically grow renderer heap. Preserves local-only images that have
 * no authoritative backend artifact/url handle.
 */
export const stripInactiveTranscriptBase64Images = (messages: ChatMessage[]): ChatMessage[] => {
  let changed = false;
  const next = messages.map((message) => {
    let msgChanged = false;
    let nextAttachmentRefs = message.attachmentRefs;
    if (message.attachmentRefs?.length) {
      let attChanged = false;
      const mapped = message.attachmentRefs.map((att) => {
        if (isOversizedDataImageUrl(att.dataUrl) && Boolean(att.artifactId || att.docId)) {
          attChanged = true;
          const { dataUrl: _stripped, ...rest } = att;
          return rest;
        }
        return att;
      });
      if (attChanged) {
        nextAttachmentRefs = mapped;
        msgChanged = true;
      }
    }
    let nextArtifacts = message.artifacts;
    if (message.artifacts?.length) {
      let artChanged = false;
      const mapped = message.artifacts.map((art) => {
        const raw = art as ArtifactPreview & { dataUrl?: string };
        if (isOversizedDataImageUrl(raw.dataUrl) && Boolean(art.artifactId)) {
          artChanged = true;
          const { dataUrl: _stripped, ...rest } = raw;
          return rest as ArtifactPreview;
        }
        return art;
      });
      if (artChanged) {
        nextArtifacts = mapped;
        msgChanged = true;
      }
    }
    if (!msgChanged) return message;
    changed = true;
    return {
      ...message,
      ...(nextAttachmentRefs !== message.attachmentRefs ? { attachmentRefs: nextAttachmentRefs } : {}),
      ...(nextArtifacts !== message.artifacts ? { artifacts: nextArtifacts } : {}),
    };
  });
  return changed ? next : messages;
};

const workbenchStateHasDraft = (wb: ConversationWorkbenchState | undefined): boolean => Boolean(
  wb && (
    wb.draft?.trim()
    || (wb.attachments?.length ?? 0) > 0
    || wb.quotedMessage
    || wb.queuedEdit
    || wb.retainedInputEdit
    || (wb.selectedMentions?.length ?? 0) > 0
    || (wb.selectedSkills?.length ?? 0) > 0
  ),
);

const omitRecordKeys = <T,>(
  record: Record<string, T> | undefined,
  evictSet: ReadonlySet<string>,
  shouldKeep?: (id: string, value: T) => boolean,
): Record<string, T> | undefined => {
  if (!record) return record;
  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (evictSet.has(key) && !(shouldKeep?.(key, value) ?? false)) {
      changed = true;
      continue;
    }
    next[key] = value;
  }
  return changed ? next : record;
};

/**
 * Clean up every conversationId-keyed Map on LRU eviction or conversation
 * deletion while preserving active sideChats and any authored unsent drafts.
 */
export const cleanupEvictedConversationMaps = (
  state: AppStore,
  evictedIds: readonly string[],
  options?: { preserveDrafts?: boolean },
): Partial<AppStore> => {
  if (!evictedIds.length) return {};
  const evictSet = new Set(evictedIds);
  const preserveDrafts = options?.preserveDrafts ?? true;
  const patch: Partial<AppStore> = {};

  const nextMessages = omitRecordKeys(state.conversationMessages, evictSet);
  if (nextMessages && nextMessages !== state.conversationMessages) patch.conversationMessages = nextMessages;

  const nextHistoryPages = omitRecordKeys(state.conversationHistoryPages, evictSet);
  if (nextHistoryPages && nextHistoryPages !== state.conversationHistoryPages) patch.conversationHistoryPages = nextHistoryPages;

  const nextStreaming = omitRecordKeys(state.conversationStreaming, evictSet, (_id, running) => Boolean(running));
  if (nextStreaming && nextStreaming !== state.conversationStreaming) patch.conversationStreaming = nextStreaming;

  const nextTurnDiffs = omitRecordKeys(state.turnDiffs, evictSet, (id) => Boolean(state.sideChats[id]));
  if (nextTurnDiffs && nextTurnDiffs !== state.turnDiffs) patch.turnDiffs = nextTurnDiffs;

  const nextAgentStates = omitRecordKeys(state.conversationAgentStates, evictSet);
  if (nextAgentStates && nextAgentStates !== state.conversationAgentStates) patch.conversationAgentStates = nextAgentStates;

  const nextRecallTruncations = omitRecordKeys(state.conversationRecallTruncations, evictSet);
  if (nextRecallTruncations && nextRecallTruncations !== state.conversationRecallTruncations) {
    patch.conversationRecallTruncations = nextRecallTruncations;
  }

  const nextHydration = omitRecordKeys(state.conversationHydration, evictSet);
  if (nextHydration && nextHydration !== state.conversationHydration) patch.conversationHydration = nextHydration;

  const nextPermissionRules = omitRecordKeys(state.permissionRulesByConversation, evictSet);
  if (nextPermissionRules && nextPermissionRules !== state.permissionRulesByConversation) {
    patch.permissionRulesByConversation = nextPermissionRules;
  }

  const nextCheckpoints = omitRecordKeys(state.checkpointsByConversation, evictSet);
  if (nextCheckpoints && nextCheckpoints !== state.checkpointsByConversation) {
    patch.checkpointsByConversation = nextCheckpoints;
  }

  const nextRunCheckpoints = omitRecordKeys(state.runCheckpointsByConversation, evictSet);
  if (nextRunCheckpoints && nextRunCheckpoints !== state.runCheckpointsByConversation) {
    patch.runCheckpointsByConversation = nextRunCheckpoints;
  }

  const nextCheckpointResume = omitRecordKeys(state.checkpointResumeByConversation, evictSet);
  if (nextCheckpointResume && nextCheckpointResume !== state.checkpointResumeByConversation) {
    patch.checkpointResumeByConversation = nextCheckpointResume;
  }

  const nextGuidelineReloads = omitRecordKeys(state.guidelineReloadsByConversation, evictSet);
  if (nextGuidelineReloads && nextGuidelineReloads !== state.guidelineReloadsByConversation) {
    patch.guidelineReloadsByConversation = nextGuidelineReloads;
  }

  const nextOAuthFlows = omitRecordKeys(state.providerOAuthFlowsByConversation, evictSet);
  if (nextOAuthFlows && nextOAuthFlows !== state.providerOAuthFlowsByConversation) {
    patch.providerOAuthFlowsByConversation = nextOAuthFlows;
  }

  const nextWorkbenchStates = omitRecordKeys(
    state.conversationWorkbenchStates,
    evictSet,
    (_id, wb) => preserveDrafts && workbenchStateHasDraft(wb),
  );
  if (nextWorkbenchStates && nextWorkbenchStates !== state.conversationWorkbenchStates) {
    patch.conversationWorkbenchStates = nextWorkbenchStates;
  }

  return patch;
};
import { canonicalWorkspacePath } from "../lib/workspace-display";
import { workspaceFilePathComparisonKey, workspaceRootsEqual } from "../lib/workspace-path";
import { promptCacheEffectivePromptTokens, promptCacheOrdinaryInputTokens } from "../chat/cache-usage";
import { desktop } from "../desktop/runtime";
import { toBackendPermissionMode } from "../protocol/permissions";
import {
  commandResultSucceeded,
  LONG_COMMAND_RESULT_TIMEOUT_MS,
  sendClientCommand,
  sendClientCommandAwaitResult,
  sendConversationDeleteCommand,
} from "../protocol/ws-outbox";
import { pushToast } from "../overlays/ToastContainer";
import { translateApp } from "../i18n";
import {
  getAnswerTextFromBlocks,
  getContentBlocks,
  getThinkingFromMessage,
  getToolCallsFromMessage,
  isCodeCellToolFact,
  stripLegacyContentFields,
  toolCallLocations,
} from "../lib/content-blocks";
import {
  uniqueMessageId,
  newConversationId,
  isStructurallyEmptyAssistantMessage,
  cacheMessagesForConversation,
  updateMessagesForConversation,
  findLastStreamingIndex,
  computeToolCallCount,
  normalizeThinkingMetadata,
  thinkingMetadataMatches,
  mergeResumeToolCalls,
  conversationWorkspacePath,
  cacheEditorStateForWorkspace,
  editorStateForWorkspace,
  conversationResetPayload,
  usageTotalsFromMessages,
  visibleDiffReviewForConversation,
  resumedFromInFlightProjection,
  isInFlightProjection,
  LS,
  writeLS,
  requestWorkspaceTrust,
} from "./shared-helpers";
import {
  isTerminalToolCallStatus,
  mergeToolCallResultRecord,
  type ToolCallRecord,
} from "../lib/tool-call-reducer";
import { PROVIDER_PROGRESS_TERMINAL_STATUSES, providerProgressLifecycleRegressed } from "../lib/provider-progress";
import { isTransientProviderReasoning } from "../lib/provider-reasoning";
import { activeDraftStorageKey, consumePendingCreateMetadata, materializeConversationDraft, readSelectedLocalEnvironment,
  refreshConversationDraftSelection, savedActiveConversationDraftId, selectConversationDraft, startConversationDraft } from "./conversation-drafts";
import { isEphemeralConversation } from "./composer-drafts";
import { rememberSentCommandProjection } from "../protocol/command-projection";
import { getDiffCommentScope, readComposerDiffCommentState, restoreSubmittedDiffComments } from "../lib/diff-comment-storage";

function findAgentMessageBlockIndex(blocks: ContentBlock[], itemId: string): number {
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    if (block.type === "text" && block.itemId === itemId) return index;
  }
  return -1;
}

const settleThinkingBlocks = (blocks: ContentBlock[]): ContentBlock[] =>
  blocks.filter((block) =>
    block.type !== "thinking" || !isTransientProviderReasoning(block),
  );

function mergeToolCallIds(left: string[] | undefined, right: string[] | undefined): string[] | undefined {
  const ids = [...(left || []), ...(right || [])].filter(Boolean);
  if (ids.length === 0) return undefined;
  return Array.from(new Set(ids));
}

function applyRecallTruncation(
  conversationId: string,
  incoming: AppStore["messages"],
  state: AppStore,
): AppStore["messages"] {
  const truncation = (state.conversationRecallTruncations ?? {})[conversationId];
  if (!truncation || truncation.removedIds.length === 0) return incoming;
  const removed = new Set(truncation.removedIds);
  const firstRemovedIndex = incoming.findIndex((message) => removed.has(message.id));
  if (firstRemovedIndex < 0) return incoming;
  const truncated = incoming.slice(0, firstRemovedIndex);
  const cached = state.conversationMessages[conversationId] ?? (
    state.conversationId === conversationId ? state.messages : []
  );
  const cachedHasRemoved = cached.some((message) => removed.has(message.id));
  const cachedStartsWithTruncated = truncated.every((message, index) => cached[index]?.id === message.id);
  if (!cachedHasRemoved && cached.length > truncated.length && cachedStartsWithTruncated) {
    return cached;
  }
  return truncated;
}

function persistActiveConversationId(conversationId: string | null | undefined) {
  writeLS(LS.conversation.activeId, conversationId || "");
}

function completeRunWorkState(state: AppStore, terminalStatus: "completed" | "partial" | "failed" | "interrupted") {
  if (terminalStatus === "failed" || terminalStatus === "interrupted" || terminalStatus === "partial") {
    const unfinishedLabel = terminalStatus === "partial" ? "运行部分完成" : "运行已停止";
    return {
      plan: state.plan,
      todos: state.todos.map((todo) =>
        todo.status === "in_progress"
          ? { ...todo, status: "blocked" as const, activeForm: todo.activeForm || unfinishedLabel }
          : todo,
      ),
    };
  }

  // Turn plan updates are the canonical writer of checklist state. A finished
  // run must not silently mark unfinished work completed.
  return {
    plan: state.plan,
    todos: state.todos,
  };
}

const maxProgressNumber = (left: number | undefined, right: number | undefined): number | undefined => {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return Math.max(left, right);
};

const isProviderProgressId = (id: string): boolean => id.startsWith("provider:");

const isProviderRetryProgress = (
  progress: Pick<ProgressContentBlock, "id" | "retryAttempt" | "maxRetries" | "providerState">,
  previous?: Pick<ProgressContentBlock, "retryAttempt" | "maxRetries" | "providerState">,
): boolean => isProviderProgressId(progress.id) && (
  typeof progress.retryAttempt === "number"
  || typeof progress.maxRetries === "number"
  || Boolean(progress.providerState)
  || typeof previous?.retryAttempt === "number"
  || typeof previous?.maxRetries === "number"
  || Boolean(previous?.providerState)
);

const mergeProviderMessageProgress = (
  previous: ProgressContentBlock,
  incoming: ProgressContentBlock,
): ProgressContentBlock => {
  const lifecycleRegressed = providerProgressLifecycleRegressed(previous, incoming);
  const next: ProgressContentBlock = lifecycleRegressed
    ? { ...previous }
    : {
        ...previous,
        ...incoming,
        // Keep the provider retry ladder anchored to its first frame. The
        // block timestamp is used as its start time by timeline projections.
        timestamp: previous.timestamp,
      };

  const terminalFence = lifecycleRegressed
    && PROVIDER_PROGRESS_TERMINAL_STATUSES.has(previous.status);
  if (!terminalFence) {
    const retryAttempt = maxProgressNumber(previous.retryAttempt, incoming.retryAttempt);
    const maxRetries = maxProgressNumber(previous.maxRetries, incoming.maxRetries);
    const count = maxProgressNumber(previous.count, incoming.count);
    if (retryAttempt !== undefined) next.retryAttempt = retryAttempt;
    if (maxRetries !== undefined) next.maxRetries = maxRetries;
    if (count !== undefined) next.count = count;
  }

  if (!lifecycleRegressed) {
    const retryProgress = isProviderRetryProgress(incoming, previous);
    const detail = String(incoming.detail ?? "").trim();
    if (retryProgress) {
      if (detail) next.detail = detail;
      else delete next.detail;
    }
  }

  if (next.status !== "running") delete next.ephemeral;
  return next;
};

const pendingProviderProgressKey = (conversationId: string, messageId: string): string =>
  `${conversationId}\u0000${messageId}`;

const assistantIsTerminal = (message: AppStore["messages"][number]): boolean =>
  Boolean(message.terminalStatus)
  || Boolean(message.completedAt)
  || (!message.isStreaming && !message.isThinkingStreaming);

/** Merge one already-normalized progress block into its exact assistant. */
const mergeProgressBlockIntoAssistant = (
  message: AppStore["messages"][number],
  incoming: ProgressContentBlock,
): AppStore["messages"][number] => {
  const provider = isProviderProgressId(incoming.id);
  if (provider && assistantIsTerminal(message)) return message;

  const blocks = getContentBlocks(message).slice();
  const existingIdx = blocks.findIndex((block) =>
    block.type === "progress" && block.id === incoming.id,
  );
  if (existingIdx >= 0) {
    const existing = blocks[existingIdx];
    if (existing.type === "progress") {
      if (provider) {
        blocks[existingIdx] = mergeProviderMessageProgress(existing, incoming);
      } else {
        const terminal = new Set(["completed", "failed", "partial"]);
        if (terminal.has(existing.status) && incoming.status === "running") return message;
        blocks[existingIdx] = { ...existing, ...incoming };
      }
    } else {
      blocks[existingIdx] = incoming;
    }
  } else {
    blocks.push(incoming);
  }
  const updated = { ...message, blocks };
  if (existingIdx >= 0) recordStreamingProgressUpdate(message, updated, existingIdx);
  return updated;
};

/**
 * Answer text that arrived with no live assistant record to attach it to is
 * real model output. Returning `null` from the reducer keeps the store
 * consistent, but dropping the text with no trace makes the loss
 * unverifiable — a whole final answer can disappear from the transcript with
 * nothing anywhere to explain it. Record every drop in the Inspector, keyed per
 * (conversation, item) so a long run of dropped deltas collapses into one
 * running total instead of flooding the list.
 */
function recordDroppedAnswerText(
  store: AppStore,
  reason: "agent_message_delta" | "agent_message_completed",
  text: string,
  itemId: string,
  conversationId?: string,
  messageId?: string,
) {
  const owner = conversationId?.trim() || store.conversationId || "session";
  const targetId = `dropped-answer:${owner}:${itemId || "item"}`;
  const previous = store.inspectorEntries.find((entry) =>
    entry.targetKind === "message" && entry.targetId === targetId,
  );
  const previousEvents = typeof previous?.payload.dropped_events === "number"
    ? previous.payload.dropped_events
    : 0;
  const previousCharacters = typeof previous?.payload.dropped_characters === "number"
    ? previous.payload.dropped_characters
    : 0;
  store.addInspectorEntry({
    targetKind: "message",
    targetId,
    payload: {
      dropped: true,
      reason,
      detail: "没有正在流式输出的助手消息，文本无法归属",
      conversation_id: conversationId?.trim() || store.conversationId || undefined,
      message_id: messageId?.trim() || undefined,
      item_id: itemId || undefined,
      dropped_events: previousEvents + 1,
      dropped_characters: previousCharacters + text.length,
      text_preview: text.slice(0, 2000),
    },
    timestamp: Date.now(),
  });
}

function findOpenAssistantIndexForMessage(messages: AppStore["messages"], messageId?: string, toolCall?: ToolCallRecord): number {
  const targetId = messageId?.trim();
  if (!targetId) return findLastStreamingIndex(messages);
  // Live assistant records are appended near the tail. Searching from the
  // beginning turned every text/thinking delta into a full-history walk on a
  // long task, even though the target is normally the final message.
  // Idle ownership can precede replayed same-turn evidence. An exact message
  // remains writable until its terminal fence, without reviving its spinner.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      message.role === "assistant"
      && (Boolean(message.isStreaming || message.isThinkingStreaming)
        || (!message.terminalStatus && message.completedAt == null)
        || isInFlightProjection(message)
        || (toolCall && isCodeCellToolFact(message, toolCall, "start")))
      && message.id === targetId
    ) return index;
  }
  return -1;
}

export const createChatSlice: StateCreator<AppStore, [], [], ChatSlice> = (set, get) => ({
  activeConversationDraftId: savedActiveConversationDraftId(),
  conversationDrafts: {},
  preparingComposerMessages: {},
  retainedComposerInputs: {},
  homeConversationDraftIds: {},
  startConversationDraft,
  selectConversationDraft,
  refreshConversationDraftSelection,
  materializeConversationDraft,
  conversationId: null,
  pendingConversationSwitchId: null,
  pendingConversationCreateId: null,
  messageRevealTarget: null,
  conversations: [],
  conversationInventoryInstanceId: null,
  conversationInventoryRevision: 0,
  conversationInventoryRemovedAt: new Map(),
  conversationDirectory: null,
  pinnedConversationIds: [],
  pinnedConversationSortMode: "manual",
  sidebarOrder: null,
  activeGoal: null,
  messages: [],
  conversationMessages: {},
  conversationHistoryPages: {},
  conversationStreaming: {},
  pendingProviderProgress: {},
  conversationRecallTruncations: {},
  isStreaming: false,
  isPaused: false,
  isConnected: false,
  connectionPhase: "connecting",
  reconnectAttempt: 0,
  reconnectMaxAttempts: null,
  connectionError: null,
  lastUsage: null,
  usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, turns: 0 },
  sideChats: {},
  toolCallCount: 0,
  sendMessage: (content: string, options?: { assistant?: boolean; contextRefs?: MessageContextRef[]; attachmentRefs?: MessageAttachmentRef[] }) => {
    const id = uniqueMessageId();
    const includeAssistant = options?.assistant !== false;
    set((s) => {
      const nextMessages = [
        ...s.messages,
        {
          id,
          role: "user" as const,
          content,
          contextRefs: options?.contextRefs ?? [],
          attachmentRefs: options?.attachmentRefs ?? [],
          artifacts: [],
          timestamp: Date.now(),
        },
        ...(includeAssistant
          ? [{
              id: uniqueMessageId("a"),
              role: "assistant" as const,
              content: "",
              blocks: [],
              artifacts: [],
              timestamp: Date.now(),
              isStreaming: true,
            }]
          : []),
      ];
      const nextStreaming = includeAssistant || s.isStreaming;
      return {
        messages: nextMessages,
        isStreaming: nextStreaming,
        ...cacheMessagesForConversation(s, s.conversationId, nextMessages, nextStreaming),
      };
    });
  },
  upsertSystemMessage: (id, content, options) =>
    set((s) => {
      const targetId = options?.conversationId || s.conversationId || undefined;
      const isActive = !targetId || targetId === s.conversationId;
      const sideChat = targetId ? s.sideChats[targetId] : undefined;
      const sourceMessages = sideChat
        ? sideChat.messages
        : targetId && !isActive
          ? s.conversationMessages[targetId] ?? []
          : s.messages;
      const existingIdx = sourceMessages.findIndex((message) =>
        message.id === id ||
        (options?.replacePrefix && message.role === "system" && message.content.startsWith(options.replacePrefix))
      );
      const nextMessages = sourceMessages.slice();
      const nextMessage = {
        id,
        role: "system" as const,
        content,
        systemNoticeTitle: options?.title,
        systemNoticeProcessing: options?.processing,
        failureMessage: options?.failureMessage,
        ...(options?.process === null ? { blocks: [] } : options?.process
          ? { blocks: [{ ...options.process, type: "process" as const, timestamp: options.process.timestamp ?? Date.now() }] }
          : {}),
        artifacts: [],
        timestamp: Date.now(),
      };
      if (existingIdx >= 0) {
        nextMessages[existingIdx] = { ...nextMessages[existingIdx], ...nextMessage };
      } else {
        nextMessages.push(nextMessage);
      }
      if (sideChat) {
        return {
          sideChats: {
            ...s.sideChats,
            [targetId!]: { ...sideChat, messages: nextMessages },
          },
        };
      }
      if (targetId && !isActive) {
        return {
          conversationMessages: {
            ...s.conversationMessages,
            [targetId]: nextMessages,
          },
        };
      }
      return {
        messages: nextMessages,
        ...cacheMessagesForConversation(s, s.conversationId, nextMessages, s.isStreaming),
      };
    }),
  recallMessage: async (id) => {
    const current = get();
    const currentIndex = current.messages.findIndex((message) => message.id === id);
    if (currentIndex < 0) return false;
    const currentTarget = current.messages[currentIndex];
    const currentTurnStart = currentTarget.role === "user"
      ? currentIndex
      : (() => {
          for (let i = currentIndex; i >= 0; i -= 1) {
            if (current.messages[i]?.role === "user") return i;
          }
          return currentIndex;
        })();
    const currentRecalled = current.messages[currentTurnStart] ?? currentTarget;
    const commentScopeAtRequest = getDiffCommentScope(current.conversationId, current.workingDirectory);
    // A pending batch review is separate from the composer until the review is submitted.
    const composerAtRequest = JSON.stringify([
      current.draft, current.attachments.map((attachment) => attachment.id),
      current.selectedMentions, current.selectedSkills, current.quotedMessage,
      readComposerDiffCommentState(commentScopeAtRequest).comments,
    ]);
    const conversationId = current.conversationId || "";
    if (conversationId && currentRecalled.id) {
      try {
        const result = await sendClientCommandAwaitResult({
          type: "conversation.truncate",
          conversation_id: conversationId,
          truncate_before_message_id: currentRecalled.id,
          retained_message_ids: current.messages.slice(0, currentTurnStart).map((message) => message.id),
        }, "conversation.truncate");
        if (!commandResultSucceeded(result)) {
          pushToast(result.message || "Unable to recall this turn.", "error", 4000);
          return false;
        }
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "撤回请求未完成，请重试。", "error", 4000);
        return false;
      }
    }
    let restored = false;
    let keptNewInput = false;
    set((s) => {
      // The truncate response may arrive after the user switches chats. Never
      // restore a durable attachment handle into a different conversation.
      if (String(s.conversationId || "") !== conversationId) return s;
      const turnStart = s.messages.findIndex((message) => message.id === currentRecalled.id);
      const recalled = currentRecalled;
      // The server publishes the truncated transcript before its command
      // result. Restore the requested input from the captured source, while
      // retaining that authoritative transcript (and any later user work).
      const nextMessages = turnStart >= 0 ? s.messages.slice(0, turnStart) : s.messages;
      const contextRefs = recalled.contextRefs ?? currentTarget.contextRefs ?? [];
      const mentionRefs = contextRefs.filter(
        (ref): ref is Exclude<MessageContextRef, SkillContextRef | DiffCommentContextRef> => ref.kind !== "skill" && ref.kind !== "diff_comment",
      );
      const skillRefs: SkillContextRef[] = contextRefs.filter((ref): ref is SkillContextRef => ref.kind === "skill");
      const attachmentRefs = recalled.attachmentRefs ?? currentTarget.attachmentRefs ?? [];
      const restoredAt = Date.now().toString(36);
      const restoredAttachments = attachmentRefs.map((attachment, attachmentIndex) => {
        const artifactId = String(attachment.artifactId || "").trim();
        const canReuseDurableAttachment = Boolean(conversationId && artifactId);
        return {
          id: `att-recall-${artifactId || attachment.id}-${restoredAt}-${attachmentIndex}`,
          name: attachment.name,
          type: attachment.mediaType || "application/octet-stream",
          size: attachment.sizeBytes || 0,
          status: canReuseDurableAttachment ? "ready" as const : "error" as const,
          ...(conversationId ? { conversationId } : {}),
          ...(artifactId ? { artifactId } : {}),
          docId: attachment.docId,
          inputSource: attachment.inputSource,
          sourceCharCount: attachment.sourceCharCount,
          ...(!canReuseDurableAttachment
            ? { error: "原附件缺少可验证的持久化引用，请重新上传。" }
            : {
                attachment: {
                  id: attachment.id,
                  kind: attachment.kind,
                  file_name: attachment.name,
                  media_type: attachment.mediaType,
                  artifact_id: artifactId,
                  doc_id: attachment.docId,
                  size_bytes: attachment.sizeBytes ?? 0,
                  ...(attachment.inputSource ? { input_source: attachment.inputSource } : {}),
                  ...(attachment.sourceCharCount ? { source_char_count: attachment.sourceCharCount } : {}),
                },
              }),
        };
      });
      const removedMessages = current.messages.slice(currentTurnStart);
      const nextStreaming = turnStart >= 0 && s.messages.slice(turnStart).some((message) => message.isStreaming)
        ? false : s.isStreaming;
      const restoredDraft = recalled.role === "user"
        ? recalled.content
        : s.draft;
      const activeConversationId = conversationId;
      const removedIds = removedMessages.map((message) => message.id).filter(Boolean);
      const existingTruncation = activeConversationId ? s.conversationRecallTruncations[activeConversationId] : undefined;
      keptNewInput = composerAtRequest !== JSON.stringify([
        s.draft, s.attachments.map((attachment) => attachment.id),
        s.selectedMentions, s.selectedSkills, s.quotedMessage,
        readComposerDiffCommentState(commentScopeAtRequest).comments,
      ]);
      restored = true;
      return {
        messages: nextMessages,
        ...(!keptNewInput ? {
          draft: restoredDraft,
          richDraft: undefined,
          selectedMentions: mentionRefs,
          selectedSkills: skillRefs,
          quotedMessage: recalled.quotedMessage ?? null,
          attachments: restoredAttachments,
          actionChip: null,
          mentionResults: [],
          slashPanelOpen: false,
          mentionPanelOpen: false,
        } : {}),
        isStreaming: nextStreaming,
        toolCallCount: s.toolCallCount - computeToolCallCount(s.messages) + computeToolCallCount(nextMessages),
        conversationRecallTruncations: activeConversationId && removedIds.length > 0
          ? {
              ...s.conversationRecallTruncations,
              [activeConversationId]: {
                removedIds: Array.from(new Set([...(existingTruncation?.removedIds ?? []), ...removedIds])),
                retainedIds: nextMessages.map((message) => message.id),
                updatedAt: Date.now(),
              },
            }
          : s.conversationRecallTruncations,
        ...cacheMessagesForConversation(s, s.conversationId, nextMessages, nextStreaming),
      };
    });
    if (restored && !keptNewInput) restoreSubmittedDiffComments(commentScopeAtRequest,
      (currentRecalled.contextRefs ?? currentTarget.contextRefs ?? []).flatMap(ref => ref.kind === "diff_comment" ? [ref.comment] : []));
    if (restored && keptNewInput) pushToast("消息已撤回；编辑框中的新内容已保留。", "info", 4000);
    if (restored && conversationId) {
      sendClientCommand({
        type: "session.usage.inspect",
        conversation_id: conversationId,
        source: "conversation_recall",
        silent: true,
      }, { silent: true });
    }
    return restored;
  },
  removeEmptyStreamingAssistant: (conversationId, messageId) =>
    set((s) => {
      const targetMessageId = messageId?.trim();
      const shouldRemoveAssistant = (message: AppStore["messages"][number]) =>
        (isStructurallyEmptyAssistantMessage(message) || (
          Boolean(targetMessageId)
          && message.role === "assistant"
          && message.queueState === "queued"
          && !message.content
        )) &&
        (!targetMessageId || message.id === targetMessageId);
      const removeMessages = (messages: AppStore["messages"]) => {
        if (!targetMessageId) {
          return messages.filter((message) => !shouldRemoveAssistant(message));
        }
        const assistantIndex = messages.findIndex(shouldRemoveAssistant);
        if (assistantIndex < 0) return messages;
        const removeIndexes = new Set([assistantIndex]);
        if (messages[assistantIndex - 1]?.role === "user") {
          removeIndexes.add(assistantIndex - 1);
        }
        return messages.filter((_message, index) => !removeIndexes.has(index));
      };
      if (conversationId && s.sideChats[conversationId]) {
        const thread = s.sideChats[conversationId];
        return {
          sideChats: {
            ...s.sideChats,
            [conversationId]: {
              ...thread,
              messages: removeMessages(thread.messages),
            },
          },
        };
      }
      const targetId = conversationId || s.conversationId || undefined;
      const isActive = !targetId || targetId === s.conversationId;
      const sourceMessages = targetId && !isActive
        ? s.conversationMessages[targetId] ?? []
        : s.messages;
      const nextMessages = removeMessages(sourceMessages);
      if (targetId && !isActive) {
        return {
          conversationMessages: {
            ...s.conversationMessages,
            [targetId]: nextMessages,
          },
        };
      }
      return {
        messages: nextMessages,
        ...cacheMessagesForConversation(s, s.conversationId, nextMessages, s.isStreaming),
      };
    }),
  interrupt: () => {
    get().finishStreaming(undefined, undefined, "interrupted");
  },
  requestConversationSwitch: (id) => {
    const targetId = id.trim();
    if (!targetId) return;
    const unfinishedDraft = Object.values(get().conversationDrafts).find(draft => draft.conversationId === targetId && !draft.adopted);
    if (unfinishedDraft) {
      get().selectConversationDraft(unfinishedDraft.id);
      void get().materializeConversationDraft(unfinishedDraft.id);
      return;
    }
    set({ modelsOpen: false });
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("minicode:close-archived-preview"));
    }
    if (targetId === get().conversationId && !get().activeConversationDraftId && !get().pendingConversationSwitchId) return;
    get().setAppMode("cowork");
    if (get().activeConversationDraftId) {
      get().snapshotWorkbenchState();
    }
    // `conversation.switched` is the causal event and the only authority on
    // which conversation is active — the backend refuses a stale or archived
    // target rather than switching to it. Applying the switch locally first
    // left the renderer showing a conversation the backend never activated, and
    // every later command then carried a conversation_id its scope check
    // rejects. Keep the authority unchanged while presenting the requested
    // conversation as an empty view until its public page arrives.
    set((state) => ({ pendingConversationSwitchId: targetId, pendingConversationCreateId: null,
      gitChanges: { ...state.gitChanges, loading: false, workingTreeRequestId: undefined, stagedRequestId: undefined, comparison: undefined },
      messageRevealTarget: state.messageRevealTarget?.conversationId === targetId ? state.messageRevealTarget : null,
    }));
    const switchCommand = { type: "conversation.switch" as const, conversation_id: targetId, client_command_id: uniqueMessageId("cmd") };
    rememberSentCommandProjection(switchCommand, switchCommand.client_command_id, get().conversationId);
    if (!sendClientCommand(switchCommand)) {
      set({ pendingConversationSwitchId: null });
      get().requestGitChanges();
    }
  },
  applyConversationSwitched: ({ conversationId }) => {
    const id = conversationId.trim();
    if (!id) return;
    const currentConversationId = get().conversationId;
    const currentConversationKnown = get().conversations.some((conversation) => conversation.id === currentConversationId);
    if (currentConversationId && currentConversationKnown) {
      get().snapshotAgentState(currentConversationId);
    }
    // A startup/reconnect acknowledgement can precede the conversation list.
    // Its matching owner confirms the active UI state; retain choices and
    // drafts made while the server was restoring the same conversation.
    if (!currentConversationId || currentConversationKnown || currentConversationId === id) {
      get().snapshotWorkbenchState(currentConversationId ?? undefined);
    }
    const targetConversation = get().conversations.find((c) => c.id === id);
    const targetWorkspace = conversationWorkspacePath(targetConversation);
    const workspaceChanged = Boolean(targetConversation) && !workspaceRootsEqual(targetWorkspace, get().workingDirectory);
    if (workspaceChanged) {
      const current = get();
      cacheEditorStateForWorkspace(
        current.workingDirectory,
        current.editorTabs,
        current.activeTabPath,
        current.activeEditorPath,
      );
    }
    set((s) => {
      const sameConversation = s.conversationId === id;
      const draft = s.activeConversationDraftId ? s.conversationDrafts[s.activeConversationDraftId] : undefined;
      const adoptingDraft = draft?.conversationId === id
        && workspaceRootsEqual(draft.executionCwd || draft.workspaceRoot, targetWorkspace);
      const currentStillKnown = Boolean(
        s.conversationId &&
        s.conversations.some((conversation) => conversation.id === s.conversationId),
      );
      // Restore can confirm the same owner before its inventory arrives.
      // Those visible messages already belong to it and must enter the cache.
      const cachedCurrent = currentStillKnown || sameConversation
        ? cacheMessagesForConversation(s, s.conversationId)
        : {
            conversationMessages: s.conversationMessages,
            conversationStreaming: s.conversationStreaming,
          };
      return {
        ...conversationResetPayload(),
        pendingConversationSwitchId: s.pendingConversationSwitchId === id
          ? null
          : s.pendingConversationSwitchId,
        ...(sameConversation
          ? {
              contextUsage: s.contextUsage,
              budgetBuckets: s.budgetBuckets,
              totalBudgetPercent: s.totalBudgetPercent,
              lastUsage: s.lastUsage,
              usageTotals: s.usageTotals,
            }
          : {
              // Restored transcripts carry per-message usage; the headline must
              // reflect the conversation being opened, not reset to zero.
              usageTotals: usageTotalsFromMessages(cachedCurrent.conversationMessages[id] ?? []),
            }),
        // Hydration publishes the same authoritative owner again. Its Git
        // reads still belong to that owner and must keep their request IDs.
        ...(sameConversation && !workspaceChanged ? { gitChanges: s.gitChanges } : {}),
        conversationId: id,
        activeConversationDraftId: null,
        messageRevealTarget: s.messageRevealTarget?.conversationId === id ? s.messageRevealTarget : null,
        activeGoal: targetConversation?.goal ?? null,
        messages: cachedCurrent.conversationMessages[id] ?? [],
        isStreaming: cachedCurrent.conversationStreaming[id] ?? false,
        toolCallCount: computeToolCallCount(cachedCurrent.conversationMessages[id] ?? []),
        conversationMessages: cachedCurrent.conversationMessages,
        conversationStreaming: cachedCurrent.conversationStreaming,
        runtimeSession: null,
        ...((!sameConversation || workspaceChanged) && !adoptingDraft
          ? { runtimeCapabilities: null, availableSkills: [], slashCommands: [] }
          : {}),
        draft: "",
        queuedEdit: undefined,
        retainedInputEdit: undefined,
        richDraft: undefined,
        attachments: [],
        quotedMessage: null,
        selectedMentions: [],
        selectedSkills: [],
        actionChip: null,
        mentionResults: [],
        slashPanelOpen: false,
        mentionPanelOpen: false,
        prMonitor: null,
        prStatusIssue: null,
        prStatus: null,
        ciChecks: [],
        // --- End cross-slice reset ---
        ...(targetConversation
          ? {
              workingDirectory: targetWorkspace,
              workspaceGit: workspaceChanged ? null : s.workspaceGit,
              ...(workspaceChanged
                ? editorStateForWorkspace(targetWorkspace)
                : {}),
            }
          : {}),
      };
    });
    if (!isEphemeralConversation(get(), id)) {
      persistActiveConversationId(id);
      writeLS(activeDraftStorageKey(), "");
    }
    get().restoreAgentState(id);
    get().restoreWorkbenchState(id);
    set((s) => ({
      diffReview: visibleDiffReviewForConversation(id, s.pendingDiffReview, s.diffReviewQueue)
        ?? s.diffReview,
    }));
    if (targetWorkspace) {
      requestWorkspaceTrust(targetWorkspace);
    }
  },
  switchConversation: (id) => {
    get().applyConversationSwitched({ conversationId: id });
  },
  ensureComposerConversation: async () => {
    const owner = get();
    if (owner.pendingConversationSwitchId) return null;
    if (owner.conversationId) return owner.conversationId;
    const draftId = owner.activeConversationDraftId ?? owner.startConversationDraft({ bindWorkspace: Boolean(owner.workingDirectory), appMode: owner.appMode });
    const created = await get().materializeConversationDraft(draftId);
    return created && (get().conversationId === created || get().activeConversationDraftId === draftId) ? created : null;
  },
  createConversation: async (options) => {
    const state = get();
    const id = options?.conversationId ?? newConversationId();
    const activate = options?.activate !== false;
    const nextAppMode = options?.appMode ?? "cowork";
    const workspaceAtRequest = options?.workspaceRoot ?? state.workingDirectory;
    const requestedWorkspace = canonicalWorkspacePath(workspaceAtRequest);
    const currentIsProjectless = state.conversations.some((conversation) =>
      conversation.id === state.conversationId && conversation.executionCwd && !conversation.workspaceRoot && !conversation.worktreePath);
    const shouldBindWorkspace = Boolean(options?.workspaceRoot)
      || (options?.bindWorkspace === true && !currentIsProjectless)
      || (
        options?.bindWorkspace === undefined
        && !currentIsProjectless
        && (options?.appMode ?? state.appMode) === "code"
        && Boolean(state.workingDirectory)
      );
    if (shouldBindWorkspace && !requestedWorkspace) {
      pushToast(translateApp("创建工作区对话前请先选择一个工作区。"), "error", 4000);
      return false;
    }
    let workspaceRoot = shouldBindWorkspace
      ? requestedWorkspace
      : "";
    if (activate) set((current) => ({ pendingConversationSwitchId: id, pendingConversationCreateId: id,
      gitChanges: { ...current.gitChanges, loading: false, workingTreeRequestId: undefined, stagedRequestId: undefined, comparison: undefined },
    }));
    let created = false;
    try {
      const preferences = options?.preferences !== undefined ? options.preferences : desktop() ? await desktop()!.preferences.get() : null;
      // A newer navigation wins: it either installs another pending create or
      // moves the active conversation while this IPC round-trip is in flight.
      // A transient connection phase only clears the pending ids, so compare
      // the conversation id as well instead of silently dropping the create.
      const afterPreferences = get();
      const superseded = afterPreferences.pendingConversationCreateId === null
        ? afterPreferences.conversationId !== state.conversationId && afterPreferences.conversationId !== id
        : afterPreferences.pendingConversationCreateId !== id;
      if (activate && superseded) return false;
      if (preferences) {
        get().initializeWorkspaceView(id, Boolean(preferences.defaultWorkspaceFullView));
        if (activate && window.__MINICODE_RUNTIME__?.initialNavigation?.popout && preferences.popoutWindowProjectlessDefault && !options?.workspaceRoot) workspaceRoot = "";
      }
      const extendedMeta = consumePendingCreateMetadata(id);
      const effectiveEnvName = extendedMeta?.environmentName || (workspaceRoot ? readSelectedLocalEnvironment(workspaceRoot) : "");
      const effectiveMemoryMode = extendedMeta?.ephemeral ? "disabled" : extendedMeta?.memoryMode;
      const effectiveUseMemories = extendedMeta?.ephemeral ? false : extendedMeta?.useMemories;
      const createCommand = {
        type: "conversation.create",
        activate,
        conversation_id: id,
        title: "New chat",
        conversation_type: "main",
        ...(options?.sidebarSectionId ? { sidebar_section_id: options.sidebarSectionId } : {}),
        workspace_root: workspaceRoot || undefined,
        ...(!workspaceRoot && (options?.projectlessBase || preferences) ? { projectless_base: options?.projectlessBase ?? preferences!.defaultTaskDirectory,
          initial_prompt: options?.initialPrompt ?? "" } : {}),
        permission_mode: options?.permissionMode ?? (!preferences
          ? toBackendPermissionMode(state.permissionMode) : preferences.defaultPermissionMode),
        agent_mode: options?.agentMode ?? "build",
        ...(extendedMeta?.ephemeral ? { ephemeral: true } : {}),
        ...(effectiveMemoryMode ? { memory_mode: effectiveMemoryMode } : {}),
        ...(typeof effectiveUseMemories === "boolean" ? { use_memories: effectiveUseMemories } : {}),
        ...(effectiveEnvName ? { environment_name: effectiveEnvName } : {}),
        ...(extendedMeta?.worktree ? {
          git_isolated: true,
          ...(extendedMeta.worktree.baseBranch ? { base_branch: extendedMeta.worktree.baseBranch } : {}),
        } : {}),
        ...(extendedMeta?.worktree && extendedMeta.includeUncommitted ? { include_uncommitted: true } : {}),
        ...(extendedMeta?.remoteHostId ? { remote_host_id: extendedMeta.remoteHostId } : {}),
        ...(options?.officialAccount ? { official_connection_id: options.officialAccount.connectionId,
          official_model: options.officialAccount.model,
          ...(options.officialAccount.reasoning_effort ? { official_reasoning_effort: options.officialAccount.reasoning_effort } : {}) } : {}),
        client_command_id: options?.clientCommandId ?? uniqueMessageId("cmd"),
      } as const;
      rememberSentCommandProjection(createCommand, createCommand.client_command_id, state.conversationId);
      const result = extendedMeta?.worktree
        ? await sendClientCommandAwaitResult(createCommand, "conversation.create", { timeoutMs: LONG_COMMAND_RESULT_TIMEOUT_MS, silent: true })
        : await sendClientCommandAwaitResult(createCommand, "conversation.create");
      if (!commandResultSucceeded(result)) {
        options?.onRejected?.(result);
        if (get().pendingConversationSwitchId === id) set({ pendingConversationSwitchId: null });
        pushToast(result.message || "Unable to create the conversation.", "error", 4000);
        return false;
      }
      options?.onCreated?.(result);
      const current = get();
      if (activate && (current.pendingConversationSwitchId === id
        || (current.pendingConversationSwitchId === null && current.conversationId === id))) {
        current.setAppMode(nextAppMode);
      }
      created = true;
      return true;
    } catch (error) {
      if (get().pendingConversationSwitchId === id) set({ pendingConversationSwitchId: null });
      const message = error instanceof Error && error.message.trim()
        ? error.message
        : "Unable to create the conversation.";
      pushToast(message, "error", 4000);
      return false;
    } finally {
      if (activate && get().pendingConversationCreateId === id) set({ pendingConversationCreateId: null });
      if (activate && !created) get().requestGitChanges();
    }
  },
  removeConversation: async (id) => {
    const result = await sendConversationDeleteCommand({
      type: "conversation.delete",
      conversation_id: id,
    });
    if (result) {
      set((s) => cleanupEvictedConversationMaps(s, [id], { preserveDrafts: false }));
    }
    return result;
  },
  getVisibleMessages: (conversationId) => {
    const state = get();
    const targetId = conversationId || state.conversationId;
    if (!targetId || targetId === state.conversationId) return state.messages;
    return state.sideChats[targetId]?.messages ?? state.conversationMessages[targetId] ?? [];
  },
  setActiveGoal: (goal: ConversationGoal | null, conversationId?: string, revision?: number) =>
    set((s) => {
      const targetId = conversationId || s.conversationId || undefined;
      const isActive = !targetId || targetId === s.conversationId;
      const normalizedRevision = Number.isSafeInteger(revision) && Number(revision) >= 0
        ? Number(revision)
        : undefined;
      const currentRevision = s.conversations.find(conversation => conversation.id === targetId)?.revision;
      if (currentRevision !== undefined && (normalizedRevision === undefined || normalizedRevision < currentRevision)) return {};
      return {
        ...(isActive ? { activeGoal: goal } : {}),
        conversations: targetId
          ? s.conversations.map((conversation) =>
              conversation.id === targetId
                ? {
                    ...conversation,
                    goal,
                    ...(normalizedRevision !== undefined ? { revision: normalizedRevision } : {}),
                  }
                : conversation,
            )
          : s.conversations,
      };
    }),
  hydrateConversationMessages: (id, messages, options) => {
    const confirmedIds = options?.confirmedUserMessageIds ?? messages.filter(message => message.role === "user"
      && (message.deliveryStatus === "sent" || message.deliveryStatus === undefined)).map(message => message.id);
    for (const inputId of confirmedIds) reconcileRetainedInputOutcome({ ownerId: id, inputId, accepted: true });
    set((s) => {
      const activate = options?.activate ?? id === s.conversationId;
      const guardedMessages = applyRecallTruncation(id, mergeRetainedComposerMessages(s, id, messages), s);
      const restoredDiff = guardedMessages.slice().reverse().find((message) => message.role === "assistant")?.turnDiff;
      const nextTurnDiffs = { ...s.turnDiffs };
      if (restoredDiff?.threadId === id) nextTurnDiffs[id] = restoredDiff;
      else delete nextTurnDiffs[id];
      const nextStreaming = options?.isStreaming ?? guardedMessages.some((message) => message.isStreaming);
      const restoredUsage = [...guardedMessages].reverse().find((message) => message.role === "assistant" && message.usage)?.usage;
      const cachedCurrent = activate
        ? cacheMessagesForConversation(s, s.conversationId)
        : {
            conversationMessages: s.conversationMessages,
            conversationStreaming: s.conversationStreaming,
          };
      return {
        ...(activate ? { conversationId: id, messages: guardedMessages, isStreaming: nextStreaming, toolCallCount: computeToolCallCount(guardedMessages),
          usageTotals: usageTotalsFromMessages(guardedMessages),
          lastUsage: restoredUsage ? { ...restoredUsage, cacheRead: restoredUsage.cacheRead ?? 0, cacheWrite: restoredUsage.cacheWrite ?? 0 } : null } : {}),
        ...(options?.historyPage ? { conversationHistoryPages: { ...s.conversationHistoryPages, [id]: options.historyPage } } : {}),
        turnDiffs: nextTurnDiffs,
        conversationMessages: {
          ...cachedCurrent.conversationMessages,
          [id]: guardedMessages,
        },
        conversationStreaming: {
          ...cachedCurrent.conversationStreaming,
          [id]: nextStreaming,
        },
      };
    });
    const hydrated = get().getVisibleMessages(id);
    const inspectorEntries: InspectorEntry[] = [];
    for (const message of hydrated) {
      if (message.role === "assistant") {
        get().flushPendingProviderProgress(id, message.id);
        if (message.failureMessage || message.terminalStatus === "failed") {
          inspectorEntries.push({
            targetKind: "message",
            targetId: `error:${id}:${message.id}:transcript`,
            payload: {
              event: "error",
              conversation_id: id,
              message_id: message.id,
              turn_id: message.turnId,
              message: message.failureMessage || message.content,
              recoverable: message.failureRecoverable,
              terminal_status: message.terminalStatus,
              restored_from: "transcript",
            },
            timestamp: message.completedAt ?? message.timestamp,
          });
        }
      }
    }
    get().addInspectorEntries(inspectorEntries);
  },
  recordTurnUserInput: (message, conversationId, assistantMessageId) => {
    set((state) => updateMessagesForConversation(state, conversationId, (messages) => {
      const assistantIndex = messages.findIndex((item) => item.role === "assistant" && item.id === assistantMessageId);
      if (assistantIndex < 0) return null;
      const next = messages.slice();
      const assistant = messages[assistantIndex];
      const userIndex = messages.findIndex((item) => item.role === "user" && item.id === message.id);
      const admitted = { ...(userIndex < 0 ? {} : messages[userIndex]), ...message,
        queueState: undefined, queuePosition: undefined, queuePaused: undefined };
      if (message.steeredIntoMessageId !== undefined) {
        const blocks = getContentBlocks(assistant);
        if (!blocks.some((block) => block.type === "user_input" && block.userMessageId === message.id)) {
          next[assistantIndex] = { ...assistant, isThinkingStreaming: false,
            blocks: [...settleThinkingBlocks(blocks.slice()), { type: "user_input", userMessageId: message.id }] };
        }
        if (userIndex < 0) next.push(admitted);
        else next[userIndex] = admitted;
      } else {
        if (userIndex >= 0) next.splice(userIndex, 1);
        const inputIndex = assistantIndex - (userIndex >= 0 && userIndex < assistantIndex ? 1 : 0);
        next.splice(inputIndex, 0, admitted);
      }
      return next;
    }));
  },
  bindStreamingTurn: (conversationId, messageId, turnId, startedAt, requestedReasoningEffort, workItemReceivedAt) => {
    const normalizedTurnId = turnId?.trim();
    if (!normalizedTurnId) return;
    set((s) => updateMessagesForConversation(s, conversationId, (messages) => {
      const index = findOpenAssistantIndexForMessage(messages, messageId);
      if (index < 0) return null;
      const message = messages[index];
      if (message.turnId && message.turnId !== normalizedTurnId) return null;
      const bindEffort = requestedReasoningEffort !== undefined && message.requestedReasoningEffort === undefined;
      const bindWorkStart = workItemReceivedAt !== undefined && message.firstTurnWorkItemStartedAtMs === undefined;
      if (!bindWorkStart && !bindEffort && message.turnId === normalizedTurnId && (startedAt === undefined || message.runStartedAt === startedAt)) return null;
      const next = messages.slice();
      next[index] = { ...message, turnId: normalizedTurnId,
        ...(bindEffort ? { requestedReasoningEffort } : {}),
        ...(bindWorkStart ? { firstTurnWorkItemStartedAtMs: workItemReceivedAt } : {}),
        ...(startedAt === undefined ? {} : { timestamp: startedAt, runStartedAt: startedAt }),
      };
      return next;
    }));
  },
  startAgentMessage: (itemId, conversationId, messageId, source) => {
    set((s) => {
      return updateMessagesForConversation(s, conversationId, (messages) => {
        const idx = findOpenAssistantIndexForMessage(messages, messageId);
        if (idx < 0) return null;
        const next = messages.slice();
        const msg = next[idx];
        const blocks = settleThinkingBlocks(msg.blocks ? msg.blocks.slice() : []).filter(
          (block) => block.type !== "text" || block.itemId !== itemId,
        );
        blocks.push({
          type: "text",
          itemId,
          content: "",
          ...(source ? { source } : {}),
          status: "in_progress",
          isStreaming: true,
        });
        next[idx] = {
          ...msg,
          isThinkingStreaming: false,
          blocks,
        };
        return next;
      });
    });
    if (conversationId?.trim() && messageId?.trim()) {
      get().flushPendingProviderProgress(conversationId, messageId);
    }
  },
  appendAgentMessageDelta: (itemId, delta, conversationId, messageId, source) => {
    let droppedDelta = false;
    set((s) => updateMessagesForConversation(s, conversationId, (messages) => {
      const idx = findOpenAssistantIndexForMessage(messages, messageId);
      if (idx < 0 || !delta) {
        // An empty delta loses nothing; a non-empty one with no owner does.
        droppedDelta = idx < 0 && Boolean(delta);
        return null;
      }
      const next = messages.slice();
      const msg = next[idx];
      const blocks = settleThinkingBlocks(msg.blocks ? msg.blocks.slice() : []);
      const blockIndex = findAgentMessageBlockIndex(blocks, itemId);
      if (blockIndex >= 0) {
        const block = blocks[blockIndex];
        if (block.type === "text") {
          blocks[blockIndex] = {
            ...block,
            content: block.content + delta,
            ...(source ? { source } : {}),
            status: "in_progress",
            isStreaming: true,
          };
        }
      } else {
        blocks.push({
          type: "text",
          itemId,
          content: delta,
          ...(source ? { source } : {}),
          status: "in_progress",
          isStreaming: true,
        });
      }
      next[idx] = { ...msg, isThinkingStreaming: false, blocks };
      recordStreamingTextUpdate(msg, next[idx], blockIndex);
      inheritMessageTopology(messages, next, idx);
      return next;
    }));
    if (droppedDelta) {
      recordDroppedAnswerText(get(), "agent_message_delta", delta, itemId, conversationId, messageId);
    }
  },
  setFinalAnswerAttachments: (conversationId, attachments, messageId) =>
    set((s) => {
      return updateMessagesForConversation(s, conversationId, (messages) => {
        const idx = findOpenAssistantIndexForMessage(messages, messageId);
        if (idx < 0 || attachments.length === 0) return null;
        const message = messages[idx];
        const owner = conversationId || s.conversationId;
        const workspaceRoot = conversationWorkspacePath(s.conversations.find((conversation) => conversation.id === owner))
          || (owner === s.conversationId ? s.workingDirectory : "");
        const merged = [...(message.replyAttachments ?? [])];
        const indices = new Map(merged.map((attachment, index) => [workspaceFilePathComparisonKey(attachment.path, workspaceRoot), index]));
        let changed = false;
        // Each tool result carries its own files. Keep the whole turn's
        // deliveries, and keep an inspection from replacing a delivered file.
        for (const attachment of attachments) {
          const key = workspaceFilePathComparisonKey(attachment.path, workspaceRoot);
          if (!key) continue;
          const existingIndex = indices.get(key);
          if (existingIndex === undefined) {
            indices.set(key, merged.length);
            merged.push(attachment);
            changed = true;
            continue;
          }
          const existing = merged[existingIndex];
          if (existing.purpose === "output" && attachment.purpose !== "output") continue;
          if (existing.path === attachment.path && existing.size === attachment.size
            && existing.isImage === attachment.isImage && existing.purpose === attachment.purpose) continue;
          merged[existingIndex] = { ...existing, ...attachment };
          changed = true;
        }
        if (!changed) return null;
        const next = messages.slice();
        next[idx] = { ...message, replyAttachments: merged };
        inheritMessageTopology(messages, next, idx);
        return next;
      });
    }),
  completeAgentMessage: (item, conversationId, metadata, messageId) => {
    let droppedAnswer = false;
    set((s) => {
      return updateMessagesForConversation(s, conversationId, (messages) => {
        const idx = findOpenAssistantIndexForMessage(messages, messageId);
        if (idx < 0) {
          droppedAnswer = true;
          return null;
        }
        const next = messages.slice();
        const msg = next[idx];
        const blocks = settleThinkingBlocks(msg.blocks ? msg.blocks.slice() : []);
        const targetIndex = findAgentMessageBlockIndex(blocks, item.id);
        const completed: ContentBlock = {
          type: "text",
          itemId: item.id,
          content: item.text,
          source: item.source || "model_final",
          delivery: item.delivery,
          questions: item.questions,
          status: item.status || "completed",
          isStreaming: false,
          ...metadata,
        };
        if (targetIndex >= 0) blocks[targetIndex] = completed;
        else blocks.push(completed);
        next[idx] = {
          ...msg,
          content: getAnswerTextFromBlocks(blocks),
          isThinkingStreaming: false,
          blocks,
        };
        return next;
      });
    });
    if (droppedAnswer) {
      recordDroppedAnswerText(
        get(),
        "agent_message_completed",
        item.text || "",
        item.id,
        conversationId,
        messageId,
      );
      // A whole final answer vanishing is the worst case of this class of drop:
      // the transcript looks finished and simply has no answer in it. Say so.
      if (String(item.text || "").trim()) {
        pushToast("收到的最终答复无法归属到任何进行中的回答，已记录在检查器中。", "warning", 6000);
      }
    }
  },
  appendThinkingChunk: (content, conversationId, metadata, messageId) =>
    set((s) => {
      return updateMessagesForConversation(s, conversationId, (messages) => {
        const idx = findOpenAssistantIndexForMessage(messages, messageId);
        if (idx < 0) return null;
        const next = messages.slice();
        const msg = next[idx];
        const blocks = msg.blocks ? msg.blocks.slice() : [];
        const thinkingMetadata = normalizeThinkingMetadata(metadata);
        const identity = thinkingMetadata.item_id;
        let userInputIndex = blocks.length - 1;
        while (userInputIndex >= 0 && blocks[userInputIndex].type !== "user_input") userInputIndex -= 1;
        // Mirror the backend's thinking-block merge key: a provider that
        // numbers summary parts with content_index starts a new block, so two
        // adjacent "**title**" sections never glue into "****".
        const matchingIndex = identity
          ? blocks.findIndex((block, index) => index > userInputIndex && block.type === "thinking" && block.item_id === identity
            && thinkingMetadataMatches(block, thinkingMetadata))
          : -1;
        const lastIndex = blocks.length - 1;
        const fallbackIndex = matchingIndex >= 0
          ? matchingIndex
          : lastIndex >= 0
            && blocks[lastIndex].type === "thinking"
            && thinkingMetadataMatches(blocks[lastIndex], thinkingMetadata)
            ? lastIndex
            : -1;
        if (fallbackIndex >= 0) {
          const existing = blocks[fallbackIndex];
          if (existing.type === "thinking") {
            blocks[fallbackIndex] = {
              ...existing,
              ...thinkingMetadata,
              content: existing.content + content,
            };
          }
        } else {
          blocks.push({ type: "thinking", content, ...thinkingMetadata });
        }
        next[idx] = { ...msg, isThinkingStreaming: true, blocks };
        if (fallbackIndex >= 0) recordStreamingThinkingUpdate(msg, next[idx], fallbackIndex);
        inheritMessageTopology(messages, next, idx);
        return next;
      });
    }),
  settleThinking: (conversationId, messageId) =>
    set((s) => updateMessagesForConversation(s, conversationId, (messages) => {
      const idx = findOpenAssistantIndexForMessage(messages, messageId);
      if (idx < 0) return null;
      const message = messages[idx];
      const currentBlocks = message.blocks ?? [];
      const blocks = settleThinkingBlocks(currentBlocks);
      if (!message.isThinkingStreaming && blocks.length === currentBlocks.length) return null;
      const next = messages.slice();
      next[idx] = { ...message, isThinkingStreaming: false, blocks };
      return next;
    })),
  recordSleepItem: (item, conversationId, messageId, turnId) =>
    set((s) => updateMessagesForConversation(s, conversationId, (messages) => {
      const index = findOpenAssistantIndexForMessage(messages, messageId);
      if (index < 0) return null;
      const message = messages[index];
      if (message.turnId !== turnId) return null;
      const current = message.blocks ?? [];
      const position = current.findIndex(block => block.type === "sleep" && block.id === item.id);
      const previous = current[position];
      const next = messages.slice();
      // Replayed starts may complete the timing of an earlier completion.
      // They must not restart it, reorder it or settle a later reasoning item.
      if (previous?.type === "sleep") {
        const startedAtMs = previous.startedAtMs ?? item.startedAtMs;
        const completedAtMs = previous.completedAtMs ?? item.completedAtMs;
        if (previous.startedAtMs === startedAtMs && previous.completedAtMs === completedAtMs) return null;
        const blocks = current.slice();
        blocks[position] = { ...previous, startedAtMs, completedAtMs };
        next[index] = { ...message, blocks };
      } else {
        const blocks = settleThinkingBlocks(current);
        blocks.push(item);
        next[index] = { ...message, blocks, isThinkingStreaming: false };
      }
      return next;
    })),
  appendProcessItem: (item, conversationId, messageId) =>
    set((s) => {
      return updateMessagesForConversation(s, conversationId, (messages) => {
        const idx = findOpenAssistantIndexForMessage(messages, messageId);
        if (idx < 0) return null;
        const next = messages.slice();
        const msg = next[idx];
        const blocks = settleThinkingBlocks(msg.blocks ? msg.blocks.slice() : []);
        const processBlock = {
          ...item,
          type: "process" as const,
          timestamp: item.timestamp ?? Date.now(),
        };
        const existingIdx = blocks.findIndex((block) =>
          block.type === "process" && block.id === item.id,
        );
        if (existingIdx >= 0) {
          const existingBlock = blocks[existingIdx];
          blocks[existingIdx] = existingBlock.type === "process"
            ? {
                ...existingBlock,
                ...processBlock,
                toolCallIds: mergeToolCallIds(existingBlock.toolCallIds, processBlock.toolCallIds),
              }
            : processBlock;
        } else {
          blocks.push(processBlock);
        }
        next[idx] = {
          ...msg,
          isThinkingStreaming: false,
          blocks,
        };
        return next;
      });
    }),
  upsertMessageProgress: (progress, conversationId, messageId) =>
    set((s) => {
      const targetConversationId = conversationId?.trim() || s.conversationId?.trim();
      const targetMessageId = messageId?.trim();
      const incoming: ProgressContentBlock = {
        ...progress,
        type: "progress",
        timestamp: progress.timestamp ?? Date.now(),
      };
      const provider = isProviderProgressId(incoming.id);
      let pendingKey: string | undefined;
      let pendingProgress: ProgressContentBlock | undefined;
      const result = updateMessagesForConversation(s, conversationId, (messages) => {
        const idx = targetMessageId
          ? messages.findIndex((message) => message.role === "assistant" && message.id === targetMessageId)
          : findLastStreamingIndex(messages);
        if (idx < 0) {
          if (provider && targetConversationId && targetMessageId) {
            pendingKey = pendingProviderProgressKey(targetConversationId, targetMessageId);
            pendingProgress = incoming;
          }
          return null;
        }
        const message = messages[idx];
        const next = messages.slice();
        next[idx] = mergeProgressBlockIntoAssistant(message, incoming);
        inheritMessageTopology(messages, next, idx);
        return next;
      });

      if (!pendingKey || !pendingProgress) return result;
      const current = s.pendingProviderProgress[pendingKey] ?? [];
      const existingIdx = current.findIndex((block) => block.id === pendingProgress!.id);
      const nextPending = current.slice();
      if (existingIdx >= 0) {
        nextPending[existingIdx] = mergeProviderMessageProgress(
          nextPending[existingIdx],
          pendingProgress,
        );
      } else {
        nextPending.push(pendingProgress);
      }
      return {
        ...result,
        pendingProviderProgress: {
          ...s.pendingProviderProgress,
          [pendingKey]: nextPending,
        },
      };
    }),
  flushPendingProviderProgress: (conversationId, messageId) =>
    set((s) => {
      const owner = conversationId.trim();
      const targetMessageId = messageId.trim();
      const key = pendingProviderProgressKey(owner, targetMessageId);
      const pending = s.pendingProviderProgress[key];
      if (!pending || pending.length === 0) return s;

      let found = false;
      const result = updateMessagesForConversation(s, owner, (messages) => {
        const idx = messages.findIndex((message) =>
          message.role === "assistant" && message.id === targetMessageId,
        );
        if (idx < 0) return null;
        found = true;
        const message = messages[idx];
        if (assistantIsTerminal(message)) return messages;
        const next = messages.slice();
        next[idx] = pending.reduce(
          (current, progress) => mergeProgressBlockIntoAssistant(current, progress),
          message,
        );
        return next;
      });
      if (!found) return s;
      const pendingProviderProgress = { ...s.pendingProviderProgress };
      delete pendingProviderProgress[key];
      return { ...result, pendingProviderProgress };
    }),
  clearPendingProviderProgress: (conversationId, messageId) =>
    set((s) => {
      const owner = conversationId?.trim();
      if (!owner) return s;
      const targetMessageId = messageId?.trim();
      const prefix = `${owner}\u0000`;
      const pendingProviderProgress = Object.fromEntries(
        Object.entries(s.pendingProviderProgress).filter(([key]) =>
          targetMessageId
            ? key !== pendingProviderProgressKey(owner, targetMessageId)
            : !key.startsWith(prefix),
        ),
      );
      if (Object.keys(pendingProviderProgress).length === Object.keys(s.pendingProviderProgress).length) {
        return s;
      }
      return { pendingProviderProgress };
    }),
  appendProcessItemDelta: (itemId, delta, conversationId, messageId) =>
    set((s) => {
      const targetItemId = itemId.trim();
      if (!targetItemId || !delta) return {};
      return updateMessagesForConversation(s, conversationId, (messages) => {
        const idx = findOpenAssistantIndexForMessage(messages, messageId);
        if (idx < 0) return null;
        const message = messages[idx];
        const blocks = message.blocks ?? [];
        const blockIdx = blocks.findIndex((block) =>
          block.type === "process" && block.id === targetItemId,
        );
        if (blockIdx < 0) return null;
        const existing = blocks[blockIdx];
        if (existing.type !== "process") return null;
        const nextBlocks = blocks.slice();
        nextBlocks[blockIdx] = { ...existing, content: `${existing.content}${delta}` };
        const next = messages.slice();
        next[idx] = { ...message, blocks: nextBlocks };
        return next;
      });
    }),
  removeProcessItem: (itemId, conversationId, messageId) =>
    set((s) => {
      const targetItemId = itemId.trim();
      if (!targetItemId) return {};
      return updateMessagesForConversation(s, conversationId, (messages) => {
        const targetMessageId = messageId?.trim();
        const idx = targetMessageId
          ? messages.findIndex((message) =>
              message.role === "assistant" && message.id === targetMessageId,
            )
          : findLastStreamingIndex(messages);
        if (idx < 0) return null;
        const message = messages[idx];
        const blocks = message.blocks ?? [];
        const filtered = blocks.filter((block) =>
          !(block.type === "process" && block.id === targetItemId),
        );
        if (filtered.length === blocks.length) return null;
        const next = messages.slice();
        next[idx] = { ...message, blocks: filtered };
        return next;
      });
    }),
  appendToolCallBlock: (tc, conversationId, messageId) =>
    set((s) => {
      const result = updateMessagesForConversation(s, conversationId, (messages) => {
        const idx = findOpenAssistantIndexForMessage(messages, messageId, tc);
        if (idx < 0) return null;
        const next = messages.slice();
        const msg = next[idx];
        const blocks = settleThinkingBlocks(msg.blocks ? msg.blocks.slice() : []);
        blocks.push({ type: "tool_call", record: tc });
        const baseMsg = stripLegacyContentFields(msg);
        next[idx] = { ...baseMsg, isThinkingStreaming: false, blocks };
        inheritMessageTopology(messages, next, idx);
        return next;
      });
      const targetId = conversationId || s.conversationId;
      if (result.messages && (!targetId || targetId === s.conversationId)) {
        return { ...result, toolCallCount: s.toolCallCount + 1 };
      }
      return result;
    }),
  updateToolCall: (id, patch, conversationId, scope, messageId) =>
    set((s) => {
      const matchesScope = (record: ReturnType<typeof getToolCallsFromMessage>[number]) => {
        if (record.id !== id) return false;
        // A supplied scope field is an assertion. The caller may pass the
        // record's previous scope for the one explicit lifecycle migration;
        // otherwise missing candidate fields are not wildcards.
        if (scope?.turnId && record.turnId !== scope.turnId) return false;
        if (scope?.iterationId && record.iterationId !== scope.iterationId) return false;
        if (scope?.stepId && record.stepId !== scope.stepId) return false;
        return true;
      };
      return updateMessagesForConversation(s, conversationId, (messages) => {
        const candidates = toolCallLocations(messages, id, messageId)
          .filter(({ record }) => matchesScope(record));
        // A lifecycle id is only safe when it resolves to exactly one block.
        // Counting messages alone allowed duplicate ids inside one message to
        // be updated together, which corrupted parallel/legacy tool records.
        if (candidates.length !== 1) return null;
        const [{ messageIndex: idx, blockIndex }] = candidates;
        const next = messages.slice();
        const msg = next[idx];
        const baseMsg = stripLegacyContentFields(msg);
        const blocks = getContentBlocks(msg).slice();
        const block = blocks[blockIndex];
        if (!block || block.type !== "tool_call") return null;
        const record = block.record;
        const incomingSeq = typeof patch.seq === "number" && Number.isSafeInteger(patch.seq)
          ? patch.seq
          : undefined;
        const existingSeq = typeof record.seq === "number" && Number.isSafeInteger(record.seq)
          ? record.seq
          : undefined;
        if (incomingSeq !== undefined && existingSeq !== undefined && incomingSeq <= existingSeq) {
          return null;
        }
        const incoming = { ...record, ...patch } as ToolCallRecord;
        const nextRecord = patch.status && isTerminalToolCallStatus(record.status)
          ? mergeToolCallResultRecord(record, incoming)
          : patch.status === "running" || patch.status === "pending"
            ? isTerminalToolCallStatus(record.status) ? record : incoming
            : incoming;
        blocks[blockIndex] = { ...block, record: nextRecord };
        next[idx] = {
          ...baseMsg,
          blocks,
        };
        recordStreamingToolUpdate(msg, next[idx], blockIndex);
        inheritMessageTopology(messages, next, idx);
        return next;
      });
    }),
  finishStreaming: (conversationId, usage, terminalStatus = "completed", messageId, failureMessage, failureRecoverable, durationMs, terminationReason, turnError) => {
    set((s) => {
      const finishedAt = Date.now();
      const retainFailure = terminalStatus === "failed" || terminalStatus === "partial";
      const normalizedFailureMessage = retainFailure ? String(failureMessage || "").trim() : "";
      const normalizedFailureRecoverable = retainFailure && typeof failureRecoverable === "boolean"
        ? failureRecoverable
        : undefined;
      const targetId = conversationId || s.conversationId || undefined;
      const isActiveTarget = !targetId || targetId === s.conversationId;
      const sourceMessages = isActiveTarget ? s.messages : s.sideChats[targetId!]?.messages ?? s.conversationMessages[targetId!] ?? [];
      const targetMessageId = messageId?.trim();
      const sawOtherLiveAssistant = Boolean(targetMessageId && sourceMessages.some((message) => message.role === "assistant"
        && message.id !== targetMessageId && (message.isStreaming || message.isThinkingStreaming)));
      // Runtime completion can seal the turn before DONE delivers its error
      // and duration. A failed request may report no token usage at all.
      if (messageId) {
        const previous = sourceMessages.find((message) => message.id === messageId && message.role === "assistant");
        if (previous?.terminalStatus && !isInFlightProjection(previous) && !previous.isStreaming && !previous.isThinkingStreaming) {
          return updateMessagesForConversation(s, conversationId, (messages) => messages.map((message) => message.id === messageId
            ? {
                ...message,
                usage: usage ?? message.usage,
                terminalStatus,
                turnError: turnError ?? message.turnError,
                terminationReason: terminationReason || message.terminationReason,
                durationMs: durationMs ?? message.durationMs,
                failureMessage: retainFailure ? normalizedFailureMessage || message.failureMessage : undefined,
                failureRecoverable: retainFailure ? normalizedFailureRecoverable ?? message.failureRecoverable : undefined,
              }
            : message));
        }
      }
      let matchedStreamingMessage = false;
      const result = updateMessagesForConversation(
        s,
        conversationId,
        (messages) => {
          const nextMessages = messages.map((m) => {
            if (!m.isStreaming && !m.isThinkingStreaming
              && (!targetMessageId || m.id !== targetMessageId || m.role !== "assistant"
                || Boolean((m.terminalStatus || m.completedAt != null) && !isInFlightProjection(m)))) return m;
            if (targetMessageId && m.id !== targetMessageId) {
              return m;
            }
            matchedStreamingMessage = true;
            const baseMessage = stripLegacyContentFields(m);
            const blocks = settleThinkingBlocks(getContentBlocks(m));
            const terminalBlocks = blocks.map((block) => {
              if (block.type === "text" && block.isStreaming === true) {
                const hasContent = Boolean(block.content.trim());
                return {
                  ...block,
                  source: hasContent ? "partial" : "cancelled",
                  status: hasContent ? "partial" : "cancelled",
                  isStreaming: false,
                };
              }
              if (block.type === "tool_call" && (block.record.status === "running" || block.record.status === "pending")) {
                if (terminalStatus === "completed" && isCodeCellToolFact(m, block.record, "update")) return block;
                // A tool call still running/pending at turn end never received
                // its result (lost tool_result / missed terminal event). Do not
                // fabricate "success". User interruption cancels the open
                // item; max-output/partial completion remains partial, and
                // other terminal paths remain failures.
                return {
                  ...block,
                  record: {
                    ...block.record,
                    status: terminalStatus === "interrupted"
                      ? "cancelled" as const
                      : terminalStatus === "partial"
                        ? "partial" as const
                        : "failed" as const,
                    finishedAt,
                  },
                };
              }
              if (block.type === "progress" && block.status === "running") {
                const progressStatus = terminalStatus === "failed"
                  ? "failed" as const
                  : terminalStatus === "partial" || terminalStatus === "interrupted"
                    ? "partial" as const
                    : "completed" as const;
                return {
                  ...block,
                  status: progressStatus,
                  label: terminalStatus === "interrupted" ? "\u5DF2\u4E2D\u65AD" : block.label,
                  summary: terminalStatus === "interrupted" ? "\u7528\u6237\u5DF2\u4E2D\u65AD" : block.summary,
                  timestamp: finishedAt,
                };
              }
              if (block.type === "process" && block.status === "running") {
                return {
                  ...block,
                  status: terminalStatus === "failed"
                    ? "failed" as const
                    : terminalStatus === "partial" || terminalStatus === "interrupted"
                      ? "partial" as const
                      : "completed" as const,
                  timestamp: finishedAt,
                };
              }
              return block;
            });
            const content = getAnswerTextFromBlocks(terminalBlocks);
            return {
              ...baseMessage,
              content,
              isStreaming: false,
              isThinkingStreaming: false,
              terminalStatus,
              turnError: turnError ?? m.turnError,
              terminationReason: String(terminationReason || "").trim() || undefined,
              failureMessage: normalizedFailureMessage || (retainFailure ? m.failureMessage : undefined),
              failureRecoverable: normalizedFailureRecoverable ?? (retainFailure ? m.failureRecoverable : undefined),
              usage,
              completedAt: finishedAt,
              durationMs: Number.isFinite(durationMs) ? Math.max(0, Number(durationMs)) : undefined,
              blocks: terminalBlocks,
            };
          });
          return targetMessageId && !matchedStreamingMessage ? null : nextMessages;
        },
        sawOtherLiveAssistant,
      );
      // Rejecting or sealing one optimistic turn does not finish another
      // assistant that is still running in the same conversation.
      if (sawOtherLiveAssistant) return result;
      if (result === s) {
        // The terminal event named a message that is no longer streaming (it
        // was already sealed, or the id belongs to a turn this client never
        // rendered). Leaving the flags set strands the spinner forever, because
        // `done` is the only fence that clears it. Nothing else is live, so the
        // conversation is idle regardless of which message the id pointed at.
        if (targetId && s.sideChats[targetId]) {
          return {
            sideChats: {
              ...s.sideChats,
              [targetId]: { ...s.sideChats[targetId], isStreaming: false },
            },
          };
        }
        return {
          ...(isActiveTarget ? { isStreaming: false } : {}),
          ...(targetId
            ? { conversationStreaming: { ...s.conversationStreaming, [targetId]: false } }
            : {}),
        };
      }
      if (!isActiveTarget) return result;
      const workState = completeRunWorkState(s, terminalStatus);
      const nextConversationAgentStates = targetId
        ? {
            ...(s.conversationAgentStates ?? {}),
            [targetId]: {
              ...((s.conversationAgentStates ?? {})[targetId] ?? {
                plan: s.plan,
                todos: s.todos,
                subagents: s.subagents,
                agentProgress: s.agentProgress,
              }),
              plan: workState.plan,
              todos: workState.todos.slice(),
            },
          }
        : s.conversationAgentStates;
      return {
        ...result,
        ...workState,
        ...(targetId ? { conversationAgentStates: nextConversationAgentStates } : {}),
      };
    });
    get().clearPendingProviderProgress(conversationId, messageId);
  },
  resumeStreaming: (conversationId, toolCallsPending, messageId, turnId, snapshotBlocks, startedAt, requestedReasoningEffort) => {
    set((s) => {
      const targetId = conversationId || s.conversationId;
      const sourceMessages = targetId && targetId !== s.conversationId
        ? s.sideChats[targetId]?.messages ?? s.conversationMessages[targetId] ?? []
        : s.messages;
      const targetMessageId = messageId?.trim();
      const targetIndex = targetMessageId
        ? sourceMessages.findIndex((message) => message.role === "assistant" && message.id === targetMessageId)
        : sourceMessages.length - 1;
      const targetMessage = targetIndex >= 0 && sourceMessages[targetIndex]?.role === "assistant"
        ? sourceMessages[targetIndex]
        : null;
      // started/resume names the canonical current assistant. A preserved
      // earlier partial/checkpoint is evidence, not another live turn.
      const retainedMessages = sourceMessages.map((message) =>
        message.role === "assistant" && message.id !== targetMessageId
          && (message.isStreaming || message.isThinkingStreaming)
          ? { ...message, isStreaming: false, isThinkingStreaming: false }
          : message,
      );
      const hasStructuredSnapshot = snapshotBlocks !== undefined;
      const resumedBlocks = (existingBlocks: ContentBlock[]) => mergeResumeToolCalls(
        snapshotBlocks ?? existingBlocks,
        toolCallsPending,
        hasStructuredSnapshot,
      );

      let nextMessages: typeof sourceMessages;
      if (targetMessage) {
        nextMessages = retainedMessages.slice();
        const baseMessage = resumedFromInFlightProjection(stripLegacyContentFields(targetMessage));
        const blocks = resumedBlocks(getContentBlocks(targetMessage));
        nextMessages[targetIndex] = {
          ...baseMessage,
          ...(requestedReasoningEffort === undefined ? {} : { requestedReasoningEffort }),
          content: hasStructuredSnapshot ? getAnswerTextFromBlocks(blocks) : "",
          ...(turnId ? { turnId } : {}),
          ...(startedAt === undefined ? {} : { timestamp: startedAt, runStartedAt: startedAt }),
          isStreaming: true,
          blocks,
        };
      } else {
        const blocks = resumedBlocks([]);
        nextMessages = [
          ...retainedMessages,
          {
            id: targetMessageId || uniqueMessageId("resume"),
            ...(turnId ? { turnId } : {}),
            role: "assistant" as const,
            content: hasStructuredSnapshot ? getAnswerTextFromBlocks(blocks) : "",
            blocks,
            artifacts: [],
            // Creation/ordering time may be local for an older sender. Only a
            // received runStartedAt is allowed to drive the process clock.
            timestamp: startedAt ?? Date.now(),
            ...(requestedReasoningEffort === undefined ? {} : { requestedReasoningEffort }),
            ...(startedAt === undefined ? {} : { runStartedAt: startedAt }),
            isStreaming: true,
          },
        ];
      }

      if (targetId && s.sideChats[targetId]) {
        return {
          sideChats: {
            ...s.sideChats,
            [targetId]: { ...s.sideChats[targetId], messages: nextMessages, isStreaming: true },
          },
        };
      }
      if (targetId && targetId !== s.conversationId) {
        return {
          conversationMessages: { ...s.conversationMessages, [targetId]: nextMessages },
          conversationStreaming: { ...s.conversationStreaming, [targetId]: true },
        };
      }
      return {
        messages: nextMessages,
        isPaused: false,
        isStreaming: true,
        toolCallCount: computeToolCallCount(nextMessages),
        ...cacheMessagesForConversation(s, targetId, nextMessages, true),
      };
    });
    const owner = conversationId?.trim() || get().conversationId?.trim();
    const targetMessageId = messageId?.trim();
    if (owner && targetMessageId) {
      get().flushPendingProviderProgress(owner, targetMessageId);
    }
  },
  setConnected: (c) => set((s) => c
    ? {
        isConnected: true,
        connectionPhase: "connected" as ConnectionPhase,
        reconnectAttempt: 0,
        reconnectMaxAttempts: null,
        connectionError: null,
      }
    : {
        isConnected: false,
        runtimeSession: null,
        // A direct disconnect from a protocol/runtime error is terminal. The
        // transport close handler immediately replaces this with reconnecting
        // for ordinary network failures.
        connectionPhase: s.connectionPhase === "reconnecting"
          ? s.connectionPhase
          : "failed" as ConnectionPhase,
      }),
  setConnectionState: (phase, details) => set((s) => ({
    isConnected: phase === "connected",
    connectionPhase: phase,
    pendingConversationSwitchId: phase === "connected" ? s.pendingConversationSwitchId : null,
    pendingConversationCreateId: phase === "connected" ? s.pendingConversationCreateId : null,
    runtimeSession: phase === "connected" ? s.runtimeSession : null,
    reconnectAttempt: details?.attempt ?? (phase === "connected" ? 0 : s.reconnectAttempt),
    reconnectMaxAttempts: details?.maxAttempts === undefined
      ? (phase === "connected" ? null : s.reconnectMaxAttempts)
      : details.maxAttempts,
    connectionError: details?.error === undefined
      ? (phase === "connected" ? null : s.connectionError)
      : details.error,
  })),
  setLastUsage: (u) =>
    set((s) => ({
      lastUsage: u,
      usageTotals: u
        ? {
            input: s.usageTotals.input + Math.max(0, u.input || 0),
            ordinaryInput: promptCacheOrdinaryInputTokens(s.usageTotals) + promptCacheOrdinaryInputTokens(u),
            output: s.usageTotals.output + Math.max(0, u.output || 0),
            cacheRead: s.usageTotals.cacheRead + Math.max(0, u.cacheRead || 0),
            cacheWrite: s.usageTotals.cacheWrite + Math.max(0, u.cacheWrite || 0),
            promptCacheTotal: Math.max(0, s.usageTotals.promptCacheTotal || 0) + promptCacheEffectivePromptTokens(u),
            reasoning: Math.max(0, s.usageTotals.reasoning || 0) + Math.max(0, u.reasoning || 0),
            turns: s.usageTotals.turns + 1,
          }
        : s.usageTotals,
    })),
  ensureSideChat: (id, owner) =>
    set((s) => {
      if (s.sideChats[id]) return s;
      const workspaceRoot = owner?.workspaceRoot ?? s.workingDirectory;
      const selectedContext = s.sideChatPendingContext
        && workspaceRootsEqual(s.sideChatPendingContext.workspaceRoot ?? s.workingDirectory, workspaceRoot)
        ? s.sideChatPendingContext : undefined;
      return {
        sideChatPendingContext: selectedContext ? null : s.sideChatPendingContext,
        sideChats: {
          ...s.sideChats,
          [id]: { id, messages: [], isStreaming: false, draft: "", selectedContext, parentConversationId: owner?.parentConversationId ?? s.conversationId ?? undefined,
            attachments: [], contextRefs: [], workspaceRoot, permissionMode: owner?.permissionMode ?? s.permissionMode },
        },
      };
    }),
  removeSideChat: (id) =>
    set((s) => {
      if (!s.sideChats[id]) return s;
      const next = { ...s.sideChats };
      delete next[id];
      return { sideChats: next };
    }),
  setSideChatDraft: (id, draft, richDraft) =>
    set((s) => {
      const thread = s.sideChats[id];
      if (!thread) return s;
      return { sideChats: { ...s.sideChats, [id]: { ...thread, draft,
        richDraft: draft ? richDraft ?? (thread.draft === draft ? thread.richDraft : undefined) : undefined } } };
    }),
  startSideChatMessage: (id, content, messageIds) =>
    set((s) => {
      const thread = s.sideChats[id];
      if (!thread) return s;
      const t = Date.now();
      return {
        sideChats: {
          ...s.sideChats,
          [id]: {
            ...thread,
            isStreaming: true,
            draft: "",
            messages: [
              ...thread.messages,
              {
                id: messageIds.userMessageId,
                role: "user",
                content,
                artifacts: [],
                timestamp: t,
              },
              {
                id: messageIds.assistantMessageId,
                role: "assistant",
                content: "",
                blocks: [],
                artifacts: [],
                timestamp: t,
                isStreaming: true,
              },
            ],
          },
        },
      };
    }),
});
