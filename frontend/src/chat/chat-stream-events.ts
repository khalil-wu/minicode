import { useAppStore } from "../stores";
import { isComposerConversationDeleted } from "../stores/composer-drafts";
import { captureCommittedUserMessage } from "./send-chat-message";
import type {
  CommandOutputChunkEvent,
  DoneEvent,
  ImageChunkEvent,
  ServerEvent,
  ToolOutputDeltaEvent,
  ToolResultEvent,
  StreamResumeEvent,
} from "../protocol/events";
import { isReplayedEvent as isReplayedChatEvent } from "../protocol/events";
import { rejectClientCommandResult, sendClientCommand } from "../protocol/ws-outbox";
import { isInFlightProjection } from "../stores/shared-helpers";
import { applyUserMessageQueueUpdate } from "./session-events";
import { compactionNoticeId } from "./compaction-notice";
import type { StreamBuffer } from "../lib/stream-buffer";
import { getToolCallsFromMessage, isCodeCellToolFact, messageIndices, toolCallLocations } from "../lib/content-blocks";
import {
  isCommandToolRecord,
  isTerminalToolCallStatus,
  reduceToolCallResult,
  reduceToolCallStart,
  type ToolCallRecord,
} from "../lib/tool-call-reducer";
import { pushToast } from "../overlays/ToastContainer";
import { translateApp } from "../i18n";
import type { ChatMessage, ChatSlice, PendingToolCallResume } from "../stores/types";
import { normalizeAgentErrorMessage } from "./error-messages";
import { addInspectorPayload } from "./inspector-entries";
import { providerTracePayloadFromDone, type ProviderUsageSummary } from "./provider-trace";
import { hydrateMessages, normalizeContentBlocks, type BackendTranscriptMessage } from "./transcript-hydration";
import { markLiveTurnFailure, normalizeStructuredTurnError, recordTurnError } from "./turn-error-registry";
import type { UserMessageItem } from "../protocol/streaming-types";
import { projectArtifactPreviewEvent } from "./artifact-events";
import { isHiddenProviderReasoning } from "../lib/provider-reasoning";
import { eventMessageId, stableTextHash } from "../lib/identity";
import { adoptGeneratedConversation } from "./conversation-adoption";
import { notifyCompletedTurn } from "./completion-notifications";
import { pendingPromptMatchesOwner } from "../lib/pending-prompts";
import { isUserTurnBoundary } from "../lib/user-turn-boundary";

export interface ToolOutputStreamChunk {
  kind: "tool_output_delta" | "command_output_chunk";
  conversationId?: string;
  messageId?: string;
  toolCallId: string;
  explicitId: boolean;
  output: string;
  stream?: string;
  scope?: { turnId?: string; iterationId?: string; stepId?: string };
  seq?: number;
  rawEvent: ToolOutputDeltaEvent | CommandOutputChunkEvent;
}

export interface ToolOutputStreamBuffer {
  push: (chunk: ToolOutputStreamChunk) => void;
  flush: () => void;
  destroy: () => void;
}

interface ChatStreamHandlers {
  textStreamBuffer: StreamBuffer;
  thinkingStreamBuffer?: StreamBuffer;
  toolOutputBuffer?: ToolOutputStreamBuffer;
}

const flushLiveBuffers = ({ textStreamBuffer, thinkingStreamBuffer, toolOutputBuffer }: ChatStreamHandlers) => {
  toolOutputBuffer?.flush();
  thinkingStreamBuffer?.flush();
  textStreamBuffer.flush();
};

// useWebSocket creates its buffer while the store modules are initializing.
function applyBatchedToolOutputChunk(batch: ToolOutputStreamChunk) {
  const s = useAppStore.getState();
  const { conversationId, messageId, scope, seq } = batch;
  if (batch.kind === "tool_output_delta") {
    const delta = batch.rawEvent as ToolOutputDeltaEvent;
    const resolution = resolveToolCall(
      batch.toolCallId,
      conversationId,
      scope,
      messageId,
      seq,
    );
    const existing = resolution.record;
    if (existing) {
      const patch: Partial<ToolCallRecord> = {
        ...outputPreviewUpdates(existing, batch.output, batch.stream),
        ...(resolution.migrated
          ? {
              ...(delta.turn_id ? { turnId: delta.turn_id } : {}),
              ...(delta.iteration_id ? { iterationId: delta.iteration_id } : {}),
              ...(delta.step_id ? { stepId: delta.step_id } : {}),
              scopeMigrationCount: (existing.scopeMigrationCount ?? 0) + 1,
            }
          : {}),
        ...(seq !== undefined ? { seq } : {}),
      };
      s.updateToolCall(batch.toolCallId, patch, conversationId, resolution.matchScope, messageId);
    } else {
      recordToolProjectionRejection(batch.toolCallId, delta, resolution, conversationId);
    }
    addInspectorPayload("tool_call", batch.toolCallId, {
      event: "tool_output_delta",
      conversation_id: conversationId,
      message_id: messageId,
      stream: batch.stream ?? "stdout",
      output: batch.output,
      turn_id: delta.turn_id,
      iteration_id: delta.iteration_id,
      step_id: delta.step_id,
      seq,
      projected: Boolean(existing),
      ...(resolution.reason ? { projection_reason: resolution.reason } : {}),
    });
    return;
  }

  const ev = batch.rawEvent as CommandOutputChunkEvent;
  const toolCallId = batch.explicitId ? batch.toolCallId : "";
  const commandResolution = toolCallId
    ? resolveToolCall(toolCallId, conversationId, scope, messageId, seq)
    : undefined;
  const commandTool = toolCallId
    ? commandResolution?.record
    : latestRunningCommandTool(conversationId, messageId);
  if (commandTool && batch.output) {
    s.updateToolCall(
      commandTool.id,
      {
        ...outputPreviewUpdates(commandTool, batch.output, batch.stream),
        ...(seq !== undefined ? { seq } : {}),
        ...(commandResolution?.migrated ? {
          ...scope,
          scopeMigrationCount: (commandTool.scopeMigrationCount ?? 0) + 1,
        } : {}),
      },
      conversationId,
      toolCallId ? commandResolution?.matchScope : undefined,
      messageId,
    );
  }
  if (toolCallId && commandResolution && !commandResolution.record) {
    recordToolProjectionRejection(toolCallId, ev, commandResolution, conversationId);
  }
  addInspectorPayload(
    toolCallId || commandTool ? "tool_call" : "message",
    toolCallId || commandTool?.id || messageId || "command-output",
    {
      event: ev.type,
      conversation_id: conversationId,
      message_id: ev.message_id,
      turn_id: ev.turn_id,
      id: ev.id,
      tool_call_id: ev.tool_call_id,
      stream: batch.stream,
      output: batch.output,
      projected: Boolean(commandTool),
      ...(commandResolution?.reason ? { projection_reason: commandResolution.reason } : {}),
    },
  );
}

export function createToolOutputStreamBuffer(
  onFlush: (batch: ToolOutputStreamChunk) => void = applyBatchedToolOutputChunk,
): ToolOutputStreamBuffer {
  // Desktop 49173 nM / nL coalesce independent command items, then drain
  // before lifecycle events. Preserve MiniCode's immediate first chunk,
  // per-stream sequence checks and legacy implicit command ordering.
  const streams = new Map<string, { key: string; seq?: number; pending?: ToolOutputStreamChunk }>();
  let rafId: number | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;

  const chunkKey = (chunk: ToolOutputStreamChunk): string => JSON.stringify([
    chunk.kind,
    chunk.conversationId ?? "",
    chunk.messageId ?? "",
    chunk.toolCallId,
    chunk.explicitId,
    chunk.stream ?? "",
    chunk.scope?.turnId ?? "",
    chunk.scope?.iterationId ?? "",
    chunk.scope?.stepId ?? "",
  ]);

  const flushNow = (reset = false) => {
    const batches: ToolOutputStreamChunk[] = [];
    for (const [id, stream] of streams) {
      if (stream.pending) batches.push(stream.pending);
      if (reset || !stream.pending) streams.delete(id);
      else stream.pending = undefined;
    }
    // Detach every batch before a store listener can enqueue more output.
    for (const batch of batches) onFlush(batch);
  };

  const flush = () => {
    generation += 1;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    flushNow(true);
  };

  const scheduleFlush = () => {
    if (rafId !== null) return;
    const scheduledGeneration = generation;
    rafId = requestAnimationFrame(() => {
      if (scheduledGeneration !== generation) return;
      rafId = null;
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      flushNow();
    });
    timeoutId = setTimeout(() => {
      if (scheduledGeneration !== generation) return;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      timeoutId = null;
      flushNow();
    }, 50);
  };

  return {
    push(chunk) {
      const id = chunk.explicitId ? JSON.stringify([chunk.conversationId, chunk.toolCallId]) : "";
      const key = chunkKey(chunk);
      const stream = streams.get(id);
      if (!stream || stream.key !== key) {
        // A missing command id can refer to a previously explicit tool. Keep
        // those events serial, as well as scope or stdout/stderr transitions.
        if (stream || (id ? streams.has("") : streams.size > 0)) flush();
        streams.set(id, { key, seq: chunk.seq });
        scheduleFlush();
        onFlush(chunk);
        return;
      }
      if (chunk.seq !== undefined) {
        if (stream.seq !== undefined && chunk.seq <= stream.seq) return;
        stream.seq = chunk.seq;
      }
      const pending = stream.pending;
      if (pending) {
        pending.output = appendBoundedOutput(pending.output, chunk.output);
        if (chunk.seq !== undefined) pending.seq = chunk.seq;
        pending.rawEvent = chunk.rawEvent;
      } else {
        stream.pending = { ...chunk };
      }
      scheduleFlush();
    },
    flush,
    destroy: flush,
  };
}

const clearMissingWorkspaceBinding = (conversationId?: string) => {
  const owner = conversationId?.trim();
  if (!owner) return;
  useAppStore.setState((state) => {
    const targetId = owner;
    const ownsActiveWorkspace = state.conversationId === targetId;
    return {
      ...(ownsActiveWorkspace
        ? {
            workingDirectory: "",
            workspaceGit: null,
            fileTreeVersion: state.fileTreeVersion + 1,
          }
        : {}),
      conversations: state.conversations.map((conversation) =>
        conversation.id === targetId
          ? { ...conversation, workspaceRoot: "", worktreePath: "", gitIsolated: false }
          : conversation,
      ),
    };
  });
};

const isStaleApprovalResponseError = (content: string): boolean =>
  /^(?:Approval|Question) request '.+' is no longer pending$/i.test(content.trim());

const isTransientCommandBacklogError = (err: { error_type?: string; error_code?: string }, message: string): boolean =>
  err.error_code === "command.backlog" ||
  (err.error_type === "rate_limit" && /too many pending commands/i.test(message));

// A recoverable error does not seal the turn, so its sanitized text has to
// survive until the terminal `done` arrives and decides the real status.
// Keyed by the same conversation/message identity as the typed stream items so
// concurrent turns in one conversation cannot consume each other's error.
type PendingRecoverableFailure = { text: string; recoverable: true };
const pendingRecoverableFailures = new Map<string, PendingRecoverableFailure>();
const MAX_PENDING_RECOVERABLE_FAILURES = 256;

const recoverableFailureKey = (conversationId?: string, messageId?: string) =>
  `${conversationId?.trim() || "__unowned__"}:${messageId?.trim() || "__latest__"}`;

const rememberRecoverableFailureText = (
  conversationId: string | undefined,
  messageId: string | undefined,
  text: string,
) => {
  const key = recoverableFailureKey(conversationId, messageId);
  if (!text.trim()) return;
  // A provider can disconnect after a recoverable error and before DONE. Keep
  // a bounded FIFO so those orphaned entries cannot grow for the lifetime of
  // the desktop process.
  if (!pendingRecoverableFailures.has(key)) {
    while (pendingRecoverableFailures.size >= MAX_PENDING_RECOVERABLE_FAILURES) {
      const oldest = pendingRecoverableFailures.keys().next().value;
      if (typeof oldest !== "string") break;
      pendingRecoverableFailures.delete(oldest);
    }
  }
  pendingRecoverableFailures.set(key, { text, recoverable: true });
};

const takeRecoverableFailure = (
  conversationId: string | undefined,
  messageId: string | undefined,
): PendingRecoverableFailure | undefined => {
  const key = recoverableFailureKey(conversationId, messageId);
  const fallbackKey = recoverableFailureKey(conversationId);
  const failure = pendingRecoverableFailures.get(key)
    ?? pendingRecoverableFailures.get(fallbackKey);
  pendingRecoverableFailures.delete(key);
  if (fallbackKey !== key) pendingRecoverableFailures.delete(fallbackKey);
  return failure;
};

const recoverMissingConversation = (conversationId?: string) => {
  const missingId = conversationId?.trim();
  if (!missingId) return;
  useAppStore.getState().finishAgentProgress(missingId, "failed");
  useAppStore.getState().finishStreaming(missingId, undefined, "failed");
  useAppStore.getState().clearPendingProviderProgress(missingId);
  useAppStore.setState((state) => {
    const remaining = state.conversations.filter((conversation) => conversation.id !== missingId);
    const { [missingId]: _messages, ...conversationMessages } = state.conversationMessages;
    const { [missingId]: _streaming, ...conversationStreaming } = state.conversationStreaming;
    return {
      conversations: remaining,
      conversationMessages,
      conversationStreaming,
      ...(state.conversationId === missingId
        ? {
            conversationId: null,
            activeGoal: null,
            messages: [] as ChatMessage[],
            isStreaming: false,
            toolCallCount: 0,
          }
        : {}),
    };
  });
  sendClientCommand({ type: "conversation.list" });
};

const CHAT_SCOPED_EVENT_TYPES = new Set<string>([
  "thinking_delta",
  "thinking",
  "text_delta",
  "agent_message.delta",
  "item.started",
  "item.completed",
  "image_chunk",
  "tool_call",
  "tool_output_delta",
  "command_output_chunk",
  "tool_result",
  "permission.decision",
  "agent.item",
  "agent.item.delta",
  "done",
  "stream_resume",
]);

type ToolCallScope = { turnId?: string; iterationId?: string; stepId?: string };

type ToolCallResolution = {
  record?: ToolCallRecord;
  /** Scope used to locate the record in the store update. */
  matchScope?: ToolCallScope;
  migrated?: boolean;
  reason?: string;
};

const scopeFields: Array<[keyof ToolCallScope, keyof ToolCallRecord]> = [
  ["turnId", "turnId"],
  ["iterationId", "iterationId"],
  ["stepId", "stepId"],
];

const toolCallScopeFromEvent = (event: { turn_id?: string; iteration_id?: string; step_id?: string }): ToolCallScope | undefined => {
  const scope: ToolCallScope = {};
  if (event.turn_id) scope.turnId = event.turn_id;
  if (event.iteration_id) scope.iterationId = event.iteration_id;
  if (event.step_id) scope.stepId = event.step_id;
  return scope.turnId || scope.iterationId || scope.stepId ? scope : undefined;
};

const toolCallMatchesScope = (
  candidate: ReturnType<typeof getToolCallsFromMessage>[number],
  scope?: ToolCallScope,
): boolean => {
  if (!scope) return true;
  // A supplied scope field is an assertion, not a hint. A candidate that does
  // not carry that field cannot satisfy the assertion (the one explicit
  // lifecycle migration is resolved below before this matcher is used).
  return scopeFields.every(([incomingKey, recordKey]) => {
    const incoming = scope[incomingKey];
    return !incoming || candidate[recordKey] === incoming;
  });
};

const toolCallScopeFromRecord = (record: ToolCallRecord): ToolCallScope | undefined => {
  const scope: ToolCallScope = {};
  if (record.turnId) scope.turnId = record.turnId;
  if (record.iterationId) scope.iterationId = record.iterationId;
  if (record.stepId) scope.stepId = record.stepId;
  return scope.turnId || scope.iterationId || scope.stepId ? scope : undefined;
};

const finiteEventSeq = (event: unknown): number | undefined => {
  const value = Number((event as { seq?: unknown }).seq);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
};

const canMigrateToolCallScope = (
  record: ToolCallRecord,
  incoming: ToolCallScope,
  messageId?: string,
): boolean => {
  if (!messageId || isTerminalToolCallStatus(record.status)) return false;
  if ((record.scopeMigrationCount ?? 0) >= 1) return false;
  let conflicts = 0;
  let additions = 0;
  for (const [incomingKey, recordKey] of scopeFields) {
    const next = incoming[incomingKey];
    if (!next) continue;
    const previous = record[recordKey];
    if (!previous) additions += 1;
    else if (previous !== next) conflicts += 1;
  }
  // Adding missing lifecycle metadata is harmless; changing one identity
  // field is the compatibility bridge for pre-refactor streams whose first
  // event used run_id and later events used the assistant turn id. Two or
  // more conflicting fields are a different call and must not be projected.
  return conflicts <= 1 && (conflicts > 0 || additions > 0);
};

const legacyImageArtifactId = (
  event: ServerEvent,
  conversationId: string,
  image: ImageChunkEvent,
): string => {
  const imageData = "image_data" in image && typeof image.image_data === "string"
    ? image.image_data
    : "";
  const eventIdentity = event.event_id
    || (Number.isSafeInteger(event.seq) ? `seq:${event.seq}` : "")
    || event.timestamp
    || `${imageData.length}:${imageData.slice(0, 64)}:${imageData.slice(-64)}`;
  return `legacy-image-${stableTextHash(
    `${conversationId}:${image.message_id}:${image.media_type}:${eventIdentity}`,
  )}`;
};

const decodedBase64ByteLength = (value: string): number => {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((value.length * 3) / 4) - padding);
};

const eventTurnId = (event: unknown): string | undefined => {
  const value = (event as { turn_id?: unknown; turnId?: unknown }).turn_id
    ?? (event as { turn_id?: unknown; turnId?: unknown }).turnId;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
};

const isHiddenReasoningEvent = (event: unknown): boolean => {
  if (!event || typeof event !== "object") return false;
  const payload = event as Record<string, unknown>;
  if (payload.type !== "thinking" && payload.type !== "thinking_delta") return false;
  return isHiddenProviderReasoning(payload);
};

const messagesForConversation = (conversationId?: string, messageId?: string): ChatMessage[] => {
  const state = useAppStore.getState();
  const targetId = conversationId?.trim();
  if (!targetId) return [];
  const messages = targetId === state.conversationId
      ? state.messages
      : state.sideChats[targetId]?.messages ?? state.conversationMessages[targetId] ?? [];
  const targetMessageId = messageId?.trim();
  return targetMessageId ? messageIndices(messages, targetMessageId).map((index) => messages[index]) : messages;
};

const hasStreamingAssistantForConversation = (conversationId?: string, messageId?: string): boolean =>
  messagesForConversation(conversationId, messageId).some((message) =>
    message.role === "assistant" && (message.isStreaming || message.isThinkingStreaming),
  );

const hasTerminalAssistantForConversation = (conversationId?: string, messageId?: string): boolean =>
  Boolean(messageId) && messagesForConversation(conversationId, messageId).some((message) =>
    message.role === "assistant" &&
    !message.isStreaming &&
    !message.isThinkingStreaming &&
    Boolean(message.terminalStatus) &&
    !isInFlightProjection(message),
  );

const clearStreamingFlagIfNoLiveAssistant = (conversationId?: string) => {
  if (!conversationId?.trim()) return;
  if (hasStreamingAssistantForConversation(conversationId)) return;
  useAppStore.setState((state) => {
    const targetId = conversationId.trim();
    return {
      ...(!targetId || targetId === state.conversationId ? { isStreaming: false } : {}),
      conversationStreaming: targetId
        ? { ...state.conversationStreaming, [targetId]: false }
        : state.conversationStreaming,
    };
  });
};

const resolveToolCall = (
  id: string,
  conversationId?: string,
  scope?: ToolCallScope,
  messageId?: string,
  incomingSeq?: number,
): ToolCallResolution => {
  const state = useAppStore.getState();
  const targetId = conversationId?.trim();
  if (!targetId) return { reason: "missing_conversation_owner" };
  const allMessages = targetId === state.conversationId
      ? state.messages
      : state.sideChats[targetId]?.messages ?? state.conversationMessages[targetId] ?? [];
  const candidates = toolCallLocations(allMessages, id, messageId).map(({ record }) => record);
  if (candidates.length === 0) return { reason: "tool_call_not_found" };
  const freshCandidates = incomingSeq === undefined
    ? candidates
    : candidates.filter((candidate) => {
        const previous = typeof candidate.seq === "number" && Number.isSafeInteger(candidate.seq)
          ? candidate.seq
          : undefined;
        return previous === undefined || incomingSeq > previous;
      });
  if (freshCandidates.length === 0) return { reason: "stale_event_seq" };
  if (!scope) {
    if (freshCandidates.length !== 1) return { reason: "ambiguous_unscoped_tool_call" };
    return { record: freshCandidates[0] };
  }
  const exact = freshCandidates.filter((candidate) => toolCallMatchesScope(candidate, scope));
  if (exact.length === 1) return { record: exact[0], matchScope: scope };
  if (exact.length > 1) return { reason: "ambiguous_scoped_tool_call" };
  if (freshCandidates.length === 1 && !hasTerminalAssistantForConversation(conversationId, messageId)
    && canMigrateToolCallScope(freshCandidates[0], scope, messageId)) {
    return {
      record: freshCandidates[0],
      matchScope: toolCallScopeFromRecord(freshCandidates[0]),
      migrated: true,
    };
  }
  return { reason: "tool_call_scope_mismatch" };
};

const recordToolProjectionRejection = (
  id: string,
  event: ServerEvent,
  resolution: ToolCallResolution,
  conversationId: string | undefined,
): void => {
  if (resolution.record) return;
  addInspectorPayload("tool_call", id || "unknown", {
    event: event.type,
    projected: false,
    projection_reason: resolution.reason || "unresolved_tool_call",
    conversation_id: conversationId,
    message_id: eventMessageId(event),
    turn_id: eventTurnId(event),
    iteration_id: (event as unknown as { iteration_id?: unknown }).iteration_id,
    step_id: (event as unknown as { step_id?: unknown }).step_id,
    seq: finiteEventSeq(event),
  });
};

const latestRunningCommandTool = (conversationId?: string, messageId?: string) => {
  const records = messagesForConversation(conversationId, messageId).flatMap(getToolCallsFromMessage);
  return records
    .filter((record) =>
      isCommandToolRecord(record) &&
      (record.status === "running" || record.status === "pending"),
    )
    .at(-1);
};

const appendBoundedOutput = (current: string | undefined, chunk: string): string => {
  const maxChars = 64 * 1024;
  const omissionPattern = /\n\[\.\.\. (\d+) characters omitted \.\.\.\]\n/;
  const existing = current ?? "";
  const previousMarker = existing.match(omissionPattern);
  const previousOmitted = Number(previousMarker?.[1] ?? 0) || 0;
  const retained = previousMarker
    ? existing.replace(omissionPattern, "")
    : existing;
  const combined = `${retained}${chunk}`;
  const totalChars = previousOmitted + combined.length;
  if (totalChars <= maxChars) return combined;

  let marker = "";
  let retainedChars = maxChars;
  let omitted = Math.max(0, totalChars - retainedChars);
  // The marker width depends on the omitted count. Two passes reach a stable
  // width even when the count crosses a decimal boundary.
  for (let pass = 0; pass < 2; pass += 1) {
    marker = `\n[... ${omitted} characters omitted ...]\n`;
    retainedChars = Math.max(0, maxChars - marker.length);
    omitted = Math.max(0, totalChars - retainedChars);
  }
  marker = `\n[... ${omitted} characters omitted ...]\n`;
  retainedChars = Math.max(0, maxChars - marker.length);
  const headChars = Math.floor(retainedChars / 2);
  const tailChars = retainedChars - headChars;
  return `${combined.slice(0, headChars)}${marker}${combined.slice(-tailChars)}`;
};

const staleTurnEventKeys = new Set<string>();
const MAX_STALE_TURN_EVENT_KEYS = 256;
const latestResumeEventSeqs = new Map<string, number>();
const latestResumeEventSeqByMessage = new Map<string, number>();
const latestLiveStreamEventSeqs = new Map<string, number>();
const MAX_RESUME_EVENT_SEQ_KEYS = 256;

const turnEventKey = (conversationId?: string, messageId?: string) =>
  `${conversationId?.trim() || "__unowned__"}:${messageId?.trim() || ""}`;

const rememberBoundedSeq = (target: Map<string, number>, key: string, eventSeq: number) => {
  const existing = target.get(key);
  const next = existing !== undefined ? Math.max(existing, eventSeq) : eventSeq;
  if (target.has(key)) target.delete(key);
  target.set(key, next);
  while (target.size > MAX_RESUME_EVENT_SEQ_KEYS) {
    const oldest = target.keys().next().value;
    if (typeof oldest !== "string") break;
    target.delete(oldest);
  }
};

const rememberResumeEventSeq = (key: string, eventSeq: number, messageKey?: string) => {
  rememberBoundedSeq(latestResumeEventSeqs, key, eventSeq);
  if (messageKey) rememberBoundedSeq(latestResumeEventSeqByMessage, messageKey, eventSeq);
};

const rememberLiveStreamEventSeq = (key: string, eventSeq: number, messageKey?: string) => {
  rememberBoundedSeq(latestLiveStreamEventSeqs, key, eventSeq);
  if (messageKey) rememberBoundedSeq(latestLiveStreamEventSeqs, messageKey, eventSeq);
};

const extractSourceEventSeq = (event: ServerEvent): number | undefined => {
  const raw = (event as { source_event_seq?: unknown }).source_event_seq;
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
};

const extractStructuredMemoryCitation = (candidate: unknown): Record<string, unknown> | null => {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
  const record = candidate as Record<string, unknown>;
  const hasEntries = Array.isArray(record.entries) && record.entries.length > 0;
  const hasRollouts = (Array.isArray(record.rollout_ids) && record.rollout_ids.length > 0)
    || (Array.isArray(record.rolloutIds) && record.rolloutIds.length > 0);
  return hasEntries || hasRollouts ? record : null;
};

const attachMemoryCitationToMessage = (
  conversationId: string | undefined,
  messageId: string | undefined,
  rawMemoryCitation: unknown,
): void => {
  const memoryCitation = extractStructuredMemoryCitation(rawMemoryCitation);
  if (!memoryCitation) return;
  const owner = conversationId?.trim();
  const targetId = messageId?.trim();
  const patchList = (list: ChatMessage[]): ChatMessage[] => {
    let idx = -1;
    if (targetId) {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i].id === targetId) { idx = i; break; }
      }
    }
    if (idx < 0) {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i].role === "assistant") { idx = i; break; }
      }
    }
    if (idx < 0) return list;
    const next = [...list];
    next[idx] = {
      ...next[idx],
      ...({ memory_citation: memoryCitation } as Record<string, unknown>),
    } as ChatMessage;
    return next;
  };
  useAppStore.setState((state) => {
    if (owner && state.sideChats[owner]) {
      const side = state.sideChats[owner];
      const patched = patchList(side.messages);
      if (patched === side.messages) return {};
      return {
        sideChats: {
          ...state.sideChats,
          [owner]: { ...side, messages: patched },
        },
      };
    }
    const patchActive = !owner || state.conversationId === owner;
    const nextMessages = patchActive ? patchList(state.messages) : state.messages;
    const existingScoped = owner ? state.conversationMessages[owner] : undefined;
    const nextScoped = existingScoped ? patchList(existingScoped) : undefined;
    if (nextMessages === state.messages && nextScoped === existingScoped) return {};
    return {
      ...(nextMessages !== state.messages ? { messages: nextMessages } : {}),
      ...(owner && nextScoped && nextScoped !== existingScoped
        ? { conversationMessages: { ...state.conversationMessages, [owner]: nextScoped } }
        : {}),
    };
  });
};

const streamResumeRejectionReason = (
  event: {
    turn_id?: string;
    stream_status?: string;
    last_event_type?: string;
    event_seq?: number;
  },
  conversationId: string,
  messageId?: string,
): string | undefined => {
  const owner = conversationId.trim();
  const targetMessageId = messageId?.trim();
  if (!owner || !targetMessageId) return "missing_owner_or_message";

  const target = messagesForConversation(owner, targetMessageId).find((message) =>
    message.role === "assistant",
  );
  if (
    target
    && !isInFlightProjection(target)
    && (target.terminalStatus || (!target.isStreaming && target.completedAt))
  ) {
    return "target_already_terminal";
  }
  const incomingTurnId = String(event.turn_id || "").trim();
  if (incomingTurnId && target?.turnId && target.turnId !== incomingTurnId) {
    return "turn_mismatch";
  }
  const messages = messagesForConversation(owner);
  const targetIndex = messages.findIndex((message) => message.role === "assistant" && message.id === targetMessageId);
  let latestUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (isUserTurnBoundary(messages[index])) {
      latestUserIndex = index;
      break;
    }
  }
  if (targetIndex >= 0 && targetIndex < latestUserIndex) return "newer_user_turn_exists";
  const resumeBoundary = targetIndex >= 0 ? targetIndex : latestUserIndex;
  const newerStreamingAssistant = messages.some((message, index) =>
    message.role === "assistant"
    && message.id !== targetMessageId
    && index > resumeBoundary
    && !message.queueState
    && Boolean(message.isStreaming || message.isThinkingStreaming),
  );
  if (newerStreamingAssistant) {
    return "newer_turn_is_streaming";
  }

  const streamStatus = String(event.stream_status || "").trim().toLowerCase();
  if (["completed", "partial", "failed", "cancelled", "interrupted"].includes(streamStatus)) {
    return "snapshot_is_terminal";
  }
  const lastEventType = String(event.last_event_type || "").trim().toLowerCase();
  if (["done", "agent.run.completed"].includes(lastEventType)) {
    return "snapshot_crossed_terminal_fence";
  }

  const eventSeq = Number(event.event_seq);
  if (Number.isSafeInteger(eventSeq) && eventSeq >= 0) {
    const messageKey = turnEventKey(owner, targetMessageId);
    const key = `${messageKey}:${incomingTurnId}`;
    const previous = latestResumeEventSeqs.get(key);
    if (previous !== undefined && eventSeq < previous) return "stale_event_seq";
    const previousLive = latestLiveStreamEventSeqs.get(key) ?? latestLiveStreamEventSeqs.get(messageKey);
    if (previousLive !== undefined && eventSeq < previousLive) return "stale_event_seq";
  }
  return undefined;
};

const rememberStaleTurnEventKey = (key: string) => {
  // A stale key is only consumed when its late event actually arrives. A turn
  // that is abandoned mid-flight (disconnect, conversation delete) never
  // delivers one, so keep a bounded FIFO instead of growing for the lifetime
  // of the desktop process.
  if (staleTurnEventKeys.has(key)) return;
  while (staleTurnEventKeys.size >= MAX_STALE_TURN_EVENT_KEYS) {
    const oldest = staleTurnEventKeys.values().next().value;
    if (typeof oldest !== "string") break;
    staleTurnEventKeys.delete(oldest);
  }
  staleTurnEventKeys.add(key);
};

const markStaleTurnEventIfMissing = (conversationId?: string, messageId?: string, toolEvent?: {
  type: string; id?: string; tool_call_id?: string; turn_id?: string; call_source?: ToolCallRecord["callSource"];
}): boolean => {
  // An event without an owner is inspector-only. Never compare it with the
  // active conversation's stream or add it to the stale-turn fence.
  if (!conversationId?.trim()) return false;
  if (!messageId) return false;
  // A yielded cell retains its original tool records after the turn ends.
  // Only its published receipt and exact leaf source can cross DONE.
  if (toolEvent && messagesForConversation(conversationId, messageId).some(message => isCodeCellToolFact(message, {
    id: toolEvent.tool_call_id || toolEvent.id || "", turnId: toolEvent.turn_id, callSource: toolEvent.call_source,
  }, toolEvent.type === "tool_call" ? "start" : "update"))) return false;
  if (hasTerminalAssistantForConversation(conversationId, messageId)) return true;
  if (hasStreamingAssistantForConversation(conversationId, messageId)) return false;
  if (!hasStreamingAssistantForConversation(conversationId)) return false;
  rememberStaleTurnEventKey(turnEventKey(conversationId, messageId));
  return true;
};
const activateQueuedTurnFromFirstStreamEvent = (conversationId?: string, messageId?: string): void => {
  const targetConversationId = conversationId?.trim();
  const targetMessageId = messageId?.trim();
  if (!targetConversationId || !targetMessageId) return;
  const queued = messagesForConversation(targetConversationId, targetMessageId).some((message) =>
    message.role === "assistant" && message.queueState === "queued",
  );
  if (!queued) return;
  applyUserMessageQueueUpdate({
    type: "user_message.queue.updated",
    status: "dequeued",
    conversation_id: targetConversationId,
    message_id: targetMessageId,
  });
};

const consumeKnownStaleTurnEvent = (conversationId?: string, messageId?: string): boolean => {
  if (!messageId) return false;
  const key = turnEventKey(conversationId, messageId);
  if (!staleTurnEventKeys.has(key)) return false;
  staleTurnEventKeys.delete(key);
  return true;
};

const terminalMessageIdForEvent = (conversationId?: string, messageId?: string): string | undefined => {
  if (!messageId) return undefined;
  return messageId;
};

const resolveTerminalEventTarget = (
  conversationId?: string,
  messageId?: string,
  turnId?: string,
  allowSealed = false,
): { stale: boolean; messageId?: string } => {
  if (messageId && hasTerminalAssistantForConversation(conversationId, messageId)) {
    const message = messagesForConversation(conversationId, messageId).find((item) => item.role === "assistant");
    return { stale: !allowSealed || Boolean(turnId && message?.turnId && turnId !== message.turnId), messageId };
  }
  const streamingAssistants = messagesForConversation(conversationId).filter((message) =>
    message.role === "assistant" && (message.isStreaming || message.isThinkingStreaming),
  );
  if (messageId) {
    const exact = streamingAssistants.find((message) => message.id === messageId);
    if (exact) {
      return {
        stale: Boolean(turnId && exact.turnId && exact.turnId !== turnId),
        messageId: exact.id,
      };
    }
  }
  if (turnId) {
    const byTurn = streamingAssistants.find((message) => message.turnId === turnId);
    if (byTurn) return { stale: false, messageId: byTurn.id };
  }
  if (streamingAssistants.length > 0 && (messageId || turnId)) return { stale: true };
  return { stale: false, messageId };
};

const outputPreviewUpdates = (
  current: ReturnType<typeof getToolCallsFromMessage>[number] | undefined,
  chunk: string,
  stream?: string,
) => {
  const outputPreview = appendBoundedOutput(current?.outputPreview, chunk);
  const streamName = stream?.toLowerCase() === "stderr" ? "stderr" : "stdout";
  if (streamName === "stderr") {
    return {
      outputPreview,
      stderrPreview: appendBoundedOutput(current?.stderrPreview, chunk),
    };
  }
  return {
    outputPreview,
    stdoutPreview: appendBoundedOutput(current?.stdoutPreview, chunk),
  };
};

const usageFromDoneEvent = (e: ServerEvent): NonNullable<ChatSlice["lastUsage"]> | undefined => {
  const usage = (e as unknown as { usage?: { input_tokens?: number; ordinary_input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; cache_deleted_input_tokens?: number; prompt_cache_total_tokens?: number; prompt_cache_hit_rate?: number; reasoning_output_tokens?: number; cost_usd?: number; input_includes_cache_read?: boolean; input_includes_cache_write?: boolean } }).usage;
  if (!usage) return undefined;
  const hasReportedTokens =
    Number(usage.input_tokens ?? 0) > 0
    || Number(usage.ordinary_input_tokens ?? 0) > 0
    || Number(usage.output_tokens ?? 0) > 0
    || Number(usage.cache_read_input_tokens ?? 0) > 0
    || Number(usage.cache_creation_input_tokens ?? 0) > 0
    || Number(usage.cache_deleted_input_tokens ?? 0) > 0
    || Number(usage.prompt_cache_total_tokens ?? 0) > 0
    || Number(usage.reasoning_output_tokens ?? 0) > 0
    || Number(usage.cost_usd ?? 0) > 0;
  if (!hasReportedTokens) return undefined;
  const result: NonNullable<ChatSlice["lastUsage"]> = {
    input: usage.input_tokens ?? 0,
    ordinaryInput: usage.ordinary_input_tokens,
    inputIncludesCacheRead: usage.input_includes_cache_read,
    inputIncludesCacheWrite: usage.input_includes_cache_write,
    output: usage.output_tokens ?? 0,
    cacheRead: usage.cache_read_input_tokens ?? 0,
    cacheWrite: usage.cache_creation_input_tokens ?? 0,
    reasoning: usage.reasoning_output_tokens ?? 0,
  };
  if (Number(usage.cache_deleted_input_tokens ?? 0) > 0) {
    result.cacheDeleted = Number(usage.cache_deleted_input_tokens);
  }
  if (Number.isFinite(Number(usage.prompt_cache_total_tokens))) {
    result.promptCacheTotal = Number(usage.prompt_cache_total_tokens);
  }
  if (Number.isFinite(Number(usage.prompt_cache_hit_rate))) {
    result.promptCacheHitRate = Number(usage.prompt_cache_hit_rate);
  }
  return result;
};

const providerRawFromDoneEvent = (e: ServerEvent): Record<string, unknown> | undefined => {
  const value = (e as unknown as { provider_raw?: unknown }).provider_raw;
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
};

const providerUsageFromDoneUsage = (
  usage: NonNullable<ChatSlice["lastUsage"]> | undefined,
): ProviderUsageSummary | undefined =>
  usage ? {
    input: usage.input,
    ordinaryInput: usage.ordinaryInput,
    inputIncludesCacheRead: usage.inputIncludesCacheRead,
    inputIncludesCacheWrite: usage.inputIncludesCacheWrite,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    cacheDeleted: usage.cacheDeleted,
    promptCacheTotal: usage.promptCacheTotal,
    promptCacheHitRate: usage.promptCacheHitRate,
    reasoning: usage.reasoning ?? 0,
  } : undefined;

const applyChatStreamEvent = (
  e: ServerEvent,
  conversationId: string | undefined,
  handlers: ChatStreamHandlers,
): boolean => {
  try {
  const eventOwner = (e as unknown as { conversation_id?: unknown }).conversation_id;
  const explicitConversationId = typeof eventOwner === "string" && eventOwner.trim()
    ? eventOwner.trim()
    : undefined;
  const fallbackConversationId = conversationId?.trim() || undefined;
  // Errors may legitimately be session/global. Never borrow the renderer's
  // active conversation for an unowned error, otherwise an invalid command or
  // transport failure can terminate an unrelated in-flight turn.
  conversationId = e.type === "error"
    ? explicitConversationId
    : explicitConversationId ?? fallbackConversationId;
  if (CHAT_SCOPED_EVENT_TYPES.has(e.type) && !conversationId) {
    addInspectorPayload("message", `unowned:${e.type}:${eventMessageId(e) || "event"}`, {
      event: e.type,
      unowned: true,
      payload: e,
    });
    return true;
  }
  const { textStreamBuffer, thinkingStreamBuffer } = handlers;
  const s = useAppStore.getState();
  if (conversationId && e.type !== "done" && e.type !== "error") {
    const messageId = eventMessageId(e);
    adoptGeneratedConversation(conversationId, messageId);
    activateQueuedTurnFromFirstStreamEvent(conversationId, messageId);
    // ejvA.f / Nog0.U use local receipt for first work, never for the sleep deadline.
    // A standalone compaction is a system item, with no assistant clock to bind.
    const itemEvent = e.type === "item.started" || e.type === "item.completed";
    if (!itemEvent || messageId) {
      const workItem = itemEvent && e.item && e.item.type !== "user_message" && !isReplayedChatEvent(e);
      s.bindStreamingTurn(conversationId, messageId, eventTurnId(e), undefined, undefined,
        workItem ? Date.now() : undefined);
    }
  }
  if ((e.type === "item.started" || e.type === "item.completed") && e.item?.type === "sleep") {
    const messageId = eventMessageId(e);
    const turnId = eventTurnId(e);
    if (!conversationId || !messageId || !turnId || markStaleTurnEventIfMissing(conversationId, messageId)) return true;
    flushLiveBuffers(handlers);
    // Older desktop WS envelopes have the event timestamp only. Never
    // substitute the earlier tool announcement or a local replay time.
    const eventTime = e.timestamp ? Date.parse(e.timestamp) : null;
    s.recordSleepItem({ type: "sleep", id: e.item.id, durationMs: e.item.duration_ms,
      startedAtMs: e.started_at_ms ?? (e.type === "item.started" ? eventTime : null),
      completedAtMs: e.type === "item.completed" ? e.completed_at_ms ?? eventTime : null,
    }, conversationId, messageId, turnId);
    return true;
  }
  switch (e.type) {
    case "thinking_delta":
    case "thinking": {
      const ev = e as unknown as {
        content?: string;
        source?: string;
        visibility?: string;
        phase?: string;
        provider_reasoning_type?: string;
        item_id?: string;
        content_index?: number;
        lifecycle?: "start" | "delta" | "end" | string;
      };
      const messageId = eventMessageId(e);
      if (markStaleTurnEventIfMissing(conversationId, messageId)) return true;
      if (ev.lifecycle === "start") {
        flushLiveBuffers(handlers);
        s.settleThinking(conversationId, messageId);
      }
      if (!isHiddenReasoningEvent(e) && ev.content) {
        // Don't force-flush the text buffer here: thinking is a parallel visual
        // channel, not a sequence boundary. The text buffer flushes on its own
        // rAF (≤16ms); flushing here defeated coalescing during interleaved
        // text+thinking streaming. (text→thinking ordering is preserved because
        // GLM/Claude emit thinking BEFORE answer text, and tool_call/agent.item
        // still flush at real boundaries below.)
        // Route through the rAF thinking buffer (one store update per frame
        // instead of one per token) when available; fall back to direct write.
        const thinkingMeta = {
          source: ev.source,
          visibility: ev.visibility,
          phase: ev.phase,
          providerReasoningType: ev.provider_reasoning_type,
          item_id: ev.item_id,
          content_index: ev.content_index,
          lifecycle: ev.lifecycle,
        };
        if (thinkingStreamBuffer) {
          thinkingStreamBuffer.push(ev.content, conversationId, undefined, thinkingMeta, messageId);
        } else {
          useAppStore.getState().appendThinkingChunk(ev.content, conversationId, thinkingMeta, messageId);
        }
      }
      if (ev.lifecycle === "end") {
        flushLiveBuffers(handlers);
        useAppStore.getState().settleThinking(conversationId, messageId);
      }
      return true;
    }
    case "item.started": {
      const ev = e as unknown as {
        item?: { id?: string; type?: string; source?: string; started_at?: number };
      };
      const messageId = eventMessageId(e);
      if (ev.item?.type === "context_compaction" && !messageId) {
        s.upsertSystemMessage(ev.item.id!, "", { conversationId, process: { id: ev.item.id!, itemKind: "context_compaction", content: "",
          source: ev.item.source, status: "running", startedAt: ev.item.started_at, timestamp: ev.item.started_at } });
        return true;
      }
      if (markStaleTurnEventIfMissing(conversationId, messageId)) return true;
      if (ev.item?.type === "user_message") {
        flushLiveBuffers(handlers);
        const item = ev.item as unknown as UserMessageItem;
        s.recordTurnUserInput(hydrateMessages([item.message as BackendTranscriptMessage])[0], conversationId!, messageId!);
        captureCommittedUserMessage(conversationId!, item.id);
      } else if (ev.item?.type === "agent_message") {
        // An item start is an ordered content boundary. Settle reasoning first
        // so a pending final reasoning delta cannot land behind the empty text
        // block created below and split one reasoning item into two cells.
        flushLiveBuffers(handlers);
        s.startAgentMessage(
          ev.item.id || "agent-message",
          conversationId,
          messageId,
          ev.item.source,
        );
      } else if (ev.item?.type === "context_compaction") {
        flushLiveBuffers(handlers);
        s.appendProcessItem({ id: ev.item.id!, itemKind: "context_compaction", content: "", source: ev.item.source,
          status: "running", startedAt: ev.item.started_at, timestamp: ev.item.started_at }, conversationId, messageId);
      }
      return true;
    }
    case "agent_message.delta": {
      const ev = e as unknown as { item_id?: string; delta?: string; source?: string };
      const messageId = eventMessageId(e);
      if (markStaleTurnEventIfMissing(conversationId, messageId)) return true;
      if (ev.delta) {
        textStreamBuffer.push(
          ev.delta,
          conversationId,
          ev.item_id || "agent-message",
          { source: ev.source },
          messageId,
        );
      }
      return true;
    }
    case "item.completed": {
      const ev = e as unknown as {
        item?: { id?: string; type?: string; text?: string; source?: string; status?: string; started_at?: number; finished_at?: number; delivery?: "async"; questions?: import("../stores/types").AsyncUserQuestion[] };
        finish_reason?: string;
        provider_raw?: Record<string, unknown>;
        attachments?: Array<{ path: string; size: number; is_image: boolean; purpose?: "output" | "tool_result" }>;
      };
      const messageId = eventMessageId(e);
      if (ev.item?.type === "context_compaction" && !messageId) {
        s.upsertSystemMessage(ev.item.id!, "", { conversationId, process: { id: ev.item.id!, itemKind: "context_compaction", content: "",
          source: ev.item.source, status: ev.item.status === "interrupted" ? "interrupted" : "completed", startedAt: ev.item.started_at,
          finishedAt: ev.item.finished_at, timestamp: ev.item.started_at } });
        return true;
      }
      if (markStaleTurnEventIfMissing(conversationId, messageId)) return true;
      flushLiveBuffers(handlers);
      if (ev.item?.type === "user_message") {
        const item = ev.item as unknown as UserMessageItem;
        s.recordTurnUserInput(hydrateMessages([item.message as BackendTranscriptMessage])[0], conversationId!, messageId!);
        captureCommittedUserMessage(conversationId!, item.id);
      } else if (ev.item?.type === "agent_message") {
        s.completeAgentMessage(
          {
            id: ev.item.id || "agent-message",
            text: ev.item.text || "",
            source: ev.item.source,
            status: ev.item.status,
            delivery: ev.item.delivery,
            questions: ev.item.questions,
          },
          conversationId,
          { providerRaw: ev.provider_raw, finishReason: ev.finish_reason },
          messageId,
        );
        if (Array.isArray(ev.attachments) && ev.attachments.length > 0) {
          s.setFinalAnswerAttachments(
            conversationId,
            ev.attachments.map((attachment) => ({
              ...(attachment.purpose ? { purpose: attachment.purpose } : {}),
              path: attachment.path,
              size: attachment.size,
              isImage: attachment.is_image,
            })),
            messageId,
          );
        }
        const itemMemoryCitation = (ev as unknown as { memory_citation?: unknown }).memory_citation
          ?? (ev.item as unknown as { memory_citation?: unknown })?.memory_citation
          ?? (ev.provider_raw as Record<string, unknown> | undefined)?.memory_citation;
        if (itemMemoryCitation !== undefined) {
          attachMemoryCitationToMessage(conversationId, messageId, itemMemoryCitation);
        }
      } else if (ev.item?.type === "context_compaction") {
        s.appendProcessItem({ id: ev.item.id!, itemKind: "context_compaction", content: "", source: ev.item.source,
          status: ev.item.status === "interrupted" ? "interrupted" : "completed", startedAt: ev.item.started_at,
          finishedAt: ev.item.finished_at, timestamp: ev.item.started_at }, conversationId, messageId);
      }
      return true;
    }
    case "image_chunk": {
      const ev = e as ImageChunkEvent;
      const messageId = eventMessageId(e);
      const artifactId = legacyImageArtifactId(e, conversationId || "", ev);
      if ("image_data_omitted" in ev && ev.image_data_omitted) {
        addInspectorPayload("artifact", artifactId, {
          event: ev.type,
          conversation_id: conversationId,
          message_id: ev.message_id,
          media_type: ev.media_type,
          image_data_size: ev.image_data_size,
          image_data_omitted: true,
          replayed: true,
          projected: false,
        });
        return true;
      }
      if (markStaleTurnEventIfMissing(conversationId, messageId)) return true;
      if (!("image_data" in ev) || typeof ev.image_data !== "string") return true;
      flushLiveBuffers(handlers);
      s.settleThinking(conversationId, messageId);
      const imageData = ev.image_data;
      const imageFormat = ev.media_type.replace(/^image\//, "").toUpperCase();
      const projected = projectArtifactPreviewEvent({
        type: "artifact.preview",
        conversation_id: conversationId || ev.conversation_id,
        message_id: ev.message_id,
        artifact_id: artifactId,
        kind: "image",
        summary: `Generated ${imageFormat} image (legacy stream)`,
        source: "image_generation",
        tool_call_id: ev.tool_call_id,
        bytes: decodedBase64ByteLength(imageData),
        media_type: ev.media_type,
        url: `data:${ev.media_type};base64,${imageData}`,
      }, conversationId || ev.conversation_id);
      if (!projected) {
        addInspectorPayload("artifact", artifactId, {
          event: ev.type,
          conversation_id: conversationId,
          message_id: ev.message_id,
          media_type: ev.media_type,
          image_data_size: imageData.length,
          decoded_bytes: decodedBase64ByteLength(imageData),
          replayed: false,
          projected: false,
        });
      }
      return true;
    }
    case "tool_call": {
      const messageId = eventMessageId(e);
      if (markStaleTurnEventIfMissing(conversationId, messageId, e)) return true;
      flushLiveBuffers(handlers);
      const scope = toolCallScopeFromEvent(e);
      const resolution = resolveToolCall(
        e.id,
        conversationId,
        scope,
        messageId,
        finiteEventSeq(e),
      );
      const existing = resolution.record;
      if (existing) {
        const patch: Partial<ToolCallRecord> = {
          ...reduceToolCallStart(new Map([[e.id, existing]]), e).get(e.id),
          ...(resolution.migrated
            ? { scopeMigrationCount: (existing.scopeMigrationCount ?? 0) + 1 }
            : {}),
        };
        s.updateToolCall(e.id, patch, conversationId, resolution.matchScope, messageId);
      } else if (resolution.reason === "tool_call_not_found") {
        const record = reduceToolCallStart(new Map(), e).get(e.id);
        if (record) s.appendToolCallBlock(record, conversationId, messageId);
      } else {
        recordToolProjectionRejection(e.id, e, resolution, conversationId);
      }
      addInspectorPayload("tool_call", e.id, {
        event: "tool_call",
        conversation_id: conversationId,
        message_id: messageId,
        call_source: e.call_source,
        name: e.name,
        args: e.args ?? {},
        result_kind: e.result_kind,
        activity_kind: e.activity_kind,
        visibility: e.visibility,
        display_hint: e.display_hint,
        input_summary: e.input_summary,
        turn_id: e.turn_id,
        iteration_id: e.iteration_id,
        phase: e.phase,
        seq: e.seq,
        projected: Boolean(existing) || resolution.reason === "tool_call_not_found",
        ...(resolution.reason && resolution.reason !== "tool_call_not_found"
          ? { projection_reason: resolution.reason }
          : {}),
      });
      return true;
    }
    case "tool_output_delta": {
      const delta = e as ToolOutputDeltaEvent;
      const messageId = eventMessageId(e);
      if (markStaleTurnEventIfMissing(conversationId, messageId, delta)) return true;
      // Do not flush text/thinking stream buffers here: tool output streams on an
      // independent channel and flushing on every chunk shatters text rAF coalescing.
      if (delta.id && delta.output) {
        const batch: ToolOutputStreamChunk = {
          kind: "tool_output_delta",
          conversationId,
          messageId,
          toolCallId: delta.id,
          explicitId: true,
          output: delta.output,
          stream: delta.stream,
          scope: toolCallScopeFromEvent(delta),
          seq: finiteEventSeq(delta),
          rawEvent: delta,
        };
        if (handlers.toolOutputBuffer) {
          handlers.toolOutputBuffer.push(batch);
        } else {
          applyBatchedToolOutputChunk(batch);
        }
      }
      return true;
    }
    case "command_output_chunk": {
      const ev = e as CommandOutputChunkEvent;
      const messageId = eventMessageId(e);
      if (markStaleTurnEventIfMissing(conversationId, messageId, ev)) return true;
      // Coalesce high-frequency command chunks per animation frame without
      // breaking text/thinking rAF batching.
      const toolCallId = String(ev.tool_call_id || ev.id || "").trim();
      const batch: ToolOutputStreamChunk = {
        kind: "command_output_chunk",
        conversationId,
        messageId,
        toolCallId,
        explicitId: Boolean(toolCallId),
        output: ev.content || "",
        stream: ev.stream,
        scope: toolCallScopeFromEvent(ev),
        seq: finiteEventSeq(ev),
        rawEvent: ev,
      };
      if (handlers.toolOutputBuffer && batch.output) {
        handlers.toolOutputBuffer.push(batch);
      } else {
        applyBatchedToolOutputChunk(batch);
      }
      return true;
    }
    case "tool_result": {
      const messageId = eventMessageId(e);
      if (markStaleTurnEventIfMissing(conversationId, messageId, e)) return true;
      flushLiveBuffers(handlers);
      const scope = toolCallScopeFromEvent(e);
      const resolution = resolveToolCall(
        e.id,
        conversationId,
        scope,
        messageId,
        finiteEventSeq(e),
      );
      const toolCall = resolution.record;
      if (toolCall) {
        for (const supersededId of e.superseded_tool_call_ids ?? []) {
          if (!supersededId || supersededId === e.id) continue;
          useAppStore.getState().updateToolCall(supersededId, {
            temporaryRemoved: true,
            diff: undefined,
          }, conversationId, undefined, messageId);
        }
        if (Array.isArray(e.output_files) && e.output_files.length > 0) {
          useAppStore.getState().setFinalAnswerAttachments(
            conversationId,
            e.output_files.map((file) => ({
              purpose: file.purpose === "output" ? "output" : "tool_result",
              path: file.path,
              size: file.size,
              isImage: Boolean(file.is_image || file.mime_type?.startsWith("image/")),
            })),
            messageId,
          );
        }
        const updated = reduceToolCallResult(new Map([[e.id, toolCall]]), e).get(e.id);
        if (updated) {
          if (resolution.migrated) {
            updated.scopeMigrationCount = (toolCall.scopeMigrationCount ?? 0) + 1;
            if (e.turn_id) updated.turnId = e.turn_id;
            if (e.iteration_id) updated.iterationId = e.iteration_id;
            if (e.step_id) updated.stepId = e.step_id;
          }
          s.updateToolCall(e.id, { ...updated, seq: e.seq }, conversationId, resolution.matchScope, messageId);
        }
      } else {
        recordToolProjectionRejection(e.id, e, resolution, conversationId);
      }
      addInspectorPayload("tool_call", e.id, {
        event: "tool_result",
        conversation_id: conversationId,
        message_id: messageId,
        name: toolCall?.name,
        args: toolCall?.args,
        call_source: e.call_source ?? toolCall?.callSource,
        mcp_source: e.mcp_source,
        status: e.status,
        is_error: e.is_error,
        summary: e.summary,
        display_summary: e.display_summary,
        artifact_id: e.artifact_id,
        artifact_kind: e.artifact_kind,
        artifact_media_type: e.artifact_media_type,
        artifact_bytes: e.artifact_bytes,
        diff: e.diff,
        source_url: e.source_url,
        content_preview: e.content_preview,
        error_info: e.error_info,
        developer_detail: e.developer_detail,
        projection: e.projection,
        cleanup_receipt: e.cleanup_receipt,
        completed_at_ms: e.completed_at_ms,
        visibility: e.visibility,
        output_files: e.output_files,
        superseded_tool_call_ids: e.superseded_tool_call_ids,
        removed_file_paths: e.removed_file_paths,
        turn_id: e.turn_id,
        iteration_id: e.iteration_id,
        step_id: e.step_id,
        seq: e.seq,
        projected: Boolean(toolCall),
        ...(resolution.reason ? { projection_reason: resolution.reason } : {}),
      });
      return true;
    }
    case "permission.decision": {
      const ev = e as unknown as {
        tool_call_id?: string;
        tool_name?: string;
        decision?: string;
        source?: string;
        permission_level?: string;
        message?: string;
        capability?: { allowed?: boolean; reason?: string };
        approval_policy?: string;
        matched_rule?: { source?: string; rule?: string };
        risk?: string;
        scope?: Record<string, unknown>;
        expiry?: string;
      };
      const messageId = eventMessageId(e);
      if (markStaleTurnEventIfMissing(conversationId, messageId)) return true;
      flushLiveBuffers(handlers);
      const decision = ev.decision || "ask";
      const toolName = ev.tool_name || translateApp("toolCard.tool");
      const ruleLabel = ev.matched_rule?.rule || ev.source || translateApp("策略");
      const summary = ev.message || (decision === "allow"
        ? translateApp("已自动允许")
        : decision === "ask"
          ? translateApp("{rule}要求审批", { rule: ruleLabel })
          : translateApp("已被{rule}阻止", { rule: ruleLabel }));
      if (ev.tool_call_id) {
        const resolution = resolveToolCall(ev.tool_call_id, conversationId, undefined, messageId);
        const existing = resolution.record;
        if (existing && !isTerminalToolCallStatus(existing.status)) {
          const patch = decision === "ask"
            ? {
                status: "pending" as const,
                transition: "waiting_approval",
                waitingOn: "approval",
                blockingReason: summary,
              }
            : decision === "deny"
              ? {
                  status: "blocked" as const,
                  transition: "blocked",
                  waitingOn: undefined,
                  blockingReason: summary,
                }
              : {
                  status: "running" as const,
                  transition: "running",
                  waitingOn: undefined,
                  blockingReason: undefined,
          };
          s.updateToolCall(ev.tool_call_id, patch, conversationId, undefined, messageId);
        } else if (!existing) {
          recordToolProjectionRejection(ev.tool_call_id, e, resolution, conversationId);
        }
        addInspectorPayload("tool_call", ev.tool_call_id, {
          event: "permission.decision",
          conversation_id: conversationId,
          message_id: messageId,
          tool_name: toolName,
          decision,
          source: ev.source,
          permission_level: ev.permission_level,
          message: ev.message,
          capability: ev.capability,
          approval_policy: ev.approval_policy,
          matched_rule: ev.matched_rule,
          risk: ev.risk,
          scope: ev.scope,
          expiry: ev.expiry,
          projected: Boolean(existing),
          ...(resolution.reason ? { projection_reason: resolution.reason } : {}),
        });
      }
      return true;
    }
    case "agent.item.delta": {
      const ev = e as unknown as { item_id?: string; delta?: string };
      const messageId = eventMessageId(e);
      if (markStaleTurnEventIfMissing(conversationId, messageId)) return true;
      if (ev.item_id && ev.delta) {
        s.appendProcessItemDelta(ev.item_id, ev.delta, conversationId, messageId);
      }
      return true;
    }
    case "agent.item": {
      const ev = e as unknown as {
        id?: string;
        item_id?: string;
        kind?: string;
        content?: string;
        title?: string;
        summary?: string;
        status?: string;
        role?: string;
        source?: string;
        visibility?: string;
        loop_id?: string;
        iteration_id?: string;
        parent_id?: string;
        group_id?: string;
        step_id?: string;
        tool_call_ids?: string[];
        default_collapsed?: boolean;
        skill_name?: string;
        trigger_mode?: string;
        source_level?: string;
        reason?: string;
        token_estimate?: number;
        created_at?: number;
        order?: number;
      };
      const messageId = eventMessageId(e);
      if (markStaleTurnEventIfMissing(conversationId, messageId)) return true;
      const content = ev.content || ev.summary || "";
      const itemId = ev.item_id || ev.id;
      if (
        itemId
        && (ev.status === "retracted" || ev.visibility === "debug")
      ) {
        flushLiveBuffers(handlers);
        addInspectorPayload("message", itemId, {
          event: "agent.item",
          conversation_id: conversationId,
          message_id: messageId,
          item_id: itemId,
          kind: ev.kind,
          status: ev.status,
          visibility: ev.visibility,
          title: ev.title,
          summary: ev.summary,
          content: ev.content,
          source: ev.source,
          reason: ev.reason,
          tool_call_ids: ev.tool_call_ids,
          retracted: ev.status === "retracted",
          replayed: isReplayedChatEvent(e),
        });
        s.removeProcessItem(itemId, conversationId, messageId);
        return true;
      }
      if (itemId && content.trim() && ev.visibility !== "debug") {
        flushLiveBuffers(handlers);
        s.appendProcessItem({
          id: itemId,
          itemKind: ev.kind || "process_text",
          content,
          title: ev.title,
          summary: ev.summary,
          status: ev.status,
          role: ev.role,
          source: ev.source,
          visibility: ev.visibility,
          loopId: ev.loop_id,
          iterationId: ev.iteration_id,
          parentId: ev.parent_id,
          groupId: ev.group_id,
          stepId: ev.step_id,
          toolCallIds: ev.tool_call_ids,
          defaultCollapsed: ev.default_collapsed,
          skillName: ev.skill_name,
          triggerMode: ev.trigger_mode,
          sourceLevel: ev.source_level,
          reason: ev.reason,
          tokenEstimate: ev.token_estimate,
          timestamp: ev.created_at,
          order: ev.order,
        }, conversationId, messageId);
        // File preparation is already represented by the file-change card and
        // diff stream. Do not mirror it into the composer/task progress area.
      }
      return true;
    }
    case "done": {
      const messageId = eventMessageId(e);
      const turnId = eventTurnId(e);
      if (!conversationId && !messageId) {
        console.warn("[ws] Ignoring unscoped done event", e);
        return true;
      }
      if (consumeKnownStaleTurnEvent(conversationId, messageId)) return true;
      const target = resolveTerminalEventTarget(conversationId, messageId, turnId, true);
      if (target.stale) return true;
      const terminalMessageId = terminalMessageIdForEvent(conversationId, target.messageId);
      const previousMessage = messagesForConversation(conversationId, terminalMessageId).find((item) => item.role === "assistant");
      const metadataOnly = Boolean(previousMessage?.terminalStatus && !isInFlightProjection(previousMessage));
      flushLiveBuffers(handlers);
      const usage = usageFromDoneEvent(e);
      const replayed = isReplayedChatEvent(e);
      const done = e as DoneEvent;
      const cleanupPending = done.lifecycle_cleanup_pending_count ?? 0;
      if (cleanupPending > 0 || Object.keys(done.lifecycle_cleanup_receipts ?? {}).length > 0) {
        addInspectorPayload("message", terminalMessageId || done.message_id, {
          event: "done",
          conversationId,
          messageId: terminalMessageId || done.message_id,
          lifecycle_cleanup_pending_count: cleanupPending,
          lifecycle_cleanup_receipts: done.lifecycle_cleanup_receipts ?? {},
        });
        if (cleanupPending > 0 && !replayed && !metadataOnly) {
          pushToast(
            translateApp("回合已结束，但结束时仍有 {count} 个资源尚未回收。排队任务会在资源释放后继续；详情可在检查器查看。", { count: cleanupPending }),
            "warning",
            6000,
          );
        }
      }
      if (!replayed && usage && !previousMessage?.usage && (!conversationId || conversationId === useAppStore.getState().conversationId)) {
        s.setLastUsage(usage);
      }
      const providerRaw = providerRawFromDoneEvent(e);
      const providerTracePayload = providerTracePayloadFromDone(
        providerRaw,
        providerUsageFromDoneUsage(usage),
      );
      if (providerTracePayload) {
        const traceId = String(providerTracePayload.trace_id || `${terminalMessageId || messageId || conversationId || "provider"}:provider:done`);
        const hasAuthoritativeTrace = useAppStore.getState().inspectorEntries.some((entry) => (
          entry.targetKind === "provider" && entry.targetId === traceId
        ));
        if (!hasAuthoritativeTrace) {
          addInspectorPayload("provider", traceId, {
            ...providerTracePayload,
            conversationId,
            messageId: terminalMessageId || messageId,
          });
        }
      }
      const doneStatus = (e as unknown as { status?: string }).status;
      const terminalStatus =
        doneStatus === "cancelled" || doneStatus === "interrupted" ? "interrupted" :
        doneStatus === "partial" ? "partial" :
        doneStatus === "failed" ? "failed" :
        "completed";
      // Carry the sanitized text of any recoverable error the loop reported
      // earlier in this turn; it only becomes user-visible if the turn in fact
      // ended as failed or partial; successful recovery clears the evidence.
      const recoverableFailure = takeRecoverableFailure(conversationId, terminalMessageId || messageId);
      const doneFailureRecoverable = (e as unknown as {
        failure_recoverable?: unknown;
        failureRecoverable?: unknown;
      }).failure_recoverable ?? (e as unknown as {
        failure_recoverable?: unknown;
        failureRecoverable?: unknown;
      }).failureRecoverable;
      const failureRecoverable = terminalStatus === "failed" || terminalStatus === "partial"
        ? typeof doneFailureRecoverable === "boolean"
          ? doneFailureRecoverable
          : recoverableFailure?.recoverable
        : undefined;
      const durationMs = Number((e as unknown as { duration_ms?: unknown; durationMs?: unknown }).duration_ms
        ?? (e as unknown as { duration_ms?: unknown; durationMs?: unknown }).durationMs);
      const doneTurnError = normalizeStructuredTurnError(done.turn_error ?? done.turnError);
      if (doneTurnError && (terminalMessageId || messageId)) {
        recordTurnError(terminalMessageId || messageId!, doneTurnError, { live: true });
      }
      if (!metadataOnly) s.finishAgentProgress(
        conversationId,
        terminalStatus === "failed" || terminalStatus === "interrupted"
          ? "failed"
          : terminalStatus === "partial"
            ? "partial"
            : "completed",
      );
      s.finishStreaming(
        conversationId,
        usage,
        terminalStatus,
        terminalMessageId,
        recoverableFailure?.text,
        failureRecoverable,
        Number.isFinite(durationMs) ? durationMs : undefined,
        String(done.reason || "").trim() || undefined,
        doneTurnError,
      );
      const doneMemoryCitation = (e as unknown as { memory_citation?: unknown }).memory_citation
        ?? (providerRaw as Record<string, unknown> | undefined)?.memory_citation;
      if (doneMemoryCitation !== undefined) {
        attachMemoryCitationToMessage(conversationId, terminalMessageId || messageId, doneMemoryCitation);
      }
      if (metadataOnly) return true;
      // DONE settles the original turn's prompts, including replayed terminal
      // receipts after reconnect so resolved/cancelled prompts cannot stay stuck.
      {
        const latest = useAppStore.getState();
        const owner = { conversationId, ...(turnId ? { turnId } : {}), ...(messageId ? { messageId } : {}),
          ...((e as { task_id?: string }).task_id ? { taskId: (e as { task_id?: string }).task_id } : {}) };
        const promptTargetsTurn = (prompt: Parameters<typeof pendingPromptMatchesOwner>[0]) => pendingPromptMatchesOwner(prompt, owner);
        const approvalIds = [latest.pendingApproval, ...latest.approvalQueue]
          .filter(promptTargetsTurn)
          .map((approval) => approval!.requestId);
        if (approvalIds.length > 0) {
          latest.clearApprovals(approvalIds, owner);
        }
        const diffReviewIds = [latest.pendingDiffReview, ...latest.diffReviewQueue]
          .filter(promptTargetsTurn)
          .map((review) => review!.requestId);
        if (diffReviewIds.length > 0) {
          latest.clearDiffReviews(diffReviewIds, owner);
        }
        const askUserIds = [latest.pendingAskUser, ...latest.askUserQueue]
          .filter(promptTargetsTurn)
          // A teammate plan review is answered by the teammate's own run, not
          // by this turn. Clearing it here would strand that teammate until its
          // deadline rejects the plan, so only turn-owned questions expire.
          .filter((prompt) => !prompt?.planReview)
          .map((prompt) => prompt!.requestId);
        if (askUserIds.length > 0) {
          latest.clearAskUsers(askUserIds, conversationId, turnId || messageId || (e as { task_id?: string }).task_id ? owner : undefined);
        }
        useAppStore.setState((state) => ({
          diffReview: promptTargetsTurn(state.diffReview)
            ? null
            : state.diffReview,
        }));
      }
      if (!replayed && conversationId) {
        notifyCompletedTurn(conversationId, (e as DoneEvent).completion_notification, {
          turnId: eventTurnId(e) || undefined, messageId: terminalMessageId || messageId,
        });
      }
      // Refresh the authoritative context/budget snapshot so the usage ring
      // reflects the turn that just completed (done carries token counts but
      // not the budget breakdown). silent: indicator-only, no chat notice.
      if (!replayed) {
        sendClientCommand({ type: "session.usage.inspect", silent: true });
      }
      return true;
    }
    case "error": {
      const messageId = eventMessageId(e);
      const turnId = eventTurnId(e);
      const replayed = isReplayedChatEvent(e);
      addInspectorPayload("message", `error:${conversationId || "session"}:${e.event_id || e.seq || messageId || turnId || "event"}`, {
        ...e,
        event: "error",
        conversation_id: conversationId,
        message_id: messageId,
        turn_id: turnId,
        replayed,
        ...(replayed && !messageId && !turnId ? { projected: false } : {}),
      });
      if (!replayed && !messageId && !turnId && e.client_command_type?.startsWith("conversation.")
        && e.client_command_id && rejectClientCommandResult(e.client_command_id, (e as { message?: string }).message || translateApp("会话操作失败。"))) return true;
      if (conversationId && isComposerConversationDeleted(conversationId)) return true;
      const switchErrorCode = (e as { error_code?: string }).error_code;
      if (
        !replayed && !messageId && !turnId
        && conversationId === useAppStore.getState().pendingConversationSwitchId
        && ["conversation.not_found", "workspace_missing", "workspace_untrusted"].includes(switchErrorCode || "")
      ) {
        useAppStore.setState({ pendingConversationSwitchId: null });
        pushToast(normalizeAgentErrorMessage((e as { message?: string }).message || translateApp("无法打开会话。")), "error", 6000);
        return true;
      }
      if (!conversationId) {
        const globalError = e as unknown as {
          message?: string;
          error_type?: string;
          error_code?: string;
        };
        const rawGlobalMessage = globalError.message ?? "An unexpected error occurred.";
        if (!isStaleApprovalResponseError(rawGlobalMessage) && !replayed) {
          const globalMessage = normalizeAgentErrorMessage(rawGlobalMessage);
          const transient = isTransientCommandBacklogError(globalError, rawGlobalMessage);
          pushToast(globalMessage, transient ? "warning" : "error", transient ? 3000 : 6000);
        }
        return true;
      }
      const commandError = e as unknown as { error_code?: string; error_type?: string; message?: string };
      // An ACP command may be withdrawn after item.started. Both the initiating
      // window and observers should replace the same interrupted progress row.
      const nativeItemId = e.compaction_item_id && /^context-compaction-[0-9a-f]{32}$/.test(e.compaction_item_id)
        ? e.compaction_item_id : undefined;
      if (commandError.error_type === "unsupported" && (
        commandError.error_code === "context.official_managed" || commandError.error_code === "context.official_focus"
      )) {
        // A capability refusal does not make a completed chat a failed turn.
        s.upsertSystemMessage(nativeItemId ?? compactionNoticeId(e), commandError.message || "", {
          ...(nativeItemId && { process: null }),
          conversationId, title: translateApp("压缩上下文"), processing: false,
        });
        return true;
      }
      // Account ownership can reject a manual compaction before an item
      // starts. This failure belongs to the request, never to the last turn.
      if (commandError.error_code === "context.compact_failed"
        || commandError.error_code === "context.official_managed"
        || commandError.error_code === "context.official_focus"
        || commandError.error_code === "context.official_failed"
        || commandError.error_code === "context.owner_unavailable") {
        const failure = normalizeAgentErrorMessage(commandError.message || translateApp("压缩失败"));
        s.upsertSystemMessage(nativeItemId ?? compactionNoticeId(e), failure, {
          ...(nativeItemId && { process: null }),
          conversationId, title: translateApp("压缩失败"), processing: false, failureMessage: failure,
        });
        return true;
      }
      if (
        commandError.error_code === "context.nothing_to_compact"
        || (commandError.error_type === "conversation_busy" && !messageId && !turnId)
      ) {
        if (!replayed) pushToast(normalizeAgentErrorMessage(commandError.message || translateApp("压缩失败")), "error", 6000);
        return true;
      }
      if (
        commandError.error_code === "context.budget_refresh_failed"
        || commandError.error_code === "context.live_projection_failed"
      ) {
        if (conversationId === useAppStore.getState().conversationId) s.setContextUsage(null);
        if (!replayed) pushToast(normalizeAgentErrorMessage(commandError.message || "Token budget unavailable."), "error", 6000);
        return true;
      }
      if (replayed && !messageId && !turnId) {
        return true;
      }
      if (consumeKnownStaleTurnEvent(conversationId, messageId)) return true;
      const target = resolveTerminalEventTarget(conversationId, messageId, turnId);
      if (target.stale) return true;
      const terminalMessageId = terminalMessageIdForEvent(conversationId, target.messageId);
      flushLiveBuffers(handlers);
      const err = e as unknown as {
        conversation_id?: string;
        message_id?: string;
        message?: string;
        tool_call_id?: string;
        request_id?: string;
        error_type?: string;
        error_code?: string;
        provider_error_type?: string;
        recoverable?: boolean;
        turn_error?: unknown;
        turnError?: unknown;
        additional_details?: string | null;
        additionalDetails?: string | null;
      };
      const rawMessage = err.message ?? translateApp("发生了错误。");
      const structuredTurnError = normalizeStructuredTurnError(err.turn_error ?? err.turnError)
        ?? (rawMessage
          ? normalizeStructuredTurnError({
              message: rawMessage,
              codexErrorInfo: err.provider_error_type || err.error_type || err.error_code || undefined,
              additionalDetails: err.additional_details ?? err.additionalDetails ?? undefined,
            })
          : null);
      if (terminalMessageId || messageId) {
        markLiveTurnFailure(terminalMessageId || messageId!);
      }
      if (structuredTurnError && (terminalMessageId || messageId)) {
        recordTurnError(terminalMessageId || messageId!, structuredTurnError, { live: true });
      }
      if (isStaleApprovalResponseError(rawMessage)) {
        return true;
      }
      if (err.error_code === "conversation.not_found") {
        if (!replayed) {
          recoverMissingConversation(conversationId);
        }
        return true;
      }
      const message = normalizeAgentErrorMessage(rawMessage);
      if (isTransientCommandBacklogError(err, rawMessage)) {
        if (!replayed) pushToast(message, "warning", 3000);
        return true;
      }
      // A provider error owned by a turn is projected inside that turn. Keep the
      // actual failure there instead of duplicating it as a global toast as well.
      // Native agent turns use error_type rather than the HTTP provider field.
      const transcriptOwnsProviderError = Boolean(err.conversation_id && err.message_id
        && (err.provider_error_type || (err.error_type === "official_agent"
          && hasStreamingAssistantForConversation(err.conversation_id, terminalMessageId))));
      if (!replayed && !transcriptOwnsProviderError) pushToast(message, "error", 6000);
      if (err.error_code === "workspace_missing") {
        if (!replayed) clearMissingWorkspaceBinding(conversationId);
        s.finishAgentProgress(conversationId, "failed");
        s.finishStreaming(conversationId, undefined, "failed", terminalMessageId, rawMessage, err.recoverable === true);
          return true;
      }
      if (err.error_code === "agent.busy") {
        s.removeEmptyStreamingAssistant(conversationId, target.messageId);
        if (target.messageId && hasStreamingAssistantForConversation(conversationId, target.messageId)) {
          s.finishAgentProgress(conversationId, "failed");
          s.finishStreaming(conversationId, undefined, "failed", terminalMessageId, rawMessage, err.recoverable === true);
        } else {
          clearStreamingFlagIfNoLiveAssistant(conversationId);
        }
          return true;
      }
      const requestId = err.tool_call_id ?? err.request_id;
      if (requestId && !replayed) {
        const owner = { conversationId, ...(turnId ? { turnId } : {}), ...(messageId ? { messageId } : {}),
          ...((e as { task_id?: string }).task_id ? { taskId: (e as { task_id?: string }).task_id } : {}) };
        s.clearDiffReview(requestId, owner);
        s.clearAskUsers([requestId], conversationId, turnId || messageId || (e as { task_id?: string }).task_id ? owner : undefined);
        s.markApprovalError(requestId, message, owner);
        useAppStore.setState((state) => ({
          diffReview: state.diffReview?.requestId === requestId && pendingPromptMatchesOwner(state.diffReview, owner)
            ? { ...state.diffReview, status: "error", error: message }
            : state.diffReview,
        }));
      }
      // A recoverable error is evidence, not terminal authority: the loop keeps
      // running (retry ladder) or is about to commit a partial result, and the
      // `done` event that always follows carries the real terminal status.
      // Sealing the turn here would drop any answer text emitted after it.
      if (err.recoverable === true && err.error_type !== "blocked" && err.error_type !== "billing") {
        rememberRecoverableFailureText(conversationId, terminalMessageId || messageId, rawMessage);
        return true;
      }
      s.finishAgentProgress(conversationId, "failed");
      s.finishStreaming(conversationId, undefined, "failed", terminalMessageId, rawMessage, err.recoverable === true);
      return true;
    }
    case "stream_resume": {
      flushLiveBuffers(handlers);
      const ev = e as unknown as {
        conversation_id?: string;
        turn_id?: string;
        started_at?: number;
        requested_reasoning_effort?: string;
        phase?: string;
        stream_status?: string;
        event_seq?: number;
        last_event_type?: string;
        content_blocks?: Array<Record<string, unknown>>;
        tool_calls_pending?: PendingToolCallResume[];
        tool_states?: PendingToolCallResume[];
      };
      const messageId = eventMessageId(e);
      const resumeConversationId = ev.conversation_id || conversationId || "";
      const pendingToolCalls = ev.tool_calls_pending ?? [];
      const toolStates = ev.tool_states ?? pendingToolCalls;
      const normalizedSnapshotBlocks = Array.isArray(ev.content_blocks)
        ? normalizeContentBlocks(ev.content_blocks) ?? []
        : undefined;
      const snapshotBlocks = normalizedSnapshotBlocks;
      const rejectionReason = streamResumeRejectionReason(
        ev,
        resumeConversationId,
        messageId,
      );
      if (rejectionReason) {
        addInspectorPayload("message", messageId || `${resumeConversationId}:stream_resume`, {
          event: "stream_resume",
          conversation_id: resumeConversationId,
          message_id: messageId,
          turn_id: ev.turn_id,
          event_seq: ev.event_seq,
          stream_status: ev.stream_status,
          last_event_type: ev.last_event_type,
          ignored: true,
          reason: rejectionReason,
          replayed: isReplayedChatEvent(e),
        });
        return true;
      }
      s.resumeStreaming(resumeConversationId, toolStates, messageId, ev.turn_id, snapshotBlocks, ev.started_at, ev.requested_reasoning_effort);
      const eventSeq = Number(ev.event_seq);
      if (Number.isSafeInteger(eventSeq) && eventSeq >= 0) {
        const messageKey = turnEventKey(resumeConversationId, messageId);
        rememberResumeEventSeq(
          `${messageKey}:${String(ev.turn_id || "").trim()}`,
          eventSeq,
          messageKey,
        );
      }
      return true;
    }
    default:
      return false;
  }
  } catch (err) {
    console.error("[chatStreamEvents] Unhandled error processing event:", err, e);
    if (!isReplayedChatEvent(e)) {
      if (conversationId) {
        useAppStore.getState().finishStreaming(conversationId, undefined, "failed", eventMessageId(e));
      }
      pushToast(translateApp("处理流式响应时出错，请重试。"), "error", 4000);
    }
    return false;
  }
};

type ResumePages = {
  snapshotId: string;
  nextPart: number;
  snapshot: StreamResumeEvent;
  liveEvents: ServerEvent[];
};
const pendingResumePages = new Map<string, ResumePages>();

export const resetStreamResumePages = () => {
  pendingResumePages.clear();
  latestResumeEventSeqs.clear();
  latestResumeEventSeqByMessage.clear();
  latestLiveStreamEventSeqs.clear();
};

export const handleChatStreamEvent = (
  event: ServerEvent,
  conversationId: string | undefined,
  handlers: ChatStreamHandlers,
): boolean => {
  const owner = String((event as { conversation_id?: string }).conversation_id || conversationId || "");
  if (isComposerConversationDeleted(owner) && CHAT_SCOPED_EVENT_TYPES.has(event.type)) {
    for (const [pendingKey, pending] of pendingResumePages) {
      if (pending.snapshot.conversation_id === owner) pendingResumePages.delete(pendingKey);
    }
    return true;
  }
  const key = turnEventKey(owner, eventMessageId(event));
  if (event.type !== "stream_resume") {
    const pending = pendingResumePages.get(key);
    if (pending && (!pending.snapshot.turn_id || !eventTurnId(event) || pending.snapshot.turn_id === eventTurnId(event))
      && (CHAT_SCOPED_EVENT_TYPES.has(event.type) || event.type === "error")) {
      pending.liveEvents.push(event);
      return true;
    }
    const sourceSeq = extractSourceEventSeq(event);
    const turnId = eventTurnId(event);
    if (sourceSeq !== undefined && CHAT_SCOPED_EVENT_TYPES.has(event.type)) {
      const turnScopedKey = `${key}:${turnId}`;
      const resumeSeq = turnId
        ? latestResumeEventSeqs.get(turnScopedKey)
        : (latestResumeEventSeqs.get(turnScopedKey) ?? latestResumeEventSeqByMessage.get(key));
      if (resumeSeq !== undefined && sourceSeq <= resumeSeq) {
        return true;
      }
    }
    const applied = applyChatStreamEvent(event, conversationId, handlers);
    if (applied && sourceSeq !== undefined && CHAT_SCOPED_EVENT_TYPES.has(event.type)) {
      rememberLiveStreamEventSeq(`${key}:${turnId}`, sourceSeq, key);
    }
    return applied;
  }
  if (!event.snapshot_id) return applyChatStreamEvent(event, conversationId, handlers);
  if (event.snapshot_part === 0) {
    flushLiveBuffers(handlers);
    pendingResumePages.set(key, {
      snapshotId: event.snapshot_id,
      nextPart: 0,
      snapshot: { ...event, tool_calls_pending: [], tool_states: [],
        ...(event.content_blocks ? { content_blocks: [] } : {}) },
      liveEvents: [],
    });
  }
  const pending = pendingResumePages.get(key);
  if (!pending || pending.snapshotId !== event.snapshot_id || event.snapshot_part !== pending.nextPart) return false;
  pending.snapshot.tool_calls_pending.push(...event.tool_calls_pending);
  pending.snapshot.tool_states!.push(...(event.tool_states ?? event.tool_calls_pending));
  if (event.content_blocks) {
    pending.snapshot.content_blocks ??= [];
    pending.snapshot.content_blocks.push(...event.content_blocks);
  }
  pending.nextPart += 1;
  if (!event.snapshot_complete) return true;
  pendingResumePages.delete(key);
  if (!applyChatStreamEvent(pending.snapshot as ServerEvent, owner, handlers)) return false;
  for (const liveEvent of pending.liveEvents) {
    const sourceSeq = extractSourceEventSeq(liveEvent);
    if (sourceSeq !== undefined && sourceSeq <= (pending.snapshot.event_seq ?? -1)) continue;
    if (!applyChatStreamEvent(liveEvent, owner, handlers)) return false;
    if (sourceSeq !== undefined && CHAT_SCOPED_EVENT_TYPES.has(liveEvent.type)) {
      rememberLiveStreamEventSeq(`${key}:${eventTurnId(liveEvent)}`, sourceSeq, key);
    }
  }
  return true;
};
