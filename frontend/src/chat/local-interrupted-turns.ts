import { useSyncExternalStore } from "react";

const MAX_TRACKED_INTERRUPTS = 256;
// Codex xSXo / SISf: the stop belongs to one conversation and one turn.
// MiniCode can also interrupt admission before a turn id has been assigned.
const localInterrupts = new Set<string>();
const listeners = new Set<() => void>();
const subscribe = (notify: () => void) => {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
};
const skip = () => () => {};

function interruptKey(turnId?: string, messageId?: string, conversationId?: string | null) {
  const turn = turnId?.trim();
  const id = turn || messageId?.trim();
  return id ? JSON.stringify([conversationId?.trim() ?? "", turn ? "turn" : "message", id]) : "";
}

export function markTurnLocallyInterrupted(turnId?: string, messageId?: string, conversationId?: string): void {
  const key = interruptKey(turnId, messageId, conversationId);
  if (!key || localInterrupts.has(key)) return;
  if (localInterrupts.size >= MAX_TRACKED_INTERRUPTS) {
    const oldest = localInterrupts.values().next().value;
    if (oldest !== undefined) localInterrupts.delete(oldest);
  }
  localInterrupts.add(key);
  listeners.forEach(notify => notify());
}

export function isTurnLocallyInterrupted(turnId?: string, messageId?: string, conversationId?: string | null): boolean {
  return localInterrupts.has(interruptKey(turnId, messageId, conversationId));
}

// The terminal event can precede command.result. Refresh the rendered turn
// without mutating the cached transcript shared by other conversation views.
export function useLocalInterrupt(interrupted: boolean, turnId?: string, messageId?: string, conversationId?: string | null) {
  const snapshot = () => interrupted && isTurnLocallyInterrupted(turnId, messageId, conversationId);
  return useSyncExternalStore(interrupted ? subscribe : skip, snapshot, snapshot);
}

export function clearLocallyInterruptedTurnsForTests(): void {
  localInterrupts.clear();
}
