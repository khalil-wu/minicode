"use strict";

// Real production sync and catalog engine, memory-only store/SQLite fixtures.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const ts = require(require.resolve("typescript", { paths: [path.resolve("frontend")] }));
const { DatabaseSync } = require("node:sqlite");
const digest = text => crypto.createHash("sha256").update(text).digest("hex");
const enginePath = "desktop/thread-catalog-worker.js";
const syncPath = "frontend/src.v2/desktop/threadCatalogSync.ts";
const engineSource = fs.readFileSync(enginePath, "utf8");
const syncSource = fs.readFileSync(syncPath, "utf8");

function load(source, dependencies) {
  const module = { exports: {} };
  vm.runInNewContext(`(function(require,module,exports){${source}\n})`, {
    console, setTimeout, clearTimeout, Date,
  })(name => {
    if (!Object.hasOwn(dependencies, name)) throw new Error(`Unexpected dependency: ${name}`);
    return dependencies[name];
  }, module, module.exports);
  return module.exports;
}

const { createThreadCatalogEngine } = load(engineSource, {
  "node:crypto": crypto,
  "node:fs": { mkdirSync() {}, existsSync() { return false; } },
  "node:path": path,
  "node:worker_threads": { parentPort: null, workerData: null },
  "node:sqlite": { DatabaseSync },
});
const engine = createThreadCatalogEngine({ dbPath: ":memory:" });
const hostId = "ssh:fixture";
let state = {
  conversations: [{ id: "deleted-thread", title: "Deleted remote thread", updatedAt: "2026-12-05T00:00:00Z" }],
  conversationInventoryRevision: 1,
  pinnedConversationIds: [],
};
let subscriber = null;
const calls = [];
const useAppStore = {
  getState: () => state,
  setState: update => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; },
  subscribe: (_selector, callback) => { subscriber = callback; return () => { subscriber = null; }; },
};
const native = {
  sidebar: { getInitialBootstrap: () => engine.getBootstrap() },
  threadCatalog: {
    upsert: async payload => {
      calls.push({ hostId: payload.hostId, threadIds: payload.threads.map(t => t.threadId) });
      return engine.upsertThreads({ hostId: payload.hostId, entries: payload.threads, hostKind: payload.hostKind });
    },
    list: async options => engine.listCatalog(options),
  },
};
const sync = load(ts.transpileModule(syncSource, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText, {
  "../stores": { useAppStore },
  "./runtime": { desktop: () => native, runtime: () => ({ remoteHost: { id: hostId, kind: "ssh" } }) },
});

function readAsarEntry(archive, internal) {
  const fd = fs.openSync(archive, "r");
  try {
    const header = Buffer.alloc(16);
    fs.readSync(fd, header, 0, 16, 0);
    const metadata = Buffer.alloc(header.readUInt32LE(12));
    fs.readSync(fd, metadata, 0, metadata.length, 16);
    let node = JSON.parse(metadata.toString("utf8"));
    for (const part of internal.split("/")) node = node.files[part];
    const data = Buffer.alloc(node.size);
    fs.readSync(fd, data, 0, data.length, 8 + header.readUInt32LE(4) + Number(node.offset));
    return data.toString("utf8");
  } finally { fs.closeSync(fd); }
}

(async () => {
  const stop = sync.startThreadCatalogSync({ debounceMs: 0 });
  await Promise.resolve();
  const initialRows = engine.listCatalog({ hostId }).map(x => x.threadId);
  state = { ...state, conversations: [], conversationInventoryRevision: 2 };
  subscriber();
  await Promise.resolve();
  const rowsAfterAuthoritativeEmptyList = engine.listCatalog({ hostId }).map(x => x.threadId);
  stop();

  // Same existing catalog, new renderer before backend inventory arrives.
  state = { conversations: [], conversationInventoryRevision: 0, pinnedConversationIds: [] };
  const hydrated = sync.hydrateConversationsFromThreadCatalog();
  const resurrectedIds = state.conversations.map(x => x.id);
  assert.deepEqual(initialRows, ["deleted-thread"]);
  assert.deepEqual(rowsAfterAuthoritativeEmptyList, ["deleted-thread"]);
  assert.deepEqual(Array.from(resurrectedIds), ["deleted-thread"]);
  assert.equal(hydrated, 1);
  assert.equal(calls.length, 1);

  const reference = readAsarEntry("/Applications/ChatGPT.app/Contents/Resources/app.asar",
    ".vite/build/early-bootstrap-916-a10132c76362bf99.js");
  const begin = reference.indexOf("async applyNotification(e){", reference.indexOf("class eRN{"));
  const end = reference.indexOf("async requestRun(", begin);
  assert.ok(begin >= 0 && end > begin);
  const methods = vm.runInNewContext(`({${reference.slice(begin, end).replace("}async removeThreadFromCatalog", "},async removeThreadFromCatalog")}})`, {
    ty: { _gS: params => params?.threadId },
  });
  let removedId = null;
  const referenceContext = {
    ...methods,
    ready: Promise.resolve(), disposed: false,
    cancelPendingThreadRefresh() {}, dirtyThreadRefreshes: new Set(),
    unresolvedImportedThreadIds: new Set(), reportedImportedThreadReadFailures: new Set(),
    store: {
      applyAuthoritativeRemoval: async id => { removedId = id; return engine.removeThread({ hostId, threadId: id }); },
      readEntry: async id => engine.listCatalog({ hostId }).find(x => x.threadId === id) ?? null,
    },
    publishMutation: async () => {},
  };
  await referenceContext.applyNotification({ method: "thread/deleted", params: { threadId: "deleted-thread" } });
  const referenceRows = engine.listCatalog({ hostId }).map(x => x.threadId);
  assert.equal(removedId, "deleted-thread");
  assert.deepEqual(referenceRows, []);
  engine.close();
  console.log(JSON.stringify({
    sourceHashes: { [enginePath]: digest(engineSource), [syncPath]: digest(syncSource), referenceMain: digest(reference) },
    local: { initialRows, upsertCalls: calls, rowsAfterAuthoritativeEmptyList, hydrated, resurrectedIds },
    referenceActualNotificationMethodsWithMemoryStore: { removedId, rows: referenceRows },
    limits: "No Electron window, backend connection, disk SQLite, filesystem mutation or personal data. Original store is a fixture; original notification and removal methods are executed unchanged.",
  }, null, 2));
})().catch(error => { engine.close(); console.error(error); process.exitCode = 1; });
