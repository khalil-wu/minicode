import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { X } from "../lib/icons";
import { desktop, type ImportableBrowserProfile } from "../desktop/runtime";
import { SelectMenu } from "../components/SelectMenu";
import { isImeComposingEvent, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { notifyBrowserBookmarksUpdated } from "../panels/browser-bookmarks";
import { pushToast } from "./ToastContainer";
import "./BrowserIntegrationTab.css";

// 49173 o2Kf.p and c9r5.openBrowserProfileImportDialog gate both the launcher and the dialog.
export async function isBrowserProfileImportAllowed(): Promise<boolean> {
  const bridge = desktop()?.browserProfileImport;
  if (typeof bridge?.listImportableBrowserProfiles !== "function" || typeof bridge.importBrowserProfile !== "function") return false;
  try {
    return await bridge.isImportAllowed?.() === true;
  } catch {
    return false;
  }
}

export function BrowserProfileImportDialog({ onClose }: { onClose: () => void }) {
  const { t, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const [profiles, setProfiles] = useState<ImportableBrowserProfile[]>([]);
  const [profilePath, setProfilePath] = useState("");
  const [importHistory, setImportHistory] = useState(true);
  const [importBookmarks, setImportBookmarks] = useState(false);
  const [importAllowed, setImportAllowed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState("");
  const dialog = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  useEffect(() => {
    let mounted = true;
    void isBrowserProfileImportAllowed().then(async allowed => {
      if (!mounted) return;
      setImportAllowed(allowed);
      if (!allowed) return;
      const items = await desktop()!.browserProfileImport.listImportableBrowserProfiles();
      if (mounted) {
        setProfiles(items);
        setProfilePath(items[0]?.profilePath ?? "");
      }
    }).catch(() => {
      if (mounted) setError(formatMessage({ id: "settings.browserUse.profileImport.profilesError" }));
    }).finally(() => { if (mounted) setLoading(false); });
    return () => { mounted = false; };
  }, []);
  const selectedProfile = profiles.find(profile => profile.profilePath === profilePath);
  const canImportBookmarks = selectedProfile ? selectedProfile.hasBookmarks !== false : false;
  const effectiveImportBookmarks = canImportBookmarks && importBookmarks;
  const canSubmit = !loading && !importing && importAllowed && Boolean(selectedProfile) && (importHistory || effectiveImportBookmarks);
  const importData = async () => {
    if (!canSubmit || !selectedProfile) return;
    setImporting(true); setError("");
    try {
      if (!await isBrowserProfileImportAllowed()) {
        setImportAllowed(false);
        return;
      }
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
