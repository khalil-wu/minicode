import { useEffect, useRef, useState } from "react";
import { Button } from "../components/Button";
import { BrandIcon } from "../components/BrandIcon";
import { ChevronLeft, LoaderCircle, Trash2 } from "../lib/icons";
import { desktop, isDesktop, type ChromiumBrowserFamily } from "../desktop/runtime";
import { useChromiumBrowserStatus } from "../hooks/useChromiumBrowserStatus";
import { BrowserExtensionPermissions } from "./BrowserExtensionPermissions";
import chromeIcon from "../assets/browser-icons/chrome.svg";
import edgeIcon from "../../../backend/plugins/bundled/browser/assets/microsoft-edge.svg";
import braveIcon from "../../../backend/plugins/bundled/browser/assets/brave.svg";
import operaIcon from "../../../backend/plugins/bundled/browser/assets/opera.svg";
import vivaldiIcon from "../../../backend/plugins/bundled/browser/assets/vivaldi.svg";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { pluginAssetResourceUrlWithToken } from "../protocol/api";
import { showConfirm } from "./DialogService";
import { pushToast } from "./ToastContainer";
import type { useComputerUseSettings } from "../hooks/useComputerUseSettings";
import type { ComputerUseApprovedApp, ComputerUsePluginControl } from "../protocol/computer-use-settings";
import { ComputerUseMessagesSettings } from "./ComputerUseMessagesSettings";
import "./ComputerUseSettings.css";

const normalizeComputerUseAppSlug = (value: string): string => {
  const slug = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug === "google-chrome" ? "chrome" : slug;
};

type SubViewTarget = null | ChromiumBrowserFamily | "messages";

const EXTERNAL_BROWSERS = [
  { slug: "chrome", name: "Google Chrome", icon: chromeIcon },
  { slug: "edge", name: "Microsoft Edge", icon: edgeIcon },
  { slug: "brave", name: "Brave Browser", icon: braveIcon },
  { slug: "opera", name: "Opera", icon: operaIcon },
  { slug: "vivaldi", name: "Vivaldi", icon: vivaldiIcon },
] as const;

// KHWn.YE in the desktop source shares one browser family between route and control.
// Codex 26.1218.102019 also routes /settings/computer-use/messages to the Messages
// settings subpage (settings.computerUse.messages.*).
const normalizeSubViewTarget = (value: string | null | undefined): SubViewTarget => {
  const raw = value?.trim().toLowerCase() ?? "";
  if (raw === "messages") return "messages";
  const family = raw.replace(/^browser\//, "");
  if (family === "google-chrome") return "chrome";
  return family && ["chrome", "edge", "brave", "opera", "vivaldi"].includes(family) ? family as SubViewTarget : null;
};

function BrowserExtensionIcon({ icon }: { icon: string }) {
  return <span className="settings-computer-use-app-icon settings-computer-use-browser-icon" aria-hidden="true">
    <img src={icon} alt="" />
    <svg width="50%" height="50%" viewBox="0 0 24 24" fill="none" style={{ position: "absolute", right: 0, bottom: 0 }}>
      <path d="M9 3H19C20.1046 3 21 3.89543 21 5V16C21 17.1046 20.1046 18 19 18H15V19C15 20.6569 13.6569 22 12 22C10.3431 22 9 20.6569 9 19V18H5C3.89543 18 3 17.1046 3 16V13H4C5.65685 13 7 11.6569 7 10C7 8.34315 5.65685 7 4 7H3V5C3 3.89543 3.89543 3 5 3H9Z" fill="white" stroke="#8E8E93" strokeWidth={2} strokeLinejoin="round" />
    </svg>
  </span>;
}

function BrowserExtensionPage({ family, browser, onBack }: {
  family: ChromiumBrowserFamily; browser: ReturnType<typeof useChromiumBrowserStatus>; onBack: () => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const metadata = EXTERNAL_BROWSERS.find(item => item.slug === family)!;
  const setup = browser.setup.find(item => item.browserFamily === family);
  const status = browser.statuses[family];
  const storeUrl = setup?.storeUrl ?? status?.installUrl ?? null;
  const alive = useRef(false);
  useEffect(() => {
    if (!browser.loading && !setup && !status?.installedExtensionId && !status?.detectionError) onBack();
  }, [browser.loading, setup, status, onBack]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const report = (action: Promise<void> | undefined, message: string) => {
    if (!action) { pushToast(message, "error"); return; }
    void action.catch(() => { if (alive.current) pushToast(message, "error"); });
  };
  return <div className="settings-computer-use" data-testid={`computer-use-subpage-${family}`}>
    <div className="settings-row">
      <Button size="sm" data-testid="computer-use-subpage-back" onClick={onBack}><ChevronLeft size={14} />{isEn ? "Back" : "返回"}</Button>
      <img src={metadata.icon} width={24} height={24} alt="" />
      <h3 className="settings-group-title" style={{ margin: 0 }}>{metadata.name}</h3>
      {!browser.loading && !status?.detectionError && <span role="status">{status?.installedExtensionId ? (isEn ? "Installed" : "已安装") : (isEn ? "Not installed" : "未安装")}</span>}
      <div style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
        {status?.detectionError && <Button size="sm" onClick={browser.retry}>{isEn ? "Retry" : "重试"}</Button>}
        <Button size="sm" disabled={!storeUrl} onClick={() => report(desktop()?.chromiumBrowser?.openUrl({ browserFamily: family, url: storeUrl! }), isEn ? "Unable to open browser extension page" : "无法打开浏览器扩展页面")}>{isEn ? "Reinstall extension" : "重新安装扩展"}</Button>
        <Button variant="danger" size="sm" disabled={browser.loading || !status?.installedExtensionId || !desktop()?.chromiumBrowser} onClick={() => report(desktop()?.chromiumBrowser?.openExtensionSettings({ browserFamily: family, extensionId: status!.installedExtensionId! }), isEn ? "Unable to open browser extension settings" : "无法打开浏览器扩展设置")}>{isEn ? "Remove extension" : "移除扩展"}</Button>
      </div>
    </div>
    {browser.loading && <p role="status">{isEn ? "Loading browser settings…" : "正在加载浏览器设置…"}</p>}
    {status?.detectionError && <p role="status">{status.detectionError === "permission-denied" && desktop()?.platformInfo?.platform === "darwin"
      ? (isEn ? `Allow this app to access ${metadata.name} in System Settings → Privacy & Security → Files & Folders, then retry` : `在系统设置 → 隐私与安全性 → 文件与文件夹中允许此应用访问 ${metadata.name}，然后重试`)
      : (isEn ? "Check this app’s permission to read browser data, then retry" : "检查此应用读取浏览器数据的权限，然后重试")}</p>}
    {browser.registryError && <p role="alert">{browser.registryError}</p>}
    {browser.localHost ? <BrowserExtensionPermissions />
      : <p role="status">{isEn ? "Browser Use permissions are unavailable for this remote host." : "此远程主机的 Browser Use 权限配置尚不可用。"}</p>}
  </div>;
}

export function ComputerUseSettings({
  model,
  active = true,
  deepLinkSubpath,
  onClearDeepLink,
}: {
  model: ReturnType<typeof useComputerUseSettings>;
  active?: boolean;
  deepLinkSubpath?: string | null;
  onClearDeepLink?: () => void;
}) {
  const { t, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const resolvedTheme = useAppStore(state => state.resolvedTheme);
  const [subView, setSubView] = useState<SubViewTarget>(() => normalizeSubViewTarget(deepLinkSubpath));
  const [moreBrowsersExpanded, setMoreBrowsersExpanded] = useState(false);
  const browser = useChromiumBrowserStatus(active && isDesktop());

  useEffect(() => {
    if (deepLinkSubpath) {
      setSubView(normalizeSubViewTarget(deepLinkSubpath));
    }
  }, [deepLinkSubpath]);

  const data = model.data;
  const busy = model.loading || model.removing !== null || model.pluginPending !== null;
  const closeSubView = () => {
    setSubView(null);
    onClearDeepLink?.();
  };

  if (!active) return null;
  if (subView === "messages") {
    return <ComputerUseMessagesSettings key={JSON.stringify(data?.owner)} owner={data?.owner} active={active} onBack={closeSubView} />;
  }
  if (subView) {
    return <BrowserExtensionPage key={`${browser.hostId}:${subView}`} family={subView} browser={browser} onBack={closeSubView} />;
  }

  const pluginIcon = (control: ComputerUsePluginControl) => {
    const workspaceRoot = data?.owner.workspace_root || undefined;
    if (resolvedTheme === "dark" && control.plugin_path && control.icon_variants.includes("logo-dark")) {
      return pluginAssetResourceUrlWithToken(control.plugin_path, "logo-dark", undefined, workspaceRoot);
    }
    return control.icon_url
      || (control.plugin_path && control.icon_variant
        ? pluginAssetResourceUrlWithToken(control.plugin_path, control.icon_variant, undefined, workspaceRoot)
        : undefined);
  };
  const remove = async (app: ComputerUseApprovedApp) => {
    const removeOriginal = model.removeWithResult;
    await showConfirm({
      title: t("要从始终允许的应用中移除“{displayName}”吗？", { displayName: app.display_name }),
      message: t("MiniCode 将在下次电脑操作会话中询问是否使用“{displayName}”。", { displayName: app.display_name }),
      confirmLabel: t("移除"), cancelLabel: t("取消"), danger: true,
      onConfirm: async () => {
        const result = await removeOriginal(app, { surfaceError: false });
        if (result.ok) {
          pushToast(t("已移除允许的应用"), "success");
          return;
        }
        if (result.retired) return;
        return result.error || t("无法移除允许的应用。");
      },
    });
  };

  const desktopPlatform = desktop()?.platformInfo?.platform;
  const supportsDesktopBrowserUse = isDesktop() && (!desktopPlatform || ["darwin", "win32", "linux"].includes(desktopPlatform));
  const primaryFamilies: ChromiumBrowserFamily[] = desktopPlatform === "win32" ? ["chrome", "edge"] : ["chrome"];
  const moreBrowsers = EXTERNAL_BROWSERS.filter(item => !primaryFamilies.includes(item.slug)
    && browser.installedBrowsers.includes(item.slug) && browser.setup.some(setup => setup.browserFamily === item.slug));
  const browserRow = (metadata: typeof EXTERNAL_BROWSERS[number]) => {
    const status = browser.statuses[metadata.slug];
    const setup = browser.setup.find(item => item.browserFamily === metadata.slug);
    const installUrl = setup?.storeUrl ?? status?.installUrl ?? null;
    const manage = status?.installedExtensionId != null || status?.detectionError != null;
    const statusLabel = browser.loading ? (isEn ? "Use the browser extension for additional control" : "使用浏览器扩展程序获得更多控制能力")
      : status?.detectionError ? (isEn ? "Unable to check browser extension" : "无法检查浏览器扩展程序")
      : status?.installedExtensionId ? (isEn ? "Browser extension installed" : "浏览器扩展程序已安装")
      : (isEn ? "Browser extension not installed" : "浏览器扩展程序未安装");
    // Codex 26.1218.51550: 401470.d297675e64.js XNz6.y + 509236.9d5822ab29.js EYq1.m.
    const description = !browser.loading && !status?.detectionError
      ? <span className="settings-computer-use-extension-status">
          <span className="settings-computer-use-extension-dot" data-installed={status?.installedExtensionId ? "true" : "false"} aria-hidden="true" />
          <span className="settings-computer-use-extension-label">{statusLabel}</span>
        </span>
      : statusLabel;
    return <div className="settings-row settings-computer-use-control" key={metadata.slug} data-app-id={metadata.slug}>
      <div className="settings-computer-use-app">
        <BrowserExtensionIcon icon={metadata.icon} />
        <div className="settings-row-copy">
          <div className="settings-row-title">{metadata.name}</div>
          <div className="settings-row-description">{description}</div>
        </div>
      </div>
      {!browser.loading && (manage || installUrl) && <button type="button" className="settings-action-button" data-testid={`computer-use-open-${metadata.slug}`}
        onClick={() => {
          if (manage) { setSubView(metadata.slug); return; }
          const action = desktop()?.chromiumBrowser?.openUrl({ browserFamily: metadata.slug, url: installUrl! });
          if (!action) { pushToast(isEn ? "Unable to open browser extension page" : "无法打开浏览器扩展页面", "error"); return; }
          void action.catch(() => pushToast(isEn ? "Unable to open browser extension page" : "无法打开浏览器扩展页面", "error"));
        }}>{manage ? t("管理") : t("安装")}</button>}
    </div>;
  };
  const errorText = !isEn && model.error === "The settings conversation or workspace has changed"
    ? "设置对应的对话或工作区已更改。" : model.error;
  if (!data) {
    return <p className="settings-note" role={errorText ? "alert" : "status"}>
      {errorText || (model.loading ? t("正在加载允许的应用…") : t("尚未连接"))}
    </p>;
  }

  const approvedApps = data.approved_apps;
  const hasMessagesControl = data.messages_available || data.controls.some(control =>
    String(control.id) === "messages"
    || String(control.plugin_id || "").split("@")[0] === "messages"
    || control.display_name?.toLowerCase() === "messages");

  return (
    <div className="settings-computer-use" data-testid="computer-use-desktop-default">
      {errorText && <p className="settings-note" role="alert">{errorText}</p>}
      {data.available && data.capabilities.persistent_approvals && approvedApps !== null && <section className="settings-group" aria-labelledby="computer-use-allowed-apps">
        <h3 className="settings-group-title" id="computer-use-allowed-apps">{t("始终允许的应用")}</h3>
        <div className="settings-card" aria-busy={busy}>
          {approvedApps.length === 0 ? (
            <div className="settings-row settings-computer-use-empty"><span className="settings-note">{t("暂无")}</span></div>
          ) : (
            approvedApps.map(app => {
              const appSlug = normalizeComputerUseAppSlug(app.app_id || app.display_name);
              const displaySlug = normalizeComputerUseAppSlug(app.display_name);
              return (
                <div className="settings-row" key={app.app_id} data-app-id={displaySlug || appSlug} data-settings-anchor={appSlug}>
                  <div className="settings-computer-use-app">
                    {app.icon_data_url
                      ? <img className="settings-computer-use-app-icon" alt="" draggable={false} src={app.icon_data_url} />
                      : <span className="settings-computer-use-app-icon settings-computer-use-app-initial" aria-hidden="true">{app.display_name.slice(0, 1).toUpperCase()}</span>}
                    <span className="settings-row-copy"><span className="settings-row-title">{app.display_name}</span><span className="settings-row-description">{t("MiniCode 可直接使用此应用，无需询问")}</span></span>
                  </div>
                  {data?.capabilities.revoke_app_approval && (
                    <button type="button" className="settings-action-button settings-computer-use-remove" data-danger="true"
                      aria-label={t("移除 {displayName}", { displayName: app.display_name })} disabled={busy} onClick={() => void remove(app)}>
                      <span><Trash2 size={16} /></span>
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>}
      <section className="settings-group" aria-labelledby="computer-use-control">
        <h3 className="settings-group-title" id="computer-use-control">{t("控制")}</h3>
        <div className="settings-card" aria-busy={busy}>
          {supportsDesktopBrowserUse && <>
          {EXTERNAL_BROWSERS.filter(item => primaryFamilies.includes(item.slug)).map(browserRow)}
          {moreBrowsers.length > 0 && <button
            type="button"
            className="settings-row settings-computer-use-control settings-computer-use-disclosure"
            aria-expanded={moreBrowsersExpanded}
            aria-label={isEn ? "More browsers" : "更多浏览器"}
            onClick={() => setMoreBrowsersExpanded(v => !v)}
          >
            <span className="settings-computer-use-app">
              <span className="settings-computer-use-app-icon settings-computer-use-browser-icon" aria-hidden="true">
                {moreBrowsers.slice(0, 3).map(item => <img key={item.slug} src={item.icon} alt="" />)}
              </span>
              <span className="settings-row-copy">
                <span className="settings-row-title">{isEn ? "More browsers" : "更多浏览器"}</span>
                <span className="settings-row-description">{isEn ? "Set up extensions for more browsers" : "为更多浏览器设置扩展程序"}</span>
              </span>
            </span>
            {/* WFz9 disclosure, chevron-down-md-light-24. See NOTICE.source-computer-use-browser-icon. */}
            <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none">
              <path d="M17.475 9.46875c0.28125-0.3 0.76875-0.3 1.05 0 0.3 0.3 0.3 0.76875 0 1.06875l-5.64375 5.64375c-0.4875 0.4875-1.275 0.4875-1.7625 0l-5.64375-5.64375c-0.3-0.3-0.3-0.76875 0-1.06875 0.28125-0.3 0.76875-0.3 1.05 0l5.475 5.475 5.475-5.475z" fill="currentColor" />
            </svg>
          </button>}
          {moreBrowsersExpanded && moreBrowsers.map(browserRow)}
          </>}
          {data.controls.length === 0 && !supportsDesktopBrowserUse ? <div className="settings-row settings-computer-use-empty"><span className="settings-note">{t("电脑操控插件不可用")}</span></div>
            : data.controls.map(control => {
              const iconUrl = pluginIcon(control);
              const controlAppSlug = normalizeComputerUseAppSlug(control.id || control.display_name);
              return (
                <div className="settings-row settings-computer-use-control settings-computer-use-plugin-row" key={control.id} data-app-id={controlAppSlug} data-settings-anchor={controlAppSlug}>
                  <button type="button" className="settings-computer-use-plugin-details" data-plugin-id={control.plugin_id} disabled={busy}
                    aria-label={t("查看插件详情 {pluginName}", { pluginName: control.display_name })} onClick={() => model.openPluginDetails(control)}>
                    <BrandIcon className="settings-computer-use-plugin-icon" value={control.display_name} inferBrand={false} fallback="plugin" size={36} iconUrl={iconUrl} />
                    <span className="settings-row-copy"><span className="settings-row-title">{control.id === "any-app" ? t("任意应用") : control.display_name}</span>
                      <span className="settings-row-description">{t("让 MiniCode 控制电脑上的应用。")}</span>
                      {control.load_errors.length > 0 && <span className="settings-note" role="alert">{control.load_errors.join("；")}</span>}
                    </span>
                  </button>
                  <div className="settings-computer-use-plugin-action">
                    {/* Codex 26.1218.51550: 401470.d297675e64.js wcWY/WFz9.W uses settings.computerUse.install.button ("Enable")
                        and settings.pluginControls.installTooltip ("Enable {pluginName}") for installPlugin (installs & enables). */}
                    {control.installed ? <button type="button" className="settings-toggle" role="switch" aria-checked={control.enabled}
                      aria-label={t("切换 {pluginName}", { pluginName: control.display_name })} data-active={control.enabled}
                      title={t(control.enabled ? "停用 {pluginName}" : "启用 {pluginName}", { pluginName: control.display_name })}
                      disabled={busy || !control.can_toggle} onClick={() => void model.updatePlugin(control, { action: "set_enabled", enabled: !control.enabled })}><span /></button>
                    : <button type="button" className="settings-action-button" disabled={busy || !control.can_install}
                      aria-busy={model.pluginPending === control.id || undefined}
                      aria-label={t("启用 {pluginName}", { pluginName: control.display_name })}
                      title={t("启用 {pluginName}", { pluginName: control.display_name })}
                      onClick={() => void model.updatePlugin(control, { action: "install" })}>
                        {model.pluginPending === control.id && <LoaderCircle size={14} className="animate-spin shrink-0" aria-hidden="true" />}
                        {t("启用")}
                      </button>}
                  </div>
                </div>
              );
            })}
        </div>
      </section>
      {hasMessagesControl && <section className="settings-group" aria-labelledby="computer-use-messages">
        <h3 className="settings-group-title" id="computer-use-messages">{formatMessage({ id: "settings.computerUse.messages.pluginTitle", defaultMessage: "Messages" })}</h3>
        <div className="settings-card">
          <div className="settings-row settings-computer-use-control">
            <div className="settings-row-copy">
              <div className="settings-row-title">{formatMessage({ id: "settings.computerUse.messages.pluginTitle", defaultMessage: "Messages" }).replaceAll("ChatGPT", "MiniCode")}</div>
              <div className="settings-row-description">
                {formatMessage({ id: "settings.computerUse.messages.description", defaultMessage: "Let ChatGPT read and send messages" }).replaceAll("ChatGPT", "MiniCode")}
              </div>
            </div>
            <div className="settings-row-control">
              <button type="button" className="settings-action-button" data-testid="computer-use-messages-manage" onClick={() => setSubView("messages")}>
                {t("管理")}
              </button>
            </div>
          </div>
        </div>
      </section>}
    </div>
  );
}
