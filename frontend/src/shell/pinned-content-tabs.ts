import { fileWorkspaceScope } from "../protocol/file-workspace";
import { useAppStore } from "../stores";
import type { RightStackTab, WorkspaceFileTab } from "../stores/types";
import {
  RIGHT_PANEL_TABS_STORAGE_KEY,
  RIGHT_PINNED_TABS_STORAGE_KEY,
  nativeIdForTabKey,
  panelForTabKey,
  pinnedTabKind,
  readLegacyPinnedTabKeys,
  readRightPanelScopeState,
  readRightPanelTabsStore,
  writeLegacyPinnedTabKeys,
  writeRightPanelScopeState,
  type RightPanelPinnedTabRecord,
} from "./right-panel-tab-persistence";

/** Notifies sidebar subscribers after a right-panel snapshot or legacy pin map was rewritten. */
export const PINNED_CONTENT_TABS_CHANGED_EVENT = "minicode:pinned-content-tabs-changed";
/** Notifies a mounted right panel that a sidebar entry unpinned one of its tabs. */
export const PINNED_CONTENT_TAB_UNPINNED_EVENT = "minicode:pinned-content-tab-unpinned";

export interface PinnedContentTabRecord extends RightPanelPinnedTabRecord {
  scope: string;
  tabKind: string;
}

export type PinnedTabRevealResult = "revealed" | "unavailable" | "cancelled";
export type PinnedTabRevealHandler = (pin: PinnedContentTabRecord) => Promise<PinnedTabRevealResult>;

const REVEAL_SWITCH_TIMEOUT_MS = 5000;

function storageItem(key: string): string {
  try {
    return typeof localStorage === "undefined" ? "" : localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function storageSignature(): string {
  return `${storageItem(RIGHT_PANEL_TABS_STORAGE_KEY)}\u0001${storageItem(RIGHT_PINNED_TABS_STORAGE_KEY)}`;
}

function legacyRecord(scope: string, key: string, order: number): PinnedContentTabRecord | null {
  const panel = panelForTabKey(key);
  if (!panel) return null;
  const record: PinnedContentTabRecord = { key, panel, scope, tabKind: pinnedTabKind(panel, key), order };
  const nativeId = nativeIdForTabKey(key);
  if (nativeId) record.nativeId = nativeId;
  if (key.startsWith("file:")) {
    record.panel = key as RightStackTab;
    record.fileTabId = key.slice(5);
  } else if (!key.startsWith("browser:")) {
    record.routePath = key;
  }
  return record;
}

/**
 * Flattens per-scope persisted pins and legacy pin keys into the sidebar pinned
 * content-tab list (Codex UpVR list / `content-tab:<pinId>` sidebar items).
 */
function buildPersistedPinnedRecords(): PinnedContentTabRecord[] {
  const store = readRightPanelTabsStore();
  const legacy = readLegacyPinnedTabKeys();
  const records: PinnedContentTabRecord[] = [];
  const seen = new Set<string>();
  const add = (record: PinnedContentTabRecord) => {
    const identity = `${record.scope}\u0000${record.key}`;
    if (seen.has(identity)) return;
    seen.add(identity);
    records.push(record);
  };
  for (const [scope, snapshot] of Object.entries(store)) {
    if (scope.startsWith("embedded:")) continue;
    for (const pin of snapshot.pins) {
      add({
        ...pin,
        scope: pin.scope ?? scope,
        tabKind: pin.tabKind ?? pinnedTabKind(pin.panel, pin.key),
      });
    }
  }
  let nextLegacyOrder = Math.max(0, ...records.flatMap(record => record.order ?? []), 0) + 1;
  for (const [scope, keys] of Object.entries(legacy)) {
    if (scope.startsWith("embedded:")) continue;
    for (const key of keys) {
      const record = legacyRecord(scope, key, nextLegacyOrder);
      if (!record) continue;
      const identity = `${record.scope}\u0000${record.key}`;
      if (seen.has(identity)) continue;
      record.order = nextLegacyOrder;
      nextLegacyOrder += 1;
      add(record);
    }
  }
  return records.sort((left, right) => (left.order ?? 0) - (right.order ?? 0));
}

let cachedSignature: string | null = null;
let cachedRecords: PinnedContentTabRecord[] = [];

/** Stable snapshot for useSyncExternalStore; recomputed only when localStorage contents change. */
export function getPinnedContentTabsStorageSnapshot(): PinnedContentTabRecord[] {
  const signature = storageSignature();
  if (signature !== cachedSignature) {
    cachedSignature = signature;
    cachedRecords = buildPersistedPinnedRecords();
  }
  return cachedRecords;
}

export function subscribePinnedContentTabsStorage(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== RIGHT_PANEL_TABS_STORAGE_KEY && event.key !== RIGHT_PINNED_TABS_STORAGE_KEY) return;
    cachedSignature = null;
    listener();
  };
  window.addEventListener(PINNED_CONTENT_TABS_CHANGED_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(PINNED_CONTENT_TABS_CHANGED_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function notifyPinnedContentTabsChanged(): void {
  cachedSignature = null;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PINNED_CONTENT_TABS_CHANGED_EVENT));
}

export function scopeForWorkspaceFileTab(tab: Pick<WorkspaceFileTab, "owner">): string {
  if (tab.owner.conversationId) return tab.owner.conversationId;
  if (tab.owner.scopeId.startsWith("conversation:")) return tab.owner.scopeId.slice(13);
  return tab.owner.scopeId;
}

function conversationIdForWorkspaceFileTab(tab: Pick<WorkspaceFileTab, "owner">): string | null {
  if (tab.owner.conversationId) return tab.owner.conversationId;
  if (tab.owner.scopeId.startsWith("conversation:")) return tab.owner.scopeId.slice(13) || null;
  return null;
}

/**
 * Combines persisted/legacy pin records with workspace file tabs pinned through
 * the file viewer, enriching stale records with the latest file route.
 */
export function mergePinnedContentTabs(
  stored: ReadonlyArray<PinnedContentTabRecord>,
  workspaceFileTabs: ReadonlyArray<WorkspaceFileTab>,
): PinnedContentTabRecord[] {
  const records: PinnedContentTabRecord[] = stored.map(record => {
    if (!record.key.startsWith("file:")) return record;
    const fileId = record.fileTabId ?? record.key.slice(5);
    const fileTab = workspaceFileTabs.find(tab => tab.id === fileId);
    if (!fileTab) return record;
    return {
      ...record,
      title: fileTab.title || record.title,
      path: fileTab.path || record.path,
      routePath: fileTab.path || record.routePath,
      conversationId: conversationIdForWorkspaceFileTab(fileTab) ?? record.conversationId,
    };
  });
  const seen = new Set(records.map(record => `${record.scope}\u0000${record.key}`));
  let nextOrder = Math.max(0, ...records.map(record => record.order ?? 0)) + 1;
  for (const fileTab of workspaceFileTabs) {
    if (!fileTab.pinned) continue;
    const key = `file:${fileTab.id}`;
    const scope = scopeForWorkspaceFileTab(fileTab);
    const identity = `${scope}\u0000${key}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    const record: PinnedContentTabRecord = {
      key,
      panel: key as RightStackTab,
      scope,
      tabKind: "file",
      order: nextOrder++,
      fileTabId: fileTab.id,
      path: fileTab.path,
      title: fileTab.title,
      routePath: fileTab.path,
      conversationId: conversationIdForWorkspaceFileTab(fileTab),
    };
    if (fileTab.line !== undefined) record.line = fileTab.line;
    if (fileTab.column !== undefined) record.column = fileTab.column;
    if (fileTab.line !== undefined || fileTab.column !== undefined) {
      const params = new URLSearchParams();
      if (fileTab.line !== undefined) params.set("line", String(fileTab.line));
      if (fileTab.column !== undefined) params.set("column", String(fileTab.column));
      record.routeSearch = `?${params.toString()}`;
    }
    records.push(record);
  }
  return records.sort((left, right) => (left.order ?? 0) - (right.order ?? 0));
}

/** Removes a pin from the sidebar list and from the right panel's own pin state. */
export function unpinPinnedContentTab(
  record: Pick<PinnedContentTabRecord, "scope" | "key"> & { fileTabId?: string },
): void {
  const { scope, key } = record;
  const legacy = readLegacyPinnedTabKeys();
  if (legacy[scope]?.includes(key)) {
    writeLegacyPinnedTabKeys({ ...legacy, [scope]: legacy[scope].filter(item => item !== key) });
  }
  const snapshot = readRightPanelScopeState(scope);
  if (snapshot?.pins.some(pin => pin.key === key)) {
    writeRightPanelScopeState(scope, { ...snapshot, pins: snapshot.pins.filter(pin => pin.key !== key) });
  }
  if (key.startsWith("file:")) {
    const fileId = record.fileTabId ?? key.slice(5);
    const state = useAppStore.getState();
    if (state.workspaceFileTabs.some(tab => tab.id === fileId && tab.pinned)) {
      state.pinWorkspaceFileTab(fileId, false);
    }
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(PINNED_CONTENT_TAB_UNPINNED_EVENT, { detail: { scope, keys: [key] } }));
  }
  notifyPinnedContentTabsChanged();
}

export function activeRightPanelScope(): string {
  const state = useAppStore.getState();
  return state.conversationId || fileWorkspaceScope(state) || "__home__";
}

export function conversationIdForPinnedTab(
  pin: Pick<PinnedContentTabRecord, "scope" | "conversationId">,
): string | null {
  if (typeof pin.conversationId === "string" && pin.conversationId) return pin.conversationId;
  if (pin.conversationId === null) return null;
  if (pin.scope.startsWith("conversation:")) return pin.scope.slice(13) || null;
  if (pin.scope === "__home__" || pin.scope.startsWith("home:") || pin.scope.startsWith("embedded:")) return null;
  return pin.scope;
}

const revealHandlers = new Map<string, PinnedTabRevealHandler>();
interface PendingReveal {
  pin: PinnedContentTabRecord;
  resolve: (result: PinnedTabRevealResult) => void;
  timer: number;
}
let pendingReveal: PendingReveal | null = null;

function flushPendingReveal(): void {
  if (!pendingReveal) return;
  const handler = revealHandlers.get(pendingReveal.pin.scope);
  if (!handler) return;
  const pending = pendingReveal;
  pendingReveal = null;
  window.clearTimeout(pending.timer);
  Promise.resolve()
    .then(() => handler(pending.pin))
    .then(pending.resolve, () => pending.resolve("unavailable"));
}

export function registerPinnedContentTabRevealHandler(scope: string, handler: PinnedTabRevealHandler): () => void {
  revealHandlers.set(scope, handler);
  flushPendingReveal();
  return () => {
    if (revealHandlers.get(scope) === handler) revealHandlers.delete(scope);
  };
}

/**
 * Reveals a pinned content tab like Codex UpVR `q`/`O.p`: navigates back to the
 * owning conversation when needed, then asks the mounted right panel to open
 * and activate the exact source tab. Returns `unavailable` when the route
 * cannot be restored so the sidebar can show the Codex toast and unpin action.
 */
export function revealPinnedContentTab(pin: PinnedContentTabRecord): Promise<PinnedTabRevealResult> {
  if (pin.key.startsWith("file:")) {
    const fileId = pin.fileTabId ?? pin.key.slice(5);
    const state = useAppStore.getState();
    const fileTab = state.workspaceFileTabs.find(tab => tab.id === fileId);
    if (!fileTab) return Promise.resolve("unavailable");
    state.activateWorkspaceFileTab(fileId);
    return Promise.resolve("revealed");
  }
  const scope = pin.scope;
  const state = useAppStore.getState();
  if (activeRightPanelScope() === scope) {
    const handler = revealHandlers.get(scope);
    if (!handler) return Promise.resolve("unavailable");
    return Promise.resolve(handler(pin)).catch(() => "unavailable" as const);
  }
  const conversationId = conversationIdForPinnedTab(pin);
  if (!conversationId || state.conversationId === conversationId) return Promise.resolve("unavailable");
  if (pendingReveal) {
    window.clearTimeout(pendingReveal.timer);
    pendingReveal.resolve("cancelled");
    pendingReveal = null;
  }
  return new Promise<PinnedTabRevealResult>(resolve => {
    const timer = window.setTimeout(() => {
      if (pendingReveal?.pin === pin) pendingReveal = null;
      resolve("unavailable");
    }, REVEAL_SWITCH_TIMEOUT_MS);
    pendingReveal = { pin, resolve, timer };
    state.requestConversationSwitch(conversationId);
  });
}
