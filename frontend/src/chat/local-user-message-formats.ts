import { useSyncExternalStore } from "react";
import { committed, result } from "../stores/indexed-db";

export type LocalUserMessageFormat = "plain" | "markdown";

export const normalizeUserMessageFormat = (value: unknown): LocalUserMessageFormat | undefined =>
  value === "plain" || value === "markdown" ? value : undefined;

export interface LocalUserMessageFormatSnapshot {
  data: LocalUserMessageFormat | null | undefined;
  isPending: boolean;
  error: unknown | null;
}

const DATABASE_NAME = "minicode-local-user-message-formats";
let database: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.onupgradeneeded = () => { request.result.createObjectStore("formats"); };
    request.onsuccess = () => {
      const opened = request.result;
      opened.onversionchange = () => { opened.close(); database = undefined; };
      resolve(opened);
    };
    request.onerror = () => { database = undefined; reject(request.error); };
  });
}

// Rows mounted together can share the commit that releases their pending
// prompts. Never reuse a transaction across tasks or an intervening write.
let pendingReads: { store: IDBObjectStore; completion: Promise<void> } | undefined;

function formatReads(db: IDBDatabase) {
  if (pendingReads?.store.transaction.db === db) return pendingReads;
  const transaction = db.transaction("formats", "readonly");
  const batch = { store: transaction.objectStore("formats"), completion: committed(transaction) };
  pendingReads = batch;
  queueMicrotask(() => { if (pendingReads === batch) pendingReads = undefined; });
  return batch;
}

async function readStoredFormat(hostId: string, clientUserMessageId: string): Promise<LocalUserMessageFormat | null> {
  const { store, completion } = formatReads(await openDatabase());
  const [value] = await Promise.all([
    result<unknown>(store.get([hostId, clientUserMessageId])), completion,
  ]);
  return value === "plain" || value === "markdown" ? value : null;
}

const MAX_FORMAT_QUERIES = 500;

class LocalUserMessageFormatQuery {
  private snapshot: LocalUserMessageFormatSnapshot = { data: undefined, isPending: true, error: null };
  private inFlight: Promise<LocalUserMessageFormatSnapshot> | null = null;
  private listeners = new Set<() => void>();

  constructor(private hostId: string, private clientUserMessageId: string, private onIdle?: () => void) {}

  get hasListeners() { return this.listeners.size > 0; }
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    void this.load();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.onIdle?.();
    };
  };

  private publish(snapshot: LocalUserMessageFormatSnapshot) {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }

  private load(): Promise<LocalUserMessageFormatSnapshot> {
    if (!this.snapshot.isPending) return Promise.resolve(this.snapshot);
    if (this.inFlight) return this.inFlight;
    const reading: Promise<LocalUserMessageFormatSnapshot> = this.inFlight = readStoredFormat(this.hostId, this.clientUserMessageId).then(
      data => this.finishRead(reading, { data, isPending: false, error: null }),
      error => this.finishRead(reading, { data: undefined, isPending: false, error }),
    );
    return reading;
  }

  private finishRead(reading: Promise<LocalUserMessageFormatSnapshot>, snapshot: LocalUserMessageFormatSnapshot) {
    if (this.inFlight === reading) {
      this.inFlight = null;
      this.publish(snapshot);
      if (snapshot.error !== null && this.listeners.size === 0) {
        this.onIdle?.();
      }
    }
    return this.snapshot;
  }

  get hasError() { return this.snapshot.error !== null; }

  async read(): Promise<LocalUserMessageFormat | null> {
    const snapshot = await this.load();
    if (snapshot.error !== null) throw snapshot.error;
    return snapshot.data ?? null;
  }

  setData(format: LocalUserMessageFormat) {
    // A pending read can no longer publish its old result after a save.
    this.inFlight = null;
    this.publish({ data: format, isPending: false, error: null });
  }
}

const queries = new Map<string, LocalUserMessageFormatQuery>();

function evictIdleQueries() {
  if (queries.size <= MAX_FORMAT_QUERIES) return;
  for (const [key, entry] of queries) {
    if (queries.size <= MAX_FORMAT_QUERIES) break;
    if (!entry.hasListeners) queries.delete(key);
  }
}

function formatQuery(hostId: string, clientUserMessageId: string): LocalUserMessageFormatQuery {
  const key = JSON.stringify([hostId, clientUserMessageId]);
  let query = queries.get(key);
  if (query) {
    queries.delete(key);
    queries.set(key, query);
    return query;
  }
  query = new LocalUserMessageFormatQuery(hostId, clientUserMessageId, () => {
    if (query!.hasError || queries.size > MAX_FORMAT_QUERIES) queries.delete(key);
  });
  queries.set(key, query);
  evictIdleQueries();
  return query;
}

export function readLocalUserMessageFormat(hostId: string, clientUserMessageId: string): Promise<LocalUserMessageFormat | null> {
  return formatQuery(hostId, clientUserMessageId).read();
}

export async function saveLocalUserMessageFormat(hostId: string, clientUserMessageId: string | null | undefined,
  format: LocalUserMessageFormat | null | undefined): Promise<void> {
  if (clientUserMessageId == null || format == null) return;
  const query = formatQuery(hostId, clientUserMessageId);
  try {
    const db = await openDatabase();
    pendingReads = undefined;
    const transaction = db.transaction("formats", "readwrite");
    const completion = committed(transaction);
    transaction.objectStore("formats").put(format, [hostId, clientUserMessageId]);
    await completion;
  } catch (error) {
    console.warn("Could not save local user message format", error);
  }
  query.setData(format);
}

const absentFormat: LocalUserMessageFormatSnapshot = { data: null, isPending: false, error: null };
const absentSnapshot = () => absentFormat;
const withoutQuery = () => () => {};

export function useLocalUserMessageFormat(hostId: string, clientUserMessageId: string | null | undefined): LocalUserMessageFormatSnapshot {
  const query = clientUserMessageId == null ? null : formatQuery(hostId, clientUserMessageId);
  return useSyncExternalStore(query?.subscribe ?? withoutQuery, query?.getSnapshot ?? absentSnapshot,
    query?.getSnapshot ?? absentSnapshot);
}
