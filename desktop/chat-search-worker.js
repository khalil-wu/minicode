"use strict";

/**
 * Off-main-thread cross-host chat search worker (Codex parity: chat-search-worker.js).
 * Queries the local SQLite multi-host thread catalog + turn summaries without
 * blocking Electron's main thread.
 */

const fs = require("node:fs");
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const { stripMarkdownSnippet } = require("./thread-catalog-store");

function runChatSearch({ dbPath, query, hostIds = null, includeArchived = false, limit = 50 }) {
  if (!dbPath || !fs.existsSync(dbPath)) return { query: String(query || ""), results: [] };
  const normalizedQuery = String(query || "").trim().toLowerCase();
  const bounded = Math.max(1, Math.min(Number(limit) || 50, 200));
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 3000;");
    const where = [];
    const params = [];
    if (!includeArchived) where.push("c.archived = 0");
    if (Array.isArray(hostIds) && hostIds.length > 0) {
      where.push(`c.host_id IN (${hostIds.map(() => "?").join(",")})`);
      params.push(...hostIds.map(String));
    }
    const rows = db.prepare(`
      SELECT c.host_id, c.thread_id, c.title, c.preview, c.workspace_root, c.project_id, c.branch,
             c.updated_at, c.created_at, c.archived, c.pinned, c.unread,
             h.host_kind, h.display_name AS host_name
      FROM local_thread_catalog c
      LEFT JOIN local_thread_catalog_hosts h ON h.host_id = c.host_id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY c.updated_at DESC
      LIMIT 1000
    `).all(...params);

    const summaryRows = db.prepare(`
      SELECT host_id, thread_id, summary_text
      FROM thread_turn_summaries
      ORDER BY updated_at DESC
      LIMIT 2000
    `).all();
    const summariesByKey = new Map();
    for (const row of summaryRows) {
      const key = `${row.host_id}:${row.thread_id}`;
      const list = summariesByKey.get(key) || [];
      if (list.length < 5) list.push(row.summary_text);
      summariesByKey.set(key, list);
    }

    const scored = [];
    for (const row of rows) {
      const title = String(row.title || "");
      const preview = String(row.preview || "");
      const branch = String(row.branch || "");
      const workspaceRoot = String(row.workspace_root || "");
      const summaries = summariesByKey.get(`${row.host_id}:${row.thread_id}`) || [];
      let score = 0;
      let snippet = preview;
      if (!normalizedQuery) {
        score = row.pinned ? 200 : 100;
      } else {
        const lowerTitle = title.toLowerCase();
        const lowerPreview = preview.toLowerCase();
        const lowerBranch = branch.toLowerCase();
        const lowerWs = workspaceRoot.toLowerCase();
        if (lowerTitle === normalizedQuery) score += 1000;
        else if (lowerTitle.startsWith(normalizedQuery)) score += 700;
        else if (lowerTitle.includes(normalizedQuery)) score += 500;
        if (lowerPreview.includes(normalizedQuery)) score += 250;
        if (lowerBranch.includes(normalizedQuery)) score += 200;
        if (lowerWs.includes(normalizedQuery)) score += 120;
        for (const summary of summaries) {
          if (summary.toLowerCase().includes(normalizedQuery)) {
            score += 300;
            snippet = summary;
            break;
          }
        }
        if (score === 0) continue;
      }
      scored.push({
        hostId: row.host_id,
        hostKind: row.host_kind || "local",
        hostName: row.host_name || row.host_id,
        threadId: row.thread_id,
        title: stripMarkdownSnippet(title, 140),
        snippet: stripMarkdownSnippet(snippet, 200),
        workspaceRoot,
        projectId: row.project_id,
        branch,
        updatedAt: row.updated_at,
        createdAt: row.created_at,
        archived: Boolean(row.archived),
        pinned: Boolean(row.pinned),
        unread: Boolean(row.unread),
        score,
      });
    }
    scored.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
    return { query: String(query || ""), results: scored.slice(0, bounded) };
  } finally {
    db.close();
  }
}

if (parentPort && workerData) {
  try {
    parentPort.postMessage({ ok: true, result: runChatSearch(workerData) });
  } catch (error) {
    parentPort.postMessage({ ok: false, error: error?.message || String(error) });
  }
}

module.exports = { runChatSearch };
