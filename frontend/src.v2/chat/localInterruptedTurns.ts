const MAX_TRACKED_INTERRUPTS = 256;

const locallyInterruptedTurnIds = new Set<string>();
const locallyInterruptedMessageIds = new Set<string>();

function addBounded(set: Set<string>, value: string | undefined): void {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) return;
  if (set.has(normalized)) {
    set.delete(normalized);
  } else if (set.size >= MAX_TRACKED_INTERRUPTS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(normalized);
}

export function markTurnLocallyInterrupted(turnId?: string, messageId?: string): void {
  addBounded(locallyInterruptedTurnIds, turnId);
  addBounded(locallyInterruptedMessageIds, messageId);
}

export function isTurnLocallyInterrupted(turnId?: string, messageId?: string): boolean {
  const normalizedTurnId = typeof turnId === "string" ? turnId.trim() : "";
  if (normalizedTurnId && locallyInterruptedTurnIds.has(normalizedTurnId)) return true;
  const normalizedMessageId = typeof messageId === "string" ? messageId.trim() : "";
  if (normalizedMessageId && locallyInterruptedMessageIds.has(normalizedMessageId)) return true;
  return false;
}

export function clearLocallyInterruptedTurnsForTests(): void {
  locallyInterruptedTurnIds.clear();
  locallyInterruptedMessageIds.clear();
}
