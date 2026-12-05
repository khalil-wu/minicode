import { readVisualization, type VisualizationReadOwner, type VisualizationReadResult } from "./visualization-service";

export interface VisualizationReadSnapshot {
  data: VisualizationReadResult | null | undefined;
  error: unknown;
  loading: boolean;
}

interface VisualizationSourceQuery {
  key: string;
  owner: VisualizationReadOwner;
  path: string;
  snapshot: VisualizationReadSnapshot;
  listeners: Set<() => void>;
  run: AbortController | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  gc: ReturnType<typeof setTimeout> | null;
  onReadStarted?: () => void;
}

const TRANSIENT_RETRY_DELAYS_MS = [60, 160] as const;

export function isTransientVisualizationReadError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const status = (error as { status?: unknown }).status;
  if (status === 502 || status === 503) return true;
  if (status === 409) {
    const message = String((error as { message?: unknown }).message ?? "").toLowerCase();
    return message.includes("lifecycle is in use") || message.includes("busy");
  }
  return false;
}

export function visualizationSourceKey(owner: VisualizationReadOwner, path: string, instanceKey: string): string {
  // MiniCode's session selects the actual executor; it is part of the read
  // identity in addition to MBpz's source host/thread/path/turn query identity.
  return JSON.stringify(["visualization-file", owner.sessionId, owner.environmentId ?? owner.displayHostId,
    owner.sourceThreadId ?? owner.displayThreadId, path, owner.turnId ?? instanceKey]);
}

export function visualizationRetentionKey(owner: VisualizationReadOwner, path: string,
  surfaceId: string, instanceKey: string): string {
  return JSON.stringify([surfaceId, owner.displayHostId, owner.environmentId ?? owner.displayHostId,
    owner.displayThreadId, owner.sourceThreadId ?? owner.displayThreadId, path, owner.turnId ?? instanceKey]);
}

/**
 * The ordinary reader keeps real results indefinitely stale-free while it has
 * consumers, cancels reads with no observers and collects unused query entries
 * after native MBpz's fifteen seconds. Frame retention has no such timeout.
 * This is an owned read cache, not an asserted React Query implementation.
 */
export class VisualizationSourceCache {
  private queries = new Map<string, VisualizationSourceQuery>();
  constructor(private read = readVisualization) {}

  acquire(owner: VisualizationReadOwner, path: string, instanceKey: string, onReadStarted?: () => void) {
    const key = visualizationSourceKey(owner, path, instanceKey);
    let query = this.queries.get(key);
    if (query === undefined) {
      query = { key, owner: { ...owner }, path, snapshot: { data: undefined, error: null, loading: true },
        listeners: new Set(), run: null, retryTimer: null, gc: null, onReadStarted };
      this.queries.set(key, query);
      const unobserved = query;
      unobserved.gc = setTimeout(() => {
        this.queries.delete(key);
        unobserved.gc = null;
      }, 15_000);
    } else if (onReadStarted !== undefined) {
      query.onReadStarted = onReadStarted;
    }
    const entry = query;
    const getLiveEntry = (): VisualizationSourceQuery => {
      const existing = this.queries.get(key);
      if (existing) return existing;
      this.queries.set(key, entry);
      return entry;
    };
    return {
      key,
      getSnapshot: () => getLiveEntry().snapshot,
      retry: () => {
        const current = getLiveEntry();
        if (current.run !== null || current.listeners.size === 0) return;
        this.clearRetryTimer(current);
        this.start(current, current.onReadStarted);
      },
      subscribe: (listener: () => void) => {
        const current = getLiveEntry();
        if (current.gc !== null) clearTimeout(current.gc);
        current.gc = null;
        const firstObserver = current.listeners.size === 0;
        current.listeners.add(listener);
        if (
          current.run === null
          && (current.snapshot.loading
            || (firstObserver && (current.snapshot.error !== null || current.snapshot.data === null)))
        ) {
          this.start(current, current.onReadStarted ?? onReadStarted);
        }
        return () => {
          current.listeners.delete(listener);
          if (current.listeners.size !== 0) return;
          this.clearRetryTimer(current);
          current.run?.abort();
          current.run = null;
          current.gc = setTimeout(() => {
            if (this.queries.get(current.key) === current && current.listeners.size === 0) {
              this.queries.delete(current.key);
            }
            current.gc = null;
          }, 15_000);
        };
      },
    };
  }

  invalidate(key?: string) {
    const targets = key !== undefined
      ? (this.queries.has(key) ? [this.queries.get(key)!] : [])
      : [...this.queries.values()];
    for (const entry of targets) {
      this.clearRetryTimer(entry);
      if (entry.gc !== null) {
        clearTimeout(entry.gc);
        entry.gc = null;
      }
      entry.run?.abort();
      entry.run = null;
      if (entry.listeners.size > 0) {
        entry.snapshot = { data: undefined, error: null, loading: true };
        this.start(entry, entry.onReadStarted);
      } else {
        this.queries.delete(entry.key);
      }
    }
  }

  clear() {
    for (const entry of this.queries.values()) {
      this.clearRetryTimer(entry);
      if (entry.gc !== null) {
        clearTimeout(entry.gc);
        entry.gc = null;
      }
      entry.run?.abort();
      entry.run = null;
      entry.listeners.clear();
    }
    this.queries.clear();
  }

  private clearRetryTimer(entry: VisualizationSourceQuery) {
    if (entry.retryTimer === null) return;
    clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
  }

  private notify(entry: VisualizationSourceQuery) {
    for (const listener of entry.listeners) listener();
  }

  private start(entry: VisualizationSourceQuery, onReadStarted?: () => void) {
    this.clearRetryTimer(entry);
    const run = new AbortController();
    entry.run = run;
    entry.snapshot = { data: entry.snapshot.data, error: null, loading: true };
    this.notify(entry);
    const runAttempt = (attempt: number) => {
      if (run.signal.aborted || entry.run !== run) return;
      const reading = this.read(entry.owner, entry.path, run.signal);
      if (attempt === 0) onReadStarted?.();
      void reading.then(data => {
        if (run.signal.aborted || entry.run !== run) return;
        this.clearRetryTimer(entry);
        entry.run = null;
        entry.snapshot = { data, error: null, loading: false };
        this.notify(entry);
      }, error => {
        if (run.signal.aborted || entry.run !== run) return;
        const delayMs = TRANSIENT_RETRY_DELAYS_MS[attempt];
        if (delayMs !== undefined && entry.listeners.size > 0 && isTransientVisualizationReadError(error)) {
          entry.retryTimer = setTimeout(() => {
            entry.retryTimer = null;
            if (run.signal.aborted || entry.run !== run || entry.listeners.size === 0) return;
            runAttempt(attempt + 1);
          }, delayMs);
          return;
        }
        this.clearRetryTimer(entry);
        entry.run = null;
        entry.snapshot = { data: undefined, error, loading: false };
        this.notify(entry);
      });
    };
    runAttempt(0);
  }
}
