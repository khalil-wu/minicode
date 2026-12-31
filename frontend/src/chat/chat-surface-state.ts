import type { ArtifactPreview, ChatMessage, ContentBlock } from "../stores/types";
import { projectSourceAssistantOutput } from "../lib/source-assistant-text";
import { isTurnLocallyInterrupted } from "./local-interrupted-turns";
import { acknowledgeMessageUpdate, messageCollectionUpdate, messageTopologyKey, streamingMessageUpdate } from "../lib/message-changes";
import {
  getContentBlocks,
  getPresentedContentBlocks,
  isExplicitFinalAnswerSource,
  isFinalAnswerBlock,
  isLegacyTextBlock,
} from "../lib/content-blocks";
import {
  activityKindFromToolRecord,
  activityStatusFromToolRecords,
  projectProgressBlock,
  projectToolBlock,
  projectTurn,
  type TurnActivityItem,
} from "../lib/turn-projection";
import { resolveCitations } from "./citation-projection";
import type {
  ActivityCellState,
  AssistantMarkdownCellState,
  ChatSurfaceState,
  ChatTurnState,
  DiffCellState,
  ErrorCellState,
  ExecCellState,
  StatusNoticeCellState,
  ContextCompactionCellState,
  StreamingAssistantTailCellState,
  ThinkingCellState,
  TurnDiagnosticsSummary,
  UserMessageCellState,
  CollaborationCellState,
  TurnWorkItem,
} from "./cells/cell-types";
import { codeModeToolKind, isImageViewToolRecord, isToolCallAwaitingApproval, isToolCallExecuting, type ToolCallRecord } from "../lib/tool-call-reducer";
import { shallow } from "zustand/shallow";
import { getRecordOutputText, isAgentSpawnTool, isAgentWaitTool, knownFilePathsForCell, recordInputTarget, recordOutcomeMeta, taskResultAgentIds } from "./cells/activity-cell-helpers";
import { multiAgentActionStatusFromRecord, parseListedAgents } from "./cells/multi-agent-action-copy";
import type { AutoReviewStatsCommand, CollaborationCodexAction } from "./cells/cell-types";
import type { GuardianAction } from "../protocol/guardian-types";
import { readableToolLabel } from "./tool-display-name";
import { purifyToolErrorText } from "./error-messages";
import { formatSourceMessage, getAppLocale, translateApp } from "../i18n";
import { workspaceFilePathComparisonKey } from "../lib/workspace-path";
import { canonicalArtifactKind, isExecutionResultArtifact, recordHasImageArtifact } from "../lib/artifact-projection";
import { applyAuthoritativeTurnDiff } from "../lib/turn-diff";
import { isProviderStreamError } from "../lib/provider-progress";

type CommittedCellState = ChatTurnState["committedCells"][number];

/** Codex `i4qt.n`: shell-quotes one argv token before joining a command line. */
function shellQuoteAutomaticApprovalArgument(value: string): string {
  if (/^[A-Za-z0-9_@+=:,./-]+$/.test(value)) return value;
  if (/[`$\\!]/.test(value) || value.includes('"')) return `'${value.replace(/'/g, "'\\''")}'`;
  return `"${value}"`;
}

/** Codex `whWs.J`: only command/execve reviews carry a raw command string. */
function automaticApprovalReviewCommand(action: GuardianAction | undefined): string | null {
  if (!action) return null;
  if (action.type === "command") return action.command;
  if (action.type === "execve") {
    return [action.program, ...action.argv].map(shellQuoteAutomaticApprovalArgument).join(" ");
  }
  return null;
}

const statusForActivity = (item: TurnActivityItem): ActivityCellState["status"] => {
  if (item.status === "running" || item.status === "pending") {
    if (item.records?.some(isToolCallExecuting)) return "running";
    if (item.records?.some(isToolCallAwaitingApproval)) return "pending_approval";
    return item.records?.length ? "pending" : item.status;
  }
  if (item.status === "failed" || item.status === "blocked" || item.status === "timeout") return "failed";
  if (item.status === "partial") return "partial";
  if (item.status === "cancelled") return "interrupted";
  return "done";
};

const activityTitle = (item: TurnActivityItem): string => {
  const record = item.records?.at(-1);
  const sourceTitle = item.title
    || (record?.status === "running" || record?.status === "pending"
      ? record.displayHint
      : record?.displaySummary || record?.displayHint)
    || item.summary
    || item.content
    || translateApp("chatSurface.activity");
  const rawTitle = readableToolLabel(sourceTitle);
  const operation = readableToolLabel(record?.displayHint || record?.name);
  if (
    item.kind === "fileChange"
    && record
    && (record.status === "running" || record.status === "pending")
  ) {
    const target = recordInputTarget(record);
    if (target) return `${operation || translateApp("chatSurface.write")} ${target}`;
  }
  const strippedPrefix = sourceTitle.trim().match(/^(?:Completed|Failed|Blocked|Cancelled|Timed out):\s*(.+)$/i)?.[1]
    ?? rawTitle.trim().match(/^(?:失败|已阻止|已取消|超时)：\s*(.+)$/)?.[1];
  const normalized = strippedPrefix ? readableToolLabel(strippedPrefix) : "";
  return normalized && operation && normalized.toLowerCase() === operation.toLowerCase()
    ? operation
    : rawTitle;
};

const activitySubtitle = (item: TurnActivityItem): string => {
  const record = item.records?.at(-1);
  const candidate = (record ? recordInputTarget(record) : "") || item.summary || record?.userSummary || "";
  const outcome = record ? recordOutcomeMeta(record) : "";
  const title = activityTitle(item).trim().toLowerCase();
  const target = candidate && !title.includes(candidate.trim().toLowerCase()) ? candidate : "";
  return [target, outcome].filter(Boolean).join(" · ");
};

const thinkingSource = (item: TurnActivityItem): ThinkingCellState["source"] => {
  if (item.collapsible) return "commentary";
  if (item.source === "commentary" || item.source === "cancelled") return "commentary";
  if (item.source === "provider") return "provider";
  if (item.source === "model_preamble") return "model_preamble";
  if (item.source === "post_tool") return "post_tool";
  if (item.source === "runtime") return "runtime";
  if (item.source === "pending") return "model_preamble";
  if (item.kind === "processNote" && item.source === "model") return "commentary";
  return "reasoning";
};

const outputLines = (value: string | undefined): string[] =>
  String(value || "").split(/\r?\n/).filter(Boolean).slice(-20);

const commandFor = (record: ToolCallRecord): string => {
  if (record.commandPresentation) return record.commandPresentation.command;
  const command = record.args?.command ?? record.args?.cmd;
  if (typeof command === "string" && command.trim()) return command;
  const name = String(record.name || "").trim().toLowerCase();
  const isStdinTool = name === "write_stdin"
    || (name === "monitor" && String(record.args?.action || "").trim().toLowerCase() === "write_stdin");
  if (isStdinTool) {
    const targetId = record.commandId
      ?? (typeof record.args?.command_id === "string" ? record.args.command_id.trim() : "")
      ?? (typeof record.args?.process_id === "string" ? record.args.process_id.trim() : "")
      ?? (typeof record.args?.session_id === "string" ? record.args.session_id.trim() : "");
    return record.inputSummary || (targetId ? `write_stdin (${targetId})` : "write_stdin");
  }
  // A pending tool call may arrive before its streamed arguments. displayHint is
  // the tool's label ("Run"), not a command, and printing it in the command slot
  // claims the agent is running a command called "Run".
  return record.inputSummary || "";
};

const exitCodeFor = (record: ToolCallRecord): number | undefined => {
  const raw = (record as ToolCallRecord & { exitCode?: unknown }).exitCode
    ?? (record.errorInfo as { exit_code?: unknown } | undefined)?.exit_code;
  const value = Number(raw);
  if (raw != null && Number.isFinite(value)) return value;
  const summary = `${record.summary || ""}\n${record.outputPreview || ""}`;
  const parsed = summary.match(/\bExit code:\s*(-?\d+)/i)?.[1];
  if (parsed == null) return undefined;
  const exitCode = Number(parsed);
  return Number.isFinite(exitCode) ? exitCode : undefined;
};

const execCell = (record: ToolCallRecord, item?: TurnActivityItem): ExecCellState => {
  // stdoutPreview/stderrPreview are the typed command streams. outputPreview is
  // their combined compatibility preview, so using it as stdout while a typed
  // stderr stream exists renders stderr twice. Only fall back to the combined
  // preview (or the terminal summary) when no typed stream was recorded.
  const hasTypedOutput = record.stdoutPreview !== undefined || record.stderrPreview !== undefined;
  // A native approval/cancellation receipt is model context, not OS stdout.
  // Its original summary/error remains on the canonical/raw record.
  const nativeBeforeExecutionTerminal = record.commandPresentation && record.executionStartedAt == null
    && record.status !== "pending" && record.status !== "running";
  const rawStdout = hasTypedOutput
    ? record.stdoutPreview || ""
    : nativeBeforeExecutionTerminal ? "" : getRecordOutputText(record);
  const stdout = hasTypedOutput || record.outputPreview
    ? rawStdout
    : rawStdout.replace(/^Exit code:\s*-?\d+(?:\s*\(failed\))?\s*/i, "").trimStart();
  const stderr = record.stderrPreview || "";
  const exitCode = exitCodeFor(record);
  const terminalInteractions: Array<{ stdin: string; processId?: string; timestamp?: number }> = [];
  const pushInteraction = (stdin: string, processId?: string, timestamp?: number) => {
    if (!stdin) return;
    const normalizedPid = processId?.trim() || undefined;
    const exists = terminalInteractions.some(
      (existing) => existing.stdin === stdin
        && existing.processId === normalizedPid
        && (timestamp === undefined || existing.timestamp === undefined || existing.timestamp === timestamp),
    );
    if (!exists) {
      terminalInteractions.push({
        stdin,
        ...(normalizedPid ? { processId: normalizedPid } : {}),
        ...(timestamp !== undefined ? { timestamp } : {}),
      });
    }
  };
  const topLevelInteractions = record.terminalInteractions
    ?? ((record as ToolCallRecord & { terminal_interactions?: unknown }).terminal_interactions);
  if (Array.isArray(topLevelInteractions)) {
    for (const entry of topLevelInteractions) {
      if (entry && typeof entry === "object" && typeof (entry as { stdin?: unknown }).stdin === "string") {
        const obj = entry as { stdin: string; processId?: string; process_id?: string; timestamp?: number };
        pushInteraction(
          obj.stdin,
          typeof obj.processId === "string" ? obj.processId : typeof obj.process_id === "string" ? obj.process_id : undefined,
          typeof obj.timestamp === "number" ? obj.timestamp : undefined,
        );
      }
    }
  }
  const extraInteractions = (record.args as Record<string, unknown> | undefined)?.terminal_interactions;
  if (Array.isArray(extraInteractions)) {
    for (const entry of extraInteractions) {
      if (entry && typeof entry === "object" && typeof (entry as { stdin?: unknown }).stdin === "string") {
        const obj = entry as { stdin: string; processId?: string; process_id?: string; timestamp?: number };
        pushInteraction(
          obj.stdin,
          typeof obj.processId === "string" ? obj.processId : typeof obj.process_id === "string" ? obj.process_id : undefined,
          typeof obj.timestamp === "number" ? obj.timestamp : undefined,
        );
      }
    }
  }
  if (terminalInteractions.length === 0) {
    const rawStdin = typeof record.args?.stdin === "string"
      ? record.args.stdin
      : typeof record.args?.chars === "string"
        ? record.args.chars
        : record.args?.close_stdin === true
          ? "[EOF]"
          : "";
    if (rawStdin) {
      const pid = record.commandId
        ?? (typeof record.args?.command_id === "string" ? record.args.command_id : undefined)
        ?? (typeof record.args?.process_id === "string" ? record.args.process_id : undefined)
        ?? (typeof record.args?.session_id === "string" ? record.args.session_id : undefined);
      pushInteraction(rawStdin, pid, record.startedAt);
    }
  }
  for (const review of item?.automaticApprovalReviews ?? []) {
    const action = review.action;
    if (action?.type === "write_stdin" && action.stdin) {
      pushInteraction(action.stdin, action.process_id);
    }
  }
  const resolvedCommandId = record.commandId
    ?? (typeof record.args?.command_id === "string" && record.args.command_id.trim()
      ? record.args.command_id.trim()
      : typeof record.args?.process_id === "string" && record.args.process_id.trim()
        ? record.args.process_id.trim()
        : undefined);
  return {
    kind: "exec",
    id: record.id,
    ...(resolvedCommandId ? { commandId: resolvedCommandId } : {}),
    command: commandFor(record),
    commandActions: record.commandPresentation && record.executionStartedAt == null
      && record.status !== "pending" && record.status !== "running" ? undefined : record.commandActions,
    commandPresentation: record.commandPresentation,
    executionStartedAt: record.executionStartedAt,
    callSource: record.callSource,
    cwd: record.commandPresentation?.cwd ?? (typeof record.args?.cwd === "string" ? record.args.cwd : undefined),
    background: record.args?.run_in_background === true,
    // A planned commandExecution presents as inProgress before approval. The
    // record still retains waiting_approval and the actual execution clock.
    status: record.commandPresentation && (record.status === "running" || record.status === "pending")
      ? "running"
      : record.status === "running" || record.status === "pending"
      ? isToolCallAwaitingApproval(record) ? "pending_approval" : isToolCallExecuting(record) ? "running" : "pending"
      : record.status === "success"
        ? exitCode == null || exitCode === 0 ? "success" : "failed"
        : record.status === "partial"
          ? "partial"
        : record.status === "cancelled"
          ? "cancelled"
          : "failed",
    transition: record.transition,
    exitCode,
    stdoutPreview: outputLines(stdout),
    stderrPreview: outputLines(stderr),
    stdoutFull: stdout,
    stderrFull: stderr,
    ...(terminalInteractions.length > 0 ? { terminalInteractions } : {}),
    diagnostic: nativeBeforeExecutionTerminal && record.status !== "success"
      ? record.developerDetail || record.errorInfo?.developer_detail
        || (record.errorKind !== "approval_rejected" && record.errorKind !== "approval_aborted" ? getRecordOutputText(record) : undefined)
      : undefined,
    errorMessage: record.status !== "success"
      ? (record.errorInfo?.user_message || record.errorInfo?.user_summary || record.userSummary || undefined)
      : undefined,
    outputArtifact: record.artifactId && !recordHasImageArtifact(record) ? {
      artifactId: record.artifactId,
      kind: canonicalArtifactKind(record.artifactKind, record.artifactMediaType, record),
      summary: translateApp("完整命令输出"),
      mediaType: record.artifactMediaType || "text/plain",
      bytes: record.artifactBytes,
    } : undefined,
    durationMs: record.commandPresentation && record.executionStartedAt == null ? undefined : record.durationMs,
    cleanupReceipt: record.cleanupReceipt,
    needsApproval: isToolCallAwaitingApproval(record),
    // Completed commands stay as one-line process evidence. Their stdout is
    // available on demand, so test-run summaries do not flood the timeline.
    collapsed: true,
    createdAt: record.startedAt,
    completedAt: record.finishedAt,
    segment: item?.segment,
    segmentClosed: item?.segmentClosed,
  };
};

const execCells = (record: ToolCallRecord, item?: TurnActivityItem): ExecCellState[] => {
  const execution = execCell(record, item);
  const actions = execution.commandActions;
  if (!actions || actions.length < 2) return [execution];
  // One canonical command item can describe several parsed shell actions.
  // Each action references the same execution/output receipt.
  return actions.map((action, index) => ({
    ...execution,
    id: `${record.id}:${index}`,
    commandExecutionItemId: record.id,
    originalCommand: execution.command,
    command: action.command,
    commandActions: [action],
  }));
};

const targetPath = (record: ToolCallRecord): string => {
  const value = record.args?.file_path ?? record.args?.path ?? record.args?.target ?? record.args?.filename;
  return typeof value === "string" && value.trim()
    ? value
    : record.inputSummary || record.displaySummary || translateApp("已更改文件");
};

const diffCell = (items: TurnActivityItem[]): DiffCellState | null => {
  const records = items.flatMap((item) => item.records ?? []).filter((record) => record.diff && record.status === "success");
  if (!records.length) return null;
  const files = records.flatMap((record) => {
    const structuredFiles = record.diff?.files;
    if (structuredFiles?.length) {
      return structuredFiles.map((file) => ({
        path: file.path,
        oldPath: file.oldPath,
        patch: file.patch,
        additions: file.plus,
        deletions: file.minus,
        changeType: file.status === "added"
          ? "created" as const
          : file.status === "deleted"
            ? "deleted" as const
            : file.status === "renamed"
              ? "renamed" as const
            : "updated" as const,
        isLarge: file.plus + file.minus > 200,
      }));
    }
    return [{
      path: targetPath(record),
      oldPath: undefined,
      patch: record.diff?.patch,
      additions: record.diff?.plus ?? 0,
      deletions: record.diff?.minus ?? 0,
      changeType: "updated" as const,
      isLarge: (record.diff?.plus ?? 0) + (record.diff?.minus ?? 0) > 200,
    }];
  });
  const firstItem = items[0];
  return {
    kind: "diff",
    id: `diff-${firstItem?.id || "files"}`,
    status: "updated",
    files,
    summary: {
      added: files.reduce((sum, file) => sum + file.additions, 0),
      deleted: files.reduce((sum, file) => sum + file.deletions, 0),
      modifiedFiles: files.length,
    },
    toolCallCount: records.length,
    collapsed: items.every((item) => item.status === "completed"),
    createdAt: firstItem?.startedAt ?? Date.now(),
  };
};

const activityCell = (item: TurnActivityItem, message: ChatMessage): ActivityCellState => ({
  kind: "activity",
  id: item.id,
  activityKind: item.kind,
  title: activityTitle(item),
  subtitle: activitySubtitle(item) || undefined,
  status: statusForActivity(item),
  collapsed: item.kind === "hook" ? item.status !== "failed" : true,
  toolCallRecords: item.records,
  progress: item.progress?.length
    ? {
        text: item.progress.at(-1)?.summary || item.progress.at(-1)?.message,
        phase: item.progress.at(-1)?.phase,
        retryAttempt: item.progress.at(-1)?.retryAttempt,
        maxRetries: item.progress.at(-1)?.maxRetries,
        retryAfterMs: item.progress.at(-1)?.retryAfterMs,
        statusCode: item.progress.at(-1)?.statusCode,
        providerErrorCode: item.progress.at(-1)?.providerErrorCode,
        providerState: item.progress.at(-1)?.providerState,
        errorMessage: item.progress.at(-1)?.errorMessage,
        previousErrorMessages: item.progress.slice(0, -1).flatMap(block => block.errorMessage ? [block.errorMessage] : []),
        detail: item.progress.at(-1)?.detail,
      }
    : undefined,
  skill: item.kind === "skill"
    ? {
        name: item.skillName,
        triggerMode: item.triggerMode,
        sourceLevel: item.sourceLevel,
        reason: item.reason,
        tokenEstimate: item.tokenEstimate,
        content: item.content,
      }
    : undefined,
  hook: item.kind === "hook"
    ? {
        title: item.title,
        summary: item.summary,
        sourceLevel: item.sourceLevel,
        reason: item.reason,
        content: item.content,
      }
    : undefined,
  startedAt: item.startedAt ?? message.timestamp,
  completedAt: item.finishedAt,
  segment: item.segment,
  segmentClosed: item.segmentClosed,
});

/**
 * A provider may persist several tool records under one activity envelope.
 * Image views keep their canonical consecutive gallery; other calls retain
 * their own chronological row and mutation patch.
 */
const splitActivityRecords = (item: TurnActivityItem): TurnActivityItem[] => {
  const records = item.records ?? [];
  if (records.length <= 1 || records.every(record => record.status === "success" && isImageViewToolRecord(record))) return [item];
  return records.map((record, index) => ({
    ...item,
    id: `${item.id}-${record.id || index}`,
    kind: activityKindFromToolRecord(record),
    records: [record],
    status: activityStatusFromToolRecords([record]),
    title: record.displaySummary || record.displayHint || item.title,
    summary: record.inputSummary || record.userSummary || item.summary,
    startedAt: record.startedAt ?? item.startedAt,
    finishedAt: record.finishedAt ?? item.finishedAt,
  }));
};

type ProcessItemProjection = { cells: CommittedCellState[]; diff?: DiffCellState | null };
type ProcessItemCacheEntry = {
  item: TurnActivityItem;
  messageId: string;
  timestamp: number;
  workspaceRoot: string;
  images: ArtifactPreview[];
  projection: ProcessItemProjection;
};

// Store updates retain completed block/record identities. Cache by that source,
// not the assistant message, which is replaced for every text delta.
const processItemCache = new WeakMap<ContentBlock, Map<string, ProcessItemCacheEntry>>();
const sameProcessItem = (previous: TurnActivityItem, next: TurnActivityItem): boolean => (
  Object.keys(previous).length === Object.keys(next).length
  && (Object.keys(next) as (keyof TurnActivityItem)[]).every((key) => {
    if (key === "blocks" || key === "records" || key === "progress") return shallow(previous[key], next[key]);
    return Object.is(previous[key], next[key]);
  })
);

const projectProcessItem = (
  item: TurnActivityItem,
  message: ChatMessage,
): ProcessItemProjection => {
  const providerFailure = item.progress?.at(-1);
  if (providerFailure?.providerState === "failed" && providerFailure.errorMessage?.trim()
    && (providerFailure.visibility === "timeline" || providerFailure.visibility === "compact")) return { cells: [{ kind: "error", id: item.id,
      title: translateApp("请求失败"), message: providerFailure.errorMessage, source: "agent", recoverable: false,
      rawError: providerFailure.detail,
      createdAt: providerFailure.timestamp }] };
  if (item.kind === "guardianReview" && item.review) return { cells: [{ kind: "guardian_review", id: item.id,
    review: item.review, status: item.status === "running" ? "running" : "done", createdAt: item.startedAt ?? message.timestamp,
    segment: item.segment, segmentClosed: item.segmentClosed }] };
  if (item.kind === "contextCompaction") return { cells: [{ kind: "context_compaction", id: item.id,
    status: item.status === "running" ? "running" : item.status === "cancelled" ? "interrupted" : "completed",
    source: item.source, createdAt: item.startedAt ?? message.timestamp, completedAt: item.finishedAt }] };
  if (item.source === "runtime") return { cells: [] };
  if (["reasoning", "processNote", "providerReasoning", "agentMessage"].includes(item.kind)) {
    if (!item.content) return { cells: [] };
    return { cells: [{
      kind: "thinking",
      id: item.id,
      content: item.content,
      source: thinkingSource(item),
      phase: item.phase,
      providerReasoningType: item.providerReasoningType,
      collapsible: item.collapsible,
      isStreaming: item.status === "running",
      createdAt: item.startedAt ?? message.timestamp,
      completedAt: item.finishedAt,
      durationMs: item.finishedAt != null && item.startedAt != null && item.finishedAt >= item.startedAt
        ? item.finishedAt - item.startedAt
        : undefined,
      segment: item.segment,
      segmentClosed: item.segmentClosed,
    }] };
  }
  if (item.records?.length && (item.kind === "commandExecution" || item.records.every((record) => record.commandActions?.length))) {
    return { cells: item.records.flatMap((record) => execCells(record.errorKind === "approval_rejected"
      && item.automaticApprovalReviews?.some(review => review.status === "denied")
      ? { ...record, commandActions: undefined } : record, item)) };
  }
  const collaboration = collaborationCells(item);
  if (collaboration.length > 0) {
    const rows: CommittedCellState[] = collaboration.map((cell) => ({
      ...cell,
      segment: item.segment,
      segmentClosed: item.segmentClosed,
    }));
    if (item.records?.some((record) => ["failed", "blocked", "timeout", "partial", "cancelled"].includes(record.status)
      || record.name === "task" && !record.delegations && Array.isArray(record.args.parallel_tasks)
        && taskResultAgentIds(record).length < record.args.parallel_tasks.length)) rows.push(activityCell(item, message));
    return { cells: rows };
  }
  if (item.kind === "fileChange") {
    // Keep the authoritative edit/write lifecycle in the process trace for
    // every terminal state. The aggregate diff below is a separate outcome
    // projection, so removing this row would make the process history lie
    // about which mutation calls actually ran.
    return { cells: [activityCell(item, message)], diff: diffCell([item]) };
  }
  return { cells: [activityCell(item, message)] };
};

const processCells = (
  items: TurnActivityItem[],
  message: ChatMessage,
  workspaceRoot: string,
  toolImages: ArtifactPreview[],
): CommittedCellState[] => {
  const cells: CommittedCellState[] = [];
  const diffCells: DiffCellState[] = [];
  const imagesByCall = new Map<string, ArtifactPreview[]>();
  for (const artifact of toolImages) {
    if (artifact.toolCallId) imagesByCall.set(artifact.toolCallId, [...(imagesByCall.get(artifact.toolCallId) ?? []), artifact]);
  }
  const normalizedItems = items.flatMap(splitActivityRecords);
  for (const item of normalizedItems) {
    const anchor = item.blocks[0];
    const entries = processItemCache.get(anchor) ?? new Map<string, ProcessItemCacheEntry>();
    const cached = entries.get(item.id);
    const images = (item.records ?? []).flatMap((record) => imagesByCall.get(record.id) ?? []);
    const cacheMatches = cached && cached.messageId === message.id && cached.timestamp === message.timestamp
      && cached.workspaceRoot === workspaceRoot && sameProcessItem(cached.item, item) && shallow(cached.images, images);
    const projection = cacheMatches ? cached.projection : projectProcessItem(item, message);
    if (!cacheMatches && images.length) projection.cells = projection.cells.map((cell) => {
      const ownedImages = cell.kind === "activity"
        ? (cell.toolCallRecords ?? []).flatMap((record) => imagesByCall.get(record.id) ?? [])
        : cell.kind === "exec" ? imagesByCall.get(cell.commandExecutionItemId ?? cell.id) ?? []
        : [];
      return ownedImages.length && (cell.kind === "activity" || cell.kind === "exec") ? { ...cell, artifacts: ownedImages } : cell;
    });
    entries.set(item.id, { item, messageId: message.id, timestamp: message.timestamp, workspaceRoot, images, projection });
    processItemCache.set(anchor, entries);
    const projectedForItem = projection.cells.map(cell => {
      if (cell.kind === "error" && cell.source === "agent") return { ...cell, recoverable: message.failureRecoverable ?? false };
      if (!item.automaticApprovalReviews || (cell.kind !== "exec" && cell.kind !== "activity")) return cell;
      const guardianDeclined = item.records?.some(record => record.errorKind === "approval_rejected")
        && item.automaticApprovalReviews.some(review => review.status === "denied");
      const withReviews = { ...cell, automaticApprovalReviews: item.automaticApprovalReviews, guardianDeclined,
        ...(cell.kind === "activity" && item.guardianPatchFiles ? { guardianPatchFiles: item.guardianPatchFiles } : {}) };
      // An approval rejection never created shell stdout. Retain the original
      // model-facing receipt in its record; the actual review owns this detail.
      return cell.kind === "exec" && guardianDeclined ? { ...withReviews,
        commandActions: undefined, stdoutPreview: [], stderrPreview: [], stdoutFull: "", stderrFull: "" } : withReviews;
    });
    const isStdinFollowupItem = Boolean(
      item.records?.length === 1
      && (
        String(item.records[0].name || "").trim().toLowerCase() === "write_stdin"
        || (
          String(item.records[0].name || "").trim().toLowerCase() === "monitor"
          && String(item.records[0].args?.action || "").trim().toLowerCase() === "write_stdin"
        )
      ),
    );
    let mergedIntoHostExec = false;
    if (isStdinFollowupItem && projectedForItem.length === 1 && projectedForItem[0].kind === "exec") {
      const incomingExec = projectedForItem[0];
      if (incomingExec.commandId && incomingExec.terminalInteractions?.length) {
        for (let idx = cells.length - 1; idx >= 0; idx -= 1) {
          const candidate = cells[idx];
          if (candidate.kind !== "exec" || candidate.commandId !== incomingExec.commandId) continue;
          const combined = [...(candidate.terminalInteractions ?? [])];
          for (const interaction of incomingExec.terminalInteractions) {
            const exists = combined.some(
              (existing) => existing.stdin === interaction.stdin
                && existing.processId === interaction.processId
                && (existing.timestamp === undefined || interaction.timestamp === undefined || existing.timestamp === interaction.timestamp),
            );
            if (!exists) combined.push(interaction);
          }
          cells[idx] = {
            ...candidate,
            terminalInteractions: combined,
          };
          mergedIntoHostExec = true;
          break;
        }
      }
    }
    if (!mergedIntoHostExec) {
      cells.push(...projectedForItem);
    }
    if (projection.diff) diffCells.push(projection.diff);
  }
  const overallDiff = aggregateDiffCells(diffCells, message.id, workspaceRoot);
  const projectedImageIds = new Set(cells.flatMap((cell) => cell.kind === "activity" || cell.kind === "exec" ? (cell.artifacts ?? []).map((artifact) => artifact.artifactId) : []));
  for (const artifact of toolImages) {
    if (projectedImageIds.has(artifact.artifactId)) continue;
    // Tool pages keep their exact owner id even before the owning step loads.
    if (artifact.toolCallId && message.toolPage?.remaining) continue;
    const codeOutput = codeModeToolKind(artifact.operation);
    cells.push({
      kind: "activity", id: `${message.id}-image-${artifact.artifactId}`,
      activityKind: artifact.operation?.startsWith("browser") ? "browser" : codeOutput ? "commandExecution" : "mcpToolCall",
      title: artifact.operation?.startsWith("browser") ? translateApp("浏览器截图") : codeOutput ? translateApp("代码执行输出") : artifact.summary,
      status: "done", collapsed: true, artifacts: [artifact], startedAt: message.timestamp,
    });
  }
  return overallDiff ? [...cells, overallDiff] : cells;
};

/** One final process-trace diff contains the complete set of file mutations. */
const aggregateDiffCells = (
  diffCells: DiffCellState[],
  messageId: string,
  workspaceRoot: string,
): DiffCellState | null => {
  if (diffCells.length === 0) return null;
  const filesByPath = new Map<string, DiffCellState["files"][number]>();
  for (const cell of diffCells) {
    for (const file of cell.files) {
      const key = workspaceFilePathComparisonKey(file.path, workspaceRoot);
      const previous = filesByPath.get(key);
      if (!previous) {
        filesByPath.set(key, { ...file });
        continue;
      }
      filesByPath.set(key, {
        ...previous,
        ...file,
        // A tool record's patch is a snapshot for that mutation, not a
        // concatenable hunk stream. Keep the newest snapshot here; the
        // turn-owned diff event supplies the authoritative net patch when it
        // is available.
        patch: file.patch || previous.patch,
        additions: previous.additions + file.additions,
        deletions: previous.deletions + file.deletions,
        isLarge: Boolean(previous.isLarge || file.isLarge),
        isTruncated: Boolean(previous.isTruncated || file.isTruncated),
      });
    }
  }
  const files = [...filesByPath.values()];
  return {
    kind: "diff",
    id: `diff-${messageId}-files`,
    status: "updated",
    files,
    summary: {
      added: files.reduce((sum, file) => sum + file.additions, 0),
      deleted: files.reduce((sum, file) => sum + file.deletions, 0),
      modifiedFiles: files.length,
    },
    toolCallCount: diffCells.reduce((sum, cell) => sum + (cell.toolCallCount ?? 0), 0),
    collapsed: false,
    createdAt: Math.min(...diffCells.map((cell) => cell.createdAt)),
  };
};

const collaborationCells = (item: TurnActivityItem): CollaborationCellState[] => {
  const cells: CollaborationCellState[] = [];
  for (const progress of item.progress ?? []) {
    if (!progress.subagentId) continue;
    cells.push({
      kind: "collaboration", id: progress.id, action: "completed",
      status: progress.subagentStatus === "cancelled" ? "cancelled" : progress.status === "failed" ? "failed" : progress.status === "partial" ? "partial" : "success",
      entries: [{ agentId: progress.subagentId, agentLabel: progress.subagentName || progress.label || translateApp("chatSurface.subagent"),
        agentDisplayName: progress.subagentName, agentIdentity: progress.subagentIdentity, agentStatus: progress.subagentStatus }],
      collapsed: true, createdAt: progress.timestamp,
    });
  }
  for (const record of item.records ?? []) {
    const name = String(record.name || "").trim();
    // An unsuccessful coordination request is an actual failed tool action,
    // not a child identity or a successful start. ActivityCell retains its
    // original result in the same expandable action row.
    if (["failed", "blocked", "timeout", "partial", "cancelled"].includes(record.status)
      && !((name === "task" || isAgentSpawnTool(name)) && record.delegations?.some((delegation) => delegation.started_at > 0))) continue;
    if (name === "send_message" || name === "send_input" || name === "followup_task") {
      if (record.status !== "success") continue;
      const requestedRecipient = stringArg(name === "followup_task" ? record.args?.target : record.args?.target ?? record.args?.recipient);
      const recipients = record.recipientId ? [record.recipientId]
        : record.recipientIds ?? (requestedRecipient ? [requestedRecipient] : []);
      const recipientConfirmed = record.recipientIds !== undefined || Boolean(record.recipientId);
      const content = (record.args.message as string | undefined) ?? "";
      cells.push(collaborationCell(record, "sent_message", recipients.map((recipient) => {
        // Messages address the root by its canonical path while the receipt
        // calls that same mailbox `parent`; keep one view identity for both
        // live receipts and saved native calls.
        const agentId = recipient === "/root" || recipient === "team-lead" ? "parent" : recipient;
        const namedTarget = recipients.length === 1 && requestedRecipient && !["*", "all", "/root", "team-lead", "parent"].includes(requestedRecipient)
          ? requestedRecipient : agentId;
        return { agentId, agentLabel: recipientConfirmed && namedTarget === agentId && agentId !== "parent"
          ? translateApp("chatSurface.subagent") : collaborationAgentLabel(namedTarget),
          agentIdentity: namedTarget.startsWith("/") ? namedTarget : undefined,
          agentRecipientConfirmed: recipientConfirmed, content };
      }), codexCollaborationAction(name)));
      continue;
    }
    if (name === "resume_agent") {
      if (record.status !== "success") continue;
      const requested = stringArg(record.args?.id ?? record.args?.target ?? record.args?.agent_id);
      const target = record.recipientId || requested;
      if (!target) continue;
      cells.push(collaborationCell(record, "resumed", [{
        agentId: target,
        agentLabel: record.recipientId && (!requested || requested === target)
          ? translateApp("chatSurface.subagent") : collaborationAgentLabel(requested || target),
        agentIdentity: requested.startsWith("/") ? requested : undefined,
        agentRecipientConfirmed: Boolean(record.recipientId),
      }], "resumeAgent"));
      continue;
    }
    if (name === "list_agents") {
      if (record.status !== "success") continue;
      const listed = parseListedAgents(getRecordOutputText(record) || record.outputPreview || record.contentPreview || "");
      const entries = listed
        .filter((agent) => agent.name !== "/root")
        .map((agent) => ({
          agentId: agent.name,
          agentLabel: collaborationAgentLabel(agent.name),
          agentIdentity: agent.name.startsWith("/") ? agent.name : undefined,
          ...(agent.state ? { agentCodexState: agent.state } : {}),
          ...(agent.message ? { agentCodexStateMessage: agent.message } : {}),
        }));
      cells.push(collaborationCell(record, "listed", entries, "listAgents"));
      continue;
    }
    if (name === "wait_agent" || name === "multi_agent_v1__wait_agent") {
      // Codex only renders waits that name at least one receiver/agent; empty
      // wait receipts stay silent (see isHiddenAgentWaitRecord).
      const waitRecipients = record.recipientIds?.length
        ? record.recipientIds
        : record.recipientId ? [record.recipientId] : [];
      if (!waitRecipients.length) continue;
      cells.push(collaborationCell(record, "waited", waitRecipients.map((recipient) => ({
        agentId: recipient === "/root" || recipient === "team-lead" ? "parent" : recipient,
        agentLabel: collaborationAgentLabel(recipient),
        agentIdentity: recipient.startsWith("/") ? recipient : undefined,
        agentRecipientConfirmed: true,
      })), "wait"));
      continue;
    }
    if (name === "task_stop" || name === "interrupt_agent" || name === "close_agent") {
      if (record.status !== "success") continue;
      const requestedTarget = stringArg(name === "task_stop" ? record.args?.subagent_id : record.args?.target);
      const target = record.recipientId || requestedTarget || translateApp("chatSurface.subagent");
      cells.push(collaborationCell(record, "closed", [{
        agentId: target,
        agentLabel: record.recipientId && (!requestedTarget || requestedTarget === target)
          ? translateApp("chatSurface.subagent") : collaborationAgentLabel(requestedTarget || target),
        agentIdentity: requestedTarget.startsWith("/") ? requestedTarget : undefined,
        agentRecipientConfirmed: Boolean(record.recipientId),
        ...(record.args.reason ? { content: record.args.reason as string } : {}),
      }], codexCollaborationAction(name)));
      continue;
    }
    if (name !== "task" && !isAgentSpawnTool(name)) continue;
    if (record.delegations) {
      const entries = record.delegations.filter(delegation => delegation.started_at > 0).map(delegation => ({
        agentId: delegation.agent_id, agentLabel: delegation.name,
        agentIdentity: delegation.agent_path,
        agentStartedAt: delegation.started_at,
        agentStatus: delegation.status === "completed" ? "done" as const
          : delegation.status === "failed" ? "error" as const
          : delegation.status === "cancelled" || delegation.status === "interrupted" ? "cancelled" as const
          : delegation.status === "partial" ? "partial" as const
          : delegation.status === "blocked" ? "blocked" as const : "running" as const,
      }));
      if (entries.length) cells.push(collaborationCell(record, "delegated", entries, "spawnAgent"));
      continue;
    }
    if (record.status !== "success" || isAgentSpawnTool(name)) continue;
    // TaskTool's actual triad-aligned batch field is ``parallel_tasks``.
    // ``subtasks`` never exists on the production schema and made the live
    // renderer miss successful parallel delegations despite unit tests passing.
    const rawSubtasks = record.args?.parallel_tasks;
    const rawEntries = Array.isArray(rawSubtasks) && rawSubtasks.length > 0
      ? rawSubtasks
      : [record.args];
    const actualIds = taskResultAgentIds(record);
    if (actualIds.length !== rawEntries.length) continue;
    const entries = rawEntries.flatMap((raw, index) => {
      if (!raw || typeof raw !== "object") return [];
      const args = raw as Record<string, unknown>;
      const content = (args.prompt as string | undefined) ?? "";
      const explicitId = actualIds[index];
      if (!explicitId) return [];
      const labels = [...new Set([stringArg(args.name), stringArg(args.description)].filter(Boolean))];
      return [{ agentId: explicitId, agentLabel: labels.join(" · ") || stringArg(args.agent_type) || collaborationAgentLabel(explicitId), content }];
    });
    if (entries.length > 0) cells.push(collaborationCell(record, "delegated", entries, "spawnAgent"));
  }
  return cells;
};

const codexCollaborationAction = (name: string): CollaborationCodexAction | undefined => {
  switch (name) {
    case "spawn_agent":
    case "multi_agent_v1__spawn_agent":
    case "task":
      return "spawnAgent";
    case "send_input":
      return "sendInput";
    case "send_message":
      return "sendMessage";
    case "followup_task":
      return "followupTask";
    case "resume_agent":
      return "resumeAgent";
    case "close_agent":
    case "task_stop":
      return "closeAgent";
    case "interrupt_agent":
      return "interruptAgent";
    case "wait_agent":
    case "multi_agent_v1__wait_agent":
      return "wait";
    case "list_agents":
      return "listAgents";
    default:
      return undefined;
  }
};

const collaborationCell = (
  record: ToolCallRecord,
  action: CollaborationCellState["action"],
  entries: CollaborationCellState["entries"],
  codexAction?: CollaborationCodexAction,
): CollaborationCellState => ({
  kind: "collaboration",
  id: `collaboration-${record.id}`,
  action,
  background: record.args.run_in_background === true,
  status: record.status === "running" || record.status === "pending"
    ? "running"
    : record.status === "success"
      ? "success"
      : record.status === "partial" || record.status === "cancelled"
        ? record.status
      : "failed",
  entries,
  ...(codexAction ? { codexAction, codexStatus: multiAgentActionStatusFromRecord(record.status) } : {}),
  error: ["failed", "blocked", "timeout"].includes(record.status)
    ? getRecordOutputText(record) || record.errorInfo?.user_message || record.errorInfo?.user_summary || record.userSummary
    : undefined,
  collapsed: false,
  createdAt: record.startedAt ?? record.finishedAt,
});

const stringArg = (value: unknown): string => typeof value === "string" ? value.trim() : "";

const collaborationAgentLabel = (value: string): string => {
  const label = value.trim();
  if (label === "parent") return translateApp("主智能体");
  if (label === "*" || label === "all") return translateApp("所有智能体");
  if (/^(?:(?:subagent|agent|thread|call|session|run)[-_:][\w-]+|[a-f0-9]{8,}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(label)) return "Agent";
  return label.split("@")[0].split("/").filter(Boolean).at(-1) || label;
};

const userCell = (message: ChatMessage | null): UserMessageCellState | null => message
  ? {
      kind: "user_message",
      id: message.id,
      content: message.content,
      localComposerFormat: message.localComposerFormat,
      contextRefs: message.contextRefs,
      quotedMessage: message.quotedMessage,
      messageSource: message.messageSource,
      attachments: message.attachmentRefs?.map((attachment) => ({
        id: attachment.id,
        artifactId: attachment.artifactId,
        docId: attachment.docId,
        name: attachment.name,
        type: attachment.mediaType,
        size: attachment.sizeBytes,
        dataUrl: attachment.dataUrl,
        sourceImage: attachment.sourceImage,
      })),
      createdAt: message.timestamp,
      queueState: message.queueState,
      queuePosition: message.queuePosition,
      queueMessageId: message.queueMessageId,
      steeredIntoMessageId: message.steeredIntoMessageId,
    }
  : null;

const heartbeatTurnFlags = (
  userMessage: { content?: string; backendContent?: string; messageSource?: ChatMessage["messageSource"] } | null | undefined,
): { isHeartbeatAutomationTurn: boolean; isHeartbeatAutomationRequest: boolean } => {
  if (!userMessage) return { isHeartbeatAutomationTurn: false, isHeartbeatAutomationRequest: false };
  const isHeartbeatAutomationTurn = /<heartbeat\b/i.test(userMessage.content || "")
    || /<heartbeat\b/i.test(userMessage.backendContent || "");
  const isHeartbeatAutomationRequest = isHeartbeatAutomationTurn
    || userMessage.messageSource?.kind === "scheduled_task";
  return { isHeartbeatAutomationTurn, isHeartbeatAutomationRequest };
};

const liveTail = (
  blocks: ContentBlock[],
  message: ChatMessage,
  heartbeatFlags?: { isHeartbeatAutomationTurn: boolean; isHeartbeatAutomationRequest: boolean },
): StreamingAssistantTailCellState | null => {
  if (!message.isStreaming) return null;
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    if (
      block.type === "text"
      && block.isStreaming === true
      && block.content.trim()
      && !["retained", "commentary", "model_preamble", "post_tool", "runtime"].includes(String(block.source || ""))
      && (block.source !== "pending" || /[\p{L}\p{N}]/u.test(block.content))
    ) {
      const partialMarkdown = projectSourceAssistantOutput({
        content: block.content,
        isFinalPhase: block.source === "model_final" || block.source === "reply",
        isStreaming: true,
        isHeartbeatAutomationTurn: heartbeatFlags?.isHeartbeatAutomationTurn,
        isHeartbeatAutomationRequest: heartbeatFlags?.isHeartbeatAutomationRequest,
      }).displayContent;
      if (!partialMarkdown.trim()) continue;
      return {
        kind: "streaming_assistant_tail",
        id: block.itemId || `${message.id}-live-answer`,
        partialMarkdown,
        source: block.source,
        updatedAt: Date.now(),
      };
    }
  }
  return null;
};

function buildTurn(
  userMessage: ChatMessage | null,
  assistantMessage: ChatMessage | null,
  workspaceRoot: string,
  userTurnIsStreaming = false,
  inputMessages: ReadonlyMap<string, ChatMessage> = EMPTY_INPUT_MESSAGES,
): ChatTurnState {
  if (!assistantMessage) {
    return {
      id: userMessage?.id ?? `turn-${Date.now()}`,
      turnId: userMessage?.turnId,
      userCell: userCell(userMessage),
      committedCells: [],
      activeCell: null,
      finalAnswerCell: null,
      status: userTurnIsStreaming ? "streaming" : "completed",
      startedAt: undefined,
    };
  }

  const rawBlocks = getContentBlocks(assistantMessage);
  const blocks = getPresentedContentBlocks(assistantMessage, rawBlocks);
  const presentedTerminalStatus = assistantMessage.terminalStatus
    ?? (blocks.some((block, index) => block !== rawBlocks[index]) ? "partial" : undefined);
  const heartbeatFlags = heartbeatTurnFlags(userMessage);
  const projection = projectTurn(blocks, {
    turnId: assistantMessage.turnId,
    isStreaming: assistantMessage.isStreaming,
    isThinkingStreaming: assistantMessage.isThinkingStreaming,
    terminalStatus: presentedTerminalStatus,
    turnError: assistantMessage.turnError,
    isHeartbeatAutomationTurn: heartbeatFlags.isHeartbeatAutomationTurn,
    isHeartbeatAutomationRequest: heartbeatFlags.isHeartbeatAutomationRequest,
  });
  const hasTypedActivity = blocks.some((block) => block.type === "tool_call" || block.type === "progress");
  const finalBlock = [...blocks].reverse().find(
    (block): block is Extract<ContentBlock, { type: "text" }> =>
      block.type === "text"
      && (isFinalAnswerBlock(block) || (hasTypedActivity && isLegacyTextBlock(block) && !block.source)),
  );
  const citations = resolveCitations(
    assistantMessage.citations,
    projection.finalAnswer,
    finalBlock?.providerRaw?.citations,
  );
  const imageProgress = blocks.filter(
    (block): block is Extract<ContentBlock, { type: "progress" }> =>
      block.type === "progress" && block.stage === "image_generation",
  );
  const records = blocks.flatMap((block) => block.type === "tool_call" ? [block.record] : []);
  const artifactOwners = new Map(records.filter((record) => record.artifactId).map((record) => [record.artifactId, record]));
  const toolImages = (assistantMessage.artifacts ?? []).flatMap((artifact) => {
    if (canonicalArtifactKind(artifact.kind, artifact.mediaType) !== "image" || artifact.source === "image_generation") return [];
    const owner = artifactOwners.get(artifact.artifactId);
    if (artifact.source !== "tool" && (!owner || owner.resultKind === "image_generation")) return [];
    if (artifact.source === "tool" && (!owner || artifact.toolCallId === owner.id)) return [artifact];
    return [{ ...artifact, source: "tool" as const, toolCallId: owner?.id || artifact.toolCallId,
      callSource: owner?.callSource || artifact.callSource, operation: owner?.name || artifact.operation }];
  });
  const toolImageIds = new Set(toolImages.map((artifact) => artifact.artifactId));
  const artifacts = (assistantMessage.artifacts ?? []).filter((artifact) => !toolImageIds.has(artifact.artifactId)
    && !(artifactOwners.has(artifact.artifactId) && isExecutionResultArtifact(artifactOwners.get(artifact.artifactId)!)));
  const imageTextSplit = splitAnswerAroundImageArtifact(
    blocks,
    projection.finalAnswer,
    imageProgress.length > 0,
    artifacts,
  );
  const hasAnswerProjection = Boolean(
    projection.finalAnswer.trim() || artifacts.length || imageProgress.length || projection.structuredOutput,
  );
  const finalAnswerCell: AssistantMarkdownCellState | null = hasAnswerProjection
    ? {
        kind: "assistant_markdown",
        id: `${assistantMessage.id}-final`,
        messageId: assistantMessage.id,
        markdownSource: projection.finalAnswer,
        markdownBeforeArtifacts: imageTextSplit.before,
        markdownAfterArtifacts: imageTextSplit.after,
        citations,
        phase: "final",
        copyable: Boolean(
          projection.finalAnswer.trim()
          || artifacts.length
          || imageProgress.length
          || projection.structuredOutput?.notificationMessage,
        ),
        isStreaming: Boolean(assistantMessage.isStreaming && !finalBlock),
        source: projection.finalAnswerSource === "reply"
          || projection.finalAnswerSource === "partial"
          ? projection.finalAnswerSource
          : "stream",
        attachments: assistantMessage.replyAttachments,
        artifacts,
        imageProgress,
        terminalStatus: presentedTerminalStatus,
        failureMessage: assistantMessage.failureMessage,
        failureRecoverable: assistantMessage.failureRecoverable,
        ...(projection.structuredOutput ? { structuredOutput: projection.structuredOutput } : {}),
        ...(projection.isSkippedCompletion ? { isSkippedCompletion: true } : {}),
        createdAt: assistantMessage.timestamp,
        ...(typeof assistantMessage.completedAt === "number" ? { completedAt: assistantMessage.completedAt } : {}),
      }
    : null;
  const activeCell = liveTail(blocks, assistantMessage, heartbeatFlags);
  const terminalFailure = assistantMessage.failureMessage?.trim();
  const failedProviderOperations = new Set(projection.activityItems.flatMap(item => {
    const progress = item.progress?.at(-1);
    return progress?.providerState === "failed" && progress.errorMessage?.trim() && progress.operationId
      ? [progress.operationId] : [];
  }));
  const lastActivity = projection.activityItems.at(-1);
  const lastProgress = lastActivity?.progress?.at(-1);
  const terminalRetry = !assistantMessage.isStreaming
    && (presentedTerminalStatus === "failed" || presentedTerminalStatus === "partial" && Boolean(terminalFailure))
    && isProviderStreamError(lastProgress) ? lastActivity : undefined;
  if (terminalRetry && lastProgress?.operationId) failedProviderOperations.add(lastProgress.operationId);
  // Pending text owns the same live Markdown view until its item is classified.
  // It is neither a committed answer nor confirmed process narration yet.
  const workActivity = projection.activityItems.filter((item, index) => {
    const progress = item.progress?.at(-1);
    const nextProgress = projection.activityItems[index + 1]?.progress?.at(-1);
    // A final provider failure replaces this request's transient reconnect row.
    // Earlier recovered requests and the original retry blocks remain intact.
    const replacedRetry = isProviderStreamError(progress) && (item === terminalRetry
      || progress?.operationId && failedProviderOperations.has(progress.operationId)
      || nextProgress?.providerState === "failed" && nextProgress.errorMessage?.trim()
        && nextProgress.operationId === progress?.operationId);
    return !replacedRetry && item.id !== activeCell?.id
      && !item.progress?.some((progress) => progress.stage === "image_generation");
  });
  const committedCells = processCells(
    workActivity,
    assistantMessage,
    workspaceRoot,
    toolImages,
  );
  if (finalAnswerCell) {
    const seenReviewIds = new Set<string>();
    const autoReviews: TurnDiagnosticsSummary["autoReviews"] = [];
    const hooks: TurnDiagnosticsSummary["hooks"] = [];
    const memoryCitations: TurnDiagnosticsSummary["memoryCitations"] = [];
    const seenMemoryIds = new Set<string>();
    const skills: TurnDiagnosticsSummary["skills"] = [];
    const seenSkills = new Set<string>();

    // Codex `autoReviewStats`: approved/denied auto-reviews that carry a
    // command (or execve argv) and a completed duration become command-history
    // entries; aborted/timed-out/in-progress reviews are not counted.
    const autoReviewCommands: AutoReviewStatsCommand[] = [];
    let autoReviewAcceptedCount = 0;
    let autoReviewRejectedCount = 0;
    let autoReviewTotalDurationMs = 0;
    const recordReview = (review: {
      id?: string;
      status?: string;
      risk_level?: string;
      rationale?: string;
      action?: GuardianAction;
      started_at_ms?: number;
      completed_at_ms?: number;
    }) => {
      const id = String(review.id || "").trim() || `review-${autoReviews.length}`;
      if (seenReviewIds.has(id)) return;
      seenReviewIds.add(id);
      autoReviews.push({
        id,
        status: String(review.status || "reviewed"),
        riskLevel: review.risk_level ? String(review.risk_level) : undefined,
        rationale: review.rationale ? String(review.rationale) : undefined,
      });
      if (
        (review.status === "approved" || review.status === "denied")
        && typeof review.started_at_ms === "number"
        && typeof review.completed_at_ms === "number"
        && review.completed_at_ms >= review.started_at_ms
      ) {
        const command = automaticApprovalReviewCommand(review.action);
        if (!command) return;
        const durationMs = Math.max(0, review.completed_at_ms - review.started_at_ms);
        if (review.status === "approved") autoReviewAcceptedCount += 1;
        else autoReviewRejectedCount += 1;
        autoReviewTotalDurationMs += durationMs;
        autoReviewCommands.push({
          command,
          decision: review.status === "approved" ? "accepted" : "rejected",
          durationMs,
          ...(review.rationale ? { rationale: review.rationale } : {}),
        });
      }
    };

    for (const cell of committedCells) {
      if (cell.kind === "guardian_review") {
        recordReview(cell.review);
      } else if (cell.kind === "activity") {
        for (const review of cell.automaticApprovalReviews ?? []) recordReview(review);
        if (cell.activityKind === "hook" || cell.hook) {
          const title = cell.hook?.title || cell.title || "Hook";
          const summary = cell.hook?.summary || cell.subtitle;
          const reason = cell.hook?.reason;
          const content = cell.hook?.content;
          const lowerSignal = `${cell.status} ${summary || ""} ${reason || ""}`.toLowerCase();
          const outcome = cell.hook?.outcome
            ?? (/\b(block|blocked|deny|denied|prevented)\b/.test(lowerSignal)
              ? "blocked"
              : /\b(stop|stopped|cancel|cancelled|canceled)\b/.test(lowerSignal)
                ? "stopped"
                : cell.status === "failed" || /\b(fail|failed|error)\b/.test(lowerSignal)
                  ? "failed"
                  : "completed");
          const outputs = cell.hook?.outputs?.length
            ? cell.hook.outputs
            : [
                ...(summary ? [{ kind: outcome === "blocked" ? "feedback" as const : "message" as const, text: summary }] : []),
                ...(reason ? [{ kind: outcome === "stopped" ? "stop_reason" as const : outcome === "failed" ? "error" as const : "feedback" as const, text: reason }] : []),
                ...(content && content !== summary ? [{ kind: "output" as const, text: content }] : []),
              ];
          hooks.push({
            title,
            summary,
            status: cell.status,
            eventName: cell.hook?.eventName || title,
            source: cell.hook?.source || cell.hook?.sourceLevel || "project",
            outcome,
            outputs,
          });
        }
        if (cell.activityKind === "skill" || cell.skill) {
          const skillName = cell.skill?.name || cell.title || "Skill";
          if (!seenSkills.has(skillName)) {
            seenSkills.add(skillName);
            skills.push({
              name: skillName,
              sourceLevel: cell.skill?.sourceLevel,
              triggerMode: cell.skill?.triggerMode,
            });
          }
        }
      } else if (cell.kind === "exec") {
        for (const review of cell.automaticApprovalReviews ?? []) recordReview(review);
      }
    }

    const collectStructuredMemoryCitation = (rawCitation: unknown) => {
      if (!rawCitation || typeof rawCitation !== "object" || Array.isArray(rawCitation)) return;
      const obj = rawCitation as {
        entries?: unknown;
        rollout_ids?: unknown;
        rolloutIds?: unknown;
      };
      const entries = Array.isArray(obj.entries) ? obj.entries : [];
      for (const rawEntry of entries) {
        if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
        const entry = rawEntry as {
          path?: unknown;
          line_start?: unknown;
          lineStart?: unknown;
          line_end?: unknown;
          lineEnd?: unknown;
          note?: unknown;
        };
        const path = typeof entry.path === "string" ? entry.path.trim() : "";
        if (!path) continue;
        const lineStart = typeof entry.line_start === "number" ? entry.line_start
          : typeof entry.lineStart === "number" ? entry.lineStart : undefined;
        const lineEnd = typeof entry.line_end === "number" ? entry.line_end
          : typeof entry.lineEnd === "number" ? entry.lineEnd : undefined;
        const rangeSuffix = lineStart && lineStart > 0
          ? `:${lineStart}${lineEnd && lineEnd > lineStart ? `-${lineEnd}` : ""}`
          : "";
        const title = `${path}${rangeSuffix}`;
        const memId = `mem-entry:${title}`;
        if (!seenMemoryIds.has(memId)) {
          seenMemoryIds.add(memId);
          memoryCitations.push({
            id: memId,
            title,
            detail: typeof entry.note === "string" && entry.note.trim() ? entry.note.trim() : undefined,
          });
        }
      }
      if (entries.length === 0) {
        const rawRolloutIds = Array.isArray(obj.rollout_ids)
          ? obj.rollout_ids
          : Array.isArray(obj.rolloutIds)
            ? obj.rolloutIds
            : [];
        for (const rawRolloutId of rawRolloutIds) {
          const rolloutId = typeof rawRolloutId === "string" ? rawRolloutId.trim() : "";
          if (!rolloutId) continue;
          const memId = `mem-rollout:${rolloutId}`;
          if (!seenMemoryIds.has(memId)) {
            seenMemoryIds.add(memId);
            memoryCitations.push({
              id: memId,
              title: rolloutId,
            });
          }
        }
      }
    };

    const msgExt = assistantMessage as unknown as { memory_citation?: unknown; memoryCitation?: unknown };
    collectStructuredMemoryCitation(msgExt.memory_citation ?? msgExt.memoryCitation);
    for (const block of blocks) {
      if (block.type === "text" && block.providerRaw && typeof block.providerRaw === "object") {
        const providerRaw = block.providerRaw as Record<string, unknown>;
        collectStructuredMemoryCitation(providerRaw.memory_citation ?? providerRaw.memoryCitation);
      }
    }
    const rawCitations = [
      ...(citations ?? []),
      ...(assistantMessage.citations ?? []),
    ];
    for (const citation of rawCitations) {
      const source = String(citation.source || "").trim().toLowerCase();
      const url = String(citation.url || "").trim().toLowerCase();
      const isExplicitMemoryCitation = url.startsWith("memory://") || source === "memory" || source === "memory_citation";
      if (isExplicitMemoryCitation) {
        const memId = String(citation.url || citation.title || `mem-cit-${memoryCitations.length}`);
        if (!seenMemoryIds.has(memId)) {
          seenMemoryIds.add(memId);
          memoryCitations.push({
            id: memId,
            title: citation.title || citation.url || "Memory",
            detail: citation.source || undefined,
          });
        }
      }
    }

    if (autoReviews.length > 0 || hooks.length > 0 || memoryCitations.length > 0 || skills.length > 0) {
      finalAnswerCell.turnDiagnostics = {
        autoReviews,
        autoReviewStats: autoReviewCommands.length > 0
          ? {
              acceptedCount: autoReviewAcceptedCount,
              rejectedCount: autoReviewRejectedCount,
              totalDurationMs: autoReviewTotalDurationMs,
              commands: autoReviewCommands,
            }
          : null,
        hooks,
        memoryCitations,
        skills,
      };
    }
  }
  if (terminalFailure && (assistantMessage.terminalStatus === "failed" || assistantMessage.terminalStatus === "partial")) {
    // Public failed provider progress is emitted only after retries finish,
    // immediately before this terminal result. Its localized message can differ
    // from the provider's original diagnostic, including for partial replies.
    const providerTerminal = ["api_error", "api", "auth", "billing", "blocked", "model",
      "provider_capability", "provider_protocol", "incomplete_tool_stream", "partial_stream_error", "partial_api_error"]
      .includes(assistantMessage.terminationReason ?? "");
    const providerFailure = [...projection.activityItems].reverse().find((item) =>
      item.progress?.some((progress) => progress.providerState === "failed"
        && progress.errorMessage?.trim() && (providerTerminal || terminalFailure === progress.errorMessage.trim())));
    const index = providerFailure ? committedCells.findIndex((cell) => cell.kind === "error" && cell.id === providerFailure.id) : -1;
    const existing = committedCells[index];
    if (existing?.kind === "error") {
      const detail = existing.rawError || existing.message;
      committedCells[index] = { ...existing, message: terminalFailure,
        title: assistantMessage.terminalStatus === "partial" ? translateApp("响应未完整结束") : translateApp("请求失败"),
        recoverable: assistantMessage.failureRecoverable ?? false,
        rawError: !terminalFailure.includes(detail.trim()) ? detail : undefined };
    }
  }
  if (
    (assistantMessage.terminalStatus === "failed"
      || (assistantMessage.terminalStatus === "partial" && Boolean(assistantMessage.failureMessage)))
    // A failed tool is a separate item. It cannot account for a later model
    // failure unless it carries that exact terminal message.
    && !committedCells.some((cell) => {
      const failure = assistantMessage.failureMessage?.trim();
      if (cell.kind === "error") return !failure || cell.message.trim() === failure;
      if (!failure) return false;
      if (cell.kind === "exec" && cell.status === "failed") return cell.stderrFull?.trim() === failure || cell.stdoutFull?.trim() === failure;
      return cell.kind === "activity" && cell.status === "failed" && (
        cell.progress?.errorMessage?.trim() === failure
        || cell.toolCallRecords?.some((record) => [record.userSummary, record.errorInfo?.user_message, record.errorInfo?.user_summary, getRecordOutputText(record)].some((text) => text?.trim() === failure))
      );
    })
    && !imageProgress.some((progress) => progress.status === "failed" && progress.errorMessage?.trim() === assistantMessage.failureMessage?.trim())
  ) {
    const error: ErrorCellState = {
      kind: "error",
      id: `error-${assistantMessage.id}`,
      title: assistantMessage.terminalStatus === "partial" ? translateApp("响应未完整结束") : translateApp("请求失败"),
      message: assistantMessage.failureMessage || assistantMessage.content || translateApp("Agent 运行失败。"),
      source: "agent",
      recoverable: assistantMessage.failureRecoverable ?? false,
      createdAt: assistantMessage.completedAt ?? assistantMessage.timestamp,
    };
    committedCells.push(error);
  }

  const turnStatus: ChatTurnState["status"] = assistantMessage.isStreaming
    ? "streaming"
    : presentedTerminalStatus === "failed"
      ? "failed"
      : presentedTerminalStatus === "partial"
        ? "partial"
        : presentedTerminalStatus === "interrupted"
          ? "interrupted"
          : "completed";
  const interruptedByThisClient = turnStatus === "interrupted"
    ? isTurnLocallyInterrupted(assistantMessage.turnId, assistantMessage.id)
    : undefined;

  const baseUserCell = userCell(userMessage);
  let projectedUserCell = baseUserCell;
  if (baseUserCell) {
    const promptHookCell = committedCells.find((cell): cell is ActivityCellState =>
      cell.kind === "activity"
      && Boolean(cell.activityKind === "hook" || cell.hook)
      && (
        /user[_\s-]?prompt[_\s-]?submit|prompt[_\s-]?submit/i.test(`${cell.hook?.eventName || ""} ${cell.hook?.title || ""} ${cell.title || ""}`)
        || cell.hook?.outcome === "blocked"
      ),
    );
    if (promptHookCell) {
      const hookOutcome = promptHookCell.hook?.outcome;
      const hookBlocked = hookOutcome === "blocked"
        || /\b(block|blocked|deny|denied|prevented)\b/i.test(`${promptHookCell.hook?.summary || ""} ${promptHookCell.hook?.reason || ""}`);
      const feedbackParts = [
        promptHookCell.hook?.reason,
        ...(promptHookCell.hook?.outputs ?? [])
          .filter((entry) => entry.kind === "feedback" || entry.kind === "stop_reason" || entry.kind === "message" || entry.kind === "error")
          .map((entry) => entry.text),
        promptHookCell.hook?.summary,
      ].map((part) => String(part || "").trim()).filter(Boolean);
      const hookFeedback = feedbackParts[0];
      if (hookBlocked || hookFeedback) {
        projectedUserCell = {
          ...baseUserCell,
          hookBlocked,
          hookFeedback,
          hookSource: promptHookCell.hook?.source || promptHookCell.hook?.sourceLevel,
        };
      }
    }
  }

  const turn: ChatTurnState = {
    asyncMessages: blocks.filter((block): block is Extract<ContentBlock, { type: "text" }> => block.type === "text" && block.delivery === "async" && block.status === "completed"),
    id: assistantMessage.id,
    resourceKey: {},
    toolPage: assistantMessage.toolPage,
    turnId: assistantMessage.turnId,
    userCell: projectedUserCell,
    committedCells: assistantMessage.toolPage?.remaining ? committedCells.filter((cell) => cell.kind !== "diff") : committedCells,
    activeCell,
    finalAnswerCell,
    guardianInterruption: projection.guardianInterruption ? {
      kind: "guardian_warning",
      id: `guardian-warning:${assistantMessage.id}`,
      latestDenial: projection.guardianInterruption.latestDenial,
      createdAt: assistantMessage.completedAt ?? assistantMessage.timestamp,
    } : undefined,
    hasPostFinalActivity: Boolean(projection.hasPostFinalActivity),
    hasCompletedFinalItem: Boolean(projection.hasCompletedFinalItem),
    ...(interruptedByThisClient !== undefined ? { interruptedByThisClient } : {}),
    status: turnStatus,
    startedAt: assistantMessage.runStartedAt,
    completedAt: assistantMessage.isStreaming
      ? undefined
      : assistantMessage.completedAt,
    durationMs: assistantMessage.durationMs,
    usage: assistantMessage.usage,
  };
  if (projection.userInputs?.length) {
    const workItems: TurnWorkItem[] = [];
    let segmentStart = 0;
    const workToolIds = new Set(workActivity.flatMap((item) => item.records?.map((record) => record.id) ?? []));
    const appendProcess = (segmentEnd: number | undefined, id: string) => {
      const items = workActivity.filter((item) => (item.segment ?? 0) >= segmentStart
        && (segmentEnd === undefined || (item.segment ?? 0) < segmentEnd));
      const toolIds = new Set(items.flatMap((item) => item.records?.map((record) => record.id) ?? []));
      const images = toolImages.filter((image) => image.toolCallId && workToolIds.has(image.toolCallId)
        ? toolIds.has(image.toolCallId) : segmentEnd === undefined);
      const cells = processCells(items, assistantMessage, workspaceRoot, images).filter((cell) => cell.kind !== "diff");
      if (segmentEnd === undefined) cells.push(...committedCells.filter((cell): cell is ErrorCellState => cell.kind === "error"
        && !cells.some((item) => item.id === cell.id)
        && !workItems.some((item) => item.kind === "process" && item.cells.some((existing) => existing.id === cell.id))));
      if (cells.length) workItems.push({ kind: "process", id, cells });
    };
    for (const input of projection.userInputs) {
      appendProcess(input.segment, `before-input:${input.userMessageId}`);
      const message = inputMessages.get(input.userMessageId);
      const cell = userCell(message ?? null);
      if (cell) workItems.push({ kind: "user", id: input.userMessageId, cell });
      segmentStart = input.segment;
    }
    appendProcess(undefined, `after-input:${projection.userInputs.at(-1)!.userMessageId}`);
    turn.workItems = workItems;
  }
  return applyAuthoritativeTurnDiff([turn], assistantMessage.turnDiff)[0];
}

function splitAnswerAroundImageArtifact(
  blocks: ContentBlock[],
  fullAnswer: string,
  hasImageProgress: boolean,
  artifacts: ChatMessage["artifacts"],
): { before: string; after: string } {
  const anchoredOffset = artifacts
    .filter((artifact) => canonicalArtifactKind(artifact.kind, artifact.mediaType) === "image")
    .map((artifact) => artifact.textOffset)
    .filter((offset): offset is number => typeof offset === "number" && Number.isFinite(offset))
    .sort((left, right) => left - right)[0];
  if (anchoredOffset !== undefined) {
    const offset = Math.max(0, Math.min(fullAnswer.length, Math.trunc(anchoredOffset)));
    return {
      before: fullAnswer.slice(0, offset),
      after: fullAnswer.slice(offset),
    };
  }
  if (!hasImageProgress) return { before: fullAnswer, after: "" };
  const progressIndex = blocks.findIndex((block) => block.type === "progress" && block.stage === "image_generation");
  if (progressIndex < 0) return { before: fullAnswer, after: "" };
  const answerBlocks = blocks.filter(
    (block): block is Extract<ContentBlock, { type: "text" }> =>
      block.type === "text" && isFinalAnswerBlock(block),
  );
  const before = answerBlocks
    .filter((block) => {
      const blockIndex = blocks.indexOf(block);
      return blockIndex < progressIndex;
    })
    .map((block) => block.content)
    .join("");
  const after = answerBlocks
    .filter((block) => {
      const blockIndex = blocks.indexOf(block);
      return blockIndex > progressIndex;
    })
    .map((block) => block.content)
    .join("");
  if (before && after) return { before, after };

  // Older transcripts persisted the completed provider text as one merged
  // block before the image progress block, so block ordering alone places the
  // artifact after the completion sentence. The Images adapter owns this
  // fixed completion copy, which makes it a safe compatibility anchor for
  // artifacts written before durable textOffset support existed.
  if (artifacts.some((artifact) => canonicalArtifactKind(artifact.kind, artifact.mediaType) === "image")) {
    const legacyCompletion = "图像已经为你生成好了。";
    const legacyCompletionOffset = fullAnswer.lastIndexOf(legacyCompletion);
    if (legacyCompletionOffset > 0) {
      return {
        before: fullAnswer.slice(0, legacyCompletionOffset),
        after: fullAnswer.slice(legacyCompletionOffset),
      };
    }
  }

  return before || after ? { before, after } : { before: fullAnswer, after: "" };
}

// Message state is immutable in the Zustand chat store. Keep the same
// projection object for unchanged historical message identities so a live
// token delta only re-renders the active turn. This follows the keyed message
// memoization used by MiniCode transcript views without introducing a second
// display protocol or changing the turn shape.
type TurnCacheEntry = {
  userMessage: ChatMessage | null;
  assistantMessage: ChatMessage | null;
  isStreaming: boolean;
  workspaceRoot: string;
  turn: ChatTurnState;
  inputMessages: ChatMessage[];
};

const EMPTY_INPUT_MESSAGES: ReadonlyMap<string, ChatMessage> = new Map();
type InputReferenceBlock = Extract<ContentBlock, { type: "user_input" }>;
const inputReferences = new WeakMap<ChatMessage, InputReferenceBlock[]>();

const inputReferencesForMessage = (message: ChatMessage): InputReferenceBlock[] => {
  const cached = inputReferences.get(message);
  if (cached) return cached;
  const update = streamingMessageUpdate(message);
  // Store receipts describe text/thinking/progress/tool changes only. Their
  // user-input references retain the same identities as the projected base.
  const references = update ? inputReferencesForMessage(update.base)
    : getContentBlocks(message).filter((block): block is InputReferenceBlock => block.type === "user_input");
  inputReferences.set(message, references);
  return references;
};

const referencedInputMessages = (messages: ChatMessage[]): Map<string, ChatMessage> => {
  const ids = new Set(messages.flatMap((message) => message.role === "assistant"
    ? inputReferencesForMessage(message).map((block) => block.userMessageId) : []));
  return new Map(messages.filter((message) => message.role === "user" && ids.has(message.id)).map((message) => [message.id, message]));
};

const turnProjectionCache = new WeakMap<object, TurnCacheEntry[]>();
const cellPositions = new WeakMap<CommittedCellState[], Map<string, number>>();

function positionsForCells(cells: CommittedCellState[]): Map<string, number> {
  let positions = cellPositions.get(cells);
  if (!positions) {
    positions = new Map();
    cells.forEach((cell, index) => positions!.set(cell.id, positions!.has(cell.id) ? -1 : index));
    cellPositions.set(cells, positions);
  }
  return positions;
}

function updateTurnCells(base: ChatTurnState, message: ChatMessage): ChatTurnState | null {
  const update = streamingMessageUpdate(message)!;
  if (
    base.hasPostFinalActivity
    || Boolean(base.finalAnswerCell)
    || (base.activeCell?.kind === "streaming_assistant_tail"
      && isExplicitFinalAnswerSource(base.activeCell.source)
      && Array.from(update.changes.keys()).some((blockIndex) => {
        const changed = message.blocks?.[blockIndex];
        return !(changed?.type === "text" && changed.delivery !== "async" && isExplicitFinalAnswerSource(changed.source));
      }))
  ) {
    return null;
  }
  const positions = positionsForCells(base.committedCells);
  let committedCells = base.committedCells;
  let activeCell = base.activeCell;
  let resourceKey = base.resourceKey;
  const replacements = new Map<string, CommittedCellState>();
  const replaceCell = (index: number, cell: CommittedCellState) => {
    if (committedCells === base.committedCells) committedCells = committedCells.slice();
    committedCells[index] = cell;
    replacements.set(cell.id, cell);
  };
  for (const [blockIndex, kind] of update.changes) {
    const block = message.blocks![blockIndex];
    if (kind === "thinking" && block.type === "thinking") {
      const index = positions.get(`thinking-${blockIndex}`);
      if (index === -1) return null;
      if (index !== undefined) replaceCell(index, { ...base.committedCells[index], content: block.content } as ThinkingCellState);
    } else if (kind === "progress" && block.type === "progress") {
      if (codeModeToolKind(block.toolName)) continue;
      // Several retry facts can project into one stable stream-error row.
      if (isProviderStreamError(block) || isAgentWaitTool(block.toolName)) return null;
      const index = positions.get(block.id);
      if (index === -1) return null;
      if (index === undefined && block.status === "failed" && block.errorMessage?.trim()) return null;
      if (index !== undefined) {
        const previous = base.committedCells[index];
        if (previous.kind !== "activity") return null;
        replaceCell(index, { ...activityCell(projectProgressBlock(block), message), segment: previous.segment, segmentClosed: previous.segmentClosed });
      }
    } else if ((kind === "tool_output" || kind === "tool") && block.type === "tool_call") {
      if (codeModeToolKind(block.record) || isAgentWaitTool(block.record.name)) return null;
      // The single-index path cannot update one-to-many action cells.
      if ((block.record.commandActions?.length ?? 0) > 1) return null;
      const index = positions.get(block.record.id);
      // Collaboration may project several rows, and file changes own an
      // aggregate diff. Those use the full projection with its grouping rules.
      if (index === undefined || index < 0) return null;
      const previous = base.committedCells[index];
      if (previous.kind !== "activity" && previous.kind !== "exec") return null;
      // Images belong to the current message's tool ownership projection.
      // A result/stdout update must rebuild that projection, including images
      // that were added or removed since the previously rendered tool cell.
      if (previous.artifacts?.length || message.artifacts?.some((artifact) =>
        artifact.source !== "image_generation" && canonicalArtifactKind(artifact.kind, artifact.mediaType) === "image"
        && (artifact.toolCallId === block.record.id || artifact.artifactId === block.record.artifactId))) return null;
      const item = { ...projectToolBlock(block, previous.segment ?? 0), segmentClosed: previous.segmentClosed };
      const projected = projectProcessItem(item, message);
      if (projected.diff || projected.cells.length !== 1 || projected.cells[0].id !== previous.id) return null;
      replaceCell(index, projected.cells[0]);
      if (kind === "tool" && !shallow(knownFilePathsForCell(previous), knownFilePathsForCell(projected.cells[0]))) resourceKey = {};
    } else if (kind === "text" && block.type === "text") {
      if (block.delivery === "async") return null;
      if (!message.isStreaming || message.terminalStatus) return null;
      const index = positions.get(block.itemId || "");
      if (index === -1) return null;
      if (index !== undefined) {
        if (base.committedCells[index].kind !== "thinking") return null;
        replaceCell(index, { ...base.committedCells[index], content: block.content } as ThinkingCellState);
        continue;
      }
      // The active item is still streaming, so the completed-answer predicate
      // cannot identify it. Its receipt preserves the item/source and topology;
      // update that tail without walking every completed tool in the turn.
      if (base.activeCell?.kind !== "streaming_assistant_tail"
        || base.activeCell.id !== (block.itemId || `${message.id}-live-answer`)
        || base.activeCell.source !== block.source) return null;
      const nextActiveCell = liveTail([block], message, heartbeatTurnFlags(base.userCell));
      // Never retain a stale activeCell via `?? activeCell`; fall back to full
      // buildTurn so settled/empty/finalAnswerCell transitions project accurately.
      if (!nextActiveCell) return null;
      activeCell = nextActiveCell;
    } else {
      return null;
    }
  }
  cellPositions.set(committedCells, positions);
  // Admitted input divides one physical turn into ordered process sections.
  // Text tails retain those sections; a changed receipt replaces its cell in
  // both views without projecting every completed tool again.
  const workItems = replacements.size ? base.workItems?.map((item) => {
    if (item.kind === "user") return item;
    let cells = item.cells;
    item.cells.forEach((cell, index) => {
      const replacement = replacements.get(cell.id);
      if (!replacement) return;
      if (cells === item.cells) cells = cells.slice();
      cells[index] = replacement;
    });
    return cells === item.cells ? item : { ...item, cells };
  }) : base.workItems;
  return { ...base, committedCells, activeCell, resourceKey, workItems };
}

function buildTurnMemoized(
  userMessage: ChatMessage | null,
  assistantMessage: ChatMessage | null,
  isStreaming: boolean,
  workspaceRoot: string,
  inputMessages: ReadonlyMap<string, ChatMessage> = EMPTY_INPUT_MESSAGES,
): ChatTurnState {
  const references = assistantMessage ? inputReferencesForMessage(assistantMessage) : [];
  const inputRows = references.flatMap((block) => inputMessages.has(block.userMessageId)
    ? [inputMessages.get(block.userMessageId)!] : []);
  const anchor = (assistantMessage ?? userMessage) as object | null;
  if (anchor) {
    const entries = turnProjectionCache.get(anchor) ?? [];
    const cached = entries.find(
      (entry) => entry.userMessage === userMessage
        && entry.assistantMessage === assistantMessage
        && entry.isStreaming === isStreaming
        && entry.workspaceRoot === workspaceRoot
        && entry.inputMessages.length === inputRows.length
        && entry.inputMessages.every((message, index) => message === inputRows[index]),
    );
    if (cached) return cached.turn;
    const update = assistantMessage && streamingMessageUpdate(assistantMessage);
    const incremental = update && assistantMessage && isStreaming
      ? updateTurnCells(buildTurnMemoized(userMessage, update.base, isStreaming, workspaceRoot, inputMessages), assistantMessage)
      : null;
    const turn = incremental ?? buildTurn(userMessage, assistantMessage, workspaceRoot, isStreaming && !assistantMessage, inputMessages);
    if (turn.status === "streaming" && !isStreaming) turn.status = "completed";
    entries.push({ userMessage, assistantMessage, isStreaming, workspaceRoot, turn, inputMessages: inputRows });
    // A message normally has at most two states (live and settled). Bound the
    // cache defensively if a caller toggles streaming repeatedly.
    if (entries.length > 3) entries.splice(0, entries.length - 3);
    turnProjectionCache.set(anchor, entries);
    // The cached turn now owns this result. The next receipt starts here,
    // rather than replaying every changed tool since the start of the turn.
    if (assistantMessage) acknowledgeMessageUpdate(assistantMessage);
    return turn;
  }
  return buildTurn(userMessage, assistantMessage, workspaceRoot, isStreaming && !assistantMessage, inputMessages);
}

const statusNotice = (message: ChatMessage): StatusNoticeCellState | ContextCompactionCellState => {
  const compaction = message.blocks?.find(block => block.type === "process" && block.itemKind === "context_compaction");
  if (compaction?.type === "process") return { kind: "context_compaction", id: compaction.id,
    status: compaction.status === "running" ? "running" : compaction.status === "interrupted" ? "interrupted" : "completed",
    source: compaction.source, createdAt: compaction.startedAt ?? compaction.timestamp, completedAt: compaction.finishedAt };
  const noticeKind: StatusNoticeCellState["noticeKind"] = message.id.startsWith("model-changed-")
    ? "model_changed"
    : message.id.startsWith("personality-changed-")
      ? "personality_changed"
      : message.id.startsWith("model-rerouted-")
        ? "model_rerouted"
        : message.id.startsWith("reasoning-effort-changed-")
          ? "reasoning_effort_changed"
          : message.id.startsWith("strict-review-")
            ? "strict_review"
            : message.id.startsWith("forked-from-")
              ? "forked_from_conversation"
              : undefined;
  const noticeTooltip = noticeKind === "model_changed"
    ? formatSourceMessage(getAppLocale(), {
        id: "localConversation.modelChanged.warning.tooltip",
        defaultMessage: "Switching models mid-chat may affect response quality and compact context",
      })
    : undefined;
  return {
  kind: "status_notice",
  id: `notice-${message.id}`,
  tone: message.failureMessage ? "danger" : "info",
  title: message.systemNoticeTitle || (message.failureMessage ? translateApp("运行失败") : translateApp("系统通知")),
  message: message.content || message.failureMessage || undefined,
  ...(noticeKind ? { noticeKind } : {}),
  ...(noticeTooltip ? { tooltip: noticeTooltip } : {}),
  processing: message.systemNoticeProcessing,
  createdAt: message.timestamp,
  };
};

const isQuietSystemNotice = (message: ChatMessage): boolean =>
  message.role === "system" && message.id === "system-guidelines-updated";

const isHiddenTimelineMessage = (message: ChatMessage): boolean =>
  message.queueState === "queued" || isQuietSystemNotice(message)
  || (message.realtimeItem != null && message.realtimeItem.type !== "transcriptSegment");

const realtimeTranscriptTurn = (message: ChatMessage, workspaceRoot: string): ChatTurnState => {
  if (message.role === "user") return buildTurnMemoized(message, null, false, workspaceRoot);
  return {
    id: message.id, userCell: null, committedCells: [], activeCell: null,
    finalAnswerCell: { kind: "assistant_markdown", id: message.id, messageId: message.id,
      markdownSource: message.content, phase: "final", copyable: true,
      isStreaming: !message.realtimeCompleted, createdAt: message.timestamp },
    status: message.realtimeCompleted ? "completed" : "streaming", startedAt: message.timestamp,
  };
};

type TurnSource = {
  kind: "user" | "assistant" | "system" | "realtime";
  messageIndex: number;
  assistantIndex?: number;
  isLatestVisible?: boolean;
};
type TurnGrouping = {
  sources: TurnSource[];
  turnIndices: Map<number, number>;
  inputMessages: ReadonlyMap<string, ChatMessage>;
};
const turnGroupings = new WeakMap<object, Map<number, TurnGrouping>>();
const turnWindows = new WeakMap<ChatMessage[], Array<{
  windowStart: number;
  isStreaming: boolean;
  workspaceRoot: string;
  turns: ChatTurnState[];
}>>();

function groupingForMessages(messages: ChatMessage[], windowStart: number): TurnGrouping {
  const topology = messageTopologyKey(messages);
  const windows = turnGroupings.get(topology) ?? new Map<number, TurnGrouping>();
  const cached = windows.get(windowStart);
  if (cached) return cached;
  const selected = windowStart ? messages.slice(windowStart) : messages;
  const inputMessages = referencedInputMessages(selected);
  const rows = selected.map((message, index) => ({ message, index: windowStart + index }))
    .filter(({ message }) => !inputMessages.has(message.id));
  const sources: TurnSource[] = [];
  const turnIndices = new Map<number, number>();
  const appendSource = (source: TurnSource) => {
    turnIndices.set(source.messageIndex, sources.length);
    if (source.assistantIndex !== undefined) turnIndices.set(source.assistantIndex, sources.length);
    sources.push(source);
  };
  let latestVisibleIndex = rows.length - 1;
  while (latestVisibleIndex >= 0 && isHiddenTimelineMessage(rows[latestVisibleIndex].message)) latestVisibleIndex -= 1;
  let index = 0;
  while (index < rows.length) {
    const { message, index: messageIndex } = rows[index];
    if (isHiddenTimelineMessage(message)) {
      index += 1;
      continue;
    }
    if (message.realtimeItem?.type === "transcriptSegment") {
      appendSource({ kind: "realtime", messageIndex });
      index += 1;
      continue;
    }
    if (message.role === "user") {
      const nextMessage = rows[index + 1]?.message;
      const assistant = nextMessage?.role === "assistant" && !nextMessage.realtimeItem && !isHiddenTimelineMessage(nextMessage)
        ? nextMessage
        : null;
      appendSource({ kind: "user", messageIndex,
        assistantIndex: assistant ? rows[index + 1].index : undefined,
        isLatestVisible: index === latestVisibleIndex });
      index += assistant ? 2 : 1;
      continue;
    }
    if (message.role === "assistant" || message.role === "system") {
      appendSource({ kind: message.role, messageIndex });
    }
    index += 1;
  }
  const grouping = { sources, turnIndices, inputMessages };
  windows.set(windowStart, grouping);
  turnGroupings.set(topology, windows);
  return grouping;
}

function projectGroupedTurn(
  messages: ChatMessage[],
  source: TurnSource,
  isStreaming: boolean,
  workspaceRoot: string,
  inputMessages: ReadonlyMap<string, ChatMessage>,
): ChatTurnState {
  const message = messages[source.messageIndex];
  if (source.kind === "realtime") return realtimeTranscriptTurn(message, workspaceRoot);
  if (source.kind === "user") {
    const assistant = source.assistantIndex === undefined ? null : messages[source.assistantIndex];
    const turnOwnsLiveStream = Boolean(isStreaming && (assistant
      ? assistant.isStreaming || assistant.isThinkingStreaming
      : source.isLatestVisible && !message.queueState && !message.steeredIntoMessageId));
    return buildTurnMemoized(message, assistant, turnOwnsLiveStream, workspaceRoot, inputMessages);
  }
  if (source.kind === "assistant") return buildTurnMemoized(null, message,
    Boolean(isStreaming && (message.isStreaming || message.isThinkingStreaming)), workspaceRoot, inputMessages);
  return {
    id: `notice-${message.id}`, userCell: null, committedCells: [statusNotice(message)],
    activeCell: null, finalAnswerCell: null, status: "completed", startedAt: message.timestamp,
  };
}

function projectMessageWindow(
  messages: ChatMessage[],
  windowStart: number,
  isStreaming: boolean,
  workspaceRoot: string,
): ChatTurnState[] {
  const entries = turnWindows.get(messages) ?? [];
  const cached = entries.find((entry) => entry.windowStart === windowStart
    && entry.isStreaming === isStreaming && entry.workspaceRoot === workspaceRoot);
  if (cached) return cached.turns;
  const grouping = groupingForMessages(messages, windowStart);
  const update = messageCollectionUpdate(messages);
  let turns: ChatTurnState[];
  if (update) {
    // Start from this receipt's stable source, never another consumer's latest
    // result. Skipped and older snapshots therefore keep their exact content.
    const base = projectMessageWindow(update.base, windowStart, isStreaming, workspaceRoot);
    turns = base;
    const affected = new Set<number>();
    for (const index of update.indices) {
      const turnIndex = grouping.turnIndices.get(index);
      if (turnIndex !== undefined) affected.add(turnIndex);
    }
    for (const index of affected) {
      const turn = projectGroupedTurn(messages, grouping.sources[index], isStreaming, workspaceRoot, grouping.inputMessages);
      if (turn === turns[index]) continue;
      if (turns === base) turns = base.slice();
      turns[index] = turn;
    }
  } else {
    turns = grouping.sources.map((source) => projectGroupedTurn(messages, source, isStreaming, workspaceRoot, grouping.inputMessages));
  }
  entries.push({ windowStart, isStreaming, workspaceRoot, turns });
  turnWindows.set(messages, entries);
  return turns;
}

export function projectMessagesToTurns(messages: ChatMessage[], isStreaming: boolean, workspaceRoot = ""): ChatTurnState[] {
  return projectMessageWindow(messages, 0, isStreaming, workspaceRoot);
}

const projectedTurnStarts = (messages: ChatMessage[]): number[] =>
  groupingForMessages(messages, 0).sources.map((source) => source.messageIndex);

export interface RecentTurnProjectionCache {
  cacheKey: string;
  recentTurnLimit: number;
  messageCount: number;
  sourceMessages: ChatMessage[] | null;
  topologyKey: object | null;
  windowStart: number;
  totalTurnCount: number;
}

export const createRecentTurnProjectionCache = (): RecentTurnProjectionCache => ({
  cacheKey: "",
  recentTurnLimit: 0,
  messageCount: 0,
  sourceMessages: null,
  topologyKey: null,
  windowStart: 0,
  totalTurnCount: 0,
});

const canReuseRecentTurnProjection = (
  cache: RecentTurnProjectionCache,
  messages: ChatMessage[],
  isStreaming: boolean,
  recentTurnLimit: number,
  cacheKey: string,
): boolean => {
  if (
    cache.cacheKey !== cacheKey
    || cache.recentTurnLimit !== recentTurnLimit
    || cache.totalTurnCount <= recentTurnLimit
    || cache.messageCount !== messages.length
    || cache.windowStart < 0
    || cache.windowStart >= messages.length
  ) return false;
  if (cache.sourceMessages === messages) return true;
  return cache.topologyKey === messageTopologyKey(messages);
};

export function projectRecentMessagesToTurns(
  messages: ChatMessage[],
  isStreaming: boolean,
  recentTurnLimit: number,
  cache?: RecentTurnProjectionCache,
  cacheKey = "",
  workspaceRoot = "",
): { turns: ChatTurnState[]; hiddenTurnCount: number; totalTurnCount: number } {
  const limit = Math.max(0, Math.floor(recentTurnLimit));
  if (cache && limit > 0 && canReuseRecentTurnProjection(
    cache,
    messages,
    isStreaming,
    limit,
    cacheKey,
  )) {
    cache.sourceMessages = messages;
    const hiddenTurnCount = cache.totalTurnCount - limit;
    return {
      turns: projectMessageWindow(messages, cache.windowStart, isStreaming, workspaceRoot),
      hiddenTurnCount,
      totalTurnCount: cache.totalTurnCount,
    };
  }

  const starts = projectedTurnStarts(messages);
  const totalTurnCount = starts.length;
  if (!limit || totalTurnCount <= limit) {
    if (cache) Object.assign(cache, createRecentTurnProjectionCache(), {
      cacheKey,
      recentTurnLimit: limit,
      messageCount: messages.length,
      sourceMessages: messages,
      topologyKey: messageTopologyKey(messages),
      totalTurnCount,
    });
    return {
      turns: projectMessagesToTurns(messages, isStreaming, workspaceRoot),
      hiddenTurnCount: 0,
      totalTurnCount,
    };
  }
  const hiddenTurnCount = totalTurnCount - limit;
  const windowStart = starts[hiddenTurnCount] ?? 0;
  if (cache) Object.assign(cache, {
    cacheKey,
    recentTurnLimit: limit,
    messageCount: messages.length,
    sourceMessages: messages,
    topologyKey: messageTopologyKey(messages),
    windowStart,
    totalTurnCount,
  });
  return {
    turns: projectMessageWindow(messages, windowStart, isStreaming, workspaceRoot),
    hiddenTurnCount,
    totalTurnCount,
  };
}
