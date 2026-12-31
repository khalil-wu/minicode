/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { VoiceInput } from "./VoiceInput";
import { dictationController } from "./dictation-controller";
import { defaultWorkbenchPreferences, dictationPreferencesOf, migrateWorkbenchPreferences } from "../lib/workbench-preferences";
import { useNativeDictation } from "../hooks/useNativeDictation";
import type { NativeDictationEvent } from "../desktop/runtime";
import { composerWindowOwnerId } from "../stores/composer-drafts";
import { pushToast } from "../overlays/ToastContainer";
let nativeEvent: ((event: NativeDictationEvent) => void) | undefined;
var nativeBridge: { get: ReturnType<typeof vi.fn>; started: ReturnType<typeof vi.fn>; complete: ReturnType<typeof vi.fn>; insert: ReturnType<typeof vi.fn>; onEvent: (listener: (event: NativeDictationEvent) => void) => () => void } | undefined;
vi.mock("../desktop/runtime", async original => ({ ...await original<typeof import("../desktop/runtime")>(), desktop: () => nativeBridge ? {
  dictation: { ...nativeBridge, getPreferences: async () => dictationPreferencesOf(useAppStore.getState().workbenchPreferences), getLocalRuntime: async () => ({ apiBaseUrl: "http://127.0.0.1:8000", runtimeToken: "fixture-local", revision: 1 }),
    migratePreferences: async () => useAppStore.getState().workbenchPreferences, openProviderSettings: async () => true },
  preferences: { get: async () => useAppStore.getState().workbenchPreferences },
} : undefined }));
function NativeHarness() { useNativeDictation(); return null; }
function createNativeBridge() {
  return { get: vi.fn(async () => ({ available: true })), started: vi.fn(async () => true), complete: vi.fn(async () => {}), insert: vi.fn(async () => true),
    onEvent: (listener: (event: NativeDictationEvent) => void) => { nativeEvent = listener; return () => { nativeEvent = undefined; }; } };
}
let recordingTime = 1000;
const stopTrack = vi.fn();
const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] }));
const recorders: Array<{ state: string; stop: () => void; onerror?: () => void }> = [];
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));
const available = { provider: "custom", label: "Test speech", endpoint: "https://speech.example/v1", compatible: true, configured: true, can_attempt: true, reason: "尚未验证", last_check: null };
const stored = { id: "actual-recording-id", created_at: 1, mime_type: "audio/webm", language: "zh", duration_ms: 1000, status: "saved", conversation_id: "conv_voice_test", workspace_root: "C:/voice", text: "", error: "" };
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
const nativeFetch = async (url: RequestInfo | URL) => json(String(url).includes("/status") ? available : String(url).includes("/transcribe") ? { text: "语音草稿" } : stored);
const statusCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => new URL(String(url)).pathname === "/api/voice/status");
const recordingCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => new URL(String(url)).pathname === "/api/voice/recordings");
const transcriptionCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => new URL(String(url)).pathname.endsWith("/transcribe"));
async function readyDictationButton() {
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "开始听写" });
  await waitFor(() => expect(button.disabled).toBe(false));
  return button;
}
async function startFromButton() { fireEvent.click(await readyDictationButton()); }

beforeEach(() => {
  vi.clearAllMocks(); recorders.length = 0; nativeBridge = undefined; nativeEvent = undefined; recordingTime = 1000;
  vi.spyOn(Date, "now").mockImplementation(() => recordingTime);
  class Recorder {
    state = "inactive"; mimeType = "audio/webm"; ondataavailable?: (event: { data: Blob }) => void; onstop?: () => void; onerror?: () => void;
    constructor() { recorders.push(this); }
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; this.ondataavailable?.({ data: new Blob(["original-audio"]) }); this.onstop?.(); }
  }
  class Meter {
    createAnalyser() { return { fftSize: 256, getByteTimeDomainData: (data: Uint8Array) => data.fill(128) }; }
    createMediaStreamSource() { return { connect() {} }; }
    async resume() {}
    async close() {}
  }
  vi.stubGlobal("MediaRecorder", Recorder); vi.stubGlobal("AudioContext", Meter);
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
  vi.stubGlobal("fetch", vi.fn(nativeFetch));
  useAppStore.setState({ conversationId: "conv_voice_test", workingDirectory: "C:/voice", draft: "原有内容", settingsOpen: false, sideChats: {}, activeSideChatId: null, isStreaming: false,
    workbenchPreferences: { ...defaultWorkbenchPreferences, speechEnabled: true, speechModel: "asr-test", dictationDictionary: ["MiniCode", "词组,保留原样"] } });
});

afterEach(async () => { await act(() => dictationController.settle()); cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("saves the actual audio before transcribing its ID and appending only the initiating owner's draft", async () => {
  render(<VoiceInput />);
  await startFromButton();
  fireEvent.click(await screen.findByRole("button", { name: "结束听写并转为草稿" }));
  await waitFor(() => expect(useAppStore.getState().draft).toBe("原有内容\n语音草稿"));
  expect(stopTrack).toHaveBeenCalled(); expect(fetch).toHaveBeenCalledTimes(4);
  const calls = vi.mocked(fetch).mock.calls;
  expect(calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    "/api/voice/status", "/api/voice/status", "/api/voice/recordings", "/api/voice/recordings/actual-recording-id/transcribe",
  ]);
  const form = recordingCalls()[0][1]!.body as FormData;
  expect(form.get("conversation_id")).toBe("conv_voice_test"); expect(form.get("workspace_root")).toBe("C:/voice");
  expect((form.get("audio") as Blob).size).toBe("original-audio".length);
  expect(String(transcriptionCalls()[0][0])).toContain("actual-recording-id/transcribe");
  expect(JSON.parse(String(transcriptionCalls()[0][1]!.body))).toMatchObject({ provider: "custom", expected_endpoint: available.endpoint, dictionary: ["MiniCode", "词组,保留原样"] });
});

it.each([
  { speechEnabled: false, speechModel: "asr-test" },
  { speechEnabled: true, speechModel: "" },
  { speechEnabled: true, speechModel: "   " },
])("keeps the Codex idle Dictate control and opens dictation setup without an enabled nonempty transcription model: %j", preferences => {
  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, ...preferences }, settingsOpen: false, settingsTab: "general" });
  render(<VoiceInput />);
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "开始听写" });
  expect(button.getAttribute("data-setup-needed")).toBe("true");
  expect(button.disabled).toBe(false);
  expect(getUserMedia).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "voice" });
  expect(getUserMedia).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
});

it("keeps the entry disabled until the actual capability response arrives", async () => {
  let respond!: (value: Response) => void;
  vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
  render(<VoiceInput />);
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "开始听写" });
  expect(button.disabled).toBe(true);
  fireEvent.click(button);
  expect(fetch).toHaveBeenCalledTimes(1); expect(getUserMedia).not.toHaveBeenCalled();
  await act(async () => { respond(json(available)); });
  expect((await readyDictationButton()).disabled).toBe(false);
  expect(getUserMedia).not.toHaveBeenCalled();
});

it.each([
  { compatible: false, configured: true, reason: "Messages 服务不支持听写" },
  { compatible: true, configured: false, reason: "服务认证未配置" },
])("keeps the idle Dictate control and opens setup when the real service cannot attempt dictation: %j", async service => {
  vi.mocked(fetch).mockResolvedValueOnce(json({ ...available, ...service, can_attempt: false }));
  useAppStore.setState({ settingsOpen: false, settingsTab: "general" });
  render(<VoiceInput />);
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "开始听写" });
  await waitFor(() => expect(button.getAttribute("data-setup-needed")).toBe("true"));
  expect(button.disabled).toBe(false);
  fireEvent.click(button);
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "voice" });
  expect(getUserMedia).not.toHaveBeenCalled(); expect(fetch).toHaveBeenCalledTimes(1);
});

it("keeps a configured service usable after a failed remote check and while a chat runs", async () => {
  useAppStore.setState({ isStreaming: true });
  vi.mocked(fetch).mockImplementation(async url => String(url).includes("/status")
    ? json({ ...available, last_check: { ok: false, at: 1, error: "previous remote outage" } }) : nativeFetch(url));
  render(<VoiceInput />); await startFromButton();
  await screen.findByRole("button", { name: "结束听写并转为草稿" });
  expect(getUserMedia).toHaveBeenCalledOnce(); expect(statusCalls()).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "放弃录音" }));
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("idle"));
  expect(transcriptionCalls()).toHaveLength(0);
  expect(useAppStore.getState().draft).toBe("原有内容");
});

it("rechecks current capability on click before capturing audio", async () => {
  vi.mocked(fetch).mockResolvedValueOnce(json(available)).mockResolvedValueOnce(json({
    ...available, configured: false, can_attempt: false, reason: "认证已移除",
  }));
  render(<VoiceInput />); await startFromButton();
  await waitFor(() => expect(useAppStore.getState()).toMatchObject({ modelsOpen: true }));
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("idle"));
  expect(pushToast).toHaveBeenCalledWith("认证已移除", "error");
  expect(statusCalls()).toHaveLength(2); expect(recordingCalls()).toHaveLength(0);
  expect(getUserMedia).not.toHaveBeenCalled();
});

it.each([{ speechProvider: "custom" }, { speechModel: "new-asr-model" }])(
  "ignores a late capability response after changing the selected routing: %j", async change => {
  const pending: Array<{ url: URL; signal: AbortSignal; resolve: (value: Response) => void }> = [];
  vi.mocked(fetch).mockImplementation((url, init) => new Promise(resolve => {
    pending.push({ url: new URL(String(url)), signal: init!.signal!, resolve });
  }));
  render(<VoiceInput />);
  await waitFor(() => expect(pending).toHaveLength(1));
  act(() => useAppStore.getState().setWorkbenchPreferences(change));
  await waitFor(() => expect(pending).toHaveLength(2));
  expect(pending[0].signal.aborted).toBe(true);
  expect(pending[1].url.searchParams.get("provider")).toBe(change.speechProvider ?? "");
  expect(pending[1].url.searchParams.get("model")).toBe(change.speechModel ?? "asr-test");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "开始听写" }).disabled).toBe(true);
  await act(async () => { pending[1].resolve(json({ ...available, configured: false, can_attempt: false })); });
  await waitFor(() => expect(screen.getByRole("button", { name: "开始听写" }).getAttribute("data-setup-needed")).toBe("true"));
  await act(async () => { pending[0].resolve(json(available)); });
  expect(screen.getByRole("button", { name: "开始听写" }).getAttribute("data-setup-needed")).toBe("true");
  expect(getUserMedia).not.toHaveBeenCalled();
});

it.each(["dictation:service-changed", "focus"])("refreshes idle capability on %s without starting capture", async eventName => {
  let canAttempt = true;
  vi.mocked(fetch).mockImplementation(async url => String(url).includes("/status")
    ? json({ ...available, configured: canAttempt, can_attempt: canAttempt }) : nativeFetch(url));
  render(<VoiceInput />); await readyDictationButton();
  canAttempt = false;
  act(() => window.dispatchEvent(new Event(eventName)));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "开始听写" }).disabled).toBe(true);
  await waitFor(() => expect(screen.getByRole("button", { name: "开始听写" }).getAttribute("data-setup-needed")).toBe("true"));
  canAttempt = true;
  act(() => window.dispatchEvent(new Event(eventName)));
  await readyDictationButton();
  expect(statusCalls()).toHaveLength(3); expect(getUserMedia).not.toHaveBeenCalled();
});

it("retains recording controls when a focus refresh reports unavailable capability", async () => {
  let canAttempt = true;
  vi.mocked(fetch).mockImplementation(async url => String(url).includes("/status")
    ? json({ ...available, configured: canAttempt, can_attempt: canAttempt }) : nativeFetch(url));
  render(<VoiceInput />); await startFromButton();
  await screen.findByRole("button", { name: "结束听写并转为草稿" });
  canAttempt = false;
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(statusCalls()).toHaveLength(3);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "结束听写并转为草稿" }).disabled).toBe(false);
  expect(screen.getByRole("meter", { name: "麦克风音量" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "放弃录音" }));
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("idle"));
  await waitFor(() => expect(screen.getByRole("button", { name: "开始听写" }).getAttribute("data-setup-needed")).toBe("true"));
  expect(recordingCalls()).toHaveLength(0);
  expect(transcriptionCalls()).toHaveLength(0); expect(stopTrack).toHaveBeenCalled();
});

it("retains a failed-save retry and its original audio when capability becomes unavailable", async () => {
  let canAttempt = true, failSave = true;
  vi.mocked(fetch).mockImplementation(async url => {
    if (String(url).includes("/status")) return json({ ...available, configured: canAttempt, can_attempt: canAttempt });
    if (String(url).endsWith("/recordings") && failSave) { failSave = false; throw new Error("local save unavailable"); }
    return nativeFetch(url);
  });
  render(<VoiceInput />); await startFromButton();
  fireEvent.click(await screen.findByRole("button", { name: "结束听写并转为草稿" }));
  await screen.findByRole("button", { name: "重试保存录音" });
  canAttempt = false;
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(statusCalls()).toHaveLength(3);
  const retry = screen.getByRole<HTMLButtonElement>("button", { name: "重试保存录音" });
  expect(retry.disabled).toBe(false); fireEvent.click(retry);
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("idle"));
  await waitFor(() => expect(screen.getByRole("button", { name: "开始听写" }).getAttribute("data-setup-needed")).toBe("true"));
  expect(recorders).toHaveLength(1); expect(recordingCalls()).toHaveLength(2);
  const [first, second] = recordingCalls().map(([, init]) => init!.body as FormData);
  expect((first.get("audio") as Blob).size).toBe("original-audio".length);
  expect((second.get("audio") as Blob).size).toBe("original-audio".length);
  expect(second.get("duration_ms")).toBe(first.get("duration_ms"));
  expect(second.get("status")).toBe("saved");
  expect(transcriptionCalls()).toHaveLength(1); expect(useAppStore.getState().draft).toBe("原有内容\n语音草稿");
});

it.each([
  { conversationId: "conv_other_voice", draft: "另一个聊天的草稿" },
  { workingDirectory: "C:/other-workspace", draft: "隐藏工作区的草稿" },
])("retains interrupted audio on owner navigation without sending it to a provider: %j", async patch => {
  render(<VoiceInput />); await startFromButton();
  await screen.findByRole("button", { name: "结束听写并转为草稿" });
  act(() => useAppStore.setState(patch));
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("idle"));
  const form = recordingCalls()[0][1]!.body as FormData;
  expect(form.get("status")).toBe("interrupted"); expect(form.get("conversation_id")).toBe("conv_voice_test");
  expect(statusCalls()).toHaveLength(2); expect(recordingCalls()).toHaveLength(1); expect(transcriptionCalls()).toHaveLength(0);
  expect(useAppStore.getState().draft).toBe(patch.draft);
});

it.each([{ speechProvider: "custom" }, { speechModel: "another-asr" }, { microphoneId: "another-microphone" }, { speechEnabled: false }])(
  "releases capture and retains real audio when routing preferences change: %j", async change => {
  render(<VoiceInput />); await startFromButton();
  await screen.findByRole("button", { name: "结束听写并转为草稿" });
  act(() => useAppStore.getState().setWorkbenchPreferences(change));
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("idle"));
  expect(stopTrack).toHaveBeenCalled(); expect(screen.queryByRole("meter")).toBeNull();
  expect(statusCalls()).toHaveLength("speechProvider" in change || "speechModel" in change ? 3 : 2);
  expect(recordingCalls()).toHaveLength(1); expect(transcriptionCalls()).toHaveLength(0);
  expect((recordingCalls()[0][1]!.body as FormData).get("status")).toBe("interrupted");
});

it("discards cancelled recordings immediately without entering transcribing or posting to the backend", async () => {
  const seenPhases: string[] = [];
  const unsubscribe = dictationController.subscribe(() => seenPhases.push(dictationController.getSnapshot().phase));
  try {
    render(<VoiceInput />); await startFromButton();
    fireEvent.click(await screen.findByRole("button", { name: "放弃录音" }));
    await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("idle"));
    expect(seenPhases).not.toContain("transcribing");
    expect(statusCalls()).toHaveLength(2); expect(recordingCalls()).toHaveLength(0); expect(transcriptionCalls()).toHaveLength(0);
    expect(useAppStore.getState().draft).toBe("原有内容");
  } finally {
    unsubscribe();
  }
});

it("prioritizes Escape to cancel active dictation without interrupting a streaming turn or posting cancelled audio", async () => {
  useAppStore.setState({ isStreaming: true });
  const bubbleEscape = vi.fn();
  window.addEventListener("keydown", bubbleEscape);
  try {
    render(<VoiceInput />); await startFromButton();
    await screen.findByRole("button", { name: "结束听写并转为草稿" });
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("idle"));
    expect(bubbleEscape).not.toHaveBeenCalled();
    expect(recordingCalls()).toHaveLength(0);
    expect(transcriptionCalls()).toHaveLength(0);
    expect(stopTrack).toHaveBeenCalled();
  } finally {
    window.removeEventListener("keydown", bubbleEscape);
  }
});

it("retains the saved recording for in-place retry when transcription fails and inserts into the initiating draft on retry", async () => {
  let failTranscribe = true;
  vi.mocked(fetch).mockImplementation(async url => {
    if (String(url).includes("/transcribe") && failTranscribe) {
      failTranscribe = false;
      return new Response(JSON.stringify({ detail: "upstream 503" }), { status: 503 });
    }
    return nativeFetch(url);
  });
  render(<VoiceInput />); await startFromButton();
  fireEvent.click(await screen.findByRole("button", { name: "结束听写并转为草稿" }));
  const retryBtn = await screen.findByRole("button", { name: "重试转写" });
  expect(dictationController.getSnapshot().phase).toBe("transcribe-error");
  expect(screen.getByRole("button", { name: "关闭转写失败提示" })).toBeTruthy();
  expect(recordingCalls()).toHaveLength(1);
  expect(transcriptionCalls()).toHaveLength(1);
  expect(useAppStore.getState().draft).toBe("原有内容");

  fireEvent.click(retryBtn);
  await waitFor(() => expect(useAppStore.getState().draft).toBe("原有内容\n语音草稿"));
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("idle"));
  expect(recordingCalls()).toHaveLength(1);
  expect(transcriptionCalls()).toHaveLength(2);
});

it("does not inject a late transcript into a newly selected conversation", async () => {
  let complete!: (value: Response) => void;
  vi.mocked(fetch).mockImplementation(async url => String(url).includes("/transcribe") ? new Promise(resolve => { complete = resolve; }) : nativeFetch(url));
  render(<VoiceInput />); await startFromButton();
  fireEvent.click(await screen.findByRole("button", { name: "结束听写并转为草稿" }));
  await waitFor(() => expect(complete).toBeTypeOf("function"));
  act(() => useAppStore.setState({ conversationId: "new-chat", draft: "keep new draft" }));
  await act(async () => { complete(json({ text: "late transcript" })); });
  expect(useAppStore.getState().draft).toBe("keep new draft");
  expect(transcriptionCalls()[0][1]!.signal!.aborted).toBe(true);
});

it("keeps the same captured audio available for a failed-save retry", async () => {
  let failSave = true;
  vi.mocked(fetch).mockImplementation(async url => {
    if (String(url).endsWith("/recordings") && failSave) { failSave = false; throw new Error("fixture local persistence unavailable"); }
    return nativeFetch(url);
  });
  render(<VoiceInput />); await startFromButton();
  fireEvent.click(await screen.findByRole("button", { name: "结束听写并转为草稿" }));
  fireEvent.click(await screen.findByRole("button", { name: "重试保存录音" }));
  await waitFor(() => expect(useAppStore.getState().draft).toBe("原有内容\n语音草稿"));
  expect(recorders).toHaveLength(1);
  const uploads = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/recordings"));
  expect((uploads[0][1]!.body as FormData).get("duration_ms")).toBe((uploads[1][1]!.body as FormData).get("duration_ms"));
});

it("native side-chat ownership appends to that side draft while preserving the main draft", async () => {
  useAppStore.getState().ensureSideChat("side-owner", { workspaceRoot: "C:/voice", permissionMode: "auto" });
  useAppStore.setState({ activeSideChatId: "side-owner" }); useAppStore.getState().setSideChatDraft("side-owner", "侧聊原稿");
  await act(() => dictationController.start({ kind: "side", id: "side-owner", workspaceRoot: "C:/voice", windowOwnerId: composerWindowOwnerId() }));
  act(() => dictationController.stop());
  await waitFor(() => expect(useAppStore.getState().sideChats["side-owner"].draft).toBe("侧聊原稿\n语音草稿"));
  expect(useAppStore.getState().draft).toBe("原有内容");
});

it("the unload barrier waits for actual audio storage without waiting for remote transcription", async () => {
  let saved!: (value: Response) => void;
  vi.mocked(fetch).mockImplementation(async url => String(url).endsWith("/recordings") ? new Promise(resolve => { saved = resolve; }) : nativeFetch(url));
  await act(() => dictationController.start());
  let settled = false;
  const closing = dictationController.settle().then(() => { settled = true; });
  await waitFor(() => expect(saved).toBeTypeOf("function")); expect(settled).toBe(false);
  await act(async () => { saved(json(stored)); await closing; });
  expect(settled).toBe(true); expect(fetch).toHaveBeenCalledTimes(2);
});

it("migrates vocabulary once as one intact entry and uses only the dictionary array afterward", () => {
  const migrated = migrateWorkbenchPreferences({ speechVocabulary: "  MiniCode, TypeScript、项目名称  ", proseSize: 21 });
  expect(migrated.dictationDictionary).toEqual(["MiniCode, TypeScript、项目名称"]);
  expect(migrated).not.toHaveProperty("speechVocabulary"); expect(migrated.proseSize).toBe(21);
  expect(migrateWorkbenchPreferences({ ...migrated, dictationDictionary: [], speechVocabulary: "obsolete" }).dictationDictionary).toEqual([]);
});

it("updates the shared dictionary and device cache from the latest other-window preferences without touching authored drafts", () => {
  const next = { ...useAppStore.getState().workbenchPreferences, dictationDictionary: ["other-window phrase"], microphoneId: "other-window-device" };
  localStorage.setItem("minicode.workbench.preferences", JSON.stringify(next));
  act(() => window.dispatchEvent(new StorageEvent("storage", { key: "minicode.workbench.preferences", storageArea: localStorage })));
  expect(useAppStore.getState().workbenchPreferences).toMatchObject({ dictationDictionary: ["other-window phrase"], microphoneId: "other-window-device" });
  expect(useAppStore.getState().draft).toBe("原有内容");
});

it("native external events use the shared recorder and original insertion token, leaving all drafts editable", async () => {
  nativeBridge = createNativeBridge();
  render(<NativeHarness />);
  act(() => nativeEvent!({ action: "start", token: "native-owner-token", targetKind: "external" }));
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("recording"));
  recordingTime += 300;
  act(() => nativeEvent!({ action: "stop", token: "native-owner-token", targetKind: "external" }));
  await waitFor(() => expect(nativeBridge!.insert).toHaveBeenCalledWith("native-owner-token", "语音草稿"));
  expect(nativeBridge.complete).toHaveBeenCalledWith("native-owner-token"); expect(recorders).toHaveLength(1);
  expect(useAppStore.getState().draft).toBe("原有内容");
});

it("an app settings input target that changes is retained in history without injecting into the primary draft", async () => {
  const input = document.createElement("input"); document.body.append(input); input.focus();
  nativeBridge = createNativeBridge();
  render(<NativeHarness />);
  act(() => nativeEvent!({ action: "start", token: "app-input-token", targetKind: "composer" }));
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("recording"));
  input.remove(); recordingTime += 300;
  act(() => nativeEvent!({ action: "stop", token: "app-input-token", targetKind: "composer" }));
  await waitFor(() => expect(nativeBridge!.complete).toHaveBeenCalledWith("app-input-token"));
  expect(nativeBridge.insert).not.toHaveBeenCalled(); expect(useAppStore.getState().draft).toBe("原有内容");
  expect(String(vi.mocked(fetch).mock.calls[2][0])).toContain("actual-recording-id/transcribe");
});



it("an unchanged app settings input consumes the original native session without writing the primary chat", async () => {
  const input = document.createElement("input"); document.body.append(input); input.focus();
  nativeBridge = createNativeBridge();
  render(<NativeHarness />);
  act(() => nativeEvent!({ action: "start", token: "unchanged-app-input", targetKind: "composer" }));
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("recording"));
  recordingTime += 300;
  act(() => nativeEvent!({ action: "stop", token: "unchanged-app-input", targetKind: "composer" }));
  await waitFor(() => expect(nativeBridge!.insert).toHaveBeenCalledWith("unchanged-app-input", "语音草稿"));
  expect(document.activeElement).toBe(input); expect(useAppStore.getState().draft).toBe("原有内容"); input.remove();
});

it("does not assign an unknown side-chat workspace to the currently active primary owner", async () => {
  useAppStore.getState().ensureSideChat("unknown-root-side", { workspaceRoot: "C:/original-side", permissionMode: "auto" });
  const { workspaceRoot: _removed, ...unknown } = useAppStore.getState().sideChats["unknown-root-side"];
  useAppStore.setState({ activeSideChatId: "unknown-root-side", sideChats: { "unknown-root-side": unknown } });
  const container = document.createElement("div"); container.className = "composer-container"; container.dataset.dictationSideChat = "unknown-root-side";
  const input = document.createElement("textarea"); container.append(input); document.body.append(container); input.focus();
  await act(() => dictationController.start());
  expect(getUserMedia).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("原有内容"); container.remove();
});

it("retains audio rather than transcribing with changed provider credentials at the same endpoint", async () => {
  await act(() => dictationController.start());
  act(() => window.dispatchEvent(new CustomEvent("dictation:service-changed", { detail: { provider: "custom" } })));
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("idle"));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect((vi.mocked(fetch).mock.calls[1][1]!.body as FormData).get("status")).toBe("interrupted");
  expect(useAppStore.getState().draft).toBe("原有内容");
});


it("cancels an unconfirmed native press without saving audio or a transcript", async () => {
  nativeBridge = createNativeBridge(); render(<NativeHarness />);
  act(() => nativeEvent!({ action: "start", token: "unconfirmed-press", targetKind: "external", pendingConfirmation: true }));
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("recording"));
  recordingTime += 400;
  act(() => nativeEvent!({ action: "cancel", token: "unconfirmed-press", targetKind: "external" }));
  await waitFor(() => expect(nativeBridge!.complete).toHaveBeenCalledExactlyOnceWith("unconfirmed-press"));
  expect(fetch).toHaveBeenCalledTimes(1); expect(nativeBridge.insert).not.toHaveBeenCalled();
  expect(stopTrack).toHaveBeenCalled(); expect(useAppStore.getState().draft).toBe("原有内容");
});

it.each([249, 250])("saves native audio only at the actual 250ms boundary: %dms", async duration => {
  nativeBridge = createNativeBridge(); render(<NativeHarness />);
  act(() => nativeEvent!({ action: "start", token: "duration-boundary", targetKind: "external" }));
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("recording"));
  recordingTime += duration;
  act(() => nativeEvent!({ action: "stop", token: "duration-boundary", targetKind: "external" }));
  await waitFor(() => expect(nativeBridge!.complete).toHaveBeenCalledWith("duration-boundary"));
  if (duration < 250) { expect(fetch).toHaveBeenCalledTimes(1); expect(nativeBridge.insert).not.toHaveBeenCalled(); }
  else {
    expect(fetch).toHaveBeenCalledTimes(3); expect(nativeBridge.insert).toHaveBeenCalledWith("duration-boundary", "语音草稿");
    expect((vi.mocked(fetch).mock.calls[1][1]!.body as FormData).get("duration_ms")).toBe("250");
  }
});

it("accepts a native confirmation and release in the same event turn", async () => {
  nativeBridge = createNativeBridge(); render(<NativeHarness />);
  act(() => nativeEvent!({ action: "start", token: "same-turn-confirmation", targetKind: "external", pendingConfirmation: true }));
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("recording")); recordingTime += 250;
  act(() => {
    nativeEvent!({ action: "confirm", token: "same-turn-confirmation", targetKind: "external" });
    nativeEvent!({ action: "stop", token: "same-turn-confirmation", targetKind: "external" });
  });
  await waitFor(() => expect(nativeBridge!.insert).toHaveBeenCalledWith("same-turn-confirmation", "语音草稿"));
  expect(nativeBridge.complete).toHaveBeenCalledExactlyOnceWith("same-turn-confirmation");
});

it("keeps a new native session when the previous acknowledgement, completion and events arrive late", async () => {
  nativeBridge = createNativeBridge();
  let oldAck!: (accepted: boolean) => void, oldComplete!: () => void;
  nativeBridge.started.mockReturnValueOnce(new Promise<boolean>(resolve => { oldAck = resolve; }));
  nativeBridge.complete.mockReturnValueOnce(new Promise<void>(resolve => { oldComplete = resolve; }));
  render(<NativeHarness />);
  act(() => nativeEvent!({ action: "start", token: "old-owner", targetKind: "external", pendingConfirmation: true }));
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("recording"));
  act(() => nativeEvent!({ action: "cancel", token: "old-owner", targetKind: "external" }));
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("idle"));
  act(() => nativeEvent!({ action: "start", token: "new-owner", targetKind: "external" }));
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("recording"));
  await act(async () => { oldAck(false); oldComplete(); });
  act(() => {
    nativeEvent!({ action: "confirm", token: "old-owner", targetKind: "external" });
    nativeEvent!({ action: "cancel", token: "old-owner", targetKind: "external" });
    nativeEvent!({ action: "stop", token: "old-owner", targetKind: "external" });
  });
  expect(dictationController.getSnapshot().phase).toBe("recording"); expect(dictationController.getTarget()).toMatchObject({ token: "new-owner" });
  recordingTime += 300;
  act(() => nativeEvent!({ action: "stop", token: "new-owner", targetKind: "external" }));
  await waitFor(() => expect(nativeBridge!.insert).toHaveBeenCalledExactlyOnceWith("new-owner", "语音草稿"));
  expect(nativeBridge.complete.mock.calls.map(([token]) => token)).toEqual(["old-owner", "new-owner"]);
  expect(recorders).toHaveLength(2); expect(useAppStore.getState().draft).toBe("原有内容");
});

it("DICT-03/DICT-04/W11UI-28: falls back across 3 microphone tiers, ducks media, normalizes dictionary, and surfaces recovery/permission bars", async () => {
  const { applyDictationDictionary, normalizeDictationDictionary } = await import("./dictation-controller");
  expect(normalizeDictationDictionary(["  MiniCode ", "minicode", "agentLoop"])).toEqual(["MiniCode", "agentLoop"]);
  expect(applyDictationDictionary("please check mini code and agent loop in routes_voice.py", ["MiniCode", "agentLoop", "routes_voice.py"]))
    .toBe("please check MiniCode and agentLoop in routes_voice.py");

  const mediaEl = document.createElement("audio");
  Object.defineProperty(mediaEl, "paused", { configurable: true, value: false });
  mediaEl.volume = 0.8;
  document.body.appendChild(mediaEl);

  const enumerateDevices = vi.fn(async () => [{ kind: "audioinput", deviceId: "usb-mic-2", label: "USB Mic" }]);
  getUserMedia
    .mockRejectedValueOnce(new DOMException("missing exact", "OverconstrainedError"))
    .mockRejectedValueOnce(new DOMException("default busy", "NotReadableError"))
    .mockResolvedValueOnce({ getTracks: () => [{ stop: stopTrack }] });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia, enumerateDevices } });
  useAppStore.setState({
    workbenchPreferences: {
      ...useAppStore.getState().workbenchPreferences,
      microphoneId: "missing-mic",
      dictationDictionary: ["MiniCode", "TypeScript"],
    },
  });
  vi.mocked(fetch).mockImplementation(async (url) =>
    String(url).includes("/transcribe") ? json({ text: "hello mini code" }) : nativeFetch(url),
  );

  render(<VoiceInput />);
  await startFromButton();
  await screen.findByTestId("dictation-waveform");
  expect(getUserMedia).toHaveBeenCalledTimes(3);
  expect(mediaEl.volume).toBeLessThanOrEqual(0.12);

  // DICT-04: Toggle sound mute chime preference directly from recording bar.
  const soundToggle = screen.getByTestId("dictation-sound-toggle");
  fireEvent.click(soundToggle);
  expect(localStorage.getItem("minicode.dictation.soundsMuted")).toBe("true");
  fireEvent.click(soundToggle);
  expect(localStorage.getItem("minicode.dictation.soundsMuted")).toBe("false");

  fireEvent.click(screen.getByRole("button", { name: "结束听写并转为草稿" }));
  await waitFor(() => expect(useAppStore.getState().draft).toBe("原有内容\nhello MiniCode"));
  expect(mediaEl.volume).toBeCloseTo(0.8, 2);
  mediaEl.remove();

  // Permission denial enters permission-error recovery bar instead of vanishing silently,
  // preserving lastTranscript for one-click re-insertion.
  getUserMedia.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
  await startFromButton();
  const recoveryBar = await screen.findByTestId("dictation-recovery-bar");
  expect(recoveryBar.getAttribute("data-error-category")).toBe("permission");
  expect(screen.getByTestId("dictation-open-mic-settings")).toBeTruthy();
  expect(screen.getByTestId("dictation-recovery-transcript").textContent).toBe("hello MiniCode");
  fireEvent.click(screen.getByTestId("dictation-insert-transcript"));
  await waitFor(() => expect(useAppStore.getState().draft).toBe("原有内容\nhello MiniCode\nhello MiniCode"));
  fireEvent.click(screen.getByRole("button", { name: "关闭转写失败提示" }));
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("idle"));
});
