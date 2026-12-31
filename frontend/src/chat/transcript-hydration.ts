import { isNativeWebSearchDetails } from "../protocol/native-web-search";
import { restoreBrowserSelections } from "./browser-comment-preview";
import { normalizeUserMessageFormat } from "./local-user-message-formats";
import { normalizeSourceImageMetadata } from "../components/image-preview/image-preview-source-metadata";
import { isGuardianAssessment } from "../protocol/guardian-types";
import { isMcpAppReceipt } from "../protocol/mcp-app-types";
import { isMcpToolSource } from "../protocol/mcp-tool-source";
import { isMcpToolResult } from "../protocol/mcp-tool-result";
import { isRealtimeItem } from "../protocol/realtime-types";
import {
  isTerminalToolCallStatus,
  isToolDelegations,
  normalizeTerminalInteractions,
  normalizeToolDiff,
  type ToolCallRecord,
} from "../lib/tool-call-reducer";
import { workspacePathComparisonKey } from "../lib/workspace-path";
import {
  PROVIDER_REASONING_SUMMARY_TYPE,
  isHiddenProviderReasoning,
  isTransientProviderReasoning,
  providerReasoningType,
} from "../lib/provider-reasoning";
import {
  AGENT_PROGRESS_STAGES,
  type AgentProgressStage,
  isAgentProgressPhase,
  isAgentProgressProviderState,
  isSleepDuration,
} from "../protocol/streaming-types";
import { normalizeStructuredTurnError, recordTurnError } from "./turn-error-registry";
import type {
  ArtifactPreview,
  ChatMessage,
  ComposerQuote,
  Citation,
  ContentBlock,
  MessageAttachmentRef,
  MessageContextRef,
  MessageUsage,
  TurnDiffState,
} from "../stores/types";

export type BackendTranscriptMessage = {
  async_request_id?: string;
  id?: unknown;
  turnId?: unknown;
  turn_id?: unknown;
  role?: unknown;
  content?: unknown;
  display_content?: unknown;
  user_message_format?: unknown;
  submitted_content?: unknown;
  code_review?: import("../protocol/code-review-types").CodeReviewScope;
  quoted_message?: unknown;
  thinking?: unknown;
  blocks?: unknown;
  tool_page?: unknown;
  tool_calls?: unknown;
  toolCalls?: unknown;
  artifacts?: unknown;
  attachments?: unknown;
  attachmentRefs?: unknown;
  context_refs?: unknown;
  contextRefs?: unknown;
  reply_attachments?: unknown;
  replyAttachments?: unknown;
  citations?: unknown;
  usage?: unknown;
  timestamp?: unknown;
  completedAt?: unknown;
  completed_at?: unknown;
  durationMs?: unknown;
  duration_ms?: unknown;
  isStreaming?: unknown;
  is_streaming?: unknown;
  isThinkingStreaming?: unknown;
  is_thinking_streaming?: unknown;
  terminalStatus?: unknown;
  terminal_status?: unknown;
  terminationReason?: unknown;
  termination_reason?: unknown;
  failureMessage?: unknown;
  failure_message?: unknown;
  failureRecoverable?: unknown;
  failure_recoverable?: unknown;
  turn_error?: unknown;
  turnError?: unknown;
  title?: unknown;
  systemNoticeTitle?: unknown;
  system_notice_title?: unknown;
  systemNoticeProcessing?: unknown;
  system_notice_processing?: unknown;
  steered?: unknown;
  steer_target_message_id?: unknown;
  metadata?: unknown;
};

export type HydrateMessagesOptions = {
  live?: boolean;
};

const toTimestamp = (value: unknown, fallback = 0): number => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
};

const toRole = (value: unknown): ChatMessage["role"] => {
  if (value === "user") return "user";
  if (value === "assistant" || value === "system") return value;
  return "system";
};

const transcriptContent = (message: BackendTranscriptMessage): string => {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const block = item as Record<string, unknown>;
        const text = block.text ?? block.content ?? block.thinking;
        return typeof text === "string" && text ? [text] : [];
      })
      .join("\n");
  }
  const source = message as BackendTranscriptMessage & Record<string, unknown>;
  const role = String(message.role ?? "");
  if (role === "bashExecution") {
    const command = typeof source.command === "string" ? source.command : "";
    const output = typeof source.output === "string" ? source.output : "";
    const exitCode = typeof source.exitCode === "number" ? source.exitCode : undefined;
    const status = source.cancelled === true
      ? "Command cancelled"
      : exitCode != null && exitCode !== 0
        ? `Command exited with code ${exitCode}`
        : "";
    return [command ? `$ ${command}` : "", output, status].filter(Boolean).join("\n");
  }
  if (role === "branchSummary" || role === "compactionSummary") {
    return typeof source.summary === "string" ? source.summary : "";
  }
  return "";
};

const transcriptNoticeTitle = (message: BackendTranscriptMessage): string | undefined => {
  const role = String(message.role ?? "");
  if (role === "bashExecution") return "命令执行记录";
  if (role === "branchSummary") return "分支摘要";
  if (role === "compactionSummary") return "上下文压缩摘要";
  if (role === "custom") return "运行时记录";
  if (role === "tool" || role === "tool_result" || role === "toolResult") {
    const source = message as BackendTranscriptMessage & Record<string, unknown>;
    const toolName = String(source.name ?? source.toolName ?? "工具").trim() || "工具";
    return `${toolName} 结果`;
  }
  if (role === "developer") return "开发者上下文";
  return undefined;
};

const normalizeTerminalStatus = (value: unknown): ChatMessage["terminalStatus"] => {
  if (value === "completed" || value === "partial" || value === "failed" || value === "interrupted") {
    return value;
  }
  if (value === "cancelled") return "interrupted";
  return undefined;
};

const toUsage = (value: unknown): MessageUsage | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const usage = value as {
    input?: unknown;
    ordinaryInput?: unknown;
    inputIncludesCacheRead?: unknown;
    inputIncludesCacheWrite?: unknown;
    output?: unknown;
    cacheRead?: unknown;
    cacheWrite?: unknown;
    cacheDeleted?: unknown;
    promptCacheTotal?: unknown;
    promptCacheHitRate?: unknown;
    reasoning?: unknown;
    input_tokens?: unknown;
    ordinary_input_tokens?: unknown;
    input_includes_cache_read?: unknown;
    input_includes_cache_write?: unknown;
    output_tokens?: unknown;
    cache_read_input_tokens?: unknown;
    cache_creation_input_tokens?: unknown;
    cache_deleted_input_tokens?: unknown;
    prompt_cache_total_tokens?: unknown;
    prompt_cache_hit_rate?: unknown;
    reasoning_output_tokens?: unknown;
  };
  const input = Number(usage.input ?? usage.input_tokens ?? 0);
  const ordinaryInput = Number(
    usage.ordinaryInput ?? usage.ordinary_input_tokens,
  );
  const output = Number(usage.output ?? usage.output_tokens ?? 0);
  const cacheRead = Number(usage.cacheRead ?? usage.cache_read_input_tokens ?? 0);
  const cacheWrite = Number(usage.cacheWrite ?? usage.cache_creation_input_tokens ?? 0);
  const cacheDeleted = Number(usage.cacheDeleted ?? usage.cache_deleted_input_tokens ?? 0);
  const promptCacheTotal = Number(usage.promptCacheTotal ?? usage.prompt_cache_total_tokens);
  const promptCacheHitRate = Number(usage.promptCacheHitRate ?? usage.prompt_cache_hit_rate);
  const reasoning = Number(usage.reasoning ?? usage.reasoning_output_tokens ?? 0);
  if (
    !(input > 0)
    && !(output > 0)
    && !(Number.isFinite(ordinaryInput) && ordinaryInput > 0)
    && !(cacheRead > 0)
    && !(cacheWrite > 0)
    && !(cacheDeleted > 0)
    && !(reasoning > 0)
    && !(Number.isFinite(promptCacheTotal) && promptCacheTotal > 0)
  ) return undefined;
  const normalized: MessageUsage & { cacheDeleted?: number } = {
    input,
    output,
    cacheRead,
    cacheWrite,
    reasoning,
  };
  if (Number.isFinite(cacheDeleted) && cacheDeleted > 0) normalized.cacheDeleted = cacheDeleted;
  if (Number.isFinite(ordinaryInput)) normalized.ordinaryInput = ordinaryInput;
  const inputIncludesCacheRead = usage.inputIncludesCacheRead ?? usage.input_includes_cache_read;
  const inputIncludesCacheWrite = usage.inputIncludesCacheWrite ?? usage.input_includes_cache_write;
  if (typeof inputIncludesCacheRead === "boolean") normalized.inputIncludesCacheRead = inputIncludesCacheRead;
  if (typeof inputIncludesCacheWrite === "boolean") normalized.inputIncludesCacheWrite = inputIncludesCacheWrite;
  if (Number.isFinite(promptCacheTotal)) normalized.promptCacheTotal = promptCacheTotal;
  if (Number.isFinite(promptCacheHitRate)) normalized.promptCacheHitRate = promptCacheHitRate;
  return normalized;
};

const toArray = <T,>(value: unknown): T[] => Array.isArray(value) ? value as T[] : [];

const isProgressStage = (value: unknown): value is AgentProgressStage =>
  (AGENT_PROGRESS_STAGES as readonly unknown[]).includes(value);

const isProgressStatus = (value: unknown): value is "running" | "completed" | "partial" | "failed" | "info" =>
  value === "running" || value === "completed" || value === "partial" || value === "failed" || value === "info";

const isProgressVisibility = (value: unknown): value is "timeline" | "compact" | "debug" =>
  value === "timeline" || value === "compact" || value === "debug";

/**
 * Mirrors backend `agent_runner.py:_should_persist_progress_block` so Live
 * projection (`runtime-events.ts`) and Reload hydration (`transcript-hydration.ts`)
 * agree 1:1 on which progress blocks render in the assistant timeline.
 */
export const shouldProjectProgressBlock = (item: {
  id?: unknown;
  stage?: unknown;
  visibility?: unknown;
  toolCallId?: unknown;
  tool_call_id?: unknown;
  subagentId?: unknown;
  subagent_id?: unknown;
}): boolean => {
  if (String(item.visibility ?? "").trim().toLowerCase() === "debug") return false;
  if (String(item.stage ?? "").trim().toLowerCase() === "image_generation") return true;
  if (String(item.toolCallId ?? item.tool_call_id ?? "").trim()) return false;
  if (String(item.id ?? "").trim().startsWith("provider:")) return true;
  if (String(item.subagentId ?? item.subagent_id ?? "").trim()) return true;
  return false;
};

const stringValue = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

const messageTurnDiff = (metadata: unknown, messageId: string, turnId?: string): TurnDiffState | undefined => {
  if (!metadata || typeof metadata !== "object") return undefined;
  const payload = (metadata as Record<string, unknown>).turn_diff;
  if (!payload || typeof payload !== "object") return undefined;
  const raw = payload as Record<string, unknown>;
  const threadId = stringValue(raw.thread_id);
  const ownerTurnId = stringValue(raw.turn_id);
  if (!threadId || raw.conversation_id !== threadId || !ownerTurnId || raw.message_id !== messageId
    || (turnId && ownerTurnId !== turnId) || (typeof raw.diff !== "string" && raw.diff !== null)) return undefined;
  return {
    threadId, turnId: ownerTurnId, messageId, diff: raw.diff as string | null,
    source: stringValue(raw.source), deferred: raw.deferred === true, truncated: raw.truncated === true,
    files: (raw.files as { path: string; old_path?: string; additions: number; deletions: number; is_binary?: boolean }[] | undefined)
      ?.map((file) => ({ path: file.path, oldPath: file.old_path, additions: file.additions,
        deletions: file.deletions, isBinary: file.is_binary })),
    taskId: stringValue(raw.task_id), toolCallId: stringValue(raw.tool_call_id),
    revision: nonNegativeNumberValue(raw.revision), updatedAt: toTimestamp(raw.timestamp),
  };
};

export const normalizeMessageSource = (value: unknown): ChatMessage["messageSource"] => {
  if (!value || typeof value !== "object") return undefined;
  const metadata = value as Record<string, unknown>;
  const source = String(metadata.source ?? "").trim().toLowerCase();
  if (source === "codex_delegation") {
    const sourceThreadId = stringValue(metadata.source_thread_id);
    return sourceThreadId ? { kind: "codex_delegation", sourceThreadId } : undefined;
  }
  if (source !== "scheduled_task") return undefined;
  const taskId = stringValue(metadata.scheduled_task_id ?? metadata.scheduledTaskId);
  const runId = stringValue(metadata.scheduled_run_id ?? metadata.scheduledRunId);
  return {
    kind: "scheduled_task",
    ...(taskId ? { taskId } : {}),
    ...(runId ? { runId } : {}),
  };
};

const booleanValue = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

const numberValue = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const nonNegativeNumberValue = (value: unknown): number | undefined => {
  const number = numberValue(value);
  return number == null ? undefined : Math.max(0, number);
};

const stringArrayValue = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string" && Boolean(item));
  return items.length ? items : undefined;
};

const toOutputFiles = (value: unknown): ToolCallRecord["outputFiles"] => {
  const files = toArray<Record<string, unknown>>(value).flatMap((item) => {
    const path = String(item.path ?? "").trim();
    if (!path) return [];
    const size = Number(item.size ?? 0);
    return [{
      ...(item.purpose === "output" ? { purpose: "output" as const } : {}),
      path,
      name: stringValue(item.name),
      size: Number.isFinite(size) && size > 0 ? size : 0,
      mimeType: stringValue(item.mimeType ?? item.mime_type),
      isImage: booleanValue(item.isImage ?? item.is_image),
    }];
  });
  return files.length ? files : undefined;
};

const normalizeHydratedToolStatus = (value: unknown): ToolCallRecord["status"] => {
  const rawStatus = String(value ?? "running").toLowerCase();
  const status = rawStatus === "completed"
    ? "success"
    : rawStatus === "error"
      ? "failed"
      : rawStatus === "waiting_approval"
        ? "pending"
        : rawStatus;
  return (status === "pending" || status === "running" || status === "success" || status === "failed" || status === "blocked" || status === "partial" || status === "timeout" || status === "cancelled")
    ? status
    : "running";
};

export const toToolCallRecord = (value: unknown): ToolCallRecord | null => {
  if (!value || typeof value !== "object") return null;
  const tool = value as Record<string, unknown>;
  const id = String(tool.id ?? "").trim();
  const name = String(tool.name ?? "").trim();
  if (!id || !name) return null;
  const args = tool.args && typeof tool.args === "object" ? tool.args as Record<string, unknown> : {};
  return {
    id,
    name,
    args,
    status: normalizeHydratedToolStatus(tool.status),
    transition: stringValue(tool.transition ?? tool.tool_transition),
    waitingOn: stringValue(tool.waitingOn ?? tool.waiting_on),
    blockingReason: stringValue(tool.blockingReason ?? tool.blocking_reason),
    summary: typeof tool.summary === "string" ? tool.summary : undefined,
    artifactId: typeof tool.artifactId === "string"
      ? tool.artifactId
      : typeof tool.artifact_id === "string"
        ? tool.artifact_id
        : undefined,
    artifactKind: typeof tool.artifactKind === "string"
      ? tool.artifactKind
      : typeof tool.artifact_kind === "string"
        ? tool.artifact_kind
        : undefined,
    // Older child transcripts stored the image MIME under the generic
    // media/mime keys and did not persist artifact_kind. Preserve those
    // aliases so the activity projection can still identify screenshots.
    artifactMediaType: typeof tool.artifactMediaType === "string"
      ? tool.artifactMediaType
      : typeof tool.artifact_media_type === "string"
        ? tool.artifact_media_type
        : typeof tool.mediaType === "string"
          ? tool.mediaType
          : typeof tool.media_type === "string"
            ? tool.media_type
            : typeof tool.mimeType === "string"
              ? tool.mimeType
              : typeof tool.mime_type === "string"
                ? tool.mime_type
                : undefined,
    artifactBytes: typeof tool.artifactBytes === "number"
      ? tool.artifactBytes
      : typeof tool.artifact_bytes === "number"
        ? tool.artifact_bytes
        : undefined,
    sourceUrl: typeof tool.sourceUrl === "string"
      ? tool.sourceUrl
      : typeof tool.source_url === "string"
        ? tool.source_url
        : undefined,
    extractionStatus: typeof tool.extractionStatus === "string"
      ? tool.extractionStatus
      : typeof tool.extraction_status === "string"
        ? tool.extraction_status
        : undefined,
    contentPreview: typeof tool.contentPreview === "string"
      ? tool.contentPreview
      : typeof tool.content_preview === "string"
        ? tool.content_preview
        : undefined,
    evidenceType: typeof tool.evidenceType === "string"
      ? tool.evidenceType
      : typeof tool.evidence_type === "string"
        ? tool.evidence_type
        : undefined,
    displaySummary: typeof tool.displaySummary === "string"
      ? tool.displaySummary
      : typeof tool.display_summary === "string"
        ? tool.display_summary
        : undefined,
    webSearch: isNativeWebSearchDetails(tool.webSearch ?? tool.native_web_search) ? (tool.webSearch ?? tool.native_web_search) as ToolCallRecord["webSearch"] : undefined,
    mcpSource: isMcpToolSource(tool.mcpSource ?? tool.mcp_source) ? (tool.mcpSource ?? tool.mcp_source) as ToolCallRecord["mcpSource"] : undefined,
    mcpResult: isMcpToolResult(tool.mcpResult ?? tool.mcp_result) ? (tool.mcpResult ?? tool.mcp_result) as ToolCallRecord["mcpResult"] : undefined,
    mcpApp: isMcpAppReceipt(tool.mcpApp ?? tool.mcp_app) ? (tool.mcpApp ?? tool.mcp_app) as ToolCallRecord["mcpApp"] : undefined,
    mcpAppResourceUri: (tool.mcpAppResourceUri ?? tool.mcp_app_resource_uri) as string | undefined,
    mcpAppUi: (tool.mcpAppUi ?? tool.mcp_app_ui) as ToolCallRecord["mcpAppUi"],
    resultKind: typeof tool.resultKind === "string"
      ? tool.resultKind
      : typeof tool.result_kind === "string"
        ? tool.result_kind
        : "generic",
    activityKind: typeof tool.activityKind === "string"
      ? tool.activityKind
      : typeof tool.activity_kind === "string"
        ? tool.activity_kind
        : "genericTool",
    visibility: typeof tool.visibility === "string" ? tool.visibility : undefined,
    limitation: typeof tool.limitation === "string" ? tool.limitation : undefined,
    provider: typeof tool.provider === "string" ? tool.provider : undefined,
    providerErrorType: typeof tool.providerErrorType === "string"
      ? tool.providerErrorType
      : typeof tool.provider_error_type === "string"
        ? tool.provider_error_type
        : undefined,
    errorInfo: tool.errorInfo && typeof tool.errorInfo === "object"
      ? tool.errorInfo as ToolCallRecord["errorInfo"]
      : tool.error_info && typeof tool.error_info === "object"
        ? tool.error_info as ToolCallRecord["errorInfo"]
        : undefined,
    errorKind: typeof tool.errorKind === "string"
      ? tool.errorKind
      : typeof tool.error_kind === "string"
        ? tool.error_kind
        : undefined,
    userSummary: typeof tool.userSummary === "string"
      ? tool.userSummary
      : typeof tool.user_summary === "string"
        ? tool.user_summary
        : undefined,
    developerDetail: typeof tool.developerDetail === "string"
      ? tool.developerDetail
      : typeof tool.developer_detail === "string"
        ? tool.developer_detail
        : undefined,
    recoverable: typeof tool.recoverable === "boolean" ? tool.recoverable : undefined,
    projection: typeof tool.projection === "string" ? tool.projection : undefined,
    durationMs: typeof tool.durationMs === "number"
      ? tool.durationMs
      : typeof tool.duration_ms === "number"
        ? tool.duration_ms
        : undefined,
    displayHint: typeof tool.displayHint === "string"
      ? tool.displayHint
      : typeof tool.display_hint === "string"
        ? tool.display_hint
        : undefined,
    inputSummary: typeof tool.inputSummary === "string"
      ? tool.inputSummary
      : typeof tool.input_summary === "string"
        ? tool.input_summary
        : undefined,
    groupId: typeof tool.groupId === "string"
      ? tool.groupId
      : typeof tool.group_id === "string"
        ? tool.group_id
        : undefined,
    stepId: typeof tool.stepId === "string"
      ? tool.stepId
      : typeof tool.step_id === "string"
        ? tool.step_id
        : undefined,
    turnId: typeof tool.turnId === "string"
      ? tool.turnId
      : typeof tool.turn_id === "string"
        ? tool.turn_id
        : undefined,
    taskId: typeof tool.taskId === "string"
      ? tool.taskId
      : typeof tool.task_id === "string"
        ? tool.task_id
        : undefined,
    seq: numberValue(tool.seq),
    scopeMigrationCount: numberValue(tool.scopeMigrationCount ?? tool.scope_migration_count),
    callSource: (tool.callSource ?? tool.call_source) as ToolCallRecord["callSource"],
    commandId: typeof tool.commandId === "string"
      ? tool.commandId
      : typeof tool.command_id === "string"
        ? tool.command_id
        : undefined,
    commandActions: (tool.commandActions ?? tool.command_actions) as ToolCallRecord["commandActions"],
    terminalInteractions: normalizeTerminalInteractions(tool.terminalInteractions ?? tool.terminal_interactions),
    streamingAnnouncement: (tool.streamingAnnouncement ?? tool.streaming_announcement) as boolean | undefined,
    commandPresentation: (tool.commandPresentation ?? tool.command_presentation) as ToolCallRecord["commandPresentation"],
    executionStartedAt: numberValue(tool.executionStartedAt ?? tool.execution_started_at),
    iterationId: typeof tool.iterationId === "string"
      ? tool.iterationId
      : typeof tool.iteration_id === "string"
        ? tool.iteration_id
        : undefined,
    phase: typeof tool.phase === "string" ? tool.phase : undefined,
    startedAt: toTimestamp(tool.startedAt ?? tool.started_at ?? tool.startedAtMs),
    finishedAt: typeof tool.completed_at_ms === "number" ? tool.completed_at_ms
      : tool.finishedAt != null || tool.finished_at != null || tool.completedAtMs != null
      ? toTimestamp(tool.finishedAt ?? tool.finished_at ?? tool.completedAtMs)
      : undefined,
    outputPreview: typeof tool.outputPreview === "string"
      ? tool.outputPreview
      : typeof tool.output_preview === "string"
        ? tool.output_preview
        : undefined,
    stdoutPreview: typeof tool.stdoutPreview === "string"
      ? tool.stdoutPreview
      : typeof tool.stdout_preview === "string"
        ? tool.stdout_preview
        : undefined,
    stderrPreview: typeof tool.stderrPreview === "string"
      ? tool.stderrPreview
      : typeof tool.stderr_preview === "string"
        ? tool.stderr_preview
        : undefined,
    exitCode: typeof tool.exitCode === "number" ? tool.exitCode : typeof tool.exit_code === "number" ? tool.exit_code : undefined,
    recipientId: typeof tool.recipientId === "string" ? tool.recipientId : typeof tool.recipient_id === "string" ? tool.recipient_id : undefined,
    recipientIds: Array.isArray(tool.recipientIds) ? tool.recipientIds as string[] : Array.isArray(tool.recipient_ids) ? tool.recipient_ids as string[] : undefined,
    outputFiles: toOutputFiles(tool.outputFiles ?? tool.output_files),
    delegations: isToolDelegations(tool.delegations) ? tool.delegations : undefined,
    cleanupReceipt: tool.cleanupReceipt && typeof tool.cleanupReceipt === "object"
      ? tool.cleanupReceipt as Record<string, unknown>
      : tool.cleanup_receipt && typeof tool.cleanup_receipt === "object"
        ? tool.cleanup_receipt as Record<string, unknown>
        : undefined,
    supersededToolCallIds: toArray<unknown>(
      tool.supersededToolCallIds ?? tool.superseded_tool_call_ids,
    ).map((value) => String(value || "").trim()).filter(Boolean),
    removedFilePaths: toArray<unknown>(
      tool.removedFilePaths ?? tool.removed_file_paths,
    ).map((value) => String(value || "").trim()).filter(Boolean),
    temporaryRemoved: booleanValue(tool.temporaryRemoved ?? tool.temporary_removed),
    diff: normalizeToolDiff(tool.diff),
  };
};

export const normalizeContentBlocks = (value: unknown): ContentBlock[] | undefined => {
  const items = toArray<Record<string, unknown>>(value);
  if (!items.length) return undefined;
  const blocks: ContentBlock[] = [];
  const toolBlockIndexes = new Map<string, number>();
  for (const item of items) {
    const position = nonNegativeNumberValue(item.transcriptIndex);
    const pushBlock = (block: ContentBlock) => blocks.push(position === undefined ? block : { ...block, transcriptIndex: position });
    const type = String(item.type ?? "").trim();
    if (type === "user_input" && typeof item.userMessageId === "string") {
      pushBlock({ type: "user_input", userMessageId: item.userMessageId });
      continue;
    }
    if (type === "guardian_assessment" && isGuardianAssessment(item.review)) { pushBlock({ type, review: item.review }); continue; }
    if (type === "guardian_warning" && typeof item.message === "string" && typeof item.turnId === "string") { pushBlock({ type, message: item.message, turnId: item.turnId, interruption: booleanValue(item.interruption) }); continue; }
    if (type === "thread_item") {
      if (!item.item || typeof item.item !== "object" || Array.isArray(item.item)) continue;
      const threadItem = item.item as Record<string, unknown>;
      if (threadItem.type === "sleep") {
        const { id, durationMs, startedAtMs, completedAtMs } = threadItem;
        if (typeof id !== "string" || !id.trim() || id.length > 1_024 || !isSleepDuration(durationMs)) continue;
        if (startedAtMs != null && (typeof startedAtMs !== "number" || !Number.isSafeInteger(startedAtMs) || startedAtMs < 0)) continue;
        if (completedAtMs != null && (typeof completedAtMs !== "number" || !Number.isSafeInteger(completedAtMs) || completedAtMs < 0)) continue;
        pushBlock({ type: "sleep", id, durationMs, startedAtMs: startedAtMs ?? null, completedAtMs: completedAtMs ?? null });
        continue;
      }
      const reasoning = threadItem;
      const itemId = stringValue(reasoning.id);
      const wrapperReasoningType = providerReasoningType(item);
      const reasoningType = providerReasoningType(reasoning);
      if (
        reasoning.type !== "reasoning"
        || !itemId
        || isHiddenProviderReasoning(item)
        || isHiddenProviderReasoning(reasoning)
        || item.is_raw_provider_reasoning === true
        || item.isRawProviderReasoning === true
        || reasoning.is_raw_provider_reasoning === true
        || reasoning.isRawProviderReasoning === true
        || (wrapperReasoningType && wrapperReasoningType !== PROVIDER_REASONING_SUMMARY_TYPE)
        || (reasoningType && reasoningType !== PROVIDER_REASONING_SUMMARY_TYPE)
      ) continue;
      const summary = reasoning.summary;
      if (!Array.isArray(summary) || !summary.every((part): part is string => typeof part === "string")) continue;
      // public_projection.py retains summary strings in canonical part order.
      // Restore these public summaries without exposing the reasoning content.
      summary.forEach((content, contentIndex) => {
        if (!content) return;
        pushBlock({
          type: "thinking",
          content,
          source: "provider",
          visibility: "timeline",
          phase: "model",
          providerReasoningType: PROVIDER_REASONING_SUMMARY_TYPE,
          item_id: itemId,
          content_index: contentIndex,
        });
      });
      continue;
    }
    if (type === "thinking") {
      if (isHiddenProviderReasoning(item) || isTransientProviderReasoning(item)) continue;
      const reasoningType = providerReasoningType(item);
      const itemId = stringValue(item.item_id ?? item.itemId);
      const contentIndex = numberValue(item.content_index ?? item.contentIndex);
      const lifecycle = stringValue(item.lifecycle);
      pushBlock({
        type: "thinking",
        content: typeof item.content === "string" ? item.content : "",
        source: stringValue(item.source),
        visibility: stringValue(item.visibility),
        phase: stringValue(item.phase),
        providerReasoningType: reasoningType || undefined,
        ...(itemId ? { item_id: itemId } : {}),
        ...(contentIndex !== undefined && Number.isSafeInteger(contentIndex) && contentIndex >= 0
          ? { content_index: contentIndex }
          : {}),
        ...(lifecycle ? { lifecycle } : {}),
      });
      continue;
    }
    if (type === "text") {
      const legacyVisibility = stringValue(item.visibility);
      const legacyPhase = stringValue(item.phase);
      const legacyRole = stringValue(item.role);
      const legacySource = stringValue(item.source);
      if (
        legacyVisibility === "timeline"
        || legacyVisibility === "debug"
        || legacyPhase === "commentary"
        || legacyRole === "runtime"
        || ["model_preamble", "post_tool", "runtime"].includes(legacySource || "")
      ) {
        pushBlock({
          type: "process",
          id: stringValue(item.itemId ?? item.item_id) || `legacy-process-${blocks.length}`,
          itemKind: "process_text",
          content: typeof item.content === "string" ? item.content : "",
          source: legacySource || "runtime",
          role: legacyRole,
          status: "completed",
          visibility: legacyVisibility === "debug" ? "debug" : "timeline",
          timestamp: toTimestamp(item.timestamp),
        });
        continue;
      }
      const isStreaming = booleanValue(item.isStreaming ?? item.is_streaming) === true
        || legacyVisibility === "draft"
        || legacyVisibility === "unsealed";
      pushBlock({
        type: "text",
        itemId: stringValue(item.itemId ?? item.item_id) || "agent-message",
        content: typeof item.content === "string" ? item.content : "",
        source: legacySource || (isStreaming ? undefined : "model_final"),
        status: stringValue(item.status) || (isStreaming ? "in_progress" : "completed"),
        isStreaming,
        providerRaw: item.providerRaw && typeof item.providerRaw === "object"
          ? item.providerRaw as Extract<ContentBlock, { type: "text" }>["providerRaw"]
          : item.provider_raw && typeof item.provider_raw === "object"
            ? item.provider_raw as Extract<ContentBlock, { type: "text" }>["providerRaw"]
            : undefined,
        finishReason: stringValue(item.finishReason ?? item.finish_reason),
        delivery: item.delivery === "async" ? "async" : undefined,
        questions: Array.isArray(item.questions) ? item.questions as import("../stores/types").AsyncUserQuestion[] : undefined,
      });
      continue;
    }
    if (type === "plan") {
      const content = typeof item.content === "string"
        ? item.content
        : typeof item.text === "string"
          ? item.text
          : "";
      if (!content.trim()) continue;
      const itemId = stringValue(item.itemId ?? item.item_id ?? item.id) || `plan-${blocks.length}`;
      pushBlock({
        type: "process",
        id: itemId,
        itemKind: "plan",
        title: "计划",
        content,
        source: "plan",
        status: stringValue(item.status) || "completed",
        visibility: "timeline",
        timestamp: toTimestamp(item.timestamp),
      });
      continue;
    }
    if (type === "process") {
      const id = String(item.id ?? item.item_id ?? "").trim();
      const itemKind = String(item.itemKind ?? item.item_kind ?? item.kind ?? "").trim();
      if (
        !id
        || !itemKind
        || String(item.status ?? "").trim().toLowerCase() === "retracted"
      ) continue;
      pushBlock({
        type: "process",
        id,
        itemKind,
        content: typeof item.content === "string" ? item.content : "",
        title: stringValue(item.title),
        summary: stringValue(item.summary),
        source: stringValue(item.source),
        status: stringValue(item.status),
        role: stringValue(item.role),
        visibility: stringValue(item.visibility),
        loopId: stringValue(item.loopId ?? item.loop_id),
        iterationId: stringValue(item.iterationId ?? item.iteration_id),
        parentId: stringValue(item.parentId ?? item.parent_id),
        groupId: stringValue(item.groupId ?? item.group_id),
        stepId: stringValue(item.stepId ?? item.step_id),
        toolCallIds: stringArrayValue(item.toolCallIds ?? item.tool_call_ids),
        defaultCollapsed: booleanValue(item.defaultCollapsed ?? item.default_collapsed),
        skillName: stringValue(item.skillName ?? item.skill_name),
        triggerMode: stringValue(item.triggerMode ?? item.trigger_mode),
        sourceLevel: stringValue(item.sourceLevel ?? item.source_level),
        reason: stringValue(item.reason),
        tokenEstimate: numberValue(item.tokenEstimate ?? item.token_estimate),
        seq: numberValue(item.seq),
        order: numberValue(item.order),
        timestamp: toTimestamp(item.timestamp),
        startedAt: numberValue(item.startedAt ?? item.started_at),
        finishedAt: numberValue(item.finishedAt ?? item.finished_at),
      });
      continue;
    }
    if (type === "tool_call") {
      const record = toToolCallRecord(item.record ?? item);
      if (record) {
        const existingIndex = toolBlockIndexes.get(record.id);
        if (existingIndex == null) {
          toolBlockIndexes.set(record.id, blocks.length);
          pushBlock({ type: "tool_call", record });
        } else {
          const existing = blocks[existingIndex];
          if (existing?.type === "tool_call") {
            const terminal = new Set(["success", "failed", "blocked", "partial", "timeout", "cancelled"]);
            const keepExistingTerminal = terminal.has(existing.record.status) && !terminal.has(record.status);
            if (!keepExistingTerminal) {
              blocks[existingIndex] = {
                ...existing,
                record: {
                  ...existing.record,
                  ...record,
                  startedAt: Math.min(existing.record.startedAt, record.startedAt),
                },
              };
            }
          }
        }
      }
      continue;
    }
    if (type === "progress") {
      const id = String(item.id ?? "").trim();
      const message = String(item.message ?? "").trim();
      if (!id || !message) continue;
      if (!shouldProjectProgressBlock(item)) continue;
      const statusCode = item.statusCode ?? item.status_code;
      const rawProviderState = item.providerState ?? item.provider_state;
      const providerState = isAgentProgressProviderState(rawProviderState)
        ? rawProviderState
        : undefined;
      pushBlock({
        type: "progress",
        id,
        stage: isProgressStage(item.stage) ? item.stage : "status",
        phase: isAgentProgressPhase(item.phase) ? item.phase : undefined,
        status: isProgressStatus(item.status) ? item.status : "info",
        message,
        label: typeof item.label === "string" ? item.label : undefined,
        summary: typeof item.summary === "string" ? item.summary : undefined,
        visibility: isProgressVisibility(item.visibility) ? item.visibility : undefined,
        detail: typeof item.detail === "string" ? item.detail : undefined,
        toolCallId: typeof item.toolCallId === "string"
          ? item.toolCallId
          : typeof item.tool_call_id === "string"
            ? item.tool_call_id
            : undefined,
        toolName: typeof item.toolName === "string"
          ? item.toolName
          : typeof item.tool_name === "string"
            ? item.tool_name
            : undefined,
        groupId: typeof item.groupId === "string"
          ? item.groupId
          : typeof item.group_id === "string"
            ? item.group_id
            : undefined,
        stepId: typeof item.stepId === "string"
          ? item.stepId
          : typeof item.step_id === "string"
            ? item.step_id
            : undefined,
        count: nonNegativeNumberValue(item.count),
        iterationId: stringValue(item.iterationId ?? item.iteration_id),
        ephemeral: booleanValue(item.ephemeral),
        retryAttempt: nonNegativeNumberValue(item.retryAttempt ?? item.retry_attempt),
        maxRetries: nonNegativeNumberValue(item.maxRetries ?? item.max_retries),
        retryAfterMs: nonNegativeNumberValue(item.retryAfterMs ?? item.retry_after_ms),
        statusCode: typeof statusCode === "number" && Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599 ? statusCode : undefined,
        providerErrorCode: stringValue(item.providerErrorCode ?? item.provider_error_code),
        errorMessage: stringValue(item.errorMessage ?? item.error_message),
        operationId: stringValue(item.operationId ?? item.operation_id),
        subagentId: stringValue(item.subagentId ?? item.subagent_id),
        subagentName: stringValue(item.subagentName ?? item.subagent_name),
        subagentIdentity: stringValue(item.subagentIdentity ?? item.subagent_identity),
        subagentStatus: stringValue(item.subagentStatus ?? item.subagent_status) as Extract<ContentBlock, { type: "progress" }>["subagentStatus"],
        providerState,
        timestamp: toTimestamp(item.timestamp),
      });
    }
  }
  return blocks.length ? blocks : undefined;
};

const legacyBlocksFor = (
  message: BackendTranscriptMessage,
  role: ChatMessage["role"],
  toolCalls: ToolCallRecord[],
): ContentBlock[] | undefined => {
  const blocks: ContentBlock[] = [];
  if (typeof message.thinking === "string" && message.thinking) {
    blocks.push({ type: "thinking", content: message.thinking });
  }
  for (const record of toolCalls) {
    blocks.push({ type: "tool_call", record });
  }
  if (typeof message.content === "string" && message.content) {
    blocks.push(role === "assistant"
      ? {
          type: "text",
          itemId: "agent-message",
          content: message.content,
          source: "model_final",
          status: "completed",
          isStreaming: false,
        }
      : { type: "text", content: message.content });
  }
  return blocks.length ? blocks : undefined;
};

export const normalizeTranscriptAttachmentRefs = (value: unknown): MessageAttachmentRef[] => {
  const items = toArray<Record<string, unknown>>(value);
  return items.flatMap((item) => {
    const name = String(item.file_name ?? item.name ?? "").trim();
    const artifactId = String(item.artifact_id ?? item.artifactId ?? "").trim();
    if (!name || !artifactId) return [];
    const kind = String(item.kind ?? "document");
    return [{
      id: String(item.id ?? artifactId),
      name,
      kind: kind === "image" ? "image" : kind === "document" ? "document" : "file",
      mediaType: String(item.media_type ?? item.mediaType ?? "application/octet-stream"),
      sizeBytes: Number(item.size_bytes ?? item.sizeBytes ?? 0),
      artifactId,
      docId: String(item.doc_id ?? item.docId ?? ""),
      dataUrl: typeof item.dataUrl === "string" ? item.dataUrl : undefined,
      inputSource: item.input_source === "pasted_text" || item.inputSource === "pasted_text"
        ? "pasted_text"
        : "upload",
      sourceCharCount: Number(item.source_char_count ?? item.sourceCharCount ?? 0) || undefined,
      sourceImage: normalizeSourceImageMetadata(item.sourceImage),
    }];
  });
};

export const normalizeMessageContextRefs = (value: unknown): MessageContextRef[] => {
  return toArray<Record<string, unknown>>(value).reduce<MessageContextRef[]>((refs, item) => {
    const kind = String(item.kind ?? "").trim();
    const name = String(item.name ?? "").trim();
    const path = String(item.path ?? "").trim();
    if (kind === "diff_comment" && name && path && item.comment && typeof item.comment === "object") {
      refs.push({ kind, name, path, comment: item.comment as import("../lib/diff-comments").DiffComment });
      return refs;
    }
    if (kind === "workbench" && name && path && (item.source === "problems" || item.source === "git" || item.source === "terminal" || item.source === "codebase")) {
      refs.push({
        kind,
        source: item.source,
        name,
        path,
        ...(typeof item.snapshot === "string" ? { snapshot: item.snapshot } : {}),
      });
      return refs;
    }
    if ((kind === "file" || kind === "folder" || kind === "url") && name && path) {
      const range = item.range as { startLineNumber?: number; startColumn?: number; endLineNumber?: number; endColumn?: number } | undefined;
      const coordinates = range ? [range.startLineNumber, range.startColumn, range.endLineNumber, range.endColumn] : [];
      refs.push({ kind, name, path,
        ...(coordinates.length === 4 && coordinates.every((value) => Number.isInteger(value) && Number(value) > 0)
          ? { range: { startLineNumber: range!.startLineNumber!, startColumn: range!.startColumn!, endLineNumber: range!.endLineNumber!, endColumn: range!.endColumn! } } : {}),
        ...(typeof item.text === "string" ? { text: item.text } : {}),
        ...(typeof item.workspaceRoot === "string" ? { workspaceRoot: item.workspaceRoot } : {}),
      });
      return refs;
    }
    if (kind === "browser_annotation" && name && path
      && typeof item.url === "string" && typeof item.note === "string") {
      refs.push({
        kind, name, path, url: item.url, note: item.note,
        browserSelections: restoreBrowserSelections(item.browserSelections),
        browserScreenshotId: stringValue(item.browserScreenshotId),
        selector: stringValue(item.selector),
        targetId: stringValue(item.targetId ?? item.target_id),
        xPercent: numberValue(item.xPercent ?? item.x_percent),
        yPercent: numberValue(item.yPercent ?? item.y_percent),
        widthPercent: numberValue(item.widthPercent ?? item.width_percent),
        heightPercent: numberValue(item.heightPercent ?? item.height_percent),
        viewportWidth: numberValue(item.viewportWidth ?? item.viewport_width),
        viewportHeight: numberValue(item.viewportHeight ?? item.viewport_height),
      });
      return refs;
    }
    if (kind === "skill" && name) {
      refs.push({ kind, name, path: path || undefined, description: stringValue(item.description),
        sourceLevel: stringValue(item.sourceLevel ?? item.source_level), displayName: stringValue(item.displayName), icon: stringValue(item.icon),
        iconVariant: item.iconVariant as "small" | "large" | undefined });
      return refs;
    }
    if (kind === "plugin") {
      const configName = String(item.configName ?? item.config_name ?? name).trim();
      if (configName && path.startsWith("plugin://")) {
        refs.push({ kind, name: name || configName, configName, path, description: stringValue(item.description),
          pluginPath: stringValue(item.pluginPath), iconUrl: stringValue(item.iconUrl),
          iconVariant: item.iconVariant as "composer" | "logo" | "logo-dark" | undefined,
          iconVariants: item.iconVariants as ("composer" | "logo" | "logo-dark")[] | undefined });
      }
    }
    return refs;
  }, []);
};

export const normalizeQuotedMessage = (value: unknown): ComposerQuote | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const quote = value as Record<string, unknown>;
  if (typeof quote.id !== "string" || typeof quote.content !== "string"
    || (quote.role !== "user" && quote.role !== "assistant" && quote.role !== "system")) return null;
  return { id: quote.id, role: quote.role, content: quote.content };
};

const toReplyAttachments = (value: unknown): ChatMessage["replyAttachments"] => {
  const items = toArray<Record<string, unknown>>(value);
  const seenPaths = new Set<string>();
  const attachments = items.flatMap((item) => {
    const path = String(item.path ?? "").trim();
    const pathKey = workspacePathComparisonKey(path);
    if (!path || seenPaths.has(pathKey)) return [];
    seenPaths.add(pathKey);
    const size = Number(item.size ?? 0);
    return [{
      ...(item.purpose === "output" || item.purpose === "tool_result" ? { purpose: item.purpose as "output" | "tool_result" } : {}),
      path,
      size: Number.isFinite(size) && size > 0 ? size : 0,
      isImage: item.isImage === true || item.is_image === true,
    }];
  });
  return attachments.length ? attachments : undefined;
};

const dedupeHydratedMessages = (messages: ChatMessage[]): ChatMessage[] => {
  const result: ChatMessage[] = [];
  for (const message of messages) {
    const previous = result.at(-1);
    const isDuplicateUserEcho = previous
      && previous.role === "user"
      && message.role === "user"
      && previous.id === message.id;
    if (isDuplicateUserEcho) continue;
    result.push(message);
  }
  return result;
};

export const normalizeLiveTranscriptMessages = (
  messages: ChatMessage[],
  live: boolean,
): ChatMessage[] => {
  if (!live) return messages;
  let lastAssistantIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "assistant" && !messages[index].realtimeItem) {
      lastAssistantIndex = index;
      break;
    }
  }
  if (lastAssistantIndex < 0) return messages;
  const assistant = messages[lastAssistantIndex];
  if (
    assistant.isStreaming === true
    || assistant.terminalStatus != null
    || assistant.completedAt != null
    || assistant.durationMs != null
  ) return messages;
  return messages.map((message, index) => index === lastAssistantIndex
    ? { ...message, isStreaming: true }
    : message);
};

export const hydrateMessages = (
  messages: BackendTranscriptMessage[] | undefined,
  options: HydrateMessagesOptions = {},
): ChatMessage[] => {
  const hydrated = (messages ?? []).map((message, index) => {
    const role = toRole(message.role);
    const backendContent = transcriptContent(message);
    const hasDisplayContent = role === "user" && typeof message.display_content === "string";
    const content = hasDisplayContent ? message.display_content as string : backendContent;
    const parsedBlocks = normalizeContentBlocks(message.blocks);
    const realtimeBlock = toArray<unknown>(message.blocks).find((block) => !!block && typeof block === "object"
      && (block as Record<string, unknown>).type === "realtime") as { item?: unknown } | undefined;
    const realtimeItem = isRealtimeItem(realtimeBlock?.item) ? realtimeBlock.item : undefined;
    const rawPage = message.tool_page as Record<string, unknown> | undefined;
    const toolPage = rawPage && [rawPage.before, rawPage.remaining, rawPage.total].every((value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
      ? { before: rawPage.before as number, remaining: rawPage.remaining as number, total: rawPage.total as number, revision: stringValue(rawPage.revision) }
      : undefined;
    const fallbackToolCalls = toArray<unknown>(message.tool_calls ?? message.toolCalls).flatMap((item) => {
      const record = toToolCallRecord(item);
      return record ? [record] : [];
    });
    // Structured transcripts are authoritative: hydration never infers a
    // final answer from message.content or block position.
    // Only the pre-block legacy schema is upgraded at this compatibility edge.
    const blocks = Array.isArray(message.blocks)
      ? parsedBlocks ?? []
      : legacyBlocksFor({ ...message, content }, role, fallbackToolCalls);
    const timestamp = toTimestamp(message.timestamp, index);
    const id = typeof message.id === "string" && message.id ? message.id : `m-${index}-${timestamp}`;
    const messageTurnId = stringValue(message.turnId ?? message.turn_id);
    const localComposerFormat = role === "user" ? normalizeUserMessageFormat(message.user_message_format) : undefined;
    const turnDiff = role === "assistant" ? messageTurnDiff(message.metadata, id, messageTurnId) : undefined;
    const rawMemoryCitation = (message as Record<string, unknown>).memory_citation
      ?? (message as Record<string, unknown>).memoryCitation;
    const memoryCitation = rawMemoryCitation && typeof rawMemoryCitation === "object" && !Array.isArray(rawMemoryCitation)
      ? rawMemoryCitation as Record<string, unknown>
      : undefined;
    const structuredTurnError = normalizeStructuredTurnError(message.turn_error ?? message.turnError);
    if (structuredTurnError) {
      recordTurnError(id, structuredTurnError);
    }
    const rawMetadata = message.metadata && typeof message.metadata === "object" && !Array.isArray(message.metadata)
      ? message.metadata as Record<string, unknown>
      : undefined;
    const explicitFailureMessage = typeof (message.failureMessage ?? message.failure_message) === "string"
      ? String(message.failureMessage ?? message.failure_message)
      : typeof rawMetadata?.failure_message === "string"
        ? rawMetadata.failure_message
        : structuredTurnError?.message;
    const resolvedSystemNoticeTitle = role === "system"
      ? (
        stringValue(message.systemNoticeTitle ?? message.system_notice_title ?? message.title)
        ?? stringValue(rawMetadata?.title ?? rawMetadata?.system_notice_title)
        ?? transcriptNoticeTitle(message)
      )
      : undefined;
    const resolvedSystemNoticeProcessing = role === "system"
      ? booleanValue(message.systemNoticeProcessing ?? message.system_notice_processing ?? rawMetadata?.processing)
      : undefined;
    return {
      toolPage,
      id,
      turnId: messageTurnId ?? turnDiff?.turnId,
      turnDiff,
      role,
      content,
      ...(localComposerFormat ? { localComposerFormat } : {}),
      ...(realtimeItem ? { realtimeItem, realtimeCompleted: true } : {}),
      asyncRequestId: message.async_request_id,
      ...(hasDisplayContent ? { backendContent } : {}),
      ...(role === "user" && typeof message.submitted_content === "string" ? { submittedContent: message.submitted_content } : {}),
      ...(message.code_review ? { codeReview: message.code_review } : {}),
      ...(memoryCitation ? ({ memory_citation: memoryCitation } as Record<string, unknown>) : {}),
      ...(structuredTurnError ? { turnError: structuredTurnError } : {}),
      ...(role === "user" ? { quotedMessage: normalizeQuotedMessage(message.quoted_message) } : {}),
      messageSource: role === "user" ? normalizeMessageSource(message.metadata) : undefined,
      blocks,
      artifacts: toArray<ArtifactPreview>(message.artifacts),
      attachmentRefs: normalizeTranscriptAttachmentRefs(message.attachmentRefs ?? message.attachments),
      contextRefs: normalizeMessageContextRefs(message.contextRefs ?? message.context_refs),
      replyAttachments: toReplyAttachments(message.replyAttachments ?? message.reply_attachments),
      citations: toArray<Citation>(message.citations),
      usage: toUsage(message.usage),
      timestamp,
      completedAt: message.completedAt != null || message.completed_at != null
        ? toTimestamp(message.completedAt ?? message.completed_at, timestamp)
        : undefined,
      durationMs: message.durationMs != null || message.duration_ms != null
        ? toTimestamp(message.durationMs ?? message.duration_ms)
        : undefined,
      isStreaming: typeof (message.isStreaming ?? message.is_streaming) === "boolean"
        ? Boolean(message.isStreaming ?? message.is_streaming)
        : undefined,
      isThinkingStreaming: typeof (message.isThinkingStreaming ?? message.is_thinking_streaming) === "boolean"
        ? Boolean(message.isThinkingStreaming ?? message.is_thinking_streaming)
        : undefined,
      terminalStatus: normalizeTerminalStatus(message.terminalStatus ?? message.terminal_status),
      terminationReason: typeof (message.terminationReason ?? message.termination_reason) === "string"
        ? String(message.terminationReason ?? message.termination_reason)
        : undefined,
      failureMessage: explicitFailureMessage,
      failureRecoverable: typeof (message.failureRecoverable ?? message.failure_recoverable) === "boolean"
        ? Boolean(message.failureRecoverable ?? message.failure_recoverable)
        : undefined,
      steeredIntoMessageId: message.steered === true && typeof message.steer_target_message_id === "string"
        ? message.steer_target_message_id
        : undefined,
      ...(resolvedSystemNoticeTitle ? { systemNoticeTitle: resolvedSystemNoticeTitle } : {}),
      ...(resolvedSystemNoticeProcessing !== undefined ? { systemNoticeProcessing: resolvedSystemNoticeProcessing } : {}),
    };
  });

  const projected: ChatMessage[] = [];
  const pendingToolResults = new Map<string, {
    content: string;
    status: ToolCallRecord["status"];
    failed: boolean;
    timestamp: number;
    projectedIndex: number;
  }>();
  const mergedToolResultIndexes = new Set<number>();
  for (let index = 0; index < hydrated.length; index += 1) {
    const source = (messages ?? [])[index] as (BackendTranscriptMessage & Record<string, unknown>) | undefined;
    const message = hydrated[index];
    if (!source || !message) continue;
    const sourceRole = String(source.role ?? "");
    if (sourceRole === "tool" || sourceRole === "tool_result" || sourceRole === "toolResult") {
      const callId = String(source.tool_call_id ?? source.toolCallId ?? "").trim();
      const incomingStatus = normalizeHydratedToolStatus(source.status);
      let merged = false;
      for (let messageIndex = projected.length - 1; messageIndex >= 0 && !merged; messageIndex -= 1) {
        const candidate = projected[messageIndex];
        for (const block of candidate?.blocks ?? []) {
          if (block.type !== "tool_call" || block.record.id !== callId) continue;
          block.record.status = isTerminalToolCallStatus(incomingStatus) ? incomingStatus
            : isTerminalToolCallStatus(block.record.status) ? block.record.status
              : source.is_error === true || source.isError === true ? "failed" : "success";
          block.record.outputPreview = message.content;
          block.record.finishedAt = message.timestamp;
          merged = true;
          break;
        }
      }
      if (merged) continue;
      if (callId) {
        const projectedIndex = projected.length;
        const output = message.content;
        const toolName = String(source.name ?? source.toolName ?? "tool").trim() || "tool";
        message.content = message.content ? `${toolName}: ${message.content}` : `${toolName} completed`;
        message.role = "system";
        projected.push(message);
        pendingToolResults.set(callId, {
          content: output,
          status: incomingStatus,
          failed: source.is_error === true || source.isError === true,
          timestamp: message.timestamp,
          projectedIndex,
        });
        continue;
      }
      const toolName = String(source.name ?? source.toolName ?? "tool").trim() || "tool";
      message.content = message.content ? `${toolName}: ${message.content}` : `${toolName} completed`;
      message.role = "system";
    }
    if (sourceRole === "custom" && source.display === false) continue;
    for (const block of message.blocks ?? []) {
      if (block.type !== "tool_call") continue;
      const pending = pendingToolResults.get(block.record.id);
      if (!pending) continue;
      block.record.status = isTerminalToolCallStatus(pending.status) ? pending.status
        : isTerminalToolCallStatus(block.record.status) ? block.record.status
          : pending.failed ? "failed" : "success";
      block.record.outputPreview = pending.content;
      block.record.finishedAt = pending.timestamp;
      mergedToolResultIndexes.add(pending.projectedIndex);
      pendingToolResults.delete(block.record.id);
    }
    // An assistant record that ended without producing anything is still a
    // turn whose durable status belongs in history, even when no answer text
    // was produced. Dropping it changes partial/failed/interrupted into a
    // completed user-only turn after reload.
    if (
      !message.content
      && !(message.blocks?.length)
      && !message.artifacts.length
      && !message.attachmentRefs?.length
      && !message.replyAttachments?.length
      && !message.contextRefs?.length
      && !message.turnDiff?.diff
      && !(message.turnDiff?.deferred && message.turnDiff.files?.length)
      && !message.quotedMessage
      && !(message.role === "assistant" && message.terminalStatus)
    ) continue;
    projected.push(message);
  }
  const projectedMessages = dedupeHydratedMessages(
    projected.filter((_message, index) => !mergedToolResultIndexes.has(index)),
  );
  return normalizeLiveTranscriptMessages(projectedMessages, Boolean(options.live));
};
