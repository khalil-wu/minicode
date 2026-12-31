import { memo, useCallback, useEffect, useMemo, useRef } from "react";
import type React from "react";
import type { ErrorCellState, HistoryCellState } from "../../chat/cells/cell-types";
import type { AgentLoopProcessCell, AgentLoopTurnProjection } from "../projection/project-turn";
import { ProcessShimmer } from "../../components/ProcessShimmer";
import { AgentProcessSummary } from "./AgentProcessSummary";
import { AgentTimeline, isStreamErrorActivityCell, timelineOwnsLiveStatus } from "./AgentTimeline";
import { FinalAnswer } from "./FinalAnswer";
import { useI18n } from "../../i18n";
import { useTranscriptSearch } from "../../chat/TranscriptSearchContext";
import { latestReasoningSummary } from "../../lib/reasoning-summary";
import { ProcessDetailReadingContext, useProcessDetailReading, useTranscriptReadingPreference } from "../../chat/transcript-reading-state";
import { useProcessDisclosure } from "./useProcessDisclosure";

const isStandaloneErrorCell = (cell: AgentLoopProcessCell): boolean =>
  cell.kind === "error" || isStreamErrorActivityCell(cell);

export type RenderAgentCellArgs = {
  key?: React.Key;
  cell: HistoryCellState;
  isActive?: boolean;
  className?: string;
  afterContent?: React.ReactNode;
};

export type RenderAgentCell = (args: RenderAgentCellArgs) => React.ReactNode;

function ProcessTimelineBody({ expanded, manualExit, children }: {
  expanded: boolean;
  manualExit: number;
  children: React.ReactNode;
}) {
  const { mounted, element } = useProcessDisclosure(expanded, false, manualExit);
  return mounted ? <div ref={element} className="agent-loop-turn-process-body"
    data-closing={!expanded ? "true" : undefined} aria-hidden={!expanded || undefined}>{children}</div> : null;
}

export const AgentTurn = memo(function AgentTurn({
  turn,
  conversationId,
  renderCell,
  defaultProcessExpanded,
  allowCollapseBeforeFinal = false,
  foldOnCompleteOnly = false,
  hasMoreHistory = false,
  onLoadHistory,
  persistentContent,
  collapsedContent,
}: {
  turn: AgentLoopTurnProjection;
  conversationId?: string;
  renderCell: RenderAgentCell;
  defaultProcessExpanded?: boolean;
  allowCollapseBeforeFinal?: boolean;
  foldOnCompleteOnly?: boolean;
  hasMoreHistory?: boolean;
  onLoadHistory?: () => void;
  persistentContent?: React.ReactNode;
  collapsedContent?: React.ReactNode;
}) {
  // Live and pre-final work stays inline and open. Only readable final-answer
  // start (or completed item in child transcript mode) reveals and collapses the
  // whole-turn disclosure, while retaining explicit reader choices.
  const { t } = useI18n();
  const finalBoundaryReached = foldOnCompleteOnly ? turn.hasCompleteFinalAnswer : turn.hasFinalAnswerStarted;
  const initialProcessExpanded = !finalBoundaryReached
    ? true
    : defaultProcessExpanded ?? !finalBoundaryReached;
  const [processPreference, setProcessPreference, userToggled] = useTranscriptReadingPreference("process", {
    complete: finalBoundaryReached,
    expanded: initialProcessExpanded,
  });
  const manualExit = useRef(0);
  const searching = useTranscriptSearch();
  const [openingUserItems, workItems] = useMemo(() => {
    const items = turn.workItems;
    if (!items) return [[], undefined] as const;
    const firstProcess = items.findIndex((item) => item.kind === "process");
    const boundary = firstProcess === -1 ? items.length : firstProcess;
    return [items.slice(0, boundary), items.slice(boundary)] as const;
  }, [turn.workItems]);
  const [protectedDetailReading, protectDetailReading] = useProcessDetailReading(turn.id);
  const reachedFinalAnswerStart = finalBoundaryReached && !processPreference.complete;
  const lostFinalAnswerStart = !finalBoundaryReached && processPreference.complete;
  // Final-answer disclosure belongs to the saved reading choice, so it also folds when a
  // virtualized row first mounts after the final item started offscreen.
  const nextExpanded = reachedFinalAnswerStart && !userToggled.current ? defaultProcessExpanded ?? false
    : lostFinalAnswerStart && !userToggled.current ? true
    : processPreference.expanded;
  const standaloneNotice = !turn.userCell && openingUserItems.length === 0 && turn.status === "completed"
    && turn.processCells.length > 0
    && turn.processCells.every((cell) => cell.kind === "status_notice" || cell.kind === "context_compaction");
  const hasVisibleAnswer = Boolean(
    turn.answerCell
    && (
      turn.answerCell.markdownSource.trim()
      || turn.answerCell.artifacts?.length
      || turn.answerCell.imageProgress?.length
      || turn.answerCell.structuredOutput
    ),
  );
  // Source SISf keeps cancelled turns inline even with a saved collapse.
  // Its explicit activity view may opt into folding before a final answer.
  const failedBeforeFinal = turn.status === "failed" && !finalBoundaryReached;
  const isTurnInterrupted = turn.status === "stopped" || turn.status === "interrupted";
  const canShowProcessDisclosure = !standaloneNotice && (
    allowCollapseBeforeFinal
    || !isTurnInterrupted && !failedBeforeFinal && (turn.status !== "running" || finalBoundaryReached)
  );
  const processExpanded = !canShowProcessDisclosure
    ? true
    : searching || nextExpanded
      || finalBoundaryReached && protectedDetailReading && !userToggled.current;
  const previouslyExpanded = useRef(false);
  useEffect(() => {
    if (processExpanded && !previouslyExpanded.current) onLoadHistory?.();
    previouslyExpanded.current = processExpanded;
  }, [processExpanded, onLoadHistory]);
  const setProcessExpanded = useCallback((next: boolean | ((value: boolean) => boolean)) => {
    setProcessPreference((previous) => ({ ...previous, expanded: typeof next === "function" ? next(previous.expanded) : next }));
  }, [setProcessPreference]);

  useEffect(() => {
    if (!reachedFinalAnswerStart && !lostFinalAnswerStart) return;
    const next = {
      complete: finalBoundaryReached,
      expanded: nextExpanded,
    };
    setProcessPreference(next);
  }, [
    finalBoundaryReached,
    reachedFinalAnswerStart,
    lostFinalAnswerStart,
    nextExpanded,
    setProcessPreference,
  ]);

  // Keep diffs after the reply and lift errors out of collapsible process stacks
  // so Codex-aligned failures and retries are always visible at top level.
  const diffCells = useMemo(() => turn.processCells.filter((cell) => cell.kind === "diff"), [turn.processCells]);
  const flatErrorCells = useMemo(() => turn.processCells.filter(isStandaloneErrorCell), [turn.processCells]);
  const timelineCells = useMemo(
    () => turn.processCells.filter((cell) => cell.kind !== "diff" && !isStandaloneErrorCell(cell)),
    [turn.processCells],
  );
  const partitionedWorkItems = useMemo(() => {
    if (!workItems) return undefined;
    return workItems.map((item) => {
      if (item.kind !== "process") return { kind: "user" as const, item };
      const errors = item.cells.filter(isStandaloneErrorCell);
      const visible = item.cells.filter((cell) => cell.kind !== "diff" && !isStandaloneErrorCell(cell));
      return { kind: "process" as const, item, visible, errors };
    });
  }, [workItems]);
  const lastWorkItem = partitionedWorkItems?.at(-1);
  const trailingProcessCells = partitionedWorkItems
    ? (lastWorkItem?.kind === "process" ? lastWorkItem.visible : [])
    : timelineCells;
  const showAwaitingThinking = turn.status === "running"
    && processExpanded
    && !hasVisibleAnswer
    && !timelineOwnsLiveStatus(trailingProcessCells, true);
  const hasTimelineItems = timelineCells.length > 0 || hasMoreHistory;
  const workItemErrors = useMemo(
    () => partitionedWorkItems
      ? partitionedWorkItems.flatMap((entry) => entry.kind === "process" ? entry.errors : [])
      : flatErrorCells,
    [partitionedWorkItems, flatErrorCells],
  );
  const standaloneErrors = useMemo<AgentLoopProcessCell[]>(() => {
    if (workItemErrors.length > 0) return workItemErrors;
    const message = turn.failureMessage?.trim();
    if (turn.status !== "failed" || !message) return [];
    const synthetic: ErrorCellState = {
      kind: "error",
      id: `${turn.id}-failure`,
      title: t("处理失败"),
      message,
      recoverable: false,
      createdAt: turn.startedAt ?? 0,
    };
    return [synthetic];
  }, [workItemErrors, turn.status, turn.failureMessage, turn.id, turn.startedAt, t]);
  const showProcessStack =
    turn.hasProcessContent &&
    (timelineCells.length > 0 || hasMoreHistory);
  const firstProcessItemId = partitionedWorkItems?.find((entry) => entry.kind === "process")?.item.id;
  const showProcessSummary = (canShowProcessDisclosure || isTurnInterrupted)
    && (hasTimelineItems || (turn.status !== "running" && turn.hasProcessContent));
  const processSummary = showProcessSummary ? (
    <AgentProcessSummary
      status={turn.status}
      processExpanded={processExpanded}
      hasTimelineItems={canShowProcessDisclosure && hasTimelineItems}
      durationMs={turn.durationMs}
      startedAt={turn.startedAt}
      failureMessage={turn.failureMessage}
      position="top"
      onToggle={() => {
        userToggled.current = true;
        if (processExpanded) manualExit.current += 1;
        setProcessExpanded(!processExpanded);
      }}
    />
  ) : null;
  const interruptionOnly = turn.status === "interrupted"
    && !showProcessStack && !workItems?.length && standaloneErrors.length === 0;
  const fileChanges = diffCells.length > 0 && turn.status !== "running" ? (
    <section className="chat-turn-diff-zone agent-loop-diff-area" data-zone="diff" aria-label={t("文件修改")}>
      {diffCells.map((cell) => renderCell({ key: cell.id, cell }))}
    </section>
  ) : null;
  return (
    <div
      className="chat-turn agent-loop-turn"
      data-message-id={turn.id}
      data-status={turn.status}
    >
      {turn.userCell && renderCell({
        cell: turn.userCell,
        className: "chat-turn-user-cell agent-loop-user-cell",
      })}
      {openingUserItems.map((item) => item.kind === "user" && renderCell({
        key: item.id,
        cell: item.cell,
        className: "chat-turn-user-cell agent-loop-user-cell",
      }))}

      {interruptionOnly ? processSummary : (turn.hasProcessContent || Boolean(workItems?.length) || standaloneErrors.length > 0) && (
        <ProcessDetailReadingContext.Provider value={protectDetailReading}>
        <section
          className="chat-turn-process agent-loop-process agent-loop-work-area"
          data-zone="work"
          data-active={turn.status === "running" && !finalBoundaryReached ? "true" : "false"}
          data-collapsed={!processExpanded ? "true" : "false"}
          aria-label={t("Agent 处理进度")}
        >
          {processSummary}
          {!processExpanded && collapsedContent}

          {partitionedWorkItems ? (
            <>
              <div className="agent-loop-work-items">{partitionedWorkItems.map((entry) => entry.kind === "user"
                ? renderCell({ key: entry.item.id, cell: entry.item.cell, className: "chat-turn-user-cell agent-loop-user-cell" })
                : (
                  <div key={entry.item.id} className="agent-loop-work-item">
                    {entry.visible.length > 0 && (
                      <ProcessTimelineBody expanded={processExpanded} manualExit={manualExit.current}>
                      <AgentTimeline
                        cells={entry.visible}
                        renderCell={renderCell}
                        isRunning={turn.status === "running" && entry.item === workItems?.at(-1)}
                        expandWorkGroups={false}
                        showAllOpenWork={turn.status !== "running" && !turn.hasCompleteFinalAnswer}
                        onHistoryStartReached={entry.item.id === firstProcessItemId ? onLoadHistory : undefined}
                      />
                      </ProcessTimelineBody>
                    )}
                    {entry.errors.map((cell) => renderCell({
                      key: cell.id,
                      cell,
                      className: "chat-turn-process-cell agent-loop-process-cell",
                    }))}
                  </div>
                ))}</div>
              {workItemErrors.length === 0 && standaloneErrors.map((cell) => renderCell({
                key: cell.id,
                cell,
                className: "chat-turn-process-cell agent-loop-process-cell",
              }))}
            </>
          ) : (
              <>
                {showProcessStack && (
                  <ProcessTimelineBody expanded={processExpanded} manualExit={manualExit.current}>
                  <AgentTimeline
                    cells={timelineCells}
                    renderCell={renderCell}
                    isRunning={turn.status === "running"}
                    expandWorkGroups={false}
                    showAllOpenWork={turn.status !== "running" && !turn.hasCompleteFinalAnswer}
                    onHistoryStartReached={onLoadHistory}
                  />
                  </ProcessTimelineBody>
                )}
                {standaloneErrors.map((cell) => renderCell({
                  key: cell.id,
                  cell,
                  className: "chat-turn-process-cell agent-loop-process-cell",
                }))}
              </>
            )}
          {showAwaitingThinking && (
            <div
              className="agent-loop-thinking-status"
              role="status"
              data-processing="true"
            >
              <ProcessShimmer>{latestReasoningSummary(trailingProcessCells) ?? t("正在思考")}</ProcessShimmer>
            </div>
          )}

        </section>
        </ProcessDetailReadingContext.Provider>
      )}

      {persistentContent}

      {turn.answerCell && (
        <section
          className="chat-turn-answer-zone agent-loop-reply-area"
          data-zone="reply"
          aria-label={t("Agent 回复")}
        >
          <FinalAnswer
            cell={turn.answerCell}
            isStreaming={turn.answerIsStreaming}
            isActive={Boolean(turn.activeAnswerCell)}
            renderCell={renderCell}
            afterContent={fileChanges}
            conversationId={conversationId}
            announcementId={turn.id}
          />
        </section>
      )}

      {!turn.answerCell && fileChanges}

      {turn.guardianInterruption && renderCell({ cell: turn.guardianInterruption })}
    </div>
  );
});
