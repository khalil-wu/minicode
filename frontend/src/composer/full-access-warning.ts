// Codex 26.1218.102019 webview.asar 647747.79f6dafb28.js smyq module:
// "session" dismissal is an in-memory/app-session flag, while the thirty-day
// dismissal stores a timestamp and re-shows the warning after 2592e6 ms.
export const FULL_ACCESS_WARNING_DISMISSED_AT_KEY = "minicode.composer.fullAccessWarningDismissedAt";
export const FULL_ACCESS_WARNING_SESSION_KEY = "minicode.composer.fullAccessWarningDismissedForSession";
export const FULL_ACCESS_WARNING_THIRTY_DAYS_MS = 2_592_000_000;

function readDismissedAt(): number | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(FULL_ACCESS_WARNING_DISMISSED_AT_KEY);
    if (raw === null || raw.trim() === "") return null;
    const timestamp = Number(raw);
    return Number.isFinite(timestamp) ? timestamp : null;
  } catch {
    return null;
  }
}

function readSessionDismissed(): boolean {
  try {
    return typeof sessionStorage !== "undefined"
      && sessionStorage.getItem(FULL_ACCESS_WARNING_SESSION_KEY) === "1";
  } catch {
    return false;
  }
}

/** Mirrors Codex smyq's derived `suppressed` selector. */
export function isFullAccessWarningSuppressed(now = Date.now()): boolean {
  if (readSessionDismissed()) return true;
  const dismissedAt = readDismissedAt();
  return dismissedAt !== null && dismissedAt <= now && now - dismissedAt <= FULL_ACCESS_WARNING_THIRTY_DAYS_MS;
}

export function dismissFullAccessWarningForSession(): void {
  try {
    if (typeof sessionStorage !== "undefined") sessionStorage.setItem(FULL_ACCESS_WARNING_SESSION_KEY, "1");
  } catch {
    // Storage can be unavailable; the caller also hides the banner in memory.
  }
}

export function dismissFullAccessWarningForThirtyDays(now = Date.now()): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(FULL_ACCESS_WARNING_DISMISSED_AT_KEY, String(now));
  } catch {
    // Storage can be unavailable; the caller also hides the banner in memory.
  }
}
