import { describe, expect, it } from "vitest";
import { formatSourceMessage } from "../i18n";
import {
  formatSourceRateLimitPercent,
  formatSourceRateLimitResetTime,
  formatSourceRateLimitWindow,
  sourceRateLimitRemainingPercent,
  sourceRateLimitResetDate,
} from "./source-rate-limit-display";

describe("installed F9Qp rate limit display", () => {
  it.each([
    [0, "100%"], [14.4, "86%"], [73.6, "26%"], [99.49, "1%"], [99.51, "0%"],
    [100, "0%"], [120, "0%"], [-10, "100%"],
  ])("shows source remaining whole percent for %s consumed", (used, label) => {
    expect(formatSourceRateLimitPercent(sourceRateLimitRemainingPercent(used))).toBe(label);
  });

  it("retains the two distinct native nonfinite fallbacks and optional minimum", () => {
    expect(formatSourceRateLimitPercent(Number.NaN)).toBe("–");
    expect(formatSourceRateLimitPercent(Number.POSITIVE_INFINITY)).toBe("–");
    expect(sourceRateLimitRemainingPercent(Number.NaN)).toBe(100);
    expect(sourceRateLimitRemainingPercent(100, true)).toBe(1);
  });

  it.each([
    [null, "Usage remaining", "剩余用量"], [0, "Usage remaining", "剩余用量"],
    [0.5, "1m", "1 分钟"], [59.1, "60m", "60 分钟"], [60, "1h", "1 小时"],
    [60.1, "2h", "2 小时"], [300, "5h", "5 小时"], [1_438, "24h", "24 小时"],
    [1_439, "1d", "1 天"], [1_441, "2d", "2 天"], [10_078, "7d", "7 天"],
    [10_079, "Weekly", "1 周"], [10_081, "2 Weeks", "2 周"],
    [41_040, "Monthly", "1 个月"], [43_200, "Monthly", "1 个月"], [45_360, "Monthly", "1 个月"],
    [86_400, "2 Months", "2 个月"], [499_320, "Annual", "1 年"],
    [525_600, "Annual", "1 年"], [1_051_200, "2 Years", "2 年"],
  ])("uses real locale descriptors for window %s", (minutes, english, chinese) => {
    expect(formatSourceRateLimitWindow(minutes, (descriptor, values) => formatSourceMessage("en-US", descriptor, values))).toBe(english);
    expect(formatSourceRateLimitWindow(minutes, (descriptor, values) => formatSourceMessage("zh-CN", descriptor, values))).toBe(chinese);
  });

  it("keeps sentence descriptors and exact tolerance boundaries", () => {
    const format = (minutes: number, variant?: "summary" | "sentence") => formatSourceRateLimitWindow(minutes,
      (descriptor, values) => formatSourceMessage("en-US", descriptor, values), variant);
    expect(format(525_600, "sentence")).toBe("annual limit");
    expect(format(86_400, "sentence")).toBe("2 month limit");
    expect(format(10_080, "sentence")).toBe("weekly limit");
    expect(format(41_039)).toBe("5 Weeks");
    expect(format(45_361)).toBe("5 Weeks");
    expect(format(499_319)).toBe("12 Months");
    expect(format(551_881)).toBe("13 Months");
  });

  it("converts native seconds without treating an absent reset as the epoch", () => {
    expect(sourceRateLimitResetDate(null)).toBeNull();
    expect(sourceRateLimitResetDate(undefined)).toBeNull();
    expect(sourceRateLimitResetDate(Number.NaN)).toBeNull();
    expect(sourceRateLimitResetDate(Number.MAX_VALUE)).toBeNull();
    expect(sourceRateLimitResetDate(1_797_000_000)?.getTime()).toBe(1_797_000_000_000);
    expect(sourceRateLimitResetDate(0)?.getTime()).toBe(0);
  });

  it("uses the runtime locale and the exact 24-hour boundary across calendar midnight", () => {
    const now = new Date("2026-12-08T23:50:00Z"), tomorrow = new Date("2026-12-09T00:10:00Z");
    const beforeBoundary = new Date(now.getTime() + 86_399_999);
    const boundary = new Date(now.getTime() + 86_400_000);
    const shortFormat = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
    expect(formatSourceRateLimitResetTime(tomorrow, now)).toBe(shortFormat.format(tomorrow));
    expect(formatSourceRateLimitResetTime(beforeBoundary, now)).toBe(shortFormat.format(beforeBoundary));
    expect(formatSourceRateLimitResetTime(boundary, now))
      .toBe(new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(boundary));
    const current = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(0, "second");
    expect(formatSourceRateLimitResetTime(now, now)).toBe(current);
    expect(formatSourceRateLimitResetTime(new Date(now.getTime() - 1), now)).toBe(current);
  });
});
