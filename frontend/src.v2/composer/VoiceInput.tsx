import { useEffect, useSyncExternalStore } from "react";
import { LoaderCircle, Mic, RotateCcw, Square, X } from "../lib/icons";
import { useAppStore } from "../stores";
import { useI18n } from "../i18n";
import { dictationController } from "./dictation-controller";
import { useVoiceService } from "../hooks/useVoiceService";

export function VoiceInput() {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const pick = (zh: string, en: string) => (isEn ? en : zh);
  const enabled = useAppStore((state) => state.workbenchPreferences.speechEnabled);
  const model = useAppStore((state) => state.workbenchPreferences.speechModel);
  const configured = enabled && model.trim() !== "" && typeof navigator.mediaDevices?.getUserMedia === "function"
    && typeof MediaRecorder !== "undefined";
  const { service, loading } = useVoiceService(configured);
  const { phase, seconds, level, errorMessage } = useSyncExternalStore(dictationController.subscribe, dictationController.getSnapshot);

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

  if (phase === "idle" && (!configured || (!loading && !service?.can_attempt))) return null;
  const label = phase === "save-error"
    ? pick("重试保存录音", "Retry saving recording")
    : phase === "transcribe-error"
      ? pick("重试转写", "Retry transcription")
      : phase === "recording"
        ? pick("结束听写并转为草稿", "Stop dictation and insert draft")
        : phase === "transcribing"
          ? pick("取消转录", "Cancel transcription")
          : phase === "checking"
            ? pick("取消准备听写", "Cancel starting dictation")
            : pick("开始听写", "Start dictation");
  const statusText = phase === "save-error"
    ? pick("录音未保存", "Recording not saved")
    : phase === "transcribe-error"
      ? pick("转写失败", "Transcription failed")
      : phase === "recording"
        ? `${pick("录音中", "Recording")} ${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`
        : phase === "checking"
          ? pick("准备听写…", "Preparing dictation…")
          : pick("正在转成文字…", "Transcribing…");
  const isRetryableError = phase === "save-error" || phase === "transcribe-error";
  return <div className="composer-dictation" data-phase={phase}>
    {phase !== "idle" && <span className="composer-dictation-status" role="status" title={errorMessage || undefined}>{statusText}</span>}
    {phase === "recording" && <span className="composer-dictation-meter" role="meter" aria-label={pick("麦克风音量", "Microphone level")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(level * 100)}><i style={{ transform: "scaleX(" + level + ")" }} /></span>}
    <button type="button" className="composer-voice-btn" aria-label={label} title={label} disabled={phase === "idle" && !service?.can_attempt} data-recording={phase === "recording"} onClick={() => {
      if (phase === "save-error") void dictationController.retrySave();
      else if (phase === "transcribe-error") void dictationController.retryTranscription();
      else if (phase === "recording") dictationController.stop();
      else if (phase !== "idle") dictationController.stop("cancelled");
      else void dictationController.start();
    }}>{isRetryableError ? <RotateCcw size={16} /> : phase === "recording" ? <Square size={14} fill="currentColor" /> : phase !== "idle" ? <LoaderCircle size={16} className="animate-spin" /> : <Mic size={16} />}</button>
    {phase === "recording" && <button type="button" className="composer-voice-btn" aria-label={pick("放弃录音", "Discard recording")} title={pick("放弃录音", "Discard recording")} onClick={() => dictationController.stop("cancelled")}><X size={14} /></button>}
    {phase === "transcribe-error" && <button type="button" className="composer-voice-btn" aria-label={pick("关闭转写失败提示", "Dismiss transcription error")} title={pick("关闭转写失败提示", "Dismiss transcription error")} onClick={() => dictationController.dismissError()}><X size={14} /></button>}
  </div>;
}
