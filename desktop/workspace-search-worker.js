"use strict";

/**
 * Resident off-main-thread workspace file search worker (Codex parity: W8DT1-06 / WORKER-02).
 * Supports reusable resident mode via `parentPort.on("message")` with per-request
 * cancellation (`{ type: "cancel", requestId }`), `.gitignore` rules, essential
 * dotfiles/dotdirs (`.github`, `.minicode`, `.env.example`, etc.), and multi-token matching.
 */

const fs = require("node:fs");
const path = require("node:path");
const { setImmediate: yieldToEventLoop } = require("node:timers/promises");
const { parentPort, workerData } = require("node:worker_threads");

const MAX_WORKSPACE_SEARCH_ENTRIES = 50_000;
const MAX_WORKSPACE_SEARCH_DEPTH = 12;
const MAX_WORKSPACE_SEARCH_MS = 1_500;
const CANCEL_CHECK_INTERVAL = 128;
const WORKSPACE_SEARCH_IGNORED_DIRS = new Set([
  ".git", ".svn", ".hg", "node_modules", "__pycache__", ".venv", "venv",
  "dist", "build", ".next", ".nuxt", "target", ".cache",
  ".pytest_cache", ".mypy_cache", ".ruff_cache", "coverage",
]);
const WORKSPACE_SEARCH_IGNORED_FILES = new Set([".DS_Store", "Thumbs.db"]);

function workspaceSearchTokens(query) {
  return String(query || "").toLowerCase().match(/\S+/g) || [];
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

// Most hits never reach the caller. Only collect highlights for the final page.
function scoreSingleToken(lowerPath, lowerName, token, indices) {
  const nameIndex = lowerName.indexOf(token);
  const start = nameIndex >= 0 ? lowerPath.length - lowerName.length + nameIndex : lowerPath.indexOf(token);
  if (start >= 0) {
    if (indices) {
      for (let i = 0; i < token.length; i += 1) indices.add(start + i);
    }
    if (lowerName === token) return 1000;
    if (nameIndex === 0) return 800 - (lowerName.length - token.length);
    if (nameIndex > 0) return 600 - nameIndex * 2;
    return 400 - start;
  }

  let cursor = 0;
  let previous = -1;
  let score = 200;
  for (let i = 0; i < lowerPath.length && cursor < token.length; i += 1) {
    if (lowerPath[i] !== token[cursor]) continue;
    if (previous >= 0) {
      const gap = i - previous - 1;
      score += gap === 0 ? 12 : -Math.min(gap, 10);
    }
    indices?.add(i);
    previous = i;
    cursor += 1;
  }
  return cursor === token.length ? Math.max(1, score) : null;
}

function scorePath(normalizedPath, tokens, indices) {
  if (tokens.length === 0) return 1;
  const lowerPath = normalizedPath.toLowerCase();
  const lowerName = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1).toLowerCase();
  if (tokens.length === 1) return scoreSingleToken(lowerPath, lowerName, tokens[0], indices);
  let totalScore = 0;
  for (const token of tokens) {
    const score = scoreSingleToken(lowerPath, lowerName, token, indices);
    if (score === null) return null;
    totalScore += score;
  }
  return Math.round(totalScore / tokens.length) + tokens.length * 10;
}

function highlightedMatch(normalizedPath, tokens) {
  const indices = new Set();
  const score = scorePath(normalizedPath, tokens, indices);
  if (score === null) return null;
  const matched_indices = Array.from(indices);
  if (tokens.length > 1) matched_indices.sort((a, b) => a - b);
  return { score, matched_indices };
}

function scoreWorkspaceSearchMatch(relativePath, rawQuery) {
  return highlightedMatch(relativePath.replace(/\\/g, "/"), workspaceSearchTokens(rawQuery));
}

function compareHits(a, b) {
  return b.score - a.score || a.path.localeCompare(b.path);
}

// Insert after ties, matching the old stable full sort. Keep at most 200 hits
// even when a short query matches every file in the workspace.
function retainHit(results, limit, hit) {
  if (results.length === limit && compareHits(hit, results[limit - 1]) >= 0) return;
  let low = 0;
  let high = results.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (compareHits(hit, results[mid]) < 0) high = mid;
    else low = mid + 1;
  }
  if (results.length === limit) results.pop();
  results.splice(low, 0, hit);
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
  const boundedMax = Math.floor(Math.max(1, Math.min(Number(maxResults) || 20, 200)));
  const tokens = workspaceSearchTokens(query);

  async function visitDirectory(directoryPath, baseRelDir, depth, inheritedRules) {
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
      const localRules = await readLocalGitignoreRules(directoryPath, baseRelDir);
      if (localRules.length > 0) rules = [...inheritedRules, ...localRules];
    }
    const prefix = baseRelDir ? baseRelDir + "/" : "";
    for (const dirent of dirents) {
      visitedEntries += 1;
      if (visitedEntries % CANCEL_CHECK_INTERVAL === 0) {
        // A flat directory has no recursive readdir to let queued worker
        // messages run. Yield before checking for superseding requests.
        if (dirents.length >= CANCEL_CHECK_INTERVAL) await yieldToEventLoop();
        if (isCancelled()) { cancelled = true; break; }
      }
      if (visitedEntries > MAX_WORKSPACE_SEARCH_ENTRIES || Date.now() - startedAt > MAX_WORKSPACE_SEARCH_MS) {
        truncated = true;
        break;
      }
      // Symlinks are excluded so canonical workspaceRoot containment holds
      // without per-entry realpathSync calls.
      if (dirent.isSymbolicLink()) continue;

      const isDirectory = dirent.isDirectory();
      if (isDirectory) {
        if (WORKSPACE_SEARCH_IGNORED_DIRS.has(dirent.name)) continue;
      } else if (!dirent.isFile() || searchKind === "folder" || WORKSPACE_SEARCH_IGNORED_FILES.has(dirent.name)) {
        continue;
      }

      // Only directories need an absolute path for recursion. The display path
      // keeps the original slash normalization, even for literal POSIX backslashes.
      const relativePath = prefix + dirent.name.replace(/\\/g, "/");
      if (respectGitignore && isIgnoredByRules(relativePath, isDirectory, rules)) continue;

      if (!isDirectory || searchKind === "folder" || searchKind === "all") {
        const score = scorePath(relativePath, tokens);
        if (score !== null) {
          retainHit(results, boundedMax, {
            path: relativePath, name: dirent.name, score, kind: isDirectory ? "folder" : "file",
          });
        }
      }
      if (isDirectory) {
        await visitDirectory(path.join(directoryPath, dirent.name), relativePath, depth + 1, rules);
        if (truncated || cancelled) break;
      }
    }
  }

  await visitDirectory(workspaceRoot, "", 0, []);
  if (cancelled) {
    return {
      query: String(query || ""),
      results: [],
      truncated: false,
      cancelled: true,
      visited_entries: visitedEntries,
    };
  }
  return {
    query: String(query || ""),
    results: results.map(({ path, name, kind }) => ({ path, name, ...highlightedMatch(path, tokens), kind })),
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
