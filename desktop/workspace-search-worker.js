"use strict";

/**
 * Off-main-thread workspace file search worker (Codex parity: WORKER-02).
 * Walks an already-canonicalized trusted workspaceRoot without blocking the
 * Electron main-process event loop on 50,000 synchronous realpathSync calls.
 */

const fs = require("node:fs");
const path = require("node:path");
const { parentPort, workerData } = require("node:worker_threads");

const MAX_WORKSPACE_SEARCH_ENTRIES = 50_000;
const MAX_WORKSPACE_SEARCH_DEPTH = 12;
const MAX_WORKSPACE_SEARCH_MS = 1_500;
const WORKSPACE_SEARCH_IGNORED_DIRS = new Set([
  ".git", "node_modules", "__pycache__", ".venv", "venv",
  "dist", "build", ".next", ".nuxt", "target", ".cache",
  ".pytest_cache", ".mypy_cache", ".ruff_cache", "coverage",
]);

function normalizeSearchQuery(query) {
  return String(query || "").trim().toLowerCase();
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

  if (lowerName === normalizedQuery) {
    const start = lowerPath.length - lowerName.length;
    return {
      score: 1000,
      matched_indices: Array.from({ length: lowerName.length }, (_, idx) => start + idx),
    };
  }
  if (lowerName.startsWith(normalizedQuery)) {
    const start = lowerPath.length - lowerName.length;
    return {
      score: 800 - (lowerName.length - normalizedQuery.length),
      matched_indices: Array.from({ length: normalizedQuery.length }, (_, idx) => start + idx),
    };
  }
  const nameIndex = lowerName.indexOf(normalizedQuery);
  if (nameIndex >= 0) {
    const start = lowerPath.length - lowerName.length + nameIndex;
    return {
      score: 600 - nameIndex * 2,
      matched_indices: Array.from({ length: normalizedQuery.length }, (_, idx) => start + idx),
    };
  }
  const pathIndex = lowerPath.indexOf(normalizedQuery);
  if (pathIndex >= 0) {
    return {
      score: 400 - pathIndex,
      matched_indices: Array.from({ length: normalizedQuery.length }, (_, idx) => pathIndex + idx),
    };
  }
  const matched = [];
  let cursor = 0;
  for (let i = 0; i < lowerPath.length && cursor < normalizedQuery.length; i += 1) {
    if (lowerPath[i] === normalizedQuery[cursor]) {
      matched.push(i);
      cursor += 1;
    }
  }
  if (cursor !== normalizedQuery.length) return null;
  let score = 200;
  for (let i = 1; i < matched.length; i += 1) {
    const gap = matched[i] - matched[i - 1] - 1;
    score += gap === 0 ? 12 : -Math.min(gap, 10);
  }
  return { score: Math.max(1, score), matched_indices: matched };
}

async function runWorkspaceSearch({ workspaceRoot, query, maxResults, searchKind }) {
  const results = [];
  const startedAt = Date.now();
  let visitedEntries = 0;
  let truncated = false;

  async function visitDirectory(directoryPath, depth = 0) {
    if (truncated || depth > MAX_WORKSPACE_SEARCH_DEPTH) return;
    let dirents;
    try {
      dirents = await fs.promises.readdir(directoryPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of dirents) {
      visitedEntries += 1;
      if (visitedEntries > MAX_WORKSPACE_SEARCH_ENTRIES || Date.now() - startedAt > MAX_WORKSPACE_SEARCH_MS) {
        truncated = true;
        break;
      }
      if (dirent.name.startsWith(".") || WORKSPACE_SEARCH_IGNORED_DIRS.has(dirent.name)) {
        continue;
      }
      // Symlinks are excluded so canonical workspaceRoot containment holds
      // without per-entry realpathSync calls.
      if (dirent.isSymbolicLink()) continue;

      const fullPath = path.join(directoryPath, dirent.name);
      if (dirent.isDirectory()) {
        if (searchKind === "folder" || searchKind === "all") {
          const relativePath = path.relative(workspaceRoot, fullPath).replace(/\\/g, "/");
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
        await visitDirectory(fullPath, depth + 1);
        if (truncated) break;
        continue;
      }
      if (!dirent.isFile() || searchKind === "folder") continue;
      const relativePath = path.relative(workspaceRoot, fullPath).replace(/\\/g, "/");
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

  await visitDirectory(workspaceRoot);
  results.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return {
    query: String(query || ""),
    results: results.slice(0, maxResults),
    truncated,
    visited_entries: visitedEntries,
  };
}

if (parentPort && workerData) {
  runWorkspaceSearch(workerData)
    .then((result) => parentPort.postMessage({ ok: true, result }))
    .catch((error) => parentPort.postMessage({ ok: false, error: error?.message || String(error) }));
}

module.exports = { runWorkspaceSearch };
