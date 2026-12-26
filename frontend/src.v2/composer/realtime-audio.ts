import type { RealtimeAudioChunk } from "../protocol/realtime-types";
import captureWorkletUrl from "./realtime-capture.worklet.js?url&no-inline";

type SinkAwareAudioContext = AudioContext & {
  sinkId?: string | { type: "none" };
  setSinkId?: (sinkId: string) => Promise<void>;
};

export type SetOutputDeviceOptions = {
  fallbackToDefaultOnError?: boolean;
};

export const normalizeRealtimeOutputDeviceId = (deviceId?: string | null): string => {
  const trimmed = typeof deviceId === "string" ? deviceId.trim() : "";
  return !trimmed || trimmed === "default" ? "" : trimmed;
};

export const encodeRealtimePcm = (samples: Float32Array): string => {
  const bytes = new Uint8Array(samples.length * 2);
  const data = new DataView(bytes.buffer);
  for (let index = 0; index < samples.length; index++) {
    const sample = Math.max(-1, Math.min(1, samples[index]));
    data.setInt16(index * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
  }
  return btoa(String.fromCharCode(...bytes));
};

/** One user-started call owns these tracks, worklet and scheduled output. */
export class RealtimeAudio {
  private stream: MediaStream | null = null;
  private context: AudioContext | null = null;
  private capture: AudioWorkletNode | null = null;
  private input: MediaStreamAudioSourceNode | null = null;
  private output: GainNode | null = null;
  private sources = new Set<AudioBufferSourceNode>();
  private nextOutputAt = 0;
  private activeOutputDeviceId = "";
  private outputSwitchAttempted = false;
  private outputDeviceSeq = 0;
  private closed = false;

  private async openMicrophoneStream(microphoneId: string): Promise<MediaStream> {
    const baseConstraints: MediaTrackConstraints = {
      channelCount: 1, echoCancellation: true, noiseSuppression: true,
    };
    if (!microphoneId) {
      return navigator.mediaDevices.getUserMedia({ audio: baseConstraints });
    }
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: { ...baseConstraints, deviceId: { exact: microphoneId } },
      });
    } catch (error) {
      const name = (error && typeof error === "object" && "name" in error && typeof (error as { name?: unknown }).name === "string")
        ? (error as { name: string }).name
        : "";
      if (name !== "OverconstrainedError" && name !== "NotFoundError") throw error;
      return navigator.mediaDevices.getUserMedia({ audio: baseConstraints });
    }
  }

  // Apply selected audiooutput via Web Audio AudioContext.setSinkId, matching
  // Codex 26.1218.51550 (169865.c68bad071c.js, 420814.4a566ba72b.js, 145476.3622b43839.js).
  getOutputDeviceId(): string {
    return this.activeOutputDeviceId;
  }

  async setOutputDevice(deviceId?: string | null, options?: SetOutputDeviceOptions): Promise<boolean> {
    const seq = ++this.outputDeviceSeq;
    const context = this.context as SinkAwareAudioContext | null;
    if (this.closed || !context || typeof context.setSinkId !== "function") return false;
    const target = normalizeRealtimeOutputDeviceId(deviceId);
    const hadNonDefaultSink = this.activeOutputDeviceId !== "" || this.outputSwitchAttempted;
    if (target === this.activeOutputDeviceId && (target !== "" || !this.outputSwitchAttempted)) {
      return true;
    }
    if (target !== "") this.outputSwitchAttempted = true;
    try {
      await context.setSinkId(target);
      if (this.closed || seq !== this.outputDeviceSeq) return false;
      this.activeOutputDeviceId = target;
      if (target === "") this.outputSwitchAttempted = false;
      return true;
    } catch {
      if (this.closed || seq !== this.outputDeviceSeq) return false;
      if (target !== "" && options?.fallbackToDefaultOnError && hadNonDefaultSink) {
        try {
          await context.setSinkId("");
          if (!this.closed && seq === this.outputDeviceSeq) {
            this.activeOutputDeviceId = "";
            this.outputSwitchAttempted = false;
          }
        } catch {
          // Both the requested speaker and default fallback failed; retain the
          // last confirmed sink state and outputSwitchAttempted so a later ""
          // retry still runs setSinkId("").
        }
      } else if (!hadNonDefaultSink && this.activeOutputDeviceId === "") {
        this.outputSwitchAttempted = false;
      }
      return false;
    }
  }

  async open(
    sampleRate: number,
    microphoneId: string,
    onFrame: (audio: RealtimeAudioChunk, level: number) => void,
    outputDeviceId = "",
  ) {
    const stream = await this.openMicrophoneStream(microphoneId);
    if (this.closed) { stream.getTracks().forEach(track => track.stop()); return; }
    this.stream = stream;
    try {
      const context = new AudioContext({ sampleRate, latencyHint: "interactive" });
      this.context = context;
      const requestedOutput = normalizeRealtimeOutputDeviceId(outputDeviceId);
      if (requestedOutput) {
        await this.setOutputDevice(requestedOutput, { fallbackToDefaultOnError: false });
        if (this.closed) return;
      }
      await context.audioWorklet.addModule(captureWorkletUrl);
      if (this.closed) return;
      this.output = context.createGain();
      this.output.connect(context.destination);
      this.input = context.createMediaStreamSource(stream);
      this.capture = new AudioWorkletNode(context, "minicode-realtime-capture");
      this.capture.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
        if (this.closed) return;
        let sum = 0;
        for (const sample of data) sum += sample * sample;
        onFrame({ data: encodeRealtimePcm(data), sampleRate: context.sampleRate, numChannels: 1,
          samplesPerChannel: data.length }, Math.sqrt(sum / data.length));
      };
      this.input.connect(this.capture);
      // The worklet emits silence; connecting it keeps capture processing live
      // without playing the microphone back through the speakers.
      this.capture.connect(context.destination);
      await context.resume();
    } catch (error) {
      await this.close().catch(() => {});
      throw error;
    }
  }

  play(audio: RealtimeAudioChunk) {
    const context = this.context;
    if (!context || this.closed) return;
    const binary = atob(audio.data);
    const bytes = Uint8Array.from(binary, value => value.charCodeAt(0));
    const data = new DataView(bytes.buffer);
    const frames = bytes.length / (2 * audio.numChannels);
    const buffer = context.createBuffer(audio.numChannels, frames, audio.sampleRate);
    for (let channel = 0; channel < audio.numChannels; channel++) {
      const samples = buffer.getChannelData(channel);
      for (let index = 0; index < frames; index++) samples[index] = data.getInt16((index * audio.numChannels + channel) * 2, true) / 32768;
    }
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.output!);
    source.onended = () => { this.sources.delete(source); source.disconnect(); };
    this.sources.add(source);
    const startsAt = Math.max(context.currentTime, this.nextOutputAt);
    source.start(startsAt);
    this.nextOutputAt = startsAt + buffer.duration;
  }

  interruptOutput() {
    for (const source of this.sources) { source.onended = null; source.stop(); source.disconnect(); }
    this.sources.clear();
    this.nextOutputAt = 0;
  }
  setMicrophoneMuted(muted: boolean) { this.stream?.getAudioTracks().forEach(track => { track.enabled = !muted; }); }
  setOutputMuted(muted: boolean) { if (this.output) this.output.gain.value = muted ? 0 : 1; }

  async close() {
    this.closed = true;
    this.outputDeviceSeq++;
    this.activeOutputDeviceId = "";
    this.outputSwitchAttempted = false;
    this.stream?.getTracks().forEach(track => track.stop());
    this.capture?.disconnect();
    if (this.capture) this.capture.port.onmessage = null;
    this.input?.disconnect();
    this.interruptOutput();
    this.output?.disconnect();
    if (this.context && this.context.state !== "closed") await this.context.close();
  }
}
