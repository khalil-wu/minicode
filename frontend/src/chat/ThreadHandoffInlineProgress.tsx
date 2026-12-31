import { AlertTriangle, Check, LoaderCircle } from "../lib/icons";
import { useI18n, type TranslationKey } from "../i18n";
import { useBackgroundHandoffTask, type HandoffStepStatus } from "../lib/thread-handoff-state";
import "./ThreadHandoffInlineProgress.css";

function stepBadgeKey(status: HandoffStepStatus): TranslationKey {
  switch (status) {
    case "done":
      return "已完成";
    case "active":
      return "执行中…";
    case "skipped":
      return "已跳过";
    case "rolled_back":
      return "已回滚";
    case "error":
      return "失败";
    default:
      return "待执行";
  }
}

/**
 * Codex renders an inline handoff activity row (localConversation.threadHandoff.inline.*)
 * in the chat while a workspace handoff runs in the background, with the
 * handoff steps listed underneath. The composer disables sending separately
 * via composer.submit.threadHandoff.
 */
export function ThreadHandoffInlineProgress({ conversationId }: { conversationId: string | null | undefined }) {
  const { t: tr, formatMessage } = useI18n();
  const task = useBackgroundHandoffTask(conversationId);
  if (!task) return null;
  const destination = task.target === "local"
    ? formatMessage({ id: "localConversation.threadHandoff.inline.destination.local", defaultMessage: "local" })
    : formatMessage({ id: "localConversation.threadHandoff.inline.destination.worktree", defaultMessage: "worktree" });
  const summary = task.status === "running"
    ? formatMessage(
      { id: "localConversation.threadHandoff.inline.active", defaultMessage: "Handing off to {destination}" },
      { destination },
    )
    : task.status === "completed"
      ? formatMessage(
        { id: "localConversation.threadHandoff.inline.completed", defaultMessage: "Handed off to {destination}" },
        { destination },
      )
      : formatMessage(
        { id: "localConversation.threadHandoff.inline.failed", defaultMessage: "Failed to hand off to {destination}" },
        { destination },
      );
  return (
    <div
      className="mc-handoff-inline"
      data-status={task.status}
      data-testid="thread-handoff-inline-progress"
      role="status"
      aria-live="polite"
    >
      <div className="mc-handoff-inline-summary">
        {task.status === "running" ? (
          <LoaderCircle size={14} className="mc-handoff-inline-icon animate-spin" aria-hidden="true" />
        ) : task.status === "completed" ? (
          <Check size={14} className="mc-handoff-inline-icon" aria-hidden="true" />
        ) : (
          <AlertTriangle size={14} className="mc-handoff-inline-icon" aria-hidden="true" />
        )}
        <span className="mc-handoff-inline-summary-text">{summary}</span>
      </div>
      {task.steps.length > 0 && (
        <ul className="mc-handoff-inline-steps">
          {task.steps.map((step) => (
            <li key={step.id} className="mc-handoff-inline-step" data-status={step.status}>
              <span className="mc-handoff-inline-step-label">{step.label}</span>
              <span className="mc-handoff-inline-step-badge">{tr(stepBadgeKey(step.status))}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
