import type {
  AssistantMarkdownCellState,
  ChatTurnState,
  StreamingAssistantTailCellState,
} from "../../chat/cells/cell-types";
import type { ViewMode } from "../../stores/types";
import { isExplicitFinalAnswerSource } from "../../lib/content-blocks";
import { proposedPlanParts } from "../../lib/proposed-plan";

export type AgentLoopProcessCell = ChatTurnState["committedCells"][number];
export type AgentLoopAnswerCell = AssistantMarkdownCellState;
export type AgentTurnStatus = "running" | "completed" | "partial" | "failed" | "stopped" | "interrupted";

export interface AgentLoopTurnProjection {
  id: string;
  status: AgentTurnStatus;
  userCell: ChatTurnState["userCell"];
  workItems?: ChatTurnState["workItems"];
  processCells: AgentLoopProcessCell[];
  answerCell: AgentLoopAnswerCell | null;
  guardianInterruption?: ChatTurnState["guardianInterruption"];
  activeAnswerCell: StreamingAssistantTailCellState | null;
  answerIsStreaming: boolean;
  hasCompleteFinalAnswer: boolean;
  hasFinalAnswerStarted: boolean;
  hasPostFinalActivity: boolean;
  hasProcessContent: boolean;
  durationMs: number | null;
  startedAt?: number;
  failureMessage?: string;
  processDetailMode: ViewMode;
  initialProcessExpanded: boolean;
}

export function projectChatTurnToAgentLoop(
  turn: ChatTurnState,
  committedCells: ChatTurnState["committedCells"] = turn.committedCells,
  processDetailMode: ViewMode = "normal",
): AgentLoopTurnProjection {
  const activeAnswerCell =
    turn.activeCell?.kind === "streaming_assistant_tail" ? turn.activeCell : null;
  const activeAnswerMarkdownCell = activeAnswerCell
    ? activeTailToAssistantMarkdownCell(activeAnswerCell, `${turn.id}-final`)
    : null;
  const finalAnswerHasContent = Boolean(
    turn.finalAnswerCell?.markdownSource.trim()
    || turn.finalAnswerCell?.artifacts?.length
    || turn.finalAnswerCell?.imageProgress?.length
    || turn.finalAnswerCell?.structuredOutput,
  );
  const answerCell = finalAnswerHasContent && turn.finalAnswerCell
    ? activeAnswerCell
      ? appendActiveTail(turn.finalAnswerCell, activeAnswerCell)
      : turn.finalAnswerCell
    : activeAnswerMarkdownCell;
  // AgentTimeline is the one grouping/disclosure path. Keep every ordered
  // cell intact so live work stays immediate and only a closed semantic
  // segment is folded.
  const durationMs = turnDurationMs(turn);
  const proposedPlan = turn.finalAnswerCell ? proposedPlanParts(turn.finalAnswerCell.markdownSource) : null;
  const imageWorkSettled = (turn.finalAnswerCell?.imageProgress ?? []).every((progress) => progress.status === "completed");
  // Source C4Sc projects both completed and failed turns as complete. MJjm
  // qualifies the actual final item independently of the terminal error.
  const statusCanFold = turn.status === "completed" || turn.status === "streaming" || turn.status === "failed";
  const hasCompleteFinalAnswer = Boolean(
    statusCanFold
    && finalAnswerHasContent
    && turn.finalAnswerCell
    && !turn.finalAnswerCell.isStreaming
    && (!proposedPlan || proposedPlan.complete)
    && imageWorkSettled
    && !activeAnswerCell,
  );
  const activeProposedPlan = activeAnswerCell && isExplicitFinalAnswerSource(activeAnswerCell.source)
    ? proposedPlanParts(activeAnswerCell.partialMarkdown)
    : null;
  const activeFinalTailReady = Boolean(
    activeAnswerCell
    && isExplicitFinalAnswerSource(activeAnswerCell.source)
    && Boolean(activeAnswerCell.partialMarkdown.trim())
    && (!activeProposedPlan || activeProposedPlan.complete),
  );
  const activeTailBlocksFinal = Boolean(activeAnswerCell && !activeFinalTailReady);
  const committedFinalReady = Boolean(
    finalAnswerHasContent
    && turn.finalAnswerCell
    && (!proposedPlan || proposedPlan.complete)
    && (turn.status !== "streaming" || isExplicitFinalAnswerSource(turn.finalAnswerCell.source)),
  );
  const hasPostFinalActivity = turn.hasPostFinalActivity ?? (
    turn.status === "streaming"
    && (committedFinalReady || activeFinalTailReady || Boolean(turn.finalAnswerCell))
    && hasRunningSyntheticProcess(turn, committedCells)
  );
  const hasFinalAnswerStarted = Boolean(
    !hasPostFinalActivity
    && statusCanFold
    && imageWorkSettled
    && (
      hasCompleteFinalAnswer
      || (committedFinalReady && !activeTailBlocksFinal)
      || activeFinalTailReady
      || (Boolean(turn.hasCompletedFinalItem) && !activeTailBlocksFinal)
    ),
  );

  return {
    id: turn.id,
    status: mapStatus(turn.status, turn.interruptedByThisClient),
    userCell: turn.userCell,
    workItems: turn.workItems,
    processCells: committedCells,
    answerCell,
    guardianInterruption: turn.guardianInterruption,
    activeAnswerCell,
    answerIsStreaming: Boolean(activeAnswerCell) || Boolean(turn.finalAnswerCell?.isStreaming),
    hasCompleteFinalAnswer,
    hasFinalAnswerStarted,
    hasPostFinalActivity,
    hasProcessContent:
      committedCells.some((cell) => cell.kind !== "diff")
      || Boolean(turn.toolPage?.remaining)
      || turn.status === "interrupted"
      || (turn.status === "streaming" && (!answerCell || activeAnswerCell?.source === "pending")),
    durationMs,
    startedAt: turn.startedAt,
    failureMessage: turn.finalAnswerCell?.failureMessage
      || (turn.status === "failed"
        ? turn.committedCells.find((cell) => cell.kind === "error")?.message
        : undefined),
    processDetailMode,
    // Detail mode controls the visible trace, not the final-answer disclosure boundary.
    initialProcessExpanded: !hasFinalAnswerStarted,
  };
}

function isRunningSyntheticCell(cell: AgentLoopProcessCell): boolean {
  if (cell.kind === "activity" || cell.kind === "exec") {
    return cell.status === "running" || cell.status === "pending" || cell.status === "pending_approval";
  }
  if (cell.kind === "thinking") return Boolean(cell.isStreaming);
  if (cell.kind === "context_compaction") return cell.status === "running";
  return false;
}

function hasRunningSyntheticProcess(turn: ChatTurnState, committedCells: ChatTurnState["committedCells"]): boolean {
  if (turn.workItems?.some((item) => item.kind === "process" && item.cells.some(isRunningSyntheticCell))) {
    return true;
  }
  return committedCells.some(isRunningSyntheticCell);
}

function turnDurationMs(turn: ChatTurnState): number | null {
  if (typeof turn.durationMs === "number" && Number.isFinite(turn.durationMs) && turn.durationMs >= 0) {
    return turn.durationMs;
  }
  // The worked-for end is the original start + the authoritative duration.
  // A viewer's observation/commit time cannot supply a missing execution end.
  return null;
}

function activeTailToAssistantMarkdownCell(
  cell: StreamingAssistantTailCellState,
  id: string,
): AssistantMarkdownCellState {
  return {
    kind: "assistant_markdown",
    id,
    messageId: id,
    markdownSource: cell.partialMarkdown,
    phase: "final",
    copyable: cell.source !== "pending",
    createdAt: cell.updatedAt,
    isStreaming: true,
    source: "stream",
  };
}

function appendActiveTail(
  cell: AssistantMarkdownCellState,
  tail: StreamingAssistantTailCellState,
): AssistantMarkdownCellState {
  const hasArtifactBoundary = Boolean(
    cell.artifacts?.length
    || cell.imageProgress?.length
    || cell.markdownBeforeArtifacts !== undefined
    || cell.markdownAfterArtifacts !== undefined,
  );
  return {
    ...cell,
    markdownSource: `${cell.markdownSource}${tail.partialMarkdown}`,
    ...(hasArtifactBoundary
      ? {
          markdownBeforeArtifacts: cell.markdownBeforeArtifacts ?? cell.markdownSource,
          markdownAfterArtifacts: `${cell.markdownAfterArtifacts ?? ""}${tail.partialMarkdown}`,
        }
      : {}),
    isStreaming: true,
  };
}

function mapStatus(
  status: ChatTurnState["status"],
  interruptedByThisClient?: boolean,
): AgentTurnStatus {
  if (status === "streaming") return "running";
  if (status === "partial") return "partial";
  if (status === "interrupted") return interruptedByThisClient === false ? "interrupted" : "stopped";
  if (status === "failed") return "failed";
  return "completed";
}
