/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DictationSetupApp, DictationSetupWindow } from "./DictationSetupWindow";
import { dictationController } from "../composer/dictation-controller";
import { useAppStore } from "../stores";
import { defaultWorkbenchPreferences, dictationPreferencesOf } from "../lib/workbench-preferences";
import type { DictationSetupRuntime } from "../desktop/dictation-runtime";
import type { DictationEnableResult, DictationHotkeyState, DictationSetupState, NativeDictationEvent } from "../desktop/runtime";
import { pushToast } from "../overlays/ToastContainer";

vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));
let nativeEvent: ((event: NativeDictationEvent) => void) | undefined;
let recordingTime = 1000;
const stopTrack = vi.fn();
const recorders: MediaRecorder[] = [];
const voiceService = { provider: "custom", label: "Trial ASR", endpoint: "https://speech.example/v1", compatible: true, configured: true, can_attempt: true, reason: "", last_check: null };
const stored = { id: "trial-original-recording", created_at: 1, mime_type: "audio/webm", language: "zh", duration_ms: 300, status: "saved", conversation_id: "", workspace_root: "", text: "", error: "" };
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const granted: DictationSetupState = { supported: true, holdHotkey: "Fn", microphone: "granted", inputMonitoring: "granted", accessibility: true };

function runtimeFixture(initial = granted) {
  let setup = { ...initial }, token = "", sequence = 0;
  const hotkeys: DictationHotkeyState = { available: true, holdHotkey: "Fn", toggleHotkey: "", listenerStatus: "ready", error: "" };
  const runtime = {
    locale: "zh-CN", get: vi.fn(async () => hotkeys), getSetup: vi.fn(async () => setup),
    getPreferences: vi.fn(async () => dictationPreferencesOf(useAppStore.getState().workbenchPreferences)),
    getLocalRuntime: vi.fn(async () => ({ apiBaseUrl: "http://127.0.0.1:8000", runtimeToken: "fixture-local", revision: 1 })),
    openProviderSettings: vi.fn(async () => true), requestPermission: vi.fn(async (_permission: "microphone" | "inputMonitoring" | "accessibility") => setup),
    enable: vi.fn(async (): Promise<DictationEnableResult> => ({ success: true })), close: vi.fn(async () => {}), started: vi.fn(async () => true),
    insert: vi.fn(async () => true), complete: vi.fn(async (_token: string) => {}),
    onEvent: vi.fn((listener: NonNullable<typeof nativeEvent>) => { nativeEvent = listener; return () => { nativeEvent = undefined; }; }),
    onState: vi.fn((_listener: (state: DictationHotkeyState) => void) => () => {}), onError: vi.fn((_listener: (message: string) => void) => () => {}),
    trialPress: vi.fn(async (pressed: boolean) => {
      if (pressed) {
        token = "trial-" + ++sequence;
        nativeEvent!({ action: "start", token, targetKind: "trial", pendingConfirmation: true });
        nativeEvent!({ action: "confirm", token, targetKind: "trial" });
      } else nativeEvent!({ action: "stop", token, targetKind: "trial" });
    }),
    trialCancel: vi.fn(async () => { nativeEvent!({ action: "cancel", token, targetKind: "trial" }); }),
  } satisfies DictationSetupRuntime;
  window.__MINICODE_DICTATION_SETUP__ = runtime;
  return { runtime, setSetup(value: DictationSetupState) { setup = value; } };
}

beforeEach(() => {
  recordingTime = 1000; nativeEvent = undefined; recorders.length = 0; vi.clearAllMocks();
  vi.spyOn(Date, "now").mockImplementation(() => recordingTime);
  class Recorder {
    state = "inactive"; mimeType = "audio/webm";
    ondataavailable?: (event: { data: Blob }) => void; onstop?: () => void;
    constructor() { recorders.push(this as unknown as MediaRecorder); }
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; this.ondataavailable?.({ data: new Blob(["trial-original-audio"]) }); this.onstop?.(); }
  }
  class Meter {
    createAnalyser() { return { fftSize: 256, getByteTimeDomainData: (samples: Uint8Array) => samples.fill(128) }; }
    createMediaStreamSource() { return { connect() {} }; } async resume() {} async close() {}
  }
  vi.stubGlobal("MediaRecorder", Recorder); vi.stubGlobal("AudioContext", Meter);
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1)); vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ scale() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {} } as unknown as CanvasRenderingContext2D);
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] })) } });
  vi.stubGlobal("fetch", vi.fn(async url => response(String(url).includes("/status") ? voiceService : String(url).includes("/transcribe") ? { text: "周末去远足。" } : stored)));
  useAppStore.setState({ draft: "保留主窗口的草稿", conversationId: "main-draft-owner", workingDirectory: "/fixture/main", activeSideChatId: null, sideChats: {},
    workbenchPreferences: { ...defaultWorkbenchPreferences, speechEnabled: true, speechModel: "trial-asr", speechLanguage: "zh", dictationDictionary: ["MiniCode", "完整词组,不拆开"] } });
});
afterEach(async () => {
  await act(() => dictationController.settle()); cleanup(); delete window.__MINICODE_DICTATION_SETUP__;
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

it("follows actual permission receipts and closes only after successful shortcut registration", async () => {
  const f = runtimeFixture({ ...granted, microphone: "not-determined", inputMonitoring: "denied", accessibility: false });
  let current: DictationSetupState = { ...granted, microphone: "not-determined", inputMonitoring: "denied", accessibility: false };
  f.runtime.requestPermission.mockImplementation(async permission => {
    current = permission === "microphone" ? { ...current, microphone: "granted" } : permission === "inputMonitoring" ? { ...current, inputMonitoring: "granted" } : { ...current, accessibility: true };
    f.setSetup(current); return current;
  });
  render(<DictationSetupWindow runtime={f.runtime} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "允许 麦克风" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "允许 麦克风" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "允许 麦克风" })).toBeNull());
  expect(f.runtime.close).not.toHaveBeenCalled(); expect(f.runtime.enable).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "允许 输入监控" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "允许 输入监控" })).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "允许 辅助功能" }));
  fireEvent.click(await screen.findByRole("button", { name: "完成" }));
  await waitFor(() => expect(f.runtime.close).toHaveBeenCalledTimes(1));
  expect(f.runtime.requestPermission.mock.calls.map(([permission]) => permission)).toEqual(["microphone", "inputMonitoring", "accessibility"]);
  expect(f.runtime.enable).toHaveBeenCalledTimes(1); expect(useAppStore.getState().draft).toBe("保留主窗口的草稿");
});

it("keeps denied permission and the actual registration error visible without closing setup", async () => {
  const f = runtimeFixture({ ...granted, microphone: "denied" });
  render(<DictationSetupWindow runtime={f.runtime} />);
  fireEvent.click(await screen.findByRole("button", { name: "打开设置 麦克风" }));
  await waitFor(() => expect(f.runtime.requestPermission).toHaveBeenCalledWith("microphone"));
  expect(screen.getByRole("button", { name: "打开设置 麦克风" })).toBeTruthy(); expect(f.runtime.close).not.toHaveBeenCalled();
  f.setSetup(granted); act(() => window.dispatchEvent(new Event("focus")));
  f.runtime.enable.mockResolvedValue({ success: false, reason: "shortcut-conflict", error: "fixture native registration conflict" });
  fireEvent.click(await screen.findByRole("button", { name: "完成" }));
  expect((await screen.findByRole("alert")).textContent).toContain("fixture native registration conflict");
  expect(f.runtime.close).not.toHaveBeenCalled(); expect(screen.getByRole("button", { name: "完成" })).toBeTruthy();
});

it("preserves a real permission read failure and retries the actual read", async () => {
  const f = runtimeFixture(); f.runtime.getSetup.mockRejectedValueOnce(new Error("fixture macOS permission query failed"));
  render(<DictationSetupWindow runtime={f.runtime} />);
  expect((await screen.findByRole("alert")).textContent).toContain("fixture macOS permission query failed");
  expect(screen.queryByRole("button", { name: "完成" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByRole("button", { name: "完成" });
  expect(f.runtime.getSetup).toHaveBeenCalledTimes(2); expect(screen.queryByRole("alert")).toBeNull();
});

it("retries the same saved trial audio and inserts the transcript only into the Notes example", async () => {
  const f = runtimeFixture(); let attempts = 0;
  vi.mocked(fetch).mockImplementation(async url => String(url).includes("/transcribe")
    ? ++attempts === 1 ? response({ detail: "fixture ASR temporary failure" }, 502) : response({ text: "周末去远足。" })
    : response(String(url).includes("/status") ? voiceService : stored));
  render(<DictationSetupWindow runtime={f.runtime} />); await screen.findByRole("button", { name: "完成" });
  const key = screen.getByRole("button", { name: "按住 Fn 按钮以试用听写" }); fireEvent.click(key);
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("recording")); recordingTime += 300; fireEvent.click(key);
  expect((await screen.findByRole("alert")).textContent).toContain("fixture ASR temporary failure");
  expect(pushToast).not.toHaveBeenCalled(); fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByText("周末去远足。");
  const calls = vi.mocked(fetch).mock.calls;
  expect(calls.filter(([url]) => String(url).endsWith("/recordings"))).toHaveLength(1);
  expect(calls.filter(([url]) => String(url).endsWith("trial-original-recording/transcribe"))).toHaveLength(2);
  expect((calls[1][1]!.body as FormData).get("audio")).toHaveProperty("size", "trial-original-audio".length);
  expect(recorders).toHaveLength(1); expect(f.runtime.insert).not.toHaveBeenCalled(); expect(f.runtime.complete).toHaveBeenCalledExactlyOnceWith("trial-1");
  expect(useAppStore.getState().draft).toBe("保留主窗口的草稿"); expect(useAppStore.getState().conversationId).toBe("main-draft-owner");
});

it("cancels an unconfirmed trial through Escape without saving audio or closing the window", async () => {
  const f = runtimeFixture();
  f.runtime.trialPress.mockImplementation(async pressed => { if (pressed) nativeEvent!({ action: "start", token: "unconfirmed-trial", targetKind: "trial", pendingConfirmation: true }); });
  f.runtime.trialCancel.mockImplementation(async () => { nativeEvent!({ action: "cancel", token: "unconfirmed-trial", targetKind: "trial" }); });
  render(<DictationSetupWindow runtime={f.runtime} />); await screen.findByRole("button", { name: "完成" });
  const key = screen.getByRole("button", { name: "按住 Fn 按钮以试用听写" }); fireEvent.click(key);
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("recording")); recordingTime += 300;
  fireEvent.keyDown(key, { key: "Escape", code: "Escape" });
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("idle"));
  expect(f.runtime.trialCancel).toHaveBeenCalledTimes(1); expect(f.runtime.close).not.toHaveBeenCalled(); expect(fetch).toHaveBeenCalledTimes(1);
  expect(stopTrack).toHaveBeenCalled(); expect(useAppStore.getState().draft).toBe("保留主窗口的草稿");
});

it("keeps a late trial transcript in history when its setup window loses ownership", async () => {
  const f = runtimeFixture(); let finish!: (value: Response) => void;
  vi.mocked(fetch).mockImplementation(async url => String(url).includes("/transcribe") ? new Promise(resolve => { finish = resolve; }) : response(String(url).includes("/status") ? voiceService : stored));
  render(<DictationSetupWindow runtime={f.runtime} />); await screen.findByRole("button", { name: "完成" });
  const key = screen.getByRole("button", { name: "按住 Fn 按钮以试用听写" }); fireEvent.click(key);
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("recording")); recordingTime += 300; fireEvent.click(key);
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); finish(response({ text: "晚到的听写" })); });
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("idle"));
  expect(screen.queryByText("晚到的听写")).toBeNull(); expect(f.runtime.insert).not.toHaveBeenCalled(); expect(f.runtime.complete).toHaveBeenCalledExactlyOnceWith("trial-1");
  expect(useAppStore.getState().draft).toBe("保留主窗口的草稿");
});

it("keeps retrying audio in the real transcribing state, rejects a second Fn session and cancels on hide", async () => {
  const f = runtimeFixture(); let finish!: (value: Response) => void, attempts = 0;
  vi.mocked(fetch).mockImplementation(async url => String(url).includes("/transcribe")
    ? ++attempts === 1 ? response({ detail: "fixture retryable ASR failure" }, 502) : new Promise(resolve => { finish = resolve; })
    : response(String(url).includes("/status") ? voiceService : stored));
  render(<DictationSetupWindow runtime={f.runtime} />); await screen.findByRole("button", { name: "完成" });
  const key = screen.getByRole("button", { name: "按住 Fn 按钮以试用听写" }); fireEvent.click(key);
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("recording")); recordingTime += 300; fireEvent.click(key);
  await screen.findByRole("alert"); fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  expect(dictationController.getSnapshot().phase).toBe("transcribing"); expect(dictationController.getTarget()).toMatchObject({ kind: "trial", token: "trial-1" });
  fireEvent.click(key); expect(f.runtime.trialPress.mock.calls.map(([pressed]) => pressed)).toEqual([true, false]);
  act(() => nativeEvent!({ action: "start", token: "second-Fn-session", targetKind: "trial", pendingConfirmation: true }));
  await waitFor(() => expect(f.runtime.complete).toHaveBeenCalledWith("second-Fn-session"));
  expect(dictationController.getTarget()).toMatchObject({ token: "trial-1" }); expect(recorders).toHaveLength(1);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); finish(response({ text: "隐藏时晚到的重试文字" })); });
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("idle"));
  expect(vi.mocked(fetch).mock.calls[3][1]!.signal).toHaveProperty("aborted", true);
  expect(screen.queryByText("隐藏时晚到的重试文字")).toBeNull(); expect(screen.queryByRole("alert")).toBeNull();
  expect(useAppStore.getState().draft).toBe("保留主窗口的草稿");
});

it("retries a failed local save using the captured audio and projects that storage error inline", async () => {
  const f = runtimeFixture(); let saves = 0;
  vi.mocked(fetch).mockImplementation(async url => String(url).includes("/status") ? response(voiceService) : String(url).includes("/transcribe")
    ? response({ text: "保存重试后转录" }) : ++saves === 1 ? response({ detail: "fixture local recording write failure" }, 507) : response(stored));
  render(<DictationSetupWindow runtime={f.runtime} />); await screen.findByRole("button", { name: "完成" });
  const key = screen.getByRole("button", { name: "按住 Fn 按钮以试用听写" }); fireEvent.click(key);
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("recording")); recordingTime += 300; fireEvent.click(key);
  expect((await screen.findByRole("alert")).textContent).toContain("fixture local recording write failure");
  expect(dictationController.getSnapshot().phase).toBe("save-error"); expect(pushToast).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "重试" })); await screen.findByText("保存重试后转录");
  expect(recorders).toHaveLength(1); expect(saves).toBe(2);
  const forms = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/recordings")).map(([, init]) => init!.body as FormData);
  expect(forms.map(form => (form.get("audio") as Blob).size)).toEqual(["trial-original-audio".length, "trial-original-audio".length]);
  expect(f.runtime.complete).toHaveBeenCalledExactlyOnceWith("trial-1"); expect(useAppStore.getState().draft).toBe("保留主窗口的草稿");
});

it("updates title, localized enable errors, controls, and document.lang when desktop locale changes after hide/reopen", async () => {
  const f = runtimeFixture();
  let pushLocale: ((locale: string) => void) | undefined;
  f.runtime.enable.mockResolvedValue({ success: false, reason: "permissions-required" });
  const runtime = {
    ...f.runtime,
    onLocale: vi.fn((callback: (locale: string) => void) => {
      pushLocale = callback;
      return () => { pushLocale = undefined; };
    }),
  };
  window.__MINICODE_DICTATION_SETUP__ = runtime;

  try {
    render(<DictationSetupApp runtime={runtime} />);
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(screen.getByRole("heading", { name: "在任意应用中语音输入" })).toBeTruthy();

    fireEvent.click(await screen.findByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("允许下方三项权限，然后重试。"));

    act(() => {
      runtime.locale = "en-US";
      pushLocale?.("en-US");
    });
    expect(document.documentElement.lang).toBe("en-US");
    expect(screen.getByRole("heading", { name: "Dictate anywhere" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Allow all three permissions below, then try again.");

    act(() => {
      runtime.locale = "en-GB";
      pushLocale?.("en-GB");
    });
    expect(document.documentElement.lang).toBe("en-GB");

    act(() => {
      runtime.locale = "zh-CN";
      pushLocale?.("zh-CN");
    });
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(screen.getByRole("heading", { name: "在任意应用中语音输入" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("允许下方三项权限，然后重试。");
    expect(f.runtime.requestPermission).not.toHaveBeenCalled();
    expect(f.runtime.trialPress).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("保留主窗口的草稿");
  } finally {
    document.documentElement.lang = "";
  }
});

it("W4FE2-10 & W4FE2-20: retries actual failed enable action, keeps Escape safe while recording/composing, resets pressed state on trialPress failure, and draws 1-sample waveform without NaN", async () => {
  const moveToSpy = vi.fn();
  const lineToSpy = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    scale() {},
    clearRect() {},
    beginPath() {},
    moveTo: moveToSpy,
    lineTo: lineToSpy,
    stroke() {},
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(dictationController, "getWaveform").mockReturnValue(new Uint8Array([128]));

  const f = runtimeFixture();
  f.runtime.enable
    .mockResolvedValueOnce({ success: false, reason: "shortcut-conflict", error: "first conflict" })
    .mockResolvedValueOnce({ success: true });
  render(<DictationSetupWindow runtime={f.runtime} />);
  const finishBtn = await screen.findByRole("button", { name: "完成" });

  // 1. IME composing Escape does not close window.
  fireEvent.keyDown(finishBtn, { key: "Escape", isComposing: true });
  expect(f.runtime.close).not.toHaveBeenCalled();

  // 2. Single-sample waveform renders finite coordinates (no NaN) and form-level Escape cancels trial without closing window.
  const key = screen.getByRole("button", { name: "按住 Fn 按钮以试用听写" });
  fireEvent.click(key);
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("recording"));
  expect(moveToSpy).toHaveBeenCalled();
  for (const [x, y] of [...moveToSpy.mock.calls, ...lineToSpy.mock.calls]) {
    expect(Number.isFinite(x)).toBe(true);
    expect(Number.isFinite(y)).toBe(true);
  }
  fireEvent.keyDown(finishBtn, { key: "Escape" });
  await waitFor(() => expect(dictationController.getSnapshot().phase).toBe("idle"));
  expect(f.runtime.trialCancel).toHaveBeenCalledTimes(1);
  expect(f.runtime.close).not.toHaveBeenCalled();

  // 3. trialPress(true) rejection clears pressed ref so subsequent blur does not invoke trialPress(false).
  f.runtime.trialPress.mockClear();
  f.runtime.trialPress.mockRejectedValueOnce(new Error("trial start failed"));
  fireEvent.click(key);
  expect((await screen.findByRole("alert")).textContent).toContain("trial start failed");
  fireEvent.blur(key);
  expect(f.runtime.trialPress).toHaveBeenCalledTimes(1);
  expect(f.runtime.trialPress).toHaveBeenCalledWith(true);

  // 4. Enable failure -> Retry button actually re-invokes runtime.enable() and closes on success.
  fireEvent.click(finishBtn);
  await waitFor(() => {
    expect(screen.getAllByRole("alert").some(el => el.textContent?.includes("first conflict"))).toBe(true);
  });
  expect(f.runtime.enable).toHaveBeenCalledTimes(1);
  const retryButtons = screen.getAllByRole("button", { name: "重试" });
  fireEvent.click(retryButtons[retryButtons.length - 1]);
  await waitFor(() => expect(f.runtime.enable).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(f.runtime.close).toHaveBeenCalledTimes(1));
});
