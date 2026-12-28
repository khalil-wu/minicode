import type { EditorTab } from "./types";
import { pushToast } from "../overlays/ToastContainer";
import { canClaimLegacyEditorDrafts, draftWindowOwnerId, windowDraftWorkspaceKey } from "./draft-window-owner";
import { editorTabHasChanges } from "../lib/editor-encoding";

type DraftRecord = { workspace: string; path: string; tab: EditorTab };
export type SourceDraftMigrationReceipt = {
  version: 1;
  attemptId: string;
  fingerprint: string;
  ownerId: string;
  workspace: string;
  path: string;
  state: "reserved" | "owned" | "saved" | "reverted" | "unregistered" | "cancelled-before-apply";
  originalSnapshot: EditorTab;
};
export type EditorWorkspaceIndex = {
  workspace: string;
  windowOwnerId?: string;
  legacyClaimOwnerId?: string;
  sourceMigrations?: Record<string, SourceDraftMigrationReceipt>;
  paths: string[];
  workingCopyPaths?: string[];
  metadata: Record<string, Pick<EditorTab, "pinned" | "preview" | "lastActivated" | "language" | "recoveryPath" | "encoding">>;
  activeTabPath: string | null;
  activeEditorPath: string | null;
};
type DraftSnapshot = { workspace: string; ownerId: string; tabs: EditorTab[]; legacy: EditorTab[]; legacyKey: string; legacyIndex?: EditorWorkspaceIndex; index: EditorWorkspaceIndex; closed: Set<string> };
type LegacyWorkspaceIndex = EditorWorkspaceIndex & { legacyClaimOwnerId?: string };
const drafts = new Map<string, Map<string, EditorTab>>();
const indexes = new Map<string, EditorWorkspaceIndex>();
const declaredPaths = new Map<string, string[]>();
const loads = new Map<string, Promise<Map<string, EditorTab>>>();
const pending = new Map<string, DraftSnapshot>();
const failures = new Map<string, unknown>();
const pendingListeners = new Set<() => void>();
let lastReportedPending = false;
let openFailure: unknown;
let dbGeneration = 0;
let database: Promise<IDBDatabase> | undefined;
let writing: Promise<void> | null = null;

function notifyPendingEditorDrafts() {
  const current = hasPendingEditorDrafts();
  if (current === lastReportedPending) return;
  lastReportedPending = current;
  for (const listener of Array.from(pendingListeners)) listener();
}

export function subscribePendingEditorDrafts(listener: () => void): () => void {
  pendingListeners.add(listener);
  return () => { pendingListeners.delete(listener); };
}

function openDatabase() {
  return database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("minicode-editor-drafts", 2);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains("drafts")) {
        request.result.createObjectStore("drafts", { keyPath: ["workspace", "path"] }).createIndex("workspace", "workspace");
      }
      request.result.createObjectStore("workspaces", { keyPath: "workspace" });
    };
    request.onblocked = () => {
      console.error("Editor recovery upgrade is blocked by another page's open database connection");
      pushToast("编辑器草稿数据库升级正在等待其它 MiniCode 页面关闭。请先保留旧页面的未保存内容，再关闭旧页面。", "error");
    };
    request.onsuccess = () => {
      const opened = request.result;
      const owner = database;
      opened.onversionchange = () => {
        dbGeneration += 1;
        opened.close();
        if (database === owner) {
          database = undefined;
          drafts.clear(); indexes.clear(); loads.clear();
        }
      };
      resolve(opened);
    };
    request.onerror = () => { database = undefined; reject(request.error); };
  });
}

function committed(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

export const cachedEditorDrafts = (workspace: string) => drafts.get(windowDraftWorkspaceKey(workspace));

function result<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function mergedIndex(saved: EditorWorkspaceIndex, snapshot: DraftSnapshot): EditorWorkspaceIndex {
  const paths = [...snapshot.index.paths, ...saved.paths.filter(path => !snapshot.index.paths.includes(path) && !snapshot.closed.has(path))];
  return { ...saved, ...snapshot.index, sourceMigrations: saved.sourceMigrations, paths,
    metadata: Object.fromEntries(paths.map(path => [path, snapshot.index.metadata[path] ?? saved.metadata[path]])),
  };
}

export function cachedEditorWorkspaceIndex(workspace: string) {
  const key = windowDraftWorkspaceKey(workspace);
  const saved = indexes.get(key);
  const snapshot = pending.get(key);
  return saved && snapshot ? mergedIndex(saved, snapshot) : saved ?? snapshot?.index;
}

export function loadEditorDrafts(workspace: string, legacy: EditorTab[], legacyKey: string, legacyIndex?: EditorWorkspaceIndex, ownerId = draftWindowOwnerId()) {
  const key = windowDraftWorkspaceKey(workspace, ownerId);
  if (loads.has(key)) return loads.get(key)!;
  const loading = (async () => {
    const generation = dbGeneration;
    const db = await openDatabase();
    const transaction = db.transaction(["drafts", "workspaces"], "readonly");
    const [records, storedIndex] = await Promise.all([
      result<DraftRecord[]>(transaction.objectStore("drafts").index("workspace").getAll(key)),
      result<EditorWorkspaceIndex | undefined>(transaction.objectStore("workspaces").get(key)),
    ]);
    const saved = new Map(records.map(record => [record.path, record.tab]));
    let index = storedIndex && { ...storedIndex, workspace };
    if (!index) {
      const transaction = db.transaction(["drafts", "workspaces"], "readwrite");
      const draftStore = transaction.objectStore("drafts");
      const workspaceStore = transaction.objectStore("workspaces");
      const [oldRecords, oldIndex] = canClaimLegacyEditorDrafts(ownerId) ? await Promise.all([
        result<DraftRecord[]>(draftStore.index("workspace").getAll(workspace)),
        result<LegacyWorkspaceIndex | undefined>(workspaceStore.get(workspace)),
      ]) : [[], undefined] as const;
      // The legacy rows stay at their original keys. An atomic claim assigns
      // them to the primary native window or the first browser upgrading them.
      const claimLegacy = canClaimLegacyEditorDrafts(ownerId)
        && (!oldIndex?.legacyClaimOwnerId || oldIndex.legacyClaimOwnerId === ownerId);
      const admittedLegacy = legacyKey.endsWith(key) || claimLegacy ? legacy : [];
      const admittedIndex = legacyIndex?.windowOwnerId === ownerId || claimLegacy ? legacyIndex : undefined;
      if (claimLegacy) for (const record of oldRecords) if (!saved.has(record.path)) saved.set(record.path, record.tab);
      for (const tab of admittedLegacy) if (!saved.has(tab.path)) saved.set(tab.path, tab);
      // Version 1 stored bodies separately from its localStorage index. Keep
      // bodies recoverable even when the old path index was lost to LS quota.
      const bodyMetadata = Object.fromEntries([...saved.values()].map(tab => [tab.path, {
        pinned: tab.pinned, preview: tab.preview, lastActivated: tab.lastActivated, language: tab.language, encoding: tab.encoding,
      }]));
      const inheritedIndex = claimLegacy ? oldIndex ?? admittedIndex : admittedIndex;
      index = { workspace, windowOwnerId: ownerId,
        ...(claimLegacy && (oldRecords.length || oldIndex || admittedLegacy.length || admittedIndex) ? { legacyClaimOwnerId: ownerId } : {}),
        paths: [...new Set([...(inheritedIndex?.paths ?? []), ...saved.keys()])],
        metadata: { ...bodyMetadata, ...inheritedIndex?.metadata },
        activeTabPath: inheritedIndex?.activeTabPath ?? records[0]?.path ?? saved.keys().next().value ?? null,
        activeEditorPath: inheritedIndex?.activeEditorPath ?? null };
      for (const tab of saved.values()) draftStore.put({ workspace: key, path: tab.path, tab });
      workspaceStore.put({ ...index, workspace: key });
      if (claimLegacy && (oldRecords.length || oldIndex || admittedLegacy.length || admittedIndex)) {
        for (const tab of admittedLegacy) if (!oldRecords.some(record => record.path === tab.path)) {
          draftStore.put({ workspace, path: tab.path, tab });
        }
        workspaceStore.put({ ...(oldIndex ?? index), workspace, legacyClaimOwnerId: ownerId });
      }
      await committed(transaction);
      if (admittedLegacy.length) localStorage.removeItem(legacyKey);
    }
    if (generation === dbGeneration) {
      drafts.set(key, saved);
      indexes.set(key, index);
    }
    return saved;
  })().catch(error => { loads.delete(key); throw error; });
  loads.set(key, loading);
  return loading;
}

export function persistEditorDrafts(workspace: string, tabs: EditorTab[], legacy: EditorTab[], legacyKey: string, index: EditorWorkspaceIndex, legacyIndex?: EditorWorkspaceIndex) {
  index = { ...index, metadata: Object.fromEntries(index.paths.map(path => [path, {
    ...index.metadata[path], encoding: tabs.find(tab => tab.path === path)?.encoding,
  }])) };
  const ownerId = draftWindowOwnerId();
  const key = windowDraftWorkspaceKey(workspace, ownerId);
  const previous = pending.get(key);
  const before = declaredPaths.get(key) ?? indexes.get(key)?.paths
    ?? (legacyIndex?.windowOwnerId === ownerId || ownerId === "primary" ? legacyIndex?.paths : undefined) ?? [];
  const closed = new Set([...(previous?.closed ?? []), ...before.filter(path => !index.paths.includes(path))]);
  for (const path of index.paths) closed.delete(path);
  declaredPaths.set(key, index.paths);
  pending.set(key, { workspace, ownerId, tabs, legacy, legacyKey, index, legacyIndex, closed });
  failures.delete(key);
  openFailure = undefined;
  notifyPendingEditorDrafts();
  startWriting();
}

function nextPendingEntry(skip: Set<string>): [string, DraftSnapshot] | undefined {
  for (const entry of pending.entries()) {
    if (!skip.has(entry[0]) && !failures.has(entry[0])) return entry;
  }
  return undefined;
}

function startWriting() {
  if (writing) return;
  writing = (async () => {
    const failedThisPass = new Set<string>();
    let db: IDBDatabase;
    let generation = dbGeneration;
    try {
      db = await openDatabase();
      generation = dbGeneration;
      openFailure = undefined;
    } catch (error) {
      openFailure = error;
      console.error("Editor draft recovery commit failed", error);
      pushToast(`无法保存编辑器恢复草稿：${error instanceof Error ? error.message : String(error)}。请保留窗口和未保存内容。`, "error");
      return;
    }
    while (true) {
      const next = nextPendingEntry(failedThisPass);
      if (!next) break;
      const [key, snapshot] = next;
      let attempts = 0;
      while (attempts < 3) {
        attempts += 1;
        try {
          if (generation !== dbGeneration) {
            db = await openDatabase();
            generation = dbGeneration;
          }
          const saved = await loadEditorDrafts(snapshot.workspace, snapshot.legacy, snapshot.legacyKey, snapshot.legacyIndex, snapshot.ownerId);
          const latest = pending.get(key);
          if (!latest) break;
          const savedIndex = indexes.get(key);
          if (generation !== dbGeneration || !savedIndex) {
            db = await openDatabase();
            generation = dbGeneration;
            continue;
          }
          const index = mergedIndex(savedIndex, latest);
          const paths = new Set([...index.paths, ...(index.workingCopyPaths ?? []), ...latest.tabs.flatMap(tab => tab.recoveryPending && tab.recoveryPath ? [tab.recoveryPath] : [])]);
          const changes = latest.tabs.filter(tab => !tab.recoveryPending).filter(tab => {
            const previous = saved.get(tab.path);
            if (tab.readOnly || tab.largeFile || !editorTabHasChanges(tab)) return Boolean(previous);
            // A migration freezes the complete tab, including metadata. The
            // durable writer must not silently keep an older metadata snapshot.
            return JSON.stringify(tab) !== JSON.stringify(previous);
          });
          const removed = [...saved.keys()].filter(path => !paths.has(path));
          const indexChanged = JSON.stringify(index) !== JSON.stringify(savedIndex);
          if (!changes.length && !removed.length && !indexChanged) {
            failures.delete(key);
            if (pending.get(key) === latest) pending.delete(key);
            notifyPendingEditorDrafts();
            break;
          }
          const transaction = db.transaction(["drafts", "workspaces"], "readwrite");
          const done = committed(transaction);
          void done.catch(() => {}); // Keep an early failed request from becoming an unhandled commit rejection.
          const records = transaction.objectStore("drafts");
          const workspaceStore = transaction.objectStore("workspaces");
          // Read the authoritative receipt map in this same owner transaction.
          // A reservation can commit after the cached index was inspected.
          const currentIndex = await result<EditorWorkspaceIndex | undefined>(workspaceStore.get(key));
          if (currentIndex?.windowOwnerId && currentIndex.windowOwnerId !== latest.ownerId) {
            transaction.abort(); await done.catch(() => {}); throw new Error("Original editor draft owner changed");
          }
          const committedIndex = { ...index, sourceMigrations: currentIndex?.sourceMigrations ?? savedIndex.sourceMigrations };
          workspaceStore.put({ ...committedIndex, workspace: key, windowOwnerId: latest.ownerId });
          for (const path of removed) records.delete([key, path]);
          for (const tab of changes) {
            if (!tab.readOnly && !tab.largeFile && editorTabHasChanges(tab)) records.put({ workspace: key, path: tab.path, tab });
            else records.delete([key, tab.path]);
          }
          // Update memory only after commit; a failed commit retains the authored
          // snapshot and propagates to flush instead of claiming it is saved.
          await done;
          failures.delete(key);
          if (generation === dbGeneration) {
            for (const path of removed) saved.delete(path);
            for (const tab of changes) {
              if (!tab.readOnly && !tab.largeFile && editorTabHasChanges(tab)) saved.set(tab.path, tab);
              else saved.delete(tab.path);
            }
            indexes.set(key, committedIndex);
          }
          if (pending.get(key) === latest) pending.delete(key);
          notifyPendingEditorDrafts();
          break;
        } catch (error) {
          if (generation !== dbGeneration && attempts < 3) {
            try {
              db = await openDatabase();
              generation = dbGeneration;
              continue;
            } catch (reopenError) {
              error = reopenError;
            }
          }
          failures.set(key, error);
          failedThisPass.add(key);
          console.error("Editor draft recovery commit failed", error);
          pushToast(`无法保存编辑器恢复草稿：${error instanceof Error ? error.message : String(error)}。请保留窗口和未保存内容。`, "error");
          break;
        }
      }
    }
  })().finally(() => {
    writing = null;
    if (openFailure === undefined && [...pending.keys()].some(key => !failures.has(key))) {
      startWriting();
    } else {
      notifyPendingEditorDrafts();
    }
  });
  notifyPendingEditorDrafts();
}

export const hasPendingEditorDrafts = () => Boolean(writing || pending.size);
export async function flushEditorDrafts() {
  if (!writing && pending.size && (openFailure !== undefined || failures.size > 0)) {
    openFailure = undefined;
    failures.clear();
    startWriting();
  }
  const loaded = await Promise.allSettled([...loads.values()]);
  while (writing) await writing;
  const firstFailure = openFailure ?? failures.values().next().value;
  if (firstFailure !== undefined) throw firstFailure;
  const rejected = loaded.find(result => result.status === "rejected");
  if (rejected?.status === "rejected") throw rejected.reason;
}

const migrationStates = new Set<SourceDraftMigrationReceipt["state"]>(["reserved", "owned", "saved", "reverted", "unregistered", "cancelled-before-apply"]);
function assertMigrationIdentity(workspace: string, path: string, attemptId: string, fingerprint: string, ownerId: string) {
  if (!workspace || !path || !ownerId || !attemptId || attemptId.length > 256 || attemptId.trim() !== attemptId || !/^[a-f0-9]{64}$/.test(fingerprint)) {
    throw new TypeError("Invalid source draft migration identity");
  }
  if (draftWindowOwnerId() !== ownerId) throw new Error("Source draft migration owner changed");
}
function assertMigrationReceipt(receipt: SourceDraftMigrationReceipt, workspace: string, path: string, ownerId: string) {
  if (!receipt || receipt.version !== 1 || receipt.workspace !== workspace || receipt.path !== path || receipt.ownerId !== ownerId
    || receipt.originalSnapshot?.path !== path || !migrationStates.has(receipt.state)) throw new Error("Source draft migration receipt identity changed");
  assertMigrationIdentity(workspace, path, receipt.attemptId, receipt.fingerprint, ownerId);
}
function currentAdmissionSnapshot(key: string, path: string, expectedTabJson: string) {
  const latest = pending.get(key);
  if (latest) {
    if (latest.closed.has(path)) return false;
    const tab = latest.tabs.find(tab => tab.path === path);
    if (tab && JSON.stringify(tab) !== expectedTabJson) return false;
  }
  const cached = drafts.get(key)?.get(path);
  return !cached || JSON.stringify(cached) === expectedTabJson;
}

/** Reserve in the existing owner transaction; only its actual commit permits first apply. */
export async function reserveEditorDraftMigration(workspace: string, path: string, expectedTabJson: string, attemptId: string, fingerprint: string, ownerId = draftWindowOwnerId()) {
  assertMigrationIdentity(workspace, path, attemptId, fingerprint, ownerId);
  await flushEditorDrafts();
  assertMigrationIdentity(workspace, path, attemptId, fingerprint, ownerId);
  const key = windowDraftWorkspaceKey(workspace, ownerId), generation = dbGeneration;
  const db = await openDatabase(), transaction = db.transaction(["drafts", "workspaces"], "readwrite");
  const done = committed(transaction);
  try {
    const [record, index] = await Promise.all([
      result<DraftRecord | undefined>(transaction.objectStore("drafts").get([key, path])),
      result<EditorWorkspaceIndex | undefined>(transaction.objectStore("workspaces").get(key)),
    ]);
    assertMigrationIdentity(workspace, path, attemptId, fingerprint, ownerId);
    if (generation !== dbGeneration || !index || index.windowOwnerId !== ownerId) throw new Error("Original legacy owner changed");
    const previous = index.sourceMigrations?.[path];
    if (previous) {
      assertMigrationReceipt(previous, workspace, path, ownerId);
      await done;
      return { newlyReserved: false, receipt: previous };
    }
    if (!record || record.workspace !== key || record.path !== path || JSON.stringify(record.tab) !== expectedTabJson
      || record.tab.path !== path || !currentAdmissionSnapshot(key, path, expectedTabJson)) throw new Error("Original legacy snapshot changed");
    const receipt: SourceDraftMigrationReceipt = { version: 1, attemptId, fingerprint, ownerId, workspace, path, state: "reserved", originalSnapshot: structuredClone(record.tab) };
    const next = { ...index, sourceMigrations: { ...index.sourceMigrations, [path]: receipt } };
    transaction.objectStore("workspaces").put(next);
    await done;
    if (generation === dbGeneration) indexes.set(key, { ...structuredClone(next), workspace });
    // A newer pending snapshot or late owner cannot acquire a first permission.
    const newlyReserved = generation === dbGeneration && draftWindowOwnerId() === ownerId && currentAdmissionSnapshot(key, path, expectedTabJson);
    return { newlyReserved, receipt: structuredClone(receipt) };
  } catch (error) {
    try { transaction.abort(); } catch { /* The failed transaction may already be closed. */ }
    await done.catch(() => {});
    throw error;
  }
}

/** Original readonly owner lookup; it never claims or imports legacy records. */
export async function readEditorDraftMigrationReceipts(workspace: string, ownerId = draftWindowOwnerId()) {
  if (!workspace || !ownerId || draftWindowOwnerId() !== ownerId) throw new Error("Source draft migration owner changed");
  const db = await openDatabase(), transaction = db.transaction("workspaces", "readonly"), done = committed(transaction);
  void done.catch(() => {});
  const index = await result<EditorWorkspaceIndex | undefined>(transaction.objectStore("workspaces").get(windowDraftWorkspaceKey(workspace, ownerId)));
  await done;
  if (draftWindowOwnerId() !== ownerId) throw new Error("Source draft migration owner changed");
  if (!index) return {} as Record<string, SourceDraftMigrationReceipt>;
  if (index.windowOwnerId !== ownerId) throw new Error("Source draft migration receipt owner changed");
  for (const [path, receipt] of Object.entries(index.sourceMigrations ?? {})) assertMigrationReceipt(receipt, workspace, path, ownerId);
  return index.sourceMigrations ?? {};
}
export async function readEditorDraftMigrationReceipt(workspace: string, path: string, ownerId = draftWindowOwnerId()) {
  return (await readEditorDraftMigrationReceipts(workspace, ownerId))[path];
}

/** Acknowledgements retain the immutable body and cannot cross owner/attempt identity. */
export async function updateEditorDraftMigrationReceipt(workspace: string, path: string, attemptId: string, fingerprint: string, state: SourceDraftMigrationReceipt["state"], ownerId = draftWindowOwnerId()) {
  assertMigrationIdentity(workspace, path, attemptId, fingerprint, ownerId);
  if (!migrationStates.has(state)) throw new TypeError("Invalid source draft migration state");
  await flushEditorDrafts();
  assertMigrationIdentity(workspace, path, attemptId, fingerprint, ownerId);
  const generation = dbGeneration, key = windowDraftWorkspaceKey(workspace, ownerId);
  const db = await openDatabase(), transaction = db.transaction("workspaces", "readwrite"), done = committed(transaction);
  try {
    const store = transaction.objectStore("workspaces"), index = await result<EditorWorkspaceIndex | undefined>(store.get(key));
    assertMigrationIdentity(workspace, path, attemptId, fingerprint, ownerId);
    const previous = index?.sourceMigrations?.[path];
    if (generation !== dbGeneration || !index || index.windowOwnerId !== ownerId || !previous) { await done; return false; }
    assertMigrationReceipt(previous, workspace, path, ownerId);
    const terminal = previous.state !== "reserved" && previous.state !== "owned";
    if (previous.attemptId !== attemptId || previous.fingerprint !== fingerprint || (terminal && state !== previous.state)
      || (previous.state === "owned" && (state === "reserved" || state === "cancelled-before-apply"))) { await done; return false; }
    const next = { ...index, sourceMigrations: { ...index.sourceMigrations, [path]: { ...previous, state } } };
    store.put(next); await done;
    if (generation === dbGeneration) indexes.set(key, { ...next, workspace });
    return generation === dbGeneration && draftWindowOwnerId() === ownerId;
  } catch (error) {
    try { transaction.abort(); } catch { /* The failed transaction may already be closed. */ }
    await done.catch(() => {});
    throw error;
  }
}

export async function resetEditorDraftStorageForTests(preserveDatabase = false) {
  await Promise.allSettled([...loads.values()]);
  while (writing) await writing;
  if (database) (await database).close();
  database = undefined;
  dbGeneration += 1;
  drafts.clear();
  indexes.clear();
  declaredPaths.clear();
  loads.clear();
  pending.clear();
  failures.clear();
  openFailure = undefined;
  notifyPendingEditorDrafts();
  if (preserveDatabase) return;
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase("minicode-editor-drafts");
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}
