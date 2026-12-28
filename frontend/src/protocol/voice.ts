import { apiBase, runtimeToken, errorMessageFromResponseText, fetchWithTimeout } from "./api";
import { dictationHost } from "../desktop/dictation-runtime";
import { saveBlobFile } from "../lib/save-blob";

async function voiceRequest(path: string, options: RequestInit = {}, timed = true): Promise<Response> {
  const native = dictationHost();
  const transport = native ? await native.getLocalRuntime() : { apiBaseUrl: apiBase(), runtimeToken: runtimeToken() };
  const headers = new Headers(options.headers);
  if (transport.runtimeToken) headers.set("X-MiniCode-Token", transport.runtimeToken);
  const request = { ...options, headers };
  return timed ? fetchWithTimeout(new URL(path, transport.apiBaseUrl), request) : fetch(new URL(path, transport.apiBaseUrl), request);
}

export interface VoiceServiceStatus {
  provider: string; label: string; endpoint: string; compatible: boolean; configured: boolean;
  can_attempt: boolean; reason: string;
  last_check: { ok: boolean; at: number; error: string } | null;
}

export interface DictationRecording {
  id: string; created_at: number; mime_type: string; language: string; duration_ms: number;
  status: "saved" | "cancelled" | "interrupted" | "completed" | "failed";
  conversation_id: string; workspace_root: string; text: string; error: string;
}

async function voiceResponse<T>(response: Response): Promise<T> {
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  return response.json();
}

export async function listDictationRecordings(signal?: AbortSignal): Promise<DictationRecording[]> {
  const result = await voiceResponse<{ recordings?: DictationRecording[] }>(await voiceRequest("/api/voice/recordings", { signal }));
  return Array.isArray(result.recordings) ? result.recordings : [];
}

export async function saveDictationRecording(audio: Blob, metadata: {
  language: string; duration_ms: number; status: "saved" | "cancelled" | "interrupted"; conversation_id: string; workspace_root: string;
}): Promise<DictationRecording> {
  const body = new FormData();
  body.append("audio", audio, audio.type.includes("mp4") ? "recording.mp4" : "recording.webm");
  Object.entries(metadata).forEach(([name, value]) => body.append(name, String(value)));
  return voiceResponse(await voiceRequest("/api/voice/recordings", { method: "POST", body }, false));
}

export async function transcribeDictationRecording(id: string, service: VoiceServiceStatus, model: string, dictionary: string[], signal?: AbortSignal): Promise<string> {
  const result = await voiceResponse<{ text?: string; error?: string }>(await voiceRequest("/api/voice/recordings/" + encodeURIComponent(id) + "/transcribe", {
    method: "POST", headers: { "content-type": "application/json" }, signal,
    body: JSON.stringify({ provider: service.provider, expected_endpoint: service.endpoint, model, dictionary }),
  }, false));
  if (result.error) throw new Error(result.error);
  return result.text!;
}

export async function deleteDictationRecording(id: string): Promise<void> {
  await voiceResponse(await voiceRequest("/api/voice/recordings/" + encodeURIComponent(id), { method: "DELETE" }));
}

async function dictationRecordingAudioResponse(id: string, signal?: AbortSignal): Promise<Response> {
  const response = await voiceRequest("/api/voice/recordings/" + encodeURIComponent(id) + "/audio", { signal });
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  return response;
}

export async function fetchDictationRecordingAudio(id: string, signal?: AbortSignal): Promise<Blob> {
  return (await dictationRecordingAudioResponse(id, signal)).blob();
}

const validRecordingFilename = (value: string) => value && value !== "." && value !== ".." && !/[<>:"/\\|?*\u0000-\u001f]/.test(value);
function recordingResponseFilename(disposition: string): string | undefined {
  const encoded = disposition.match(/(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]*)/i);
  if (encoded) {
    try { const filename = decodeURIComponent(encoded[1].trim()); if (validRecordingFilename(filename)) return filename; } catch { /* Fall back to the ordinary filename or audio format. */ }
  }
  const plain = disposition.match(/(?:^|;)\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/i);
  const filename = (plain?.[1]?.replace(/\\(.)/g, "$1") ?? plain?.[2] ?? "").trim();
  return validRecordingFilename(filename) ? filename : undefined;
}

// Match routes_voice._audio_extension_for_mime when its filename header is absent.
const recordingMimeExtensions: Record<string, string> = {
  "audio/aac": "aac", "audio/flac": "flac", "audio/x-flac": "flac",
  "audio/m4a": "m4a", "audio/x-m4a": "m4a", "audio/mp3": "mp3", "audio/mpeg": "mp3",
  "audio/mp4": "mp4", "video/mp4": "mp4", "audio/ogg": "ogg", "application/ogg": "ogg",
  "audio/vnd.wave": "wav", "audio/wav": "wav", "audio/wave": "wav", "audio/x-wav": "wav",
  "audio/webm": "webm", "video/webm": "webm",
};
async function recordingAudioExtension(audio: Blob, recordedMime: string): Promise<string> {
  const mime = (audio.type || recordedMime).split(";", 1)[0].trim().toLowerCase();
  if (recordingMimeExtensions[mime]) return recordingMimeExtensions[mime];
  const header = String.fromCharCode(...new Uint8Array(await audio.slice(0, 12).arrayBuffer()));
  if (header.length >= 12 && header.startsWith("RIFF") && header.slice(8, 12) === "WAVE") return "wav";
  if (header.startsWith("\x1a\x45\xdf\xa3")) return "webm";
  if (header.length >= 8 && header.slice(4, 8) === "ftyp") return "mp4";
  if (header.startsWith("OggS")) return "ogg";
  if (header.startsWith("fLaC")) return "flac";
  return "bin";
}

export async function downloadDictationRecording(recording: DictationRecording): Promise<void> {
  const response = await dictationRecordingAudioResponse(recording.id);
  const audio = await response.blob();
  const filename = recordingResponseFilename(response.headers.get("content-disposition") ?? "")
    ?? "dictation-" + recording.id.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_") + "." + await recordingAudioExtension(audio, recording.mime_type);
  await saveBlobFile(audio, filename);
}

export async function fetchVoiceService(provider: string, model: string, signal?: AbortSignal): Promise<VoiceServiceStatus> {
  const query = new URLSearchParams({ provider, model });
  const response = await voiceRequest("/api/voice/status?" + query.toString(), { signal });
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  return response.json();
}
