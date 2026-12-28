import { useCallback, useEffect, useState } from "react";
import { ArrowLeft } from "../lib/icons";
import { desktop, type OpenSourceLicensesPage } from "../desktop/runtime";
import { useI18n } from "../i18n";
import "./GeneralTab.css";

const LICENSE_PAGE_BYTES = 64 * 1024;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function normalizeLicensePage(
  value: string | OpenSourceLicensesPage | null | undefined,
  requestedOffset: number,
): OpenSourceLicensesPage {
  if (typeof value === "string") {
    return {
      text: value,
      offset: 0,
      limit: value.length,
      bytesRead: value.length,
      totalBytes: value.length,
      hasMore: false,
      nextOffset: value.length,
    };
  }
  if (!value || typeof value !== "object") {
    return {
      text: null,
      offset: requestedOffset,
      limit: LICENSE_PAGE_BYTES,
      bytesRead: 0,
      totalBytes: 0,
      hasMore: false,
      nextOffset: requestedOffset,
      missing: true,
    };
  }
  return value;
}

export const OpenSourceLicenses = ({ onBack }: { onBack: () => void }) => {
  const { t, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const [chunks, setChunks] = useState<string[] | null>(null);
  const [missing, setMissing] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [nextOffset, setNextOffset] = useState(0);
  const [totalBytes, setTotalBytes] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    const api = desktop()?.preferences;
    if (!api?.getOpenSourceLicenses) {
      setError(isEn ? "Open-source notices are unavailable." : "当前环境无法读取开源许可证。");
      return () => { active = false; };
    }
    void api.getOpenSourceLicenses({ offset: 0, limit: LICENSE_PAGE_BYTES }).then((raw) => {
      if (!active) return;
      const page = normalizeLicensePage(raw, 0);
      if (page.text === null || page.missing) {
        setMissing(true);
        setChunks([]);
        setHasMore(false);
        setNextOffset(0);
        setTotalBytes(0);
        return;
      }
      setMissing(false);
      setChunks([page.text]);
      setHasMore(Boolean(page.hasMore));
      setNextOffset(page.nextOffset);
      setTotalBytes(page.totalBytes);
    }).catch((reason) => {
      if (active) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => { active = false; };
  }, [isEn]);

  const loadMore = useCallback(async () => {
    const api = desktop()?.preferences;
    if (!api?.getOpenSourceLicenses || loadingMore || !hasMore) return;
    setLoadingMore(true);
    setError("");
    try {
      const raw = await api.getOpenSourceLicenses({ offset: nextOffset, limit: LICENSE_PAGE_BYTES });
      const page = normalizeLicensePage(raw, nextOffset);
      if (page.text) {
        setChunks((current) => [...(current ?? []), page.text!]);
      }
      setHasMore(Boolean(page.hasMore));
      setNextOffset(page.nextOffset);
      if (page.totalBytes > 0) setTotalBytes(page.totalBytes);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setLoadingMore(false);
    }
  }, [hasMore, loadingMore, nextOffset]);

  const fullText = chunks ? chunks.join("") : null;

  return <section className="settings-open-source-licenses">
    <button type="button" className="settings-open-source-back" onClick={onBack}><ArrowLeft size={15} aria-hidden="true" />{t("返回")}</button>
    <header className="settings-page-heading">
      <h2 id="settings-page-title">{formatMessage({ id: "settings.openSourceLicenses.title" })}</h2>
      <p>{formatMessage({ id: "settings.openSourceLicenses.subtitle" })}</p>
    </header>
    {error && <p role="alert">{error}</p>}
    {fullText === null && !error ? (
      <p role="status">{t("正在读取许可证…")}</p>
    ) : missing ? (
      <div className="settings-card" data-licenses-missing="true">
        <p role="status">{isEn ? "Third-party license notices file is not bundled in this build." : "当前构建未包含第三方开源许可证声明文件。"}</p>
      </div>
    ) : fullText !== null ? (
      <div className="settings-card">
        {totalBytes > 0 && (hasMore || nextOffset > 0) && (
          <div className="settings-row settings-row-compact" data-licenses-pagination="true">
            <span className="settings-row-description">
              {isEn
                ? `Loaded ${formatBytes(Math.min(nextOffset, totalBytes))} / ${formatBytes(totalBytes)}`
                : `已加载 ${formatBytes(Math.min(nextOffset, totalBytes))} / ${formatBytes(totalBytes)}`}
            </span>
            {hasMore && (
              <button
                type="button"
                className="settings-action-button"
                disabled={loadingMore}
                aria-busy={loadingMore}
                onClick={() => void loadMore()}
              >
                {loadingMore ? (isEn ? "Loading…" : "正在加载…") : (isEn ? "Load more" : "加载更多")}
              </button>
            )}
          </div>
        )}
        <pre className="settings-open-source-notices">{fullText}</pre>
        {hasMore && (
          <div style={{ display: "flex", justifyContent: "center", padding: "12px" }}>
            <button
              type="button"
              className="settings-action-button"
              disabled={loadingMore}
              aria-busy={loadingMore}
              onClick={() => void loadMore()}
            >
              {loadingMore ? (isEn ? "Loading…" : "正在加载…") : (isEn ? "Load more notices" : "加载更多许可证")}
            </button>
          </div>
        )}
      </div>
    ) : null}
  </section>;
};
