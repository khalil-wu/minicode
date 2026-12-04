export interface StructuredTurnError {
  message: string;
  codexErrorInfo?: unknown;
  additionalDetails?: unknown;
}

const MAX_TURN_ERRORS = 400;
const turnErrorsByMessageId = new Map<string, StructuredTurnError>();

export function normalizeStructuredTurnError(raw: unknown): StructuredTurnError | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const message = typeof source.message === "string" ? source.message.trim() : "";
  const codexErrorInfo = source.codexErrorInfo ?? source.codex_error_info;
  const additionalDetails = source.additionalDetails ?? source.additional_details;
  if (!message && codexErrorInfo === undefined && additionalDetails === undefined) {
    return undefined;
  }
  return {
    message: message || "Turn failed",
    ...(codexErrorInfo !== undefined ? { codexErrorInfo } : {}),
    ...(additionalDetails !== undefined ? { additionalDetails } : {}),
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

export function recordTurnError(messageId: string, error: StructuredTurnError | undefined): void {
  const id = String(messageId || "").trim();
  if (!id || !error) return;
  if (turnErrorsByMessageId.has(id)) {
    turnErrorsByMessageId.delete(id);
  }
  turnErrorsByMessageId.set(id, error);
  while (turnErrorsByMessageId.size > MAX_TURN_ERRORS) {
    const oldest = turnErrorsByMessageId.keys().next().value;
    if (oldest === undefined) break;
    turnErrorsByMessageId.delete(oldest);
  }
}

export function getTurnError(messageId: string | undefined): StructuredTurnError | undefined {
  if (!messageId) return undefined;
  return turnErrorsByMessageId.get(messageId);
}

export function clearTurnErrorsForTests(): void {
  turnErrorsByMessageId.clear();
}
