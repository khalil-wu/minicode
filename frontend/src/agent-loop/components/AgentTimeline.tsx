import { Fragment, memo, useContext, useEffect, useId, useMemo, useState } from "react";
import type React from "react";
import { useShallow } from "zustand/react/shallow";
import { PencilLine, TerminalSquare } from "../../lib/icons";
import { AgentAvatar } from "../../components/AgentAvatar";
import { ProcessDisclosureChevron } from "../../components/ProcessDisclosureChevron";
import { formatCellDuration } from "../../chat/cells/cell-status";
import { agentsForReferences, projectAgentViews } from "../../lib/agent-view-model";
import { collaborationAgentDisplayName } from "../../chat/cells/collaboration-agent-display-name";
import type { CollaborationCellState } from "../../chat/cells/cell-types";
import { useAppStore } from "../../stores";
import type { AgentLoopProcessCell } from "../projection/project-turn";
import type { RenderAgentCell } from "./AgentTurn";
import { withStableRenderKeys } from "./render-keys";
import { guardianActionSummary, GuardianReviewGlyph } from "../../chat/cells/GuardianReviewCell";
import { ToolGlyph } from "../../chat/tool-utils";
import {
  isWebFetchActivity,
  commandActionKind,
  commandActionTarget,
  fileLabel,
  readableTimelineTitle,
  recordInputTarget,
  stringArg,
} from "../../chat/cells/activity-cell-helpers";
import { isProviderReasoningSummary } from "../../lib/provider-reasoning";
import { isProviderStreamError } from "../../lib/provider-progress";
import { latestReasoningSummary } from "../../lib/reasoning-summary";
import { useTranscriptSearch } from "../../chat/TranscriptSearchContext";
import { ProcessDetailReadingContext, TranscriptOwnerContext, useTranscriptReadingPreference } from "../../chat/transcript-reading-state";
import { ProcessShimmer, ProcessShimmerContext } from "../../components/ProcessShimmer";
import { useProcessDisclosure } from "./useProcessDisclosure";
import { useActivitySummary } from "./useActivitySummary";
import { useSharedSecondTick } from "../../lib/shared-tick";
import { formatElapsedSeconds } from "../../lib/elapsed-seconds";
import { useI18n, type Translate, type TranslationKey, type Locale } from "../../i18n";
import "./AgentTimeline.css";

/** Message descriptors aligned to Codex 49173 (509236.6d399853fc.js: Unth / slFZ / X1Rl). */
export const UNTH_MESSAGES = {
  workedFor: { id: "localConversation.workedFor", defaultMessage: "Worked for {time}" },
  workedForActivity: { id: "localConversation.workedFor.v2", defaultMessage: "Worked for {time}" },
  worked: { id: "localConversation.agentActivity.completed", defaultMessage: "Worked" },
  workingFor: { id: "localConversation.workingFor", defaultMessage: "Working for {time}" },
  working: { id: "localConversation.working", defaultMessage: "Working" },
  userStopped: { id: "localConversation.userStopped", defaultMessage: "You stopped" },
  userStoppedAfter: { id: "localConversation.userStoppedAfter", defaultMessage: "You stopped after {time}" },
  paused: { id: "localConversation.paused", defaultMessage: "Paused" },
  workActivity: { id: "localConversation.workActivity", defaultMessage: "Activity" },
  deniedActionsCount: {
    id: "localConversation.deniedActionsCount",
    defaultMessage: "{count, plural, one {# denied action} other {# denied actions}}",
  },
  deniedActionsTooltip: {
    id: "localConversation.deniedActionsTooltip",
    defaultMessage: "{count, plural, one {Auto-review denied # action. View the action and why it was denied.} other {Auto-review denied # actions. View the actions and why they were denied.}}",
  },
} as const;

/** Message descriptors aligned to Codex 49173 (509236.6d399853fc.js: reasoningItem). */
export const REASONING_MESSAGES = {
  thought: { id: "reasoningItem.thought", defaultMessage: "Thought" },
  thoughtWithElapsed: { id: "reasoningItem.thoughtWithElapsed", defaultMessage: "Thought for {elapsed}" },
} as const;

export type WorkedDividerStatus = "worked" | "working" | "stopped" | "paused" | "unknown";

export function WorkedDurationDivider({
  status = "worked",
  durationMs,
  startedAt,
  deniedActionCount = 0,
  description,
  headerAction,
  isCollapsed,
  controlsId,
  onToggle,
}: {
  status?: WorkedDividerStatus;
  durationMs?: number | null;
  startedAt?: number;
  deniedActionCount?: number;
  description?: React.ReactNode;
  headerAction?: React.ReactNode;
  isCollapsed: boolean;
  controlsId?: string;
  onToggle: (openDenied?: boolean) => void;
}) {
  const { formatMessage, locale } = useI18n();
  const isZh = locale === "zh-CN";
  const isWorking = status === "working";
  const liveStart = isWorking && typeof startedAt === "number" && Number.isFinite(startedAt) ? startedAt : null;
  const now = useSharedSecondTick(liveStart !== null);
  const elapsedMs = isWorking ? (liveStart === null ? null : now - liveStart) : (durationMs ?? null);
  const timeLabel = formatElapsedSeconds(elapsedMs, locale, status === "worked");

  let label: string;
  switch (status) {
    case "unknown":
      label = formatMessage({
        id: UNTH_MESSAGES.workActivity.id,
        defaultMessage: isZh ? "活动" : UNTH_MESSAGES.workActivity.defaultMessage,
      });
      break;
    case "paused":
      label = formatMessage({
        id: UNTH_MESSAGES.paused.id,
        defaultMessage: isZh ? "已暂停" : UNTH_MESSAGES.paused.defaultMessage,
      });
      break;
    case "working":
      label = elapsedMs != null && elapsedMs >= 1000 && timeLabel
        ? formatMessage({
            id: UNTH_MESSAGES.workingFor.id,
            defaultMessage: isZh ? "处理中，已用时 {time}" : UNTH_MESSAGES.workingFor.defaultMessage,
          }, { time: timeLabel })
        : formatMessage({
            id: UNTH_MESSAGES.working.id,
            defaultMessage: isZh ? "处理中" : UNTH_MESSAGES.working.defaultMessage,
          });
      break;
    case "stopped":
      label = timeLabel
        ? formatMessage({
            id: UNTH_MESSAGES.userStoppedAfter.id,
            defaultMessage: isZh ? "你已停止，已用时 {time}" : UNTH_MESSAGES.userStoppedAfter.defaultMessage,
          }, { time: timeLabel })
        : formatMessage({
            id: UNTH_MESSAGES.userStopped.id,
            defaultMessage: isZh ? "你已停止" : UNTH_MESSAGES.userStopped.defaultMessage,
          });
      break;
    case "worked":
    default:
      label = timeLabel
        ? formatMessage({
            id: UNTH_MESSAGES.workedFor.id,
            defaultMessage: isZh ? "用时 {time}" : UNTH_MESSAGES.workedFor.defaultMessage,
          }, { time: timeLabel })
        : formatMessage({
            id: UNTH_MESSAGES.worked.id,
            defaultMessage: isZh ? "已完成" : UNTH_MESSAGES.worked.defaultMessage,
          });
      break;
  }

  const expanded = !isCollapsed;
  const deniedTooltip = deniedActionCount > 0
    ? formatMessage({
        id: UNTH_MESSAGES.deniedActionsTooltip.id,
        defaultMessage: isZh
          ? "{count, plural, one {自动审核拒绝了 # 项操作。查看该操作及其被拒原因。} other {自动审核拒绝了 # 项操作。查看这些操作及其被拒原因。}}"
          : UNTH_MESSAGES.deniedActionsTooltip.defaultMessage,
      }, { count: deniedActionCount })
    : undefined;
  const deniedLabel = deniedActionCount > 0
    ? formatMessage({
        id: UNTH_MESSAGES.deniedActionsCount.id,
        defaultMessage: isZh
          ? "{count, plural, one {# 次操作被拒绝} other {# 次操作被拒绝}}"
          : UNTH_MESSAGES.deniedActionsCount.defaultMessage,
      }, { count: deniedActionCount })
    : undefined;

  return (
    <div className="agent-loop-worked-divider">
      <div
        className="agent-loop-worked-divider-row"
        data-has-header-action={headerAction != null ? "true" : undefined}
      >
        <button
          type="button"
          className="agent-loop-worked-divider-button"
          data-turn-disclosure-button=""
          data-has-denied-actions={deniedActionCount > 0 ? "true" : undefined}
          data-has-header-action={headerAction != null ? "true" : undefined}
          aria-expanded={expanded}
          aria-controls={controlsId}
          onClick={(event) => {
            const openDenied = isCollapsed
              && deniedActionCount > 0
              && event.target instanceof Element
              && event.target.closest("[data-denied-action-count]") != null;
            onToggle(openDenied);
          }}
        >
          <span className="agent-loop-worked-divider-label">{label}</span>
          <ProcessDisclosureChevron expanded={expanded} className="agent-loop-worked-divider-chevron" />
          {deniedActionCount > 0 && (
            <span
              className="agent-loop-worked-divider-denied"
              data-denied-action-count="true"
              title={deniedTooltip}
            >
              <GuardianReviewGlyph size={14} />
              <span>{deniedLabel}</span>
            </span>
          )}
        </button>
        {headerAction}
      </div>
      {description != null && (
        <div className="agent-loop-worked-divider-description">{description}</div>
      )}
    </div>
  );
}

type TimelineGroupKind = "work" | "thinking" | "narration" | "context" | "notice" | "subagent_completion" | "collaboration";
type TimelineGroup = {
  key: string;
  kind: TimelineGroupKind;
  cells: AgentLoopProcessCell[];
  segment?: number;
};

export const isProcessNarration = (cell: AgentLoopProcessCell): boolean => cell.kind === "thinking"
  && !cell.collapsible && !["provider", "reasoning"].includes(cell.source);

export const isStreamErrorActivityCell = (cell: AgentLoopProcessCell): boolean => {
  if (cell.kind !== "activity" || !cell.progress) return false;
  return isProviderStreamError({
    id: cell.id,
    status: cell.status === "running" ? "running" : cell.status === "failed" ? "failed" : cell.status === "partial" ? "partial" : "completed",
    retryAttempt: cell.progress.retryAttempt,
    maxRetries: cell.progress.maxRetries,
    message: cell.progress.text || "",
    providerState: cell.progress.providerState,
    phase: cell.progress.phase,
    errorMessage: cell.progress.errorMessage,
  });
};

/** Structured compaction check aligned to 49173 (contextCompaction item type).
 * Accepts legacy `status_notice` cells only via structured metadata or canonical compaction IDs. */
export const isContextCompactionCell = (cell: AgentLoopProcessCell): boolean => {
  if (cell.kind === "context_compaction") return true;
  if (cell.kind !== "status_notice") return false;
  const noticeKind = (cell as { noticeKind?: string }).noticeKind;
  if (noticeKind === "context_compaction") return true;
  return cell.id === "compact" || cell.id.startsWith("compact-") || cell.id.startsWith("context-compaction-");
};

const timelineGroupKind = (cell: AgentLoopProcessCell): TimelineGroupKind => {
  if (cell.kind === "thinking") {
    return isProcessNarration(cell) ? "narration" : "thinking";
  }
  if (cell.kind === "collaboration") {
    return cell.action === "completed" && cell.entries.length > 0 ? "subagent_completion" : "collaboration";
  }
  if (cell.kind === "error" || isStreamErrorActivityCell(cell)) return "notice";
  if (cell.kind === "guardian_review" && cell.review.status !== "in_progress") return "notice";
  if (isContextCompactionCell(cell)) return "context";
  if (cell.kind === "status_notice") return "notice";
  return "work";
};

const cellSegment = (cell: AgentLoopProcessCell): number | undefined => {
  if (cell.kind === "activity" || cell.kind === "exec" || cell.kind === "thinking" || cell.kind === "collaboration" || cell.kind === "guardian_review") return cell.segment;
  return undefined;
};

const groupTimelineCells = (cells: AgentLoopProcessCell[]): TimelineGroup[] => {
  const groups: TimelineGroup[] = [];
  const groupCounts = new Map<string, number>();
  for (const cell of cells) {
    // Native activity units exclude reasoning items. Their summary belongs to
    // the live status; the original cell stays in the transcript projection.
    if (cell.kind === "thinking" && isProviderReasoningSummary(cell)) continue;
    const kind = timelineGroupKind(cell);
    const segment = cellSegment(cell);
    const previous = groups.at(-1);
    const joinsPrevious = previous?.kind === kind && (
      kind === "subagent_completion"
        ? cell.kind === "collaboration" && previous.cells[0]?.kind === "collaboration" && previous.cells[0].status === cell.status
        : kind !== "work"
          || (segment !== undefined && previous.segment === segment
            && (cell.kind === "guardian_review" || workLabel(cell) !== undefined)
            && (previous.cells[0].kind === "guardian_review" || workLabel(previous.cells[0]) !== undefined))
    );
    if (joinsPrevious) {
      previous.cells.push(cell);
    } else {
      const scope = `${kind}:${segment ?? cell.id}`;
      const ordinal = groupCounts.get(scope) ?? 0;
      groupCounts.set(scope, ordinal + 1);
      groups.push({ key: `${scope}:${ordinal}`, kind, cells: [cell], segment });
    }
  }
  return groups;
};

type WorkLabel = "Edit" | "Run" | "Read" | "List" | "Search" | "WebSearch" | "Fetch" | "Browse";
const reviewingAction = (cell: AgentLoopProcessCell) => cell.kind === "activity" || cell.kind === "exec"
  ? cell.automaticApprovalReviews?.find(review => review.status === "in_progress") : undefined;
const WORK_COPY = {
  Edit: ["编辑文件", "编辑了文件", "编辑了文件"], Run: ["运行命令", "运行了命令", "运行了命令"],
  Read: ["读取文件", "已读取文件", "读取文件"], List: ["读取文件", "已读取文件", "读取文件"],
  Search: ["读取文件", "已读取文件", "读取文件"], WebSearch: ["搜索网页", "已搜索网页", "搜索了网页"],
  Fetch: ["读取网页", "已读取网页", "读取了网页"], Browse: ["浏览网页", "已浏览网页", "浏览了网页"],
} as const satisfies Record<WorkLabel, readonly [TranslationKey, TranslationKey, TranslationKey]>;

const workLabel = (cell: AgentLoopProcessCell): WorkLabel | undefined => {
  if (cell.kind === "exec") {
    const kind = commandActionKind(cell.commandActions);
    return kind === "fileRead" ? "Read" : kind === "workspaceSearch" ? "Search" : kind === "workspaceList" ? "List" : "Run";
  }
  if (cell.kind === "activity" && cell.activityKind === "commandExecution") return "Run";
  if (cell.kind === "diff" || (cell.kind === "activity" && cell.activityKind === "fileChange")) return "Edit";
  if (cell.kind === "activity" && cell.activityKind === "workspaceList") return "List";
  if (cell.kind === "activity" && cell.activityKind === "workspaceSearch") return "Search";
  if (cell.kind === "activity" && cell.activityKind === "fileRead") return "Read";
  if (cell.kind === "activity" && isWebFetchActivity(cell)) return "Fetch";
  if (cell.kind === "activity" && cell.activityKind === "webSearch") {
    const names = (cell.toolCallRecords ?? []).map((record) => String(record.name || "").toLowerCase());
    if (names.length > 0 && names.every((name) => /web_search|websearch|^web(?:__|\.)run$/.test(name))) return "WebSearch";
  }
  if (cell.kind === "activity" && cell.activityKind === "browser") return "Browse";
  return undefined;
};

const unfinishedWork = (cell: AgentLoopProcessCell): boolean => Boolean(reviewingAction(cell))
  || cell.kind === "guardian_review" && cell.review.status === "in_progress"
  || "status" in cell && ["running", "pending", "pending_approval"].includes(cell.status);

const explorationWork = (cell: AgentLoopProcessCell): boolean => ["Read", "List", "Search"].includes(workLabel(cell) || "");

const workFilePaths = (cell: AgentLoopProcessCell): string[] => cell.kind === "diff" ? cell.files.map(file => file.path)
  : cell.kind === "activity" ? (cell.toolCallRecords ?? []).flatMap(record =>
    record.diff?.files?.length ? record.diff.files.map(file => file.path) : [recordInputTarget(record)]).filter(Boolean)
  : [];

const normalizeWorkPath = (path: string): string => path.trim().replace(/^\.\/+/, "").replace(/\\/g, "/");

const activeExplorationTitle = (cell: AgentLoopProcessCell, t: Translate): string | undefined => {
  const label = workLabel(cell);
  if (label !== "Read" && label !== "Search" && label !== "List") return undefined;
  const action = cell.kind === "exec" ? cell.commandActions?.at(-1) : undefined;
  const record = cell.kind === "activity" ? cell.toolCallRecords?.at(-1) : undefined;
  if (label === "Read") {
    const target = action?.type === "read" ? action.name || action.path
      : record ? recordInputTarget(record) : cell.kind === "activity" ? cell.subtitle || "" : "";
    return [t("正在读取"), fileLabel(normalizeWorkPath(target))].filter(Boolean).join(" ");
  }
  const path = action?.type === "search" || action?.type === "listFiles" ? action.path || ""
    : stringArg(record?.args.path || record?.args.directory);
  if (label === "List") return path
    ? t("正在列出 {folder} 文件夹中的文件", { folder: normalizeWorkPath(path) }) : t("正在列出文件");
  if (path) return t("正在搜索 {folder} 文件夹中的文件", { folder: normalizeWorkPath(path) });
  const query = action?.type === "search" ? action.query || "" : stringArg(record?.args.pattern ?? record?.args.query);
  return query ? t("正在搜索 {query}", { query }) : t("正在搜索文件");
};

const timelineGroupTitle = (group: TimelineGroup, t: Translate, locale: Locale): string => {
  const labels: WorkLabel[] = [];
  for (const cell of group.cells) {
    const label = workLabel(cell);
    const summaryLabel = label === "List" || label === "Search" ? "Read" : label;
    if (summaryLabel !== undefined && !labels.includes(summaryLabel)) labels.push(summaryLabel);
  }
  const summaryOrder: WorkLabel[] = ["Edit", "Read", "Run", "WebSearch", "Fetch", "Browse"];
  labels.sort((left, right) => summaryOrder.indexOf(left) - summaryOrder.indexOf(right));
  const captions = labels.map((label, index) => {
    const operations = group.cells.filter((cell) => {
      const kind = workLabel(cell);
      return kind === label || label === "Read" && (kind === "List" || kind === "Search");
    });
    const statuses = operations.map((cell) => "status" in cell ? cell.status : "done");
    const [action, first, following] = WORK_COPY[label];
    const review = operations.map(reviewingAction).find(Boolean);
    if (review) return guardianActionSummary(review, t);
    const patchFiles = operations.flatMap(cell => cell.kind === "activity" ? cell.guardianPatchFiles ?? [] : []);
    if (patchFiles.length && statuses.some(status => ["pending", "pending_approval"].includes(status))) return patchFiles.map(fileLabel).join(", ");
    const actionLabel = locale === "en-US" ? t(action).toLowerCase() : t(action);
    if (statuses.includes("pending_approval")) return t("等待批准{action}", { action: actionLabel });
    if (statuses.includes("pending")) return t("准备{action}", { action: actionLabel });
    let completed: TranslationKey = index === 0 ? first : following;
    if (label === "Edit") {
      const files = new Set(operations.flatMap(workFilePaths));
      if (files.size > 0) completed = files.size === 1 ? "编辑了一个文件" : index === 0 ? "编辑了文件" : "编辑了多个文件";
    } else if (label === "Run") {
      const commands = new Set(operations.flatMap(cell => cell.kind === "exec" ? [cell.id]
        : cell.kind === "activity" ? (cell.toolCallRecords ?? []).map(record => record.id) : []));
      if (commands.size === 1) completed = "运行了一条命令";
    }
    const caption = t(completed);
    return locale === "en-US" && index > 0 ? caption.toLowerCase() : caption;
  });
  const statusBoundary = group.cells.some((cell) => "status" in cell
    && ["pending", "pending_approval"].includes(cell.status));
  if (!captions.length && group.cells[0].kind === "guardian_review") return guardianActionSummary(group.cells[0].review, t);
  // The unit list format keeps Chinese free of separators while English uses
  // the locale's comma-separated list.
  return statusBoundary ? captions.join(" · ") : new Intl.ListFormat(locale, { type: "unit" }).format(captions);
};

const workGlyph = (cell: AgentLoopProcessCell | undefined): React.ReactNode => {
  if (cell?.kind === "guardian_review") return <GuardianReviewGlyph />;
  if (!cell) return <TerminalSquare size={15} />;
  if (reviewingAction(cell)) return <GuardianReviewGlyph />;
  if (cell.kind === "exec") return <ToolGlyph kind={commandActionKind(cell.commandActions)} size={cell.commandPresentation ? 16 : 15} />;
  if (cell.kind === "activity") return <ToolGlyph kind={cell.activityKind} size={15} />;
  if (cell.kind === "diff") return <PencilLine size={15} />;
  return <TerminalSquare size={15} />;
};

const liveWorkTitle = (cell: AgentLoopProcessCell, t: Translate): string => {
  if (cell.kind === "guardian_review") return guardianActionSummary(cell.review, t);
  const review = reviewingAction(cell);
  if (review) return guardianActionSummary(review, t);
  const explorationTitle = activeExplorationTitle(cell, t);
  if (explorationTitle) return explorationTitle;
  if (cell.kind === "exec") {
    const kind = commandActionKind(cell.commandActions);
    const action = t(kind === "fileRead" ? "正在读取" : kind === "workspaceSearch" ? "正在搜索" : kind === "workspaceList" ? "正在查看目录" : "正在运行");
    const target = kind === "commandExecution" ? cell.command : commandActionTarget(cell.commandActions!);
    return [action, target].filter(Boolean).join(" ");
  }
  if (cell.kind === "activity") {
    const record = cell.toolCallRecords?.at(-1);
    const target = record ? recordInputTarget(record) : cell.subtitle;
    return [readableTimelineTitle(cell, t), target && cell.activityKind === "fileRead" ? fileLabel(target) : target].filter(Boolean).join(" ");
  }
  return t(cell.kind === "diff" ? "正在编辑文件" : "正在思考");
};

const WorkGroup = memo(function WorkGroup({ group, renderCell, expandWorkGroups, isRunning, thinkingStatus }: { group: TimelineGroup; renderCell: RenderAgentCell; expandWorkGroups: boolean; isRunning: boolean; thinkingStatus: string | null }) {
  const { t, locale } = useI18n();
  const searching = useTranscriptSearch();
  const protectDetailReading = useContext(ProcessDetailReadingContext);
  const defaultExpanded = expandWorkGroups;
  const [expansionPreference, setExpanded, userToggled] = useTranscriptReadingPreference(`work:${group.key}`, defaultExpanded);
  const expanded = searching || expansionPreference;
  const disclosure = useProcessDisclosure(expanded);
  const detailId = useId();
  useEffect(() => {
    if (!userToggled.current) setExpanded(defaultExpanded);
  }, [defaultExpanded]);
  const latestUnfinished = group.cells.filter(unfinishedWork).at(-1);
  let explorationStart = group.cells.length;
  while (explorationStart > 0 && explorationWork(group.cells[explorationStart - 1])) explorationStart -= 1;
  const exploration = group.cells.slice(explorationStart);
  const activeCell = exploration.filter(unfinishedWork).at(-1)
    ?? (latestUnfinished ? undefined : exploration.at(-1)) ?? latestUnfinished;
  const automaticReview = activeCell && (reviewingAction(activeCell)
    || activeCell.kind === "guardian_review" && activeCell.review.status === "in_progress");
  const waiting = !automaticReview && activeCell && "status" in activeCell
    && ["pending", "pending_approval"].includes(activeCell.status);
  const liveGroup = isRunning && !waiting;
  const thinking = !activeCell || Boolean(automaticReview);
  const currentTitle = liveGroup ? thinking ? thinkingStatus ?? t("正在思考") : liveWorkTitle(activeCell!, t) : timelineGroupTitle(group, t, locale);
  const summary = useActivitySummary(currentTitle, liveGroup ? thinking ? "thinking" : activeCell!.id : "summary", liveGroup);
  const title = summary.title;
  const summaryIconCell = group.cells.find((cell) => workLabel(cell) === "Edit")
    ?? group.cells.find((cell) => ["Read", "List", "Search"].includes(workLabel(cell) || ""))
    ?? group.cells[0];
  const keyed = useMemo(() => disclosure.mounted ? withStableRenderKeys(group.cells) : [], [disclosure.mounted, group.cells]);
  return (
    <section className={`agent-loop-timeline-group agent-loop-timeline-group-work${liveGroup ? " agent-loop-open-work-group" : ""}`} data-group-kind="work" data-group-open={isRunning} data-group-expanded={expanded} data-processing={liveGroup} aria-label={title}>
      <button type="button" className="agent-loop-timeline-group-title" data-group-kind="work" aria-expanded={expanded} aria-controls={detailId} onClick={() => {
        userToggled.current = true;
        // Expanding this group's evidence is an explicit reading choice; the
        // completion fold must not unmount it while the parent turn folds.
        if (!expansionPreference) protectDetailReading?.();
        setExpanded((value) => !value);
      }}>
        {summary.key !== "thinking" && <span className="agent-loop-timeline-group-icon" aria-hidden="true">{workGlyph(summary.key === "summary" ? summaryIconCell : group.cells.find((cell) => cell.id === summary.key))}</span>}
        <span className={liveGroup ? "agent-loop-timeline-group-live-title" : "agent-loop-timeline-group-label"} title={title}
          role={liveGroup ? "status" : undefined} data-shimmer-visibility-root={liveGroup ? "" : undefined}>
          <ProcessShimmer key={summary.key} active={liveGroup} startWithSweep>{title}</ProcessShimmer>
        </span>
        <span className="agent-loop-timeline-group-chevron" aria-hidden="true">
          <ProcessDisclosureChevron expanded={expanded} />
        </span>
      </button>
      {disclosure.mounted && (
        <div ref={disclosure.element} className="agent-loop-timeline-group-disclosure" aria-hidden={!expanded}>
          <div id={detailId} className="agent-loop-timeline-group-items agent-loop-process-steps">
            <ProcessShimmerContext.Provider value={false}>
              {keyed.map(({ cell, key }) => renderCell({ key, cell, className: "chat-turn-process-cell agent-loop-process-cell" }))}
            </ProcessShimmerContext.Provider>
          </div>
        </div>
      )}
    </section>
  );
}, (previous, next) => previous.renderCell === next.renderCell && previous.expandWorkGroups === next.expandWorkGroups
  && previous.isRunning === next.isRunning && previous.thinkingStatus === next.thinkingStatus
  && previous.group.key === next.group.key && previous.group.kind === next.group.kind && previous.group.segment === next.group.segment
  && previous.group.cells.length === next.group.cells.length && previous.group.cells.every((cell, index) => cell === next.group.cells[index]));

function CollapsibleThinkingCell({ cell, renderCell }: { cell: Extract<AgentLoopProcessCell, { kind: "thinking" }>; renderCell: RenderAgentCell }) {
  const { formatMessage, locale } = useI18n();
  const isZh = locale === "zh-CN";
  const [expansionPreference, setExpanded, userToggled] = useTranscriptReadingPreference(`thinking:${cell.id}`, false);
  const expanded = useTranscriptSearch() || expansionPreference;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!cell.isStreaming) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [cell.isStreaming, cell.id]);
  const elapsedMs = cell.isStreaming
    ? Math.max(0, now - cell.createdAt)
    : cell.durationMs ?? (cell.completedAt != null && cell.completedAt >= cell.createdAt ? cell.completedAt - cell.createdAt : undefined);
  const formattedElapsed = elapsedMs != null && elapsedMs >= 1000
    ? formatCellDuration(elapsedMs)
    : (!cell.isStreaming && elapsedMs != null && elapsedMs > 0 ? "<1s" : "");
  const elapsedLabel = formattedElapsed
    ? (cell.isStreaming
      ? (isZh ? `正在思考 · ${formattedElapsed}` : `Thinking · ${formattedElapsed}`)
      : formatMessage({
          id: REASONING_MESSAGES.thoughtWithElapsed.id,
          defaultMessage: isZh ? "已思考 {elapsed}" : REASONING_MESSAGES.thoughtWithElapsed.defaultMessage,
        }, { elapsed: formattedElapsed }))
    : "";
  const caption = cell.content.trim().split(/\r?\n/)[0];
  return (
    <section
      className="agent-loop-thinking-disclosure"
      data-thinking-expanded={expanded}
      data-reasoning-status={cell.isStreaming ? "streaming" : "completed"}
    >
      <button
        type="button"
        className="agent-loop-timeline-group-title agent-loop-thinking-toggle"
        aria-label={elapsedLabel ? `${elapsedLabel} — ${caption}` : caption}
        aria-expanded={expanded}
        onClick={() => { userToggled.current = true; setExpanded((value) => !value); }}
      >
        <span>{elapsedLabel || caption}</span>
        {elapsedLabel && caption && (
          <span className="agent-loop-thinking-caption">
            {caption}
          </span>
        )}
        <span className="agent-loop-timeline-group-chevron" aria-hidden="true">
          <ProcessDisclosureChevron expanded={expanded} />
        </span>
      </button>
      {expanded && (
        <div className="agent-loop-timeline-group-items">
          {renderCell({ cell, key: cell.id, className: "chat-turn-process-cell agent-loop-process-cell" })}
        </div>
      )}
    </section>
  );
}

function completionSuffixForStatus(status: CollaborationCellState["status"], count: number, t: Translate, locale: Locale): string {
  if (locale === "en-US") {
    if (status === "failed") return " finished with errors";
    if (status === "partial") return " made progress";
    if (status === "cancelled") return count === 1 ? " was interrupted" : " were interrupted";
    return " finished";
  }
  if (status === "failed") return t("失败");
  if (status === "partial") return t("部分完成");
  if (status === "cancelled") return t("已停止");
  return t("已完成");
}

const SubagentCompletionGroup = memo(function SubagentCompletionGroup({
  cells,
}: {
  cells: CollaborationCellState[];
}) {
  const { t, formatMessage, locale } = useI18n();
  const defaultAgentName = formatMessage({ id: "localConversation.subagentActivity.defaultName", defaultMessage: "Agent" });
  const dedupedEntries = useMemo(() => {
    const seen = new Set<string>();
    const list: CollaborationCellState["entries"] = [];
    for (const cell of cells) {
      for (const entry of cell.entries) {
        const key = entry.agentId.trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        list.push(entry);
      }
    }
    return list;
  }, [cells]);
  const agentIds = useMemo(() => dedupedEntries.map((entry) => entry.agentId), [dedupedEntries]);
  const activeConversationId = useAppStore((state) => state.conversationId);
  const workingDirectory = useAppStore((state) => state.workingDirectory);
  const transcriptOwner = useContext(TranscriptOwnerContext);
  const ownerId = transcriptOwner ? transcriptOwner.conversationId : activeConversationId;
  const ownerWorkspaceRoot = transcriptOwner ? transcriptOwner.workspaceRoot : workingDirectory;
  const ownerAgents = useAppStore(useShallow((state) => agentsForReferences(ownerId === state.conversationId
    ? state.subagents : state.conversationAgentStates[ownerId ?? ""]?.subagents ?? [], agentIds)));
  const ownerElsewhere = useAppStore((state) => ownerAgents.length === 0 && Object.entries(state.conversationAgentStates).some(
    ([id, conv]) => id !== ownerId && agentsForReferences(conv.subagents, agentIds).length > 0,
  ));
  const views = useMemo(() => projectAgentViews(ownerAgents), [ownerAgents]);
  const agentFor = (id: string) => {
    const exact = views.find((agent) => agent.id === id || agent.identityKey === id);
    if (exact) return exact;
    const named = views.filter((agent) => agent.teammateName === id);
    return named.length === 1 ? named[0] : undefined;
  };
  const items = dedupedEntries.map((entry) => {
    const agent = agentFor(entry.agentId);
    const label = collaborationAgentDisplayName(entry, agent?.title, defaultAgentName);
    const canOpen = Boolean(entry.agentId.trim() && (agent || (entry.agentStatus && !ownerElsewhere)) && ownerId);
    const open = () => {
      const store = useAppStore.getState();
      if (!ownerId) return;
      if (!agent && entry.agentStatus) {
        store.addSubagent({
          id: entry.agentId,
          role: "subagent",
          status: entry.agentStatus,
          displayName: label,
          agentPath: entry.agentIdentity,
        }, ownerId);
      }
      store.setFocusedSubagentId(agent?.id ?? entry.agentId, label, {
        conversationId: ownerId, workspaceRoot: ownerWorkspaceRoot,
        readOnly: Boolean(transcriptOwner?.readOnly || ownerId !== store.conversationId
          || ownerWorkspaceRoot !== store.workingDirectory),
      });
      store.setRightStackTab("subagents");
    };
    return {
      id: entry.agentId,
      label,
      seed: agent?.avatarSeed ?? entry.agentId,
      canOpen,
      open,
    };
  });
  if (items.length === 0) return null;

  const status = cells[0]?.status ?? "success";
  const suffix = completionSuffixForStatus(status, items.length, t, locale);
  const namedCount = items.length > 3 ? 2 : items.length;
  const joinPair = locale === "en-US" ? " and " : "和";
  const joinComma = locale === "en-US" ? ", " : "、";
  // Codex subagentGroup.subject: {count, plural, =0 {Agent activity} one {# agent} other {# agents}}.
  const moreLabel = formatMessage(
    { id: "localConversation.subagentGroup.subject", defaultMessage: "{count, plural, =0 {Agent activity} one {# agent} other {# agents}}" },
    { count: items.length },
  );
  const openSubagentAria = (name: string) => formatMessage(
    { id: "localConversation.subagentActivity.openSubagent", defaultMessage: "Open {displayName} subagent" },
    { displayName: name },
  );
  const openSubagentTitle = (name: string) => (locale === "en-US" ? `View ${name} work log` : `查看 ${name} 的工作记录`);
  const renderName = (item: typeof items[number], key: string) => item.canOpen ? (
    <span
      key={key}
      className="agent-loop-subagent-name"
      role="button"
      tabIndex={0}
      aria-label={openSubagentAria(item.label)}
      title={openSubagentTitle(item.label)}
      onClick={item.open}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") event.preventDefault();
        if (event.key === "Enter") item.open();
      }}
      onKeyUp={(event) => {
        if (event.key === " ") {
          event.preventDefault();
          item.open();
        }
      }}
    >
      {item.label}
    </span>
  ) : (
    <span key={key} className="agent-loop-subagent-name">{item.label}</span>
  );

  return (
    <div className="chat-turn-process-cell agent-loop-process-cell agent-loop-subagent-activity" data-status={status}>
      <section className="agent-loop-subagent-inline-group" data-testid="subagent-activity-inline-group"
        aria-label={formatMessage({ id: "localConversation.subagentGroup.empty", defaultMessage: "Agent activity" })}>
        <span className="agent-loop-subagent-avatars">
          {items.slice(0, 4).map((item, index) => {
            const avatar = <AgentAvatar identityKey={item.seed} size="small" showStatus={false} />;
            return index < namedCount || !item.canOpen ? (
              <span key={item.id} className="agent-loop-subagent-avatar-chip">{avatar}</span>
            ) : (
              <button
                key={item.id}
                type="button"
                className="agent-loop-subagent-avatar-button"
                aria-label={openSubagentAria(item.label)}
                title={item.label}
                onClick={item.open}
              >
                {avatar}
              </button>
            );
          })}
        </span>
        <span className="agent-loop-subagent-summary">
          {items.length === 1 && <>{renderName(items[0], items[0].id)}{suffix}</>}
          {items.length === 2 && <>{renderName(items[0], items[0].id)}{joinPair}{renderName(items[1], items[1].id)}{suffix}</>}
          {items.length === 3 && <>{renderName(items[0], items[0].id)}{joinComma}{renderName(items[1], items[1].id)}{joinPair}{renderName(items[2], items[2].id)}{suffix}</>}
          {items.length > 3 && <>
            {renderName(items[0], items[0].id)}{joinComma}{renderName(items[1], items[1].id)}{joinPair}
            {moreLabel}
            {suffix}
          </>}
        </span>
      </section>
    </div>
  );
});

export const timelineOwnsLiveStatus = (cells: AgentLoopProcessCell[], isRunning: boolean): boolean => {
  if (!isRunning || cells.length === 0) return false;
  if (cells.some((cell) =>
    unfinishedWork(cell)
    || (cell.kind === "thinking" && !isProviderReasoningSummary(cell) && Boolean(cell.isStreaming))
    || (cell.kind === "context_compaction" && cell.status === "running")
    || (cell.kind === "status_notice" && Boolean(cell.processing))
  )) {
    return true;
  }
  const lastGroup = groupTimelineCells(cells).at(-1);
  if (lastGroup?.kind !== "work") return false;
  const activeGroup = lastGroup.cells.some((cell) =>
    (cell.kind === "exec" || cell.kind === "activity" || cell.kind === "guardian_review") && cell.segmentClosed !== true,
  );
  return activeGroup && lastGroup.cells.some((cell) => cell.kind === "guardian_review" || workLabel(cell) !== undefined);
};

const TIMELINE_HISTORY_TOP_TOLERANCE_PX = 160;

function isScrollableOverflowY(overflowY: string): boolean {
  return overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
}

function shouldLoadTimelineHistoryOnWheel(event: React.WheelEvent<HTMLDivElement>, timelineEl: HTMLDivElement): boolean {
  if (event.defaultPrevented || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return false;
  if (!(event.deltaY < 0) || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return false;

  for (
    let node: HTMLElement | null = event.target instanceof HTMLElement
      ? event.target
      : event.target instanceof Node ? event.target.parentElement : null;
    node && node !== timelineEl;
    node = node.parentElement
  ) {
    const style = getComputedStyle(node);
    const overflowY = style.overflowY;
    const scrollable = isScrollableOverflowY(overflowY)
      || (node.scrollHeight > node.clientHeight + 1 && overflowY !== "hidden" && overflowY !== "clip");
    if (!scrollable) continue;
    if (style.overscrollBehaviorY === "contain" || style.overscrollBehaviorY === "none") return false;
    if (node.scrollTop > 0) return false;
  }

  let scrollAncestor: HTMLElement | null = timelineEl.parentElement;
  while (scrollAncestor) {
    const overflowY = getComputedStyle(scrollAncestor).overflowY;
    if (isScrollableOverflowY(overflowY)
      || (scrollAncestor.scrollHeight > scrollAncestor.clientHeight + 1 && overflowY !== "hidden" && overflowY !== "clip")) {
      break;
    }
    scrollAncestor = scrollAncestor.parentElement;
  }
  if (scrollAncestor) {
    const scrollRect = scrollAncestor.getBoundingClientRect();
    const timelineRect = timelineEl.getBoundingClientRect();
    if (scrollRect.height > 0 && timelineRect.height > 0 && timelineRect.top < scrollRect.top - TIMELINE_HISTORY_TOP_TOLERANCE_PX) {
      return false;
    }
  }
  return true;
}

export const AgentTimeline = memo(function AgentTimeline({
  cells,
  renderCell,
  showAllOpenWork = false,
  expandWorkGroups = false,
  isRunning = false,
  onHistoryStartReached,
  workedDurationMs,
  workedStartedAt,
  workedStatus,
  deniedActionCount,
  workedCollapsed,
  defaultWorkedCollapsed = false,
  onToggleWorked,
}: {
  cells: AgentLoopProcessCell[];
  renderCell: RenderAgentCell;
  showAllOpenWork?: boolean;
  expandWorkGroups?: boolean;
  isRunning?: boolean;
  onHistoryStartReached?: () => void;
  workedDurationMs?: number | null;
  workedStartedAt?: number;
  workedStatus?: WorkedDividerStatus;
  deniedActionCount?: number;
  workedCollapsed?: boolean;
  defaultWorkedCollapsed?: boolean;
  onToggleWorked?: (openDenied?: boolean) => void;
}) {
  const groups = useMemo(() => groupTimelineCells(cells), [cells]);
  const thinkingStatus = useMemo(() => isRunning ? latestReasoningSummary(cells) : null, [cells, isRunning]);
  const hasWorkedDivider = workedDurationMs !== undefined
    || workedStartedAt !== undefined
    || workedStatus !== undefined
    || (deniedActionCount ?? 0) > 0;
  const [internalCollapsed, setInternalCollapsed] = useState(defaultWorkedCollapsed);
  const effectiveCollapsed = workedCollapsed ?? internalCollapsed;
  const searching = useTranscriptSearch();
  const bodyExpanded = !hasWorkedDivider || searching || !effectiveCollapsed;
  const bodyId = useId();
  const dividerDisclosure = useProcessDisclosure(bodyExpanded);
  const timelineItems = groups.flatMap((group) => {
    if (group.kind === "subagent_completion") {
      return [
        <SubagentCompletionGroup
          key={group.key}
          cells={group.cells as CollaborationCellState[]}
        />,
      ];
    }
    if (group.kind === "thinking") {
      return group.cells
        .filter((cell) => (
          cell.kind === "thinking"
          && (cell.isStreaming || cell.collapsible)
        ))
        .map((cell) => cell.kind === "thinking" && cell.collapsible
          ? <CollapsibleThinkingCell key={cell.id} cell={cell} renderCell={renderCell} />
          : <Fragment key={cell.id}>{renderCell({ cell, className: "chat-turn-process-cell agent-loop-process-cell" })}</Fragment>);
    }
    if (group.kind === "work") {
      const activeGroup = isRunning && group === groups.at(-1)
        && group.cells.some((cell) => (cell.kind === "exec" || cell.kind === "activity" || cell.kind === "guardian_review") && cell.segmentClosed !== true);
      const grouped = group.cells.length > 1 || activeGroup || group.cells.some(unfinishedWork)
        || group.cells.some(cell => workLabel(cell) === "Edit" && new Set(workFilePaths(cell)).size > 1);
      if (grouped && group.cells.some((cell) => cell.kind === "guardian_review" || workLabel(cell) !== undefined)) {
        return [<WorkGroup key={group.key} group={group} renderCell={renderCell} isRunning={activeGroup} thinkingStatus={thinkingStatus} expandWorkGroups={expandWorkGroups || showAllOpenWork} />];
      }
      return withStableRenderKeys(group.cells).map(({ cell, key }) => (
        <Fragment key={key}>{renderCell({ cell, className: "chat-turn-process-cell agent-loop-process-cell" })}</Fragment>
      ));
    }
    return withStableRenderKeys(group.cells).map(({ cell, key }) => (
      <Fragment key={key}>{renderCell({ cell, className: "chat-turn-process-cell agent-loop-process-cell" })}</Fragment>
    ));
  });
  return (
    <div className="chat-turn-process-stack agent-loop-timeline" onWheelCapture={(event) => {
      if (onHistoryStartReached && shouldLoadTimelineHistoryOnWheel(event, event.currentTarget)) onHistoryStartReached();
    }}>
      {hasWorkedDivider ? (
        <>
          <WorkedDurationDivider
            status={workedStatus ?? (isRunning ? "working" : "worked")}
            durationMs={workedDurationMs}
            startedAt={workedStartedAt}
            deniedActionCount={deniedActionCount}
            isCollapsed={!bodyExpanded}
            controlsId={bodyId}
            onToggle={(openDenied) => {
              if (workedCollapsed === undefined) setInternalCollapsed((prev) => !prev);
              onToggleWorked?.(openDenied);
            }}
          />
          {dividerDisclosure.mounted && (
            <div
              id={bodyId}
              ref={dividerDisclosure.element}
              className="agent-loop-worked-divider-body"
              aria-hidden={!bodyExpanded}
            >
              {timelineItems}
            </div>
          )}
        </>
      ) : timelineItems}
    </div>
  );
});
