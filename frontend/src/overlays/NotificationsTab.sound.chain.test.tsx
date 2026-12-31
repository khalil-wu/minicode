/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NotificationsTab } from "./NotificationsTab";
import { pushToast } from "./ToastContainer";

const native = vi.hoisted(() => ({
  events: [] as string[], pick: vi.fn(), import: vi.fn(), preview: vi.fn(), update: vi.fn(),
  sound: "none" as "none" | { name: string; fileName: string },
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
      questionNotifications: true, dotNotifications: true, notificationSound: native.sound },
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
  native.sound = "none";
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
  fireEvent.click(screen.getByRole("menuitem", { name: "选择自定义提示音…" }));
  return trigger;
}

it("replays the saved custom sound without a pending write, and reports only preview failures", async () => {
  native.sound = selectedSound;
  let finish!: (ok: boolean) => void;
  native.preview.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
  render(<NotificationsTab />);
  const trigger = screen.getByRole("button", { name: "通知提示音，当前：Selected.mp3" });
  await waitFor(() => expect(trigger).toHaveProperty("disabled", false));
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitem", { name: selectedSound.name }));
  expect(native.preview).toHaveBeenCalledExactlyOnceWith(selectedSound);
  expect(trigger).toHaveProperty("disabled", false);
  expect(trigger.hasAttribute("aria-busy")).toBe(false);
  await act(async () => finish(false));
  expect(pushToast).toHaveBeenCalledExactlyOnceWith("无法试听提示音", "error");
  expect(native.pick).not.toHaveBeenCalled();
  expect(native.import).not.toHaveBeenCalled();
  expect(native.update).not.toHaveBeenCalled();
  expect(trigger.textContent).toBe(selectedSound.name);
});

it("keeps the built-in reselect write path separate from saved custom previews", async () => {
  render(<NotificationsTab />);
  const trigger = screen.getByRole("button", { name: "通知提示音，当前：无" });
  await waitFor(() => expect(trigger).toHaveProperty("disabled", false));
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitem", { name: "无" }));
  await waitFor(() => expect(trigger).toHaveProperty("disabled", false));
  expect(native.preview).toHaveBeenCalledExactlyOnceWith("none");
  expect(native.update).toHaveBeenCalledExactlyOnceWith({ notificationSound: "none" }, { silent: true });
});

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
  expect(native.update).toHaveBeenCalledExactlyOnceWith({ notificationSound: selectedSound }, { silent: true });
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
  expect(pushToast).toHaveBeenCalledExactlyOnceWith("无法导入此提示音。请选择时长不超过 30 秒且大小不超过 10 MB 的 MP3、WAV、FLAC 或 Ogg 文件", "error");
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
  expect(native.update).toHaveBeenCalledExactlyOnceWith({ notificationSound: sound }, { silent: true });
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

it("reports one sound save error and cancels the pending preview after a refused preference write", async () => {
  native.update.mockResolvedValueOnce(false);
  render(<NotificationsTab />);
  const trigger = await chooseCustom();
  await waitFor(() => expect(trigger).toHaveProperty("disabled", false));
  expect(native.update).toHaveBeenCalledExactlyOnceWith({ notificationSound: selectedSound }, { silent: true });
  expect(pushToast).toHaveBeenCalledExactlyOnceWith("无法更改通知提示音。请重试", "error");
  expect(sources[0].stop).toHaveBeenCalledOnce();
  expect(trigger.textContent).toBe("无");
});

it("keeps a valid selection after a refused preview and reports only its source message", async () => {
  native.preview.mockResolvedValueOnce(false);
  render(<NotificationsTab />);
  const trigger = screen.getByRole("button", { name: /^通知提示音，当前：/ });
  await waitFor(() => expect(trigger).toHaveProperty("disabled", false));
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitem", { name: "经典" }));
  await waitFor(() => expect(trigger).toHaveProperty("disabled", false));
  expect(native.update).toHaveBeenCalledExactlyOnceWith({ notificationSound: "classic" }, { silent: true });
  expect(pushToast).toHaveBeenCalledExactlyOnceWith("无法试听提示音", "error");
});
