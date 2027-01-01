import { useAppStore } from "../stores";
import { sendClientCommand, sendClientCommandAwaitResult, commandResultSucceeded } from "../protocol/ws-outbox";
import type { RealtimeCapability, RealtimeEvent, RealtimePhase } from "../protocol/realtime-types";
import { pushToast } from "../overlays/ToastContainer";
import type { RealtimeAudio } from "./realtime-audio";
import { desktop, type DesktopVoiceClaim } from "../desktop/runtime";
import { dictationController } from "./dictation-controller";

const REALTIME_LOCK_KEY = "minicode.realtime.activeCallLock";
const REALTIME_LOCK_CHANNEL = "minicode.realtime.voice.lock";
const REALTIME_LOCK_TTL_MS = 15_000;
const REALTIME_WINDOW_OWNER = `rt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const normalizeOutputDeviceId = (deviceId?: string | null): string => {
  const trimmed = typeof deviceId === "string" ? deviceId.trim() : "";
  return !trimmed || trimmed === "default" ? "" : trimmed;
};

type RealtimeWindowLock = { ownerId: string; conversationId: string | null; updatedAt: number };

type StartOptions = { transferId?: string; context?: string; signal?: AbortSignal; voice?: string };

type RealtimeState = {
  phase: RealtimePhase;
  conversationId: string | null;
  microphoneMuted: boolean;
  outputMuted: boolean;
  level: number;
  otherWindowCallActive: boolean;
};

type OutputSyncSession = {
  generation: number;
  audio: RealtimeAudio;
  running: boolean;
  dirty: boolean;
  needsEnumerate: boolean;
  disposed: boolean;
};

export class RealtimeController {
  private state: RealtimeState = { phase: "inactive", conversationId: null, microphoneMuted: false, outputMuted: false, level: 0, otherWindowCallActive: false };
  private listeners = new Set<() => void>();
  private generation = 0;
  private audio: RealtimeAudio | null = null;
  private outputSync: OutputSyncSession | null = null;
  private releasingAudio: Promise<void> | null = null;
  private requested = false;
  private accepted = false;
  private started = false;
  private stopping: Promise<boolean> | null = null;
  private retiring: Promise<void> | null = null;
  private nativeClaim: DesktopVoiceClaim | null = null;
  private activating: Promise<void> | null = null;
  private transferId: string | undefined;
  private unwatch: (() => void) | null = null;
  private unwatchDeviceChange: (() => void) | null = null;
  private lockChannel: BroadcastChannel | null = null;
  private lockHeartbeat: ReturnType<typeof setInterval> | null = null;
  private lockWatching = false;

  private readExternalLock(): RealtimeWindowLock | null {
    try {
      const raw = localStorage.getItem(REALTIME_LOCK_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<RealtimeWindowLock>;
      if (!parsed || typeof parsed.ownerId !== "string" || typeof parsed.updatedAt !== "number") return null;
      if (Date.now() - parsed.updatedAt > REALTIME_LOCK_TTL_MS) return null;
      return {
        ownerId: parsed.ownerId,
        conversationId: typeof parsed.conversationId === "string" ? parsed.conversationId : null,
        updatedAt: parsed.updatedAt,
      };
    } catch {
      return null;
    }
  }

  private syncOtherWindowLock = () => {
    const lock = this.readExternalLock();
    const activeElsewhere = Boolean(lock && lock.ownerId !== REALTIME_WINDOW_OWNER);
    if (this.state.otherWindowCallActive !== activeElsewhere) {
      this.publish({ otherWindowCallActive: activeElsewhere });
    }
  };

  private ensureLockWatcher() {
    if (this.lockWatching || typeof window === "undefined") return;
    this.lockWatching = true;
    this.syncOtherWindowLock();
    window.addEventListener("storage", (event) => {
      if (event.key === REALTIME_LOCK_KEY) this.syncOtherWindowLock();
    });
    try {
      if (typeof BroadcastChannel !== "undefined") {
        const channel = new BroadcastChannel(REALTIME_LOCK_CHANNEL);
        channel.onmessage = () => this.syncOtherWindowLock();
        this.lockChannel = channel;
      }
    } catch {
      // BroadcastChannel unavailable in some environments.
    }
  }

  private writeWindowLock(conversationId: string | null) {
    try {
      const payload: RealtimeWindowLock = { ownerId: REALTIME_WINDOW_OWNER, conversationId, updatedAt: Date.now() };
      localStorage.setItem(REALTIME_LOCK_KEY, JSON.stringify(payload));
      this.lockChannel?.postMessage({ type: "lock", payload });
    } catch {
      // Ignore storage errors.
    }
  }

  private startLockHeartbeat(conversationId: string | null) {
    this.stopLockHeartbeat(false);
    this.writeWindowLock(conversationId);
    this.lockHeartbeat = setInterval(() => this.writeWindowLock(this.state.conversationId), 5_000);
  }

  private stopLockHeartbeat(releaseStorage = true) {
    if (this.lockHeartbeat) {
      clearInterval(this.lockHeartbeat);
      this.lockHeartbeat = null;
    }
    if (releaseStorage) {
      try {
        const current = this.readExternalLock();
        if (current?.ownerId === REALTIME_WINDOW_OWNER) {
          localStorage.removeItem(REALTIME_LOCK_KEY);
          this.lockChannel?.postMessage({ type: "unlock" });
        }
      } catch {
        // Ignore storage errors.
      }
    }
  }

  subscribe = (listener: () => void) => {
    this.ensureLockWatcher();
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  getSnapshot = () => this.state;
  getDesktopClaim = () => this.nativeClaim;
  getStartTransferId = () => this.transferId;
  private publish(patch: Partial<RealtimeState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach(listener => listener());
  }
  private activate() {
    if (this.state.phase !== "starting" || !this.started || !this.accepted) return;
    if (!this.nativeClaim) { this.publish({ phase: "active" }); return; }
    if (this.activating) return this.activating;
    const generation = this.generation;
    const claim = this.nativeClaim;
    const work = desktop()!.realtimeVoice!.update({ claimId: claim.claimId, phase: "active" }).then(() => {
      if (this.generation === generation && this.nativeClaim === claim && this.state.phase === "starting") this.publish({ phase: "active" });
    }, async error => {
      if (generation !== this.generation) return;
      pushToast(error instanceof Error ? error.message : String(error), "error");
      await this.stop();
    });
    this.activating = work;
    void work.finally(() => { if (this.activating === work) this.activating = null; });
    return work;
  }
  private clearWatchers() {
    if (this.outputSync) {
      this.outputSync.disposed = true;
      this.outputSync.dirty = false;
      this.outputSync.needsEnumerate = false;
      this.outputSync = null;
    }
    this.unwatch?.();
    this.unwatch = null;
    this.unwatchDeviceChange?.();
    this.unwatchDeviceChange = null;
  }

  // Coalesced output-speaker synchronization isolated per connection instance,
  // matching Codex 26.1218.51550 420814.4a566ba72b.js VoiceRoom.
  private scheduleOutputDeviceSync(session: OutputSyncSession | null, { enumerate }: { enumerate: boolean }) {
    const isSessionActive = (current: OutputSyncSession) => (
      !current.disposed
      && current === this.outputSync
      && current.generation === this.generation
      && this.audio === current.audio
      && (this.state.phase === "starting" || this.state.phase === "active")
    );
    if (!session || !isSessionActive(session)) return;
    session.dirty = true;
    if (enumerate) session.needsEnumerate = true;
    if (session.running) return;
    session.running = true;
    void (async () => {
      try {
        while (session.dirty && isSessionActive(session)) {
          const checkDevices = session.needsEnumerate;
          session.dirty = false;
          session.needsEnumerate = false;
          const audio = session.audio;
          const preferred = normalizeOutputDeviceId(useAppStore.getState().workbenchPreferences?.voiceOutputDeviceId);
          if (!preferred) {
            await audio.setOutputDevice?.("");
            continue;
          }
          if (checkDevices && typeof navigator !== "undefined" && typeof navigator.mediaDevices?.enumerateDevices === "function") {
            let devices: MediaDeviceInfo[];
            try {
              devices = await navigator.mediaDevices.enumerateDevices();
            } catch {
              continue;
            }
            if (!isSessionActive(session)) return;
            if (session.dirty) continue;
            const available = devices.some(device => device.kind === "audiooutput" && device.deviceId === preferred);
            const active = normalizeOutputDeviceId(audio.getOutputDeviceId?.());
            if (available) {
              if (active !== preferred) {
                await audio.setOutputDevice?.(preferred, { fallbackToDefaultOnError: true });
              }
            } else if (active !== "") {
              await audio.setOutputDevice?.("");
            }
            continue;
          }
          await audio.setOutputDevice?.(preferred, { fallbackToDefaultOnError: true });
        }
      } finally {
        session.running = false;
      }
    })();
  }

  private async releaseAudio() {
    if (this.outputSync) {
      this.outputSync.disposed = true;
      this.outputSync.dirty = false;
      this.outputSync.needsEnumerate = false;
      this.outputSync = null;
    }
    if (this.releasingAudio) return this.releasingAudio;
    const audio = this.audio;
    if (!audio) return;
    const work = audio.close();
    this.releasingAudio = work;
    try { await work; if (this.audio === audio) this.audio = null; }
    finally { if (this.releasingAudio === work) this.releasingAudio = null; }
  }
  private retire() {
    if (this.retiring) return this.retiring;
    this.generation++;
    this.clearWatchers();
    this.requested = this.accepted = this.started = false;
    this.publish({ phase: "stopping", level: 0 });
    const claim = this.nativeClaim;
    const work = (async () => {
      let releaseError: unknown = null;
      try {
        try {
          await this.releaseAudio();
        } catch (error) {
          releaseError = error;
        }
        if (claim) {
          try {
            await desktop()?.realtimeVoice?.release?.({ claimId: claim.claimId });
          } catch (error) {
            releaseError ??= error;
          }
        }
        if (releaseError) throw releaseError;
      } finally {
        this.nativeClaim = null;
        this.transferId = undefined;
        this.stopLockHeartbeat(true);
        this.publish({ phase: "inactive", conversationId: null, level: 0, microphoneMuted: false, outputMuted: false });
        this.syncOtherWindowLock();
      }
    })();
    this.retiring = work;
    const clearRetiring = () => { if (this.retiring === work) this.retiring = null; };
    void work.then(clearRetiring, clearRetiring);
    return work;
  }

  async start(capability: RealtimeCapability, options: StartOptions = {}) {
    this.ensureLockWatcher();
    this.syncOtherWindowLock();
    if (this.state.phase !== "inactive") return;
    if (this.state.otherWindowCallActive) {
      pushToast("另一个窗口正在进行实时语音通话，请先结束该通话后再试。", "warning");
      return;
    }
    if (dictationController.isActive()) {
      dictationController.cancelActive();
    }
    options.signal?.throwIfAborted();
    const generation = ++this.generation;
    this.transferId = options.transferId;
    this.startLockHeartbeat(null);
    this.publish({ phase: "starting" });
    const cancel = () => { if (generation === this.generation) void this.stop(); };
    options.signal?.addEventListener("abort", cancel, { once: true });
    try {
      const conversationId = await useAppStore.getState().ensureComposerConversation();
      if (generation !== this.generation) return;
      if (!conversationId) { await this.retire(); return; }
      this.startLockHeartbeat(conversationId);
      this.publish({ conversationId });
      this.unwatch = useAppStore.subscribe((state, previous) => {
        if (this.state.phase === "starting" && (state.conversationId !== previous.conversationId
          || state.pendingConversationSwitchId !== previous.pendingConversationSwitchId)) {
          void this.stop();
          return;
        }
        if ((this.state.phase === "starting" || this.state.phase === "active")
          && state.workbenchPreferences?.voiceOutputDeviceId !== previous.workbenchPreferences?.voiceOutputDeviceId) {
          const session = this.outputSync;
          if (session && session.generation === generation) {
            this.scheduleOutputDeviceSync(session, { enumerate: false });
          }
        }
      });
      const voice = desktop()?.realtimeVoice;
      if (voice) {
        const claim = await voice.claim({ threadId: conversationId, transferId: options.transferId });
        if (generation !== this.generation) { await voice.release({ claimId: claim.claimId }); return; }
        this.nativeClaim = claim;
      }
      const { RealtimeAudio } = await import("./realtime-audio");
      if (generation !== this.generation) return;
      const audio = new RealtimeAudio();
      this.audio = audio;
      const initialPrefs = useAppStore.getState().workbenchPreferences;
      const initialOutputDeviceId = normalizeOutputDeviceId(initialPrefs?.voiceOutputDeviceId);
      await audio.open(capability.inputSampleRate, initialPrefs?.microphoneId ?? "", (frame, level) => {
        if (generation !== this.generation || this.state.phase !== "active" || this.state.microphoneMuted) return;
        if (!sendClientCommand({ type: "thread/realtime/appendAudio", threadId: conversationId, conversation_id: conversationId, audio: frame }, { silent: true })) {
          this.onTransportClosed();
          return;
        }
        this.publish({ level });
      }, initialOutputDeviceId);
      if (generation !== this.generation) {
        if (this.audio === audio) await this.releaseAudio().catch(() => {});
        return;
      }
      const syncSession: OutputSyncSession = {
        generation,
        audio,
        running: false,
        dirty: false,
        needsEnumerate: false,
        disposed: false,
      };
      this.outputSync = syncSession;
      audio.setMicrophoneMuted(this.state.microphoneMuted);
      audio.setOutputMuted(this.state.outputMuted);
      if (typeof navigator !== "undefined" && typeof navigator.mediaDevices?.addEventListener === "function") {
        const onDeviceChange = () => this.scheduleOutputDeviceSync(syncSession, { enumerate: true });
        navigator.mediaDevices.addEventListener("devicechange", onDeviceChange);
        this.unwatchDeviceChange = () => navigator.mediaDevices.removeEventListener("devicechange", onDeviceChange);
      }
      const latestOutputDeviceId = normalizeOutputDeviceId(useAppStore.getState().workbenchPreferences?.voiceOutputDeviceId);
      if (latestOutputDeviceId !== initialOutputDeviceId) {
        this.scheduleOutputDeviceSync(syncSession, { enumerate: false });
      }
      this.requested = true;
      let resolvedVoice = typeof options.voice === "string" && options.voice.trim() ? options.voice.trim() : "";
      if (!resolvedVoice) {
        try {
          const storedVoice = localStorage.getItem("minicode.realtime.voice");
          if (storedVoice && storedVoice.trim()) resolvedVoice = storedVoice.trim();
        } catch {
          // Ignore storage restrictions.
        }
      }
      const result = await sendClientCommandAwaitResult({ type: "thread/realtime/start", threadId: conversationId,
        conversation_id: conversationId, outputModality: "audio", version: capability.version,
        transport: { type: "websocket" }, flushTranscriptTailOnSessionEnd: true,
        // A previous workspace can have a different realtime version. Keep
        // the preference intact but never send an incompatible override.
        ...(resolvedVoice && (!capability.voices || capability.voices.includes(resolvedVoice)) ? { voice: resolvedVoice } : {}),
        ...(this.nativeClaim ? { desktopVoice: this.nativeClaim } : {}),
        ...(options.context ? { initialItems: [{ role: "developer" as const,
          text: `The user transferred this voice conversation from another MiniCode task. Continue naturally using this handoff context: ${options.context}` }] } : {}) }, "thread/realtime/start");
      if (generation !== this.generation) return;
      if (!commandResultSucceeded(result)) throw new Error(result.message);
      this.accepted = true;
      await this.activate();
    } catch (error) {
      if (generation !== this.generation) return;
      pushToast(error instanceof Error ? error.message : String(error), "error");
      await this.stop();
    } finally { options.signal?.removeEventListener("abort", cancel); }
  }

  waitUntilActive(conversationId: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const finish = (error?: unknown) => { unsubscribe(); signal.removeEventListener("abort", aborted); if (error) reject(error); else resolve(); };
      const inspect = () => {
        if (this.state.conversationId !== conversationId || !["starting", "active"].includes(this.state.phase)) finish(new Error("The destination voice chat did not start."));
        else if (this.state.phase === "active") finish();
      };
      const aborted = () => finish(signal.reason);
      const unsubscribe = this.subscribe(inspect);
      signal.addEventListener("abort", aborted, { once: true });
      inspect();
    });
  }

  private async markStopping() {
    if (this.nativeClaim) await desktop()?.realtimeVoice?.update?.({ claimId: this.nativeClaim.claimId, phase: "stopping" });
  }

  stop = (): Promise<boolean> => {
    if (this.stopping) return this.stopping;
    if (this.state.phase === "inactive") return Promise.resolve(true);
    this.generation++;
    this.clearWatchers();
    this.publish({ phase: "stopping", level: 0 });
    const conversationId = this.state.conversationId;
    const requested = this.requested;
    const work = (async () => {
      let localCleanupError: unknown = null;
      try {
        await this.releaseAudio();
      } catch (error) {
        localCleanupError = error;
      }
      try {
        await this.markStopping();
      } catch (error) {
        localCleanupError ??= error;
      }
      if (!requested || !conversationId) {
        try {
          await this.retire();
        } catch (error) {
          localCleanupError ??= error;
        }
        if (localCleanupError) {
          if (useAppStore.getState().isConnected) pushToast(localCleanupError instanceof Error ? localCleanupError.message : String(localCleanupError), "error");
          return false;
        }
        return true;
      }
      try {
        const result = await sendClientCommandAwaitResult({ type: "thread/realtime/stop", threadId: conversationId,
          conversation_id: conversationId }, "thread/realtime/stop", { silent: true });
        if (!commandResultSucceeded(result)) throw new Error(result.message);
        if (this.state.conversationId === conversationId) await this.retire();
        if (this.retiring) await this.retiring;
        if (localCleanupError) {
          if (useAppStore.getState().isConnected) pushToast(localCleanupError instanceof Error ? localCleanupError.message : String(localCleanupError), "error");
          return false;
        }
        return true;
      } catch (error) {
        // When the transport is disconnected, retain the stopping state so
        // onTransportReady can finish sending thread/realtime/stop on reconnect.
        // Once connected, a failed stop receipt must still retire local state
        // and native voice claims instead of deadlocking permanently in stopping.
        if (useAppStore.getState().isConnected) {
          pushToast(error instanceof Error ? error.message : String(error), "error");
          await this.retire().catch(() => {});
        }
        return false;
      }
    })();
    this.stopping = work;
    void work.finally(() => { if (this.stopping === work) this.stopping = null; });
    return work;
  };

  toggleMicrophone = () => {
    const muted = !this.state.microphoneMuted;
    this.audio?.setMicrophoneMuted(muted);
    this.publish({ microphoneMuted: muted, ...(muted ? { level: 0 } : {}) });
  };
  toggleOutput = () => {
    const muted = !this.state.outputMuted;
    this.audio?.setOutputMuted(muted);
    this.publish({ outputMuted: muted });
  };
  onTransportClosed = () => {
    if (this.state.phase === "inactive") return;
    this.generation++;
    this.clearWatchers();
    this.publish({ phase: "stopping", level: 0 });
    void this.releaseAudio().catch(() => {});
    void this.markStopping().catch(() => {});
  };
  onTransportReady = () => { if (this.state.phase === "stopping") void this.stop(); };
  handleEvent(event: RealtimeEvent) {
    if (event.conversation_id !== this.state.conversationId) return;
    switch (event.type) {
      case "thread/realtime/started": this.started = true; this.activate(); break;
      case "thread/realtime/outputAudio/delta": if (this.state.phase === "active") this.audio?.play(event.audio); break;
      case "thread/realtime/itemAdded":
        if (event.item.type === "input_audio_buffer.speech_started") this.audio?.interruptOutput();
        break;
      case "thread/realtime/error":
        pushToast(event.message, "error");
        void this.stop();
        break;
      case "thread/realtime/closed":
        void this.retire().catch(error => pushToast(error instanceof Error ? error.message : String(error), "error"));
        break;
    }
  }
}

export const realtimeController = new RealtimeController();
