import { useEffect, useState } from "react";
import { AudioLines, Check, Mic, Settings, ShieldCheck, Volume2, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { desktop } from "../desktop/runtime";

export const REALTIME_ONBOARDING_DONE_KEY = "minicode.realtime.onboardingCompleted";
export const REALTIME_VOICE_STORAGE_KEY = "minicode.realtime.voice";
export const REALTIME_APPSHOTS_CONSENT_KEY = "minicode.realtime.appshotsConsent";

export const REALTIME_VOICES = [
  { id: "alloy", label: "Alloy", pitch: 440 },
  { id: "ash", label: "Ash", pitch: 380 },
  { id: "ballad", label: "Ballad", pitch: 495 },
  { id: "coral", label: "Coral", pitch: 540 },
  { id: "echo", label: "Echo", pitch: 350 },
  { id: "sage", label: "Sage", pitch: 470 },
  { id: "shimmer", label: "Shimmer", pitch: 585 },
  { id: "verse", label: "Verse", pitch: 415 },
] as const;

export function hasCompletedRealtimeOnboarding(): boolean {
  try {
    return localStorage.getItem(REALTIME_ONBOARDING_DONE_KEY) === "true";
  } catch {
    return true;
  }
}

export function getSelectedRealtimeVoice(): string {
  try {
    return localStorage.getItem(REALTIME_VOICE_STORAGE_KEY) || "alloy";
  } catch {
    return "alloy";
  }
}

export function getRealtimeAppshotsConsent(): boolean {
  try {
    return localStorage.getItem(REALTIME_APPSHOTS_CONSENT_KEY) === "true";
  } catch {
    return false;
  }
}

function playVoicePreviewTone(pitch: number): void {
  if (typeof AudioContext === "undefined") return;
  try {
    const ctx = new AudioContext();
    if (typeof ctx.createOscillator !== "function" || typeof ctx.createGain !== "function") {
      void ctx.close?.();
      return;
    }
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const now = ctx.currentTime ?? 0;
    osc.type = "triangle";
    osc.frequency.setValueAtTime(pitch, now);
    osc.frequency.exponentialRampToValueAtTime?.(pitch * 1.18, now + 0.14);
    gain.gain.setValueAtTime(0.08, now);
    gain.gain.exponentialRampToValueAtTime?.(0.001, now + 0.18);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.2);
    window.setTimeout(() => { void ctx.close?.(); }, 250);
  } catch {
    // Best-effort preview cue.
  }
}

export interface RealtimeVoiceOnboardingModalProps {
  open: boolean;
  onClose: () => void;
  onComplete: (options: { voice: string; appshotsConsent: boolean }) => void;
}

export default function RealtimeVoiceOnboardingModal({
  open,
  onClose,
  onComplete,
}: RealtimeVoiceOnboardingModalProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const pick = (zh: string, en: string) => (isEn ? en : zh);
  const [selectedVoice, setSelectedVoice] = useState<string>(getSelectedRealtimeVoice);
  const [appshotsConsent, setAppshotsConsent] = useState<boolean>(getRealtimeAppshotsConsent);
  const [micPermission, setMicPermission] = useState<"unknown" | "granted" | "denied" | "prompt">("unknown");
  const [checkingMic, setCheckingMic] = useState(false);

  const checkMicPermission = async () => {
    setCheckingMic(true);
    try {
      const perms = (navigator as Navigator & { permissions?: { query?: (q: { name: string }) => Promise<{ state: string }> } }).permissions;
      if (perms?.query) {
        const res = await perms.query({ name: "microphone" });
        if (res.state === "granted" || res.state === "denied" || res.state === "prompt") {
          setMicPermission(res.state);
          return;
        }
      }
      setMicPermission(typeof navigator.mediaDevices?.getUserMedia === "function" ? "prompt" : "denied");
    } catch {
      setMicPermission("prompt");
    } finally {
      setCheckingMic(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    void checkMicPermission();
  }, [open]);

  if (!open) return null;

  const handleConfirm = () => {
    try {
      localStorage.setItem(REALTIME_VOICE_STORAGE_KEY, selectedVoice);
      localStorage.setItem(REALTIME_APPSHOTS_CONSENT_KEY, String(appshotsConsent));
      localStorage.setItem(REALTIME_ONBOARDING_DONE_KEY, "true");
    } catch {
      // Ignore storage restrictions.
    }
    onComplete({ voice: selectedVoice, appshotsConsent });
  };

  const openMicSettings = () => {
    const api = desktop()?.dictation;
    if (api?.requestPermission) void api.requestPermission("microphone").catch(() => {});
    else if (api?.openSetup) void api.openSetup().catch(() => {});
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={pick("实时语音引导设置", "Realtime voice setup")}
      data-testid="realtime-voice-onboarding-modal"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1200,
        background: "rgba(0, 0, 0, 0.45)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        style={{
          width: "min(460px, 100%)",
          background: "var(--surface-elevated, var(--bg-primary))",
          border: "1px solid var(--border-subtle)",
          borderRadius: "var(--radius-lg, 14px)",
          padding: 20,
          boxShadow: "0 16px 40px rgba(0, 0, 0, 0.25)",
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8, fontWeight: 600, fontSize: 15 }}>
            <AudioLines size={18} aria-hidden="true" />
            <span>{pick("开始实时语音对话", "Set up Realtime Voice")}</span>
          </div>
          <button
            type="button"
            className="btn-ghost"
            aria-label={pick("关闭引导弹窗", "Close onboarding dialog")}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-secondary)" }}>
            {pick("1. 选择音色并试听", "1. Choose and preview voice")}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 6 }}>
            {REALTIME_VOICES.map((voice) => {
              const active = selectedVoice === voice.id;
              return (
                <button
                  key={voice.id}
                  type="button"
                  data-testid={`realtime-voice-option-${voice.id}`}
                  aria-pressed={active}
                  onClick={() => {
                    setSelectedVoice(voice.id);
                    playVoicePreviewTone(voice.pitch);
                  }}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 4,
                    padding: "6px 8px",
                    borderRadius: 8,
                    border: `1px solid ${active ? "var(--accent-primary)" : "var(--border-subtle)"}`,
                    background: active ? "var(--surface-active, var(--surface-soft))" : "var(--surface-soft)",
                    color: "var(--text-primary)",
                    fontSize: 12,
                    cursor: "pointer",
                  }}
                >
                  <span>{voice.label}</span>
                  {active ? <Check size={12} aria-hidden="true" /> : <Volume2 size={12} aria-hidden="true" style={{ opacity: 0.6 }} />}
                </button>
              );
            })}
          </div>
        </div>

        <label
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: 10,
            padding: 10,
            borderRadius: 8,
            border: "1px solid var(--border-subtle)",
            background: "var(--surface-soft)",
            cursor: "pointer",
          }}
        >
          <input
            type="checkbox"
            data-testid="realtime-appshots-consent"
            checked={appshotsConsent}
            onChange={(event) => setAppshotsConsent(event.target.checked)}
            style={{ marginTop: 2 }}
          />
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <span style={{ fontSize: 12, fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 4 }}>
              <ShieldCheck size={13} aria-hidden="true" />
              {pick("允许语音通话共享窗口屏幕上下文 (Appshots)", "Allow sharing window screen context (Appshots)")}
            </span>
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {pick("仅在你主动发起语音通话并询问当前界面时捕获窗口画面，可随时在设置中关闭。", "Only captures window visuals during active voice calls when asked; can be disabled anytime in Settings.")}
            </span>
          </div>
        </label>

        <div
          data-testid="realtime-mic-preflight"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: "8px 10px",
            borderRadius: 8,
            border: "1px solid var(--border-subtle)",
            fontSize: 12,
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <Mic size={14} aria-hidden="true" />
            {micPermission === "denied"
              ? pick("麦克风权限被拒绝，请先在系统设置中开启", "Microphone permission denied — open system settings")
              : micPermission === "granted"
                ? pick("麦克风权限已就绪", "Microphone permission ready")
                : checkingMic
                  ? pick("正在检查麦克风权限…", "Checking microphone permission…")
                  : pick("通话启动时将请求麦克风访问权限", "Microphone access will be requested when starting")}
          </span>
          {micPermission === "denied" && (
            <button
              type="button"
              className="btn-ghost"
              data-testid="realtime-onboarding-mic-settings"
              onClick={openMicSettings}
              style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11 }}
            >
              <Settings size={12} aria-hidden="true" />
              <span>{pick("打开权限设置", "Open settings")}</span>
            </button>
          )}
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button type="button" className="btn-ghost" onClick={onClose}>
            {pick("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="btn-primary"
            data-testid="realtime-onboarding-confirm"
            onClick={handleConfirm}
          >
            {pick("保存并开始语音聊天", "Continue & Start Voice Chat")}
          </button>
        </div>
      </div>
    </div>
  );
}
