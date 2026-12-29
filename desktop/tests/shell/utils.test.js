"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const assert = require("node:assert/strict");
const test = require("node:test");

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { isProbablyTextBuffer, rotateDesktopLogIfOversized } = require("../../utils");

test("text detection accepts UTF-8 split at the old sample boundary", () => {
  const content = Buffer.concat([
    Buffer.alloc(4095, "a"),
    Buffer.from("中文 Markdown", "utf8"),
  ]);

  assert.equal(isProbablyTextBuffer(content, "README.md"), true);
});

test("text detection rejects invalid UTF-8, NUL bytes, and denied extensions", () => {
  assert.equal(isProbablyTextBuffer(Buffer.from([0xc3, 0x28]), "broken.md"), false);
  assert.equal(isProbablyTextBuffer(Buffer.from("text\0binary"), "data.txt"), false);
  assert.equal(isProbablyTextBuffer(Buffer.from("plain text"), "image.png"), false);
});

test("desktop log rotates once it exceeds the byte budget and keeps one rotated copy", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-log-"));
  const logPath = path.join(dir, "desktop.log");
  try {
    fs.writeFileSync(logPath, "first\n");
    assert.equal(rotateDesktopLogIfOversized(logPath, 1024), false);
    fs.writeFileSync(logPath, "x".repeat(2048));
    assert.equal(rotateDesktopLogIfOversized(logPath, 1024), true);
    assert.equal(fs.existsSync(logPath), false);
    assert.equal(fs.readFileSync(`${logPath}.1`, "utf8").length, 2048);
    fs.writeFileSync(logPath, "y".repeat(4096));
    assert.equal(rotateDesktopLogIfOversized(logPath, 1024), true);
    assert.equal(fs.readFileSync(`${logPath}.1`, "utf8")[0], "y");
    assert.equal(rotateDesktopLogIfOversized(path.join(dir, "missing.log"), 1024), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("W8DT1-05: thread-catalog-store runs SQLite writes in a worker thread with PRAGMAs, migrations, downgrade guard, corruption quarantine, and real local conversation storage sync", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const { createThreadCatalogStore, LATEST_SCHEMA_VERSION, BUSY_TIMEOUT_MS } = require("../../thread-catalog-store");
  const { runChatSearch } = require("../../chat-search-worker");

  // 1. Worker-backed store: WAL + busy_timeout=3000 + schema_migrations + real local data/conversations disk sync + warm bootstrap cache + concurrent search worker.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-catalog-worker-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const conversationsDir = path.join(dir, "data", "conversations");
  fs.mkdirSync(conversationsDir, { recursive: true });
  fs.writeFileSync(path.join(conversationsDir, ".pinned-thread-order.json"), JSON.stringify({
    thread_ids: ["conv-2"],
    sort_mode: "manual",
  }), "utf8");
  fs.writeFileSync(path.join(conversationsDir, "conv-1.manifest.json"), JSON.stringify({
    schema: "minicode.conversation.manifest",
    version: 9,
    conversation_id: "conv-1",
    current_generation: 2,
    revision: 2,
    metadata: {
      id: "conv-1",
      title: "**Auth Fix**",
      summary: "Resolved `token` expiry",
      workspace_root: "/repo/a",
      git_branch: "fix/auth",
      created_at: "2026-12-04T01:00:00Z",
      updated_at: "2026-12-04T02:00:00Z",
      archived: false,
      pinned: false,
      has_unread_turn: true,
      conversation_type: "main",
      ephemeral: false,
      parent_conversation_id: "",
      message_count: 6,
    },
  }), "utf8");
  // Legacy .meta.json (no manifest)
  fs.writeFileSync(path.join(conversationsDir, "conv-2.meta.json"), JSON.stringify({
    id: "conv-2",
    title: "UI Polish",
    summary: "Adjusted sidebar",
    workspace_root: "/repo/b",
    created_at: "2026-12-04T01:10:00Z",
    updated_at: "2026-12-04T01:30:00Z",
    archived: false,
    pinned: true,
    conversation_type: "main",
  }), "utf8");
  // Generation checkpoint file must be ignored (not treated as a separate conversation)
  fs.writeFileSync(path.join(conversationsDir, "conv-1.g1.meta.json"), JSON.stringify({ id: "conv-1", title: "Stale Gen" }), "utf8");
  // Ephemeral, subagent, and deleted manifests must be excluded / pruned
  fs.writeFileSync(path.join(conversationsDir, "conv-ephem.manifest.json"), JSON.stringify({
    conversation_id: "conv-ephem",
    metadata: { id: "conv-ephem", title: "Temp", ephemeral: true, conversation_type: "main" },
  }), "utf8");
  fs.writeFileSync(path.join(conversationsDir, "conv-sub.manifest.json"), JSON.stringify({
    conversation_id: "conv-sub",
    metadata: { id: "conv-sub", title: "Subagent", parent_conversation_id: "conv-1", conversation_type: "subagent" },
  }), "utf8");
  fs.writeFileSync(path.join(conversationsDir, "conv-del.manifest.json"), JSON.stringify({
    conversation_id: "conv-del",
    deleted: true,
    metadata: { id: "conv-del", title: "Deleted" },
  }), "utf8");

  const store = createThreadCatalogStore({ userData: dir, appVersion: "0.2.4" });
  t.after(async () => { await store.close(); });

  const status = await store.ready();
  assert.equal(status.schemaVersion, LATEST_SCHEMA_VERSION);
  assert.equal(status.busyTimeoutMs, BUSY_TIMEOUT_MS);
  assert.equal(status.journalMode, "wal");
  assert.equal(status.synchronous, "NORMAL");
  assert.equal(status.migrations.length, 4);
  assert.equal(status.migrations[0].predecessorId, null);
  assert.equal(status.migrations[1].predecessorId, status.migrations[0].id);
  assert.equal(status.migrations[2].predecessorId, status.migrations[1].id);
  assert.equal(status.migrations[3].predecessorId, status.migrations[2].id);

  // Pre-seed deleted thread with an older timestamp to verify syncFromLocalStorage prunes tombstoned manifests and advances watermark.
  await store.upsertThreads("local", [{ threadId: "conv-del", title: "Stale Deleted", updatedAt: 1000 }]);
  const syncRes = await store.syncFromLocalStorage({ dataRoot: dir });
  assert.equal(syncRes.upserted, 2);
  assert.equal(syncRes.removed, 1);

  await store.upsertTurnSummary({ hostId: "local", threadId: "conv-1", turnId: "t1", summaryText: "Added **refresh** guard" });
  const listed = await store.listCatalog();
  assert.equal(listed.length, 2);
  assert.equal(listed[0].threadId, "conv-2"); // pinned sorts first
  assert.equal(listed[0].pinned, true);
  assert.equal(listed[1].threadId, "conv-1");
  assert.equal(listed[1].title, "Auth Fix");
  assert.equal(listed[1].branch, "fix/auth");
  assert.equal(listed[1].unread, true);

  const bootstrap = store.getInitialSidebarBootstrap();
  assert.equal(bootstrap.hosts.length, 1);
  assert.equal(bootstrap.threads.length, 2);

  const syncState = await store.getSyncState("local");
  assert.equal(syncState.watermarkUpdatedAt, Date.parse("2026-12-04T02:00:00Z"));
  assert.equal(syncState.status, "ok");

  const searchRes = runChatSearch({ dbPath: store.dbPath, query: "refresh" });
  assert.equal(searchRes.results.length, 1);
  assert.equal(searchRes.results[0].threadId, "conv-1");

  assert.equal(await store.removeThread("local", "conv-2"), 1);
  assert.equal((await store.listCatalog()).length, 1);
  await store.close();

  // 2. Non-WAL journalMode falls back to synchronous=FULL.
  const deleteDir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-catalog-del-"));
  t.after(() => fs.rmSync(deleteDir, { recursive: true, force: true }));
  const deleteStore = createThreadCatalogStore({ userData: deleteDir, journalMode: "DELETE" });
  t.after(async () => { await deleteStore.close(); });
  const deleteStatus = await deleteStore.ready();
  assert.equal(deleteStatus.journalMode, "delete");
  assert.equal(deleteStatus.synchronous, "FULL");
  await deleteStore.close();

  // 3. Downgrade guard: refuse to open a database whose user_version exceeds supported LATEST_SCHEMA_VERSION.
  const futureDir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-catalog-future-"));
  t.after(() => fs.rmSync(futureDir, { recursive: true, force: true }));
  const futureDbPath = path.join(futureDir, "thread-catalog.sqlite");
  const futureDb = new DatabaseSync(futureDbPath);
  futureDb.exec(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION + 5};`);
  futureDb.close();
  const futureStore = createThreadCatalogStore({ userData: futureDir });
  t.after(async () => { await futureStore.close(); });
  await assert.rejects(() => futureStore.ready(), /Refusing to downgrade/);

  // 4. Corruption auto-quarantine & clean rebuild when file is not a valid SQLite DB.
  const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-catalog-corrupt-"));
  t.after(() => fs.rmSync(corruptDir, { recursive: true, force: true }));
  const corruptDbPath = path.join(corruptDir, "thread-catalog.sqlite");
  fs.writeFileSync(corruptDbPath, "NOT A REAL SQLITE DATABASE HEADER!!!", "utf8");
  const recoveredStore = createThreadCatalogStore({ userData: corruptDir });
  t.after(async () => { await recoveredStore.close(); });
  const recoveredStatus = await recoveredStore.ready();
  assert.equal(recoveredStatus.recoveredFromCorruption, true);
  assert.ok(recoveredStatus.quarantinedPath && fs.existsSync(recoveredStatus.quarantinedPath));
  assert.equal(await recoveredStore.upsertThreads("local", [{ threadId: "after-heal", title: "Healed" }]), 1);
  assert.equal((await recoveredStore.listCatalog())[0].threadId, "after-heal");
});

test("thread catalog upgrades sparse v3 search rows and preserves v4 data across restarts", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const { createThreadCatalogStore, SCHEMA_MIGRATIONS } = require("../../thread-catalog-store");
  const { runChatSearch } = require("../../chat-search-worker");
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-catalog-v3-"));
  const dbPath = path.join(userData, "thread-catalog.sqlite");
  const db = new DatabaseSync(dbPath);
  let store;
  t.after(async () => {
    await store?.close();
    if (db.isOpen) db.close();
    fs.rmSync(userData, { recursive: true, force: true });
  });
  db.exec(`CREATE TABLE schema_migrations (
    id TEXT PRIMARY KEY, version INTEGER NOT NULL UNIQUE, predecessor_id TEXT,
    checksum TEXT NOT NULL, applied_at INTEGER NOT NULL, app_version TEXT NOT NULL DEFAULT ''
  )`);
  for (const m of SCHEMA_MIGRATIONS.slice(0, 3)) {
    db.exec(m.sql);
    db.prepare("INSERT INTO schema_migrations VALUES (?, ?, ?, ?, 1, 'legacy')")
      .run(m.id, m.version, m.predecessorId, m.checksum);
  }
  // v3 generated its own search rowids, independent of the source rows.
  db.exec(`
    PRAGMA user_version = 3;
    INSERT INTO local_thread_catalog (rowid, host_id, thread_id, title) VALUES
      (17, 'local', 'shared', 'Originaltitle'), (45, 'ssh', 'shared', 'Remotetitle');
    INSERT INTO thread_turn_summaries (rowid, host_id, thread_id, turn_id, summary_text) VALUES
      (32, 'local', 'shared', 'turn', 'Originalsummary'), (89, 'ssh', 'shared', 'turn', 'Remotesummary');
  `);
  const rowIds = (table) => db.prepare(`SELECT rowid FROM ${table} ORDER BY rowid`).all().map((row) => row.rowid);
  assert.deepEqual(rowIds("local_thread_catalog_fts"), [1, 2]);
  assert.deepEqual(rowIds("thread_turn_summaries_fts"), [1, 2]);
  store = createThreadCatalogStore({ userData });
  const status = await store.ready();
  assert.equal(status.migrations[3].checksum, "b8865c1f5bbe6a3ab635f98072bbf7936968a3d19cfb265642bee09283b00026");
  assert.deepEqual(rowIds("local_thread_catalog_fts"), [17, 45]);
  assert.deepEqual(rowIds("thread_turn_summaries_fts"), [32, 89]);
  const hits = (query) => runChatSearch({ dbPath, query }).results.map((row) => row.hostId);
  assert.deepEqual(hits("Originaltitle Originalsummary"), ["local"]);
  await store.upsertThreads("local", [{ threadId: "shared", title: "Updatedtitle" }]);
  await store.upsertTurnSummary({ threadId: "shared", turnId: "turn", summaryText: "Updatedsummary" });
  assert.deepEqual(hits("Originaltitle"), []);
  assert.deepEqual(hits("Originalsummary"), []);
  await store.close();
  store = createThreadCatalogStore({ userData });
  assert.deepEqual((await store.ready()).migrations, status.migrations);
  assert.deepEqual(hits("Updatedtitle Updatedsummary"), ["local"]);
  assert.equal(await store.removeThread("local", "shared"), 1);
  assert.deepEqual(rowIds("local_thread_catalog_fts"), [45]);
  assert.deepEqual(rowIds("thread_turn_summaries_fts"), [89]);
  assert.deepEqual(hits("Remotetitle Remotesummary"), ["ssh"]);
});

test("PERF-13: appendDesktopLog buffers asynchronously without sync syscalls and flushes cleanly via flushDesktopLog / flushDesktopLogSync", async (t) => {
  const vm = require("node:vm");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-async-log-"));
  let syncAppendCalls = 0;
  const wrappedFs = {
    ...fs,
    appendFileSync(...args) {
      syncAppendCalls++;
      return fs.appendFileSync(...args);
    },
  };
  const modBox = { exports: {} };
  const utilsFilename = require.resolve("../../utils");
  vm.runInNewContext(fs.readFileSync(utilsFilename, "utf8"), {
    module: modBox,
    exports: modBox.exports,
    __dirname: path.dirname(utilsFilename),
    __filename: utilsFilename,
    process,
    console,
    Buffer,
    Date,
    setTimeout,
    clearTimeout,
    require(name) {
      if (name === "node:fs") return wrappedFs;
      if (name === "electron") return { app: { getPath: () => dir } };
      return requireDesktop(name);
    },
  }, { filename: utilsFilename });
  const isolatedUtils = modBox.exports;
  t.after(async () => {
    await isolatedUtils.flushDesktopLog();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1) Async buffered write triggers 0 sync appendFileSync calls
  isolatedUtils.appendDesktopLog("[perf13] line-one");
  isolatedUtils.appendDesktopLog("[perf13] line-two");
  isolatedUtils.appendDesktopLog("[diagnostics] Authorization: Basic log-only-fixture");
  isolatedUtils.appendDesktopLog("[diagnostics] status=409 image_api_key=model-only-fixture");
  const ring = isolatedUtils.getDesktopLogRingText();
  assert.doesNotMatch(ring, /only-fixture/);
  assert.match(ring, /status=409 image_api_key=\[REDACTED\]/);
  assert.equal(syncAppendCalls, 0, "appendDesktopLog must buffer asynchronously without sync syscalls");
  await isolatedUtils.flushDesktopLog();
  assert.equal(syncAppendCalls, 0, "async flushDesktopLog must use fs.promises.appendFile");
  const logPath = isolatedUtils.getDesktopLogPath();
  assert.equal(fs.existsSync(logPath), true);
  const content1 = fs.readFileSync(logPath, "utf8");
  assert.match(content1, /\[perf13\] line-one/);
  assert.match(content1, /\[perf13\] line-two/);
  assert.equal(content1, ring, "the persisted batch and in-memory copy must have the same redaction");

  // 2) Sync shutdown flush drains buffered entries immediately
  isolatedUtils.appendDesktopLog("[perf13] shutdown-final-line");
  isolatedUtils.appendDesktopLog("shutdown credentials_path='sensitive name.json' exitCode=1");
  isolatedUtils.flushDesktopLogSync();
  assert.equal(syncAppendCalls, 1);
  const content2 = fs.readFileSync(logPath, "utf8");
  assert.match(content2, /\[perf13\] shutdown-final-line/);
  assert.doesNotMatch(content2, /sensitive name|only-fixture/);
  assert.match(content2, /exitCode=1/);
});

test("PERF-13: browser-history caps visits at MAX_HISTORY_VISITS (5000) and supports atomic removeAsync / clearAsync", async (t) => {
  const browserHistory = require("../../browser-history");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-hist-perf-"));
  t.after(() => {
    try { browserHistory.flushSync(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const filePath = path.join(dir, "history.json");
  browserHistory.init(filePath);
  for (let i = 0; i < 5005; i++) {
    browserHistory.recordVisit(`https://site-${i}.example/page`, `Title ${i}`, "other");
  }
  const all = browserHistory.search({ text: "", source: "all" });
  assert.equal(all.length, browserHistory.MAX_HISTORY_VISITS, "history must be bounded to MAX_HISTORY_VISITS (5000)");
  assert.equal(browserHistory.MAX_HISTORY_VISITS, 5000);

  const removed = await browserHistory.removeAsync([all[0].id]);
  assert.equal(removed, true);
  assert.equal(browserHistory.search({ text: "", source: "all" }).length, 4999);
  assert.equal(JSON.parse(fs.readFileSync(filePath, "utf8")).length, 4999);

  await browserHistory.clearAsync();
  assert.equal(browserHistory.search({ text: "", source: "all" }).length, 0);
  assert.equal(JSON.parse(fs.readFileSync(filePath, "utf8")).length, 0);
});

test("W10DW3-05: browser-history concurrent removeAsync/clearAsync/recordVisit loses zero new visits and resurrects zero deletions", async (t) => {
  const vm = require("node:vm");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-hist-race-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, "history.json");

  let pauseNextWriteFile = false;
  let releaseWriteFile = null;
  let writeFileEnteredResolve = null;
  let writeFileEntered = Promise.resolve();
  let pauseNextRename = false;
  let releaseRename = null;
  let renameEnteredResolve = null;
  let renameEntered = Promise.resolve();

  const hookedFs = Object.create(fs);
  Object.defineProperty(hookedFs, "promises", {
    value: {
      ...fs.promises,
      async writeFile(...args) {
        if (pauseNextWriteFile) {
          pauseNextWriteFile = false;
          const gate = new Promise(resolve => { releaseWriteFile = resolve; });
          writeFileEnteredResolve?.();
          await gate;
        }
        return fs.promises.writeFile(...args);
      },
      async rename(...args) {
        if (pauseNextRename) {
          pauseNextRename = false;
          const gate = new Promise(resolve => { releaseRename = resolve; });
          renameEnteredResolve?.();
          await gate;
        }
        return fs.promises.rename(...args);
      },
    },
  });

  const histFilename = require.resolve("../../browser-history");
  const box = { exports: {} };
  vm.runInNewContext(fs.readFileSync(histFilename, "utf8"), {
    module: box,
    exports: box.exports,
    __dirname: path.dirname(histFilename),
    __filename: histFilename,
    process,
    console,
    Buffer,
    URL,
    setTimeout,
    clearTimeout,
    require: (name) => (name === "node:fs" ? hookedFs : name === "./utils" ? require("../../utils") : requireDesktop(name)),
  }, { filename: histFilename });
  const history = box.exports;
  t.after(() => { try { history.flushSync(); } catch {} });

  history.init(filePath);
  const id1 = history.recordVisit("https://one.example/page", "One", "user");
  const id2 = history.recordVisit("https://two.example/page", "Two", "user");
  const idKeep = history.recordVisit("https://keep.example/page", "Keep", "user");
  history.flushSync();

  // 1) Pause first removeAsync([id1]) inside writeFile, concurrently recordVisit + removeAsync([id2])
  writeFileEntered = new Promise(resolve => { writeFileEnteredResolve = resolve; });
  pauseNextWriteFile = true;
  const pRemove1 = history.removeAsync([id1]);
  await writeFileEntered;

  const idDuring = history.recordVisit("https://during-write.example/page", "During Write", "user");
  const pRemove2 = history.removeAsync([id2]);
  releaseWriteFile();
  await Promise.all([pRemove1, pRemove2]);

  const memIds1 = new Set(history.search({ text: "", source: "all" }).map(v => v.id));
  const diskIds1 = new Set(JSON.parse(fs.readFileSync(filePath, "utf8")).map(v => v.id));
  for (const [label, set] of [["memory", memIds1], ["disk", diskIds1]]) {
    assert.equal(set.has(id1), false, `${label} must not resurrect id1`);
    assert.equal(set.has(id2), false, `${label} must not resurrect id2`);
    assert.equal(set.has(idKeep), true, `${label} must keep untouched visit`);
    assert.equal(set.has(idDuring), true, `${label} must not lose concurrent recordVisit`);
  }

  // 2) Pause clearAsync() inside rename, concurrently recordVisit("https://after-clear.example")
  renameEntered = new Promise(resolve => { renameEnteredResolve = resolve; });
  pauseNextRename = true;
  const pClear = history.clearAsync();
  await renameEntered;

  const idAfterClear = history.recordVisit("https://after-clear.example/page", "After Clear", "user");
  releaseRename();
  await pClear;

  const memIds2 = new Set(history.search({ text: "", source: "all" }).map(v => v.id));
  const diskIds2 = new Set(JSON.parse(fs.readFileSync(filePath, "utf8")).map(v => v.id));
  for (const [label, set] of [["memory", memIds2], ["disk", diskIds2]]) {
    assert.equal(set.has(idKeep), false, `${label} must clear pre-clear visit`);
    assert.equal(set.has(idDuring), false, `${label} must clear pre-clear visit`);
    assert.equal(set.has(idAfterClear), true, `${label} must preserve visit recorded concurrently during clearAsync rename`);
  }
});

test("W8DT1-06: resident cancellable workspace & chat search workers respect .gitignore, dotfiles, multi-token, host scoping, pagination, and zero sync main fallback", async (t) => {
  const { Worker } = require("node:worker_threads");
  const { createThreadCatalogStore } = require("../../thread-catalog-store");

  // 1) Resident workspace-search-worker: .gitignore (with negation !), dotfiles (.github/.minicode/.env.example), multi-token & cancel
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-ws-worker-"));
  t.after(() => fs.rmSync(wsDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(wsDir, ".github", "workflows"), { recursive: true });
  fs.mkdirSync(path.join(wsDir, ".minicode"), { recursive: true });
  fs.mkdirSync(path.join(wsDir, ".git"), { recursive: true });
  fs.mkdirSync(path.join(wsDir, "logs"), { recursive: true });
  fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(wsDir, ".gitignore"), "*.log\nlogs/\n!important.log\n", "utf8");
  fs.writeFileSync(path.join(wsDir, ".github", "workflows", "ci.yml"), "name: CI\n", "utf8");
  fs.writeFileSync(path.join(wsDir, ".minicode", "rules.md"), "# Rules\n", "utf8");
  fs.writeFileSync(path.join(wsDir, ".env.example"), "PORT=8000\n", "utf8");
  fs.writeFileSync(path.join(wsDir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
  fs.writeFileSync(path.join(wsDir, "debug.log"), "ignored\n", "utf8");
  fs.writeFileSync(path.join(wsDir, "important.log"), "kept\n", "utf8");
  fs.writeFileSync(path.join(wsDir, "logs", "app.txt"), "ignored dir\n", "utf8");
  fs.writeFileSync(path.join(wsDir, "src", "auth-login.ts"), "export const ok = true;\n", "utf8");

  const wsWorker = new Worker(path.join(desktopRoot, "workspace-search-worker.js"), { workerData: { resident: true } });
  t.after(() => wsWorker.terminate());

  const askWorker = (worker, requestId, payload) => new Promise((resolve, reject) => {
    const onMsg = (msg) => {
      if (msg?.requestId !== requestId) return;
      worker.off("message", onMsg);
      if (msg.ok) resolve(msg.result);
      else reject(new Error(msg.error));
    };
    worker.on("message", onMsg);
    worker.postMessage({ type: "search", requestId, payload });
  });

  const allRes = await askWorker(wsWorker, "ws-1", { workspaceRoot: wsDir, query: "", maxResults: 50, searchKind: "file" });
  const paths = allRes.results.map(r => r.path);
  assert.ok(paths.includes(".github/workflows/ci.yml"), "must include .github dotfiles");
  assert.ok(paths.includes(".minicode/rules.md"), "must include .minicode dotfiles");
  assert.ok(paths.includes(".env.example"), "must include .env.example");
  assert.ok(paths.includes("important.log"), "must honor .gitignore negation !important.log");
  assert.equal(paths.includes("debug.log"), false, "must respect .gitignore *.log");
  assert.equal(paths.includes("logs/app.txt"), false, "must respect .gitignore logs/");
  assert.equal(paths.includes(".git/HEAD"), false, "must always skip .git internals");

  // Reuse same resident worker for multi-token query + cooperative cancel
  const tokenRes = await askWorker(wsWorker, "ws-2", { workspaceRoot: wsDir, query: "auth ts", maxResults: 10, searchKind: "file" });
  assert.equal(tokenRes.results[0].path, "src/auth-login.ts");

  wsWorker.postMessage({ type: "cancel", requestId: "ws-cancel" });
  const cancelledRes = await askWorker(wsWorker, "ws-cancel", { workspaceRoot: wsDir, query: "src", maxResults: 10, searchKind: "file" });
  assert.equal(cancelledRes.cancelled, true);

  // 2) Resident chat-search-worker: multi-token, host-scoped summaries, delegation stripping, cursor pagination
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-chat-worker-"));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const store = createThreadCatalogStore({ userData, appVersion: "1.0.0" });
  t.after(async () => { await store.close(); });
  await store.ready();
  await store.upsertThreads("local", [
    { id: "t1", title: "Fix auth login bug", preview: "<codex_delegation>internal</codex_delegation>Investigate OAuth token", updatedAt: 3000, branch: "fix/auth" },
    { id: "t2", title: "Billing invoice bug", preview: "# Selected text:\nraw quote\nCheck auth webhook", updatedAt: 2000, branch: "main" },
    { id: "t3", title: "Docs cleanup", preview: "README updates", updatedAt: 1000, branch: "docs" },
  ], { hostKind: "local", displayName: "Local" });
  await store.upsertThreads("ssh-prod", [
    { id: "t-remote", title: "Remote auth bug", preview: "Prod ssh cluster", updatedAt: 4000, branch: "prod" },
  ], { hostKind: "ssh", displayName: "Prod" });
  await store.upsertTurnSummary({ hostId: "local", threadId: "t2", turnId: "turn-1", summaryText: "Resolved auth bug in webhook verifier" });
  await store.upsertTurnSummary({ hostId: "ssh-prod", threadId: "t-remote", turnId: "turn-r1", summaryText: "Remote-only secret summary" });

  const chatWorker = new Worker(path.join(desktopRoot, "chat-search-worker.js"), { workerData: { resident: true } });
  t.after(() => chatWorker.terminate());

  const page1 = await askWorker(chatWorker, "c-1", {
    dbPath: store.dbPath,
    query: "auth bug",
    hostIds: ["local"],
    limit: 1,
    offset: 0,
  });
  assert.equal(page1.total, 2, "host-scoped multi-token query must match only 2 local threads");
  assert.equal(page1.results.length, 1);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.nextOffset, 1);
  assert.equal(page1.results[0].hostId, "local");
  assert.equal(page1.results[0].snippet.includes("<codex_delegation>"), false, "delegation markup must be stripped");

  const page2 = await askWorker(chatWorker, "c-2", {
    dbPath: store.dbPath,
    query: "auth bug",
    hostIds: ["local"],
    limit: 1,
    offset: page1.nextOffset,
  });
  assert.equal(page2.results.length, 1);
  assert.equal(page2.hasMore, false);
  assert.equal(page2.nextOffset, null);

  // Verify ipc-handlers.js has ZERO main-process sync fallback imports
  const ipcSource = fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8");
  assert.equal(ipcSource.includes("runWorkspaceSearch"), false, "ipc-handlers must not fall back to main-process runWorkspaceSearch");
  assert.equal(ipcSource.includes("runChatSearch"), false, "ipc-handlers must not fall back to main-process runChatSearch");
  assert.match(ipcSource, /createResidentSearchWorker/);
  assert.match(ipcSource, /disposeSearchWorkers/);

  // --- W10DW4-05: True in-flight async cancellation in chat-search-worker, 0 late-cancel Set leak, composite (host_id, thread_id) isolation & >500 summary hits without truncation ---
  // Seed >520 threads where 520 match "common" in summary_text, and thread #518 also matches "raretarget" in title;
  // also add a second host with the SAME thread_id ("shared-tid") to prove composite (host_id, thread_id) scoping.
  const bulkLocal = [];
  for (let i = 0; i < 530; i += 1) {
    bulkLocal.push({
      id: `bulk-${i}`,
      title: i === 518 ? "Special raretarget thread" : `Routine thread ${i}`,
      preview: "normal preview",
      updatedAt: 10_000 - i,
    });
  }
  bulkLocal.push({ id: "shared-tid", title: "Local plain title", preview: "local body", updatedAt: 500 });
  await store.upsertThreads("local", bulkLocal, { hostKind: "local", displayName: "Local" });
  await store.upsertThreads("ssh-other", [
    { id: "shared-tid", title: "Other host title", preview: "other body", updatedAt: 501 },
  ], { hostKind: "ssh", displayName: "Other" });
  for (let i = 0; i < 530; i += 1) {
    await store.upsertTurnSummary({ hostId: "local", threadId: `bulk-${i}`, turnId: "sum-1", summaryText: `common summary payload #${i}` });
  }
  await store.upsertTurnSummary({ hostId: "ssh-other", threadId: "shared-tid", turnId: "sum-x", summaryText: "crosshostonlytoken" });

  // 1) Cross-field multi-token beyond 500 matching summaries must still find bulk-518 (no 500 truncation!)
  const beyond500 = await askWorker(chatWorker, "c-beyond-500", {
    dbPath: store.dbPath,
    query: "common raretarget",
    hostIds: ["local"],
    limit: 10,
  });
  assert.equal(beyond500.total, 1);
  assert.equal(beyond500.results[0].threadId, "bulk-518");

  // 2) Same thread_id on another host must NEVER leak its summary into local host search
  const crossHostLeak = await askWorker(chatWorker, "c-host-iso", {
    dbPath: store.dbPath,
    query: "crosshostonlytoken",
    hostIds: ["local"],
    limit: 10,
  });
  assert.equal(crossHostLeak.total, 0, "other host summary for identical thread_id must not leak");

  // 3) True in-flight cooperative cancellation via setImmediate chunking
  const inFlightPromise = askWorker(chatWorker, "c-inflight-cancel", {
    dbPath: store.dbPath,
    query: "common",
    hostIds: ["local"],
    limit: 50,
    chunkSize: 5,
  });
  chatWorker.postMessage({ type: "cancel", requestId: "c-inflight-cancel" });
  const inFlightRes = await inFlightPromise;
  assert.equal(inFlightRes.cancelled, true, "chat-search-worker must cancel an in-flight search cooperatively");

  // 4) Late cancels for already-completed requests must leak ZERO entries in both workers
  for (let i = 0; i < 20; i += 1) {
    chatWorker.postMessage({ type: "cancel", requestId: "c-beyond-500" });
    wsWorker.postMessage({ type: "cancel", requestId: "ws-1" });
  }
  const askStats = (worker, requestId) => new Promise((resolve) => {
    const onMsg = (msg) => {
      if (msg?.requestId !== requestId) return;
      worker.off("message", onMsg);
      resolve(msg.result);
    };
    worker.on("message", onMsg);
    worker.postMessage({ type: "stats", requestId });
  });
  const chatStats = await askStats(chatWorker, "stats-chat");
  const wsStats = await askStats(wsWorker, "stats-ws");
  assert.equal(chatStats.cancelledTrackedCount, 0, "chat worker must drop late cancels for completed requests");
  assert.equal(wsStats.cancelledTrackedCount, 0, "workspace worker must drop late cancels for completed requests");
});

test("W7DT-03 & W7DT-04: build/verify scripts harden Windows spawn shell, execpolicy +x permissions, macOS universal arch, and cross-platform extraResources", () => {
  const runDesktopSrc = fs.readFileSync(path.join(desktopRoot, "scripts", "run-desktop.js"), "utf8");
  assert.match(runDesktopSrc, /shell:\s*process\.platform === "win32"/);

  const execpolicyPySrc = fs.readFileSync(path.join(desktopRoot, "scripts", "verify-execpolicy-runtime.py"), "utf8");
  assert.match(execpolicyPySrc, /shutil\.copy2\(/);
  assert.equal(execpolicyPySrc.includes("shutil.copyfile("), false);
  assert.match(execpolicyPySrc, /os\.chmod\(binary,\s*binary\.stat\(\)\.st_mode \| 0o111\)/);

  const { resolveMacTargetArch, isWindowsOnlyResource } = require("../../scripts/verify-release-before-pack");
  const mockArchEnum = { 1: "x64", 3: "arm64", 4: "universal", x64: 1, arm64: 3, universal: 4 };
  assert.equal(resolveMacTargetArch(4, mockArchEnum), "universal");
  assert.equal(resolveMacTargetArch("universal", mockArchEnum), "universal");
  assert.equal(resolveMacTargetArch(3, mockArchEnum), "arm64");
  assert.equal(resolveMacTargetArch(1, mockArchEnum), "x64");
  assert.equal(isWindowsOnlyResource({ from: "windows-sandbox-runtime", to: "windows-sandbox" }), true);
  assert.equal(isWindowsOnlyResource({ from: "scripts/dictation-keyboard.ps1", to: "dictation/dictation-keyboard.ps1" }), true);
  assert.equal(isWindowsOnlyResource({ from: "appshot-runtime/appshot-macos", to: "appshots/appshot-macos" }), false);

  const releaseIdentitySrc = fs.readFileSync(path.join(desktopRoot, "scripts", "release-identity.js"), "utf8");
  assert.match(releaseIdentitySrc, /platform !== "win32" && isWindowsOnlyResource\(resource\) && !fs\.existsSync\(source\)/);
  const appshotPrepSrc = fs.readFileSync(path.join(desktopRoot, "scripts", "prepare-appshot-runtime.js"), "utf8");
  assert.match(appshotPrepSrc, /architecture === "universal"[\s\S]*\/usr\/bin\/lipo/);
});

test("W8DT1-11 & W10DW5-01: orphan-reaper enforces PID startTime+command identity verification against PID reuse, reclaims dead/reused-owner orphans, deduplicates child-process-gone, and tracks AudioService crashes", (t) => {
  const { createOrphanExecReaper, createChildProcessCrashTracker, parsePosixPsIdentity } = require("../../orphan-reaper");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-orphan-reaper-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const parsedPs = parsePosixPsIdentity("Thu Dec  4 12:34:56 2026 /usr/local/bin/node --interactive");
  assert.deepEqual(parsedPs, { startTime: "Thu Dec 4 12:34:56 2026", command: "/usr/local/bin/node --interactive" });

  // PID table:
  // 1001 = dead-owner orphan with matching startTime + command -> MUST be reclaimed
  // 1002 = dead-owner PID reused by an unrelated process (different startTime) -> MUST NOT be killed
  // 1003 = dead-owner PID with same startTime but different command -> MUST NOT be killed
  // 1004 = owner PID (5555) is alive, BUT owner's startTime changed (PID reused after crash) & target 1004 matches -> MUST be reclaimed
  // 3003 = owned by genuinely live owner 2002 (matching ownerStartTime) -> MUST be skipped & retained
  // 8888 = already dead -> ignored & pruned
  const alivePids = new Set([1001, 1002, 1003, 1004, 2002, 3003, 4004, 5555]);
  const identitiesAtRegister = new Map([
    [1001, { startTime: "T_1001", command: "/usr/local/bin/node repl.js" }],
    [1002, { startTime: "T_1002_OLD", command: "/bin/zsh" }],
    [1003, { startTime: "T_1003", command: "/usr/local/bin/node worker.js" }],
    [1004, { startTime: "T_1004", command: "/bin/sh -l" }],
    [2002, { startTime: "T_OWNER_2002", command: "/Applications/MiniCode" }],
    [3003, { startTime: "T_3003", command: "/bin/sh" }],
    [5555, { startTime: "T_OWNER_5555_OLD", command: "/Applications/MiniCode" }],
    [9999, { startTime: "T_OWNER_9999", command: "/Applications/MiniCode" }],
  ]);
  const identitiesAtReclaim = new Map([
    [1001, { startTime: "T_1001", command: "/usr/local/bin/node repl.js" }],
    [1002, { startTime: "T_1002_REUSED_BY_OTHER_APP", command: "/usr/sbin/sshd" }],
    [1003, { startTime: "T_1003", command: "/Applications/OtherApp" }],
    [1004, { startTime: "T_1004", command: "/bin/sh -l" }],
    [2002, { startTime: "T_OWNER_2002", command: "/Applications/MiniCode" }],
    [3003, { startTime: "T_3003", command: "/bin/sh" }],
    [5555, { startTime: "T_OWNER_5555_REUSED", command: "/usr/bin/unrelated" }],
  ]);

  const killed = [];
  const reaperA = createOrphanExecReaper({
    userDataDir: dir,
    currentPid: 9999,
    isProcessAlive: (pid) => alivePids.has(pid),
    inspectProcessIdentity: (pid) => identitiesAtRegister.get(pid) || null,
    killProcess: (pid, sig) => { killed.push({ pid, sig }); alivePids.delete(pid); return true; },
  });
  assert.equal(reaperA.registerActiveExec({ pid: 1001, kind: "node_repl", ownerPid: 9999, commandHint: "node" }), true);
  assert.equal(reaperA.registerActiveExec({ pid: 1002, kind: "active_exec", ownerPid: 9999, commandHint: "zsh" }), true);
  assert.equal(reaperA.registerActiveExec({ pid: 1003, kind: "node_repl", ownerPid: 9999, commandHint: "node" }), true);
  assert.equal(reaperA.registerActiveExec({ pid: 1004, kind: "active_exec", ownerPid: 5555, commandHint: "sh" }), true);
  assert.equal(reaperA.registerActiveExec({ pid: 3003, kind: "active_exec", ownerPid: 2002, commandHint: "sh" }), true);
  assert.equal(reaperA.registerActiveExec({ pid: 8888, kind: "active_exec", ownerPid: 9999, commandHint: "already-dead" }), true);

  const reaperB = createOrphanExecReaper({
    userDataDir: dir,
    currentPid: 4004,
    isProcessAlive: (pid) => alivePids.has(pid),
    inspectProcessIdentity: (pid) => identitiesAtReclaim.get(pid) || null,
    killProcess: (pid, sig) => { killed.push({ pid, sig }); alivePids.delete(pid); return true; },
  });
  const summary = reaperB.reclaimOrphanedExecs();
  assert.equal(summary.inspected, 6);
  assert.deepEqual(summary.reclaimed.map((r) => r.pid).sort((a, b) => a - b), [1001, 1004]);
  assert.equal(summary.skippedLiveOwner, 1);
  assert.equal(summary.alreadyDead, 1);
  assert.deepEqual(
    summary.skippedIdentityMismatch.map((m) => ({ pid: m.pid, reason: m.reason })),
    [
      { pid: 1002, reason: "start_time_mismatch" },
      { pid: 1003, reason: "command_mismatch" },
    ],
  );
  assert.deepEqual(killed, [{ pid: 1001, sig: "SIGTERM" }, { pid: 1004, sig: "SIGTERM" }]);

  // Stale mismatched entries must be purged from active-execs.json, leaving only live-owner 3003
  const persisted = JSON.parse(fs.readFileSync(reaperB.ledgerPath, "utf8"));
  assert.deepEqual(persisted.entries.map((e) => e.pid), [3003]);

  // child-process-gone deduplication + AudioService crash tracking
  let nowTs = 10_000;
  const tracker = createChildProcessCrashTracker({ dedupWindowMs: 5_000, now: () => nowTs });
  const first = tracker.record({ type: "Utility", reason: "crashed", exitCode: -11, serviceName: "audio.mojom.AudioService", name: "Audio Service" });
  assert.equal(first.deduplicated, false);
  assert.equal(first.audioService, true);
  nowTs += 1_000;
  const dup = tracker.record({ type: "Utility", reason: "crashed", exitCode: -11, serviceName: "audio.mojom.AudioService", name: "Audio Service" });
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.occurrences, 2);
  nowTs += 6_000;
  const afterWindow = tracker.record({ type: "Utility", reason: "crashed", exitCode: -11, serviceName: "audio.mojom.AudioService", name: "Audio Service" });
  assert.equal(afterWindow.deduplicated, false);
  const snap = tracker.getSnapshot();
  assert.equal(snap.totalObserved, 3);
  assert.equal(snap.totalSuppressedDuplicates, 1);
  assert.equal(snap.audioService.crashes, 3);
  assert.ok(snap.audioService.lastCrashAt);

  // Verify main.js wires app.on("session-created"), setWebsiteReportingEnabled(false), and app.getAppMetrics()
  const mainSource = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  assert.match(mainSource, /app\.on\("session-created"/);
  assert.match(mainSource, /setWebsiteReportingEnabled\?\.\(false\)/);
  assert.match(mainSource, /processMetrics:\s*typeof app\.getAppMetrics === "function" \? app\.getAppMetrics\(\) : \[\]/);
});

test("W8DT1-12: local app-host bridges (tabDragPreview, getKeyboardLayout, openConfigToml, setUnsentReviewComments) enforce local security boundaries and close confirmation", async (t) => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-apphost-"));
  const prevConfigDir = process.env.MINICODE_CONFIG_DIR;
  process.env.MINICODE_CONFIG_DIR = path.join(dir, "config-root");
  t.after(() => {
    if (prevConfigDir === undefined) delete process.env.MINICODE_CONFIG_DIR;
    else process.env.MINICODE_CONFIG_DIR = prevConfigDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const handles = new Map();
  const openedPaths = [];
  const mainFrame = { url: "file:///app/index.html" };
  const sender = { id: 811, mainFrame, getURL: () => "file:///app/index.html" };
  const win = { isDestroyed: () => false, webContents: sender };
  let isRemote = false;
  let unsentState = { count: 0, conversationId: "", summary: "" };
  let previewState = { visible: false };

  const mod = { exports: {} };
  const filename = require.resolve("../../ipc-handlers");
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    module: mod, exports: mod.exports, __dirname: desktopRoot, __filename: filename,
    process, console, Buffer, URL, setTimeout, clearTimeout,
    require(name) {
      if (name === "electron") {
        return {
          app: { getPath: () => dir, getLocale: () => "en-US" },
          dialog: {},
          ipcMain: { handle: (ch, fn) => handles.set(ch, fn), on() {}, removeAllListeners() {} },
          Menu: {},
          nativeImage: {},
          shell: { openPath: async (p) => { openedPaths.push(p); return ""; } },
        };
      }
      return requireDesktop(name);
    },
  }, { filename });

  mod.exports.init({
    getWindowForSender: (s) => (s === sender ? win : null),
    getWindowRecord: () => ({ windowInstanceId: "host-win-1", remoteHostId: isRemote ? "ssh-1" : null }),
    getRemoteDesktop: () => ({ invokes: () => false }),
    updateTabDragPreview: (p, owner) => {
      assert.equal(owner, win);
      previewState = { visible: p.action !== "hide", ...p };
      return previewState;
    },
    getKeyboardLayoutInfo: () => ({ platform: process.platform, locale: "en-US", layout: `${process.platform}:en-US`, revision: 2 }),
    setUnsentReviewComments: (_w, p) => { unsentState = { count: Number(p?.count) || 0, conversationId: p?.conversationId || "", summary: p?.summary || "" }; return unsentState; },
  });
  mod.exports.registerIpcHandlers();

  const ev = { sender, senderFrame: mainFrame };
  const preview = await handles.get("minicode:host:tabDragPreview")(ev, { action: "show", title: "App.tsx", x: 120, y: 80 });
  assert.equal(preview.visible, true);
  assert.equal(preview.title, "App.tsx");

  const kb = await handles.get("minicode:host:getKeyboardLayout")(ev);
  assert.equal(kb.revision, 2);

  const opened = await handles.get("minicode:host:openConfigToml")(ev);
  assert.equal(opened.ok, true);
  assert.equal(fs.existsSync(opened.path), true);
  assert.equal(openedPaths[0], opened.path);

  isRemote = true;
  await assert.rejects(() => handles.get("minicode:host:openConfigToml")(ev), /only supported on local windows/i);
  isRemote = false;

  const comments = await handles.get("minicode:host:setUnsentReviewComments")(ev, { count: 3, conversationId: "c1", summary: "3 draft comments" });
  assert.equal(comments.count, 3);

  // Verify window-manager close handler intercepts close when unsentReviewComments.count > 0
  const wmSource = fs.readFileSync(path.join(desktopRoot, "window-manager.js"), "utf8");
  assert.match(wmSource, /const unsentCount = Number\(record\.unsentReviewComments\?\.count\) \|\| 0;/);
  assert.match(wmSource, /const needsReviewConfirmation = unsentCount > 0 && !approvedQuitReviews\.has\(record\.unsentReviewComments\);/);
  assert.match(wmSource, /if \(!record\.closeConfirmed && \(needsReviewConfirmation \|\| needsClosePref\)\)/);
  const preloadSource = fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8");
  assert.match(preloadSource, /appHost:\s*\{[\s\S]*tabDragPreview:[\s\S]*onKeyboardLayoutChanged:[\s\S]*openConfigToml:[\s\S]*setUnsentReviewComments:/);
});

test("W10DW5-04: tabDragPreview avoids reloading HTML on pure move, auto-hides on blur/close/crash, and window-manager closeDialogPending prevents duplicate confirmation dialogs", async () => {
  const vm = require("node:vm");
  const { EventEmitter } = require("node:events");
  const mainSource = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");

  // 1) Execute the production service with an isolated BrowserWindow.
  assert.match(mainSource, /require\("\.\/tab-drag-preview"\)\.createTabDragPreview/);

  let loadUrlCalls = 0;
  let setBoundsCalls = [];
  let hideCalls = 0;
  class FakePreviewWindow extends EventEmitter {
    constructor(opts) { super(); this.opts = opts; this._destroyed = false; }
    isDestroyed() { return this._destroyed; }
    setIgnoreMouseEvents() {}
    loadURL() { loadUrlCalls += 1; return Promise.resolve(); }
    setBounds(b) { setBoundsCalls.push(b); }
    showInactive() {}
    hide() { hideCalls += 1; }
    destroy() { this._destroyed = true; }
  }
  const { updateTabDragPreview, hideTabDragPreview, disposeTabDragPreview } =
    require("../../tab-drag-preview").createTabDragPreview({ BrowserWindow: FakePreviewWindow });

  // Initial show loads HTML once
  updateTabDragPreview({ action: "show", title: "index.ts", subtitle: "src/", x: 100, y: 120 });
  assert.equal(loadUrlCalls, 1);
  // Pure move updates bounds ONLY without reloading data:text/html
  updateTabDragPreview({ action: "move", x: 140, y: 160 });
  updateTabDragPreview({ action: "move", x: 180, y: 200 });
  assert.equal(loadUrlCalls, 1, "pure move must not reload data:text/html");
  assert.equal(setBoundsCalls.length, 3);
  assert.deepEqual({ ...setBoundsCalls.at(-1) }, { x: 180, y: 200, width: 240, height: 48 });
  // Changing title reloads HTML once more
  updateTabDragPreview({ action: "move", title: "other.ts", x: 200, y: 220 });
  assert.equal(loadUrlCalls, 2);
  // Blur/close auto-hide hides the floating preview window
  const hidden = hideTabDragPreview();
  assert.equal(hidden.visible, false);
  assert.equal(hideCalls, 1);
  disposeTabDragPreview();

  // Verify main.js binds hideTabDragPreview to blur, render-process-gone, and onMainWindowClosed
  assert.match(mainSource, /mainWindow\.on\("blur",\s*\(\)\s*=>\s*hideTabDragPreview\(mainWindow\)\)/);
  assert.match(mainSource, /"render-process-gone"[\s\S]*hideTabDragPreview\(mainWindow\)/);
  assert.match(mainSource, /onMainWindowClosed:[\s\S]*hideTabDragPreview\(_mainWindow\)/);

  // 2) Verify window-manager closeDialogPending mutex blocks duplicate confirmation dialogs on concurrent close events
  let dialogCalls = 0;
  let resolveDialog = null;
  class FakeMainWindow extends EventEmitter {
    constructor() {
      super();
      this.webContents = Object.assign(new EventEmitter(), {
        id: 501,
        mainFrame: {},
        getZoomFactor: () => 1,
        setWindowOpenHandler() {},
        send() {},
      });
      this._destroyed = false;
      this.closedCount = 0;
    }
    isDestroyed() { return this._destroyed; }
    isMaximized() { return false; }
    isMinimized() { return false; }
    isFullScreen() { return false; }
    getBounds() { return { x: 0, y: 0, width: 1200, height: 800 }; }
    setWindowButtonPosition() {}
    show() {}
    focus() {}
    loadURL() { return Promise.resolve(); }
    loadFile() { return Promise.resolve(); }
    close() {
      let prevented = false;
      this.emit("close", { preventDefault: () => { prevented = true; } });
      if (!prevented) this.closedCount += 1;
    }
  }
  const wmBox = { exports: {} };
  const wmFile = require.resolve("../../window-manager");
  vm.runInNewContext(fs.readFileSync(wmFile, "utf8"), {
    module: wmBox, exports: wmBox.exports, __dirname: desktopRoot, __filename: wmFile,
    process, console, setTimeout, clearTimeout, URL, Buffer, AbortController,
    require(name) {
      if (name === "electron") {
        return {
          BrowserWindow: FakeMainWindow,
          app: { getPath: () => os.tmpdir(), getLocale: () => "en-US", isPackaged: false },
          dialog: {
            showMessageBox: () => {
              dialogCalls += 1;
              return new Promise((resolve) => { resolveDialog = resolve; });
            },
          },
          nativeTheme: { shouldUseDarkColors: true },
          screen: { getAllDisplays: () => [], getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
          shell: { openExternal() {} },
        };
      }
      return requireDesktop(name);
    },
  }, { filename: wmFile });

  const wm = wmBox.exports;
  wm.init({
    windowStateFile: "",
    appendDesktopLog: () => {},
    isHttpUrl: () => false,
    getRendererAdditionalArguments: () => [],
    preloadFile: path.join(desktopRoot, "preload.js"),
    frontendDevUrl: "http://127.0.0.1:5173",
    getAppRoot: () => desktopRoot,
    onMainWindowCloseCancelled: () => {},
  });
  const win = await wm.createMainWindow({ deferShow: true });
  wm.setUnsentReviewComments(win, { count: 2, summary: "2 draft comments" });

  // Trigger 3 overlapping close events while the first dialog is still open
  win.close();
  win.close();
  win.close();
  assert.equal(dialogCalls, 1, "closeDialogPending must prevent duplicate confirmation dialogs");
  assert.equal(win.closedCount, 0);

  // Confirm close: closeDialogPending resets and allows final close through
  resolveDialog({ response: 1 });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(dialogCalls, 1);
  assert.equal(win.closedCount, 1);
});

test("W8DT1-06 & WORKER-01: chat-search-worker uses SQLite FTS5 multi-token search, honors maxScanRows, and streams progressive chunks", async (t) => {
  const { createThreadCatalogStore } = require("../../thread-catalog-store");
  const { runChatSearchAsync, hasFtsTables, buildFtsPrefixExpression } = require("../../chat-search-worker");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-fts5-search-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createThreadCatalogStore({ userData: dir, appVersion: "0.2.4" });
  t.after(async () => { await store.close(); });
  await store.ready();

  await store.upsertThreads("local", [
    { id: "fts-1", title: "OAuth Refresh Pipeline", preview: "Handle token rotation", updatedAt: 5000 },
    { id: "fts-2", title: "Sidebar Bootstrap Perf", preview: "Preload initial SQLite state", updatedAt: 4000 },
    { id: "fts-3", title: "Unrelated Note", preview: "Nothing here", updatedAt: 3000 },
  ], { hostKind: "local", displayName: "Local" });
  await store.upsertTurnSummary({ hostId: "local", threadId: "fts-1", turnId: "t1", summaryText: "Fixed exponential backoff retry" });

  assert.equal(buildFtsPrefixExpression("oauth"), '"oauth"*');
  assert.equal(buildFtsPrefixExpression("backoff"), '"backoff"*');
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(store.dbPath, { readOnly: true });
  t.after(() => db.close());
  assert.equal(hasFtsTables(db), true, "migration v3 must create FTS5 virtual tables");

  const chunks = [];
  const res = await runChatSearchAsync({
    dbPath: store.dbPath,
    query: "oauth backoff",
    hostIds: ["local"],
    maxScanRows: 1000,
    chunkSize: 1,
    onChunk: (chunk) => chunks.push(chunk),
  });
  assert.equal(res.total, 1);
  assert.equal(res.results[0].threadId, "fts-1");
  assert.ok(chunks.length >= 1, "onChunk must emit progressive result batches");

  // W10DW6-05 (a): Verify FTS5 query plan uses VIRTUAL TABLE INDEX without OR LIKE full-table scan
  const { buildCandidateQueryPlan, tokenizeQuery } = require("../../chat-search-worker");
  const plan = buildCandidateQueryPlan(db, {
    hostIds: ["local"],
    includeArchived: false,
    tokens: tokenizeQuery("oauth backoff"),
    maxScanRows: 1000,
  });
  assert.equal(plan.usedFts, true);
  assert.equal(/\bLIKE\b/i.test(plan.sql), false, "FTS5 plan must not OR full-table LIKE scans");
  const explainRows = db.prepare(`EXPLAIN QUERY PLAN ${plan.sql}`).all(...plan.params);
  const explainText = explainRows.map(r => String(r.detail || "")).join("\n");
  assert.match(explainText, /VIRTUAL TABLE INDEX/, "SQLite must execute FTS5 virtual table index");
  assert.equal(/SCAN (?:c|local_thread_catalog)\b/.test(explainText), false, `must not full-table scan local_thread_catalog:\n${explainText}`);

  // W10DW6-05 (b): Resident Worker parentPort streams { type: "chunk" } when streamChunks: true
  const { Worker } = require("node:worker_threads");
  const chatWorker = new Worker(path.join(desktopRoot, "chat-search-worker.js"), { workerData: { resident: true } });
  t.after(async () => { await chatWorker.terminate(); });
  const workerChunks = [];
  const workerResult = await new Promise((resolve, reject) => {
    const onMsg = (msg) => {
      if (msg?.requestId !== "req-stream-1") return;
      if (msg.type === "chunk") {
        workerChunks.push(...msg.items);
        return;
      }
      chatWorker.off("message", onMsg);
      if (msg.ok) resolve(msg.result);
      else reject(new Error(msg.error || "worker failed"));
    };
    chatWorker.on("message", onMsg);
    chatWorker.postMessage({
      type: "search",
      requestId: "req-stream-1",
      payload: {
        dbPath: store.dbPath,
        query: "oauth",
        hostIds: ["local"],
        chunkSize: 1,
        streamChunks: true,
      },
    });
  });
  assert.equal(workerResult.total, 1);
  assert.equal(workerChunks.length, 1, "resident worker must stream chunk messages when streamChunks=true");
  assert.equal(workerChunks[0].threadId, "fts-1");
});

test("W8DT1-13 & W8DT1-14: platform-resilience handles Rosetta, DMG move, Windows EFS errno=6000 stream fallback, relaunch open-url queue, app://- Range serving, and fatal process error sync logging", async (t) => {
  const pr = require("../../platform-resilience");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-platform-resilience-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1) Rosetta 2 detection
  assert.equal(pr.isRunningUnderRosetta({ platform: "darwin", execFileSync: () => "1\n" }), true);
  assert.equal(pr.isRunningUnderRosetta({ platform: "darwin", execFileSync: () => "0\n" }), false);
  assert.equal(pr.isRunningUnderRosetta({ platform: "win32", execFileSync: () => "1\n" }), false);

  // 2) DMG / AppTranslocation detection + single-instance lock release around moveToApplicationsFolder
  assert.equal(pr.isRunningFromDmgOrTranslocatedPath("/Volumes/MiniCode/MiniCode.app/Contents/MacOS/MiniCode"), true);
  assert.equal(pr.isRunningFromDmgOrTranslocatedPath("/private/var/folders/xx/AppTranslocation/ABC/d/MiniCode.app"), true);
  assert.equal(pr.isRunningFromDmgOrTranslocatedPath("/Applications/MiniCode.app/Contents/MacOS/MiniCode"), false);
  const lockCalls = [];
  const cancelRes = pr.maybeMoveToApplications({
    platform: "darwin",
    isPackaged: true,
    env: {},
    app: {
      getPath: () => "/Volumes/MiniCode/MiniCode.app/Contents/MacOS/MiniCode",
      isInApplicationsFolder: () => false,
      releaseSingleInstanceLock: () => lockCalls.push("release"),
      requestSingleInstanceLock: () => lockCalls.push("request"),
      moveToApplicationsFolder: () => { lockCalls.push("move"); return false; },
    },
  });
  assert.equal(cancelRes.status, "canceled");
  assert.deepEqual(lockCalls, ["release", "move", "request"]);

  // 3) Windows EFS errno=6000 decrypted stream fallback & symlink refusal
  const srcDir = path.join(dir, "efs-src");
  const dstDir = path.join(dir, "efs-dst");
  fs.mkdirSync(path.join(srcDir, "nested"), { recursive: true });
  fs.writeFileSync(path.join(srcDir, "nested", "payload.txt"), "decrypted-ok", "utf8");
  const efsErr = Object.assign(new Error("EFS encryption failed"), { errno: 6000 });
  const copyRes = await pr.copyDirectoryAllowDecryptedDestinationOnEncryptionFailure({
    source: srcDir,
    destination: dstDir,
    platform: "win32",
    copy: async () => { throw efsErr; },
  });
  assert.equal(copyRes.fallbackUsed, true);
  assert.equal(fs.readFileSync(path.join(dstDir, "nested", "payload.txt"), "utf8"), "decrypted-ok");

  const symlinkSrc = path.join(dir, "efs-symlink-src");
  fs.mkdirSync(symlinkSrc, { recursive: true });
  fs.symlinkSync(path.join(srcDir, "nested", "payload.txt"), path.join(symlinkSrc, "link.txt"));
  await assert.rejects(
    pr.copyDirectoryAllowDecryptedDestinationOnEncryptionFailure({
      source: symlinkSrc,
      destination: path.join(dir, "efs-symlink-dst"),
      platform: "win32",
      copy: async () => { throw efsErr; },
    }),
    /reparse points/,
  );

  // 4) file:// open-url conversion & relaunch open-events queue
  const sampleFile = path.join(dir, "hello world.md");
  const sampleUrl = require("node:url").pathToFileURL(sampleFile).toString();
  const normalizedFile = pr.normalizeExternalOpenUrl(sampleUrl, () => null);
  assert.deepEqual(normalizedFile, { kind: "file", path: sampleFile });
  const envBox = {};
  assert.equal(pr.serializeRelaunchOpenEvents({ filePaths: [sampleFile], urls: ["minicode://settings"] }, envBox), true);
  assert.deepEqual(pr.consumeRelaunchOpenEvents(envBox), { filePaths: [sampleFile], urls: ["minicode://settings"] });
  assert.deepEqual(pr.consumeRelaunchOpenEvents(envBox), { filePaths: [], urls: [] });

  // 5) app://- privileged protocol handler with Range streaming & traversal rejection
  const distDir = path.join(dir, "dist");
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, "index.html"), "<!doctype html><h1>MiniCode</h1>", "utf8");
  fs.writeFileSync(path.join(distDir, "clip.txt"), "0123456789ABCDEF", "utf8");
  const handler = pr.createAppProtocolHandler({ distDir });

  const indexResp = await handler({ url: "app://-/", headers: new Headers() });
  assert.equal(indexResp.status, 200);
  assert.equal(indexResp.headers.get("accept-ranges"), "bytes");
  assert.match(indexResp.headers.get("content-type"), /^text\/html/);
  assert.equal(await indexResp.text(), "<!doctype html><h1>MiniCode</h1>");

  const rangeResp = await handler({ url: "app://-/clip.txt", headers: new Headers({ range: "bytes=4-9" }) });
  assert.equal(rangeResp.status, 206);
  assert.equal(rangeResp.headers.get("content-range"), "bytes 4-9/16");
  assert.equal(rangeResp.headers.get("content-length"), "6");
  assert.equal(await rangeResp.text(), "456789");

  const badRange = await handler({ url: "app://-/clip.txt", headers: new Headers({ range: "bytes=99-120" }) });
  assert.equal(badRange.status, 416);

  const traversal = await handler({ url: "app://-/%2e%2e/efs-src/nested/payload.txt", headers: new Headers() });
  assert.equal(traversal.status, 403);

  const badHost = await handler({ url: "app://evil/index.html", headers: new Headers() });
  assert.equal(badHost.status, 404);

  // W10DW6-01: realpath blocks symlinks inside distDir pointing outside rootDir; HEAD returns empty body with headers; single registerSchemesAsPrivileged
  const outsideSecret = path.join(dir, "outside-secret.txt");
  fs.writeFileSync(outsideSecret, "TOP_SECRET", "utf8");
  fs.symlinkSync(outsideSecret, path.join(distDir, "escape-link.txt"));
  const symlinkEscape = await handler({ url: "app://-/escape-link.txt", headers: new Headers() });
  assert.equal(symlinkEscape.status, 403, "realpath check must reject symlink escaping distDir");

  const head200 = await handler({ method: "HEAD", url: "app://-/clip.txt", headers: new Headers() });
  assert.equal(head200.status, 200);
  assert.equal(head200.headers.get("content-length"), "16");
  assert.equal(head200.headers.get("accept-ranges"), "bytes");
  assert.equal(await head200.text(), "");

  const head206 = await handler({ method: "HEAD", url: "app://-/clip.txt", headers: new Headers({ range: "bytes=0-3" }) });
  assert.equal(head206.status, 206);
  assert.equal(head206.headers.get("content-range"), "bytes 0-3/16");
  assert.equal(head206.headers.get("content-length"), "4");
  assert.equal(await head206.text(), "");

  const { registerSandboxSchemes, MCP_APP_SCHEME, VISUALIZATION_SCHEME } = require("../../sandbox-services");
  const privilegedCalls = [];
  registerSandboxSchemes(
    { registerSchemesAsPrivileged: (schemes) => privilegedCalls.push(schemes) },
    [pr.APP_PRIVILEGED_SCHEME],
  );
  assert.equal(privilegedCalls.length, 1, "registerSchemesAsPrivileged must be called exactly once");
  assert.deepEqual(privilegedCalls[0].map(s => s.scheme), [MCP_APP_SCHEME, VISUALIZATION_SCHEME, "app"]);
  const mainSrc = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  assert.equal(mainSrc.includes("platformResilience.registerAppProtocolScheme("), false, "main.js must not call registerSchemesAsPrivileged a second time");
  assert.match(mainSrc, /registerSandboxSchemes\(protocol,\s*\[platformResilience\.APP_PRIVILEGED_SCHEME, VSCODE_WEBVIEW_SCHEME\]\)/);

  // W10DW6-02: maybeMoveToApplicationsWithRelaunchEvents serializes BOTH files and rawUrl BEFORE calling moveToApplicationsFolder, and clears on cancel
  const pendingEntries = [
    { id: "e1", target: { kind: "file", path: sampleFile }, rawUrl: null },
    { id: "e2", target: { kind: "settings", section: "appearance" }, rawUrl: "minicode://settings/appearance" },
  ];
  let envSeenDuringMove = null;
  const moveEnv = {};
  const movedResult = pr.maybeMoveToApplicationsWithRelaunchEvents({
    platform: "darwin",
    isPackaged: true,
    pendingEntries,
    env: moveEnv,
    app: {
      getPath: () => "/Volumes/MiniCode/MiniCode.app/Contents/MacOS/MiniCode",
      isInApplicationsFolder: () => false,
      releaseSingleInstanceLock() {},
      requestSingleInstanceLock() {},
      moveToApplicationsFolder() {
        envSeenDuringMove = moveEnv[pr.RELAUNCH_OPEN_EVENTS_ENV] || null;
        return true;
      },
    },
  });
  assert.equal(movedResult.status, "moved");
  assert.ok(envSeenDuringMove, "MINICODE_DESKTOP_RELAUNCH_OPEN_EVENTS must be set BEFORE moveToApplicationsFolder executes");
  assert.deepEqual(JSON.parse(envSeenDuringMove), {
    filePaths: [sampleFile],
    urls: ["minicode://settings/appearance"],
  });

  const cancelEnv = {};
  const cancelMoveRes = pr.maybeMoveToApplicationsWithRelaunchEvents({
    platform: "darwin",
    isPackaged: true,
    pendingEntries,
    env: cancelEnv,
    app: {
      getPath: () => "/Volumes/MiniCode/MiniCode.app/Contents/MacOS/MiniCode",
      isInApplicationsFolder: () => false,
      releaseSingleInstanceLock() {},
      requestSingleInstanceLock() {},
      moveToApplicationsFolder: () => false,
    },
  });
  assert.equal(cancelMoveRes.status, "canceled");
  assert.equal(Object.hasOwn(cancelEnv, pr.RELAUNCH_OPEN_EVENTS_ENV), false, "canceled move must clear relaunch env var");

  // 6) Fatal process error handler logs + sync flushes + triggers recovery on uncaughtException
  const logs = [];
  const incidents = [];
  let flushed = 0;
  let recovered = 0;
  const handleFatal = pr.createFatalProcessErrorHandler({
    isBenignPipeError: (e) => e?.code === "EPIPE",
    appendDesktopLog: (m) => logs.push(m),
    recordDiagnosticIncident: (k, d) => incidents.push({ k, d }),
    flushDesktopLogSync: () => { flushed += 1; },
    onFatalRecovery: () => { recovered += 1; },
  });
  const epipeRes = handleFatal("uncaughtException", Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
  assert.equal(epipeRes.suppressed, true);
  assert.equal(flushed, 0);
  const fatalRes = handleFatal("uncaughtException", new Error("fatal boom"));
  assert.equal(fatalRes.suppressed, false);
  assert.equal(fatalRes.recovered, true);
  assert.equal(flushed, 1);
  assert.equal(incidents.length, 1);
  await new Promise(r => setImmediate(r));
  assert.equal(recovered, 1);
});

test("W9SEAL-09 & W7DT-06: Windows runtime scripts enforce SHA-256 verification, macOS scripts reject unknown arch, and third-party notices filter by platform & deduplicate Rust crates", (t) => {
  const pyPs1 = fs.readFileSync(path.join(desktopRoot, "scripts", "build-python-runtime.ps1"), "utf8");
  assert.match(pyPs1, /009d6bf7e3b2ddca3d784fa09f90fe54336d5b60f0e0f305c37f400bf83cfd3b/);
  assert.match(pyPs1, /Official Python \$PythonVersion embeddable archive failed SHA-256 verification/);
  const clangdPs1 = fs.readFileSync(path.join(desktopRoot, "scripts", "prepare-clangd-runtime.ps1"), "utf8");
  assert.match(clangdPs1, /23412a240756a162e7b98a282f36aa2a23a88db5ce16a0cbc4fef7253768c810/);
  assert.match(clangdPs1, /Official clangd \$taskClangdVersion archive failed SHA-256 verification/);

  for (const scriptName of ["prepare-appshot-runtime.js", "prepare-dictation-runtime.js", "prepare-native-cua-runtime.js"]) {
    const mod = require(`../../scripts/${scriptName}`);
    assert.equal(mod.normalizeMacArchitecture("universal"), "universal");
    assert.equal(mod.normalizeMacArchitecture("arm64"), "arm64");
    assert.equal(mod.normalizeMacArchitecture("x86_64"), "x64");
    assert.throws(() => mod.normalizeMacArchitecture("mips64"), RangeError);
  }

  // W7DT-06: verify collect-third-party-notices.py excludes --others, filters platform triples, supports Unix site-packages, and deduplicates Rust crates
  const noticesScript = path.join(desktopRoot, "scripts", "collect-third-party-notices.py");
  const noticesSrc = fs.readFileSync(noticesScript, "utf8");
  assert.equal(noticesSrc.includes("--others"), false, "collect-third-party-notices.py must not scan untracked files via --others");
  const pythonBin = process.env.MINICODE_TEST_PYTHON || "python3";
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-notices-w7dt06-"));
  t.after(() => fs.rmSync(tmpRepo, { recursive: true, force: true }));
  const probePy = `
import importlib.util, json, pathlib, sys
spec = importlib.util.spec_from_file_location("notices", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
root = pathlib.Path(sys.argv[2])
# Create Unix python-runtime layout
dist = root / "desktop/python-runtime/lib/python3.11/site-packages/demo-1.0.dist-info"
dist.mkdir(parents=True)
(root / "desktop/python-runtime/LICENSE.txt").write_text("PSF-2.0 text", encoding="utf8")
(dist / "METADATA").write_text("Name: demo\\nVersion: 1.0\\nLicense: MIT\\n", encoding="utf8")
(dist / "LICENSE").write_text("Demo MIT License", encoding="utf8")
# Create darwin + win32 prebuilt Rust THIRD_PARTY_NOTICES with shared crate + shared license text
rust_a = "alpha 1.0.0 — MIT\\n\\nSHARED_MIT_TEXT\\n\\nbeta 2.0.0 — MIT\\n\\nSHARED_MIT_TEXT\\n"
rust_b = "alpha 1.0.0 — MIT\\n\\nSHARED_MIT_TEXT\\n\\ngamma 3.0.0 — MIT\\n\\nSHARED_MIT_TEXT\\n"
rust_win = "winonly 9.9.9 — Apache-2.0\\n\\nWIN_ONLY_LICENSE\\n"
for rel, content in [
    ("backend/network/resources/aarch64-apple-darwin/THIRD_PARTY_NOTICES.txt", rust_a),
    ("backend/permissions/resources/execpolicy/aarch64-apple-darwin/THIRD_PARTY_NOTICES.txt", rust_b),
    ("backend/network/resources/x86_64-pc-windows-msvc/THIRD_PARTY_NOTICES.txt", rust_win),
]:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(content, encoding="utf8")
tracked_list = "\\n".join([
    "backend/network/resources/aarch64-apple-darwin/THIRD_PARTY_NOTICES.txt",
    "backend/permissions/resources/execpolicy/aarch64-apple-darwin/THIRD_PARTY_NOTICES.txt",
    "backend/network/resources/x86_64-pc-windows-msvc/THIRD_PARTY_NOTICES.txt",
])
mod.subprocess.check_output = lambda *a, **k: tracked_list
text, count = mod.collect_notices(root, target_platform="darwin")
print(json.dumps({
    "count": count,
    "hasDemo": "demo 1.0" in text,
    "hasAlpha": "Rust crate — alpha 1.0.0" in text,
    "alphaCount": text.count("\\nRust crate — alpha 1.0.0\\n"),
    "hasBeta": "Rust crate — beta 2.0.0" in text,
    "hasGamma": "Rust crate — gamma 3.0.0" in text,
    "hasWinOnly": "winonly" in text,
    "sharedMitOccurrences": text.count("SHARED_MIT_TEXT"),
}))
`;
  const out = require("node:child_process").execFileSync(pythonBin, ["-c", probePy, noticesScript, tmpRepo], { encoding: "utf8" });
  const summary = JSON.parse(out.trim());
  assert.equal(summary.hasDemo, true, "Unix lib/python*/site-packages must be scanned");
  assert.equal(summary.hasAlpha, true);
  assert.equal(summary.alphaCount, 1, "shared Rust crate across network+execpolicy must be deduplicated");
  assert.equal(summary.hasBeta, true);
  assert.equal(summary.hasGamma, true);
  assert.equal(summary.hasWinOnly, false, "darwin build must exclude win32 target triple notices");
  assert.equal(summary.sharedMitOccurrences, 1, "identical Rust crate license bodies must deduplicate via seen table");
});

test("DESK-009: threadCatalogStore removes deleted remote threads via removedThreadIds, authoritativeSnapshot, and removeThread", async (t) => {
  const { createThreadCatalogStore } = require("../../thread-catalog-store");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-desk009-catalog-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createThreadCatalogStore({ userData: dir, appVersion: "0.2.4" });
  t.after(async () => { await store.close(); });
  await store.ready();
  await store.upsertThreads("ssh-remote", [
    { id: "r1", title: "Remote 1", updatedAt: 3000 },
    { id: "r2", title: "Remote 2", updatedAt: 2000 },
    { id: "r3", title: "Remote 3", updatedAt: 1000 },
  ], { hostKind: "ssh", displayName: "Remote", authoritativeSnapshot: true });

  // Partial paginated sync (authoritativeSnapshot: false) removes only explicit removedThreadIds, keeping r3
  await store.upsertThreads("ssh-remote", [
    { id: "r1", title: "Remote 1", updatedAt: 3000 },
  ], { hostKind: "ssh", displayName: "Remote", authoritativeSnapshot: false, removedThreadIds: ["r2"] });
  let listed = await store.listCatalog({ hostId: "ssh-remote" });
  assert.deepEqual(listed.map(x => x.threadId).sort(), ["r1", "r3"]);

  // Authoritative empty snapshot removes all remaining remote threads so cold start doesn't resurrect them
  await store.upsertThreads("ssh-remote", [], { hostKind: "ssh", displayName: "Remote", authoritativeSnapshot: true });
  listed = await store.listCatalog({ hostId: "ssh-remote" });
  assert.deepEqual(listed, []);

  // Re-seed and verify removeThread accepts array of IDs and persists across reopen
  await store.upsertThreads("ssh-remote", [
    { id: "r4", title: "Remote 4", updatedAt: 4000 },
    { id: "r5", title: "Remote 5", updatedAt: 5000 },
  ], { hostKind: "ssh", displayName: "Remote", authoritativeSnapshot: true });
  await store.removeThread("ssh-remote", ["r4"]);
  await store.close();

  const reopened = createThreadCatalogStore({ userData: dir, appVersion: "0.2.4" });
  t.after(async () => { await reopened.close(); });
  await reopened.ready();
  const bootstrap = reopened.getInitialSidebarBootstrap();
  assert.deepEqual(bootstrap.threads.filter(x => x.hostId === "ssh-remote").map(x => x.threadId), ["r5"]);
});
