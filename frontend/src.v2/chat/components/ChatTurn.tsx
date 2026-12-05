import { memo, useCallback, useMemo, useRef } from "react";
import { loadEarlierToolItems } from "../historyPagination";
import type {
  ChatTurnState,
  ActivityCellState,
  HistoryCellState,
  UserMessageCellState,
} from "../cells/cellTypes";
import { AgentTurn } from "../../agent-loop/components/AgentTurn";
import type { RenderAgentCellArgs } from "../../agent-loop/components/AgentTurn";
import { projectChatTurnToAgentLoop } from "../../agent-loop/projection/project-turn";
import {
  ActivityCell,
  AssistantMarkdownCell,
  CollaborationCell,
  DiffCell,
  ErrorCell,
  ExecCell,
  StatusNoticeCell,
  ContextCompactionCell,
  GuardianReviewCell,
  GuardianWarningCell,
  ThinkingCell,
  UserMessageCell,
} from "../cells";
import { useAppStore } from "../../stores";
import { knownFilePathsForCell } from "../cells/activityCellHelpers";
import { conversationReadingState, createConversationReadingState, TranscriptConversationReadingContext, TranscriptReadingContext, turnReadingState } from "../transcriptReadingState";
import { McpAppInlineSlot } from "../mcp-apps/app-surfaces";
import { OrdinaryVisualizationTranscriptScope } from "../visualizations/OrdinaryVisualizationSurface";
import {
  isToolCallAwaitingApproval,
  isToolCallExecuting,
  type ToolCallRecord,
} from "../../lib/tool-call-reducer";
import { activityKindFromToolRecord } from "../../lib/turn-projection";
import { AsyncUserMessage } from "./AsyncUserMessage";
import { sendChatMessage } from "../sendChatMessage";
import { userMessageAttachmentsForTransport } from "../userMessageInput";
import { commandResultSucceeded, sendClientCommand, sendClientCommandAwaitResult } from "../../protocol/ws-outbox";
import { isLiveTurnFailure } from "../turnErrorRegistry";
import { pushToast } from "../../overlays/ToastContainer";

// ── ChatTurn ────────────────────────────────────────────────────────

export const ChatTurn = memo(function ChatTurn({
  turn,
  defaultProcessExpanded,
  allowCollapseBeforeFinal,
  isTranscriptMode = false,
  readOnly = isTranscriptMode,
  allowFileRevert = !readOnly,
  conversationId,
  sourceThreadId,
  workspaceRoot,
  isLatestTurn = false,
  onBeforeHistoryPrepend,
}: {
  turn: ChatTurnState;
  defaultProcessExpanded?: boolean;
  allowCollapseBeforeFinal?: boolean;
  isTranscriptMode?: boolean;
  readOnly?: boolean;
  allowFileRevert?: boolean;
  /** Conversation that owns artifacts in this transcript.  This is explicit
   * because transcript cells can be rendered while another conversation is
   * active (for example, a child-agent replay). */
  conversationId?: string;
  /** Present only when the visualization has an explicit source transcript. */
  sourceThreadId?: string;
  /** Workspace that owns file paths projected into this transcript. */
  workspaceRoot?: string;
  /** True only for the tail/latest turn in the active thread. */
  isLatestTurn?: boolean;
  onBeforeHistoryPrepend?: () => void;
}) {
  const committedCells = turn.committedCells;
  const conversationReading = useMemo(() => conversationId ? conversationReadingState(conversationId) : createConversationReadingState(), [conversationId]);
  const readingState = useMemo(() => conversationId ? turnReadingState(conversationId, turn.id) : new Map<string, unknown>(), [conversationId, turn.id]);
  const loadingTools = useRef(false);
  const hasMoreHistory = Boolean(turn.toolPage?.remaining && conversationId);
  const loadHistory = useCallback(() => {
    if (!conversationId || !turn.toolPage?.remaining || loadingTools.current) return;
    loadingTools.current = true;
    void loadEarlierToolItems(conversationId, turn.id, onBeforeHistoryPrepend).finally(() => { loadingTools.current = false; });
  }, [conversationId, turn.id, turn.toolPage, onBeforeHistoryPrepend]);
  const processDetailMode = useAppStore((state) => state.viewMode);
  const agentTurn = useMemo(() => {
    const projected = projectChatTurnToAgentLoop(turn, committedCells, processDetailMode);
    // The child provider receives its parent's dispatch as user input, but the
    // child work record must never present that dispatch as the human's bubble.
    return isTranscriptMode ? { ...projected, userCell: null,
      workItems: projected.workItems?.filter((item) => item.kind === "process"),
    } : projected;
  }, [turn, committedCells, processDetailMode, isTranscriptMode]);
  const resourceKey = turn.resourceKey ?? agentTurn.processCells;
  const mcpApps = useMemo(() => [...new Map(agentTurn.processCells.flatMap(cell => cell.kind === "activity"
    ? (cell.toolCallRecords ?? []).flatMap(record => record.mcpApp ? [[record.mcpApp.id, { cell, record }] as const] : [])
    : [])).values()], [agentTurn.processCells]);
  const knownFilePaths = useMemo(() => [...new Set(agentTurn.processCells.flatMap(knownFilePathsForCell))], [resourceKey]);
  const turnUserMessageId = turn.userCell?.id;
  const renderCell = useCallback(
    ({ key, cell, isActive = false, className, afterContent }: RenderAgentCellArgs) => (
      <div key={key} className={className} style={{ position: "relative" }}>
        <HistoryCellRenderer
          cell={cell}
          isActive={isActive}
          isTranscriptMode={readOnly}
          allowFileRevert={allowFileRevert}
          conversationId={conversationId}
          turnId={turn.turnId}
          assistantMessageId={turn.id}
          userMessageId={turnUserMessageId}
          isLatestTurn={isLatestTurn}
          sourceThreadId={sourceThreadId}
          workspaceRoot={workspaceRoot}
          knownFilePaths={knownFilePaths}
          afterContent={afterContent}
        />
      </div>
    ),
    [conversationId, turn.turnId, turn.id, turnUserMessageId, isLatestTurn, sourceThreadId, readOnly, allowFileRevert, workspaceRoot, knownFilePaths],
  );

  return (
    <OrdinaryVisualizationTranscriptScope threadId={conversationId} readOnly={readOnly}>
    <TranscriptConversationReadingContext.Provider value={conversationReading}>
    <TranscriptReadingContext.Provider key={`${conversationId ?? ""}:${turn.id}`} value={readingState}>
    <AgentTurn
      turn={agentTurn}
      renderCell={renderCell}
      defaultProcessExpanded={defaultProcessExpanded}
      allowCollapseBeforeFinal={allowCollapseBeforeFinal ?? isTranscriptMode}
      foldOnCompleteOnly={isTranscriptMode}
      hasMoreHistory={hasMoreHistory}
      onLoadHistory={hasMoreHistory ? loadHistory : undefined}
      persistentContent={conversationId && turn.asyncMessages?.length ? <div className="agent-loop-persistent-apps">
        {turn.asyncMessages?.map(message => <AsyncUserMessage key={message.itemId} message={message} conversationId={conversationId} turnId={turn.turnId} readOnly={readOnly} turnActive={turn.status === "streaming"} />)}
      </div> : undefined}
      collapsedContent={conversationId && mcpApps.length > 0 ? <div className="agent-loop-persistent-apps">
        {mcpApps.map(({ cell, record }) => <McpAppActivity key={record.mcpApp!.id} cell={cell} record={record}
          conversationId={conversationId} workspaceRoot={workspaceRoot} readOnly={readOnly} />)}
      </div> : undefined}
    />
    </TranscriptReadingContext.Provider>
    </TranscriptConversationReadingContext.Provider>
    </OrdinaryVisualizationTranscriptScope>
  );
});

// ── HistoryCellRenderer ─────────────────────────────────────────────

export const HistoryCellRenderer = memo(function HistoryCellRenderer({
  cell,
  isActive = false,
  isTranscriptMode = false,
  allowFileRevert = !isTranscriptMode,
  conversationId,
  turnId,
  assistantMessageId,
  userMessageId,
  isLatestTurn = false,
  sourceThreadId,
  workspaceRoot,
  knownFilePaths,
  afterContent,
}: {
  cell: HistoryCellState;
  isActive?: boolean;
  isTranscriptMode?: boolean;
  allowFileRevert?: boolean;
  conversationId?: string;
  turnId?: string;
  assistantMessageId?: string;
  userMessageId?: string;
  isLatestTurn?: boolean;
  sourceThreadId?: string;
  workspaceRoot?: string;
  knownFilePaths?: string[];
  afterContent?: React.ReactNode;
}) {
  const targetConvId = conversationId || useAppStore.getState().conversationId || undefined;
  const resolvedErrorMessageId = assistantMessageId || (cell.id.startsWith("error-") ? cell.id.slice("error-".length) : cell.id);

  const retryTurn = useCallback(() => {
    if (!targetConvId) return;
    const live = useAppStore.getState();
    const list = live.getVisibleMessages(targetConvId);
    let targetUser = userMessageId
      ? list.find((msg) => msg.role === "user" && msg.id === userMessageId)
      : undefined;
    if (!targetUser && resolvedErrorMessageId) {
      const assistantIdx = list.findIndex((msg) => msg.id === resolvedErrorMessageId);
      if (assistantIdx > 0) {
        for (let i = assistantIdx - 1; i >= 0; i -= 1) {
          if (list[i].role === "user") {
            targetUser = list[i];
            break;
          }
        }
      }
    }
    if (!targetUser && turnId) {
      targetUser = list.find((msg) => msg.role === "user" && msg.turnId === turnId);
    }
    if (!targetUser) return;
    void sendChatMessage({
      displayContent: targetUser.content,
      backendContent: targetUser.backendContent ?? targetUser.content,
      quotedMessage: targetUser.quotedMessage ?? null,
      conversationId: targetConvId,
      contextRefs: targetUser.contextRefs ?? [],
      attachmentRefs: targetUser.attachmentRefs ?? [],
      attachments: userMessageAttachmentsForTransport(targetUser),
      retryFromMessageId: targetUser.id,
    });
  }, [targetConvId, userMessageId, resolvedErrorMessageId, turnId]);

  const forkTurn = useCallback(() => {
    if (!targetConvId) return;
    const live = useAppStore.getState();
    const conv = live.conversations.find((item) => item.id === targetConvId);
    const list = live.getVisibleMessages(targetConvId);
    const anchorMsg = list.find((msg) => msg.id === resolvedErrorMessageId)
      ?? (userMessageId ? list.find((msg) => msg.id === userMessageId) : undefined)
      ?? list.at(-1);
    if (!anchorMsg) return;
    const forkRoot = conv?.worktreePath || conv?.workspaceRoot || "";
    sendClientCommand({
      type: "context.fork",
      conversation_id: targetConvId,
      ...(forkRoot ? { workspace_root: forkRoot } : {}),
      message_id: anchorMsg.id,
      create_branch: true,
      activate: true,
    });
  }, [targetConvId, resolvedErrorMessageId, userMessageId]);

  const switchModelAndRetry = useCallback(async (nextModel: string) => {
    if (!targetConvId || !nextModel) return;
    try {
      const result = await sendClientCommandAwaitResult(
        {
          type: "llm.model.set",
          conversation_id: targetConvId,
          model: nextModel,
          selection_mode: "model",
        },
        "model.set",
        { silent: true },
      );
      if (!commandResultSucceeded(result)) {
        pushToast(result.message || `切换模型 ${nextModel} 失败`, "error", 4500);
        return;
      }
      useAppStore.setState({ currentModel: nextModel });
      retryTurn();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error", 4500);
    }
  }, [targetConvId, retryTurn]);

  switch (cell.kind) {
    case "user_message":
      return <UserMessageCell cell={cell} isTranscriptMode={isTranscriptMode} conversationId={conversationId} turnId={turnId} workspaceRoot={workspaceRoot} />;

    case "status_notice":
      return <StatusNoticeCell cell={cell} />;

    case "guardian_review": return <GuardianReviewCell cell={cell} />;
    case "guardian_warning": return <GuardianWarningCell cell={cell} />;

    case "context_compaction":
      return <ContextCompactionCell cell={cell} />;

    case "thinking":
      return <ThinkingCell cell={cell} isStreaming={cell.isStreaming || isActive} conversationId={conversationId} workspaceRoot={workspaceRoot} knownFilePaths={knownFilePaths} />;

    case "collaboration":
      return <CollaborationCell cell={cell} conversationId={conversationId} isTranscriptMode={isTranscriptMode} />;

    case "activity":
      if (conversationId && cell.toolCallRecords?.some(record => record.mcpApp)) return <>
        {cell.toolCallRecords.map(record => {
          const singleCell = splitActivityCellForRecord(cell, record);
          return record.mcpApp
            ? <McpAppActivity key={record.id} cell={singleCell} record={record} conversationId={conversationId}
                workspaceRoot={workspaceRoot} readOnly={isTranscriptMode} />
            : <ActivityCell key={record.id} cell={singleCell}
                conversationId={conversationId} workspaceRoot={workspaceRoot} />;
        })}
      </>;
      return <ActivityCell cell={cell} conversationId={conversationId} workspaceRoot={workspaceRoot} />;

    case "exec":
      return <ExecCell cell={cell} isActive={isActive} conversationId={conversationId} allowGuardianApproval={!isTranscriptMode} />;

    case "diff":
      return <DiffCell cell={cell} allowRevert={allowFileRevert} conversationId={conversationId} workspaceRoot={workspaceRoot} />;

    case "error": {
      const store = useAppStore.getState();
      const availableModels = store.availableModels;
      const currentModel = store.currentModel;
      const visibleMessages = targetConvId ? store.getVisibleMessages(targetConvId) : store.messages;
      const lastVisibleMessage = visibleMessages.at(-1);
      const isTailErrorMessage = Boolean(
        lastVisibleMessage && (
          lastVisibleMessage.id === resolvedErrorMessageId
          || (turnId && lastVisibleMessage.turnId === turnId)
        ),
      );
      const allowAutoRetry = Boolean(
        !isTranscriptMode
        && isLatestTurn
        && isTailErrorMessage
        && !store.isStreaming
        && isLiveTurnFailure(resolvedErrorMessageId),
      );
      return (
        <ErrorCell
          cell={cell}
          conversationId={conversationId}
          turnId={turnId}
          messageId={resolvedErrorMessageId}
          showSelfHealing={!isTranscriptMode}
          allowAutoRetry={allowAutoRetry}
          onRetry={targetConvId ? retryTurn : undefined}
          onFork={targetConvId ? forkTurn : undefined}
          availableModels={availableModels}
          currentModel={currentModel}
          onSwitchModel={targetConvId ? switchModelAndRetry : undefined}
        />
      );
    }

    case "assistant_markdown":
      return <AssistantMarkdownCell
        cell={cell}
        isTranscriptMode={isTranscriptMode}
        conversationId={conversationId}
        turnId={turnId}
        sourceThreadId={sourceThreadId}
        workspaceRoot={workspaceRoot}
        knownFilePaths={knownFilePaths}
        afterContent={afterContent}
      />;

    default:
      // Live assistant text never reaches this renderer: the turn projection
      // routes a provisional item into the work timeline as process text and
      // the settled answer into the reply area as assistant markdown.
      return null;
  }
});

function splitActivityCellForRecord(cell: ActivityCellState, record: ToolCallRecord): ActivityCellState {
  const totalRecords = cell.toolCallRecords?.length ?? 0;
  const reviews = cell.automaticApprovalReviews?.filter(
    (review) => review.target_item_id === record.id || totalRecords === 1,
  );
  const status: ActivityCellState["status"] = record.status === "success" ? "done"
    : ["failed", "blocked", "timeout"].includes(record.status) ? "failed"
    : record.status === "cancelled" ? "interrupted"
    : record.status === "partial" ? "partial"
    : isToolCallExecuting(record) ? "running"
    : isToolCallAwaitingApproval(record) ? "pending_approval"
    : "pending";
  const guardianDeclined = record.errorKind === "approval_rejected"
    && Boolean(reviews?.some((review) => review.status === "denied"));
  const artifacts = record.artifactId
    ? cell.artifacts?.filter((artifact) => artifact.artifactId === record.artifactId)
    : undefined;
  return {
    ...cell,
    id: `${cell.id}:${record.id}`,
    activityKind: activityKindFromToolRecord(record),
    status,
    toolCallRecords: [record],
    automaticApprovalReviews: reviews,
    guardianDeclined,
    artifacts,
  };
}

function McpAppActivity({ cell, record, conversationId, workspaceRoot, readOnly }: {
  cell: ActivityCellState; record: ToolCallRecord; conversationId: string; workspaceRoot?: string; readOnly: boolean;
}) {
  return <McpAppInlineSlot app={record.mcpApp!} conversationId={conversationId} readOnly={readOnly}
    fallback={<ActivityCell cell={cell}
      conversationId={conversationId} workspaceRoot={workspaceRoot} />} />;
}
