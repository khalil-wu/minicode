"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { atomicWriteTextSync, readJsonFileWithRecovery } = require("./utils");

const PERSIST_DEBOUNCE_MS = 150;

let historyFile = "";
let visits = [];
let visitById = new Map();
let dirty = false;
let persistTimer = null;
let writeChain = Promise.resolve();
let generation = 0;
let writeRevision = 0;
let currentState = { file: "", committedRevision: 0, lastSyncedPayload: null };

function clearPersistTimer() {
  if (!persistTimer) return;
  clearTimeout(persistTimer);
  persistTimer = null;
}

function rebuildIndex() {
  visitById = new Map();
  for (const visit of visits) {
    if (visit && visit.id) visitById.set(visit.id, visit);
  }
}

function parentExists(filePath) {
  if (!filePath) return false;
  try {
    return fs.existsSync(path.dirname(filePath));
  } catch {
    return false;
  }
}

function serializeVisits(list) {
  return `${JSON.stringify(list)}\n`;
}

function commitSyncSnapshot(nextVisits, nextRevision) {
  clearPersistTimer();
  const payload = serializeVisits(nextVisits);
  if (historyFile) {
    atomicWriteTextSync(historyFile, payload);
  }
  visits = nextVisits;
  rebuildIndex();
  writeRevision = nextRevision;
  if (historyFile) {
    currentState.committedRevision = Math.max(currentState.committedRevision, nextRevision);
    currentState.lastSyncedPayload = payload;
  }
  dirty = false;
}

function flushSync() {
  clearPersistTimer();
  if (!dirty || !historyFile) return false;
  if (!parentExists(historyFile)) {
    dirty = false;
    return false;
  }
  const revision = writeRevision;
  const payload = serializeVisits(visits);
  atomicWriteTextSync(historyFile, payload);
  currentState.committedRevision = Math.max(currentState.committedRevision, revision);
  currentState.lastSyncedPayload = payload;
  if (revision === writeRevision) dirty = false;
  return true;
}

async function flush() {
  clearPersistTimer();
  if (!dirty || !historyFile) {
    await writeChain;
    return false;
  }
  const opState = currentState;
  const targetFile = historyFile;
  const opGen = generation;
  const revision = writeRevision;
  const dir = path.dirname(targetFile);
  if (!parentExists(targetFile)) {
    if (opGen === generation && revision === writeRevision) dirty = false;
    await writeChain;
    return false;
  }
  const payload = serializeVisits(visits);
  const writeOp = async () => {
    if (opGen !== generation || revision <= opState.committedRevision || !parentExists(targetFile)) return;
    const tempFile = path.join(dir, `.${path.basename(targetFile)}.${process.pid}.${opGen}.${revision}.tmp`);
    try {
      await fs.promises.writeFile(tempFile, payload, "utf8");
      if (opGen !== generation || revision <= opState.committedRevision || !parentExists(targetFile)) {
        await fs.promises.rm(tempFile, { force: true }).catch(() => {});
        return;
      }
      await fs.promises.rename(tempFile, targetFile);
      if (opGen === generation && (revision < opState.committedRevision || revision < writeRevision)) {
        // A newer synchronous quit flush or later mutation committed while
        // this older rename was in flight; restore the latest snapshot now.
        if (parentExists(targetFile)) {
          const latestRevision = writeRevision;
          const latestPayload = serializeVisits(visits);
          atomicWriteTextSync(targetFile, latestPayload);
          opState.committedRevision = Math.max(opState.committedRevision, latestRevision);
          opState.lastSyncedPayload = latestPayload;
          if (latestRevision === writeRevision) dirty = false;
        }
        return;
      }
      if (opGen !== generation && revision < opState.committedRevision && opState.lastSyncedPayload !== null && parentExists(targetFile)) {
        atomicWriteTextSync(targetFile, opState.lastSyncedPayload);
        return;
      }
      opState.committedRevision = Math.max(opState.committedRevision, revision);
      if (opGen === generation && revision === writeRevision) dirty = false;
    } catch (error) {
      await fs.promises.rm(tempFile, { force: true }).catch(() => {});
      throw error;
    }
  };
  const opPromise = writeChain.then(writeOp, writeOp);
  writeChain = opPromise.catch(() => {});
  await opPromise;
  return true;
}

function schedulePersist() {
  dirty = true;
  writeRevision++;
  clearPersistTimer();
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void flush().catch(() => {});
  }, PERSIST_DEBOUNCE_MS);
  persistTimer.unref?.();
}

function init(file, { logger } = {}) {
  if (dirty && historyFile && parentExists(historyFile)) {
    try { flushSync(); } catch { dirty = false; }
  } else {
    clearPersistTimer();
    dirty = false;
  }
  generation++;
  historyFile = typeof file === "string" ? file : "";
  currentState = { file: historyFile, committedRevision: 0, lastSyncedPayload: null };
  const { value } = readJsonFileWithRecovery(historyFile, {
    fallback: () => [],
    validate: Array.isArray,
    logger,
  });
  visits = value.filter((entry) => entry && typeof entry === "object" && typeof entry.url === "string" && entry.url.trim());
  rebuildIndex();
}

function recordVisit(url, title, source) {
  if (url === "about:blank") return null;
  const visit = { id: crypto.randomUUID(), url, title, visitTime: Date.now(), source };
  visits.unshift(visit);
  visitById.set(visit.id, visit);
  schedulePersist();
  return visit.id;
}

function updateTitle(id, title) {
  if (!id) return;
  const existing = visitById.get(id);
  if (!existing) return;
  existing.title = title;
  schedulePersist();
}

function isExternalImportedVisit(visit) {
  return Boolean(visit && (visit.imported === true || typeof visit.originBrowser === "string" && visit.originBrowser.trim()));
}

function search({ text = "", source = "all", includeIab = true, includeExternal = true } = {}) {
  const query = text.trim().toLocaleLowerCase();
  const normalizedSource = String(source || "all").trim().toLowerCase();
  return visits.filter((visit) => {
    const external = isExternalImportedVisit(visit);
    if (external && !includeExternal) return false;
    if (!external && !includeIab) return false;
    if (normalizedSource === "chrome" || normalizedSource === "external") {
      if (!external) return false;
    } else if (normalizedSource === "iab") {
      if (external) return false;
    } else if (normalizedSource !== "all" && visit.source !== source) {
      return false;
    }
    return `${visit.title} ${visit.url}`.toLocaleLowerCase().includes(query);
  });
}

function remove(ids) {
  const selectedDays = new Set(visits.filter((visit) => ids.includes(visit.id))
    .map((visit) => `${visit.url}\0${new Date(visit.visitTime).toDateString()}`));
  const nextVisits = visits.filter((visit) => !selectedDays.has(`${visit.url}\0${new Date(visit.visitTime).toDateString()}`));
  commitSyncSnapshot(nextVisits, writeRevision + 1);
  return true;
}

function clear(options = {}) {
  const since = options && typeof options === "object" ? Number(options.since) : NaN;
  const nextVisits = Number.isFinite(since) && since > 0
    ? visits.filter((visit) => Number(visit.visitTime) < since)
    : [];
  commitSyncSnapshot(nextVisits, writeRevision + 1);
  return true;
}

function importVisits(entries, { originBrowser = "" } = {}) {
  const existing = new Set(visits.map(visit => `${visit.url}\0${visit.visitTime}`));
  const imported = [];
  const normalizedOrigin = typeof originBrowser === "string" ? originBrowser.trim() : "";
  for (const entry of entries) {
    const key = `${entry.url}\0${entry.visitTime}`;
    if (existing.has(key)) continue;
    existing.add(key);
    imported.push({
      ...entry,
      id: crypto.randomUUID(),
      source: "other",
      imported: true,
      ...(normalizedOrigin ? { originBrowser: normalizedOrigin } : {}),
    });
  }
  if (imported.length) {
    visits = [...imported, ...visits].sort((left, right) => right.visitTime - left.visitTime);
    rebuildIndex();
    schedulePersist();
  }
  return { imported: imported.length, skippedExisting: entries.length - imported.length };
}

module.exports = { init, recordVisit, updateTitle, search, remove, clear, importVisits, flush, flushSync };
