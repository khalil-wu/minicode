import { useState } from "react";
import { useI18n } from "../i18n";
import { SelectMenu } from "../components/SelectMenu";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { useAppshotsAvailability, useAppshotsState } from "../desktop/appshots";
import { desktop, type AppshotHotkey, type AppshotState } from "../desktop/runtime";
import { pushToast } from "./ToastContainer";
import "./AppshotsTab.css";

type PlatformAppshotHotkey = AppshotHotkey | "DoubleAlt";

interface AppshotHotkeyCatalogEntry {
  id: PlatformAppshotHotkey;
  label: string;
  descriptionKey?: string;
  description?: string;
  recommended?: boolean;
}

type ExtendedAppshotState = AppshotState & {
  platform?: string;
  supportedHotkeys?: PlatformAppshotHotkey[];
  hotkeyCatalog?: AppshotHotkeyCatalogEntry[];
  configuredHotkey: PlatformAppshotHotkey | null;
};

function resolveAppshotHotkeyOptions(
  state: ExtendedAppshotState,
  platform: string,
  t: ReturnType<typeof useI18n>["t"],
  locale: ReturnType<typeof useI18n>["locale"],
): Array<{ id: PlatformAppshotHotkey; label: string; description: string }> {
  const isEn = locale === "en-US";
  const isMac = platform === "darwin";
  const describeHotkey = (id: string, fallback?: string): string => {
    if (id === "DoubleCommand") return t("同时按下两个 ⌘ 键");
    if (id === "DoubleOption") return t("同时按下两个 ⌥ 键");
    if (id === "DoubleAlt") return isEn ? "Press both Alt keys simultaneously" : "同时按下两个 Alt 键";
    if (id === "DoubleShift") {
      return isMac
        ? t("同时按下两个 ⇧ 键")
        : (isEn ? "Press both Shift keys simultaneously" : "同时按下两个 Shift 键");
    }
    return fallback || "";
  };
  const labelHotkey = (id: string, fallback?: string): string => {
    if (fallback?.trim()) return fallback;
    if (id === "DoubleCommand") return "⌘ + ⌘";
    if (id === "DoubleOption") return "⌥ + ⌥";
    if (id === "DoubleAlt") return "Alt + Alt";
    if (id === "DoubleShift") return isMac ? "⇧ + ⇧" : "Shift + Shift";
    return id;
  };
  if (Array.isArray(state.hotkeyCatalog) && state.hotkeyCatalog.length > 0) {
    return state.hotkeyCatalog.map((entry) => ({
      id: entry.id,
      label: labelHotkey(entry.id, entry.label),
      description: describeHotkey(entry.id, entry.description),
    }));
  }
  const supported = Array.isArray(state.supportedHotkeys) && state.supportedHotkeys.length > 0
    ? state.supportedHotkeys
    : (isMac
      ? (["DoubleCommand", "DoubleOption", "DoubleShift"] as const)
      : (["DoubleAlt", "DoubleShift"] as const));
  return supported.map((id) => ({
    id,
    label: labelHotkey(id),
    description: describeHotkey(id),
  }));
}

export function AppshotsTab({ active = true }: { active?: boolean }) {
  const { t, locale, formatMessage } = useI18n();
  const { preferences, update } = useDesktopPreferences();
  const { state: rawState } = useAppshotsState();
  const state = rawState as ExtendedAppshotState | null;
  const availability = useAppshotsAvailability(active);
  const [savingHotkey, setSavingHotkey] = useState(false);
  const [hotkeyError, setHotkeyError] = useState("");
  if (availability.allowed === false) return null;
  if (!preferences || !state?.supported || availability.allowed !== true) return null;
  const miniSupported = state?.quickChatEnabled === true;
  const effectivePlatform = state.platform || desktop()?.platformInfo?.platform || "darwin";
  const hotkeyOptions = resolveAppshotHotkeyOptions(state, effectivePlatform, t, locale);
  const setHotkey = async (value: string) => {
    const nextHotkey = value === "none" ? null : value as AppshotHotkey;
    setHotkeyError("");
    if (nextHotkey === state.configuredHotkey) return;
    setSavingHotkey(true);
    try {
      const result = await desktop()!.appshots!.setHotkey(nextHotkey);
      if (!result.success) setHotkeyError(result.error);
    } catch (reason) { setHotkeyError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setSavingHotkey(false); }
  };
  const configured = state.configuredHotkey ?? "none";
  const hotkey = configured !== "none" && hotkeyOptions.some(option => option.id === configured)
    ? configured
    : "none";
  const hotkeyDescription = hotkeyOptions.find(option => option.id === hotkey)?.description ?? "";
  const destinationDescriptions = {
    automatic: formatMessage({ id: miniSupported
      ? "settings.appshots.destination.automatic.description.mini"
      : "settings.appshots.destination.automatic.description" }),
    "last-chat": formatMessage({ id: "settings.appshots.destination.lastChat.description" }),
    "new-chat": formatMessage({ id: "settings.appshots.destination.newChat.description" }),
  };
  return <div className="settings-appshots">
    <div className="settings-appshots-hero">
      <div className="settings-appshots-hero-body">
        <div className="settings-appshots-visual"><img src={`${import.meta.env.BASE_URL}appshots/appshot-logo.png`} width="32" height="32" alt="" /></div>
        <div className="settings-appshots-copy"><div className="settings-row-title">{t("截取应用快照，向 MiniCode 展示最前面的窗口")}</div>
          <div className="settings-row-description">{t("应用快照包含视觉和文本内容，包括滚动到屏幕外的文本。")}</div></div>
      </div>
    </div>
    <div className="settings-appshots-columns">
      <div className="settings-card settings-appshots-controls">
        <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("快捷键")}</div>
          {(hotkeyDescription || hotkeyError) && <div className="settings-appshots-hotkey-description">
            {hotkeyDescription && <div className="settings-row-description">{hotkeyDescription}</div>}
            {hotkeyError && <span className="settings-row-description settings-appshots-hotkey-error" role="alert">{hotkeyError}</span>}
          </div>}</div>
          <div className="settings-row-control"><SelectMenu value={hotkey} ariaLabel={t("应用快照快捷键")} onValueChange={value => void setHotkey(value)}
            itemRole="menuitem" popoverClassName="settings-appshots-hotkey-menu" menuWidth={120} popoverMargin={1} sideOffset={4} menuMaxHeight="viewport"
            disabled={!active || savingHotkey} className="settings-select settings-select-regular" align="end">
            {hotkeyOptions.map(option => (
              <option key={option.id} value={option.id}>{option.label}</option>
            ))}
            <option value="none">{t("无")}</option>
          </SelectMenu></div>
        </div>
        <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("应用快照目标位置")}</div>
          <div className="settings-row-description">{t("选择使用快捷键时将应用快照发送到哪里")}</div></div>
          <div className="settings-row-control"><SelectMenu value={preferences.appshotDestination} onValueChange={async value => {
            // MuMn.F handles its own error toast. The shared writer resolves false on failure.
            const saved = await update({ appshotDestination: value as typeof preferences.appshotDestination },
              { optimistic: true, silent: true });
            if (saved === false) pushToast(formatMessage({ id: "settings.appshots.destination.saveError" }), "error");
          }}
            itemRole="menuitem" popoverClassName="settings-appshots-destination-menu" popoverMargin={1} sideOffset={4} menuMaxHeight="viewport"
            ariaLabel={t("应用快照目标位置")} disabled={!active} optionDescriptions={destinationDescriptions} menuWidth={360} className="settings-select settings-select-regular" align="end">
            <option value="automatic">{t("自动")}</option><option value="last-chat">{t("当前聊天")}</option><option value="new-chat">{t("新聊天")}</option>
          </SelectMenu></div>
        </div>
        {miniSupported && <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("可见时使用 Mini")}</div>
          <div className="settings-row-description">{t("Mini 未显示时，应用快照会使用你选择的目标位置")}</div></div>
          <div className="settings-row-control"><button type="button" className="settings-toggle" role="switch" aria-label={t("可见时使用 Mini")}
            disabled={!active} aria-checked={preferences.appshotAlwaysSendToMini} data-active={preferences.appshotAlwaysSendToMini}
            onClick={() => void update({ appshotAlwaysSendToMini: !preferences.appshotAlwaysSendToMini })}><span /></button></div>
        </div>}
        <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("播放音效")}</div>
          <div className="settings-row-description">{t("截取窗口时播放提示音")}</div></div>
          <div className="settings-row-control"><button type="button" className="settings-toggle" role="switch" aria-label={t("播放应用快照音效")}
            disabled={!active} aria-checked={preferences.appshotSoundEnabled} data-active={preferences.appshotSoundEnabled}
            onClick={() => void update({ appshotSoundEnabled: !preferences.appshotSoundEnabled })}><span /></button></div>
        </div>
      </div>
      {active && <div className="settings-card settings-appshots-video-card"><video className="settings-appshots-video" aria-label={t("应用快照演示视频")} autoPlay loop muted playsInline preload="auto"
        src={`${import.meta.env.BASE_URL}appshots/appshot-demo.mp4`} /></div>}
    </div>
  </div>;
}
