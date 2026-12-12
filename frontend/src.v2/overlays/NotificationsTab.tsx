import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { SelectMenu } from "../components/SelectMenu";
import { desktop, isDesktop, MACOS_SYSTEM_NOTIFICATION_SOUNDS, type NotificationSound } from "../desktop/runtime";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { decodeNotificationSound, previewNotificationAudio } from "./notificationSoundImport";
import { pushToast } from "./ToastContainer";
import { DOT_NOTIFICATION_SETTING_ID, TURN_COMPLETION_NOTIFICATION_SETTING_ID } from "./settingsSearch";

type NotificationPermissionState = "enabled" | "disabled" | "not-determined" | null;

export const NotificationsTab = ({ active = true }: { active?: boolean }) => {
  const { t, locale } = useI18n();
  const pick = (zh: string, en: string) => (locale === "en-US" ? en : zh);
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
  const [permissionLoading, setPermissionLoading] = useState<boolean>(canQueryHostPermission);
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
    setPermissionLoading(true);
    try {
      const nextStatus = await fn();
      restorePermissionActionFocus.current = nextStatus !== "disabled" && nextStatus !== "not-determined"
        && document.activeElement === openSettingsActionRef.current;
      setHostPermissionStatus(nextStatus ?? null);
    } catch {
      // The source permission query keeps its last data on a failed refresh.
      // A transient host error must not clear an already denied permission.
    } finally {
      setPermissionLoading(false);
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
    return () => window.removeEventListener("focus", onFocus);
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

  const observeSoundPreview = (preview: Promise<boolean | void>, controller: AbortController) => {
    Promise.resolve(preview).then(
      (played) => {
        if (played === false && !controller.signal.aborted) pushToast(pick("无法播放声音预览", "Couldn't play the sound preview"), "error");
      },
      (reason) => {
        if (!controller.signal.aborted) {
          pushToast(reason instanceof Error ? reason.message : String(reason), "error");
        }
      },
    );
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
    soundSavingRef.current = true;
    setSoundSaving(true);
    try {
      let sound = preferences!.notificationSound;
      if (value === "choose-custom") {
        startSoundPreview("none", controller);
        try {
          const selected = await desktop()!.preferences.pickNotificationSound();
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
          pushToast(pick("无法导入此声音。请选择小于 30 秒和 10 MB 的 MP3、WAV、FLAC 或 Ogg 文件。", "Couldn't import this sound. Choose an MP3, WAV, FLAC, or Ogg file under 30 seconds and 10 MB"), "error");
          return;
        }
      } else {
        sound = value === "custom" ? sound : value as NotificationSound;
        startSoundPreview(sound, controller);
      }
      const saved = await update({ notificationSound: sound });
      if ((saved as unknown) === false) {
        controller.abort();
      }
    } catch {
      controller.abort();
      pushToast(pick("无法更改通知声音，请重试。", "Couldn't change the notification sound. Try again"), "error");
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
            <div className="settings-row settings-row-compact">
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
      {permissionDeniedOrPending && (
        <section className="settings-group" role="status">
          <div className="settings-card">
            <div className="settings-row settings-row-compact">
              <div className="settings-row-copy">
                <div className="settings-row-title">{t("系统通知权限未开启")}</div>
                <div className="settings-row-description">
                  {t("当前系统或应用上下文未授予通知权限，请在系统设置中开启通知以接收完成和审批提醒。")}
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
                  {t(isWindows ? "打开 Windows 设置" : "打开系统设置")}
                </button>
              </div>
            </div>
          </div>
        </section>
      )}
      <section className="settings-group">
        <h3 className="settings-group-title">{t("桌面通知")}</h3>
        <div className="settings-card">
          <div id={TURN_COMPLETION_NOTIFICATION_SETTING_ID} data-settings-search-entry={TURN_COMPLETION_NOTIFICATION_SETTING_ID}
            tabIndex={-1} className="settings-row settings-row-compact">
            <div className="settings-row-copy">
              <div className="settings-row-title">{t("轮次完成通知")}</div>
              <div className="settings-row-description">{t("设置 MiniCode 完成后何时提醒你")}</div>
            </div>
            <div className="settings-row-control">
              <SelectMenu
                ariaLabel={t("轮次完成通知")}
                id={turnCompletionTriggerId}
                className="settings-select settings-select-regular"
                align="end"
                menuWidth={240}
                disabled={controlsDisabled}
                value={preferences.turnCompletionNotifications}
                onValueChange={(value) => {
                  if (controlsDisabled) return;
                  void update({ turnCompletionNotifications: value as typeof preferences.turnCompletionNotifications });
                }}
              >
                <option value="never">{t("从不")}</option>
                <option value="onlyWhenUnfocused">{t("仅在应用未聚焦时")}</option>
                <option value="always">{t("始终")}</option>
              </SelectMenu>
            </div>
          </div>
          {([
            ["permissionNotifications", t("启用权限通知"), t("当对话中需要你批准时显示提醒")],
            ["questionNotifications", t("启用问题通知"), t("当对话中有人提问时显示提醒")],
          ] as const).map(([key, label, description]) => (
            <div className="settings-row settings-row-compact" key={key}>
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
                  aria-checked={preferences[key]}
                  data-active={preferences[key]}
                  disabled={controlsDisabled}
                  onClick={() => {
                    if (controlsDisabled) return;
                    void update({ [key]: !preferences[key] });
                  }}
                >
                  <span />
                </button>
              </div>
            </div>
          ))}
          <div className="settings-row settings-row-compact" id={DOT_NOTIFICATION_SETTING_ID}
            data-settings-search-entry={DOT_NOTIFICATION_SETTING_ID} tabIndex={-1}>
            <div className="settings-row-copy">
              <div className="settings-row-title">{pick("启用 dot 通知", "Enable dot notifications")}</div>
              <div className="settings-row-description">
                {pick("当 dot 向你发送消息或需要你提供意见时显示提醒", "Show alerts when a dot messages you or needs your input")}
              </div>
            </div>
            <div className="settings-row-control">
              <button
                type="button"
                className="settings-toggle"
                role="switch"
                aria-label={pick("启用 dot 通知", "Enable dot notifications")}
                aria-checked={preferences.dotNotifications ?? true}
                data-active={preferences.dotNotifications ?? true}
                disabled={controlsDisabled}
                onClick={() => {
                  if (controlsDisabled) return;
                  void update({ dotNotifications: !(preferences.dotNotifications ?? true) });
                }}
              >
                <span />
              </button>
            </div>
          </div>
          <div className="settings-row settings-row-compact">
            <div className="settings-row-copy">
              <div className="settings-row-title">{t("通知提示音")}</div>
              <div className="settings-row-description">{t("任务完成、请求权限和提问时的提示音")}</div>
            </div>
            <div className="settings-row-control">
              <SelectMenu
                ariaLabel={t("通知提示音")}
                className="settings-select settings-select-regular"
                align="end"
                menuWidth={240}
                disabled={soundDisabled}
                loading={soundPending}
                value={typeof preferences.notificationSound === "object" ? "custom" : preferences.notificationSound}
                onValueChange={(value) => void setNotificationSound(value)}
              >
                <option value="default">{t("默认")}</option>
                <option value="classic">{t("经典")}</option>
                <option value="none">{t("无")}</option>
                {hostPlatform === "darwin" && MACOS_SYSTEM_NOTIFICATION_SOUNDS.map((soundName) => (
                  <option key={soundName} value={soundName}>{soundName}</option>
                ))}
                {typeof preferences.notificationSound === "object" && (
                  <option value="custom">{preferences.notificationSound.name}</option>
                )}
                <option value="choose-custom">{t("选择自定义声音…")}</option>
              </SelectMenu>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
};
