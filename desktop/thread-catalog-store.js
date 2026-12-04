"use strict";

/**
 * Worker-backed cross-host thread catalog and cold-start sidebar bootstrap store
 * (Codex parity: sqlite-writer.js persistent worker + preload getInitialSidebarBootstrap).
 *
 * All SQLite opens, migrations, corruption recovery, and writes run off the Electron
 * main thread inside `thread-catalog-worker.js`. Synchronous sidebar bootstrap reads
 * serve an in-memory snapshot kept warm by the worker so the main event loop never
 * executes blocking SQLite writes.
 */

const fs = require("node:fs");
const path = require("node:path");
const { Worker } = require("node:worker_threads");
const {
  BUSY_TIMEOUT_MS,
  LATEST_SCHEMA_VERSION,
  SCHEMA_MIGRATIONS,
  stripMarkdownSnippet,
} = require("./thread-catalog-worker");

function resolveCatalogWorkerPath() {
  const basePath = path.join(__dirname, "thread-catalog-worker.js");
  const asarSegment = `${path.sep}app.asar${path.sep}`;
  if (basePath.includes(asarSegment)) {
    const unpackedPath = basePath.replace(asarSegment, `${path.sep}app.asar.unpacked${path.sep}`);
    if (fs.existsSync(unpackedPath)) return unpackedPath;
  }
  return basePath;
}

function createThreadCatalogStore({
  userData,
  appVersion = "",
  busyTimeoutMs = BUSY_TIMEOUT_MS,
  journalMode = "WAL",
  requestTimeoutMs = 10_000,
  logger = () => {},
} = {}) {
  const dbPath = path.join(userData, "thread-catalog.sqlite");
  let worker = null;
  let nextRequestId = 1;
  let closed = false;
  let bootstrapCache = { hosts: [], threads: [], dbPath };
  let initPromise = null;
  const pending = new Map();

  function rejectAllPending(error) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  }

  function ensureWorker() {
    if (closed) {
      throw new Error("Thread catalog store is closed.");
    }
    if (worker) return worker;
    const workerPath = resolveCatalogWorkerPath();
    const instance = new Worker(workerPath, {
      workerData: { dbPath, appVersion, busyTimeoutMs, journalMode },
    });
    instance.unref?.();
    instance.on("message", (message) => {
      if (!message || typeof message !== "object") return;
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.ok) {
        entry.resolve(message.result);
      } else {
        const err = new Error(message.error || "Thread catalog worker operation failed");
        if (message.code) err.code = message.code;
        entry.reject(err);
      }
    });
    instance.on("error", (error) => {
      logger(`[thread-catalog] worker error: ${error?.message || String(error)}`);
      if (worker === instance) {
        worker = null;
        initPromise = null;
      }
      rejectAllPending(error);
    });
    instance.on("exit", (code) => {
      if (worker === instance) {
        worker = null;
        initPromise = null;
      }
      if (pending.size > 0) {
        rejectAllPending(new Error(`Thread catalog worker exited unexpectedly (code ${code})`));
      }
    });
    worker = instance;
    return worker;
  }

  function callWorker(op, payload = {}, timeoutMs = requestTimeoutMs) {
    return new Promise((resolve, reject) => {
      let instance;
      try {
        instance = ensureWorker();
      } catch (error) {
        reject(error);
        return;
      }
      const id = nextRequestId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Thread catalog worker op "${op}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try {
        instance.postMessage({ id, op, payload });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }

  async function refreshBootstrapCache(limit = 120) {
    try {
      const snapshot = await callWorker("getBootstrap", { limit });
      if (snapshot && Array.isArray(snapshot.hosts) && Array.isArray(snapshot.threads)) {
        bootstrapCache = snapshot;
      }
      return bootstrapCache;
    } catch (error) {
      logger(`[thread-catalog] bootstrap refresh failed: ${error?.message || String(error)}`);
      return bootstrapCache;
    }
  }

  function ready() {
    if (closed) return Promise.reject(new Error("Thread catalog store is closed."));
    if (!initPromise) {
      initPromise = callWorker("init", {})
        .then(async (status) => {
          if (status?.recoveredFromCorruption) {
            logger(`[thread-catalog] recovered corrupt sqlite database; quarantined at ${status.quarantinedPath}`);
          }
          await refreshBootstrapCache();
          return status;
        })
        .catch((error) => {
          initPromise = null;
          throw error;
        });
    }
    return initPromise;
  }

  async function getStatus() {
    return callWorker("getStatus", {});
  }

  async function upsertHost({ hostId = "local", hostKind = "local", displayName = "Local" } = {}) {
    const result = await callWorker("upsertHost", { hostId, hostKind, displayName });
    void refreshBootstrapCache();
    return result;
  }

  async function upsertThreads(hostId, entries = [], { hostKind = "local", displayName, syncWatermark } = {}) {
    if (!Array.isArray(entries)) return 0;
    const result = await callWorker("upsertThreads", {
      hostId: String(hostId || "local"),
      entries,
      hostKind,
      displayName,
      syncWatermark,
    });
    await refreshBootstrapCache();
    return Number(result?.upserted || 0);
  }

  async function upsertTurnSummary({ hostId = "local", threadId, turnId, summaryText } = {}) {
    if (!threadId || !turnId) return false;
    return Boolean(await callWorker("upsertTurnSummary", { hostId, threadId, turnId, summaryText }));
  }

  async function removeThread(hostId, threadId) {
    const payload = typeof hostId === "object" && hostId !== null
      ? hostId
      : { hostId: String(hostId || "local"), threadId: String(threadId || "") };
    const result = await callWorker("removeThread", payload);
    await refreshBootstrapCache();
    return Number(result?.removed || 0);
  }

  async function getSyncState(hostId = "local") {
    return callWorker("getSyncState", { hostId: String(hostId || "local") });
  }

  async function upsertActiveTurn(payload = {}) {
    return Boolean(await callWorker("upsertActiveTurn", payload));
  }

  async function clearActiveTurn(payload = {}) {
    return Boolean(await callWorker("clearActiveTurn", payload));
  }

  async function listCatalog(options = {}) {
    return callWorker("listCatalog", options || {});
  }

  function getInitialSidebarBootstrap({ limit = 120 } = {}) {
    if (!closed && !initPromise) {
      void ready().catch(() => {});
    }
    return {
      hosts: bootstrapCache.hosts.slice(),
      threads: bootstrapCache.threads.slice(0, Math.max(1, Math.min(Number(limit) || 120, 1000))),
      dbPath,
    };
  }

  async function getInitialSidebarBootstrapAsync({ limit = 120 } = {}) {
    return refreshBootstrapCache(limit);
  }

  async function syncFromBackend({
    apiBaseUrl,
    runtimeToken = "",
    hostId = "local",
    hostKind = "local",
    displayName = "Local",
    fetchImpl = globalThis.fetch,
    timeoutMs = 5_000,
  } = {}) {
    if (!apiBaseUrl || typeof fetchImpl !== "function") return { upserted: 0, skipped: true };
    const normalizedBase = String(apiBaseUrl).replace(/\/+$/, "");
    const headers = { Accept: "application/json" };
    if (runtimeToken) headers["X-MiniCode-Token"] = runtimeToken;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    timer?.unref?.();
    try {
      const response = await fetchImpl(`${normalizedBase}/api/conversations`, {
        method: "GET",
        headers,
        signal: controller?.signal,
      });
      if (!response || !response.ok) {
        return { upserted: 0, status: response?.status || 0 };
      }
      const data = await response.json();
      const rawItems = Array.isArray(data)
        ? data
        : Array.isArray(data?.conversations)
          ? data.conversations
          : Array.isArray(data?.items)
            ? data.items
            : [];
      const entries = rawItems
        .filter((item) => item && typeof item === "object")
        .map((item) => ({
          threadId: item.id || item.conversation_id || item.conversationId || item.thread_id || item.threadId,
          title: item.title || item.name || "",
          preview: item.preview || item.last_message || item.lastMessage || "",
          workspaceRoot: item.workspace_root || item.workspaceRoot || item.cwd || "",
          projectId: item.project_id || item.projectId || "",
          branch: item.branch || item.git_branch || "",
          updatedAt: item.updated_at || item.updatedAt,
          createdAt: item.created_at || item.createdAt,
          archived: Boolean(item.archived),
          pinned: Boolean(item.pinned),
          unread: Boolean(item.unread),
          metadata: item.metadata && typeof item.metadata === "object" ? item.metadata : {},
        }))
        .filter((item) => item.threadId);
      const upserted = await upsertThreads(hostId, entries, { hostKind, displayName });
      return { upserted, fetched: entries.length };
    } catch (error) {
      logger(`[thread-catalog] backend sync skipped (${hostId}): ${error?.message || String(error)}`);
      return { upserted: 0, error: error?.message || String(error) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    const activeWorker = worker;
    worker = null;
    initPromise = null;
    if (!activeWorker) {
      rejectAllPending(new Error("Thread catalog store closed."));
      return;
    }
    try {
      await new Promise((resolve) => {
        const id = nextRequestId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve();
        }, 1500);
        timer.unref?.();
        pending.set(id, {
          resolve: () => resolve(),
          reject: () => resolve(),
          timer,
        });
        try {
          activeWorker.postMessage({ id, op: "close", payload: {} });
        } catch {
          clearTimeout(timer);
          pending.delete(id);
          resolve();
        }
      });
    } finally {
      rejectAllPending(new Error("Thread catalog store closed."));
      try { await activeWorker.terminate(); } catch {}
    }
  }

  return {
    dbPath,
    ready,
    getStatus,
    upsertHost,
    upsertThreads,
    upsertTurnSummary,
    removeThread,
    getSyncState,
    upsertActiveTurn,
    clearActiveTurn,
    listCatalog,
    getInitialSidebarBootstrap,
    getInitialSidebarBootstrapAsync,
    syncFromBackend,
    close,
  };
}

module.exports = {
  BUSY_TIMEOUT_MS,
  LATEST_SCHEMA_VERSION,
  SCHEMA_MIGRATIONS,
  createThreadCatalogStore,
  stripMarkdownSnippet,
};
