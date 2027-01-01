/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { normalizeInboundServerEvent } from "../protocol/server-event-validation";
import { handleRealtimeEvent } from "../chat/realtime-events";
import { hydrateMessages } from "../chat/transcript-hydration";
import { projectMessagesToTurns } from "../chat/chat-surface-state";
import { RealtimeController, realtimeController } from "./realtime-controller";
import { RealtimeComposerActions } from "./RealtimeComposerActions";
import type { RealtimeAudioChunk, RealtimeCapability, RealtimeEvent, RealtimeItem } from "../protocol/realtime-types";

const fixtures = vi.hoisted(() => ({
  send: vi.fn(() => true), awaitResult: vi.fn(), toast: vi.fn(),
  open: vi.fn(), close: vi.fn(), play: vi.fn(), microphone: vi.fn(), output: vi.fn(),
  setOutputDevice: vi.fn(), getOutputDeviceId: vi.fn(() => ""),
  frames: null as null | ((frame: RealtimeAudioChunk, level: number) => void),
}));
vi.mock("../protocol/ws-outbox", async importOriginal => ({ ...await importOriginal<object>(),
  sendClientCommand: fixtures.send, sendClientCommandAwaitResult: fixtures.awaitResult }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: fixtures.toast }));
vi.mock("./realtime-audio", () => ({ RealtimeAudio: class {
  open = async (...args: [number, string, (frame: RealtimeAudioChunk, level: number) => void, string?]) => {
    fixtures.frames = args[2]; await fixtures.open(...args);
  };
  close = fixtures.close;
  play = fixtures.play;
  setMicrophoneMuted = fixtures.microphone;
  setOutputMuted = fixtures.output;
  setOutputDevice = fixtures.setOutputDevice;
  getOutputDeviceId = fixtures.getOutputDeviceId;
  interruptOutput = vi.fn();
} }));

const capability: RealtimeCapability = { enabled: true, configured: true, transports: ["websocket"],
  version: "v3", model: "configured-realtime-model", inputSampleRate: 24000, inputChannels: 1 };
const frame: RealtimeAudioChunk = { data: "AAAAAA==", sampleRate: 24000, numChannels: 1, samplesPerChannel: 2 };
const started: RealtimeEvent = { type: "thread/realtime/started", threadId: "A", conversation_id: "A", version: "v3", realtimeSessionId: "session-A" };
const success = (command: string) => ({ type: "command.result", command, level: "success", message: "", data: {} });
const item = (id: string, text: string, role: "user" | "assistant" = "assistant"): RealtimeItem => ({
  id, type: "transcriptSegment", realtimeSessionId: "session-A", role, text,
});

beforeEach(() => {
  vi.clearAllMocks();
  fixtures.open.mockResolvedValue(undefined);
  fixtures.close.mockResolvedValue(undefined);
  fixtures.setOutputDevice.mockResolvedValue(true);
  fixtures.getOutputDeviceId.mockReturnValue("");
  fixtures.send.mockReturnValue(true);
  fixtures.awaitResult.mockImplementation(async (command: { type: string }) => success(command.type));
  useAppStore.setState({ conversationId: "A", conversationMessages: {}, messages: [], isStreaming: false,
    isConnected: true, draft: "", attachments: [], selectedMentions: [], quotedMessage: null, goalMode: false,
    pendingConversationCreateId: null, pendingConversationSwitchId: null, runtimeCapabilities: { realtime: capability },
    workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, microphoneId: "", voiceOutputDeviceId: "" } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("actual realtime owner and media admission", () => {
  it("only sends a saved preference with a compatible voice catalog", async () => {
    const key = "minicode.realtime.voice";
    const controller = new RealtimeController();
    localStorage.setItem(key, "miko");
    try {
      await controller.start({ ...capability, version: "v2", voices: ["alloy", "marin"] });
      expect(fixtures.awaitResult.mock.calls[0][0]).toMatchObject({ type: "thread/realtime/start", version: "v2" });
      expect(fixtures.awaitResult.mock.calls[0][0]).not.toHaveProperty("voice");
      await controller.stop();
      expect(localStorage.getItem(key)).toBe("miko");
      await controller.start({ ...capability, version: "v3", voices: ["miko", "marin"] });
      expect(fixtures.awaitResult).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: "thread/realtime/start", voice: "miko" }), "thread/realtime/start");
    } finally {
      await controller.stop();
      localStorage.removeItem(key);
    }
  });

  it("activates only after both host receipts and keeps live frames on A while B is selected", async () => {
    const controller = new RealtimeController();
    let accept!: (value: unknown) => void;
    fixtures.awaitResult.mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
    const starting = controller.start(capability);
    await waitFor(() => expect(fixtures.awaitResult).toHaveBeenCalledOnce());
    controller.handleEvent(started);
    expect(controller.getSnapshot().phase).toBe("starting");
    fixtures.frames!(frame, .3);
    expect(fixtures.send).not.toHaveBeenCalled();
    accept(success("thread/realtime/start"));
    await starting;
    expect(controller.getSnapshot().phase).toBe("active");
    useAppStore.setState({ conversationId: "B", draft: "B unsaved draft" });
    fixtures.frames!(frame, .3);
    expect(fixtures.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "thread/realtime/appendAudio",
      threadId: "A", conversation_id: "A", audio: frame }), { silent: true });
    controller.handleEvent({ type: "thread/realtime/outputAudio/delta", threadId: "B", conversation_id: "B", audio: frame });
    expect(fixtures.play).not.toHaveBeenCalled();
    controller.handleEvent({ type: "thread/realtime/outputAudio/delta", threadId: "A", conversation_id: "A", audio: frame });
    expect(fixtures.play).toHaveBeenCalledWith(frame);
    controller.toggleMicrophone(); controller.toggleOutput();
    expect(fixtures.microphone).toHaveBeenCalledWith(true);
    expect(fixtures.output).toHaveBeenCalledWith(true);
    await controller.stop();
    expect(fixtures.awaitResult).toHaveBeenLastCalledWith(expect.objectContaining({ type: "thread/realtime/stop", threadId: "A" }),
      "thread/realtime/stop", { silent: true });
    expect(useAppStore.getState().draft).toBe("B unsaved draft");
    expect(useAppStore.getState().isStreaming).toBe(false);
  });

  it("retires microphone preparation across A to B to A without launching a stale call", async () => {
    let grant!: () => void;
    fixtures.open.mockImplementationOnce(() => new Promise<void>(resolve => { grant = resolve; }));
    const controller = new RealtimeController();
    const starting = controller.start(capability);
    await waitFor(() => expect(fixtures.open).toHaveBeenCalledOnce());
    useAppStore.setState({ conversationId: "B" });
    useAppStore.setState({ conversationId: "A" });
    grant(); await starting;
    await waitFor(() => expect(controller.getSnapshot().phase).toBe("inactive"));
    expect(fixtures.awaitResult).not.toHaveBeenCalled();
    expect(fixtures.close).toHaveBeenCalledOnce();
  });

  it("keeps the remote owner unsettled after disconnect until the original stop receipt", async () => {
    const controller = new RealtimeController();
    await controller.start(capability); controller.handleEvent(started);
    fixtures.send.mockClear();
    useAppStore.setState({ isConnected: false, conversationId: "B" });
    controller.onTransportClosed();
    fixtures.frames!(frame, .5);
    expect(fixtures.send).not.toHaveBeenCalled();
    expect(controller.getSnapshot()).toMatchObject({ phase: "stopping", conversationId: "A" });
    expect(fixtures.awaitResult).toHaveBeenCalledTimes(1);
    useAppStore.setState({ isConnected: true });
    controller.onTransportReady();
    await waitFor(() => expect(controller.getSnapshot().phase).toBe("inactive"));
    expect(fixtures.awaitResult).toHaveBeenLastCalledWith(expect.objectContaining({ type: "thread/realtime/stop", threadId: "A" }),
      "thread/realtime/stop", { silent: true });
  });

  it("reports real microphone refusal and does not start the host", async () => {
    fixtures.open.mockRejectedValueOnce(new DOMException("Microphone denied", "NotAllowedError"));
    const controller = new RealtimeController();
    await controller.start(capability);
    expect(fixtures.awaitResult).not.toHaveBeenCalled();
    expect(fixtures.toast).toHaveBeenCalledWith("NotAllowedError: Microphone denied", "error");
    expect(controller.getSnapshot().phase).toBe("inactive");
    expect(fixtures.close).toHaveBeenCalledOnce();
  });
});

describe("Source timeline to live and cold frontend projection", () => {
  it("stores A speech while B stays unchanged and projects the same completed item after cold hydration", () => {
    useAppStore.setState({ conversationId: "B", messages: [{ id: "B-message", role: "user", content: "B draft conversation", artifacts: [], timestamp: 1 }] });
    const route = (event: unknown) => {
      const parsed = normalizeInboundServerEvent(event);
      expect(parsed).not.toBeNull();
      expect(handleRealtimeEvent(parsed!)).toBe(true);
    };
    const base = { threadId: "A", conversation_id: "A" };
    route({ ...base, type: "thread/realtime/item/started", item: item("speech-1", "") });
    route({ ...base, type: "thread/realtime/item/transcript/delta", itemId: "speech-1", delta: "Actual spoken answer" });
    route({ ...base, type: "thread/realtime/item/completed", item: item("speech-1", "Actual spoken answer") });
    route({ ...base, type: "thread/realtime/item/transcript/delta", itemId: "speech-1", delta: " stale" });
    route({ ...base, type: "thread/realtime/item/started", item: item("speech-1", "") });
    const live = useAppStore.getState().conversationMessages.A;
    expect(live).toHaveLength(1);
    expect(useAppStore.getState().messages[0].id).toBe("B-message");
    expect(useAppStore.getState().isStreaming).toBe(false);
    const cold = hydrateMessages([{ id: "speech-1", role: "assistant", content: "Actual spoken answer",
      timestamp: live[0].timestamp, blocks: [{ type: "realtime", item: item("speech-1", "Actual spoken answer") }] }]);
    expect(projectMessagesToTurns(cold, false)).toEqual(projectMessagesToTurns(live, false));
    expect(projectMessagesToTurns(live, false)[0].finalAnswerCell?.markdownSource).toBe("Actual spoken answer");
  });

  it("does not turn session facts or promoted existing agent items into extra answer bubbles", () => {
    const facts: RealtimeItem[] = [{ id: "start", realtimeSessionId: "s", type: "realtimeSessionStarted" },
      { id: "promoted", realtimeSessionId: "s", type: "bemItemPromoted", turnId: "turn", itemId: "original", presentation: { type: "wholeItem" } },
      { id: "end", realtimeSessionId: "s", type: "realtimeSessionClosed", outcome: "ended" }];
    facts.forEach(value => handleRealtimeEvent({ type: "thread/realtime/item/completed", threadId: "A", conversation_id: "A", item: value }));
    expect(useAppStore.getState().messages).toHaveLength(3);
    expect(projectMessagesToTurns(useAppStore.getState().messages, false)).toHaveLength(0);
  });

  it("rejects mismatched thread identity and malformed Source payloads before projection", () => {
    expect(normalizeInboundServerEvent({ ...started, threadId: "B" })).toBeNull();
    expect(normalizeInboundServerEvent({ ...started, version: "auto" })).toBeNull();
    expect(normalizeInboundServerEvent({ type: "thread/realtime/outputAudio/delta", threadId: "A", conversation_id: "A",
      audio: { ...frame, sampleRate: 0 } })).toBeNull();
    expect(normalizeInboundServerEvent({ type: "thread/realtime/item/completed", threadId: "A", conversation_id: "A",
      item: { ...item("speech", "body"), role: "system" } })).toBeNull();
  });
});

describe("the proven composer entry point", () => {
  it("shares voice start with the tip, guards drafts and drops onboarding on thread switches", async () => {
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn() } });
    vi.stubGlobal("AudioContext", class {}); vi.stubGlobal("AudioWorkletNode", class {});
    localStorage.removeItem("minicode.realtime.onboardingCompleted");
    const action: { current: { start: () => void } | null } = { current: null };
    const view = render(<RealtimeComposerActions startActionRef={action} sendButton={null} />);
    expect(action.current).toBeTruthy();
    act(() => action.current?.start());
    expect(await screen.findByTestId("realtime-voice-onboarding-modal")).toBeTruthy();
    expect(action.current).toBeNull();
    act(() => useAppStore.setState({ conversationId: "B", draft: "unsent" }));
    expect(screen.queryByTestId("realtime-voice-onboarding-modal")).toBeNull();
    const toggle = () => fireEvent(window, new CustomEvent("composer:start-voice-mode"));
    toggle();
    expect(action.current).toBeNull();
    expect(screen.queryByTestId("realtime-voice-onboarding-modal")).toBeNull();
    act(() => useAppStore.setState({ draft: "" }));
    expect(action.current).toBeTruthy();
    expect(screen.queryByTestId("realtime-voice-onboarding-modal")).toBeNull();
    toggle();
    expect(await screen.findByTestId("realtime-voice-onboarding-modal")).toBeTruthy();
    act(() => useAppStore.setState({ isConnected: false }));
    expect(screen.queryByTestId("realtime-voice-onboarding-modal")).toBeNull();
    expect(action.current).toBeNull();
    act(() => useAppStore.setState({ isConnected: true, runtimeCapabilities: { realtime: { ...capability, configured: false } } }));
    expect(action.current).toBeNull();
    toggle();
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "voice" });
    act(() => useAppStore.setState({ settingsOpen: false, settingsTab: "general" }));
    view.unmount();
    toggle();
    expect(useAppStore.getState().settingsOpen).toBe(false);
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    expect(fixtures.awaitResult).not.toHaveBeenCalledWith(expect.objectContaining({ type: "thread/realtime/start" }), expect.anything());
  });

  it("toggles a configured realtime call with the app shortcut without starting dictation", async () => {
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn() } });
    vi.stubGlobal("AudioContext", class {}); vi.stubGlobal("AudioWorkletNode", class {});
    localStorage.setItem("minicode.realtime.onboardingCompleted", "true");
    const toggle = () => fireEvent(window, new CustomEvent("start-voice"));
    const view = render(<RealtimeComposerActions sendButton={null} registerShortcut={false} />);
    try {
      toggle();
      expect(realtimeController.getSnapshot().phase).toBe("inactive");
      view.rerender(<RealtimeComposerActions sendButton={null} />);
      toggle();
      await waitFor(() => expect(fixtures.awaitResult).toHaveBeenCalledWith(
        expect.objectContaining({ type: "thread/realtime/start" }), "thread/realtime/start"));
      act(() => realtimeController.handleEvent(started));
      await waitFor(() => expect(realtimeController.getSnapshot().phase).toBe("active"));
      toggle();
      await waitFor(() => expect(realtimeController.getSnapshot().phase).toBe("inactive"));
      expect(fixtures.awaitResult).toHaveBeenCalledWith(
        expect.objectContaining({ type: "thread/realtime/stop", threadId: "A" }), "thread/realtime/stop", { silent: true });
      expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    } finally {
      localStorage.removeItem("minicode.realtime.onboardingCompleted");
      await act(async () => { await realtimeController.stop(); });
    }
  });

  it("replaces the empty send action, restores it for text, and keeps the voice entry guiding to setup when unconfigured", () => {
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn() } });
    vi.stubGlobal("AudioContext", class {}); vi.stubGlobal("AudioWorkletNode", class {});
    const view = render(<RealtimeComposerActions sendButton={<button>Send existing message</button>} />);
    expect(screen.getByRole("button", { name: "开始语音聊天" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send existing message" })).toBeNull();
    act(() => useAppStore.setState({ draft: "existing text" }));
    expect(screen.getByRole("button", { name: "Send existing message" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "开始语音聊天" })).toBeNull();
    act(() => useAppStore.setState({ draft: "", settingsOpen: false, settingsTab: "general", runtimeCapabilities: { realtime: { ...capability, configured: false } } }));
    const setupButton = screen.getByRole("button", { name: "开始语音聊天" });
    expect(setupButton.getAttribute("data-setup-needed")).toBe("true");
    expect(screen.queryByRole("button", { name: "Send existing message" })).toBeNull();
    fireEvent.click(setupButton);
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "voice" });
    act(() => useAppStore.setState({ settingsOpen: false }));
    view.unmount();
    expect(realtimeController.getSnapshot().phase).toBe("inactive");
  });
});

it("encodes actual signed 16-bit little endian microphone samples", async () => {
  const { encodeRealtimePcm } = await vi.importActual<typeof import("./realtime-audio")>("./realtime-audio");
  const encoded = encodeRealtimePcm(new Float32Array([-1, 0, 1, .5, -2, 2]));
  const bytes = Uint8Array.from(atob(encoded), value => value.charCodeAt(0));
  const values = new DataView(bytes.buffer);
  expect(Array.from({ length: 6 }, (_, index) => values.getInt16(index * 2, true))).toEqual([-32768, 0, 32767, 16384, -32768, 32767]);
});

describe("W5FE1-01: realtime controller resilience and mute sync", () => {
  it("syncs startup mute states to RealtimeAudio right after open completes", async () => {
    let finishOpen!: () => void;
    fixtures.open.mockImplementationOnce(() => new Promise<void>(resolve => { finishOpen = resolve; }));
    const controller = new RealtimeController();
    const starting = controller.start(capability);
    await waitFor(() => expect(fixtures.open).toHaveBeenCalledOnce());
    // Toggle both mutes before audio.open resolves
    controller.toggleMicrophone();
    controller.toggleOutput();
    fixtures.microphone.mockClear();
    fixtures.output.mockClear();
    finishOpen();
    await starting;
    expect(fixtures.microphone).toHaveBeenCalledWith(true);
    expect(fixtures.output).toHaveBeenCalledWith(true);
    await controller.stop();
  });

  it("releases audio and transitions back to inactive even if connected thread/realtime/stop fails", async () => {
    const controller = new RealtimeController();
    await controller.start(capability);
    controller.handleEvent(started);
    fixtures.awaitResult.mockResolvedValueOnce({ type: "command.result", command: "thread/realtime/stop", level: "error", message: "session not found", data: {} });
    const stopped = await controller.stop();
    expect(stopped).toBe(false);
    expect(fixtures.close).toHaveBeenCalledOnce();
    expect(controller.getSnapshot().phase).toBe("inactive");
  });

  it("falls back to default microphone when exact deviceId throws OverconstrainedError", async () => {
    const { RealtimeAudio } = await vi.importActual<typeof import("./realtime-audio")>("./realtime-audio");
    const stopTrack = vi.fn();
    const fakeStream = { getTracks: () => [{ stop: stopTrack }], getAudioTracks: () => [{ enabled: true, stop: stopTrack }] } as unknown as MediaStream;
    const getUserMedia = vi.fn()
      .mockRejectedValueOnce(new DOMException("device missing", "OverconstrainedError"))
      .mockResolvedValueOnce(fakeStream);
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
    const audio = new RealtimeAudio();
    const origAC = globalThis.AudioContext;
    const origAWN = globalThis.AudioWorkletNode;
    vi.stubGlobal("AudioContext", class {
      sampleRate = 24000;
      state = "running";
      destination = {};
      audioWorklet = { addModule: vi.fn(async () => {}) };
      createGain() { return { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }; }
      createMediaStreamSource() { return { connect: vi.fn(), disconnect: vi.fn() }; }
      resume = vi.fn(async () => {});
      close = vi.fn(async () => { this.state = "closed"; });
    });
    vi.stubGlobal("AudioWorkletNode", class {
      port = { onmessage: null };
      connect = vi.fn();
      disconnect = vi.fn();
    });
    try {
      await audio.open(24000, "missing-mic-id", () => {});
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(getUserMedia.mock.calls[0][0].audio.deviceId).toEqual({ exact: "missing-mic-id" });
      expect(getUserMedia.mock.calls[1][0].audio.deviceId).toBeUndefined();
      await audio.close();
      expect(stopTrack).toHaveBeenCalled();
    } finally {
      vi.stubGlobal("AudioContext", origAC);
      vi.stubGlobal("AudioWorkletNode", origAWN);
    }
  });

  it("W7FE2-08: settles in-flight streaming realtime items when thread/realtime/closed arrives", async () => {
    const { handleRealtimeEvent } = await import("../chat/realtime-events");
    useAppStore.setState({
      conversationId: "rt-close-owner",
      messages: [],
      conversationMessages: { "rt-close-owner": [] },
    });
    handleRealtimeEvent({
      type: "thread/realtime/item/started",
      threadId: "rt-close-owner",
      conversation_id: "rt-close-owner",
      item: { id: "rt-item-1", type: "userTranscript", role: "user", text: "partial speech" },
    } as never);
    const before = useAppStore.getState().messages;
    expect(before[0]?.realtimeCompleted).toBe(false);
    expect(before[0]?.isStreaming).toBe(true);

    handleRealtimeEvent({
      type: "thread/realtime/closed",
      threadId: "rt-close-owner",
      conversation_id: "rt-close-owner",
      reason: "done",
    } as never);
    const after = useAppStore.getState().messages;
    expect(after[0]?.realtimeCompleted).toBe(true);
    expect(after[0]?.isStreaming).toBe(false);
  });

  it("W11UI-29: opens lazy onboarding modal, guards remote/cross-window calls, and shows light-reasoning + delegated-task banners", async () => {
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn() } });
    vi.stubGlobal("AudioContext", class {});
    vi.stubGlobal("AudioWorkletNode", class {});
    localStorage.removeItem("minicode.realtime.onboardingCompleted");
    localStorage.removeItem("minicode.realtime.voice");
    localStorage.removeItem("minicode.realtime.activeCallLock");

    const acceptIntro = vi.fn(async () => ({ available: true, platformSupported: true, introAccepted: true, captureState: "idle" as const, previewAvailable: false }));
    const prevRuntime = window.__MINICODE_RUNTIME__;
    window.__MINICODE_RUNTIME__ = { ...(prevRuntime ?? {}), desktop: { ...(prevRuntime?.desktop ?? {}), appshots: { acceptIntro } } as never };

    try {
      const setEffortLevel = vi.fn();
      useAppStore.setState({
        conversationId: "conv-rt-ui",
        draft: "",
        isConnected: true,
        isStreaming: false,
        effortLevel: "high",
        setEffortLevel,
        conversations: [{ id: "conv-rt-ui", title: "Local chat", updatedAt: new Date().toISOString(), environment: "local" }],
        runtimeCapabilities: { realtime: capability },
      });

      const { rerender } = render(<RealtimeComposerActions sendButton={<button>Send</button>} />);
      const startVoice = screen.getByRole("button", { name: "开始语音聊天" });
      expect(startVoice.querySelector('[data-source-icon="voice-regular-16"]')?.getAttribute("width")).toBe("16");
      fireEvent.click(startVoice);
      const dialog = await screen.findByTestId("realtime-voice-onboarding-modal");
      expect(dialog).toBeTruthy();
      fireEvent.click(screen.getByTestId("realtime-voice-option-coral"));
      fireEvent.click(screen.getByTestId("realtime-appshots-consent"));
      fireEvent.click(screen.getByTestId("realtime-onboarding-confirm"));
      await waitFor(() => expect(localStorage.getItem("minicode.realtime.onboardingCompleted")).toBe("true"));
      expect(localStorage.getItem("minicode.realtime.voice")).toBe("coral");
      expect(acceptIntro).toHaveBeenCalledOnce();
      await waitFor(() =>
        expect(fixtures.awaitResult).toHaveBeenCalledWith(
          expect.objectContaining({ type: "thread/realtime/start", voice: "coral" }),
          "thread/realtime/start",
        ),
      );

      // Wait for realtime call to become active and verify high-reasoning + delegated task cards
      await waitFor(() => expect(realtimeController.getSnapshot().phase).toBe("starting"));
      act(() => realtimeController.handleEvent({ ...started, threadId: "conv-rt-ui", conversation_id: "conv-rt-ui" }));
      await waitFor(() => expect(realtimeController.getSnapshot().phase).toBe("active"));
      act(() => useAppStore.setState({ isStreaming: true }));
      expect(await screen.findByTestId("realtime-reasoning-banner")).toBeTruthy();
      expect(screen.getByTestId("realtime-delegated-task-card")).toBeTruthy();
      fireEvent.click(screen.getByTestId("realtime-switch-light-reasoning"));
      expect(setEffortLevel).toHaveBeenCalledWith("low");

      // Switching to another thread renders return-to-active-call pill
      act(() => useAppStore.setState({ conversationId: "conv-other", isStreaming: false }));
      expect(await screen.findByTestId("realtime-return-to-call")).toBeTruthy();
      await act(async () => { await realtimeController.stop(); });

      // Remote workspace shows unsupported guard
      act(() => useAppStore.setState({
        conversationId: "conv-remote-guard",
        conversations: [{ id: "conv-remote-guard", title: "SSH chat", updatedAt: new Date().toISOString(), environment: "ssh-prod" }],
      }));
      rerender(<RealtimeComposerActions sendButton={<button>Send</button>} />);
      const remoteGuard = screen.getByTestId("realtime-guard-remote") as HTMLButtonElement;
      expect(remoteGuard.disabled).toBe(true);
    } finally {
      window.__MINICODE_RUNTIME__ = prevRuntime;
    }
  });
});

describe("realtime output speaker routing (Codex 26.1218 169865 / 420814 / 145476)", () => {
  function setupSilentAudioMocks(options: { supportsSetSinkId?: boolean; setSinkId?: ReturnType<typeof vi.fn> } = {}) {
    const stopTrack = vi.fn();
    const fakeStream = {
      getTracks: () => [{ stop: stopTrack }],
      getAudioTracks: () => [{ enabled: true, stop: stopTrack }],
    } as unknown as MediaStream;
    const getUserMedia = vi.fn().mockResolvedValue(fakeStream);
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });

    const setSinkId = options.setSinkId ?? vi.fn(async () => {});
    const resume = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const callOrder: string[] = [];
    const wrappedSetSinkId = vi.fn(async (id: string) => {
      callOrder.push(`setSinkId:${id}`);
      return setSinkId(id);
    });
    const wrappedResume = vi.fn(async () => {
      callOrder.push("resume");
      return resume();
    });
    const origAC = globalThis.AudioContext;
    const origAWN = globalThis.AudioWorkletNode;
    class SilentAudioContext {
      sampleRate = 24000;
      state = "running";
      currentTime = 0;
      destination = {};
      audioWorklet = { addModule: vi.fn(async () => {}) };
      createGain() { return { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }; }
      createMediaStreamSource() { return { connect: vi.fn(), disconnect: vi.fn() }; }
      createBuffer(channels: number, frames: number) {
        return {
          duration: frames / 24000,
          getChannelData: () => new Float32Array(frames),
          numberOfChannels: channels,
        };
      }
      createBufferSource() {
        return { buffer: null, onended: null, connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn() };
      }
      resume = wrappedResume;
      close = vi.fn(async () => { this.state = "closed"; await close(); });
      constructor() {
        if (options.supportsSetSinkId !== false) {
          (this as unknown as { setSinkId: typeof wrappedSetSinkId }).setSinkId = wrappedSetSinkId;
        }
      }
    }
    vi.stubGlobal("AudioContext", SilentAudioContext);
    vi.stubGlobal("AudioWorkletNode", class {
      port = { onmessage: null };
      connect = vi.fn();
      disconnect = vi.fn();
    });
    return {
      setSinkId: wrappedSetSinkId,
      resume: wrappedResume,
      close,
      stopTrack,
      callOrder,
      restore: () => {
        vi.stubGlobal("AudioContext", origAC);
        vi.stubGlobal("AudioWorkletNode", origAWN);
      },
    };
  }

  it("applies selected output device before resume, leaves default untouched, and handles unsupported AudioContext", async () => {
    const { RealtimeAudio } = await vi.importActual<typeof import("./realtime-audio")>("./realtime-audio");

    const selectedMock = setupSilentAudioMocks();
    try {
      const audio = new RealtimeAudio();
      await audio.open(24000, "", () => {}, "spk-usb");
      expect(selectedMock.setSinkId).toHaveBeenCalledWith("spk-usb");
      expect(selectedMock.callOrder).toEqual(["setSinkId:spk-usb", "resume"]);
      expect(audio.getOutputDeviceId()).toBe("spk-usb");
      audio.play(frame);
      await audio.close();
      expect(audio.getOutputDeviceId()).toBe("");
    } finally {
      selectedMock.restore();
    }

    const defaultMock = setupSilentAudioMocks();
    try {
      const audio = new RealtimeAudio();
      await audio.open(24000, "", () => {}, "default");
      expect(defaultMock.setSinkId).not.toHaveBeenCalled();
      expect(audio.getOutputDeviceId()).toBe("");
      await audio.close();
    } finally {
      defaultMock.restore();
    }

    const unsupportedMock = setupSilentAudioMocks({ supportsSetSinkId: false });
    try {
      const audio = new RealtimeAudio();
      await audio.open(24000, "", () => {}, "spk-usb");
      expect(audio.getOutputDeviceId()).toBe("");
      expect(await audio.setOutputDevice("spk-2")).toBe(false);
      await audio.close();
    } finally {
      unsupportedMock.restore();
    }
  });

  it("falls back to system default on unavailable speaker at open and during live switch, and guards post-close calls", async () => {
    const { RealtimeAudio } = await vi.importActual<typeof import("./realtime-audio")>("./realtime-audio");

    const openFail = vi.fn(async (id: string) => {
      if (id === "spk-missing") throw new DOMException("Speaker not found", "NotFoundError");
    });
    const openMock = setupSilentAudioMocks({ setSinkId: openFail });
    try {
      const audio = new RealtimeAudio();
      await audio.open(24000, "", () => {}, "spk-missing");
      expect(openMock.setSinkId).toHaveBeenCalledWith("spk-missing");
      expect(openMock.resume).toHaveBeenCalledOnce();
      expect(audio.getOutputDeviceId()).toBe("");

      // Switch to available speaker, then to unavailable speaker (falls back to ""), then switch back to default.
      expect(await audio.setOutputDevice("spk-usb")).toBe(true);
      expect(audio.getOutputDeviceId()).toBe("spk-usb");
      expect(await audio.setOutputDevice("spk-missing", { fallbackToDefaultOnError: true })).toBe(false);
      expect(openMock.setSinkId).toHaveBeenLastCalledWith("");
      expect(audio.getOutputDeviceId()).toBe("");

      // After close, setOutputDevice is a safe no-op.
      await audio.close();
      openMock.setSinkId.mockClear();
      expect(await audio.setOutputDevice("spk-usb")).toBe(false);
      expect(openMock.setSinkId).not.toHaveBeenCalled();
    } finally {
      openMock.restore();
    }

    // When both the new speaker and default fallback "" fail, do not falsely mark
    // the output as back on "" and allow a subsequent retry to "".
    let failDefaultOnce = true;
    const doubleFail = vi.fn(async (id: string) => {
      if (id === "spk-missing") throw new DOMException("Speaker not found", "NotFoundError");
      if (id === "" && failDefaultOnce) {
        failDefaultOnce = false;
        throw new DOMException("Audio device busy", "AbortError");
      }
    });
    const doubleFailMock = setupSilentAudioMocks({ setSinkId: doubleFail });
    try {
      const audio = new RealtimeAudio();
      await audio.open(24000, "", () => {}, "spk-usb");
      expect(audio.getOutputDeviceId()).toBe("spk-usb");

      expect(await audio.setOutputDevice("spk-missing", { fallbackToDefaultOnError: true })).toBe(false);
      expect(doubleFailMock.setSinkId).toHaveBeenLastCalledWith("");
      expect(audio.getOutputDeviceId()).toBe("spk-usb");

      // Retrying system default "" must still invoke setSinkId("") and update state on success.
      doubleFailMock.setSinkId.mockClear();
      expect(await audio.setOutputDevice("")).toBe(true);
      expect(doubleFailMock.setSinkId).toHaveBeenCalledWith("");
      expect(audio.getOutputDeviceId()).toBe("");
      await audio.close();
    } finally {
      doubleFailMock.restore();
    }
  });

  it("wires voiceOutputDeviceId from store on start, startup race, live switch, devicechange disconnect/reconnect, and teardown", async () => {
    let activeSink = "";
    fixtures.setOutputDevice.mockImplementation(async (deviceId: string) => {
      activeSink = !deviceId || deviceId === "default" ? "" : deviceId;
      return true;
    });
    fixtures.getOutputDeviceId.mockImplementation(() => activeSink);

    let deviceChangeHandler: (() => void) | null = null;
    const addEventListener = vi.fn((event: string, listener: () => void) => {
      if (event === "devicechange") deviceChangeHandler = listener;
    });
    const removeEventListener = vi.fn((event: string, listener: () => void) => {
      if (event === "devicechange" && deviceChangeHandler === listener) deviceChangeHandler = null;
    });
    let availableOutputs: Array<{ kind: string; deviceId: string; label: string }> = [
      { kind: "audiooutput", deviceId: "default", label: "Default" },
      { kind: "audiooutput", deviceId: "spk-usb", label: "USB DAC" },
    ];
    const enumerateDevices = vi.fn(async () => availableOutputs);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { addEventListener, removeEventListener, enumerateDevices },
    });

    // Startup race: initial preference is spk-init, changed to spk-usb while open() is still pending.
    let finishOpen!: () => void;
    fixtures.open.mockImplementationOnce(async (_rate: number, _mic: string, _onFrame: unknown, outputId?: string) => {
      activeSink = outputId ?? "";
      await new Promise<void>(resolve => { finishOpen = resolve; });
    });
    useAppStore.setState({
      workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, voiceOutputDeviceId: "spk-init" },
    });

    const controller = new RealtimeController();
    const starting = controller.start(capability);
    await waitFor(() => expect(fixtures.open).toHaveBeenCalledOnce());
    expect(fixtures.open.mock.calls[0][3]).toBe("spk-init");

    useAppStore.setState({
      workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, voiceOutputDeviceId: "spk-usb" },
    });
    finishOpen();
    await starting;
    controller.handleEvent(started);
    await waitFor(() => expect(fixtures.setOutputDevice).toHaveBeenCalledWith("spk-usb", { fallbackToDefaultOnError: true }));
    expect(activeSink).toBe("spk-usb");
    expect(addEventListener).toHaveBeenCalledWith("devicechange", expect.any(Function));

    // Unplug spk-usb -> devicechange falls back to system default "".
    fixtures.setOutputDevice.mockClear();
    availableOutputs = [{ kind: "audiooutput", deviceId: "default", label: "Default" }];
    deviceChangeHandler!();
    await waitFor(() => expect(fixtures.setOutputDevice).toHaveBeenCalledWith(""));
    expect(activeSink).toBe("");

    // Replug spk-usb -> devicechange restores preferred spk-usb.
    fixtures.setOutputDevice.mockClear();
    availableOutputs = [
      { kind: "audiooutput", deviceId: "default", label: "Default" },
      { kind: "audiooutput", deviceId: "spk-usb", label: "USB DAC" },
    ];
    deviceChangeHandler!();
    await waitFor(() => expect(fixtures.setOutputDevice).toHaveBeenCalledWith("spk-usb", { fallbackToDefaultOnError: true }));
    expect(activeSink).toBe("spk-usb");

    // Live switch to system default "" via store.
    fixtures.setOutputDevice.mockClear();
    useAppStore.setState({
      workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, voiceOutputDeviceId: "" },
    });
    await waitFor(() => expect(fixtures.setOutputDevice).toHaveBeenCalledWith(""));
    expect(activeSink).toBe("");

    // Stop unsubscribes devicechange and store listener.
    await controller.stop();
    expect(removeEventListener).toHaveBeenCalledWith("devicechange", expect.any(Function));
    expect(deviceChangeHandler).toBeNull();
    fixtures.setOutputDevice.mockClear();
    useAppStore.setState({
      workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, voiceOutputDeviceId: "spk-usb" },
    });
    await Promise.resolve();
    expect(fixtures.setOutputDevice).not.toHaveBeenCalled();
  });

  it("coalesces rapid live output switches and cancels in-flight devicechange sync on transport close", async () => {
    let activeSink = "";
    let releaseFirstSwitch!: () => void;
    let calls = 0;
    fixtures.setOutputDevice.mockImplementation(async (deviceId: string) => {
      calls++;
      if (calls === 1) {
        await new Promise<void>(resolve => { releaseFirstSwitch = resolve; });
      }
      activeSink = !deviceId || deviceId === "default" ? "" : deviceId;
      return true;
    });
    fixtures.getOutputDeviceId.mockImplementation(() => activeSink);

    let deviceChangeHandler: (() => void) | null = null;
    let resolveEnumerate!: (devices: Array<{ kind: string; deviceId: string; label: string }>) => void;
    const addEventListener = vi.fn((event: string, listener: () => void) => {
      if (event === "devicechange") deviceChangeHandler = listener;
    });
    const removeEventListener = vi.fn((event: string, listener: () => void) => {
      if (event === "devicechange" && deviceChangeHandler === listener) deviceChangeHandler = null;
    });
    const enumerateDevices = vi.fn(() => new Promise<Array<{ kind: string; deviceId: string; label: string }>>(resolve => {
      resolveEnumerate = resolve;
    }));
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { addEventListener, removeEventListener, enumerateDevices },
    });

    const controller = new RealtimeController();
    await controller.start(capability);
    controller.handleEvent(started);

    // Burst three output switches while the first is in flight: spk-2 is coalesced out, spk-3 wins cleanly.
    useAppStore.setState({
      workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, voiceOutputDeviceId: "spk-1" },
    });
    await waitFor(() => expect(fixtures.setOutputDevice).toHaveBeenCalledTimes(1));
    useAppStore.setState({
      workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, voiceOutputDeviceId: "spk-2" },
    });
    useAppStore.setState({
      workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, voiceOutputDeviceId: "spk-3" },
    });
    expect(fixtures.setOutputDevice).toHaveBeenCalledTimes(1);
    releaseFirstSwitch();
    await waitFor(() => expect(fixtures.setOutputDevice).toHaveBeenCalledTimes(2));
    expect(fixtures.setOutputDevice.mock.calls.map(call => call[0])).toEqual(["spk-1", "spk-3"]);
    expect(activeSink).toBe("spk-3");

    // In-flight devicechange enumeration must not touch setOutputDevice after transport closes.
    fixtures.setOutputDevice.mockClear();
    deviceChangeHandler!();
    await waitFor(() => expect(enumerateDevices).toHaveBeenCalledOnce());
    controller.onTransportClosed();
    expect(removeEventListener).toHaveBeenCalledWith("devicechange", expect.any(Function));
    expect(deviceChangeHandler).toBeNull();
    resolveEnumerate([{ kind: "audiooutput", deviceId: "default", label: "Default" }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(fixtures.setOutputDevice).not.toHaveBeenCalled();
  });

  it("isolates outputSync per call instance so a hung call A neither swallows call B nor clears call B on late settlement", async () => {
    let activeSink = "";
    let releaseCallASwitch!: () => void;
    let releaseCallBFirst!: () => void;
    let callBInvocation = 0;
    let phaseLabel: "A" | "B" = "A";

    fixtures.setOutputDevice.mockImplementation(async (deviceId: string) => {
      if (phaseLabel === "A") {
        await new Promise<void>(resolve => { releaseCallASwitch = resolve; });
        return false;
      }
      callBInvocation++;
      if (callBInvocation === 1) {
        await new Promise<void>(resolve => { releaseCallBFirst = resolve; });
      }
      activeSink = !deviceId || deviceId === "default" ? "" : deviceId;
      return true;
    });
    fixtures.getOutputDeviceId.mockImplementation(() => activeSink);

    let deviceChangeHandler: (() => void) | null = null;
    const addEventListener = vi.fn((event: string, listener: () => void) => {
      if (event === "devicechange") deviceChangeHandler = listener;
    });
    const removeEventListener = vi.fn((event: string, listener: () => void) => {
      if (event === "devicechange" && deviceChangeHandler === listener) deviceChangeHandler = null;
    });
    const enumerateDevices = vi.fn(async () => [
      { kind: "audiooutput", deviceId: "default", label: "Default" },
      { kind: "audiooutput", deviceId: "spk-b1", label: "Speaker B1" },
      { kind: "audiooutput", deviceId: "spk-b3", label: "Speaker B3" },
    ]);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { addEventListener, removeEventListener, enumerateDevices },
    });

    const controller = new RealtimeController();

    // Call A starts and hangs inside setOutputDevice.
    await controller.start(capability);
    controller.handleEvent(started);
    useAppStore.setState({
      workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, voiceOutputDeviceId: "spk-a-hung" },
    });
    await waitFor(() => expect(fixtures.setOutputDevice).toHaveBeenCalledTimes(1));

    // Stop call A while its setOutputDevice promise is still hung.
    await controller.stop();
    expect(controller.getSnapshot().phase).toBe("inactive");
    expect(deviceChangeHandler).toBeNull();

    // Start call B while call A's promise is STILL pending.
    phaseLabel = "B";
    fixtures.setOutputDevice.mockClear();
    useAppStore.setState({
      workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, voiceOutputDeviceId: "" },
    });
    await controller.start(capability);
    controller.handleEvent(started);

    // Call B switches to spk-b1 (must NOT be swallowed by call A's hung sync).
    useAppStore.setState({
      workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, voiceOutputDeviceId: "spk-b1" },
    });
    await waitFor(() => expect(fixtures.setOutputDevice).toHaveBeenCalledTimes(1));
    expect(fixtures.setOutputDevice).toHaveBeenLastCalledWith("spk-b1", { fallbackToDefaultOnError: true });

    // Call A's hung promise settles late while Call B's first switch is in flight:
    // Call A's finally MUST NOT clear Call B's running flag or allow overlapping switches in Call B.
    releaseCallASwitch();
    await Promise.resolve();
    await Promise.resolve();

    // Rapid burst in Call B while spk-b1 is still in flight must STILL coalesce (spk-b2 skipped, spk-b3 queued).
    useAppStore.setState({
      workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, voiceOutputDeviceId: "spk-b2" },
    });
    useAppStore.setState({
      workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, voiceOutputDeviceId: "spk-b3" },
    });
    expect(fixtures.setOutputDevice).toHaveBeenCalledTimes(1);

    releaseCallBFirst();
    await waitFor(() => expect(fixtures.setOutputDevice).toHaveBeenCalledTimes(2));
    expect(fixtures.setOutputDevice.mock.calls.map(call => call[0])).toEqual(["spk-b1", "spk-b3"]);
    expect(activeSink).toBe("spk-b3");

    // Also verify a hung enumerateDevices() on call B does not block or clear call C.
    let resolveHungEnumerate!: (devices: Array<{ kind: string; deviceId: string; label: string }>) => void;
    enumerateDevices.mockImplementationOnce(() => new Promise(resolve => { resolveHungEnumerate = resolve; }));
    deviceChangeHandler!();
    await waitFor(() => expect(enumerateDevices).toHaveBeenCalledTimes(1));
    await controller.stop();

    fixtures.setOutputDevice.mockClear();
    useAppStore.setState({
      workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, voiceOutputDeviceId: "spk-b1" },
    });
    await controller.start(capability);
    controller.handleEvent(started);
    useAppStore.setState({
      workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, voiceOutputDeviceId: "spk-b3" },
    });
    await waitFor(() => expect(fixtures.setOutputDevice).toHaveBeenCalledWith("spk-b3", { fallbackToDefaultOnError: true }));
    resolveHungEnumerate([{ kind: "audiooutput", deviceId: "default", label: "Default" }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(activeSink).toBe("spk-b3");

    await controller.stop();
  });
});
