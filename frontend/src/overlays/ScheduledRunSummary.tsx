import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../i18n";
import { compactAge } from "../lib/compact-age";
import { ArrowUpRight, ChevronDownSmall } from "../lib/codex-source-icons";
import type { ScheduledTaskRunEntry } from "../stores/types";

// 49173 509236 C13J / wKTs. Share one clock for the whole visible list.
export function useRunClock(active: boolean) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!active) return;
    let timer: number | undefined;
    const tick = () => setNow(new Date());
    const sync = () => {
      window.clearInterval(timer);
      if (document.hidden) return;
      tick();
      timer = window.setInterval(tick, 60_000);
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [active]);
  return now;
}

const units = ["Minutes", "Hours", "Days", "Weeks", "Months", "Years"];
export function RunTime({ timestamp, absolute, now }: { timestamp: string; absolute: string; now: Date }) {
  const { formatMessage } = useI18n();
  const age = compactAge(timestamp, now);
  const label = !age ? absolute : !age.value
    ? formatMessage({ id: "wham.formattedRelativeDateTime.justNow", defaultMessage: "just now" })
    : formatMessage({ id: `wham.formattedRelativeDateTime.compact${units[age.unit]}Ago` }, { value: age.value });
  return <time dateTime={timestamp} title={absolute}>{label}</time>;
}

// 157364 aR → 448700 nJ8L.h → 509236 Jit3.S. Only the latest result is
// collapsed, and wrapping (not just hard newlines) contributes to its height.
function ResultText({ text, latest }: { text: string; latest: boolean }) {
  const { formatMessage } = useI18n();
  const body = useRef<HTMLParagraphElement>(null);
  const [overflows, setOverflows] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    const node = body.current;
    if (!latest || !node) return;
    const measure = () => setOverflows(node.scrollHeight > Math.round(parseFloat(getComputedStyle(node).lineHeight) * 9));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [latest, text]);
  return <div className="scheduled-run-text">
    <p ref={body} data-collapsed={latest && overflows && !expanded || undefined}>{text}</p>
    {latest && overflows && <button type="button" className="scheduled-run-link" aria-expanded={expanded}
      onClick={() => setExpanded(value => !value)}>
      {expanded ? formatMessage({ id: "codex.userMessage.showLess", defaultMessage: "Show less" })
        : formatMessage({ id: "codex.userMessage.showMore", defaultMessage: "Show more" })}
      <ChevronDownSmall size={12} aria-hidden="true" />
    </button>}
  </div>;
}

// 49173 webview 157364 aR, 448700 nJ8L.D. Opening the chat is a separate
// action from inspecting a previous result in the detail panel.
export function ScheduledRunSummary({ run, archived, timestamp, actions, onOpenChat }: {
  run: ScheduledTaskRunEntry; archived: boolean; timestamp: ReactNode; actions?: ReactNode;
  onOpenChat: (conversationId: string) => void;
}) {
  const { formatMessage } = useI18n();
  const latest = Boolean(actions);
  const status = run.status === "pending" || run.status === "running" ? "IN_PROGRESS"
    : !run.conversation_id && (archived || run.status === "failed") ? "failedToStart" : "other";
  const text = run.result_summary || run.error;
  const chat = run.conversation_id;
  return <>
    <section className="scheduled-run-summary">
      <div className="scheduled-run-summary-heading">
        {latest && <span>{formatMessage({ id: "automations.runs.lastRun", defaultMessage: "Last run" })}</span>}
        <div>{timestamp}{actions}</div>
      </div>
      {text ? <ResultText text={text} latest={latest} /> : <p role="status">
        {formatMessage({ id: "automations.scheduled.localRun.status",
          defaultMessage: "{status, select, IN_PROGRESS {Run in progress} failedToStart {Run failed to start} other {No update from this run}}" }, { status })}
      </p>}
    </section>
    {chat && !archived && <button type="button" className="scheduled-run-link" onClick={() => onOpenChat(chat)}>
      {formatMessage({ id: "automations.editor.openChat.button.label", defaultMessage: "Open chat" })}
      <ArrowUpRight size={16} aria-hidden="true" />
    </button>}
  </>;
}
