import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Check, LoaderCircle, Volume2, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { apiBase, authHeaders, fetchWithTimeout } from "../protocol/api";
import {
  SPEECH_SYNTHESIS_VOICE_PROFILES,
  resolveAuthenticatedSampleUrl,
  selectSystemSpeechVoice,
  type RealtimeVoiceCatalogItem,
} from "../composer/RealtimeVoiceOnboardingModal";
import { SettingsSourceIcon } from "./SettingsSourceIcon";

export interface RealtimeVoicePickerDialogProps {
  open: boolean;
  voices: readonly RealtimeVoiceCatalogItem[];
  selectedVoice: string;
  disabled?: boolean;
  onClose: () => void;
  onSave: (voice: string) => void | Promise<void>;
}

type PreviewState = "idle" | "loading" | "playing";

const onRadioGroupKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
  if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"].includes(event.key)) return;
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
  if (buttons.length === 0) return;
  event.preventDefault();
  const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
    : (current + (["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 1) + buttons.length) % buttons.length;
  buttons[next].focus();
  buttons[next].click();
};

/**
 * Codex 26.1218.102019 Voice picker dialog (766753.fa071afa4d.js g / 21367.ccd2ff173d.js S):
 * scrollable voice list inside a dialog titled "Voice", preview on selection,
 * Cancel / Done footer, save error alert and empty catalog state.
 */
export function RealtimeVoicePickerDialog({
  open,
  voices,
  selectedVoice,
  disabled = false,
  onClose,
  onSave,
}: RealtimeVoicePickerDialogProps) {
  const { locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const titleId = useId();
  const dialogRef = useFocusTrap(open);
  useWorkbenchFocusGuard(open);
  const [pending, setPending] = useState(selectedVoice);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [previewState, setPreviewState] = useState<PreviewState>("idle");
  const [previewError, setPreviewError] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const previewRef = useRef<{ generation: number; controller: AbortController | null; objectUrl: string | null }>({
    generation: 0,
    controller: null,
    objectUrl: null,
  });

  const cancelPreview = useCallback(() => {
    const preview = previewRef.current;
    preview.generation += 1;
    preview.controller?.abort();
    preview.controller = null;
    if (preview.objectUrl) {
      try { URL.revokeObjectURL(preview.objectUrl); } catch { /* ignore */ }
      preview.objectUrl = null;
    }
    const audio = audioRef.current;
    if (audio) {
      try {
        audio.pause();
        audio.removeAttribute("src");
      } catch {
        // Ignore media teardown errors in constrained environments.
      }
    }
    if (typeof window !== "undefined" && typeof window.speechSynthesis?.cancel === "function") {
      try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
    }
    setPreviewState("idle");
  }, []);

  const handleClose = useCallback(() => {
    if (saving) return;
    cancelPreview();
    setPreviewError(false);
    setSaveError(false);
    onClose();
  }, [cancelPreview, onClose, saving]);

  useEscapeKey(handleClose, open, dialogRef);

  useEffect(() => {
    if (!open) return;
    setPending(selectedVoice);
    setSaveError(false);
    setPreviewError(false);
    setPreviewState("idle");
  }, [open, selectedVoice]);

  useEffect(() => {
    if (!open) {
      cancelPreview();
      return undefined;
    }
    return () => {
      cancelPreview();
    };
  }, [open, cancelPreview]);

  const playPreview = useCallback(async (voice: RealtimeVoiceCatalogItem) => {
    cancelPreview();
    const preview = previewRef.current;
    const generation = ++preview.generation;
    setPreviewError(false);
    const previewUrl = voice.previewUrl?.trim() || "";
    const audio = audioRef.current;

    if (previewUrl && audio) {
      setPreviewState("loading");
      let playbackSrc = previewUrl;
      if (resolveAuthenticatedSampleUrl(previewUrl)) {
        const controller = new AbortController();
        preview.controller = controller;
        try {
          const response = await fetchWithTimeout(new URL(previewUrl, apiBase()), {
            headers: authHeaders(),
            signal: controller.signal,
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const blob = await response.blob();
          if (generation !== preview.generation) return;
          playbackSrc = URL.createObjectURL(blob);
          preview.objectUrl = playbackSrc;
        } catch {
          if (generation === preview.generation) {
            setPreviewState("idle");
            setPreviewError(true);
          }
          return;
        } finally {
          if (preview.controller === controller) preview.controller = null;
        }
      }
      if (generation !== preview.generation) return;
      try {
        audio.pause();
        audio.src = playbackSrc;
        await audio.play();
        if (generation === preview.generation) setPreviewState("playing");
      } catch {
        if (generation === preview.generation) {
          setPreviewState("idle");
          setPreviewError(true);
        }
      }
      return;
    }

    // Fallback for the built-in catalog (no preview_url): speak a real sample via Web Speech.
    const synth = typeof window !== "undefined" ? window.speechSynthesis : undefined;
    const UtteranceCtor = typeof window !== "undefined"
      ? (window as Window & { SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance }).SpeechSynthesisUtterance
      : undefined;
    if (synth && typeof synth.speak === "function" && typeof UtteranceCtor === "function") {
      try {
        const sampleText = isEn
          ? `Hi, I am ${voice.name}. Ready to collaborate in realtime voice.`
          : `你好，我是 ${voice.name}，随时可以开始实时语音对话。`;
        const utterance = new UtteranceCtor(sampleText);
        const profile = SPEECH_SYNTHESIS_VOICE_PROFILES[voice.slug];
        if (profile) {
          utterance.pitch = profile.pitch;
          utterance.rate = profile.rate;
        }
        utterance.lang = isEn ? "en-US" : "zh-CN";
        const systemVoice = selectSystemSpeechVoice(synth, voice.slug, isEn);
        if (systemVoice) utterance.voice = systemVoice;
        utterance.onstart = () => {
          if (generation === preview.generation) setPreviewState("playing");
        };
        utterance.onend = () => {
          if (generation === preview.generation) setPreviewState("idle");
        };
        utterance.onerror = () => {
          if (generation !== preview.generation) return;
          setPreviewState("idle");
          setPreviewError(true);
        };
        setPreviewState("playing");
        synth.speak(utterance);
      } catch {
        // Speech synthesis is an optional fallback; keep the selection usable.
      }
    }
  }, [cancelPreview, isEn]);

  const selectVoice = (voice: RealtimeVoiceCatalogItem) => {
    if (disabled || saving) return;
    setPending(voice.slug);
    void playPreview(voice);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || disabled) return;
    setSaving(true);
    setSaveError(false);
    try {
      await onSave(pending);
      cancelPreview();
      onClose();
    } catch {
      setSaveError(true);
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;
  const selectedItem = voices.find((voice) => voice.slug === pending) ?? voices.find((voice) => voice.slug === selectedVoice);

  return (
    <div
      className="voice-realtime-dialog-backdrop"
      data-testid="voice-realtime-voice-dialog"
      onMouseDown={(event) => { if (event.target === event.currentTarget) handleClose(); }}
    >
      <div ref={dialogRef} tabIndex={-1} className="voice-realtime-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <form className="voice-realtime-dialog-form" onSubmit={handleSubmit}>
          <header className="voice-realtime-dialog-header">
            <h2 id={titleId} className="voice-realtime-dialog-title">{formatMessage({ id: "settings.general.realtimeVoice.voice.label", defaultMessage: "Voice" })}</h2>
            <button
              type="button"
              className="voice-realtime-dialog-close"
              aria-label={formatMessage({ id: "settings.general.realtimeVoice.dialog.close", defaultMessage: "Close" })}
              disabled={saving}
              onClick={handleClose}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </header>
          <div className="voice-realtime-dialog-body">
            {voices.length === 0 ? (
              <p role="status" className="voice-realtime-dialog-empty">{formatMessage({ id: "settings.general.realtimeVoice.noVoices", defaultMessage: "No compatible voices are available" })}</p>
            ) : (
              <fieldset className="voice-realtime-dialog-fieldset" disabled={disabled || saving}>
                <legend className="sr-only">{formatMessage({ id: "settings.general.realtimeVoice.choose", defaultMessage: "Choose a voice" })}</legend>
                <div role="radiogroup" aria-labelledby={titleId} className="voice-realtime-dialog-options" onKeyDown={onRadioGroupKeyDown}>
                  {voices.map((voice) => {
                    const checked = voice.slug === pending;
                    const loading = checked && previewState === "loading";
                    const playing = checked && previewState === "playing";
                    const description = voice.description ?? "";
                    return (
                      <button
                        key={voice.slug}
                        type="button"
                        role="radio"
                        aria-checked={checked}
                        aria-label={formatMessage(
                          { id: "settings.general.realtimeVoice.optionLabel", defaultMessage: "{name}: {description}" },
                          { name: voice.name, description },
                        )}
                        tabIndex={checked ? 0 : -1}
                        className="voice-realtime-dialog-option"
                        data-active={String(checked)}
                        data-testid={`voice-realtime-voice-option-${voice.slug}`}
                        onClick={() => selectVoice(voice)}
                      >
                        <span className="voice-realtime-dialog-option-copy">
                          <span className="voice-realtime-dialog-option-name">{voice.name}</span>
                          {description && <span className="voice-realtime-dialog-option-description">{description}</span>}
                        </span>
                        <span className="voice-realtime-dialog-option-indicator" aria-hidden="true">
                          {loading ? <LoaderCircle size={14} className="animate-spin" />
                            : playing ? <Volume2 size={14} />
                              : checked ? <Check size={14} />
                                : <Volume2 size={14} className="voice-realtime-dialog-option-play" />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </fieldset>
            )}
            <audio
              ref={audioRef}
              className="voice-realtime-dialog-audio"
              preload="none"
              data-testid="voice-realtime-preview-audio"
              onPlay={() => setPreviewState("playing")}
              onEnded={() => setPreviewState("idle")}
              onError={() => { setPreviewState("idle"); setPreviewError(true); }}
            />
            {previewError && (
              <p role="alert" className="voice-realtime-dialog-error" data-testid="voice-realtime-preview-error">
                {formatMessage({ id: "settings.general.realtimeVoice.previewUnavailable", defaultMessage: "Preview unavailable" })}
              </p>
            )}
            <span className="sr-only" aria-live="polite">
              {selectedItem
                ? formatMessage(
                  { id: "settings.general.realtimeVoice.selectedAnnouncement", defaultMessage: "Selected voice: {name}. {description}" },
                  { name: selectedItem.name, description: selectedItem.description ?? "" },
                )
                : ""}
            </span>
          </div>
          {saveError && (
            <p role="alert" className="voice-realtime-dialog-error" data-testid="voice-realtime-save-error">
              {formatMessage({ id: "settings.general.realtimeVoice.saveError", defaultMessage: "Unable to save voice" })}
            </p>
          )}
          <footer className="voice-realtime-dialog-footer">
            <button
              type="button"
              className="settings-action-button"
              data-testid="voice-realtime-dialog-cancel"
              disabled={saving}
              onClick={handleClose}
            >
              {formatMessage({ id: "settings.general.realtimeVoice.dialog.cancel", defaultMessage: "Cancel" })}
            </button>
            <button
              type="submit"
              className="settings-action-button voice-realtime-dialog-done"
              data-testid="voice-realtime-dialog-done"
              disabled={disabled || saving || voices.length === 0}
            >
              {saving && <span className="settings-refresh-spinner" role="status" aria-hidden="true"><SettingsSourceIcon icon="spinner" size={12} /></span>}
              {formatMessage({ id: "settings.general.realtimeVoice.dialog.done", defaultMessage: "Done" })}
            </button>
          </footer>
        </form>
      </div>
    </div>
  );
}
