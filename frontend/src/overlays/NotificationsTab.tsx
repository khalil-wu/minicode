import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { SelectMenu } from "../components/SelectMenu";
import { desktop, isDesktop, type DesktopPreferencesPatch, type NotificationSound } from "../desktop/runtime";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { decodeNotificationSound, previewNotificationAudio } from "./notification-sound-import";
import { pushToast } from "./ToastContainer";
import { NOTIFICATION_SETTINGS, translateSettingsOptionDescription, translateSettingsOptionTitle } from "./settings-search";

type NotificationPermissionState = "enabled" | "disabled" | "not-determined" | null;

export const NotificationsTab = ({ active = true }: { active?: boolean }) => {
  const language = useI18n();
  const { t, formatMessage } = language;
  const { turnMode, permissions, questions, dot, sound } = NOTIFICATION_SETTINGS;
  const turnLabel = translateSettingsOptionTitle(turnMode, language);
  const soundLabel = translateSettingsOptionTitle(sound, language);
  const desktopRuntime = isDesktop();
  const api = desktop();
  const hostPlatform = api?.platformInfo?.platform
    ?? (/Win/i.test(navigator.platform) ? "win32" : /Mac/i.test(navigator.platform) ? "darwin" : "linux");
  const isWindows = hostPlatform === "win32";
  const supportedPlatform = hostPlatform === "darwin" || hostPlatform === "win32";
  const canQueryHostPermission = desktopRuntime
    && api?.notificationPermissionsSupported !== false
    && supportedPlatform
    && typeof api?.getNotificationPermissionStatus === "function";
  const { preferences, error, loading, pendingKeys, update, retry } = useDesktopPreferences();
  const [soundSaving, setSoundSaving] = useState(false);
  const soundSavingRef = useRef(false);
  const previewControllerRef = useRef<AbortController | null>(null);
  const [hostPermissionStatus, setHostPermissionStatus] = useState<NotificationPermissionState>(null);
  const [permissionLoading, setPermissionLoading] = useState(canQueryHostPermission);
  const permissionRequest = useRef(0);
  const hasPermissionData = useRef(false);
  const [openingSettings, setOpeningSettings] = useState(false);
  const openSettingsActionRef = useRef<HTMLButtonElement>(null);
  const turnCompletionTriggerId = useId();
  const restorePermissionActionFocus = useRef(false);

  const refreshPermissionStatus = useCallback(async () => {
    const currentApi = desktop();
    const fn = currentApi?.getNotificationPermissionStatus;
    if (!canQueryHostPermission || typeof fn !== "function") {
      setPermissionLoading(false);
      return;
    }
    // htGh.DN gates only the initial load. Window focus and returning from
    // system settings can overlap, so only the latest refresh may publish.
    const request = ++permissionRequest.current;
    if (!hasPermissionData.current) setPermissionLoading(true);
    try {
      const nextStatus = await fn();
      if (request !== permissionRequest.current) return;
      hasPermissionData.current = true;
      restorePermissionActionFocus.current = nextStatus !== "disabled" && nextStatus !== "not-determined"
        && document.activeElement === openSettingsActionRef.current;
      setHostPermissionStatus(nextStatus ?? null);
    } catch {
      // The source permission query keeps its last data on a failed refresh.
      // A transient host error must not clear an already denied permission.
    } finally {
      if (request === permissionRequest.current) setPermissionLoading(false);
    }
  }, [canQueryHostPermission]);

  useEffect(() => {
    if (!canQueryHostPermission) {
      setPermissionLoading(false);
      return;
    }
    void refreshPermissionStatus();
    const onFocus = () => {
      void refreshPermissionStatus();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      ++permissionRequest.current;
      window.removeEventListener("focus", onFocus);
    };
  }, [canQueryHostPermission, refreshPermissionStatus]);

  const effectivePermissionStatus: NotificationPermissionState = (() => {
    if (!desktopRuntime || api?.notificationPermissionsSupported === false || !supportedPlatform) {
      return null;
    }
    if (canQueryHostPermission) {
      return hostPermissionStatus;
    }
    if (typeof Notification !== "undefined") {
      if (Notification.permission === "denied") return "disabled";
      if (Notification.permission === "granted") return "enabled";
    }
    return null;
  })();

  const permissionDeniedOrPending = effectivePermissionStatus === "disabled" || effectivePermissionStatus === "not-determined";
  const permissionBlocked = Boolean(
    (canQueryHostPermission && permissionLoading) || permissionDeniedOrPending,
  );
  const controlsDisabled = !active || permissionBlocked;
  useLayoutEffect(() => {
    if (!active) {
      restorePermissionActionFocus.current = false;
      return;
    }
    if (permissionBlocked || !restorePermissionActionFocus.current) return;
    restorePermissionActionFocus.current = false;
    if (document.activeElement !== document.body && document.activeElement !== openSettingsActionRef.current) return;
    document.getElementById(turnCompletionTriggerId)?.focus();
  }, [active, permissionBlocked, turnCompletionTriggerId]);

  const soundPending = soundSaving || Boolean(pendingKeys?.has("notificationSound"));
  const soundDisabled = controlsDisabled || soundPending;

  useEffect(() => () => {
    previewControllerRef.current?.abort();
    previewControllerRef.current = null;
  }, []);

  const handleOpenSettings = async () => {
    if (openingSettings) return;
    setOpeningSettings(true);
    try {
      const openFn = desktop()?.openNotificationSettings;
      if (typeof openFn !== "function") {
        throw new Error("Notification settings unavailable");
      }
      await openFn();
      await refreshPermissionStatus();
    } catch {
      pushToast(t(isWindows ? "无法打开 Windows 设置" : "无法打开系统设置"), "error");
    } finally {
      setOpeningSettings(false);
    }
  };

  const saveNotificationPreference = async (patch: DesktopPreferencesPatch) => {
    const saved = await update(patch, { silent: true });
    if (saved === false) {
      pushToast(formatMessage({ id: "notifications.preference.saveError" }), "error");
    }
  };

  const observeSoundPreview = (preview: Promise<boolean | void>, controller: AbortController) => {
    void preview.catch(() => false).then(played => {
      if (played === false && !controller.signal.aborted) {
        pushToast(formatMessage({ id: "notifications.sound.previewError" }), "error");
      }
    });
  };

  const startSoundPreview = (sound: NotificationSound, controller: AbortController) => {
    const api = desktop();
    if (!api || controller.signal.aborted) return;
    observeSoundPreview(Promise.resolve(api.preferences.previewNotificationSound(sound)).then(result => (
      result && typeof result === "object" ? previewNotificationAudio(result.bytes, controller.signal) : result
    )), controller);
  };

  const setNotificationSound = async (value: string) => {
    if (soundDisabled || soundSavingRef.current) return;
    previewControllerRef.current?.abort();
    const controller = new AbortController();
    previewControllerRef.current = controller;
    // 49173 BQFCF.U previews the existing object without starting a save.
    // Built-in IDs still follow the normal write path when reselected.
    if (value === "custom") {
      const sound = preferences?.notificationSound;
      if (sound && typeof sound === "object") startSoundPreview(sound, controller);
      return;
    }
    const reportSaveError = () => {
      controller.abort();
      pushToast(formatMessage({ id: "notifications.sound.saveError" }), "error");
    };
    soundSavingRef.current = true;
    setSoundSaving(true);
    try {
      let sound = preferences!.notificationSound;
      if (value === "choose-custom") {
        startSoundPreview("none", controller);
        try {
          const selected = await desktop()!.preferences.pickNotificationSound(formatMessage({ id: "notifications.sound.chooseTitle" }));
          if (selected === null) return;
          if (selected.nativeExtension) {
            sound = await desktop()!.preferences.importNotificationSound({
              name: selected.name, bytes: selected.bytes, nativeExtension: selected.nativeExtension,
            });
            startSoundPreview(sound, controller);
          } else {
            const decoded = await decodeNotificationSound(selected.bytes);
            observeSoundPreview(previewNotificationAudio(selected.bytes, controller.signal, decoded.audio), controller);
            sound = await desktop()!.preferences.importNotificationSound({ name: selected.name, wav: decoded.wav });
          }
        } catch {
          controller.abort();
          pushToast(formatMessage({ id: "notifications.sound.importError" }), "error");
          return;
        }
      } else {
        sound = value as NotificationSound;
        startSoundPreview(sound, controller);
      }
      const saved = await update({ notificationSound: sound }, { silent: true });
      if (saved === false) reportSaveError();
    } catch {
      reportSaveError();
    } finally {
      soundSavingRef.current = false;
      setSoundSaving(false);
    }
  };

  if (!desktopRuntime) {
    return (
      <div className="settings-general-groups">
        <section className="settings-group">
          <div className="settings-card">
            <div className="settings-row">
              <div className="settings-row-copy">
                <div className="settings-row-title">{t("桌面通知")}</div>
                <div className="settings-row-description">{t("桌面通知与提示音仅在桌面应用中可用。")}</div>
              </div>
            </div>
          </div>
        </section>
      </div>
    );
  }

  if (error) return <div className="settings-page-note">
    <p className="settings-inline-error" role="alert">{error}</p>
    <button type="button" className="settings-action-button" disabled={!active || loading} onClick={() => void retry()}>{t("重试")}</button>
  </div>;
  if (!preferences) return <p className="settings-page-note" role="status">{t("正在读取桌面设置…")}</p>;

  return (
    <div className="settings-general-groups">
      <section className="settings-group">
        <h3 className="settings-group-title">{t("桌面通知")}</h3>
        <div className="settings-card">
          {permissionDeniedOrPending && (
            <div className="settings-row" role="status">
              <div className="settings-row-copy">
                <div className="settings-row-title">{formatMessage({ id: "notifications.systemSettings.disabled" })}</div>
                <div className="settings-row-description">
                  {formatMessage({ id: isWindows ? "notifications.windowsSettings.enableDescription" : "notifications.systemSettings.enableDescription" })}
                </div>
              </div>
              <div className="settings-row-control">
                <button
                  type="button"
                  className="settings-action-button"
                  ref={openSettingsActionRef}
                  disabled={!active || openingSettings}
                  onClick={() => void handleOpenSettings()}
                >
                  {formatMessage({ id: isWindows ? "notifications.windowsSettings.open" : "notifications.systemSettings.open" })}
                </button>
              </div>
            </div>
          )}
          <div id={turnMode.settingId} data-settings-search-entry={turnMode.settingId}
            tabIndex={-1} className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">{turnLabel}</div>
              <div className="settings-row-description">{translateSettingsOptionDescription(turnMode, language)}</div>
            </div>
            <div className="settings-row-control">
              <SelectMenu
                ariaLabel={turnLabel}
                itemRole="menuitem" sideOffset={5} popoverClassName="settings-notification-menu"
                menuMaxHeight="viewport"
                id={turnCompletionTriggerId}
                className="settings-select settings-select-regular"
                align="end"
                menuWidth={240}
                disabled={controlsDisabled}
                value={preferences.turnCompletionNotifications}
                onValueChange={(value) => {
                  if (controlsDisabled) return;
                  void saveNotificationPreference({ turnCompletionNotifications: value as typeof preferences.turnCompletionNotifications });
                }}
              >
                {turnMode.choices().map(({ value, labelId }) => (
                  <option key={value} value={value}>{formatMessage({ id: labelId })}</option>
                ))}
              </SelectMenu>
            </div>
          </div>
          {([
            ["permissionNotifications", permissions],
            ["questionNotifications", questions],
            ["dotNotifications", dot],
          ] as const).map(([key, option]) => {
            const { settingId } = option;
            const label = translateSettingsOptionTitle(option, language);
            const description = translateSettingsOptionDescription(option, language);
            const checked = preferences[key] ?? true;
            return (
              <div className="settings-row" key={key} id={settingId}
                data-settings-search-entry={settingId} tabIndex={-1}>
                <div className="settings-row-copy">
                  <div className="settings-row-title">{label}</div>
                  <div className="settings-row-description">{description}</div>
                </div>
                <div className="settings-row-control">
                  <button
                    type="button"
                    className="settings-toggle"
                    role="switch"
                    aria-label={label}
                    aria-checked={checked}
                    data-active={checked}
                    disabled={controlsDisabled}
                    onClick={() => {
                      if (controlsDisabled) return;
                      void saveNotificationPreference({ [key]: !checked });
                    }}
                  >
                    <span />
                  </button>
                </div>
              </div>
            );
          })}
          <div className="settings-row" id={sound.settingId}
            data-settings-search-entry={sound.settingId} tabIndex={-1}>
            <div className="settings-row-copy">
              <div className="settings-row-title">{soundLabel}</div>
              <div className="settings-row-description">{translateSettingsOptionDescription(sound, language)}</div>
            </div>
            <div className="settings-row-control">
              <SelectMenu
                ariaLabel={soundLabel}
                itemRole="menuitem" sideOffset={5} popoverClassName="settings-notification-menu"
                menuMaxHeight="viewport"
                className="settings-select settings-select-regular"
                align="end"
                menuWidth={240}
                disabled={soundDisabled}
                loading={soundPending}
                value={typeof preferences.notificationSound === "object" ? "custom" : preferences.notificationSound}
                onValueChange={(value) => void setNotificationSound(value)}
              >
                {sound.choices(hostPlatform).map(({ value, labelId }) => (
                  <option key={value} value={value}>{formatMessage({ id: labelId })}</option>
                ))}
                {typeof preferences.notificationSound === "object" && (
                  <option value="custom">{preferences.notificationSound.name}</option>
                )}
                <option value="choose-custom">{formatMessage({ id: "notifications.sound.choose" })}</option>
              </SelectMenu>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
};
