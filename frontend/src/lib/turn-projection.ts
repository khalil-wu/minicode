import type { ContentBlock } from "../stores/types";
import type { GuardianAssessment } from "../protocol/guardian-types";
import type { StructuredTurnError } from "../chat/turn-error-registry";
import { projectSourceAssistantOutput, type HeartbeatStructuredOutput } from "./source-assistant-text";
import {
  isCompletedAgentMessageBlock,
  isCompletedFinalAnswerItemBlock,
  isExplicitFinalAnswerSource,
  isFinalAnswerBlock,
  isLegacyTextBlock,
} from "./content-blocks";
import { codeModeToolKind, isImageViewToolRecord, isTerminalToolCallStatus, isToolCallExecuting, type ToolCallRecord } from "./tool-call-reducer";
import { isBrowserScreenshotRecord } from "./artifact-projection";
import { isProviderRequestProgress, isProviderStreamError, providerProgressLabel, providerRetryCounter } from "./provider-progress";
import { commandActionKind, isAgentSpawnTool, isAgentWaitRecord, isAgentWaitTool, isHiddenAgentWaitRecord, readableRecordLabel, taskResultAgentIds } from "../chat/cells/activity-cell-helpers";
import {
  isProviderReasoning,
  isProviderReasoningSummary,
  isTransientProviderReasoning,
  providerReasoningType,
} from "./provider-reasoning";

export type TurnActivityKind =
  | "reasoning"
  | "planning"
  | "processNote"
  | "providerReasoning"
  | "agentMessage"
  | "webSearch"
  | "workspaceSearch"
  | "workspaceList"
  | "fileRead"
  | "commandExecution"
  | "fileChange"
  | "mcpToolCall"
  | "browser"
  | "genericTool"
  | "skill"
  | "hook"
  | "guardianReview"
  | "contextCompaction"
  | "progress";

export type TurnActivityStatus =
  | "running"
  | "completed"
  | "failed"
  | "blocked"
  | "pending"
  | "partial"
  | "timeout"
  | "cancelled"
  | "info";

export interface TurnActivityItem {
  id: string;
  kind: TurnActivityKind;
  blocks: ContentBlock[];
  status: TurnActivityStatus;
  content?: string;
  source?: string;
  phase?: string;
  providerReasoningType?: string;
  /** Legacy/untyped thinking is user-visible but intentionally collapsed. */
  collapsible?: boolean;
  itemKind?: string;
  review?: import("../protocol/guardian-types").GuardianAssessment;
  automaticApprovalReviews?: import("../protocol/guardian-types").GuardianAssessment[];
  guardianPatchFiles?: string[];
  records?: ToolCallRecord[];
  progress?: Extract<ContentBlock, { type: "progress" }>[];
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
  skillName?: string;
  triggerMode?: string;
  sourceLevel?: string;
  reason?: string;
  tokenEstimate?: number;
  title?: string;
  summary?: string;
  hasFailure: boolean;
  hasPendingUserAction: boolean;
  /** Semantic work segment. Invisible commentary/reasoning/final-answer
   * boundaries advance this value without becoming transcript cells. */
  segment?: number;
  /** True once a later semantic boundary has closed this segment. */
  segmentClosed?: boolean;
}

export interface TurnProjection {
  activityItems: TurnActivityItem[];
  guardianInterruption?: { latestDenial?: GuardianAssessment };
  /** User input items split activity while retaining the physical turn. */
  userInputs?: Array<{ userMessageId: string; segment: number }>;
  finalAnswer: string;
  finalAnswerSource?: string;
  status: "streaming" | "completed" | "partial" | "failed" | "interrupted" | "empty";
  durationMs: number;
  hasFailure: boolean;
  hasPendingUserAction: boolean;
  hasPostFinalActivity?: boolean;
  hasCompletedFinalItem?: boolean;
  structuredOutput?: HeartbeatStructuredOutput | null;
  isSkippedCompletion?: boolean;
}

export interface ProjectTurnOptions {
  turnId?: string;
  isStreaming?: boolean;
  isThinkingStreaming?: boolean;
  terminalStatus?: "completed" | "partial" | "failed" | "interrupted";
  turnError?: StructuredTurnError;
  includeHiddenActivity?: boolean;
  isHeartbeatAutomationTurn?: boolean;
  isHeartbeatAutomationRequest?: boolean;
}

const ACTIVITY_KINDS = new Set<TurnActivityKind>([
  "reasoning",
  "planning",
  "processNote",
  "providerReasoning",
  "agentMessage",
  "webSearch",
  "workspaceSearch",
  "workspaceList",
  "fileRead",
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "browser",
  "genericTool",
  "skill",
  "hook",
  "guardianReview",
  "contextCompaction",
  "progress",
]);

const toolStatus = (record: ToolCallRecord): TurnActivityStatus => {
  if (record.status === "success") return "completed";
  if (!isTerminalToolCallStatus(record.status)) return record.commandPresentation || isToolCallExecuting(record) ? "running" : "pending";
  return record.status;
};

export const activityStatusFromToolRecords = (records: ToolCallRecord[]): TurnActivityStatus => {
  if (records.some(record => !isTerminalToolCallStatus(record.status) && record.commandPresentation || isToolCallExecuting(record))) return "running";
  if (records.some((record) => !isTerminalToolCallStatus(record.status))) return "pending";
  if (records.some((record) => record.status === "failed")) return "failed";
  if (records.some((record) => record.status === "timeout")) return "timeout";
  if (records.some((record) => record.status === "blocked")) return "blocked";
  if (records.some((record) => record.status === "cancelled")) return "cancelled";
  if (records.some((record) => record.status === "partial")) return "partial";
  return "completed";
};

/**
 * Canonical MiniCode tool-to-timeline classification.
 *
 * Every projection path, including persisted multi-record envelopes, must use
 * this function.  Rendering code must never reinterpret resultKind or stale
 * activityKind metadata independently.
 */
export const activityKindFromToolRecord = (record: ToolCallRecord): TurnActivityKind => {
  if (record.streamingAnnouncement) return "genericTool";
  if (record.mcpSource) return "mcpToolCall";
  if (record.commandPresentation && record.executionStartedAt == null && isTerminalToolCallStatus(record.status)) return "commandExecution";
  const declared = String(record.activityKind || "").trim();
  const name = String(record.name || "").trim().toLowerCase();
  if (isAgentWaitRecord(record)) return "genericTool";
  // A screenshot is a first-class browser result.  Persisted records from
  // before the browser lane was introduced can retain an unrelated activity
  // declaration (for example `fileRead`) even though the result carries
  // browser screenshot evidence.  Let the evidence repair that stale label
  // before honoring the old declaration; otherwise the image may be visible
  // while the timeline still presents it as the wrong operation.
  if (isBrowserScreenshotRecord(record)) return "browser";
  if (record.commandActions?.length) return commandActionKind(record.commandActions);
  // list_files historically arrived with the broad workspaceSearch metadata.
  // The operation name is the canonical discriminator for this one built-in,
  // so it must win before the broad declaration is accepted.
  if (name === "list_files" || name === "ls") return "workspaceList";
  // Monitoring an existing process is not executing a new shell command,
  // except interactive stdin injection (`monitor(action="write_stdin")`) which
  // projects onto the command execution lane with terminal interactions.
  if (name === "monitor") {
    const action = String(record.args?.action || "").trim().toLowerCase();
    if (action === "write_stdin" || Boolean(record.terminalInteractions?.length)) {
      return "commandExecution";
    }
    return "genericTool";
  }
  if (declared && declared !== "genericTool" && ACTIVITY_KINDS.has(declared as TurnActivityKind)) {
    return declared as TurnActivityKind;
  }

  // Result metadata is the authoritative completion-side classification when
  // an older stream omitted activity_kind on tool_call and supplied it only on
  // tool_result. Normalize that one canonical shape here so the UI does not
  // fall back to a generic disclosure row after the result commits.
  const resultKind = String(record.resultKind || "").trim().toLowerCase();
  if (resultKind === "file") {
    if (name === "list_files" || name === "ls") return "workspaceList";
    if (["grep_files", "glob_files", "search_files"].includes(name)) return "workspaceSearch";
    return "fileRead";
  }
  if (resultKind === "edit") return "fileChange";
  if (resultKind === "command") return "commandExecution";
  if (resultKind === "web" || resultKind === "search") return "webSearch";
  if (resultKind === "browser" || resultKind === "preview") return "browser";

  // These are MiniCode's canonical built-in tool names. Older event streams
  // may omit both projection fields, but the exact name still identifies the
  // same built-in lifecycle and must not degrade into a generic row.
  if (["read_file", "read_artifact", "read"].includes(name)) return "fileRead";
  if (["grep_files", "glob_files", "search_files", "grep", "glob"].includes(name)) return "workspaceSearch";
  if (["web_fetch", "webfetch", "web_search", "websearch", "web__run", "web.run", "open_page", "find_in_page"].includes(name)) return "webSearch";
  if (["browser_control", "browser", "computer"].includes(name)) return "browser";
  if (["run_command", "exec_command", "shell_command", "bash", "write_stdin", "commandexecution"].includes(name)) return "commandExecution";
  if (["write_file", "edit_file", "apply_patch", "filechange", "edit", "write", "multiedit", "notebookedit"].includes(name)) return "fileChange";
  if (name === "mcptoolcall") return "mcpToolCall";
  return "genericTool";
};

export const projectToolBlock = (
  block: Extract<ContentBlock, { type: "tool_call" }>,
  segment: number,
): TurnActivityItem => {
  const record = block.record;
  const kind = activityKindFromToolRecord(record);
  return {
    id: record.id,
    kind,
    blocks: [block],
    records: [record],
    status: toolStatus(record),
    title: record.status === "running" || record.status === "pending"
      ? record.displayHint
      : record.displaySummary || record.displayHint,
    // The result summary is model-facing and may contain safety envelopes.
    // Keep the compact timeline on typed, user-facing metadata only.
    summary: record.inputSummary || record.userSummary || record.sourceUrl || "",
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    durationMs: record.durationMs,
    hasFailure: ["failed", "blocked", "timeout"].includes(record.status),
    hasPendingUserAction: ["approval", "user", "user_input"].includes(record.waitingOn || "") || record.transition === "waiting_approval",
    segment,
    segmentClosed: false,
  };
};

const progressItem = (
  block: Extract<ContentBlock, { type: "progress" }>,
  segment: number,
): TurnActivityItem => ({
  id: block.id,
  kind: block.stage === "planning" ? "planning" : "progress",
  blocks: [block],
  progress: [block],
  status: block.status === "running"
    ? "running"
    : block.status === "failed"
      ? "failed"
      : block.status === "partial"
        ? "partial"
        : block.status === "completed"
          ? "completed"
          : "info",
  title: providerProgressLabel(block) || block.label || block.message,
  summary: block.summary,
  hasFailure: block.status === "failed",
  hasPendingUserAction: block.stage === "approval" && block.status === "running",
  segment,
  segmentClosed: false,
});

export const projectProgressBlock = (block: Extract<ContentBlock, { type: "progress" }>): TurnActivityItem =>
  progressItem(block, 0);

const thinkingKind = (
  block: Extract<ContentBlock, { type: "thinking" }>,
): Extract<TurnActivityKind, "reasoning" | "processNote" | "providerReasoning"> => {
  if (isProviderReasoning(block)) return "providerReasoning";
  if (["model_preamble", "post_tool", "runtime"].includes(String(block.source || ""))) {
    return "processNote";
  }
  return "reasoning";
};

const isVisibleActivity = (block: ContentBlock, includeHidden: boolean): boolean => {
  if (includeHidden) return true;
  if (block.type === "tool_call" && isAgentWaitRecord(block.record)) return !isHiddenAgentWaitRecord(block.record);
  if (block.type === "tool_call" && block.record.streamingAnnouncement && !isTerminalToolCallStatus(block.record.status)) return false;
  const visibility = block.type === "tool_call"
    ? block.record.visibility
    : "visibility" in block
      ? block.visibility
      : undefined;
  if (visibility == null || visibility === "") {
    return true;
  }
  // Only the public activity projections are renderable. Unknown values from
  // extensions or stale persisted data fail closed instead of becoming UI.
  return visibility === "timeline" || visibility === "compact";
};

const compactToolName = (value: string): string =>
  value.toLowerCase().replace(/[^a-z0-9]+/g, "");

const toolNameAliases = (toolNames: Set<string>): Set<string> => {
  const aliases = new Set<string>();
  for (const name of toolNames) {
    const parts = name.split(/__|[./:\\]+/).filter(Boolean);
    aliases.add(compactToolName(name));
    for (let index = 0; index < parts.length; index += 1) {
      aliases.add(compactToolName(parts.slice(index).join("")));
    }
  }
  aliases.delete("");
  return aliases;
};

const isAliasSequence = (value: string, aliases: Set<string>): boolean => {
  const compact = compactToolName(value);
  if (!compact) return true;
  const reachable = new Array<boolean>(compact.length + 1).fill(false);
  reachable[0] = true;
  for (let index = 0; index < compact.length; index += 1) {
    if (!reachable[index]) continue;
    for (const alias of aliases) {
      if (compact.startsWith(alias, index)) {
        reachable[index + alias.length] = true;
      }
    }
  }
  return reachable[compact.length];
};

const isToolProtocolSummary = (content: string, toolNames: Set<string>): boolean => {
  let text = content.trim();
  const aliases = toolNameAliases(toolNames);
  if (!text || aliases.size === 0) return false;
  const fenced = text.match(/^```(?:[a-z0-9_-]+)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/i);
  if (fenced) text = fenced[1].trim();
  if (!text || !/^[A-Za-z0-9_./:\\,\-\s`]+$/.test(text)) return false;
  const tokens = (text.replace(/`/g, "").match(/[A-Za-z0-9_./:\\-]+/g) ?? [])
    .filter((token) => Boolean(compactToolName(token)));
  return tokens.length > 0 && tokens.every((token) => isAliasSequence(token, aliases));
};

/** True when process narration carries no word at all (e.g. a bare "..."). */
const isContentFreeNarration = (content: string): boolean =>
  !/[\p{L}\p{N}]/u.test(content);

/**
 * The turn plan owns a dedicated live surface (TurnPlanProgress), so a plan
 * write is not timeline work; projecting it here produced a run of identical,
 * content-free "Update plan" rows beside the real widget.
 */
const isPlanStateWrite = (record: ToolCallRecord): boolean =>
  String(record.resultKind || "").trim().toLowerCase() === "plan";

const VISIBLE_NARRATION_SOURCES = new Set([
  "pending",
  "commentary",
  "model_preamble",
  "post_tool",
  // Text the user interrupted mid-flight. It is not an answer, but it was on
  // screen while streaming, so dropping it would erase what the model had
  // already said.
  "cancelled",
]);

const narrationItem = (
  block: Extract<ContentBlock, { type: "text" }>,
  index: number,
  segment: number,
  status: TurnActivityStatus,
): TurnActivityItem => ({
  id: block.itemId || `commentary-${index}`,
  kind: "processNote",
  blocks: [block],
  content: block.content,
  source: block.source,
  status,
  hasFailure: status === "failed",
  hasPendingUserAction: false,
  segment,
  segmentClosed: false,
});

function projectGuardianInterruption(blocks: ContentBlock[], options: ProjectTurnOptions): TurnProjection["guardianInterruption"] {
  const warning = blocks.find((block): block is Extract<ContentBlock, { type: "guardian_warning" }> =>
    block.type === "guardian_warning"
    && (options.turnId === undefined || block.turnId === options.turnId)
    && (block.interruption === true
      || block.message.startsWith("Automatic approval review rejected too many approval requests for this turn")),
  );
  const code = options.turnError?.codexErrorInfo;
  const interruptedByDenialLimit = !options.isStreaming && !options.isThinkingStreaming
    && options.terminalStatus === "interrupted" && (code === "tooManyDenials" || code === "too_many_denials");
  if (!warning && !interruptedByDenialLimit) {
    return undefined;
  }
  // Codex collects the latest denial before attaching reviews to their tool rows.
  const turnId = options.turnId ?? warning?.turnId;
  let latestDenial: GuardianAssessment | undefined;
  for (const block of blocks) {
    if (block.type !== "guardian_assessment" || block.review.turn_id !== turnId || block.review.status !== "denied") continue;
    if (!latestDenial || (block.review.completed_at_ms ?? 0) >= (latestDenial.completed_at_ms ?? 0)) {
      latestDenial = block.review;
    }
  }
  return { latestDenial };
}

export function projectTurn(
  blocks: ContentBlock[],
  options: ProjectTurnOptions = {},
): TurnProjection {
  const typedToolIds = new Set(
    blocks.flatMap((block) => block.type === "tool_call" ? [block.record.id] : []),
  );
  const typedToolNames = new Set(
    blocks.flatMap((block) => block.type === "tool_call"
      ? [String(block.record.name || "").trim().toLowerCase()].filter(Boolean)
      : []),
  );
  const delegatedAgentIds = new Set<string>();
  for (const block of blocks) {
    if (block.type === "progress" && block.subagentId) delegatedAgentIds.add(block.subagentId);
    if (block.type === "tool_call" && (block.record.name === "task" || isAgentSpawnTool(block.record.name)) && block.record.status === "success") {
      taskResultAgentIds(block.record).forEach((id) => delegatedAgentIds.add(id));
    }
  }
  const hasTypedActivity = blocks.some((block) => block.type === "tool_call" || block.type === "progress");
  const isProjectedFinalAnswer = (block: ContentBlock): block is Extract<ContentBlock, { type: "text" }> =>
    block.type === "text"
    && (isFinalAnswerBlock(block) || (hasTypedActivity && isLegacyTextBlock(block) && !block.source));
  const finalBlocks = blocks.filter(
    (block): block is Extract<ContentBlock, { type: "text" }> =>
      isProjectedFinalAnswer(block)
  );
  const selectedFinal = finalBlocks.at(-1);
  // CC keeps each max-output continuation as another assistant segment. Join
  // all completed/partial agent-message items so a recovered answer does not
  // visually lose the portion emitted before the output boundary.
  const projectedFinalOutputs = finalBlocks.map((block) => projectSourceAssistantOutput({
    content: block.content,
    isFinalPhase: block.source === "model_final" || block.source === "reply",
    isStreaming: false,
    isHeartbeatAutomationTurn: options.isHeartbeatAutomationTurn,
    isHeartbeatAutomationRequest: options.isHeartbeatAutomationRequest,
  }));
  const finalAnswer = projectedFinalOutputs.map((output) => output.displayContent).join("");
  const structuredOutput = [...projectedFinalOutputs].reverse().find((output) => output.structuredOutput)?.structuredOutput ?? null;
  const isSkippedCompletion = projectedFinalOutputs.length > 0
    && projectedFinalOutputs.every((output) => output.isSkippedCompletion);
  const finalAnswerSource = selectedFinal?.source;
  let activeThinkingIndex = -1;
  if (options.isThinkingStreaming) {
    for (let index = blocks.length - 1; index >= 0; index -= 1) {
      const block = blocks[index];
      if (block?.type === "thinking" && block.content.trim()) {
        activeThinkingIndex = index;
        break;
      }
    }
  }
  const guardianInterruption = projectGuardianInterruption(blocks, options);
  const attachedReviews = new Map<string, GuardianAssessment[]>();
  const attachedPatchFiles = new Map<string, string[]>();
  const attachedIds = new Set<string>();
  const reviewTargets = new Map(blocks.flatMap(block => block.type === "tool_call" && isVisibleActivity(block, false)
    ? [[block.record.id, block.record] as const] : []));
  for (const block of blocks) {
    if (block.type !== "guardian_assessment") continue;
    const review = block.review;
    if (!review.target_item_id) continue;
    const target = reviewTargets.get(review.target_item_id);
    if (!target) continue;
    const exec = ["run_command", "shell_command", "bash"].includes(target.name);
    const patch = target.name === "apply_patch";
    const mcp = target.name.startsWith("mcp__") || activityKindFromToolRecord(target) === "mcpToolCall";
    if (!(exec || patch || mcp) || mcp && review.status === "denied") continue;
    if (patch && review.action.type === "apply_patch") attachedPatchFiles.set(target.id, review.action.files);
    attachedIds.add(review.id);
    const reviews = attachedReviews.get(target.id) ?? [];
    if (review.status !== "approved") reviews.push(review);
    attachedReviews.set(target.id, reviews);
  }
  const activityItems: TurnActivityItem[] = [];
  const userInputs: Array<{ userMessageId: string; segment: number }> = [];
  let segment = 0;
  let imageGroup: TurnActivityItem | null = null;
  let sawFinalCandidate = false;
  let activeFinalAfterward = false;
  let sawCompletedFinalItem = false;
  let completedFinalItemAfterward = false;
  const markPostFinalActivity = () => {
    if (sawFinalCandidate) activeFinalAfterward = false;
    if (sawCompletedFinalItem) completedFinalItemAfterward = false;
  };
  blocks.forEach((block, index) => {
    // 509236 omits sleep from the transcript. Its timing belongs to the turn.
    if (block.type === "sleep" || block.type === "guardian_warning") return;
    // A typed lifecycle owns its persisted progress mirror.
    if (block.type === "progress" && block.toolCallId && typedToolIds.has(block.toolCallId)) return;
    const codeModeWrapper = block.type === "tool_call" && codeModeToolKind(block.record);
    const imageView = block.type === "tool_call" && block.record.status === "success" && isImageViewToolRecord(block.record);
    const transientProgress = block.type === "progress" && (
      codeModeToolKind(block.toolName)
      || (isProviderRequestProgress(block) && !isProviderStreamError(block)
        && !(block.status === "failed" && block.errorMessage?.trim()))
    );
    // Canonical non-image items close a gallery before presentation filtering.
    // Transport receipts have no independent transcript item.
    if (!imageView && !codeModeWrapper && !transientProgress) imageGroup = null;
    if (block.type === "user_input") {
      markPostFinalActivity();
      segment += 1;
      userInputs.push({ userMessageId: block.userMessageId, segment });
      return;
    }
    if (block.type === "guardian_assessment") {
      if (block.review.status === "approved" || attachedIds.has(block.review.id)) return;
      markPostFinalActivity();
      const review = block.review;
      activityItems.push({ id: review.id, kind: "guardianReview", review, blocks: [block],
        status: review.status === "in_progress" ? "running" : "completed", startedAt: review.started_at_ms,
        finishedAt: review.completed_at_ms, hasFailure: false, hasPendingUserAction: false, segment });
      if (review.status !== "in_progress") segment += 1;
      return;
    }
    if (block.type === "tool_call") {
      if (!isVisibleActivity(block, Boolean(options.includeHiddenActivity))) return;
      if (!options.includeHiddenActivity && ["request_user_input_async", "send_message_to_user_async"].includes(block.record.name)
        && ["pending", "running", "success"].includes(block.record.status)) return;
      if (!options.includeHiddenActivity && isPlanStateWrite(block.record)) return;
      if (!options.includeHiddenActivity && block.record.name === "task_status"
        && ["pending", "running", "success"].includes(block.record.status)
        && !["approval", "user", "user_input"].includes(block.record.waitingOn || "")
        && block.record.transition !== "waiting_approval") {
        const targets = Array.isArray(block.record.args.subagent_ids)
          ? block.record.args.subagent_ids : [block.record.args.subagent_id];
        // Only polling of actual delegated identities is represented by the
        // agent surface. Standalone results and failed observations remain.
        if (targets.length > 0 && targets.every((id) => typeof id === "string" && delegatedAgentIds.has(id))) return;
      }
      // The desktop trace projects nested tool items, not execute/wait
      // envelopes. Their outputs and runtime errors stay in model context
      // and the canonical transcript without creating another UI item.
      if (codeModeWrapper) return;
      if (!block.record.temporaryRemoved) {
        markPostFinalActivity();
        const item = { ...projectToolBlock(block, segment), automaticApprovalReviews: attachedReviews.get(block.record.id), guardianPatchFiles: attachedPatchFiles.get(block.record.id) };
        if (imageView && imageGroup) {
          imageGroup.blocks.push(block);
          imageGroup.records!.push(block.record);
          imageGroup.status = activityStatusFromToolRecords(imageGroup.records!);
          imageGroup.hasFailure ||= item.hasFailure;
          imageGroup.hasPendingUserAction ||= item.hasPendingUserAction;
          if (item.startedAt !== undefined) imageGroup.startedAt = Math.min(imageGroup.startedAt ?? item.startedAt, item.startedAt);
          if (item.finishedAt !== undefined) imageGroup.finishedAt = Math.max(imageGroup.finishedAt ?? item.finishedAt, item.finishedAt);
          if (imageGroup.startedAt !== undefined && imageGroup.finishedAt !== undefined) {
            imageGroup.durationMs = Math.max(0, imageGroup.finishedAt - imageGroup.startedAt);
          } else if (item.durationMs !== undefined) imageGroup.durationMs = Math.max(imageGroup.durationMs ?? 0, item.durationMs);
        } else {
          activityItems.push(item);
          if (imageView) imageGroup = item;
        }
      }
      return;
    }
    if (block.type === "progress") {
      if (!options.includeHiddenActivity && isAgentWaitTool(block.toolName)) {
        if (block.status === "failed" || block.status === "partial" && (block.errorMessage?.trim() || block.detail?.trim())) {
          markPostFinalActivity();
          activityItems.push(progressItem(block, segment));
        }
        return;
      }
      if (isProviderStreamError(block)) {
        markPostFinalActivity();
        const item = { ...progressItem(block, segment), status: "info" as const, hasFailure: false };
        const previous = activityItems.at(-1);
        const previousProgress = previous?.progress?.at(-1);
        // Adjacent retries coalesce into one row, preserving the first
        // row's identity and the latest attempt's original details.
        if (previous?.segment === segment && isProviderStreamError(previousProgress)
          && previousProgress?.operationId === block.operationId
          && (Boolean(block.operationId) || providerRetryCounter(previousProgress) && providerRetryCounter(block))) {
          activityItems[activityItems.length - 1] = { ...item, id: previous.id,
            blocks: [...previous.blocks, ...item.blocks], progress: [...(previous.progress ?? []), block] };
        } else activityItems.push(item);
        return;
      }
      // Provider request/retry lifecycle belongs to the transient status
      // surface, never to the transcript; typed tool activity (MCP/image) is
      // not classified as this lifecycle.
      if (codeModeToolKind(block.toolName)) return;
      if (isProviderRequestProgress(block)) {
        if (block.status === "failed" && block.errorMessage?.trim()) {
          markPostFinalActivity();
          activityItems.push({ ...progressItem(block, segment), title: "错误详情", summary: undefined });
        }
        return;
      }
      if (!isVisibleActivity(block, Boolean(options.includeHiddenActivity))) return;
      if (String(block.stage || "") !== "usage_limit") markPostFinalActivity();
      activityItems.push(progressItem(block, segment));
      return;
    }
    if (block.type === "thinking") {
      if (!block.content.trim() || !isVisibleActivity(block, Boolean(options.includeHiddenActivity))) return;
      if (isToolProtocolSummary(block.content, typedToolNames)) return;
      const isActiveReasoning = index === activeThinkingIndex;
      const providerReasoning = isProviderReasoning(block);
      const summary = isProviderReasoningSummary(block);
      const transient = isTransientProviderReasoning(block);
      const collapsible = !providerReasoning && !block.source;
      segment += 1;
      if (summary || (transient && isActiveReasoning) || collapsible) {
        markPostFinalActivity();
        activityItems.push({
          id: `thinking-${index}`,
          kind: thinkingKind(block),
          blocks: [block],
          content: block.content,
          source: block.source,
          phase: block.phase,
          providerReasoningType: providerReasoningType(block) || undefined,
          collapsible,
          status: isActiveReasoning ? "running" : "completed",
          hasFailure: false,
          hasPendingUserAction: false,
          segment,
          segmentClosed: false,
        });
      }
      segment += 1;
      return;
    }
    if (block.type === "process") {
      if (block.status === "retracted") return;
      if (block.itemKind === "context_compaction") {
        markPostFinalActivity();
        activityItems.push({ id: block.id, kind: "contextCompaction", blocks: [block],
          status: block.status === "running" ? "running" : block.status === "interrupted" ? "cancelled" : "completed",
          itemKind: block.itemKind, source: block.source, startedAt: block.startedAt ?? block.timestamp,
          finishedAt: block.finishedAt, hasFailure: false, hasPendingUserAction: false, segment, segmentClosed: false });
        segment += 1;
        return;
      }
      if (!block.content.trim() || !isVisibleActivity(block, Boolean(options.includeHiddenActivity))) return;
      // Chat Completions models sometimes emit a bare "..." as a pre-tool
      // placeholder. It carries no user-facing progress and should not become
      // a visible timeline row between real tool groups.
      if (isContentFreeNarration(block.content)) return;
      if (isToolProtocolSummary(block.content, typedToolNames)) return;
      markPostFinalActivity();
      if (
        block.itemKind === "process_text"
        && ["model", "commentary", "model_preamble", "post_tool", "runtime"].includes(String(block.source || ""))
      ) {
        segment += 1;
      }
      const status: TurnActivityStatus = block.status === "running"
        ? "running"
        : block.status === "failed"
          ? "failed"
          : block.status === "partial"
            ? "partial"
            : block.status === "info"
              ? "info"
              : "completed";
      activityItems.push({
        id: block.id || `process-${index}`,
        kind: block.itemKind === "skill" ? "skill" : block.itemKind === "hook_response" ? "hook" : "processNote",
        blocks: [block],
        content: block.content,
        source: block.source,
        itemKind: block.itemKind,
        title: block.title,
        summary: block.summary,
        skillName: block.skillName,
        triggerMode: block.triggerMode,
        sourceLevel: block.sourceLevel,
        reason: block.reason,
        tokenEstimate: block.tokenEstimate,
        status,
        startedAt: block.timestamp,
        finishedAt: status === "running" ? undefined : block.timestamp,
        hasFailure: status === "failed",
        hasPendingUserAction: false,
        segment,
        segmentClosed: false,
      });
      return;
    }
    if (block.type === "text" && block.delivery === "async") return;
    if (block.type === "text" && block.source === "retained") {
      if (block.content.trim()) {
        markPostFinalActivity();
        segment += 1;
        activityItems.push(narrationItem(block, index, segment, block.isStreaming ? "running" : "completed"));
      }
      return;
    }
    if (block.type === "text" && block.isStreaming === true) {
      const source = String(block.source || "");
      if (VISIBLE_NARRATION_SOURCES.has(source) && !isContentFreeNarration(block.content)) {
        markPostFinalActivity();
        segment += 1;
        activityItems.push(narrationItem(block, index, segment, "running"));
      } else if (source === "runtime") {
        markPostFinalActivity();
        segment += 1;
      } else if (isExplicitFinalAnswerSource(block.source) && Boolean(block.content.trim())) {
        sawFinalCandidate = true;
        activeFinalAfterward = true;
      }
      return;
    }
    if (block.type === "text" && VISIBLE_NARRATION_SOURCES.has(String(block.source || ""))) {
      if (isContentFreeNarration(block.content)) return;
      if (isToolProtocolSummary(block.content, typedToolNames)) return;
      markPostFinalActivity();
      segment += 1;
      activityItems.push(narrationItem(
        block,
        index,
        segment,
        block.status === "partial"
          ? "partial"
          : block.status === "cancelled"
            ? "cancelled"
            : "completed",
      ));
      return;
    }
    if (block.type === "text" && isCompletedAgentMessageBlock(block) && !isFinalAnswerBlock(block)) {
      if (!block.content.trim() || block.source === "cancelled") return;
      if (isContentFreeNarration(block.content)) return;
      if (isToolProtocolSummary(block.content, typedToolNames)) return;
      markPostFinalActivity();
      segment += 1;
      return;
    }
    if (block.type === "text" && (isProjectedFinalAnswer(block) || isCompletedFinalAnswerItemBlock(block))) {
      segment += 1;
      if (block.content.trim() || !block.isStreaming) {
        sawFinalCandidate = true;
        activeFinalAfterward = true;
      }
      if (isCompletedFinalAnswerItemBlock(block)) {
        sawCompletedFinalItem = true;
        completedFinalItemAfterward = true;
      }
    }
  });

  for (const item of activityItems) {
    item.segmentClosed = (item.segment ?? 0) < segment;
  }

  const terminalFailed = options.terminalStatus === "failed";
  const terminalPartial = options.terminalStatus === "partial";
  const terminalInterrupted = options.terminalStatus === "interrupted";
  const hasActivityFailure = activityItems.some((item) => item.hasFailure);
  const explicitDurations = activityItems
    .map((item) => Number(item.durationMs ?? 0))
    .filter((value) => Number.isFinite(value) && value >= 0);
  const starts = activityItems
    .map((item) => Number(item.startedAt))
    .filter((value) => Number.isFinite(value));
  const finishes = activityItems
    .map((item) => Number(item.finishedAt))
    .filter((value) => Number.isFinite(value));
  // A turn duration is the elapsed span of the turn, not the longest single
  // tool.  Keep the legacy item-duration fallback for older persisted blocks
  // that do not carry lifecycle timestamps.
  const durationMs = starts.length && finishes.length
    ? Math.max(0, Math.max(...finishes) - Math.min(...starts))
    : explicitDurations.reduce((max, value) => Math.max(max, value), 0);
  const status: TurnProjection["status"] = options.isStreaming
    ? "streaming"
    : terminalFailed
      ? "failed"
      : terminalInterrupted
        ? "interrupted"
        : terminalPartial
          ? "partial"
          : finalAnswer.trim() || activityItems.length || guardianInterruption || structuredOutput || sawCompletedFinalItem
            ? "completed"
            : "empty";

  const hasPostFinalActivity = Boolean(options.isStreaming && sawFinalCandidate && !activeFinalAfterward);
  const hasCompletedFinalItem = Boolean(sawCompletedFinalItem && completedFinalItemAfterward);

  return {
    activityItems,
    ...(guardianInterruption ? { guardianInterruption } : {}),
    ...(userInputs.length ? { userInputs } : {}),
    finalAnswer,
    finalAnswerSource,
    status,
    durationMs,
    hasFailure: terminalFailed || hasActivityFailure,
    hasPendingUserAction: activityItems.some((item) => item.hasPendingUserAction),
    ...(hasPostFinalActivity ? { hasPostFinalActivity: true } : {}),
    ...(hasCompletedFinalItem ? { hasCompletedFinalItem: true } : {}),
    ...(structuredOutput ? { structuredOutput } : {}),
    ...(isSkippedCompletion ? { isSkippedCompletion: true } : {}),
  };
}
