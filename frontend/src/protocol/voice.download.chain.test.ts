/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadDictationRecording, fetchDictationRecordingAudio, type DictationRecording } from "./voice";

const record: DictationRecording = { id: "kept-recording-id", created_at: 1795950000, mime_type: "audio/webm", language: "zh", duration_ms: 10, status: "completed", conversation_id: "kept-owner", workspace_root: "/kept/workspace", text: "kept transcript", error: "" };
const bytes = (text: string) => new TextEncoder().encode(text);
const wav = bytes("RIFF\0\0\0\0WAVEfmt ");
const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 255, 13, 10]);
const mp4 = bytes("\0\0\0\x18ftypmp42");
const originalCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
const originalRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
let blobs: Blob[], clicks: Array<{ filename: string; href: string; attached: boolean }>;
let revoke: ReturnType<typeof vi.fn>;

beforeEach(() => {
  delete window.__MINICODE_RUNTIME__;
  blobs = []; clicks = []; revoke = vi.fn();
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn((blob: Blob) => { blobs.push(blob); return "blob:kept-audio-" + blobs.length; }) });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revoke });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () { clicks.push({ filename: this.download, href: this.href, attached: document.body.contains(this) }); });
});
afterEach(() => {
  window.dispatchEvent(new Event("pagehide"));
  delete window.__MINICODE_RUNTIME__;
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  if (originalCreate) Object.defineProperty(URL, "createObjectURL", originalCreate); else Reflect.deleteProperty(URL, "createObjectURL");
  if (originalRevoke) Object.defineProperty(URL, "revokeObjectURL", originalRevoke); else Reflect.deleteProperty(URL, "revokeObjectURL");
});

function respond(payload: Uint8Array, mime: string, disposition?: string) {
  const headers: Record<string, string> = { "content-type": mime };
  if (disposition) headers["content-disposition"] = disposition;
  vi.stubGlobal("fetch", vi.fn(async () => new Response(payload, { headers })));
}

describe("dictation download consumes the original response", () => {
  it.each([
    ["WAV", "audio/wav", wav, "wav"],
    ["WAV parameters", "audio/wav; codecs=pcm", wav, "wav"],
    ["WAV alias", "audio/x-wav", wav, "wav"],
    ["WebM", "audio/webm", webm, "webm"],
    ["MP4", "audio/mp4", mp4, "mp4"],
    ["OGG", "audio/ogg", bytes("OggS-kept-audio"), "ogg"],
    ["MP3", "audio/mpeg", bytes("ID3-kept-audio"), "mp3"],
    ["unknown MIME with WAV", "application/octet-stream", wav, "wav"],
    ["unknown bytes", "application/octet-stream", bytes("UNKNOWN_AUDIO"), "bin"],
  ])("uses the backend filename and preserves %s bytes, MIME and metadata", async (_label, mime, payload, extension) => {
    const filename = "dictation-" + record.id + "." + extension;
    respond(payload, mime, `attachment; filename="${filename}"`);
    const before = JSON.stringify(record);
    await downloadDictationRecording(record);
    expect(clicks).toEqual([{ filename, href: "blob:kept-audio-1", attached: true }]);
    expect(blobs).toHaveLength(1);
    expect(Array.from(new Uint8Array(await blobs[0].arrayBuffer()))).toEqual(Array.from(payload));
    expect(blobs[0].type.replace(/;\s*/g, ";")).toBe(mime.replace(/;\s*/g, ";"));
    expect(JSON.stringify(record)).toBe(before);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toContain("/api/voice/recordings/" + record.id + "/audio");
    expect(document.querySelector('a[download]')).toBeNull();
    expect(revoke).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("pagehide"));
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:kept-audio-1");
  });

  it.each([
    ["audio/aac", bytes("AAC_BYTES"), "aac"],
    ["audio/x-flac", bytes("fLaC_BYTES"), "flac"],
    ["audio/x-m4a", mp4, "m4a"],
    ["audio/mp3", bytes("MP3_BYTES"), "mp3"],
    ["video/mp4", mp4, "mp4"],
    ["application/ogg", bytes("OggS_BYTES"), "ogg"],
    ["audio/vnd.wave", wav, "wav"],
    ["audio/wave; codecs=pcm", wav, "wav"],
    ["video/webm", webm, "webm"],
    ["application/octet-stream", wav, "wav"],
    ["application/octet-stream", webm, "webm"],
    ["application/octet-stream", mp4, "mp4"],
    ["application/octet-stream", bytes("OggS_BYTES"), "ogg"],
    ["application/octet-stream", bytes("fLaC_BYTES"), "flac"],
    ["application/octet-stream", bytes("ID3_UNKNOWN_TO_BACKEND"), "bin"],
    ["application/octet-stream", bytes("RIFF"), "bin"],
  ])("uses the existing backend MIME/container fallback for %s when the filename header is absent", async (mime, payload, extension) => {
    respond(payload, mime);
    await downloadDictationRecording({ ...record, mime_type: mime });
    expect(clicks[0].filename).toBe("dictation-" + record.id + "." + extension);
    expect(Array.from(new Uint8Array(await blobs[0].arrayBuffer()))).toEqual(Array.from(payload));
  });

  it.each([
    ['attachment; filename="server-original.wav"', "server-original.wav"],
    ["attachment; filename=server-original.wav", "server-original.wav"],
    ["attachment; filename=legacy.wav; filename*=UTF-8''%E5%8E%9F%E9%9F%B3%E9%A2%91.wav", "原音频.wav"],
    ['attachment; filename="../outside.wav"', "dictation-kept-recording-id.wav"],
    ['attachment; filename="C:\\outside.wav"', "dictation-kept-recording-id.wav"],
    ["attachment; filename*=UTF-8''%ZZ", "dictation-kept-recording-id.wav"],
  ])("accepts a legal response basename and otherwise uses the audio contract: %s", async (disposition, expected) => {
    respond(wav, "audio/wav", disposition);
    await downloadDictationRecording(record);
    expect(clicks[0].filename).toBe(expected);
  });

  it("preserves the public Blob playback API and requested cancellation signal", async () => {
    const controller = new AbortController(); respond(wav, "audio/wav", 'attachment; filename="server.wav"');
    const blob = await fetchDictationRecordingAudio(record.id, controller.signal);
    expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual(Array.from(wav));
    expect(blob.type).toBe("audio/wav");
    expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(false);
    expect(clicks).toHaveLength(0); expect(blobs).toHaveLength(0);
  });

  it("forwards caller cancellation through the existing timed audio request", async () => {
    const controller = new AbortController(); controller.abort(new Error("original read cancelled"));
    vi.stubGlobal("fetch", vi.fn(async (_url, options) => { options?.signal?.throwIfAborted(); return new Response(wav); }));
    await expect(fetchDictationRecordingAudio(record.id, controller.signal)).rejects.toThrow("original read cancelled");
    expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(clicks).toHaveLength(0); expect(blobs).toHaveLength(0);
  });

  it("does not start a download when the original read fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ detail: "recording deleted" }), { status: 404 })));
    await expect(downloadDictationRecording(record)).rejects.toThrow("recording deleted");
    expect(blobs).toHaveLength(0); expect(clicks).toHaveLength(0);
  });

  it("awaits the existing native save operation with original filename and bytes", async () => {
    let finish!: (saved: boolean) => void;
    const saveFile = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
    window.__MINICODE_RUNTIME__ = { desktop: { platformInfo: { isDesktop: true }, saveFile } } as unknown as NonNullable<Window["__MINICODE_RUNTIME__"]>;
    respond(wav, "audio/wav", 'attachment; filename="native-original.wav"');
    let completed = false; const saving = downloadDictationRecording(record).then(() => { completed = true; });
    await vi.waitFor(() => expect(saveFile).toHaveBeenCalledOnce());
    expect(saveFile.mock.calls[0][0]).toBe("native-original.wav");
    expect(Array.from(saveFile.mock.calls[0][1])).toEqual(Array.from(wav));
    expect(completed).toBe(false); expect(blobs).toHaveLength(0); expect(clicks).toHaveLength(0);
    finish(true); await saving; expect(completed).toBe(true);
  });
});
