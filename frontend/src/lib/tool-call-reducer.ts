import type { ToolCallEvent, ToolErrorInfo, ToolResultEvent } from "../protocol/events";
import { countUnifiedDiffLines } from "./unified-diff";
export { countUnifiedDiffLines } from "./unified-diff";

export type ToolCallStatus = "pending" | "running" | "success" | "failed" | "blocked" | "partial" | "timeout" | "cancelled";

export interface ToolDelegation {
  agent_id: string;
  name: string;
  agent_path?: string;
  status: string;
  started_at: number;
  accepted_at?: number;
}

export const isTerminalToolCallStatus = (status: ToolCallStatus): boolean =>
  status !== "pending" && status !== "running";

export const isToolCallAwaitingApproval = (record: ToolCallRecord): boolean =>
  !isTerminalToolCallStatus(record.status)
  && (record.transition === "waiting_approval" || record.waitingOn === "approval");

/** A streamed/queued call or an approval wait has not entered execution. */
export const isToolCallExecuting = (record: ToolCallRecord): boolean =>
  record.status === "running" && !record.waitingOn
  && !["queued", "prepared", "waiting_approval"].includes(record.transition || "");

export interface ToolTerminalInteraction {
  stdin: string;
  processId?: string;
  timestamp?: number;
}

export const normalizeTerminalInteractions = (value: unknown): ToolTerminalInteraction[] | undefined => {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const result: ToolTerminalInteraction[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const stdin = typeof raw.stdin === "string" ? raw.stdin : "";
    if (!stdin) continue;
    const processId = typeof raw.processId === "string" && raw.processId.trim()
      ? raw.processId.trim()
      : typeof raw.process_id === "string" && raw.process_id.trim()
        ? raw.process_id.trim()
        : undefined;
    const timestamp = typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp)
      ? raw.timestamp
      : undefined;
    result.push({
      stdin,
      ...(processId ? { processId } : {}),
      ...(timestamp !== undefined ? { timestamp } : {}),
    });
  }
  return result.length > 0 ? result : undefined;
};

export const mergeTerminalInteractions = (
  existing?: readonly ToolTerminalInteraction[],
  incoming?: readonly ToolTerminalInteraction[],
): ToolTerminalInteraction[] | undefined => {
  const merged: ToolTerminalInteraction[] = [];
  const seen = new Set<string>();
  for (const list of [existing, incoming]) {
    if (!list?.length) continue;
    for (const item of list) {
      if (!item.stdin) continue;
      const key = `${item.processId ?? ""}\u0000${item.stdin}\u0000${item.timestamp ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
  }
  return merged.length > 0 ? merged : undefined;
};

const extractCommandIdFromArgs = (args?: Record<string, unknown>): string | undefined => {
  if (!args || typeof args !== "object") return undefined;
  const candidate = args.command_id ?? args.process_id ?? args.session_id;
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : undefined;
};

export interface ToolCallRecord {
  webSearch?: import("../protocol/native-web-search").NativeWebSearchDetails;
  mcpSource?: import("../protocol/mcp-tool-source").McpToolSource;
  mcpResult?: import("../protocol/mcp-tool-result").McpToolResult;
  mcpAppResourceUri?: string;
  mcpAppUi?: ToolCallEvent["mcp_app_ui"];
  mcpApp?: import("../protocol/mcp-app-types").McpAppReceipt;
  delegations?: ToolDelegation[];
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: ToolCallStatus;
  callSource?: ToolCallEvent["call_source"];
  commandId?: string;
  commandActions?: ToolCallEvent["command_actions"];
  terminalInteractions?: ToolTerminalInteraction[];
  /** A provider block is still writing arguments; it is not a planned tool item. */
  streamingAnnouncement?: boolean;
  commandPresentation?: ToolCallEvent["command_presentation"];
  executionStartedAt?: number;
  /** Backend-owned lifecycle phase; status remains the stable UI terminal/running state. */
  transition?: string;
  waitingOn?: string;
  blockingReason?: string;
  summary?: string;
  artifactId?: string;
  artifactKind?: "file" | "diff" | "image" | "json" | "code" | "text" | string;
  artifactMediaType?: string;
  artifactBytes?: number;
  sourceUrl?: string;
  extractionStatus?: string;
  contentPreview?: string;
  evidenceType?: string;
  displaySummary?: string;
  resultKind?: string;
  activityKind?: string;
  visibility?: "timeline" | "compact" | "debug" | string;
  limitation?: string;
  provider?: string;
  providerErrorType?: string;
  errorInfo?: ToolErrorInfo;
  errorKind?: string;
  userSummary?: string;
  developerDetail?: string;
  recoverable?: boolean;
  projection?: string;
  durationMs?: number;
  displayHint?: string;
  inputSummary?: string;
  groupId?: string;
  stepId?: string;
  taskId?: string;
  turnId?: string;
  seq?: number;
  /** Number of explicit scope migrations accepted for this lifecycle. */
  scopeMigrationCount?: number;
  iterationId?: string;
  phase?: string;
  startedAt: number;
  finishedAt?: number;
  outputPreview?: string;
  stdoutPreview?: string;
  stderrPreview?: string;
  exitCode?: number;
  recipientId?: string;
  recipientIds?: string[];
  diff?: {
    plus: number;
    minus: number;
    patch?: string;
    files?: Array<{
      path: string;
      oldPath?: string;
      plus: number;
      minus: number;
      patch?: string;
      status?: string;
    }>;
  };
  outputFiles?: Array<{
    purpose?: "output";
    path: string;
    name?: string;
    size: number;
    mimeType?: string;
    isImage?: boolean;
  }>;
  cleanupReceipt?: Record<string, unknown>;
  supersededToolCallIds?: string[];
  removedFilePaths?: string[];
  /** True when a file created by this call was later removed in the same turn. */
  temporaryRemoved?: boolean;
}

export const isToolDelegations = (value: unknown): value is ToolDelegation[] => Array.isArray(value)
  && value.length <= 256 && value.every(item => item && typeof item === "object"
    && typeof item.agent_id === "string" && item.agent_id.length > 0 && item.agent_id.length <= 1_024
    && typeof item.name === "string" && item.name.length > 0 && item.name.length <= 1_024
    && (item.agent_path === undefined || typeof item.agent_path === "string" && item.agent_path.length <= 1_024)
    && typeof item.status === "string" && item.status.length > 0 && item.status.length <= 128
    && Number.isSafeInteger(item.started_at) && item.started_at >= 0
    && (item.accepted_at === undefined || Number.isSafeInteger(item.accepted_at) && item.accepted_at >= 0));

export const mergeToolDelegations = (existing: ToolDelegation[] = [], incoming: ToolDelegation[] = []): ToolDelegation[] => {
  const facts = new Map(existing.map(fact => [fact.agent_id, fact]));
  for (const fact of incoming) {
    const previous = facts.get(fact.agent_id);
    if (!previous) { facts.set(fact.agent_id, fact); continue; }
    const isOlderStart = previous.started_at > 0 && fact.started_at < previous.started_at;
    const terminal = ["completed", "partial", "failed", "cancelled", "interrupted"];
    const status = (isOlderStart && ["pending", "running"].includes(fact.status))
      || (terminal.includes(previous.status) && ["pending", "running"].includes(fact.status) && fact.started_at <= previous.started_at)
      ? previous.status : fact.status;
    facts.set(fact.agent_id, { ...previous, ...fact, status,
      started_at: Math.max(previous.started_at, fact.started_at), accepted_at: previous.accepted_at || fact.accepted_at });
  }
  return [...facts.values()];
};

const TOOL_STATUS_RANK: Record<ToolCallStatus, number> = {
  pending: 0,
  running: 1,
  partial: 2,
  failed: 3,
  blocked: 3,
  timeout: 3,
  cancelled: 3,
  success: 4,
};

/**
 * Merge a result without allowing an old terminal frame to reopen or replace
 * a newer terminal state.  A later, explicitly sequenced success may promote
 * a provisional/failed result; an unsequenced late frame is diagnostic-only.
 */
export const mergeToolCallResultRecord = (
  existing: ToolCallRecord,
  incoming: ToolCallRecord,
): ToolCallRecord => {
  const existingSeq = typeof existing.seq === "number" && Number.isFinite(existing.seq)
    ? existing.seq
    : undefined;
  const incomingSeq = typeof incoming.seq === "number" && Number.isFinite(incoming.seq)
    ? incoming.seq
    : undefined;
  const stale = existingSeq !== undefined && incomingSeq !== undefined && incomingSeq <= existingSeq;
  const existingTerminal = isTerminalToolCallStatus(existing.status);
  const incomingTerminal = isTerminalToolCallStatus(incoming.status);
  if (stale || (existingTerminal && !incomingTerminal)) return existing;
  if (existingTerminal && incomingTerminal && incomingSeq === undefined) {
    // The transport does not provide an ordering fence for this frame. Keep
    // the first terminal status and only fill fields that were previously
    // absent, so a delayed failed event cannot overwrite a confirmed success.
    return {
      ...existing,
      summary: existing.summary ?? incoming.summary,
      webSearch: existing.webSearch ?? incoming.webSearch,
      mcpSource: existing.mcpSource ?? incoming.mcpSource,
      mcpResult: existing.mcpResult ?? incoming.mcpResult,
      mcpApp: existing.mcpApp ?? incoming.mcpApp,
      mcpAppResourceUri: existing.mcpAppResourceUri ?? incoming.mcpAppResourceUri,
      mcpAppUi: existing.mcpAppUi ?? incoming.mcpAppUi,
      artifactId: existing.artifactId ?? incoming.artifactId,
      artifactKind: existing.artifactKind ?? incoming.artifactKind,
      artifactMediaType: existing.artifactMediaType ?? incoming.artifactMediaType,
      artifactBytes: existing.artifactBytes ?? incoming.artifactBytes,
      outputPreview: existing.outputPreview ?? incoming.outputPreview,
      stdoutPreview: existing.stdoutPreview ?? incoming.stdoutPreview,
      stderrPreview: existing.stderrPreview ?? incoming.stderrPreview,
      exitCode: existing.exitCode ?? incoming.exitCode,
      recipientId: existing.recipientId ?? incoming.recipientId,
      recipientIds: existing.recipientIds ?? incoming.recipientIds,
      diff: existing.diff ?? incoming.diff,
      cleanupReceipt: existing.cleanupReceipt ?? incoming.cleanupReceipt,
      commandId: existing.commandId ?? incoming.commandId,
      commandActions: existing.commandActions ?? incoming.commandActions,
      terminalInteractions: mergeTerminalInteractions(existing.terminalInteractions, incoming.terminalInteractions),
      outputFiles: existing.outputFiles ?? incoming.outputFiles,
      delegations: mergeToolDelegations(existing.delegations, incoming.delegations),
      finishedAt: existing.finishedAt ?? incoming.finishedAt,
    };
  }
  if (existingTerminal && incomingTerminal
    && TOOL_STATUS_RANK[incoming.status] < TOOL_STATUS_RANK[existing.status]) {
    return existing;
  }
  return {
    ...incoming,
    commandId: incoming.commandId ?? existing.commandId,
    terminalInteractions: mergeTerminalInteractions(existing.terminalInteractions, incoming.terminalInteractions),
    delegations: mergeToolDelegations(existing.delegations, incoming.delegations),
    seq: incomingSeq ?? existingSeq,
  };
};

const normalizedProjectionValue = (value: string | undefined): string => String(value || "").trim().toLowerCase();

/** Codex code-mode-protocol PUBLIC_TOOL_NAME/WAIT_TOOL_NAME and the older
 * MiniCode spellings. A server can publish an unrelated tool of either name. */
export function codeModeToolKind(
  tool: string | Pick<ToolCallRecord, "name" | "mcpSource" | "activityKind"> | undefined,
): "exec" | "wait" | undefined {
  if (typeof tool === "object" && (tool.mcpSource || tool.activityKind === "mcpToolCall")) return;
  const name = typeof tool === "string" ? tool : tool?.name;
  if (name === "exec" || name === "tool_exec") return "exec";
  if (name === "wait" || name === "tool_wait") return "wait";
}

export const isCommandToolRecord = (record: ToolCallRecord): boolean => {
  const name = normalizedProjectionValue(record.name);
  return normalizedProjectionValue(record.activityKind) === "commandexecution"
    || normalizedProjectionValue(record.resultKind) === "command"
    // Legacy tool_call events predate result/activity projection metadata, but
    // command_output_chunk can still arrive without an id. The executable tool
    // name is the only safe compatibility discriminator in that shape.
    || name === "run_command"
    || name === "exec_command"
    || name === "shell_command"
    || name === "bash"
    || name === "write_stdin"
    || (name === "monitor" && (
      String(record.args?.action || "").trim().toLowerCase() === "write_stdin"
      || Boolean(record.terminalInteractions?.length)
    ));
};

export const toolCleanupNotice = (receipt: ToolCallRecord["cleanupReceipt"]): string => {
  if (!receipt || !receipt.pending) return "";
  const resource = (receipt.resource_cleanup as Record<string, unknown> | undefined) ?? receipt;
  const processId = resource?.resource_kind === "process" ? String(resource.resource_id || "") : "";
  return `资源清理尚未确认${processId ? `（PID ${processId}）` : ""}。请检查后再重试。`;
};

export const isFileChangeToolRecord = (record: ToolCallRecord): boolean =>
  !record.temporaryRemoved && (
  normalizedProjectionValue(record.activityKind) === "filechange"
  || normalizedProjectionValue(record.resultKind) === "edit");

export const isWorkspaceSearchToolRecord = (record: ToolCallRecord): boolean =>
  normalizedProjectionValue(record.activityKind) === "workspacesearch"
  && normalizedProjectionValue(record.name) !== "list_files";

export const isWorkspaceListToolRecord = (record: ToolCallRecord): boolean =>
  normalizedProjectionValue(record.activityKind) === "workspacelist"
  || normalizedProjectionValue(record.name) === "list_files";

export const isFileReadToolRecord = (record: ToolCallRecord): boolean =>
  normalizedProjectionValue(record.activityKind) === "fileread"
  || normalizedProjectionValue(record.resultKind) === "file";

export const isWebFetchToolRecord = (record: ToolCallRecord): boolean =>
  normalizedProjectionValue(record.resultKind) === "web";

export const isWebSearchToolRecord = (record: ToolCallRecord): boolean =>
  normalizedProjectionValue(record.resultKind) === "search"
  && normalizedProjectionValue(record.activityKind) === "websearch";

export const isBrowserToolRecord = (record: ToolCallRecord): boolean => {
  const resultKind = normalizedProjectionValue(record.resultKind);
  return resultKind === "browser" || resultKind === "preview";
};

export const isImageViewToolRecord = (
  record: Pick<ToolCallRecord, "name" | "activityKind" | "resultKind">,
): boolean => {
  const name = normalizedProjectionValue(record.name);
  const activityKind = normalizedProjectionValue(record.activityKind);
  const resultKind = normalizedProjectionValue(record.resultKind);
  return name === "view_image"
    || activityKind === "imageview"
    || resultKind === "imageview"
    || resultKind === "image_view";
};

const toFiniteNumber = (value: unknown): number => {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

export interface DiffBadge {
  plus: number;
  minus: number;
}

export const getToolDiffStats = (diff: NonNullable<ToolCallRecord["diff"]>): DiffBadge => {
  if (diff.plus || diff.minus || !diff.patch) {
    return { plus: diff.plus, minus: diff.minus };
  }
  const patchStats = countUnifiedDiffLines(diff.patch);
  return patchStats.plus || patchStats.minus
    ? patchStats
    : { plus: diff.plus, minus: diff.minus };
};

export const normalizeToolDiff = (value: unknown): ToolCallRecord["diff"] | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;

  const directPlus = toFiniteNumber(raw.plus ?? raw.additions);
  const directMinus = toFiniteNumber(raw.minus ?? raw.deletions);
  const directPatch = typeof raw.patch === "string" ? raw.patch : undefined;
  const stats = raw.stats && typeof raw.stats === "object" ? raw.stats as Record<string, unknown> : {};
  let plus = directPlus || toFiniteNumber(stats.additions);
  let minus = directMinus || toFiniteNumber(stats.deletions);
  const files = Array.isArray(raw.files) ? raw.files.filter((item): item is Record<string, unknown> =>
    Boolean(item && typeof item === "object")
  ) : [];

  const normalizedFiles = files.flatMap((file) => {
    const path = typeof file.path === "string" ? file.path.trim() : "";
    if (!path) return [];
    const filePatch = typeof file.patch === "string" ? file.patch : undefined;
    let filePlus = toFiniteNumber(file.plus ?? file.additions);
    let fileMinus = toFiniteNumber(file.minus ?? file.deletions);
    if (filePlus === 0 && fileMinus === 0 && filePatch) {
      const patchStats = countUnifiedDiffLines(filePatch);
      filePlus = patchStats.plus;
      fileMinus = patchStats.minus;
    }
    return [{
      path,
      oldPath: typeof file.old_path === "string"
        ? file.old_path.trim() || undefined
        : typeof file.oldPath === "string"
          ? file.oldPath.trim() || undefined
          : undefined,
      plus: filePlus,
      minus: fileMinus,
      patch: filePatch,
      status: typeof file.status === "string" ? file.status : undefined,
    }];
  });

  if (normalizedFiles.length) {
    const filePlus = normalizedFiles.reduce((sum, file) => sum + file.plus, 0);
    const fileMinus = normalizedFiles.reduce((sum, file) => sum + file.minus, 0);
    plus = plus || filePlus;
    minus = minus || fileMinus;
  }

  const patches = files
    .map((file) => typeof file.patch === "string" ? file.patch.trim() : "")
    .filter(Boolean);
  const patch = directPatch ?? (patches.length
    ? patches.join("\n\n")
    : typeof raw.raw === "string"
      ? raw.raw
      : undefined);

  if (plus === 0 && minus === 0 && patch) {
    const patchStats = countUnifiedDiffLines(patch);
    plus = patchStats.plus;
    minus = patchStats.minus;
  }

  return plus || minus || patch || normalizedFiles.length
    ? {
        plus,
        minus,
        patch,
        ...(normalizedFiles.length ? { files: normalizedFiles } : {}),
      }
    : undefined;
};

export const reduceToolCallStart = (
  prev: ReadonlyMap<string, ToolCallRecord>,
  e: ToolCallEvent,
  now: number = Date.now(),
): Map<string, ToolCallRecord> => {
  const existing = prev.get(e.id);
  const incomingSeq = typeof e.seq === "number" && Number.isFinite(e.seq) ? e.seq : undefined;
  const existingSeq = typeof existing?.seq === "number" && Number.isFinite(existing.seq) ? existing.seq : undefined;
  if (existing && incomingSeq !== undefined && existingSeq !== undefined && incomingSeq <= existingSeq) {
    return prev instanceof Map ? prev : new Map(prev);
  }
  const next = new Map(prev);
  const terminal = existing && isTerminalToolCallStatus(existing.status);
  const waitingForApproval = Boolean(
    !terminal
    && existing
    && (existing.transition === "waiting_approval" || existing.waitingOn !== undefined),
  );
  const preserveWait = waitingForApproval && e.status !== "running";
  next.set(e.id, {
    ...existing,
    id: e.id,
    name: e.name,
    args: e.args ?? {},
    status: terminal
      ? existing.status
      : e.status === "pending"
        ? "pending"
        : preserveWait
          ? existing!.status
          : "running",
    transition: terminal || e.status === "pending" || preserveWait ? existing?.transition : "running",
    waitingOn: terminal || e.status === "pending" || preserveWait ? existing?.waitingOn : undefined,
    blockingReason: terminal || e.status === "pending" || preserveWait ? existing?.blockingReason : undefined,
    startedAt: existing?.startedAt ?? e.started_at ?? now,
    displayHint: e.display_hint ?? existing?.displayHint,
    inputSummary: e.input_summary ?? existing?.inputSummary,
    mcpSource: terminal ? existing.mcpSource ?? e.mcp_source : e.mcp_source ?? existing?.mcpSource,
    mcpAppResourceUri: e.mcp_app_resource_uri ?? existing?.mcpAppResourceUri,
    mcpAppUi: e.mcp_app_ui ?? existing?.mcpAppUi,
    resultKind: e.result_kind ?? existing?.resultKind,
    activityKind: e.activity_kind ?? existing?.activityKind,
    callSource: e.call_source ?? existing?.callSource,
    commandId: e.command_id ?? existing?.commandId ?? extractCommandIdFromArgs(e.args ?? existing?.args),
    commandActions: e.command_actions ?? existing?.commandActions,
    terminalInteractions: mergeTerminalInteractions(
      existing?.terminalInteractions,
      normalizeTerminalInteractions(e.terminal_interactions),
    ),
    streamingAnnouncement: e.streaming_announcement ?? existing?.streamingAnnouncement,
    commandPresentation: existing?.commandPresentation ?? e.command_presentation,
    executionStartedAt: existing?.executionStartedAt ?? e.execution_started_at,
    visibility: e.visibility ?? existing?.visibility,
    groupId: e.group_id ?? existing?.groupId,
    stepId: e.step_id ?? existing?.stepId,
    taskId: e.task_id ?? existing?.taskId,
    turnId: e.turn_id ?? existing?.turnId,
    seq: e.seq ?? existing?.seq,
    iterationId: e.iteration_id ?? existing?.iterationId,
    phase: e.phase ?? existing?.phase,
    // Live line counts while arguments stream in; a committed tool_result diff
    // (reduceToolCallResult) still wins over these provisional numbers.
    diff: normalizeToolDiff(e.diff) ?? existing?.diff,
  });
  return next;
};

export const reduceToolCallResult = (
  prev: ReadonlyMap<string, ToolCallRecord>,
  e: ToolResultEvent,
  now: number = Date.now(),
): Map<string, ToolCallRecord> => {
  const existing = prev.get(e.id);
  const next = new Map(prev);
  const status = e.status === "blocked" || e.status === "failed" || e.status === "timeout"
    || e.status === "partial" || e.status === "cancelled"
    ? e.status : e.is_error ? "failed" : "success";
  const base: ToolCallRecord = existing ?? {
    id: e.id,
    name: (e as { name?: string }).name || e.display_summary || "tool",
    args: {},
    status,
    startedAt: e.execution_started_at ?? now,
  };
  const incoming: ToolCallRecord = {
    ...base,
    status,
    transition: status === "success" || status === "partial" ? "completed" : status,
    waitingOn: undefined,
    blockingReason: undefined,
    summary: e.summary,
    webSearch: e.native_web_search ?? base.webSearch,
    mcpSource: e.mcp_source ?? base.mcpSource,
    mcpResult: e.mcp_result ?? base.mcpResult,
    mcpApp: e.mcp_app ?? base.mcpApp,
    mcpAppResourceUri: e.mcp_app_resource_uri ?? base.mcpAppResourceUri,
    mcpAppUi: e.mcp_app_ui ?? base.mcpAppUi,
    stdoutPreview: e.stdout_preview ?? base.stdoutPreview,
    stderrPreview: e.stderr_preview ?? base.stderrPreview,
    exitCode: e.exit_code ?? base.exitCode,
    recipientId: e.recipient_id ?? base.recipientId,
    recipientIds: e.recipient_ids ?? base.recipientIds,
    delegations: e.delegations ?? base.delegations,
    artifactId: e.artifact_id ?? base.artifactId,
    artifactKind: e.artifact_kind ?? base.artifactKind,
    artifactMediaType: e.artifact_media_type ?? base.artifactMediaType,
    artifactBytes: e.artifact_bytes ?? base.artifactBytes,
    sourceUrl: e.source_url,
    extractionStatus: e.extraction_status,
    contentPreview: e.content_preview,
    evidenceType: e.evidence_type,
    displaySummary: e.display_summary,
    resultKind: e.result_kind ?? base.resultKind,
    activityKind: e.activity_kind ?? base.activityKind,
    callSource: e.call_source ?? base.callSource,
    commandId: e.command_id ?? base.commandId ?? extractCommandIdFromArgs(base.args),
    commandActions: e.command_actions ?? base.commandActions,
    terminalInteractions: mergeTerminalInteractions(
      base.terminalInteractions,
      normalizeTerminalInteractions(e.terminal_interactions),
    ),
    streamingAnnouncement: e.streaming_announcement ?? base.streamingAnnouncement,
    commandPresentation: base.commandPresentation ?? e.command_presentation,
    executionStartedAt: base.executionStartedAt ?? e.execution_started_at,
    visibility: e.visibility ?? base.visibility,
    groupId: e.group_id ?? base.groupId,
    stepId: e.step_id ?? base.stepId,
    taskId: e.task_id ?? base.taskId,
    turnId: e.turn_id ?? base.turnId,
    seq: e.seq,
    limitation: e.limitation,
    provider: e.provider,
    providerErrorType: e.provider_error_type,
    errorInfo: e.error_info,
    errorKind: e.error_kind ?? e.error_info?.error_kind ?? e.error_info?.code,
    userSummary: e.user_summary ?? e.error_info?.user_summary ?? e.error_info?.user_message,
    developerDetail: e.developer_detail ?? e.error_info?.developer_detail,
    recoverable: e.recoverable ?? e.error_info?.recoverable,
    projection: e.projection ?? e.error_info?.projection,
    durationMs: e.duration_ms,
    iterationId: e.iteration_id ?? base.iterationId,
    phase: e.phase ?? base.phase,
    // Streamed input diffs are proposals. A rejected/cancelled/error tool must not
    // leave that proposal behind, while non-error partial progress preserves diff.
    diff: normalizeToolDiff(e.diff) ?? (status === "success" || (status === "partial" && !e.is_error) ? base.diff : undefined),
    outputFiles: e.output_files?.map((file) => ({
      ...(file.purpose === "output" ? { purpose: "output" as const } : {}),
      path: file.path,
      name: file.name,
      size: file.size,
      mimeType: file.mime_type,
      isImage: file.is_image,
    })) ?? base.outputFiles,
    cleanupReceipt: e.cleanup_receipt ?? base.cleanupReceipt,
    supersededToolCallIds: e.superseded_tool_call_ids ?? base.supersededToolCallIds,
    removedFilePaths: e.removed_file_paths ?? base.removedFilePaths,
    finishedAt: e.completed_at_ms ?? base.finishedAt ?? now,
  };
  const mergedRecord = existing ? mergeToolCallResultRecord(existing, incoming) : incoming;
  next.set(e.id, mergedRecord);
  const incomingName = normalizedProjectionValue(mergedRecord.name);
  if (
    mergedRecord.commandId
    && mergedRecord.terminalInteractions?.length
    && (incomingName === "monitor" || incomingName === "write_stdin")
  ) {
    for (const [id, candidate] of next.entries()) {
      if (id === mergedRecord.id) continue;
      const candidateName = normalizedProjectionValue(candidate.name);
      if (
        candidate.commandId === mergedRecord.commandId
        && ["run_command", "exec_command", "shell_command", "bash", "commandexecution"].includes(candidateName)
      ) {
        next.set(id, {
          ...candidate,
          terminalInteractions: mergeTerminalInteractions(
            candidate.terminalInteractions,
            mergedRecord.terminalInteractions,
          ),
        });
      }
    }
  }
  return next;
};

export const aggregateDiffBadge = (records: Iterable<ToolCallRecord>): DiffBadge => {
  let plus = 0;
  let minus = 0;
  for (const r of records) {
    // Diff statistics are backend-owned structured data. Do not infer file
    // changes from a human summary, which may contain unrelated +N/-N text.
    if (!r.diff) continue;
    const diffStats = getToolDiffStats(r.diff);
    plus += diffStats.plus;
    minus += diffStats.minus;
  }
  return { plus, minus };
};
