/* @vitest-environment jsdom */
import { File as NativeFile } from "node:buffer";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readLocalUserMessageFormat, saveLocalUserMessageFormat, useLocalUserMessageFormat } from "./local-user-message-formats";
import { useUserMessageFormat } from "./useUserMessageFormat";
import { useAppStore, waitComposerDraftRecovery } from "../stores";
import { collectComposerDrafts, emptyComposerDraft, flushComposerDrafts, loadComposerDrafts,
  persistComposerDrafts, resetComposerDraftStorageForTests } from "../stores/composer-drafts";
import type { AppStore } from "../stores/types";

const FORMATS_DATABASE = "minicode-local-user-message-formats";
const DRAFTS_DATABASE = "minicode-composer-drafts";
const openedDatabases = new Set<IDBDatabase>();
const initialPlainTextMode = useAppStore.getState().composerPlainTextMode;
let sequence = 0;
const messageId = () => `format-message-${++sequence}`;

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

async function openExistingDatabase(name: string): Promise<IDBDatabase> {
  const db = await requestValue(indexedDB.open(name));
  openedDatabases.add(db);
  return db;
}

async function storedFormat(db: IDBDatabase, hostId: string, id: string): Promise<unknown> {
  const transaction = db.transaction("formats", "readonly");
  const completion = transactionDone(transaction);
  const [value] = await Promise.all([requestValue(transaction.objectStore("formats").get([hostId, id])), completion]);
  return value;
}

async function writeStoredFormat(db: IDBDatabase, hostId: string, id: string, value: unknown) {
  const transaction = db.transaction("formats", "readwrite");
  const completion = transactionDone(transaction);
  transaction.objectStore("formats").put(value, [hostId, id]);
  await completion;
}

beforeEach(async () => {
  await waitComposerDraftRecovery();
  await resetComposerDraftStorageForTests(true);
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("File", NativeFile);
});

afterEach(async () => {
  cleanup();
  useAppStore.setState({ composerPlainTextMode: initialPlainTextMode });
  vi.restoreAllMocks();
  await resetComposerDraftStorageForTests(true);
  for (const db of openedDatabases) db.close();
  openedDatabases.clear();
  await Promise.all([FORMATS_DATABASE, DRAFTS_DATABASE].map(name => requestValue(indexedDB.deleteDatabase(name))));
  vi.unstubAllGlobals();
  delete window.__MINICODE_RUNTIME__;
});

describe("local user message format ownership", () => {
  it.each([null, undefined])("reads the composer default when an input has no client identity (%s)", id => {
    useAppStore.setState({ composerPlainTextMode: true });
    const observed = renderHook(() => useUserMessageFormat("local", id));
    expect(observed.result.current).toEqual({ format: "plain", isPending: false });
    act(() => useAppStore.setState({ composerPlainTextMode: false }));
    expect(observed.result.current).toEqual({ format: "markdown", isPending: false });
  });

  it("uses the captured input format immediately and only reads history when that owner is absent", async () => {
    useAppStore.setState({ composerPlainTextMode: true });
    const id = messageId(), reads = vi.spyOn(IDBObjectStore.prototype, "get");
    const observed = renderHook(({ format }: { format?: "plain" | "markdown" }) => useUserMessageFormat("local", id, format),
      { initialProps: { format: "markdown" } });
    expect(observed.result.current).toEqual({ format: "markdown", isPending: false });
    expect(reads).not.toHaveBeenCalled();
    observed.rerender({ format: undefined });
    expect(observed.result.current).toEqual({ format: undefined, isPending: true });
    await waitFor(() => expect(observed.result.current).toEqual({ format: "plain", isPending: false }));
    expect(reads).toHaveBeenCalledExactlyOnceWith(["local", id]);
  });

  it("stores plain/markdown by the actual host and message compound key without window ownership", async () => {
    const sameMessage = messageId(), anotherMessage = messageId();
    window.__MINICODE_RUNTIME__ = { windowOwnerId: "main-window" };
    await saveLocalUserMessageFormat("local", sameMessage, "plain");
    await saveLocalUserMessageFormat("connected-host", sameMessage, "markdown");
    await saveLocalUserMessageFormat("local", anotherMessage, "markdown");
    window.__MINICODE_RUNTIME__ = { windowOwnerId: "second-window" };
    const db = await openExistingDatabase(FORMATS_DATABASE);
    const transaction = db.transaction("formats", "readonly"), store = transaction.objectStore("formats");
    const completion = transactionDone(transaction);
    const [keys] = await Promise.all([requestValue(store.getAllKeys()), completion]);
    expect(db.version).toBe(1);
    expect([...db.objectStoreNames]).toEqual(["formats"]);
    expect(store.keyPath).toBeNull();
    expect(keys).toHaveLength(3);
    expect(keys).toEqual(expect.arrayContaining([
      ["local", sameMessage], ["connected-host", sameMessage], ["local", anotherMessage],
    ]));
    expect(await storedFormat(db, "local", sameMessage)).toBe("plain");
    expect(await storedFormat(db, "connected-host", sameMessage)).toBe("markdown");
    expect(await readLocalUserMessageFormat("local", sameMessage)).toBe("plain");
    expect(await readLocalUserMessageFormat("connected-host", sameMessage)).toBe("markdown");
    expect(await readLocalUserMessageFormat("different-host", sameMessage)).toBeNull();
    const oldMessage = messageId();
    await writeStoredFormat(db, "local", oldMessage, "unrecognized-format");
    expect(await readLocalUserMessageFormat("local", oldMessage)).toBeNull();
  });

  it("shares one read transaction per mounted window without crossing a write or a later task", async () => {
    const id = messageId(), next = messageId();
    await saveLocalUserMessageFormat("local", messageId(), "plain");
    const db = await openExistingDatabase(FORMATS_DATABASE);
    await writeStoredFormat(db, "local", id, "plain");
    await writeStoredFormat(db, "remote", id, "markdown");
    const transactions = vi.spyOn(IDBDatabase.prototype, "transaction");
    expect(await Promise.all([
      readLocalUserMessageFormat("local", id),
      readLocalUserMessageFormat("remote", id),
      readLocalUserMessageFormat("local", messageId()),
    ])).toEqual(["plain", "markdown", null]);
    expect(transactions).toHaveBeenCalledExactlyOnceWith("formats", "readonly");
    await Promise.all([
      readLocalUserMessageFormat("local", messageId()),
      saveLocalUserMessageFormat("local", next, "markdown"),
      readLocalUserMessageFormat("local", next),
    ]);
    expect(transactions.mock.calls.map(([, mode]) => mode)).toEqual(["readonly", "readonly", "readwrite", "readonly"]);
    expect(await readLocalUserMessageFormat("local", next)).toBe("markdown");
  });

  it("keeps a saved format when an older real IndexedDB read finishes after the save", async () => {
    const id = messageId();
    await saveLocalUserMessageFormat("local", messageId(), "plain");
    const db = await openExistingDatabase(FORMATS_DATABASE);
    await writeStoredFormat(db, "local", id, "plain");
    let releaseRead!: () => void;
    let captured!: () => void;
    const readCaptured = new Promise<void>(resolve => { captured = resolve; });
    const originalGet = IDBObjectStore.prototype.get;
    const delayedGet = vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (...args) {
      const request = originalGet.apply(this, args);
      if (this.transaction.db.name === FORMATS_DATABASE && JSON.stringify(args[0]) === JSON.stringify(["local", id])) {
        let onSuccess: IDBRequest["onsuccess"] = null;
        Object.defineProperty(request, "onsuccess", { configurable: true, get: () => null, set: handler => { onSuccess = handler; } });
        request.addEventListener("success", event => {
          releaseRead = () => { onSuccess?.call(request, event); };
          captured();
        }, { once: true });
      }
      return request;
    });
    const first = renderHook(() => useLocalUserMessageFormat("local", id));
    const second = renderHook(() => useLocalUserMessageFormat("local", id));
    expect(first.result.current).toEqual({ data: undefined, isPending: true, error: null });
    const reading = readLocalUserMessageFormat("local", id);
    await readCaptured;
    expect(delayedGet).toHaveBeenCalledOnce();
    expect(first.result.current.isPending).toBe(true);
    delayedGet.mockRestore();
    try {
      await act(() => saveLocalUserMessageFormat("local", id, "markdown"));
      expect(first.result.current).toEqual({ data: "markdown", isPending: false, error: null });
      expect(second.result.current).toBe(first.result.current);
    } finally {
      await act(async () => { releaseRead(); await reading; });
    }
    expect(await reading).toBe("markdown");
    expect(first.result.current.data).toBe("markdown");
    expect(await storedFormat(db, "local", id)).toBe("markdown");
  });

  it("settles an aborted read with its real error without retrying or leaving the editor pending", async () => {
    const id = messageId();
    await saveLocalUserMessageFormat("local", messageId(), "plain");
    const originalGet = IDBObjectStore.prototype.get;
    const abortedGet = vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (...args) {
      const request = originalGet.apply(this, args);
      if (this.transaction.db.name === FORMATS_DATABASE) this.transaction.abort();
      return request;
    });
    const observed = renderHook(() => useLocalUserMessageFormat("local", id));
    const rejected = expect(readLocalUserMessageFormat("local", id)).rejects.toMatchObject({ name: "AbortError" });
    await waitFor(() => expect(observed.result.current).toMatchObject({ data: undefined, isPending: false,
      error: expect.objectContaining({ name: "AbortError" }) }));
    await rejected;
    await expect(readLocalUserMessageFormat("local", id)).rejects.toBe(observed.result.current.error);
    expect(abortedGet).toHaveBeenCalledOnce();
    const disabled = renderHook(() => useLocalUserMessageFormat("local", null));
    expect(disabled.result.current).toEqual({ data: null, isPending: false, error: null });
    expect(abortedGet).toHaveBeenCalledOnce();
  });

  it("logs a real write abort and still publishes the known format to this message's subscribers", async () => {
    const id = messageId();
    await saveLocalUserMessageFormat("local", messageId(), "plain");
    const db = await openExistingDatabase(FORMATS_DATABASE);
    const observed = renderHook(() => useLocalUserMessageFormat("local", id));
    await waitFor(() => expect(observed.result.current.data).toBeNull());
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const originalPut = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (...args) {
      const request = originalPut.apply(this, args);
      if (this.transaction.db.name === FORMATS_DATABASE) this.add(args[0], args[1]);
      return request;
    });
    await act(() => saveLocalUserMessageFormat("local", id, "markdown"));
    expect(warning).toHaveBeenCalledExactlyOnceWith("Could not save local user message format",
      expect.objectContaining({ name: "ConstraintError" }));
    expect(observed.result.current).toEqual({ data: "markdown", isPending: false, error: null });
    expect(await readLocalUserMessageFormat("local", id)).toBe("markdown");
    expect(await storedFormat(db, "local", id)).toBeUndefined();
    expect(await readLocalUserMessageFormat("connected-host", id)).toBeNull();
  });

  it("keeps the composer v1 schema and main, hidden, side-chat drafts and file bytes unchanged", async () => {
    window.__MINICODE_RUNTIME__ = { windowOwnerId: "draft-window" };
    const bytes = new Uint8Array([0, 127, 128, 255]);
    const file = new File([bytes], "hidden.bin", { lastModified: 1234 });
    const rich = { markdown: "**hidden unsent text**", plainTextMode: false,
      document: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "hidden unsent text", marks: [{ type: "strong" }] }] }] } };
    const snapshot = { ...emptyComposerDraft(), conversationId: "main-thread", workingDirectory: "/main", conversations: [],
      draft: "main unsent text", quotedMessage: { id: "quote", content: "keep this quote", role: "assistant" },
      workspaceComposerDrafts: { "/hidden": { ...emptyComposerDraft(), draft: rich.markdown, richDraft: rich,
        attachments: [{ id: "hidden-file", name: file.name, type: file.type, size: file.size, status: "ready", localFile: file }] } },
      activeConversationDraftId: null, conversationDrafts: {}, homeConversationDraftIds: {}, conversationWorkbenchStates: {}, retainedComposerInputs: {},
      sideChats: { "side-thread": { id: "side-thread", draft: "side unsent text", messages: [], isStreaming: false } },
    } as AppStore;
    persistComposerDrafts(collectComposerDrafts(snapshot, 1));
    await flushComposerDrafts();
    const db = await openExistingDatabase(DRAFTS_DATABASE);
    const inspect = async () => {
      const transaction = db.transaction(["drafts", "files", "deletedConversations"], "readonly");
      const completion = transactionDone(transaction);
      const drafts = transaction.objectStore("drafts"), files = transaction.objectStore("files");
      const schema = { version: db.version, stores: [...db.objectStoreNames], draftsKeyPath: drafts.keyPath,
        draftIndexes: [...drafts.indexNames].map(name => ({ name, keyPath: drafts.index(name).keyPath,
          multiEntry: drafts.index(name).multiEntry, unique: drafts.index(name).unique })), filesKeyPath: files.keyPath };
      const [records, fileRecords, tombstones] = await Promise.all([requestValue(drafts.getAll()), requestValue(files.getAll()),
        requestValue(transaction.objectStore("deletedConversations").getAllKeys()), completion]);
      return { ...schema,
        records, tombstones, fileRecords: await Promise.all(fileRecords.map(async record => ({ ...record,
          file: [...new Uint8Array(await record.file.arrayBuffer())] }))) };
    };
    const before = await inspect();
    expect(before).toMatchObject({ version: 1, stores: ["deletedConversations", "drafts", "files"],
      draftsKeyPath: "key", filesKeyPath: "id", draftIndexes: [
        { name: "fileIds", keyPath: "fileIds", multiEntry: true, unique: false },
        { name: "owner", keyPath: "owner.id", multiEntry: false, unique: false },
        { name: "window", keyPath: "windowOwnerId", multiEntry: false, unique: false },
      ] });
    await saveLocalUserMessageFormat("local", messageId(), "plain");
    await saveLocalUserMessageFormat("connected-host", messageId(), "markdown");
    expect(await inspect()).toEqual(before);
    await resetComposerDraftStorageForTests(true);
    const recovered = await loadComposerDrafts();
    expect(recovered).toHaveLength(3);
    expect(recovered.every(record => record.windowOwnerId === "draft-window")).toBe(true);
    expect(recovered.find(record => record.owner.id === "main-thread")!.draft).toMatchObject({
      draft: "main unsent text", quotedMessage: snapshot.quotedMessage });
    expect(recovered.find(record => record.owner.id === "side-thread")!.draft.draft).toBe("side unsent text");
    const hidden = recovered.find(record => record.owner.id === "/hidden")!.draft;
    expect(hidden.richDraft).toEqual(rich);
    expect([...new Uint8Array(await hidden.attachments[0].localFile!.arrayBuffer())]).toEqual([...bytes]);
  });
});
