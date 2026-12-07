import { useEffect, useMemo, useState } from "react";
import { useI18n } from "../i18n";
import type { OfficialAgentQuota, OfficialAgentQuotaWindow } from "../protocol/official-agents";
import {
  formatQuotaResetTime,
  formatQuotaResetTooltip,
  maskEmailForPrivacy,
  quotaWindowLabel,
} from "../lib/official-quota";
import {
  formatSourceRateLimitPercent,
  formatSourceRateLimitResetTime,
  formatSourceRateLimitWindow,
  sourceRateLimitRemainingPercent,
  sourceRateLimitResetDate,
} from "../lib/source-rate-limit-display";
import "./OfficialQuotaMeter.css";

export interface MaskedEmailProps {
  value: string;
  className?: string;
}

/** Masks email identities with `**` by default and reveals the full address on hover or focus. */
export function MaskedEmail({ value, className }: MaskedEmailProps) {
  const [revealed, setRevealed] = useState(false);
  const masked = maskEmailForPrivacy(value);
  if (masked === value) {
    return <span className={className}>{value}</span>;
  }
  return (
    <span
      className={className ? `mc-masked-email ${className}` : "mc-masked-email"}
      title={value}
      tabIndex={0}
      onMouseEnter={() => setRevealed(true)}
      onMouseLeave={() => setRevealed(false)}
      onFocus={() => setRevealed(true)}
      onBlur={() => setRevealed(false)}
    >
      {revealed ? value : masked}
    </span>
  );
}

export interface OfficialQuotaMeterProps {
  quota?: OfficialAgentQuota | null;
  variant?: "menu" | "settings";
}

function QuotaWindow({ quotaWindow, variant }: { quotaWindow: OfficialAgentQuotaWindow; variant: "menu" | "settings" }) {
  const { t, formatMessage } = useI18n();
  // NGQf.b memoizes the reset label by resetsAt; polling owns fresh snapshots.
  const resetLabel = useMemo(() => {
    const seconds = quotaWindow.resets_at ? Date.parse(quotaWindow.resets_at) / 1_000 : null;
    const reset = sourceRateLimitResetDate(seconds);
    return reset ? formatSourceRateLimitResetTime(reset) : null;
  }, [quotaWindow.resets_at]);
  const label = quotaWindow.window_duration_mins === undefined
    ? quotaWindowLabel(quotaWindow, t)
    : formatSourceRateLimitWindow(quotaWindow.window_duration_mins, formatMessage);
  const percent = formatSourceRateLimitPercent(sourceRateLimitRemainingPercent(quotaWindow.used_percent));
  const separator = formatMessage({ id: "codex.ui.bulletSeparator" });
  if (variant === "settings") return <span className="mc-quota-inline-item">
    <span className="mc-quota-label">{label}</span>
    <span className="mc-quota-percent">{percent}</span>
    {resetLabel && <span className="mc-quota-reset-inline" title={resetLabel}>
      <span aria-hidden="true">{separator}</span> {resetLabel}
    </span>}
  </span>;
  return <div className="mc-quota-row">
    <span className="mc-quota-label">{label}</span>
    <span className="mc-quota-metrics">
      <span className="mc-quota-percent">{percent}</span>
      {resetLabel && <>
        <span aria-hidden="true">{separator}</span>
        <span className="mc-quota-reset" title={resetLabel}>{resetLabel}</span>
      </>}
    </span>
  </div>;
}

/** Existing connection quota owner; row display follows installed NGQf.b / F9Qp. */
export function OfficialQuotaMeter({ quota, variant = "menu" }: OfficialQuotaMeterProps) {
  const { t, locale } = useI18n();
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasTimedReset = Boolean(
    quota?.reset_credits?.next_expires_at,
  );

  useEffect(() => {
    if (!hasTimedReset) return;
    const tick = () => setNowMs(Date.now());
    const interval = window.setInterval(tick, 60_000);
    window.addEventListener("focus", tick);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", tick);
    };
  }, [hasTimedReset]);

  if (!quota || quota.windows.length === 0) return null;

  const credits = quota.reset_credits;
  const creditNode = credits && credits.available_count > 0 ? (() => {
    const expTime = formatQuotaResetTime(credits.next_expires_at, nowMs, locale);
    const expTooltip = credits.expires_at?.map(ts => formatQuotaResetTooltip(ts, locale)).filter(Boolean).join(" / ")
      || formatQuotaResetTooltip(credits.next_expires_at, locale);
    return (
      <span className="mc-quota-credits-line" title={expTooltip}>
        {expTime
          ? t("重置卡 {count} 张 · 最早 {time} 过期", { count: credits.available_count, time: expTime })
          : t("重置卡 {count} 张", { count: credits.available_count })}
      </span>
    );
  })() : null;

  if (variant === "settings") {
    return (
      <div className="mc-quota-meter is-settings">
        {quota.windows.map(win => <QuotaWindow key={win.id} quotaWindow={win} variant={variant} />)}
        {creditNode}
      </div>
    );
  }

  return (
    <div className="mc-quota-meter is-menu">
      <div className="mc-quota-grid">
        {quota.windows.map(win => <QuotaWindow key={win.id} quotaWindow={win} variant={variant} />)}
      </div>
      {creditNode}
    </div>
  );
}
