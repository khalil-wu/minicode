import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { SourceNavigationAddProject as ZoomInIcon } from "../components/SourceNavigationButton";
import { Tip } from "../components/Tooltip";
import {
  desktop, embeddedBrowserGetSettings, embeddedBrowserSetSettings, onEmbeddedBrowserSettingsChanged,
  type BrowserDataType, type EmbeddedBrowserSettingsSnapshot,
} from "../desktop/runtime";
import { useI18n } from "../i18n";
import { AppearanceDisclosureRight } from "../lib/appearance-disclosure-source-icons";
import { clearBrowserData, useBrowserDataClearing } from "../lib/browser-data";
import { isBrowserProfileImportAllowed } from "../lib/browser-profile-import";
import { RefreshCw } from "../lib/codex-source-icons";
import { allowDebugMenu } from "../lib/desktop-debug";
import { createSourceIconFactory } from "../lib/source-icon";
import { mountDialog } from "../overlays/DialogService";
import { pushToast } from "../overlays/ToastContainer";
import type { FloatingComposerControl } from "../shell/floating-composer";
import { useAppStore } from "../stores";
import type { BrowserPageZoom } from "./browser-zoom";
import {
  subscribeBookmarksBarVisibility,
  loadBookmarksBarVisibility,
  saveBookmarksBarVisibility,
  type BookmarksBarVisibility,
} from "./browser-bookmarks";
import { browserSettings } from "./browser-settings-navigation";
import { browserBookmarksMenu, type BrowserBookmarkMenuActions } from "./BrowserBookmarkMenu";
import "./BrowserOptionsMenu.css";

// Codex Desktop 49173 G6yb → zeOu.I.Hq → uFmQ is the registered disclosure path.
export function BrowserSubmenuIcon() {
  return <AppearanceDisclosureRight aria-hidden="true" data-source-icon="chevron-right-md-light-16"
    data-rtl-flip="" color="var(--codex-text-foreground-tertiary)" />;
}

// Codex Desktop 49173 webview.asar, 182679.3d3ec8027c.js Pqll → lwCJ.y (menu variant).
const ZoomOutIcon = createSourceIconFactory({
  "minus-sm-light-16": {
    viewBox: "0 0 16 16",
    body: '<path d="M11.6625 8.525h-7.325c-0.3 0-0.525-0.2375-0.525-0.525 0-0.2875 0.225-0.525 0.525-0.525h7.325c0.3 0 0.525 0.2375 0.525 0.525 0 0.2875-0.225 0.525-0.525 0.525z" fill="currentColor"/>',
  },
})(["minus-sm-light-16"]);

// 49173 webview 853387.ey → 182679.lwCJ.y, browser variant. The
// percentage stays fixed while the two adjacent step icons animate.
export function BrowserZoomBanner({ zoom }: { zoom: BrowserPageZoom }) {
  const { formatMessage } = useI18n();
  const reducedMotion = useAppStore(state => state.reducedMotion);
  const percent = zoom.banner;
  // 853387.eT compares the first step after dismissal with the current
  // rendered zoom. While visible, a rapid second step uses the last banner.
  const previous = useRef(zoom.zoomPercent);
  const [press, setPress] = useState({ in: 0, out: 0 });
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = percent ?? zoom.zoomPercent;
    if (percent === null || reducedMotion) {
      // A preference change can cancel CSS animation without animationend.
      setPress(state => state.in || state.out ? { in: 0, out: 0 } : state);
      return;
    }
    if (before === percent) return;
    const direction = percent > before ? "in" : "out";
    setPress(state => ({ ...state, [direction]: state[direction] + 1 }));
  }, [percent, zoom.zoomPercent, reducedMotion]);
  if (percent === null) return null;
  const step = (direction: "in" | "out") => {
    const increase = direction === "in";
    const Icon = increase ? ZoomInIcon : ZoomOutIcon;
    return <button type="button" onClick={() => zoom.stepZoom(increase ? 1 : -1)}
      aria-label={formatMessage({ id: increase ? "browserSidebar.zoomBanner.zoomIn" : "browserSidebar.zoomBanner.zoomOut" })}>
      <span key={press[direction]} data-testid={`browser-sidebar-zoom-${direction}-icon`} data-animating={press[direction] > 0}
        onAnimationEnd={() => setPress(state => ({ ...state, [direction]: 0 }))}>
        <Icon aria-hidden="false" />
      </span>
    </button>;
  };
  return <div className="mc-browser-zoom-banner" role="status" data-browser-zoom-banner="true"
    onMouseEnter={() => zoom.hoverBanner(true)} onMouseLeave={() => zoom.hoverBanner(false)}>
    <span className="mc-browser-zoom-banner-value">{formatMessage({ id: "thread.browser.zoomPercent" }, { zoomPercent: percent })}</span>
    <div className="mc-browser-zoom-banner-steps">
      {step("out")}<span aria-hidden="true" />{step("in")}
    </div>
    <button type="button" className="mc-browser-zoom-banner-reset" disabled={percent === 100} onClick={zoom.resetZoom}>
      {formatMessage({ id: "browserSidebar.zoomBanner.reset" })}
    </button>
  </div>;
}

function ZoomControls({ zoom, disabled }: { zoom: BrowserPageZoom; disabled: boolean }) {
  const { formatMessage } = useI18n();
  const zoomOut = formatMessage({ id: "browserSidebar.zoomBanner.zoomOut" });
  const zoomIn = formatMessage({ id: "browserSidebar.zoomBanner.zoomIn" });
  const reset = formatMessage({ id: "browserSidebar.zoomBanner.reset" });
  const run = (action: () => void) => (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    action();
  };
  return <div className="mc-browser-zoom-row">
    <span className="mc-browser-zoom-label">{formatMessage({ id: "thread.browser.zoom" })}</span>
    <div>
      <Tip content={zoomOut} side="bottom">
        <button type="button" aria-label={zoomOut} disabled={disabled} onClick={run(() => zoom.stepZoom(-1))}>
          <ZoomOutIcon aria-hidden="false" />
        </button>
      </Tip>
      <span className="mc-browser-zoom-value">{formatMessage({ id: "thread.browser.zoomPercent" }, { zoomPercent: zoom.zoomPercent })}</span>
      <Tip content={zoomIn} side="bottom">
        <button type="button" aria-label={zoomIn} disabled={disabled} onClick={run(() => zoom.stepZoom(1))}>
          <ZoomInIcon aria-hidden="false" />
        </button>
      </Tip>
    </div>
    <Tip content={reset} side="bottom">
      <button type="button" className="mc-browser-zoom-reset" aria-label={reset} disabled={disabled || zoom.zoomPercent === 100} onClick={run(zoom.resetZoom)}>
        <RefreshCw aria-hidden="false" />
      </button>
    </Tip>
  </div>;
}

// The renderer checks policy before showing the entry. The dialog repeats the
// check before profile enumeration and again before importing the selected data.
async function openProfileImport() {
  const [{ BrowserProfileImportDialog }] = await Promise.all([
    import("../overlays/BrowserProfileImportDialog"),
    import("../overlays/SettingsCenter.css"),
  ]);
  return mountDialog<void>(onClose => <BrowserProfileImportDialog onClose={onClose} />);
}

// Codex Desktop 49173, 175306.92d5634262.js LTJV.l. Host capabilities
// are resolved by 853387.958d54e856.js em. Keep the same group order.
export function BrowserOptionsMenu({
  zoom,
  conversationId,
  tabId,
  url,
  position,
  anchor,
  menuId,
  trigger = "pointer",
  onClose,
  viewportEnabled,
  onViewportChange,
  floatingComposer,
  inspectorOpen = false,
  onInspectorToggle,
  bookmarksMenuItem,
  bookmarkActions,
  bookmarksBarMode: bookmarksBarModeProp,
  onBookmarksBarModeChange,
}: {
  conversationId: string;
  tabId: string;
  url: string;
  position: { x: number; y: number };
  anchor?: HTMLElement;
  menuId?: string;
  trigger?: "pointer" | "keyboard";
  onClose: () => void;
  zoom: BrowserPageZoom;
  viewportEnabled: boolean;
  onViewportChange: (enabled: boolean) => void;
  floatingComposer?: FloatingComposerControl;
  inspectorOpen?: boolean;
  onInspectorToggle?: () => void;
  bookmarksMenuItem?: ContextMenuItem;
  bookmarkActions?: BrowserBookmarkMenuActions;
  bookmarksBarMode?: BookmarksBarVisibility;
  onBookmarksBarModeChange?: (mode: BookmarksBarVisibility) => void;
}) {
  const { t, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const [showImport, setShowImport] = useState(false);
  const [settings, setSettings] = useState<Pick<EmbeddedBrowserSettingsSnapshot, "browserEnabled" | "deviceToolbarAlwaysOnNewTabs">>();
  const alwaysShowDeviceToolbar = Boolean(settings?.deviceToolbarAlwaysOnNewTabs);
  // ic6w.H excludes settings destinations while the host capability is loading.
  const browserEnabled = settings?.browserEnabled === true;
  const clearing = useBrowserDataClearing();
  const [localBookmarksBarMode, setLocalBookmarksBarMode] = useState<BookmarksBarVisibility>(() => bookmarksBarModeProp ?? loadBookmarksBarVisibility());
  const activeBookmarksBarMode = bookmarksBarModeProp ?? localBookmarksBarMode;
  useEffect(() => bookmarksBarModeProp === undefined
    ? subscribeBookmarksBarVisibility(setLocalBookmarksBarMode) : undefined, [bookmarksBarModeProp]);
  const setBookmarksVisibility = (mode: BookmarksBarVisibility) => {
    const saved = saveBookmarksBarVisibility(mode);
    if (!saved) {
      pushToast(formatMessage({ id: "browser.bookmarks.visibilityError" }), "error");
      return;
    }
    onBookmarksBarModeChange?.(saved);
  };

  useEffect(() => {
    let active = true;
    let receivedSettings = false;
    const stop = onEmbeddedBrowserSettingsChanged(next => {
      receivedSettings = true;
      if (active) setSettings(next);
    });
    void Promise.resolve(embeddedBrowserGetSettings("")).then(next => {
      if (active && !receivedSettings) setSettings(next);
    }).catch(() => {
      if (active && !receivedSettings) pushToast(formatMessage({ id: "settings.browserUse.config.loadError" }), "error");
    });
    void isBrowserProfileImportAllowed().then(allowed => { if (active) setShowImport(allowed); });
    return () => { active = false; stop?.(); };
  }, []);
  const toggleDevicePreference = () => {
    void Promise.resolve(embeddedBrowserSetSettings({ deviceToolbarAlwaysOnNewTabs: !alwaysShowDeviceToolbar }))
      .catch(() => pushToast(formatMessage({ id: "thread.browser.deviceToolbarPreferenceError" }), "error"));
  };
  const clearData = (type?: BrowserDataType) => {
    void clearBrowserData(type).catch(() => {
      const id = type === "cookies" ? "settings.browserUse.browser.clearCookiesError"
        : type === "downloads" ? "settings.browserUse.browser.clearDownloadsError"
        : type === "cache" ? "settings.browserUse.browser.clearCacheError" : "settings.browserUse.clearBrowsingData.error";
      pushToast(formatMessage({ id }), "error");
    });
  };
  const command = (action: "print" | "copy-screenshot") => {
    const api = desktop()?.embeddedBrowser;
    if (!api?.pageCommand) {
      pushToast(isEn ? "Browser page action is unavailable in this runtime." : "当前运行环境不支持该浏览器页面操作。", "error");
      return;
    }
    // The owning browser panel receives capture results after the menu closes.
    void Promise.resolve(api.pageCommand({ id: tabId, conversationId, action }))
      .catch(error => pushToast(action === "copy-screenshot"
        ? formatMessage({ id: "thread.browser.screenshot.copyFailed" }) : String(error), "error"));
  };
  const toggleDevTools = () => {
    const api = desktop()?.embeddedBrowser;
    if (!api?.pageCommand) {
      pushToast(isEn ? "Developer tools are unavailable in this runtime." : "当前运行环境不支持打开开发者工具。", "error");
      return;
    }
    void Promise.resolve(api.pageCommand({ id: tabId, conversationId, action: "devtools", toggle: true }))
      .catch(error => pushToast(String(error), "error"));
  };
  const controls: ContextMenuItem[] = [
    { label: formatMessage({ id: "thread.browser.findInPage" }), disabled: !url,
      onClick: () => window.dispatchEvent(new CustomEvent("browser:find", { detail: tabId })) },
    { label: t("打印"), disabled: !url, onClick: () => command("print") },
    { label: "", separator: true },
    { label: formatMessage({ id: "thread.browser.zoom" }), content: <ZoomControls zoom={zoom} disabled={!url} /> },
    { label: "", separator: true },
    ...(floatingComposer && url.trim() ? [
      { label: formatMessage({ id: floatingComposer.visible
        ? "thread.browser.options.hideFloatingComposer" : "thread.browser.options.showFloatingComposer" }),
        onClick: floatingComposer.toggle },
      { label: "", separator: true },
    ] : []),
    { label: t("设备工具栏"), submenu: [
      { label: t(viewportEnabled ? "隐藏设备工具栏" : "显示设备工具栏"), disabled: !url, onClick: () => onViewportChange(!viewportEnabled) },
      { label: t("始终在新标签页中显示"), checked: alwaysShowDeviceToolbar, checkType: "checkbox", onClick: toggleDevicePreference },
    ] },
    { label: t("截取屏幕截图"), disabled: !url, onClick: () => command("copy-screenshot") },
  ];

  // The guest context menu owns Inspect. Extra diagnostics are internal tools.
  if (allowDebugMenu()) {
    if (onInspectorToggle) controls.push({
      label: t("页面诊断"), checked: inspectorOpen, checkType: "checkbox", disabled: !url, onClick: onInspectorToggle,
    });
    controls.push({ label: t("开发者工具"), disabled: !url, onClick: toggleDevTools });
  }

  const destinations: ContextMenuItem[] = [];
  // Public import supports bookmarks and history. Do not advertise encrypted
  // data import when the desktop service cannot provide it.
  if (showImport) destinations.push({
    label: formatMessage({ id: "settings.browserUse.profileImport.open" }),
    onClick: () => { void openProfileImport().catch(() => pushToast(formatMessage({ id: "settings.browserUse.profileImport.profilesError" }), "error")); },
  });
  if (browserEnabled) destinations.push(
    { label: t("密码和自动填充"), submenu: [
      { label: formatMessage({ id: "thread.browser.passwordManager" }), onClick: () => browserSettings("passwords") },
      { label: formatMessage({ id: "thread.browser.contactInfo" }), onClick: () => browserSettings("contacts") },
    ] },
    { label: formatMessage({ id: "thread.browser.downloads" }), onClick: () => browserSettings("downloads") },
  );
  if (bookmarkActions) destinations.push(browserBookmarksMenu({
    ...bookmarkActions, url, formatMessage, visibility: activeBookmarksBarMode,
    onVisibilityChange: setBookmarksVisibility,
    onOpenManager: browserEnabled ? () => browserSettings("bookmarks") : undefined,
  }));
  else destinations.push(bookmarksMenuItem ?? { label: t("书签栏"), submenu: [
    { label: t("始终显示"), checked: activeBookmarksBarMode === "always", checkType: "radio", onClick: () => setBookmarksVisibility("always") },
    { label: t("仅新标签页"), checked: activeBookmarksBarMode === "new-tab", checkType: "radio", onClick: () => setBookmarksVisibility("new-tab") },
    { label: isEn ? "Hide bookmarks bar" : "隐藏书签栏", checked: activeBookmarksBarMode === "never", checkType: "radio", onClick: () => setBookmarksVisibility("never") },
  ] });
  if (browserEnabled) destinations.push({
    label: formatMessage({ id: "thread.browser.history" }), onClick: () => browserSettings("history"),
  });
  const api = desktop()?.embeddedBrowser;
  if (api?.clearBrowsingData) {
    const label = formatMessage({ id: "thread.browser.clearBrowsingData" });
    destinations.push(api.getBrowsingDataSummary ? { label, disabled: clearing, onClick: () => clearData() } : { label, disabled: clearing, submenu: [
      { label: formatMessage({ id: "thread.browser.clearCookies" }), disabled: clearing, onClick: () => clearData("cookies") },
      { label: formatMessage({ id: "thread.browser.clearCache" }), disabled: clearing, onClick: () => clearData("cache") },
      { label: formatMessage({ id: "settings.browserUse.browser.clearDownloads" }), disabled: clearing, danger: true, onClick: () => clearData("downloads") },
    ] });
  }

  return <ContextMenu id={menuId} ariaLabel={t("浏览器选项")} position={position} anchor={anchor} returnFocusTo={anchor}
    onClose={onClose} align="end" compactDropdown={trigger} focusFirst={trigger === "keyboard"}
    escapeBehavior="back" menuFlyouts className="mc-browser-options-menu" submenuIcon={<BrowserSubmenuIcon />}
    style={{ width: 240, maxHeight: `calc(100dvh - ${Math.max(16, position.y + 9)}px)` }} items={[
      ...controls,
      { label: "", separator: true },
      ...destinations,
      { label: "", separator: true },
      { label: t("浏览器设置"), onClick: () => browserSettings() },
    ]} />;
}
