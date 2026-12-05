import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Globe, LockKeyhole, RefreshCw } from "../lib/icons";
import { useI18n } from "../i18n";
import {
  embeddedBrowserGetSettings,
  embeddedBrowserSetSettings,
  isDesktop,
  onEmbeddedBrowserSettingsChanged,
  type EmbeddedBrowserSettings,
} from "../desktop/runtime";
import { useSettingsHost } from "../hooks/useSettingsHost";
import { currentSettingsHost } from "../protocol/settings-host";
import {
  defaultBrowserExtensionPermissions,
  type BrowserExtensionPermissionPreferences,
  type BrowserExtensionTriState,
} from "../lib/workbench-preferences";
import { useAppStore } from "../stores";
import { RemoteHostMismatchCard } from "./settingsShared";
import { pushToast } from "./ToastContainer";

function mapBrowserUseToExtensionPermissions(
  settings: EmbeddedBrowserSettings,
  current: BrowserExtensionPermissionPreferences,
): BrowserExtensionPermissionPreferences {
  const browserUse = settings.browserUse;
  const history = (browserUse.chromeHistoryApprovalMode ?? "alwaysAsk") as BrowserExtensionTriState;
  const siteTools: BrowserExtensionTriState = !browserUse.webMcpEnabled
    ? "disabled"
    : browserUse.defaults.origin === "allow"
      ? "neverAsk"
      : "alwaysAsk";
  const fullCdp: BrowserExtensionTriState = browserUse.fullCdpBlockedByPolicy || !browserUse.fullCdpAccessEnabled
    ? "disabled"
    : browserUse.fullCdpApprovalMode === "neverAsk" || browserUse.defaults.fullCdp === "allow"
      ? "neverAsk"
      : "alwaysAsk";
  return {
    ...current,
    history,
    siteTools,
    fullCdp,
  };
}

export function BrowserExtensionSettingsTab({ active = true }: { active?: boolean }) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const { hostId, selectedHost, selectHost } = useSettingsHost(active);
  const windowHost = currentSettingsHost();
  const hostMismatch = hostId !== windowHost.id;

  const permissions = useAppStore(
    (s) => s.workbenchPreferences.browserExtensionPermissions ?? defaultBrowserExtensionPermissions,
  );
  const setWorkbenchPreferences = useAppStore((s) => s.setWorkbenchPreferences);
  const [browserSettings, setBrowserSettings] = useState<EmbeddedBrowserSettings | null>(null);
  const [conflictDetected, setConflictDetected] = useState(false);
  const [externalSnapshot, setExternalSnapshot] = useState<EmbeddedBrowserSettings | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const localWriteRef = useRef(0);

  const syncFromDesktop = useCallback(async (showToast = false) => {
    if (!isDesktop()) {
      setConflictDetected(false);
      setExternalSnapshot(null);
      return;
    }
    setRefreshing(true);
    try {
      const nextSettings = await embeddedBrowserGetSettings("https://example.com");
      if (nextSettings) {
        setBrowserSettings(nextSettings);
        const mapped = mapBrowserUseToExtensionPermissions(nextSettings, useAppStore.getState().workbenchPreferences.browserExtensionPermissions ?? defaultBrowserExtensionPermissions);
        setWorkbenchPreferences({ browserExtensionPermissions: { ...mapped, updatedAt: Date.now() } });
      }
      setConflictDetected(false);
      setExternalSnapshot(null);
      if (showToast) {
        pushToast(isEn ? "Synced latest extension permissions." : "已同步最新浏览器扩展权限。", "success", 2000);
      }
    } catch (reason) {
      if (showToast) {
        pushToast(reason instanceof Error ? reason.message : String(reason), "error");
      }
    } finally {
      setRefreshing(false);
    }
  }, [isEn, setWorkbenchPreferences]);

  useEffect(() => {
    if (!active || hostMismatch) return;
    void syncFromDesktop(false);
    if (!isDesktop()) return;
    const unsubscribe = onEmbeddedBrowserSettingsChanged?.((snapshot) => {
      // Ignore our own immediate echo write
      if (Date.now() - localWriteRef.current < 800) return;
      setExternalSnapshot(snapshot as unknown as EmbeddedBrowserSettings);
      setConflictDetected(true);
    });
    const onFocus = () => {
      if (!isDesktop()) return;
      void embeddedBrowserGetSettings("https://example.com")?.then((latest) => {
        if (!latest || !browserSettings) return;
        const curMapped = mapBrowserUseToExtensionPermissions(browserSettings, permissions);
        const nextMapped = mapBrowserUseToExtensionPermissions(latest, permissions);
        if (
          curMapped.history !== nextMapped.history
          || curMapped.siteTools !== nextMapped.siteTools
          || curMapped.fullCdp !== nextMapped.fullCdp
        ) {
          setExternalSnapshot(latest);
          setConflictDetected(true);
        }
      }).catch(() => {});
    };
    window.addEventListener("focus", onFocus);
    return () => {
      unsubscribe?.();
      window.removeEventListener("focus", onFocus);
    };
  }, [active, hostMismatch, syncFromDesktop, browserSettings, permissions]);

  const applyPermissionPatch = async (patch: Partial<BrowserExtensionPermissionPreferences>) => {
    const next: BrowserExtensionPermissionPreferences = {
      ...permissions,
      ...patch,
      updatedAt: Date.now(),
    };
    setWorkbenchPreferences({ browserExtensionPermissions: next });
    if (isDesktop()) {
      localWriteRef.current = Date.now();
      try {
        if ("history" in patch) {
          const updated = await embeddedBrowserSetSettings({
            browserUse: { operation: "preferences", chromeHistoryApprovalMode: next.history },
          });
          if (updated) setBrowserSettings(updated);
        }
        if ("siteTools" in patch) {
          if (next.siteTools === "disabled") {
            const updated = await embeddedBrowserSetSettings({
              browserUse: { operation: "preferences", webMcpEnabled: false },
            });
            if (updated) setBrowserSettings(updated);
          } else {
            await embeddedBrowserSetSettings({
              browserUse: { operation: "preferences", webMcpEnabled: true },
            });
            const updated = await embeddedBrowserSetSettings({
              browserUse: { operation: "default", resource: "origin", value: next.siteTools === "neverAsk" ? "allow" : "ask" },
            });
            if (updated) setBrowserSettings(updated);
          }
        }
        if ("fullCdp" in patch) {
          if (next.fullCdp === "disabled") {
            const updated = await embeddedBrowserSetSettings({
              browserUse: { operation: "preferences", fullCdpAccessEnabled: false },
            });
            if (updated) setBrowserSettings(updated);
          } else {
            await embeddedBrowserSetSettings({
              browserUse: { operation: "preferences", fullCdpAccessEnabled: true },
            });
            const updated = await embeddedBrowserSetSettings({
              browserUse: { operation: "default", resource: "fullCdp", value: next.fullCdp === "neverAsk" ? "allow" : "ask" },
            });
            if (updated) setBrowserSettings(updated);
          }
        }
      } catch (reason) {
        pushToast(reason instanceof Error ? reason.message : String(reason), "error");
        void syncFromDesktop(false);
        return;
      }
    }
    setConflictDetected(false);
    setExternalSnapshot(null);
  };

  const handleRefreshFromExternal = () => {
    if (externalSnapshot && isDesktop()) {
      setBrowserSettings(externalSnapshot);
      const mapped = mapBrowserUseToExtensionPermissions(externalSnapshot, permissions);
      setWorkbenchPreferences({ browserExtensionPermissions: { ...mapped, updatedAt: Date.now() } });
      setConflictDetected(false);
      setExternalSnapshot(null);
      pushToast(isEn ? "Synced latest extension permissions." : "已同步最新浏览器扩展权限。", "success", 2000);
      return;
    }
    void syncFromDesktop(true);
  };

  if (hostMismatch && selectedHost) {
    return (
      <RemoteHostMismatchCard
        selectedHost={selectedHost}
        windowHost={windowHost}
        locale={locale}
        sectionLabel={isEn ? "browser extension settings" : "浏览器扩展设置"}
        onSelectHost={selectHost}
      />
    );
  }

  const fullCdpBlockedByPolicy = Boolean(browserSettings?.browserUse?.fullCdpBlockedByPolicy);
  const fullCdpBlockedReason = browserSettings?.browserUse?.fullCdpBlockedReason;
  const managedByPolicy = Boolean(browserSettings?.browserUse?.managedByPolicy);

  const triStateOptions: Array<{ value: BrowserExtensionTriState; en: string; zh: string }> = [
    { value: "alwaysAsk", en: "Always ask", zh: "始终询问" },
    { value: "neverAsk", en: "Always allow", zh: "始终允许" },
    { value: "disabled", en: "Disable", zh: "禁用" },
  ];

  return (
    <div data-testid="browser-extension-settings-tab">
      {conflictDetected && (
        <div
          role="alert"
          data-testid="browser-extension-conflict-banner"
          className="settings-card"
          style={{
            padding: 14,
            marginBottom: 14,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}>
            <AlertTriangle size={16} />
            <span>
              {isEn
                ? "Extension permissions were modified in another process. Refresh to load the latest policy."
                : "检测到外部浏览器扩展或另一窗口已修改权限配置，请刷新以加载最新策略。"}
            </span>
          </div>
          <button
            type="button"
            className="settings-action-button"
            data-testid="browser-extension-refresh"
            disabled={refreshing}
            onClick={handleRefreshFromExternal}
          >
            <RefreshCw size={13} /> {isEn ? "Refresh" : "刷新"}
          </button>
        </div>
      )}

      <section className="settings-group">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 8 }}>
          <h3 className="settings-group-title" style={{ margin: 0, display: "inline-flex", alignItems: "center", gap: 6 }}>
            <Globe size={15} /> {isEn ? "External Browser Extension Permissions" : "外部浏览器扩展权限"}
          </h3>
          <button
            type="button"
            className="settings-action-button"
            disabled={refreshing}
            onClick={handleRefreshFromExternal}
          >
            <RefreshCw size={13} /> {isEn ? "Sync status" : "同步状态"}
          </button>
        </div>

        <div className="settings-card">
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">{isEn ? "Connected browser profile" : "关联外部浏览器"}</div>
              <div className="settings-row-description">
                {isEn
                  ? "Select which browser extension bridge receives these permission defaults."
                  : "选择此权限策略作用的外部浏览器扩展桥接目标。"}
              </div>
            </div>
            <div className="settings-row-control">
              <select
                aria-label={isEn ? "Connected browser profile" : "关联外部浏览器"}
                className="settings-select"
                value={permissions.browserName}
                onChange={(event) => void applyPermissionPatch({ browserName: event.target.value })}
              >
                <option value="Google Chrome">Google Chrome</option>
                <option value="Microsoft Edge">Microsoft Edge</option>
                <option value="Safari">Safari</option>
              </select>
            </div>
          </div>

          <div className="settings-row" data-extension-perm="history">
            <div className="settings-row-copy">
              <div className="settings-row-title">{isEn ? "History access" : "历史记录访问"}</div>
              <div className="settings-row-description">
                {isEn
                  ? "Control whether MiniCode can query browsing history via the browser extension."
                  : "控制 MiniCode 是否可通过浏览器扩展读取外部浏览器历史记录。"}
              </div>
            </div>
            <div className="settings-row-control">
              <select
                aria-label={isEn ? "History access" : "历史记录访问"}
                data-testid="extension-perm-history"
                className="settings-select"
                disabled={managedByPolicy}
                value={permissions.history}
                onChange={(event) => void applyPermissionPatch({ history: event.target.value as BrowserExtensionTriState })}
              >
                {triStateOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>{isEn ? opt.en : opt.zh}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="settings-row" data-extension-perm="siteTools">
            <div className="settings-row-copy">
              <div className="settings-row-title">{isEn ? "Site tools (WebMCP)" : "站点工具（WebMCP）"}</div>
              <div className="settings-row-description">
                {isEn
                  ? "Allow websites exposing WebMCP tools to be invoked through the extension."
                  : "控制是否允许通过扩展调用网站暴露的 WebMCP 站点工具。"}
              </div>
            </div>
            <div className="settings-row-control">
              <select
                aria-label={isEn ? "Site tools (WebMCP)" : "站点工具（WebMCP）"}
                data-testid="extension-perm-site-tools"
                className="settings-select"
                disabled={managedByPolicy}
                value={permissions.siteTools}
                onChange={(event) => void applyPermissionPatch({ siteTools: event.target.value as BrowserExtensionTriState })}
              >
                {triStateOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>{isEn ? opt.en : opt.zh}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="settings-row" data-extension-perm="fullCdp">
            <div className="settings-row-copy">
              <div className="settings-row-title">
                {isEn ? "Full browser control (CDP · Elevated risk)" : "完整浏览器操控（CDP · 高风险）"}
              </div>
              <div className="settings-row-description">
                {isEn
                  ? "Grants Chrome DevTools Protocol attachment for DOM automation, clicks, and network inspection."
                  : "授予 Chrome DevTools Protocol 附加权限，可执行页面点击、DOM 操作与网络调试。"}
              </div>
              {fullCdpBlockedByPolicy && (
                <div className="settings-row-description" role="status" data-testid="extension-perm-cdp-policy-blocked">
                  <LockKeyhole size={12} aria-hidden="true" style={{ verticalAlign: "-2px", marginRight: 4 }} />
                  {fullCdpBlockedReason || (isEn ? "Full CDP access is blocked by administrator policy." : "完整 CDP 访问权限已被管理员策略禁用。")}
                </div>
              )}
            </div>
            <div className="settings-row-control">
              <select
                aria-label={isEn ? "Full browser control (CDP)" : "完整浏览器操控（CDP）"}
                data-testid="extension-perm-full-cdp"
                className="settings-select"
                disabled={managedByPolicy || fullCdpBlockedByPolicy}
                value={permissions.fullCdp}
                onChange={(event) => void applyPermissionPatch({ fullCdp: event.target.value as BrowserExtensionTriState })}
              >
                {triStateOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>{isEn ? opt.en : opt.zh}</option>
                ))}
              </select>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
