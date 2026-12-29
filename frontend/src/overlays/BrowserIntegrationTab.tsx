import { useI18n } from "../i18n";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ChevronRight, X } from "../lib/icons";
import { desktop, embeddedBrowserGetSettings, embeddedBrowserSetSettings, isDesktop, onEmbeddedBrowserSettingsChanged, type DesktopPreferencesPatch, type EmbeddedBrowserSettings, type EmbeddedBrowserSettingsPatch, type ImportableBrowserProfile } from "../desktop/runtime";
import { pushToast } from "./ToastContainer";
import { useAppStore } from "../stores";
import { SelectMenu } from "../components/SelectMenu";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { BrowserHistorySettings, BrowserDownloadHistory } from "./BrowserHistorySettings";
import { clearBrowserData } from "../lib/browser-data";
import {
  BROWSER_BOOKMARKS_BAR_MODE_UPDATED_EVENT,
  loadBookmarksBarVisibility,
  notifyBrowserBookmarksUpdated,
  saveBookmarksBarVisibility,
  type BookmarksBarVisibility,
} from "../panels/browser-bookmarks";
import { isImeComposingEvent, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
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

export const BrowserIntegrationTab = ({ active = true, bookmarksDeepLinkSeq = 0, panelToolbar }: { active?: boolean; bookmarksDeepLinkSeq?: number; panelToolbar?: HTMLDivElement | null }) => {
  const { t, locale, formatMessage } = useI18n();
  const { preferences, error: preferencesError, update } = useDesktopPreferences();
  const section = useAppStore(state => state.browserSettingsSection);
  const setSection = useAppStore(state => state.setBrowserSettingsSection);
  const [bookmarksOpen, setBookmarksOpen] = useState(false);
  useEffect(() => {
    if (!active || !bookmarksOpen) return;
    // The installed browser-use/bookmarks route returns to browser-use.
    // Participate in SettingsCenter's existing nested-page Escape dispatch.
    const back = () => setBookmarksOpen(false);
    window.addEventListener("settings:browser-subpage-back", back);
    return () => window.removeEventListener("settings:browser-subpage-back", back);
  }, [active, bookmarksOpen]);
  useEffect(() => {
    if (bookmarksDeepLinkSeq > 0) {
      setBookmarksOpen(true);
    }
  }, [bookmarksDeepLinkSeq]);
  useEffect(() => {
    if (section !== "general") setBookmarksOpen(false);
  }, [section]);
  const [importOpen, setImportOpen] = useState(false);
  const [importAllowed, setImportAllowed] = useState(true);
  const [browserSettings, setBrowserSettings] = useState<EmbeddedBrowserSettings>();
  const [browserError, setBrowserError] = useState("");
  const [saving, setSaving] = useState(false);
  const [bookmarksBarVisibility, setBookmarksBarVisibility] = useState<BookmarksBarVisibility>(() => loadBookmarksBarVisibility());
  const settingsRevision = useRef(0);
  useEffect(() => {
    if (active) return;
    setImportOpen(false);
    setBookmarksOpen(false);
    if (section !== "general") setSection("general");
  }, [active, section, setSection]);
  useEffect(() => {
    const syncBar = () => setBookmarksBarVisibility(loadBookmarksBarVisibility());
    window.addEventListener(BROWSER_BOOKMARKS_BAR_MODE_UPDATED_EVENT, syncBar);
    return () => window.removeEventListener(BROWSER_BOOKMARKS_BAR_MODE_UPDATED_EVENT, syncBar);
  }, []);
  const updateBookmarksBarVisibility = (next: BookmarksBarVisibility) => {
    try {
      const saved = saveBookmarksBarVisibility(next);
      setBookmarksBarVisibility(saved);
    } catch {
      pushToast(
        locale === "en-US" ? "Could not save bookmarks bar setting" : "未能保存书签栏显示设置",
        "error",
      );
    }
  };
  const tRef = useRef(t);
  tRef.current = t;
  const formatBrowserSettingsSaveError = (patch: EmbeddedBrowserSettingsPatch): string => {
    if ("downloadDirectory" in patch) {
      return patch.downloadDirectory === null ? t("无法重置下载文件夹。") : t("无法更改下载文件夹");
    }
    if ("promptForDownloadLocation" in patch) return t("无法保存下载询问偏好。");
    return t("无法保存浏览器设置。");
  };
  const formatPreferenceSaveError = (patch: DesktopPreferencesPatch): string => {
    if ("urlOpenTarget" in patch) return t("无法保存网页 URL 打开位置");
    if ("localUrlOpenTarget" in patch) return t("无法保存本地 URL 打开位置");
    if ("annotationScreenshotsMode" in patch) return t("无法保存批注截图偏好");
    if ("showFullUrl" in patch) return t("无法保存完整网址设置");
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
    let mounted = true;
    const revision = settingsRevision.current;
    void embeddedBrowserGetSettings("")!.then(settings => { if (mounted && settingsRevision.current === revision) setBrowserSettings(settings); }).catch(error => {
      console.error("[browser-settings] load_failed", error);
      if (mounted) setBrowserError(tRef.current("无法加载浏览器设置。"));
    });
    const unsubscribe = onEmbeddedBrowserSettingsChanged(settings => { settingsRevision.current++; setBrowserSettings({ ...settings, origin: "", permissions: [] }); });
    const checkImportAllowed = desktop()?.browserProfileImport?.isImportAllowed;
    if (checkImportAllowed) {
      void Promise.resolve(checkImportAllowed()).then(allowed => {
        if (mounted) setImportAllowed(allowed !== false);
      }).catch(() => {
        if (mounted) setImportAllowed(true);
      });
    } else {
      setImportAllowed(true);
    }
    return () => { mounted = false; unsubscribe?.(); };
  }, [active]);
  const saveBrowserSettings = async (patch: EmbeddedBrowserSettingsPatch) => {
    setSaving(true); setBrowserError("");
    const revision = settingsRevision.current;
    try { const saved = await embeddedBrowserSetSettings(patch); if (settingsRevision.current === revision) setBrowserSettings(saved); }
    finally { setSaving(false); }
  };
  const updateBrowserSettings = (patch: EmbeddedBrowserSettingsPatch) => {
    void saveBrowserSettings(patch).catch(error => {
      console.error("[browser-settings] save_failed", { patch, error });
      const message = formatBrowserSettingsSaveError(patch);
      setBrowserError(message);
      pushToast(message, "error");
    });
  };
  const chooseDownloadDirectory = async () => {
    setSaving(true); setBrowserError("");
    try { const directory = await desktop()!.pickDirectory(); if (directory !== null) await saveBrowserSettings({ downloadDirectory: directory }); }
    catch (error) {
      console.error("[browser-settings] choose_download_directory_failed", error);
      const message = t("无法更改下载文件夹");
      setBrowserError(message);
      pushToast(message, "error");
    }
    finally { setSaving(false); }
  };
  if (bookmarksOpen) {
    return (
      <Suspense fallback={null}>
        <BrowserBookmarksSettings active={active} onBack={() => setBookmarksOpen(false)} />
      </Suspense>
    );
  }
  if (section === "history") return <BrowserHistorySettings active={active} panelToolbar={panelToolbar} onBack={() => setSection("general")} onClear={clearBrowserData} />;
  if (section === "downloads") return <BrowserDownloadHistory active={active} panelToolbar={panelToolbar} onBack={() => setSection("general")} />;
  if (section === "extensions") return <BrowserExtensionsSettings onBack={() => setSection("general")} />;
  if (section === "passwords" || section === "contacts" || section === "sites") return <BrowserPersonalDataSettings key={section} section={section} active={active} breadcrumb={(current, onCurrentClick, trailing) => <BrowserSettingsBreadcrumb current={current} onCurrentClick={onCurrentClick} trailing={trailing} onBack={() => setSection("general")} />} />;
  return <div className="settings-browser-settings">
    {preferencesError && <p role="alert">{preferencesError}</p>}
    {browserError && <p role="alert">{browserError}</p>}
    {browserSettings && <div className="settings-card settings-browser-control-card"><div className="settings-row"><div className="settings-row-copy"><BrowserControlIcon /><div><div className="settings-row-title">{t("浏览器")}</div><div className="settings-row-description">{t("允许 MiniCode 控制内置浏览器")}</div></div></div><button type="button" className="settings-toggle" role="switch" aria-label={t("允许 MiniCode 控制内置浏览器")} aria-checked={browserSettings.browserEnabled} data-active={browserSettings.browserEnabled} disabled={saving} onClick={() => updateBrowserSettings({ browserEnabled: !browserSettings.browserEnabled })}><span /></button></div></div>}
    <section className="settings-group settings-browser-group">
      <div className="settings-browser-group-heading">
        <h3 className="settings-group-title">{t("常规")}</h3>
        {isDesktop() && (
          <button
            type="button"
            className="settings-action-button"
            disabled={!importAllowed}
            title={!importAllowed ? (locale === "en-US" ? "Browser profile import is disabled by managed policy." : "管理员策略已禁用浏览器配置导入。") : undefined}
            onClick={() => { if (importAllowed) setImportOpen(true); }}
          >
            {t("导入…")}
          </button>
        )}
      </div>
      <div className="settings-card">
        {preferences && <>
          {([['urlOpenTarget', t("网页 URL 和链接打开位置"), undefined], ['localUrlOpenTarget', t("本地 URL 打开位置"), t("本地开发站点默认打开位置")]] as const).map(([key, label, description]) => <div key={key} className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{label}</div>{description && <div className="settings-row-description">{description}</div>}{key === "urlOpenTarget" && <div className="settings-row-description"><span>{locale === "en-US" ? "Pull request and review links can be configured in " : "PR 与代码评审链接打开偏好可在 "}</span><button type="button" className="settings-inline-link" onClick={() => useAppStore.getState().setSettingsTab("codeReview")}>{locale === "en-US" ? "Code Review settings" : "代码评审设置"}</button>{locale === "en-US" ? "." : " 中调整。"}</div>}</div><SelectMenu ariaLabel={label} className="settings-select settings-select-regular" align="end" value={preferences[key]} onValueChange={value => updatePreference({ [key]: value as typeof preferences[typeof key] })}><option value="external-browser">{t("默认浏览器")}</option><option value="in-app-browser">MiniCode</option></SelectMenu></div>)}
          <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("显示完整 URL")}</div><div className="settings-row-description">{t("在地址栏中显示路径、查询参数和片段")}</div></div><button type="button" className="settings-toggle" role="switch" aria-label={t("显示完整 URL")} aria-checked={preferences.showFullUrl} data-active={preferences.showFullUrl} onClick={() => updatePreference({ showFullUrl: !preferences.showFullUrl })}><span /></button></div>
        </>}
        <div className="settings-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">{locale === "en-US" ? "Bookmarks bar" : "书签栏"}</div>
            <div className="settings-row-description">{locale === "en-US" ? "Choose when to show the bookmarks bar in the built-in browser." : "选择在内置浏览器中何时显示书签栏。"}</div>
          </div>
          <SelectMenu
            ariaLabel={locale === "en-US" ? "Bookmarks bar" : "书签栏"}
            className="settings-select settings-select-regular"
            align="end"
            value={bookmarksBarVisibility}
            onValueChange={value => updateBookmarksBarVisibility(value as BookmarksBarVisibility)}
          >
            <option value="new-tab">{locale === "en-US" ? "Show on new tabs" : "仅新标签页"}</option>
            <option value="always">{locale === "en-US" ? "Always show" : "始终显示"}</option>
            <option value="never">{locale === "en-US" ? "Never show" : "从不显示"}</option>
          </SelectMenu>
        </div>
        <div className="settings-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">{locale === "en-US" ? "Bookmarks" : "书签"}</div>
            <div className="settings-row-description">
              {locale === "en-US" ? "View and manage saved pages and folders" : "查看和管理已保存的页面和文件夹"}
            </div>
          </div>
          <button
            type="button"
            className="settings-action-button"
            data-testid="browser-open-bookmarks-manager"
            aria-label={locale === "en-US" ? "Manage bookmarks" : "管理书签"}
            onClick={() => setBookmarksOpen(true)}
          >
            {t("管理")}
          </button>
        </div>
        <BrowserDataSettings />
        {isDesktop() && <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("浏览历史记录")}</div><div className="settings-row-description">{t("查看和管理在内置浏览器中访问过的页面")}</div></div><button type="button" className="settings-action-button" aria-label={t("管理浏览历史")} onClick={() => setSection("history")}>{t("管理")}</button></div>}
        {preferences && <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("批注截图")}</div><div className="settings-row-description">{t("截图可帮助 MiniCode 更好地理解和处理批注，但会增加套餐用量")}</div></div><SelectMenu ariaLabel={t("批注截图")} className="settings-select settings-select-regular" align="end" value={preferences.annotationScreenshotsMode} onValueChange={value => updatePreference({ annotationScreenshotsMode: value as typeof preferences.annotationScreenshotsMode })}><option value="always">{t("始终包含")}</option><option value="necessary">{t("仅限拖拽选中区域")}</option></SelectMenu></div>}
      </div>
    </section>
    {isDesktop() && <section className="settings-group settings-browser-group"><h3 className="settings-group-title">{t("自动填充和密码")}</h3><div className="settings-card">
      {([["passwords", "密码管理器", "添加、删除和编辑已保存的密码"], ["contacts", "联系信息", "添加、删除和编辑已保存的地址、电话号码及电子邮箱"]] as const).map(([section, title, description]) => <div className="settings-row" key={section}><div className="settings-row-copy"><div className="settings-row-title">{t(title)}</div><div className="settings-row-description">{t(description)}</div></div><button type="button" className="settings-action-button" aria-label={t("管理{title}", { title: t(title) })} onClick={() => setSection(section)}>{t("管理")}</button></div>)}
    </div></section>}
    {isDesktop() && (browserSettings?.extensions.enabled || typeof desktop()?.embeddedBrowser?.listExtensions === "function") && <section className="settings-group settings-browser-group"><h3 className="settings-group-title">{t("扩展程序")}</h3><div className="settings-card"><div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("扩展程序管理器")}</div><div className="settings-row-description">{t("安装、移除和配置浏览器扩展程序")}</div></div><button type="button" className="settings-action-button" aria-label={t("管理扩展程序")} onClick={() => setSection("extensions")}>{t("管理")}</button></div></div></section>}
    {isDesktop() && <section className="settings-group settings-browser-group"><h3 className="settings-group-title">{t("下载")}</h3><div className="settings-card">
      {browserSettings && <>
        <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("位置")}</div><div className="settings-row-description">{browserSettings.downloadDirectory ? <span className="settings-path-description">{browserSettings.downloadDirectory}</span> : t("系统下载文件夹")}</div></div><div className="settings-row-control"><button type="button" className="settings-action-button" disabled={saving} onClick={() => void chooseDownloadDirectory()}>{t("更改")}</button>{browserSettings.downloadDirectory != null && <button type="button" className="settings-action-button" disabled={saving} onClick={() => updateBrowserSettings({ downloadDirectory: null })}>{t("重置")}</button>}</div></div>
        <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("下载前询问保存位置")}</div><div className="settings-row-description">{t("对在内置浏览器中发起的下载显示保存对话框")}</div></div><button type="button" className="settings-toggle" role="switch" aria-label={t("下载前询问保存位置")} aria-checked={browserSettings.promptForDownloadLocation} data-active={browserSettings.promptForDownloadLocation} disabled={saving} onClick={() => updateBrowserSettings({ promptForDownloadLocation: !browserSettings.promptForDownloadLocation })}><span /></button></div>
      </>}
      <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("下载历史记录")}</div><div className="settings-row-description">{t("查看和管理从内置浏览器下载的文件")}</div></div><button type="button" className="settings-action-button" aria-label={formatMessage({ id: "settings.browserUse.downloads.history.manageAriaLabel" })} onClick={() => setSection("downloads")}>{t("管理")}</button></div></div></section>}
    {isDesktop() && browserSettings && <BrowserUsePermissions settings={browserSettings.browserUse} active={active} saving={saving} onChange={mutation => saveBrowserSettings({ browserUse: mutation })} onManageSites={() => setSection("sites")} />}
    {active && importOpen && <BrowserProfileImportDialog onClose={() => setImportOpen(false)} />}
  </div>;
};

function BrowserProfileImportDialog({ onClose }: { onClose: () => void }) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const [profiles, setProfiles] = useState<ImportableBrowserProfile[]>([]);
  const [profilePath, setProfilePath] = useState("");
  const [importHistory, setImportHistory] = useState(true);
  const [importBookmarks, setImportBookmarks] = useState(false);
  const [importAllowed, setImportAllowed] = useState(true);
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState("");
  const dialog = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  useEffect(() => {
    let mounted = true;
    const bridge = desktop()!.browserProfileImport;
    const policyCheck = bridge.isImportAllowed
      ? Promise.resolve(bridge.isImportAllowed()).catch(() => true)
      : Promise.resolve(true);
    void policyCheck.then(async (allowed) => {
      if (!mounted) return;
      if (allowed === false) {
        setImportAllowed(false);
        return;
      }
      setImportAllowed(true);
      const items = await bridge.listImportableBrowserProfiles();
      if (mounted) {
        setProfiles(items);
        setProfilePath(items[0]?.profilePath ?? "");
      }
    }).catch(reason => { if (mounted) setError(String(reason)); }).finally(() => { if (mounted) setLoading(false); });
    return () => { mounted = false; };
  }, []);
  const selectedProfile = profiles.find(profile => profile.profilePath === profilePath);
  const canImportBookmarks = selectedProfile ? selectedProfile.hasBookmarks !== false : false;
  const effectiveImportBookmarks = canImportBookmarks && importBookmarks;
  const canSubmit = !loading && !importing && importAllowed && Boolean(selectedProfile) && (importHistory || effectiveImportBookmarks);
  const importData = async () => {
    if (!selectedProfile || !importAllowed || (!importHistory && !effectiveImportBookmarks)) return;
    setImporting(true); setError("");
    try {
      const result = await desktop()!.browserProfileImport.importBrowserProfile({
        source: selectedProfile.source,
        profilePath,
        importHistory,
        ...(effectiveImportBookmarks ? { importBookmarks: true } : {}),
        importCookies: false,
        importPasswords: false,
        importExtensions: false,
      });
      const historyCount = result.history?.imported ?? 0;
      const bookmarksCount = result.bookmarks?.status === "completed" ? (result.bookmarks.imported ?? 0) : 0;
      if (effectiveImportBookmarks && bookmarksCount > 0) {
        notifyBrowserBookmarksUpdated();
      }
      if (effectiveImportBookmarks && !importHistory) {
        pushToast(
          isEn ? `Imported ${bookmarksCount} bookmarks` : `已导入 ${bookmarksCount} 条书签`,
          "success",
        );
      } else if (effectiveImportBookmarks) {
        pushToast(
          isEn
            ? `Imported ${historyCount} history items and ${bookmarksCount} bookmarks`
            : `已导入 ${historyCount} 条历史记录和 ${bookmarksCount} 条书签`,
          "success",
        );
      } else {
        pushToast(t("已导入 {count} 条历史记录", { count: historyCount }), "success");
      }
      onClose();
    } catch (reason) { setError(String(reason)); }
    finally { setImporting(false); }
  };
  return createPortal(<div className="settings-browser-import-backdrop" onClick={() => { if (!importing) onClose(); }}><div ref={dialog} role="dialog" aria-modal="true" aria-labelledby="browser-profile-import-title" aria-describedby="browser-profile-import-description" tabIndex={-1} className="settings-browser-import-dialog" onClick={event => event.stopPropagation()} onKeyDown={event => { if (event.key !== "Escape" || event.defaultPrevented) return; if (isImeComposingEvent(event)) { event.stopPropagation(); return; } event.preventDefault(); event.stopPropagation(); if (!importing) onClose(); }}>
    <header><h2 id="browser-profile-import-title">{t("从浏览器导入")}</h2><button type="button" aria-label={t("关闭")} disabled={importing} onClick={onClose}><X size={18} /></button><p id="browser-profile-import-description">{t("选择要导入到内置浏览器的数据")}</p></header>
    {loading ? <p role="status">{t("正在查找浏览器个人资料…")}</p> : !importAllowed ? (
      <p role="alert">{isEn ? "Browser profile import is disabled by managed policy." : "管理员策略已禁用浏览器配置导入。"}</p>
    ) : profiles.length === 0 ? !error && <p>{t("未找到可导入的浏览器个人资料")}</p> : <>
      <div className="settings-browser-import-source"><span>{t("从")}</span><SelectMenu ariaLabel={t("浏览器个人资料")} value={profilePath} onValueChange={setProfilePath} disabled={importing} className="settings-select settings-select-regular">{profiles.map(profile => <option key={profile.profilePath} value={profile.profilePath}>{profile.appName}　{profile.profileName}</option>)}</SelectMenu></div>
      <p className="settings-browser-import-note">
        {selectedProfile?.appName && selectedProfile.source !== "chrome"
          ? (isEn
            ? `Close ${selectedProfile.appName} completely before importing.`
            : `导入前，请完全关闭 ${selectedProfile.appName}`)
          : t("导入前，请完全关闭 Google Chrome")}
      </p>
      <div className="settings-card">
        <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("浏览记录")}</div></div><button type="button" className="settings-toggle" role="switch" aria-label={t("浏览记录")} aria-checked={importHistory} data-active={importHistory} disabled={importing} onClick={() => setImportHistory(current => !current)}><span /></button></div>
        {canImportBookmarks && (
          <div className="settings-row">
            <div className="settings-row-copy"><div className="settings-row-title">{isEn ? "Bookmarks" : "书签"}</div></div>
            <button type="button" className="settings-toggle" role="switch" aria-label={isEn ? "Bookmarks" : "书签"} aria-checked={importBookmarks} data-active={importBookmarks} disabled={importing} onClick={() => setImportBookmarks(current => !current)}><span /></button>
          </div>
        )}
      </div>
    </>}
    {error && <p role="alert">{error}</p>}
    <footer><button type="button" className="settings-action-button" disabled={importing} onClick={onClose}>{t("取消")}</button><button type="button" className="settings-action-button" data-primary="true" disabled={!canSubmit} onClick={() => void importData()}>{importing ? t("导入中…") : t("导入")}</button></footer>
  </div></div>, document.body);
}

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
    <div className="settings-row">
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

function BrowserSettingsBreadcrumb({ current, onCurrentClick, trailing, onBack }: { current: string; onCurrentClick?: () => void; trailing?: import("react").ReactNode; onBack: () => void }) {
  const { t } = useI18n();
  return <nav className="settings-browser-breadcrumb" aria-label={t("设置导航")}><button type="button" aria-label={t("返回浏览器设置")} onClick={onBack}><ArrowLeft size={16} /></button><button type="button" onClick={() => useAppStore.getState().setSettingsTab("general")}>{t("设置")}</button><ChevronRight size={14} aria-hidden="true" /><button type="button" onClick={onBack}>{t("浏览器")}</button><ChevronRight size={14} aria-hidden="true" />{onCurrentClick ? <button type="button" onClick={onCurrentClick}>{current}</button> : <span aria-current="page">{current}</span>}{trailing}</nav>;
}
