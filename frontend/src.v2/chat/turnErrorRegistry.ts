export interface StructuredTurnError {
  message: string;
  codexErrorInfo?: unknown;
  additionalDetails?: unknown;
  writerConflict?: boolean;
  retryAfterMs?: number;
}

const MAX_TURN_ERRORS = 400;
const turnErrorsByMessageId = new Map<string, StructuredTurnError>();
const liveTurnFailureIds = new Set<string>();

function normalizeTurnErrorLookupKey(rawId: string | undefined): string {
  const id = String(rawId || "").trim();
  if (!id) return "";
  return id.startsWith("error-") ? id.slice("error-".length) : id;
}

export function normalizeStructuredTurnError(raw: unknown): StructuredTurnError | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const message = typeof source.message === "string" ? source.message.trim() : "";
  const codexErrorInfo = source.codexErrorInfo ?? source.codex_error_info;
  const additionalDetails = source.additionalDetails ?? source.additional_details;
  const writerConflict = typeof source.writerConflict === "boolean"
    ? source.writerConflict
    : typeof source.writer_conflict === "boolean"
      ? source.writer_conflict
      : undefined;
  const rawRetryAfterMs = source.retryAfterMs ?? source.retry_after_ms;
  const retryAfterMs = typeof rawRetryAfterMs === "number" && Number.isFinite(rawRetryAfterMs) && rawRetryAfterMs > 0
    ? rawRetryAfterMs
    : undefined;
  if (!message && codexErrorInfo === undefined && additionalDetails === undefined && writerConflict === undefined && retryAfterMs === undefined) {
    return undefined;
  }
  return {
    message: message || "Turn failed",
    ...(codexErrorInfo !== undefined ? { codexErrorInfo } : {}),
    ...(additionalDetails !== undefined ? { additionalDetails } : {}),
    ...(writerConflict !== undefined ? { writerConflict } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

export function formatTurnErrorDetails(error: StructuredTurnError | undefined): string {
  if (!error) return "";
  const parts: string[] = [];
  if (typeof error.codexErrorInfo === "string" && error.codexErrorInfo.trim()) {
    parts.push(`kind=${error.codexErrorInfo.trim()}`);
  } else if (error.codexErrorInfo && typeof error.codexErrorInfo === "object") {
    try {
      parts.push(JSON.stringify(error.codexErrorInfo));
    } catch {
      // ignore
    }
  }
  if (typeof error.additionalDetails === "string" && error.additionalDetails.trim()) {
    parts.push(error.additionalDetails.trim());
  } else if (error.additionalDetails && typeof error.additionalDetails === "object") {
    try {
      parts.push(JSON.stringify(error.additionalDetails));
    } catch {
      // ignore
    }
  }
  return parts.join(" · ");
}

export function markLiveTurnFailure(messageId: string | undefined): void {
  const id = normalizeTurnErrorLookupKey(messageId);
  if (!id) return;
  if (liveTurnFailureIds.has(id)) {
    liveTurnFailureIds.delete(id);
  }
  liveTurnFailureIds.add(id);
  while (liveTurnFailureIds.size > MAX_TURN_ERRORS) {
    const oldest = liveTurnFailureIds.values().next().value;
    if (oldest === undefined) break;
    liveTurnFailureIds.delete(oldest);
  }
}

export function isLiveTurnFailure(messageId: string | undefined): boolean {
  const id = normalizeTurnErrorLookupKey(messageId);
  if (!id) return false;
  return liveTurnFailureIds.has(id);
}

export function recordTurnError(
  messageId: string,
  error: StructuredTurnError | undefined,
  options?: { live?: boolean },
): void {
  const id = normalizeTurnErrorLookupKey(messageId);
  if (!id || !error) return;
  if (turnErrorsByMessageId.has(id)) {
    turnErrorsByMessageId.delete(id);
  }
  turnErrorsByMessageId.set(id, error);
  if (options?.live) {
    markLiveTurnFailure(id);
  }
  while (turnErrorsByMessageId.size > MAX_TURN_ERRORS) {
    const oldest = turnErrorsByMessageId.keys().next().value;
    if (oldest === undefined) break;
    turnErrorsByMessageId.delete(oldest);
  }
}

export function getTurnError(messageId: string | undefined): StructuredTurnError | undefined {
  if (!messageId) return undefined;
  const direct = turnErrorsByMessageId.get(messageId);
  if (direct) return direct;
  const normalized = normalizeTurnErrorLookupKey(messageId);
  return normalized ? turnErrorsByMessageId.get(normalized) : undefined;
}

export function clearTurnErrorsForTests(): void {
  turnErrorsByMessageId.clear();
  liveTurnFailureIds.clear();
}
