export const OUTPUT_CHANNELS = ["LSP", "Git", "MCP", "Hooks", "Runtime"] as const;

export type OutputChannelId = (typeof OUTPUT_CHANNELS)[number];
export type OutputLogLevel = "info" | "warn" | "error";

export interface OutputLogEntry {
  id: string;
  channel: OutputChannelId;
  timestamp: number;
  level: OutputLogLevel;
  message: string;
}

const MAX_OUTPUT_ENTRIES = 500;

const buffers: Record<OutputChannelId, OutputLogEntry[]> = {
  LSP: [],
  Git: [],
  MCP: [],
  Hooks: [],
  Runtime: [],
};

let seq = 0;
let version = 0;
const listeners = new Set<() => void>();

function emitChange(): void {
  version += 1;
  for (const listener of listeners) listener();
}

export function subscribeOutputChannels(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getOutputVersion(): number {
  return version;
}

export function getOutputEntries(channel: OutputChannelId): readonly OutputLogEntry[] {
  return buffers[channel];
}

export function getOutputChannelCount(channel: OutputChannelId): number {
  return buffers[channel].length;
}

export function appendOutputLog(
  channel: OutputChannelId,
  level: OutputLogLevel,
  message: string,
): void {
  const clean = message.trim();
  if (!clean) return;
  const current = buffers[channel];
  const nextEntry: OutputLogEntry = {
    id: `out-${++seq}`,
    channel,
    timestamp: Date.now(),
    level,
    message: clean,
  };
  const next = current.length >= MAX_OUTPUT_ENTRIES
    ? [...current.slice(current.length - MAX_OUTPUT_ENTRIES + 1), nextEntry]
    : [...current, nextEntry];
  buffers[channel] = next;
  emitChange();
}

export function clearOutputChannel(channel: OutputChannelId): void {
  if (buffers[channel].length === 0) return;
  buffers[channel] = [];
  emitChange();
}
