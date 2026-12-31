/* @vitest-environment jsdom */
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultWorkbenchPreferences } from "../lib/workbench-preferences";
import { useAppStore } from "../stores";
import { triggerRealtimeVoiceHotkey, useRealtimeVoiceHotkey } from "./realtime-voice-hotkey";

const startMock = vi.fn(async () => {});
const stopMock = vi.fn(async () => true);
const openSettingsMock = vi.fn();
let callSnapshot: { phase: string; conversationId?: string | null } = { phase: "inactive" };
var desktopValue: unknown = null;

vi.mock("./realtime-controller", () => ({
  realtimeController: {
    getSnapshot: () => callSnapshot,
    start: (...args: unknown[]) => startMock(...args),
    stop: (...args: unknown[]) => stopMock(...args),
  },
}));
vi.mock("../lib/settings-navigation", () => ({
  openSettings: (...args: unknown[]) => openSettingsMock(...args),
}));
vi.mock("../desktop/runtime", async (original) => ({
  ...await original<typeof import("../desktop/runtime")>(),
  desktop: () => desktopValue,
}));

const capability = {
  enabled: true,
  configured: true,
  transports: ["websocket"],
  version: "v2",
  model: "gpt-realtime",
  inputSampleRate: 24000,
  inputChannels: 1,
};

function HotkeyHost() {
  useRealtimeVoiceHotkey();
  return null;
}

beforeEach(() => {
  localStorage.clear();
  startMock.mockClear();
  stopMock.mockClear();
  openSettingsMock.mockClear();
  callSnapshot = { phase: "inactive" };
  desktopValue = null;
  vi.stubGlobal("AudioContext", class {});
  vi.stubGlobal("AudioWorkletNode", class {});
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [] })) },
  });
  Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
  useAppStore.setState({
    runtimeCapabilities: { realtime: capability } as never,
    workbenchPreferences: { ...defaultWorkbenchPreferences, voiceRealtimeHotkey: "Mod+Shift+V" },
    pendingConversationSwitchId: null,
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("starts, stops and falls back to voice settings depending on the current call and capability", () => {
  triggerRealtimeVoiceHotkey();
  expect(startMock).toHaveBeenCalledWith(capability);
  expect(openSettingsMock).not.toHaveBeenCalled();

  callSnapshot = { phase: "active", conversationId: "conv-1" };
  triggerRealtimeVoiceHotkey();
  expect(stopMock).toHaveBeenCalledTimes(1);

  callSnapshot = { phase: "inactive" };
  useAppStore.setState({ runtimeCapabilities: null });
  triggerRealtimeVoiceHotkey();
  expect(openSettingsMock).toHaveBeenCalledWith("voice");
  expect(startMock).toHaveBeenCalledTimes(1);
});

it("subscribes to the desktop onHotkey event and triggers voice chat", () => {
  let listener: (() => void) | undefined;
  const unsubscribe = vi.fn();
  desktopValue = {
    platformInfo: { platform: "darwin", isDesktop: true },
    realtimeVoice: {
      onHotkey: vi.fn((callback: () => void) => {
        listener = callback;
        return unsubscribe;
      }),
    },
  };
  const view = render(<HotkeyHost />);
  expect(listener).toBeTypeOf("function");
  act(() => { listener?.(); });
  expect(startMock).toHaveBeenCalledWith(capability);
  view.unmount();
  expect(unsubscribe).toHaveBeenCalled();
});

it("matches the recorded binding in the page when no desktop global listener exists", () => {
  render(<HotkeyHost />);
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "V", code: "KeyV", metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  });
  expect(startMock).toHaveBeenCalledWith(capability);
});
