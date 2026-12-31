import { useEffect, useId, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronRight, X } from "../../lib/icons";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../../hooks/useWorkbenchFocusGuard";
import { useI18n } from "../../i18n";
import type { AutoReviewStats, AutoReviewStatsCommand } from "./cell-types";
import "./turn-diagnostics.css";

interface DiagnosticsDialogProps {
  title: string;
  testId: string;
  closeLabel: string;
  onClose: () => void;
  children: ReactNode;
  size?: "wide" | "xwideTall";
}

/** Shared portal dialog shell for assistant turn diagnostics (Codex `eI.l`). */
export function DiagnosticsDialog({ title, testId, closeLabel, onClose, children, size = "xwideTall" }: DiagnosticsDialogProps) {
  const titleId = useId();
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  return createPortal(
    <div
      className="turn-diagnostics-backdrop"
      role="presentation"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid={testId}
        data-size={size}
        tabIndex={-1}
        className="turn-diagnostics-dialog"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="turn-diagnostics-header">
          <h2 id={titleId} className="turn-diagnostics-title">{title}</h2>
          <button
            type="button"
            className="turn-diagnostics-close"
            aria-label={closeLabel}
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}

function AutoReviewCommandRow({ command }: { command: AutoReviewStatsCommand }) {
  const { formatMessage } = useI18n();
  const rejected = command.decision === "rejected";
  const firstLine = command.command.trimStart().split("\n", 1)[0] ?? "";
  const multiline = command.command.trim().includes("\n");
  const decisionLabel = formatMessage({
    id: rejected ? "assistantMessage.autoReviewStats.rejectedDecision" : "assistantMessage.autoReviewStats.acceptedDecision",
  });
  const expandable = rejected || multiline;
  const [open, setOpen] = useState(false);

  if (!expandable) {
    return (
      <li className="turn-auto-review-command" data-decision={command.decision}>
        <div className="turn-auto-review-command-summary">
          <span className="turn-auto-review-decision">{decisionLabel}</span>
          <span className="turn-auto-review-command-line">{firstLine}</span>
        </div>
      </li>
    );
  }

  return (
    <li className="turn-auto-review-command" data-decision={command.decision}>
      <button
        type="button"
        className="turn-auto-review-command-summary is-expandable"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {open ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
        <span className={`turn-auto-review-decision${rejected ? " is-rejected" : ""}`}>{decisionLabel}</span>
        <span className="turn-auto-review-command-line">{firstLine}</span>
      </button>
      {open && (
        <div className="turn-auto-review-command-body">
          {multiline && (
            <>
              <div className="turn-auto-review-expanded-label">
                {formatMessage({ id: "assistantMessage.autoReviewStats.expandedCommand" })}
              </div>
              <pre className="turn-auto-review-command-full">{command.command}</pre>
            </>
          )}
          {rejected && (
            <p className="turn-auto-review-rationale">
              {command.rationale?.trim() || formatMessage({ id: "assistantMessage.autoReviewStats.noRationale" })}
            </p>
          )}
        </div>
      )}
    </li>
  );
}

/** Codex `eS` — Auto-review stats dialog with Accepted/Rejected counts and command history. */
export function AutoReviewStatsDialogContent({ stats, onClose }: { stats: AutoReviewStats; onClose: () => void }) {
  const { formatMessage, t } = useI18n();
  return (
    <DiagnosticsDialog
      title={formatMessage({ id: "assistantMessage.autoReviewStats.title" })}
      testId="turn-diagnostics-autoReview"
      closeLabel={t("关闭")}
      onClose={onClose}
    >
      <div className="turn-auto-review-counts">
        <div className="turn-auto-review-count-row">
          <span className="turn-auto-review-count-label">
            {formatMessage({ id: "assistantMessage.autoReviewStats.acceptedCount" })}
          </span>
          <span className="turn-auto-review-count-value" data-testid="auto-review-accepted-count">
            {stats.acceptedCount}
          </span>
        </div>
        <div className="turn-auto-review-count-row">
          <span className="turn-auto-review-count-label">
            {formatMessage({ id: "assistantMessage.autoReviewStats.rejectedCount" })}
          </span>
          <span className="turn-auto-review-count-value" data-testid="auto-review-rejected-count">
            {stats.rejectedCount}
          </span>
        </div>
      </div>
      <div className="turn-auto-review-history">
        <div className="turn-auto-review-history-label">
          {formatMessage({ id: "assistantMessage.autoReviewStats.commandHistory" })}
        </div>
        <ul className="turn-auto-review-command-list" aria-label={formatMessage({ id: "assistantMessage.autoReviewStats.commandHistory" })}>
          {stats.commands.map((command, index) => (
            <AutoReviewCommandRow key={`${command.command}:${String(command.durationMs ?? "")}:${index}`} command={command} />
          ))}
        </ul>
      </div>
    </DiagnosticsDialog>
  );
}

/** Codex memory citations dialog (`assistantMessage.memoryCitations.tooltipTitle`). */
export function MemoryCitationsDialogContent({
  citations,
  onClose,
}: {
  citations: ReadonlyArray<{ id: string; title: string; detail?: string }>;
  onClose: () => void;
}) {
  const { formatMessage, t } = useI18n();
  return (
    <DiagnosticsDialog
      title={formatMessage({ id: "assistantMessage.memoryCitations.tooltipTitle" })}
      testId="turn-diagnostics-memory"
      closeLabel={t("关闭")}
      onClose={onClose}
      size="wide"
    >
      <ul className="turn-diagnostics-simple-list">
        {citations.map((citation) => (
          <li key={citation.id}>
            <span>{citation.title}</span>
            {citation.detail ? <span>{` — ${citation.detail}`}</span> : null}
          </li>
        ))}
      </ul>
    </DiagnosticsDialog>
  );
}

/** Codex skills dialog (`assistantMessage.usedSkills.title`). */
export function SkillsDialogContent({
  skills,
  onClose,
}: {
  skills: ReadonlyArray<{ name: string; sourceLevel?: string; triggerMode?: string }>;
  onClose: () => void;
}) {
  const { formatMessage, t } = useI18n();
  return (
    <DiagnosticsDialog
      title={formatMessage({ id: "assistantMessage.usedSkills.title" })}
      testId="turn-diagnostics-skills"
      closeLabel={t("关闭")}
      onClose={onClose}
      size="wide"
    >
      <ul className="turn-diagnostics-simple-list">
        {skills.map((skill, index) => (
          <li key={`${skill.name}-${index}`}>
            <span>{skill.name}</span>
            {skill.sourceLevel ? <span>{` · ${skill.sourceLevel}`}</span> : null}
            {skill.triggerMode ? <span>{` (${skill.triggerMode})`}</span> : null}
          </li>
        ))}
      </ul>
    </DiagnosticsDialog>
  );
}
