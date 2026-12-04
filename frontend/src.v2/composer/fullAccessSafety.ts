import { readLS, writeLS } from "../stores/shared-helpers";

export const FULL_ACCESS_WARNING_SNOOZE_KEY = "minicode.composer.fullAccessWarningSnoozedUntil";
export const FULL_ACCESS_WARNING_SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;

export function getFullAccessWarningSnoozedUntil(): number {
  const raw = readLS(FULL_ACCESS_WARNING_SNOOZE_KEY);
  const parsed = raw ? Number(raw) : 0;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function isFullAccessWarningSnoozed(now: number = Date.now()): boolean {
  return getFullAccessWarningSnoozedUntil() > now;
}

export function snoozeFullAccessWarningFor30Days(now: number = Date.now()): number {
  const until = now + FULL_ACCESS_WARNING_SNOOZE_MS;
  writeLS(FULL_ACCESS_WARNING_SNOOZE_KEY, String(until));
  return until;
}

export function clearFullAccessWarningSnooze(): void {
  writeLS(FULL_ACCESS_WARNING_SNOOZE_KEY, "");
}
