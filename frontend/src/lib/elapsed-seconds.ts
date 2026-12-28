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
  // F9dY removes literal separators within each Hungarian unit.
  const hungarian = locale.toLowerCase().split("-")[0] === "hu";
  const formatUnit = (formatter: Intl.NumberFormat, value: number) => hungarian
    ? formatter.formatToParts(value).filter(part => part.type !== "literal").map(part => part.value).join("")
    : formatter.format(value);
  // Source F9dY, called by waM8, floors milliseconds and omits zero units.
  if (seconds < 60) return formatUnit(formatters[3], seconds);
  const values = [Math.floor(seconds / 86_400), Math.floor(seconds / 3_600) % 24, Math.floor(seconds % 3_600 / 60), seconds % 60];
  return values.flatMap((value, index) => value ? [formatUnit(formatters[index], value)] : []).join(" ");
}
