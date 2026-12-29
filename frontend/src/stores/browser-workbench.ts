import type { AppStore } from "./types";
import { draftWindowOwnerId } from "./draft-window-owner";
import { readLS, writeLS } from "./shared-helpers";
import { safeJsonParse } from "../lib/safe-parse";
import {
  desktop,
  type BrowserNavigationSnapshotEntry,
  type BrowserPageRestoreResult,
  type BrowserPageRestoredSnapshotSummary,
  type BrowserTeardownRequestPayload,
  type EmbeddedBrowserState,
} from "../desktop/runtime";

export interface BrowserWorkbenchTab {
  id: string;
  title: string;
  url: string;
  draftUrl: string;
  faviconUrl?: string;
  browserStorageId?: string;
  isSuspended?: boolean;
  sessionState?: EmbeddedBrowserState["sessionState"];
  committedUrl?: string;
  canGoBack?: boolean;
  canGoForward?: boolean;
  navigation?: {
    currentIndex: number | null;
    entries: BrowserNavigationSnapshotEntry[];
  };
}

type BrowserLayout = Pick<AppStore, "rightPanelOpen" | "rightPanelExpanded" | "rightStackTab" | "rightStackTabLocked">;
export interface BrowserWorkbenchSnapshot {
  tabs: BrowserWorkbenchTab[];
  activeId: string;
  layout?: BrowserLayout;
}
const transferredOwners = new Map<string, string>();
const transferringClosedPages = new Map<string, Set<string>>();
const ownedElsewhereByOwner = new Map<string, Set<string>>();
export const currentBrowserOwnerId = (owner: string): string => transferredOwners.get(owner) ?? owner;

export const draftBrowserOwnerId = (draftId: string): string => `client-draft:${draftWindowOwnerId()}:${draftId}`;
export const browserOwnerId = (state: Pick<AppStore, "conversationId" | "activeConversationDraftId" | "conversationDrafts">): string => {
  if (state.conversationId) return state.conversationId;
  const id = state.activeConversationDraftId;
  if (!id) return "";
  const draft = state.conversationDrafts[id];
  return draft?.adopted && draft.conversationId ? draft.conversationId : draftBrowserOwnerId(id);
};

const storageKey = (owner: string) => `minicode.browserWorkbench:${JSON.stringify([draftWindowOwnerId(), owner])}`;
export const readBrowserWorkbench = (owner: string): BrowserWorkbenchSnapshot | null => {
  const saved = readLS(storageKey(owner));
  return saved ? safeJsonParse<BrowserWorkbenchSnapshot | null>(saved, null) : null;
};
export const writeBrowserWorkbench = (owner: string, snapshot: BrowserWorkbenchSnapshot): void => {
  const key = storageKey(owner), encoded = JSON.stringify(snapshot);
  if (readLS(key) !== encoded) writeLS(key, encoded);
};
export const browserWorkbenchLayout = (state: BrowserLayout): BrowserLayout => ({
  rightPanelOpen: state.rightPanelOpen, rightPanelExpanded: state.rightPanelExpanded,
  rightStackTab: state.rightStackTab, rightStackTabLocked: state.rightStackTabLocked,
});
export const saveBrowserWorkbenchLayout = (state: AppStore): void => {
  const owner = browserOwnerId(state);
  if (!owner) return;
  const saved = readBrowserWorkbench(owner);
  if (saved) writeBrowserWorkbench(owner, { ...saved, layout: browserWorkbenchLayout(state) });
};

/** Native events keep their own workbench current even when another chat is selected. */
export const projectBrowserWorkbenchEvent = (event: EmbeddedBrowserState): void => {
  if (!["page", "loading", "updated", "error", "closed", "suspended", "restored"].includes(event.type)) return;
  const saved = readBrowserWorkbench(event.conversationId) ?? { tabs: [], activeId: "" };
  const existing = saved.tabs.find(tab => tab.id === event.id);
  if (event.type === "closed") {
    transferringClosedPages.get(event.conversationId)?.add(event.id);
    const tabs = saved.tabs.filter(tab => tab.id !== event.id);
    writeBrowserWorkbench(event.conversationId, { ...saved, tabs,
      activeId: saved.activeId === event.id ? tabs.at(-1)?.id ?? "" : saved.activeId });
    return;
  }
  const snapshot = event.snapshot;
  const rawUrl = event.url || snapshot?.url || existing?.url || "";
  const url = rawUrl === "about:blank" ? "" : rawUrl;
  const browserStorageId = typeof event.browserStorageId === "string" && event.browserStorageId.trim()
    ? event.browserStorageId.trim()
    : existing?.browserStorageId;
  const isSuspended = event.type === "suspended"
    ? true
    : event.type === "restored"
      ? false
      : (typeof event.isSuspended === "boolean" ? event.isSuspended : existing?.isSuspended);
  const sessionState = event.type === "suspended"
    ? "suspended"
    : event.type === "restored"
      ? (event.sessionState ?? "live-detached")
      : (event.sessionState ?? existing?.sessionState);
  const navigation = snapshot?.navigation
    ? {
        currentIndex: snapshot.navigation.currentIndex,
        entries: snapshot.navigation.entries.map(item => ({ ...item })),
      }
    : existing?.navigation;
  const hasSnapshotNav = event.type === "suspended" || event.type === "restored" || Boolean(snapshot);
  const canGoBack = hasSnapshotNav
    ? (typeof snapshot?.canGoBack === "boolean"
      ? snapshot.canGoBack
      : (typeof event.canGoBack === "boolean" ? event.canGoBack : existing?.canGoBack))
    : existing?.canGoBack;
  const canGoForward = hasSnapshotNav
    ? (typeof snapshot?.canGoForward === "boolean"
      ? snapshot.canGoForward
      : (typeof event.canGoForward === "boolean" ? event.canGoForward : existing?.canGoForward))
    : existing?.canGoForward;
  const tab: BrowserWorkbenchTab = {
    id: event.id,
    title: event.title || snapshot?.title || existing?.title || "新标签页",
    url,
    draftUrl: existing && url === existing.url ? existing.draftUrl : url,
    faviconUrl: event.faviconUrl ?? snapshot?.faviconUrl ?? existing?.faviconUrl,
    ...(browserStorageId ? { browserStorageId } : {}),
    ...(typeof isSuspended === "boolean" ? { isSuspended } : {}),
    ...(sessionState ? { sessionState } : {}),
    ...(snapshot?.committedUrl ?? existing?.committedUrl ? { committedUrl: snapshot?.committedUrl ?? existing?.committedUrl } : {}),
    ...(typeof canGoBack === "boolean" ? { canGoBack } : {}),
    ...(typeof canGoForward === "boolean" ? { canGoForward } : {}),
    ...(navigation ? { navigation } : {}),
  };
  const tabs = existing ? saved.tabs.map(value => value.id === event.id ? tab : value) : [...saved.tabs, tab];
  writeBrowserWorkbench(event.conversationId, { ...saved, tabs,
    activeId: !saved.activeId || (!existing && event.active !== false && event.type !== "suspended") ? event.id : saved.activeId });
};

/**
 * 1:1 with Codex `49792.d8d33ace73.js` (`getPageRestoreResults`):
 * Queries host persistence for retained tabs and handles all 4 statuses:
 * `already-live`, `snapshot-ready`, `missing`, and `owned-by-another-window`.
 */
export const reconcilePersistedBrowserWorkbench = async (owner: string): Promise<{
  snapshot: BrowserWorkbenchSnapshot | null;
  results: Map<string, BrowserPageRestoreResult>;
  ownedElsewhereIds: Set<string>;
}> => {
  const saved = readBrowserWorkbench(owner);
  const results = new Map<string, BrowserPageRestoreResult>();
  const ownedElsewhereIds = new Set<string>();
  if (!saved || saved.tabs.length === 0) {
    return { snapshot: saved, results, ownedElsewhereIds };
  }
  const api = desktop()?.embeddedBrowser;
  if (typeof api?.getPageRestoreResults !== "function") {
    return { snapshot: saved, results, ownedElsewhereIds };
  }
  const persistedTabs = saved.tabs.filter(tab => typeof tab.browserStorageId === "string" && tab.browserStorageId.trim().length > 0);
  if (persistedTabs.length === 0) {
    return { snapshot: saved, results, ownedElsewhereIds };
  }
  const requests = persistedTabs.map(tab => ({
    browserStorageId: tab.browserStorageId!,
    browserTabId: tab.id,
    conversationId: owner,
  }));
  const rawResults = await api.getPageRestoreResults({ requests });
  if (!Array.isArray(rawResults) || rawResults.length !== requests.length) {
    return { snapshot: saved, results, ownedElsewhereIds };
  }
  const byTabId = new Map<string, BrowserPageRestoreResult>();
  for (let i = 0; i < persistedTabs.length; i += 1) {
    const tab = persistedTabs[i];
    const outcome = rawResults[i];
    if (!outcome) continue;
    results.set(tab.id, outcome);
    byTabId.set(tab.id, outcome);
  }
  let changed = false;
  const nextTabs = saved.tabs.map((tab) => {
    const outcome = byTabId.get(tab.id);
    if (!outcome) return tab;
    switch (outcome.status) {
      case "already-live": {
        changed = true;
        const liveUrl = outcome.snapshot.url === "about:blank" ? "" : (outcome.snapshot.url || tab.url);
        return {
          ...tab,
          url: liveUrl,
          draftUrl: tab.draftUrl !== tab.url ? tab.draftUrl : liveUrl,
          title: outcome.snapshot.title || tab.title,
          faviconUrl: outcome.snapshot.faviconUrl ?? tab.faviconUrl,
          browserStorageId: outcome.browserStorageId || tab.browserStorageId,
          isSuspended: false,
          sessionState: outcome.snapshot.sessionState ?? "live-detached",
          ...(liveUrl ? { committedUrl: liveUrl } : {}),
          canGoBack: outcome.snapshot.canGoBack,
          canGoForward: outcome.snapshot.canGoForward,
        };
      }
      case "snapshot-ready": {
        changed = true;
        const snap = outcome.snapshot;
        const snapUrl = snap.url === "about:blank" ? "" : (snap.url || tab.url);
        return {
          ...tab,
          url: snapUrl,
          draftUrl: tab.draftUrl !== tab.url ? tab.draftUrl : snapUrl,
          title: snap.title || tab.title,
          faviconUrl: snap.faviconUrl ?? tab.faviconUrl,
          browserStorageId: outcome.browserStorageId || tab.browserStorageId,
          isSuspended: true,
          sessionState: "suspended" as const,
          committedUrl: snap.committedUrl || snapUrl || tab.committedUrl,
          canGoBack: snap.canGoBack,
          canGoForward: snap.canGoForward,
          navigation: {
            currentIndex: snap.navigation.currentIndex,
            entries: snap.navigation.entries.map(item => ({ ...item })),
          },
        };
      }
      case "missing": {
        changed = true;
        const { browserStorageId: _dropId, navigation: _dropNav, committedUrl: _dropCommitted, ...rest } = tab;
        return {
          ...rest,
          isSuspended: false,
          sessionState: undefined,
        };
      }
      case "owned-by-another-window": {
        ownedElsewhereIds.add(tab.id);
        return tab;
      }
      default:
        return tab;
    }
  });
  if (ownedElsewhereIds.size > 0) ownedElsewhereByOwner.set(owner, new Set(ownedElsewhereIds));
  else ownedElsewhereByOwner.delete(owner);
  const nextSnapshot = changed ? { ...saved, tabs: nextTabs } : saved;
  if (changed) writeBrowserWorkbench(owner, nextSnapshot);
  return { snapshot: nextSnapshot, results, ownedElsewhereIds };
};

export const getOwnedElsewhereBrowserTabIds = (owner: string): ReadonlySet<string> =>
  ownedElsewhereByOwner.get(owner) ?? new Set<string>();

/** Restore a suspended or cold-persisted tab with its full Chromium navigationHistory stack. */
export const restoreBrowserWorkbenchTab = async (
  owner: string,
  tabId: string,
): Promise<{
  restored: boolean;
  superseded?: boolean;
  usedNavigationHistory?: boolean;
  alreadyLive?: boolean;
  browserStorageId?: string;
  target?: EmbeddedBrowserState;
  snapshot?: BrowserPageRestoredSnapshotSummary;
}> => {
  const api = desktop()?.embeddedBrowser;
  if (typeof api?.restoreTab !== "function") {
    return { restored: false };
  }
  const saved = readBrowserWorkbench(owner);
  const tab = saved?.tabs.find(item => item.id === tabId);
  const result = await api.restoreTab({
    id: tabId,
    conversationId: owner,
    ...(tab?.browserStorageId ? { browserStorageId: tab.browserStorageId } : {}),
  }) as {
    restored?: boolean;
    superseded?: boolean;
    usedNavigationHistory?: boolean;
    alreadyLive?: boolean;
    browserStorageId?: string;
    target?: EmbeddedBrowserState;
    snapshot?: BrowserPageRestoredSnapshotSummary;
  } | null;
  if (result?.restored) {
    if (result.target) {
      projectBrowserWorkbenchEvent({
        ...result.target,
        conversationId: owner,
        type: "restored",
        isSuspended: false,
      });
    } else {
      const snap = result.snapshot;
      projectBrowserWorkbenchEvent({
        id: tabId,
        conversationId: owner,
        type: "restored",
        url: snap?.url ?? tab?.url ?? "",
        title: snap?.title ?? tab?.title ?? "",
        faviconUrl: snap?.faviconUrl ?? tab?.faviconUrl,
        loading: false,
        canGoBack: snap?.canGoBack ?? tab?.canGoBack ?? false,
        canGoForward: snap?.canGoForward ?? tab?.canGoForward ?? false,
        browserStorageId: result.browserStorageId || tab?.browserStorageId,
        isSuspended: false,
        sessionState: "live-detached",
        snapshot: snap,
      });
    }
  }
  return { restored: Boolean(result?.restored), ...(result ?? {}) };
};

export interface BrowserTeardownAckResult {
  finalized: boolean;
  suspended?: boolean;
  cancelled?: boolean;
  reason?: string;
  browserStorageId?: string;
  snapshot?: BrowserPageRestoredSnapshotSummary;
}

const inFlightTeardownAcks = new Map<string, Promise<BrowserTeardownAckResult | null>>();

export const handleHostBrowserTeardownRequest = (
  payload: BrowserTeardownRequestPayload,
): Promise<BrowserTeardownAckResult | null> => {
  const tabId = payload?.browserTabId || payload?.id;
  if (!payload || !payload.teardownId || !tabId) {
    return Promise.resolve(null);
  }
  const existing = inFlightTeardownAcks.get(payload.teardownId);
  if (existing) return existing;
  const api = desktop()?.embeddedBrowser;
  if (typeof api?.acknowledgeTeardown !== "function") {
    return Promise.resolve(null);
  }
  const task = api.acknowledgeTeardown({
    id: payload.id || tabId,
    browserTabId: tabId,
    conversationId: payload.conversationId,
    teardownId: payload.teardownId,
    mountGeneration: payload.mountGeneration,
  }).then((ack) => {
    if (ack?.finalized && ack.suspended && payload.conversationId) {
      projectBrowserWorkbenchEvent({
        id: tabId,
        conversationId: payload.conversationId,
        type: "suspended",
        url: ack.snapshot?.url ?? "",
        title: ack.snapshot?.title ?? "",
        faviconUrl: ack.snapshot?.faviconUrl ?? undefined,
        loading: false,
        browserStorageId: ack.browserStorageId || payload.browserStorageId,
        isSuspended: true,
        sessionState: "suspended",
        canGoBack: Boolean(ack.snapshot?.canGoBack),
        canGoForward: Boolean(ack.snapshot?.canGoForward),
        snapshot: ack.snapshot,
      });
    }
    return ack ?? null;
  }).catch((error) => {
    console.warn("[browser-workbench] teardown ack failed", error);
    return null;
  }).finally(() => {
    inFlightTeardownAcks.delete(payload.teardownId);
  });
  inFlightTeardownAcks.set(payload.teardownId, task);
  return task;
};

/**
 * Subscribe to host-initiated renderer budget teardown requests (`minicode:embeddedBrowser:teardownRequest`)
 * and lifecycle events (`suspended`/`restored`), acknowledging teardown with generation checks and
 * projecting suspended page snapshots into the workbench store.
 */
export const startBrowserTabLifecycleBridge = (): (() => void) => {
  const api = desktop()?.embeddedBrowser;
  if (!api) return () => {};
  const cleanups: Array<() => void> = [];
  if (typeof api.onTeardownRequest === "function") {
    const offTeardown = api.onTeardownRequest((payload: BrowserTeardownRequestPayload) => {
      void handleHostBrowserTeardownRequest(payload);
    });
    if (typeof offTeardown === "function") cleanups.push(offTeardown);
  }
  if (typeof api.onEvent === "function") {
    const offEvents = api.onEvent((event: EmbeddedBrowserState) => {
      if (event && (event.type === "suspended" || event.type === "restored")) {
        projectBrowserWorkbenchEvent(event);
      }
    });
    if (typeof offEvents === "function") cleanups.push(offEvents);
  }
  return () => {
    for (const fn of cleanups) {
      try { fn(); } catch {}
    }
  };
};

/** Manual browser pages follow the draft only after its real Agent resource exists. */
export const transferDraftBrowserWorkbench = async (draftId: string, conversationId: string): Promise<void> => {
  const fromOwner = draftBrowserOwnerId(draftId);
  const saved = readBrowserWorkbench(fromOwner);
  if (!saved) return;
  const native = desktop();
  const closedPages = new Set<string>();
  transferringClosedPages.set(conversationId, closedPages);
  try {
    if (native) await native.embeddedBrowser.transferOwner({ fromOwner, toOwner: conversationId });
  } finally {
    transferringClosedPages.delete(conversationId);
  }
  transferredOwners.set(fromOwner, conversationId);
  const latest = readBrowserWorkbench(fromOwner)!;
  const target = readBrowserWorkbench(conversationId);
  const existing = new Map(target?.tabs.map(tab => [tab.id, tab]));
  const sourceIds = new Set(latest.tabs.map(tab => tab.id));
  const tabs = [...latest.tabs.filter(tab => !closedPages.has(tab.id)).map(tab => ({ ...tab, ...existing.get(tab.id),
      draftUrl: tab.draftUrl !== tab.url ? tab.draftUrl : existing.get(tab.id)?.draftUrl ?? tab.draftUrl })),
      ...(target?.tabs ?? []).filter(tab => !sourceIds.has(tab.id))];
  writeBrowserWorkbench(conversationId, { ...latest, tabs,
    activeId: tabs.some(tab => tab.id === latest.activeId) ? latest.activeId : tabs.at(-1)?.id ?? "" });
  localStorage.removeItem(storageKey(fromOwner));
};

export interface BrowserMediaActivityEntry {
  tabId: string;
  conversationId: string;
  title: string;
  url: string;
  audible: boolean;
  muted: boolean;
  mediaCapture: boolean;
}

const activeBrowserMediaByOwner = new Map<string, BrowserMediaActivityEntry[]>();
const browserMediaListeners = new Set<() => void>();

export function getGlobalBrowserMediaActivities(): BrowserMediaActivityEntry[] {
  return [...activeBrowserMediaByOwner.values()].flat();
}

export function subscribeGlobalBrowserMediaActivities(listener: () => void): () => void {
  browserMediaListeners.add(listener);
  return () => { browserMediaListeners.delete(listener); };
}

export function publishBrowserMediaActivity(owner: string, entries: BrowserMediaActivityEntry[]): void {
  if (entries.length === 0) activeBrowserMediaByOwner.delete(owner);
  else activeBrowserMediaByOwner.set(owner, entries);
  for (const listener of browserMediaListeners) listener();
}
