import { useState } from "react";
import { AlertTriangle, ExternalLink, RefreshCw, ShieldAlert, WifiOff, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { desktop, openExternal, type BrowserCrashInfo, type BrowserLoadError } from "../desktop/runtime";

export interface BrowserErrorSurfaceProps {
  conversationId: string;
  tabId: string;
  url: string;
  fallbackError?: string;
  loadError?: BrowserLoadError | null;
  unresponsive?: boolean;
  crashed?: BrowserCrashInfo | null;
  onRetryFallback: () => void;
  onDismiss?: () => void;
}

const CATEGORY_META: Record<string, { zhLabel: string; enLabel: string }> = {
  dns: { zhLabel: "DNS 解析失败", enLabel: "DNS resolution failed" },
  offline: { zhLabel: "离线状态", enLabel: "Offline" },
  refused: { zhLabel: "连接被拒绝", enLabel: "Connection refused" },
  timeout: { zhLabel: "连接超时", enLabel: "Connection timed out" },
  certificate: { zhLabel: "TLS 证书错误", enLabel: "Certificate error" },
  ssl: { zhLabel: "安全连接失败", enLabel: "Secure connection failed" },
  blocked: { zhLabel: "页面访问被拦截", enLabel: "Navigation blocked" },
  generic: { zhLabel: "页面加载失败", enLabel: "Page failed to load" },
};

export function BrowserErrorSurface({
  conversationId,
  tabId,
  url,
  fallbackError,
  loadError,
  unresponsive,
  crashed,
  onRetryFallback,
  onDismiss,
}: BrowserErrorSurfaceProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const [recovering, setRecovering] = useState(false);

  const handleRecover = async (targetUrl?: string) => {
    const recoverFn = desktop()?.embeddedBrowser?.recover;
    if (!recoverFn) {
      onRetryFallback();
      return;
    }
    setRecovering(true);
    try {
      const res = await recoverFn({
        id: tabId,
        conversationId,
        ...(targetUrl ? { url: targetUrl } : {}),
        ...(loadError?.navigationGeneration !== undefined ? { navigationGeneration: loadError.navigationGeneration } : {}),
      });
      if (!res?.ok) {
        onRetryFallback();
      }
    } catch {
      onRetryFallback();
    } finally {
      setRecovering(false);
    }
  };

  if (unresponsive && !crashed && !loadError) {
    return (
      <div className="mc-browser-unresponsive-banner" role="alert" data-browser-unresponsive="true">
        <AlertTriangle size={15} aria-hidden="true" />
        <span>{isEn ? "This page is unresponsive. You can wait or reload to recover." : "当前页面暂时无响应，你可以继续等待或重新加载恢复。"}</span>
        <button type="button" disabled={recovering} onClick={() => void handleRecover(url)}>
          <RefreshCw size={13} className={recovering ? "mc-browser-spin" : undefined} />
          <span>{isEn ? "Reload page" : "重新加载"}</span>
        </button>
      </div>
    );
  }

  if (crashed) {
    const crashedUrl = crashed.url || url;
    return (
      <section className="mc-browser-diagnostic-page" role="alert" data-browser-error-category="crashed">
        <div className="mc-browser-diagnostic-card">
          <div className="mc-browser-diagnostic-icon"><ShieldAlert size={24} aria-hidden="true" /></div>
          <h3>{isEn ? "Page crashed" : "页面渲染进程已崩溃"}</h3>
          <p>{isEn ? `Renderer process exited (${crashed.reason}${crashed.exitCode !== undefined ? `, code ${crashed.exitCode}` : ""}).` : `页面进程意外终止（原因：${crashed.reason}${crashed.exitCode !== undefined ? `，退出码 ${crashed.exitCode}` : ""}）。`}</p>
          {crashedUrl && <code className="mc-browser-diagnostic-url">{crashedUrl}</code>}
          <div className="mc-browser-diagnostic-actions">
            <button type="button" className="mc-browser-diagnostic-primary" disabled={recovering} onClick={() => void handleRecover(crashedUrl)}>
              <RefreshCw size={14} className={recovering ? "mc-browser-spin" : undefined} />
              <span>{isEn ? "Recover tab" : "一键恢复标签页"}</span>
            </button>
            {crashedUrl && /^https?:\/\//i.test(crashedUrl) && (
              <button type="button" onClick={() => void openExternal(crashedUrl)}>
                <ExternalLink size={14} />
                <span>{isEn ? "Open in external browser" : "在外部浏览器打开"}</span>
              </button>
            )}
          </div>
        </div>
      </section>
    );
  }

  if (loadError) {
    const category = loadError.category || "generic";
    const meta = CATEGORY_META[category] ?? CATEGORY_META.generic;
    const failedUrl = loadError.validatedURL || url;
    const Icon = category === "offline" || category === "dns" ? WifiOff : category === "certificate" || category === "ssl" || category === "blocked" ? ShieldAlert : AlertTriangle;

    return (
      <section className="mc-browser-diagnostic-page" role="alert" data-browser-error-category={category}>
        <div className="mc-browser-diagnostic-card">
          <div className="mc-browser-diagnostic-icon"><Icon size={24} aria-hidden="true" /></div>
          <span className="mc-browser-diagnostic-badge">{isEn ? meta.enLabel : meta.zhLabel}</span>
          <h3>{loadError.title || (isEn ? meta.enLabel : meta.zhLabel)}</h3>
          <p>{loadError.message || loadError.errorDescription}</p>
          {failedUrl && <code className="mc-browser-diagnostic-url">{failedUrl}</code>}
          {Array.isArray(loadError.suggestions) && loadError.suggestions.length > 0 && (
            <ul className="mc-browser-diagnostic-suggestions">
              {loadError.suggestions.map((suggestion, index) => <li key={index}>{suggestion}</li>)}
            </ul>
          )}
          <div className="mc-browser-diagnostic-code">
            {loadError.errorDescription || `ERR_${loadError.errorCode}`}
            {Number.isFinite(loadError.errorCode) ? ` (${loadError.errorCode})` : ""}
          </div>
          <div className="mc-browser-diagnostic-actions">
            <button type="button" className="mc-browser-diagnostic-primary" disabled={recovering} onClick={() => void handleRecover(failedUrl)}>
              <RefreshCw size={14} className={recovering ? "mc-browser-spin" : undefined} />
              <span>{isEn ? "Retry" : "重试恢复"}</span>
            </button>
            {failedUrl && /^https?:\/\//i.test(failedUrl) && (
              <button type="button" onClick={() => void openExternal(failedUrl)}>
                <ExternalLink size={14} />
                <span>{isEn ? "Open externally" : "外部浏览器打开"}</span>
              </button>
            )}
            {onDismiss && (
              <button type="button" aria-label={isEn ? "Dismiss error" : "关闭错误提示"} onClick={onDismiss}>
                <X size={14} />
              </button>
            )}
          </div>
        </div>
      </section>
    );
  }

  if (!fallbackError) return null;

  return (
    <div className="mc-browser-error" role="alert" data-browser-error-category="generic">
      <span>{fallbackError}</span>
      <button type="button" disabled={recovering} onClick={() => void handleRecover(url)}>
        {isEn ? "Retry" : "重试"}
      </button>
    </div>
  );
}
