import { useContext } from "react";
import { useProcessDisclosure } from "../../agent-loop/components/useProcessDisclosure";
import { ProcessDisclosureChevron } from "../../components/ProcessDisclosureChevron";
import { RollingNumber } from "../../components/RollingNumber";
import { useI18n } from "../../i18n";
import { CheckCircle2, CircleAlert, Info, TriangleAlert } from "../../lib/icons";
import type { LucideIcon } from "../../lib/icons";
import { streamErrorIcon } from "../../lib/stream-error-icon";
import { useTranscriptSearch } from "../TranscriptSearchContext";
import { ProcessDetailReadingContext, useTranscriptReadingPreference } from "../transcript-reading-state";
import type { StatusNoticeCellState } from "./cell-types";
import "./StatusNoticeCell.css";

const TONE_ICONS: Record<StatusNoticeCellState["tone"], LucideIcon> = {
  info: Info,
  warning: TriangleAlert,
  success: CheckCircle2,
  danger: CircleAlert,
};

const RECONNECT_TITLE_RE = /^(?:(?:正在重新?连(?:接)?|服务器繁忙，正在重连)(?=$|[\s\d….:：，,！!])|(?:Reconnecting|Server is busy, reconnecting)\b)/i;
const RETRY_COUNTER_RE = /^(.*?)\s+(\d+)\s*\/\s*(\d+)$/;

function parseReconnectSummary(cell: StatusNoticeCellState): {
  isReconnect: boolean;
  label: string;
  attempt?: number;
  maxRetries?: number;
} {
  const title = cell.title.trim();
  const isReconnect =
    RECONNECT_TITLE_RE.test(title)
    || /(?:^|[-_])(?:reconnect|stream[-_]?error)/i.test(cell.id);
  if (!isReconnect) return { isReconnect: false, label: cell.title };
  const match = RETRY_COUNTER_RE.exec(title);
  if (!match) return { isReconnect: true, label: title };
  return {
    isReconnect: true,
    label: match[1],
    attempt: Number(match[2]),
    maxRetries: Number(match[3]),
  };
}

function ReconnectStatusNotice({
  cell,
  label,
  attempt,
  maxRetries,
}: {
  cell: StatusNoticeCellState;
  label: string;
  attempt?: number;
  maxRetries?: number;
}) {
  const [preference, setExpanded, userToggled] = useTranscriptReadingPreference(
    `status-notice:${cell.id}`,
    false,
  );
  const details = cell.message?.trim() ?? "";
  const hasDetails = details.length > 0;
  const transcriptSearchActive = useTranscriptSearch();
  const expanded = hasDetails && (transcriptSearchActive || preference);
  const protectDetailReading = useContext(ProcessDetailReadingContext);
  const disclosure = useProcessDisclosure(expanded);

  const wifiIcon = (
    <svg
      width={16}
      height={16}
      viewBox={streamErrorIcon.viewBox}
      fill="none"
      className="status-notice-icon"
      aria-hidden="true"
      data-source-icon="wifi-light-16"
    >
      {streamErrorIcon.paths.map((d, index) => (
        <path key={index} d={d} fill="currentColor" />
      ))}
    </svg>
  );

  const summaryContent = (
    <span className="status-notice-summary-content">
      {wifiIcon}
      <span className="status-notice-label">
        {label}
        {attempt !== undefined && maxRetries !== undefined && (
          <>
            {" "}
            <span className="status-notice-counter">
              <RollingNumber value={attempt} variant="inline" />/{maxRetries}
            </span>
          </>
        )}
      </span>
    </span>
  );

  return (
    <div
      className="status-notice-cell status-notice-reconnect"
      data-tone={cell.tone}
      data-processing={cell.processing || undefined}
      role={cell.processing ? "status" : undefined}
    >
      {hasDetails ? (
        <>
          <button
            type="button"
            className="status-notice-trigger"
            aria-expanded={expanded}
            onClick={() => {
              userToggled.current = true;
              if (!preference) protectDetailReading?.();
              setExpanded((value) => !value);
            }}
          >
            {summaryContent}
            <ProcessDisclosureChevron expanded={expanded} className="status-notice-chevron" />
          </button>
          {disclosure.mounted && (
            <div
              ref={disclosure.element}
              aria-hidden={!expanded}
              style={{ pointerEvents: expanded ? "auto" : "none" }}
            >
              <div className="status-notice-details">{details}</div>
            </div>
          )}
        </>
      ) : (
        <div className="status-notice-row">{summaryContent}</div>
      )}
    </div>
  );
}

export function StatusNoticeCell({
  cell,
}: {
  cell: StatusNoticeCellState;
}) {
  const { t: tr } = useI18n();
  const reconnect = parseReconnectSummary(cell);
  if (reconnect.isReconnect) {
    return (
      <ReconnectStatusNotice
        cell={cell}
        label={reconnect.label}
        attempt={reconnect.attempt}
        maxRetries={reconnect.maxRetries}
      />
    );
  }

  const NoticeIcon = TONE_ICONS[cell.tone];

  return (
    <div
      className="status-notice-cell"
      data-tone={cell.tone}
      data-notice-kind={cell.noticeKind}
      data-processing={cell.processing || undefined}
      role={cell.tone === "danger" ? "alert" : cell.processing ? "status" : undefined}
    >
      <div className="status-notice-static">
        <NoticeIcon size={14} strokeWidth={1.75} aria-hidden="true" className="status-notice-glyph" />
        <div className="status-notice-body">
          <div className="status-notice-title" title={cell.tooltip}>{cell.title}</div>
          {cell.message && (
            <div
              className="status-notice-message"
              data-mono={cell.title === tr("命令执行记录") ? "true" : undefined}
            >
              {cell.message}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
