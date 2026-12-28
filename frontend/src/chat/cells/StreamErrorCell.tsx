import { useEffect, useState } from "react";
import { streamErrorIcon } from "../../lib/stream-error-icon";
import { ProcessDisclosureChevron } from "../../components/ProcessDisclosureChevron";
import { RollingNumber } from "../../components/RollingNumber";
import { useI18n } from "../../i18n";
import { useTranscriptSearch } from "../TranscriptSearchContext";
import { useTranscriptReadingPreference } from "../transcript-reading-state";
import { useProcessDisclosure } from "../../agent-loop/components/useProcessDisclosure";
import type { ActivityCellState } from "./cell-types";
import "./StreamErrorCell.css";

/** Muted Wi-Fi row; only the latest failure detail is rendered on disclosure. */
export function StreamErrorCell({ cell }: { cell: ActivityCellState }) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const progress = cell.progress!;
  const [preference, setExpanded, userToggled] = useTranscriptReadingPreference(`stream-error:${cell.id}`, !cell.collapsed);
  const expanded = useTranscriptSearch() || preference;
  const disclosure = useProcessDisclosure(expanded);
  const numbered = (progress.retryAttempt ?? 0) > 0 && progress.maxRetries !== undefined;
  const busy = progress.statusCode === 429
    || progress.statusCode === 529
    || progress.providerErrorCode === "server_is_overloaded"
    || progress.providerErrorCode === "policy_capacity_unavailable"
    || progress.providerErrorCode === "policyCapacityUnavailable";
  const summary = busy ? t("服务器繁忙，正在重新连接") : numbered ? t("正在重新连接") : progress.text;
  const detail = progress.errorMessage?.trim() ? progress.errorMessage : "";
  const hasDetails = Boolean(detail);
  const totalRetrySeconds = typeof progress.retryAfterMs === "number" && progress.retryAfterMs > 0
    ? Math.max(1, Math.ceil(progress.retryAfterMs / 1000))
    : 0;
  const [remainingSeconds, setRemainingSeconds] = useState(totalRetrySeconds);
  useEffect(() => {
    setRemainingSeconds(totalRetrySeconds);
  }, [totalRetrySeconds, progress.retryAttempt]);
  useEffect(() => {
    if (remainingSeconds <= 0) return;
    const timer = window.setTimeout(() => setRemainingSeconds((value) => Math.max(0, value - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [remainingSeconds]);
  const summaryContent = (
    <span className="stream-error-summary-content">
      <svg width={16} height={16} viewBox={streamErrorIcon.viewBox} fill="currentColor" aria-hidden="true" data-source-icon="wifi-light-16">
        {streamErrorIcon.paths.map((d, index) => <path key={index} d={d} />)}
      </svg>
      <span className="stream-error-label">{summary}{numbered && <> <span className="stream-error-counter"><RollingNumber value={progress.retryAttempt!} variant="inline" />/{progress.maxRetries}</span></>}</span>
    </span>
  );
  return <div className="stream-error-cell" data-retry-attempt={progress.retryAttempt}>
    {hasDetails ? (
      <button type="button" className="stream-error-summary" aria-expanded={expanded}
        onClick={() => {
          userToggled.current = true;
          setExpanded(value => !value);
        }}>
        {summaryContent}
        <ProcessDisclosureChevron expanded={expanded} className="stream-error-chevron" />
      </button>
    ) : (
      <div className="stream-error-summary" style={{ cursor: "default" }}>
        {summaryContent}
      </div>
    )}
    {totalRetrySeconds > 0 && remainingSeconds > 0 && (
      <div
        className="stream-error-countdown"
        data-stream-retry-countdown="true"
        style={{ padding: "4px 0 2px", display: "flex", flexDirection: "column", gap: "4px", fontSize: "11px", color: "var(--text-muted)" }}
      >
        <span>{isEn ? `Retrying in ${remainingSeconds}s…` : `${remainingSeconds} 秒后自动重试…`}</span>
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={totalRetrySeconds}
          aria-valuenow={Math.max(0, totalRetrySeconds - remainingSeconds)}
          style={{ height: "3px", borderRadius: "999px", background: "var(--border-subtle)", overflow: "hidden" }}
        >
          <div
            style={{
              height: "100%",
              width: `${Math.round(((totalRetrySeconds - remainingSeconds) / totalRetrySeconds) * 100)}%`,
              background: "var(--accent-primary)",
              transition: "width var(--transition-fast)",
            }}
          />
        </div>
      </div>
    )}
    {hasDetails && disclosure.mounted && <div ref={disclosure.element} aria-hidden={!expanded} style={{ pointerEvents: expanded ? "auto" : "none" }}>
      <div className="stream-error-details">{detail}</div>
    </div>}
  </div>;
}
