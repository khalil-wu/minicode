import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AudioLines, Check, LoaderCircle, Mic, Settings, ShieldCheck, Square, Volume2, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { desktop } from "../desktop/runtime";
import { apiBase, authHeaders, fetchWithTimeout, runtimeToken } from "../protocol/api";
import type { RealtimeCapability } from "../protocol/realtime-types";
import { useAppStore } from "../stores";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";

export const REALTIME_ONBOARDING_DONE_KEY = "minicode.realtime.onboardingCompleted";
export const REALTIME_VOICE_STORAGE_KEY = "minicode.realtime.voice";

export interface RealtimeVoiceCatalogItem {
  id: string;
  slug: string;
  label: string;
  name: string;
  accent?: string;
  description?: string;
  previewUrl?: string;
}

export interface RawRealtimeVoiceCatalogEntry {
  voice?: string;
  id?: string;
  slug?: string;
  name?: string;
  label?: string;
  accent?: string;
  description?: string;
  preview_url?: string;
  previewUrl?: string;
}

export interface RawRealtimeVoiceCatalogResponse {
  selected?: string | null;
  voices?: RawRealtimeVoiceCatalogEntry[];
}

export interface SelectedRealtimeVoiceCatalog {
  effectiveVoiceSlug: string;
  voices: RealtimeVoiceCatalogItem[];
}

type SinkAwareAudioElement = HTMLAudioElement & {
  sinkId?: string;
  setSinkId?: (deviceId: string) => Promise<void>;
};

function normalizeOutputDeviceId(raw: string | undefined): string {
  const trimmed = String(raw ?? "").trim();
  return !trimmed || trimmed === "default" ? "" : trimmed;
}

function needsDefaultSinkReset(audio: SinkAwareAudioElement, appliedSinkId: string): boolean {
  return appliedSinkId !== "" || (typeof audio.sinkId === "string" && audio.sinkId !== "");
}

const ACCOUNT_TO_REALTIME_VOICE_ALIASES: Record<string, string> = {
  fathom: "arbor",
  glimmer: "sol",
  orbit: "spruce",
};

function normalizeRealtimeVoiceSlug(raw: string | null | undefined): string {
  const clean = String(raw || "").trim().toLowerCase();
  if (!clean) return "";
  return ACCOUNT_TO_REALTIME_VOICE_ALIASES[clean] ?? clean;
}

export const REALTIME_VOICES: readonly RealtimeVoiceCatalogItem[] = [
  { id: "alloy", slug: "alloy", label: "Alloy", name: "Alloy", description: "Neutral and balanced" },
  { id: "ash", slug: "ash", label: "Ash", name: "Ash", description: "Clear and grounded" },
  { id: "ballad", slug: "ballad", label: "Ballad", name: "Ballad", description: "Warm and expressive" },
  { id: "coral", slug: "coral", label: "Coral", name: "Coral", description: "Bright and conversational" },
  { id: "echo", slug: "echo", label: "Echo", name: "Echo", description: "Calm and resonant" },
  { id: "sage", slug: "sage", label: "Sage", name: "Sage", description: "Steady and thoughtful" },
  { id: "shimmer", slug: "shimmer", label: "Shimmer", name: "Shimmer", description: "Crisp and upbeat" },
  { id: "verse", slug: "verse", label: "Verse", name: "Verse", description: "Dynamic and natural" },
] as const;

export const SPEECH_SYNTHESIS_VOICE_PROFILES: Record<string, { pitch: number; rate: number; hints: string[] }> = {
  alloy: { pitch: 1.0, rate: 1.0, hints: ["samantha", "aria", "google us english"] },
  ash: { pitch: 0.88, rate: 0.96, hints: ["daniel", "alex", "guy"] },
  ballad: { pitch: 1.05, rate: 0.94, hints: ["karen", "moira", "serena"] },
  coral: { pitch: 1.14, rate: 1.04, hints: ["victoria", "jenny", "tessa"] },
  echo: { pitch: 0.82, rate: 0.95, hints: ["fred", "aaron", "christopher"] },
  sage: { pitch: 0.96, rate: 0.92, hints: ["martha", "ava", "allison"] },
  shimmer: { pitch: 1.2, rate: 1.06, hints: ["susan", "zoe", "siri"] },
  verse: { pitch: 0.94, rate: 1.02, hints: ["nicky", "evan", "tom"] },
};

/** 1:1 catalog selector mapping backend `/settings/voices` entries (`preview_url` -> `previewUrl`). */
export function selectRealtimeVoiceCatalog(
  payload: RawRealtimeVoiceCatalogResponse | null | undefined,
): SelectedRealtimeVoiceCatalog | null {
  const rawList = Array.isArray(payload?.voices) ? payload.voices : [];
  if (rawList.length === 0) return null;
  const voices: RealtimeVoiceCatalogItem[] = [];
  const seen = new Set<string>();
  for (const entry of rawList) {
    if (!entry || typeof entry !== "object") continue;
    const slug = normalizeRealtimeVoiceSlug(entry.voice ?? entry.slug ?? entry.id);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const label = String(entry.name ?? entry.label ?? slug).trim() || slug;
    const previewUrlRaw = entry.preview_url ?? entry.previewUrl;
    const previewUrl = typeof previewUrlRaw === "string" && previewUrlRaw.trim()
      ? previewUrlRaw.trim()
      : undefined;
    const accent = typeof entry.accent === "string" && entry.accent.trim() ? entry.accent.trim() : undefined;
    const description = typeof entry.description === "string" && entry.description.trim()
      ? entry.description.trim()
      : undefined;
    voices.push({
      id: slug,
      slug,
      label,
      name: label,
      ...(accent ? { accent } : {}),
      ...(description ? { description } : {}),
      ...(previewUrl ? { previewUrl } : {}),
    });
  }
  if (voices.length === 0) return null;
  const selectedSlug = normalizeRealtimeVoiceSlug(payload?.selected);
  const matched = voices.find((item) => item.slug === selectedSlug) ?? voices[0];
  return {
    effectiveVoiceSlug: matched.slug,
    voices,
  };
}

export function runtimeVoiceItems(capability?: RealtimeCapability): readonly RealtimeVoiceCatalogItem[] {
  if (!capability?.voices?.length) return REALTIME_VOICES;
  return capability.voices.map(slug => {
    const name = slug.charAt(0).toUpperCase() + slug.slice(1);
    return { id: slug, slug, label: name, name };
  });
}

export function availableVoice(items: readonly RealtimeVoiceCatalogItem[], ...choices: (string | null | undefined)[]) {
  for (const choice of choices) {
    const match = choice && items.find(item => item.slug === choice || item.id === choice);
    if (match) return match.slug;
  }
  return items[0]?.slug ?? "";
}

export async function fetchRealtimeVoiceCatalog(options?: {
  version?: RealtimeCapability["version"];
  voiceMode?: string;
  spokenLanguage?: string;
  signal?: AbortSignal;
  /** Settings voice picker surfaces load failures as `settings.general.realtimeVoice.loadError`. */
  throwOnError?: boolean;
}): Promise<SelectedRealtimeVoiceCatalog | null> {
  if (typeof fetch !== "function") return null;
  const base = apiBase();
  if (!base) return null;
  const url = new URL("/api/settings/voices", base);
  if (options?.version) url.searchParams.set("version", options.version);
  url.searchParams.set("voice_mode", options?.voiceMode || "wingman");
  if (options?.spokenLanguage && options.spokenLanguage !== "auto") {
    url.searchParams.set("spoken_language", options.spokenLanguage);
  }
  let response: Response;
  try {
    response = await fetchWithTimeout(url, {
      headers: authHeaders(),
      signal: options?.signal,
      cache: "no-store",
    });
  } catch (error) {
    if (options?.throwOnError) throw error;
    return null;
  }
  if (!response.ok) {
    if (options?.throwOnError) throw new Error(`Voice catalog request failed: ${response.status}`);
    return null;
  }
  const payload = await response.json() as RawRealtimeVoiceCatalogResponse;
  return selectRealtimeVoiceCatalog(payload);
}

export function hasCompletedRealtimeOnboarding(): boolean {
  try {
    return localStorage.getItem(REALTIME_ONBOARDING_DONE_KEY) === "true";
  } catch {
    return true;
  }
}

export function getSelectedRealtimeVoice(): string {
  return readStoredRealtimeVoice() || "alloy";
}

/** Raw stored slug, or "" when the user has never chosen a voice. */
export function readStoredRealtimeVoice(): string {
  try {
    return localStorage.getItem(REALTIME_VOICE_STORAGE_KEY)?.trim() || "";
  } catch {
    return "";
  }
}

/** Persists the chosen realtime voice for new voice chats (throws when storage is unavailable). */
export function storeRealtimeVoice(voice: string): void {
  localStorage.setItem(REALTIME_VOICE_STORAGE_KEY, voice);
}

export function resolveAuthenticatedSampleUrl(previewUrl: string): boolean {
  if (!runtimeToken()) return false;
  if (previewUrl.startsWith("/api/")) return true;
  try {
    const parsed = new URL(previewUrl);
    const base = new URL(apiBase());
    return parsed.origin === base.origin && parsed.pathname.startsWith("/api/");
  } catch {
    return false;
  }
}

export function selectSystemSpeechVoice(
  synth: SpeechSynthesis,
  voiceId: string,
  isEn: boolean,
): SpeechSynthesisVoice | null {
  const available = typeof synth.getVoices === "function" ? synth.getVoices() : [];
  if (!available.length) return null;
  const langPrefix = isEn ? "en" : "zh";
  const langMatches = available.filter((v) => v.lang.toLowerCase().startsWith(langPrefix));
  const pool = langMatches.length > 0 ? langMatches : available;
  const profile = SPEECH_SYNTHESIS_VOICE_PROFILES[voiceId];
  if (profile) {
    for (const hint of profile.hints) {
      const hit = pool.find((v) => v.name.toLowerCase().includes(hint));
      if (hit) return hit;
    }
  }
  const index = Math.max(0, REALTIME_VOICES.findIndex((item) => item.id === voiceId));
  return pool[index % pool.length] ?? null;
}

export interface RealtimeVoiceOnboardingModalProps {
  open: boolean;
  onClose: () => void;
  onComplete: (options: { voice: string; appshotsConsent: boolean }) => void;
  /** Optional voice catalog overriding or seeding the default voice list. */
  voices?: readonly RealtimeVoiceCatalogItem[];
  /** Enable voice sample preview playback (defaults to true). */
  previewEnabled?: boolean;
  /** Optional callback notified whenever preview playback starts or stops. */
  onPreviewPlaybackChange?: (playing: boolean) => void;
}

export default function RealtimeVoiceOnboardingModal({
  open,
  onClose,
  onComplete,
  voices: propVoices,
  previewEnabled = true,
  onPreviewPlaybackChange,
}: RealtimeVoiceOnboardingModalProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const pick = (zh: string, en: string) => (isEn ? en : zh);
  const voiceOutputDeviceId = useAppStore((state) => state.workbenchPreferences.voiceOutputDeviceId);
  const speechLanguage = useAppStore((state) => state.workbenchPreferences.speechLanguage);

  const [fetchedCatalog, setFetchedCatalog] = useState<SelectedRealtimeVoiceCatalog | null>(null);
  const realtime = useAppStore(state => state.runtimeCapabilities?.realtime);
  const [preferredVoice, setSelectedVoice] = useState(readStoredRealtimeVoice);
  const [appshotsConsent, setAppshotsConsent] = useState<boolean>(false);
  const [micPermission, setMicPermission] = useState<"unknown" | "granted" | "denied" | "prompt">("unknown");
  const [checkingMic, setCheckingMic] = useState(false);
  const [previewState, setPreviewState] = useState<{ voiceId: string; status: "loading" | "playing" } | null>(null);
  const [previewError, setPreviewError] = useState<string>("");

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const voiceOutputDeviceIdRef = useRef(voiceOutputDeviceId);
  voiceOutputDeviceIdRef.current = voiceOutputDeviceId;
  const appliedSinkIdRef = useRef("");
  const outputSyncEpochRef = useRef(0);
  const outputSyncStateRef = useRef<{
    promise: Promise<void>;
    dirty: boolean;
    checkInventory: boolean;
    forceApply: boolean;
    audio: SinkAwareAudioElement;
    epoch: number;
  } | null>(null);
  const previewGenerationRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const activeObjectUrlRef = useRef<string | null>(null);
  const activeVoiceIdRef = useRef<string | null>(null);

  const playbackCallbackRef = useRef(onPreviewPlaybackChange);
  playbackCallbackRef.current = onPreviewPlaybackChange;

  const catalogVoices = useMemo<readonly RealtimeVoiceCatalogItem[]>(() => {
    if (propVoices && propVoices.length > 0) return propVoices;
    if (fetchedCatalog && fetchedCatalog.voices.length > 0) return fetchedCatalog.voices;
    return runtimeVoiceItems(realtime);
  }, [propVoices, fetchedCatalog, realtime]);
  const selectedVoice = availableVoice(catalogVoices, preferredVoice, realtime?.defaultVoice, fetchedCatalog?.effectiveVoiceSlug);

  const stopPreview = useCallback(() => {
    const hadActiveAudio = Boolean(activeVoiceIdRef.current || audioRef.current?.getAttribute("src"));
    previewGenerationRef.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    activeVoiceIdRef.current = null;
    const audio = audioRef.current;
    if (audio && hadActiveAudio) {
      try {
        audio.pause();
        audio.removeAttribute("src");
      } catch {
        // Ignore media teardown errors in constrained environments.
      }
    }
    if (activeObjectUrlRef.current) {
      try { URL.revokeObjectURL(activeObjectUrlRef.current); } catch { /* ignore */ }
      activeObjectUrlRef.current = null;
    }
    if (typeof window !== "undefined" && typeof window.speechSynthesis?.cancel === "function") {
      try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
    }
    setPreviewState(null);
    playbackCallbackRef.current?.(false);
  }, []);

  const handleClose = useCallback(() => {
    stopPreview();
    onClose();
  }, [stopPreview, onClose]);
  const dialogRef = useFocusTrap(open);
  useWorkbenchFocusGuard(open);
  useEscapeKey(handleClose, open, dialogRef);

  // Unified serialized output sync matching Codex 169865.c68bad071c.js (await setSinkId
  // before playback, fallback to default) and 420814.4a566ba72b.js (single queued loop
  // re-running when devicechange or preference updates arrive mid-flight).
  const syncAudioOutput = useCallback((options?: { checkInventory?: boolean; force?: boolean }): Promise<void> => {
    if (!mountedRef.current || !openRef.current) return Promise.resolve();
    const audio = audioRef.current as SinkAwareAudioElement | null;
    if (!audio || typeof audio.setSinkId !== "function") return Promise.resolve();
    const checkInventory = options?.checkInventory ?? true;
    const force = options?.force ?? false;
    if (!force && !activeVoiceIdRef.current && !needsDefaultSinkReset(audio, appliedSinkIdRef.current)) {
      return Promise.resolve();
    }

    const existing = outputSyncStateRef.current;
    if (existing && existing.audio === audio && existing.epoch === outputSyncEpochRef.current) {
      existing.dirty = true;
      existing.checkInventory = existing.checkInventory || checkInventory;
      return existing.promise;
    }

    const epoch = outputSyncEpochRef.current;
    const run = {
      promise: Promise.resolve(),
      dirty: true,
      checkInventory,
      forceApply: force,
      audio,
      epoch,
    };
    const isRunCurrent = () =>
      mountedRef.current &&
      openRef.current &&
      outputSyncEpochRef.current === epoch &&
      audioRef.current === audio;
    const resetToDefault = async () => {
      if (!needsDefaultSinkReset(audio, appliedSinkIdRef.current)) return;
      try {
        await audio.setSinkId!("");
        if (isRunCurrent()) appliedSinkIdRef.current = "";
      } catch {
        // Keep preview playable on the browser default sink if resetting fails.
      }
    };

    outputSyncStateRef.current = run;
    const execute = async () => {
      try {
        while (run.dirty && isRunCurrent()) {
          const shouldCheckInventory = run.checkInventory;
          const shouldForceApply = run.forceApply;
          run.dirty = false;
          run.checkInventory = false;
          run.forceApply = false;

          const preferredId = normalizeOutputDeviceId(voiceOutputDeviceIdRef.current);
          let targetId = preferredId;
          if (
            targetId &&
            shouldCheckInventory &&
            typeof navigator !== "undefined" &&
            typeof navigator.mediaDevices?.enumerateDevices === "function"
          ) {
            try {
              const items = await navigator.mediaDevices.enumerateDevices();
              if (!isRunCurrent()) return;
              const connected = items.some((device) => device.kind === "audiooutput" && device.deviceId === targetId);
              if (!connected) targetId = "";
            } catch {
              if (!isRunCurrent()) return;
            }
          }

          if (!isRunCurrent()) return;
          if (run.dirty || normalizeOutputDeviceId(voiceOutputDeviceIdRef.current) !== preferredId) {
            run.dirty = true;
            continue;
          }

          const currentSink = typeof audio.sinkId === "string" ? audio.sinkId : appliedSinkIdRef.current;
          if (!targetId) {
            await resetToDefault();
            continue;
          }

          if (!shouldForceApply && currentSink === targetId && appliedSinkIdRef.current === targetId) continue;
          try {
            await audio.setSinkId!(targetId);
            if (isRunCurrent()) appliedSinkIdRef.current = targetId;
          } catch {
            if (!isRunCurrent()) return;
            if (run.dirty || normalizeOutputDeviceId(voiceOutputDeviceIdRef.current) !== preferredId) {
              run.dirty = true;
              continue;
            }
            await resetToDefault();
          }
        }
      } finally {
        if (outputSyncStateRef.current === run) {
          outputSyncStateRef.current = null;
        }
      }
    };
    run.promise = execute();
    return run.promise;
  }, []);

  const playVoicePreview = useCallback(async (voice: RealtimeVoiceCatalogItem) => {
    if (!previewEnabled) return;
    stopPreview();
    const generation = ++previewGenerationRef.current;
    const resolvedVoice = catalogVoices.find((item) => item.slug === voice.slug || item.id === voice.id) ?? voice;
    const previewUrl = resolvedVoice.previewUrl?.trim() || voice.previewUrl?.trim() || "";
    activeVoiceIdRef.current = resolvedVoice.id;
    setPreviewError("");

    if (previewUrl) {
      const audio = audioRef.current;
      if (!audio) {
        if (mountedRef.current && openRef.current && generation === previewGenerationRef.current) {
          activeVoiceIdRef.current = null;
          setPreviewState(null);
          setPreviewError(pick("无法初始化音频播放器，请点击重试。", "Audio player unavailable. Click to retry."));
          playbackCallbackRef.current?.(false);
        }
        return;
      }
      setPreviewState({ voiceId: resolvedVoice.id, status: "loading" });
      const controller = new AbortController();
      previewAbortRef.current = controller;
      const isCurrent = () =>
        mountedRef.current &&
        openRef.current &&
        generation === previewGenerationRef.current &&
        !controller.signal.aborted;
      try {
        let playbackSrc = previewUrl;
        if (resolveAuthenticatedSampleUrl(previewUrl)) {
          const response = await fetchWithTimeout(new URL(previewUrl, apiBase()), {
            headers: authHeaders(),
            signal: controller.signal,
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const blob = await response.blob();
          if (!isCurrent()) return;
          playbackSrc = URL.createObjectURL(blob);
          activeObjectUrlRef.current = playbackSrc;
        }
        if (!isCurrent()) return;
        audio.pause();
        let forceApply = true;
        while (isCurrent()) {
          const expected = normalizeOutputDeviceId(voiceOutputDeviceIdRef.current);
          await syncAudioOutput({ checkInventory: false, force: forceApply });
          forceApply = false;
          if (!isCurrent()) return;
          if (normalizeOutputDeviceId(voiceOutputDeviceIdRef.current) === expected && !outputSyncStateRef.current) break;
        }
        if (!isCurrent()) return;
        audio.src = playbackSrc;
        await audio.play();
        if (!isCurrent()) {
          audio.pause();
          return;
        }
        setPreviewState({ voiceId: resolvedVoice.id, status: "playing" });
        playbackCallbackRef.current?.(true);
      } catch {
        if (!isCurrent()) return;
        activeVoiceIdRef.current = null;
        setPreviewState(null);
        setPreviewError(pick("无法试听所选音色样本，请点击重试。", "Preview unavailable. Click the voice to retry."));
        playbackCallbackRef.current?.(false);
      } finally {
        if (previewAbortRef.current === controller) {
          previewAbortRef.current = null;
        }
      }
      return;
    }

    // Fallback when no remote preview_url catalog is configured: play a real spoken sample
    // via Web Speech Synthesis instead of a synthetic oscillator beep.
    const synth = typeof window !== "undefined" ? window.speechSynthesis : undefined;
    const UtteranceCtor = typeof window !== "undefined"
      ? (window as Window & { SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance }).SpeechSynthesisUtterance
      : undefined;
    if (synth && typeof synth.speak === "function" && typeof UtteranceCtor === "function") {
      try {
        const sampleText = isEn
          ? `Hi, I am ${resolvedVoice.label}. Ready to collaborate in realtime voice.`
          : `你好，我是 ${resolvedVoice.label}，随时可以开始实时语音对话。`;
        const utterance = new UtteranceCtor(sampleText);
        const profile = SPEECH_SYNTHESIS_VOICE_PROFILES[resolvedVoice.slug];
        if (profile) {
          utterance.pitch = profile.pitch;
          utterance.rate = profile.rate;
        }
        utterance.lang = isEn ? "en-US" : "zh-CN";
        const systemVoice = selectSystemSpeechVoice(synth, resolvedVoice.slug, isEn);
        if (systemVoice) utterance.voice = systemVoice;
        utterance.onstart = () => {
          if (generation !== previewGenerationRef.current) return;
          setPreviewState({ voiceId: resolvedVoice.id, status: "playing" });
          playbackCallbackRef.current?.(true);
        };
        utterance.onend = () => {
          if (generation !== previewGenerationRef.current) return;
          activeVoiceIdRef.current = null;
          setPreviewState(null);
          playbackCallbackRef.current?.(false);
        };
        utterance.onerror = () => {
          if (generation !== previewGenerationRef.current) return;
          activeVoiceIdRef.current = null;
          setPreviewState(null);
          setPreviewError(pick("无法试听所选音色样本，请点击重试。", "Preview unavailable. Click the voice to retry."));
          playbackCallbackRef.current?.(false);
        };
        setPreviewState({ voiceId: resolvedVoice.id, status: "playing" });
        playbackCallbackRef.current?.(true);
        synth.speak(utterance);
        return;
      } catch {
        if (generation !== previewGenerationRef.current) return;
      }
    }

    if (generation === previewGenerationRef.current) {
      activeVoiceIdRef.current = null;
      setPreviewState(null);
      setPreviewError(
        pick(
          "当前环境暂无该音色的语音样本可试听，但仍可选择此音色启动语音通话。",
          "Preview sample unavailable in this environment; you can still select this voice.",
        ),
      );
      playbackCallbackRef.current?.(false);
    }
  }, [previewEnabled, stopPreview, syncAudioOutput, catalogVoices, isEn]);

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
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewGenerationRef.current += 1;
      outputSyncEpochRef.current += 1;
      outputSyncStateRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      outputSyncEpochRef.current += 1;
      outputSyncStateRef.current = null;
      appliedSinkIdRef.current = "";
      stopPreview();
      return;
    }
    void checkMicPermission();
    return () => {
      stopPreview();
    };
  }, [open, stopPreview]);

  useEffect(() => {
    if (!open) return;
    const mediaDevices = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    if (!mediaDevices || typeof mediaDevices.addEventListener !== "function") return;
    const handleDeviceChange = () => {
      void syncAudioOutput({ checkInventory: true });
    };
    mediaDevices.addEventListener("devicechange", handleDeviceChange);
    return () => {
      if (typeof mediaDevices.removeEventListener === "function") {
        mediaDevices.removeEventListener("devicechange", handleDeviceChange);
      }
    };
  }, [open, syncAudioOutput]);

  useEffect(() => {
    if (!open) return;
    void syncAudioOutput({ checkInventory: true });
  }, [open, voiceOutputDeviceId, syncAudioOutput]);

  useEffect(() => {
    setFetchedCatalog(null);
    if (!open || (propVoices && propVoices.length > 0)) return;
    const controller = new AbortController();
    void fetchRealtimeVoiceCatalog({
      voiceMode: "wingman",
      version: realtime?.version,
      spokenLanguage: speechLanguage,
      signal: controller.signal,
    })
      .then((catalog) => {
        if (controller.signal.aborted || !catalog) return;
        setFetchedCatalog(catalog);
      })
      .catch(() => {
        // Keep local catalog fallback when remote voice catalog endpoint is unavailable.
      });
    return () => {
      controller.abort();
    };
  }, [open, propVoices, speechLanguage, realtime?.version]);

  if (!open) return null;

  const handleConfirm = () => {
    stopPreview();
    try {
      localStorage.setItem(REALTIME_VOICE_STORAGE_KEY, selectedVoice);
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

  const selectedVoiceItem = catalogVoices.find((item) => item.id === selectedVoice || item.slug === selectedVoice) ?? catalogVoices[0];

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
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
        if (event.target === event.currentTarget) handleClose();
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
            onClick={handleClose}
          >
            <X size={16} />
          </button>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-secondary)" }}>
              {pick("1. 选择音色并试听", "1. Choose and preview voice")}
            </div>
            {previewState && (
              <button
                type="button"
                className="btn-ghost"
                data-testid="realtime-voice-preview-stop"
                onClick={stopPreview}
                style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, padding: "2px 6px" }}
              >
                <Square size={10} aria-hidden="true" />
                <span>{pick("停止试听", "Stop preview")}</span>
              </button>
            )}
          </div>
          <audio
            ref={audioRef}
            data-testid="realtime-voice-preview-audio"
            preload="none"
            style={{ display: "none" }}
            onPlay={() => {
              const voiceId = activeVoiceIdRef.current;
              if (!voiceId) return;
              setPreviewState({ voiceId, status: "playing" });
              playbackCallbackRef.current?.(true);
            }}
            onEnded={() => {
              activeVoiceIdRef.current = null;
              setPreviewState(null);
              playbackCallbackRef.current?.(false);
            }}
            onPause={() => {
              const audio = audioRef.current;
              if (audio?.ended) {
                activeVoiceIdRef.current = null;
                setPreviewState(null);
                playbackCallbackRef.current?.(false);
              }
            }}
            onError={() => {
              if (!activeVoiceIdRef.current) return;
              activeVoiceIdRef.current = null;
              setPreviewState(null);
              setPreviewError(pick("无法试听所选音色样本，请点击重试。", "Preview unavailable. Click the voice to retry."));
              playbackCallbackRef.current?.(false);
            }}
          />
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 6 }}>
            {catalogVoices.map((voice) => {
              const active = selectedVoice === voice.id || selectedVoice === voice.slug;
              const isPlaying = previewState?.voiceId === voice.id && previewState.status === "playing";
              const isLoading = previewState?.voiceId === voice.id && previewState.status === "loading";
              return (
                <button
                  key={voice.id}
                  type="button"
                  data-testid={`realtime-voice-option-${voice.id}`}
                  data-previewing={isPlaying ? "playing" : isLoading ? "loading" : undefined}
                  aria-pressed={active}
                  title={voice.description || voice.label}
                  onClick={() => {
                    if (active && previewState?.voiceId === voice.id) {
                      stopPreview();
                      return;
                    }
                    setSelectedVoice(voice.id);
                    void playVoicePreview(voice);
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
                  {isLoading ? (
                    <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />
                  ) : isPlaying ? (
                    <Square size={10} aria-hidden="true" />
                  ) : active ? (
                    <Check size={12} aria-hidden="true" />
                  ) : (
                    <Volume2 size={12} aria-hidden="true" style={{ opacity: 0.6 }} />
                  )}
                </button>
              );
            })}
          </div>
          {previewError && (
            <div
              role="alert"
              data-testid="realtime-voice-preview-error"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                fontSize: 11,
                color: "var(--state-danger)",
              }}
            >
              <span>{previewError}</span>
              {selectedVoiceItem && (
                <button
                  type="button"
                  className="btn-ghost"
                  data-testid="realtime-voice-preview-retry"
                  onClick={() => { void playVoicePreview(selectedVoiceItem); }}
                  style={{ fontSize: 11, padding: "2px 6px", flexShrink: 0 }}
                >
                  {pick("重试", "Retry")}
                </button>
              )}
            </div>
          )}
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
          <button type="button" className="btn-ghost" onClick={handleClose}>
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
