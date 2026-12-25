import { memo, useLayoutEffect, useRef, type AnimationEvent, type CSSProperties, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { observeDecorativeAnimation } from "../components/loading-animation";
import { useI18n } from "../i18n";
import { formatElapsedSeconds } from "../lib/elapsed-seconds";
import { runtimeModelSelectionPatch } from "../lib/model-selection";
import { useSharedSecondTick } from "../lib/shared-tick";
import { useAppStore } from "../stores";
import type { AppStore } from "../stores/types";
import "./persistent-turn.css";

type PersistentTurn = { startedAtMs: number | null } & (
  | { isSleeping: false }
  | { isSleeping: true; durationMs: number }
);

// TFVm.D and BZI7.V. The admitted turn wins over subsequent footer changes.
// For old snapshots only a model projection for this exact owner is eligible.
export function selectPersistentTurn(state: AppStore): PersistentTurn | null {
  if (!state.conversationId || !state.isStreaming || state.pendingConversationSwitchId) return null;
  for (let index = state.messages.length - 1; index >= 0; index--) {
    const message = state.messages[index];
    if (message.role !== "assistant" || message.queueState || (!message.isStreaming && !message.turnId)) continue;
    if (!message.isStreaming || message.terminalStatus) return null;
    const effort = message.requestedReasoningEffort ?? (state.runtimeSession
      ? runtimeModelSelectionPatch(state.runtimeSession, state).effortLevel : undefined);
    if (effort !== "persistent") return null;
    const last = message.blocks?.at(-1);
    if (last?.type === "sleep" && last.completedAtMs == null) {
      return { isSleeping: true, startedAtMs: last.startedAtMs, durationMs: last.durationMs };
    }
    return { isSleeping: false, startedAtMs: message.runStartedAt ?? message.firstTurnWorkItemStartedAtMs ?? null };
  }
  return null;
}

export function usePersistentTurn(minimal: boolean) {
  return useAppStore(useShallow(state => minimal ? null : selectPersistentTurn(state)));
}

function PersistentGlyph({ strokeDashoffset, className }: { strokeDashoffset?: number; className?: string }) {
  return <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none"
    stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeDashoffset={strokeDashoffset} className={className}>
    <path pathLength="100" d="M8 8C6.5 6.35 5.55 5.15 3.6 5.15A2.85 2.85 0 1 0 3.6 10.85C5.55 10.85 6.5 9.65 8 8S10.45 5.15 12.4 5.15A2.85 2.85 0 1 1 12.4 10.85C10.45 10.85 9.5 9.65 8 8Z" />
  </svg>;
}

const frames = Array.from({ length: 60 }, (_, index) => <PersistentGlyph key={index} strokeDashoffset={-100 * index / 60} />);
const frameCount = { "--frame-count": frames.length } as CSSProperties;
function synchronizeTrace(event: AnimationEvent<HTMLSpanElement>) {
  if (event.target !== event.currentTarget) return;
  const animation = event.currentTarget.getAnimations()[0];
  if (animation?.playState === "running" && !animation.pending) animation.startTime = 0;
}

const PersistentIcon = memo(function PersistentIcon({ animated }: { animated: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (animated && ref.current) return observeDecorativeAnimation(ref.current);
  }, [animated]);
  return <span aria-hidden="true" ref={ref} data-animated={animated || undefined} className="persistent-turn-icon">
    <PersistentGlyph className={animated ? "persistent-turn-outline" : undefined} />
    {animated && <span dir="ltr" className="persistent-turn-trace" style={frameCount} onAnimationStart={synchronizeTrace}>{frames}</span>}
  </span>;
});

function PersistentTime({ startedAtMs, countdownMs }: { startedAtMs: number; countdownMs?: number }) {
  const { locale } = useI18n();
  const elapsed = Math.max(0, useSharedSecondTick(true) - startedAtMs);
  const ms = countdownMs == null ? elapsed : Math.max(0, Math.ceil((countdownMs - elapsed) / 1000) * 1000);
  return <span className="persistent-turn-time">{formatElapsedSeconds(ms, locale, true)}</span>;
}

export function PersistentTurnProgress({ turn, children }: { turn: PersistentTurn; children?: ReactNode }) {
  const { formatRichMessage } = useI18n();
  const time = turn.startedAtMs == null ? null : <PersistentTime key="time" startedAtMs={turn.startedAtMs}
    countdownMs={turn.isSleeping ? turn.durationMs : undefined} />;
  const id = turn.isSleeping
    ? time ? "composer.persistentSleeping.remaining" : "composer.persistentSleeping"
    : time ? "composer.persistentWorking.elapsed" : "composer.persistentWorking";
  return <div className="persistent-turn-progress" data-in-progress-fixed-content>
    <div className="persistent-turn-row">
      <div role="timer" className="persistent-turn-timer">
        <PersistentIcon animated={!turn.isSleeping} />
        {formatRichMessage({ id }, { time })}
      </div>
      {children}
    </div>
  </div>;
}
