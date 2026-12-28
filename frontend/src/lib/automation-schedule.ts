import { RRule, RRuleSet, rrulestr, type Weekday } from "rrule";

export const AUTOMATION_WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
export type AutomationWeekday = typeof AUTOMATION_WEEKDAYS[number];
export type AutomationScheduleMode = "hourly" | "daily" | "weekdays" | "weekly" | "custom";
export type CustomFrequency = "hourly" | "daily" | "weekly" | "monthly" | "yearly";
export interface AutomationScheduleDraft {
  mode: AutomationScheduleMode;
  intervalMinutes: string;
  time: string;
  weekdays: AutomationWeekday[];
  customRrule: string;
}
export interface CustomScheduleDraft {
  frequency: CustomFrequency;
  interval: string;
  time: string;
  weekdays: AutomationWeekday[];
  month: number;
  monthDays: number[];
  minute: string;
}

const VALID_FREQUENCIES = new Set(["YEARLY", "MONTHLY", "WEEKLY", "DAILY", "HOURLY", "MINUTELY", "SECONDLY"]);
const VALID_WEEKDAYS = new Set(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]);
const STRICT_INT_RE = /^[+-]?\d+$/;

function parseStrictInt(raw: string): number | null {
  if (!STRICT_INT_RE.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function isValidIntList(raw: string, min: number, max: number, allowZero = true): boolean {
  if (!raw) return false;
  return raw.split(",").every(part => {
    const parsed = parseStrictInt(part);
    return parsed !== null && (allowZero || parsed !== 0) && parsed >= min && parsed <= max;
  });
}

function isValidByDayList(raw: string): boolean {
  if (!raw) return false;
  return raw.split(",").every(part => {
    const prefixMatch = /^([+-]?\d+)?(MO|TU|WE|TH|FR|SA|SU)$/.exec(part);
    const parenMatch = prefixMatch ? null : /^(MO|TU|WE|TH|FR|SA|SU)\(([+-]?\d+)\)$/.exec(part);
    const ordinalText = prefixMatch ? prefixMatch[1] : parenMatch?.[2];
    if (!prefixMatch && !parenMatch) return false;
    if (!ordinalText) return true;
    const ordinal = parseStrictInt(ordinalText);
    return ordinal !== null && ordinal !== 0 && ordinal >= -53 && ordinal <= 53;
  });
}

function isValidRuleBody(body: string): boolean {
  if (!body) return false;
  const parts = body.split(";");
  let hasFreq = false;
  const seen = new Set<string>();
  for (const part of parts) {
    if (!part) return false;
    const eq = part.indexOf("=");
    if (eq <= 0 || eq !== part.lastIndexOf("=")) return false;
    const key = part.slice(0, eq).toUpperCase();
    const rawValue = part.slice(eq + 1).toUpperCase();
    if (!rawValue || seen.has(key)) return false;
    seen.add(key);
    switch (key) {
      case "FREQ":
        if (!VALID_FREQUENCIES.has(rawValue)) return false;
        hasFreq = true;
        break;
      case "INTERVAL":
      case "COUNT": {
        const parsed = parseStrictInt(rawValue);
        if (parsed === null || parsed < 1) return false;
        break;
      }
      case "BYHOUR":
        if (!isValidIntList(rawValue, 0, 23)) return false;
        break;
      case "BYMINUTE":
      case "BYSECOND":
        if (!isValidIntList(rawValue, 0, 59)) return false;
        break;
      case "BYMONTH":
        if (!isValidIntList(rawValue, 1, 12)) return false;
        break;
      case "BYMONTHDAY":
        if (!isValidIntList(rawValue, -31, 31, false)) return false;
        break;
      case "BYYEARDAY":
      case "BYSETPOS":
        if (!isValidIntList(rawValue, -366, 366, false)) return false;
        break;
      case "BYWEEKNO":
        if (!isValidIntList(rawValue, -53, 53, false)) return false;
        break;
      case "BYEASTER":
        if (!isValidIntList(rawValue, -366, 366, true)) return false;
        break;
      case "WKST":
        if (!VALID_WEEKDAYS.has(rawValue)) return false;
        break;
      case "BYDAY":
      case "BYWEEKDAY":
        if (!isValidByDayList(rawValue)) return false;
        break;
      case "UNTIL":
        break;
      default:
        return false;
    }
  }
  return hasFreq;
}

function hasValidRRuleSyntax(value: string): boolean {
  const unfolded = value.replace(/\r?\n[ \t]/g, "");
  const lines = unfolded.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length) return false;
  let hasRRuleLine = false;
  for (const line of lines) {
    const upper = line.toUpperCase();
    if (upper.startsWith("DTSTART:") || upper.startsWith("DTSTART;")
      || upper.startsWith("RDATE:") || upper.startsWith("RDATE;")
      || upper.startsWith("EXDATE:") || upper.startsWith("EXDATE;")) {
      continue;
    }
    if (upper.startsWith("RRULE:")) {
      hasRRuleLine = true;
      if (!isValidRuleBody(line.slice(6))) return false;
    } else if (upper.startsWith("EXRULE:")) {
      if (!isValidRuleBody(line.slice(7))) return false;
    } else if (lines.length === 1 && !line.includes(":") && upper.includes("FREQ=")) {
      hasRRuleLine = true;
      if (!isValidRuleBody(line)) return false;
    } else {
      return false;
    }
  }
  return hasRRuleLine;
}

/** RFC 5545 parsing at the user-edited schedule boundary. */
export function parseAutomationRRule(value: string): RRuleSet | null {
  if (!hasValidRRuleSyntax(value)) return null;
  try {
    const rules = rrulestr(value.replace(/TZID="([^"\r\n]+)"/gi, "TZID=$1"), { forceset: true }) as RRuleSet;
    return rules.rrules().length ? rules : null;
  } catch { return null; }
}
const single = (value: number | number[] | null | undefined): number | null =>
  typeof value === "number" ? value : value?.length === 1 ? value[0] : null;
const weekdaysOf = (value: number | Weekday | string | (number | Weekday | string)[] | null | undefined): AutomationWeekday[] => {
  const values = value == null ? [] : Array.isArray(value) ? value : [value];
  return AUTOMATION_WEEKDAYS.filter((code, index) => values.some(day => typeof day === "string" ? day === code : (typeof day === "number" ? day : day.weekday) === index));
};
const plainWeekdays = (value: RRule["origOptions"]["byweekday"]) =>
  (value == null ? [] : Array.isArray(value) ? value : [value]).every(day => typeof day !== "object" || day.n == null);
const timeOf = (hour: number, minute: number) => `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
const timeParts = (time: string): [number, number] | null => {
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  return match && Number(match[1]) < 24 && Number(match[2]) < 60 ? [Number(match[1]), Number(match[2])] : null;
};
const ruleDays = (days: AutomationWeekday[]) => days.map(day => RRule[day]);
const whole = (value: string, minimum = 1, maximum = 999): number | null => {
  const number = Number(value);
  return value.trim() && Number.isInteger(number) && number >= minimum && number <= maximum ? number : null;
};

const MAX_DAYS_BY_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isValidCronField(field: string, minVal: number, maxVal: number, dow = false): boolean {
  const parts = field.split(",");
  if (!parts.length) return false;
  for (const part of parts) {
    if (!part) return false;
    const wildcard = /^\*(?:\/(\d+))?$/.exec(part);
    if (wildcard) {
      const step = wildcard[1] ? Number(wildcard[1]) : 1;
      if (!Number.isInteger(step) || step < 1) return false;
      continue;
    }
    const ranged = /^(\d+)-(\d+)(?:\/(\d+))?$/.exec(part);
    if (ranged) {
      const lo = Number(ranged[1]);
      const hi = Number(ranged[2]);
      const step = ranged[3] ? Number(ranged[3]) : 1;
      const effectiveMax = dow ? 7 : maxVal;
      if (!Number.isInteger(lo) || !Number.isInteger(hi) || !Number.isInteger(step)
        || lo < minVal || hi > effectiveMax || lo > hi || step < 1) {
        return false;
      }
      continue;
    }
    if (!/^\d+$/.test(part)) return false;
    let num = Number(part);
    if (dow && num === 7) num = 0;
    if (!Number.isInteger(num) || num < minVal || num > maxVal) return false;
  }
  return true;
}

/** Validates the same bounded 5-field cron subset accepted by backend/tasks/scheduler.py. */
export function isValidAutomationCron(value: string): boolean {
  const parts = value.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  return (
    isValidCronField(parts[0], 0, 59)
    && isValidCronField(parts[1], 0, 23)
    && isValidCronField(parts[2], 1, 31)
    && isValidCronField(parts[3], 1, 12)
    && isValidCronField(parts[4], 0, 6, true)
  );
}

export function readAutomationSchedule(value?: string): AutomationScheduleDraft {
  const initial: AutomationScheduleDraft = { mode: "hourly", intervalMinutes: "30", time: "09:00", weekdays: [...AUTOMATION_WEEKDAYS], customRrule: "" };
  if (!value) return initial;
  const trimmed = value.trim();
  const cron = trimmed.split(/\s+/);
  if (cron.length === 5) {
    const [minute, hour, day, month, weekday] = cron;
    if (minute === "0" && hour === "*" && day === "*" && month === "*" && weekday === "*") return { ...initial, intervalMinutes: "60" };
    if (/^\d+$/.test(minute) && /^\d+$/.test(hour) && Number(minute) < 60 && Number(hour) < 24) {
      if (day === "*" && month === "*" && ["*", "1-5", "0", "1", "2", "3", "4", "5", "6", "7"].includes(weekday)) {
        return { ...initial, mode: weekday === "*" ? "daily" : weekday === "1-5" ? "weekdays" : "weekly", time: timeOf(Number(hour), Number(minute)),
          weekdays: weekday === "*" ? [...AUTOMATION_WEEKDAYS] : weekday === "1-5" ? AUTOMATION_WEEKDAYS.slice(0, 5) : [AUTOMATION_WEEKDAYS[(Number(weekday) + 6) % 7]] };
      }
      if (weekday === "*" && /^\d+$/.test(day) && /^\d+$/.test(month) && Number(month) >= 1 && Number(month) <= 12 && Number(day) >= 1 && Number(day) <= MAX_DAYS_BY_MONTH[Number(month)]) {
        return { ...initial, mode: "custom", customRrule: new RRule({ freq: RRule.YEARLY, bymonth: Number(month), bymonthday: Number(day), byhour: Number(hour), byminute: Number(minute) }).toString() };
      }
    }
    return { ...initial, mode: "custom", customRrule: isValidAutomationCron(trimmed) ? trimmed : "" };
  }
  const set = parseAutomationRRule(value);
  const rule = set?.rrules()[0];
  const custom = { ...initial, mode: "custom" as const, customRrule: value };
  if (!set || !rule || set.rrules().length !== 1 || set.rdates().length || set.exdates().length || set.exrules().length) return custom;
  const options = rule.origOptions;
  const keys = Object.entries(options).filter(([, entry]) => entry != null).map(([key]) => key);
  const allowed = new Set(["freq", "interval", "byhour", "byminute", "byweekday"]);
  if (keys.some(key => !allowed.has(key)) || !plainWeekdays(options.byweekday)) return custom;
  const interval = options.interval ?? 1;
  const days = weekdaysOf(options.byweekday);
  if (options.freq === RRule.MINUTELY && keys.every(key => key === "freq" || key === "interval")) return { ...initial, intervalMinutes: String(interval) };
  const hourlyMinute = options.byminute == null ? 0 : single(options.byminute);
  if (options.freq === RRule.HOURLY && options.byhour == null && hourlyMinute === 0 && (!days.length || days.length === 7)) return { ...initial, intervalMinutes: String(interval * 60) };
  const hour = single(options.byhour), minute = single(options.byminute);
  if (interval !== 1 || hour == null || minute == null || ![RRule.WEEKLY, RRule.DAILY].includes(options.freq!)) return custom;
  const selectedDays = days.length ? days : [...AUTOMATION_WEEKDAYS];
  const mode = selectedDays.length === 7 ? "daily" : selectedDays.join() === "MO,TU,WE,TH,FR" ? "weekdays" : selectedDays.length >= 1 ? "weekly" : "custom";
  return mode === "custom" ? custom : { ...initial, mode, time: timeOf(hour, minute), weekdays: selectedDays };
}

export function buildAutomationSchedule(draft: AutomationScheduleDraft): string | null {
  if (draft.mode === "custom") {
    const trimmed = draft.customRrule.trim();
    if (parseAutomationRRule(draft.customRrule)) return draft.customRrule;
    if (isValidAutomationCron(trimmed)) return trimmed;
    return null;
  }
  if (draft.mode === "hourly") {
    const interval = whole(draft.intervalMinutes);
    return interval == null ? null : new RRule({ freq: RRule.MINUTELY, interval }).toString();
  }
  const time = timeParts(draft.time);
  const days = draft.mode === "daily" ? [...AUTOMATION_WEEKDAYS] : draft.mode === "weekdays" ? AUTOMATION_WEEKDAYS.slice(0, 5) : draft.weekdays;
  return time && days.length ? new RRule({ freq: RRule.WEEKLY, byhour: time[0], byminute: time[1], byweekday: ruleDays(days) }).toString() : null;
}

export function readCustomSchedule(value: string): CustomScheduleDraft | null {
  const set = parseAutomationRRule(value), rule = set?.rrules()[0];
  if (!set || !rule || set.rrules().length !== 1 || set.rdates().length || set.exdates().length || set.exrules().length) return null;
  const options = rule.origOptions;
  const frequencies: Partial<Record<number, CustomFrequency>> = { [RRule.HOURLY]: "hourly", [RRule.DAILY]: "daily", [RRule.WEEKLY]: "weekly", [RRule.MONTHLY]: "monthly", [RRule.YEARLY]: "yearly" };
  const frequency = frequencies[options.freq!], hour = single(options.byhour);
  const rawMinute = single(options.byminute);
  const minute = rawMinute ?? (frequency === "hourly" && options.byminute == null ? 0 : null);
  const allowed = new Set(["freq", "interval", "byhour", "byminute", ...(frequency === "weekly" || frequency === "hourly" ? ["byweekday"] : []),
    ...(frequency === "monthly" || frequency === "yearly" ? ["bymonthday"] : []), ...(frequency === "yearly" ? ["bymonth"] : [])]);
  const month = single(options.bymonth);
  if (Object.entries(options).some(([key, entry]) => entry != null && !allowed.has(key)) || !plainWeekdays(options.byweekday)
    || frequency === "hourly" && (options.byhour != null || options.byweekday != null && weekdaysOf(options.byweekday).length !== 7)
    || frequency === "yearly" && (month == null || month < 1 || month > 12)) return null;
  const rawMonthDays = options.bymonthday == null ? [1] : Array.isArray(options.bymonthday) ? options.bymonthday : [options.bymonthday];
  const maxDay = frequency === "yearly" && month != null ? MAX_DAYS_BY_MONTH[month] : 31;
  if (!frequency || minute == null || frequency !== "hourly" && hour == null || rawMonthDays.some(day => !Number.isInteger(day) || day < 1 || day > maxDay)) return null;
  return { frequency, interval: String(options.interval ?? 1), time: timeOf(hour ?? 9, minute), minute: String(minute),
    weekdays: weekdaysOf(options.byweekday), month: month ?? 1, monthDays: rawMonthDays };
}

export function buildCustomSchedule(draft: CustomScheduleDraft): string | null {
  const interval = whole(draft.interval);
  if (interval == null) return null;
  if (draft.frequency === "hourly") {
    const minute = whole(draft.minute, 0, 59);
    return minute == null ? null : new RRule({ freq: RRule.HOURLY, interval, byminute: minute }).toString();
  }
  const time = timeParts(draft.time);
  if (!time || draft.frequency === "weekly" && !draft.weekdays.length) return null;
  if (draft.frequency === "yearly") {
    if (!Number.isInteger(draft.month) || draft.month < 1 || draft.month > 12) return null;
  }
  let sanitizedMonthDays: number[] | undefined;
  if (draft.frequency === "monthly" || draft.frequency === "yearly") {
    if (!Array.isArray(draft.monthDays) || !draft.monthDays.length) return null;
    const maxDay = draft.frequency === "yearly" ? MAX_DAYS_BY_MONTH[draft.month] : 31;
    if (draft.monthDays.some(day => !Number.isInteger(day) || day < 1 || day > maxDay)) return null;
    sanitizedMonthDays = [...new Set(draft.monthDays)].sort((a, b) => a - b);
  }
  return new RRule({ freq: RRule[draft.frequency.toUpperCase() as "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY"], interval, byhour: time[0], byminute: time[1],
    ...(draft.frequency === "weekly" ? { byweekday: ruleDays(draft.weekdays) } : {}),
    ...(sanitizedMonthDays ? { bymonthday: sanitizedMonthDays } : {}),
    ...(draft.frequency === "yearly" ? { bymonth: draft.month } : {}) }).toString();
}

export function formatScheduledTimestamp(
  timestamp: string,
  locale: string | undefined,
  timezone?: string | null,
): { text: string; invalidTimezone: string | null } {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return { text: timestamp, invalidTimezone: null };
  }
  const cleanZone = (timezone ?? "").trim();
  const baseOptions: Intl.DateTimeFormatOptions = {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  };
  if (!cleanZone) {
    return {
      text: date.toLocaleString(locale, baseOptions),
      invalidTimezone: null,
    };
  }
  try {
    return {
      text: date.toLocaleString(locale, { ...baseOptions, timeZone: cleanZone }),
      invalidTimezone: null,
    };
  } catch {
    return {
      text: date.toLocaleString(locale, baseOptions),
      invalidTimezone: cleanZone,
    };
  }
}

export function formatTimezoneDisplayLabel(
  locale: string | undefined,
  timezone?: string | null,
): string {
  const cleanZone = (timezone ?? "").trim();
  const formatWithZone = (zone?: string) =>
    new Intl.DateTimeFormat(locale, zone ? { timeZone: zone, timeZoneName: "longGeneric" } : { timeZoneName: "longGeneric" })
      .formatToParts()
      .find((part) => part.type === "timeZoneName")?.value ?? "";
  if (!cleanZone) {
    return formatWithZone() || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  }
  try {
    return formatWithZone(cleanZone) || cleanZone;
  } catch {
    return cleanZone;
  }
}
