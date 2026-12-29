import { useId } from "react";
import { ProcessDisclosureChevron } from "../../components/ProcessDisclosureChevron";
import { GuardianReviewGlyph } from "../../chat/cells/GuardianReviewCell";
import type { AgentTurnStatus } from "../projection/project-turn";
import { useSharedSecondTick } from "../../lib/shared-tick";
import { formatElapsedSeconds } from "../../lib/elapsed-seconds";
import { useI18n } from "../../i18n";
import { UNTH_MESSAGES } from "./AgentTimeline";

type AgentProcessSummaryProps = {
  status: AgentTurnStatus | "paused" | "unknown";
  processExpanded: boolean;
  hasTimelineItems: boolean;
  durationMs: number | null;
  startedAt?: number;
  failureMessage?: string;
  deniedActionCount?: number;
  position?: "top" | "bottom";
  onToggle: () => void;
};

export function AgentProcessSummary({
  status,
  processExpanded,
  hasTimelineItems,
  durationMs,
  startedAt,
  failureMessage,
  deniedActionCount = 0,
  position = "top",
  onToggle,
}: AgentProcessSummaryProps) {
  const { t, formatMessage, locale } = useI18n();
  const statusId = useId();
  const isEn = locale === "en-US";
  const isZh = locale === "zh-CN";
  const running = status === "running";
  const liveStart = running && typeof startedAt === "number" && Number.isFinite(startedAt) ? startedAt : null;
  const now = useSharedSecondTick(liveStart !== null);
  // XSEO waits for a live start time even if a checkpoint included an elapsed duration.
  const elapsedMs = running ? (liveStart === null ? null : now - liveStart) : durationMs;
  const durationLabel = formatElapsedSeconds(
    elapsedMs,
    locale,
    !running && status !== "partial" && status !== "interrupted" && status !== "paused" && status !== "unknown",
  );
  const failedFallback = failureMessage?.trim() || (isEn ? "Failed" : "处理失败");
  const workedForText = durationLabel
    ? formatMessage({
        id: UNTH_MESSAGES.workedFor.id,
        defaultMessage: isZh ? "用时 {time}" : UNTH_MESSAGES.workedFor.defaultMessage,
      }, { time: durationLabel })
    : "";
  const displayLabel = running
    ? durationLabel
      ? formatMessage({
          id: UNTH_MESSAGES.workingFor.id,
          defaultMessage: isZh ? "处理中，已用时 {time}" : UNTH_MESSAGES.workingFor.defaultMessage,
        }, { time: durationLabel })
      : formatMessage({
          id: UNTH_MESSAGES.working.id,
          defaultMessage: isZh ? "处理中" : UNTH_MESSAGES.working.defaultMessage,
        })
    : status === "stopped"
      ? durationLabel
        ? formatMessage({
            id: UNTH_MESSAGES.userStoppedAfter.id,
            defaultMessage: isZh ? "你已停止，已用时 {time}" : UNTH_MESSAGES.userStoppedAfter.defaultMessage,
          }, { time: durationLabel })
        : formatMessage({
            id: UNTH_MESSAGES.userStopped.id,
            defaultMessage: isZh ? "你已停止" : UNTH_MESSAGES.userStopped.defaultMessage,
          })
      : status === "interrupted"
        ? durationLabel
          ? (isEn ? `Interrupted after ${durationLabel}` : `已中断（用时 ${durationLabel}）`)
          : (isEn ? "Interrupted" : "处理已中断")
        : status === "partial"
          ? durationLabel
            ? t("处理未完成（用时 {duration}）", { duration: durationLabel })
            : t("处理未完成")
          : status === "paused"
            ? durationLabel
              ? (isEn ? `Paused after ${durationLabel}` : `已暂停（用时 ${durationLabel}）`)
              : formatMessage({
                  id: UNTH_MESSAGES.paused.id,
                  defaultMessage: isZh ? "已暂停" : UNTH_MESSAGES.paused.defaultMessage,
                })
            : status === "unknown"
              ? durationLabel
                ? workedForText
                : formatMessage({
                    id: UNTH_MESSAGES.workActivity.id,
                    defaultMessage: isZh ? "处理步骤" : UNTH_MESSAGES.workActivity.defaultMessage,
                  })
              : status === "failed"
                ? durationLabel
                  ? workedForText
                  : failedFallback
                : durationLabel
                  ? workedForText
                  : formatMessage({
                      id: UNTH_MESSAGES.worked.id,
                      defaultMessage: isZh ? "已完成" : UNTH_MESSAGES.worked.defaultMessage,
                    });
  const accessibleStatusLabel = displayLabel || t("处理完成");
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
  // SISf emits a static stopped row only for the client that requested the stop.
  // Retain the accessible status on replay without adding a second timeline row.
  if (status === "interrupted" && !hasTimelineItems) {
    return <span className="sr-only" role="status" aria-label={accessibleStatusLabel} />;
  }
  const content = (
    <span className="agent-loop-process-summary-body">
      <span className="chat-turn-process-summary-text">
        <span
          id={statusId}
          className="agent-loop-process-summary-status"
          data-status={status}
          data-running={running && !durationLabel ? "true" : undefined}
        >
          <span className="agent-loop-process-summary-status-label">
            {displayLabel}
          </span>
        </span>
      </span>
    </span>
  );

  if (!hasTimelineItems) {
    return (
      <div
        className="chat-turn-process-summary-wrap agent-loop-process-summary-wrap"
        data-position={position}
      >
        <div
          className="chat-turn-process-summary agent-loop-process-summary agent-loop-process-summary-static"
          aria-label={accessibleStatusLabel}
          role="status"
        >
          {content}
        </div>
      </div>
    );
  }

  return (
    <div
      className="chat-turn-process-summary-wrap agent-loop-process-summary-wrap"
      data-position={position}
    >
      <button
        type="button"
        className="chat-turn-process-summary agent-loop-process-summary"
        data-turn-disclosure-button=""
        data-has-denied-actions={deniedActionCount > 0 ? "true" : undefined}
        aria-label={t(processExpanded ? "收起处理步骤" : "展开处理步骤")}
        aria-describedby={statusId}
        title={accessibleStatusLabel}
        aria-expanded={processExpanded}
        onClick={onToggle}
      >
        {content}
        <ProcessDisclosureChevron expanded={processExpanded} className="agent-loop-process-chevron" />
        {deniedActionCount > 0 && (
          <span
            className="agent-loop-process-denied-badge"
            data-denied-action-count="true"
            title={deniedTooltip}
          >
            <GuardianReviewGlyph size={14} />
            <span>{deniedLabel}</span>
          </span>
        )}
      </button>
    </div>
  );
}
