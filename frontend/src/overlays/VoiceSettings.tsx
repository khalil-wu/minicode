import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Copy, Download, Info, MoreHorizontal, Play, Plus, Square, Trash2 } from "../lib/icons";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { DictationPreferencesPersistError, saveDictationPreferences } from "../lib/dictation-preferences";
import type { DictationPreferences } from "../lib/workbench-preferences";
import { buildVoiceLanguageOptions, createVoiceLanguageMatcher, normalizeVoiceLanguageSelection, voiceLanguageToPreferenceValue } from "../lib/voice-languages";
import { SelectMenu } from "../components/SelectMenu";
import { ContextMenu } from "../components/ContextMenu";
import { desktop, isDesktop, type DictationHotkeyState, type DictationSetupState } from "../desktop/runtime";
import { bindingFromElectronAccelerator, formatShortcutForDisplay, shortcutFromEvent, toElectronAccelerator } from "../lib/keyboard-shortcuts";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { isMacDesktop } from "../desktop/platform";
import { fetchVoiceService, fetchDictationRecordingAudio, listDictationRecordings, deleteDictationRecording, downloadDictationRecording, transcribeDictationRecording, type DictationRecording } from "../protocol/voice";
import { useVoiceService } from "../hooks/useVoiceService";
import { pushToast } from "./ToastContainer";
import { SettingsSourceIcon } from "./SettingsSourceIcon";
import { SettingsHotkeySourceIcon } from "./SettingsHotkeySourceIcon";
import { currentSettingsHost } from "../protocol/settings-host";
import { useSettingsHost } from "../hooks/useSettingsHost";
import { RemoteHostMismatchCard } from "./settings-shared";
import { availableVoice, fetchRealtimeVoiceCatalog, runtimeVoiceItems, readStoredRealtimeVoice, storeRealtimeVoice, type SelectedRealtimeVoiceCatalog } from "../composer/RealtimeVoiceOnboardingModal";
import { RealtimeVoicePickerDialog } from "./RealtimeVoicePickerDialog";
import { VOICE_SETTING_IDS } from "./settings-search";
import "./VoiceSettings.css";

const dictionaryPlaceholders = ["Jane Doe", "Acme Widget", "checkout-form.tsx", "useCartState"];

export function VoiceSettings({ active = true, recordingId, onShowAllRecordings, searchTarget }: { active?: boolean; recordingId?: string | null; onShowAllRecordings?: () => void; searchTarget?: string }) {
  const { t: tr, locale, formatMessage } = useI18n();
  const { hostId, selectedHost, selectHost } = useSettingsHost(active);
  const windowHost = currentSettingsHost();
  const hostMismatch = hostId !== windowHost.id;
  const effectiveActive = active && !hostMismatch;
  const settings = useAppStore((state) => state.workbenchPreferences);
  const setWorkbenchPreferences = useAppStore((state) => state.setWorkbenchPreferences);
  const voiceLanguages = useMemo(() => buildVoiceLanguageOptions(locale), [locale]);
  const voiceLanguageSearch = useMemo(() => ({
    placeholder: tr("搜索语言"),
    actionValue: "auto",
    matches: createVoiceLanguageMatcher(voiceLanguages),
  }), [tr, voiceLanguages]);
  const selectedVoiceLanguage = normalizeVoiceLanguageSelection(settings.speechLanguage);
  const hasSelectedVoiceLanguage = voiceLanguages.some((option) => option.code === selectedVoiceLanguage);
  const { preferences: desktopPrefs, update: updateDesktopPrefs } = useDesktopPreferences();
  const screenContextEnabled = desktopPrefs?.screenContextEnabled ?? true;
  const [savingScreenContext, setSavingScreenContext] = useState(false);
  const realtime = useAppStore((state) => state.runtimeCapabilities?.realtime);
  const voiceAvailable = realtime?.enabled && realtime.configured;
  const realtimeHotkeyErrorGeneric = formatMessage({
    id: "settings.general.realtimeVoiceHotkey.errorGeneric",
    defaultMessage: "Failed to update voice chat hotkey",
  });
  const desktopRealtimeHotkey = desktopPrefs ? (desktopPrefs.realtimeVoiceHotkey ?? null) : null;
  const realtimeHotkeyBinding = desktopPrefs
    ? bindingFromElectronAccelerator(desktopRealtimeHotkey)
    : settings.voiceRealtimeHotkey;
  useEffect(() => {
    if (!effectiveActive || !voiceAvailable) return undefined;
    const api = desktop()?.realtimeVoice;
    if (!api?.getHotkeyState) return undefined;
    let cancelled = false;
    void api.getHotkeyState().then((state) => {
      if (cancelled) return;
      setRealtimeHotkeyError(state?.accelerator && (!state.registered || state.error) ? realtimeHotkeyErrorGeneric : "");
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [effectiveActive, voiceAvailable, realtimeHotkeyErrorGeneric, desktopRealtimeHotkey]);
  const saveRealtimeHotkey = useCallback(async (combo: string) => {
    const next = combo.trim();
    setRealtimeHotkeyError("");
    const api = desktop()?.realtimeVoice;
    if (api?.setHotkey) {
      let accelerator: string | null = null;
      if (next) {
        accelerator = toElectronAccelerator(next);
        if (!accelerator) {
          setRealtimeHotkeyError(realtimeHotkeyErrorGeneric);
          pushToast(realtimeHotkeyErrorGeneric, "error");
          return;
        }
      }
      setSavingRealtimeHotkey(true);
      try {
        const state = await api.setHotkey({ accelerator });
        if (accelerator && (!state?.registered || state.error)) throw new Error(state?.error || "registration failed");
        setWorkbenchPreferences({ voiceRealtimeHotkey: next });
      } catch {
        setRealtimeHotkeyError(realtimeHotkeyErrorGeneric);
        pushToast(realtimeHotkeyErrorGeneric, "error");
      } finally {
        setSavingRealtimeHotkey(false);
      }
      return;
    }
    if (!setWorkbenchPreferences({ voiceRealtimeHotkey: next })) {
      setRealtimeHotkeyError(realtimeHotkeyErrorGeneric);
      pushToast(realtimeHotkeyErrorGeneric, "error");
    }
  }, [realtimeHotkeyErrorGeneric, setWorkbenchPreferences]);
  // Codex 766753.fa071afa4d.js Q / 86746.29b39dbf81.js: realtime voice picker row with
  // loading / loadError / retry states backed by the existing /api/settings/voices catalog.
  const [voiceCatalog, setVoiceCatalog] = useState<SelectedRealtimeVoiceCatalog | null>(null);
  const [voiceCatalogStatus, setVoiceCatalogStatus] = useState<"loading" | "ready" | "error">("loading");
  const [voiceCatalogRevision, setVoiceCatalogRevision] = useState(0);
  const [selectedVoice, setSelectedVoice] = useState(() => readStoredRealtimeVoice());
  const [voiceDialogOpen, setVoiceDialogOpen] = useState(false);
  useEffect(() => {
    if (!active || !voiceAvailable) setVoiceDialogOpen(false);
  }, [active, voiceAvailable]);
  useEffect(() => {
    if (!effectiveActive || !voiceAvailable) return undefined;
    const controller = new AbortController();
    setVoiceCatalogStatus("loading");
    setVoiceDialogOpen(false);
    setVoiceCatalog(null);
    void fetchRealtimeVoiceCatalog({
      voiceMode: "wingman",
      version: realtime?.version,
      spokenLanguage: settings.speechLanguage,
      signal: controller.signal,
      throwOnError: true,
    }).then((catalog) => {
      if (controller.signal.aborted) return;
      setVoiceCatalog(catalog);
      setVoiceCatalogStatus("ready");
      setSelectedVoice(readStoredRealtimeVoice());
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error && typeof error === "object" && "name" in error && (error as { name?: unknown }).name === "AbortError") return;
      setVoiceCatalogStatus("error");
    });
    return () => { controller.abort(); };
  }, [effectiveActive, voiceAvailable, settings.speechLanguage, voiceCatalogRevision, realtime?.version]);
  const realtimeVoiceItems = useMemo(() => voiceCatalog?.voices?.length
    ? voiceCatalog.voices : runtimeVoiceItems(realtime), [voiceCatalog, realtime]);
  const effectiveSelectedVoice = availableVoice(realtimeVoiceItems, selectedVoice, realtime?.defaultVoice, voiceCatalog?.effectiveVoiceSlug);
  const selectedVoiceItem = realtimeVoiceItems.find((item) => item.slug === effectiveSelectedVoice || item.id === effectiveSelectedVoice) ?? realtimeVoiceItems[0];
  const saveSelectedVoice = async (voice: string) => {
    storeRealtimeVoice(voice);
    setSelectedVoice(voice);
  };
  const update = (patch: Partial<DictationPreferences>) => {
    void saveDictationPreferences(patch).catch(reason => {
      if (!(reason instanceof DictationPreferencesPersistError && reason.alreadyNotified)) {
        pushToast(reason instanceof Error ? reason.message : String(reason), "error");
      }
    });
  };
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [speakers, setSpeakers] = useState<MediaDeviceInfo[]>([]);
  const [dictationSetup, setDictationSetup] = useState<DictationSetupState | null>(null);
  const [requestingInputMonitoring, setRequestingInputMonitoring] = useState(false);
  const [chimesMutedOverride, setChimesMutedOverride] = useState<boolean | null>(() => {
    try {
      const stored = window.localStorage.getItem("minicode.dictation.soundsMuted");
      return stored === "1" ? true : stored === "0" ? false : null;
    } catch {
      return null;
    }
  });
  const [duckingOverride, setDuckingOverride] = useState<boolean | null>(() => {
    try {
      const stored = window.localStorage.getItem("minicode.dictation.playbackDucking");
      return stored === "1" ? true : stored === "0" ? false : null;
    } catch {
      return null;
    }
  });
  const [capturingRealtimeHotkey, setCapturingRealtimeHotkey] = useState(false);
  const [realtimeHotkeyError, setRealtimeHotkeyError] = useState("");
  const [savingRealtimeHotkey, setSavingRealtimeHotkey] = useState(false);
  const [deviceError, setDeviceError] = useState("");
  const [devicesLoading, setDevicesLoading] = useState(true);
  const [devicesLoaded, setDevicesLoaded] = useState(false);
  const [microphoneAccessPending, setMicrophoneAccessPending] = useState(false);
  const [microphoneAccessError, setMicrophoneAccessError] = useState("");
  const { service, error: serviceError, refresh: refreshService } = useVoiceService(effectiveActive);
  const [history, setHistory] = useState<DictationRecording[]>([]);
  const historyHeading = useRef<HTMLHeadingElement>(null);
  const [historyError, setHistoryError] = useState("");
  const [playback, setPlayback] = useState<{ id: string; loading: boolean } | null>(null);
  const playbackOwner = useRef<{ id: string; controller: AbortController; audio?: HTMLAudioElement; url?: string } | null>(null);
  const stopPlayback = useCallback(() => {
    const owner = playbackOwner.current;
    playbackOwner.current = null;
    owner?.controller.abort();
    if (owner?.audio) { owner.audio.onended = null; owner.audio.onerror = null; owner.audio.pause(); owner.audio.removeAttribute("src"); }
    if (owner?.url) URL.revokeObjectURL(owner.url);
    setPlayback(null);
  }, []);
  useEffect(() => () => stopPlayback(), [active, recordingId, stopPlayback]);
  const playRecording = async (record: DictationRecording) => {
    if (!active) return;
    const wasPlaying = playbackOwner.current?.id === record.id;
    stopPlayback();
    if (wasPlaying) return;
    const owner = { id: record.id, controller: new AbortController() } as NonNullable<typeof playbackOwner.current>;
    playbackOwner.current = owner;
    setPlayback({ id: record.id, loading: true });
    const failed = () => {
      if (playbackOwner.current !== owner) return;
      stopPlayback();
      pushToast(formatMessage({ id: "settings.voice.recording.playbackError" }), "error");
    };
    try {
      const bytes = await fetchDictationRecordingAudio(record.id, owner.controller.signal);
      if (playbackOwner.current !== owner) return;
      owner.url = URL.createObjectURL(bytes);
      owner.audio = new Audio(owner.url);
      owner.audio.onended = () => { if (playbackOwner.current === owner) stopPlayback(); };
      owner.audio.onerror = failed;
      await owner.audio.play();
      if (playbackOwner.current === owner) setPlayback({ id: record.id, loading: false });
    } catch { failed(); }
  };
  const visibleHistory = recordingId ? history.filter(record => record.id === recordingId) : history.slice(0, 20);
  const recordingTimestamp = (record: DictationRecording) => new Date(record.created_at * 1000).toLocaleString(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const [revision, setRevision] = useState(0);
  const [native, setNative] = useState<DictationHotkeyState | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const togglePanelId = useId();
  const searchingToggle = searchTarget === "单击听写快捷键";
  const showAdvancedControl = !native?.toggleHotkey && !searchingToggle;
  const showToggle = !showAdvancedControl || advanced;
  const [busy, setBusy] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ record: DictationRecording; anchor: HTMLButtonElement } | null>(null);
  const [dictionaryDraft, setDictionaryDraft] = useState<string[] | null>(null);
  const [dictionaryError, setDictionaryError] = useState("");
  const entryRefs = useRef<Array<HTMLInputElement | null>>([]);
  const focusingNewEntry = useRef(false);
  const dictionary = dictionaryDraft ?? (settings.dictationDictionary.length ? settings.dictationDictionary : [""]);
  const changed = () => setRevision(value => value + 1);
  const microphoneSupported = Boolean(navigator.mediaDevices?.enumerateDevices);
  const defaultMicrophone = devices.find(device => device.deviceId === "default");
  const microphones = devices.filter(device => device.deviceId !== "default");
  // Match Codex 86746.29b39dbf81.js qNoS.G: skip "default" and "communications" aliases.
  const matchedDefaultMicrophone = defaultMicrophone?.groupId
    ? microphones.find(device => device.deviceId !== "communications" && device.groupId && device.groupId === defaultMicrophone.groupId && device.label.trim())
    : undefined;
  const defaultMicrophoneName = (matchedDefaultMicrophone?.label ?? defaultMicrophone?.label?.replace(/^(?:Default|默认)\s*[-—]\s*/i, "") ?? "").trim();
  const selectedMicrophone = devices.find(device => device.deviceId === settings.microphoneId);
  const microphoneLabel = settings.microphoneId && !selectedMicrophone ? tr(devices.length === 0 ? "已选择的麦克风" : "不可用的麦克风") : undefined;
  const microphoneDescription = !settings.microphoneId && defaultMicrophoneName ? defaultMicrophoneName : undefined;
  const microphoneLoading = devicesLoading || microphoneAccessPending;
  const microphoneError = microphoneAccessError || deviceError;
  const mountedRef = useRef(true);
  const activeRef = useRef(effectiveActive);
  activeRef.current = effectiveActive;
  const deviceRequestSeq = useRef(0);
  const accessRequestSeq = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      deviceRequestSeq.current += 1;
      accessRequestSeq.current += 1;
    };
  }, []);
  useEffect(() => {
    if (!effectiveActive) {
      deviceRequestSeq.current += 1;
      accessRequestSeq.current += 1;
      setDevicesLoading(false);
      setMicrophoneAccessPending(false);
    }
  }, [effectiveActive]);
  const refreshMicrophones = useCallback(async () => {
    const requestId = ++deviceRequestSeq.current;
    setDevicesLoading(true); setDeviceError("");
    try {
      const items = await navigator.mediaDevices.enumerateDevices();
      if (!mountedRef.current || !activeRef.current || deviceRequestSeq.current !== requestId) return;
      setDevices(items.filter(device => device.kind === "audioinput" && device.deviceId.length > 0));
      setSpeakers(items.filter(device => device.kind === "audiooutput" && device.deviceId.length > 0));
      setDevicesLoaded(true);
    } catch (reason) {
      if (!mountedRef.current || !activeRef.current || deviceRequestSeq.current !== requestId) return;
      setDeviceError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (mountedRef.current && deviceRequestSeq.current === requestId) setDevicesLoading(false);
    }
  }, []);
  const requestMicrophoneAccess = async () => {
    const accessId = ++accessRequestSeq.current;
    setMicrophoneAccessPending(true); setMicrophoneAccessError("");
    let stream: MediaStream | undefined;
    try {
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
      catch (reason) {
        if (mountedRef.current && activeRef.current && accessRequestSeq.current === accessId) {
          setMicrophoneAccessError(reason instanceof Error ? reason.message : String(reason));
        }
      }
      if (mountedRef.current && activeRef.current && accessRequestSeq.current === accessId) {
        await refreshMicrophones();
      }
    } finally {
      stream?.getTracks().forEach(track => track.stop());
      if (mountedRef.current && accessRequestSeq.current === accessId) {
        setMicrophoneAccessPending(false);
      }
    }
  };

  useEffect(() => { if (!effectiveActive) setMenu(null); }, [effectiveActive]);
  useEffect(() => {
    if (!effectiveActive) return;
    const native = desktop()?.dictation;
    if (!native) return;
    let cancelled = false;
    const stop = native.onState(value => { if (!cancelled) setNative(value); });
    void native.get().then(value => { if (!cancelled) setNative(value); }).catch(reason => {
      if (!cancelled) setNative({ available: false, holdHotkey: "", toggleHotkey: "", error: reason instanceof Error ? reason.message : String(reason) });
    });
    if (typeof native.getSetup === "function") {
      void native.getSetup().then(setup => { if (!cancelled) setDictationSetup(setup); }).catch(() => {});
    }
    return () => { cancelled = true; stop(); };
  }, [effectiveActive]);
  useEffect(() => {
    if (!effectiveActive) return;
    const controller = new AbortController();
    setHistoryError("");
    void listDictationRecordings(controller.signal).then(value => { if (!controller.signal.aborted) setHistory(value); })
      .catch(reason => { if (!controller.signal.aborted) setHistoryError(reason instanceof Error ? reason.message : String(reason)); });
    window.addEventListener("dictation:history-changed", changed);
    window.addEventListener("focus", changed);
    return () => { controller.abort(); window.removeEventListener("dictation:history-changed", changed); window.removeEventListener("focus", changed); };
  }, [effectiveActive, revision]);
  useEffect(() => {
    if (!effectiveActive || !microphoneSupported) return;
    const refresh = () => { void refreshMicrophones(); };
    refresh(); navigator.mediaDevices.addEventListener("devicechange", refresh);
    return () => navigator.mediaDevices.removeEventListener("devicechange", refresh);
  }, [effectiveActive, microphoneSupported, refreshMicrophones]);

  const runAction = async (record: DictationRecording, action: "copy" | "download" | "retry" | "delete") => {
    setBusy(record.id);
    try {
      if (action === "copy") await navigator.clipboard.writeText(record.text);
      else if (action === "download") await downloadDictationRecording(record);
      else if (action === "delete") { if (playbackOwner.current?.id === record.id) stopPlayback(); await deleteDictationRecording(record.id); }
      else {
        const configured = await fetchVoiceService(settings.speechProvider, settings.speechModel);
        if (!settings.speechEnabled || !configured.can_attempt) throw new Error(configured.reason);
        await transcribeDictationRecording(record.id, configured, settings.speechModel, settings.dictationDictionary);
      }
    } catch (reason) { pushToast(reason instanceof Error ? reason.message : String(reason), "error"); }
    finally { setBusy(null); if (action !== "copy") changed(); }
  };
  const saveDictionary = async (entries: string[]) => {
    const nextDraft = entries.length ? entries : [""];
    setDictionaryDraft(nextDraft);
    try {
      await saveDictationPreferences({ dictationDictionary: nextDraft.map(value => value.trim()).filter(Boolean) });
      setDictionaryError("");
      setDictionaryDraft(current => current === nextDraft ? null : current);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setDictionaryError(message);
      if (!(reason instanceof DictationPreferencesPersistError && reason.alreadyNotified)) {
        pushToast(message, "error");
      }
    }
  };
  const addEntry = (index: number) => {
    const next = [...dictionary.slice(0, index), "", ...dictionary.slice(index)];
    setDictionaryDraft(next);
    // Codex 766753 (ti) moves focus on the next frame for both insertion paths.
    // Committing during that focus transfer would trim away the new empty row.
    requestAnimationFrame(() => {
      focusingNewEntry.current = true;
      try { entryRefs.current[index]?.focus(); }
      finally { focusingNewEntry.current = false; }
    });
  };
  if (hostMismatch && selectedHost) {
    return (
      <RemoteHostMismatchCard
        selectedHost={selectedHost}
        windowHost={windowHost}
        locale={locale}
        sectionLabel={tr("语音设置")}
        onSelectHost={selectHost}
      />
    );
  }
  const defaultSpeaker = speakers.find(device => device.deviceId === "default");
  const speakerOptions = speakers.filter(device => device.deviceId !== "default");
  const matchedDefaultSpeaker = defaultSpeaker?.groupId
    ? speakerOptions.find(device => device.deviceId !== "communications" && device.groupId && device.groupId === defaultSpeaker.groupId && device.label.trim())
    : undefined;
  const defaultSpeakerName = (matchedDefaultSpeaker?.label ?? defaultSpeaker?.label?.replace(/^(?:Default|默认)\s*[-—]\s*/i, "") ?? "").trim();
  // Match Codex 86746.29b39dbf81.js M(e) + zh-CN.keys audioDevices state copy.
  const selectedSpeaker = speakerOptions.find(device => device.deviceId === settings.voiceOutputDeviceId);
  const speakerPendingOrError = Boolean(settings.voiceOutputDeviceId && !selectedSpeaker && (!devicesLoaded || deviceError));
  const speakerUnavailable = Boolean(settings.voiceOutputDeviceId && !selectedSpeaker && devicesLoaded && !deviceError);
  const speakerLabel = speakerPendingOrError
    ? tr("已选择的扬声器")
    : speakerUnavailable
      ? tr("系统默认")
      : undefined;
  const speakerDescription = (!settings.voiceOutputDeviceId || speakerUnavailable) && defaultSpeakerName ? defaultSpeakerName : undefined;
  const speakerStatus = deviceError
    ? tr("未能加载音频设备。")
    : speakerUnavailable
      ? tr("你选择的设备不可用。语音功能将尝试使用系统默认设备。")
      : undefined;
  const playbackDuckingEnabled = duckingOverride ?? settings.voicePlaybackDucking;
  const dictationChimesEnabled = chimesMutedOverride !== null ? !chimesMutedOverride : settings.voiceDictationChimes;
  const playbackDuckingOnMac = isMacDesktop();
  const playbackDuckingLabel = playbackDuckingOnMac
    ? formatMessage({ id: "settings.voice.dictationPlaybackDucking.macPauseLabel", defaultMessage: "Pause playback while using dictation" })
    : formatMessage({ id: "settings.voice.dictationPlaybackDucking.label" });
  const playbackDuckingDescription = playbackDuckingOnMac
    ? formatMessage({ id: "settings.voice.dictationPlaybackDucking.macPauseDescription", defaultMessage: "Pause Spotify or Apple Music while dictating in the composer" })
    : formatMessage({ id: "settings.voice.dictationPlaybackDucking.description" });
  const togglePlaybackDucking = () => {
    const next = !playbackDuckingEnabled;
    if (setWorkbenchPreferences({ voicePlaybackDucking: next }) === false) {
      pushToast(formatMessage({ id: "settings.voice.dictationPlaybackDucking.saveError", defaultMessage: "Could not save audio lowering preference" }), "error");
      return;
    }
    setDuckingOverride(next);
    try { window.localStorage.setItem("minicode.dictation.playbackDucking", next ? "1" : "0"); } catch {}
  };
  const toggleDictationChimes = () => {
    const next = !dictationChimesEnabled;
    setChimesMutedOverride(!next);
    setWorkbenchPreferences({ voiceDictationChimes: next });
    try { window.localStorage.setItem("minicode.dictation.soundsMuted", next ? "0" : "1"); } catch {}
    window.dispatchEvent(new CustomEvent("dictation:sounds-muted-changed", { detail: { muted: !next } }));
  };
  const requestInputMonitoringPermission = async () => {
    const api = desktop()?.dictation;
    if (!api) return;
    setRequestingInputMonitoring(true);
    try {
      await api.requestPermission("inputMonitoring");
      if (typeof api.getSetup === "function") {
        setDictationSetup(await api.getSetup());
      }
    } catch (reason) {
      pushToast(reason instanceof Error ? reason.message : String(reason), "error");
    } finally {
      setRequestingInputMonitoring(false);
    }
  };

  return <><div className="voice-settings-page">
    <section className="settings-group"><h3 className="settings-group-title">{tr("常规")}</h3><div className="settings-card">
      <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{tr("麦克风")}</div><div className="settings-row-description">{tr(microphoneSupported ? "用于语音聊天和听写" : "此设备不支持选择麦克风。")}</div></div>
        <div className="settings-row-control voice-settings-device"><SelectMenu ariaLabel={tr("麦克风设备")} className="settings-select" popoverClassName="voice-settings-device-popover" align="end" menuWidth={240} value={settings.microphoneId} selectedLabel={microphoneLabel} selectedDescription={microphoneDescription} optionDescriptions={defaultMicrophoneName ? { "": defaultMicrophoneName } : undefined} disabled={!microphoneSupported || !active} onValueChange={value => update({ microphoneId: value })}
          onOpen={active ? () => void requestMicrophoneAccess() : undefined}
          status={microphoneLoading ? <div className="voice-microphone-message voice-microphone-loading" role="status"><span className="settings-refresh-spinner"><SettingsSourceIcon icon="spinner" size={12} /></span>{tr("正在加载麦克风")}</div>
            : microphoneError ? <div className="voice-microphone-message voice-microphone-error" role="alert"><span>{tr("无法加载麦克风")}</span><span>{microphoneError}</span></div>
              : devices.length === 0 ? <div className="voice-microphone-message" role="status">{tr("未找到麦克风")}</div> : null}>
          <option value="">{tr("系统默认")}</option>
          {microphones.length > 0 && <hr />}
          {microphones.map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || tr("麦克风 {v0}", { v0: index + 1 })}</option>)}
        </SelectMenu></div></div>
      <div className="settings-row" data-settings-anchor="voice-language">
        <div className="settings-row-copy">
          <div className="settings-row-title" aria-label={tr("听写语言")}>{tr("语言")}</div>
          <div className="settings-row-description">{tr("选择你说话时使用的语言，或让 MiniCode 自动识别")}</div>
        </div>
        <SelectMenu
          ariaLabel={tr("语音语言")}
          className="settings-select"
          align="end"
          menuWidth={240}
          menuMaxHeight={280}
          search={voiceLanguageSearch}
          disabled={!active}
          value={selectedVoiceLanguage}
          onValueChange={value => update({ speechLanguage: voiceLanguageToPreferenceValue(value) })}
        >
          {voiceLanguages.map((option) => (
            <option key={option.code} value={option.code}>{option.label}</option>
          ))}
          {!hasSelectedVoiceLanguage && (
            <option value={selectedVoiceLanguage}>{selectedVoiceLanguage}</option>
          )}
        </SelectMenu>
      </div>
    </div></section>
    <section className="settings-group" aria-label={formatMessage({ id: "settings.general.realtimeVoice" })}>
      <h3 className="settings-group-title">{formatMessage({ id: "settings.general.realtimeVoice" })}</h3>
      <div className="settings-card">
        {voiceAvailable ? (
          <div
            className="settings-row"
            id={VOICE_SETTING_IDS.realtimeVoice}
            data-settings-search-entry={VOICE_SETTING_IDS.realtimeVoice}
            tabIndex={-1}
            data-voice-realtime-voice="true"
          >
            <div className="settings-row-copy">
              <div className="settings-row-title">{formatMessage({ id: "settings.general.realtimeVoice.voice.label", defaultMessage: "Voice" })}</div>
              <div className="settings-row-description">
                {formatMessage({ id: "settings.general.realtimeVoice.voice.description", defaultMessage: "Choose the voice for new voice chats" })}
                {voiceCatalogStatus === "error" && (
                  <>
                    {" "}
                    <span role="alert" data-testid="voice-realtime-load-error" style={{ color: "var(--color-text-danger)" }}>
                      {formatMessage({ id: "settings.general.realtimeVoice.loadError", defaultMessage: "Unable to load voice settings" })}
                    </span>
                  </>
                )}
              </div>
            </div>
            <div className="settings-row-control">
              {voiceCatalogStatus === "error" ? (
                <button
                  type="button"
                  className="settings-action-button"
                  data-testid="voice-realtime-retry"
                  disabled={!active}
                  onClick={() => setVoiceCatalogRevision((value) => value + 1)}
                >
                  {formatMessage({ id: "settings.general.realtimeVoice.retry", defaultMessage: "Retry" })}
                </button>
              ) : (
                <button
                  type="button"
                  className="settings-action-button"
                  data-testid="voice-realtime-voice-choose"
                  aria-haspopup="dialog"
                  disabled={!active || voiceCatalogStatus === "loading"}
                  onClick={() => setVoiceDialogOpen(true)}
                >
                  {voiceCatalogStatus === "loading"
                    ? formatMessage({ id: "settings.general.realtimeVoice.loading", defaultMessage: "Loading…" })
                    : (selectedVoiceItem?.name ?? selectedVoiceItem?.label ?? "")}
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">{formatMessage({ id: "settings.general.realtimeVoice.unavailable.label" })}</div>
              <div className="settings-row-description">{formatMessage({ id: "settings.general.realtimeVoice.unavailable.description" })}</div>
            </div>
          </div>
        )}
        {voiceAvailable && isDesktop() && (
          <div
            className="settings-row"
            data-voice-screen-context="true"
            id={VOICE_SETTING_IDS.screenContext}
            data-settings-search-entry={VOICE_SETTING_IDS.screenContext}
            tabIndex={-1}
          >
            <div className="settings-row-copy">
              <div className="settings-row-title">{formatMessage({ id: "settings.general.realtimeVoiceScreenContext.label", defaultMessage: "Screen context" })}</div>
              <div className="settings-row-description">
                {formatMessage({ id: "settings.general.realtimeVoiceScreenContext.description", defaultMessage: "Let ChatGPT see the app you’re using when you refer to what’s on screen. macOS asks for permission the first time ChatGPT needs access." })}
              </div>
            </div>
            <div className="settings-row-control">
              <button
                type="button"
                className="settings-toggle"
                role="switch"
                aria-label={formatMessage({ id: "settings.general.realtimeVoiceScreenContext.ariaLabel", defaultMessage: "Enable screen context for voice chat" })}
                aria-checked={screenContextEnabled}
                data-active={screenContextEnabled}
                disabled={!active || savingScreenContext}
                onClick={async () => {
                  setSavingScreenContext(true);
                  try {
                    const next = !screenContextEnabled;
                    await updateDesktopPrefs({ screenContextEnabled: next });
                    setWorkbenchPreferences({ voiceRealtimeScreenContext: next });
                  } catch (reason) {
                    pushToast(reason instanceof Error ? reason.message : String(reason), "error");
                  } finally {
                    setSavingScreenContext(false);
                  }
                }}
              >
                <span />
              </button>
            </div>
          </div>
        )}
        {voiceAvailable && <div
          className="settings-row"
          data-voice-realtime-hotkey="true"
          id={VOICE_SETTING_IDS.realtimeHotkey}
          data-settings-search-entry={VOICE_SETTING_IDS.realtimeHotkey}
          tabIndex={-1}
        >
          <div className="settings-row-copy">
            <div className="settings-row-title">{formatMessage({ id: "settings.general.realtimeVoiceHotkey.label" })}</div>
            <div className="settings-row-description">{formatMessage({ id: "settings.general.realtimeVoiceHotkey.description" })}</div>
            {realtimeHotkeyError && (
              <div
                className="settings-row-description"
                role="alert"
                data-testid="voice-realtime-hotkey-error"
                style={{ color: "var(--color-text-danger)" }}
              >
                {realtimeHotkeyError}
              </div>
            )}
          </div>
          <div className="settings-row-control" style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input
              type="text"
              readOnly
              data-testid="voice-realtime-hotkey-input"
              aria-label={formatMessage({ id: "settings.general.realtimeVoiceHotkey.captureAriaLabel" })}
              aria-invalid={realtimeHotkeyError ? "true" : undefined}
              className="voice-shortcut-capture-input"
              value={capturingRealtimeHotkey
                ? tr("按下快捷键")
                : (realtimeHotkeyBinding ? formatShortcutForDisplay(realtimeHotkeyBinding) : formatMessage({ id: "settings.general.realtimeVoiceHotkey.off", defaultMessage: "Off" }))}
              disabled={!active || savingRealtimeHotkey}
              onFocus={() => setCapturingRealtimeHotkey(true)}
              onBlur={() => setCapturingRealtimeHotkey(false)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                event.stopPropagation();
                if (event.key === "Escape") {
                  setCapturingRealtimeHotkey(false);
                  event.currentTarget.blur();
                  return;
                }
                if ((event.key === "Backspace" || event.key === "Delete") && !event.ctrlKey && !event.metaKey && !event.altKey) {
                  void saveRealtimeHotkey("");
                  setCapturingRealtimeHotkey(false);
                  return;
                }
                const combo = shortcutFromEvent(event.nativeEvent);
                if (combo) {
                  void saveRealtimeHotkey(combo);
                  setCapturingRealtimeHotkey(false);
                }
              }}
            />
            {realtimeHotkeyBinding && (
              <button
                type="button"
                className="settings-icon-button"
                data-testid="voice-realtime-hotkey-clear"
                aria-label={tr("清除快捷键")}
                disabled={!active || savingRealtimeHotkey}
                onClick={() => void saveRealtimeHotkey("")}
              >
                <SettingsHotkeySourceIcon icon="trash" />
              </button>
            )}
          </div>
        </div>}
      </div>
    </section>
    <section className="settings-group"><h3 className="settings-group-title">{tr("听写")}</h3><div className="settings-card">
      <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{tr(isMacDesktop() && native?.available ? "在其他应用中使用语音输入" : "听写")}</div>
        <div className="settings-row-description">{isMacDesktop() && native?.available ? tr("试用语音输入功能并设置相关权限，以便在其他应用中使用。") : settings.speechEnabled && service?.can_attempt ? tr("录音转成草稿，发送前可以继续编辑。") : tr("在提供商设置中填写音频转录模型以使用听写。")}</div></div>
        {isMacDesktop() && native?.available && <button type="button" className="settings-action-button" onClick={() => void desktop()!.dictation!.openSetup().catch(reason => pushToast(reason instanceof Error ? reason.message : String(reason), "error"))}>{tr("设置")}</button>}
      </div>
      {serviceError && <div className="voice-settings-observation"><p role="alert">{serviceError}</p><button type="button" className="settings-action-button" onClick={refreshService}>{tr("重试")}</button></div>}
      {native?.available && <>
        <DictationShortcut mode="hold" active={active} state={native} onState={setNative} />
        <div className="voice-advanced-disclosure">
          {showAdvancedControl && (
            <div className="settings-row settings-row-compact voice-advanced-row">
              <button type="button" className="voice-advanced-toggle" aria-expanded={advanced} aria-controls={togglePanelId} onClick={() => setAdvanced(open => !open)}>
                {advanced ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
                <span>{tr("高级")}</span>
              </button>
            </div>
          )}
          <div id={togglePanelId} className="voice-advanced-panel" hidden={!showToggle}>
            {showToggle && <DictationShortcut mode="toggle" active={active && showToggle} state={native} onState={setNative} />}
          </div>
        </div>
      </>}
      {native?.error && (!native.available && /^spawn .+ ENOENT$/.test(native.error)
        ? <div className="settings-row" role="status"><div className="settings-row-description">{tr("此应用当前无法使用全局听写。")}</div></div>
        : <p className="voice-settings-error" role="alert">{native.error}</p>)}
      {dictationSetup?.supported && dictationSetup.inputMonitoring !== "granted" && (
        <div className="voice-realtime-card" data-testid="voice-input-monitoring-card" role="status">
          <Info size={16} aria-hidden="true" />
          <div className="voice-realtime-copy" style={{ flex: 1 }}>
            <div className="settings-row-title">{tr("需要输入监控权限")}</div>
            <div className="settings-row-description">
              {tr("当前状态：{status}。授予输入监控权限后，全局听写快捷键可在任意应用中触发。", { status: dictationSetup.inputMonitoring })}
            </div>
          </div>
          <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              className="settings-action-button"
              data-testid="voice-request-input-monitoring"
              disabled={!active || requestingInputMonitoring}
              onClick={() => void requestInputMonitoringPermission()}
            >
              {tr("授予权限")}
            </button>
            <button
              type="button"
              className="settings-action-button"
              data-testid="voice-open-setup"
              disabled={!active}
              onClick={() => void desktop()?.dictation?.openSetup().catch(reason => pushToast(reason instanceof Error ? reason.message : String(reason), "error"))}
            >
              {tr("打开设置向导")}
            </button>
          </div>
        </div>
      )}
      <div className="settings-row" id="voice-live-transcription" data-settings-search-entry="voice-live-transcription" tabIndex={-1}>
        <div className="settings-row-copy">
          <div className="settings-row-title">{formatMessage({ id: "settings.voice.alwaysShowLiveTranscription.label" })}</div>
          <div className="settings-row-description">{formatMessage({ id: "settings.voice.alwaysShowLiveTranscription.help" })}</div>
        </div>
        <div className="settings-row-control">
          <button
            type="button"
            className="settings-toggle"
            role="switch"
            aria-label={formatMessage({ id: "settings.voice.alwaysShowLiveTranscription.toggleLabel" })}
            aria-checked={settings.voiceAlwaysLiveTranscribe}
            data-active={settings.voiceAlwaysLiveTranscribe}
            data-testid="voice-always-live-transcribe-toggle"
            disabled={!active}
            onClick={() => setWorkbenchPreferences({ voiceAlwaysLiveTranscribe: !settings.voiceAlwaysLiveTranscribe })}
          >
            <span />
          </button>
        </div>
      </div>
      <div className="settings-row" id={VOICE_SETTING_IDS.playbackDucking} data-settings-search-entry={VOICE_SETTING_IDS.playbackDucking} tabIndex={-1}>
        <div className="settings-row-copy">
          <div className="settings-row-title">{playbackDuckingLabel}</div>
          <div className="settings-row-description">{playbackDuckingDescription}</div>
        </div>
        <div className="settings-row-control">
          <button
            type="button"
            className="settings-toggle"
            role="switch"
            aria-label={playbackDuckingLabel}
            aria-checked={playbackDuckingEnabled}
            data-active={playbackDuckingEnabled}
            data-testid="voice-playback-ducking-toggle"
            disabled={!active}
            onClick={togglePlaybackDucking}
          >
            <span />
          </button>
        </div>
      </div>
      <div className="settings-row" id="voice-dictation-sounds" data-settings-search-entry="voice-dictation-sounds" tabIndex={-1}>
        <div className="settings-row-copy">
          <div className="settings-row-title">{formatMessage({ id: "settings.voice.dictation.startStopSounds" })}</div>
        </div>
        <div className="settings-row-control">
          <button
            type="button"
            className="settings-toggle"
            role="switch"
            aria-label={formatMessage({ id: "settings.voice.dictationSounds.toggleLabel" })}
            aria-checked={dictationChimesEnabled}
            data-active={dictationChimesEnabled}
            data-testid="voice-dictation-chimes-toggle"
            disabled={!active}
            onClick={toggleDictationChimes}
          >
            <span />
          </button>
        </div>
      </div>
    </div></section>
    <section className="settings-group">
      <div className="settings-section-heading">
        <h2 ref={historyHeading} tabIndex={-1} className="settings-section-title voice-history-title">{tr("最近录音")}</h2>
        <p className="settings-section-description">{history.length === 0 ? formatMessage({ id: "settings.voice.dictation.noRecordings" }) : tr("此设备上最近的 20 条录音")}</p>
      </div>
      <div className="settings-card">
        {historyError && <div className="voice-settings-observation"><p role="alert">{historyError}</p><button type="button" className="settings-action-button" onClick={changed}>{tr("重试")}</button></div>}
        {visibleHistory.map(record => <div key={record.id} className="voice-history-row" data-selected={record.id === recordingId}>
          <div className="voice-history-copy"><span className="voice-history-transcript">{record.text || (record.status === "cancelled" ? tr("录音已取消") : record.status === "interrupted" ? tr("录音已中断") : tr("录音已保存"))}</span>
            <time className="voice-history-time" dateTime={new Date(record.created_at * 1000).toISOString()}>{recordingTimestamp(record)}</time>
            {record.error && <p className="voice-recording-error">{record.error}</p>}</div>
          <div className="voice-history-actions">
            <button type="button" className="settings-icon-button" aria-pressed={playback?.id === record.id} aria-busy={playback?.id === record.id && playback.loading}
              aria-label={formatMessage({ id: "settings.voice.recording.playback" }, { active: String(playback?.id === record.id), timestamp: recordingTimestamp(record) })}
              disabled={!active} onClick={() => void playRecording(record)}>{playback?.id === record.id ? <Square size={16} /> : <Play size={16} />}</button>
            {record.text && <button type="button" className="settings-icon-button" aria-label={tr("复制听写文本")} title={tr("复制听写文本")} disabled={busy !== null} onClick={() => void runAction(record, "copy")}><Copy size={16} /></button>}
            {!record.text && settings.speechEnabled && service?.can_attempt && <button type="button" className="settings-action-button" aria-label={tr("重新转录")} aria-busy={busy === record.id} disabled={busy !== null} onClick={() => void runAction(record, "retry")}>{busy === record.id && <span className="settings-refresh-spinner" role="status" aria-label={tr("正在处理录音")}><SettingsSourceIcon icon="spinner" size={12} /></span>}{tr("重试")}</button>}
            <button type="button" className="settings-icon-button" aria-label={tr("录音操作")} disabled={busy !== null} onClick={event => setMenu({ record, anchor: event.currentTarget })}><MoreHorizontal size={16} /></button>
          </div>
        </div>)}
        {recordingId && <div className="voice-history-show-all"><button type="button" className="settings-action-button" disabled={!active} onClick={event => {
          historyHeading.current?.focus({ preventScroll: event.detail > 0 });
          onShowAllRecordings?.();
        }}>{formatMessage({ id: "settings.voice.allRecordings" })}</button></div>}
      </div>
    </section>
    <section className="settings-group"><div className="settings-card">
      <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{tr("听写词典")}</div><div className="settings-row-description">{tr("听写应能识别的词语或短语")}</div></div>
        <button type="button" className="settings-action-button" onMouseDown={event => event.preventDefault()} onClick={() => addEntry(dictionary.length)}><Plus size={14} />{tr("添加条目")}</button></div>
      {dictionaryError && <div className="voice-settings-observation"><p role="alert">{dictionaryError}</p><button type="button" className="settings-action-button" onClick={() => void saveDictionary(dictionary)}>{tr("重试")}</button></div>}
      {dictionary.map((value, index) => <div className="voice-dictionary-entry" key={index}>
        <input ref={element => { entryRefs.current[index] = element; }} aria-label={tr("词典条目 {v0}", { v0: index + 1 })} value={value} placeholder={dictionaryPlaceholders[index] ?? dictionaryPlaceholders[0]}
          onChange={event => { const entries = [...dictionary]; entries[index] = event.target.value; setDictionaryDraft(entries); }}
          onBlur={() => { if (!focusingNewEntry.current) void saveDictionary(dictionary); }}
          onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); addEntry(index + 1); } }} />
        <button type="button" className="settings-icon-button" aria-label={tr("移除词典条目 {v0}", { v0: index + 1 })} disabled={dictionary.length === 1 && !value}
          onMouseDown={event => event.preventDefault()} onClick={() => saveDictionary(dictionary.filter((_, entryIndex) => entryIndex !== index))}><SettingsHotkeySourceIcon icon="trash" /></button>
      </div>)}
    </div></section>
    <section className="settings-group"><h3 className="settings-group-title">{tr("音频")}</h3><div className="settings-card">
      <div className="settings-row" id="voice-audio-output" data-settings-search-entry="voice-audio-output" tabIndex={-1}>
        <div className="settings-row-copy">
          <div className="settings-row-title">{tr("输出扬声器")}</div>
          <div className="settings-row-description">
            {speakerStatus
              ? <span role="status">{speakerStatus}</span>
              : tr("选择用于语音播报与实时语音的输出设备。")}
          </div>
        </div>
        <div className="settings-row-control voice-settings-device">
          <SelectMenu
            ariaLabel={tr("输出扬声器")}
            className="settings-select"
            popoverClassName="voice-settings-device-popover"
            align="end"
            menuWidth={240}
            value={settings.voiceOutputDeviceId}
            selectedLabel={speakerLabel}
            selectedDescription={speakerDescription}
            optionDescriptions={defaultSpeakerName ? { "": defaultSpeakerName } : undefined}
            disabled={!microphoneSupported || !active}
            onValueChange={value => setWorkbenchPreferences({ voiceOutputDeviceId: value })}
          >
            <option value="">{tr("系统默认")}</option>
            {speakerOptions.length > 0 && <hr />}
            {speakerOptions.map((device, index) => (
              <option key={device.deviceId} value={device.deviceId}>
                {device.label || formatMessage({ id: "settings.voice.audioDevices.unnamed" }, { kind: "audiooutput", number: index + 1 })}
              </option>
            ))}
          </SelectMenu>
        </div>
      </div>
    </div></section>
    </div>
    {menu && active && <ContextMenu anchor={menu.anchor} returnFocusTo={menu.anchor} position={{ x: menu.anchor.getBoundingClientRect().right, y: menu.anchor.getBoundingClientRect().bottom }} onClose={() => setMenu(null)} items={[
      { label: tr("下载录音"), icon: <Download size={14} />, onClick: () => void runAction(menu.record, "download") },
      { label: tr("删除"), icon: <Trash2 size={14} />, onClick: () => void runAction(menu.record, "delete") },
    ]} />}
    {voiceAvailable && (
      <RealtimeVoicePickerDialog
        open={voiceDialogOpen && active}
        voices={realtimeVoiceItems}
        selectedVoice={effectiveSelectedVoice}
        disabled={!active}
        onClose={() => setVoiceDialogOpen(false)}
        onSave={saveSelectedVoice}
      />
    )}
  </>;
}

function DictationShortcut({ mode, active, state, onState }: { mode: "hold" | "toggle"; active: boolean; state: DictationHotkeyState; onState: (state: DictationHotkeyState) => void }) {
  const { t: tr } = useI18n();
  const [capturing, setCapturing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const errorId = useId();
  const bareModifiers = useRef("");
  const captureButton = useRef<HTMLButtonElement | null>(null);
  const captureInput = useRef<HTMLInputElement | null>(null);
  const restoreFocusOnExit = useRef(false);
  const checkingPermissions = useRef(false);
  const endCapture = useRef<(() => Promise<void>) | undefined>(undefined);
  const property = mode === "hold" ? "holdHotkey" : "toggleHotkey";
  const title = mode === "hold" ? tr("听写快捷键") : tr("单击听写快捷键");
  const captureAriaLabel = mode === "hold" ? tr("听写快捷键录入") : tr("单击听写快捷键录入");
  const cancelCapture = useCallback((restoreFocus = false) => {
    restoreFocusOnExit.current = restoreFocus;
    setCapturing(false);
  }, []);
  const save = async (value: string) => {
    const native = desktop()!.dictation!;
    restoreFocusOnExit.current = false;
    setBusy(true); setCapturing(false); setError("");
    try {
      await endCapture.current?.();
      const normalized = (binding: string) => binding.replace(/Mod/g, isMacDesktop() ? "Cmd" : "Ctrl").replace(/Key(?=[A-Z])/g, "").replace(/Digit(?=[0-9])/g, "");
      if (value && Object.values(useAppStore.getState().shortcutBindings).flat().some(binding => normalized(binding) === value)) throw new Error(tr("此快捷键已用于其他操作。"));
      onState(await native.configure({ [property]: value }));
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  useEffect(() => {
    if (!active) {
      restoreFocusOnExit.current = false;
      setCapturing(false);
    }
  }, [active]);
  useLayoutEffect(() => {
    if (capturing && active) {
      captureInput.current?.focus();
    } else if (!capturing && restoreFocusOnExit.current) {
      restoreFocusOnExit.current = false;
      captureButton.current?.focus();
    }
  }, [capturing, active]);
  useEffect(() => {
    if (!capturing || !active) return;
    const native = desktop()!.dictation!;
    const mac = isMacDesktop();
    let live = true;
    let ending: Promise<void> | undefined;
    const end = () => {
      live = false;
      return ending ??= (async () => {
        try { await starting; }
        finally {
          try { if (mac) await native.captureShortcut(false); }
          finally { await native.suspend(false); }
        }
      })();
    };
    endCapture.current = end;
    const starting = (async () => { await native.suspend(true); if (mac && live) await native.captureShortcut(true); })();
    void starting.catch(reason => { setError(reason instanceof Error ? reason.message : String(reason)); setCapturing(false); });
    const cancel = () => cancelCapture(false);
    const stopNativeCapture = mac ? native.onCapture(result => {
      if (!document.hasFocus() || document.activeElement !== captureInput.current) { cancel(); return; }
      if (result.error) { setError(result.error); cancel(); }
      else if (result.value === null) cancel();
      else if (result.value !== undefined) void save(result.value);
    }) : undefined;
    const capture = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault(); event.stopPropagation();
      if (event.key === "Escape") { cancelCapture(true); return; }
      if (mac) return;
      const modifiers = [event.ctrlKey && "Ctrl", event.altKey && "Alt", event.shiftKey && "Shift", event.metaKey && "Win"].filter(Boolean) as string[];
      const bare = ["Control", "Alt", "Shift", "Meta"].includes(event.key);
      if (event.type === "keydown" && bare) { bareModifiers.current = modifiers.join("+"); return; }
      if (event.type === "keyup") { if (bare && bareModifiers.current) void save(bareModifiers.current); return; }
      if (["Backspace", "Delete"].includes(event.key) && !modifiers.length) { void save(""); return; }
      const code = event.code.replace(/^Key/, "").replace(/^Digit/, "");
      void save([...modifiers, code].join("+"));
    };
    window.addEventListener("keydown", capture, true); window.addEventListener("keyup", capture, true);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("keydown", capture, true); window.removeEventListener("keyup", capture, true); window.removeEventListener("blur", cancel);
      stopNativeCapture?.();
      void end().catch(reason => setError(reason instanceof Error ? reason.message : String(reason)));
      if (endCapture.current === end) endCapture.current = undefined;
    };
  }, [active, cancelCapture, capturing]);
  const beginCapture = async () => {
    if (checkingPermissions.current) return;
    checkingPermissions.current = true;
    captureButton.current!.focus(); bareModifiers.current = ""; setError("");
    try {
      if (isMacDesktop()) {
        const setup = await desktop()!.dictation!.getSetup();
        if (!setup.supported || setup.microphone !== "granted" || setup.inputMonitoring !== "granted" || !setup.accessibility) {
          await desktop()!.dictation!.openSetup(); return;
        }
      }
      if (active && captureButton.current?.isConnected && document.hasFocus() && document.activeElement === captureButton.current) setCapturing(true);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { checkingPermissions.current = false; }
  };
  return <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{title}</div>
    <div className="settings-row-description">{mode === "hold" ? tr("按住即可进行语音输入，或连按两次启用免提模式") : tr("按一次开始，再按一次结束")}</div>{error && <p id={errorId} className="voice-settings-error" role="alert">{error}</p>}</div>
    <div className="voice-shortcut-control">
      {capturing ? (
        <div className="voice-shortcut-capture-group">
          <input
            ref={captureInput}
            type="text"
            readOnly
            autoFocus
            className="voice-shortcut-capture-input"
            aria-label={captureAriaLabel}
            aria-describedby={error ? errorId : undefined}
            aria-invalid={error ? true : undefined}
            data-capturing="true"
            data-shortcut-recording="true"
            data-codex-shortcut-capture="true"
            value={tr("按下快捷键")}
            onBlur={() => cancelCapture(false)}
          />
          <button
            type="button"
            className="settings-action-button voice-shortcut-cancel"
            onMouseDown={event => event.preventDefault()}
            onClick={() => cancelCapture(true)}
          >
            {tr("取消")}
          </button>
        </div>
      ) : (
        <>
          <span className="voice-shortcut-value">{state[property] || tr("关闭")}</span>
          <button ref={captureButton} type="button" className="voice-shortcut-capture" aria-label={title} disabled={busy} onClick={() => void beginCapture()}><SettingsHotkeySourceIcon icon="pencil" /></button>
          {state[property] && <button type="button" className="settings-icon-button voice-shortcut-clear" aria-label={tr("清除快捷键")} disabled={busy} onClick={() => void save("")}><SettingsHotkeySourceIcon icon="trash" /></button>}
        </>
      )}
    </div>
  </div>;
}
