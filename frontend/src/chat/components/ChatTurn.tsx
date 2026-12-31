import { memo, useCallback, useEffect, useMemo, useRef } from "react";
import { loadEarlierToolItems } from "../history-pagination";
import { useLocalInterrupt } from "../local-interrupted-turns";
import type {
  ChatTurnState,
  ActivityCellState,
  HistoryCellState,
  UserMessageCellState,
} from "../cells/cell-types";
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
import { knownFilePathsForCell } from "../cells/activity-cell-helpers";
import { conversationReadingState, createConversationReadingState, TranscriptConversationReadingContext, TranscriptOwnerContext, TranscriptReadingContext, turnReadingState } from "../transcript-reading-state";
import { McpAppInlineSlot } from "../mcp-apps/app-surfaces";
import { OrdinaryVisualizationTranscriptScope } from "../visualizations/OrdinaryVisualizationSurface";
import {
  isToolCallAwaitingApproval,
  isToolCallExecuting,
  type ToolCallRecord,
} from "../../lib/tool-call-reducer";
import { activityKindFromToolRecord } from "../../lib/turn-projection";
import { AsyncUserMessage } from "./AsyncUserMessage";
import { sendChatMessage } from "../send-chat-message";
import { userMessageAttachmentsForTransport } from "../user-message-input";
import { conversationWorkspacePath } from "../../stores/shared-helpers";
import { sendClientCommand } from "../../protocol/ws-outbox";
import * as protocolOutbox from "../../protocol/ws-outbox";
import { isLiveTurnFailure } from "../turn-error-registry";

type ContextCompactResult = { level?: string; message?: string };

/**
 * Send the typed `context.compact` command and await its semantic result.
 * Keeps a fallback to the existing synchronous sender for transports/tests
 * that only expose `sendClientCommand`.
 */
function sendContextCompactCommand(conversationId: string): boolean | Promise<boolean> {
  const command = { type: "context.compact" as const, conversation_id: conversationId };
  let awaitResult: ((cmd: typeof command, expected: string, options?: { timeoutMs?: number }) => Promise<ContextCompactResult>) | null = null;
  try {
    const candidate = (protocolOutbox as unknown as {
      sendClientCommandAwaitResult?: (cmd: typeof command, expected: string, options?: { timeoutMs?: number }) => Promise<ContextCompactResult>;
    }).sendClientCommandAwaitResult;
    if (typeof candidate === "function") awaitResult = candidate;
  } catch {
    awaitResult = null;
  }
  if (!awaitResult) return sendClientCommand(command);
  // Manual compaction can summarize a full context window; allow the same
  // long-operation budget as other slow conversation commands.
  return awaitResult(command, "context.compact", { timeoutMs: 10 * 60_000 }).then((result) => {
    const level = String(result?.level || "").toLowerCase();
    return level !== "error" && level !== "failed";
  }, () => false);
}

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
  const ownerConversationId = useAppStore(state => conversationId ?? state.conversationId);
  const ownerWorkspaceRoot = useAppStore(state => workspaceRoot ?? (conversationId && conversationId !== state.conversationId
    ? conversationWorkspacePath(state.conversations.find(item => item.id === conversationId)) : state.workingDirectory));
  const transcriptOwner = useMemo(() => ({ conversationId: ownerConversationId, workspaceRoot: ownerWorkspaceRoot, readOnly }), [ownerConversationId, ownerWorkspaceRoot, readOnly]);
  const loadingTools = useRef(false);
  const hasMoreHistory = Boolean(turn.toolPage?.remaining && conversationId);
  const loadHistory = useCallback(() => {
    if (!conversationId || !turn.toolPage?.remaining || loadingTools.current) return;
    loadingTools.current = true;
    void loadEarlierToolItems(conversationId, turn.id, onBeforeHistoryPrepend).finally(() => { loadingTools.current = false; });
  }, [conversationId, turn.id, turn.toolPage, onBeforeHistoryPrepend]);
  const processDetailMode = useAppStore((state) => state.viewMode);
  const localStop = useLocalInterrupt(turn.status === "interrupted", turn.turnId, turn.id, ownerConversationId);
  const agentTurn = useMemo(() => {
    const displayed = turn.status === "interrupted" && (ownerConversationId || localStop)
      ? { ...turn, interruptedByThisClient: localStop } : turn;
    const projected = projectChatTurnToAgentLoop(displayed, committedCells, processDetailMode);
    // The child provider receives its parent's dispatch as user input, but the
    // child work record must never present that dispatch as the human's bubble.
    return isTranscriptMode ? { ...projected, userCell: null,
      workItems: projected.workItems?.filter((item) => item.kind === "process"),
    } : projected;
  }, [turn, committedCells, processDetailMode, isTranscriptMode, ownerConversationId, localStop]);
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
    <TranscriptOwnerContext.Provider value={transcriptOwner}>
    <TranscriptReadingContext.Provider key={`${conversationId ?? ""}:${turn.id}`} value={readingState}>
    <AgentTurn
      turn={agentTurn}
      conversationId={conversationId}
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
    </TranscriptOwnerContext.Provider>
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
  const recoveryOwner = useMemo(() => ({ available: !isTranscriptMode }), [targetConvId, isTranscriptMode, cell.kind]);
  useEffect(() => {
    if (cell.kind !== "error") return;
    recoveryOwner.available = !isTranscriptMode;
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.conversationId !== previous.conversationId
        || state.pendingConversationSwitchId !== previous.pendingConversationSwitchId
        || state.activeConversationDraftId !== previous.activeConversationDraftId
        || state.workingDirectory !== previous.workingDirectory) recoveryOwner.available = false;
    });
    return () => {
      recoveryOwner.available = false;
      unsubscribe();
    };
  }, [recoveryOwner, isTranscriptMode, cell.kind]);
  const canRecover = useCallback(() => {
    const state = useAppStore.getState();
    return recoveryOwner.available && !isTranscriptMode && Boolean(targetConvId)
      && state.conversationId === targetConvId && !state.pendingConversationSwitchId
      && !state.activeConversationDraftId;
  }, [recoveryOwner, isTranscriptMode, targetConvId]);
  const resolvedErrorMessageId = assistantMessageId || (cell.id.startsWith("error-") ? cell.id.slice("error-".length) : cell.id);

  const retryTurn = useCallback(() => {
    if (!targetConvId || !canRecover()) return;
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
  }, [targetConvId, userMessageId, resolvedErrorMessageId, turnId, canRecover]);

  const forkTurn = useCallback(() => {
    if (!targetConvId || !canRecover()) return;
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
  }, [targetConvId, resolvedErrorMessageId, userMessageId, canRecover]);

  const chooseModel = useCallback(() => {
    if (canRecover()) document.dispatchEvent(new CustomEvent("open-model-menu", { detail: { view: "advanced" } }));
  }, [canRecover]);

  const compactTurn = useCallback(() => {
    if (!targetConvId || !canRecover()) return Promise.resolve(false);
    return sendContextCompactCommand(targetConvId);
  }, [targetConvId, canRecover]);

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
        && !store.settingsOpen
        && !store.modelsOpen
        && isLiveTurnFailure(resolvedErrorMessageId),
      );
      return (
        <ErrorCell
          cell={cell}
          conversationId={conversationId}
          turnId={turnId}
          messageId={resolvedErrorMessageId}
          allowAutoRetry={allowAutoRetry}
          onRetry={!isTranscriptMode && targetConvId ? retryTurn : undefined}
          onFork={!isTranscriptMode && targetConvId ? forkTurn : undefined}
          onChooseModel={!isTranscriptMode && targetConvId ? chooseModel : undefined}
          onCompact={!isTranscriptMode && targetConvId ? compactTurn : undefined}
        />
      );
    }

    case "assistant_markdown":
      return <AssistantMarkdownCell
        cell={cell}
        isTranscriptMode={isTranscriptMode}
        isLatestTurn={isLatestTurn}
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
