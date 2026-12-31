import { useEffect, useState, useSyncExternalStore } from "react";
import { Check, Copy, CornerDownLeft, LoaderCircle, RotateCcw, Settings, StopFill, Volume2, VolumeX, X } from "../lib/icons";
import { ComposerDictationMicrophone } from "../lib/dictation-source-icons";
import { useAppStore } from "../stores";
import { useI18n } from "../i18n";
import { dictationController } from "./dictation-controller";
import { realtimeController } from "./realtime-controller";
import { useVoiceService } from "../hooks/useVoiceService";
import { desktop } from "../desktop/runtime";
import { openSettings } from "../lib/settings-navigation";

const WAVEFORM_BAR_COUNT = 8;

function computeWaveformBars(waveform: Uint8Array | undefined, fallbackLevel: number): number[] {
  if (!waveform || waveform.length === 0) {
    return Array.from({ length: WAVEFORM_BAR_COUNT }, (_, idx) => {
      const wave = 0.25 + 0.75 * Math.abs(Math.sin((idx + 1) * 0.85));
      return Math.max(0.15, Math.min(1, fallbackLevel * wave));
    });
  }
  const stride = Math.max(1, Math.floor(waveform.length / WAVEFORM_BAR_COUNT));
  const bars: number[] = [];
  for (let i = 0; i < WAVEFORM_BAR_COUNT; i += 1) {
    let peak = 0;
    const start = i * stride;
    const end = Math.min(waveform.length, start + stride);
    for (let j = start; j < end; j += 1) {
      const deviation = Math.abs((waveform[j] - 128) / 128);
      if (deviation > peak) peak = deviation;
    }
    bars.push(Math.max(0.15, Math.min(1, peak * 4.5 + fallbackLevel * 0.25)));
  }
  return bars;
}

export function VoiceInput() {
  const { locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const pick = (zh: string, en: string) => (isEn ? en : zh);
  const enabled = useAppStore((state) => state.workbenchPreferences.speechEnabled);
  const model = useAppStore((state) => state.workbenchPreferences.speechModel);
  const configured = enabled && model.trim() !== "" && typeof navigator.mediaDevices?.getUserMedia === "function"
    && typeof MediaRecorder !== "undefined";
  const { service, loading } = useVoiceService(configured);
  const {
    phase,
    seconds,
    level,
    errorMessage,
    errorCategory,
    retainedAudioUrl,
    lastTranscript,
    soundsMuted,
    warningMessage,
    showGlobalNudge,
  } = useSyncExternalStore(dictationController.subscribe, dictationController.getSnapshot);
  const realtimeCall = useSyncExternalStore(realtimeController.subscribe, realtimeController.getSnapshot);
  const [copiedError, setCopiedError] = useState(false);

  // Escape prioritizes cancelling active dictation (checking/recording) over interrupting a streaming turn.
  useEffect(() => {
    if (phase !== "checking" && phase !== "recording") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape"
        || event.ctrlKey
        || event.metaKey
        || event.altKey
        || event.shiftKey
        || event.isComposing
        || event.keyCode === 229
      ) {
        return;
      }
      if (dictationController.cancelActive()) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [phase]);

  const realtimeActive = realtimeCall.phase !== "inactive";
  const idleUnavailable = phase === "idle" && (!configured || (!loading && !service?.can_attempt));
  const idleChecking = phase === "idle" && configured && loading && !service;
  // Codex 26.1218.102019 keeps the composer Dictate control visible even before
  // dictation is configured; clicking it opens the voice/dictation setup.
  const openDictationSetup = () => {
    const api = desktop()?.dictation;
    if (api?.openSetup) void api.openSetup().catch(() => openSettings("voice"));
    else openSettings("voice");
  };
  const label = phase === "save-error"
    ? pick("重试保存录音", "Retry saving recording")
    : phase === "transcribe-error"
      ? formatMessage({ id: "composer.dictation.retry.tooltip", defaultMessage: "Retry dictation" })
      : phase === "permission-error"
        ? pick("重新检测麦克风权限", "Recheck microphone permission")
        : phase === "recording"
          ? formatMessage({ id: "composer.dictation.cancel.aria", defaultMessage: "Stop dictation" })
          : phase === "transcribing"
            ? formatMessage({ id: "composer.dictation.abortTranscription", defaultMessage: "Cancel transcription" })
            : phase === "checking"
              ? formatMessage({ id: "composer.dictation.starting.aria", defaultMessage: "Starting dictation; click to cancel" })
              : realtimeActive
                ? pick("实时语音通话期间已暂停听写", "Dictation is paused during an active voice call")
                : formatMessage({ id: "composer.dictation.tooltip", defaultMessage: "Dictate" });

  const statusText = phase === "save-error"
    ? pick("录音未保存", "Recording not saved")
    : phase === "transcribe-error"
      ? formatMessage({ id: "composer.dictation.transcribeError", defaultMessage: "Unable to transcribe audio" })
      : phase === "permission-error"
        ? pick("麦克风权限受限", "Microphone permission denied")
        : phase === "recording"
          ? `${pick("录音中", "Recording")} ${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`
          : phase === "checking"
            ? formatMessage({ id: "composer.dictation.starting.tooltip", defaultMessage: "Starting dictation…" })
            : formatMessage({ id: "composer.dictation.transcribing", defaultMessage: "Transcribing" });

  const isRetryableError = phase === "save-error" || phase === "transcribe-error" || phase === "permission-error";
  const waveformBars = phase === "recording" ? computeWaveformBars(dictationController.getWaveform(), level) : [];

  const copyErrorDetails = () => {
    const detail = errorMessage || statusText;
    void navigator.clipboard?.writeText(detail).then(() => {
      setCopiedError(true);
      window.setTimeout(() => setCopiedError(false), 1500);
    }).catch(() => {});
  };

  return (
    <div className="composer-dictation" data-phase={phase}>
      {phase !== "idle" && (
        <span className="composer-dictation-status" role="status" title={errorMessage || warningMessage || undefined}>
          {statusText}
        </span>
      )}
      {phase === "recording" && (
        <span
          className="composer-dictation-meter"
          role="meter"
          aria-label={pick("麦克风音量", "Microphone level")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(level * 100)}
          style={{ display: "inline-flex", alignItems: "center", gap: 2 }}
        >
          <i style={{ transform: "scaleX(" + level + ")" }} />
          <span
            data-testid="dictation-waveform"
            aria-hidden="true"
            style={{ display: "inline-flex", alignItems: "center", gap: 2, height: 14, marginLeft: 4 }}
          >
            {waveformBars.map((bar, idx) => (
              <span
                key={idx}
                style={{
                  width: 2,
                  height: `${Math.round(bar * 100)}%`,
                  borderRadius: 1,
                  background: "var(--accent-primary)",
                  transition: "height 90ms ease-out",
                }}
              />
            ))}
          </span>
        </span>
      )}
      <button
        type="button"
        className="composer-voice-btn"
        aria-label={label}
        title={label}
        disabled={(phase === "idle" && (realtimeActive || idleChecking))}
        data-recording={phase === "recording"}
        data-setup-needed={idleUnavailable ? "true" : undefined}
        data-testid={realtimeActive && phase === "idle" ? "dictation-realtime-guard" : undefined}
        onClick={() => {
          if (phase === "save-error") void dictationController.retrySave();
          else if (phase === "transcribe-error") void dictationController.retryTranscription();
          else if (phase === "permission-error") void dictationController.recheckPermissionAndStart();
          else if (phase === "recording") dictationController.stop();
          else if (phase !== "idle") dictationController.stop("cancelled");
          else if (realtimeActive) return;
          else if (idleUnavailable || !configured || !service?.can_attempt) openDictationSetup();
          else void dictationController.start();
        }}
      >
        {isRetryableError ? <RotateCcw size={16} /> : phase === "recording" ? <StopFill size={14} /> : phase !== "idle" ? <LoaderCircle size={16} className="animate-spin" /> : <ComposerDictationMicrophone size={16} />}
      </button>
      {phase === "recording" && (
        <>
          <button
            type="button"
            className="composer-voice-btn"
            data-testid="dictation-sound-toggle"
            aria-pressed={Boolean(soundsMuted)}
            aria-label={soundsMuted ? pick("开启听写提示音", "Unmute dictation chimes") : pick("静音听写提示音", "Mute dictation chimes")}
            title={soundsMuted ? pick("开启听写提示音", "Unmute dictation chimes") : pick("静音听写提示音", "Mute dictation chimes")}
            onClick={() => dictationController.setSoundsMuted(!soundsMuted)}
          >
            {soundsMuted ? <VolumeX size={14} /> : <Volume2 size={14} />}
          </button>
          <button
            type="button"
            className="composer-voice-btn"
            aria-label={pick("放弃录音", "Discard recording")}
            title={pick("放弃录音", "Discard recording")}
            onClick={() => dictationController.stop("cancelled")}
          >
            <X size={14} />
          </button>
        </>
      )}
      {(phase === "transcribe-error" || phase === "permission-error") && (
        <button
          type="button"
          className="composer-voice-btn"
          aria-label={pick("关闭转写失败提示", "Dismiss transcription error")}
          title={pick("关闭转写失败提示", "Dismiss transcription error")}
          onClick={() => dictationController.dismissError()}
        >
          <X size={14} />
        </button>
      )}
      {isRetryableError && (
        <div
          className="composer-dictation-recovery-bar"
          data-testid="dictation-recovery-bar"
          data-error-category={errorCategory || "unknown"}
          role="alert"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            padding: "2px 8px",
            borderRadius: "var(--radius-sm, 6px)",
            border: "1px solid var(--border-subtle)",
            background: "var(--surface-soft)",
            fontSize: "var(--text-xs, 11px)",
            color: "var(--text-secondary)",
            maxWidth: 360,
          }}
        >
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {errorMessage || statusText}
          </span>
          {lastTranscript && (
            <span
              data-testid="dictation-recovery-transcript"
              title={lastTranscript}
              style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 120, color: "var(--text-primary)" }}
            >
              {lastTranscript}
            </span>
          )}
          {lastTranscript && (
            <button
              type="button"
              className="composer-voice-btn"
              data-testid="dictation-insert-transcript"
              aria-label={pick("插入已转写内容", "Insert transcript")}
              title={pick("插入已转写内容", "Insert transcript")}
              onClick={() => void dictationController.insertLastTranscript()}
            >
              <CornerDownLeft size={13} />
            </button>
          )}
          {retainedAudioUrl && (
            <audio
              data-testid="dictation-retained-audio"
              controls
              preload="metadata"
              src={retainedAudioUrl}
              style={{ height: 22, maxWidth: 140 }}
            />
          )}
          {phase === "permission-error" && (
            <button
              type="button"
              className="composer-voice-btn"
              data-testid="dictation-open-mic-settings"
              aria-label={pick("打开系统麦克风权限设置", "Open microphone permission settings")}
              title={pick("打开系统麦克风权限设置", "Open microphone permission settings")}
              onClick={() => void dictationController.openMicrophonePermissionSettings()}
            >
              <Settings size={13} />
            </button>
          )}
          <button
            type="button"
            className="composer-voice-btn"
            data-testid="dictation-copy-error"
            aria-label={pick("复制错误详情", "Copy error details")}
            title={pick("复制错误详情", "Copy error details")}
            onClick={copyErrorDetails}
          >
            {copiedError ? <Check size={13} /> : <Copy size={13} />}
          </button>
        </div>
      )}
      {phase === "idle" && showGlobalNudge && configured && service?.can_attempt && (
        <div
          className="composer-dictation-nudge"
          data-testid="dictation-global-nudge"
          role="status"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            padding: "2px 8px",
            borderRadius: "var(--radius-sm, 6px)",
            border: "1px solid var(--border-subtle)",
            background: "var(--surface-soft)",
            fontSize: "var(--text-xs, 11px)",
            color: "var(--text-secondary)",
          }}
        >
          <span>{pick("可启用全局听写快捷键随时语音输入", "Enable global dictation hotkey to dictate anywhere")}</span>
          <button
            type="button"
            className="btn-ghost"
            style={{ fontSize: "inherit", padding: "0 4px" }}
            onClick={() => {
              dictationController.dismissGlobalNudge();
              const api = desktop()?.dictation;
              if (api?.openSetup) void api.openSetup().catch(() => openSettings("voice"));
              else openSettings("voice");
            }}
          >
            {pick("配置", "Configure")}
          </button>
          <button
            type="button"
            className="btn-ghost"
            aria-label={pick("关闭全局听写提示", "Dismiss global dictation tip")}
            onClick={() => dictationController.dismissGlobalNudge()}
          >
            <X size={12} />
          </button>
        </div>
      )}
    </div>
  );
}
