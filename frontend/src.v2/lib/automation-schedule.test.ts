import { describe, expect, it } from "vitest";
import { RRule } from "rrule";
import { AUTOMATION_WEEKDAYS, buildAutomationSchedule, buildCustomSchedule, parseAutomationRRule, readAutomationSchedule, readCustomSchedule } from "./automation-schedule";

describe("automation schedules", () => {
  it("builds the local interval and weekday frequency contracts without a Cron conversion", () => {
    const initial = readAutomationSchedule();
    expect(parseAutomationRRule(buildAutomationSchedule(initial)!)!.rrules()[0].origOptions).toMatchObject({ freq: RRule.MINUTELY, interval: 30 });
    const weekdays = buildAutomationSchedule({ ...initial, mode: "weekdays", time: "08:20" })!;
    expect(parseAutomationRRule(weekdays)!.rrules()[0].origOptions).toMatchObject({ freq: RRule.WEEKLY, byhour: 8, byminute: 20 });
    expect(readAutomationSchedule(weekdays)).toMatchObject({ mode: "weekdays", time: "08:20", weekdays: AUTOMATION_WEEKDAYS.slice(0, 5) });
    expect(buildAutomationSchedule({ ...initial, intervalMinutes: "" })).toBeNull();
    expect(buildAutomationSchedule({ ...initial, intervalMinutes: "1.5" })).toBeNull();
    expect(buildAutomationSchedule({ ...initial, intervalMinutes: "1000" })).toBeNull();
  });

  it("recognizes legacy Cron for presentation without mutating the wire schedule", () => {
    expect(readAutomationSchedule("0 * * * *")).toMatchObject({ mode: "hourly", intervalMinutes: "60" });
    expect(readAutomationSchedule("20 8 * * 1-5")).toMatchObject({ mode: "weekdays", time: "08:20" });
    expect(readAutomationSchedule("10 9 * * 0")).toMatchObject({ mode: "weekly", weekdays: ["SU"] });
    const annual = readAutomationSchedule("10 9 1 2 *");
    expect(readCustomSchedule(annual.customRrule)).toMatchObject({ frequency: "yearly", month: 2, monthDays: [1], time: "09:10" });
    expect(readAutomationSchedule("*/7 4-9 * 2,8 1,3")).toMatchObject({ mode: "custom", customRrule: "*/7 4-9 * 2,8 1,3" });
    expect(buildAutomationSchedule(readAutomationSchedule("*/7 4-9 * 2,8 1,3"))).toBe("*/7 4-9 * 2,8 1,3");
  });

  it("validates and preserves complete RFC rules with dates, zones and exclusions", () => {
    const raw = "DTSTART;TZID=America/New_York:20261101T013000\nRRULE:FREQ=DAILY;COUNT=3\nEXDATE;TZID=America/New_York:20261102T013000";
    expect(parseAutomationRRule(raw)).not.toBeNull();
    expect(readAutomationSchedule(raw)).toMatchObject({ mode: "custom", customRrule: raw });
    expect(readCustomSchedule(raw)).toBeNull();
    expect(buildAutomationSchedule(readAutomationSchedule(raw))).toBe(raw);
    const mixed = "DTSTART:20270101T000000Z\nRRULE:FREQ=YEARLY;COUNT=3\nRDATE:20270301T000000Z\nEXDATE:20280101T000000Z";
    const parsed = parseAutomationRRule(mixed)!;
    expect(parsed.rrules()[0].origOptions.count).toBe(3);
    expect(parsed.rdates()).toHaveLength(1);
    expect(parsed.exdates()).toHaveLength(1);
    expect(readCustomSchedule(mixed)).toBeNull();
    expect(parseAutomationRRule("RRULE:FREQ=UNKNOWN")).toBeNull();
    expect(parseAutomationRRule("")).toBeNull();
  });

  it("uses structured custom controls only for schedules they can represent completely", () => {
    const simple = "RRULE:FREQ=YEARLY;INTERVAL=2;BYMONTH=2;BYMONTHDAY=1,14;BYHOUR=9;BYMINUTE=15";
    const draft = readCustomSchedule(simple)!;
    expect(draft).toMatchObject({ frequency: "yearly", interval: "2", month: 2, monthDays: [1, 14], time: "09:15" });
    expect(parseAutomationRRule(buildCustomSchedule({ ...draft, month: 3 })!)!.rrules()[0].origOptions.bymonth).toBe(3);
    expect(readCustomSchedule("RRULE:FREQ=HOURLY;BYHOUR=9;BYMINUTE=15")).toBeNull();
    expect(readCustomSchedule("RRULE:FREQ=HOURLY;BYDAY=MO;BYMINUTE=15")).toBeNull();
    expect(readAutomationSchedule("RRULE:FREQ=HOURLY;BYHOUR=9;BYMINUTE=0").mode).toBe("custom");
    expect(readCustomSchedule("RRULE:FREQ=MONTHLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0")).toBeNull();
    expect(readCustomSchedule("RRULE:FREQ=DAILY;UNTIL=20270101T000000Z;BYHOUR=9;BYMINUTE=0")).toBeNull();
    expect(buildCustomSchedule({ ...draft, monthDays: [] })).toBeNull();
  });

  it("rejects non-numeric, out-of-range, and unknown RRULE parts matching backend parser contracts", () => {
    for (const invalid of [
      "RRULE:FREQ=MONTHLY;BYMONTHDAY=15;BYHOUR=18;BYMINUTE=中文候选",
      "RRULE:FREQ=MONTHLY;BYMONTHDAY=15;BYHOUR=18;BYMINUTE=30abc",
      "RRULE:FREQ=MONTHLY;BYMONTHDAY=15;BYHOUR=18;BYMINUTE=30,中文候选",
      "RRULE:FREQ=MONTHLY;BYMONTHDAY=15;BYHOUR=25;BYMINUTE=30",
      "RRULE:FREQ=MONTHLY;BYMONTHDAY=15;BYHOUR=18;BYMINUTE=60",
      "RRULE:FREQ=MONTHLY;BYMONTHDAY=15;BYHOUR=18;BYMINUTE=30;BYSECOND=60",
      "RRULE:FREQ=DAILY;INTERVAL=0",
      "RRULE:FREQ=DAILY;COUNT=0",
      "RRULE:FREQ=YEARLY;BYMONTH=13",
      "RRULE:FREQ=MONTHLY;BYMONTHDAY=0",
      "RRULE:FREQ=MONTHLY;BYDAY=0MO",
      "RRULE:FREQ=DAILY;UNKNOWN=1",
      "RRULE:FREQ=MONTHLY;BYMONTHDAY=15;BYHOUR=18;BYMINUTE=30;",
    ]) {
      expect(parseAutomationRRule(invalid)).toBeNull();
      expect(buildAutomationSchedule({ mode: "custom", intervalMinutes: "30", time: "09:00", weekdays: [], customRrule: invalid })).toBeNull();
    }
    const validMonthly = "RRULE:FREQ=MONTHLY;BYMONTHDAY=15;BYHOUR=18;BYMINUTE=30";
    expect(parseAutomationRRule(validMonthly)).not.toBeNull();
    expect(buildAutomationSchedule({ mode: "custom", intervalMinutes: "30", time: "09:00", weekdays: [], customRrule: validMonthly })).toBe(validMonthly);
  });

  it("W4FE2-09: round-trips multi-weekday weekly schedules, supports FREQ=HOURLY without BYMINUTE, and validates month/day bounds", () => {
    const multiWeekly = buildAutomationSchedule({
      mode: "weekly",
      intervalMinutes: "30",
      time: "10:15",
      weekdays: ["MO", "WE", "FR"],
      customRrule: "",
    })!;
    expect(readAutomationSchedule(multiWeekly)).toMatchObject({
      mode: "weekly",
      time: "10:15",
      weekdays: ["MO", "WE", "FR"],
    });

    expect(readAutomationSchedule("RRULE:FREQ=HOURLY;INTERVAL=2")).toMatchObject({
      mode: "hourly",
      intervalMinutes: "120",
    });
    expect(readCustomSchedule("RRULE:FREQ=HOURLY;INTERVAL=2")).toMatchObject({
      frequency: "hourly",
      interval: "2",
      minute: "0",
    });

    // Reject impossible calendar bounds in buildCustomSchedule and invalid 5-field cron.
    expect(buildCustomSchedule({ frequency: "yearly", interval: "1", time: "09:00", minute: "0", weekdays: [], month: 13, monthDays: [1] })).toBeNull();
    expect(buildCustomSchedule({ frequency: "yearly", interval: "1", time: "09:00", minute: "0", weekdays: [], month: 0, monthDays: [1] })).toBeNull();
    expect(buildCustomSchedule({ frequency: "yearly", interval: "1", time: "09:00", minute: "0", weekdays: [], month: 2, monthDays: [31] })).toBeNull();
    expect(buildCustomSchedule({ frequency: "monthly", interval: "1", time: "09:00", minute: "0", weekdays: [], month: 1, monthDays: [0] })).toBeNull();
    expect(buildCustomSchedule({ frequency: "monthly", interval: "1", time: "09:00", minute: "0", weekdays: [], month: 1, monthDays: [32] })).toBeNull();
    expect(buildAutomationSchedule({ mode: "custom", intervalMinutes: "30", time: "09:00", weekdays: [], customRrule: "99 * * * *" })).toBeNull();
    expect(readAutomationSchedule("99 * * * *")).toMatchObject({ mode: "custom", customRrule: "" });
  });
});
