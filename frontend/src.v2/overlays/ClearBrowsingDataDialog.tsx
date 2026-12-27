import { useEffect, useId, useRef, useState } from "react";
import { useI18n, type TranslationKey } from "../i18n";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { Download, FileText, History, Image, Settings2, Database } from "../lib/icons";
import {
  embeddedBrowserClearBrowsingData,
  embeddedBrowserGetBrowsingDataSummary,
  type BrowserDataSummary,
  type BrowserDataTimeRange,
  type BrowserDataType,
} from "../desktop/runtime";
import { pushToast } from "./ToastContainer";
import "./ClearBrowsingDataDialog.css";

type ClearCategoryId = "history" | "siteData" | "cache" | "downloads" | "formData" | "siteSettings";

const TIME_RANGES: readonly { id: BrowserDataTimeRange; labelKey: TranslationKey }[] = [
  { id: "lastHour", labelKey: "最近 1 小时" },
  { id: "lastDay", labelKey: "过去 24 小时" },
  { id: "lastWeek", labelKey: "过去 7 天" },
  { id: "lastMonth", labelKey: "过去 4 周" },
  { id: "allTime", labelKey: "所有时间" },
];

const CLEAR_CATEGORIES: readonly ClearCategoryId[] = [
  "history",
  "siteData",
  "cache",
  "downloads",
  "formData",
  "siteSettings",
];

const DEFAULT_SELECTED = new Set<ClearCategoryId>(["history", "siteData", "cache", "downloads"]);

const CATEGORY_LABEL_KEYS: Record<ClearCategoryId, TranslationKey> = {
  history: "浏览历史",
  siteData: "Cookie 和网站数据",
  cache: "缓存的图片和文件",
  downloads: "下载历史记录",
  formData: "自动填充表单数据",
  siteSettings: "网站设置",
};

function CategoryIcon({ category }: { category: ClearCategoryId }) {
  switch (category) {
    case "history": return <History size={16} aria-hidden="true" />;
    case "siteData": return <Database size={16} aria-hidden="true" />;
    case "cache": return <Image size={16} aria-hidden="true" />;
    case "downloads": return <Download size={16} aria-hidden="true" />;
    case "formData": return <FileText size={16} aria-hidden="true" />;
    case "siteSettings": return <Settings2 size={16} aria-hidden="true" />;
  }
}

function formatCacheSize(bytes: number, locale: string): string {
  if (bytes < 1024) {
    return new Intl.NumberFormat(locale, { style: "unit", unit: "byte", unitDisplay: "long" }).format(bytes);
  }
  const units = ["kilobyte", "megabyte", "gigabyte", "terabyte"] as const;
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return new Intl.NumberFormat(locale, { style: "unit", unit: units[index], unitDisplay: "short", maximumFractionDigits: 1 }).format(value);
}

function isCategoryEnabled(category: ClearCategoryId, summary?: BrowserDataSummary): boolean {
  if (summary?.capabilities && typeof summary.capabilities[category] === "boolean") {
    return Boolean(summary.capabilities[category]);
  }
  return category !== "formData";
}

function categoryDescription(
  category: ClearCategoryId,
  summary: BrowserDataSummary | undefined,
  t: (key: TranslationKey, values?: Record<string, string | number>) => string,
  locale: string,
): string | undefined {
  switch (category) {
    case "history": {
      if (!summary) return undefined;
      const { siteCount, firstSite } = summary.history;
      if (siteCount === 0 || !firstSite) return t("未访问任何网站");
      if (siteCount === 1) return t("来自 {firstSite}", { firstSite });
      if (siteCount === 2) return t("来自 {firstSite} + 另外 1 个网站", { firstSite });
      return t("来自 {firstSite} + 另外 {count} 个网站", { firstSite, count: siteCount - 1 });
    }
    case "siteData": {
      if (!summary?.siteData) return undefined;
      const { siteCount } = summary.siteData;
      if (siteCount === 0) return t("无网站 Cookie");
      if (siteCount === 1) return t("当前共有 1 个网站的 Cookie");
      return t("当前共有 {count} 个网站的 Cookie", { count: siteCount });
    }
    case "cache":
      return summary?.cache ? t("当前缓存大小：{size}", { size: formatCacheSize(summary.cache.sizeBytes, locale) }) : undefined;
    case "downloads": {
      if (!summary?.downloads) return undefined;
      const { count } = summary.downloads;
      if (count === 0) return t("无下载记录");
      if (count === 1) return t("1 条下载记录");
      return t("{count} 条下载记录", { count });
    }
    case "formData":
      return t("已保存的姓名、地址和其他表单项");
    case "siteSettings":
      return t("网站权限和偏好设置");
  }
}

function formatClearError(
  reason: unknown,
  t: (key: TranslationKey, values?: Record<string, string | number>) => string,
  locale: string,
): string {
  const message = reason instanceof Error ? reason.message : String(reason || "");
  const trimmed = message.trim();
  if (/policy|permission|prohibit|denied|not allowed|restricted|eacces|eperm|unavailable/i.test(trimmed) && trimmed) {
    return locale === "en-US"
      ? `Unable to clear browsing data due to permission or policy restriction: ${trimmed}`
      : `无法清除浏览数据（权限或策略限制）：${trimmed}`;
  }
  return trimmed ? t("无法清除浏览数据：{error}", { error: trimmed }) : t("无法清除浏览数据");
}

function formatSummaryWarning(locale: string): string {
  return locale === "en-US"
    ? "Could not load browsing data summary. You can still clear the selected categories or retry."
    : "无法加载浏览数据摘要，你仍可直接清除所选数据类型或点击重试。";
}

export function ClearBrowsingDataDialog({
  initialSummary,
  initialSummaryFailed = false,
  onResult,
}: {
  initialSummary?: BrowserDataSummary;
  initialSummaryFailed?: boolean;
  onResult: (cleared: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const titleId = useId();
  const dialogRef = useRef<HTMLFormElement>(null);
  const trapRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  const summarySeq = useRef(0);
  const initialSummaryConsumed = useRef(Boolean(initialSummary) || initialSummaryFailed);
  const [timeRange, setTimeRange] = useState<BrowserDataTimeRange>("lastHour");
  const [selected, setSelected] = useState<Set<ClearCategoryId>>(() => new Set(DEFAULT_SELECTED));
  const [summary, setSummary] = useState<BrowserDataSummary | undefined>(initialSummary);
  const [summaryState, setSummaryState] = useState<"loading" | "ready" | "error">(
    initialSummary ? "ready" : initialSummaryFailed ? "error" : "loading",
  );
  const [summaryRetryCount, setSummaryRetryCount] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [clearError, setClearError] = useState("");
  const [summaryWarning, setSummaryWarning] = useState(() => initialSummaryFailed ? formatSummaryWarning(locale) : "");

  useEscapeKey(() => { if (!submitting) onResult(false); }, true, trapRef);

  useEffect(() => {
    if (summaryState === "error") {
      setSummaryWarning(formatSummaryWarning(locale));
    }
  }, [locale, summaryState]);

  useEffect(() => {
    if (initialSummaryConsumed.current && timeRange === "lastHour" && summaryRetryCount === 0) {
      initialSummaryConsumed.current = false;
      return;
    }
    const seq = ++summarySeq.current;
    let cancelled = false;
    setSummaryState("loading");
    setSummaryWarning("");
    void Promise.resolve(embeddedBrowserGetBrowsingDataSummary(timeRange)).then(next => {
      if (cancelled || summarySeq.current !== seq) return;
      if (!next) {
        console.error("[browser-data] load_summary_empty", { timeRange });
        setSummary(undefined);
        setSummaryState("error");
        setSummaryWarning(formatSummaryWarning(locale));
        return;
      }
      setSummary(next);
      setSummaryState("ready");
      setSummaryWarning("");
    }).catch(reason => {
      if (cancelled || summarySeq.current !== seq) return;
      console.error("[browser-data] load_summary_failed", { timeRange, error: reason });
      setSummary(undefined);
      setSummaryState("error");
      setSummaryWarning(formatSummaryWarning(locale));
    });
    return () => { cancelled = true; };
  }, [timeRange, summaryRetryCount, locale]);

  const activeCategories = CLEAR_CATEGORIES.filter(id => selected.has(id) && isCategoryEnabled(id, summary));
  const toggleCategory = (category: ClearCategoryId, checked: boolean) => {
    setClearError("");
    setSelected(current => {
      const next = new Set(current);
      if (checked) next.add(category);
      else next.delete(category);
      return next;
    });
  };

  const submit = async () => {
    if (submitting || activeCategories.length === 0) return;
    setSubmitting(true);
    setClearError("");
    const dataTypes: BrowserDataType[] = Array.from(new Set(
      activeCategories.flatMap((category): BrowserDataType[] => category === "siteData" ? ["cookies", "siteData"] : [category]),
    ));
    try {
      const cleared = await embeddedBrowserClearBrowsingData({ dataTypes, timeRange });
      if (cleared === false) throw new Error(t("无法清除浏览数据"));
      pushToast(t("已清除所选浏览数据"), "success");
      onResult(true);
    } catch (reason) {
      setClearError(formatClearError(reason, t, locale));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      ref={trapRef}
      role="presentation"
      className="mc-dialog-backdrop mc-service-dialog-backdrop mc-clear-data-backdrop"
      onClick={() => { if (!submitting) onResult(false); }}
    >
      <form
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="mc-dialog-panel mc-service-dialog-panel mc-clear-data-dialog"
        onClick={event => event.stopPropagation()}
        onKeyDown={event => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (!submitting) onResult(false);
          }
        }}
        onSubmit={event => {
          event.preventDefault();
          void submit();
        }}
      >
        <h2 id={titleId} className="mc-service-dialog-title mc-clear-data-title">{t("清除浏览数据")}</h2>

        <div className="mc-clear-data-body">
          <div className="mc-clear-data-ranges" role="group" aria-label={t("时间范围")}>
            {TIME_RANGES.map(range => (
              <button
                key={range.id}
                type="button"
                className="mc-clear-data-range-btn"
                aria-pressed={timeRange === range.id}
                data-selected={timeRange === range.id ? "true" : undefined}
                disabled={submitting}
                onClick={() => { setClearError(""); setTimeRange(range.id); }}
              >
                {t(range.labelKey)}
              </button>
            ))}
          </div>

          <div className="settings-card mc-clear-data-categories" role="group" aria-label={t("数据类型")} aria-busy={summaryState === "loading" || undefined}>
            {CLEAR_CATEGORIES.map(category => {
              const enabled = isCategoryEnabled(category, summary);
              const checked = enabled && selected.has(category);
              const description = categoryDescription(category, summary, t, locale);
              const inputId = `browser-clear-browsing-data-${category}`;
              return (
                <label
                  key={category}
                  htmlFor={inputId}
                  className="settings-row mc-clear-data-row"
                  data-disabled={!enabled || submitting ? "true" : undefined}
                >
                  <span className="mc-clear-data-row-main">
                    <span className="mc-clear-data-row-icon"><CategoryIcon category={category} /></span>
                    <span className="settings-row-copy">
                      <span className="settings-row-title">{t(CATEGORY_LABEL_KEYS[category])}</span>
                      {description && <span className="settings-row-description">{description}</span>}
                    </span>
                  </span>
                  <input
                    id={inputId}
                    type="checkbox"
                    className="mc-clear-data-checkbox"
                    checked={checked}
                    disabled={submitting || !enabled}
                    onChange={event => toggleCategory(category, event.currentTarget.checked)}
                  />
                </label>
              );
            })}
          </div>

          {timeRange !== "allTime" && (selected.has("siteData") || selected.has("cache")) && summary?.boundedStoragePreservesOlderSites !== false && (
            <p className="settings-row-description mc-clear-data-scope-note" data-bounded-storage-note="true">
              {locale === "en-US"
                ? "For limited time ranges, cookies are cleared by write time and older non-cookie storage and cache on previously visited sites are preserved. Choose \"All time\" to clear all site storage and cache."
                : "在有限时间范围内，将按写入时间清理 Cookie，并保留此前已访问站点的旧非 Cookie 站点存储与缓存；如需全部清空，请选择“所有时间”。"}
            </p>
          )}

          {summaryWarning && (
            <div className="mc-clear-data-error-row" data-summary-warning="true">
              <p className="mc-clear-data-error" role="status">{summaryWarning}</p>
              <button
                type="button"
                className="mc-dialog-btn mc-clear-data-retry-btn"
                data-variant="ghost"
                disabled={submitting}
                onClick={() => setSummaryRetryCount(count => count + 1)}
              >
                {t("重试")}
              </button>
            </div>
          )}

          {clearError && (
            <div className="mc-clear-data-error-row">
              <p className="mc-clear-data-error" role="alert">{clearError}</p>
            </div>
          )}
        </div>

        <div className="mc-service-dialog-actions mc-clear-data-actions">
          <button
            type="button"
            className="mc-dialog-btn"
            data-variant="ghost"
            disabled={submitting}
            onClick={() => onResult(false)}
          >
            {t("取消")}
          </button>
          <button
            type="submit"
            className="mc-dialog-btn"
            data-variant="danger"
            disabled={submitting || activeCategories.length === 0}
            aria-busy={submitting || undefined}
          >
            {submitting ? t("正在清除…") : t("删除数据")}
          </button>
        </div>
      </form>
    </div>
  );
}
