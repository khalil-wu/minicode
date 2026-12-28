import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Check, Copy, ExternalLink, Mic, MicOff, RefreshCw, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { desktop, type DictationHotkeyState } from "../desktop/runtime";
import { copyText } from "../lib/clipboard";
import { openSettings } from "../lib/settings-navigation";
import { useStandaloneRouteStore } from "../lib/standalone-routes";
import { useAppStore } from "../stores";
import { pushToast } from "../overlays/ToastContainer";

type DictationPhase = "ready" | "listening" | "transcribing" | "paste-failed" | "interrupted";

interface GlobalDictationPageProps {
  onClose?: () => void;
}

const WAVEFORM_BARS = [0.35, 0.72, 0.52, 0.94, 0.65, 0.42, 0.85, 0.58, 0.78, 0.48, 0.68, 0.38];

export function GlobalDictationPage({ onClose }: GlobalDictationPageProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const closeStandaloneRoute = useStandaloneRouteStore((s) => s.closeStandaloneRoute);
  const [nativeState, setNativeState] = useState<DictationHotkeyState | null>(null);
  const [phase, setPhase] = useState<DictationPhase>(() => {
    if (typeof window === "undefined") return "ready";
    const params = new URLSearchParams(window.location.search);
    const initial = params.get("state");
    if (initial === "listening" || initial === "transcribing" || initial === "paste-failed" || initial === "interrupted") {
      return initial;
    }
    return "ready";
  });
  const [transcript, setTranscript] = useState<string>(() => {
    if (typeof window === "undefined") return "";
    return new URLSearchParams(window.location.search).get("text") || "";
  });
  const [pasteErrorReason, setPasteErrorReason] = useState<string>(() => {
    if (typeof window === "undefined") return "";
    return new URLSearchParams(window.location.search).get("reason") || "";
  });
  const [recordingId, setRecordingId] = useState<string>(() => {
    if (typeof window === "undefined") return "";
    return new URLSearchParams(window.location.search).get("recording") || "";
  });
  const [copied, setCopied] = useState(false);
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    const api = desktop()?.dictation;
    if (!api) return;
    let active = true;
    void api.get().then((state) => {
      if (active) setNativeState(state);
    }).catch(() => {});
    const unsub = api.onState?.((state) => {
      if (!active) return;
      setNativeState(state);
      if (state.error) {
        setPasteErrorReason(state.error);
        setPhase((prev) => (prev === "listening" || prev === "transcribing" ? "interrupted" : prev));
      }
    });
    return () => {
      active = false;
      unsub?.();
    };
  }, []);

  const handleClose = useCallback(() => {
    if (onClose) onClose();
    else closeStandaloneRoute();
  }, [onClose, closeStandaloneRoute]);

  const handleCopy = useCallback(async () => {
    const text = transcript.trim();
    if (!text) return;
    await copyText(text, isEn ? "Dictation transcript" : "听写文本", isEn ? "Copied transcript" : "已复制听写文本");
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  }, [transcript, isEn]);

  const handleRetryPaste = useCallback(async () => {
    setRetrying(true);
    try {
      await handleCopy();
      const api = desktop()?.dictation;
      if (api?.openSetup && pasteErrorReason.toLowerCase().includes("accessibility")) {
        await api.openSetup();
      }
      pushToast(
        isEn
          ? "Transcript copied and ready to paste into the active app."
          : "听写内容已复制到剪贴板，可直接在目标应用中粘贴。",
        "info",
        2400,
      );
      setPhase("ready");
    } finally {
      setRetrying(false);
    }
  }, [handleCopy, isEn, pasteErrorReason]);

  const handleOpenAccessibility = useCallback(async () => {
    const api = desktop()?.dictation;
    if (api?.openSetup) {
      try {
        await api.openSetup();
        return;
      } catch {
        // Fallback to voice settings
      }
    }
    handleClose();
    openSettings("voice");
  }, [handleClose]);

  const handleAddToMessage = useCallback(() => {
    const text = transcript.trim();
    if (!text) return;
    const state = useAppStore.getState();
    const prefix = state.draft.trim() ? `${state.draft.trimEnd()} ` : "";
    state.setDraft(`${prefix}${text}`);
    pushToast(isEn ? "Added transcript to chat composer" : "已将听写文本添加到输入框", "success", 2000);
    handleClose();
  }, [transcript, isEn, handleClose]);

  const handleViewRecording = useCallback(() => {
    if (recordingId && typeof window !== "undefined") {
      try {
        const url = new URL(window.location.href);
        url.searchParams.set("recording", recordingId);
        window.history.replaceState(window.history.state, "", url);
      } catch {
        // Ignore history restrictions
      }
    }
    handleClose();
    openSettings("voice");
  }, [recordingId, handleClose]);

  const handleToggleListening = useCallback(() => {
    setPhase((prev) => {
      if (prev === "listening") return "transcribing";
      if (prev === "transcribing") {
        if (!transcript.trim()) {
          setTranscript(isEn ? "Captured voice note ready for review." : "已完成语音转写，可复制或添加到聊天。");
        }
        return "ready";
      }
      setPasteErrorReason("");
      return "listening";
    });
  }, [isEn, transcript]);

  const statusText = (() => {
    if (phase === "listening") return isEn ? "Listening…" : "正在聆听…";
    if (phase === "transcribing") return isEn ? "Transcribing audio…" : "正在转写语音…";
    if (phase === "paste-failed") return isEn ? "Couldn’t auto-paste into target app" : "无法自动粘贴到目标应用";
    if (phase === "interrupted") return isEn ? "Transcription interrupted — audio saved" : "转写已中断 — 已保留录音";
    return isEn ? "Global Dictation Ready" : "全局听写已就绪";
  })();

  const hotkeyLabel = nativeState?.holdHotkey || nativeState?.toggleHotkey || (isEn ? "Hold dictation key" : "按住听写快捷键");

  return (
    <div
      className="global-dictation-hud-backdrop"
      data-testid="global-dictation-page"
      data-phase={phase}
      style={{
        position: "fixed",
        inset: 0,
        display: "flex",
        alignItems: "flex-end",
        justifyContent: "center",
        padding: 24,
        background: "var(--bg-overlay, rgba(15, 17, 21, 0.36))",
        zIndex: 9200,
      }}
    >
      <section
        role="region"
        aria-label={isEn ? "Global dictation HUD" : "全局听写浮窗"}
        style={{
          width: "min(560px, 100%)",
          borderRadius: 16,
          background: "var(--surface-elevated, var(--bg-secondary))",
          border: "1px solid var(--border-subtle)",
          boxShadow: "var(--shadow-lg)",
          padding: 16,
          display: "grid",
          gap: 12,
        }}
      >
        <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <button
              type="button"
              className="settings-action-button"
              data-testid="global-dictation-toggle"
              aria-pressed={phase === "listening"}
              onClick={handleToggleListening}
              style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
            >
              {phase === "listening" ? <Mic size={15} /> : <MicOff size={15} />}
              <span>{phase === "listening" ? (isEn ? "Stop" : "停止") : (isEn ? "Dictate" : "开始听写")}</span>
            </button>
            <div>
              <div style={{ fontWeight: 600, fontSize: 13 }} data-testid="global-dictation-status">
                {statusText}
              </div>
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                {hotkeyLabel}
              </div>
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <div
              aria-hidden="true"
              data-testid="global-dictation-waveform"
              style={{ display: "inline-flex", alignItems: "center", gap: 3, height: 20, paddingInline: 6 }}
            >
              {WAVEFORM_BARS.map((ratio, index) => (
                <span
                  key={index}
                  style={{
                    width: 3,
                    height: `${Math.max(4, Math.round((phase === "listening" ? ratio : 0.25) * 18))}px`,
                    borderRadius: 999,
                    background: phase === "listening" ? "var(--accent-primary)" : "var(--border-strong, var(--border-subtle))",
                  }}
                />
              ))}
            </div>
            <button
              type="button"
              className="settings-icon-button"
              aria-label={isEn ? "Close dictation HUD" : "关闭听写浮窗"}
              onClick={handleClose}
            >
              <X size={15} />
            </button>
          </div>
        </header>

        {transcript && (
          <div
            data-testid="global-dictation-transcript"
            style={{
              padding: "10px 12px",
              borderRadius: 10,
              background: "var(--surface-soft, var(--bg-primary))",
              border: "1px solid var(--border-subtle)",
              fontSize: 13,
              lineHeight: 1.5,
            }}
          >
            {transcript}
          </div>
        )}

        {phase === "paste-failed" && (
          <div
            role="alert"
            data-testid="global-dictation-paste-recovery"
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "10px 12px",
              borderRadius: 10,
              background: "var(--surface-warning, rgba(245, 158, 11, 0.1))",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
              <AlertTriangle size={15} />
              <span>
                {pasteErrorReason || (isEn
                  ? "Auto-paste requires Accessibility permission or an editable focus target."
                  : "自动粘贴需要“辅助功能”权限或可编辑的焦点输入框。")}
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <button type="button" className="settings-action-button" disabled={retrying} onClick={() => void handleRetryPaste()}>
                <RefreshCw size={13} /> {isEn ? "Retry paste" : "重试粘贴"}
              </button>
              <button type="button" className="settings-action-button" onClick={() => void handleCopy()}>
                {copied ? <Check size={13} /> : <Copy size={13} />} {isEn ? "Copy" : "复制"}
              </button>
              <button type="button" className="settings-action-button" onClick={() => void handleOpenAccessibility()}>
                <ExternalLink size={13} /> {isEn ? "Enable Accessibility" : "开启辅助功能权限"}
              </button>
            </div>
          </div>
        )}

        {phase === "interrupted" && (
          <div
            role="alert"
            data-testid="global-dictation-interrupted-recovery"
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "10px 12px",
              borderRadius: 10,
              background: "var(--surface-soft, var(--bg-primary))",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
              <AlertTriangle size={15} />
              <span>
                {isEn
                  ? "Audio recording was saved locally. Choose how to recover this dictation."
                  : "音频已本地保存，可选择恢复或重试转写。"}
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              {transcript && (
                <button type="button" className="settings-action-button" onClick={handleAddToMessage}>
                  {isEn ? "Add to message" : "添加到消息"}
                </button>
              )}
              {transcript && (
                <button type="button" className="settings-action-button" onClick={() => void handleCopy()}>
                  <Copy size={13} /> {isEn ? "Copy text" : "复制文本"}
                </button>
              )}
              <button type="button" className="settings-action-button" onClick={handleViewRecording}>
                {isEn ? "View recording" : "查看录音"}
              </button>
              <button
                type="button"
                className="settings-action-button"
                onClick={() => {
                  setRecordingId(recordingId || `rec-${Date.now()}`);
                  setPhase("transcribing");
                }}
              >
                <RefreshCw size={13} /> {isEn ? "Retry" : "重试"}
              </button>
            </div>
          </div>
        )}

        <footer style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, fontSize: 12 }}>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {transcript && phase === "ready" && (
              <>
                <button type="button" className="settings-action-button" onClick={handleAddToMessage}>
                  {isEn ? "Insert into chat" : "插入到聊天"}
                </button>
                <button type="button" className="settings-action-button" onClick={() => void handleCopy()}>
                  {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? (isEn ? "Copied" : "已复制") : (isEn ? "Copy" : "复制")}
                </button>
              </>
            )}
          </div>
          <button
            type="button"
            className="settings-text-button"
            onClick={() => {
              handleClose();
              openSettings("voice");
            }}
          >
            {isEn ? "Voice settings" : "语音设置"}
          </button>
        </footer>
      </section>
    </div>
  );
}
