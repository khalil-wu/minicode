/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NotificationsTab } from "./NotificationsTab";
import { pushToast } from "./ToastContainer";

const native = vi.hoisted(() => ({
  events: [] as string[], pick: vi.fn(), import: vi.fn(), preview: vi.fn(), update: vi.fn(),
}));
vi.mock("../desktop/runtime", () => ({
  isDesktop: () => true, MACOS_SYSTEM_NOTIFICATION_SOUNDS: [],
  desktop: () => ({
    platformInfo: { platform: "darwin" },
    notificationPermissionsSupported: true,
    getNotificationPermissionStatus: async () => "enabled",
    preferences: { pickNotificationSound: native.pick, importNotificationSound: native.import, previewNotificationSound: native.preview },
  }),
}));
vi.mock("../hooks/useDesktopPreferences", () => ({
  useDesktopPreferences: () => ({
    preferences: { turnCompletionNotifications: "onlyWhenUnfocused", permissionNotifications: true,
      questionNotifications: true, dotNotifications: true, notificationSound: "none" },
    error: "", loading: false, pendingKeys: new Set(), update: native.update,
  }),
}));
vi.mock("./ToastContainer", () => ({ pushToast: vi.fn() }));

const selectedSound = { fileName: `codex-custom-${"a".repeat(64)}.wav`, name: "Selected.mp3" };
const sources: Array<EventTarget & { stop: ReturnType<typeof vi.fn> }> = [];
const audio = { sampleRate: 48000, numberOfChannels: 1, length: 2, duration: 2 / 48000,
  getChannelData: () => new Float32Array([0.5, -0.5]) };

beforeEach(() => {
  vi.resetAllMocks(); native.events.length = 0; sources.length = 0;
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("OfflineAudioContext", class {
    async decodeAudioData() { native.events.push("decode"); return audio; }
  });
  vi.stubGlobal("AudioContext", class {
    sampleRate = 48000; baseLatency = 0; outputLatency = 0; destination = {};
    constructor() { native.events.push("preview:renderer"); }
    resume = async () => {};
    close = async () => {};
    decodeAudioData = async () => audio;
    createBufferSource() {
      const source = Object.assign(new EventTarget(), { buffer: null,
        connect() {}, disconnect() {}, start() {}, stop: vi.fn() });
      sources.push(source); return source;
    }
  });
  native.pick.mockImplementation(async () => { native.events.push("pick"); return { name: "Selected.mp3", bytes: [1, 2, 3] }; });
  native.preview.mockImplementation(async (sound: string) => { native.events.push(`preview:${sound}`); return true; });
  native.import.mockImplementation(async () => { native.events.push("import"); return selectedSound; });
  native.update.mockImplementation(async () => { native.events.push("save"); return true; });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function chooseCustom() {
  const trigger = screen.getByRole("button", { name: /^通知提示音，当前：/ });
  await waitFor(() => expect(trigger).toHaveProperty("disabled", false));
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("option", { name: "选择自定义声音…" }));
  return trigger;
}

it("launches ordinary renderer preview before durable import and saves only the returned selection", async () => {
  let imported!: (sound: typeof selectedSound) => void;
  native.import.mockImplementation(() => {
    native.events.push("import"); return new Promise(done => { imported = done; });
  });
  render(<NotificationsTab />);
  const trigger = await chooseCustom();
  await waitFor(() => expect(native.import).toHaveBeenCalledOnce());
  expect(native.events).toEqual(["preview:none", "pick", "decode", "preview:renderer", "import"]);
  expect(native.update).not.toHaveBeenCalled();
  expect(trigger).toHaveProperty("disabled", true);
  expect(native.import.mock.calls[0][0]).toMatchObject({ name: "Selected.mp3" });
  const wav = native.import.mock.calls[0][0].wav as number[];
  expect(new DataView(new Uint8Array(wav).buffer).getUint32(24, true)).toBe(48000);
  await act(async () => { imported(selectedSound); });
  expect(native.update).toHaveBeenCalledExactlyOnceWith({ notificationSound: selectedSound });
  expect(native.preview).toHaveBeenCalledExactlyOnceWith("none");
  expect(trigger).toHaveProperty("disabled", false);
  expect(sources[0].stop).not.toHaveBeenCalled();
  expect(pushToast).not.toHaveBeenCalled();
});

it("aborts the ordinary renderer preview when import fails without publishing a preference", async () => {
  let fail!: (error: Error) => void;
  native.import.mockImplementation(() => new Promise((_done, reject) => { fail = reject; }));
  render(<NotificationsTab />);
  const trigger = await chooseCustom();
  await waitFor(() => expect(sources).toHaveLength(1));
  await act(async () => { fail(new Error("Atomic import failed")); });
  expect(sources[0].stop).toHaveBeenCalledOnce();
  expect(native.update).not.toHaveBeenCalled();
  expect(pushToast).toHaveBeenCalledWith("无法导入此声音。请选择小于 30 秒和 10 MB 的 MP3、WAV、FLAC 或 Ogg 文件。", "error");
  expect(trigger).toHaveProperty("disabled", false);
});

it("keeps native bytes out of the renderer decoder and previews the selected native file before saving", async () => {
  const sound = { fileName: `codex-custom-${"b".repeat(64)}.aiff`, name: "Selected.aif" };
  native.pick.mockResolvedValue({ name: sound.name, bytes: [1, 2, 3], nativeExtension: ".aiff" });
  native.import.mockImplementation(async () => { native.events.push("import"); return sound; });
  native.preview.mockImplementation(async value => { native.events.push(value === "none" ? "preview:none" : "preview:native"); return true; });
  render(<NotificationsTab />);
  await chooseCustom();
  await waitFor(() => expect(native.update).toHaveBeenCalled());
  expect(native.events).toEqual(["preview:none", "import", "preview:native", "save"]);
  expect(native.import).toHaveBeenCalledExactlyOnceWith({ name: sound.name, bytes: [1, 2, 3], nativeExtension: ".aiff" });
  expect(native.update).toHaveBeenCalledExactlyOnceWith({ notificationSound: sound });
  expect(sources).toHaveLength(0);
});

it("cancels a picker without decode, import or preference changes", async () => {
  native.pick.mockResolvedValue(null);
  render(<NotificationsTab />);
  const trigger = await chooseCustom();
  await waitFor(() => expect(trigger).toHaveProperty("disabled", false));
  expect(native.events).toEqual(["preview:none"]);
  expect(native.import).not.toHaveBeenCalled();
  expect(native.update).not.toHaveBeenCalled();
  expect(sources).toHaveLength(0);
  expect(pushToast).not.toHaveBeenCalled();
});
