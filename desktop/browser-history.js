"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { atomicWriteTextSync, readJsonFileWithRecovery } = require("./utils");

const PERSIST_DEBOUNCE_MS = 500;
const MAX_HISTORY_VISITS = 5000;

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

function trimVisitsToCap() {
  if (visits.length <= MAX_HISTORY_VISITS) return;
  const dropped = visits.splice(MAX_HISTORY_VISITS);
  for (const item of dropped) {
    if (item && item.id) visitById.delete(item.id);
  }
}

function commitSyncSnapshot(nextVisits, nextRevision) {
  clearPersistTimer();
  const bounded = nextVisits.length > MAX_HISTORY_VISITS ? nextVisits.slice(0, MAX_HISTORY_VISITS) : nextVisits;
  const payload = serializeVisits(bounded);
  if (historyFile) {
    atomicWriteTextSync(historyFile, payload);
  }
  visits = bounded;
  rebuildIndex();
  writeRevision = nextRevision;
  if (historyFile) {
    currentState.committedRevision = Math.max(currentState.committedRevision, nextRevision);
    currentState.lastSyncedPayload = payload;
  }
  dirty = false;
}

function schedulePersistSoon() {
  clearPersistTimer();
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void flush().catch(() => {});
  }, 0);
  persistTimer.unref?.();
}

async function commitAsyncMutation(applyMutation) {
  clearPersistTimer();
  const targetFile = historyFile;
  const opGen = generation;
  const opState = currentState;

  const writeOp = async () => {
    if (opGen !== generation) return false;
    if (!targetFile) {
      const rawNext = applyMutation(visits);
      visits = rawNext.length > MAX_HISTORY_VISITS ? rawNext.slice(0, MAX_HISTORY_VISITS) : rawNext;
      rebuildIndex();
      writeRevision++;
      dirty = false;
      return true;
    }

    const dir = path.dirname(targetFile);
    // W10DW3-05: Compute mutation dynamically inside the serialized writeChain against
    // the latest authoritative `visits` and re-merge if concurrent recordVisit()/mutations
    // arrive during async writeFile or rename. Never overwrite newer visits, never clear
    // `dirty` while newer mutations remain unpersisted, and preserve `visits` on disk error.
    for (let attempt = 0; attempt < 4; attempt++) {
      if (opGen !== generation) return false;
      const baseRevision = writeRevision;
      const rawNext = applyMutation(visits);
      const bounded = rawNext.length > MAX_HISTORY_VISITS ? rawNext.slice(0, MAX_HISTORY_VISITS) : rawNext;
      const targetRevision = baseRevision + 1;
      const payload = serializeVisits(bounded);
      const uniqueSuffix = crypto.randomBytes(4).toString("hex");
      const tempFile = path.join(dir, `.${path.basename(targetFile)}.${process.pid}.${opGen}.${targetRevision}.${uniqueSuffix}.tmp`);
      try {
        await fs.promises.writeFile(tempFile, payload, "utf8");
        if (opGen !== generation) {
          await fs.promises.rm(tempFile, { force: true }).catch(() => {});
          return false;
        }
        if (writeRevision !== baseRevision) {
          await fs.promises.rm(tempFile, { force: true }).catch(() => {});
          continue;
        }
        await fs.promises.rename(tempFile, targetFile);
        if (opGen !== generation) return false;
        if (writeRevision !== baseRevision) {
          const mergedRaw = applyMutation(visits);
          const mergedBounded = mergedRaw.length > MAX_HISTORY_VISITS ? mergedRaw.slice(0, MAX_HISTORY_VISITS) : mergedRaw;
          visits = mergedBounded;
          rebuildIndex();
          writeRevision++;
          opState.committedRevision = Math.max(opState.committedRevision, targetRevision);
          opState.lastSyncedPayload = payload;
          dirty = true;
          const mergedRevision = writeRevision;
          const mergedPayload = serializeVisits(visits);
          const syncSuffix = crypto.randomBytes(4).toString("hex");
          const syncTemp = path.join(dir, `.${path.basename(targetFile)}.${process.pid}.${opGen}.${mergedRevision}.${syncSuffix}.tmp`);
          try {
            await fs.promises.writeFile(syncTemp, mergedPayload, "utf8");
            if (opGen === generation) {
              await fs.promises.rename(syncTemp, targetFile);
              opState.committedRevision = Math.max(opState.committedRevision, mergedRevision);
              opState.lastSyncedPayload = mergedPayload;
              if (mergedRevision === writeRevision) {
                dirty = false;
              } else {
                dirty = true;
                schedulePersistSoon();
              }
            } else {
              await fs.promises.rm(syncTemp, { force: true }).catch(() => {});
            }
          } catch {
            await fs.promises.rm(syncTemp, { force: true }).catch(() => {});
            schedulePersistSoon();
          }
          return true;
        }

        visits = bounded;
        rebuildIndex();
        writeRevision = targetRevision;
        opState.committedRevision = Math.max(opState.committedRevision, targetRevision);
        opState.lastSyncedPayload = payload;
        dirty = false;
        return true;
      } catch (error) {
        await fs.promises.rm(tempFile, { force: true }).catch(() => {});
        throw error;
      }
    }

    const mergedRaw = applyMutation(visits);
    visits = mergedRaw.length > MAX_HISTORY_VISITS ? mergedRaw.slice(0, MAX_HISTORY_VISITS) : mergedRaw;
    rebuildIndex();
    writeRevision++;
    dirty = true;
    schedulePersistSoon();
    return true;
  };
  const opPromise = writeChain.then(writeOp, writeOp);
  writeChain = opPromise.catch(() => {});
  return opPromise;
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
    const tempFile = path.join(dir, `.${path.basename(targetFile)}.${process.pid}.${opGen}.${revision}.${crypto.randomBytes(4).toString("hex")}.tmp`);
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
  visits = value
    .filter((entry) => entry && typeof entry === "object" && typeof entry.url === "string" && entry.url.trim())
    .slice(0, MAX_HISTORY_VISITS);
  rebuildIndex();
}

function recordVisit(url, title, source) {
  if (url === "about:blank") return null;
  const visit = { id: crypto.randomUUID(), url, title, visitTime: Date.now(), source };
  visits.unshift(visit);
  visitById.set(visit.id, visit);
  trimVisitsToCap();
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

async function removeAsync(ids) {
  const idSet = new Set(Array.isArray(ids) ? ids : []);
  const initialSelectedDays = new Set(
    visits
      .filter((visit) => idSet.has(visit.id))
      .map((visit) => `${visit.url}\0${new Date(visit.visitTime).toDateString()}`),
  );
  return commitAsyncMutation((currentVisits) => {
    const selectedDays = new Set(initialSelectedDays);
    for (const visit of currentVisits) {
      if (idSet.has(visit.id)) {
        selectedDays.add(`${visit.url}\0${new Date(visit.visitTime).toDateString()}`);
      }
    }
    if (selectedDays.size === 0 && idSet.size === 0) return currentVisits;
    return currentVisits.filter(
      (visit) => !idSet.has(visit.id) && !selectedDays.has(`${visit.url}\0${new Date(visit.visitTime).toDateString()}`),
    );
  });
}

function clear(options = {}) {
  const since = options && typeof options === "object" ? Number(options.since) : NaN;
  const nextVisits = Number.isFinite(since) && since > 0
    ? visits.filter((visit) => Number(visit.visitTime) < since)
    : [];
  commitSyncSnapshot(nextVisits, writeRevision + 1);
  return true;
}

async function clearAsync(options = {}) {
  const since = options && typeof options === "object" ? Number(options.since) : NaN;
  const hasSince = Number.isFinite(since) && since > 0;
  const targetIds = new Set(
    visits
      .filter((visit) => !hasSince || Number(visit.visitTime) >= since)
      .map((visit) => visit.id),
  );
  return commitAsyncMutation((currentVisits) =>
    currentVisits.filter((visit) => !targetIds.has(visit.id)),
  );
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
    visits = [...imported, ...visits]
      .sort((left, right) => right.visitTime - left.visitTime)
      .slice(0, MAX_HISTORY_VISITS);
    rebuildIndex();
    schedulePersist();
  }
  return { imported: imported.length, skippedExisting: entries.length - imported.length };
}

module.exports = {
  MAX_HISTORY_VISITS,
  init,
  recordVisit,
  updateTitle,
  search,
  remove,
  removeAsync,
  clear,
  clearAsync,
  importVisits,
  flush,
  flushSync,
};
