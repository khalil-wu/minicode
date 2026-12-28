// Source: Codex build 38863, registered FA6V.J/$; see
// desktop/NOTICE.source-notification-audio-import. Keep decode and preview in
// the renderer so preview starts before the native importer writes the file.
export const decodeNotificationSound = async (bytes: number[]): Promise<{ audio: AudioBuffer; wav: number[] }> => {
  const context = new OfflineAudioContext(2, 1, 48000);
  const audio = await context.decodeAudioData(new Uint8Array(bytes).buffer);
  if (![1, 2].includes(audio.numberOfChannels) || audio.length === 0 || audio.duration >= 30) {
    throw new Error("通知声音必须短于 30 秒，并且为单声道或立体声音频。");
  }
  const channels = audio.numberOfChannels;
  const frameBytes = channels * 2;
  const result = new ArrayBuffer(44 + audio.length * frameBytes);
  const view = new DataView(result);
  const text = (offset: number, value: string) => { for (let index = 0; index < value.length; index++) view.setUint8(offset + index, value.charCodeAt(index)); };
  text(0, "RIFF"); view.setUint32(4, result.byteLength - 8, true); text(8, "WAVEfmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, channels, true);
  view.setUint32(24, 48000, true); view.setUint32(28, 48000 * frameBytes, true);
  view.setUint16(32, frameBytes, true); view.setUint16(34, 16, true);
  text(36, "data"); view.setUint32(40, audio.length * frameBytes, true);
  for (let channel = 0; channel < channels; channel++) {
    const samples = audio.getChannelData(channel);
    for (let index = 0; index < audio.length; index++) {
      const sample = Math.max(-1, Math.min(1, samples[index]));
      view.setInt16(44 + index * frameBytes + channel * 2, sample * (sample < 0 ? 32768 : 32767), true);
    }
  }
  return { audio, wav: [...new Uint8Array(result)] };
};

export const previewNotificationAudio = async (bytes: number[], signal: AbortSignal, decoded?: AudioBuffer): Promise<boolean> => {
  if (signal.aborted) return true;
  let context: AudioContext | undefined;
  let source: AudioBufferSourceNode | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = false;
  let finished = false;
  let resolve!: (played: boolean) => void;
  const result = new Promise<boolean>(done => { resolve = done; });
  const finish = (event?: Event) => {
    if (finished) return;
    if (event?.type === "ended" && context) {
      timer = setTimeout(finish, Math.ceil((context.baseLatency + context.outputLatency) * 1000));
      return;
    }
    finished = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", finish);
    source?.removeEventListener("ended", finish);
    if (started) source?.stop();
    source?.disconnect();
    void context?.close().catch(() => {});
    resolve(started || signal.aborted);
  };
  try {
    context = new AudioContext();
    signal.addEventListener("abort", finish, { once: true });
    const [audio] = await Promise.all([
      decoded?.sampleRate === context.sampleRate ? decoded : context.decodeAudioData(new Uint8Array(bytes).buffer),
      context.resume(),
    ]);
    if (signal.aborted) return true;
    source = context.createBufferSource();
    source.buffer = audio;
    source.connect(context.destination);
    source.addEventListener("ended", finish, { once: true });
    source.start();
    started = true;
  } catch {
    finish();
  }
  return result;
};
