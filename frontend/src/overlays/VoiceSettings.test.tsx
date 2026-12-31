/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { VoiceSettings } from "./VoiceSettings";
import { LanguageProvider } from "../i18n";
import { pushToast } from "./ToastContainer";
import { useAppStore } from "../stores";
import { defaultWorkbenchPreferences } from "../lib/workbench-preferences";
import type { DictationHotkeyState, DictationSetupState } from "../desktop/runtime";
import type { VoiceServiceStatus } from "../protocol/voice";
const supported: VoiceServiceStatus = { provider: "custom", label: "自定义服务", endpoint: "https://speech.example/v1", compatible: true, configured: true, can_attempt: true, reason: "配置未验证", last_check: null };
const recording = { id: "original-audio-id", created_at: 1792430000, mime_type: "audio/webm", language: "zh", duration_ms: 1250, status: "failed", conversation_id: "original-owner", workspace_root: "C:/original", text: "saved transcript", error: "actual earlier provider error" };
let recordings = [recording];
let service: VoiceServiceStatus = supported;
let nativeCapture: ((result: { value?: string | null; error?: string }) => void) | undefined;
function nativeBridge(holdHotkey = "Ctrl+Shift+Space") {
  let state: DictationHotkeyState = { available: true, holdHotkey, toggleHotkey: "", error: "" };
  const setup: DictationSetupState = { supported: true, holdHotkey, microphone: "granted", inputMonitoring: "granted", accessibility: true };
  return { getLocalRuntime: vi.fn(async () => ({ apiBaseUrl: "http://127.0.0.1:8000", runtimeToken: "local", revision: 1 })), get: vi.fn(async () => state), onState: vi.fn(() => () => {}), suspend: vi.fn(async () => {}),
    configure: vi.fn(async (patch: Partial<DictationHotkeyState>) => { state = { ...state, ...patch }; return state; }),
    getSetup: vi.fn(async () => setup), openSetup: vi.fn(async () => {}), captureShortcut: vi.fn(async (_value: boolean) => {}),
    onCapture: vi.fn((listener: NonNullable<typeof nativeCapture>) => { nativeCapture = listener; return () => { nativeCapture = undefined; }; }) };
}
var bridge: ReturnType<typeof nativeBridge> | undefined;
var preferencesBridge: { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn>; onChanged: ReturnType<typeof vi.fn> } | undefined;
var realtimeVoiceMock: {
  setHotkey: ReturnType<typeof vi.fn>;
  getHotkeyState: ReturnType<typeof vi.fn>;
  onHotkey?: ReturnType<typeof vi.fn>;
} | undefined;
var desktopMock: { dictation?: ReturnType<typeof nativeBridge>; preferences?: typeof preferencesBridge; realtimeVoice?: typeof realtimeVoiceMock } | undefined;
function syncDesktopMock() {
  desktopMock = (bridge || preferencesBridge || realtimeVoiceMock)
    ? { ...(bridge ? { dictation: bridge } : {}), ...(preferencesBridge ? { preferences: preferencesBridge } : {}), ...(realtimeVoiceMock ? { realtimeVoice: realtimeVoiceMock } : {}) }
    : undefined;
}
vi.mock("../desktop/runtime", async original => ({
  ...await original<typeof import("../desktop/runtime")>(),
  desktop: () => {
    if (!desktopMock && (bridge || preferencesBridge || realtimeVoiceMock)) syncDesktopMock();
    if (desktopMock && ((desktopMock.dictation !== bridge) || (desktopMock.preferences !== preferencesBridge) || (desktopMock.realtimeVoice !== realtimeVoiceMock))) syncDesktopMock();
    return desktopMock;
  },
}));
vi.mock("./ToastContainer", () => ({ pushToast: vi.fn() }));
let mediaDevices: EventTarget & { enumerateDevices: ReturnType<typeof vi.fn>; getUserMedia: ReturnType<typeof vi.fn> };
let stopMicrophone: ReturnType<typeof vi.fn>;
beforeEach(() => {
  bridge = undefined; preferencesBridge = undefined; realtimeVoiceMock = undefined; desktopMock = undefined; nativeCapture = undefined;
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  recordings = [recording];
  service = supported;
  stopMicrophone = vi.fn();
  mediaDevices = Object.assign(new EventTarget(), { enumerateDevices: vi.fn(async () => []),
    getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: stopMicrophone }] })) });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: mediaDevices });
  useAppStore.setState({ runtimeCapabilities: null, workbenchPreferences: { ...defaultWorkbenchPreferences, speechEnabled: true, speechModel: "asr-current", dictationDictionary: ["MiniCode", "术语,保留"] }, currentProvider: "custom", currentProviderBaseUrl: "", draft: "keep current draft" });
  vi.stubGlobal("fetch", vi.fn(async url => new Response(JSON.stringify(String(url).includes("/status") ? service : String(url).includes("/transcribe") ? { text: "retried original recording" } : { recordings }))));
});
afterEach(() => { cleanup(); delete window.__MINICODE_RUNTIME__; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function enableVoiceChat() {
  useAppStore.setState({ runtimeCapabilities: {
    realtime: { enabled: true, configured: true, transports: ["websocket"], version: "v2", model: "gpt-realtime", inputSampleRate: 24000, inputChannels: 1 },
  } });
}

it("does not expose the missing global helper path or suppress registration errors", async () => {
  bridge = nativeBridge();
  bridge.get.mockResolvedValue({ available: false, holdHotkey: "", toggleHotkey: "", error: "spawn /isolated/Voice Worker/dictation-macos ENOENT" });
  const view = render(<VoiceSettings />);
  expect(await screen.findByText("此应用当前无法使用全局听写。")).toBeTruthy();
  expect(view.queryByText(/dictation-macos/)).toBeNull();
  view.rerender(<VoiceSettings active={false} />);
  bridge.get.mockResolvedValue({ available: true, holdHotkey: "Fn", toggleHotkey: "", error: "shortcut conflict" });
  view.rerender(<VoiceSettings active />);
  expect(await screen.findByText("shortcut conflict")).toBeTruthy();
});

it("keeps voice language next to the microphone, and playback preferences under Dictation", async () => {
  render(<VoiceSettings />);
  await screen.findByText("saved transcript");
  const main = screen.getByRole("heading", { name: "常规" }).closest("section")!;
  expect(Array.from(main.querySelectorAll(".settings-row-title"), el => el.textContent)).toEqual(["麦克风", "语言"]);
  const dictation = screen.getByRole("heading", { name: "听写" }).closest("section")!;
  for (const id of ["voice-always-live-transcribe-toggle", "voice-playback-ducking-toggle", "voice-dictation-chimes-toggle"]) {
    expect(dictation.contains(screen.getByTestId(id))).toBe(true);
  }
  expect(screen.getByRole("switch", { name: "始终显示实时转写文本" })).toBeTruthy();
  expect(screen.getByText("从头显示听写的转录文本")).toBeTruthy();
  expect(screen.getByRole("switch", { name: "降低其他应用的音量" })).toBeTruthy();
  expect(screen.getByText("语音输入时，自动调低其他应用的音量")).toBeTruthy();
  expect(screen.getByText("开始和停止时播放提示音")).toBeTruthy();
  expect(screen.getByRole("switch", { name: "开启或关闭听写提示音" })).toBeTruthy();
  const language = screen.getByRole("button", { name: "语音语言，当前：自动检测" });
  expect(main.contains(language)).toBe(true);
  fireEvent.click(language);
  fireEvent.click(await screen.findByRole("option", { name: "粤语" }));
  await waitFor(() => expect(useAppStore.getState().workbenchPreferences.speechLanguage).toBe("yue"));
  expect(mediaDevices.getUserMedia).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("keep current draft");
});

it("uses Source voice controls without custom service diagnostics or unavailable global shortcuts", async () => {
  render(<VoiceSettings />); await screen.findByText("saved transcript");
  for (const name of ["检测服务", "配置服务", "管理服务商", "重新读取语音配置", "刷新麦克风"]) expect(screen.queryByRole("button", { name })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "转录模型" })).toBeNull();
  expect(screen.queryByRole("switch", { name: "启用听写" })).toBeNull();
  expect(screen.queryByRole("button", { name: "听写快捷键" })).toBeNull();
  expect(screen.getByText("此设备上最近的 20 条录音")).toBeTruthy();
  expect(screen.getByText("听写应能识别的词语或短语")).toBeTruthy();
  expect(vi.mocked(fetch).mock.calls.every(([url]) => !String(url).includes("/check"))).toBe(true);
});

it("retries the selected stored ID after a failed observation using current provider and dictionary without writing any draft", async () => {
  recordings = [{ ...recording, text: "" }];
  service = { ...supported, last_check: { ok: false, at: 1792430100, error: "previous transcription failed" } };
  render(<VoiceSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "重新转录" }));
  await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("original-audio-id/transcribe"))).toBe(true));
  const request = vi.mocked(fetch).mock.calls.find(([url]) => String(url).includes("/transcribe"))!;
  expect(JSON.parse(String(request[1]!.body))).toEqual({ provider: "custom", expected_endpoint: supported.endpoint, model: "asr-current", dictionary: ["MiniCode", "术语,保留"] });
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/status"))).toHaveLength(2);
  expect(mediaDevices.getUserMedia).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("keep current draft");
});

it("copies only the selected transcript and deletes only its saved ID", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  render(<VoiceSettings />); await screen.findByText("saved transcript");
  expect(screen.queryByRole("button", { name: "重新转录" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "复制听写文本" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("saved transcript"));
  await waitFor(() => expect((screen.getByRole("button", { name: "录音操作" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "录音操作" }));
  expect(screen.getAllByRole("menuitem").map(item => item.textContent)).toEqual(["下载录音", "删除"]);
  fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
  await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url, options]) => String(url).endsWith("/original-audio-id") && options?.method === "DELETE")).toBe(true));
});

it("shows the actual audio-only recording status and keeps retries unavailable without dictation", async () => {
  recordings = [
    { ...recording, id: "cancelled-audio", status: "cancelled", text: "", error: "" },
    { ...recording, id: "interrupted-audio", status: "interrupted", text: "", error: "interrupted provider request" },
    { ...recording, id: "saved-audio", status: "saved", text: "", error: "" },
  ];
  useAppStore.getState().setWorkbenchPreferences({ speechEnabled: false });
  render(<VoiceSettings />);
  await screen.findByText("录音已取消");
  expect(screen.getByText("录音已中断")).toBeTruthy();
  expect(screen.getByText("录音已保存")).toBeTruthy();
  expect(screen.getByText("interrupted provider request")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "复制听写文本" })).toBeNull();
  expect(screen.queryByRole("button", { name: "重新转录" })).toBeNull();
});

it("edits, adds, trims, and removes individual dictionary entries in the one persisted array", async () => {
  render(<VoiceSettings />);
  const first = screen.getByRole("textbox", { name: "词典条目 1" });
  fireEvent.change(first, { target: { value: "  Kubernetes  " } }); fireEvent.blur(first);
  expect(useAppStore.getState().workbenchPreferences.dictationDictionary).toEqual(["Kubernetes", "术语,保留"]);
  fireEvent.click(screen.getByRole("button", { name: "添加条目" }));
  const third = screen.getByRole("textbox", { name: "词典条目 3" });
  fireEvent.change(third, { target: { value: "中文项目" } }); fireEvent.blur(third);
  expect(useAppStore.getState().workbenchPreferences.dictationDictionary).toEqual(["Kubernetes", "术语,保留", "中文项目"]);
  fireEvent.click(screen.getByRole("button", { name: "移除词典条目 2" }));
  expect(useAppStore.getState().workbenchPreferences.dictationDictionary).toEqual(["Kubernetes", "中文项目"]);
  expect(JSON.parse(localStorage.getItem("minicode.workbench.preferences")!)).not.toHaveProperty("speechVocabulary");
});

it("retains a disconnected selected microphone and refreshes from actual devicechange events", async () => {
  useAppStore.getState().setWorkbenchPreferences({ microphoneId: "saved-mic" });
  const { rerender } = render(<VoiceSettings active={false} />);
  expect(mediaDevices.enumerateDevices).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "麦克风设备，当前：已选择的麦克风" })).toHaveProperty("disabled", true);
  rerender(<VoiceSettings active />); await waitFor(() => expect(mediaDevices.enumerateDevices).toHaveBeenCalledTimes(1));
  mediaDevices.enumerateDevices.mockResolvedValue([{ deviceId: "other-mic", label: "Other microphone", kind: "audioinput" }]);
  act(() => mediaDevices.dispatchEvent(new Event("devicechange")));
  fireEvent.click(await screen.findByRole("button", { name: "麦克风设备，当前：不可用的麦克风" }));
  await screen.findByRole("option", { name: "Other microphone" });
  expect(screen.queryByRole("option", { name: "不可用的麦克风" })).toBeNull();
  expect(useAppStore.getState().workbenchPreferences.microphoneId).toBe("saved-mic");
  fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
  mediaDevices.enumerateDevices.mockResolvedValue([{ deviceId: "saved-mic", label: "USB 麦克风", kind: "audioinput" }]);
  act(() => mediaDevices.dispatchEvent(new Event("devicechange")));
  expect(await screen.findByRole("button", { name: "麦克风设备，当前：USB 麦克风" })).toBeTruthy();
  expect(mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
});

it("requests microphone access only on a real open, keeps loading through the device read and releases the stream", async () => {
  let allow!: (stream: { getTracks: () => { stop: typeof stopMicrophone }[] }) => void;
  let enumerate!: (devices: { deviceId: string; label: string; kind: string }[]) => void;
  mediaDevices.getUserMedia.mockReturnValueOnce(new Promise(resolve => { allow = resolve; }));
  mediaDevices.enumerateDevices.mockResolvedValueOnce([]).mockReturnValueOnce(new Promise(resolve => { enumerate = resolve; }));
  render(<VoiceSettings />);
  await waitFor(() => expect(mediaDevices.enumerateDevices).toHaveBeenCalledTimes(1));
  expect(mediaDevices.getUserMedia).not.toHaveBeenCalled();
  const trigger = screen.getByRole("button", { name: "麦克风设备，当前：系统默认" });
  fireEvent(trigger, new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  fireEvent.click(trigger, { detail: 1 });
  expect(screen.getByRole("listbox").style.width).toBe("240px");
  expect(mediaDevices.getUserMedia).toHaveBeenCalledExactlyOnceWith({ audio: true });
  expect(screen.getByRole("status").textContent).toContain("正在加载麦克风");
  expect(screen.queryByText("未找到麦克风")).toBeNull();
  await act(async () => allow({ getTracks: () => [{ stop: stopMicrophone }] }));
  await waitFor(() => expect(mediaDevices.enumerateDevices).toHaveBeenCalledTimes(2));
  expect(stopMicrophone).not.toHaveBeenCalled();
  expect(screen.getByRole("status").textContent).toContain("正在加载麦克风");
  await act(async () => enumerate([
    { deviceId: "default", label: "Default alias", kind: "audioinput" },
    { deviceId: "", label: "Unexposed device", kind: "audioinput" },
    { deviceId: "usb", label: "USB microphone", kind: "audioinput" },
    { deviceId: "camera", label: "Camera", kind: "videoinput" },
  ]));
  expect(screen.getAllByRole("option").map(option => option.textContent)).toEqual(["系统默认Default alias", "USB microphone"]);
  expect(screen.getByRole("separator")).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
  expect(stopMicrophone).toHaveBeenCalledTimes(1);
  expect(useAppStore.getState().draft).toBe("keep current draft");
});

it("keeps a real permission denial in the menu while refetching actual devices", async () => {
  mediaDevices.getUserMedia.mockRejectedValueOnce(new DOMException("Microphone permission denied", "NotAllowedError"));
  mediaDevices.enumerateDevices.mockResolvedValue([{ deviceId: "known", label: "Known microphone", kind: "audioinput" }]);
  render(<VoiceSettings />);
  await waitFor(() => expect(mediaDevices.enumerateDevices).toHaveBeenCalledTimes(1));
  const trigger = screen.getByRole("button", { name: "麦克风设备，当前：系统默认" });
  fireEvent.click(trigger);
  expect((await screen.findByRole("alert")).textContent).toContain("Microphone permission denied");
  expect(mediaDevices.enumerateDevices).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("option", { name: "Known microphone" })).toBeTruthy();
  expect(screen.queryByText("未找到麦克风")).toBeNull();
  expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  expect(stopMicrophone).not.toHaveBeenCalled();
});

it("retries actual enumeration failures by reopening and stops granted streams on both outcomes", async () => {
  mediaDevices.enumerateDevices.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("Device enumeration failed"));
  render(<VoiceSettings />);
  await waitFor(() => expect(mediaDevices.enumerateDevices).toHaveBeenCalledTimes(1));
  const trigger = screen.getByRole("button", { name: "麦克风设备，当前：系统默认" });
  fireEvent.click(trigger);
  expect((await screen.findByRole("alert")).textContent).toContain("Device enumeration failed");
  expect(stopMicrophone).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
  fireEvent.click(trigger);
  await waitFor(() => expect(screen.getByRole("status").textContent).toContain("未找到麦克风"));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getAllByRole("option")).toHaveLength(1);
  expect(stopMicrophone).toHaveBeenCalledTimes(2);
});

it("closes the microphone menu when hidden and still releases an already requested stream", async () => {
  let allow!: (stream: { getTracks: () => { stop: typeof stopMicrophone }[] }) => void;
  mediaDevices.getUserMedia.mockReturnValueOnce(new Promise(resolve => { allow = resolve; }));
  const view = render(<VoiceSettings />);
  await waitFor(() => expect(mediaDevices.enumerateDevices).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "麦克风设备，当前：系统默认" }));
  view.rerender(<VoiceSettings active={false} />);
  expect(screen.queryByRole("listbox")).toBeNull();
  await act(async () => allow({ getTracks: () => [{ stop: stopMicrophone }] }));
  expect(stopMicrophone).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
});

it("disables microphone selection when the actual device API is unavailable", () => {
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
  render(<VoiceSettings />);
  const trigger = screen.getByRole("button", { name: "麦克风设备，当前：系统默认" });
  expect(trigger).toHaveProperty("disabled", true);
  expect(screen.getByText("此设备不支持选择麦克风。")).toBeTruthy();
  fireEvent.click(trigger);
  expect(screen.queryByRole("listbox")).toBeNull();
});

it("captures native hold and optional single-tap settings only when the actual bridge is available", async () => {
  bridge = nativeBridge();
  render(<VoiceSettings />); await screen.findByRole("button", { name: "听写快捷键" });
  expect(screen.queryByRole("button", { name: "单击听写快捷键" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "高级" }));
  fireEvent.click(screen.getByRole("button", { name: "单击听写快捷键" }));
  fireEvent.keyDown(window, { key: "F12", code: "F12", altKey: true });
  await waitFor(() => expect(bridge!.configure).toHaveBeenCalledWith({ toggleHotkey: "Alt+F12" }));
  expect(bridge.suspend).toHaveBeenCalledWith(true);
  await waitFor(() => expect(bridge!.suspend).toHaveBeenCalledWith(false));
  expect(screen.getByRole("button", { name: "单击听写快捷键" }).closest(".voice-shortcut-control")!.querySelector(".voice-shortcut-value")!.textContent).toBe("Alt+F12");
});

it("keeps the successful native binding when registration fails and releases capture when hidden", async () => {
  bridge = nativeBridge(); bridge.configure.mockRejectedValueOnce(new Error("fixture native shortcut conflict"));
  const { rerender } = render(<VoiceSettings />); await screen.findByRole("button", { name: "听写快捷键" });
  fireEvent.click(screen.getByRole("button", { name: "听写快捷键" })); fireEvent.keyDown(window, { key: "F11", code: "F11", altKey: true });
  expect((await screen.findByRole("alert")).textContent).toContain("fixture native shortcut conflict");
  expect(screen.getByRole("button", { name: "听写快捷键" }).closest(".voice-shortcut-control")!.querySelector(".voice-shortcut-value")!.textContent).toBe("Ctrl+Shift+Space");
  fireEvent.click(screen.getByRole("button", { name: "听写快捷键" })); rerender(<VoiceSettings active={false} />);
  fireEvent.keyDown(window, { key: "F10", code: "F10", altKey: true });
  expect(bridge.configure).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(bridge!.suspend).toHaveBeenCalledWith(false));
});

it("updates retry availability after provider persistence without changing provider or endpoint strings", async () => {
  recordings = [{ ...recording, text: "" }];
  render(<VoiceSettings />);
  expect(await screen.findByRole("button", { name: "重新转录" })).toBeTruthy();
  service = { ...supported, configured: false, can_attempt: false, reason: "Saved authentication was removed" };
  let finishStatus!: (response: Response) => void;
  vi.mocked(fetch).mockReturnValueOnce(new Promise(resolve => { finishStatus = resolve; }));
  act(() => window.dispatchEvent(new Event("dictation:service-changed")));
  await waitFor(() => expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/status"))).toHaveLength(2));
  expect(screen.queryByRole("button", { name: "重新转录" })).toBeNull();
  await act(async () => { finishStatus(new Response(JSON.stringify(service))); });
  expect(screen.queryByRole("button", { name: "重新转录" })).toBeNull();
  expect(screen.getByText("在提供商设置中填写音频转录模型以使用听写。")).toBeTruthy();
  expect(screen.getByText("actual earlier provider error")).toBeTruthy();
  expect(useAppStore.getState().draft).toBe("keep current draft");
});

it("refreshes service capability and the local recording list on focus only while the voice page is active", async () => {
  recordings = [{ ...recording, text: "" }];
  service = { ...supported, configured: false, can_attempt: false };
  const { rerender } = render(<VoiceSettings />);
  await screen.findByText("录音已保存");
  expect(screen.queryByRole("button", { name: "重新转录" })).toBeNull();
  service = supported;
  recordings = [{ ...recording, text: "" }, { ...recording, id: "recorded-elsewhere", text: "Newly saved transcript" }];
  act(() => window.dispatchEvent(new Event("focus")));
  expect(await screen.findByRole("button", { name: "重新转录" })).toBeTruthy();
  expect(await screen.findByText("Newly saved transcript")).toBeTruthy();
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/status"))).toHaveLength(2);
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/recordings"))).toHaveLength(2);
  rerender(<VoiceSettings active={false} />);
  act(() => {
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("dictation:service-changed"));
  });
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/status"))).toHaveLength(2);
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/recordings"))).toHaveLength(2);
  expect(useAppStore.getState().draft).toBe("keep current draft");
});


it("uses the real default microphone display name and persists the default alias without a hardware ID", async () => {
  mediaDevices.enumerateDevices.mockResolvedValue([
    { deviceId: "default", label: "Default - USB 麦克风", kind: "audioinput" },
    { deviceId: "hardware-usb", label: "USB 麦克风", kind: "audioinput" },
  ]);
  useAppStore.setState({ workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, microphoneId: "hardware-usb" } });
  render(<VoiceSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "麦克风设备，当前：USB 麦克风" }));
  fireEvent.click(await screen.findByRole("option", { name: /系统默认/ }));
  await waitFor(() => expect(useAppStore.getState().workbenchPreferences.microphoneId).toBe(""));
  const defaultTrigger = screen.getByRole("button", { name: "麦克风设备，当前：系统默认（USB 麦克风）" });
  expect(defaultTrigger.querySelector(".mc-select-trigger-label")?.textContent).toBe("系统默认");
  expect(defaultTrigger.querySelector(".mc-select-trigger-description")?.textContent).toBe("USB 麦克风");
  expect(useAppStore.getState().draft).toBe("keep current draft");
});

it.each([{ microphone: "denied" }, { inputMonitoring: "denied" }, { accessibility: false }])(
  "opens the actual Mac setup before recording a shortcut when permission is missing: %j", async missing => {
    Object.defineProperty(window, "__MINICODE_RUNTIME__", { configurable: true, value: { desktop: { platformInfo: { platform: "darwin" } } } });
    bridge = nativeBridge("Fn"); bridge.getSetup.mockResolvedValue({ supported: true, holdHotkey: "Fn", microphone: "granted", inputMonitoring: "granted", accessibility: true, ...missing } as DictationSetupState);
    render(<VoiceSettings />); fireEvent.click(await screen.findByRole("button", { name: "听写快捷键" }));
    await waitFor(() => expect(bridge!.openSetup).toHaveBeenCalledTimes(1));
    expect(bridge.captureShortcut).not.toHaveBeenCalled(); expect(bridge.suspend).not.toHaveBeenCalled(); expect(bridge.configure).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "设置" })).toBeTruthy();
  },
);

it("uses physical Mac Fn capture and releases its owner on save and while the voice page is hidden", async () => {
  Object.defineProperty(window, "__MINICODE_RUNTIME__", { configurable: true, value: { desktop: { platformInfo: { platform: "darwin" } } } });
  bridge = nativeBridge("Fn");
  const view = render(<VoiceSettings />); const trigger = await screen.findByRole("button", { name: "听写快捷键" });
  fireEvent.click(trigger); await waitFor(() => expect(bridge!.captureShortcut).toHaveBeenCalledWith(true));
  fireEvent.keyDown(window, { key: "F11", code: "F11", altKey: true }); expect(bridge.configure).not.toHaveBeenCalled();
  act(() => nativeCapture!({ value: "Fn+Space" }));
  await waitFor(() => expect(bridge!.configure).toHaveBeenCalledWith({ holdHotkey: "Fn+Space" }));
  expect(bridge.captureShortcut).toHaveBeenLastCalledWith(false); expect(bridge.suspend).toHaveBeenLastCalledWith(false);
  expect(screen.getByRole("button", { name: "听写快捷键" }).closest(".voice-shortcut-control")!.querySelector(".voice-shortcut-value")!.textContent).toBe("Fn+Space");
  fireEvent.click(screen.getByRole("button", { name: "听写快捷键" })); await waitFor(() => expect(bridge!.captureShortcut).toHaveBeenLastCalledWith(true));
  view.rerender(<VoiceSettings active={false} />);
  await waitFor(() => expect(bridge!.captureShortcut).toHaveBeenLastCalledWith(false));
  expect(nativeCapture).toBeUndefined(); expect(bridge.suspend).toHaveBeenLastCalledWith(false); expect(bridge.configure).toHaveBeenCalledTimes(1);
});

it("renders the Voice chat unavailable fallback and real capability status plus dictionary entry dividers", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const cssText = readFileSync(resolve(process.cwd(), "src/overlays/VoiceSettings.css"), "utf8");
  expect(cssText).toContain(".voice-dictionary-entry:not(:last-child)::after");
  useAppStore.setState({ runtimeCapabilities: null });
  const view = render(<VoiceSettings />);
  expect(await screen.findByText("语音聊天不可用")).toBeTruthy();
  expect(screen.getByText("你的账户或工作空间无法使用语音聊天")).toBeTruthy();
  const unavailable = screen.getByText("语音聊天不可用").closest(".settings-row")!;
  expect(unavailable.querySelector("svg")).toBeNull();
  expect(screen.queryByTestId("voice-realtime-hotkey-input")).toBeNull();
  act(() => {
    useAppStore.setState({
      runtimeCapabilities: {
        realtime: { enabled: true, configured: true, transports: ["websocket"], version: "v2", model: "gpt-realtime", inputSampleRate: 24000, inputChannels: 1 },
      } as never,
    });
  });
  await waitFor(() => expect((screen.getByTestId("voice-realtime-voice-choose") as HTMLButtonElement).disabled).toBe(false));
  const voiceRow = screen.getByText("选择用于新语音聊天的语音").closest(".settings-row")! as HTMLElement;
  expect(voiceRow.id).toBe("voice-realtime-voice");
  expect(voiceRow.getAttribute("data-settings-search-entry")).toBe("voice-realtime-voice");
  expect(view.getAllByText("语音").some(element => voiceRow.contains(element))).toBe(true);
  expect(screen.getByTestId("voice-realtime-hotkey-input")).toBeTruthy();
  expect(view.queryByText("实时语音会话")).toBeNull();
});


it("plays the selected local recording and releases its audio when stopped or the page is hidden", async () => {
  const player = { play: vi.fn(async () => {}), pause: vi.fn(), removeAttribute: vi.fn(), onended: null as null | (() => void), onerror: null as null | (() => void) };
  const audio = vi.fn(function () { return player; });
  vi.stubGlobal("Audio", audio);
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn(() => "blob:local-recording") });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
  const original = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((url, options) => String(url).endsWith("/audio") ? Promise.resolve(new Response(new Blob(["audio"], { type: "audio/webm" }))) : original(url, options));
  const view = render(<VoiceSettings />);
  fireEvent.click(await screen.findByRole("button", { name: /^播放从 .* 开始的录音$/ }));
  await waitFor(() => expect(player.play).toHaveBeenCalledOnce());
  expect(audio).toHaveBeenCalledWith("blob:local-recording");
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/original-audio-id/audio"))).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: /^停止播放从 .* 开始的录音$/ }));
  expect(player.pause).toHaveBeenCalledOnce();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:local-recording");
  fireEvent.click(screen.getByRole("button", { name: /^播放从 .* 开始的录音$/ }));
  await waitFor(() => expect(player.play).toHaveBeenCalledTimes(2));
  view.rerender(<VoiceSettings active={false} />);
  expect(player.pause).toHaveBeenCalledTimes(2);
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
  expect(mediaDevices.getUserMedia).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("keep current draft");
});

it("retires an audio read on navigation before it can create a player", async () => {
  let release!: (response: Response) => void;
  let signal!: AbortSignal;
  const original = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((url, options) => String(url).endsWith("/audio") ? new Promise(resolve => { release = resolve; signal = options!.signal!; }) : original(url, options));
  vi.stubGlobal("Audio", vi.fn());
  const view = render(<VoiceSettings />);
  fireEvent.click(await screen.findByRole("button", { name: /^播放从 .* 开始的录音$/ }));
  await waitFor(() => expect(release).toBeTypeOf("function"));
  view.rerender(<VoiceSettings active={false} />);
  expect(signal.aborted).toBe(true);
  await act(async () => release(new Response(new Blob(["retired audio"]))));
  expect(Audio).not.toHaveBeenCalled();
});

it("shows a real playback failure and restores the play control", async () => {
  const original = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((url, options) => String(url).endsWith("/audio") ? Promise.resolve(new Response("missing recording", { status: 404 })) : original(url, options));
  render(<VoiceSettings />);
  fireEvent.click(await screen.findByRole("button", { name: /^播放从 .* 开始的录音$/ }));
  await waitFor(() => expect(pushToast).toHaveBeenCalledWith("未能播放这段录音", "error"));
  expect(screen.queryByRole("button", { name: /^停止播放/ })).toBeNull();
});

it("shows all recordings only when clearing an actual selected-recording view", async () => {
  recordings = Array.from({ length: 22 }, (_, i) => ({ ...recording, id: `audio-${i}`, text: `Transcript ${i}` }));
  const showAll = vi.fn();
  const view = render(<VoiceSettings recordingId="audio-21" onShowAllRecordings={showAll} />);
  await screen.findByText("Transcript 21");
  expect(screen.queryByText("Transcript 0")).toBeNull();
  expect(document.querySelectorAll('.voice-history-row[data-selected="true"]')).toHaveLength(1);
  const heading = screen.getByRole("heading", { name: "最近录音", level: 2 });
  const focus = vi.spyOn(heading, "focus");
  const all = screen.getByRole("button", { name: "显示全部录音" });
  expect(all.classList.contains("settings-action-button")).toBe(true);
  expect(all.closest(".voice-history-show-all")).toBeTruthy();
  fireEvent.click(all, { detail: 1 });
  expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(document.activeElement).toBe(heading);
  expect(showAll).toHaveBeenCalledOnce();
  view.rerender(<VoiceSettings />);
  expect(document.querySelectorAll(".voice-history-row")).toHaveLength(20);
  expect(screen.queryByRole("button", { name: "显示全部录音" })).toBeNull();
  expect(screen.queryByText("Transcript 21")).toBeNull();
});

it("keeps a missing recording recoverable from the keyboard and lets the history title scroll into view", async () => {
  recordings = [];
  const showAll = vi.fn();
  render(<VoiceSettings recordingId="expired" onShowAllRecordings={showAll} />);
  const heading = await screen.findByRole("heading", { name: "最近录音", level: 2 });
  const focus = vi.spyOn(heading, "focus");
  const button = screen.getByRole("button", { name: "显示全部录音" });
  button.focus();
  fireEvent.click(button, { detail: 0 });
  expect(focus).toHaveBeenCalledWith({ preventScroll: false });
  expect(document.activeElement).toBe(heading);
  expect(showAll).toHaveBeenCalledOnce();
});

it("renders the Advanced collapse row as a standalone compact row, expands on searchTarget or saved toggleHotkey", async () => {
  bridge = nativeBridge("Ctrl+Shift+Space");
  const view = render(<VoiceSettings />);
  const advBtn = await screen.findByRole("button", { name: "高级" });
  expect(advBtn.closest(".voice-advanced-row")?.classList.contains("settings-row-compact")).toBe(true);
  expect(advBtn.closest(".settings-row-description")).toBeNull();
  const panelId = advBtn.getAttribute("aria-controls")!;
  const panel = document.getElementById(panelId)!;
  expect(panel.hidden).toBe(true);
  expect(advBtn.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("button", { name: "单击听写快捷键" })).toBeNull();

  fireEvent.click(advBtn);
  expect(advBtn.getAttribute("aria-expanded")).toBe("true");
  expect(panel.hidden).toBe(false);
  expect(screen.getByRole("button", { name: "单击听写快捷键" })).toBeTruthy();

  fireEvent.click(advBtn);
  expect(advBtn.getAttribute("aria-expanded")).toBe("false");
  expect(panel.hidden).toBe(true);

  view.rerender(<VoiceSettings searchTarget="单击听写快捷键" />);
  expect(screen.queryByRole("button", { name: "高级" })).toBeNull();
  expect(panel.hidden).toBe(false);
  expect(screen.getByRole("button", { name: "单击听写快捷键" })).toBeTruthy();
});

it("renders readonly shortcut capture input and independent Cancel control that releases bridge without saving", async () => {
  bridge = nativeBridge("Ctrl+Shift+Space");
  render(<VoiceSettings />);
  const editBtn = await screen.findByRole("button", { name: "听写快捷键" });
  fireEvent.click(editBtn);

  const captureInput = screen.getByRole("textbox", { name: "听写快捷键录入" }) as HTMLInputElement;
  expect(captureInput.readOnly).toBe(true);
  expect(captureInput.value).toBe("按下快捷键");
  expect(captureInput.getAttribute("data-shortcut-recording")).toBe("true");
  expect(document.activeElement).toBe(captureInput);

  const cancelBtn = screen.getByRole("button", { name: "取消" });
  fireEvent.mouseDown(cancelBtn);
  fireEvent.click(cancelBtn);
  await waitFor(() => expect(bridge!.suspend).toHaveBeenLastCalledWith(false));
  expect(bridge.configure).not.toHaveBeenCalled();
  expect(screen.queryByRole("textbox", { name: "听写快捷键录入" })).toBeNull();
  const restoredBtn = screen.getByRole("button", { name: "听写快捷键" });
  expect(document.activeElement).toBe(restoredBtn);
  expect(restoredBtn.closest(".voice-shortcut-control")!.querySelector(".voice-shortcut-value")!.textContent).toBe("Ctrl+Shift+Space");

  fireEvent.click(restoredBtn);
  const recaptureInput = screen.getByRole("textbox", { name: "听写快捷键录入" });
  fireEvent.keyDown(recaptureInput, { key: "Escape", isComposing: true, keyCode: 229 });
  expect(screen.getByRole("textbox", { name: "听写快捷键录入" })).toBeTruthy();
  fireEvent.keyDown(recaptureInput, { key: "Escape" });
  await waitFor(() => expect(bridge!.suspend).toHaveBeenLastCalledWith(false));
  expect(screen.queryByRole("textbox", { name: "听写快捷键录入" })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "听写快捷键" }));
});

it("aligns dictionary and capture input surfaces without global 2px glow or mobile font override", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const voiceCss = readFileSync(resolve(process.cwd(), "src/overlays/VoiceSettings.css"), "utf8");
  const polishCss = readFileSync(resolve(process.cwd(), "src/styles/ui-polish.css"), "utf8");
  expect(voiceCss).toContain("var(--codex-background-control)");
  expect(voiceCss).toContain("var(--border-strong)");
  expect(voiceCss).toContain("var(--focus-ring)");
  expect(voiceCss).toContain("box-shadow: none");
  expect(polishCss).toContain(".voice-dictionary-entry input");
  expect(polishCss).toContain(".voice-shortcut-capture-input");
});

it("FE-VOICE-DICTIONARY-WEB-SAVE-FAILURE: preserves unsaved edit, add, and delete drafts on browser storage failure and retries cleanly once storage recovers", async () => {
  localStorage.clear();
  useAppStore.setState({
    workbenchPreferences: { ...defaultWorkbenchPreferences, dictationDictionary: ["OrchardTerm"] },
  });
  localStorage.setItem("minicode.workbench.preferences", JSON.stringify(useAppStore.getState().workbenchPreferences));

  let failNextPrefWrite = false;
  const originalSetItem = Storage.prototype.setItem;
  const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
    if (key === "minicode.workbench.preferences" && failNextPrefWrite) {
      throw new DOMException("Storage quota exceeded", "QuotaExceededError");
    }
    return originalSetItem.call(this, key, value);
  });

  try {
    render(<VoiceSettings />);

    // 1. Edit failure preserves unsaved input, keeps store & storage untouched, shows retryable error, and avoids duplicate toast.
    failNextPrefWrite = true;
    vi.mocked(pushToast).mockClear();
    const firstInput = screen.getByRole("textbox", { name: "词典条目 1" }) as HTMLInputElement;
    fireEvent.change(firstInput, { target: { value: "OWNED_UNSAVED_DICTIONARY" } });
    fireEvent.blur(firstInput);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("无法保存编辑器设置");
    expect(firstInput.value).toBe("OWNED_UNSAVED_DICTIONARY");
    expect(useAppStore.getState().workbenchPreferences.dictationDictionary).toEqual(["OrchardTerm"]);
    expect(JSON.parse(localStorage.getItem("minicode.workbench.preferences")!).dictationDictionary).toEqual(["OrchardTerm"]);
    expect(vi.mocked(pushToast)).toHaveBeenCalledTimes(1);

    // Storage recovers: retrying directly persists the preserved draft without re-entering.
    failNextPrefWrite = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(useAppStore.getState().workbenchPreferences.dictationDictionary).toEqual(["OWNED_UNSAVED_DICTIONARY"]));
    expect(JSON.parse(localStorage.getItem("minicode.workbench.preferences")!).dictationDictionary).toEqual(["OWNED_UNSAVED_DICTIONARY"]);
    expect(screen.queryByRole("alert")).toBeNull();

    // 2. Add entry failure preserves new entry draft and succeeds on direct retry.
    fireEvent.click(screen.getByRole("button", { name: "添加条目" }));
    const secondInput = screen.getByRole("textbox", { name: "词典条目 2" }) as HTMLInputElement;
    failNextPrefWrite = true;
    fireEvent.change(secondInput, { target: { value: "AddedTerm" } });
    fireEvent.blur(secondInput);
    await screen.findByRole("alert");
    expect(secondInput.value).toBe("AddedTerm");
    expect(useAppStore.getState().workbenchPreferences.dictationDictionary).toEqual(["OWNED_UNSAVED_DICTIONARY"]);

    failNextPrefWrite = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(useAppStore.getState().workbenchPreferences.dictationDictionary).toEqual(["OWNED_UNSAVED_DICTIONARY", "AddedTerm"]));
    expect(screen.queryByRole("alert")).toBeNull();

    // 3. Delete entry failure (both partial delete and deleting the last remaining entry) preserves draft and retries cleanly.
    failNextPrefWrite = true;
    fireEvent.click(screen.getByRole("button", { name: "移除词典条目 2" }));
    await screen.findByRole("alert");
    expect(useAppStore.getState().workbenchPreferences.dictationDictionary).toEqual(["OWNED_UNSAVED_DICTIONARY", "AddedTerm"]);
    expect(screen.queryByRole("textbox", { name: "词典条目 2" })).toBeNull();

    failNextPrefWrite = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(useAppStore.getState().workbenchPreferences.dictationDictionary).toEqual(["OWNED_UNSAVED_DICTIONARY"]));
    expect(screen.queryByRole("alert")).toBeNull();

    // Deleting the sole remaining entry on failure keeps one empty input row (never collapses to 0 rows) and persists empty array on retry.
    failNextPrefWrite = true;
    fireEvent.click(screen.getByRole("button", { name: "移除词典条目 1" }));
    await screen.findByRole("alert");
    expect((screen.getByRole("textbox", { name: "词典条目 1" }) as HTMLInputElement).value).toBe("");
    expect(useAppStore.getState().workbenchPreferences.dictationDictionary).toEqual(["OWNED_UNSAVED_DICTIONARY"]);

    failNextPrefWrite = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(useAppStore.getState().workbenchPreferences.dictationDictionary).toEqual([]));
    expect(JSON.parse(localStorage.getItem("minicode.workbench.preferences")!).dictationDictionary).toEqual([]);
    expect(screen.queryByRole("alert")).toBeNull();
  } finally {
    setItemSpy.mockRestore();
  }
});

it("DTX-08: renders Share screen context toggle on desktop and persists screenContextEnabled via desktop.preferences.set", async () => {
  enableVoiceChat();
  const setPrefs = vi.fn(async (patch: Record<string, unknown>) => ({ screenContextEnabled: patch.screenContextEnabled ?? true }));
  preferencesBridge = {
    get: vi.fn(async () => ({ screenContextEnabled: true })),
    set: setPrefs,
    onChanged: vi.fn(() => () => {}),
  };
  Object.defineProperty(window, "__MINICODE_RUNTIME__", {
    configurable: true,
    value: { desktop: { platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" }, preferences: preferencesBridge } },
  });
  try {
    render(<VoiceSettings />);
    const toggle = await screen.findByRole("switch", { name: "为语音聊天启用屏幕上下文" });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    const row = toggle.closest(".settings-row")!;
    expect(row.id).toBe("voice-screen-context");
    expect(row.getAttribute("data-settings-search-entry")).toBe("voice-screen-context");
    expect(row.textContent).toContain("屏幕上下文");
    expect(row.textContent).toContain("当你提到屏幕上的内容时，允许 ChatGPT 查看你正在使用的应用。ChatGPT 首次需要访问时，macOS 会请求授权。");
    fireEvent.click(toggle);
    await waitFor(() => expect(setPrefs).toHaveBeenCalledWith({ screenContextEnabled: false }));
  } finally {
    preferencesBridge = undefined;
    delete (window as { __MINICODE_RUNTIME__?: unknown }).__MINICODE_RUNTIME__;
  }
});

it("W8FE1-11: persists output speaker, playback ducking, chimes sync, live transcribe, realtime hotkey, and Input Monitoring permission request", async () => {
  enableVoiceChat();
  localStorage.clear();
  mediaDevices.enumerateDevices.mockResolvedValue([
    { deviceId: "mic-1", label: "Studio Mic", kind: "audioinput", groupId: "g1" },
    { deviceId: "spk-1", label: "Studio Monitors", kind: "audiooutput", groupId: "g2" },
  ]);
  const getSetup = vi.fn()
    .mockResolvedValueOnce({ supported: true, holdHotkey: "Alt", microphone: "granted", inputMonitoring: "denied", accessibility: true })
    .mockResolvedValueOnce({ supported: true, holdHotkey: "Alt", microphone: "granted", inputMonitoring: "granted", accessibility: true });
  const requestPermission = vi.fn(async () => {});
  bridge = {
    ...nativeBridge(),
    getSetup: getSetup as never,
    requestPermission: requestPermission as never,
  } as never;

  render(<VoiceSettings />);

  // Input Monitoring inline card appears and requests permission cleanly
  const card = await screen.findByTestId("voice-input-monitoring-card");
  fireEvent.click(card.querySelector('[data-testid="voice-request-input-monitoring"]') as HTMLElement);
  await waitFor(() => expect(requestPermission).toHaveBeenCalledWith("inputMonitoring"));
  await waitFor(() => expect(screen.queryByTestId("voice-input-monitoring-card")).toBeNull());

  // Output speaker SelectMenu updates voiceOutputDeviceId
  const spkBtn = screen.getByRole("button", { name: /^输出扬声器/ });
  fireEvent.click(spkBtn);
  fireEvent.click(await screen.findByRole("option", { name: "Studio Monitors" }));
  expect(useAppStore.getState().workbenchPreferences.voiceOutputDeviceId).toBe("spk-1");

  // Ducking, chimes, and live transcribe toggles persist + sync localStorage keys
  fireEvent.click(screen.getByTestId("voice-playback-ducking-toggle"));
  expect(useAppStore.getState().workbenchPreferences.voicePlaybackDucking).toBe(false);
  expect(localStorage.getItem("minicode.dictation.playbackDucking")).toBe("0");

  fireEvent.click(screen.getByTestId("voice-dictation-chimes-toggle"));
  expect(useAppStore.getState().workbenchPreferences.voiceDictationChimes).toBe(false);
  expect(localStorage.getItem("minicode.dictation.soundsMuted")).toBe("1");

  fireEvent.click(screen.getByTestId("voice-always-live-transcribe-toggle"));
  expect(useAppStore.getState().workbenchPreferences.voiceAlwaysLiveTranscribe).toBe(true);

  // Realtime voice hotkey captures combo and clear resets it
  const hotkeyInput = screen.getByTestId("voice-realtime-hotkey-input");
  fireEvent.focus(hotkeyInput);
  fireEvent.keyDown(hotkeyInput, { key: "v", code: "KeyV", ctrlKey: true, shiftKey: true });
  expect(useAppStore.getState().workbenchPreferences.voiceRealtimeHotkey).toBe("Mod+Shift+V");
  fireEvent.click(screen.getByTestId("voice-realtime-hotkey-clear"));
  expect(useAppStore.getState().workbenchPreferences.voiceRealtimeHotkey).toBe("");
  localStorage.clear();
});

it("keeps the added row focused when Add entry moves focus from a dictionary draft", async () => {
  render(<VoiceSettings />);
  const entry = (n: number) => screen.getByRole("textbox", { name: '词典条目 ' + n }) as HTMLInputElement;
  const first = entry(1);
  first.focus();
  fireEvent.change(first, { target: { value: "  语音术语  " } });
  const add = screen.getByRole("button", { name: "添加条目" });
  fireEvent.mouseDown(add);
  fireEvent.click(add);
  await waitFor(() => expect(document.activeElement).toBe(entry(3)));
  expect(first.value).toBe("  语音术语  ");
  fireEvent.change(entry(3), { target: { value: "  新词  " } });
  fireEvent.keyDown(entry(3), { key: "Enter", isComposing: true, keyCode: 229 });
  expect(screen.queryByLabelText("词典条目 4")).toBeNull();
  fireEvent.keyDown(entry(3), { key: "Enter" });
  await waitFor(() => expect(document.activeElement).toBe(entry(4)));
  fireEvent.change(entry(4), { target: { value: "最后一项" } });
  await act(async () => { entry(4).blur(); });
  expect(useAppStore.getState().workbenchPreferences.dictationDictionary).toEqual(["语音术语", "术语,保留", "新词", "最后一项"]);
  expect(useAppStore.getState().draft).toBe("keep current draft");
});

it("aligns voice select triggers with R60d.v 430 weight, inline baseline device labels, and tertiary chevrons", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const css = readFileSync(resolve(process.cwd(), "src/overlays/VoiceSettings.css"), "utf8");
  expect(css).toContain(".voice-settings-page .settings-select .mc-select-trigger");
  expect(css).toContain("font-weight: var(--font-ui-weight);");
  expect(css).toContain("background: var(--codex-background-neutral-soft-alpha);");
  expect(css).toContain("color: var(--codex-text-foreground-tertiary, light-dark(#1a1c1f7e, #ffffff7f));");
  expect(css).toMatch(/\.voice-settings-device \.mc-select-trigger-value\s*\{[^}]*display:\s*block;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s);
  expect(css).toMatch(/\.voice-settings-device \.mc-select-trigger-label\s*\{[^}]*display:\s*inline;/s);
  expect(css).toMatch(/\.voice-settings-device \.mc-select-trigger-description\s*\{[^}]*display:\s*inline;[^}]*margin-inline-start:\s*4px;[^}]*font-size:\s*var\(--text-xs\);[^}]*line-height:\s*calc\(1 \/ \.75\);/s);

  const setPrefs = vi.fn(async (patch: Record<string, unknown>) => ({
    speechEnabled: true,
    speechProvider: "custom",
    speechModel: "asr-current",
    speechLanguage: "",
    microphoneId: "",
    dictationDictionary: [],
    ...patch,
  }));
  const native = nativeBridge();
  bridge = Object.assign(native, {
    migratePreferences: vi.fn(async (legacy: unknown) => legacy),
    getPreferences: vi.fn(async () => ({
      speechEnabled: true,
      speechProvider: "custom",
      speechModel: "asr-current",
      speechLanguage: "",
      microphoneId: "",
      dictationDictionary: [],
    })),
  }) as never;
  preferencesBridge = {
    get: vi.fn(async () => ({ screenContextEnabled: true })),
    set: setPrefs,
    onChanged: vi.fn(() => () => {}),
  };
  mediaDevices.enumerateDevices.mockResolvedValue([
    { deviceId: "default", label: "Default - Alias Mic", kind: "audioinput", groupId: "mic-g1" },
    { deviceId: "hw-mic", label: "MacBook Pro麦克风 (Built-in)", kind: "audioinput", groupId: "mic-g1" },
    { deviceId: "usb-mic", label: "USB Studio Mic", kind: "audioinput", groupId: "mic-g2" },
    { deviceId: "default", label: "Default - Alias Speaker", kind: "audiooutput", groupId: "spk-g1" },
    { deviceId: "hw-spk", label: "MacBook Pro扬声器", kind: "audiooutput", groupId: "spk-g1" },
    { deviceId: "ext-spk", label: "Display Audio", kind: "audiooutput", groupId: "spk-g2" },
  ]);

  render(<VoiceSettings />);
  const micTrigger = await screen.findByRole("button", { name: "麦克风设备，当前：系统默认（MacBook Pro麦克风 (Built-in)）" });
  expect(micTrigger.querySelector(".mc-select-trigger-label")?.textContent).toBe("系统默认");
  expect(micTrigger.querySelector(".mc-select-trigger-description")?.textContent).toBe("MacBook Pro麦克风 (Built-in)");
  expect(micTrigger.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 20 21");
  expect(micTrigger.querySelector("svg")?.getAttribute("width")).toBe("14");

  const langTrigger = screen.getByRole("button", { name: "语音语言，当前：自动检测" });
  expect(langTrigger.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 20 21");

  const spkTrigger = screen.getByRole("button", { name: "输出扬声器，当前：系统默认（MacBook Pro扬声器）" });
  expect(spkTrigger.querySelector(".mc-select-trigger-label")?.textContent).toBe("系统默认");
  expect(spkTrigger.querySelector(".mc-select-trigger-description")?.textContent).toBe("MacBook Pro扬声器");
  expect(spkTrigger.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 20 21");

  // Output speaker menu shows matched groupId default description without touching getUserMedia
  fireEvent.click(spkTrigger);
  expect(screen.getAllByRole("option").map(item => item.textContent)).toEqual([
    "系统默认MacBook Pro扬声器",
    "MacBook Pro扬声器",
    "Display Audio",
  ]);
  fireEvent.click(screen.getByRole("option", { name: "Display Audio" }));
  expect(useAppStore.getState().workbenchPreferences.voiceOutputDeviceId).toBe("ext-spk");
  expect(mediaDevices.getUserMedia).not.toHaveBeenCalled();

  // Microphone click persists via desktop.preferences.set (minicode:preferences:set)
  fireEvent.click(micTrigger);
  fireEvent.click(await screen.findByRole("option", { name: "USB Studio Mic" }));
  await waitFor(() => expect(setPrefs).toHaveBeenCalledWith({ microphoneId: "usb-mic" }));
  expect(useAppStore.getState().workbenchPreferences.microphoneId).toBe("usb-mic");
  expect(useAppStore.getState().draft).toBe("keep current draft");
});

it("handles 120+ character device names safely, excludes communications aliases, and wraps popover descriptions", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const css = readFileSync(resolve(process.cwd(), "src/overlays/VoiceSettings.css"), "utf8");
  expect(css).not.toContain("max-width: 60%");
  expect(css).toMatch(/\.voice-settings-page\s+\.settings-row:has\(>\s*\.voice-settings-device\)\s*>\s*\.settings-row-copy\s*\{[^}]*flex:\s*1 0 auto;[^}]*max-width:\s*calc\(100% - min\(160px, 40cqw\) - 24px\);/s);
  expect(css).toMatch(/\.settings-row-control\.voice-settings-device\s*\{[^}]*flex-shrink:\s*1;[^}]*min-width:\s*min\(160px, 40cqw\);[^}]*max-width:\s*100%;/s);
  expect(css).toMatch(/\.voice-settings-device\s+\.mc-select-menu\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/s);
  expect(css).toMatch(/\.voice-settings-device\s+\.mc-select-trigger\s*\{[^}]*min-width:\s*0;/s);
  expect(css).toMatch(/\.voice-settings-device-popover\s+\.mc-select-option-copy\s+small\s*\{[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere;/s);

  const longMicName = `USB Long ${"声卡".repeat(72)} (Built-in)`;
  const longSpeakerName = `HDMI_Display_Monitor_Speaker_${"Y".repeat(100)}_Output`;
  expect(longMicName.length).toBeGreaterThan(120);
  expect(longSpeakerName.length).toBeGreaterThan(120);

  mediaDevices.enumerateDevices.mockResolvedValue([
    { deviceId: "default", label: "Default - Alias Mic", kind: "audioinput", groupId: "mic-g1" },
    { deviceId: "communications", label: "Communications - Alias Mic", kind: "audioinput", groupId: "mic-g1" },
    { deviceId: "hw-mic-long", label: longMicName, kind: "audioinput", groupId: "mic-g1" },
    { deviceId: "default", label: "Default - Alias Speaker", kind: "audiooutput", groupId: "spk-g1" },
    { deviceId: "communications", label: "Communications - Alias Speaker", kind: "audiooutput", groupId: "spk-g1" },
    { deviceId: "hw-spk-long", label: longSpeakerName, kind: "audiooutput", groupId: "spk-g1" },
  ]);

  render(<VoiceSettings />);
  const micTrigger = await screen.findByRole("button", { name: `麦克风设备，当前：系统默认（${longMicName}）` });
  const micRow = micTrigger.closest(".settings-row")!;
  expect(micRow.querySelector(".settings-row-copy .settings-row-title")?.textContent).toBe("麦克风");
  expect(micRow.querySelector(".settings-row-copy .settings-row-description")?.textContent).toBe("用于语音聊天和听写");
  expect(micTrigger.getAttribute("title")).toBe(`系统默认 (${longMicName})`);
  expect(micTrigger.querySelector(".mc-select-trigger-label")?.textContent).toBe("系统默认");
  expect(micTrigger.querySelector(".mc-select-trigger-description")?.textContent).toBe(longMicName);

  const spkTrigger = screen.getByRole("button", { name: `输出扬声器，当前：系统默认（${longSpeakerName}）` });
  expect(spkTrigger.getAttribute("title")).toBe(`系统默认 (${longSpeakerName})`);
  expect(spkTrigger.querySelector(".mc-select-trigger-description")?.textContent).toBe(longSpeakerName);

  fireEvent.click(micTrigger);
  const micPopover = await screen.findByRole("listbox", { name: "麦克风设备" });
  expect(micPopover.classList.contains("voice-settings-device-popover")).toBe(true);
  expect(micPopover.querySelector(".mc-select-option-copy small")?.textContent).toBe(longMicName);
  fireEvent.click(screen.getByRole("option", { name: longMicName }));
  await waitFor(() => expect(useAppStore.getState().workbenchPreferences.microphoneId).toBe("hw-mic-long"));
  expect(micTrigger.getAttribute("title")).toBe(longMicName);
  expect(micTrigger.querySelector(".mc-select-trigger-label")?.textContent).toBe(longMicName);
  expect(micTrigger.querySelector(".mc-select-trigger-description")).toBeNull();

  fireEvent.click(spkTrigger);
  const spkPopover = await screen.findByRole("listbox", { name: "输出扬声器" });
  expect(spkPopover.classList.contains("voice-settings-device-popover")).toBe(true);
  expect(spkPopover.querySelector(".mc-select-option-copy small")?.textContent).toBe(longSpeakerName);
  fireEvent.click(screen.getByRole("option", { name: longSpeakerName }));
  expect(useAppStore.getState().workbenchPreferences.voiceOutputDeviceId).toBe("hw-spk-long");
  expect(spkTrigger.getAttribute("title")).toBe(longSpeakerName);
  expect(useAppStore.getState().draft).toBe("keep current draft");
});

it("recovers cleanly when retrying microphone access after denial, empty inventory, and changing errors", async () => {
  const recoveredStop = vi.fn();
  mediaDevices.enumerateDevices
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([
      { deviceId: "default", label: "Default - USB Mic", kind: "audioinput", groupId: "g1" },
      { deviceId: "hw-1", label: "USB Mic", kind: "audioinput", groupId: "g1" },
    ]);
  mediaDevices.getUserMedia
    .mockRejectedValueOnce(new DOMException("Permission denied by user", "NotAllowedError"))
    .mockRejectedValueOnce(new DOMException("Microphone in use", "NotReadableError"))
    .mockResolvedValueOnce({ getTracks: () => [{ stop: recoveredStop }] });

  render(<VoiceSettings />);
  await waitFor(() => expect(mediaDevices.enumerateDevices).toHaveBeenCalledTimes(1));
  const trigger = screen.getByRole("button", { name: "麦克风设备，当前：系统默认" });

  // Attempt 1: permission denied with empty inventory shows alert, never "未找到麦克风".
  fireEvent.click(trigger);
  expect((await screen.findByRole("alert")).textContent).toContain("Permission denied by user");
  expect(screen.queryByText("未找到麦克风")).toBeNull();

  // Attempt 2: reopen retry surfaces the new error instead of retaining the stale denial.
  fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
  fireEvent.click(trigger);
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Microphone in use"));
  expect(screen.getByRole("alert").textContent).not.toContain("Permission denied by user");
  expect(screen.queryByText("未找到麦克风")).toBeNull();

  // Attempt 3: reopen retry succeeds, clears alert, exposes hardware label, and releases track.
  fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
  fireEvent.click(trigger);
  await waitFor(() => expect(screen.getByRole("option", { name: "USB Mic" })).toBeTruthy());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(recoveredStop).toHaveBeenCalledTimes(1);
});

it("ignores stale microphone access and enumeration responses after a newer retry or deactivation", async () => {
  type Stream = { getTracks: () => { stop: ReturnType<typeof vi.fn> }[] };
  type Device = { deviceId: string; label: string; kind: string; groupId?: string };
  let rejectAttempt1!: (reason: unknown) => void;
  let resolveEnum1!: (devices: Device[]) => void;
  let rejectEnumSlow!: (reason: unknown) => void;
  let resolveEnumOverlap!: (devices: Device[]) => void;
  let resolveEnumOverlapFast!: (devices: Device[]) => void;
  let resolveHiddenAccess!: (stream: Stream) => void;
  const stopAttempt2 = vi.fn();
  const stopHidden = vi.fn();

  mediaDevices.enumerateDevices
    .mockResolvedValueOnce([]) // initial mount
    .mockImplementationOnce(() => new Promise<Device[]>(resolve => { resolveEnum1 = resolve; })) // devicechange #1 (slow)
    .mockResolvedValueOnce([{ deviceId: "fresh", label: "Fresh Mic", kind: "audioinput", groupId: "g-fresh" }]) // retry #2 enumerate
    .mockImplementationOnce(() => new Promise<Device[]>((_resolve, reject) => { rejectEnumSlow = reject; })) // older enum #3 (slow fail)
    .mockResolvedValueOnce([{ deviceId: "latest", label: "Latest Mic", kind: "audioinput", groupId: "g-latest" }]) // newer enum #4 (fast win)
    .mockImplementationOnce(() => new Promise<Device[]>(resolve => { resolveEnumOverlapFast = resolve; })) // enum #5 (finishes first)
    .mockImplementationOnce(() => new Promise<Device[]>(resolve => { resolveEnumOverlap = resolve; })); // enum #6 (still pending)

  mediaDevices.getUserMedia
    .mockImplementationOnce(() => new Promise<Stream>((_resolve, reject) => { rejectAttempt1 = reject; })) // attempt #1 (stale fail)
    .mockResolvedValueOnce({ getTracks: () => [{ stop: stopAttempt2 }] }) // attempt #2 (fast win)
    .mockImplementationOnce(() => new Promise<Stream>(resolve => { resolveHiddenAccess = resolve; })); // attempt #3 (deactivated)

  const view = render(<VoiceSettings />);
  await waitFor(() => expect(mediaDevices.enumerateDevices).toHaveBeenCalledTimes(1));
  const trigger = screen.getByRole("button", { name: "麦克风设备，当前：系统默认" });

  // Open attempt #1 (getUserMedia hangs), also trigger a slow devicechange refresh.
  fireEvent.click(trigger);
  act(() => mediaDevices.dispatchEvent(new Event("devicechange")));
  await waitFor(() => expect(mediaDevices.enumerateDevices).toHaveBeenCalledTimes(2));
  expect(screen.getByRole("status").textContent).toContain("正在加载麦克风");

  // Close and reopen retry #2 -> succeeds immediately with Fresh Mic.
  fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
  fireEvent.click(trigger);
  await waitFor(() => expect(screen.getByRole("option", { name: "Fresh Mic" })).toBeTruthy());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(stopAttempt2).toHaveBeenCalledTimes(1);

  // Stale attempt #1 rejection and slow devicechange #1 empty result must NOT clobber retry #2.
  await act(async () => {
    rejectAttempt1(new DOMException("Stale NotAllowedError", "NotAllowedError"));
    resolveEnum1([]);
  });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("option", { name: "Fresh Mic" })).toBeTruthy();

  // Overlapping devicechange: slow failure #3 settles AFTER fast success #4 -> Latest Mic stays intact.
  act(() => mediaDevices.dispatchEvent(new Event("devicechange")));
  act(() => mediaDevices.dispatchEvent(new Event("devicechange")));
  await waitFor(() => expect(screen.getByRole("option", { name: "Latest Mic" })).toBeTruthy());
  await act(async () => {
    rejectEnumSlow(new Error("Stale enumeration error"));
  });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("option", { name: "Latest Mic" })).toBeTruthy();

  // Overlapping refresh #5 settles before #6 -> loading stays visible until #6 finishes.
  act(() => mediaDevices.dispatchEvent(new Event("devicechange")));
  act(() => mediaDevices.dispatchEvent(new Event("devicechange")));
  await act(async () => {
    resolveEnumOverlapFast([]);
  });
  expect(screen.getByRole("status").textContent).toContain("正在加载麦克风");
  expect(screen.queryByText("未找到麦克风")).toBeNull();
  await act(async () => {
    resolveEnumOverlap([{ deviceId: "settled", label: "Settled Mic", kind: "audioinput", groupId: "g-settled" }]);
  });
  await waitFor(() => expect(screen.getByRole("option", { name: "Settled Mic" })).toBeTruthy());
  expect(screen.queryByRole("status")).toBeNull();

  // Deactivate while attempt #3 getUserMedia is pending: track is stopped without firing an extra enumerateDevices().
  fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
  fireEvent.click(trigger);
  await waitFor(() => expect(mediaDevices.getUserMedia).toHaveBeenCalledTimes(3));
  const enumCountBeforeHide = mediaDevices.enumerateDevices.mock.calls.length;
  view.rerender(<VoiceSettings active={false} />);
  await act(async () => resolveHiddenAccess({ getTracks: () => [{ stop: stopHidden }] }));
  expect(stopHidden).toHaveBeenCalledTimes(1);
  expect(mediaDevices.enumerateDevices).toHaveBeenCalledTimes(enumCountBeforeHide);
});

it("keeps Input Monitoring permission grant retryable after a failure", async () => {
  const getSetup = vi.fn()
    .mockResolvedValueOnce({ supported: true, holdHotkey: "Alt", microphone: "granted", inputMonitoring: "denied", accessibility: true })
    .mockResolvedValueOnce({ supported: true, holdHotkey: "Alt", microphone: "granted", inputMonitoring: "granted", accessibility: true });
  const requestPermission = vi.fn()
    .mockRejectedValueOnce(new Error("Input monitoring request failed"))
    .mockResolvedValueOnce(undefined);
  bridge = {
    ...nativeBridge(),
    getSetup: getSetup as never,
    requestPermission: requestPermission as never,
  } as never;

  render(<VoiceSettings />);
  const button = await screen.findByTestId("voice-request-input-monitoring") as HTMLButtonElement;
  fireEvent.click(button);
  await waitFor(() => expect(pushToast).toHaveBeenCalledWith("Input monitoring request failed", "error"));
  await waitFor(() => expect(button.disabled).toBe(false));
  expect(screen.getByTestId("voice-input-monitoring-card")).toBeTruthy();

  fireEvent.click(button);
  await waitFor(() => expect(requestPermission).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByTestId("voice-input-monitoring-card")).toBeNull());
});

it.each([
  {
    locale: "zh-CN" as const,
    ariaLabel: "输出扬声器",
    selectedPending: "已选择的扬声器",
    pendingAria: "输出扬声器，当前：已选择的扬声器",
    loadError: "未能加载音频设备。",
    defaultChoice: "系统默认",
    defaultWithNameAria: "输出扬声器，当前：系统默认（Built-in Speaker）",
    unavailable: "你选择的设备不可用。语音功能将尝试使用系统默认设备。",
    normalDescription: "选择用于语音播报与实时语音的输出设备。",
    fakeUnavailableOption: "不可用的扬声器",
  },
  {
    locale: "en-US" as const,
    ariaLabel: "Output speaker",
    selectedPending: "Selected speaker",
    pendingAria: "Output speaker, current: Selected speaker",
    loadError: "Couldn’t load audio devices.",
    defaultChoice: "System default",
    defaultWithNameAria: "Output speaker, current: System default（Built-in Speaker）",
    unavailable: "Your selected device is unavailable. Voice will try the system default.",
    normalDescription: "Choose the audio output device for voice playback.",
    fakeUnavailableOption: "Unavailable speaker",
  },
])("tracks disconnected output speaker states with Codex $locale copy without losing the saved device", async (copy) => {
  type Device = { deviceId: string; label: string; kind: string; groupId?: string };
  let rejectInitial!: (reason: unknown) => void;
  mediaDevices.enumerateDevices.mockReturnValueOnce(new Promise<Device[]>((_, reject) => { rejectInitial = reject; }));
  useAppStore.getState().setWorkbenchPreferences({ voiceOutputDeviceId: "saved-spk" });

  const view = render(
    <LanguageProvider locale={copy.locale}>
      <VoiceSettings active={false} />
    </LanguageProvider>
  );
  try {
    const initialTrigger = screen.getByRole("button", { name: copy.pendingAria }) as HTMLButtonElement;
    expect(initialTrigger.disabled).toBe(true);
    expect(initialTrigger.querySelector(".mc-select-trigger-label")?.textContent).toBe(copy.selectedPending);

    // Pending initial enumeration keeps the localized "Selected speaker" label.
    view.rerender(
      <LanguageProvider locale={copy.locale}>
        <VoiceSettings active />
      </LanguageProvider>
    );
    await waitFor(() => expect(mediaDevices.enumerateDevices).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: copy.pendingAria }).querySelector(".mc-select-trigger-label")?.textContent).toBe(copy.selectedPending);

    // Initial enumeration error surfaces loadError status while preserving saved-spk.
    await act(async () => rejectInitial(new Error("Enumeration down")));
    const speakerRow = screen.getByRole("button", { name: copy.pendingAria }).closest(".settings-row")!;
    expect(speakerRow.querySelector('[role="status"]')?.textContent).toBe(copy.loadError);
    expect(useAppStore.getState().workbenchPreferences.voiceOutputDeviceId).toBe("saved-spk");

    // Resolved empty inventory matches Codex M(e): trigger falls back to default choice + unavailable status.
    mediaDevices.enumerateDevices.mockResolvedValueOnce([]);
    act(() => mediaDevices.dispatchEvent(new Event("devicechange")));
    await waitFor(() => expect(speakerRow.querySelector('[role="status"]')?.textContent).toBe(copy.unavailable));
    expect(speakerRow.querySelector(".mc-select-trigger-label")?.textContent).toBe(copy.defaultChoice);
    expect(useAppStore.getState().workbenchPreferences.voiceOutputDeviceId).toBe("saved-spk");

    // Resolved inventory with other speakers keeps default choice + default speaker name + unavailable status,
    // without marking System default selected or injecting a fake unavailable option.
    mediaDevices.enumerateDevices.mockResolvedValueOnce([
      { deviceId: "default", label: "Default - Built-in Speaker", kind: "audiooutput", groupId: "g-builtin" },
      { deviceId: "builtin", label: "Built-in Speaker", kind: "audiooutput", groupId: "g-builtin" },
    ]);
    act(() => mediaDevices.dispatchEvent(new Event("devicechange")));
    const fallbackTrigger = await screen.findByRole("button", { name: copy.defaultWithNameAria });
    expect(fallbackTrigger.querySelector(".mc-select-trigger-label")?.textContent).toBe(copy.defaultChoice);
    expect(fallbackTrigger.querySelector(".mc-select-trigger-description")?.textContent).toBe("Built-in Speaker");
    expect(speakerRow.querySelector('[role="status"]')?.textContent).toBe(copy.unavailable);
    fireEvent.click(fallbackTrigger);
    const listbox = await screen.findByRole("listbox", { name: copy.ariaLabel });
    expect(listbox.querySelector('[role="option"][aria-selected="true"]')).toBeNull();
    expect(screen.queryByRole("option", { name: copy.fakeUnavailableOption })).toBeNull();
    expect(screen.queryByRole("option", { name: copy.selectedPending })).toBeNull();
    fireEvent.keyDown(listbox, { key: "Escape" });

    // Reconnecting saved-spk restores its label and normal description without calling getUserMedia.
    mediaDevices.enumerateDevices.mockResolvedValueOnce([
      { deviceId: "default", label: "Default - Built-in Speaker", kind: "audiooutput", groupId: "g-builtin" },
      { deviceId: "builtin", label: "Built-in Speaker", kind: "audiooutput", groupId: "g-builtin" },
      { deviceId: "saved-spk", label: "USB Studio Speakers", kind: "audiooutput", groupId: "g-usb" },
    ]);
    act(() => mediaDevices.dispatchEvent(new Event("devicechange")));
    await waitFor(() => expect(speakerRow.querySelector(".mc-select-trigger-label")?.textContent).toBe("USB Studio Speakers"));
    expect(speakerRow.querySelector('[role="status"]')).toBeNull();
    expect(speakerRow.querySelector(".settings-row-description")?.textContent).toBe(copy.normalDescription);
    expect(mediaDevices.getUserMedia).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("keep current draft");

    // A later failed refresh when saved-spk disappears reverts to "Selected speaker" + loadError status.
    mediaDevices.enumerateDevices.mockResolvedValueOnce([
      { deviceId: "builtin", label: "Built-in Speaker", kind: "audiooutput", groupId: "g-builtin" },
    ]);
    act(() => mediaDevices.dispatchEvent(new Event("devicechange")));
    await waitFor(() => expect(speakerRow.querySelector('[role="status"]')?.textContent).toBe(copy.unavailable));
    mediaDevices.enumerateDevices.mockRejectedValueOnce(new Error("Refresh failed"));
    act(() => mediaDevices.dispatchEvent(new Event("devicechange")));
    await waitFor(() => expect(speakerRow.querySelector('[role="status"]')?.textContent).toBe(copy.loadError));
    expect(speakerRow.querySelector(".mc-select-trigger-label")?.textContent).toBe(copy.selectedPending);

    // Recovering and explicitly choosing System default clears voiceOutputDeviceId and status.
    mediaDevices.enumerateDevices.mockResolvedValueOnce([
      { deviceId: "builtin", label: "Built-in Speaker", kind: "audiooutput", groupId: "g-builtin" },
    ]);
    act(() => mediaDevices.dispatchEvent(new Event("devicechange")));
    await waitFor(() => expect(speakerRow.querySelector('[role="status"]')?.textContent).toBe(copy.unavailable));
    fireEvent.click(speakerRow.querySelector(".mc-select-trigger") as HTMLElement);
    fireEvent.click(await screen.findByRole("option", { name: copy.defaultChoice }));
    expect(useAppStore.getState().workbenchPreferences.voiceOutputDeviceId).toBe("");
    expect(speakerRow.querySelector('[role="status"]')).toBeNull();
    expect(speakerRow.querySelector(".settings-row-description")?.textContent).toBe(copy.normalDescription);
    expect(mediaDevices.getUserMedia).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    const restore = render(<LanguageProvider locale="zh-CN"><span /></LanguageProvider>);
    restore.unmount();
  }
});

it("F168: registers and clears the realtime voice hotkey through desktop.realtimeVoice.setHotkey", async () => {
  enableVoiceChat();
  let prefsState: Record<string, unknown> = { screenContextEnabled: true, realtimeVoiceHotkey: null };
  let onPrefsChanged: ((prefs: Record<string, unknown>) => void) | undefined;
  const setPrefs = vi.fn(async (patch: Record<string, unknown>) => {
    prefsState = { ...prefsState, ...patch };
    onPrefsChanged?.(prefsState);
    return prefsState;
  });
  preferencesBridge = {
    get: vi.fn(async () => prefsState),
    set: setPrefs,
    onChanged: vi.fn((listener: (prefs: Record<string, unknown>) => void) => {
      onPrefsChanged = listener;
      return () => { onPrefsChanged = undefined; };
    }),
  };
  realtimeVoiceMock = {
    setHotkey: vi.fn(async ({ accelerator }: { accelerator: string | null }) => {
      onPrefsChanged?.({ ...prefsState, realtimeVoiceHotkey: accelerator });
      return { accelerator, registered: Boolean(accelerator), conflict: false, error: "" };
    }),
    getHotkeyState: vi.fn(async () => ({ accelerator: null, registered: false, conflict: false, error: "" })),
  };
  render(<VoiceSettings />);
  const input = await screen.findByTestId("voice-realtime-hotkey-input");
  expect(input.getAttribute("aria-label")).toBe("语音聊天快捷键录制");
  expect((input as HTMLInputElement).value).toBe("关闭");
  expect(screen.getByText("在桌面端任意位置启动语音聊天")).toBeTruthy();

  fireEvent.focus(input);
  fireEvent.keyDown(input, { key: "v", code: "KeyV", ctrlKey: true, shiftKey: true });
  await waitFor(() => expect(realtimeVoiceMock!.setHotkey).toHaveBeenCalledWith({ accelerator: "CommandOrControl+Shift+V" }));
  expect(useAppStore.getState().workbenchPreferences.voiceRealtimeHotkey).toBe("Mod+Shift+V");
  expect(screen.queryByTestId("voice-realtime-hotkey-error")).toBeNull();

  fireEvent.click(screen.getByTestId("voice-realtime-hotkey-clear"));
  await waitFor(() => expect(realtimeVoiceMock!.setHotkey).toHaveBeenLastCalledWith({ accelerator: null }));
  expect(useAppStore.getState().workbenchPreferences.voiceRealtimeHotkey).toBe("");
});

it("F168: shows the realtime voice hotkey error state when registration fails", async () => {
  enableVoiceChat();
  realtimeVoiceMock = {
    setHotkey: vi.fn(async () => { throw new Error("Shortcut is already in use"); }),
    getHotkeyState: vi.fn(async () => ({ accelerator: "CommandOrControl+Shift+V", registered: false, conflict: true, error: "conflict" })),
  };
  render(<VoiceSettings />);
  const input = await screen.findByTestId("voice-realtime-hotkey-input");
  await waitFor(() => expect(screen.getByTestId("voice-realtime-hotkey-error").textContent).toBe("未能更新语音聊天快捷键"));
  fireEvent.focus(input);
  fireEvent.keyDown(input, { key: "v", code: "KeyV", ctrlKey: true, shiftKey: true });
  await waitFor(() => expect(pushToast).toHaveBeenCalledWith("未能更新语音聊天快捷键", "error"));
  expect(screen.getByTestId("voice-realtime-hotkey-error").textContent).toBe("未能更新语音聊天快捷键");
  expect(useAppStore.getState().workbenchPreferences.voiceRealtimeHotkey).toBe("");
});

it("F104: uses Codex macOS pause-playback copy for dictation playback ducking and persists the toggle", async () => {
  Object.defineProperty(window, "__MINICODE_RUNTIME__", {
    configurable: true,
    value: { desktop: { platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" } } },
  });
  try {
    render(<VoiceSettings />);
    const toggle = await screen.findByRole("switch", { name: "语音输入时暂停播放" });
    expect(screen.getByText("在消息输入框中进行语音输入时，暂停 Spotify 或 Apple Music 的播放")).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "降低其他应用的音量" })).toBeNull();
    const row = toggle.closest(".settings-row")!;
    expect(row.id).toBe("voice-playback-ducking");
    expect(row.getAttribute("data-settings-search-entry")).toBe("voice-playback-ducking");
    fireEvent.click(toggle);
    expect(useAppStore.getState().workbenchPreferences.voicePlaybackDucking).toBe(false);
    expect(localStorage.getItem("minicode.dictation.playbackDucking")).toBe("0");
  } finally {
    delete (window as { __MINICODE_RUNTIME__?: unknown }).__MINICODE_RUNTIME__;
    localStorage.clear();
  }
});

it("F172: shows the loading label while the realtime voice catalog request is in flight", async () => {
  enableVoiceChat();
  let resolveVoices!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { resolveVoices = resolve; });
  const baseFetch = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((input, init) => String(input).includes("/api/settings/voices") ? pending : baseFetch(input, init));
  render(<VoiceSettings />);
  const choose = await screen.findByTestId("voice-realtime-voice-choose");
  await waitFor(() => expect(choose.textContent).toBe("正在加载…"));
  expect((choose as HTMLButtonElement).disabled).toBe(true);
  await act(async () => {
    resolveVoices(new Response(JSON.stringify({ selected: "alloy", voices: [{ voice: "alloy", name: "Alloy", description: "Neutral and balanced" }] })));
  });
  await waitFor(() => expect(choose.textContent).toBe("Alloy"));
  expect((choose as HTMLButtonElement).disabled).toBe(false);
});

it("F172: lists the realtime voice catalog, previews a voice, and persists the selection from the settings dialog", async () => {
  enableVoiceChat();
  const previewPlay = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const baseFetch = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((input, init) => {
    if (String(input).includes("/api/settings/voices")) {
      return Promise.resolve(new Response(JSON.stringify({
        selected: "coral",
        voices: [
          { voice: "alloy", name: "Alloy", description: "Neutral and balanced", preview_url: "/api/voices/alloy.mp3" },
          { voice: "coral", name: "Coral", description: "Bright and conversational", preview_url: "/api/voices/coral.mp3" },
        ],
      })));
    }
    return baseFetch(input, init);
  });
  render(<VoiceSettings />);
  const choose = await screen.findByTestId("voice-realtime-voice-choose");
  await waitFor(() => expect(choose.textContent).toBe("Coral"));
  expect((choose as HTMLButtonElement).disabled).toBe(false);
  expect(screen.getByText("选择用于新语音聊天的语音")).toBeTruthy();
  expect(choose.closest(".settings-row")!.id).toBe("voice-realtime-voice");

  fireEvent.click(choose);
  expect(await screen.findByRole("dialog", { name: "语音" })).toBeTruthy();
  const alloy = screen.getByRole("radio", { name: "Alloy：Neutral and balanced" });
  const coral = screen.getByRole("radio", { name: "Coral：Bright and conversational" });
  expect(coral.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(alloy);
  expect(alloy.getAttribute("aria-checked")).toBe("true");
  expect(previewPlay).toHaveBeenCalled();
  const audio = screen.getByTestId("voice-realtime-preview-audio") as HTMLAudioElement;
  expect(audio.getAttribute("src")).toBe("/api/voices/alloy.mp3");

  fireEvent.click(screen.getByTestId("voice-realtime-dialog-done"));
  await waitFor(() => expect(screen.queryByTestId("voice-realtime-voice-dialog")).toBeNull());
  expect(localStorage.getItem("minicode.realtime.voice")).toBe("alloy");
  expect(screen.getByTestId("voice-realtime-voice-choose").textContent).toBe("Alloy");

  // Cancel discards the pending selection and keeps the saved voice.
  fireEvent.click(screen.getByTestId("voice-realtime-voice-choose"));
  fireEvent.click(await screen.findByRole("radio", { name: "Coral：Bright and conversational" }));
  fireEvent.click(screen.getByTestId("voice-realtime-dialog-cancel"));
  await waitFor(() => expect(screen.queryByTestId("voice-realtime-voice-dialog")).toBeNull());
  expect(localStorage.getItem("minicode.realtime.voice")).toBe("alloy");
  expect(screen.getByTestId("voice-realtime-voice-choose").textContent).toBe("Alloy");
});

it("F172: shows realtime voice load errors, retries, and surfaces save errors inside the dialog", async () => {
  enableVoiceChat();
  let failVoices = true;
  const baseFetch = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((input, init) => {
    if (String(input).includes("/api/settings/voices")) {
      if (failVoices) return Promise.reject(new Error("voices offline"));
      return Promise.resolve(new Response(JSON.stringify({
        selected: "alloy",
        voices: [
          { voice: "alloy", name: "Alloy", description: "Neutral and balanced" },
          { voice: "sage", name: "Sage", description: "Steady and thoughtful" },
        ],
      })));
    }
    return baseFetch(input, init);
  });
  render(<VoiceSettings />);
  const loadError = await screen.findByTestId("voice-realtime-load-error");
  expect(loadError.textContent).toBe("无法加载语音设置");
  failVoices = false;
  fireEvent.click(screen.getByTestId("voice-realtime-retry"));
  const choose = await screen.findByTestId("voice-realtime-voice-choose");
  await waitFor(() => expect(choose.textContent).toBe("Alloy"));
  expect(screen.queryByTestId("voice-realtime-load-error")).toBeNull();

  const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("storage full"); });
  try {
    fireEvent.click(choose);
    fireEvent.click(await screen.findByRole("radio", { name: "Sage：Steady and thoughtful" }));
    fireEvent.click(screen.getByTestId("voice-realtime-dialog-done"));
    const saveError = await screen.findByTestId("voice-realtime-save-error");
    expect(saveError.textContent).toBe("无法保存语音");
    expect(screen.getByTestId("voice-realtime-voice-dialog")).toBeTruthy();
  } finally {
    setItemSpy.mockRestore();
  }
});
