import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { LanguageProvider, resolveLocale, useI18n, type Translate } from "../i18n";
import type { DictationEnableResult, DictationPermission, DictationSetupState, NativeDictationEvent } from "../desktop/runtime";
import type { DictationSetupRuntime } from "../desktop/dictation-runtime";
import { dictationController, type DictationTarget } from "../composer/dictation-controller";
import { useNativeDictation } from "../hooks/useNativeDictation";
import { Globe, SquarePen } from "../lib/icons";
import { SettingsSourceIcon } from "../overlays/SettingsSourceIcon";
import { DictationPermissionIcon } from "./DictationPermissionIcon";

type TrialError = { message: string; retry?: () => Promise<void> };
type SetupFailedAction = { kind: "read" } | { kind: "enable" } | { kind: "permission"; permission: DictationPermission };
const messageOf = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);
function enableError(result: Extract<DictationEnableResult, { success: false }>, tr: Translate) {
  if (result.reason === "permissions-required") return tr("允许下方三项权限，然后重试。");
  if (result.reason === "shortcut-conflict") return tr("此快捷键已被占用。请在设置 → 语音中选择其他快捷键，然后返回设置。");
  return tr("快捷键尚未连接。请重试；如果 macOS 提示重新打开应用，请重新打开。");
}

export function DictationSetupApp({ runtime }: { runtime: DictationSetupRuntime }) {
  const [locale, setLocale] = useState(() => runtime.locale);
  useEffect(() => {
    if (runtime.locale !== locale) setLocale(runtime.locale);
    return runtime.onLocale?.(next => setLocale(next));
  }, [runtime]);
  return (
    <LanguageProvider locale={resolveLocale(null, locale)}>
      <DictationSetupWindow runtime={runtime} />
    </LanguageProvider>
  );
}

export function DictationSetupWindow({ runtime }: { runtime: DictationSetupRuntime }) {
  const { t: tr } = useI18n();
  const [permissions, setPermissions] = useState<DictationSetupState | null>(null);
  const [pending, setPending] = useState(false);
  const [setupError, setSetupError] = useState("");
  const [enableFailure, setEnableFailure] = useState<Extract<DictationEnableResult, { success: false }> | null>(null);
  const [transcript, setTranscript] = useState("");
  const [trialError, setTrialError] = useState<TrialError | null>(null);
  const reading = useRef(0);
  const operation = useRef(false);
  const trialToken = useRef("");
  const lastFailedAction = useRef<SetupFailedAction>({ kind: "read" });
  const trialPressedRef = useRef(false);
  const trialCancelRef = useRef<(() => void) | null>(null);
  const reportNativeError = useCallback((reason: unknown) => {
    setEnableFailure(null);
    setSetupError(messageOf(reason));
  }, []);
  const trialTarget = useCallback((event: NativeDictationEvent): DictationTarget => {
    trialToken.current = event.token;
    setTranscript(""); setTrialError(null);
    return { kind: "trial", token: event.token,
      insert: async text => {
        if (trialToken.current !== event.token || document.visibilityState === "hidden") return false;
        setTranscript(text.trim()); return true;
      },
      onError: (message, retry) => {
        if (trialToken.current === event.token) setTrialError({ message, retry });
      },
    };
  }, []);
  useNativeDictation(trialTarget, reportNativeError);
  const recording = useSyncExternalStore(dictationController.subscribe, dictationController.getSnapshot);
  const readPermissions = useCallback(async () => {
    const id = ++reading.current;
    try {
      const value = await runtime.getSetup();
      if (reading.current === id) setPermissions(value);
    } catch (reason) {
      if (reading.current === id) {
        lastFailedAction.current = { kind: "read" };
        setSetupError(messageOf(reason));
      }
    }
  }, [runtime]);
  useEffect(() => {
    void readPermissions();
    const focus = () => void readPermissions();
    const visibility = () => {
      if (document.visibilityState === "hidden") { trialToken.current = ""; dictationController.stop("interrupted"); }
    };
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", visibility);
    const stopError = runtime.onError(reportNativeError);
    const stopState = runtime.onState(value => {
      if (value.error) reportNativeError(value.error);
      void readPermissions();
    });
    return () => { reading.current += 1; window.removeEventListener("focus", focus); document.removeEventListener("visibilitychange", visibility); stopError(); stopState(); };
  }, [runtime, readPermissions, reportNativeError]);
  const request = async (permission?: DictationPermission) => {
    if (operation.current) return;
    operation.current = true; setPending(true); setSetupError(""); setEnableFailure(null);
    const action: SetupFailedAction = permission ? { kind: "permission", permission } : { kind: "enable" };
    try {
      if (permission) setPermissions(await runtime.requestPermission(permission));
      else {
        const result = await runtime.enable();
        if (result.success) await runtime.close();
        else {
          lastFailedAction.current = action;
          setEnableFailure(result);
        }
      }
    } catch (reason) {
      lastFailedAction.current = action;
      reportNativeError(reason);
    }
    finally { await readPermissions(); operation.current = false; setPending(false); }
  };
  const retrySetupObservation = () => {
    setSetupError("");
    setEnableFailure(null);
    const failed = lastFailedAction.current;
    if (failed.kind === "enable") {
      void request();
    } else if (failed.kind === "permission") {
      void request(failed.permission);
    } else {
      void readPermissions();
    }
  };
  const retry = async () => {
    const current = trialError;
    if (!current?.retry || dictationController.getSnapshot().phase === "transcribing") return;
    setTrialError(null);
    try { await current.retry(); }
    catch (reason) { setTrialError({ message: messageOf(reason), retry: current.retry }); }
  };
  const microphoneGranted = permissions?.microphone === "granted";
  const inputGranted = permissions?.inputMonitoring === "granted";
  const accessibilityGranted = permissions?.accessibility === true;
  const allGranted = microphoneGranted && inputGranted && accessibilityGranted;
  const disabled = pending || !permissions?.supported;
  const enableErrorText = enableFailure ? enableError(enableFailure, tr) + (enableFailure.error ? " " + enableFailure.error : "") : "";
  const observation = setupError || enableErrorText || (permissions?.supported === false ? tr("此应用当前无法使用全局听写。") : permissions?.inputMonitoring === "unavailable" ? tr("无法检查 macOS 权限，请重试。") : "");
  const isTrialRecording = recording.phase === "checking" || recording.phase === "recording";
  return <form className="dictation-setup-window" aria-labelledby="dictation-setup-title"
    onKeyDown={event => {
      if (event.key !== "Escape") return;
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (isTrialRecording || trialPressedRef.current) {
        event.preventDefault();
        event.stopPropagation();
        trialCancelRef.current?.();
        return;
      }
      void runtime.close().catch(reportNativeError);
    }}
    onSubmit={event => { event.preventDefault(); if (allGranted && !disabled) void request(); }}>
    <div className="dictation-setup-titlebar" aria-hidden="true" />
    <div className="dictation-setup-content">
      <header><h1 id="dictation-setup-title">{tr("在任意应用中语音输入")}</h1></header>
      <DictationTrial runtime={runtime} transcript={transcript} error={trialError?.message} retry={trialError?.retry ? retry : undefined}
        phase={recording.phase} microphoneGranted={microphoneGranted} disabled={disabled}
        pressedRef={trialPressedRef} cancelRef={trialCancelRef}
        onRequestMicrophone={() => void request("microphone")} onError={message => setTrialError({ message })} />
      {permissions && permissions.holdHotkey !== "Fn" && <p className="dictation-setup-shortcut-note">{tr("此试用使用 Fn；你在其他应用中的快捷键是 {v0}。", { v0: permissions.holdHotkey })}</p>}
      <div className="dictation-setup-permissions">
        <PermissionRow permission="microphone" granted={microphoneGranted} next={!microphoneGranted} disabled={disabled}
          openSettings={permissions?.microphone === "denied" || permissions?.microphone === "restricted"}
          label={tr("麦克风")} description={tr("允许 MiniCode 录制你的声音用于听写。")} onAllow={() => void request("microphone")} />
        <PermissionRow permission="inputMonitoring" granted={inputGranted} next={microphoneGranted && !inputGranted}
          disabled={disabled || permissions?.inputMonitoring === "unavailable"}
          label={tr("输入监控")} description={tr("允许 MiniCode 在其他应用中识别你的快捷键。")} onAllow={() => void request("inputMonitoring")} />
        <PermissionRow permission="accessibility" granted={accessibilityGranted} next={microphoneGranted && inputGranted && !accessibilityGranted}
          disabled={disabled} finish={allGranted} checking={pending}
          label={tr("辅助功能")} description={tr("允许 MiniCode 将听写文字插入你正在使用的应用。")} onAllow={() => void request("accessibility")} />
      </div>
      {(observation || !permissions) && <div className="dictation-setup-feedback" aria-live="polite">
        {observation ? <div role="alert"><p>{observation}</p><button type="button" className="dictation-setup-action" disabled={pending} onClick={retrySetupObservation}>{tr("重试")}</button></div>
          : <p>{tr("正在检查 macOS 权限…")}</p>}
      </div>}
    </div>
  </form>;
}

function PermissionRow({ permission, granted, next, label, description, onAllow, disabled, finish, checking, openSettings }: {
  permission: DictationPermission; granted: boolean; next: boolean; label: string; description: string; onAllow: () => void;
  disabled: boolean; finish?: boolean; checking?: boolean; openSettings?: boolean;
}) {
  const { t: tr } = useI18n();
  const id = useId();
  return <div className="dictation-permission-card">
    <div className="dictation-permission-icon" data-permission={permission}><DictationPermissionIcon icon={permission} /></div>
    <div className="dictation-permission-copy"><div id={id + "-label"} className="dictation-permission-title">{label}</div><div id={id + "-description"} className="dictation-permission-description">{description}</div></div>
    <div className="dictation-permission-actions">
      {finish ? <button className="dictation-setup-action" data-primary="true" type="submit" autoFocus disabled={disabled}>{checking ? tr("正在检查快捷键…") : tr("完成")}</button>
        : granted ? <span className="dictation-permission-allowed" role="status"><span className="dictation-setup-sr-only">{tr("完成")}</span><DictationPermissionIcon icon="allowed" /></span>
          : <button key={next && !disabled ? "next" : "pending"} className="dictation-setup-action" data-primary={next} type="button" autoFocus={next} disabled={disabled}
            aria-labelledby={id + "-action " + id + "-label"} aria-describedby={id + "-description"} onClick={onAllow}><span id={id + "-action"}>{tr(openSettings ? "打开设置" : "允许")}</span></button>}
    </div>
  </div>;
}

function DictationTrial({ runtime, transcript, error, retry, phase, microphoneGranted, disabled, pressedRef, cancelRef, onRequestMicrophone, onError }: {
  runtime: DictationSetupRuntime; transcript: string; error?: string; retry?: () => void; phase: ReturnType<typeof dictationController.getSnapshot>["phase"];
  microphoneGranted: boolean; disabled: boolean;
  pressedRef: React.MutableRefObject<boolean>;
  cancelRef: React.MutableRefObject<(() => void) | null>;
  onRequestMicrophone: () => void; onError: (message: string) => void;
}) {
  const { t: tr } = useI18n();
  const pressed = pressedRef;
  const canvas = useRef<HTMLCanvasElement>(null);
  const isRecording = phase === "checking" || phase === "recording";
  const transcribing = phase === "transcribing";
  const unavailable = disabled || transcribing || phase === "save-error";
  const report = (reason: unknown) => onError(messageOf(reason));
  const start = () => {
    if (unavailable || isRecording) return false;
    if (!microphoneGranted) { onRequestMicrophone(); return false; }
    pressed.current = true;
    void runtime.trialPress(true).catch(reason => {
      pressed.current = false;
      report(reason);
    });
    return true;
  };
  const release = () => { if (pressed.current) { pressed.current = false; void runtime.trialPress(false).catch(report); } };
  const cancel = () => { pressed.current = false; void runtime.trialCancel().catch(report); };
  cancelRef.current = cancel;
  useEffect(() => {
    if (phase !== "recording") return;
    const element = canvas.current!;
    const context = element.getContext("2d")!;
    const scale = window.devicePixelRatio || 1;
    element.width = 56 * scale; element.height = 16 * scale;
    context.scale(scale, scale); context.strokeStyle = "#ffffff"; context.lineWidth = 1.5;
    let frame: number;
    const draw = () => {
      context.clearRect(0, 0, 56, 16);
      const samples = dictationController.getWaveform();
      if (samples && samples.length > 0) {
        context.beginPath();
        if (samples.length === 1) {
          const y = 8 + (samples[0] - 128) / 128 * 8;
          context.moveTo(0, y);
          context.lineTo(56, y);
        } else {
          samples.forEach((value, index) => {
            const x = index / (samples.length - 1) * 56, y = 8 + (value - 128) / 128 * 8;
            if (index === 0) context.moveTo(x, y); else context.lineTo(x, y);
          });
        }
        context.stroke();
      }
      frame = requestAnimationFrame(draw);
    };
    draw(); return () => cancelAnimationFrame(frame);
  }, [phase]);
  const heading = phase === "checking" ? tr("正在准备") : isRecording ? tr("正在聆听") : transcribing ? tr("正在完成") : transcript ? tr("就像这样") : tr("试试看");
  const guidance = isRecording ? tr("松开即可插入") : transcribing ? tr("稍等片刻") : !microphoneGranted ? tr("允许使用麦克风") : transcript ? tr("按住即可再次试用") : tr("按住并说话");
  const cursor = <span className="dictation-demo-cursor" data-still={isRecording || transcribing} aria-hidden="true" />;
  return <div className="dictation-trial">
    <div className="dictation-demo-scene">
      <div className="dictation-demo-notes">
        <div className="dictation-demo-toolbar"><div className="dictation-demo-lights" aria-hidden="true"><span /><span /><span /></div><span className="dictation-demo-compose" aria-hidden="true"><SquarePen size={16} /></span></div>
        <div className="dictation-demo-paper"><h2>{!transcript && cursor}{tr("周末计划")}</h2><p aria-live="polite">{transcript}{transcript && cursor}</p></div>
      </div>
      <div className="dictation-demo-bar" data-visible={isRecording || transcribing} aria-hidden="true"><section>{transcribing ? <span className="dictation-demo-spinner"><SettingsSourceIcon icon="spinner" size={16} /></span> : <canvas ref={canvas} />}</section></div>
    </div>
    <div className="dictation-demo-controls">
      <button type="button" className="dictation-demo-key" aria-label={tr("按住 Fn 按钮以试用听写")} aria-describedby="dictation-demo-guidance" aria-pressed={isRecording} aria-disabled={unavailable}
        onPointerDown={event => { if (event.button === 0 && start()) event.currentTarget.setPointerCapture(event.pointerId); }} onPointerUp={release} onLostPointerCapture={release} onPointerCancel={cancel} onBlur={release}
        onKeyDown={event => {
          if (event.key === "Escape" && isRecording) { event.stopPropagation(); cancel(); }
          if (event.code === "Space" || event.code === "Enter") { event.preventDefault(); if (!event.repeat) start(); }
        }}
        onKeyUp={event => { if (event.code === "Space" || event.code === "Enter") { event.preventDefault(); release(); } }}
        onClick={event => { if (event.detail === 0) { if (isRecording) { pressed.current = true; release(); } else start(); } }}>
        <span className="dictation-demo-globe"><Globe size={16} /></span><span className="dictation-demo-key-label">fn</span>
      </button>
      <div id="dictation-demo-guidance" className="dictation-demo-guidance" role="status"><strong>{heading}</strong><span>{guidance}</span></div>
    </div>
    {error && <div className="dictation-demo-error" role="alert"><p>{error}</p>{retry && <button type="button" className="dictation-setup-action" disabled={transcribing} onClick={retry}>{tr("重试")}</button>}</div>}
  </div>;
}
