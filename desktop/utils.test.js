"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { isProbablyTextBuffer, rotateDesktopLogIfOversized } = require("./utils");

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

test("W8DT1-05: thread-catalog-store runs SQLite writes in a worker thread with PRAGMAs, migrations, downgrade guard, corruption quarantine, and backend sync", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const { createThreadCatalogStore, LATEST_SCHEMA_VERSION, BUSY_TIMEOUT_MS } = require("./thread-catalog-store");
  const { runChatSearch } = require("./chat-search-worker");

  // 1. Worker-backed store: WAL + busy_timeout=3000 + schema_migrations + syncFromBackend + warm bootstrap cache + concurrent search worker.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-catalog-worker-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = createThreadCatalogStore({ userData: dir, appVersion: "0.2.4" });
  t.after(async () => { await store.close(); });

  const status = await store.ready();
  assert.equal(status.schemaVersion, LATEST_SCHEMA_VERSION);
  assert.equal(status.busyTimeoutMs, BUSY_TIMEOUT_MS);
  assert.equal(status.journalMode, "wal");
  assert.equal(status.synchronous, "NORMAL");
  assert.equal(status.migrations.length, 2);
  assert.equal(status.migrations[0].predecessorId, null);
  assert.equal(status.migrations[1].predecessorId, status.migrations[0].id);

  const syncRes = await store.syncFromBackend({
    apiBaseUrl: "http://127.0.0.1:18080",
    runtimeToken: "tok",
    fetchImpl: async (url, opts) => {
      assert.equal(url, "http://127.0.0.1:18080/api/conversations");
      assert.equal(opts.headers["X-MiniCode-Token"], "tok");
      return {
        ok: true,
        json: async () => ([
          { id: "conv-1", title: "**Auth Fix**", preview: "Resolved `token` expiry", workspace_root: "/repo/a", updated_at: 2000 },
          { id: "conv-2", title: "UI Polish", preview: "Adjusted sidebar", workspace_root: "/repo/b", updated_at: 1500, pinned: true },
        ]),
      };
    },
  });
  assert.equal(syncRes.upserted, 2);

  await store.upsertTurnSummary({ hostId: "local", threadId: "conv-1", turnId: "t1", summaryText: "Added **refresh** guard" });
  const listed = await store.listCatalog();
  assert.equal(listed.length, 2);
  assert.equal(listed[0].threadId, "conv-2"); // pinned sorts first
  assert.equal(listed[1].title, "Auth Fix");

  const bootstrap = store.getInitialSidebarBootstrap();
  assert.equal(bootstrap.hosts.length, 1);
  assert.equal(bootstrap.threads.length, 2);

  const syncState = await store.getSyncState("local");
  assert.equal(syncState.watermarkUpdatedAt, 2000);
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
