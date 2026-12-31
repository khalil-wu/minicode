import { useI18n, type Locale, type Translate, type TranslationKey } from "../../i18n";
// Desktop JNYD → bw7M: the overview and child journal keep their own scroll
// surfaces. The journal continues to use the same real transcript projection.
import { PromptSourceIcon } from "../../lib/prompt-source-icons";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isImeComposingEvent } from "../../hooks/useFocusTrap";
import { projectMessagesToTurns } from "../../chat/chat-surface-state";
import { ChatTurn } from "../../chat/components/ChatTurn";
import { ChatSearch, type ChatSearchHandle } from "../../chat/ChatSearch";
import { TranscriptSearchContext } from "../../chat/TranscriptSearchContext";
import { Search } from "../../lib/icons";
import type { ChatTurnState } from "../../chat/cells/cell-types";
import { projectChatTurnToAgentLoop } from "../../agent-loop/projection/project-turn";
import {
  hydrateMessages,
  type BackendTranscriptMessage,
} from "../../chat/transcript-hydration";
import { AgentAvatar } from "../../components/AgentAvatar";
import { subagentModelPatch } from "../../lib/subagent-model";
import { formatModelLabel } from "../../lib/model-label";
import { workspaceRootsEqual } from "../../lib/workspace-path";
import { MarkdownRenderer } from "../../chat/messages/MarkdownRenderer";
import { useSharedSecondTick } from "../../lib/shared-tick";
import { SubagentPlanReviewCard } from "../../chat/InlineAgentPrompt";
import {
  projectAgentViews,
  agentRowPreview,
  agentRelativeTimeLabel,
  type AgentView,
  type AgentLink,
} from "../../lib/agent-view-model";
import {
  commandResultSucceeded,
  sendClientCommandAwaitResult,
} from "../../protocol/ws-outbox";
import { useAppStore } from "../../stores";
import { capabilityFeatureEnabled } from "../../protocol/capabilities";
import type { ChatMessage, PendingAskUser, SubagentState } from "../../stores/types";
import { pushToast } from "../../overlays/ToastContainer";
import "./SubagentsTab.css";

type TranscriptPresentationSource = "none" | "durable" | "push";

type TranscriptExecutionMetadata = Pick<Partial<SubagentState>,
  "model" | "provider" | "reasoningEffort" | "workspaceRoot" | "agentPath" | "mailboxEpoch"
  | "acceptedAt" | "startedAt" | "completedAt" | "lastAssistantMessageAt" | "recencyAt">;

type TranscriptPresentation = {
  ownerId: string | null;
  conversationId: string | null;
  workspaceRoot: string;
  messages: ChatMessage[];
  seq: number;
  source: TranscriptPresentationSource;
  executionMetadata: TranscriptExecutionMetadata;
  runtimeStatus?: string;
};

const emptyTranscriptPresentation = (): TranscriptPresentation => ({
  ownerId: null,
  conversationId: null,
  workspaceRoot: "",
  messages: [],
  seq: -1,
  source: "none",
  executionMetadata: {},
});

const AGENT_UI_TEXT: Record<string, string> = {
  "Needs attention": "需要处理",
  "Running": "运行中",
  "Waiting": "等待中",
  "Completed": "已完成",
  "Collecting results": "整理结果中",
  "Skipped": "已跳过",
  "Queued": "排队中",
  "Result retained": "已保留结果",
  "Partially completed": "部分完成",
  "Stopped": "已停止",
  "Cancelled": "已取消",
  "Failed": "失败",
  "Merged into main task": "已由主任务接管",
  "Task failed": "任务执行失败",
  "Available result retained": "已保留可用结果",
  "Partial work completed": "已完成部分工作",
  "Stopped by you": "已由你停止",
  "Task cancelled": "任务已取消",
  "Waiting for prerequisite work": "等待前置任务完成",
  "Waiting to start": "等待启动",
  "Task completed": "任务已完成",
  "Working": "正在执行",
  "Required read or search tools are unavailable": "缺少必要的读取或搜索能力",
  "A matching task is already running": "相同任务已在处理中",
  "Queued behind other delegated work": "任务较多，正在依次处理",
  "Paused; available results were kept": "任务已暂停，现有结果已保留",
};

const agentUiText = (value: string): string => AGENT_UI_TEXT[value] ?? value;

const relativeTimeText = (value: string, t: Translate): string => {
  if (!value) return "";
  if (value === "Just now" || value === "刚刚") return t("刚刚");
  const match = value.match(/^(\d+)\s*(分钟|小时|天)$/);
  if (match) return t(match[2] === "分钟" ? "{count}分钟前" : match[2] === "小时" ? "{count}小时前" : "{count}天前", { count: match[1] });
  const englishMatch = value.match(/^(\d+)\s*(m|h|d)\s+ago$/i);
  if (!englishMatch) return value;
  const unit = englishMatch[2].toLowerCase() === "m" ? "分钟" : englishMatch[2].toLowerCase() === "h" ? "小时" : "天";
  return t(unit === "分钟" ? "{count}分钟前" : unit === "小时" ? "{count}小时前" : "{count}天前", { count: englishMatch[1] });
};

type FormatMessage = ReturnType<typeof useI18n>["formatMessage"];
const LIVE_STATUS_MESSAGE = {
  working: { id: "localConversation.subagentsPanel.working", defaultMessage: "Working" },
  usingTool: { id: "localConversation.subagentsPanel.usingTool", defaultMessage: "Using a tool" },
  webSearch: { id: "localConversation.subagentsPanel.webSearch", defaultMessage: "Searching the web" },
} as const;
const statusText = (view: AgentView, t: Translate, formatMessage: FormatMessage): string => {
  if (view.liveStatus) {
    const message = LIVE_STATUS_MESSAGE[view.liveStatus];
    return formatMessage({ id: message.id, defaultMessage: message.defaultMessage });
  }
  return t(agentUiText(view.statusLabel) as TranslationKey);
};
const reasoningLabels: Record<string, TranslationKey | "Max" | "Ultra"> = {
  none: "无", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "Max", ultra: "Ultra",
};
const reasoningText = (effort: string, t: Translate, locale: Locale): string => {
  if (effort === "low" && locale === "zh-CN") return "轻度";
  const label = reasoningLabels[effort];
  return label && label !== "Ultra" && label !== "Max" ? t(label) : label ?? effort;
};
const subagentDurationUnits = (["day", "hour", "minute", "second"] as const)
  .map((unit) => new Intl.NumberFormat("en", { style: "unit", unit, unitDisplay: "narrow" }));

const agentElapsedText = (startedAt: number | undefined, now: number): string => {
  if (!startedAt) return "";
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (seconds < 1) return "";
  const values = [
    Math.floor(seconds / 86400),
    Math.floor(seconds / 3600) % 24,
    Math.floor((seconds % 3600) / 60),
    seconds % 60,
  ];
  return values
    .flatMap((value, index) => (value ? [subagentDurationUnits[index].format(value)] : []))
    .join(" ");
};
const AgentGlyph = ({ seed, status, large = false }: { seed: string; status?: AgentView["status"]; large?: boolean }) => {
  return (
    <AgentAvatar
      className="subagents-glyph"
      identityKey={seed}
      status={status}
      showStatus={false}
      size={large ? "large" : "small"}
    />
  );
};

const AgentRow = ({
  view,
  source,
  onOpen,
  stopping = false,
  hasStopError = false,
  onStop,
}: {
  view: AgentView;
  source: SubagentState;
  onOpen: () => void;
  stopping?: boolean;
  hasStopError?: boolean;
  onStop?: () => void;
}) => {
  const { t, formatMessage, locale } = useI18n();
  const isEn = locale === "en-US";
  const active = view.canStop;
  const now = useSharedSecondTick(active ? Boolean(view.startedAt) : Boolean(source.lastAssistantMessageAt ?? source.recencyAt));
  const publishedPreview = useMemo(() => agentRowPreview(source), [source]);
  const relativeTimeLabel = active ? "" : agentRelativeTimeLabel(source, now);
  const preview = publishedPreview ?? (active ? t("正在执行") : undefined);
  const elapsed = active ? agentElapsedText(view.startedAt, now) : "";
  const messageAt = source.lastAssistantMessageAt ?? source.recencyAt;
  const isRetryStop = Boolean(view.cleanupPending || hasStopError);
  const stopLabel = stopping
    ? (isEn ? "Stopping…" : "停止中…")
    : isRetryStop
      ? (isEn ? "Retry stop" : "重试停止")
      : (isEn ? "Stop" : "停止");
  const stopAriaLabel = stopping
    ? (isEn ? `Stopping ${view.title}` : `正在停止子智能体：${view.title}`)
    : isRetryStop
      ? (isEn ? `Retry stopping ${view.title}` : `重试停止子智能体：${view.title}`)
      : (isEn ? `Stop ${view.title}` : `停止子智能体：${view.title}`);
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
      <button
        type="button"
        className="subagents-row"
        data-status={view.status}
        data-preview={preview ? "true" : "false"}
        aria-label={t("打开子智能体任务：{name}", { name: view.title })}
        style={{ flex: 1, minWidth: 0 }}
        onClick={onOpen}
      >
        <AgentGlyph seed={view.avatarSeed} status={view.status} />
        <span className="subagents-row-copy">
          <span className="subagents-row-heading">
            <span className="subagents-row-title">{view.title}</span>
            {active ? <span className="subagents-row-trailing">
              <span className="subagents-row-status">{statusText(view, t, formatMessage)}</span>
              {elapsed && <span className="subagents-row-time">{elapsed}</span>}
            </span> : relativeTimeLabel && (
              <time className="subagents-row-time" dateTime={new Date(messageAt!).toISOString()}>{relativeTimeText(relativeTimeLabel, t)}</time>
            )}
          </span>
          {preview && <span className="subagents-row-preview">{preview}</span>}
          {!active && <span className="sr-only">{statusText(view, t, formatMessage)}</span>}
        </span>
      </button>
      {active && onStop && (
        <button
          type="button"
          className="subagents-editor-button"
          disabled={stopping}
          aria-busy={stopping || undefined}
          aria-label={stopAriaLabel}
          title={stopLabel}
          style={{ flex: "0 0 auto", minHeight: 24, padding: "2px 8px" }}
          onClick={(event) => {
            event.stopPropagation();
            onStop();
          }}
        >
          {stopLabel}
        </button>
      )}
    </div>
  );
};

const AgentRelationLink = ({ agent, onOpen }: { agent: AgentLink; onOpen: (agent: AgentLink) => void }) => (
  <button type="button" className="subagents-relation-link" onClick={() => onOpen(agent)}>
    <AgentAvatar identityKey={agent.id} size="small" showStatus={false} />
    <span>{agent.title}</span>
  </button>
);

const ONE_HOUR_MS = 60 * 60 * 1000;
const TEN_MINUTES_MS = 10 * 60 * 1000;

const normalizeEpochMs = (value?: number): number | null => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  if (value < 1_000_000_000) return null;
  return value < 100_000_000_000 ? value * 1000 : value;
};

const computeTurnTimestampSeparators = (turns: ChatTurnState[], nowMs: number): Array<number | null> => {
  let previousRole: "user" | "assistant" | null = null;
  let previousSentAtMs: number | null = null;
  let seenUserTurn = false;
  return turns.map((turn) => {
    let markerMs: number | null = null;
    if (turn.userCell) {
      const userMs = normalizeEpochMs(turn.userCell.createdAt);
      if (userMs !== null && (
        (!seenUserTurn && nowMs - userMs > ONE_HOUR_MS)
        || (previousRole === "assistant" && previousSentAtMs !== null && userMs - previousSentAtMs > ONE_HOUR_MS)
      )) {
        markerMs = userMs;
      }
      seenUserTurn = true;
      previousRole = "user";
      previousSentAtMs = userMs;
    }
    const assistantStartMs = normalizeEpochMs(turn.startedAt ?? turn.finalAnswerCell?.createdAt ?? turn.completedAt);
    const assistantEndMs = normalizeEpochMs(turn.completedAt ?? turn.finalAnswerCell?.createdAt ?? turn.startedAt);
    if (assistantStartMs !== null) {
      if (
        markerMs === null
        && previousRole === "assistant"
        && previousSentAtMs !== null
        && assistantStartMs - previousSentAtMs > TEN_MINUTES_MS
      ) {
        markerMs = assistantStartMs;
      }
      previousRole = "assistant";
      previousSentAtMs = assistantEndMs ?? assistantStartMs;
    }
    return markerMs;
  });
};

const calendarDayDiff = (left: Date, right: Date): number =>
  (Date.UTC(left.getFullYear(), left.getMonth(), left.getDate())
    - Date.UTC(right.getFullYear(), right.getMonth(), right.getDate())) / 86_400_000;

const SubagentTimestampSeparator = ({ sentAtMs, nowMs, locale }: { sentAtMs: number; nowMs: number; locale: Locale }) => {
  const sentDate = new Date(sentAtMs);
  const nowDate = new Date(nowMs);
  const daysAgo = Math.max(calendarDayDiff(nowDate, sentDate), 0);
  const date = daysAgo <= 1
    ? (() => {
        const label = new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-daysAgo, "day");
        return locale.startsWith("en") ? `${label.charAt(0).toUpperCase()}${label.slice(1)}` : label;
      })()
    : daysAgo <= 7
      ? new Intl.DateTimeFormat(locale, { weekday: "long" }).format(sentDate)
      : daysAgo <= 365
        ? new Intl.DateTimeFormat(locale, { weekday: "short", month: "short", day: "numeric" }).format(sentDate)
        : new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", year: "numeric" }).format(sentDate);
  const time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(sentDate);
  const useAtConnector = daysAgo > 7 && locale.startsWith("en");
  const ariaLabel = useAtConnector ? `${date} at ${time}` : `${date} ${time}`;

  return (
    <div className="subagents-timestamp-separator" role="separator" aria-label={ariaLabel} data-markdown-copy="exclude">
      <time className="subagents-timestamp-time" dateTime={sentDate.toISOString()}>
        <span className="subagents-timestamp-day">{date}</span>
        {useAtConnector ? ` at ${time}` : ` ${time}`}
      </time>
    </div>
  );
};

const AgentDetail = ({
  agentId,
  title,
  view,
  executionMetadata,
  isLive,
  onBack,
  onOpenRelated,
  stopping = false,
  stopError = "",
  onStop,
  canInteract = false,
  sendingFollowUp = false,
  followUpError = "",
  onSendFollowUp,
  transcriptMessages,
  turns,
  hasCompleteFinalAnswer,
  workspaceRoot,
  conversationId,
  transcriptLoading,
  transcriptError,
  source,
  planRequest,
}: {
  agentId: string;
  title: string;
  view?: AgentView;
  executionMetadata: TranscriptExecutionMetadata;
  isLive: boolean;
  onBack: () => void;
  onOpenRelated: (agent: AgentLink) => void;
  stopping?: boolean;
  stopError?: string;
  onStop?: () => void;
  canInteract?: boolean;
  sendingFollowUp?: boolean;
  followUpError?: string;
  onSendFollowUp?: (message: string) => Promise<boolean>;
  transcriptMessages: ChatMessage[];
  turns: ChatTurnState[];
  hasCompleteFinalAnswer: boolean;
  workspaceRoot: string;
  /** The parent conversation owns the child journal's persisted artifacts. */
  conversationId?: string;
  transcriptLoading: boolean;
  transcriptError: string;
  source?: SubagentState;
  planRequest?: PendingAskUser;
}) => {
  const { t, formatMessage, locale } = useI18n();
  const isEn = locale === "en-US";
  const [mountNowMs] = useState(() => Date.now());
  const [followUpDraft, setFollowUpDraft] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const searchRef = useRef<ChatSearchHandle>(null);
  const detailBodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setSearchOpen(false);
  }, [agentId]);
  const timestampSeparators = useMemo(() => computeTurnTimestampSeparators(turns, mountNowMs), [turns, mountNowMs]);
  const metadata = source ?? executionMetadata;
  const executionWorkspaceRoot = metadata.workspaceRoot ?? "";
  const finalAnswer = turns.at(-1)?.finalAnswerCell;
  // A preceding answer or interrupted partial cannot replace a newer retained
  // result. Only the same complete final answer makes that extra copy redundant.
  const hasCanonicalResult = hasCompleteFinalAnswer
    && finalAnswer?.markdownSource.trim() === view?.resultContent?.trim();
  const hasCanonicalError = turns.some(turn => turn.committedCells.some(cell => cell.kind === "error"
    && (view?.resultError?.trim() === cell.message.trim()
      || view?.resultError?.trim() === `RuntimeError: ${cell.message.trim()}`)));
  const canStopAgent = Boolean(view?.canStop && onStop);
  const isRetryStop = Boolean(view?.cleanupPending || stopError);
  const stopButtonLabel = stopping
    ? (isEn ? "Stopping…" : "停止中…")
    : isRetryStop
      ? (isEn ? "Retry stop" : "重试停止")
      : (isEn ? "Stop" : "停止");
  const stopButtonAriaLabel = stopping
    ? (isEn ? "Stopping subagent" : "正在停止子智能体")
    : isRetryStop
      ? (isEn ? "Retry stopping subagent" : "重试停止子智能体")
      : (isEn ? "Stop subagent" : "停止子智能体");

  const submitFollowUp = async () => {
    const trimmed = followUpDraft.trim();
    if (!trimmed || sendingFollowUp || !onSendFollowUp) return;
    const ok = await onSendFollowUp(trimmed);
    if (ok) setFollowUpDraft("");
  };

  return (
    <section
      className="subagents-detail"
      aria-label={t("子智能体任务详情：{name}", { name: title })}
      data-search-active={searchOpen || undefined}
      onKeyDown={(event) => {
        if (isImeComposingEvent(event)) {
          if (event.key === "Escape") event.stopPropagation();
          return;
        }
        if (event.defaultPrevented) return;
        if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "f") {
          event.preventDefault();
          event.stopPropagation();
          if (searchOpen) searchRef.current?.focusAndSelect();
          else setSearchOpen(true);
          return;
        }
        if (event.key === "Escape" && searchOpen) {
          event.preventDefault();
          event.stopPropagation();
          setSearchOpen(false);
        }
      }}
    >
      {searchOpen && (
        <ChatSearch
          ref={searchRef}
          containerRef={detailBodyRef}
          conversationId={null}
          enableTargetScopes={false}
          onClose={() => setSearchOpen(false)}
        />
      )}
      <header className="subagents-detail-header">
        <button
          type="button"
          className="subagents-back"
          aria-label={formatMessage({ id: "localConversation.subagentsPanel.back", defaultMessage: "Back to subagents" })}
          onClick={onBack}
        >
          <PromptSourceIcon icon="arrow-left" />
        </button>
        <AgentGlyph seed={agentId} status={view?.status} large />
        <span className="subagents-detail-heading">
          <strong title={title}>{title}</strong>
        </span>
        {metadata.model && <span className="subagents-detail-model" title={[metadata.provider, metadata.model, metadata.reasoningEffort].filter(Boolean).join(" · ")}>
          {formatModelLabel(metadata.model, "--", { stripGptPrefix: false })}{metadata.reasoningEffort ? ` · ${reasoningText(metadata.reasoningEffort, t, locale)}` : ""}
        </span>}
        <button
          type="button"
          className="subagents-editor-button"
          aria-label={t("在对话中搜索")}
          title={t("在对话中搜索")}
          aria-pressed={searchOpen}
          style={{ flex: "0 0 auto", minHeight: 24, padding: "2px 6px", display: "inline-flex", alignItems: "center" }}
          onClick={() => setSearchOpen((value) => !value)}
        >
          <Search size={13} aria-hidden="true" />
        </button>
        {canStopAgent && (
          <button
            type="button"
            className="subagents-editor-button"
            disabled={stopping}
            aria-busy={stopping || undefined}
            aria-label={stopButtonAriaLabel}
            title={stopButtonLabel}
            style={{ flex: "0 0 auto", minHeight: 24, padding: "2px 10px" }}
            onClick={onStop}
          >
            {stopButtonLabel}
          </button>
        )}
      </header>

      <div ref={detailBodyRef} className="subagents-detail-body">
        <TranscriptSearchContext.Provider value={searchOpen}>
        <div className="subagents-context" aria-label={t("任务关系")}>
          {view?.canStop && <span role="status">{statusText(view, t, formatMessage)}</span>}
          {view?.effectiveStatus === "blocked" && view.blockedDependencies.length > 0 && <div className="subagents-relation">
            <span>{t("正在等待")}</span>
            {view.blockedDependencies.map((agent) => <AgentRelationLink key={agent.id} agent={agent} onOpen={onOpenRelated} />)}
          </div>}
        </div>
        {planRequest?.planReview && <SubagentPlanReviewCard request={planRequest} review={planRequest.planReview} />}
        {view?.canStop && view.status === "attention" && !planRequest && !view.resultError && !view.cleanupPending && (
          <div className="subagents-attention" role="status">{view.summary}</div>
        )}
        {view?.cleanupPending && (
          <div className="subagents-transcript-error" role="status">
            <span>{view.cleanupReason ?? t("进程退出尚未确认，请重试停止")}</span>
            {onStop && (
              <button
                type="button"
                className="subagents-editor-button"
                disabled={stopping}
                aria-busy={stopping || undefined}
                style={{ flex: "0 0 auto", minHeight: 24, padding: "2px 10px" }}
                onClick={onStop}
              >
                {stopping ? (isEn ? "Stopping…" : "停止中…") : (isEn ? "Retry stop" : "重试停止")}
              </button>
            )}
          </div>
        )}
        {stopError && (
          <div className="subagents-transcript-error" role="alert">
            <span>{stopError}</span>
            {canStopAgent && !view?.cleanupPending && (
              <button
                type="button"
                className="subagents-editor-button"
                disabled={stopping}
                aria-busy={stopping || undefined}
                style={{ flex: "0 0 auto", minHeight: 24, padding: "2px 10px" }}
                onClick={onStop}
              >
                {stopping ? (isEn ? "Stopping…" : "停止中…") : (isEn ? "Retry stop" : "重试停止")}
              </button>
            )}
          </div>
        )}
        {view?.resultError && !hasCanonicalError && (
          <div className="subagents-transcript-error" role="alert">
            <span>{view.resultError}</span>
          </div>
        )}
        {transcriptError && (
          <div className="subagents-transcript-error" role="status">
            <span>{transcriptError}</span>
          </div>
        )}
        {transcriptLoading && transcriptMessages.length === 0 && (
          <div className="subagents-transcript-loading">{t("正在载入工作详情…")}</div>
        )}
        {!transcriptLoading && !transcriptError && turns.length === 0 && (
          <div className="subagents-transcript-empty">
            {isLive ? t("子智能体正在启动，工作记录会实时显示在这里。") : view?.resultContent ? t("此任务保留了结果，暂无可回放的工作记录。") : t("这个子智能体没有可回放的工作记录。")}
          </div>
        )}
        {turns.length > 0 && (
          <div className="subagents-transcript" aria-label={t("子智能体工作记录")}>
            {turns.map((turn, index) => (
              <Fragment key={turn.id}>
                {timestampSeparators[index] != null && (
                  <SubagentTimestampSeparator sentAtMs={timestampSeparators[index]!} nowMs={mountNowMs} locale={locale} />
                )}
                <ChatTurn
                  turn={turn}
                  isTranscriptMode
                  readOnly
                  conversationId={conversationId}
                  workspaceRoot={executionWorkspaceRoot}
                  allowFileRevert={Boolean(executionWorkspaceRoot && workspaceRootsEqual(executionWorkspaceRoot, workspaceRoot))}
                />
              </Fragment>
            ))}
          </div>
        )}
        {view?.resultContent && !hasCanonicalResult && <div className="subagents-retained-result" aria-label={t("保留结果")}>
          <div className="subagents-retained-result-content md-prose"><MarkdownRenderer content={view.resultContent} conversationId={conversationId} workspaceRoot={executionWorkspaceRoot} /></div>
        </div>}
        </TranscriptSearchContext.Provider>
      </div>
      {canInteract && onSendFollowUp && (
        <form
          className="subagents-followup-composer"
          data-subagent-interactive-composer="true"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 6,
            padding: "8px 10px",
            borderTop: "1px solid var(--border-subtle)",
            background: "var(--surface-base)",
          }}
          onSubmit={(event) => {
            event.preventDefault();
            void submitFollowUp();
          }}
        >
          {followUpError && (
            <div className="subagents-transcript-error" role="alert">
              <span>{followUpError}</span>
            </div>
          )}
          <div style={{ display: "flex", alignItems: "flex-end", gap: 6 }}>
            <textarea
              rows={2}
              value={followUpDraft}
              disabled={sendingFollowUp}
              aria-label={isEn ? `Send follow-up to ${title}` : `向后台代理 ${title} 发送追问`}
              placeholder={isLive
                ? (isEn ? "Send follow-up instruction to background agent…" : "向运行中的后台代理发送追加指令…")
                : (isEn ? "Send follow-up to resume background agent…" : "发送追问以继续此后台代理…")}
              style={{
                flex: 1,
                minHeight: 34,
                maxHeight: 120,
                resize: "vertical",
                padding: "6px 8px",
                borderRadius: 6,
                border: "1px solid var(--border-subtle)",
                background: "var(--surface-panel, var(--surface-base))",
                color: "var(--text-primary)",
                fontSize: 12,
                fontFamily: "inherit",
              }}
              onChange={(event) => setFollowUpDraft(event.target.value)}
              onKeyDown={(event) => {
                if (isImeComposingEvent(event)) return;
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void submitFollowUp();
                }
              }}
            />
            <button
              type="submit"
              className="subagents-editor-button"
              disabled={sendingFollowUp || !followUpDraft.trim()}
              aria-busy={sendingFollowUp || undefined}
              style={{ flex: "0 0 auto", minHeight: 30, padding: "4px 10px" }}
            >
              {sendingFollowUp ? (isEn ? "Sending…" : "发送中…") : (isEn ? "Send" : "发送")}
            </button>
          </div>
        </form>
      )}
    </section>
  );
};

const EMPTY_SUBAGENTS: SubagentState[] = [];
const subagentsForOwner = (state: ReturnType<typeof useAppStore.getState>, owner: string | null) => owner === state.conversationId
  ? state.subagents : state.conversationAgentStates[owner ?? ""]?.subagents ?? EMPTY_SUBAGENTS;

const focusedOwnerRequest = (state: ReturnType<typeof useAppStore.getState>, id: string | null) => {
  const request = state.focusedSubagentRequest;
  return request?.id === id && (request.readOnly || (request.conversationId === state.conversationId
    && request.workspaceRoot === state.workingDirectory)) ? request : undefined;
};

const focusedOwnerIsCurrent = (id: string, conversationId: string | null, workspaceRoot: string) => {
  const state = useAppStore.getState();
  const request = focusedOwnerRequest(state, id);
  return state.focusedSubagentId === id && (request
    ? request.conversationId === conversationId && request.workspaceRoot === workspaceRoot
    : state.conversationId === conversationId && state.workingDirectory === workspaceRoot);
};

const ownerCanMutate = (id: string, conversationId: string, workspaceRoot: string) => {
  const state = useAppStore.getState();
  return state.conversationId === conversationId && state.workingDirectory === workspaceRoot
    && !focusedOwnerRequest(state, id)?.readOnly
    && !state.conversations.find(item => item.id === conversationId)?.archived;
};

export const SubagentsTab = () => {
  const { t, formatMessage, locale } = useI18n();
  const [visibleGroupLimits, setVisibleGroupLimits] = useState<Map<string, number>>(() => new Map());
  const focusedAgentId = useAppStore((state) => state.focusedSubagentId);
  const requestedAgent = useAppStore((state) => state.focusedSubagentRequest);
  const liveConversationId = useAppStore(state => state.conversationId);
  const liveWorkingDirectory = useAppStore(state => state.workingDirectory);
  const explicitOwner = requestedAgent?.id === focusedAgentId && (requestedAgent.readOnly
    || (requestedAgent.conversationId === liveConversationId && requestedAgent.workspaceRoot === liveWorkingDirectory)) ? requestedAgent : undefined;
  const conversationId = explicitOwner ? explicitOwner.conversationId : liveConversationId;
  const workingDirectory = explicitOwner ? explicitOwner.workspaceRoot : liveWorkingDirectory;
  const ownerArchived = useAppStore(state => Boolean(state.conversations.find(item => item.id === conversationId)?.archived));
  const readOnly = Boolean(explicitOwner?.readOnly || ownerArchived || conversationId !== liveConversationId || workingDirectory !== liveWorkingDirectory);
  const subagents = useAppStore(state => subagentsForOwner(state, conversationId));
  const setSelectedAgentId = useAppStore((state) => state.setFocusedSubagentId);
  const pendingActionRef = useRef<{ id: string; conversationId: string; workspaceRoot: string } | null>(null);
  const [stoppingIds, setStoppingIds] = useState<Set<string>>(() => new Set());
  const [stopErrors, setStopErrors] = useState<Record<string, string>>({});
  const [sendingFollowUpIds, setSendingFollowUpIds] = useState<Set<string>>(() => new Set());
  const [followUpErrors, setFollowUpErrors] = useState<Record<string, string>>({});
  const stopInFlightRef = useRef<Set<string>>(new Set());
  const followUpInFlightRef = useRef<Set<string>>(new Set());
  const stopScopeSeqRef = useRef(0);
  const [transcriptPresentation, setTranscriptPresentation] = useState<TranscriptPresentation>(
    emptyTranscriptPresentation,
  );
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [transcriptError, setTranscriptError] = useState("");
  const transcriptRequestRef = useRef(0);
  const actionRequestRef = useRef(0);
  useEffect(() => {
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      const owner = focusedOwnerRequest(state, state.focusedSubagentId);
      const previousOwner = focusedOwnerRequest(previous, previous.focusedSubagentId);
      if (state.focusedSubagentId !== previous.focusedSubagentId
        || state.focusedSubagentRequest !== previous.focusedSubagentRequest
        || (owner ? owner.conversationId : state.conversationId) !== (previousOwner ? previousOwner.conversationId : previous.conversationId)
        || (owner ? owner.workspaceRoot : state.workingDirectory) !== (previousOwner ? previousOwner.workspaceRoot : previous.workingDirectory)) {
        transcriptRequestRef.current += 1;
        actionRequestRef.current += 1;
      }
    });
    return () => {
      transcriptRequestRef.current += 1;
      actionRequestRef.current += 1;
      unsubscribe();
    };
  }, []);
  const transcriptPresentationRef = useRef<TranscriptPresentation>(emptyTranscriptPresentation());
  const views = useMemo(() => projectAgentViews(subagents), [subagents]);
  const subagentsById = useMemo(() => new Map(subagents.map(agent => [agent.id, agent])), [subagents]);
  const pendingAskUser = useAppStore((state) => state.pendingAskUser);
  const askUserQueue = useAppStore((state) => state.askUserQueue);
  const runtimeCapabilities = useAppStore((state) => state.runtimeCapabilities);
  const agentEditorEnabled = capabilityFeatureEnabled(runtimeCapabilities, "agent_editor", true);
  const focusedView = views.find((view) => view.id === focusedAgentId);
  const ownedRequest = explicitOwner;
  const selectedAgentId = focusedView || ownedRequest ? focusedAgentId : null;
  const selectedView = selectedAgentId ? focusedView : undefined;
  const selectedAgent = selectedAgentId ? subagentsById.get(selectedAgentId) : undefined;
  const visibleTranscript = transcriptPresentation.ownerId === selectedAgentId
    && transcriptPresentation.conversationId === conversationId
    && transcriptPresentation.workspaceRoot === workingDirectory
    ? transcriptPresentation
    : emptyTranscriptPresentation();
  const commitTranscriptPresentation = useCallback((next: TranscriptPresentation) => {
    transcriptPresentationRef.current = next;
    setTranscriptPresentation(next);
  }, []);

  const loadTranscript = useCallback(async (id: string) => {
    if (!conversationId) return;
    const requestId = ++transcriptRequestRef.current;
    const ownerConversationId = conversationId;
    setTranscriptLoading(true);
    setTranscriptError("");
    try {
      const result = await sendClientCommandAwaitResult({
        type: "subagent.transcript",
        subagent_id: id,
        conversation_id: conversationId,
        workspace_root: workingDirectory || undefined,
      }, "subagent.transcript", { silent: true });
      if (
        requestId !== transcriptRequestRef.current
        || !focusedOwnerIsCurrent(id, ownerConversationId, workingDirectory)
      ) return;
      const currentAgent = subagentsForOwner(useAppStore.getState(), ownerConversationId).find((agent) => agent.id === id);
      const responseEpoch = result.data?.mailbox_epoch;
      const responsePath = result.data?.agent_path;
      if (typeof responseEpoch === "number" && typeof currentAgent?.mailboxEpoch === "number"
        && (responseEpoch < currentAgent.mailboxEpoch || (responseEpoch === currentAgent.mailboxEpoch
          && typeof responsePath === "string" && currentAgent.agentPath && responsePath !== currentAgent.agentPath))) return;
      const resultLevel = String(result.level || "").toLowerCase();
      if (!commandResultSucceeded(result)) {
        setTranscriptError(result.message || "无法读取子智能体工作记录。");
        return;
      }
      const rawMessages = Array.isArray(result.data?.messages)
        ? result.data.messages as BackendTranscriptMessage[]
        : [];
      const responseSeq = Number(result.data?.seq ?? 0);
      const currentPresentation = transcriptPresentationRef.current;
      if (
        currentPresentation.ownerId === id
        && currentPresentation.conversationId === ownerConversationId
        && currentPresentation.workspaceRoot === workingDirectory
        && Number.isFinite(responseSeq)
        && (
          responseSeq < currentPresentation.seq
          || (responseSeq === currentPresentation.seq && currentPresentation.source === "push")
        )
      ) return;
      const responseWorkspaceRoot = result.data?.workspace_root;
      const executionMetadata: TranscriptExecutionMetadata = {
        ...subagentModelPatch(result.data ?? {}, currentAgent),
        ...(typeof responsePath === "string" ? { agentPath: responsePath } : {}),
        ...(typeof responseEpoch === "number" ? { mailboxEpoch: responseEpoch } : {}),
        ...(typeof responseWorkspaceRoot === "string" ? { workspaceRoot: responseWorkspaceRoot } : {}),
        ...(typeof result.data?.accepted_at === "number" ? { acceptedAt: result.data.accepted_at } : {}),
        ...(typeof result.data?.started_at === "number" ? { startedAt: result.data.started_at } : {}),
        ...(typeof result.data?.last_assistant_message_at === "number" ? { lastAssistantMessageAt: result.data.last_assistant_message_at } : {}),
        ...(typeof result.data?.recency_at === "number" ? { recencyAt: result.data.recency_at } : {}),
        ...(typeof result.data?.completed_at === "number" ? { completedAt: result.data.completed_at }
          : result.data?.completed_at === null ? { completedAt: undefined } : {}),
      };
      const runtimeStatus = typeof result.data?.status === "string" ? result.data.status : undefined;
      if (currentAgent) useAppStore.getState().updateSubagent(id, executionMetadata, ownerConversationId);
      if (resultLevel === "warning") {
        commitTranscriptPresentation({ ...currentPresentation, executionMetadata, runtimeStatus });
        setTranscriptError(result.message || "无法读取子智能体工作记录。");
        return;
      }
      const nextSeq = Number.isFinite(responseSeq) ? responseSeq : 0;
      const hydrated = hydrateMessages(rawMessages);
      commitTranscriptPresentation({
        ownerId: id,
        conversationId: ownerConversationId,
        workspaceRoot: workingDirectory,
        messages: hydrated,
        seq: nextSeq,
        source: "durable",
        executionMetadata,
        runtimeStatus,
      });
    } catch (error) {
      if (requestId !== transcriptRequestRef.current
        || !focusedOwnerIsCurrent(id, ownerConversationId, workingDirectory)) return;
      setTranscriptError(error instanceof Error ? error.message : "无法读取子智能体工作记录。");
    } finally {
      if (requestId === transcriptRequestRef.current) setTranscriptLoading(false);
    }
  }, [conversationId, workingDirectory, commitTranscriptPresentation]);

  useEffect(() => {
    pendingActionRef.current = null;
    actionRequestRef.current += 1;
    transcriptRequestRef.current += 1;
    setTranscriptLoading(false);
    setTranscriptError("");
    if (!selectedAgentId || !conversationId) {
      commitTranscriptPresentation(emptyTranscriptPresentation());
      return;
    }
    const current = subagentsForOwner(useAppStore.getState(), conversationId).find((agent) => agent.id === selectedAgentId);
    const hasPushedSnapshot = current?.transcriptSeq != null;
    commitTranscriptPresentation({
      ownerId: selectedAgentId,
      conversationId,
      workspaceRoot: workingDirectory,
      messages: current?.transcriptMessages ?? [],
      seq: current?.transcriptSeq ?? -1,
      source: hasPushedSnapshot ? "push" : "none",
      executionMetadata: {},
    });
    void loadTranscript(selectedAgentId);
  }, [
    conversationId,
    selectedAgentId,
    requestedAgent,
    workingDirectory,
    commitTranscriptPresentation,
    loadTranscript,
  ]);

  useEffect(() => {
    if (!selectedAgentId || selectedAgent?.transcriptSeq == null) return;
    const pushedMessages = selectedAgent.transcriptMessages ?? [];
    const currentPresentation = transcriptPresentationRef.current;
    if (
      currentPresentation.ownerId === selectedAgentId
      && currentPresentation.conversationId === conversationId
      && currentPresentation.workspaceRoot === workingDirectory
      && selectedAgent.transcriptSeq <= currentPresentation.seq
    ) return;
    transcriptRequestRef.current += 1;
    setTranscriptLoading(false);
    setTranscriptError("");
    commitTranscriptPresentation({
      ownerId: selectedAgentId,
      conversationId,
      workspaceRoot: workingDirectory,
      messages: pushedMessages,
      seq: selectedAgent.transcriptSeq,
      source: "push",
      executionMetadata: {},
    });
  }, [
    selectedAgent?.transcriptMessages,
    selectedAgent?.transcriptSeq,
    selectedAgentId,
    conversationId,
    workingDirectory,
    commitTranscriptPresentation,
  ]);

  const fetchResult = useCallback(async (id: string) => {
    if (!conversationId) return;
    if (pendingActionRef.current?.id === id) return;
    const ownerConversationId = conversationId;
    const requestId = ++actionRequestRef.current;
    const action = { id, conversationId, workspaceRoot: workingDirectory };
    pendingActionRef.current = action;
    try {
      const result = await sendClientCommandAwaitResult({
        type: "subagent.status",
        subagent_id: id,
        include_result: true,
        conversation_id: conversationId,
        workspace_root: workingDirectory || undefined,
      }, "subagent.status");
      if (requestId !== actionRequestRef.current || useAppStore.getState().conversationId !== ownerConversationId
        || useAppStore.getState().workingDirectory !== workingDirectory) return;
      if (!commandResultSucceeded(result)) {
        pushToast(result.message || "获取子智能体结果失败。", "error", 4000);
      } else if (String(result.level || "").toLowerCase() === "warning" && result.message) {
        pushToast(result.message, "warning", 3500);
      }
    } catch (error) {
      if (requestId !== actionRequestRef.current || useAppStore.getState().conversationId !== ownerConversationId
        || useAppStore.getState().workingDirectory !== workingDirectory) return;
      pushToast(error instanceof Error ? error.message : "获取子智能体结果失败。", "error", 4000);
    } finally {
      if (pendingActionRef.current === action) pendingActionRef.current = null;
    }
  }, [conversationId, workingDirectory]);

  useEffect(() => {
    stopScopeSeqRef.current += 1;
    stopInFlightRef.current.clear();
    followUpInFlightRef.current.clear();
    setStoppingIds(new Set());
    setStopErrors({});
    setSendingFollowUpIds(new Set());
    setFollowUpErrors({});
  }, [conversationId, workingDirectory]);

  useEffect(() => {
    const stoppableIds = new Set(views.filter((view) => view.canStop).map((view) => view.id));
    setStopErrors((current) => {
      const keys = Object.keys(current);
      if (keys.every((key) => stoppableIds.has(key))) return current;
      const next: Record<string, string> = {};
      for (const key of keys) {
        if (stoppableIds.has(key)) next[key] = current[key];
      }
      return next;
    });
  }, [views]);

  const cancelSubagent = useCallback(async (id: string) => {
    if (!conversationId || readOnly || stopInFlightRef.current.has(id)) return;
    const scopeSeq = stopScopeSeqRef.current;
    const ownerConversationId = conversationId;
    const ownerWorkspaceRoot = workingDirectory;
    const fallbackError = locale === "en-US" ? "Failed to stop subagent. Please try again." : "停止子智能体失败，请重试停止。";
    const isScopeCurrent = () =>
      scopeSeq === stopScopeSeqRef.current
      && ownerCanMutate(id, ownerConversationId, ownerWorkspaceRoot);

    if (!isScopeCurrent()) return;

    stopInFlightRef.current.add(id);
    setStoppingIds((current) => {
      const next = new Set(current);
      next.add(id);
      return next;
    });
    setStopErrors((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    try {
      const result = await sendClientCommandAwaitResult({
        type: "subagent.cancel",
        subagent_id: id,
        conversation_id: ownerConversationId,
        workspace_root: ownerWorkspaceRoot || undefined,
      }, "subagent.cancel", { silent: true });
      if (!isScopeCurrent()) return;
      const resultLevel = String(result.level || "").toLowerCase();
      if (!commandResultSucceeded(result)) {
        const message = result.message || fallbackError;
        setStopErrors((current) => ({ ...current, [id]: message }));
        pushToast(message, "error", 4000);
      } else if (resultLevel === "warning" && result.message) {
        setStopErrors((current) => ({ ...current, [id]: result.message }));
        pushToast(result.message, "warning", 3500);
      }
    } catch (error) {
      if (!isScopeCurrent()) return;
      const message = error instanceof Error && error.message ? error.message : fallbackError;
      setStopErrors((current) => ({ ...current, [id]: message }));
      pushToast(message, "error", 4000);
    } finally {
      if (scopeSeq === stopScopeSeqRef.current) {
        stopInFlightRef.current.delete(id);
        setStoppingIds((current) => {
          if (!current.has(id)) return current;
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      }
    }
  }, [conversationId, workingDirectory, locale, readOnly]);

  const sendSubagentFollowUp = useCallback(async (id: string, message: string): Promise<boolean> => {
    const trimmed = message.trim();
    if (!conversationId || readOnly || !trimmed || followUpInFlightRef.current.has(id)) return false;
    const scopeSeq = stopScopeSeqRef.current;
    const ownerConversationId = conversationId;
    const ownerWorkspaceRoot = workingDirectory;
    const fallbackError = locale === "en-US" ? "Failed to send follow-up to background agent." : "向后台代理发送指令失败，请重试。";
    const isScopeCurrent = () =>
      scopeSeq === stopScopeSeqRef.current
      && ownerCanMutate(id, ownerConversationId, ownerWorkspaceRoot);

    if (!isScopeCurrent()) return false;

    followUpInFlightRef.current.add(id);
    setSendingFollowUpIds((current) => {
      const next = new Set(current);
      next.add(id);
      return next;
    });
    setFollowUpErrors((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    try {
      const result = await sendClientCommandAwaitResult({
        type: "followup_task",
        target: id,
        message: trimmed,
        conversation_id: ownerConversationId,
        workspace_root: ownerWorkspaceRoot || "",
      }, "followup_task", { silent: true });
      if (!isScopeCurrent()) return false;
      if (!commandResultSucceeded(result)) {
        const errorText = result.message || fallbackError;
        setFollowUpErrors((current) => ({ ...current, [id]: errorText }));
        pushToast(errorText, "error", 4000);
        return false;
      }
      return true;
    } catch (error) {
      if (!isScopeCurrent()) return false;
      const errorText = error instanceof Error && error.message ? error.message : fallbackError;
      setFollowUpErrors((current) => ({ ...current, [id]: errorText }));
      pushToast(errorText, "error", 4000);
      return false;
    } finally {
      if (scopeSeq === stopScopeSeqRef.current) {
        followUpInFlightRef.current.delete(id);
        setSendingFollowUpIds((current) => {
          if (!current.has(id)) return current;
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      }
    }
  }, [conversationId, workingDirectory, locale, readOnly]);

  const transcriptIsLive = selectedView ? selectedView.status === "running" || selectedView.status === "waiting"
    : ["pending", "running", "blocked"].includes(visibleTranscript.runtimeStatus ?? "");
  const transcriptWorkspaceRoot = (selectedAgent ?? visibleTranscript.executionMetadata).workspaceRoot ?? "";
  const transcriptTurns = useMemo(() => projectMessagesToTurns(visibleTranscript.messages, transcriptIsLive, transcriptWorkspaceRoot),
    [visibleTranscript.messages, transcriptIsLive, transcriptWorkspaceRoot]);
  const latestTranscriptTurn = transcriptTurns.at(-1);
  const transcriptHasResult = useMemo(() => Boolean(latestTranscriptTurn
    && projectChatTurnToAgentLoop(latestTranscriptTurn).hasCompleteFinalAnswer), [latestTranscriptTurn]);
  useEffect(() => {
    if (!readOnly && selectedView?.needsResult && !transcriptLoading && !transcriptHasResult
      && (visibleTranscript.source !== "none" || transcriptError)) void fetchResult(selectedView.id);
  }, [selectedView?.id, selectedView?.needsResult, transcriptLoading, transcriptHasResult, visibleTranscript.source, transcriptError, fetchResult, readOnly]);

  if (selectedAgentId) {
    const planRequest = selectedAgent && !readOnly ? [pendingAskUser, ...askUserQueue].find((request) =>
      ["pending", "running", "blocked"].includes(selectedAgent.status)
      && request?.conversationId === conversationId && request?.planReview?.subagentId === selectedAgentId
      && (!selectedAgent.activePlanRequestId || selectedAgent.activePlanRequestId === request.requestId),
    ) ?? undefined : undefined;
    const canInteractBackground = Boolean(
      conversationId
      && !readOnly
      && selectedAgent
      && !selectedAgent.readOnly
      && (selectedAgent.background || selectedView?.executionMode === "background"),
    );
    return (
      <AgentDetail
        key={`${conversationId}:${selectedAgentId}`}
        agentId={selectedAgentId}
        title={selectedView?.title ?? ownedRequest?.displayName ?? ""}
        view={selectedView}
        executionMetadata={visibleTranscript.executionMetadata}
        isLive={transcriptIsLive}
        source={selectedAgent}
        planRequest={planRequest}
        onBack={() => setSelectedAgentId(null)}
        onOpenRelated={agent => setSelectedAgentId(agent.id, agent.title, { conversationId, workspaceRoot: workingDirectory, readOnly })}
        stopping={stoppingIds.has(selectedAgentId)}
        stopError={stopErrors[selectedAgentId] ?? ""}
        onStop={!readOnly && selectedView?.canStop ? () => { void cancelSubagent(selectedAgentId); } : undefined}
        canInteract={canInteractBackground}
        sendingFollowUp={sendingFollowUpIds.has(selectedAgentId)}
        followUpError={followUpErrors[selectedAgentId] ?? ""}
        onSendFollowUp={canInteractBackground ? (text) => sendSubagentFollowUp(selectedAgentId, text) : undefined}
        transcriptMessages={visibleTranscript.messages}
        turns={transcriptTurns}
        hasCompleteFinalAnswer={transcriptHasResult}
        workspaceRoot={workingDirectory}
        conversationId={conversationId || undefined}
        transcriptLoading={transcriptLoading}
        transcriptError={transcriptError}
      />
    );
  }

  const overviewViews = views.filter((view) => {
    if (!["error", "cancelled"].includes(view.effectiveStatus)) return true;
    const source = subagentsById.get(view.id)!;
    // A rejected dispatch is retained by its real parent tool record. A child
    // which actually worked keeps a route to its failed/interrupted journal.
    return Boolean((source.startedAt ?? 0) > 0 || (source.iteration ?? 0) > 0 || (source.toolCallCount ?? 0) > 0
      || source.transcriptMessages?.some((message) => message.role === "assistant"
        && (message.content.trim() || message.blocks?.some((block) => block.type === "tool_call"
          || block.type === "process" || block.type === "text" && block.content.trim()))));
  });
  const recencyFor = (view: AgentView) => {
    const source = subagentsById.get(view.id)!;
    return source.recencyAt ?? 0;
  };
  const activeViews = overviewViews.filter((view) => view.canStop).sort((left, right) => recencyFor(right) - recencyFor(left));
  const completedViews = overviewViews.filter((view) => !view.canStop).sort((left, right) => recencyFor(right) - recencyFor(left));
  const waitingCount = activeViews.filter((view) => view.status !== "running").length;
  const groups = [
    { key: "active", label: t("进行中"), items: activeViews, initialLimit: 4 },
    { key: "completed", label: t("已完成"), items: completedViews, initialLimit: 10 },
  ] as const;

  return (
    <div className="subagents-tab">
      <div className="subagents-groups">
        {groups.map((group) => {
          const items = group.items;
          if (items.length === 0 && group.key !== "active") return null;
          const disclosureKey = `${conversationId}:${group.key}`;
          const visibleLimit = visibleGroupLimits.get(disclosureKey) ?? group.initialLimit;
          const visibleItems = items.slice(0, visibleLimit);
          const expanded = visibleItems.length === items.length;
          // bw7M passes the entire active section as its increment; completed
          // history uses EwI5's default increment of 50. Forty retained children
          // therefore render ten rows followed by "Show 30 more".
          const increment = group.key === "active" ? items.length : 50;
          const nextRevealCount = Math.min(items.length - visibleItems.length, increment);

          return (
            <section
              key={group.key}
              className="subagents-group"
              data-group={group.key}
              aria-label={t("{label}，{count} 项", { label: group.label, count: items.length })}
            >
              <h2 className="subagents-group-heading">
                <span className="subagents-group-title">{group.key === "active"
                  ? formatMessage({ id: "localConversation.subagentsPanel.active", defaultMessage: "Active · {count}" }, { count: items.length })
                  : formatMessage({ id: "localConversation.subagentsPanel.done", defaultMessage: "Done · {count}" }, { count: items.length })}</span>
                {group.key === "active" && (waitingCount > 0 || agentEditorEnabled) && (
                  <span className="subagents-group-heading-meta">
                    {waitingCount > 0 && <span className="subagents-group-waiting">{t("{count} 个等待中", { count: waitingCount })}</span>}
                    {agentEditorEnabled && (
                      <button
                        type="button"
                        className="subagents-editor-button"
                        aria-label={t("打开智能体编辑器")}
                        onClick={() => {
                          const state = useAppStore.getState();
                          if (capabilityFeatureEnabled(state.runtimeCapabilities, "agent_editor", true) && !state.agentEditorOpen) {
                            state.toggleAgentEditor();
                          }
                        }}
                      >
                        {t("自定义智能体")}
                      </button>
                    )}
                  </span>
                )}
              </h2>
              <div className="subagents-list">
                {group.key === "active" && items.length === 0 && (
                  <div className="subagents-group-empty">
                    {locale === "en-US" ? "No open subagents" : "没有已开启的子智能体"}
                  </div>
                )}
                {visibleItems.map((view) => (
                  <AgentRow
                    key={view.id}
                    view={view}
                    source={subagentsById.get(view.id)!}
                    stopping={stoppingIds.has(view.id)}
                    hasStopError={Boolean(stopErrors[view.id])}
                    onStop={view.canStop ? () => { void cancelSubagent(view.id); } : undefined}
                    onOpen={() => {
                      setSelectedAgentId(view.id, view.title);
                    }}
                  />
                ))}
              </div>
              {items.length > group.initialLimit && <button type="button" className="subagents-show-more"
                aria-expanded={visibleItems.length > group.initialLimit} aria-label={expanded ? t("收起{label}子智能体", { label: group.label }) : t("再显示 {count} 个{label}子智能体", { count: nextRevealCount, label: group.label })}
                onClick={() => setVisibleGroupLimits((current) => {
                  const next = new Map(current);
                  next.set(disclosureKey, expanded ? group.initialLimit : Math.min(items.length, visibleLimit + increment));
                  return next;
                })}>{expanded ? t("收起") : t("再显示 {count} 个", { count: nextRevealCount })}</button>}
            </section>
          );
        })}
      </div>
    </div>
  );
};
