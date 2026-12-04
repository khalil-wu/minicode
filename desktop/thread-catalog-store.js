"use strict";

/**
 * Local SQLite cross-host thread catalog and cold-start sidebar bootstrap store
 * (Codex parity: sqlite-writer.js local_thread_catalog / local_thread_catalog_hosts /
 * thread_turn_summaries + preload getInitialSidebarBootstrap).
 */

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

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

function createThreadCatalogStore({ userData }) {
  const dbPath = path.join(userData, "thread-catalog.sqlite");
  let db = null;

  function ensureDb() {
    if (db) return db;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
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
    `);
    return db;
  }

  function upsertHost({ hostId = "local", hostKind = "local", displayName = "Local" } = {}) {
    const conn = ensureDb();
    const now = Date.now();
    conn.prepare(`
      INSERT INTO local_thread_catalog_hosts (host_id, host_kind, display_name, last_synced_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(host_id) DO UPDATE SET
        host_kind = excluded.host_kind,
        display_name = excluded.display_name,
        last_synced_at = excluded.last_synced_at
    `).run(String(hostId || "local"), String(hostKind || "local"), String(displayName || hostId || "Local"), now);
  }

  function upsertThreads(hostId, entries = [], { hostKind = "local", displayName } = {}) {
    if (!Array.isArray(entries)) return 0;
    const conn = ensureDb();
    const resolvedHostId = String(hostId || "local");
    upsertHost({ hostId: resolvedHostId, hostKind, displayName: displayName || (resolvedHostId === "local" ? "Local" : resolvedHostId) });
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
    conn.exec("BEGIN");
    try {
      for (const item of entries) {
        if (!item || typeof item !== "object") continue;
        const threadId = String(item.threadId || item.id || item.conversationId || "").trim();
        if (!threadId) continue;
        const title = stripMarkdownSnippet(item.title || "", 160);
        const preview = stripMarkdownSnippet(item.preview || item.lastMessage || "", 240);
        const workspaceRoot = String(item.workspaceRoot || item.workspace_root || "").trim();
        const projectId = String(item.projectId || item.project_id || "").trim();
        const branch = String(item.branch || "").trim();
        const updatedAt = Number(item.updatedAt || item.updated_at || Date.now()) || 0;
        const createdAt = Number(item.createdAt || item.created_at || updatedAt) || 0;
        const archived = item.archived ? 1 : 0;
        const pinned = item.pinned ? 1 : 0;
        const unread = item.unread ? 1 : 0;
        const metadataJson = JSON.stringify(item.metadata && typeof item.metadata === "object" ? item.metadata : {});
        stmt.run(
          resolvedHostId, threadId, title, preview, workspaceRoot, projectId, branch,
          updatedAt, createdAt, archived, pinned, unread, metadataJson,
        );
        count += 1;
      }
      conn.exec("COMMIT");
    } catch (error) {
      conn.exec("ROLLBACK");
      throw error;
    }
    return count;
  }

  function upsertTurnSummary({ hostId = "local", threadId, turnId, summaryText }) {
    if (!threadId || !turnId) return false;
    const conn = ensureDb();
    conn.prepare(`
      INSERT INTO thread_turn_summaries (host_id, thread_id, turn_id, summary_text, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(host_id, thread_id, turn_id) DO UPDATE SET
        summary_text = excluded.summary_text,
        updated_at = excluded.updated_at
    `).run(String(hostId || "local"), String(threadId), String(turnId), stripMarkdownSnippet(summaryText || "", 320), Date.now());
    return true;
  }

  function listCatalog({ hostId = null, includeArchived = false, limit = 200 } = {}) {
    const conn = ensureDb();
    const bounded = Math.max(1, Math.min(Number(limit) || 200, 1000));
    const where = [];
    const params = [];
    if (hostId) { where.push("host_id = ?"); params.push(String(hostId)); }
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

  function getInitialSidebarBootstrap({ limit = 120 } = {}) {
    try {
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
    } catch {
      return { hosts: [], threads: [], dbPath };
    }
  }

  function close() {
    if (db) {
      try { db.close(); } catch {}
      db = null;
    }
  }

  return {
    dbPath,
    upsertHost,
    upsertThreads,
    upsertTurnSummary,
    listCatalog,
    getInitialSidebarBootstrap,
    close,
  };
}

module.exports = { createThreadCatalogStore, stripMarkdownSnippet };
