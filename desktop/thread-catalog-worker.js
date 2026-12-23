"use strict";

/**
 * Dedicated persistent worker_threads SQLite writer engine for MiniCode's
 * cross-host thread catalog, sync watermarks, active turns, automations,
 * and inbox persistence (Codex parity: sqlite-writer.js).
 *
 * Guarantees zero synchronous SQLite writes on the Electron main thread,
 * serialized transactions, PRAGMA busy_timeout = 3000, verified WAL mode
 * with synchronous=NORMAL/FULL fallback, checksummed schema migration ledger
 * with downgrade protection, and automatic corruption quarantine & rebuild.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");

const BUSY_TIMEOUT_MS = 3000;

function stripMarkdownSnippet(text, maxChars = 180) {
  const cleaned = String(text || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^>+\s?/gm, "")
    .replace(/[#*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

function sha256(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex");
}

const RAW_MIGRATIONS = [
  {
    id: "20261201_001_initial_thread_catalog",
    version: 1,
    predecessorId: null,
    sql: `
      CREATE TABLE IF NOT EXISTS local_thread_catalog_hosts (
        host_id TEXT PRIMARY KEY,
        host_kind TEXT NOT NULL DEFAULT 'local',
        display_name TEXT NOT NULL DEFAULT 'Local',
        last_synced_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS local_thread_catalog (
        host_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        workspace_root TEXT NOT NULL DEFAULT '',
        project_id TEXT NOT NULL DEFAULT '',
        branch TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        unread INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        PRIMARY KEY (host_id, thread_id)
      );
      CREATE INDEX IF NOT EXISTS idx_catalog_updated ON local_thread_catalog(archived, updated_at DESC);
      CREATE TABLE IF NOT EXISTS thread_turn_summaries (
        host_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        summary_text TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (host_id, thread_id, turn_id)
      );
    `,
  },
  {
    id: "20261204_002_sync_turns_automations_inbox",
    version: 2,
    predecessorId: "20261201_001_initial_thread_catalog",
    sql: `
      CREATE TABLE IF NOT EXISTS local_thread_catalog_sync_state (
        host_id TEXT PRIMARY KEY,
        watermark_updated_at INTEGER NOT NULL DEFAULT 0,
        last_synced_at INTEGER NOT NULL DEFAULT 0,
        cursor TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'idle',
        last_error TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS local_thread_catalog_metadata (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS active_chat_turns (
        host_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        started_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL DEFAULT '{}',
        PRIMARY KEY (host_id, thread_id)
      );
      CREATE TABLE IF NOT EXISTS automations (
        id TEXT PRIMARY KEY,
        host_id TEXT NOT NULL DEFAULT 'local',
        name TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        schedule_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS automation_runs (
        run_id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL,
        host_id TEXT NOT NULL DEFAULT 'local',
        status TEXT NOT NULL DEFAULT 'completed',
        started_at INTEGER NOT NULL DEFAULT 0,
        finished_at INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS inbox_items (
        id TEXT PRIMARY KEY,
        host_id TEXT NOT NULL DEFAULT 'local',
        thread_id TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'notice',
        title TEXT NOT NULL DEFAULT '',
        read INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_catalog_host_updated ON local_thread_catalog(host_id, archived, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_catalog_workspace ON local_thread_catalog(workspace_root, archived, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_catalog_project ON local_thread_catalog(project_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_turn_summaries_lookup ON thread_turn_summaries(host_id, thread_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_automation_runs_auto ON automation_runs(automation_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_inbox_unread ON inbox_items(read, updated_at DESC);
    `,
  },
  {
    id: "20261205_003_fts5_chat_search",
    version: 3,
    predecessorId: "20261204_002_sync_turns_automations_inbox",
    sql: `
      CREATE VIRTUAL TABLE IF NOT EXISTS local_thread_catalog_fts USING fts5(
        host_id UNINDEXED,
        thread_id,
        title,
        preview,
        branch,
        workspace_root,
        tokenize = 'unicode61 remove_diacritics 2'
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS thread_turn_summaries_fts USING fts5(
        host_id UNINDEXED,
        thread_id UNINDEXED,
        turn_id UNINDEXED,
        summary_text,
        tokenize = 'unicode61 remove_diacritics 2'
      );
      DELETE FROM local_thread_catalog_fts;
      INSERT INTO local_thread_catalog_fts(host_id, thread_id, title, preview, branch, workspace_root)
      SELECT host_id, thread_id, title, preview, branch, workspace_root FROM local_thread_catalog;
      DELETE FROM thread_turn_summaries_fts;
      INSERT INTO thread_turn_summaries_fts(host_id, thread_id, turn_id, summary_text)
      SELECT host_id, thread_id, turn_id, summary_text FROM thread_turn_summaries;

      CREATE TRIGGER IF NOT EXISTS trg_catalog_fts_ai AFTER INSERT ON local_thread_catalog BEGIN
        INSERT INTO local_thread_catalog_fts(host_id, thread_id, title, preview, branch, workspace_root)
        VALUES (new.host_id, new.thread_id, new.title, new.preview, new.branch, new.workspace_root);
      END;
      CREATE TRIGGER IF NOT EXISTS trg_catalog_fts_ad AFTER DELETE ON local_thread_catalog BEGIN
        DELETE FROM local_thread_catalog_fts WHERE host_id = old.host_id AND thread_id = old.thread_id;
      END;
      CREATE TRIGGER IF NOT EXISTS trg_catalog_fts_au AFTER UPDATE ON local_thread_catalog BEGIN
        DELETE FROM local_thread_catalog_fts WHERE host_id = old.host_id AND thread_id = old.thread_id;
        INSERT INTO local_thread_catalog_fts(host_id, thread_id, title, preview, branch, workspace_root)
        VALUES (new.host_id, new.thread_id, new.title, new.preview, new.branch, new.workspace_root);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_summary_fts_ai AFTER INSERT ON thread_turn_summaries BEGIN
        INSERT INTO thread_turn_summaries_fts(host_id, thread_id, turn_id, summary_text)
        VALUES (new.host_id, new.thread_id, new.turn_id, new.summary_text);
      END;
      CREATE TRIGGER IF NOT EXISTS trg_summary_fts_ad AFTER DELETE ON thread_turn_summaries BEGIN
        DELETE FROM thread_turn_summaries_fts WHERE host_id = old.host_id AND thread_id = old.thread_id AND turn_id = old.turn_id;
      END;
      CREATE TRIGGER IF NOT EXISTS trg_summary_fts_au AFTER UPDATE ON thread_turn_summaries BEGIN
        DELETE FROM thread_turn_summaries_fts WHERE host_id = old.host_id AND thread_id = old.thread_id AND turn_id = old.turn_id;
        INSERT INTO thread_turn_summaries_fts(host_id, thread_id, turn_id, summary_text)
        VALUES (new.host_id, new.thread_id, new.turn_id, new.summary_text);
      END;
    `,
  },
  {
    id: "20261206_004_fts5_rowid_triggers",
    version: 4,
    predecessorId: "20261205_003_fts5_chat_search",
    sql: `
      DROP TRIGGER IF EXISTS trg_catalog_fts_ai;
      DROP TRIGGER IF EXISTS trg_catalog_fts_ad;
      DROP TRIGGER IF EXISTS trg_catalog_fts_au;
      DROP TRIGGER IF EXISTS trg_summary_fts_ai;
      DROP TRIGGER IF EXISTS trg_summary_fts_ad;
      DROP TRIGGER IF EXISTS trg_summary_fts_au;

      DELETE FROM local_thread_catalog_fts;
      INSERT INTO local_thread_catalog_fts(rowid, host_id, thread_id, title, preview, branch, workspace_root)
      SELECT rowid, host_id, thread_id, title, preview, branch, workspace_root FROM local_thread_catalog;

      DELETE FROM thread_turn_summaries_fts;
      INSERT INTO thread_turn_summaries_fts(rowid, host_id, thread_id, turn_id, summary_text)
      SELECT rowid, host_id, thread_id, turn_id, summary_text FROM thread_turn_summaries;

      CREATE TRIGGER trg_catalog_fts_ai AFTER INSERT ON local_thread_catalog BEGIN
        INSERT INTO local_thread_catalog_fts(rowid, host_id, thread_id, title, preview, branch, workspace_root)
        VALUES (new.rowid, new.host_id, new.thread_id, new.title, new.preview, new.branch, new.workspace_root);
      END;
      CREATE TRIGGER trg_catalog_fts_ad AFTER DELETE ON local_thread_catalog BEGIN
        DELETE FROM local_thread_catalog_fts WHERE rowid = old.rowid;
      END;
      CREATE TRIGGER trg_catalog_fts_au AFTER UPDATE ON local_thread_catalog BEGIN
        DELETE FROM local_thread_catalog_fts WHERE rowid = old.rowid;
        INSERT INTO local_thread_catalog_fts(rowid, host_id, thread_id, title, preview, branch, workspace_root)
        VALUES (new.rowid, new.host_id, new.thread_id, new.title, new.preview, new.branch, new.workspace_root);
      END;

      CREATE TRIGGER trg_summary_fts_ai AFTER INSERT ON thread_turn_summaries BEGIN
        INSERT INTO thread_turn_summaries_fts(rowid, host_id, thread_id, turn_id, summary_text)
        VALUES (new.rowid, new.host_id, new.thread_id, new.turn_id, new.summary_text);
      END;
      CREATE TRIGGER trg_summary_fts_ad AFTER DELETE ON thread_turn_summaries BEGIN
        DELETE FROM thread_turn_summaries_fts WHERE rowid = old.rowid;
      END;
      CREATE TRIGGER trg_summary_fts_au AFTER UPDATE ON thread_turn_summaries BEGIN
        DELETE FROM thread_turn_summaries_fts WHERE rowid = old.rowid;
        INSERT INTO thread_turn_summaries_fts(rowid, host_id, thread_id, turn_id, summary_text)
        VALUES (new.rowid, new.host_id, new.thread_id, new.turn_id, new.summary_text);
      END;
    `,
  },
];

const SCHEMA_MIGRATIONS = RAW_MIGRATIONS.map((migration) => ({
  ...migration,
  checksum: sha256(migration.sql.trim()),
}));
const LATEST_SCHEMA_VERSION = SCHEMA_MIGRATIONS[SCHEMA_MIGRATIONS.length - 1].version;

function isCorruptionError(error) {
  if (!error) return false;
  if (error.code === "SQLITE_SCHEMA_DOWNGRADE" || error.code === "SQLITE_MIGRATION_CHECKSUM_MISMATCH") {
    return false;
  }
  const msg = String(error.message || error).toLowerCase();
  const errstr = String(error.errstr || "").toLowerCase();
  const code = String(error.errcode || error.code || "").toLowerCase();
  return (
    code.includes("corrupt")
    || code.includes("notadb")
    || msg.includes("database disk image is malformed")
    || msg.includes("file is not a database")
    || msg.includes("sqlite_corrupt")
    || msg.includes("sqlite_notadb")
    || msg.includes("malformed database schema")
    || errstr.includes("malformed")
    || errstr.includes("not a database")
  );
}

function quarantineCorruptDatabase(dbPath) {
  const stamp = `${Date.now()}-${process.pid}`;
  const quarantinedBase = `${dbPath}.corrupt-${stamp}`;
  for (const suffix of ["", "-wal", "-shm"]) {
    const src = `${dbPath}${suffix}`;
    if (!fs.existsSync(src)) continue;
    try {
      fs.renameSync(src, `${quarantinedBase}${suffix}`);
    } catch {
      try { fs.unlinkSync(src); } catch {}
    }
  }
  return quarantinedBase;
}

function createThreadCatalogEngine({
  dbPath,
  appVersion = "",
  busyTimeoutMs = BUSY_TIMEOUT_MS,
  journalMode = "WAL",
} = {}) {
  if (!dbPath || typeof dbPath !== "string") {
    throw new Error("thread-catalog-worker requires a valid dbPath");
  }

  let db = null;
  let actualJournalMode = "unknown";
  let actualSynchronous = "FULL";
  let recoveredFromCorruption = false;
  let quarantinedPath = null;

  function applyPragmas(conn) {
    const safeTimeout = Math.max(500, Math.min(Number(busyTimeoutMs) || BUSY_TIMEOUT_MS, 60_000));
    conn.exec(`PRAGMA busy_timeout = ${Math.floor(safeTimeout)};`);
    conn.exec("PRAGMA foreign_keys = ON;");
    const requestedMode = String(journalMode || "WAL").toUpperCase();
    const safeMode = /^[A-Z]+$/.test(requestedMode) ? requestedMode : "WAL";
    const row = conn.prepare(`PRAGMA journal_mode = ${safeMode};`).get();
    actualJournalMode = String(row?.journal_mode || "").toLowerCase();
    // Codex sqlite-writer parity: only relax synchronous to NORMAL when WAL is confirmed active.
    if (actualJournalMode === "wal") {
      conn.exec("PRAGMA synchronous = NORMAL;");
      actualSynchronous = "NORMAL";
    } else {
      conn.exec("PRAGMA synchronous = FULL;");
      actualSynchronous = "FULL";
    }
  }

  function runQuickCheck(conn) {
    const row = conn.prepare("PRAGMA quick_check(1);").get();
    const result = row ? String(Object.values(row)[0] || "").toLowerCase() : "";
    if (result !== "ok") {
      const error = new Error(`SQLITE_CORRUPT: quick_check failed (${result || "unknown"})`);
      error.code = "SQLITE_CORRUPT";
      throw error;
    }
  }

  function runMigrations(conn) {
    const uvRow = conn.prepare("PRAGMA user_version;").get();
    const currentUserVersion = Number(uvRow?.user_version || 0);
    if (currentUserVersion > LATEST_SCHEMA_VERSION) {
      const error = new Error(
        `Refusing to downgrade thread catalog schema from v${currentUserVersion} to v${LATEST_SCHEMA_VERSION}`,
      );
      error.code = "SQLITE_SCHEMA_DOWNGRADE";
      throw error;
    }

    conn.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id TEXT PRIMARY KEY,
        version INTEGER NOT NULL UNIQUE,
        predecessor_id TEXT,
        checksum TEXT NOT NULL,
        applied_at INTEGER NOT NULL,
        app_version TEXT NOT NULL DEFAULT ''
      );
    `);

    const appliedRows = conn.prepare(
      "SELECT id, version, predecessor_id, checksum, applied_at FROM schema_migrations ORDER BY version ASC",
    ).all();
    const maxAppliedVersion = appliedRows.reduce((max, row) => Math.max(max, Number(row.version || 0)), 0);
    if (maxAppliedVersion > LATEST_SCHEMA_VERSION) {
      const error = new Error(
        `Refusing to downgrade thread catalog migration ledger from v${maxAppliedVersion} to v${LATEST_SCHEMA_VERSION}`,
      );
      error.code = "SQLITE_SCHEMA_DOWNGRADE";
      throw error;
    }

    const appliedById = new Map(appliedRows.map((row) => [row.id, row]));
    for (const migration of SCHEMA_MIGRATIONS) {
      const existing = appliedById.get(migration.id);
      if (existing) {
        if (existing.checksum !== migration.checksum || (existing.predecessor_id || null) !== migration.predecessorId) {
          const error = new Error(
            `Thread catalog migration ledger mismatch for ${migration.id}`,
          );
          error.code = "SQLITE_MIGRATION_CHECKSUM_MISMATCH";
          throw error;
        }
        continue;
      }
      conn.exec("BEGIN IMMEDIATE");
      try {
        conn.exec(migration.sql);
        conn.prepare(`
          INSERT INTO schema_migrations (id, version, predecessor_id, checksum, applied_at, app_version)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(
          migration.id,
          migration.version,
          migration.predecessorId,
          migration.checksum,
          Date.now(),
          String(appVersion || ""),
        );
        conn.exec(`PRAGMA user_version = ${migration.version};`);
        conn.exec("COMMIT");
      } catch (error) {
        try { conn.exec("ROLLBACK"); } catch {}
        throw error;
      }
    }
  }

  function openAndInitialize(allowRecovery = true) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    let conn = null;
    try {
      conn = new DatabaseSync(dbPath);
      applyPragmas(conn);
      runQuickCheck(conn);
      runMigrations(conn);
      db = conn;
      return db;
    } catch (error) {
      if (conn) {
        try { conn.close(); } catch {}
        conn = null;
      }
      if (allowRecovery && isCorruptionError(error)) {
        quarantinedPath = quarantineCorruptDatabase(dbPath);
        recoveredFromCorruption = true;
        return openAndInitialize(false);
      }
      throw error;
    }
  }

  function ensureDb() {
    if (db) return db;
    return openAndInitialize(true);
  }

  function getStatus() {
    const conn = ensureDb();
    const uv = conn.prepare("PRAGMA user_version;").get();
    const bt = conn.prepare("PRAGMA busy_timeout;").get();
    const migrations = conn.prepare(
      "SELECT id, version, predecessor_id, checksum, applied_at FROM schema_migrations ORDER BY version ASC",
    ).all();
    return {
      dbPath,
      schemaVersion: Number(uv?.user_version || 0),
      busyTimeoutMs: Number(bt?.timeout ?? bt?.busy_timeout ?? busyTimeoutMs),
      journalMode: actualJournalMode,
      synchronous: actualSynchronous,
      recoveredFromCorruption,
      quarantinedPath,
      migrations: migrations.map((row) => ({
        id: row.id,
        version: row.version,
        predecessorId: row.predecessor_id || null,
        checksum: row.checksum,
        appliedAt: row.applied_at,
      })),
    };
  }

  function upsertHost({ hostId = "local", hostKind = "local", displayName = "Local" } = {}) {
    const conn = ensureDb();
    const now = Date.now();
    const resolvedId = String(hostId || "local");
    conn.prepare(`
      INSERT INTO local_thread_catalog_hosts (host_id, host_kind, display_name, last_synced_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(host_id) DO UPDATE SET
        host_kind = excluded.host_kind,
        display_name = excluded.display_name,
        last_synced_at = excluded.last_synced_at
    `).run(resolvedId, String(hostKind || "local"), String(displayName || resolvedId || "Local"), now);
    return { hostId: resolvedId, lastSyncedAt: now };
  }

  function upsertThreads({
    hostId = "local",
    entries = [],
    hostKind = "local",
    displayName,
    syncWatermark,
    removedThreadIds = [],
    authoritativeSnapshot = false,
  } = {}) {
    if (!Array.isArray(entries)) return { upserted: 0, removed: 0 };
    const conn = ensureDb();
    const resolvedHostId = String(hostId || "local");
    upsertHost({
      hostId: resolvedHostId,
      hostKind,
      displayName: displayName || (resolvedHostId === "local" ? "Local" : resolvedHostId),
    });
    const stmt = conn.prepare(`
      INSERT INTO local_thread_catalog (
        host_id, thread_id, title, preview, workspace_root, project_id, branch,
        updated_at, created_at, archived, pinned, unread, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(host_id, thread_id) DO UPDATE SET
        title = excluded.title,
        preview = excluded.preview,
        workspace_root = excluded.workspace_root,
        project_id = excluded.project_id,
        branch = excluded.branch,
        updated_at = excluded.updated_at,
        created_at = CASE WHEN excluded.created_at > 0 THEN excluded.created_at ELSE local_thread_catalog.created_at END,
        archived = excluded.archived,
        pinned = excluded.pinned,
        unread = excluded.unread,
        metadata_json = excluded.metadata_json
    `);
    let count = 0;
    let removedCount = 0;
    let maxUpdatedAt = Number(syncWatermark || 0) || 0;
    const keptIds = new Set();
    conn.exec("BEGIN IMMEDIATE");
    try {
      for (const item of entries) {
        if (!item || typeof item !== "object") continue;
        const threadId = String(item.threadId || item.id || item.conversationId || "").trim();
        if (!threadId) continue;
        keptIds.add(threadId);
        const title = stripMarkdownSnippet(item.title || "", 160);
        const preview = stripMarkdownSnippet(item.preview || item.lastMessage || item.last_message || "", 240);
        const workspaceRoot = String(item.workspaceRoot || item.workspace_root || item.cwd || "").trim();
        const projectId = String(item.projectId || item.project_id || "").trim();
        const branch = String(item.branch || item.git_branch || "").trim();
        const rawUpdated = item.updatedAt ?? item.updated_at;
        const parsedUpdated = typeof rawUpdated === "string" && Number.isNaN(Number(rawUpdated))
          ? Date.parse(rawUpdated)
          : Number(rawUpdated);
        const updatedAt = Number.isFinite(parsedUpdated) && parsedUpdated > 0 ? Math.floor(parsedUpdated) : Date.now();
        const rawCreated = item.createdAt ?? item.created_at;
        const parsedCreated = typeof rawCreated === "string" && Number.isNaN(Number(rawCreated))
          ? Date.parse(rawCreated)
          : Number(rawCreated);
        const createdAt = Number.isFinite(parsedCreated) && parsedCreated > 0 ? Math.floor(parsedCreated) : updatedAt;
        const archived = item.archived ? 1 : 0;
        const pinned = item.pinned ? 1 : 0;
        const unread = item.unread ? 1 : 0;
        const metadataJson = JSON.stringify(item.metadata && typeof item.metadata === "object" ? item.metadata : {});
        stmt.run(
          resolvedHostId, threadId, title, preview, workspaceRoot, projectId, branch,
          updatedAt, createdAt, archived, pinned, unread, metadataJson,
        );
        if (updatedAt > maxUpdatedAt) maxUpdatedAt = updatedAt;
        count += 1;
      }
      const toDelete = new Set();
      if (Array.isArray(removedThreadIds)) {
        for (const rawId of removedThreadIds) {
          const clean = String(rawId || "").trim();
          if (clean && !keptIds.has(clean)) toDelete.add(clean);
        }
      }
      if (authoritativeSnapshot === true) {
        const existingRows = conn.prepare("SELECT thread_id FROM local_thread_catalog WHERE host_id = ?").all(resolvedHostId);
        for (const row of existingRows) {
          const existingId = String(row?.thread_id || "").trim();
          if (existingId && !keptIds.has(existingId)) {
            toDelete.add(existingId);
          }
        }
      }
      if (toDelete.size > 0) {
        const delCatalog = conn.prepare("DELETE FROM local_thread_catalog WHERE host_id = ? AND thread_id = ?");
        const delSummary = conn.prepare("DELETE FROM thread_turn_summaries WHERE host_id = ? AND thread_id = ?");
        const delActive = conn.prepare("DELETE FROM active_chat_turns WHERE host_id = ? AND thread_id = ?");
        for (const deadId of toDelete) {
          const info = delCatalog.run(resolvedHostId, deadId);
          delSummary.run(resolvedHostId, deadId);
          delActive.run(resolvedHostId, deadId);
          removedCount += Number(info?.changes || 0);
        }
      }
      const now = Date.now();
      conn.prepare(`
        INSERT INTO local_thread_catalog_sync_state (
          host_id, watermark_updated_at, last_synced_at, cursor, status, last_error
        ) VALUES (?, ?, ?, '', 'ok', '')
        ON CONFLICT(host_id) DO UPDATE SET
          watermark_updated_at = MAX(local_thread_catalog_sync_state.watermark_updated_at, excluded.watermark_updated_at),
          last_synced_at = excluded.last_synced_at,
          status = 'ok',
          last_error = ''
      `).run(resolvedHostId, maxUpdatedAt, now);
      conn.exec("COMMIT");
    } catch (error) {
      try { conn.exec("ROLLBACK"); } catch {}
      throw error;
    }
    return { upserted: count, removed: removedCount, watermarkUpdatedAt: maxUpdatedAt };
  }

  function upsertTurnSummary({ hostId = "local", threadId, turnId, summaryText } = {}) {
    if (!threadId || !turnId) return false;
    const conn = ensureDb();
    conn.prepare(`
      INSERT INTO thread_turn_summaries (host_id, thread_id, turn_id, summary_text, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(host_id, thread_id, turn_id) DO UPDATE SET
        summary_text = excluded.summary_text,
        updated_at = excluded.updated_at
    `).run(
      String(hostId || "local"),
      String(threadId),
      String(turnId),
      stripMarkdownSnippet(summaryText || "", 320),
      Date.now(),
    );
    return true;
  }

  function removeThread({ hostId = "local", threadId, threadIds } = {}) {
    const ids = [];
    if (typeof threadId === "string" && threadId.trim()) ids.push(threadId.trim());
    if (Array.isArray(threadIds)) {
      for (const raw of threadIds) {
        const clean = String(raw || "").trim();
        if (clean) ids.push(clean);
      }
    }
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) return { removed: 0 };
    const conn = ensureDb();
    const h = String(hostId || "local");
    let removed = 0;
    conn.exec("BEGIN IMMEDIATE");
    try {
      const delCatalog = conn.prepare("DELETE FROM local_thread_catalog WHERE host_id = ? AND thread_id = ?");
      const delSummary = conn.prepare("DELETE FROM thread_turn_summaries WHERE host_id = ? AND thread_id = ?");
      const delActive = conn.prepare("DELETE FROM active_chat_turns WHERE host_id = ? AND thread_id = ?");
      for (const t of uniqueIds) {
        const info = delCatalog.run(h, t);
        delSummary.run(h, t);
        delActive.run(h, t);
        removed += Number(info?.changes || 0);
      }
      conn.exec("COMMIT");
      return { removed };
    } catch (error) {
      try { conn.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }

  function getSyncState({ hostId = "local" } = {}) {
    const conn = ensureDb();
    const row = conn.prepare(`
      SELECT host_id, watermark_updated_at, last_synced_at, cursor, status, last_error
      FROM local_thread_catalog_sync_state
      WHERE host_id = ?
    `).get(String(hostId || "local"));
    if (!row) return null;
    return {
      hostId: row.host_id,
      watermarkUpdatedAt: row.watermark_updated_at,
      lastSyncedAt: row.last_synced_at,
      cursor: row.cursor,
      status: row.status,
      lastError: row.last_error,
    };
  }

  function upsertActiveTurn({ hostId = "local", threadId, turnId, status = "running", payload = {} } = {}) {
    if (!threadId || !turnId) return false;
    const conn = ensureDb();
    const now = Date.now();
    conn.prepare(`
      INSERT INTO active_chat_turns (host_id, thread_id, turn_id, status, started_at, updated_at, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(host_id, thread_id) DO UPDATE SET
        turn_id = excluded.turn_id,
        status = excluded.status,
        updated_at = excluded.updated_at,
        payload_json = excluded.payload_json
    `).run(
      String(hostId || "local"),
      String(threadId),
      String(turnId),
      String(status || "running"),
      now,
      now,
      JSON.stringify(payload && typeof payload === "object" ? payload : {}),
    );
    return true;
  }

  function clearActiveTurn({ hostId = "local", threadId } = {}) {
    if (!threadId) return false;
    const conn = ensureDb();
    conn.prepare("DELETE FROM active_chat_turns WHERE host_id = ? AND thread_id = ?").run(
      String(hostId || "local"),
      String(threadId),
    );
    return true;
  }

  function listCatalog({ hostId = null, includeArchived = false, limit = 200 } = {}) {
    const conn = ensureDb();
    const bounded = Math.max(1, Math.min(Number(limit) || 200, 1000));
    const where = [];
    const params = [];
    if (hostId) {
      where.push("host_id = ?");
      params.push(String(hostId));
    }
    if (!includeArchived) where.push("archived = 0");
    const sql = `
      SELECT host_id, thread_id, title, preview, workspace_root, project_id, branch,
             updated_at, created_at, archived, pinned, unread, metadata_json
      FROM local_thread_catalog
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY pinned DESC, updated_at DESC
      LIMIT ?
    `;
    params.push(bounded);
    return conn.prepare(sql).all(...params).map((row) => ({
      hostId: row.host_id,
      threadId: row.thread_id,
      title: row.title,
      preview: row.preview,
      workspaceRoot: row.workspace_root,
      projectId: row.project_id,
      branch: row.branch,
      updatedAt: row.updated_at,
      createdAt: row.created_at,
      archived: Boolean(row.archived),
      pinned: Boolean(row.pinned),
      unread: Boolean(row.unread),
      metadata: (() => { try { return JSON.parse(row.metadata_json || "{}"); } catch { return {}; } })(),
    }));
  }

  function getBootstrap({ limit = 120 } = {}) {
    const conn = ensureDb();
    const hosts = conn.prepare(`
      SELECT host_id, host_kind, display_name, last_synced_at
      FROM local_thread_catalog_hosts
      ORDER BY CASE WHEN host_id = 'local' THEN 0 ELSE 1 END, last_synced_at DESC
    `).all().map((row) => ({
      hostId: row.host_id,
      hostKind: row.host_kind,
      displayName: row.display_name,
      lastSyncedAt: row.last_synced_at,
    }));
    const threads = listCatalog({ includeArchived: false, limit });
    return { hosts, threads, dbPath };
  }

  function resolveConversationsDirectory({ dataRoot = "", conversationsDir = "" } = {}) {
    if (conversationsDir && typeof conversationsDir === "string") {
      return conversationsDir;
    }
    if (!dataRoot || typeof dataRoot !== "string") return "";
    const directDataConversations = path.join(dataRoot, "data", "conversations");
    if (fs.existsSync(directDataConversations)) return directDataConversations;
    const directConversations = path.join(dataRoot, "conversations");
    if (fs.existsSync(directConversations)) return directConversations;
    return directDataConversations;
  }

  function parseTimestampMs(raw, fallbackMs) {
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
    if (typeof raw === "string" && raw.trim()) {
      const asNum = Number(raw);
      if (Number.isFinite(asNum) && asNum > 0) return Math.floor(asNum);
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
    }
    return Number.isFinite(fallbackMs) && fallbackMs > 0 ? Math.floor(fallbackMs) : Date.now();
  }

  function syncFromLocalStorage({
    dataRoot = "",
    conversationsDir = "",
    hostId = "local",
    hostKind = "local",
    displayName = "Local",
  } = {}) {
    const dir = resolveConversationsDirectory({ dataRoot, conversationsDir });
    if (!dir || !fs.existsSync(dir)) {
      return { upserted: 0, removed: 0, scanned: 0, skipped: true, conversationsDir: dir };
    }
    let dirEntries;
    try {
      dirEntries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return { upserted: 0, removed: 0, scanned: 0, skipped: true, conversationsDir: dir };
    }

    const pinnedIds = new Set();
    const pinnedPath = path.join(dir, ".pinned-thread-order.json");
    if (fs.existsSync(pinnedPath)) {
      try {
        const pinnedDoc = JSON.parse(fs.readFileSync(pinnedPath, "utf8"));
        if (Array.isArray(pinnedDoc?.thread_ids)) {
          for (const id of pinnedDoc.thread_ids) {
            if (typeof id === "string" && id.trim()) pinnedIds.add(id.trim());
          }
        }
      } catch {
        // Ignore unreadable pin-order hint file
      }
    }

    const manifestIds = new Set();
    const manifestFiles = [];
    const legacyMetaFiles = [];
    for (const dirent of dirEntries) {
      if (!dirent.isFile()) continue;
      const name = dirent.name;
      if (!name || name.startsWith(".")) continue;
      if (name.endsWith(".manifest.json")) {
        const id = name.slice(0, -".manifest.json".length);
        if (id && !id.includes(".")) {
          manifestIds.add(id);
          manifestFiles.push({ id, filePath: path.join(dir, name) });
        }
      } else if (name.endsWith(".meta.json")) {
        const stem = name.slice(0, -".meta.json".length);
        // Skip per-generation checkpoints `<id>.g1.meta.json`; only scan legacy `<id>.meta.json`.
        if (stem && !stem.includes(".")) {
          legacyMetaFiles.push({ id: stem, filePath: path.join(dir, name) });
        }
      }
    }

    const entries = [];
    const deletedIds = [];
    let scanned = 0;

    const collectRecord = (fallbackId, meta, { deleted = false, readReceipt = null, revision = 0, mtimeMs = 0 } = {}) => {
      const threadId = String(meta?.id || fallbackId || "").trim();
      if (!threadId) return;
      if (deleted) {
        deletedIds.push(threadId);
        return;
      }
      if (!meta || typeof meta !== "object") return;
      if (meta.ephemeral === true) return;
      if (meta.conversation_type && meta.conversation_type !== "main") return;
      if (typeof meta.parent_conversation_id === "string" && meta.parent_conversation_id.trim()) return;

      const updatedAt = parseTimestampMs(meta.updated_at || meta.content_updated_at, mtimeMs);
      const createdAt = parseTimestampMs(meta.created_at, updatedAt);
      const unread = Boolean(
        meta.has_unread_turn
        || (readReceipt && typeof readReceipt === "object" && readReceipt.unread === true),
      );
      entries.push({
        threadId,
        title: String(meta.title || "New chat"),
        preview: String(meta.summary || meta.compaction_summary || ""),
        workspaceRoot: String(meta.workspace_root || meta.execution_cwd || ""),
        projectId: String(meta.project_id || ""),
        branch: String(meta.git_branch || ""),
        updatedAt,
        createdAt,
        archived: Boolean(meta.archived),
        pinned: Boolean(meta.pinned || pinnedIds.has(threadId)),
        unread,
        metadata: {
          messageCount: Number(meta.message_count || 0),
          revision: Number(revision || meta.revision || 0),
          worktreePath: String(meta.worktree_path || ""),
          threadSource: String(meta.thread_source || "user"),
        },
      });
    };

    for (const item of manifestFiles) {
      scanned += 1;
      try {
        const stat = fs.statSync(item.filePath);
        const manifest = JSON.parse(fs.readFileSync(item.filePath, "utf8"));
        if (!manifest || typeof manifest !== "object") continue;
        const cid = String(manifest.conversation_id || manifest.metadata?.id || item.id).trim();
        collectRecord(cid, manifest.metadata, {
          deleted: manifest.deleted === true,
          readReceipt: manifest.read_receipt || null,
          revision: manifest.revision || manifest.current_generation || 0,
          mtimeMs: stat.mtimeMs,
        });
      } catch {
        // Skip corrupt/partially written manifest file without aborting catalog sync
      }
    }

    for (const item of legacyMetaFiles) {
      if (manifestIds.has(item.id)) continue;
      scanned += 1;
      try {
        const stat = fs.statSync(item.filePath);
        const meta = JSON.parse(fs.readFileSync(item.filePath, "utf8"));
        collectRecord(item.id, meta, { mtimeMs: stat.mtimeMs });
      } catch {
        // Skip unreadable legacy metadata file
      }
    }

    const upsertRes = upsertThreads({
      hostId,
      entries,
      hostKind,
      displayName,
    });
    let removed = 0;
    for (const deletedId of deletedIds) {
      removed += removeThread({ hostId, threadId: deletedId }).removed;
    }
    return {
      upserted: upsertRes.upserted,
      removed,
      scanned,
      watermarkUpdatedAt: upsertRes.watermarkUpdatedAt,
      conversationsDir: dir,
    };
  }

  function close() {
    if (db) {
      try { db.close(); } catch {}
      db = null;
    }
    return { closed: true };
  }

  function dispatch(op, payload = {}) {
    switch (op) {
      case "init":
      case "getStatus":
        return getStatus();
      case "upsertHost":
        return upsertHost(payload);
      case "upsertThreads":
        return upsertThreads(payload);
      case "upsertTurnSummary":
        return upsertTurnSummary(payload);
      case "removeThread":
        return removeThread(payload);
      case "getSyncState":
        return getSyncState(payload);
      case "upsertActiveTurn":
        return upsertActiveTurn(payload);
      case "clearActiveTurn":
        return clearActiveTurn(payload);
      case "listCatalog":
        return listCatalog(payload);
      case "getBootstrap":
        return getBootstrap(payload);
      case "syncFromLocalStorage":
        return syncFromLocalStorage(payload);
      case "close":
        return close();
      default:
        throw new Error(`Unsupported thread catalog worker op: ${String(op)}`);
    }
  }

  return {
    dbPath,
    dispatch,
    getStatus,
    upsertHost,
    upsertThreads,
    upsertTurnSummary,
    removeThread,
    getSyncState,
    upsertActiveTurn,
    clearActiveTurn,
    listCatalog,
    getBootstrap,
    syncFromLocalStorage,
    close,
  };
}

if (parentPort && workerData && workerData.dbPath) {
  const engine = createThreadCatalogEngine(workerData);
  let queue = Promise.resolve();
  parentPort.on("message", (message) => {
    if (!message || typeof message !== "object") return;
    const { id, op, payload } = message;
    queue = queue.then(() => {
      try {
        const result = engine.dispatch(op, payload);
        parentPort.postMessage({ id, ok: true, result });
        if (op === "close") {
          parentPort.close();
        }
      } catch (error) {
        parentPort.postMessage({
          id,
          ok: false,
          error: error?.message || String(error),
          code: error?.code || undefined,
        });
      }
    });
  });
}

module.exports = {
  BUSY_TIMEOUT_MS,
  LATEST_SCHEMA_VERSION,
  SCHEMA_MIGRATIONS,
  createThreadCatalogEngine,
  isCorruptionError,
  quarantineCorruptDatabase,
  stripMarkdownSnippet,
};
