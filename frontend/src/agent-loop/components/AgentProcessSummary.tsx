import { useId } from "react";
import { ProcessDisclosureChevron } from "../../components/ProcessDisclosureChevron";
import type { AgentTurnStatus } from "../projection/project-turn";
import { useSharedSecondTick } from "../../lib/shared-tick";
import { formatElapsedSeconds } from "../../lib/elapsed-seconds";
import { useI18n } from "../../i18n";

type AgentProcessSummaryProps = {
  status: AgentTurnStatus | "paused" | "unknown";
  processExpanded: boolean;
  hasTimelineItems: boolean;
  durationMs: number | null;
  startedAt?: number;
  failureMessage?: string;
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
  position = "top",
  onToggle,
}: AgentProcessSummaryProps) {
  const { t, formatMessage, locale } = useI18n();
  const statusId = useId();
  const isEn = locale === "en-US";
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
  const displayLabel = running
    ? durationLabel
      ? formatMessage({ id: "localConversation.workingFor" }, { time: durationLabel })
      : formatMessage({ id: "localConversation.working" })
    : status === "stopped"
      ? durationLabel
        ? t("你在 {duration} 后停止了", { duration: durationLabel })
        : t("你已停止")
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
              : (isEn ? "Paused" : "已暂停")
            : status === "unknown"
              ? durationLabel
                ? t("用时 {duration}", { duration: durationLabel })
                : (isEn ? "Activity" : "处理步骤")
              : status === "failed"
                ? durationLabel
                  ? t("用时 {duration}", { duration: durationLabel })
                  : failedFallback
                : durationLabel
                  ? t("用时 {duration}", { duration: durationLabel })
                  : t("本轮已完成");
  const accessibleStatusLabel = displayLabel || t("处理完成");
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
        aria-label={t(processExpanded ? "收起处理步骤" : "展开处理步骤")}
        aria-describedby={statusId}
        title={accessibleStatusLabel}
        aria-expanded={processExpanded}
        onClick={onToggle}
      >
        {content}
        <ProcessDisclosureChevron expanded={processExpanded} className="agent-loop-process-chevron" />
      </button>
    </div>
  );
}
