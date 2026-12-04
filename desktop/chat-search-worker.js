"use strict";

/**
 * Resident off-main-thread cross-host chat search worker (Codex parity: W8DT1-06 / chat-search-worker.js).
 * Supports reusable resident mode via `parentPort.on("message")` with request-ID
 * cancellation, multi-token matching, host-scoped SQL filtering, delegation/selection
 * wrapper stripping, and cursor pagination.
 */

const fs = require("node:fs");
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const { stripMarkdownSnippet } = require("./thread-catalog-store");

const MAX_CATALOG_SCAN_ROWS = 5_000;
const MAX_SUMMARY_SCAN_ROWS = 10_000;

function cleanProjectedText(raw, maxLen = 200) {
  let text = String(raw || "");
  text = text.replace(/<codex_delegation>[\s\S]*?<\/codex_delegation>/gi, " ");
  text = text.replace(/^#\s*Selected text:\s*[\r\n]+(?:##\s*Selection\s+\d+[\s\S]*?(?:\r?\n\r?\n|$))*/i, " ");
  text = text.replace(/<\/?u>/gi, "");
  return stripMarkdownSnippet(text, maxLen);
}

function tokenizeQuery(query) {
  return String(query || "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 12);
}

function escapeLikeToken(token) {
  return token.replace(/[\\%_]/g, "\\$&");
}

function runChatSearch({
  dbPath,
  query,
  hostIds = null,
  includeArchived = false,
  limit = 50,
  offset = 0,
  isCancelled = () => false,
}) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { query: String(query || ""), results: [], hasMore: false, nextOffset: null, total: 0 };
  }
  const normalizedQuery = String(query || "").trim().toLowerCase();
  const tokens = tokenizeQuery(query);
  const bounded = Math.max(1, Math.min(Number(limit) || 50, 200));
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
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

    const summaryWhere = [];
    const summaryParams = [];
    if (Array.isArray(hostIds) && hostIds.length > 0) {
      summaryWhere.push(`host_id IN (${hostIds.map(() => "?").join(",")})`);
      summaryParams.push(...hostIds.map(String));
    }
    if (tokens.length > 0) {
      // Pre-filter summaries in SQL by at least one query token so older threads beyond
      // recent 2000 rows are never silently truncated.
      const anySummaryClause = tokens.map(() => "LOWER(summary_text) LIKE ? ESCAPE '\\'").join(" OR ");
      summaryWhere.push(`(${anySummaryClause})`);
      for (const tok of tokens) summaryParams.push(`%${escapeLikeToken(tok)}%`);
    }

    const summaryRows = db.prepare(`
      SELECT host_id, thread_id, summary_text
      FROM thread_turn_summaries
      ${summaryWhere.length ? `WHERE ${summaryWhere.join(" AND ")}` : ""}
      ORDER BY updated_at DESC
      LIMIT ${MAX_SUMMARY_SCAN_ROWS}
    `).all(...summaryParams);

    if (isCancelled()) {
      return { query: String(query || ""), results: [], hasMore: false, nextOffset: null, total: 0, cancelled: true };
    }

    const summariesByKey = new Map();
    const summaryThreadIds = new Set();
    for (const row of summaryRows) {
      const key = `${row.host_id}:${row.thread_id}`;
      summaryThreadIds.add(row.thread_id);
      const list = summariesByKey.get(key) || [];
      if (list.length < 8) list.push(String(row.summary_text || ""));
      summariesByKey.set(key, list);
    }

    if (tokens.length > 0) {
      const tokenClauses = tokens.map(() =>
        "(LOWER(COALESCE(c.title, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(c.preview, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(c.branch, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(c.workspace_root, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(c.thread_id, '')) LIKE ? ESCAPE '\\')",
      );
      const catalogMatchClause = `(${tokenClauses.join(" AND ")})`;
      for (const tok of tokens) {
        const pat = `%${escapeLikeToken(tok)}%`;
        params.push(pat, pat, pat, pat, pat);
      }
      if (summaryThreadIds.size > 0) {
        const summaryIdsArr = Array.from(summaryThreadIds).slice(0, 500);
        where.push(`(${catalogMatchClause} OR c.thread_id IN (${summaryIdsArr.map(() => "?").join(",")}))`);
        params.push(...summaryIdsArr);
      } else {
        where.push(catalogMatchClause);
      }
    }

    const rows = db.prepare(`
      SELECT c.host_id, c.thread_id, c.title, c.preview, c.workspace_root, c.project_id, c.branch,
             c.updated_at, c.created_at, c.archived, c.pinned, c.unread,
             h.host_kind, h.display_name AS host_name
      FROM local_thread_catalog c
      LEFT JOIN local_thread_catalog_hosts h ON h.host_id = c.host_id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY c.updated_at DESC
      LIMIT ${MAX_CATALOG_SCAN_ROWS}
    `).all(...params);

    const scored = [];
    for (let i = 0; i < rows.length; i += 1) {
      if (i % 256 === 0 && isCancelled()) {
        return { query: String(query || ""), results: [], hasMore: false, nextOffset: null, total: 0, cancelled: true };
      }
      const row = rows[i];
      const title = cleanProjectedText(row.title || "", 140);
      const preview = cleanProjectedText(row.preview || "", 200);
      const branch = String(row.branch || "");
      const workspaceRoot = String(row.workspace_root || "");
      const summaries = summariesByKey.get(`${row.host_id}:${row.thread_id}`) || [];
      let score = 0;
      let snippet = preview;
      if (tokens.length === 0) {
        score = row.pinned ? 200 : 100;
      } else {
        const lowerTitle = title.toLowerCase();
        const lowerPreview = preview.toLowerCase();
        const lowerBranch = branch.toLowerCase();
        const lowerWs = workspaceRoot.toLowerCase();
        const lowerThreadId = String(row.thread_id || "").toLowerCase();
        const cleanedSummaries = summaries.map(s => cleanProjectedText(s, 220));
        const lowerSummaries = cleanedSummaries.map(s => s.toLowerCase());
        const combined = `${lowerTitle}\n${lowerPreview}\n${lowerBranch}\n${lowerWs}\n${lowerThreadId}\n${lowerSummaries.join("\n")}`;

        // Require ALL tokens to match somewhere across the thread's fields + summaries
        let allMatched = true;
        for (const tok of tokens) {
          if (!combined.includes(tok)) {
            allMatched = false;
            break;
          }
        }
        if (!allMatched) continue;

        if (lowerThreadId === normalizedQuery) score += 1200;
        if (lowerTitle === normalizedQuery) score += 1000;
        else if (lowerTitle.startsWith(normalizedQuery)) score += 700;
        else if (lowerTitle.includes(normalizedQuery)) score += 500;

        for (const tok of tokens) {
          if (lowerTitle.includes(tok)) score += 180;
          if (lowerPreview.includes(tok)) score += 90;
          if (lowerBranch.includes(tok)) score += 70;
          if (lowerWs.includes(tok)) score += 45;
        }
        for (let sIdx = 0; sIdx < lowerSummaries.length; sIdx += 1) {
          const summaryLower = lowerSummaries[sIdx];
          if (tokens.some(tok => summaryLower.includes(tok))) {
            score += 240;
            if (tokens.every(tok => summaryLower.includes(tok))) score += 120;
            snippet = cleanedSummaries[sIdx];
            break;
          }
        }
        if (row.pinned) score += 25;
      }
      scored.push({
        hostId: row.host_id,
        hostKind: row.host_kind || "local",
        hostName: row.host_name || row.host_id,
        threadId: row.thread_id,
        title,
        snippet: cleanProjectedText(snippet, 200),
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
    const total = scored.length;
    const page = scored.slice(safeOffset, safeOffset + bounded);
    const hasMore = safeOffset + page.length < total;
    return {
      query: String(query || ""),
      results: page,
      total,
      hasMore,
      nextOffset: hasMore ? safeOffset + page.length : null,
      cancelled: false,
    };
  } finally {
    db.close();
  }
}

if (parentPort) {
  if (workerData && workerData.resident !== true) {
    // Legacy one-shot mode (preserved for compatibility)
    try {
      parentPort.postMessage({ ok: true, result: runChatSearch(workerData) });
    } catch (error) {
      parentPort.postMessage({ ok: false, error: error?.message || String(error) });
    }
  } else {
    // Resident reusable worker mode with cooperative request cancellation
    const cancelledRequests = new Set();
    parentPort.on("message", (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "cancel" && msg.requestId) {
        cancelledRequests.add(msg.requestId);
        return;
      }
      if (msg.type === "shutdown") {
        process.exit(0);
      }
      if (msg.type !== "search" || !msg.requestId) return;
      const { requestId, payload } = msg;
      if (cancelledRequests.delete(requestId)) {
        parentPort.postMessage({
          requestId,
          ok: true,
          cancelled: true,
          result: { query: String(payload?.query || ""), results: [], total: 0, hasMore: false, nextOffset: null, cancelled: true },
        });
        return;
      }
      try {
        const result = runChatSearch({
          ...payload,
          isCancelled: () => cancelledRequests.has(requestId),
        });
        cancelledRequests.delete(requestId);
        parentPort.postMessage({ requestId, ok: true, cancelled: Boolean(result.cancelled), result });
      } catch (error) {
        cancelledRequests.delete(requestId);
        parentPort.postMessage({ requestId, ok: false, error: error?.message || String(error) });
      }
    });
  }
}

module.exports = { runChatSearch, cleanProjectedText, tokenizeQuery };
