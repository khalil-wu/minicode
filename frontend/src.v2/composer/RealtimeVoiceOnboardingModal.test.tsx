/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import RealtimeVoiceOnboardingModal, {
  REALTIME_ONBOARDING_DONE_KEY,
  REALTIME_VOICE_STORAGE_KEY,
  selectRealtimeVoiceCatalog,
} from "./RealtimeVoiceOnboardingModal";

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
});
