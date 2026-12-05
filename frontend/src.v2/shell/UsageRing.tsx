import { useI18n } from "../i18n";
import { Tip } from "../components/Tooltip";
import {
  formatQuotaCountdown,
  pickPrimaryQuotaWindow,
  quotaDisplayPercent,
  quotaWindowLabel,
  useQuotaDisplayMode,
} from "../lib/official-quota";
import type { OfficialAgentQuota } from "../protocol/official-agents";
import { useAppStore } from "../stores";
import type { ContextUsage } from "../stores/types";
import "./UsageRing.css";

export interface ContextUsageProjection {
  percent: number;
  usedTokens: number;
  contextWindow: number;
  remainingTokens: number;
}

export function projectContextUsage(contextUsage: ContextUsage | null): ContextUsageProjection | null {
  if (!contextUsage || contextUsage.limit <= 0 || contextUsage.used < 0) return null;
  const usedTokens = Math.min(contextUsage.used, contextUsage.limit);
  const percent = usedTokens / contextUsage.limit * 100;
  if (!Number.isFinite(percent)) return null;
  return {
    percent,
    usedTokens,
    contextWindow: contextUsage.limit,
    remainingTokens: Math.max(contextUsage.limit - usedTokens, 0),
  };
}

export function ContextUsageGlyph({ percent, size = 12, strokeWidth = 2 }: {
  percent: number | null;
  size?: number;
  strokeWidth?: number;
}) {
  const reducedMotion = useAppStore(state => state.reducedMotion);
  const value = percent === null || !Number.isFinite(percent) ? 0 : Math.max(0, Math.min(percent, 100));
  const center = size / 2;
  const radius = (size - strokeWidth) / 2;
  return <svg className="mc-context-usage-glyph" aria-hidden="true" width={size} height={size} viewBox={"0 0 " + size + " " + size}>
    <circle cx={center} cy={center} r={radius} stroke="currentColor" strokeWidth={strokeWidth} fill="none" opacity={0.16} />
    <circle className="mc-context-usage-progress" cx={center} cy={center} r={radius} stroke="currentColor" strokeWidth={strokeWidth}
      strokeLinecap="round" fill="none" pathLength={100} strokeDasharray={100} strokeDashoffset={100 - value} opacity={Number(value !== 0)}
      transform={"rotate(-90 " + center + " " + center + ")"}
      style={{ transition: reducedMotion ? "none" : "stroke-dashoffset 120ms ease-out, opacity 120ms ease-out" }} />
  </svg>;
}

export function UsageRing({ contextUsage, officialQuota, officialAccountLabel }: {
  contextUsage: ContextUsage | null;
  officialQuota?: OfficialAgentQuota | null;
  officialAccountLabel?: string;
}) {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const [quotaMode] = useQuotaDisplayMode();
  const contextWindowOverride = useAppStore((state) => state.workbenchPreferences.agentContextWindowOverride);
  const autoCompactLimitOverride = useAppStore((state) => state.workbenchPreferences.agentAutoCompactLimitOverride);
  const effectiveContextUsage = contextUsage && typeof contextWindowOverride === "number" && contextWindowOverride >= 4096
    ? { ...contextUsage, limit: contextWindowOverride }
    : contextUsage;
  const usage = projectContextUsage(effectiveContextUsage);
  const quotaWindows = officialQuota?.windows ?? [];
  const primaryQuota = pickPrimaryQuotaWindow(officialQuota);
  if (!usage && !primaryQuota) return null;
  const percent = usage ? Math.round(usage.percent) : Math.round(primaryQuota!.used_percent);
  const full = percent >= 50;
  const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
  const nowMs = Date.now();
  const autoCompactWarning = Boolean(
    usage
    && typeof autoCompactLimitOverride === "number"
    && autoCompactLimitOverride >= 2048
    && usage.usedTokens >= autoCompactLimitOverride,
  );
  const content = <span className="mc-context-usage-details">
    {usage && <>
      <span className="mc-context-usage-muted">{tr("背景信息窗口：")}</span>
      <span className={full ? "mc-context-usage-muted" : undefined}>
        {full ? tr("{usage}% 已用", { usage: format.format(percent) })
          : tr("{usage}% 已用（剩余 {remaining}%）", { usage: format.format(percent), remaining: format.format(100 - percent) })}
      </span>
      <span>{tr("已用 {usedTokens}k 标记，共 {contextWindow}k", {
        usedTokens: format.format(Math.round(usage.usedTokens / 1000)),
        contextWindow: format.format(Math.round(usage.contextWindow / 1000)),
      })}</span>
      {typeof autoCompactLimitOverride === "number" && autoCompactLimitOverride >= 2048 && (
        <span className="mc-context-usage-muted" data-testid="usage-ring-autocompact-limit">
          {autoCompactWarning
            ? (isEn ? `Auto-compact threshold reached (${format.format(Math.round(autoCompactLimitOverride / 1000))}k)` : `已达自动压缩阈值（${format.format(Math.round(autoCompactLimitOverride / 1000))}k）`)
            : (isEn ? `Auto-compact at ${format.format(Math.round(autoCompactLimitOverride / 1000))}k` : `自动压缩阈值：${format.format(Math.round(autoCompactLimitOverride / 1000))}k`)}
        </span>
      )}
    </>}
    {quotaWindows.length > 0 && <>
      {usage && <span className="mc-context-usage-divider" aria-hidden="true" />}
      <span className="mc-context-usage-muted">
        {officialAccountLabel ? `${officialAccountLabel} · ` : ""}{tr("订阅额度")}
        {officialQuota?.plan ? ` (${officialQuota.plan})` : ""}
      </span>
      {quotaWindows.slice(0, 3).map(win => {
        const displayPct = quotaDisplayPercent(win.used_percent, quotaMode);
        const countdown = formatQuotaCountdown(win.resets_at, nowMs, tr);
        const valText = quotaMode === "remaining"
          ? tr("剩 {pct}%", { pct: displayPct })
          : tr("已用 {pct}%", { pct: displayPct });
        return <span key={win.id} className="mc-context-usage-quota-row">
          <span>{quotaWindowLabel(win, tr)}</span>
          <span className="mc-context-usage-quota-val">
            {valText}{countdown ? ` · ${countdown}` : ""}
          </span>
        </span>;
      })}
      {officialQuota?.reset_credits && officialQuota.reset_credits.available_count > 0 && (
        <span className="mc-context-usage-muted">
          {tr("重置卡 {count} 张", { count: officialQuota.reset_credits.available_count })}
        </span>
      )}
    </>}
  </span>;
  const ariaLabel = usage
    ? tr("上下文占用：{v0}%", { v0: format.format(percent) })
    : tr("订阅额度已用：{v0}%", { v0: format.format(percent) });
  return <Tip content={content} sideOffset={4} contentClassName="mc-context-usage-tooltip">
    <span role="img" className="mc-usage-ring-indicator" aria-label={ariaLabel}>
      <ContextUsageGlyph percent={usage ? usage.percent : primaryQuota!.used_percent} />
    </span>
  </Tip>;
}
