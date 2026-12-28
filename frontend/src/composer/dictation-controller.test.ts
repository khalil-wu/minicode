/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    value: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
});

vi.mock("../protocol/voice", () => ({
  fetchVoiceService: vi.fn(async () => ({
    can_attempt: true,
    provider: "openai",
    model: "whisper-1",
    reason: "",
  })),
  saveDictationRecording: vi.fn(async () => ({
    id: "rec-1",
    text: "",
    status: "saved",
    created_at: 1,
    duration_ms: 500,
    language: "",
  })),
  transcribeDictationRecording: vi.fn(async () => "hello world"),
}));

vi.mock("../overlays/ToastContainer", () => ({
  pushToast: vi.fn(),
}));

import { useAppStore } from "../stores";
import { defaultWorkbenchPreferences } from "../lib/workbench-preferences";
import { dictationController, isDictationPlaybackDuckingEnabled } from "./dictation-controller";

class FakeMediaRecorder {
  state: "inactive" | "recording" = "inactive";
  mimeType = "audio/webm";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    this.onstop?.();
  }
}

class FakeAudioContext {
  currentTime = 0;
  destination = {};
  createAnalyser() {
    return {
      fftSize: 256,
      getByteTimeDomainData(arr: Uint8Array) {
        arr.fill(128);
      },
    };
  }
  createMediaStreamSource() {
    return { connect() {} };
  }
  createOscillator() {
    return {
      type: "sine",
      frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
      connect() {},
      start() {},
      stop() {},
    };
  }
  createGain() {
    return {
      gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
      connect() {},
    };
  }
  async resume() {}
  async close() {}
}

describe("dictation-controller playbackDucking runtime guard (AUDIT261204-W8FE1-11)", () => {
  const setDictationActiveSpy = vi.fn(async () => undefined);
  let audioEl: HTMLAudioElement;
  let priorRuntime: Window["__MINICODE_RUNTIME__"];

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    priorRuntime = window.__MINICODE_RUNTIME__;
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        realtimeVoice: {
          setDictationActive: setDictationActiveSpy,
        },
      },
    } as unknown as Window["__MINICODE_RUNTIME__"];

    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    vi.stubGlobal("AudioContext", FakeAudioContext);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [{ stop: vi.fn() }],
        })),
      },
    });

    useAppStore.setState({
      conversationId: "conv-dict",
      workingDirectory: "/workspace",
      workbenchPreferences: {
        ...defaultWorkbenchPreferences,
        speechEnabled: true,
        speechProvider: "openai",
        speechModel: "whisper-1",
        voicePlaybackDucking: true,
        voiceDictationChimes: true,
      },
    });

    audioEl = document.createElement("audio");
    Object.defineProperty(audioEl, "paused", { configurable: true, value: false });
    Object.defineProperty(audioEl, "muted", { configurable: true, value: false });
    audioEl.volume = 0.8;
    document.body.appendChild(audioEl);
  });

  afterEach(() => {
    dictationController.stop("cancelled");
    audioEl.remove();
    window.__MINICODE_RUNTIME__ = priorRuntime;
    localStorage.clear();
  });

  it("ducks playing media elements when voicePlaybackDucking is enabled and restores original volume on stop", async () => {
    expect(isDictationPlaybackDuckingEnabled()).toBe(true);
    await dictationController.start();
    expect(dictationController.getSnapshot().phase).toBe("recording");
    expect(audioEl.volume).toBeCloseTo(0.12, 2);
    expect(setDictationActiveSpy).toHaveBeenCalledWith(true);

    dictationController.stop("cancelled");
    expect(audioEl.volume).toBeCloseTo(0.8, 2);
    expect(setDictationActiveSpy).toHaveBeenCalledWith(false);
  });

  it("skips audio ducking completely when voicePlaybackDucking is disabled via store or VoiceSettings localStorage key", async () => {
    useAppStore.getState().setWorkbenchPreferences({ voicePlaybackDucking: false });
    expect(isDictationPlaybackDuckingEnabled()).toBe(false);

    await dictationController.start();
    expect(dictationController.getSnapshot().phase).toBe("recording");
    expect(audioEl.volume).toBeCloseTo(0.8, 2);
    expect(setDictationActiveSpy).not.toHaveBeenCalled();

    dictationController.stop("cancelled");
    expect(audioEl.volume).toBeCloseTo(0.8, 2);
    expect(setDictationActiveSpy).not.toHaveBeenCalled();

    // Also respects VoiceSettings localStorage override ("0" disables even if store flag is true).
    useAppStore.getState().setWorkbenchPreferences({ voicePlaybackDucking: true });
    localStorage.setItem("minicode.dictation.playbackDucking", "0");
    expect(isDictationPlaybackDuckingEnabled()).toBe(false);

    await dictationController.start();
    expect(audioEl.volume).toBeCloseTo(0.8, 2);
    expect(setDictationActiveSpy).not.toHaveBeenCalled();
  });

  it("reacts live when playbackDucking is toggled off and back on during active recording", async () => {
    await dictationController.start();
    expect(audioEl.volume).toBeCloseTo(0.12, 2);

    dictationController.setPlaybackDuckingEnabled(false);
    expect(audioEl.volume).toBeCloseTo(0.8, 2);
    expect(setDictationActiveSpy).toHaveBeenLastCalledWith(false);

    dictationController.setPlaybackDuckingEnabled(true);
    expect(audioEl.volume).toBeCloseTo(0.12, 2);
    expect(setDictationActiveSpy).toHaveBeenLastCalledWith(true);
  });
});
