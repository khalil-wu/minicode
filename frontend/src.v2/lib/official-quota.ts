import { useEffect, useState } from "react";
import type { Translate } from "../i18n";
import type { OfficialAgentQuota, OfficialAgentQuotaWindow } from "../protocol/official-agents";

export type QuotaDisplayMode = "remaining" | "used";
export type QuotaRiskTone = "normal" | "warning" | "danger";

const QUOTA_MODE_STORAGE_KEY = "minicode.officialQuotaDisplayMode";
const QUOTA_MODE_CHANGED_EVENT = "minicode:quota-display-mode-changed";

export function readQuotaDisplayMode(): QuotaDisplayMode {
  try {
    return window.localStorage.getItem(QUOTA_MODE_STORAGE_KEY) === "used" ? "used" : "remaining";
  } catch {
    return "remaining";
  }
}

export function writeQuotaDisplayMode(mode: QuotaDisplayMode): void {
  try {
    window.localStorage.setItem(QUOTA_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage quota or restricted-mode errors.
  }
  window.dispatchEvent(new CustomEvent<QuotaDisplayMode>(QUOTA_MODE_CHANGED_EVENT, { detail: mode }));
}

export function useQuotaDisplayMode(): [QuotaDisplayMode, (next: QuotaDisplayMode) => void] {
  const [mode, setMode] = useState<QuotaDisplayMode>(readQuotaDisplayMode);
  useEffect(() => {
    const onCustom = (event: Event) => {
      const detail = (event as CustomEvent<QuotaDisplayMode>).detail;
      if (detail === "used" || detail === "remaining") setMode(detail);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === QUOTA_MODE_STORAGE_KEY) setMode(readQuotaDisplayMode());
    };
    window.addEventListener(QUOTA_MODE_CHANGED_EVENT, onCustom);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(QUOTA_MODE_CHANGED_EVENT, onCustom);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  return [mode, writeQuotaDisplayMode];
}

export function quotaRiskTone(usedPercent: number): QuotaRiskTone {
  if (usedPercent >= 90) return "danger";
  if (usedPercent >= 70) return "warning";
  return "normal";
}

export function quotaDisplayPercent(usedPercent: number, mode: QuotaDisplayMode): number {
  const clamped = Math.max(0, Math.min(100, usedPercent));
  const raw = mode === "remaining" ? 100 - clamped : clamped;
  const rounded = Math.round(raw * 10) / 10;
  return Number.isInteger(rounded) ? rounded : rounded;
}

export function pickPrimaryQuotaWindow(quota?: OfficialAgentQuota | null): OfficialAgentQuotaWindow | null {
  const windows = quota?.windows;
  if (!windows || windows.length === 0) return null;
  const rank = (period: OfficialAgentQuotaWindow["period"]) =>
    period === "five_hour" ? 0 : period === "seven_day" ? 1 : period === "weekly" ? 2 : period === "monthly" ? 3 : 4;
  return [...windows].sort((a, b) => rank(a.period) - rank(b.period))[0] ?? windows[0];
}

export function shortQuotaPeriodLabel(window: OfficialAgentQuotaWindow, t: Translate): string {
  if (window.period === "five_hour") return "5h";
  if (window.period === "seven_day" || window.period === "weekly") return t("周");
  if (window.period === "monthly") return t("月");
  return window.scope || "";
}

export function quotaWindowLabel(window: OfficialAgentQuotaWindow, t: Translate): string {
  if (window.id === "five_hour" || window.id === "five_hour_secondary") return t("5 小时限额");
  if (window.id === "seven_day" || window.id === "seven_day_secondary") return t("7 天限额");
  if (window.id === "auto_monthly") return t("Auto · 月度");
  if (window.id === "api_monthly") return t("API · 月度");
  return window.label;
}

export function formatQuotaCountdown(resetsAt: string | undefined, nowMs: number, t: Translate): string | null {
  if (!resetsAt) return null;
  const targetMs = Date.parse(resetsAt);
  if (!Number.isFinite(targetMs)) return null;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return t("待刷新");
  const totalMinutes = Math.max(1, Math.ceil(diffMs / 60_000));
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours >= 24) {
    const days = Math.floor(totalHours / 24);
    const hours = totalHours % 24;
    return `${days}d${hours}h`;
  }
  if (totalHours >= 1) {
    const minutes = totalMinutes % 60;
    return `${totalHours}h${minutes}m`;
  }
  return `${totalMinutes}m`;
}

export function formatQuotaResetTime(resetsAt: string | undefined, nowMs: number, locale: string): string | null {
  if (!resetsAt) return null;
  const targetMs = Date.parse(resetsAt);
  if (!Number.isFinite(targetMs)) return null;
  const target = new Date(targetMs);
  const now = new Date(nowMs);
  const sameDay =
    target.getFullYear() === now.getFullYear()
    && target.getMonth() === now.getMonth()
    && target.getDate() === now.getDate();
  if (sameDay) {
    return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hour12: false }).format(target);
  }
  return new Intl.DateTimeFormat(locale, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(target);
}

export function formatQuotaResetTooltip(resetsAt: string | undefined, locale: string): string | undefined {
  if (!resetsAt) return undefined;
  const targetMs = Date.parse(resetsAt);
  if (!Number.isFinite(targetMs)) return undefined;
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
    hour12: false,
  }).format(new Date(targetMs));
}

export function maskEmailForPrivacy(value: string): string {
  const at = value.indexOf("@");
  if (at <= 0 || at === value.length - 1 || /\s/.test(value)) return value;
  const local = value.slice(0, at);
  const domain = value.slice(at);
  if (local.length <= 2) return `${local[0]}**${domain}`;
  if (local.length <= 4) return `${local[0]}**${local.slice(-1)}${domain}`;
  return `${local.slice(0, 2)}**${local.slice(-2)}${domain}`;
}

export function formatQuotaInlineChip(
  quota: OfficialAgentQuota | null | undefined,
  mode: QuotaDisplayMode,
  t: Translate,
): { text: string; tone: QuotaRiskTone } | null {
  const primary = pickPrimaryQuotaWindow(quota);
  if (!primary) return null;
  const pct = quotaDisplayPercent(primary.used_percent, mode);
  const shortLabel = shortQuotaPeriodLabel(primary, t);
  const prefix = shortLabel ? `${shortLabel} ` : "";
  const text = mode === "remaining"
    ? t("{prefix}剩 {pct}%", { prefix, pct })
    : t("{prefix}已用 {pct}%", { prefix, pct });
  return { text, tone: quotaRiskTone(primary.used_percent) };
}
