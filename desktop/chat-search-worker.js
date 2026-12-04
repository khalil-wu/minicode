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

const DEFAULT_CATALOG_SCAN_ROWS = 5_000;
const MAX_CONFIGURABLE_SCAN_ROWS = 50_000;
const MAX_PAGE_LIMIT = 500;
const CHUNK_YIELD_ROWS = 200;
const MAX_COMPLETED_TRACKED = 512;
const MAX_CANCELLED_TRACKED = 256;
const CANCEL_TTL_MS = 30_000;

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

function yieldImmediate() {
  return new Promise((resolve) => setImmediate(resolve));
}

function hasFtsTables(db) {
  try {
    const found = db.prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('local_thread_catalog_fts', 'thread_turn_summaries_fts')",
    ).get();
    return Number(found?.n || 0) === 2;
  } catch {
    return false;
  }
}

function buildFtsPrefixExpression(token) {
  const cleaned = String(token || "").replace(/"/g, "").trim();
  if (!cleaned || !/[\p{L}\p{N}]/u.test(cleaned)) return null;
  // Prefix match inside quotes avoids FTS5 operator syntax errors on hyphens/dots/colons.
  return `"${cleaned}"*`;
}

function buildCandidateQueryPlan(db, { hostIds, includeArchived, tokens, maxScanRows = DEFAULT_CATALOG_SCAN_ROWS }) {
  const scanLimit = Math.max(100, Math.min(Math.floor(Number(maxScanRows) || DEFAULT_CATALOG_SCAN_ROWS), MAX_CONFIGURABLE_SCAN_ROWS));
  const useFts = tokens.length > 0 && hasFtsTables(db);
  const ftsTokenExprs = [];
  const likeOnlyTokens = [];
  if (useFts) {
    for (const tok of tokens) {
      const expr = buildFtsPrefixExpression(tok);
      if (expr) ftsTokenExprs.push(expr);
      else likeOnlyTokens.push(tok);
    }
  } else {
    likeOnlyTokens.push(...tokens);
  }

  const where = [];
  const params = [];
  if (!includeArchived) where.push("c.archived = 0");
  if (Array.isArray(hostIds) && hostIds.length > 0) {
    where.push(`c.host_id IN (${hostIds.map(() => "?").join(",")})`);
    params.push(...hostIds.map(String));
  }

  // Only pure punctuation/non-indexable tokens (or legacy DBs without FTS5) use LIKE filters.
  for (const tok of likeOnlyTokens) {
    const pat = `%${escapeLikeToken(tok)}%`;
    where.push(
      `(`
      + `LOWER(COALESCE(c.title, '')) LIKE ? ESCAPE '\\' `
      + `OR LOWER(COALESCE(c.preview, '')) LIKE ? ESCAPE '\\' `
      + `OR LOWER(COALESCE(c.branch, '')) LIKE ? ESCAPE '\\' `
      + `OR LOWER(COALESCE(c.workspace_root, '')) LIKE ? ESCAPE '\\' `
      + `OR LOWER(COALESCE(c.thread_id, '')) LIKE ? ESCAPE '\\' `
      + `OR EXISTS (SELECT 1 FROM thread_turn_summaries s WHERE s.host_id = c.host_id AND s.thread_id = c.thread_id AND LOWER(s.summary_text) LIKE ? ESCAPE '\\')`
      + `)`,
    );
    params.push(pat, pat, pat, pat, pat, pat);
  }

  if (ftsTokenExprs.length > 0) {
    // W10DW6-05: Narrow candidate (host_id, thread_id) exclusively via FTS5 inverted index
    // (UNION across catalog & summaries per token, INTERSECT across tokens), then PK-join
    // local_thread_catalog without OR'ing 6 full-table LIKE scans that would defeat the index.
    const ftsParams = [];
    const perTokenBranches = ftsTokenExprs.map((expr) => {
      ftsParams.push(expr, expr);
      return (
        `SELECT host_id, thread_id FROM (`
        + `SELECT host_id, thread_id FROM local_thread_catalog_fts WHERE local_thread_catalog_fts MATCH ? `
        + `UNION `
        + `SELECT host_id, thread_id FROM thread_turn_summaries_fts WHERE thread_turn_summaries_fts MATCH ?`
        + `)`
      );
    });
    const sql = `
      WITH fts_matched(host_id, thread_id) AS (
        ${perTokenBranches.join("\n        INTERSECT\n        ")}
      )
      SELECT c.host_id, c.thread_id, c.title, c.preview, c.workspace_root, c.project_id, c.branch,
             c.updated_at, c.created_at, c.archived, c.pinned, c.unread,
             h.host_kind, h.display_name AS host_name
      FROM fts_matched m
      INNER JOIN local_thread_catalog c ON c.host_id = m.host_id AND c.thread_id = m.thread_id
      LEFT JOIN local_thread_catalog_hosts h ON h.host_id = c.host_id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY c.updated_at DESC
      LIMIT ${scanLimit}
    `;
    return { sql, params: [...ftsParams, ...params], usedFts: true };
  }

  const sql = `
    SELECT c.host_id, c.thread_id, c.title, c.preview, c.workspace_root, c.project_id, c.branch,
           c.updated_at, c.created_at, c.archived, c.pinned, c.unread,
           h.host_kind, h.display_name AS host_name
    FROM local_thread_catalog c
    LEFT JOIN local_thread_catalog_hosts h ON h.host_id = c.host_id
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY c.updated_at DESC
    LIMIT ${scanLimit}
  `;
  return { sql, params, usedFts: false };
}

function queryCandidateThreadsAndSummaries(db, { hostIds, includeArchived, tokens, maxScanRows = DEFAULT_CATALOG_SCAN_ROWS }) {
  const plan = buildCandidateQueryPlan(db, { hostIds, includeArchived, tokens, maxScanRows });
  const rows = db.prepare(plan.sql).all(...plan.params);

  const summariesByKey = new Map();
  if (rows.length > 0 && tokens.length > 0) {
    // Load matching summaries strictly scoped to the returned (host_id, thread_id) pairs in chunks.
    const SUMMARY_BATCH = 200;
    const anyTokenClause = tokens.map(() => "LOWER(summary_text) LIKE ? ESCAPE '\\'").join(" OR ");
    const tokenPats = tokens.map(tok => `%${escapeLikeToken(tok)}%`);
    for (let start = 0; start < rows.length; start += SUMMARY_BATCH) {
      const batch = rows.slice(start, start + SUMMARY_BATCH);
      const pairClauses = batch.map(() => "(host_id = ? AND thread_id = ?)").join(" OR ");
      const batchParams = [];
      for (const r of batch) {
        batchParams.push(String(r.host_id), String(r.thread_id));
      }
      batchParams.push(...tokenPats);
      const summaryRows = db.prepare(`
        SELECT host_id, thread_id, summary_text
        FROM thread_turn_summaries
        WHERE (${pairClauses}) AND (${anyTokenClause})
        ORDER BY updated_at DESC
      `).all(...batchParams);
      for (const sRow of summaryRows) {
        const key = `${sRow.host_id}:${sRow.thread_id}`;
        const list = summariesByKey.get(key) || [];
        if (list.length < 8) list.push(String(sRow.summary_text || ""));
        summariesByKey.set(key, list);
      }
    }
  }

  return { rows, summariesByKey };
}

function scoreCandidateRow(row, summariesByKey, tokens, normalizedQuery) {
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

    for (const tok of tokens) {
      if (!combined.includes(tok)) return null;
    }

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
  return {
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
  };
}

function finalizeChatSearchResult(query, scored, safeOffset, bounded) {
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
}

function emptyCancelledResult(query) {
  return { query: String(query || ""), results: [], hasMore: false, nextOffset: null, total: 0, cancelled: true };
}

function runChatSearch({
  dbPath,
  query,
  hostIds = null,
  includeArchived = false,
  limit = 50,
  offset = 0,
  maxScanRows = DEFAULT_CATALOG_SCAN_ROWS,
  isCancelled = () => false,
}) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { query: String(query || ""), results: [], hasMore: false, nextOffset: null, total: 0, cancelled: false };
  }
  const normalizedQuery = String(query || "").trim().toLowerCase();
  const tokens = tokenizeQuery(query);
  const bounded = Math.max(1, Math.min(Number(limit) || 50, MAX_PAGE_LIMIT));
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 3000;");
    const { rows, summariesByKey } = queryCandidateThreadsAndSummaries(db, { hostIds, includeArchived, tokens, maxScanRows });
    if (isCancelled()) return emptyCancelledResult(query);
    const scored = [];
    for (let i = 0; i < rows.length; i += 1) {
      if (i % CHUNK_YIELD_ROWS === 0 && isCancelled()) return emptyCancelledResult(query);
      const item = scoreCandidateRow(rows[i], summariesByKey, tokens, normalizedQuery);
      if (item) scored.push(item);
    }
    return finalizeChatSearchResult(query, scored, safeOffset, bounded);
  } finally {
    db.close();
  }
}

async function runChatSearchAsync({
  dbPath,
  query,
  hostIds = null,
  includeArchived = false,
  limit = 50,
  offset = 0,
  maxScanRows = DEFAULT_CATALOG_SCAN_ROWS,
  isCancelled = () => false,
  chunkSize = CHUNK_YIELD_ROWS,
  onChunk = null,
}) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { query: String(query || ""), results: [], hasMore: false, nextOffset: null, total: 0, cancelled: false };
  }
  const normalizedQuery = String(query || "").trim().toLowerCase();
  const tokens = tokenizeQuery(query);
  const bounded = Math.max(1, Math.min(Number(limit) || 50, MAX_PAGE_LIMIT));
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
  const step = Math.max(1, Math.min(Number(chunkSize) || CHUNK_YIELD_ROWS, 1000));
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 3000;");
    if (isCancelled()) return emptyCancelledResult(query);
    const { rows, summariesByKey } = queryCandidateThreadsAndSummaries(db, { hostIds, includeArchived, tokens, maxScanRows });
    // Yield once after DB query so in-flight cancel messages posted during SQLite scan can preempt scoring.
    await yieldImmediate();
    if (isCancelled()) return emptyCancelledResult(query);
    const scored = [];
    let batch = [];
    for (let i = 0; i < rows.length; i += 1) {
      if (i > 0 && i % step === 0) {
        if (typeof onChunk === "function" && batch.length > 0) {
          onChunk(batch);
          batch = [];
        }
        await yieldImmediate();
        if (isCancelled()) return emptyCancelledResult(query);
      }
      const item = scoreCandidateRow(rows[i], summariesByKey, tokens, normalizedQuery);
      if (item) {
        scored.push(item);
        if (typeof onChunk === "function") batch.push(item);
      }
    }
    if (typeof onChunk === "function" && batch.length > 0) {
      onChunk(batch);
    }
    return finalizeChatSearchResult(query, scored, safeOffset, bounded);
  } finally {
    db.close();
  }
}

if (parentPort) {
  if (workerData && workerData.resident !== true) {
    // Legacy one-shot mode (preserved for compatibility)
    runChatSearchAsync(workerData)
      .then((result) => parentPort.postMessage({ ok: true, result }))
      .catch((error) => parentPort.postMessage({ ok: false, error: error?.message || String(error) }));
  } else {
    // Resident reusable worker mode with true async chunked cancellation and bounded cancel tracking
    const inFlightRequests = new Set();
    const completedRequests = new Set();
    const cancelledRequests = new Map();
    let chain = Promise.resolve();

    const rememberCompleted = (requestId) => {
      completedRequests.add(requestId);
      while (completedRequests.size > MAX_COMPLETED_TRACKED) {
        const oldest = completedRequests.values().next().value;
        if (oldest === undefined) break;
        completedRequests.delete(oldest);
      }
    };

    const pruneCancelled = (now = Date.now()) => {
      for (const [id, ts] of cancelledRequests.entries()) {
        if (now - ts > CANCEL_TTL_MS && !inFlightRequests.has(id)) {
          cancelledRequests.delete(id);
        }
      }
      while (cancelledRequests.size > MAX_CANCELLED_TRACKED) {
        const oldest = cancelledRequests.keys().next().value;
        if (oldest === undefined) break;
        cancelledRequests.delete(oldest);
      }
    };

    parentPort.on("message", (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "stats" && msg.requestId) {
        pruneCancelled();
        parentPort.postMessage({
          requestId: msg.requestId,
          ok: true,
          result: {
            inFlightCount: inFlightRequests.size,
            cancelledTrackedCount: cancelledRequests.size,
            completedTrackedCount: completedRequests.size,
          },
        });
        return;
      }
      if (msg.type === "cancel" && msg.requestId) {
        // W10DW4-05: Never record late cancels for already-completed requests (prevents unbounded Set leak).
        if (completedRequests.has(msg.requestId)) return;
        pruneCancelled();
        cancelledRequests.set(msg.requestId, Date.now());
        return;
      }
      if (msg.type === "shutdown") {
        process.exit(0);
      }
      if (msg.type !== "search" || !msg.requestId) return;
      const { requestId, payload } = msg;
      inFlightRequests.add(requestId);
      chain = chain.then(async () => {
        if (cancelledRequests.delete(requestId)) {
          inFlightRequests.delete(requestId);
          rememberCompleted(requestId);
          parentPort.postMessage({
            requestId,
            ok: true,
            cancelled: true,
            result: emptyCancelledResult(payload?.query),
          });
          return;
        }
        try {
          const streamChunks = Boolean(payload?.streamChunks);
          const result = await runChatSearchAsync({
            ...payload,
            isCancelled: () => cancelledRequests.has(requestId),
            onChunk: streamChunks
              ? (items) => {
                  if (!cancelledRequests.has(requestId) && Array.isArray(items) && items.length > 0) {
                    parentPort.postMessage({ type: "chunk", requestId, items });
                  }
                }
              : null,
          });
          parentPort.postMessage({ requestId, ok: true, cancelled: Boolean(result.cancelled), result });
        } catch (error) {
          parentPort.postMessage({ requestId, ok: false, error: error?.message || String(error) });
        } finally {
          inFlightRequests.delete(requestId);
          cancelledRequests.delete(requestId);
          rememberCompleted(requestId);
        }
      });
    });
  }
}

module.exports = { runChatSearch, runChatSearchAsync, cleanProjectedText, tokenizeQuery, hasFtsTables, buildFtsPrefixExpression, buildCandidateQueryPlan };
