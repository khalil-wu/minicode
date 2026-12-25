import type { Locale } from "../i18n";

const durationUnits = ["day", "hour", "minute", "second"] as const;
const durationFormatters = new Map<Locale, Intl.NumberFormat[]>();

export function formatElapsedSeconds(durationMs: number | null, locale: Locale, includeZero = false): string {
  if (durationMs == null || !Number.isFinite(durationMs) || durationMs < 0 || (!includeZero && durationMs < 1_000)) return "";
  const seconds = Math.floor(durationMs / 1_000);
  let formatters = durationFormatters.get(locale);
  if (!formatters) {
    formatters = durationUnits.map(unit => new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "narrow" }));
    durationFormatters.set(locale, formatters);
  }
  // Source F9dY, called by waM8, floors milliseconds and omits zero units.
  if (seconds < 60) return formatters[3].format(seconds);
  const values = [Math.floor(seconds / 86_400), Math.floor(seconds / 3_600) % 24, Math.floor(seconds % 3_600 / 60), seconds % 60];
  return values.flatMap((value, index) => value ? [formatters[index].format(value)] : []).join(" ");
}
