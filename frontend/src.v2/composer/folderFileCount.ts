import { desktop } from "../desktop/runtime";

export const FOLDER_FILE_COUNT_LIMIT = 1000;
const STALE_TIME = 30_000;
const GC_TIME = 5 * 60_000;

export interface FolderFileCountSnapshot {
  data: number | null | undefined;
  error: unknown;
  failureReason: unknown;
  failureCount: number;
}

function shouldRetry(failureCount: number, error: unknown): boolean {
  if (failureCount >= 3 || error instanceof TypeError) return false;
  const status = error !== null && typeof error === "object" && "status" in error && typeof error.status === "number"
    ? error.status : null;
  return !status || status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

class FolderFileCountQuery {
  private snapshot: FolderFileCountSnapshot = { data: undefined, error: null, failureReason: null, failureCount: 0 };
  private dataUpdatedAt = 0;
  private inFlight: Promise<number | null> | null = null;
  private listeners = new Set<() => void>();
  private gcTimer: number | undefined;
  private retryCancelled = false;

  constructor(private folderPath: string, private remove: () => void) { this.scheduleGc(); }

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    window.clearTimeout(this.gcTimer);
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) { this.retryCancelled = true; this.scheduleGc(); }
    };
  };

  private scheduleGc() {
    window.clearTimeout(this.gcTimer);
    this.gcTimer = window.setTimeout(() => {
      this.gcTimer = undefined;
      if (!this.listeners.size && !this.inFlight) this.remove();
    }, GC_TIME);
  }

  private publish(snapshot: FolderFileCountSnapshot) {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }

  fetch(): Promise<number | null> {
    this.retryCancelled = false;
    const countFolderFiles = desktop()?.attachments?.countFolderFiles;
    if (typeof countFolderFiles !== "function") {
      return Promise.resolve(null);
    }
    if (this.inFlight) return this.inFlight;
    if (this.snapshot.data !== undefined && Date.now() - this.dataUpdatedAt < STALE_TIME) {
      return Promise.resolve(this.snapshot.data);
    }
    this.publish({ ...this.snapshot, ...(this.snapshot.data === undefined ? { error: null } : {}),
      failureCount: 0, failureReason: null });
    const request = async (): Promise<number | null> => {
      for (let failureCount = 0; ; failureCount++) {
        try {
          const bridge = desktop()?.attachments?.countFolderFiles;
          if (typeof bridge !== "function") return null;
          return await bridge(this.folderPath);
        } catch (error) {
          if (this.retryCancelled || !shouldRetry(failureCount, error)) throw error;
          this.publish({ ...this.snapshot, failureCount: failureCount + 1, failureReason: error });
          await new Promise(resolve => window.setTimeout(resolve, 1000 * 2 ** failureCount));
          if (this.retryCancelled) throw error;
        }
      }
    };
    const promise = this.inFlight = request();
    void promise.then(data => {
      this.inFlight = null;
      this.dataUpdatedAt = Date.now();
      this.publish({ data, error: null, failureCount: 0, failureReason: null });
      this.scheduleGc();
    }, error => {
      this.inFlight = null;
      this.publish({ ...this.snapshot, error, failureCount: this.snapshot.failureCount + 1, failureReason: error });
      this.scheduleGc();
    });
    return promise;
  }
}

const queries = new Map<string, FolderFileCountQuery>();

const currentAttachmentHostId = (): string => {
  const liveHostId = desktop()?.getRuntimeConfig?.()?.remoteHost?.id?.trim();
  if (liveHostId) return liveHostId;
  if (typeof window !== "undefined") {
    const staticHostId = window.__MINICODE_RUNTIME__?.remoteHost?.id?.trim();
    if (staticHostId) return staticHostId;
  }
  return "local";
};

export function folderFileCountQuery(folderPath: string): FolderFileCountQuery {
  const key = JSON.stringify(["folder-file-count", currentAttachmentHostId(), folderPath]);
  let query = queries.get(key);
  if (!query) {
    query = new FolderFileCountQuery(folderPath, () => { if (queries.get(key) === query) queries.delete(key); });
    queries.set(key, query);
  }
  return query;
}
