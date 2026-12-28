/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { VoiceSettings } from "./VoiceSettings";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { defaultWorkbenchPreferences } from "../lib/workbench-preferences";
import type { DictationRecording } from "../protocol/voice";

const originalCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL"), originalRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
const recording: DictationRecording = { id: "ui-original-audio-id", created_at: 1795950000, mime_type: "audio/wav", language: "zh", duration_ms: 10, status: "completed", conversation_id: "original-recording-owner", workspace_root: "/original/workspace", text: "original retained transcript", error: "" };
let clicks: Array<{ filename: string; attached: boolean }>, blobs: Blob[], requests: Array<{ url: string; method: string }>;
let payload: Uint8Array, responseMime: string, filename: string;
let microphoneAccess: ReturnType<typeof vi.fn>;
beforeEach(() => {
  delete window.__MINICODE_RUNTIME__; localStorage.clear();
  clicks = []; blobs = []; requests = [];
  payload = new TextEncoder().encode("RIFF\0\0\0\0WAVE-kept-original"); responseMime = "audio/wav"; filename = "dictation-ui-original-audio-id.wav";
  microphoneAccess = vi.fn();
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: Object.assign(new EventTarget(), { enumerateDevices: vi.fn(async () => []), getUserMedia: microphoneAccess }) });
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn((blob: Blob) => { blobs.push(blob); return "blob:ui-kept-original"; }) });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () { clicks.push({ filename: this.download, attached: document.body.contains(this) }); });
  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, speechEnabled: false, dictationDictionary: ["kept dictionary"] }, draft: "KEEP_VOICE_MAIN_DRAFT", messages: [], sideChats: {} });
  useAppStore.getState().ensureSideChat("voice-kept-side", { workspaceRoot: "/kept/side", permissionMode: "confirm", parentConversationId: "kept-parent" });
  useAppStore.getState().setSideChatDraft("voice-kept-side", "KEEP_VOICE_SIDE_DRAFT");
  vi.stubGlobal("fetch", vi.fn(async (url, options) => {
    const path = String(url); requests.push({ url: path, method: options?.method ?? "GET" });
    if (path.endsWith("/api/voice/recordings")) return new Response(JSON.stringify({ recordings: [recording] }));
    if (path.endsWith("/" + recording.id + "/audio")) return new Response(payload, { headers: { "content-type": responseMime, "content-disposition": `attachment; filename="${filename}"` } });
    if (path.includes("/api/voice/status")) return new Response(JSON.stringify({ provider: "custom", label: "controlled status", endpoint: "", compatible: false, configured: false, can_attempt: false, reason: "disabled", last_check: null }));
    throw new Error("Unexpected voice test endpoint: " + path);
  }));
});
afterEach(() => {
  cleanup(); window.dispatchEvent(new Event("pagehide")); delete window.__MINICODE_RUNTIME__;
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  if (originalCreate) Object.defineProperty(URL, "createObjectURL", originalCreate); else Reflect.deleteProperty(URL, "createObjectURL");
  if (originalRevoke) Object.defineProperty(URL, "revokeObjectURL", originalRevoke); else Reflect.deleteProperty(URL, "revokeObjectURL");
});

it.each([
  ["audio/wav; codecs=pcm", "wav"], ["audio/ogg", "ogg"], ["audio/mpeg", "mp3"], ["audio/mp4", "mp4"], ["audio/webm", "webm"], ["application/octet-stream", "bin"],
])("downloads %s through the visible menu, real protocol and shared Blob save consumer", async (mime, extension) => {
  responseMime = mime; filename = "dictation-" + recording.id + "." + extension;
  render(<LanguageProvider locale="zh-CN"><VoiceSettings /></LanguageProvider>);
  await screen.findByText(recording.text);
  fireEvent.click(screen.getByRole("button", { name: "录音操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "下载录音" }));
  await waitFor(() => expect(clicks).toEqual([{ filename, attached: true }]));
  expect(Array.from(new Uint8Array(await blobs[0].arrayBuffer()))).toEqual(Array.from(payload)); expect(blobs[0].type.replace(/;\s*/g, ";")).toBe(mime.replace(/;\s*/g, ";"));
  await waitFor(() => expect(screen.getByRole("button", { name: "录音操作" })).not.toHaveProperty("disabled", true));
  expect(screen.getByText(recording.text)).toBeTruthy();
  expect(requests.filter(item => item.url.endsWith("/audio"))).toEqual([{ url: expect.stringContaining("/" + recording.id + "/audio"), method: "GET" }]);
  expect(requests.every(item => item.method === "GET")).toBe(true);
  expect(microphoneAccess).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("KEEP_VOICE_MAIN_DRAFT");
  expect(useAppStore.getState().sideChats["voice-kept-side"].draft).toBe("KEEP_VOICE_SIDE_DRAFT");
  expect(useAppStore.getState().workbenchPreferences.dictationDictionary).toEqual(["kept dictionary"]);
  expect(useAppStore.getState().messages).toEqual([]);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  window.dispatchEvent(new Event("pagehide")); expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:ui-kept-original");
});
