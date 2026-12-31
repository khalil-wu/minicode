import { useAppStore } from "../stores";
import { composerWindowOwnerId } from "../stores/composer-drafts";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { currentDictationPreferences, openDictationProviderSettings } from "../lib/dictation-preferences";
import { dictationPreferencesOf, type DictationPreferences } from "../lib/workbench-preferences";
import { fetchVoiceService, saveDictationRecording, transcribeDictationRecording, type DictationRecording, type VoiceServiceStatus } from "../protocol/voice";
import { pushToast } from "../overlays/ToastContainer";
import { desktop } from "../desktop/runtime";
import { insertTextAtActiveComposerCursor } from "./composer-prompt-input";

export const MAX_DICTATION_DICTIONARY_ENTRIES = 200;
export const MAX_DICTATION_ENTRY_CHARS = 120;
export const MAX_DICTATION_DURATION_MS = 10 * 60 * 1000;
const DICTATION_SOUNDS_MUTED_KEY = "minicode.dictation.soundsMuted";
const DICTATION_PLAYBACK_DUCKING_KEY = "minicode.dictation.playbackDucking";
const DICTATION_GLOBAL_NUDGE_DISMISSED_KEY = "minicode.dictation.globalNudgeDismissed";
const DICTATION_COMPLETED_COUNT_KEY = "minicode.dictation.completedCount";

const CAMEL_BOUNDARY_RE = /(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/;
const TOKEN_SPLIT_RE = /[\s_-]+/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function normalizeDictationDictionary(entries: readonly string[]): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    if (typeof raw !== "string") continue;
    let cleaned = raw.trim();
    if (!cleaned) continue;
    if (cleaned.length > MAX_DICTATION_ENTRY_CHARS) {
      cleaned = cleaned.slice(0, MAX_DICTATION_ENTRY_CHARS).trim();
    }
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(cleaned);
    if (normalized.length >= MAX_DICTATION_DICTIONARY_ENTRIES) break;
  }
  return normalized;
}

function dictationEntryPattern(entry: string): string {
  const variants: string[] = [escapeRegExp(entry)];
  const parts: string[] = [];
  for (const chunk of entry.split(TOKEN_SPLIT_RE)) {
    if (!chunk) continue;
    const subparts = chunk.split(CAMEL_BOUNDARY_RE).filter(Boolean);
    parts.push(...(subparts.length > 0 ? subparts : [chunk]));
  }
  if (parts.length > 1) {
    const relaxed = parts.map(escapeRegExp).join("[\\s_-]*");
    if (!variants.includes(relaxed)) variants.push(relaxed);
  }
  if (entry.includes(".")) {
    const dotParts = entry.split(".").filter(Boolean);
    if (dotParts.length > 1) {
      const dotSegments = dotParts.map((seg) => {
        const segParts: string[] = [];
        for (const chunk of seg.split(TOKEN_SPLIT_RE)) {
          if (!chunk) continue;
          const subs = chunk.split(CAMEL_BOUNDARY_RE).filter(Boolean);
          segParts.push(...(subs.length > 0 ? subs : [chunk]));
        }
        return (segParts.length > 0 ? segParts : [seg]).map(escapeRegExp).join("[\\s_-]*");
      });
      const dotRelaxed = dotSegments.join("\\s*\\.\\s*");
      if (!variants.includes(dotRelaxed)) variants.push(dotRelaxed);
    }
  }
  const body = variants.join("|");
  const first = entry[0] ?? "";
  const last = entry[entry.length - 1] ?? "";
  const isAsciiWord = (ch: string) => /^[A-Za-z0-9_]$/.test(ch);
  const prefix = isAsciiWord(first) ? "(?<![A-Za-z0-9_])" : "";
  const suffix = isAsciiWord(last) ? "(?![A-Za-z0-9_])" : "";
  return `${prefix}(?:${body})${suffix}`;
}

export function applyDictationDictionary(text: string, entries: readonly string[]): string {
  if (!text || !entries.length) return text;
  const normalized = normalizeDictationDictionary(entries);
  if (!normalized.length) return text;
  const ordered = [...normalized].sort((a, b) => b.length - a.length);
  const replacements = new Map<string, string>();
  const groups = ordered.map((entry, index) => {
    const key = `d${index}`;
    replacements.set(key, entry);
    return `(?<${key}>${dictationEntryPattern(entry)})`;
  });
  try {
    const pattern = new RegExp(groups.join("|"), "gi");
    return text.replace(pattern, (...args) => {
      const match = args[0] as string;
      const namedGroups = args[args.length - 1] as Record<string, string | undefined> | undefined;
      if (namedGroups && typeof namedGroups === "object") {
        for (const [key, value] of Object.entries(namedGroups)) {
          if (value !== undefined) return replacements.get(key) ?? match;
        }
      }
      return match;
    });
  } catch {
    return text;
  }
}

export type DictationErrorCategory = "permission" | "device" | "network" | "service" | "storage" | "empty" | "unknown";

export type DictationTarget = { kind: "composer"; conversationId: string | null; workspaceRoot: string; windowOwnerId: string }
  | { kind: "side"; id: string; workspaceRoot: string; windowOwnerId: string }
  | { kind: "external"; token: string; insert: (text: string) => Promise<boolean> }
  | { kind: "trial"; token: string; insert: (text: string) => Promise<boolean>; onError: (message: string, retry?: () => Promise<void>) => void };

export type DictationState = {
  phase: "idle" | "checking" | "recording" | "transcribing" | "save-error" | "transcribe-error" | "permission-error";
  seconds: number;
  level: number;
  activeConversationId: string | null;
  errorMessage?: string;
  errorCategory?: DictationErrorCategory;
  retainedAudioUrl?: string;
  lastTranscript?: string;
  soundsMuted?: boolean;
  warningMessage?: string;
  showGlobalNudge?: boolean;
};

export type DictationConfirmation = { confirmed: boolean; result: Promise<boolean> };
type StopReason = "saved" | "cancelled" | "interrupted";
type Capture = {
  target: DictationTarget;
  preferences: DictationPreferences;
  preferencesReady: boolean;
  request: AbortController;
  chunks: Blob[];
  service?: VoiceServiceStatus;
  recorder?: MediaRecorder;
  stream?: MediaStream;
  meter?: AudioContext;
  timer?: ReturnType<typeof setInterval>;
  startedAt: number;
  durationMs?: number;
  reason?: StopReason;
  confirmation?: DictationConfirmation;
  minimumDurationMs: number;
  waveform?: Uint8Array;
  savedRecord?: DictationRecording;
  audioBlob?: Blob;
  audioObjectUrl?: string;
  peakLevel: number;
  sampledTicks: number;
  fallbackDeviceLabel?: string;
  submitAfterTranscription?: boolean;
};

const listeners = new Set<() => void>();
let state: DictationState = { phase: "idle", seconds: 0, level: 0, activeConversationId: null, soundsMuted: isDictationSoundMuted() };
let capture: Capture | null = null;
let watchingOwner = false;
let persistenceError: unknown;
let playbackDuckingActive = false;
const duckedMediaElements: Array<{ element: HTMLMediaElement; volume: number }> = [];

const publish = (patch: Partial<DictationState>) => {
  state = { ...state, ...patch };
  listeners.forEach((listener) => listener());
};
const historyChanged = () => window.dispatchEvent(new Event("dictation:history-changed"));

function targetConversationId(target: DictationTarget | undefined): string | null {
  if (!target) return null;
  if (target.kind === "composer") return target.conversationId;
  if (target.kind === "side") return target.id;
  return null;
}

function revokeAudioUrl(current: Capture | null | undefined) {
  if (!current?.audioObjectUrl) return;
  try {
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(current.audioObjectUrl);
    }
  } catch {
    // Ignore revoke errors in test environments.
  }
  current.audioObjectUrl = undefined;
}

function createAudioUrl(current: Capture, blob: Blob): string | undefined {
  if (current.audioObjectUrl) return current.audioObjectUrl;
  try {
    if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      current.audioObjectUrl = URL.createObjectURL(blob);
      return current.audioObjectUrl;
    }
  } catch {
    // Ignore missing createObjectURL in headless environments.
  }
  return undefined;
}

function classifyDictationError(error: unknown, phase: "device" | "save" | "transcribe"): { category: DictationErrorCategory; message: string } {
  const errName = error && typeof error === "object" && "name" in error ? String((error as { name?: unknown }).name || "") : "";
  const message = error instanceof Error ? error.message : String(error || "");
  if (errName === "NotAllowedError" || errName === "PermissionDeniedError" || /permission\s*denied|not\s*allowed|麦克风权限/i.test(message)) {
    return { category: "permission", message: message || "麦克风权限被拒绝，请在系统设置中允许访问麦克风。" };
  }
  if (errName === "NotFoundError" || errName === "OverconstrainedError" || errName === "NotReadableError" || phase === "device") {
    return { category: "device", message: message || "未找到可用的麦克风设备，请检查输入设备连接。" };
  }
  if (phase === "save") {
    return { category: "storage", message: message || "录音保存失败，请重试。" };
  }
  if (/network|fetch|timeout|ECONN|503|502|504|offline/i.test(message)) {
    return { category: "network", message: message || "网络或语音服务暂时不可用，请重试转写。" };
  }
  return { category: "service", message: message || "语音转写失败，请重试。" };
}

function isDictationSoundMuted(): boolean {
  try {
    const raw = localStorage.getItem(DICTATION_SOUNDS_MUTED_KEY);
    if (raw === "true" || raw === "1") return true;
    if (raw === "false" || raw === "0") return false;
  } catch {
    // Ignore storage read failures.
  }
  try {
    const prefs = useAppStore.getState()?.workbenchPreferences;
    if (prefs && typeof prefs.voiceDictationChimes === "boolean") {
      return !prefs.voiceDictationChimes;
    }
  } catch {
    // Ignore store read failures during early module bootstrap.
  }
  return false;
}

export function isDictationPlaybackDuckingEnabled(): boolean {
  try {
    const raw = localStorage.getItem(DICTATION_PLAYBACK_DUCKING_KEY);
    if (raw === "0" || raw === "false") return false;
    if (raw === "1" || raw === "true") return true;
  } catch {
    // Ignore storage read failures.
  }
  try {
    const prefs = useAppStore.getState()?.workbenchPreferences;
    if (prefs && typeof prefs.voicePlaybackDucking === "boolean") {
      return prefs.voicePlaybackDucking;
    }
  } catch {
    // Ignore store read failures during early module bootstrap.
  }
  return true;
}

export function playDictationCue(kind: "start" | "stop" | "error"): void {
  if (isDictationSoundMuted() || typeof AudioContext === "undefined") return;
  try {
    const ctx = new AudioContext();
    if (typeof ctx.createOscillator !== "function" || typeof ctx.createGain !== "function") {
      void ctx.close?.();
      return;
    }
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const now = ctx.currentTime ?? 0;
    osc.type = "sine";
    if (kind === "start") {
      osc.frequency.setValueAtTime(520, now);
      osc.frequency.exponentialRampToValueAtTime?.(720, now + 0.08);
    } else if (kind === "stop") {
      osc.frequency.setValueAtTime(660, now);
      osc.frequency.exponentialRampToValueAtTime?.(460, now + 0.09);
    } else {
      osc.frequency.setValueAtTime(310, now);
      osc.frequency.exponentialRampToValueAtTime?.(220, now + 0.12);
    }
    gain.gain.setValueAtTime(0.06, now);
    gain.gain.exponentialRampToValueAtTime?.(0.001, now + 0.12);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.13);
    window.setTimeout(() => { void ctx.close?.(); }, 180);
  } catch {
    // Web Audio cue is best-effort and must never interrupt recording.
  }
}

function duckActiveMediaPlayback(): void {
  if (!isDictationPlaybackDuckingEnabled()) return;
  playbackDuckingActive = true;
  if (typeof document !== "undefined") {
    try {
      const elements = document.querySelectorAll<HTMLMediaElement>("audio, video");
      for (const element of elements) {
        if (element.paused || element.muted) continue;
        if (duckedMediaElements.some((item) => item.element === element)) continue;
        const originalVolume = typeof element.volume === "number" ? element.volume : 1;
        duckedMediaElements.push({ element, volume: originalVolume });
        element.volume = Math.min(originalVolume, 0.12);
      }
    } catch {
      // Ignore DOM media ducking issues in non-browser environments.
    }
  }
  try {
    void desktop()?.realtimeVoice?.setDictationActive?.(true);
    // macOS: pause Spotify / Apple Music playback while dictating (Codex macPauseLabel behavior).
    void desktop()?.playbackDucking?.setActive?.(true);
  } catch {
    // Best-effort bridge notification.
  }
}

function restoreDuckedMediaPlayback(): void {
  while (duckedMediaElements.length > 0) {
    const entry = duckedMediaElements.pop()!;
    try {
      entry.element.volume = entry.volume;
    } catch {
      // Ignore if element was detached.
    }
  }
  if (!playbackDuckingActive) return;
  playbackDuckingActive = false;
  try {
    void desktop()?.realtimeVoice?.setDictationActive?.(false);
    void desktop()?.playbackDucking?.setActive?.(false);
  } catch {
    // Best-effort bridge notification.
  }
}

function isDeviceFallbackError(error: unknown): boolean {
  const name = error && typeof error === "object" && "name" in error ? String((error as { name?: unknown }).name || "") : "";
  return name === "OverconstrainedError" || name === "NotFoundError" || name === "NotReadableError" || name === "AbortError";
}

async function acquireMicrophoneStream(preferredDeviceId?: string): Promise<{ stream: MediaStream; fallbackLabel?: string }> {
  const mediaDevices = navigator.mediaDevices;
  if (!mediaDevices?.getUserMedia) {
    throw new Error("当前页面不支持录音，请使用 MiniCode 桌面端。");
  }
  const trimmedId = preferredDeviceId?.trim() || "";
  if (trimmedId) {
    try {
      const stream = await mediaDevices.getUserMedia({ audio: { deviceId: { exact: trimmedId } } });
      return { stream };
    } catch (error) {
      if (!isDeviceFallbackError(error)) throw error;
    }
  }
  try {
    const stream = await mediaDevices.getUserMedia({ audio: true });
    return { stream, fallbackLabel: trimmedId ? "default" : undefined };
  } catch (error) {
    if (!isDeviceFallbackError(error) || typeof mediaDevices.enumerateDevices !== "function") {
      throw error;
    }
    const devices = await mediaDevices.enumerateDevices().catch(() => []);
    const candidates = devices.filter(
      (dev) => dev.kind === "audioinput" && dev.deviceId && dev.deviceId !== trimmedId && dev.deviceId !== "default" && dev.deviceId !== "communications",
    );
    let lastErr: unknown = error;
    for (const candidate of candidates) {
      try {
        const stream = await mediaDevices.getUserMedia({ audio: { deviceId: { ideal: candidate.deviceId } } });
        return { stream, fallbackLabel: candidate.label || candidate.deviceId };
      } catch (candidateError) {
        lastErr = candidateError;
        if (!isDeviceFallbackError(candidateError)) throw candidateError;
      }
    }
    throw lastErr;
  }
}

function shouldShowGlobalDictationNudge(): boolean {
  try {
    if (localStorage.getItem(DICTATION_GLOBAL_NUDGE_DISMISSED_KEY) === "true") return false;
    const count = Number(localStorage.getItem(DICTATION_COMPLETED_COUNT_KEY) || "0");
    return count === 1 && Boolean(desktop()?.dictation);
  } catch {
    return false;
  }
}

function recordCompletedDictation(): void {
  try {
    const prev = Number(localStorage.getItem(DICTATION_COMPLETED_COUNT_KEY) || "0");
    localStorage.setItem(DICTATION_COMPLETED_COUNT_KEY, String((Number.isFinite(prev) ? prev : 0) + 1));
  } catch {
    // Ignore storage failures.
  }
}

export function composerDictationTarget(): DictationTarget | undefined {
  const owner = useAppStore.getState();
  const sideElement = document.activeElement?.closest<HTMLElement>("[data-dictation-side-chat]");
  if (sideElement) {
    const sideId = sideElement.dataset.dictationSideChat;
    const side = sideId ? owner.sideChats[sideId] : undefined;
    if (!side || side.workspaceRoot === undefined) return undefined;
    return { kind: "side", id: side.id, workspaceRoot: side.workspaceRoot, windowOwnerId: composerWindowOwnerId() };
  }
  return { kind: "composer", conversationId: owner.conversationId, workspaceRoot: owner.workingDirectory, windowOwnerId: composerWindowOwnerId() };
}

function ownsComposer(target: Extract<DictationTarget, { kind: "composer" }>): boolean {
  const owner = useAppStore.getState();
  return owner.conversationId === target.conversationId && workspaceRootsEqual(owner.workingDirectory, target.workspaceRoot)
    && composerWindowOwnerId() === target.windowOwnerId;
}

function releaseAudio(current: Capture) {
  clearInterval(current.timer);
  current.stream?.getTracks().forEach((track) => track.stop()); current.stream = undefined;
  const meter = current.meter; current.meter = undefined;
  void meter?.close();
  restoreDuckedMediaPlayback();
}

async function retryTrialTranscription(current: Capture, target: Extract<DictationTarget, { kind: "trial" }>, record: DictationRecording) {
  if (capture) return;
  capture = current; current.request = new AbortController(); current.reason = "saved";
  publish({ phase: "transcribing", seconds: 0, level: 0, activeConversationId: targetConversationId(target) });
  try {
    const dictionary = normalizeDictationDictionary(current.preferences.dictationDictionary);
    const rawText = await transcribeDictationRecording(record.id, current.service!, current.preferences.speechModel,
      dictionary, current.request.signal);
    const text = applyDictationDictionary(rawText, dictionary);
    if (current.request.signal.aborted) return;
    if (!await target.insert(text)) throw new Error("原输入目标已变化，转写结果已保存在最近的听写中。");
  } catch (error) { if (!current.request.signal.aborted) throw error; }
  finally {
    historyChanged();
    if (capture === current) { capture = null; publish({ phase: "idle", seconds: 0, level: 0, activeConversationId: null }); }
  }
}

async function deliverTranscriptToTarget(target: DictationTarget, text: string): Promise<void> {
  if (target.kind === "external" || target.kind === "trial") {
    if (!await target.insert(text)) throw new Error("原输入目标已变化，转写结果已保存在最近的听写中。");
    return;
  }
  if (target.kind === "side") {
    const owner = useAppStore.getState();
    const side = owner.sideChats[target.id];
    if (side && workspaceRootsEqual(side.workspaceRoot, target.workspaceRoot) && composerWindowOwnerId() === target.windowOwnerId) {
      owner.setSideChatDraft(target.id, side.draft + (side.draft && !side.draft.endsWith("\n") ? "\n" : "") + text);
      window.dispatchEvent(new Event("composer:focus:" + target.id));
    }
    return;
  }
  if (ownsComposer(target)) {
    const insertedAtCursor = insertTextAtActiveComposerCursor(text, { primaryOnly: true });
    if (!insertedAtCursor) {
      const owner = useAppStore.getState();
      owner.setDraft(owner.draft + (owner.draft && !owner.draft.endsWith("\n") ? "\n" : "") + text);
    }
    window.dispatchEvent(new Event("composer:focus"));
  }
}

async function retrySavedTranscription(current: Capture) {
  const record = current.savedRecord;
  if (!record || !current.service) {
    revokeAudioUrl(current);
    if (capture === current) {
      capture = null;
      publish({ phase: "idle", seconds: 0, level: 0, activeConversationId: null, errorMessage: undefined, errorCategory: undefined, retainedAudioUrl: undefined });
    }
    return;
  }
  current.request = new AbortController();
  current.reason = "saved";
  publish({ phase: "transcribing", level: 0, errorMessage: undefined, errorCategory: undefined });
  let succeeded = false;
  let lastErrorMessage = "";
  let errorCategory: DictationErrorCategory = "service";
  try {
    const dictionary = normalizeDictationDictionary(current.preferences.dictationDictionary);
    const rawText = await transcribeDictationRecording(record.id, current.service, current.preferences.speechModel,
      dictionary, current.request.signal);
    const text = applyDictationDictionary(rawText, dictionary);
    historyChanged();
    if (current.request.signal.aborted) return;
    await deliverTranscriptToTarget(current.target, text);
    recordCompletedDictation();
    succeeded = true;
  } catch (error) {
    historyChanged();
    const classified = classifyDictationError(error, "transcribe");
    lastErrorMessage = classified.message;
    errorCategory = classified.category;
    if (!current.request.signal.aborted) {
      playDictationCue("error");
      pushToast(lastErrorMessage, "error");
    }
  } finally {
    if (capture === current) {
      if (succeeded || current.request.signal.aborted || current.reason !== "saved") {
        revokeAudioUrl(current);
        capture = null;
        const submitAfterTranscription = Boolean(current.submitAfterTranscription) && succeeded
          && current.target.kind === "composer" && ownsComposer(current.target);
        publish({
          phase: "idle",
          seconds: 0,
          level: 0,
          activeConversationId: null,
          errorMessage: undefined,
          errorCategory: undefined,
          retainedAudioUrl: undefined,
          warningMessage: undefined,
          showGlobalNudge: succeeded && shouldShowGlobalDictationNudge() ? true : state.showGlobalNudge,
        });
        if (submitAfterTranscription) window.dispatchEvent(new CustomEvent("composer:dictation-submit"));
      } else {
        const audioUrl = current.audioBlob ? createAudioUrl(current, current.audioBlob) : undefined;
        publish({
          phase: "transcribe-error",
          seconds: 0,
          level: 0,
          errorMessage: lastErrorMessage,
          errorCategory,
          retainedAudioUrl: audioUrl,
        });
      }
    }
  }
}

async function saveAndTranscribe(current: Capture) {
  releaseAudio(current);
  // Explicit user cancellation immediately discards audio without entering transcribing or persisting to disk.
  if (current.reason === "cancelled" || current.request.signal.aborted) {
    current.chunks.length = 0;
    revokeAudioUrl(current);
    if (capture === current) {
      capture = null;
      publish({ phase: "idle", seconds: 0, level: 0, activeConversationId: null, errorMessage: undefined, errorCategory: undefined, retainedAudioUrl: undefined });
    }
    return;
  }
  publish({ phase: "transcribing", level: 0, errorMessage: undefined, errorCategory: undefined });
  const audio = current.audioBlob ?? new Blob(current.chunks, { type: current.recorder!.mimeType });
  current.audioBlob = audio;
  if (!audio.size) {
    revokeAudioUrl(current);
    capture = null;
    publish({ phase: "idle", seconds: 0, level: 0, activeConversationId: null, errorMessage: undefined, errorCategory: undefined, retainedAudioUrl: undefined });
    return;
  }
  let saved = Boolean(current.savedRecord);
  let record: DictationRecording | undefined = current.savedRecord;
  let retainForRetry = false;
  let lastErrorMessage = "";
  let errorCategory: DictationErrorCategory = "service";
  let succeeded = false;
  persistenceError = undefined;
  try {
    const target = current.target;
    if (!record) {
      const normalizedLanguage = current.preferences.speechLanguage === "auto" ? "" : current.preferences.speechLanguage;
      record = await saveDictationRecording(audio, {
        language: normalizedLanguage,
        duration_ms: current.durationMs!,
        status: current.reason ?? "interrupted",
        conversation_id: target.kind === "composer" ? target.conversationId ?? "" : target.kind === "side" ? target.id : "",
        workspace_root: target.kind === "composer" || target.kind === "side" ? target.workspaceRoot : "",
      });
      current.savedRecord = record;
      saved = true;
      historyChanged();
    }
    if (current.reason !== "saved" || current.request.signal.aborted) return;
    const dictionary = normalizeDictationDictionary(current.preferences.dictationDictionary);
    const rawText = await transcribeDictationRecording(record.id, current.service!, current.preferences.speechModel,
      dictionary, current.request.signal);
    const text = applyDictationDictionary(rawText, dictionary);
    if (text.trim()) {
      publish({ lastTranscript: text.trim() });
    }
    historyChanged();
    if (current.request.signal.aborted) return;
    if (!text.trim() && current.sampledTicks >= 8 && current.peakLevel < 0.002) {
      pushToast("未检测到人声，请检查麦克风输入后重试。", "warning");
      return;
    }
    await deliverTranscriptToTarget(target, text);
    recordCompletedDictation();
    succeeded = true;
  } catch (error) {
    historyChanged();
    const classified = classifyDictationError(error, saved ? "transcribe" : "save");
    lastErrorMessage = classified.message;
    errorCategory = classified.category;
    if (!saved) persistenceError = error;
    if (current.target.kind === "trial" && (!saved || !current.request.signal.aborted)) {
      const target = current.target, retained = record;
      target.onError(lastErrorMessage, retained && current.service
        ? () => retryTrialTranscription(current, target, retained) : () => dictationController.retrySave());
    } else if (!saved || !current.request.signal.aborted) {
      playDictationCue("error");
      pushToast(lastErrorMessage, "error");
      if (saved && record && current.service && current.reason === "saved"
        && (current.target.kind === "composer" || current.target.kind === "side")) {
        retainForRetry = true;
      }
    }
  } finally {
    if (capture === current) {
      if (retainForRetry) {
        const audioUrl = createAudioUrl(current, audio);
        publish({
          phase: "transcribe-error",
          seconds: 0,
          level: 0,
          errorMessage: lastErrorMessage,
          errorCategory,
          retainedAudioUrl: audioUrl,
        });
      } else if (saved) {
        revokeAudioUrl(current);
        capture = null;
        const submitAfterTranscription = Boolean(current.submitAfterTranscription) && succeeded
          && current.target.kind === "composer" && ownsComposer(current.target);
        publish({
          phase: "idle",
          seconds: 0,
          level: 0,
          activeConversationId: null,
          errorMessage: undefined,
          errorCategory: undefined,
          retainedAudioUrl: undefined,
          warningMessage: undefined,
          showGlobalNudge: succeeded && shouldShowGlobalDictationNudge() ? true : state.showGlobalNudge,
        });
        if (submitAfterTranscription) window.dispatchEvent(new CustomEvent("composer:dictation-submit"));
      } else {
        const audioUrl = createAudioUrl(current, audio);
        publish({
          phase: "save-error",
          level: 0,
          errorMessage: lastErrorMessage,
          errorCategory,
          retainedAudioUrl: audioUrl,
        });
      }
    }
  }
}

export const dictationController = {
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  getSnapshot: () => state,
  getTarget: () => capture?.target,
  getWaveform: () => capture?.waveform,
  hasPendingAudio: () => capture !== null,
  isActive: () => state.phase === "checking" || state.phase === "recording",
  isSoundsMuted: () => isDictationSoundMuted(),
  isPlaybackDuckingEnabled: () => isDictationPlaybackDuckingEnabled(),
  setPlaybackDuckingEnabled(enabled: boolean): void {
    try {
      localStorage.setItem(DICTATION_PLAYBACK_DUCKING_KEY, enabled ? "1" : "0");
    } catch {
      // Ignore storage failures.
    }
    try {
      const store = useAppStore.getState();
      if (store.workbenchPreferences.voicePlaybackDucking !== enabled) {
        store.setWorkbenchPreferences({ voicePlaybackDucking: enabled });
      }
    } catch {
      // Ignore store sync failures.
    }
    if (state.phase === "recording") {
      if (enabled && !playbackDuckingActive) duckActiveMediaPlayback();
      else if (!enabled && playbackDuckingActive) restoreDuckedMediaPlayback();
    }
  },
  setSoundsMuted(muted: boolean): void {
    try {
      localStorage.setItem(DICTATION_SOUNDS_MUTED_KEY, muted ? "true" : "false");
    } catch {
      // Ignore storage failures.
    }
    publish({ soundsMuted: muted });
  },
  async insertLastTranscript(): Promise<boolean> {
    const text = state.lastTranscript?.trim();
    if (!text) return false;
    if (insertTextAtActiveComposerCursor(text)) {
      return true;
    }
    const target = capture?.target ?? composerDictationTarget();
    if (!target) return false;
    await deliverTranscriptToTarget(target, text);
    return true;
  },
  dismissGlobalNudge(): void {
    try {
      localStorage.setItem(DICTATION_GLOBAL_NUDGE_DISMISSED_KEY, "true");
    } catch {
      // Ignore storage failures.
    }
    if (state.showGlobalNudge) publish({ showGlobalNudge: false });
  },
  async openMicrophonePermissionSettings(): Promise<boolean> {
    const api = desktop()?.dictation;
    if (api?.requestPermission) {
      try {
        await api.requestPermission("microphone");
        return true;
      } catch {
        // Fall through to openSetup.
      }
    }
    if (api?.openSetup) {
      try {
        await api.openSetup();
        return true;
      } catch {
        // Fall through to guidance toast.
      }
    }
    pushToast("请在系统隐私设置中允许 MiniCode 访问麦克风，然后点击重新检测。", "warning");
    return false;
  },
  async recheckPermissionAndStart(): Promise<void> {
    if (state.phase === "permission-error") {
      publish({ phase: "idle", errorMessage: undefined, errorCategory: undefined });
    }
    await this.start();
  },
  cancelActive(): boolean {
    if (state.phase !== "checking" && state.phase !== "recording") return false;
    this.stop("cancelled");
    return true;
  },
  /**
   * Codex submit 'send-dictation' / composer.dictation.submitInput: finish the
   * active dictation, transcribe it, insert the transcript, then submit the
   * composer once transcription completes.
   */
  finishAndSubmit(): boolean {
    const current = capture;
    if (!current) return false;
    if (state.phase === "recording") {
      current.submitAfterTranscription = true;
      this.stop("saved");
      return true;
    }
    if (state.phase === "transcribing") {
      current.submitAfterTranscription = true;
      return true;
    }
    return false;
  },
  retrySave(): Promise<void> { return capture && state.phase === "save-error" ? saveAndTranscribe(capture) : Promise.resolve(); },
  retryTranscription(): Promise<void> {
    if (!capture || state.phase !== "transcribe-error") return Promise.resolve();
    return retrySavedTranscription(capture);
  },
  dismissError(): void {
    if (state.phase !== "transcribe-error" && state.phase !== "save-error" && state.phase !== "permission-error") return;
    if (capture) {
      releaseAudio(capture);
      revokeAudioUrl(capture);
      capture.chunks.length = 0;
    }
    capture = null;
    persistenceError = undefined;
    publish({
      phase: "idle",
      seconds: 0,
      level: 0,
      activeConversationId: null,
      errorMessage: undefined,
      errorCategory: undefined,
      retainedAudioUrl: undefined,
      warningMessage: undefined,
    });
  },
  async settle() {
    if (state.phase === "permission-error") {
      this.dismissError();
      return;
    }
    if (!capture) return;
    if (state.phase === "transcribe-error") {
      this.dismissError();
      return;
    }
    this.stop("interrupted");
    if (state.phase === "save-error") this.retrySave();
    await new Promise<void>((resolve, reject) => {
      const check = () => {
        if (state.phase !== "idle" && state.phase !== "save-error" && state.phase !== "transcribe-error" && state.phase !== "permission-error") return;
        listeners.delete(check);
        if (persistenceError) reject(persistenceError); else resolve();
      };
      listeners.add(check); check();
    });
  },
  async start(target: DictationTarget | undefined = composerDictationTarget(), confirmation?: DictationConfirmation) {
    if (!watchingOwner) {
      useAppStore.subscribe(() => this.ownerChanged());
      window.addEventListener("dictation:service-changed", event => {
        const provider = (event as CustomEvent<{ provider: string }>).detail?.provider;
        if (capture?.service?.provider === provider && provider) this.stop("interrupted");
      });
      window.addEventListener("dictation:sounds-muted-changed", () => {
        const nextMuted = isDictationSoundMuted();
        if (state.soundsMuted !== nextMuted) publish({ soundsMuted: nextMuted });
      });
      watchingOwner = true;
    }
    if (state.phase === "permission-error") {
      publish({ phase: "idle", errorMessage: undefined, errorCategory: undefined });
    }
    if (capture) return;
    if (!target) { pushToast("无法确认侧聊所属的工作区，请重新选择该侧聊。", "error"); return; }
    const current: Capture = {
      target,
      preferences: dictationPreferencesOf(useAppStore.getState().workbenchPreferences),
      preferencesReady: false,
      request: new AbortController(),
      chunks: [],
      startedAt: 0,
      confirmation,
      minimumDurationMs: confirmation === undefined ? 0 : 250,
      peakLevel: 0,
      sampledTicks: 0,
    };
    capture = current;
    publish({
      phase: "checking",
      seconds: 0,
      level: 0,
      activeConversationId: targetConversationId(target),
      errorMessage: undefined,
      errorCategory: undefined,
      retainedAudioUrl: undefined,
      warningMessage: undefined,
    });
    if (confirmation) void confirmation.result.then(confirmed => {
      if (capture !== current || current.reason) return;
      confirmation.confirmed = confirmed;
      if (!confirmed) this.stop("cancelled");
    }).catch(error => {
      if (capture === current) this.stop("cancelled");
      pushToast(error instanceof Error ? error.message : String(error), "error");
    });
    try {
      const preferences = await currentDictationPreferences();
      if (capture !== current || current.request.signal.aborted) return;
      current.preferences = preferences; current.preferencesReady = true;
      if (!preferences.speechEnabled || !preferences.speechModel.trim()) {
        if (target.kind === "trial") target.onError("在提供商设置中填写音频转录模型以使用听写。");
        capture = null; publish({ phase: "idle", activeConversationId: null }); await openDictationProviderSettings(); return;
      }
      const service = await fetchVoiceService(preferences.speechProvider, preferences.speechModel, current.request.signal);
      if (capture !== current || current.request.signal.aborted) return;
      current.service = service;
      if (!service.can_attempt) { await openDictationProviderSettings(); throw new Error(service.reason); }
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") throw new Error("当前页面不支持录音，请使用 MiniCode 桌面端。");
      const { stream, fallbackLabel } = await acquireMicrophoneStream(preferences.microphoneId);
      if (capture !== current || current.request.signal.aborted) { stream.getTracks().forEach((track) => track.stop()); return; }
      current.stream = stream;
      current.fallbackDeviceLabel = fallbackLabel;
      const recorder = current.recorder = new MediaRecorder(stream);
      const meter = current.meter = new AudioContext();
      const analyser = meter.createAnalyser(); analyser.fftSize = 256;
      meter.createMediaStreamSource(stream).connect(analyser); await meter.resume();
      if (capture !== current || current.request.signal.aborted) { releaseAudio(current); return; }
      const samples = new Uint8Array(analyser.fftSize);
      current.waveform = samples;
      current.startedAt = Date.now();
      duckActiveMediaPlayback();
      playDictationCue("start");
      current.timer = setInterval(() => {
        analyser.getByteTimeDomainData(samples);
        const amplitude = Math.sqrt(samples.reduce((sum, value) => sum + ((value - 128) / 128) ** 2, 0) / samples.length);
        const normalizedLevel = Math.min(1, amplitude * 5);
        current.sampledTicks += 1;
        if (normalizedLevel > current.peakLevel) current.peakLevel = normalizedLevel;
        const elapsedMs = Math.max(0, Date.now() - current.startedAt);
        publish({ seconds: Math.floor(elapsedMs / 1000), level: normalizedLevel });
        if (elapsedMs >= MAX_DICTATION_DURATION_MS && capture === current && !current.reason) {
          pushToast("听写已达到单次最长 10 分钟上限，已自动停止并开始转写。", "warning");
          this.stop("saved");
        }
      }, 160);
      recorder.ondataavailable = (event) => { if (event.data.size) current.chunks.push(event.data); };
      recorder.onstop = () => {
        current.durationMs ??= Math.max(0, Date.now() - current.startedAt);
        current.reason ??= "interrupted";
        if (
          current.reason === "cancelled"
          || (current.confirmation && !current.confirmation.confirmed)
          || (current.reason === "saved" && current.durationMs < current.minimumDurationMs)
        ) {
          releaseAudio(current);
          revokeAudioUrl(current);
          current.chunks.length = 0;
          if (capture === current) {
            capture = null;
            publish({ phase: "idle", seconds: 0, level: 0, activeConversationId: null, errorMessage: undefined, errorCategory: undefined, retainedAudioUrl: undefined });
          }
          return;
        }
        void saveAndTranscribe(current);
      };
      recorder.onerror = () => {
        this.stop("interrupted");
        playDictationCue("error");
        if (target.kind === "trial") target.onError("录音中断，请检查麦克风后重试。");
        else pushToast("录音中断，请检查麦克风后重试。", "error");
      };
      recorder.start(1000);
      publish({
        phase: "recording",
        warningMessage: fallbackLabel ? `已自动回退到可用麦克风（${fallbackLabel}）` : undefined,
      });
    } catch (error) {
      releaseAudio(current);
      revokeAudioUrl(current);
      const classified = classifyDictationError(error, "device");
      if (capture === current) {
        capture = null;
        if (classified.category === "permission" && target.kind !== "trial" && !current.request.signal.aborted) {
          publish({
            phase: "permission-error",
            seconds: 0,
            level: 0,
            activeConversationId: targetConversationId(target),
            errorMessage: classified.message,
            errorCategory: "permission",
          });
        } else {
          publish({ phase: "idle", seconds: 0, level: 0, activeConversationId: null, errorMessage: undefined, errorCategory: undefined });
        }
      }
      if (!current.request.signal.aborted && target.kind === "trial") target.onError(classified.message);
      else if (!current.request.signal.aborted) {
        playDictationCue("error");
        pushToast(classified.message, "error");
      }
    }
  },
  stop(reason: StopReason = "saved") {
    const current = capture;
    if (!current) return;
    if (state.phase === "transcribe-error" || state.phase === "permission-error") {
      this.dismissError();
      return;
    }
    current.reason = reason;
    if (reason === "cancelled") {
      current.request.abort();
      current.chunks.length = 0;
      if (current.recorder?.state === "recording") {
        current.durationMs = Math.max(0, Date.now() - current.startedAt);
        current.recorder.stop();
      }
      releaseAudio(current);
      revokeAudioUrl(current);
      if (capture === current) {
        capture = null;
        publish({ phase: "idle", seconds: 0, level: 0, activeConversationId: null, errorMessage: undefined, errorCategory: undefined, retainedAudioUrl: undefined });
      }
      return;
    }
    if (current.recorder?.state === "recording") {
      current.durationMs = Math.max(0, Date.now() - current.startedAt);
      if (reason === "saved") playDictationCue("stop");
      current.recorder.stop(); releaseAudio(current);
    } else {
      current.request.abort(); releaseAudio(current);
      if (!current.recorder) {
        revokeAudioUrl(current);
        capture = null;
        publish({ phase: "idle", seconds: 0, level: 0, activeConversationId: null, errorMessage: undefined, errorCategory: undefined, retainedAudioUrl: undefined });
      }
    }
  },
  ownerChanged() {
    const current = capture;
    if (!current) return;
    const preferences = useAppStore.getState().workbenchPreferences;
    const owner = useAppStore.getState();
    if (state.phase === "recording") {
      const duckingEnabled = isDictationPlaybackDuckingEnabled();
      if (!duckingEnabled && playbackDuckingActive) restoreDuckedMediaPlayback();
      else if (duckingEnabled && !playbackDuckingActive) duckActiveMediaPlayback();
    }
    if ((current.target.kind === "composer" && !ownsComposer(current.target))
      || (current.target.kind === "side" && (!owner.sideChats[current.target.id] || owner.activeSideChatId !== current.target.id || !workspaceRootsEqual(owner.workingDirectory, current.target.workspaceRoot)))
      || (current.preferencesReady && (!preferences.speechEnabled
      || preferences.speechProvider !== current.preferences.speechProvider || preferences.speechModel !== current.preferences.speechModel
      || preferences.microphoneId !== current.preferences.microphoneId))) {
      if (state.phase === "transcribe-error") this.dismissError();
      else this.stop("interrupted");
    }
  },
};
