"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { atomicWriteTextSync, readJsonFileWithRecovery } = require("./utils");

const DEFAULT_DETACHED_LIVE_TAB_BUDGET = 32;
const WORKING_SET_SELECTED_PROTECTION_MS = 30 * 60 * 1000; // 18e5 (30 minutes)
const MAX_SNAPSHOT_NAVIGATION_ENTRIES = 500;
const SNAPSHOT_RUNTIME = "electron-webview";

function candidateRankOrder(rank) {
  switch (rank) {
    case "inactive-secondary":
      return 0;
    case "inactive-selected":
      return 1;
    case "current-thread-secondary":
      return 2;
    default:
      return 3;
  }
}

function makeSingleEntryNavigation(title, url) {
  const cleanUrl = typeof url === "string" ? url.trim() : "";
  if (!cleanUrl) return { currentIndex: null, entries: [] };
  return {
    currentIndex: 0,
    entries: [{ title: typeof title === "string" ? title : "", url: cleanUrl }],
  };
}

function hasRestorableNavigationHistory(snapshot) {
  const nav = snapshot?.navigation ?? null;
  if (!nav || !Array.isArray(nav.entries) || nav.entries.length === 0) return false;
  const idx = nav.currentIndex;
  if (!Number.isInteger(idx) || idx < 0 || idx >= nav.entries.length) return false;
  return nav.entries.length > 1 || idx !== 0 || nav.entries.some(item => item?.pageState != null);
}

function sanitizeNavigationEntries(entries, currentIndex, { errorUrlPrefix = "data:text/html" } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { currentIndex: null, entries: [] };
  }
  // Keep the selected document, even beyond the snapshot limit. Count valid
  // predecessors against the original index, never an already shifted one.
  const selected = Number.isInteger(currentIndex) ? Math.min(Math.max(0, currentIndex), entries.length - 1) : entries.length - 1;
  const start = Math.max(0, Math.min(entries.length - MAX_SNAPSHOT_NAVIGATION_ENTRIES,
    selected - Math.floor(MAX_SNAPSHOT_NAVIGATION_ENTRIES / 2)));
  const end = Math.min(start + MAX_SNAPSHOT_NAVIGATION_ENTRIES, entries.length);
  let nextIndex = 0;
  const filtered = [];
  for (let i = start; i < end; i += 1) {
    const raw = entries[i];
    const url = typeof raw?.url === "string" ? raw.url.trim() : "";
    if (!url || (errorUrlPrefix && url.startsWith(errorUrlPrefix))) continue;
    if (i < selected) nextIndex += 1;
    const item = {
      url,
      title: typeof raw?.title === "string" ? raw.title : "",
    };
    if (typeof raw?.pageState === "string" && raw.pageState.length > 0) {
      item.pageState = raw.pageState;
    }
    filtered.push(item);
  }
  if (filtered.length === 0) {
    return { currentIndex: null, entries: [] };
  }
  nextIndex = Math.min(Math.max(0, nextIndex), filtered.length - 1);
  return { currentIndex: nextIndex, entries: filtered };
}

function capturePageSnapshot(entry) {
  if (!entry) return null;
  if (entry.isColdRestore && entry.serializedPageState) {
    return entry.serializedPageState;
  }
  const webContents = entry.view?.webContents ?? null;
  if (!webContents || webContents.isDestroyed?.()) {
    return entry.serializedPageState ?? null;
  }
  const liveUrl = typeof webContents.getURL === "function" ? String(webContents.getURL() || "").trim() : "";
  const url = entry.loadError?.failedUrl || liveUrl || entry.url || "";
  const title = (typeof webContents.getTitle === "function" ? String(webContents.getTitle() || "").trim() : "")
    || entry.title
    || "";
  const history = webContents.navigationHistory;
  let navigation = makeSingleEntryNavigation(title, url);
  if (
    url.length > 0
    && !webContents.isLoading?.()
    && history
    && typeof history.getAllEntries === "function"
    && typeof history.getActiveIndex === "function"
  ) {
    try {
      const rawEntries = history.getAllEntries();
      if (Array.isArray(rawEntries) && rawEntries.length > 0) {
        const mapped = rawEntries.map((item) => {
          const itemUrl = typeof item?.url === "string" ? item.url : "";
          const isFailed = entry.loadError?.failedUrl && (itemUrl === entry.loadError.pageUrl || itemUrl === entry.loadError.failedUrl);
          if (isFailed) {
            return {
              title: entry.loadError.title || item?.title || "",
              url: entry.loadError.failedUrl,
            };
          }
          const out = {
            title: typeof item?.title === "string" ? item.title : "",
            url: itemUrl,
          };
          if (typeof item?.pageState === "string" && item.pageState.length > 0) {
            out.pageState = item.pageState;
          }
          return out;
        });
        const sanitized = sanitizeNavigationEntries(mapped, history.getActiveIndex());
        if (sanitized.entries.length > 0) {
          navigation = sanitized;
        }
      }
    } catch {
      // Fall back to single entry navigation when navigationHistory APIs are unavailable.
    }
  }
  const candidate = {
    runtime: SNAPSHOT_RUNTIME,
    faviconUrl: entry.faviconUrl || null,
    navigation,
    title,
    url,
    updatedAt: Date.now(),
  };
  const previous = entry.serializedPageState ?? null;
  if (!hasRestorableNavigationHistory(candidate) && previous && hasRestorableNavigationHistory(previous)) {
    return previous;
  }
  return candidate;
}

function buildRestoredSnapshotSummary(storedSnapshot, { isSuspended = true } = {}) {
  const nav = storedSnapshot?.navigation || { currentIndex: null, entries: [] };
  const idx = Number.isInteger(nav.currentIndex) ? nav.currentIndex : -1;
  const entries = Array.isArray(nav.entries) ? nav.entries : [];
  return {
    url: storedSnapshot?.url || entries[idx]?.url || "",
    committedUrl: idx >= 0 && idx < entries.length ? (entries[idx]?.url ?? "") : "",
    title: storedSnapshot?.title || entries[idx]?.title || "新标签页",
    faviconUrl: storedSnapshot?.faviconUrl ?? null,
    canGoBack: idx > 0,
    canGoForward: idx >= 0 && idx < entries.length - 1,
    isSuspended: Boolean(isSuspended),
    tabType: "web",
    navigation: {
      currentIndex: nav.currentIndex,
      entries: entries.map(e => ({ ...e })),
    },
  };
}

async function restoreNavigationHistoryToWebContents(webContents, snapshot, { isSuperseded = () => false } = {}) {
  if (!webContents || webContents.isDestroyed?.()) return { restored: false, usedNavigationHistory: false };
  const nav = snapshot?.navigation;
  if (!nav || !Array.isArray(nav.entries) || nav.entries.length === 0) {
    return { restored: false, usedNavigationHistory: false };
  }
  const index = Number.isInteger(nav.currentIndex)
    ? Math.min(Math.max(0, nav.currentIndex), nav.entries.length - 1)
    : nav.entries.length - 1;
  const history = webContents.navigationHistory;
  if (history && typeof history.restore === "function") {
    try {
      await history.restore({
        entries: nav.entries.map(item => ({
          url: item.url,
          title: item.title || "",
          ...(typeof item.pageState === "string" ? { pageState: item.pageState } : {}),
        })),
        index,
      });
      if (isSuperseded() || webContents.isDestroyed?.()) {
        return { restored: false, superseded: true, usedNavigationHistory: true };
      }
      return { restored: true, usedNavigationHistory: true };
    } catch (error) {
      return { restored: false, usedNavigationHistory: true, error };
    }
  }
  const targetUrl = nav.entries[index]?.url || snapshot?.url || "";
  if (targetUrl && typeof webContents.loadURL === "function") {
    try {
      await webContents.loadURL(targetUrl);
      if (isSuperseded() || webContents.isDestroyed?.()) {
        return { restored: false, superseded: true, usedNavigationHistory: false };
      }
      return { restored: true, usedNavigationHistory: false };
    } catch (error) {
      return { restored: false, usedNavigationHistory: false, error };
    }
  }
  return { restored: false, usedNavigationHistory: false };
}

class BrowserPageSnapshotStore {
  constructor({ filePath = "", logger = () => {} } = {}) {
    this.filePath = typeof filePath === "string" ? filePath : "";
    this.logger = typeof logger === "function" ? logger : () => {};
    this.records = new Map(); // browserStorageId -> { browserStorageId, browserTabId, conversationId, snapshot }
    this.enabledStorageIds = new Set();
    this.deletedStorageIds = new Set();
    this.dirty = false;
    this.loaded = false;
  }

  configure({ filePath = "", logger = null } = {}) {
    if (typeof logger === "function") this.logger = logger;
    if (typeof filePath === "string" && filePath !== this.filePath) {
      this.filePath = filePath;
      this.loaded = false;
      this.records.clear();
      this.enabledStorageIds.clear();
      this.deletedStorageIds.clear();
      this.dirty = false;
    }
  }

  ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    const { value } = readJsonFileWithRecovery(this.filePath, {
      fallback: () => ({ version: 1, pages: {} }),
      validate: (parsed) => Boolean(parsed && typeof parsed === "object" && parsed.pages && typeof parsed.pages === "object"),
      logger: this.logger,
    });
    for (const [storageId, raw] of Object.entries(value.pages || {})) {
      if (!raw || typeof raw !== "object" || !raw.snapshot) continue;
      this.records.set(storageId, {
        browserStorageId: storageId,
        browserTabId: String(raw.browserTabId || ""),
        conversationId: String(raw.conversationId || ""),
        snapshot: raw.snapshot,
      });
    }
  }

  hasDurableStorageIdentity(browserStorageId) {
    return typeof browserStorageId === "string" && browserStorageId.trim().length > 0;
  }

  isDurableStorageIdentityOwnedBy({ browserStorageId, browserTabId, conversationId } = {}) {
    this.ensureLoaded();
    if (!this.hasDurableStorageIdentity(browserStorageId)) return false;
    const existing = this.records.get(browserStorageId);
    if (!existing) return false;
    if (existing.browserTabId && browserTabId && existing.browserTabId !== browserTabId) return false;
    if (existing.conversationId && conversationId && existing.conversationId !== conversationId) return false;
    return true;
  }

  enablePersistence({ browserStorageId } = {}) {
    if (!this.hasDurableStorageIdentity(browserStorageId)) return false;
    this.deletedStorageIds.delete(browserStorageId);
    this.enabledStorageIds.add(browserStorageId);
    return true;
  }

  get({ browserStorageId } = {}) {
    this.ensureLoaded();
    if (!this.hasDurableStorageIdentity(browserStorageId)) return null;
    return this.records.get(browserStorageId)?.snapshot ?? null;
  }

  set({ browserStorageId, browserTabId, conversationId }, snapshot) {
    this.ensureLoaded();
    if (!this.hasDurableStorageIdentity(browserStorageId) || !snapshot) return false;
    this.records.set(browserStorageId, {
      browserStorageId,
      browserTabId: String(browserTabId || ""),
      conversationId: String(conversationId || ""),
      snapshot,
    });
    this.enabledStorageIds.add(browserStorageId);
    this.dirty = true;
    return true;
  }

  persistCurrent(entry) {
    if (!entry) return null;
    const storageId = entry.browserStorageId;
    if (storageId && this.deletedStorageIds.has(storageId)) return null;
    const snapshot = capturePageSnapshot(entry);
    entry.serializedPageState = snapshot;
    if (this.hasDurableStorageIdentity(storageId) && snapshot) {
      this.set(
        {
          browserStorageId: storageId,
          browserTabId: entry.id,
          conversationId: entry.conversationId,
        },
        snapshot,
      );
    }
    return snapshot;
  }

  persistCurrentAndFlush(entry) {
    const snapshot = this.persistCurrent(entry);
    this.flush();
    return snapshot;
  }

  deleteClosedPageAndFlush(entry) {
    if (!entry) return false;
    const storageId = entry.browserStorageId;
    if (!this.hasDurableStorageIdentity(storageId)) return false;
    this.ensureLoaded();
    const existed = this.records.delete(storageId);
    this.enabledStorageIds.delete(storageId);
    this.deletedStorageIds.add(storageId);
    if (existed) {
      this.dirty = true;
      this.flush();
    }
    return existed;
  }

  deleteConversationAndFlush(conversationId) {
    if (!conversationId) return 0;
    this.ensureLoaded();
    let removed = 0;
    for (const [storageId, record] of Array.from(this.records.entries())) {
      if (record.conversationId === conversationId) {
        this.records.delete(storageId);
        this.enabledStorageIds.delete(storageId);
        this.deletedStorageIds.add(storageId);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.dirty = true;
      this.flush();
    }
    return removed;
  }

  reassociateAndFlush(entry) {
    if (!entry || !this.hasDurableStorageIdentity(entry.browserStorageId)) return false;
    this.ensureLoaded();
    const record = this.records.get(entry.browserStorageId);
    if (!record) return false;
    record.browserTabId = String(entry.id || record.browserTabId);
    record.conversationId = String(entry.conversationId || record.conversationId);
    this.dirty = true;
    this.flush();
    return true;
  }

  flush() {
    if (!this.dirty || !this.filePath) {
      this.dirty = false;
      return false;
    }
    try {
      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true });
      const pages = {};
      for (const [storageId, record] of this.records.entries()) {
        pages[storageId] = record;
      }
      atomicWriteTextSync(this.filePath, `${JSON.stringify({ version: 1, pages }, null, 2)}\n`);
      this.dirty = false;
      return true;
    } catch (error) {
      this.logger(`[desktop] failed to flush browser page snapshots: ${error?.message || error}`);
      return false;
    }
  }

  clearInMemory() {
    this.records.clear();
    this.enabledStorageIds.clear();
    this.deletedStorageIds.clear();
    this.dirty = false;
    this.loaded = false;
  }
}

class BrowserTabBudgetController {
  constructor({
    budget = DEFAULT_DETACHED_LIVE_TAB_BUDGET,
    workingSetProtectionMs = WORKING_SET_SELECTED_PROTECTION_MS,
    now = () => Date.now(),
    getWindowEntries = () => [],
    getActiveTabForWindow = () => ({ conversationId: null, tabId: null }),
    hasActiveDownload = () => false,
    isNavigationPending = () => false,
    onSuspendCandidate = () => {},
    onBudgetEvent = () => {},
  } = {}) {
    this.budget = Number.isInteger(budget) && budget >= 0 ? budget : DEFAULT_DETACHED_LIVE_TAB_BUDGET;
    this.workingSetProtectionMs = Number.isFinite(workingSetProtectionMs) && workingSetProtectionMs >= 0
      ? workingSetProtectionMs
      : WORKING_SET_SELECTED_PROTECTION_MS;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.getWindowEntries = getWindowEntries;
    this.getActiveTabForWindow = getActiveTabForWindow;
    this.hasActiveDownload = hasActiveDownload;
    this.isNavigationPending = isNavigationPending;
    this.onSuspendCandidate = onSuspendCandidate;
    this.onBudgetEvent = onBudgetEvent;

    this.tabActivitySequence = 0;
    this.lastTabActivityTime = 0;
    this.activeConversationByWindow = new Map();
    this.selectedTabsByWindow = new Map(); // windowInstanceId -> Map(conversationId -> { browserTabId, selectedAt })
    this.workingSetExpiryTimersByWindow = new Map();
  }

  configure(options = {}) {
    if (Number.isInteger(options.budget) && options.budget >= 0) this.budget = options.budget;
    if (Number.isFinite(options.workingSetProtectionMs) && options.workingSetProtectionMs >= 0) {
      this.workingSetProtectionMs = options.workingSetProtectionMs;
    }
    if (typeof options.now === "function") this.now = options.now;
  }

  updateTabActivity(entry) {
    if (!entry) return;
    this.tabActivitySequence += 1;
    this.lastTabActivityTime = Math.max(this.now(), this.lastTabActivityTime + 1);
    entry.lastTabActivitySequence = this.tabActivitySequence;
    entry.lastTabActivityTime = this.lastTabActivityTime;
  }

  markTabSelected(windowInstanceId, entry) {
    if (!windowInstanceId || !entry) return;
    this.updateTabActivity(entry);
    const ts = this.now();
    let perConv = this.selectedTabsByWindow.get(windowInstanceId);
    if (!perConv) {
      perConv = new Map();
      this.selectedTabsByWindow.set(windowInstanceId, perConv);
    }
    // Codex parity: refreshing the previously active conversation's selectedAt when switching away
    const prevConversationId = this.activeConversationByWindow.get(windowInstanceId);
    if (prevConversationId != null && prevConversationId !== entry.conversationId) {
      const prevSelected = perConv.get(prevConversationId);
      if (prevSelected) prevSelected.selectedAt = ts;
    }
    perConv.set(entry.conversationId, { browserTabId: entry.id, selectedAt: ts });
    this.activeConversationByWindow.set(windowInstanceId, entry.conversationId);
  }

  getSelectedTab(windowInstanceId, conversationId) {
    return this.selectedTabsByWindow.get(windowInstanceId)?.get(conversationId) ?? null;
  }

  getCandidateRank(windowInstanceId, entry) {
    const active = this.getActiveTabForWindow(windowInstanceId) || {};
    if (active.tabId != null && active.conversationId === entry.conversationId) {
      return "current-thread-secondary";
    }
    const selected = this.getSelectedTab(windowInstanceId, entry.conversationId);
    if (selected?.browserTabId === entry.id) {
      return "inactive-selected";
    }
    return "inactive-secondary";
  }

  getProtection(windowInstanceId, entry, currentTime = this.now()) {
    const active = this.getActiveTabForWindow(windowInstanceId) || {};
    const activeTab = active.conversationId === entry.conversationId && active.tabId === entry.id;
    const selected = this.getSelectedTab(windowInstanceId, entry.conversationId);
    const workingSetSelected = !activeTab
      && selected?.browserTabId === entry.id
      && (currentTime - selected.selectedAt) < this.workingSetProtectionMs;
    const webContents = entry.view?.webContents ?? null;
    const isAudible = entry.isAudible === true || webContents?.isCurrentlyAudible?.() === true;
    const isCapturingUserMedia = entry.isCapturingUserMedia === true || webContents?.isCapturingUserMedia?.() === true;
    const isLoading = entry.isLoading === true
      || webContents?.isLoading?.() === true
      || webContents?.isLoadingMainFrame?.() === true
      || Boolean(this.isNavigationPending(entry));
    const isBrowserUseActive = entry.isBrowserUseActive === true
      || (entry.agentControls instanceof Map && entry.agentControls.size > 0)
      || (entry.agentControls instanceof Set && entry.agentControls.size > 0);
    const isTabCaptureActive = entry.isTabCaptureActive === true
      || webContents?.isBeingCaptured?.() === true
      || (entry.captureWaiters instanceof Set && entry.captureWaiters.size > 0);
    const isRestoring = entry.isRestoring === true;
    const activeDownload = Boolean(this.hasActiveDownload(entry));

    const isProtected = Boolean(
      activeTab
      || workingSetSelected
      || entry.presented === true
      || isBrowserUseActive
      || isTabCaptureActive
      || isAudible
      || isCapturingUserMedia
      || isLoading
      || isRestoring
      || activeDownload,
    );
    return {
      activeTab,
      workingSetSelected,
      protected: isProtected,
      reasons: {
        activeTab,
        workingSetSelected,
        presented: entry.presented === true,
        isBrowserUseActive,
        isTabCaptureActive,
        isAudible,
        isCapturingUserMedia,
        isLoading,
        isRestoring,
        activeDownload,
      },
    };
  }

  isTabProtectedFromSuspension(windowInstanceId, entry) {
    return this.getProtection(windowInstanceId, entry, this.now()).protected;
  }

  clearWorkingSetExpiryTimer(windowInstanceId) {
    const timer = this.workingSetExpiryTimersByWindow.get(windowInstanceId);
    if (timer) {
      clearTimeout(timer);
      this.workingSetExpiryTimersByWindow.delete(windowInstanceId);
    }
  }

  scheduleWorkingSetExpiry(windowInstanceId, detachedEntries, currentTime) {
    let earliestExpiry = Infinity;
    for (const entry of detachedEntries) {
      if (!this.getProtection(windowInstanceId, entry, currentTime).workingSetSelected) continue;
      const selected = this.getSelectedTab(windowInstanceId, entry.conversationId);
      if (selected) {
        earliestExpiry = Math.min(earliestExpiry, selected.selectedAt + this.workingSetProtectionMs);
      }
    }
    if (!Number.isFinite(earliestExpiry)) return false;
    const delay = Math.max(0, earliestExpiry - currentTime);
    const timer = setTimeout(() => {
      this.workingSetExpiryTimersByWindow.delete(windowInstanceId);
      this.enforceDetachedPageBudget(windowInstanceId);
    }, delay);
    timer.unref?.();
    this.workingSetExpiryTimersByWindow.set(windowInstanceId, timer);
    return true;
  }

  enforceDetachedPageBudget(windowInstanceId) {
    if (!windowInstanceId) return null;
    this.clearWorkingSetExpiryTimer(windowInstanceId);
    const allEntries = Array.from(this.getWindowEntries(windowInstanceId) || []);
    const liveDetached = allEntries.filter(
      (entry) => entry.sessionState === "live-detached"
        && entry.view?.webContents != null
        && !entry.view.webContents.isDestroyed?.(),
    );
    if (liveDetached.length <= this.budget) return null;
    // Defer when any tab in the window is restoring or already has a suspension teardown in flight
    if (allEntries.some((entry) => entry.isRestoring === true || entry.pendingTeardown?.reason === "suspended")) {
      return null;
    }
    const currentTime = this.now();
    const eligible = liveDetached
      .filter((entry) => entry.pendingTeardown == null && !this.getProtection(windowInstanceId, entry, currentTime).protected)
      .sort((a, b) => (
        candidateRankOrder(this.getCandidateRank(windowInstanceId, a))
          - candidateRankOrder(this.getCandidateRank(windowInstanceId, b))
        || (a.lastTabActivitySequence ?? 0) - (b.lastTabActivitySequence ?? 0)
        || String(a.id).localeCompare(String(b.id))
      ));
    const chosen = eligible[0] ?? null;
    if (!chosen) {
      this.scheduleWorkingSetExpiry(windowInstanceId, liveDetached, currentTime);
      return null;
    }
    const rank = this.getCandidateRank(windowInstanceId, chosen);
    let activeTabProtectedCount = 0;
    let workingSetSelectedProtectedCount = 0;
    for (const item of liveDetached) {
      const p = this.getProtection(windowInstanceId, item, currentTime);
      if (p.activeTab) activeTabProtectedCount += 1;
      if (p.workingSetSelected) workingSetSelectedProtectedCount += 1;
    }
    this.onBudgetEvent({
      kind: "browser-tab-budget-suspension-selected",
      windowInstanceId,
      entry: chosen,
      budget: this.budget,
      candidateRank: rank,
      liveDetachedRendererCount: liveDetached.length,
      activeTabProtectedCount,
      workingSetSelectedProtectedCount,
    });
    this.onSuspendCandidate(windowInstanceId, chosen, { rank, liveDetachedRendererCount: liveDetached.length });
    return chosen;
  }

  handleWindowClosed(windowInstanceId) {
    this.clearWorkingSetExpiryTimer(windowInstanceId);
    this.activeConversationByWindow.delete(windowInstanceId);
    this.selectedTabsByWindow.delete(windowInstanceId);
  }

  dispose() {
    for (const timer of this.workingSetExpiryTimersByWindow.values()) {
      clearTimeout(timer);
    }
    this.workingSetExpiryTimersByWindow.clear();
    this.activeConversationByWindow.clear();
    this.selectedTabsByWindow.clear();
  }
}

function computeEntrySessionState(entry) {
  if (!entry) return "cold";
  const wc = entry.view?.webContents ?? null;
  const live = Boolean(wc && !wc.isDestroyed?.());
  if (!entry.view) {
    return entry.isSuspended ? "suspended" : "cold";
  }
  if (entry.pendingTeardown) {
    return entry.sessionState || (entry.presented ? "live-attached" : "live-detached");
  }
  if (entry.isSuspended) return "suspended";
  if (live) return entry.presented ? "live-attached" : "live-detached";
  return "cold";
}

function generateBrowserStorageId() {
  return `bst_${randomUUID()}`;
}

module.exports = {
  DEFAULT_DETACHED_LIVE_TAB_BUDGET,
  WORKING_SET_SELECTED_PROTECTION_MS,
  MAX_SNAPSHOT_NAVIGATION_ENTRIES,
  candidateRankOrder,
  makeSingleEntryNavigation,
  hasRestorableNavigationHistory,
  sanitizeNavigationEntries,
  capturePageSnapshot,
  buildRestoredSnapshotSummary,
  restoreNavigationHistoryToWebContents,
  BrowserPageSnapshotStore,
  BrowserTabBudgetController,
  computeEntrySessionState,
  generateBrowserStorageId,
};
