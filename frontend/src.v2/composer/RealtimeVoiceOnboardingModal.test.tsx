/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import RealtimeVoiceOnboardingModal, {
  REALTIME_ONBOARDING_DONE_KEY,
  REALTIME_VOICE_STORAGE_KEY,
  selectRealtimeVoiceCatalog,
} from "./RealtimeVoiceOnboardingModal";
import { useAppStore } from "../stores";
import { defaultWorkbenchPreferences } from "../lib/workbench-preferences";

describe("RealtimeVoiceOnboardingModal FE-031 regression suite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.removeItem(REALTIME_ONBOARDING_DONE_KEY);
    localStorage.removeItem(REALTIME_VOICE_STORAGE_KEY);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("AUDIT261205-FE-031: selectRealtimeVoiceCatalog maps preview_url -> previewUrl and normalizes account voice aliases", () => {
    const selected = selectRealtimeVoiceCatalog({
      selected: "fathom",
      voices: [
        { voice: "fathom", name: "Fathom", preview_url: "https://cdn.example/arbor.mp3", accent: "US" },
        { voice: "coral", name: "Coral", preview_url: "https://cdn.example/coral.mp3" },
      ],
    });
    expect(selected).toEqual({
      effectiveVoiceSlug: "arbor",
      voices: [
        { id: "arbor", slug: "arbor", label: "Fathom", name: "Fathom", accent: "US", previewUrl: "https://cdn.example/arbor.mp3" },
        { id: "coral", slug: "coral", label: "Coral", name: "Coral", previewUrl: "https://cdn.example/coral.mp3" },
      ],
    });
  });

  it("AUDIT261205-FE-031: plays selected voice sample preview_url via <audio>, switches/stops cleanly, handles playback errors + retry, and never synthesizes a triangle oscillator beep", async () => {
    const createOscillator = vi.fn();
    vi.stubGlobal("AudioContext", class {
      createOscillator = createOscillator;
      createGain = vi.fn();
      close = vi.fn();
    });

    const playCalls: string[] = [];
    let pauseCount = 0;
    let shouldRejectNextPlay = false;

    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      playCalls.push(this.getAttribute("src") || this.src);
      if (shouldRejectNextPlay) {
        shouldRejectNextPlay = false;
        return Promise.reject(new Error("media playback failed"));
      }
      return Promise.resolve();
    });
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {
      pauseCount += 1;
    });

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/settings/voices")) {
        return new Response(JSON.stringify({
          selected: "alloy",
          voices: [
            { voice: "alloy", name: "Alloy", preview_url: "https://samples.example/alloy.mp3" },
            { voice: "coral", name: "Coral", preview_url: "https://samples.example/coral.mp3" },
          ],
        }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }));

    const onClose = vi.fn();
    const onComplete = vi.fn();
    const onPlaybackChange = vi.fn();

    render(
      <RealtimeVoiceOnboardingModal
        open
        onClose={onClose}
        onComplete={onComplete}
        onPreviewPlaybackChange={onPlaybackChange}
      />,
    );

    // Wait for voice catalog fetch to load Alloy and Coral with their real previewUrl samples
    await waitFor(() => expect(screen.queryByTestId("realtime-voice-option-shimmer")).toBeNull());
    const alloyBtn = screen.getByTestId("realtime-voice-option-alloy");
    const coralBtn = screen.getByTestId("realtime-voice-option-coral");

    // 1) Clicking Alloy sets real <audio> src and plays Alloy sample (no oscillator beep)
    fireEvent.click(alloyBtn);
    await waitFor(() => expect(playCalls).toEqual(["https://samples.example/alloy.mp3"]));
    expect(createOscillator).not.toHaveBeenCalled();
    expect(onPlaybackChange).toHaveBeenCalledWith(true);
    expect(screen.getByTestId("realtime-voice-preview-stop")).toBeTruthy();

    // 2) Switching to Coral pauses Alloy and plays Coral sample URL
    const pausesBeforeSwitch = pauseCount;
    fireEvent.click(coralBtn);
    await waitFor(() => expect(playCalls).toEqual([
      "https://samples.example/alloy.mp3",
      "https://samples.example/coral.mp3",
    ]));
    expect(pauseCount).toBeGreaterThan(pausesBeforeSwitch);

    // 3) Clicking Stop halts playback and clears audio src
    fireEvent.click(screen.getByTestId("realtime-voice-preview-stop"));
    const audioEl = screen.getByTestId("realtime-voice-preview-audio") as HTMLAudioElement;
    expect(audioEl.getAttribute("src")).toBeNull();
    expect(screen.queryByTestId("realtime-voice-preview-stop")).toBeNull();

    // 4) Playback failure surfaces explicit alert and Retry button re-attempts selected voice sample
    shouldRejectNextPlay = true;
    fireEvent.click(coralBtn);
    const alert = await screen.findByTestId("realtime-voice-preview-error");
    expect(alert.getAttribute("role")).toBe("alert");
    fireEvent.click(screen.getByTestId("realtime-voice-preview-retry"));
    await waitFor(() => expect(playCalls.at(-1)).toBe("https://samples.example/coral.mp3"));
    expect(screen.queryByTestId("realtime-voice-preview-error")).toBeNull();

    // 5) Confirm stops active preview and preserves selected voice submission
    fireEvent.click(screen.getByTestId("realtime-onboarding-confirm"));
    expect(onComplete).toHaveBeenCalledWith({ voice: "coral", appshotsConsent: false });
    expect(localStorage.getItem(REALTIME_VOICE_STORAGE_KEY)).toBe("coral");
    expect(audioEl.getAttribute("src")).toBeNull();
    expect(createOscillator).not.toHaveBeenCalled();
    expect(playSpy).toHaveBeenCalled();
    expect(pauseSpy).toHaveBeenCalled();
  });

  it("AUDIT261205-FE-031: falls back to real Web Speech Synthesis sample (never triangle beep) when catalog has no previewUrl, and stops on close", async () => {
    const createOscillator = vi.fn();
    vi.stubGlobal("AudioContext", class { createOscillator = createOscillator; });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Not Found", { status: 404 })));

    const spoken: Array<{ text: string; lang: string }> = [];
    const cancel = vi.fn();
    class FakeUtterance {
      text: string;
      lang = "";
      pitch = 1;
      rate = 1;
      voice: unknown = null;
      onstart: (() => void) | null = null;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(text: string) { this.text = text; }
    }
    vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        speak: vi.fn((u: FakeUtterance) => {
          spoken.push({ text: u.text, lang: u.lang });
          u.onstart?.();
        }),
        cancel,
        getVoices: () => [],
      },
    });

    const onClose = vi.fn();
    render(<RealtimeVoiceOnboardingModal open onClose={onClose} onComplete={vi.fn()} />);

    fireEvent.click(screen.getByTestId("realtime-voice-option-coral"));
    await waitFor(() => expect(spoken).toHaveLength(1));
    expect(spoken[0].text).toContain("Coral");
    expect(createOscillator).not.toHaveBeenCalled();

    // Closing modal cancels active speech preview
    cancel.mockClear();
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "关闭引导弹窗" }));
    });
    expect(cancel).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });

  describe("output device selection, fallback, devicechange sync, and cancellation", () => {
    const sampleVoices = [
      { id: "alloy", slug: "alloy", label: "Alloy", name: "Alloy", previewUrl: "https://samples.example/alloy.mp3" },
      { id: "coral", slug: "coral", label: "Coral", name: "Coral", previewUrl: "https://samples.example/coral.mp3" },
    ];

    function installMockAudioSink(impl?: (this: HTMLMediaElement, id: string) => Promise<void>) {
      const order: string[] = [];
      let currentSinkId = "";
      const setSinkId = vi.fn(async function (this: HTMLMediaElement, id: string) {
        order.push(`setSinkId:${id}`);
        if (impl) {
          await impl.call(this, id);
        }
        currentSinkId = id;
      });
      const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
        order.push(`play:${this.getAttribute("src") || this.src}`);
        return Promise.resolve();
      });
      vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
      Object.defineProperty(HTMLMediaElement.prototype, "setSinkId", {
        configurable: true,
        writable: true,
        value: setSinkId,
      });
      Object.defineProperty(HTMLMediaElement.prototype, "sinkId", {
        configurable: true,
        get: () => currentSinkId,
      });
      return { order, setSinkId, play, getSinkId: () => currentSinkId };
    }

    function installMockMediaDevices(devices: Array<{ deviceId: string; kind: string; label?: string }>) {
      const target = new EventTarget();
      let activeListeners = 0;
      const origAdd = target.addEventListener.bind(target);
      const origRemove = target.removeEventListener.bind(target);
      const addEventListener = vi.fn((type: string, listener: EventListenerOrEventListenerObject | null, options?: AddEventListenerOptions | boolean) => {
        if (type === "devicechange" && listener) activeListeners += 1;
        return origAdd(type, listener, options);
      });
      const removeEventListener = vi.fn((type: string, listener: EventListenerOrEventListenerObject | null, options?: EventListenerOptions | boolean) => {
        if (type === "devicechange" && listener) activeListeners = Math.max(0, activeListeners - 1);
        return origRemove(type, listener, options);
      });
      let currentDevices = devices;
      const enumerateDevices = vi.fn(async () => currentDevices);
      const mediaDevices = { addEventListener, removeEventListener, dispatchEvent: target.dispatchEvent.bind(target), enumerateDevices };
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: mediaDevices });
      return {
        mediaDevices,
        enumerateDevices,
        addEventListener,
        removeEventListener,
        getActiveDeviceChangeListeners: () => activeListeners,
        setDevices: (next: Array<{ deviceId: string; kind: string; label?: string }>) => { currentDevices = next; },
      };
    }

    afterEach(() => {
      Reflect.deleteProperty(HTMLMediaElement.prototype, "setSinkId");
      Reflect.deleteProperty(HTMLMediaElement.prototype, "sinkId");
      Reflect.deleteProperty(navigator, "mediaDevices");
      useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences } });
    });

    it("awaits setSinkId on the same <audio> element before play and resets to default when switching back", async () => {
      let resolveFirstSink!: () => void;
      const sink = installMockAudioSink(async (id) => {
        if (id === "spk-usb") {
          await new Promise<void>((resolve) => { resolveFirstSink = resolve; });
        }
      });
      const devices = installMockMediaDevices([
        { deviceId: "spk-usb", kind: "audiooutput", label: "USB Speaker" },
      ]);
      useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, voiceOutputDeviceId: "spk-usb" } });

      render(<RealtimeVoiceOnboardingModal open voices={sampleVoices} onClose={vi.fn()} onComplete={vi.fn()} />);
      const audioEl = screen.getByTestId("realtime-voice-preview-audio");

      fireEvent.click(screen.getByTestId("realtime-voice-option-alloy"));
      await waitFor(() => expect(sink.setSinkId).toHaveBeenCalledTimes(1));
      expect(sink.play).not.toHaveBeenCalled();

      await act(async () => { resolveFirstSink(); });
      await waitFor(() => expect(sink.play).toHaveBeenCalledTimes(1));
      expect(sink.order).toEqual([
        "setSinkId:spk-usb",
        "play:https://samples.example/alloy.mp3",
      ]);
      expect(sink.setSinkId.mock.instances[0]).toBe(audioEl);

      // Switching back to System default ("") resets the reused <audio> element to "" before playing.
      act(() => {
        useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, voiceOutputDeviceId: "" } });
      });
      await waitFor(() => expect(sink.getSinkId()).toBe(""));
      sink.order.length = 0;
      fireEvent.click(screen.getByTestId("realtime-voice-option-coral"));
      await waitFor(() => expect(sink.play).toHaveBeenCalledTimes(2));
      expect(sink.order).toEqual(["play:https://samples.example/coral.mp3"]);
      expect(devices.getActiveDeviceChangeListeners()).toBe(1);
    });

    it("falls back to system default on setSinkId failure and syncs unplug/replug via devicechange without leaking listeners", async () => {
      let failUsb = false;
      const sink = installMockAudioSink(async (id) => {
        if (id === "spk-usb" && failUsb) {
          throw new DOMException("Speaker not found", "NotFoundError");
        }
      });
      const devices = installMockMediaDevices([
        { deviceId: "spk-usb", kind: "audiooutput", label: "USB Speaker" },
      ]);
      useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, voiceOutputDeviceId: "spk-usb" } });

      const view = render(<RealtimeVoiceOnboardingModal open voices={sampleVoices} onClose={vi.fn()} onComplete={vi.fn()} />);
      expect(devices.getActiveDeviceChangeListeners()).toBe(1);

      // Start preview on connected USB speaker.
      fireEvent.click(screen.getByTestId("realtime-voice-option-alloy"));
      await waitFor(() => expect(sink.play).toHaveBeenCalledTimes(1));
      expect(sink.getSinkId()).toBe("spk-usb");

      // Unplugging fires devicechange -> falls back to "".
      devices.setDevices([{ deviceId: "builtin", kind: "audiooutput", label: "Built-in Speaker" }]);
      act(() => { devices.mediaDevices.dispatchEvent(new Event("devicechange")); });
      await waitFor(() => expect(sink.getSinkId()).toBe(""));

      // Replugging fires devicechange -> restores preferred speaker.
      devices.setDevices([
        { deviceId: "builtin", kind: "audiooutput", label: "Built-in Speaker" },
        { deviceId: "spk-usb", kind: "audiooutput", label: "USB Speaker" },
      ]);
      act(() => { devices.mediaDevices.dispatchEvent(new Event("devicechange")); });
      await waitFor(() => expect(sink.getSinkId()).toBe("spk-usb"));

      // If setSinkId rejects on the next preview while still bound to spk-usb, reset to "" and still play.
      failUsb = true;
      sink.order.length = 0;
      fireEvent.click(screen.getByTestId("realtime-voice-option-coral"));
      await waitFor(() => expect(sink.play).toHaveBeenCalledTimes(2));
      expect(sink.order).toEqual([
        "setSinkId:spk-usb",
        "setSinkId:",
        "play:https://samples.example/coral.mp3",
      ]);
      expect(sink.getSinkId()).toBe("");
      expect(screen.queryByTestId("realtime-voice-preview-error")).toBeNull();

      // Closing or unmounting removes the devicechange listener completely.
      view.rerender(<RealtimeVoiceOnboardingModal open={false} voices={sampleVoices} onClose={vi.fn()} onComplete={vi.fn()} />);
      expect(devices.getActiveDeviceChangeListeners()).toBe(0);
      view.rerender(<RealtimeVoiceOnboardingModal open voices={sampleVoices} onClose={vi.fn()} onComplete={vi.fn()} />);
      expect(devices.getActiveDeviceChangeListeners()).toBe(1);
      view.unmount();
      expect(devices.getActiveDeviceChangeListeners()).toBe(0);
    });

    it("never late-plays after switching voice, stopping, closing, or unmounting while setSinkId is pending", async () => {
      const pending = new Map<string, { resolve: () => void; reject: (err: unknown) => void }>();
      const sink = installMockAudioSink(async (id) => {
        await new Promise<void>((resolve, reject) => {
          pending.set(id, { resolve, reject });
        });
      });
      const devices = installMockMediaDevices([
        { deviceId: "spk-1", kind: "audiooutput", label: "Speaker 1" },
        { deviceId: "spk-2", kind: "audiooutput", label: "Speaker 2" },
      ]);
      useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, voiceOutputDeviceId: "spk-1" } });

      const onPlaybackChange = vi.fn();
      const view = render(
        <RealtimeVoiceOnboardingModal
          open
          voices={sampleVoices}
          onClose={vi.fn()}
          onComplete={vi.fn()}
          onPreviewPlaybackChange={onPlaybackChange}
        />,
      );

      // 1) Start Alloy, then switch to Coral before spk-1 settles -> only one serialized
      //    setSinkId("spk-1") runs, stale Alloy never plays, and Coral plays after it settles.
      fireEvent.click(screen.getByTestId("realtime-voice-option-alloy"));
      await waitFor(() => expect(sink.setSinkId).toHaveBeenCalledTimes(1));
      const inFlightSpk1 = pending.get("spk-1")!;
      fireEvent.click(screen.getByTestId("realtime-voice-option-coral"));
      await Promise.resolve();
      await Promise.resolve();
      expect(sink.setSinkId).toHaveBeenCalledTimes(1);
      expect(sink.play).not.toHaveBeenCalled();

      await act(async () => { inFlightSpk1.resolve(); });
      await waitFor(() => expect(sink.play).toHaveBeenCalledTimes(1));
      expect(sink.order.at(-1)).toBe("play:https://samples.example/coral.mp3");

      // 2) Stop while setSinkId is pending -> resolving later must NOT play or alert.
      pending.clear();
      fireEvent.click(screen.getByTestId("realtime-voice-option-alloy"));
      await waitFor(() => expect(pending.has("spk-1")).toBe(true));
      const stoppedPending = pending.get("spk-1")!;
      fireEvent.click(screen.getByTestId("realtime-voice-preview-stop"));
      await act(async () => { stoppedPending.reject(new DOMException("gone", "NotFoundError")); });
      // Resolving the serialized fallback reset to "" completes step 2 without playing or alerting.
      await waitFor(() => expect(pending.has("")).toBe(true));
      await act(async () => { pending.get("")!.resolve(); });
      expect(sink.play).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId("realtime-voice-preview-error")).toBeNull();

      // 3) Close modal while setSinkId is pending -> resolving later must NOT play, and listener is removed.
      pending.clear();
      fireEvent.click(screen.getByTestId("realtime-voice-option-alloy"));
      await waitFor(() => expect(pending.has("spk-1")).toBe(true));
      const closedPending = pending.get("spk-1")!;
      view.rerender(<RealtimeVoiceOnboardingModal open={false} voices={sampleVoices} onClose={vi.fn()} onComplete={vi.fn()} onPreviewPlaybackChange={onPlaybackChange} />);
      expect(devices.getActiveDeviceChangeListeners()).toBe(0);
      await act(async () => { closedPending.resolve(); });
      expect(sink.play).toHaveBeenCalledTimes(1);

      // 4) Unmount while setSinkId is pending -> resolving later must NOT play, and listener is removed.
      pending.clear();
      view.rerender(<RealtimeVoiceOnboardingModal open voices={sampleVoices} onClose={vi.fn()} onComplete={vi.fn()} onPreviewPlaybackChange={onPlaybackChange} />);
      fireEvent.click(screen.getByTestId("realtime-voice-option-coral"));
      await waitFor(() => expect(pending.has("spk-1")).toBe(true));
      const unmountedPending = pending.get("spk-1")!;
      view.unmount();
      expect(devices.getActiveDeviceChangeListeners()).toBe(0);
      await act(async () => { unmountedPending.resolve(); });
      expect(sink.play).toHaveBeenCalledTimes(1);
    });

    it("serializes slow device B switching to fast device C before play so a late B ack never overwrites C", async () => {
      const order: string[] = [];
      let currentSinkId = "";
      let activeCalls = 0;
      let maxConcurrent = 0;
      let resolveB!: () => void;
      let resolveC!: () => void;
      let setSinkBStarted!: () => void;
      const bStarted = new Promise<void>((resolve) => { setSinkBStarted = resolve; });

      const setSinkId = vi.fn(async (id: string) => {
        activeCalls += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCalls);
        order.push(`select:${id}`);
        try {
          if (id === "spk-b") {
            setSinkBStarted();
            await new Promise<void>((resolve) => { resolveB = resolve; });
          } else if (id === "spk-c") {
            await new Promise<void>((resolve) => { resolveC = resolve; });
          }
          currentSinkId = id;
          order.push(`ready:${id}`);
        } finally {
          activeCalls -= 1;
        }
      });
      const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => {
        order.push(`play:${currentSinkId}`);
        return Promise.resolve();
      });
      vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
      Object.defineProperty(HTMLMediaElement.prototype, "setSinkId", {
        configurable: true,
        writable: true,
        value: setSinkId,
      });
      Object.defineProperty(HTMLMediaElement.prototype, "sinkId", {
        configurable: true,
        get: () => currentSinkId,
      });
      installMockMediaDevices([
        { deviceId: "spk-b", kind: "audiooutput", label: "Speaker B" },
        { deviceId: "spk-c", kind: "audiooutput", label: "Speaker C" },
      ]);
      useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, voiceOutputDeviceId: "spk-b" } });

      render(<RealtimeVoiceOnboardingModal open voices={sampleVoices} onClose={vi.fn()} onComplete={vi.fn()} />);

      // Start preview on slow device B.
      fireEvent.click(screen.getByTestId("realtime-voice-option-alloy"));
      await bStarted;
      expect(play).not.toHaveBeenCalled();

      // Switch setting to fast device C while setSinkId(B) is still pending.
      act(() => {
        useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, voiceOutputDeviceId: "spk-c" } });
      });
      // Give React effects a tick to run; C must NOT run concurrently with B.
      await Promise.resolve();
      await Promise.resolve();
      expect(order).toEqual(["select:spk-b"]);
      expect(maxConcurrent).toBe(1);
      expect(play).not.toHaveBeenCalled();

      // When slow B finishes, C must be selected and awaited before play().
      await act(async () => { resolveB(); });
      await waitFor(() => expect(order).toContain("select:spk-c"));
      expect(play).not.toHaveBeenCalled();
      expect(maxConcurrent).toBe(1);

      await act(async () => { resolveC(); });
      await waitFor(() => expect(play).toHaveBeenCalledTimes(1));
      expect(order).toEqual([
        "select:spk-b",
        "ready:spk-b",
        "select:spk-c",
        "ready:spk-c",
        "play:spk-c",
      ]);
      expect(currentSinkId).toBe("spk-c");
      expect(useAppStore.getState().workbenchPreferences.voiceOutputDeviceId).toBe("spk-c");
    });

    it("skips redundant fallback reset when slow device B rejects after preference moved to C", async () => {
      const order: string[] = [];
      let currentSinkId = "";
      let rejectB!: (err: unknown) => void;
      let setSinkBStarted!: () => void;
      const bStarted = new Promise<void>((resolve) => { setSinkBStarted = resolve; });

      const setSinkId = vi.fn(async (id: string) => {
        order.push(`select:${id}`);
        if (id === "spk-b") {
          setSinkBStarted();
          await new Promise<void>((_, reject) => { rejectB = reject; });
        }
        currentSinkId = id;
        order.push(`ready:${id}`);
      });
      const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => {
        order.push(`play:${currentSinkId}`);
        return Promise.resolve();
      });
      vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
      Object.defineProperty(HTMLMediaElement.prototype, "setSinkId", {
        configurable: true,
        writable: true,
        value: setSinkId,
      });
      Object.defineProperty(HTMLMediaElement.prototype, "sinkId", {
        configurable: true,
        get: () => currentSinkId,
      });
      installMockMediaDevices([
        { deviceId: "spk-b", kind: "audiooutput", label: "Speaker B" },
        { deviceId: "spk-c", kind: "audiooutput", label: "Speaker C" },
      ]);
      useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, voiceOutputDeviceId: "spk-b" } });

      render(<RealtimeVoiceOnboardingModal open voices={sampleVoices} onClose={vi.fn()} onComplete={vi.fn()} />);
      fireEvent.click(screen.getByTestId("realtime-voice-option-alloy"));
      await bStarted;
      act(() => {
        useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, voiceOutputDeviceId: "spk-c" } });
      });
      await act(async () => { rejectB(new DOMException("gone", "NotFoundError")); });
      await waitFor(() => expect(play).toHaveBeenCalledTimes(1));
      expect(order).toEqual([
        "select:spk-b",
        "select:spk-c",
        "ready:spk-c",
        "play:spk-c",
      ]);
      expect(currentSinkId).toBe("spk-c");
    });

    it("does not stick after a second play on the same device and still switches to a new device or default on failure", async () => {
      const order: string[] = [];
      let currentSinkId = "";
      let failC = false;
      const setSinkId = vi.fn(async (id: string) => {
        order.push(`select:${id}`);
        if (id === "spk-c" && failC) {
          throw new DOMException("Speaker C unavailable", "NotFoundError");
        }
        currentSinkId = id;
        order.push(`ready:${id}`);
      });
      const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => {
        order.push(`play:${currentSinkId}`);
        return Promise.resolve();
      });
      vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
      Object.defineProperty(HTMLMediaElement.prototype, "setSinkId", {
        configurable: true,
        writable: true,
        value: setSinkId,
      });
      Object.defineProperty(HTMLMediaElement.prototype, "sinkId", {
        configurable: true,
        get: () => currentSinkId,
      });
      installMockMediaDevices([
        { deviceId: "spk-b", kind: "audiooutput", label: "Speaker B" },
        { deviceId: "spk-c", kind: "audiooutput", label: "Speaker C" },
      ]);
      useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, voiceOutputDeviceId: "spk-b" } });

      render(<RealtimeVoiceOnboardingModal open voices={sampleVoices} onClose={vi.fn()} onComplete={vi.fn()} />);

      // Play twice on the same device B.
      fireEvent.click(screen.getByTestId("realtime-voice-option-alloy"));
      await waitFor(() => expect(play).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByTestId("realtime-voice-option-coral"));
      await waitFor(() => expect(play).toHaveBeenCalledTimes(2));
      expect(currentSinkId).toBe("spk-b");

      // Switching to C must actually invoke setSinkId(C) (never stuck on a settled runner).
      act(() => {
        useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, voiceOutputDeviceId: "spk-c" } });
      });
      await waitFor(() => expect(currentSinkId).toBe("spk-c"));

      // Play again on C, then switch to failing C after moving back through B -> falls back to "" instead of staying on B.
      order.length = 0;
      act(() => {
        useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, voiceOutputDeviceId: "spk-b" } });
      });
      await waitFor(() => expect(currentSinkId).toBe("spk-b"));
      failC = true;
      order.length = 0;
      act(() => {
        useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, voiceOutputDeviceId: "spk-c" } });
      });
      await waitFor(() => expect(currentSinkId).toBe(""));
      expect(order).toEqual(["select:spk-c", "select:", "ready:"]);
      fireEvent.click(screen.getByTestId("realtime-voice-option-alloy"));
      await waitFor(() => expect(play).toHaveBeenCalledTimes(3));
      expect(order.at(-1)).toBe("play:");
    });
  });
});
