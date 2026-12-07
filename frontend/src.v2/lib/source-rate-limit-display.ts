import type { MessageDescriptor } from "react-intl";
import type { TranslationValues } from "../i18n";

type MessageFormatter = (descriptor: MessageDescriptor, values?: TranslationValues) => string;

// Installed F9Qp.rU / U7. These are display values, not an account merge.
export function sourceRateLimitRemainingPercent(usedPercent: number, atLeastOne = false): number {
  return Number.isFinite(usedPercent) ? Math.min(Math.max(100 - usedPercent, Number(atLeastOne)), 100) : 100;
}

export function formatSourceRateLimitPercent(percent: number): string {
  if (!Number.isFinite(percent)) return "–";
  return `${Math.round(Math.min(Math.max(percent, 0), 100))}%`;
}

function approximatePeriodCount(minutes: number, periodMinutes: number): number | null {
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  const count = Math.max(1, Math.round(minutes / periodMinutes));
  const expected = count * periodMinutes;
  return minutes >= 0.95 * expected && minutes <= 1.05 * expected ? count : null;
}

/** F9Qp.He, including its annual/monthly tolerance and weekly/day boundaries. */
export function formatSourceRateLimitWindow(
  minutes: number | null | undefined,
  formatMessage: MessageFormatter,
  variant: "summary" | "sentence" = "summary",
): string {
  const value = minutes ?? 0;
  const years = approximatePeriodCount(value, 525_600);
  if (years !== null) return formatMessage({ id: variant === "summary"
    ? "composer.mode.rateLimit.annualDynamicTitle" : "composer.mode.rateLimit.annualDynamicSentence" }, { years });
  const months = approximatePeriodCount(value, 43_200);
  if (months !== null) return formatMessage({ id: variant === "summary"
    ? "composer.mode.rateLimit.monthlyDynamicTitle" : "composer.mode.rateLimit.monthlyDynamicSentence" }, { months });
  if (value >= 10_079) return formatMessage({ id: variant === "summary"
    ? "composer.mode.rateLimit.weeklyDynamicTitle" : "composer.mode.rateLimit.weeklyDynamicSentence" }, { weeks: Math.ceil(value / 10_080) });
  if (value >= 1_439) return formatMessage({ id: "composer.mode.rateLimit.day" }, { days: Math.ceil(value / 1_440) });
  if (value >= 60) return formatMessage({ id: "composer.mode.rateLimit.hour" }, { hours: Math.ceil(value / 60) });
  if (value > 0) return formatMessage({ id: "composer.mode.rateLimit.minute" }, { minutes: Math.ceil(value) });
  return formatMessage({ id: "composer.mode.rateLimit.heading" });
}

/** F9Qp.tB: app-server reset timestamps are Unix seconds. */
export function sourceRateLimitResetDate(unixSeconds: number | null | undefined): Date | null {
  if (unixSeconds == null || !Number.isFinite(unixSeconds)) return null;
  const milliseconds = 1_000 * unixSeconds;
  return Number.isFinite(milliseconds) ? new Date(milliseconds) : null;
}

/** F9Qp.h6 uses the runtime locale and a 24-hour interval, not a calendar-day test. */
export function formatSourceRateLimitResetTime(reset: Date, now = new Date()): string {
  const seconds = Math.floor((reset.getTime() - now.getTime()) / 1_000);
  if (seconds <= 0) return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(0, "second");
  if (seconds < 86_400) return new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(reset);
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(reset);
}
