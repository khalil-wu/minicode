import { useI18n } from "../i18n";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { desktop, embeddedBrowserGetSettings, embeddedBrowserSetSettings, isDesktop, onEmbeddedBrowserSettingsChanged, type BrowserUseSettingsMutation, type DesktopPreferencesPatch, type EmbeddedBrowserSettings, type EmbeddedBrowserSettingsPatch } from "../desktop/runtime";
import { pushToast, ToastLoadingIndicator } from "./ToastContainer";
import { useAppStore } from "../stores";
import { SelectMenu } from "../components/SelectMenu";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { BROWSER_TOOLBAR_TARGETS } from "./settings-search";
import type { BrowserSitePage } from "./browser-site-navigation";
import { BrowserHistorySettings, BrowserDownloadHistory, BrowserSettingsToolbar } from "./BrowserHistorySettings";
import { BrowserLinkDestinations, BrowserLinkRows } from "./BrowserLinkSettings";
import type { BrowserPluginLinkGroups } from "./BrowserPluginLinks";
import { clearBrowserData } from "../lib/browser-data";
import {
  loadBookmarksBarVisibility,
  saveBookmarksBarVisibility,
  subscribeBookmarksBarVisibility,
} from "../panels/browser-bookmarks";
import { BrowserProfileImportDialog } from "./BrowserProfileImportDialog";
import { useBrowserProfileImportPolicy } from "./useBrowserProfileImportPolicy";
import "./BrowserIntegrationTab.css";
import { BrowserPersonalDataSettings } from "./BrowserPersonalDataSettings";
import { BrowserUsePermissions } from "./BrowserUsePermissions";
import { BrowserExtensionsSettings } from "./BrowserExtensionsSettings";

const BrowserBookmarksSettings = lazy(() =>
  import("./BrowserBookmarksSettings").then((m) => ({ default: m.BrowserBookmarksSettings })),
);

function BrowserControlIcon() {
  return <svg width="40" height="40" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path fillRule="evenodd" clipRule="evenodd" d="M9.62561 8.79541L9.77112 8.82764L14.1774 10.1499C15.1066 10.4288 15.1641 11.7231 14.2633 12.0835L12.4684 12.8013L11.7506 14.5962C11.3903 15.4971 10.096 15.4395 9.81702 14.5103L8.49475 10.104C8.27544 9.37127 8.90238 8.68518 9.62561 8.79541ZM10.8014 14.1382L11.4977 12.4009L11.5416 12.3062C11.6544 12.0911 11.8405 11.9217 12.068 11.8306L13.8053 11.1343L9.51331 9.84619L10.8014 14.1382Z" fill="currentColor" />
    <path d="M9.93323 2.14111C10.6945 2.14111 11.297 2.14156 11.7819 2.18115C12.2729 2.22127 12.6895 2.30471 13.0699 2.49854C13.6861 2.81247 14.1876 3.3131 14.5016 3.9292C14.6954 4.3096 14.7788 4.72637 14.819 5.21729C14.8586 5.70219 14.858 6.30549 14.858 7.06689V7.6665C14.858 7.95634 14.6234 8.19172 14.3336 8.19189C14.0437 8.19189 13.8082 7.95645 13.8082 7.6665V7.06689C13.8082 6.28823 13.8074 5.73544 13.7721 5.30322C13.7373 4.87739 13.6718 4.61446 13.566 4.40674C13.3527 3.98808 13.012 3.6474 12.5934 3.43408C12.3856 3.32822 12.1229 3.26187 11.6969 3.22705C11.2647 3.19174 10.712 3.19189 9.93323 3.19189H6.06702C5.28839 3.19189 4.73555 3.19175 4.30334 3.22705C3.87742 3.26185 3.6146 3.32829 3.40686 3.43408C2.9882 3.6474 2.64752 3.98808 2.4342 4.40674C2.32841 4.61448 2.26197 4.8773 2.22717 5.30322C2.19187 5.73543 2.19202 6.28826 2.19202 7.06689V8.99951C2.19202 9.74646 2.19168 10.2767 2.22424 10.6919C2.25636 11.1013 2.31809 11.3543 2.41565 11.5552C2.63356 12.0038 2.99542 12.3665 3.44397 12.5845C3.64482 12.682 3.89884 12.7428 4.30823 12.7749C4.72328 12.8074 5.25301 12.8081 5.99963 12.8081C6.28958 12.8081 6.52502 13.0435 6.52502 13.3335C6.52485 13.6233 6.28947 13.8579 5.99963 13.8579C5.26963 13.8579 4.69181 13.8583 4.2262 13.8218C3.75478 13.7848 3.35407 13.7076 2.98596 13.5288C2.32548 13.208 1.79118 12.6746 1.47034 12.0142C1.29156 11.6461 1.21435 11.2454 1.17737 10.7739C1.14084 10.3082 1.14124 9.72981 1.14124 8.99951V7.06689C1.14124 6.30548 1.14166 5.70219 1.18127 5.21729C1.2214 4.72638 1.30484 4.30959 1.49866 3.9292C1.81259 3.3133 2.31342 2.81246 2.92932 2.49854C3.30972 2.30471 3.72651 2.22128 4.21741 2.18115C4.70231 2.14153 5.30561 2.14111 6.06702 2.14111H9.93323Z" fill="currentColor" />
    <path d="M5.13803 4.65356C5.51358 4.65356 5.81772 4.9577 5.81772 5.33325C5.81771 5.7088 5.51358 6.01294 5.13803 6.01294C4.76259 6.01281 4.45835 5.70872 4.45834 5.33325C4.45834 4.95778 4.76258 4.65369 5.13803 4.65356Z" fill="currentColor" />
    <path d="M10.6667 4.7994C10.9612 4.7994 11.2005 5.0387 11.2005 5.33325C11.2005 5.6278 10.9612 5.86711 10.6667 5.86711H8.00001C7.70546 5.86711 7.46616 5.6278 7.46616 5.33325C7.46616 5.0387 7.70546 4.7994 8.00001 4.7994H10.6667Z" fill="currentColor" />
  </svg>;
}

// Main sends settingsChanged before the setSettings reply. Another window
// can also commit during a read or a file picker, so order actual commits
// for each visit instead of assuming promise completion is chronological.
type SettingsVisit = { issued: number; applied: number; writes: number };

function isSettingsReceipt(value: EmbeddedBrowserSettings | undefined): value is EmbeddedBrowserSettings {
  return typeof value?.browserEnabled === "boolean" && typeof value.promptForDownloadLocation === "boolean"
    && typeof value.extensions?.enabled === "boolean" && Boolean(value.browserUse?.defaults)
    && Array.isArray(value.browserUse.sites);
}

export const BrowserIntegrationTab = ({ active = true, panelToolbar, pluginLinks, importPolicy, sitePage }: {
  sitePage?: BrowserSitePage;
  active?: boolean;
  panelToolbar?: HTMLDivElement | null;
  pluginLinks?: BrowserPluginLinkGroups;
  importPolicy?: ReturnType<typeof useBrowserProfileImportPolicy>;
}) => {
  const { t, locale, formatMessage } = useI18n();
  const { preferences, error: preferencesError, update } = useDesktopPreferences();
  const section = useAppStore(state => state.browserSettingsSection);
  const setSection = useAppStore(state => state.setBrowserSettingsSection);
  useEffect(() => {
    if (!active || section !== "bookmarks") return;
    // The installed browser-use/bookmarks route returns to browser-use.
    // Participate in SettingsCenter's existing nested-page Escape dispatch.
    const back = () => setSection("general");
    window.addEventListener("settings:browser-subpage-back", back);
    return () => window.removeEventListener("settings:browser-subpage-back", back);
  }, [active, section, setSection]);
  const [importOpen, setImportOpen] = useState(false);
  const localImportPolicy = useBrowserProfileImportPolicy(active && isDesktop() && importPolicy === undefined);
  const { allowed: importAllowed, recheck } = importPolicy ?? localImportPolicy;
  const [browserSettings, setBrowserSettings] = useState<EmbeddedBrowserSettings>();
  const [browserError, setBrowserError] = useState("");
  const [saving, setSaving] = useState(false);
  const [choosingDirectory, setChoosingDirectory] = useState(false);
  const [bookmarksBarVisibility, setBookmarksBarVisibility] = useState(loadBookmarksBarVisibility);
  const showBookmarksBar = bookmarksBarVisibility === "always";
  const visit = useRef<SettingsVisit | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  useEffect(() => {
    if (active) return;
    setImportOpen(false);
    if (section !== "general") setSection("general");
  }, [active, section, setSection]);
  useEffect(() => active ? subscribeBookmarksBarVisibility(setBookmarksBarVisibility) : undefined, [active]);
  const updateBookmarksBarVisibility = () => {
    // 49173 CBcf.C → Qbpr.t/v. The legacy new-tab mode reads as off.
    if (saveBookmarksBarVisibility(showBookmarksBar ? "never" : "always") === null) {
      pushToast(formatMessage({ id: "browser.bookmarks.visibilityError" }), "error");
    }
  };
  const formatBrowserSettingsSaveError = (patch: EmbeddedBrowserSettingsPatch): string => {
    if ("downloadDirectory" in patch) {
      return formatMessage({ id: patch.downloadDirectory === null ? "settings.browserUse.downloads.location.resetError" : "settings.browserUse.downloads.location.changeError" });
    }
    if ("promptForDownloadLocation" in patch) return formatMessage({ id: "settings.browserUse.downloads.prompt.saveError" });
    return t("无法保存浏览器设置。");
  };
  const formatPreferenceSaveError = (patch: DesktopPreferencesPatch): string => {
    if ("urlOpenTarget" in patch) return formatMessage({ id: "settings.general.openLinkInTargetPreference.saveError" });
    if ("localUrlOpenTarget" in patch) return formatMessage({ id: "settings.browserUse.localUrlOpenTarget.saveError" });
    if ("annotationScreenshotsMode" in patch) return formatMessage({ id: "settings.browserUse.browser.annotationScreenshots.saveError" });
    if ("showFullUrl" in patch) return formatMessage({ id: "settings.browserUse.showFullUrl.saveError" });
    return t("无法保存浏览器设置。");
  };
  const updatePreference = (patch: DesktopPreferencesPatch) => {
    if (preferences && Object.entries(patch).every(([key, value]) => preferences[key as keyof DesktopPreferencesPatch] === value)) {
      return;
    }
    void Promise.resolve(update(patch, { silent: true, rethrow: true })).catch(error => {
      console.error("[browser-settings] preference_save_failed", { patch, error });
      pushToast(formatPreferenceSaveError(patch), "error");
    });
  };
  useEffect(() => {
    if (!active || !isDesktop()) return;
    const owner: SettingsVisit = { issued: 0, applied: 0, writes: 0 };
    visit.current = owner;
    setChoosingDirectory(false);
    setSaving(false);
    setBrowserError("");
    setLoadFailed(false);
    const read = ++owner.issued;
    const unsubscribe = onEmbeddedBrowserSettingsChanged(settings => {
      if (owner !== visit.current) return;
      const snapshot = { ...settings, origin: "", permissions: [] };
      if (!isSettingsReceipt(snapshot)) return;
      owner.applied = ++owner.issued;
      setLoadFailed(false);
      setBrowserSettings(snapshot);
    });
    void (async () => {
      try {
        const settings = await embeddedBrowserGetSettings("");
        if (!isSettingsReceipt(settings)) throw new Error();
        if (owner !== visit.current || owner.applied > read) return;
        owner.applied = read;
        setBrowserSettings(settings);
      } catch {
        if (owner !== visit.current || owner.applied > read) return;
        setBrowserSettings(undefined);
        setLoadFailed(true);
      }
    })();
    return () => { visit.current = null; unsubscribe?.(); };
  }, [active]);
  const saveBrowserSettings = async (patch: EmbeddedBrowserSettingsPatch) => {
    const owner = visit.current;
    if (!owner) return;
    const write = ++owner.issued;
    owner.writes++;
    setSaving(true);
    setBrowserError("");
    try {
      const saved = await embeddedBrowserSetSettings(patch);
      if (!isSettingsReceipt(saved)) throw new Error();
      if (owner !== visit.current || owner.applied > write) return;
      owner.applied = write;
      setBrowserSettings(saved);
    } catch (error) {
      if (owner === visit.current) throw error;
    } finally {
      owner.writes--;
      if (owner === visit.current) setSaving(owner.writes > 0);
    }
  };
  // 49173 wyJE.Q and yPJ0.ek. Raw IPC errors can contain local paths,
  // so only pass the operation's translated message to the renderer.
  const savePermissions = async (browserUse: BrowserUseSettingsMutation): Promise<void | false> => {
    try {
      await saveBrowserSettings({ browserUse });
    } catch {
      const message = browserUse.operation !== "preferences" ? t("settings.browserUse.sitePermissions.saveError")
        : browserUse.iabHistoryApprovalMode || browserUse.chromeHistoryApprovalMode
          ? t("settings.browserUse.historyApproval.saveError") : t("settings.browserUse.approval.saveError");
      pushToast(message, "error");
      return false;
    }
  };
  const updateBrowserSettings = (patch: EmbeddedBrowserSettingsPatch) => {
    void saveBrowserSettings(patch).catch(() => {
      console.error("[browser-settings] save_failed", Object.keys(patch));
      const message = formatBrowserSettingsSaveError(patch);
      setBrowserError(message);
      pushToast(message, "error");
    });
  };
  const chooseDownloadDirectory = async () => {
    const owner = visit.current;
    if (!owner) return;
    setChoosingDirectory(true);
    setBrowserError("");
    try {
      const directory = await desktop()!.pickDirectory();
      // The desktop directory picker returns an empty string on cancel.
      if (directory && owner === visit.current) await saveBrowserSettings({ downloadDirectory: directory });
    } catch {
      if (owner !== visit.current) return;
      console.error("[browser-settings] choose_download_directory_failed");
      const message = t("无法更改下载文件夹");
      setBrowserError(message);
      pushToast(message, "error");
    } finally {
      if (owner === visit.current) setChoosingDirectory(false);
    }
  };
  if (section === "bookmarks") {
    return (
      <Suspense fallback={null}>
        <BrowserBookmarksSettings active={active} panelToolbar={panelToolbar} onBack={() => setSection("general")} />
      </Suspense>
    );
  }
  if (section === "link-destinations") return <BrowserLinkDestinations
    active={active} preferences={preferences} error={preferencesError} update={updatePreference}
    panelToolbar={panelToolbar} pluginLinks={pluginLinks} onBack={() => setSection("general")}
  />;
  if (section === "history") return <BrowserHistorySettings active={active} panelToolbar={panelToolbar} onBack={() => setSection("general")} onClear={clearBrowserData} />;
  if (section === "downloads") return <BrowserDownloadHistory active={active} panelToolbar={panelToolbar} onBack={() => setSection("general")} />;
  if (section === "extensions") return <BrowserExtensionsSettings active={active} panelToolbar={panelToolbar} onBack={() => setSection("general")} />;
  if (section === "passwords" || section === "contacts" || section === "sites") {
    const toBrowser = () => setSection("general");
    return <BrowserPersonalDataSettings key={section} section={section} active={active} sitePage={sitePage}
      breadcrumb={(current, navigation) => <BrowserSettingsToolbar
        active={active} panelToolbar={panelToolbar} current={current} ancestor={navigation?.ancestor}
        searchTargetId={navigation?.ancestor ? undefined : BROWSER_TOOLBAR_TARGETS[section]}
        canGoBack={section === "sites"} onBack={navigation?.onBack ?? toBrowser} onBrowser={toBrowser}
        onForward={navigation?.onForward} />}
    />;
  }
  return <div className="settings-browser-settings">
    {preferencesError && <p role="alert">{preferencesError}</p>}
    {browserError && <p role="alert">{browserError}</p>}
    {loadFailed && <div className="settings-browser-unavailable" role="alert">
      {formatMessage({ id: "settings.browserUse.config.loadError" })}
    </div>}
    {browserSettings && <div className="settings-card settings-browser-control-card"><div className="settings-row"><div className="settings-row-copy"><BrowserControlIcon /><div><div className="settings-row-title">{t("浏览器")}</div><div className="settings-row-description">{t("允许 MiniCode 控制内置浏览器")}</div></div></div><button type="button" className="settings-toggle" role="switch" aria-label={t("允许 MiniCode 控制内置浏览器")} aria-checked={browserSettings.browserEnabled} data-active={browserSettings.browserEnabled} disabled={saving} onClick={() => updateBrowserSettings({ browserEnabled: !browserSettings.browserEnabled })}><span /></button></div></div>}
    <section className="settings-group settings-browser-group">
      <div className="settings-section-heading settings-section-heading-row settings-browser-group-heading">
        <h3 className="settings-group-title">{t("常规")}</h3>
        {/* 49173 CBcf.eY returns null until o2Kf.p authorizes this action. */}
        {isDesktop() && importAllowed && (
          <button
            type="button"
            id="browser-import-profile"
            data-settings-search-entry=""
            className="settings-action-button"
            onClick={() => setImportOpen(true)}
          >
            {formatMessage({ id: "settings.browserUse.profileImport.open" })}
          </button>
        )}
      </div>
      <div className="settings-card">
        {preferences && <>
          <BrowserLinkRows preferences={preferences} update={updatePreference} onManage={() => setSection("link-destinations")} />
          <div id="browser-show-full-url" data-settings-search-entry="" tabIndex={-1} className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">{formatMessage({ id: "settings.browserUse.showFullUrl.label" })}</div>
              <div className="settings-row-description">{t("在地址栏中显示路径、查询参数和片段")}</div>
            </div>
            <div className="settings-row-control">
              <button type="button" className="settings-toggle" role="switch"
                aria-label={formatMessage({ id: "settings.browserUse.showFullUrl.label" })}
                aria-checked={preferences.showFullUrl} data-active={preferences.showFullUrl}
                onClick={() => updatePreference({ showFullUrl: !preferences.showFullUrl })}><span /></button>
            </div>
          </div>
        </>}
        <div id="browser-bookmarks-bar" data-settings-search-entry="" tabIndex={-1} className="settings-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">{formatMessage({ id: "browser.bookmarks.showBar" })}</div>
            <div className="settings-row-description">{formatMessage({ id: "browser.bookmarks.showBar.description" })}</div>
          </div>
          <div className="settings-row-control">
            <button type="button" className="settings-toggle" role="switch"
              aria-label={formatMessage({ id: "browser.bookmarks.showBar" })}
              aria-checked={showBookmarksBar} data-active={showBookmarksBar}
              onClick={updateBookmarksBarVisibility}><span /></button>
          </div>
        </div>
        <BrowserDataSettings />
        {isDesktop() && <div className="settings-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">{t("浏览历史记录")}</div>
            <div className="settings-row-description">{t("查看和管理在内置浏览器中访问过的页面")}</div>
          </div>
          <div className="settings-row-control">
            <button type="button" className="settings-action-button" aria-label={t("管理浏览历史")}
              onClick={() => setSection("history")}>{t("管理")}</button>
          </div>
        </div>}
        <div className="settings-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">{locale === "en-US" ? "Bookmarks" : "书签"}</div>
            <div className="settings-row-description">
              {locale === "en-US" ? "View and manage saved pages and folders" : "查看和管理已保存的页面和文件夹"}
            </div>
          </div>
          <div className="settings-row-control">
            <button type="button" className="settings-action-button" data-testid="browser-open-bookmarks-manager"
              aria-label={locale === "en-US" ? "Manage bookmarks" : "管理书签"}
              onClick={() => setSection("bookmarks")}>{t("管理")}</button>
          </div>
        </div>
        {preferences && <div id="browser-annotation-screenshots" data-settings-search-entry="" tabIndex={-1} className="settings-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">{formatMessage({ id: "settings.browserUse.browser.annotationScreenshots.label" })}</div>
            <div className="settings-row-description">{t("截图可帮助 MiniCode 更好地理解和处理批注，但会增加套餐用量")}</div>
          </div>
          <div className="settings-row-control">
            <SelectMenu ariaLabel={formatMessage({ id: "settings.browserUse.browser.annotationScreenshots.label" })}
              className="settings-select settings-select-regular settings-browser-annotation-select" align="end"
              itemRole="menuitem" menuWidth={240} sideOffset={5} popoverClassName="settings-browser-destination-menu"
              value={preferences.annotationScreenshotsMode}
              onValueChange={value => {
                if (value === "always" || value === "necessary") updatePreference({ annotationScreenshotsMode: value });
              }}>
              <option value="always">{formatMessage({ id: "settings.browserUse.browser.annotationScreenshots.always.label" })}</option>
              <option value="necessary">{formatMessage({ id: "settings.browserUse.browser.annotationScreenshots.necessary.label" })}</option>
            </SelectMenu>
          </div>
        </div>}
      </div>
    </section>
    {isDesktop() && <section className="settings-group settings-browser-group"><h3 className="settings-group-title">{t("自动填充和密码")}</h3><div className="settings-card">
      {([["passwords", "密码管理器", "settings.browserUse.passwordManager.description"], ["contacts", "联系信息", "settings.browserUse.contactInfo.description"]] as const).map(([section, title, description]) => <div className="settings-row" key={section}><div className="settings-row-copy"><div className="settings-row-title">{t(title)}</div><div className="settings-row-description">{formatMessage({ id: description })}</div></div><button type="button" className="settings-action-button" aria-label={t("管理{title}", { title: t(title) })} onClick={() => setSection(section)}>{t("管理")}</button></div>)}
    </div></section>}
    {isDesktop() && (browserSettings?.extensions.enabled || typeof desktop()?.embeddedBrowser?.listExtensions === "function") && <section className="settings-group settings-browser-group"><h3 className="settings-group-title">{t("扩展程序")}</h3><div className="settings-card"><div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("扩展程序管理器")}</div><div className="settings-row-description">{t("安装、移除和配置浏览器扩展程序")}</div></div><button type="button" className="settings-action-button" aria-label={t("管理扩展程序")} onClick={() => setSection("extensions")}>{t("管理")}</button></div></div></section>}
    {/* 49173 webview.asar 560234.CBcf.te, entries from gKLv.a. */}
    {isDesktop() && <section className="settings-group settings-browser-group settings-browser-downloads">
      <h3 className="settings-group-title">{formatMessage({ id: "settings.browserUse.downloads.title" })}</h3>
      <div className="settings-card">
        {browserSettings && <>
          <div id="browser-download-location" data-settings-search-entry="" tabIndex={-1} className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">{formatMessage({ id: "settings.browserUse.downloads.location.downloadLocation" })}</div>
              <div className="settings-row-description">
                {browserSettings.downloadDirectory
                  ? <span className="settings-browser-download-path">{browserSettings.downloadDirectory}</span>
                  : formatMessage({ id: "settings.browserUse.downloads.location.system" })}
              </div>
            </div>
            <div className="settings-row-control">
              <button
                type="button"
                className="settings-action-button"
                disabled={choosingDirectory || saving}
                aria-busy={choosingDirectory || undefined}
                onClick={() => void chooseDownloadDirectory()}
              >
                {choosingDirectory && <ToastLoadingIndicator size={12} />}
                {formatMessage({ id: "settings.browserUse.downloads.location.change" })}
              </button>
              {browserSettings.downloadDirectory && (
                <button
                  type="button"
                  className="settings-action-button settings-browser-download-reset"
                  disabled={saving}
                  onClick={() => updateBrowserSettings({ downloadDirectory: null })}
                >
                  {formatMessage({ id: "settings.browserUse.downloads.location.reset" })}
                </button>
              )}
            </div>
          </div>
          <div id="browser-prompt-for-download-location" data-settings-search-entry="" tabIndex={-1} className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">{formatMessage({ id: "settings.browserUse.downloads.prompt.label" })}</div>
              <div className="settings-row-description">{formatMessage({ id: "settings.browserUse.downloads.prompt.description" })}</div>
            </div>
            <div className="settings-row-control">
              <button
                type="button"
                className="settings-toggle"
                role="switch"
                aria-label={formatMessage({ id: "settings.browserUse.downloads.prompt.label" })}
                aria-checked={browserSettings.promptForDownloadLocation}
                data-active={browserSettings.promptForDownloadLocation}
                disabled={saving}
                onClick={() => updateBrowserSettings({ promptForDownloadLocation: !browserSettings.promptForDownloadLocation })}
              ><span /></button>
            </div>
          </div>
        </>}
        <div id="browser-download-history" data-settings-search-entry="" tabIndex={-1} className="settings-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">{formatMessage({ id: "settings.browserUse.downloads.history.label" })}</div>
            <div className="settings-row-description">{formatMessage({ id: "settings.browserUse.downloads.history.description" })}</div>
          </div>
          <div className="settings-row-control">
            <button
              type="button"
              className="settings-action-button"
              aria-label={formatMessage({ id: "settings.browserUse.downloads.history.manageAriaLabel" })}
              onClick={() => setSection("downloads")}
            >
              {formatMessage({ id: "settings.browserUse.downloads.history.manage" })}
            </button>
          </div>
        </div>
      </div>
    </section>}
    {isDesktop() && browserSettings && <BrowserUsePermissions settings={browserSettings.browserUse} active={active} saving={saving} onChange={savePermissions} onManageSites={() => setSection("sites")} />}
    {active && importOpen && <BrowserProfileImportDialog onClose={() => { setImportOpen(false); recheck(); }} />}
  </div>;
};

function BrowserDataSettings() {
  const { t } = useI18n();
  const [clearing, setClearing] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);
  useEffect(() => {
    if (!clearing && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      triggerRef.current?.focus();
    }
  }, [clearing]);
  const clear = async () => {
    if (clearing) return;
    restoreFocusRef.current = document.activeElement === triggerRef.current;
    setClearing(true);
    try {
      await clearBrowserData();
    }
    catch (error) {
      console.error("[browser-data] clear_failed", error);
      pushToast(t("无法清除浏览数据"), "error");
    }
    finally {
      setClearing(false);
    }
  };
  return (
    <div id="browser-browsing-data" data-settings-search-entry="" tabIndex={-1} className="settings-row">
      <div className="settings-row-copy">
        <div className="settings-row-title">{t("浏览数据")}</div>
        <div className="settings-row-description">{t("清除应用内浏览器中的浏览历史记录、网站数据、缓存和下载历史记录")}</div>
      </div>
      <div className="settings-row-control">
        <button ref={triggerRef} type="button" className="settings-action-button" disabled={clearing} aria-busy={clearing || undefined} onClick={() => void clear()}>{t("清除浏览数据")}</button>
      </div>
    </div>
  );
}
