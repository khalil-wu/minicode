import { useId } from "react";
import { ProcessDisclosureChevron } from "../../components/ProcessDisclosureChevron";
import type { AgentTurnStatus } from "../projection/project-turn";
import { useSharedSecondTick } from "../../lib/shared-tick";
import { useI18n, type Locale } from "../../i18n";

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
  const { t, locale } = useI18n();
  const statusId = useId();
  const isEn = locale === "en-US";
  const running = status === "running";
  const now = useSharedSecondTick(running && startedAt !== undefined);
  const durationLabel = formatElapsedSeconds(
    running && startedAt !== undefined ? Math.max(0, now - startedAt) : durationMs,
    locale,
    !running && status !== "partial" && status !== "interrupted" && status !== "paused" && status !== "unknown",
  );
  const failedFallback = failureMessage?.trim() || (isEn ? "Failed" : "处理失败");
  const displayLabel = running
    ? durationLabel
      ? t("已处理 {duration}", { duration: durationLabel })
      : t("agent.working")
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

const durationUnits = ["day", "hour", "minute", "second"] as const;
const durationFormatters = new Map<Locale, Intl.NumberFormat[]>();

function formatElapsedSeconds(durationMs: number | null, locale: Locale, includeZero = false): string {
  if (durationMs == null || !Number.isFinite(durationMs) || durationMs < 0 || (!includeZero && durationMs < 1_000)) return "";
  const seconds = Math.floor(durationMs / 1_000);
  let formatters = durationFormatters.get(locale);
  if (!formatters) {
    formatters = durationUnits.map(unit => new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "narrow" }));
    durationFormatters.set(locale, formatters);
  }
  // Source F9dY, called by waM8, floors milliseconds and omits zero units.
  if (seconds < 60) return formatters[3].format(seconds);
  const values = [Math.floor(seconds / 86_400), Math.floor(seconds / 3_600) % 24, Math.floor(seconds % 3_600 / 60), seconds % 60];
  return values.flatMap((value, index) => value ? [formatters[index].format(value)] : []).join(" ");
}
