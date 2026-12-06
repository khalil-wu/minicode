"use strict";

/**
 * Resident off-main-thread workspace file search worker (Codex parity: W8DT1-06 / WORKER-02).
 * Supports reusable resident mode via `parentPort.on("message")` with per-request
 * cancellation (`{ type: "cancel", requestId }`), `.gitignore` rules, essential
 * dotfiles/dotdirs (`.github`, `.minicode`, `.env.example`, etc.), and multi-token matching.
 */

const fs = require("node:fs");
const path = require("node:path");
const { parentPort, workerData } = require("node:worker_threads");

const MAX_WORKSPACE_SEARCH_ENTRIES = 50_000;
const MAX_WORKSPACE_SEARCH_DEPTH = 12;
const MAX_WORKSPACE_SEARCH_MS = 1_500;
const WORKSPACE_SEARCH_IGNORED_DIRS = new Set([
  ".git", ".svn", ".hg", "node_modules", "__pycache__", ".venv", "venv",
  "dist", "build", ".next", ".nuxt", "target", ".cache",
  ".pytest_cache", ".mypy_cache", ".ruff_cache", "coverage",
]);
const WORKSPACE_SEARCH_IGNORED_FILES = new Set([".DS_Store", "Thumbs.db"]);

function normalizeSearchQuery(query) {
  return String(query || "").trim().toLowerCase();
}

function globToRegExp(pattern) {
  let out = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        if (pattern[i + 1] === "/") {
          i += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}$`);
}

function parseGitignoreContent(content, baseRelDir = "") {
  const rules = [];
  const lines = String(content || "").split(/\r?\n/);
  const prefix = baseRelDir ? `${baseRelDir.replace(/\/+$/, "")}/` : "";
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    let negated = false;
    let body = trimmed;
    if (body.startsWith("!")) {
      negated = true;
      body = body.slice(1);
    }
    const dirOnly = body.endsWith("/");
    if (dirOnly) body = body.slice(0, -1);
    const anchored = body.startsWith("/");
    if (anchored) body = body.slice(1);
    if (!body) continue;
    const hasSlash = body.includes("/");
    const regex = globToRegExp(body);
    rules.push({ negated, dirOnly, anchored, hasSlash, prefix, regex });
  }
  return rules;
}

function isIgnoredByRules(relPath, isDirectory, rules) {
  if (!rules || rules.length === 0) return false;
  let ignored = false;
  const normalized = relPath.replace(/\\/g, "/");
  for (const rule of rules) {
    if (rule.dirOnly && !isDirectory) continue;
    if (rule.prefix && !normalized.startsWith(rule.prefix)) continue;
    const subPath = rule.prefix ? normalized.slice(rule.prefix.length) : normalized;
    let matched = false;
    if (rule.anchored || rule.hasSlash) {
      matched = rule.regex.test(subPath);
    } else {
      const base = subPath.slice(subPath.lastIndexOf("/") + 1);
      matched = rule.regex.test(base) || rule.regex.test(subPath);
    }
    if (matched) ignored = !rule.negated;
  }
  return ignored;
}

async function readLocalGitignoreRules(directoryPath, baseRelDir) {
  try {
    const content = await fs.promises.readFile(path.join(directoryPath, ".gitignore"), "utf8");
    return parseGitignoreContent(content, baseRelDir);
  } catch {
    return [];
  }
}

function scoreSingleToken(normalizedPath, lowerPath, lowerName, token) {
  if (lowerName === token) {
    const start = lowerPath.length - lowerName.length;
    return {
      score: 1000,
      matched_indices: Array.from({ length: lowerName.length }, (_, idx) => start + idx),
    };
  }
  if (lowerName.startsWith(token)) {
    const start = lowerPath.length - lowerName.length;
    return {
      score: 800 - (lowerName.length - token.length),
      matched_indices: Array.from({ length: token.length }, (_, idx) => start + idx),
    };
  }
  const nameIndex = lowerName.indexOf(token);
  if (nameIndex >= 0) {
    const start = lowerPath.length - lowerName.length + nameIndex;
    return {
      score: 600 - nameIndex * 2,
      matched_indices: Array.from({ length: token.length }, (_, idx) => start + idx),
    };
  }
  const pathIndex = lowerPath.indexOf(token);
  if (pathIndex >= 0) {
    return {
      score: 400 - pathIndex,
      matched_indices: Array.from({ length: token.length }, (_, idx) => pathIndex + idx),
    };
  }
  const matched = [];
  let cursor = 0;
  for (let i = 0; i < lowerPath.length && cursor < token.length; i += 1) {
    if (lowerPath[i] === token[cursor]) {
      matched.push(i);
      cursor += 1;
    }
  }
  if (cursor !== token.length) return null;
  let score = 200;
  for (let i = 1; i < matched.length; i += 1) {
    const gap = matched[i] - matched[i - 1] - 1;
    score += gap === 0 ? 12 : -Math.min(gap, 10);
  }
  return { score: Math.max(1, score), matched_indices: matched };
}

function scoreWorkspaceSearchMatch(relativePath, rawQuery) {
  const normalizedQuery = normalizeSearchQuery(rawQuery);
  if (!normalizedQuery) {
    return { score: 1, matched_indices: [] };
  }
  const normalizedPath = relativePath.replace(/\\/g, "/");
  const lowerPath = normalizedPath.toLowerCase();
  const fileName = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1);
  const lowerName = fileName.toLowerCase();

  const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
  if (tokens.length <= 1) {
    return scoreSingleToken(normalizedPath, lowerPath, lowerName, tokens[0] || normalizedQuery);
  }
  let totalScore = 0;
  const indexSet = new Set();
  for (const token of tokens) {
    const hit = scoreSingleToken(normalizedPath, lowerPath, lowerName, token);
    if (!hit) return null;
    totalScore += hit.score;
    for (const idx of hit.matched_indices) indexSet.add(idx);
  }
  return {
    score: Math.round(totalScore / tokens.length) + tokens.length * 10,
    matched_indices: Array.from(indexSet).sort((a, b) => a - b),
  };
}

async function runWorkspaceSearch({
  workspaceRoot,
  query,
  maxResults = 20,
  searchKind = "file",
  respectGitignore = true,
  isCancelled = () => false,
}) {
  const results = [];
  const startedAt = Date.now();
  let visitedEntries = 0;
  let truncated = false;
  let cancelled = false;
  const boundedMax = Math.max(1, Math.min(Number(maxResults) || 20, 200));

  async function visitDirectory(directoryPath, depth = 0, inheritedRules = []) {
    if (truncated || cancelled || depth > MAX_WORKSPACE_SEARCH_DEPTH) return;
    if (isCancelled()) { cancelled = true; return; }
    let dirents;
    try {
      dirents = await fs.promises.readdir(directoryPath, { withFileTypes: true });
    } catch {
      return;
    }
    let rules = inheritedRules;
    if (respectGitignore && dirents.some(d => d.isFile() && d.name === ".gitignore")) {
      const baseRelDir = depth === 0 ? "" : path.relative(workspaceRoot, directoryPath).replace(/\\/g, "/");
      const localRules = await readLocalGitignoreRules(directoryPath, baseRelDir);
      if (localRules.length > 0) rules = [...inheritedRules, ...localRules];
    }
    for (const dirent of dirents) {
      visitedEntries += 1;
      if (visitedEntries % 128 === 0 && isCancelled()) {
        cancelled = true;
        break;
      }
      if (visitedEntries > MAX_WORKSPACE_SEARCH_ENTRIES || Date.now() - startedAt > MAX_WORKSPACE_SEARCH_MS) {
        truncated = true;
        break;
      }
      // Symlinks are excluded so canonical workspaceRoot containment holds
      // without per-entry realpathSync calls.
      if (dirent.isSymbolicLink()) continue;

      if (dirent.isDirectory() && WORKSPACE_SEARCH_IGNORED_DIRS.has(dirent.name)) continue;
      if (dirent.isFile() && WORKSPACE_SEARCH_IGNORED_FILES.has(dirent.name)) continue;

      const fullPath = path.join(directoryPath, dirent.name);
      const relativePath = path.relative(workspaceRoot, fullPath).replace(/\\/g, "/");

      if (respectGitignore && isIgnoredByRules(relativePath, dirent.isDirectory(), rules)) {
        continue;
      }

      if (dirent.isDirectory()) {
        if (searchKind === "folder" || searchKind === "all") {
          const match = scoreWorkspaceSearchMatch(relativePath, query);
          if (match) {
            results.push({
              path: relativePath,
              name: dirent.name,
              score: match.score,
              matched_indices: match.matched_indices,
              kind: "folder",
            });
          }
        }
        await visitDirectory(fullPath, depth + 1, rules);
        if (truncated || cancelled) break;
        continue;
      }
      if (!dirent.isFile() || searchKind === "folder") continue;
      const match = scoreWorkspaceSearchMatch(relativePath, query);
      if (!match) continue;
      results.push({
        path: relativePath,
        name: dirent.name,
        score: match.score,
        matched_indices: match.matched_indices,
        kind: "file",
      });
    }
  }

  await visitDirectory(workspaceRoot, 0, []);
  if (cancelled) {
    return {
      query: String(query || ""),
      results: [],
      truncated: false,
      cancelled: true,
      visited_entries: visitedEntries,
    };
  }
  results.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return {
    query: String(query || ""),
    results: results.slice(0, boundedMax),
    truncated,
    cancelled: false,
    visited_entries: visitedEntries,
  };
}

if (parentPort) {
  if (workerData && workerData.resident !== true) {
    // Legacy one-shot mode (preserved for compatibility)
    runWorkspaceSearch(workerData)
      .then((result) => parentPort.postMessage({ ok: true, result }))
      .catch((error) => parentPort.postMessage({ ok: false, error: error?.message || String(error) }));
  } else {
    // Resident reusable worker mode with cooperative request cancellation and bounded tracking
    const MAX_COMPLETED_TRACKED = 512;
    const MAX_CANCELLED_TRACKED = 256;
    const CANCEL_TTL_MS = 30_000;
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
        // W10DW4-05: Ignore late cancels for already-completed requests (zero Set memory leak).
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
          parentPort.postMessage({ requestId, ok: true, cancelled: true, result: { query: String(payload?.query || ""), results: [], truncated: false, cancelled: true, visited_entries: 0 } });
          return;
        }
        try {
          const result = await runWorkspaceSearch({
            ...payload,
            isCancelled: () => cancelledRequests.has(requestId),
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

module.exports = {
  runWorkspaceSearch,
  scoreWorkspaceSearchMatch,
  parseGitignoreContent,
  isIgnoredByRules,
};
