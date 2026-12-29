import { useCallback, useEffect, useRef, useState } from "react";
import { desktop, embeddedBrowserGetSettings, embeddedBrowserSetSettings, onEmbeddedBrowserSettingsChanged,
  type BrowserHistoryApprovalMode, type BrowserUseSettingsMutation } from "../desktop/runtime";
import { useI18n } from "../i18n";
import type { BrowserExtensionSettings, DesktopAccessInputs } from "../protocol/desktop-access-inputs";
import { BrowserUsePermissions, LocalChromeHistoryRow } from "./BrowserUsePermissions";

export function BrowserExtensionPermissions() {
  const api = desktop()?.accessInputs;
  return api?.readBrowserExtensionSettings
    ? <CloudPermissions api={api} />
    : <LocalChromeHistory />;
}

// Older preload builds expose only the local Chrome history preference.
// Never send extension site, tool or CDP changes to the in-app owner.
function LocalChromeHistory() {
  const { t, locale } = useI18n();
  const [mode, setMode] = useState<BrowserHistoryApprovalMode | null>(null);
  const [error, setError] = useState<"" | "settings.chromeExtension.loadError" | "settings.chromeExtension.saveError">("");
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const revision = useRef(0);
  useEffect(() => {
    const request = ++revision.current;
    const unsubscribe = onEmbeddedBrowserSettingsChanged(receipt => {
      revision.current++;
      setMode(receipt.browserUse.chromeHistoryApprovalMode ?? "alwaysAsk");
      setError("");
    });
    void (async () => {
      try {
        const receipt = await embeddedBrowserGetSettings("");
        if (!receipt?.browserUse) throw new Error();
        if (revision.current === request) setMode(receipt.browserUse.chromeHistoryApprovalMode ?? "alwaysAsk");
      } catch {
        if (revision.current === request) setError("settings.chromeExtension.loadError");
      }
    })();
    return () => { revision.current++; pending.current = false; unsubscribe?.(); };
  }, []);
  const save = async (mutation: BrowserUseSettingsMutation) => {
    if (pending.current || mutation.operation !== "preferences" || !mutation.chromeHistoryApprovalMode) return;
    const request = ++revision.current;
    pending.current = true;
    setError("");
    setSaving(true);
    try {
      const receipt = await embeddedBrowserSetSettings({ browserUse: {
        operation: "preferences", chromeHistoryApprovalMode: mutation.chromeHistoryApprovalMode,
      } });
      if (!receipt?.browserUse) throw new Error();
      if (revision.current === request) setMode(receipt.browserUse.chromeHistoryApprovalMode ?? "alwaysAsk");
    } catch {
      if (revision.current === request) setError("settings.chromeExtension.saveError");
    } finally {
      if (pending.current) setSaving(false);
      pending.current = false;
    }
  };
  return <>
    {mode ? <div className="settings-card"><LocalChromeHistoryRow mode={mode} saving={saving} onChange={save}
      ariaLabel={t("浏览器历史记录权限")} /></div>
      : !error && <p role="status">{locale === "en-US" ? "Loading browser permissions…" : "正在加载浏览器权限…"}</p>}
    {error && <p role="alert">{t(error)}</p>}
  </>;
}

// 49173 eIUT / SOMd. Identity changes immediately unmount the old account's
// form, even if the next account happens to have the same revision number.
function CloudPermissions({ api }: { api: DesktopAccessInputs }) {
  const { t, locale } = useI18n();
  const [snapshot, setSnapshot] = useState<BrowserExtensionSettings | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const write = useRef(false);
  const refresh = useRef(false);
  const load = useCallback(async (force = false) => {
    if (write.current) { refresh.current = true; return; }
    const current = ++generation.current;
    setBusy(true);
    try {
      const receipt = await api.readBrowserExtensionSettings?.({ language: locale, force });
      if (current !== generation.current) return;
      if (receipt?.status !== "ready") throw new Error();
      setSnapshot(receipt.data);
      setUnavailable(false);
    } catch {
      if (current !== generation.current) return;
      setSnapshot(null);
      setUnavailable(true);
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }, [api, locale]);
  useEffect(() => {
    const unsubscribe = api.onEvent(event => {
      if (event.type === "identity") {
        write.current = false;
        refresh.current = false;
        setSnapshot(null);
        setUnavailable(false);
        void load();
      } else if (event.type === "browser-settings") void load();
    });
    const refreshOnFocus = () => { void load(); };
    const timer = window.setInterval(refreshOnFocus, 300000);
    window.addEventListener("focus", refreshOnFocus);
    void load();
    return () => {
      generation.current++;
      write.current = false;
      refresh.current = false;
      window.removeEventListener("focus", refreshOnFocus);
      window.clearInterval(timer);
      unsubscribe();
    };
  }, [api, load]);

  const save = async (mutation: BrowserUseSettingsMutation) => {
    if (!snapshot || write.current || busy || !api.updateBrowserExtensionSettings) throw t("settings.chromeExtension.saveError");
    const current = ++generation.current;
    const { identity, revision } = snapshot;
    write.current = true;
    setBusy(true);
    let conflict = false;
    try {
      const receipt = await api.updateBrowserExtensionSettings({ language: locale, identity, expectedRevision: revision, mutation });
      if (current !== generation.current) return;
      if (receipt.status === "error") conflict = receipt.httpStatus === 409;
      if (receipt.status !== "ready" || receipt.data.identity.accountId !== identity.accountId
        || receipt.data.identity.userId !== identity.userId) {
        if (receipt.status !== "error") setSnapshot(null);
        throw new Error();
      }
      setSnapshot(receipt.data);
    } catch {
      if (current !== generation.current) return;
      refresh.current = true;
      throw t(conflict ? "settings.chromeExtension.conflict" : "settings.chromeExtension.saveError");
    } finally {
      if (current === generation.current) {
        write.current = false;
        if (refresh.current) { refresh.current = false; void load(conflict); }
        else setBusy(false);
      }
    }
  };
  if (unavailable) return <div role="alert" className="settings-row">
    <div className="settings-row-copy">{t("settings.chromeExtension.loadError")}</div>
    <button type="button" className="settings-action-button" disabled={busy} onClick={() => void load(true)}>{t("重试")}</button>
  </div>;
  if (!snapshot) return <p role="status">{locale === "en-US" ? "Loading browser permissions…" : "正在加载浏览器权限…"}</p>;
  return <BrowserUsePermissions key={JSON.stringify(snapshot.identity)} backend="chrome" settings={snapshot.settings}
    active saving={busy || !api.updateBrowserExtensionSettings} onChange={save} />;
}
