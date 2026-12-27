/* @vitest-environment jsdom */
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { translate } from "../i18n";
import { quotaWindowLabel } from "../lib/official-quota";
import type { OfficialAgentQuota } from "../protocol/official-agents";
import { OfficialQuotaMeter } from "./OfficialQuotaMeter";

const now = new Date("2026-12-08T10:00:00Z");
const fixture = (): OfficialAgentQuota => ({ fetched_at: now.toISOString(), windows: [
  { id: "five_hour", label: "5 小时限额", period: "five_hour", used_percent: 14.4, window_duration_mins: 300, resets_at: "2026-12-08T11:30:00Z" },
  { id: "seven_day", label: "7 天限额", period: "seven_day", used_percent: 97.4, window_duration_mins: 10_080, resets_at: "2026-12-10T11:30:00Z" },
] });
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); window.localStorage.clear(); });
afterEach(() => { cleanup(); vi.useRealTimers(); window.localStorage.clear(); });

it("mounts source remaining rows with dynamic locale labels, percent before reset, and no fabricated actions", () => {
  window.localStorage.setItem("minicode.officialQuotaDisplayMode", "used");
  const { container } = render(<OfficialQuotaMeter quota={fixture()} />);
  expect(screen.getByText("5 小时")).toBeTruthy();
  expect(screen.getByText("1 周")).toBeTruthy();
  expect(Array.from(container.querySelectorAll(".mc-quota-percent"), node => node.textContent)).toEqual(["86%", "3%"]);
  expect(container.querySelectorAll("[data-tone]")).toHaveLength(0);
  const rows = container.querySelectorAll(".mc-quota-row");
  expect(Array.from(rows[0].querySelectorAll(".mc-quota-metrics > span"), node => node.textContent))
    .toEqual(["86%", "·", new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(new Date("2026-12-08T11:30:00Z"))]);
  expect(container.querySelector(".mc-quota-reset")?.getAttribute("title"))
    .toBe(container.querySelector(".mc-quota-reset")?.textContent);
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("menuitem")).toBeNull();
  expect(container.textContent).not.toContain("1h30m");
});

it("keeps the reset label until the real resetsAt field changes, matching NGQf memo ownership", () => {
  const quota = fixture();
  const { container, rerender } = render(<OfficialQuotaMeter quota={quota} />);
  const initial = container.querySelector(".mc-quota-reset")?.textContent;
  act(() => { vi.advanceTimersByTime(2 * 60 * 60 * 1_000); window.dispatchEvent(new Event("focus")); });
  rerender(<OfficialQuotaMeter quota={{ ...quota, fetched_at: new Date().toISOString() }} />);
  expect(container.querySelector(".mc-quota-reset")?.textContent).toBe(initial);
  rerender(<OfficialQuotaMeter quota={{ ...quota, windows: [{ ...quota.windows[0], resets_at: "2026-12-08T11:00:00Z" }] }} />);
  expect(container.querySelector(".mc-quota-reset")?.textContent)
    .toBe(new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(0, "second"));
});

it("retains unavailable data and legacy provider labels without inventing a duration", () => {
  const { container, rerender } = render(<OfficialQuotaMeter quota={null} />);
  expect(container.childElementCount).toBe(0);
  rerender(<OfficialQuotaMeter quota={{ fetched_at: now.toISOString(), windows: [] }} />);
  expect(container.childElementCount).toBe(0);
  rerender(<OfficialQuotaMeter quota={{ fetched_at: now.toISOString(), windows: [
    { id: "provider-month", label: "Provider model period", period: "unknown", used_percent: 100 },
  ] }} />);
  expect(screen.getByText("Provider model period")).toBeTruthy();
  expect(screen.getByText("0%")).toBeTruthy();
  expect(container.querySelector(".mc-quota-reset")).toBeNull();
});

it("replaces connection rows without merging a previous account's windows or creating purchases", () => {
  const { container, rerender } = render(<OfficialQuotaMeter quota={fixture()} variant="settings" />);
  expect(screen.getByText("1 周")).toBeTruthy();
  const other: OfficialAgentQuota = { fetched_at: now.toISOString(), windows: [
    { id: "other", label: "Original native monthly", period: "monthly", used_percent: 25, window_duration_mins: 43_200 },
  ] };
  rerender(<OfficialQuotaMeter quota={other} variant="settings" />);
  expect(screen.getByText("1 个月")).toBeTruthy();
  expect(screen.getByText("75%")).toBeTruthy();
  expect(screen.queryByText("1 周")).toBeNull();
  expect(container.querySelectorAll(".mc-quota-inline-item")).toHaveLength(1);
  expect(screen.queryByRole("button")).toBeNull();
});

it("renders both same-period settings rows with their own remaining quota and reset time", () => {
  const [base] = fixture().windows;
  const reset = "2026-12-08T12:30:00Z";
  const quota: OfficialAgentQuota = { fetched_at: now.toISOString(), windows: [
    { ...base, used_percent: 21 },
    { ...base, id: "five_hour_secondary", used_percent: 87, resets_at: reset },
  ] };
  const { container, rerender } = render(<OfficialQuotaMeter quota={quota} variant="settings" />);
  const readRows = () => Array.from(container.querySelectorAll(".mc-quota-inline-item"), row => [
    row.querySelector(".mc-quota-label")?.textContent,
    row.querySelector(".mc-quota-percent")?.textContent,
    row.querySelector(".mc-quota-reset-inline")?.getAttribute("title"),
  ]);
  const formatTime = (value: string) => new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(new Date(value));
  expect(readRows()).toEqual([["5 小时", "79%", formatTime(base.resets_at!)], ["5 小时", "13%", formatTime(reset)]]);

  const newReset = "2026-12-08T13:30:00Z";
  rerender(<OfficialQuotaMeter quota={{ ...quota, windows: [quota.windows[0],
    { ...quota.windows[1], used_percent: 90, resets_at: newReset },
  ] }} variant="settings" />);
  expect(readRows()).toEqual([["5 小时", "79%", formatTime(base.resets_at!)], ["5 小时", "10%", formatTime(newReset)]]);
});

it("keeps the duplicate Codex period labels translatable in quota tooltips", () => {
  const t: Parameters<typeof quotaWindowLabel>[1] = (key, values) => translate("en-US", key, values);
  for (const window of fixture().windows) {
    const primary = quotaWindowLabel(window, t);
    expect(primary).not.toBe(window.label);
    expect(quotaWindowLabel({ ...window, id: window.id + "_secondary" }, t)).toBe(primary);
  }
});
