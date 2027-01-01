import { useAppStore } from "../stores";
import { isComposerConversationDeleted } from "../stores/composer-drafts";
import { subagentModelPatch } from "../lib/subagent-model";
import { mcpProjectionMatches } from "./mcp-projection-scope";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { appendOutputLog } from "../lib/output-channels";
import type {
  AgentProgressEvent,
  AgentRunCompletedEvent,
  AgentRunStartedEvent,
  ContextForkedEvent,
  ContextLedgerEvent,
  ContextSideQueryResultEvent,
  ContextUsageEvent,
  ParentNotificationsEvent,
  TurnPlanUpdatedEvent,
  RateLimitEvent,
  RuntimeSpanEvent,
  ServerEvent,
  SessionStateEvent,
  StreamEventEvent,
  SubagentEventEvent,
  SubagentMailboxEvent,
  SubagentPlanApprovalRequestedEvent,
  SubagentProgressEvent,
  SubagentStartEvent,
  TaskUpdateEvent,
  TokenCountEvent,
} from "../protocol/events";
import { isReplayedEvent as isReplayedRuntimeEvent } from "../protocol/events";
import { compactionNoticeId } from "./compaction-notice";
import type { McpServerStatus, SubagentMessageState, SubagentState, TodoItem } from "../stores/types";
import { commandResultSucceeded, sendClientCommand, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { fromBackendPermissionMode } from "../protocol/permissions";
import { mergeCapabilities, withDerivedCapabilitySummary } from "../protocol/capabilities";
import { pushToast } from "../overlays/ToastContainer";
import { translateApp } from "../i18n";
import { addInspectorPayload } from "./inspector-entries";
import { normalizeSkillList, normalizeSlashCommands } from "../lib/catalog-normalizers";
import { normalizeContextLedger } from "./context-ledger";
import { hydrateMessages, shouldProjectProgressBlock, type BackendTranscriptMessage } from "./transcript-hydration";
import { LS, writeLS, updateMessagesForConversation, isInFlightProjection } from "../stores/shared-helpers";
import { isTerminalToolCallStatus, isToolDelegations } from "../lib/tool-call-reducer";
import { getToolCallsFromMessage, isCodeCellToolFact } from "../lib/content-blocks";
import { applyToolDelegation, applySubagentTranscriptEvents, isHistoricCodeCellProgress } from "./subagent-transcript";
import { eventMessageId } from "../lib/identity";
import { adoptGeneratedConversation } from "./conversation-adoption";
import { capturePendingUserMessageStart } from "./send-chat-message";
import { applyRuntimeSessionSnapshot } from "./session-events";
import { recordProviderRateLimits } from "./provider-rate-limit-state";

const userVisibleSubagentProgress = (value?: string, explicitVisible?: boolean): string => {
  const text = String(value ?? "").trim();
  if (explicitVisible === false) return "";
  return text;
};

const appendSubagentActivity = (existing: SubagentState | undefined, activity?: string): string[] => {
  const clean = userVisibleSubagentProgress(activity);
  const current = existing?.activityLog ?? [];
  if (!clean || current.at(-1) === clean) return current;
  return [...current, clean].slice(-12);
};

const swarmMessageState = (value: unknown): SubagentMessageState | null => {
  const message = maybeObject(value);
  if (!message) return null;
  const messageId = maybeString(message.message_id);
  const content = maybeString(message.content);
  if (!messageId || content == null) return null;
  return {
    messageId,
    senderId: maybeString(message.sender_id) ?? "agent",
    recipientId: maybeString(message.recipient_id) ?? "",
    content,
    createdAt: maybeNumber(message.created_at) ?? Date.now(),
    seq: maybeNumber(message.seq),
    senderMailboxEpoch: maybeNumber(message.sender_mailbox_epoch),
    recipientMailboxEpoch: maybeNumber(message.recipient_mailbox_epoch),
    deliveryStatus: "sent",
  };
};

const mergeSubagentMessages = (
  current: SubagentMessageState[] | undefined,
  incoming: Array<SubagentMessageState | null>,
): SubagentMessageState[] => {
  const merged = [...(current ?? [])];
  for (const message of incoming) {
    if (!message) continue;
    const index = merged.findIndex((item) => item.messageId === message.messageId);
    if (index >= 0) merged[index] = { ...merged[index], ...message };
    else merged.push(message);
  }
  return merged
    .sort((a, b) => (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER) || a.createdAt - b.createdAt)
    .slice(-100);
};

const snapshotMessages = (event: unknown): SubagentMessageState[] => {
  const snapshot = maybeObject((event as { snapshot?: unknown }).snapshot);
  const raw = snapshot?.messages;
  return Array.isArray(raw) ? raw.map(swarmMessageState).filter((item): item is SubagentMessageState => Boolean(item)) : [];
};

const explicitSubagentActivity = (
  currentActivity?: string,
  detail?: string,
  activitySummary?: string,
  explicitVisible?: boolean,
): string => {
  return userVisibleSubagentProgress(activitySummary, explicitVisible)
    || userVisibleSubagentProgress(currentActivity, explicitVisible)
    || userVisibleSubagentProgress(detail, explicitVisible);
};

const transcriptSnapshotPatch = (
  event: unknown,
  existing?: SubagentState,
): Pick<SubagentState, "transcriptMessages" | "transcriptSeq"> | Record<string, never> => {
  const snapshot = maybeObject((event as { transcript_snapshot?: unknown }).transcript_snapshot);
  const seq = maybeNumber(snapshot?.seq);
  const rawMessages = snapshot?.messages;
  if (seq == null || !Array.isArray(rawMessages) || seq <= (existing?.transcriptSeq ?? -1)) return {};
  return {
    transcriptSeq: seq,
    transcriptMessages: hydrateMessages(rawMessages as BackendTranscriptMessage[]),
  };
};

const transcriptRecoveries = new Set<string>();
const recoverSubagentTranscript = (subagentId: string, conversationId: string | undefined, existing?: SubagentState) => {
  if (!conversationId) return;
  const key = JSON.stringify([conversationId, subagentId, existing?.agentPath, existing?.mailboxEpoch]);
  if (transcriptRecoveries.has(key)) return;
  transcriptRecoveries.add(key);
  void sendClientCommandAwaitResult({ type: "subagent.transcript", subagent_id: subagentId, conversation_id: conversationId }, "subagent.transcript", { silent: true })
    .then(event => {
      if (!commandResultSucceeded(event)) throw new Error(event.message || translateApp("子任务记录读取失败"));
      const current = visibleSubagentsForConversation(conversationId).find(subagent => subagent.id === subagentId);
      if (!current || isStaleSubagentIncarnation(current, event.data ?? {})) return;
      const patch = transcriptSnapshotPatch({ transcript_snapshot: event.data }, current);
      if ("transcriptSeq" in patch) useAppStore.getState().updateSubagent(subagentId, patch, conversationId);
    }).catch(error => pushToast(translateApp("无法恢复子任务记录：{error}", { error: error instanceof Error ? error.message : String(error) }), "error"))
    .finally(() => transcriptRecoveries.delete(key));
};

const applySubagentDelegationFact = (event: unknown, conversationId: string | undefined) => {
  const fact = event as { parent_message_id?: string; parent_tool_call_id?: string; delegation?: unknown };
  if (!fact.parent_message_id || !fact.parent_tool_call_id || !isToolDelegations([fact.delegation])) return;
  const delegation = (fact.delegation as import("../lib/tool-call-reducer").ToolDelegation);
  useAppStore.setState(state => updateMessagesForConversation(state, conversationId, messages => {
    const updated = applyToolDelegation(messages, fact.parent_message_id!, fact.parent_tool_call_id!, delegation);
    return updated === messages ? null : updated;
  }));
  for (const subagent of visibleSubagentsForConversation(conversationId)) {
    if (!subagent.transcriptMessages) continue;
    const updated = applyToolDelegation(subagent.transcriptMessages, fact.parent_message_id, fact.parent_tool_call_id, delegation);
    if (updated !== subagent.transcriptMessages) useAppStore.getState().updateSubagent(subagent.id, { transcriptMessages: updated }, conversationId);
  }
};

const transcriptDeltaPatch = (event: SubagentProgressEvent, existing?: SubagentState) => {
  const delta = event.transcript_delta;
  if (!delta || delta.seq <= (existing?.transcriptSeq ?? -1)) return {};
  const messages = existing?.transcriptMessages ?? [];
  if (delta.kind === "events") {
    const updated = delta.base_seq === existing?.transcriptSeq ? applySubagentTranscriptEvents(messages, delta) : null;
    if (!updated) {
      recoverSubagentTranscript(event.subagent_id, (event as SubagentProgressEvent & { conversation_id?: string }).conversation_id, existing);
      return {};
    }
    return { transcriptMessages: updated, transcriptSeq: delta.seq };
  }
  const index = messages.findIndex(message => message.id === delta.message_id);
  // Reconnection obtains an authoritative snapshot; a delta cannot invent a
  // missing user/assistant turn or advance past a snapshot we have not received.
  if (index < 0) return {};
  const message = messages[index];
  const blocks = message.blocks ?? [];
  const blockIndex = blocks.findIndex(block => block.type === "text" && block.itemId === delta.item_id);
  if (blockIndex < 0) return {};
  const block = blocks[blockIndex];
  if (block.type !== "text") return {};
  if (Array.from(block.content).length !== delta.offset) return {};
  const content = block.content + delta.delta;
  const updated = [...messages];
  updated[index] = { ...message, content, blocks: blocks.map((value, at) => at === blockIndex ? { ...block, content } : value) };
  return { transcriptMessages: updated, transcriptSeq: delta.seq };
};

const subagentProgressSummary = (ev: {
  detail?: string;
  tool_name?: string;
  iteration?: number;
  max_iterations?: number;
  activity_summary?: string;
  user_visible?: boolean;
}): string => {
  const detail = userVisibleSubagentProgress(ev.activity_summary, ev.user_visible)
    || userVisibleSubagentProgress(ev.detail, ev.user_visible);
  if (detail) return detail;
  return translateApp("正在执行子任务");
};

const subagentResultPayload = (event: unknown): Record<string, unknown> | null => {
  const source = event as {
    result?: unknown;
    record?: unknown;
    snapshot?: unknown;
  };
  const direct = source.result;
  if (direct && typeof direct === "object") return direct as Record<string, unknown>;
  const snapshot = source.snapshot;
  if (snapshot && typeof snapshot === "object") {
    const result = (snapshot as { result?: unknown }).result;
    if (result && typeof result === "object") return result as Record<string, unknown>;
  }
  // Durable status snapshots and older live events may carry only the
  // completed runtime record. Treat its result summary as a successful result
  // payload instead of manufacturing a generic failure row when the live
  // result field was lost during reconnect.
  const record = source.record
    ?? (snapshot && typeof snapshot === "object"
      ? (snapshot as { record?: unknown }).record
      : undefined);
  if (!record || typeof record !== "object") return null;
  const recordObject = record as Record<string, unknown>;
  const content = recordObject.content
    ?? recordObject.result_content
    ?? recordObject.result_summary;
  const error = recordObject.error ?? recordObject.result_error;
  if (content == null && error == null) return null;
  return {
    content,
    error,
    status: recordObject.status,
    duration_ms: recordObject.duration_ms,
    tool_call_count: recordObject.tool_call_count ?? recordObject.tool_count,
  };
};

const maybeString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
};

const maybeNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const maybeBoolean = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

const maybeStringList = (value: unknown): string[] | undefined => {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : undefined;
  }
  if (!Array.isArray(value)) return undefined;
  const result = value
    .map((item) => String(item ?? "").trim())
    .filter(Boolean);
  return result.length ? Array.from(new Set(result)) : undefined;
};

const maybeObject = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" ? value as Record<string, unknown> : null;

const subagentStatusFromTask = (status: string): SubagentState["status"] => {
  if (status === "completed" || status === "done") return "done";
  if (status === "cancelled") return "cancelled";
  if (status === "partial") return "partial";
  if (status === "failed" || status === "error") return "error";
  if (status === "blocked") return "blocked";
  if (status === "pending") return "pending";
  return "running";
};

const isTerminalSubagentStatus = (status: SubagentState["status"]): boolean =>
  status === "done" || status === "partial" || status === "cancelled" || status === "error";

const subagentIncarnation = (
  payload: Record<string, unknown>,
  record?: Record<string, unknown> | null,
): { agentPath?: string; mailboxEpoch?: number } => {
  const snapshot = record ?? maybeObject(payload.record) ?? maybeObject(payload.snapshot);
  return {
    agentPath: maybeString(payload.agent_path) ?? maybeString(snapshot?.agent_path),
    mailboxEpoch: maybeNumber(payload.mailbox_epoch) ?? maybeNumber(snapshot?.mailbox_epoch),
  };
};

const isStaleSubagentIncarnation = (
  existing: SubagentState | undefined,
  payload: Record<string, unknown>,
  record?: Record<string, unknown> | null,
): boolean => {
  if (!existing) return false;
  const incoming = subagentIncarnation(payload, record);
  const currentHasFence = Boolean(existing.agentPath) && typeof existing.mailboxEpoch === "number";
  const incomingHasFence = Boolean(incoming.agentPath) && typeof incoming.mailboxEpoch === "number";
  if (!currentHasFence) return false;
  if (!incomingHasFence) return true;
  if (incoming.mailboxEpoch! < existing.mailboxEpoch!) return true;
  return incoming.agentPath !== existing.agentPath;
};

const subagentMetadataPatch = (
  payload: Record<string, unknown>,
  record?: Record<string, unknown> | null,
): Partial<SubagentState> => {
  record = record ?? maybeObject(payload.record) ?? maybeObject(payload.snapshot);
  const value = (key: string, altKey?: string): unknown => payload[key] ?? (altKey ? payload[altKey] : undefined) ?? record?.[key] ?? (altKey ? record?.[altKey] : undefined);
  const now = Date.now();
  const patch: Partial<SubagentState> = { lastEventAt: now, lastProgressAt: now };
  const taskId = maybeString(value("task_id"));
  const sourceSpawnVersion = value("source_spawn_version", "sourceSpawnVersion");
  const objective = maybeString(value("objective")) ?? maybeString(value("prompt_summary"));
  const currentActivity = userVisibleSubagentProgress(maybeString(value("current_activity"))) || undefined;
  const waitingOn = userVisibleSubagentProgress(maybeString(value("waiting_on", "waitingOn"))) || undefined;
  const currentTool = maybeString(value("current_tool", "currentTool"));
  const lastProgressAt = maybeNumber(value("last_progress_at", "lastProgressAt"));
  const acceptedAt = maybeNumber(value("accepted_at", "acceptedAt"));
  const startedAt = maybeNumber(value("started_at", "startedAt"));
  const completedAt = maybeNumber(value("completed_at", "completedAt"));
  const lastAssistantMessageAt = maybeNumber(value("last_assistant_message_at", "lastAssistantMessageAt"));
  const recencyAt = maybeNumber(value("recency_at", "recencyAt"));
  const order = maybeNumber(value("order"));
  const dependsOn = maybeStringList(value("depends_on"));
  const blockedBy = maybeStringList(value("blocked_by"));
  const writeScope = maybeStringList(value("write_scope"));
  const background = maybeBoolean(value("background"));
  const readOnly = maybeBoolean(value("read_only"));
  const needsInput = maybeBoolean(value("needs_input", "needsInput"));
  const awaitingPlanApproval = maybeBoolean(value("awaiting_plan_approval", "awaitingPlanApproval"));
  const isIdle = maybeBoolean(value("is_idle", "isIdle"));
  const teammateName = maybeString(value("teammate_name", "teammateName"));
  const displayName = maybeString(value("display_name", "displayName"));
  const workspaceRoot = maybeString(value("workspace_root", "workspaceRoot"));
  const teamName = maybeString(value("team_name", "teamName"));
  const activePlanRequestId = value("active_plan_request_id", "activePlanRequestId");
  const parentRunId = maybeString(value("parent_run_id")) ?? maybeString(value("parent_id"));
  const cleanupPending = maybeBoolean(value("cleanup_pending", "cleanupPending"));
  const rawCleanupReason = value("cleanup_reason", "cleanupReason");
  const cleanupReason = maybeString(rawCleanupReason);
  const { agentPath, mailboxEpoch } = subagentIncarnation(payload, record);
  if (agentPath) patch.agentPath = agentPath;
  if (typeof mailboxEpoch === "number") patch.mailboxEpoch = mailboxEpoch;
  if (taskId) patch.taskId = taskId;
  if (sourceSpawnVersion === "v1" || sourceSpawnVersion === "v2") patch.sourceSpawnVersion = sourceSpawnVersion;
  if (objective) patch.objective = objective;
  if (currentActivity) patch.currentActivity = currentActivity;
  if (waitingOn) patch.waitingOn = waitingOn;
  if (currentTool !== undefined) patch.currentTool = currentTool;
  if (typeof lastProgressAt === "number") patch.lastProgressAt = lastProgressAt;
  if (typeof acceptedAt === "number") patch.acceptedAt = acceptedAt;
  if (typeof startedAt === "number") patch.startedAt = startedAt;
  if (typeof lastAssistantMessageAt === "number") patch.lastAssistantMessageAt = lastAssistantMessageAt;
  if (typeof recencyAt === "number") patch.recencyAt = recencyAt;
  if (typeof completedAt === "number") patch.completedAt = completedAt;
  else if ([payload.completed_at, payload.completedAt, record?.completed_at, record?.completedAt].includes(null)) patch.completedAt = undefined;
  if (typeof order === "number") patch.order = order;
  if (dependsOn) patch.dependsOn = dependsOn;
  if (blockedBy) patch.blockedBy = blockedBy;
  if (writeScope) patch.writeScope = writeScope;
  if (typeof background === "boolean") patch.background = background;
  if (typeof readOnly === "boolean") patch.readOnly = readOnly;
  if (typeof needsInput === "boolean") patch.needsInput = needsInput;
  if (typeof awaitingPlanApproval === "boolean") patch.awaitingPlanApproval = awaitingPlanApproval;
  if (typeof isIdle === "boolean") patch.isIdle = isIdle;
  if (teammateName) patch.teammateName = teammateName;
  if (displayName) patch.displayName = displayName;
  if (workspaceRoot !== undefined) patch.workspaceRoot = workspaceRoot;
  if (teamName) patch.teamName = teamName;
  if (typeof activePlanRequestId === "string") patch.activePlanRequestId = activePlanRequestId;
  if (parentRunId) patch.parentRunId = parentRunId;
  if (typeof cleanupPending === "boolean") patch.cleanupPending = cleanupPending;
  if (typeof rawCleanupReason === "string") patch.cleanupReason = cleanupReason ?? "";
  return patch;
};

const visibleSubagentsForConversation = (conversationId?: string): SubagentState[] => {
  const currentState = useAppStore.getState();
  if (!conversationId?.trim()) return [];
  return conversationId !== currentState.conversationId
    ? currentState.conversationAgentStates?.[conversationId]?.subagents ?? []
    : currentState.subagents;
};

const isActiveConversationEvent = (conversationId?: string): boolean => {
  if (!conversationId?.trim()) return false;
  return useAppStore.getState().conversationId === conversationId.trim();
};

const eventTimestampMs = (event: ServerEvent): number => {
  const parsed = Date.parse(String(event.timestamp || ""));
  return Number.isFinite(parsed) ? parsed : Date.now();
};

const rateLimitMessage = (event: RateLimitEvent): string => {
  const reason = event.error_type === "quota_exceeded"
    ? translateApp("模型额度已用尽")
    : event.error_type === "concurrency_limit"
      ? translateApp("模型并发额度已满")
      : event.error_type === "busy"
        ? translateApp("模型服务暂时繁忙")
        : translateApp("模型请求受到速率限制");
  const details: string[] = [];
  const provider = String(event.provider || "").trim();
  if (provider) details.push(translateApp("提供商：{provider}", { provider }));
  if (typeof event.retry_after_seconds === "number" && event.retry_after_seconds > 0) {
    details.push(translateApp("{seconds} 秒后重试", { seconds: Math.ceil(event.retry_after_seconds) }));
  } else if (typeof event.retry_at === "number" && event.retry_at > Date.now()) {
    details.push(translateApp("{seconds} 秒后重试", { seconds: Math.max(1, Math.ceil((event.retry_at - Date.now()) / 1000)) }));
  }
  if (event.recoverable === false) details.push(translateApp("无法自动恢复"));
  const message = String(event.message || "").trim();
  if (message && message !== reason) details.push(message);
  return [reason, ...details].join(" · ");
};

const TURN_SCOPED_RUNTIME_EVENTS = new Set<string>([
  "agent.progress",
  "runtime.span",
  "agent.run.started",
  "agent.run.completed",
  "turn.plan.updated",
  "task.update",
  "subagent.start",
  "subagent.event",
  "subagent.mailbox",
  "subagent.progress",
  "subagent.done",
]);

const LATE_TURN_TERMINAL_EVENTS = new Set<string>([
  "agent.run.completed",
  "task.update",
]);

const runtimeSpanBasePhase = (ev: RuntimeSpanEvent): string => {
  const explicit = String(ev.phase || "").trim().toLowerCase();
  if (explicit) return explicit;
  return String(ev.event || "").split(".")[0]?.trim().toLowerCase() || "";
};

const inspectorTargetForRuntimeSpan = (ev: RuntimeSpanEvent): { kind: "message" | "tool_call" | "provider" | "subagent" | "cache"; id: string } => {
  const toolCallId = String(ev.tool_call_id || "").trim();
  if (toolCallId) return { kind: "tool_call", id: toolCallId };
  const phase = runtimeSpanBasePhase(ev);
  if (phase === "provider" || String(ev.event || "").toLowerCase().startsWith("provider.")) {
    return { kind: "provider", id: ev.span_id };
  }
  if (phase === "subagent") {
    return { kind: "subagent", id: String(ev.agent_id || ev.span_id).trim() || ev.span_id };
  }
  if (phase === "cache") {
    return { kind: "cache", id: ev.span_id };
  }
  return { kind: "message", id: ev.span_id };
};

const eventTurnIdentity = (event: unknown): string | undefined => {
  const payload = event as {
    turn_id?: unknown;
    turnId?: unknown;
    run_id?: unknown;
    runId?: unknown;
  };
  const value = payload.turn_id ?? payload.turnId ?? payload.run_id ?? payload.runId;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
};

const runtimeMessagesForConversation = (conversationId: string | undefined) => {
  const state = useAppStore.getState();
  const targetId = conversationId?.trim();
  if (!targetId) return [];
  return targetId === state.conversationId
    ? state.messages
    : state.sideChats[targetId]?.messages ?? state.conversationMessages[targetId] ?? [];
};

const assistantForMessage = (conversationId: string | undefined, messageId: string) =>
  runtimeMessagesForConversation(conversationId).find((message) =>
    message.role === "assistant" && message.id === messageId,
  );

const hasStreamingAssistantForMessage = (conversationId: string | undefined, messageId: string): boolean => {
  const assistant = assistantForMessage(conversationId, messageId);
  return Boolean(assistant?.isStreaming || assistant?.isThinkingStreaming);
};

const isProviderProgressEvent = (event: ServerEvent): boolean =>
  event.type === "agent.progress"
  && String((event as AgentProgressEvent).id || "").startsWith("provider:");

const providerProgressFenceReason = (
  conversationId: string | undefined,
  messageId: string | undefined,
  event: ServerEvent,
): string | undefined => {
  if (!conversationId?.trim() || !messageId?.trim()) return "missing_owner_or_message";
  const assistant = assistantForMessage(conversationId, messageId);
  if (!assistant) return "target_assistant_missing";
  const incomingTurnId = eventTurnIdentity(event);
  if (incomingTurnId && assistant.turnId && incomingTurnId !== assistant.turnId) {
    return "turn_mismatch";
  }
  if (assistant.isStreaming || assistant.isThinkingStreaming) return undefined;
  if (assistant.terminalStatus || assistant.completedAt) return "turn_already_terminal";
  return "target_not_live";
};

const canApplyLateTerminalEvent = (
  conversationId: string | undefined,
  messageId: string,
  eventType: string,
): boolean => {
  if (!LATE_TURN_TERMINAL_EVENTS.has(eventType)) return false;
  const targetId = conversationId?.trim();
  if (!targetId) return false;
  const messages = runtimeMessagesForConversation(targetId);
  const matchingAssistant = assistantForMessage(targetId, messageId);
  if (!matchingAssistant || (!matchingAssistant.terminalStatus && eventType !== "agent.run.completed")) return false;
  return !messages.some((message) =>
    message.role === "assistant"
    && message.id !== messageId
    && Boolean(message.isStreaming || message.isThinkingStreaming),
  );
};

const todoPatchFromEvent = (
  ev: TaskUpdateEvent & { todo_id?: string; status?: string; content?: string; activeForm?: string },
  activeFormFallback: string,
) => ({
  status: ev.status as "pending" | "in_progress" | "completed" | "blocked",
  content: ev.content ?? "",
  activeForm: ev.activeForm ?? activeFormFallback,
});

const todosFromSnapshot = (
  ev: TaskUpdateEvent & { todos?: unknown },
) => {
  if (!Array.isArray(ev.todos)) return null;
  const todos = ev.todos
    .filter((todo): todo is {
      todo_id?: string;
      id?: string;
      status?: string;
      content?: string;
      activeForm?: string;
    } => Boolean(todo && typeof todo === "object"))
    .map((todo) => ({
      id: String(todo.id ?? todo.todo_id ?? "").trim(),
      status: todo.status as "pending" | "in_progress" | "completed" | "blocked",
      content: String(todo.content ?? ""),
      activeForm: String(todo.activeForm ?? todo.content ?? ""),
    }))
    .filter((todo) =>
      Boolean(todo.id) &&
      ["pending", "in_progress", "completed", "blocked"].includes(todo.status),
    );
  return dedupeSnapshotTodos(todos);
};

type SnapshotTodo = {
  id: string;
  status: "pending" | "in_progress" | "completed" | "blocked";
  content: string;
  activeForm: string;
};

const SNAPSHOT_STATUS_PRIORITY: Record<SnapshotTodo["status"], number> = {
  blocked: 4,
  in_progress: 3,
  pending: 2,
  completed: 1,
};

const dedupeSnapshotTodos = (todos: SnapshotTodo[]): SnapshotTodo[] => {
  const result: SnapshotTodo[] = [];
  const seen = new Map<string, number>();
  for (const todo of todos) {
    const key = normalizeSnapshotTodoText(todo.content || todo.activeForm || todo.id);
    const existingIndex = seen.get(key);
    if (existingIndex == null) {
      seen.set(key, result.length);
      result.push(todo);
      continue;
    }
    result[existingIndex] = preferSnapshotTodo(result[existingIndex], todo);
  }
  return result;
};

const preferSnapshotTodo = (current: SnapshotTodo, next: SnapshotTodo): SnapshotTodo => {
  if (SNAPSHOT_STATUS_PRIORITY[next.status] > SNAPSHOT_STATUS_PRIORITY[current.status]) {
    return {
      ...next,
      activeForm: next.activeForm || current.activeForm,
    };
  }
  if (
    SNAPSHOT_STATUS_PRIORITY[next.status] === SNAPSHOT_STATUS_PRIORITY[current.status] &&
    next.activeForm.length > current.activeForm.length
  ) {
    return {
      ...current,
      activeForm: next.activeForm,
    };
  }
  return current;
};

const normalizeSnapshotTodoText = (value: string): string =>
  value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[`*_~"'“”‘’]/g, "")
    .replace(/[()[\]{}<>:;,.!?/\\|，。！？、；：（）《》【】]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const TODO_PROGRESS_RANK: Record<TodoItem["status"], number> = {
  pending: 0,
  in_progress: 1,
  completed: 2,
  blocked: 3,
};

const todoProgressCursor = (todos: TodoItem[]): number => {
  if (todos.length === 0) return 0;
  const blockedIndex = todos.findIndex((todo) => todo.status === "blocked");
  if (blockedIndex >= 0) return blockedIndex + 1;
  const runningIndex = todos.findIndex((todo) => todo.status === "in_progress");
  if (runningIndex >= 0) return runningIndex + 1;
  const pendingIndex = todos.findIndex((todo) => todo.status === "pending");
  if (pendingIndex >= 0) return pendingIndex + 1;
  return todos.length + 1;
};

const todoProgressScore = (todos: TodoItem[]): number => {
  const completed = todos.filter((todo) => todo.status === "completed").length;
  const blocked = todos.some((todo) => todo.status === "blocked") ? 1 : 0;
  return completed * 100 + todoProgressCursor(todos) + blocked * 1000;
};

const mergeRegressiveTodoSnapshot = (incoming: TodoItem[], current: TodoItem[]): TodoItem[] => {
  if (incoming.length === 0 || current.length === 0) return incoming;
  if (incoming.length !== current.length) return incoming;
  if (todoProgressScore(incoming) >= todoProgressScore(current)) return incoming;

  let inProgressKept = false;
  return incoming.map((todo, index) => {
    const previous = current[index];
    if (!previous) return todo;
    const previousRank = TODO_PROGRESS_RANK[previous.status] ?? 0;
    const incomingRank = TODO_PROGRESS_RANK[todo.status] ?? 0;
    const status = previousRank > incomingRank ? previous.status : todo.status;
    const activeForm = status === todo.status
      ? todo.activeForm
      : previous.activeForm || todo.activeForm;
    if (status !== "in_progress") {
      return { ...todo, status, activeForm };
    }
    if (inProgressKept) {
      return { ...todo, status: "pending", activeForm: todo.activeForm };
    }
    inProgressKept = true;
    return { ...todo, status, activeForm };
  });
};

export const handleRuntimeEvent = (e: ServerEvent, conversationId?: string): boolean => {
  const eventOwner = (e as unknown as { conversation_id?: unknown }).conversation_id;
  conversationId = typeof eventOwner === "string" && eventOwner.trim()
    ? eventOwner.trim()
    : conversationId?.trim() || undefined;
  if (conversationId && isComposerConversationDeleted(conversationId)
    && (TURN_SCOPED_RUNTIME_EVENTS.has(e.type) || e.type === "session.state_changed"
      || e.type === "token_count" || e.type === "context_usage")) return true;
  const messageId = eventMessageId(e);
  if (e.type === "agent.run.started" && (e as AgentRunStartedEvent).role === "main") {
    if (conversationId && messageId && !isReplayedRuntimeEvent(e)) capturePendingUserMessageStart(conversationId, messageId);
    adoptGeneratedConversation(conversationId, messageId);
  }
  const s = useAppStore.getState();
  if (e.type === "agent.run.started" && conversationId && messageId) {
    const target = assistantForMessage(conversationId, messageId);
    const turnId = eventTurnIdentity(e);
    const mainStart = (e as AgentRunStartedEvent).role === "main" ? e as AgentRunStartedEvent : undefined;
    if (!target && (e as AgentRunStartedEvent).role === "main"
      && !isReplayedRuntimeEvent(e)) {
      // Resume and server-triggered turns have no composer-created placeholder.
      // The live main run owns its exact assistant even if an older checkpoint
      // still has renderer streaming flags. Admit it before event fences run.
      s.resumeStreaming(conversationId, undefined, messageId, turnId, undefined, mainStart?.started_at, mainStart?.requested_reasoning_effort);
    }
    // A restore snapshot can settle the optimistic placeholder before the
    // server admits its new run. Run-start is the authority for that message,
    // not the renderer's earlier optimistic streaming flag.
    if (target && !target.isStreaming && !target.isThinkingStreaming
      && !target.terminalStatus && target.completedAt == null
      && (!target.turnId || target.turnId === turnId)) {
      s.resumeStreaming(conversationId, undefined, messageId, turnId, undefined, mainStart?.started_at, mainStart?.requested_reasoning_effort);
    }
  }
  const globalSessionSnapshot = e.type === "task.update"
    && Boolean((e as unknown as { session?: unknown }).session);
  const providerFenceReason = isProviderProgressEvent(e)
    ? providerProgressFenceReason(conversationId, messageId, e)
    : undefined;
  const providerWaitingForAssistant = providerFenceReason === "target_assistant_missing";
  if (TURN_SCOPED_RUNTIME_EVENTS.has(e.type) && !conversationId && !globalSessionSnapshot) {
    addInspectorPayload("message", `unowned:${e.type}:${messageId || "event"}`, {
      event: e.type,
      unowned: true,
      payload: e,
    });
    return true;
  }
  if (isProviderProgressEvent(e)) {
    // During reconnect/replay the provider frame can precede the assistant
    // placeholder or its hydration snapshot. Keep that exact frame pending;
    // the chat store will attach it once the owner exists. Every other fence
    // remains terminal and is inspector-only.
    if (providerFenceReason && !providerWaitingForAssistant) {
      const providerEvent = e as AgentProgressEvent;
      const providerId = String(providerEvent.id || providerEvent.operation_id || "provider").trim();
      addInspectorPayload(
        "provider",
        `late:${conversationId || "session"}:${messageId || "event"}:${providerId}`,
        {
          event: "agent.progress",
          dropped: true,
          reason: providerFenceReason,
          detail: translateApp("提供商重连事件未写入已结束或不匹配的会话回合"),
          conversation_id: conversationId,
          message_id: messageId,
          id: providerEvent.id,
          status: providerEvent.status,
          retry_attempt: providerEvent.retry_attempt,
          max_retries: providerEvent.max_retries,
          retry_after_ms: providerEvent.retry_after_ms,
          error_message: providerEvent.error_message,
          operation_id: providerEvent.operation_id,
          provider_state: providerEvent.provider_state,
          turn_id: eventTurnIdentity(e),
          payload: e,
        },
      );
      return true;
    }
  }
  if (
    messageId
    && TURN_SCOPED_RUNTIME_EVENTS.has(e.type)
    && !["subagent.start", "subagent.event", "subagent.mailbox", "subagent.progress", "subagent.done"].includes(e.type)
    && !hasStreamingAssistantForMessage(conversationId, messageId)
    && !canApplyLateTerminalEvent(conversationId, messageId, e.type)
    && !providerWaitingForAssistant
  ) {
    // `done` is the turn's delivery fence, so these rows cannot be rendered.
    // They still describe work that happened — `runtime.span` and
    // `agent.progress` arriving late can carry status:"failed" — and dropping
    // them with a bare `return true` left no record anywhere that the turn had
    // a failure the transcript never showed.
    addInspectorPayload("message", `late:${conversationId || "session"}:${messageId}:${e.type}`, {
      event: e.type,
      dropped: true,
      reason: "turn_already_terminal",
      detail: translateApp("事件在本轮 done 之后到达，已越过投递栅栏"),
      conversation_id: conversationId,
      message_id: messageId,
      status: (e as unknown as { status?: unknown }).status,
      payload: e,
    });
    return true;
  }
  switch (e.type) {
    case "agent.progress": {
      const ev = e as AgentProgressEvent;
      const message = String(ev.message ?? "").trim();
      // Main chat is owned by typed message/tool/approval events. Keep legacy
      // progress available to the activity/inspector surfaces without creating
      // a second transcript item for the same lifecycle.
      if (ev.tool_call_id) {
        addInspectorPayload("tool_call", ev.tool_call_id, {
          event: "agent.progress",
          conversation_id: conversationId,
          message_id: messageId,
          id: ev.id,
          stage: ev.stage,
          phase: ev.phase,
          status: ev.status,
          message,
          label: ev.label,
          summary: ev.summary,
          detail: ev.detail,
          tool_name: ev.tool_name,
          group_id: ev.group_id,
          step_id: ev.step_id,
          iteration_id: ev.iteration_id,
          count: ev.count,
          retry_attempt: ev.retry_attempt,
          max_retries: ev.max_retries,
          retry_after_ms: ev.retry_after_ms,
          error_message: ev.error_message,
          operation_id: ev.operation_id,
          provider_state: ev.provider_state,
          ephemeral: ev.ephemeral,
          replayed: isReplayedRuntimeEvent(e),
        });
        if (ev.stage !== "image_generation") return true;
      }
      if (message) {
        const progress = {
          id: String(ev.id || `${ev.stage || "status"}:${message}`),
          stage: ev.stage || "status",
          phase: ev.phase,
          status: ev.status || "info",
          message,
          label: ev.label,
          summary: ev.summary,
          visibility: ev.visibility,
          detail: ev.detail,
          toolCallId: ev.tool_call_id,
          toolName: ev.tool_name,
          groupId: ev.group_id,
          stepId: ev.step_id,
          count: ev.count,
          iterationId: ev.iteration_id,
          retryAttempt: ev.retry_attempt,
          maxRetries: ev.max_retries,
          retryAfterMs: ev.retry_after_ms,
          statusCode: ev.status_code,
          providerErrorCode: ev.provider_error_code,
          errorMessage: ev.error_message,
          operationId: ev.operation_id,
          providerState: ev.provider_state,
          ephemeral: ev.ephemeral,
          subagentId: ev.subagent_id,
          subagentName: ev.subagent_name,
          subagentIdentity: ev.subagent_identity,
          subagentStatus: ev.subagent_status,
          timestamp: ev.timestamp ? eventTimestampMs(e) : undefined,
        };
        if (ev.stage === "image_generation") {
          if (shouldProjectProgressBlock(ev)) {
            s.upsertMessageProgress(progress, conversationId, messageId);
          }
          addInspectorPayload("provider", progress.id, {
            event: "agent.progress",
            conversation_id: conversationId,
            message_id: messageId,
            ...progress,
            replayed: isReplayedRuntimeEvent(e),
          });
        } else {
          // Provider retry is one logical activity row.  Keep it in the
          // assistant turn as well as the conversation activity store so the
          // user sees the live ``正在重新连接 1/N`` state in the main transcript;
          // both stores upsert by the same stable operation id.
          if (shouldProjectProgressBlock(ev)) {
            s.upsertMessageProgress(progress, conversationId, messageId);
          }
          s.appendAgentProgress(progress, conversationId);
        }
        const stageLower = String(ev.stage || "").toLowerCase();
        const toolLower = String(ev.tool_name || "").toLowerCase();
        if (!isReplayedRuntimeEvent(e) && (stageLower.includes("hook") || toolLower.includes("hook"))) {
          const level = ev.status === "failed" ? "error" : "info";
          appendOutputLog("Hooks", level, `${ev.stage || "hook"}: ${message}`);
        }
      }
      return true;
    }
    case "runtime.span": {
      const ev = e as RuntimeSpanEvent;
      const spanId = String(ev.span_id || "").trim();
      if (!spanId) return true;
      const target = inspectorTargetForRuntimeSpan(ev);
      addInspectorPayload(target.kind, target.id, {
        ...ev,
        span_event: ev.event,
        event: "runtime.span",
      });
      if (ev.event === "tool.started" && ev.tool_call_id && ev.started_at != null) {
        const message = runtimeMessagesForConversation(conversationId).find(message => message.id === ev.message_id);
        const record = (message ? getToolCallsFromMessage(message) : [])
          .find(candidate => candidate.id === ev.tool_call_id && candidate.commandPresentation);
        if (message?.terminalStatus && !isCodeCellToolFact(message, {
          id: ev.tool_call_id, turnId: ev.turn_id, callSource: ev.call_source,
        }, "update")) return true;
        if (record && !isTerminalToolCallStatus(record.status)) s.updateToolCall(record.id, {
          executionStartedAt: record.executionStartedAt ?? ev.started_at,
          status: "running", transition: "running", waitingOn: undefined, blockingReason: undefined,
        }, conversationId, { turnId: record.turnId, iterationId: record.iterationId, stepId: record.stepId }, ev.message_id);
      }
      return true;
    }
    case "agent.run.started":
    case "agent.run.completed": {
      const ev = e as AgentRunStartedEvent | AgentRunCompletedEvent;
      const runId = String(ev.run_id || "").trim();
      if (!runId) return true;
      const runMessageId = String((ev as unknown as { message_id?: string }).message_id || "").trim();
      const mainStart = ev.type === "agent.run.started" && ev.role === "main" ? ev : undefined;
      s.bindStreamingTurn(ev.conversation_id || conversationId, runMessageId || undefined, eventTurnIdentity(e),
        mainStart?.started_at, mainStart?.requested_reasoning_effort);
      if (ev.type === "agent.run.started" && ev.role === "main" && conversationId && !isReplayedRuntimeEvent(e)) {
        useAppStore.setState(state => {
          // Child threads belong to the conversation. A new parent turn only
          // starts a fresh plan/progress surface; it does not erase child runs.
          const subagents = conversationId === state.conversationId ? state.subagents
            : state.conversationAgentStates[conversationId]?.subagents ?? [];
          const agentState = { plan: null, todos: [], subagents, agentProgress: [] };
          const turnDiffs = { ...state.turnDiffs };
          delete turnDiffs[conversationId];
          return {
            ...(conversationId === state.conversationId ? agentState : {}),
            conversationAgentStates: { ...state.conversationAgentStates, [conversationId]: agentState },
            turnDiffs,
          };
        });
      }
      addInspectorPayload("message", runMessageId || runId, {
        ...ev,
        event: ev.type,
      });
      if (ev.type === "agent.run.completed") {
        // The durable runtime completion is authoritative even when the
        // transport-level `done` envelope was lost during disconnect/replay.
        // An exact assistant may already be idle after a session snapshot.
        // That ownership flag is not a terminal fence; this real outcome can
        // still seal it, while mismatched/sealed/newer turns stay untouched.
        const owner = String(ev.conversation_id || conversationId || "").trim();
        const targetMessageId = runMessageId || undefined;
        const target = targetMessageId ? assistantForMessage(owner, targetMessageId) : undefined;
        const turnId = eventTurnIdentity(e);
        if (owner && targetMessageId && target
          && (!target.turnId || !turnId || target.turnId === turnId)
          && (!target.terminalStatus || isInFlightProjection(target))
          && !runtimeMessagesForConversation(owner).some(message => message.role === "assistant"
            && message.id !== targetMessageId && (message.isStreaming || message.isThinkingStreaming))) {
          const rawStatus = String(ev.status || "completed").trim().toLowerCase();
          const terminalStatus = rawStatus === "partial"
            ? "partial" as const
            : rawStatus === "failed"
              ? "failed" as const
              : rawStatus === "cancelled" || rawStatus === "interrupted"
                ? "interrupted" as const
                : "completed" as const;
          const reason = String(
            (ev as unknown as { terminal_reason?: unknown }).terminal_reason
              || ev.summary
              || ev.error
              || "",
          ).trim();
          s.finishStreaming(
            owner,
            undefined,
            terminalStatus,
            targetMessageId,
            terminalStatus === "failed" ? (ev.error || ev.summary || reason) : undefined,
            false,
            undefined,
            reason,
          );
          s.finishAgentProgress(
            owner,
            terminalStatus === "failed" || terminalStatus === "interrupted"
              ? "failed"
              : terminalStatus === "partial" ? "partial" : "completed",
          );
        }
      }
      return true;
    }
    case "context_usage": {
      const ev = e as ContextUsageEvent;
      recordProviderRateLimits(conversationId || "", ev.rate_limits);
      if (!isActiveConversationEvent(conversationId)) return true;
      if (ev.used != null && ev.limit != null) {
        const currentUsage = useAppStore.getState().contextUsage;
        s.setContextUsage({
          used: ev.used,
          limit: ev.limit,
          compactedAt: currentUsage?.compactedAt,
          compactSummary: currentUsage?.compactSummary,
          ledger: normalizeContextLedger(ev.ledger) ?? currentUsage?.ledger,
        });
      }
      return true;
    }
    case "token_count": {
      const ev = e as TokenCountEvent;
      recordProviderRateLimits(conversationId || "", ev.rate_limits);
      if (isActiveConversationEvent(conversationId) && ev.info?.last_token_usage?.total_tokens != null && ev.info.model_context_window != null) {
        const currentUsage = useAppStore.getState().contextUsage;
        s.setContextUsage({ ...currentUsage, used: ev.info.last_token_usage.total_tokens, limit: ev.info.model_context_window });
      }
      return true;
    }
    case "context_compacted": {
      const compacted = e as unknown as {
        summary?: string;
        before_tokens?: number;
        after_tokens?: number;
        retained_categories?: string[];
        ledger?: unknown;
        compaction_item_id?: string;
        context_window_state?: Record<string, unknown>;
      };
      const summary = compacted.summary ?? translateApp("上下文已压缩。");
      const ledger = normalizeContextLedger(compacted.ledger);
      const beforeTokens = maybeNumber(compacted.before_tokens);
      const afterTokens = maybeNumber(compacted.after_tokens);
      const savedTokens = beforeTokens != null && afterTokens != null
        ? Math.max(0, beforeTokens - afterTokens)
        : undefined;
      addInspectorPayload("budget", `compaction:${conversationId || "unowned"}`, {
        event: "context_compacted",
        conversation_id: conversationId,
        summary,
        before_tokens: beforeTokens,
        after_tokens: afterTokens,
        saved_tokens: savedTokens,
        retained_categories: compacted.retained_categories,
        ledger,
        replayed: isReplayedRuntimeEvent(e),
        compaction_item_id: compacted.compaction_item_id,
        context_window_state: compacted.context_window_state,
      });
      if (!isActiveConversationEvent(conversationId)) return true;
      const currentUsage = useAppStore.getState().contextUsage;
      s.setContextUsage({
        used: afterTokens ?? currentUsage?.used ?? 0,
        limit: currentUsage?.limit ?? 0,
        compactedAt: eventTimestampMs(e),
        compactSummary: summary,
        ledger: ledger ?? currentUsage?.ledger,
      });
      if (!isReplayedRuntimeEvent(e)) {
        sendClientCommand({ type: "session.usage.inspect" });
      }
      // Canonical item lifecycle already owns the visible compaction divider.
      if (compacted.compaction_item_id) return true;
      const tokenSummary = beforeTokens != null && afterTokens != null
        ? savedTokens
          ? translateApp("从 {before} 降至 {after} tokens，节省 {saved}", {
              before: beforeTokens.toLocaleString(),
              after: afterTokens.toLocaleString(),
              saved: savedTokens.toLocaleString(),
            })
          : translateApp("从 {before} 降至 {after} tokens", {
              before: beforeTokens.toLocaleString(),
              after: afterTokens.toLocaleString(),
            })
        : "";
      s.upsertSystemMessage(
        compactionNoticeId(e.client_command_id),
        tokenSummary ? translateApp("{summary}，摘要已保存。", { summary: tokenSummary }) : "",
        { conversationId, title: translateApp("上下文已压缩"), processing: false,
          replacePrefix: e.client_command_id ? undefined : translateApp("正在压缩上下文") },
      );
      return true;
    }
    case "context_ledger": {
      if (!isActiveConversationEvent(conversationId)) return true;
      const ev = e as ContextLedgerEvent;
      const ledger = normalizeContextLedger(ev);
      if (ledger) {
        const currentUsage = useAppStore.getState().contextUsage;
        s.setContextUsage({
          used: currentUsage?.used ?? ledger.actual_tokens,
          limit: currentUsage?.limit ?? 0,
          compactedAt: currentUsage?.compactedAt,
          compactSummary: currentUsage?.compactSummary,
          ledger,
        });
        addInspectorPayload("budget", `ledger:${conversationId || "active"}`, {
          event: "context_ledger",
          ledger,
        });
      }
      return true;
    }
    case "context_forked": {
      if (!conversationId) return true;
      const ev = e as ContextForkedEvent;
      addInspectorPayload("message", `context-forked:${ev.fork_id}`, {
        ...ev, conversation_id: conversationId, replayed: isReplayedRuntimeEvent(e),
      });
      return true;
    }
    case "context_side_query_result": {
      if (!conversationId) return true;
      const ev = e as ContextSideQueryResultEvent;
      const result = ev.result.trim() || translateApp("未返回文本结果。");
      const focus = ev.focus.trim();
      const eventIdentity = String(e.event_id || (Number.isSafeInteger(e.seq) ? `seq-${e.seq}` : `${ev.query}:${ev.focus}`));
      s.upsertSystemMessage(
        `context-side-query:${eventIdentity}`,
        [
          focus ? translateApp("上下文旁路查询（聚焦：{focus}）", { focus }) : translateApp("上下文旁路查询"),
          translateApp("问题：{query}", { query: ev.query }),
          translateApp("结果：{result}", { result }),
        ].join("\n\n"),
        { conversationId },
      );
      return true;
    }
    case "turn.plan.updated": {
      const ev = e as TurnPlanUpdatedEvent;
      const owner = String(ev.conversation_id || conversationId || "").trim();
      const threadId = String(ev.thread_id || "").trim();
      const turnId = String(ev.turn_id || "").trim();
      if (!owner || threadId !== owner || !turnId || !Array.isArray(ev.plan)) return true;
      const currentState = useAppStore.getState();
      const messages = owner === currentState.conversationId
        ? currentState.messages
        : currentState.conversationMessages[owner] ?? [];
      const ownerMessage = messages.find((message) =>
        message.role === "assistant" && message.turnId === turnId
        && (!ev.message_id || message.id === ev.message_id),
      );
      if (!ownerMessage) return true;
      const validStatus = new Set(["pending", "in_progress", "completed"]);
      s.setPlan({
        threadId,
        turnId,
        explanation: typeof ev.explanation === "string" ? ev.explanation : undefined,
        plan: ev.plan.map((step) => ({
          step: String(step.step ?? ""),
          status: (step.status && validStatus.has(step.status) ? step.status : "pending") as
            "pending" | "in_progress" | "completed",
        })),
      }, owner);
      return true;
    }
    case "task.update": {
      const ev = e as TaskUpdateEvent;

      if ("session" in ev && ev.session) {
        applyRuntimeSessionSnapshot(ev.session, conversationId ?? null, e, ev.partial === true);
        return true;
      }
      const snapshotTodos = todosFromSnapshot(ev);
      if (snapshotTodos) {
        const currentState = useAppStore.getState();
        const visibleTodos = conversationId && conversationId !== currentState.conversationId
          ? currentState.conversationAgentStates?.[conversationId]?.todos ?? []
          : currentState.todos;
        s.setTodos(mergeRegressiveTodoSnapshot(snapshotTodos, visibleTodos), conversationId);
        return true;
      }
      if (!("todo_id" in ev) || !ev.todo_id) return true;

      const currentState = useAppStore.getState();
      const visibleTodos = conversationId && conversationId !== currentState.conversationId
        ? currentState.conversationAgentStates?.[conversationId]?.todos ?? []
        : currentState.todos;
      const existing = visibleTodos.find((todo) => todo.id === ev.todo_id);
      if (existing) {
        const patch = todoPatchFromEvent(ev, existing.activeForm);
        if (
          existing.status !== patch.status ||
          existing.content !== patch.content ||
          existing.activeForm !== patch.activeForm
        ) {
          s.updateTodo(ev.todo_id, patch, conversationId);
        }
      } else {
        const patch = todoPatchFromEvent(ev, "");
        s.addTodo({
          id: ev.todo_id,
          ...patch,
        }, conversationId);
      }
      return true;
    }
    case "subagent.start": {
      const ev = e as SubagentStartEvent;
      const record = maybeObject(ev.record);
      const currentSubagents = visibleSubagentsForConversation(conversationId);
      const existingById = currentSubagents.find((subagent) => subagent.id === ev.subagent_id);
      if (isStaleSubagentIncarnation(
        existingById,
        ev as unknown as Record<string, unknown>,
        record,
      )) return true;
      applySubagentDelegationFact(ev, conversationId);
      // A delayed start can arrive after the durable done event (the real
      // provider path can flush the start envelope after the child settles).
      // Starting it again would erase the terminal result and leave the UI
      // claiming that a completed worker is still running.  Only a fenced,
      // strictly newer incarnation may replace a terminal row.
      if (existingById && isTerminalSubagentStatus(existingById.status)) {
        const incoming = subagentIncarnation(ev as unknown as Record<string, unknown>, record);
        const newerIncarnation = Boolean(
          existingById.agentPath
          && typeof existingById.mailboxEpoch === "number"
          && incoming.agentPath
          && typeof incoming.mailboxEpoch === "number"
          && incoming.mailboxEpoch > existingById.mailboxEpoch,
        );
        if (!newerIncarnation) return true;
      }
      const metadata = subagentMetadataPatch(ev as unknown as Record<string, unknown>, record);
      const stableMetadata = {
        ...metadata,
        ...subagentModelPatch(ev as unknown as Record<string, unknown>, existingById, record),
        objective: metadata.objective ?? ev.prompt,
      };
      s.addSubagent({
        id: ev.subagent_id,
        role: ev.role || "subagent",
        status: "running",
        summary: ev.prompt,
        parentRunId: ev.parent_run_id,
        turnId: ev.turn_id,
        resultAvailable: false,
        resultContent: undefined,
        resultError: undefined,
        activityLog: [],
        terminationReason: undefined,
        terminationInitiator: undefined,
        completedAt: undefined,
        durationMs: undefined,
        toolCallCount: undefined,
        checkpointId: undefined,
        ...transcriptSnapshotPatch(ev, existingById),
        ...stableMetadata,
      }, conversationId);
      addInspectorPayload("subagent", ev.subagent_id, {
        conversation_id: conversationId,
        event: "subagent.start",
        role: ev.role,
        prompt: ev.prompt,
        parent_run_id: ev.parent_run_id,
        task_id: metadata.taskId,
        record: ev.record,
      });
      return true;
    }
    case "subagent.event": {
      const ev = e as SubagentEventEvent;
      const eventPayload = maybeObject(ev.event);
      const eventType = String(eventPayload?.type || "event");
      const message = maybeObject(eventPayload?.message);
      const task = maybeObject(eventPayload?.task);
      const output = maybeObject(eventPayload?.output);

      if (eventType === "message" && message) {
        const sender = maybeString(message.sender_id) ?? "agent";
        const recipient = maybeString(message.recipient_id) ?? ev.subagent_id;
        const content = maybeString(message.content) ?? "";
        const targetId = recipient === "parent" ? sender : recipient || ev.subagent_id;
        const currentState = useAppStore.getState();
        const visibleSubagents = conversationId && conversationId !== currentState.conversationId
          ? currentState.conversationAgentStates?.[conversationId]?.subagents ?? []
          : currentState.subagents;
        const existing = visibleSubagents.find((subagent) => subagent.id === targetId);
        if (existing) {
          const normalizedMessage = swarmMessageState(message);
          s.updateSubagent(targetId, {
            lastEventAt: Date.now(),
            messages: mergeSubagentMessages(existing.messages, [normalizedMessage]),
          }, conversationId);
        }
      } else if (task) {
        const taskId = maybeString(task.task_id) ?? ev.subagent_id;
        const assignee = maybeString(task.assignee);
        const title = maybeString(task.title) ?? taskId;
        const status = maybeString(task.status) ?? "pending";
        const latestOutput = maybeString(output?.content);
        const taskMetadata = {
          ...task,
          task_id: taskId,
          current_activity: eventType.replace("_", " "),
        };
        const metadata = subagentMetadataPatch(taskMetadata, null);
        const visibleSubagents = visibleSubagentsForConversation(conversationId);
        const targetId = assignee || ev.subagent_id || taskId;
        const subagentStatus = subagentStatusFromTask(status);
        const summary = `${eventType.replace("_", " ")}: [${status}] ${title}`;
        const existing = visibleSubagents.find((subagent) => subagent.id === targetId);
        if (existing) {
          s.updateSubagent(targetId, {
            status: subagentStatus,
            summary,
            detail: latestOutput || maybeString(task.description),
            resultAvailable: Boolean(latestOutput) || existing.resultAvailable,
            ...metadata,
          }, conversationId);
        }
      }
      addInspectorPayload("subagent", ev.subagent_id || "swarm", {
        conversation_id: conversationId,
        event: "subagent.event",
        payload: ev.event,
      });
      return true;
    }
    case "subagent.progress": {
      const ev = e as SubagentProgressEvent;
      const subagentId = String(ev.subagent_id || "").trim();
      if (!subagentId) return true;
      const currentState = useAppStore.getState();
      const visibleSubagents = conversationId && conversationId !== currentState.conversationId
        ? currentState.conversationAgentStates?.[conversationId]?.subagents ?? []
        : currentState.subagents;
      const existing = visibleSubagents.find((subagent) => subagent.id === subagentId);
      // A session-owned cell can publish after this child has finished or
      // started another turn. Its envelope still describes the old execution;
      // only the canonical journal may change, never the current worker state.
      if (existing && ev.call_source?.kind === "code_mode"
        && (!existing.agentPath || existing.agentPath === ev.agent_path)
        && (isHistoricCodeCellProgress(existing.transcriptMessages ?? [], ev)
          || isTerminalSubagentStatus(existing.status)
          || (typeof ev.mailbox_epoch === "number" && typeof existing.mailboxEpoch === "number"
            && ev.mailbox_epoch < existing.mailboxEpoch))) {
        const patch = ev.transcript_delta?.kind === "events" ? transcriptDeltaPatch(ev, existing) : {};
        if ("transcriptSeq" in patch) s.updateSubagent(subagentId, patch, conversationId);
        return true;
      }
      if (isStaleSubagentIncarnation(
        existing,
        ev as unknown as Record<string, unknown>,
      )) return true;
      const now = Date.now();
      const lastProgressAt = maybeNumber((ev as unknown as Record<string, unknown>).last_progress_at);
      const metadata = subagentMetadataPatch(ev as unknown as Record<string, unknown>);
      const newerIncarnation = existing?.agentPath && metadata.agentPath
        && typeof existing.mailboxEpoch === "number" && typeof metadata.mailboxEpoch === "number"
        && metadata.mailboxEpoch > existing.mailboxEpoch;
      if (existing && isTerminalSubagentStatus(existing.status) && !newerIncarnation) {
        addInspectorPayload("subagent", subagentId, {
          conversation_id: conversationId,
          event: "subagent.progress",
          ignored: "terminal_state_is_sticky",
          terminal_status: existing.status,
          last_progress_at: lastProgressAt,
          detail: ev.detail,
        });
        return true;
      }
      const currentActivity = userVisibleSubagentProgress(ev.activity_summary, ev.user_visible)
        || userVisibleSubagentProgress(ev.current_activity, ev.user_visible)
        || userVisibleSubagentProgress(ev.detail, ev.user_visible)
        || undefined;
      const reportedStatus = maybeString((ev as unknown as Record<string, unknown>).status);
      const progressStatus: SubagentState["status"] = reportedStatus === "pending" || reportedStatus === "running" || reportedStatus === "blocked"
        ? reportedStatus
        : "running";
      const detail = userVisibleSubagentProgress(ev.detail, ev.user_visible) || undefined;
      const waitingOn = userVisibleSubagentProgress(
        maybeString((ev as unknown as Record<string, unknown>).waiting_on),
        ev.user_visible,
      ) || (ev.tool_name ? "tool" : undefined);
      const patch = {
        ...(newerIncarnation ? {
          resultAvailable: false,
          resultContent: undefined,
          resultError: undefined,
          completedAt: undefined,
          durationMs: undefined,
          toolCallCount: undefined,
          terminationReason: undefined,
          terminationInitiator: undefined,
          checkpointId: undefined,
        } : {}),
        status: progressStatus,
        summary: subagentProgressSummary(ev),
        iteration: ev.iteration,
        maxIterations: ev.max_iterations,
        currentTool: ev.tool_name,
        currentToolCallId: maybeString((ev as unknown as Record<string, unknown>).tool_call_id),
        progressSource: maybeString((ev as unknown as Record<string, unknown>).source_event_type),
        detail,
        currentActivity,
        activityLog: appendSubagentActivity(
          existing,
          explicitSubagentActivity(
            ev.current_activity,
            ev.detail,
            ev.activity_summary,
            ev.user_visible,
          ),
        ),
        waitingOn,
        lastEventAt: now,
        lastProgressAt: lastProgressAt ?? now,
        messages: mergeSubagentMessages(existing?.messages, snapshotMessages(e)),
        ...metadata,
        ...subagentModelPatch(ev as unknown as Record<string, unknown>, existing, maybeObject((ev as unknown as Record<string, unknown>).snapshot)),
        ...transcriptSnapshotPatch(ev, existing),
        ...transcriptDeltaPatch(ev, existing),
      };
      if (existing) {
        s.updateSubagent(subagentId, patch, conversationId);
      } else {
        s.addSubagent({ id: subagentId, role: "subagent", ...patch }, conversationId);
      }
      addInspectorPayload("subagent", subagentId, {
        conversation_id: conversationId,
        event: "subagent.progress",
        iteration: ev.iteration,
        max_iterations: ev.max_iterations,
        tool_name: ev.tool_name,
        tool_call_id: maybeString((ev as unknown as Record<string, unknown>).tool_call_id),
        source_event_type: maybeString((ev as unknown as Record<string, unknown>).source_event_type),
        detail: ev.detail,
        activity_kind: ev.activity_kind,
        activity_summary: ev.activity_summary,
        user_visible: ev.user_visible,
      });
      return true;
    }
    case "subagent.done": {
      const result = subagentResultPayload(e);
      const resultContent = maybeString(result?.content) || maybeString(result?.summary);
      const eventError = maybeString((e as unknown as Record<string, unknown>).error);
      const resultError = maybeString(result?.error) || eventError;
      const durationMs = maybeNumber(result?.duration_ms) ?? maybeNumber(e.duration_ms);
      const toolCallCount = maybeNumber(result?.tool_call_count) ?? maybeNumber(e.tool_call_count);
      const resultStatus = maybeString(result?.status);
      const eventStatus = maybeString((e as unknown as Record<string, unknown>).status) || resultStatus;
      const terminationReason = maybeString((e as unknown as Record<string, unknown>).termination_reason);
      const terminationInitiator = maybeString((e as unknown as Record<string, unknown>).initiator);
      const checkpointId = maybeString((e as unknown as Record<string, unknown>).checkpoint_id);
      const timedOut = Boolean(e.timed_out);
      const failed = Boolean(eventError || resultError || eventStatus === "failed" || eventStatus === "error");
      // A child interrupted by process shutdown never finished; it must not
      // render as a successful completion.
      const uiStatus = eventStatus === "partial" || timedOut
        ? "partial"
        : eventStatus === "cancelled" || eventStatus === "interrupted"
          ? "cancelled"
          : failed
            ? "error"
            : "done";
      const summary = eventError || e.summary;
      const record = maybeObject((e as unknown as { record?: unknown }).record);
      const metadata = subagentMetadataPatch(e as unknown as Record<string, unknown>, record);
      const currentState = useAppStore.getState();
      const visibleSubagents = conversationId && conversationId !== currentState.conversationId
        ? currentState.conversationAgentStates?.[conversationId]?.subagents ?? []
        : currentState.subagents;
      // Completion events may use the runtime subagent id while task snapshots
      // were keyed by assignee/task id. Resolve by stable task metadata first
      // so a completed worker cannot leave its original row stuck at running.
      const existing = visibleSubagents.find((subagent) =>
        subagent.id === e.subagent_id || (metadata.taskId && subagent.taskId === metadata.taskId),
      );
      if (isStaleSubagentIncarnation(
        existing,
        e as unknown as Record<string, unknown>,
        record,
      )) return true;
      const targetSubagentId = existing?.id || e.subagent_id;
      applySubagentDelegationFact(e, conversationId);
      const existingTerminal = Boolean(
        existing && ["done", "partial", "cancelled", "error"].includes(existing.status),
      );
      const transcriptPatch = transcriptSnapshotPatch(e, existing);
      const hasTranscriptUpdate = "transcriptSeq" in transcriptPatch;
      const duplicateTerminal = existingTerminal && (
        (!resultContent && Boolean(existing?.resultContent || existing?.resultError))
        || (Boolean(resultContent) && resultContent === existing?.resultContent
          && resultError === (existing?.resultError || ""))
      );
      const modelMetadata = subagentModelPatch(e as unknown as Record<string, unknown>, existing, record ?? maybeObject((e as unknown as Record<string, unknown>).snapshot));
      const newIncarnation = typeof metadata.mailboxEpoch === "number" && typeof existing?.mailboxEpoch === "number"
        && metadata.mailboxEpoch > existing.mailboxEpoch;
      if (duplicateTerminal && !hasTranscriptUpdate && !newIncarnation) {
        s.updateSubagent(targetSubagentId, { ...modelMetadata,
          ...(metadata.lastAssistantMessageAt !== undefined ? { lastAssistantMessageAt: metadata.lastAssistantMessageAt } : {}),
          ...(metadata.recencyAt !== undefined ? { recencyAt: metadata.recencyAt } : {}),
        }, conversationId);
        return true;
      }
      const activityLog = existing?.activityLog ?? [];
      const messages = mergeSubagentMessages(existing?.messages, snapshotMessages(e));
      if (existing) {
        s.updateSubagent(targetSubagentId, {
          status: uiStatus,
          summary: summary || existing.summary,
          resultContent,
          resultError,
          durationMs,
          toolCallCount,
          resultAvailable: Boolean(resultContent || resultError),
          terminationReason: timedOut ? "deadline_exceeded" : terminationReason,
          terminationInitiator,
          checkpointId,
          activityLog,
          messages,
          ...transcriptPatch,
          ...metadata,
          ...modelMetadata,
        }, conversationId);
      } else if (e.subagent_id !== "parallel-batch") {
        s.addSubagent({
          id: e.subagent_id,
          role: "subagent",
          status: uiStatus,
          summary: summary || "",
          resultContent,
          resultError,
          durationMs,
          toolCallCount,
          resultAvailable: Boolean(resultContent || resultError),
          terminationReason: timedOut ? "deadline_exceeded" : terminationReason,
          terminationInitiator,
          checkpointId,
          activityLog,
          messages,
          ...transcriptPatch,
          ...metadata,
          ...modelMetadata,
        }, conversationId);
      }
      addInspectorPayload("subagent", e.subagent_id, {
        conversation_id: conversationId,
        event: "subagent.done",
        summary: e.summary,
        error: e.error,
        record: (e as unknown as { record?: unknown }).record,
        prompt_cache_fork: (e as unknown as { prompt_cache_fork?: unknown }).prompt_cache_fork,
        cancel_requested: (e as unknown as { cancel_requested?: boolean }).cancel_requested,
        cancelled: (e as unknown as { cancelled?: boolean }).cancelled,
        status: eventStatus,
        termination_reason: terminationReason,
        initiator: terminationInitiator,
        checkpoint_id: checkpointId,
      });
      return true;
    }
    case "budget_update": {
      const used = e.used as number | undefined;
      const total = e.total as number | undefined;
      const breakdown = e.breakdown as Record<string, number> | undefined;
      const percent = used != null && total != null && total > 0 ? used / total : 0;
      addInspectorPayload("budget", `budget:${conversationId || "unowned"}`, {
        event: "budget_update",
        conversation_id: conversationId,
        used,
        total,
        percent,
        breakdown: breakdown ?? {},
        replayed: isReplayedRuntimeEvent(e),
      });
      if (!isActiveConversationEvent(conversationId)) return true;
      if (used != null && total != null) {
        const currentUsage = useAppStore.getState().contextUsage;
        const buckets = breakdown
          ? Object.entries(breakdown).map(([name, tokens]) => ({ name, used: tokens, limit: total }))
          : [];
        s.setBudget(buckets, percent);
        s.setContextUsage({
          used,
          limit: total,
          compactedAt: currentUsage?.compactedAt,
          compactSummary: currentUsage?.compactSummary,
          ledger: currentUsage?.ledger,
        });
      }
      return true;
    }
    case "budget.warning": {
      addInspectorPayload("budget", `budget-warning:${conversationId || "unowned"}:${e.bucket}`, {
        event: "budget.warning",
        conversation_id: conversationId,
        bucket: e.bucket,
        percent: e.percent,
        will_compact: e.will_compact,
        replayed: isReplayedRuntimeEvent(e),
      });
      if (!isActiveConversationEvent(conversationId)) return true;
      const current = useAppStore.getState();
      s.setBudget(current.budgetBuckets, e.percent);
      return true;
    }
    case "subagent.mailbox": {
      const ev = e as SubagentMailboxEvent;
      const subagentId = String(ev.subagent_id || "").trim();
      if (!subagentId) return true;
      const visibleSubagents = visibleSubagentsForConversation(conversationId);
      const existing = visibleSubagents.find((subagent) => subagent.id === subagentId);
      if (existing && !isStaleSubagentIncarnation(
        existing,
        ev as unknown as Record<string, unknown>,
      )) {
        s.updateSubagent(subagentId, {
          mailboxEpoch: ev.mailbox_epoch ?? existing.mailboxEpoch,
          lastEventAt: Date.now(),
        }, conversationId);
      }
      addInspectorPayload("subagent", subagentId, {
        conversation_id: conversationId,
        event: "subagent.mailbox",
        count: ev.count,
        high_water: ev.high_water,
        mailbox_epoch: ev.mailbox_epoch,
        stale_sealed: ev.stale_sealed,
      });
      return true;
    }
    case "subagent.plan_approval_requested": {
      const ev = e as SubagentPlanApprovalRequestedEvent;
      const subagentId = String(ev.subagent_id || "").trim();
      const requestId = String(ev.request_id || "").trim();
      if (!subagentId || !requestId || !conversationId) {
        // A prompt without an owner or routing ids can never be answered, so
        // record why it was dropped instead of stranding the teammate quietly.
        addInspectorPayload("subagent", subagentId || "plan_approval", {
          event: "subagent.plan_approval_requested",
          dropped: "missing_owner_or_request_id",
          request_id: requestId,
          conversation_id: conversationId,
        });
        return true;
      }
      const teammateName = String(ev.teammate_name || "").trim();
      const teamName = String(ev.team_name || "").trim();
      const planFilePath = String(ev.plan_file_path || "").trim();
      const planContent = String(ev.plan_content || "").trim();
      s.updateSubagent(subagentId, {
        awaitingPlanApproval: true,
        activePlanRequestId: requestId,
        ...(teammateName ? { teammateName } : {}),
        ...(teamName ? { teamName } : {}),
      }, conversationId);
      // The teammate is blocked on this decision until its own deadline turns
      // silence into a rejection, so it becomes a blocking prompt.
      s.setAskUser({
        requestId,
        conversationId,
        question: teammateName
          ? translateApp("子智能体 {name} 提交了计划，需要你批准后才能开始实现。", { name: teammateName })
          : translateApp("子智能体提交了计划，需要你批准后才能开始实现。"),
        planReview: {
          subagentId,
          teammateName,
          teamName,
          plan_file_path: planFilePath,
          planContent,
        },
      });
      addInspectorPayload("subagent", subagentId, {
        conversation_id: conversationId,
        event: "subagent.plan_approval_requested",
        request_id: requestId,
        teammate_name: teammateName,
        team_name: teamName,
        plan_file_path: planFilePath,
      });
      return true;
    }
    case "permission.mode.updated": {
      if (s.activeConversationDraftId) return true;
      const ev = e as unknown as { mode?: string };
      if (e.conversation_id !== (s.conversationId || "")
        || !workspaceRootsEqual(e.workspace_root ?? "", s.workingDirectory)) return true;
      if (ev.mode) {
        const permissionMode = fromBackendPermissionMode(ev.mode);
        writeLS(LS.permissionMode, permissionMode);
        useAppStore.setState({ permissionMode });
      }
      return true;
    }
    case "runtime.capabilities": {
      if (s.activeConversationDraftId) return true;
      if (e.conversation_id !== (s.conversationId || "") || typeof e.workspace_root !== "string"
        || !workspaceRootsEqual(e.workspace_root, s.workingDirectory)) return true;
      const ev = e as unknown as { capabilities?: Parameters<typeof withDerivedCapabilitySummary>[0] };
      const patch = ev.capabilities;
      const capabilities = mergeCapabilities(patch && {
        ...patch,
        summary: { ...s.runtimeCapabilities?.summary, ...patch.summary },
      }, s.runtimeCapabilities ?? undefined) ?? null;
      s.setRuntimeCapabilities(capabilities);
      if (Array.isArray(patch?.skills)) {
        s.setAvailableSkills(normalizeSkillList(patch.skills, e.workspace_root));
      }
      if (Array.isArray(patch?.composer_commands)) {
        s.setSlashCommands(normalizeSlashCommands(patch.composer_commands));
      }
      return true;
    }
    case "mcp.lifecycle": {
      if (!mcpProjectionMatches(e, s.conversationId, s.workingDirectory)) return true;
      // Per-server lifecycle: update the matching connector compactly. Consumed
      // here (returns true) so it is never rendered as chat text.
      const ev = e as unknown as {
        server_name?: string;
        status?: string;
        phase?: McpServerStatus["phase"];
        message?: string;
        auth_status?: McpServerStatus["authStatus"];
        recoverable?: boolean;
        requires_user_action?: boolean;
        setup_hint?: string;
        docs_url?: string;
      };
      const name = String(ev.server_name ?? "").trim();
      if (!name) return true;
      const servers = useAppStore.getState().mcpServers;
      const idx = servers.findIndex((srv) => srv.name === name);
      const errorish = ev.phase === "failed" || ev.phase === "auth_required" || ev.phase === "expired";
      const patch = {
        ...(ev.status ? { status: ev.status as McpServerStatus["status"] } : {}),
        phase: ev.phase,
        authStatus: ev.auth_status,
        recoverable: ev.recoverable,
        requiresUserAction: ev.requires_user_action,
        setupHint: ev.setup_hint,
        docsUrl: ev.docs_url,
        lastError: errorish ? ev.message : undefined,
      };
      if (idx >= 0) {
        const next = servers.slice();
        next[idx] = { ...next[idx], ...patch };
        s.setMcpServers(next);
      } else {
        s.setMcpServers([...servers, { name, status: "offline", ...patch }]);
      }
      if (!isReplayedRuntimeEvent(e)) {
        const detail = [ev.phase ?? ev.status ?? "update", ev.message].filter(Boolean).join(" — ");
        appendOutputLog("MCP", errorish ? "error" : "info", `${name}: ${detail}`);
      }
      sendClientCommand({ type: "runtime.capabilities.inspect", source: "mcp.lifecycle" });
      return true;
    }
    case "mcp.progress": {
      if (!mcpProjectionMatches(e, s.conversationId, s.workingDirectory)) return true;
      // Coarse connect/reconnect progress; stored on the server, not in chat.
      const ev = e as unknown as {
        server_name?: string;
        operation?: string;
        message?: string;
        progress?: number;
        status?: "running" | "completed" | "failed";
      };
      const name = String(ev.server_name ?? "").trim();
      if (!name) return true;
      const servers = useAppStore.getState().mcpServers;
      const idx = servers.findIndex((srv) => srv.name === name);
      if (idx < 0) return true;
      const next = servers.slice();
      next[idx] = {
        ...next[idx],
        progress: {
          operation: String(ev.operation ?? "operation"),
          message: ev.message,
          progress: typeof ev.progress === "number" ? ev.progress : undefined,
          status: ev.status ?? "running",
        },
      };
      s.setMcpServers(next);
      if (!isReplayedRuntimeEvent(e) && ev.message) {
        const level = ev.status === "failed" ? "error" : "info";
        appendOutputLog("MCP", level, `${name} (${ev.operation ?? "operation"}): ${ev.message}`);
      }
      return true;
    }
    default:
      // Raw provider events are explicitly SDK-only. They remain available to
      // programmatic consumers without copying a potentially large provider
      // payload into the renderer store or fabricating user-facing activity.
      if (e.type === "stream_event") {
        const ev = e as StreamEventEvent;
        if (!ev.sdk_only && isActiveConversationEvent(conversationId)) {
          addInspectorPayload(
            "provider",
            `stream:${conversationId}:${String(e.event_id || e.seq || ev.event_type)}`,
            {
              event: ev.type,
              conversation_id: conversationId,
              provider: ev.provider,
              event_type: ev.event_type,
              sdk_only: false,
              data_keys: Object.keys(ev.data).slice(0, 50),
            },
          );
        }
        return true;
      }
      // Delivery acknowledgement is durable control-plane state. Subagent
      // start/progress/done events already own its user-facing projection.
      if (e.type === "parent.notifications") {
        const ev = e as ParentNotificationsEvent;
        if (isActiveConversationEvent(ev.conversation_id)) {
          addInspectorPayload(
            "session",
            `parent-notifications:${ev.conversation_id}:${ev.parent_run_id}`,
            {
              event: ev.type,
              conversation_id: ev.conversation_id,
              parent_run_id: ev.parent_run_id,
              delivered_count: ev.count,
              replayed: isReplayedRuntimeEvent(e),
              received_at: eventTimestampMs(e),
            },
          );
        }
        return true;
      }
      if (e.type === "session.state_changed") {
        const ev = e as SessionStateEvent;
        const isWorking = ev.state === "working";
        const targetConvId = maybeString(ev.conversation_id) || conversationId;
        if (!targetConvId) return true;
        if (!isReplayedRuntimeEvent(e)) {
          appendOutputLog("Runtime", "info", `session ${targetConvId}: ${String(ev.state || "")}`);
        }
        // This signal owns conversation busy state, not the terminal status of
        // an individual assistant message. `done` remains authoritative for
        // completed/partial/failed message presentation.
        useAppStore.setState((current) => ({
          conversationStreaming: {
            ...current.conversationStreaming,
            [targetConvId]: isWorking,
          },
          ...(targetConvId === current.conversationId ? { isStreaming: isWorking } : {}),
        }));
        return true;
      }
      if (e.type === "rate_limit") {
        const ev = e as RateLimitEvent;
        if (!isActiveConversationEvent(conversationId)) return true;
        addInspectorPayload(
          "provider",
          `rate-limit:${conversationId}:${String(e.event_id || e.seq || ev.retry_at || ev.error_type)}`,
          {
            event: ev.type,
            conversation_id: conversationId,
            message_id: messageId,
            turn_id: eventTurnIdentity(e),
            provider: ev.provider,
            error_type: ev.error_type,
            retry_after_seconds: ev.retry_after_seconds,
            retry_at: ev.retry_at,
            recoverable: ev.recoverable,
            message: ev.message,
          },
        );
        const hasTranscriptOwner = Boolean(typeof eventOwner === "string" && eventOwner.trim()
          && (messageId || eventTurnIdentity(e)));
        // Turn retries and terminal failures already have their transcript notice.
        if (!isReplayedRuntimeEvent(e)) {
          appendOutputLog("Runtime", ev.recoverable ? "warn" : "error", rateLimitMessage(ev));
          if (!hasTranscriptOwner) {
            pushToast(rateLimitMessage(ev), "warning", 5000);
          }
        }
        return true;
      }
      return false;
  }
};
