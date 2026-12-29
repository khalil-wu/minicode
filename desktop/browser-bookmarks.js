"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { atomicWriteTextSync, readJsonFileWithRecovery } = require("./utils");
const { SourceBrowserBookmarkModel, projectBookmarkLibrary } = require("./source-browser-bookmark-model");

let bookmarksFile = "";
let tree = [];
let dirty = false;
let model;
let persistedTree = [];

// The stock Electron used by MiniCode has no session.bookmarks API. This is the
// persistence adapter for the existing bookmark file, with the same native
// operations consumed by the source P6 model. All old flat APIs project this
// one tree, so imports, the browser star/bar and the library share ownership.
function emptyTree(reservedIds = new Set()) {
  const rootId = reservedIds.has("root") ? crypto.randomUUID() : "root";
  const barId = reservedIds.has("bookmarks-bar") ? crypto.randomUUID() : "bookmarks-bar";
  return [{ id: rootId, title: "", folderType: "root", storage: "local", editable: false,
    childrenEditable: false, dateAdded: 0, children: [{ id: barId, parentId: rootId,
      title: "Bookmarks bar", folderType: "bookmarks-bar", storage: "local", editable: false,
      childrenEditable: true, dateAdded: 0, children: [] }] }];
}
function nodes() {
  const result = new Map();
  const visit = item => { result.set(item.id, item); item.children?.forEach(visit); };
  tree.forEach(visit);
  return result;
}
function defaultFolder() {
  return [...nodes().values()].find(item => item.folderType === "bookmarks-bar" && item.storage === "local");
}
function normalizeHttpUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try { const parsed = new URL(raw.trim()); return ["http:", "https:"].includes(parsed.protocol) ? parsed.href : null; }
  catch { return null; }
}
function normalizeFolder(raw) { return typeof raw === "string" ? raw.trim().replace(/^\/+|\/+$/g, "") : ""; }
function normalizeSource(raw, fallback = "manual") { return typeof raw === "string" && raw.trim() ? raw.trim() : fallback; }
function bookmarkKey(url, folder) { return `${url}\0${folder}`; }
function nextLegacyOrder() {
  let first = 0;
  for (const item of nodes().values()) if (item.url != null) first = Math.min(first, item.legacyOrder ?? 0);
  return first - 1;
}
function nativeCreate({ parentId, title, url, ...metadata }, persist = true) {
  const parent = nodes().get(parentId);
  if (!parent?.children || !parent.childrenEditable) throw new Error("Bookmark parent is not editable");
  let id = typeof metadata.id === "string" && metadata.id.trim() ? metadata.id.trim() : crypto.randomUUID();
  if (nodes().has(id)) id = crypto.randomUUID();
  const node = { ...metadata, id, parentId, title, dateAdded: metadata.dateAdded ?? Date.now(), editable: true,
    ...(url == null ? { childrenEditable: true, children: [] } : { url, source: metadata.source ?? "manual", legacyOrder: metadata.legacyOrder ?? nextLegacyOrder() }) };
  if (url != null) {
    delete node.children; delete node.childrenEditable; delete node.folderType; delete node.storage;
  }
  parent.children.push(node);
  if (persist) commit();
  return structuredClone(node);
}
function nativeMove(id, { parentId, index }) {
  const all = nodes(), node = all.get(id), target = all.get(parentId), parent = all.get(node?.parentId);
  if (!node?.editable || !parent?.childrenEditable || !target?.childrenEditable || !target.children) throw new Error("Bookmark move is not editable");
  for (let ancestor = target; ancestor; ancestor = all.get(ancestor.parentId)) {
    if (ancestor.id === id) throw new Error("Invalid bookmark destination");
  }
  const previous = parent.children.indexOf(node);
  let destination = index == null ? target.children.length : index;
  if (!Number.isInteger(destination) || destination < 0 || destination > target.children.length) throw new Error("Invalid bookmark index");
  parent.children.splice(previous, 1);
  if (parent === target && previous < destination) destination -= 1;
  target.children.splice(destination, 0, node);
  node.parentId = target.id;
  commit();
  return structuredClone(node);
}
function nativeUpdate(id, patch) {
  const node = nodes().get(id);
  if (!node?.editable) throw new Error("Bookmark is not editable");
  if (patch.title !== undefined) node.title = patch.title;
  if (patch.url !== undefined) node.url = patch.url;
  commit();
  return structuredClone(node);
}
function nativeRemove(id, persist = true) {
  const all = nodes(), node = all.get(id), parent = all.get(node?.parentId);
  if (!node?.editable || !parent?.children || (node.children?.length ?? 0) > 0) throw new Error("Bookmark cannot be removed");
  parent.children.splice(parent.children.indexOf(node), 1);
  if (persist) commit();
}
function installModel() {
  model = new SourceBrowserBookmarkModel({ getTree: () => structuredClone(tree), create: nativeCreate,
    update: nativeUpdate, move: nativeMove, remove: nativeRemove });
}
function persistSync() {
  if (!bookmarksFile) { dirty = false; return false; }
  fs.mkdirSync(path.dirname(bookmarksFile), { recursive: true });
  atomicWriteTextSync(bookmarksFile, `${JSON.stringify({ version: 2, tree }, null, 2)}\n`);
  persistedTree = structuredClone(tree);
  dirty = false;
  return true;
}
function commit() {
  dirty = true;
  try { return persistSync(); }
  catch (error) {
    tree = structuredClone(persistedTree);
    dirty = false;
    throw error;
  }
}
function flushSync() { return dirty && bookmarksFile ? persistSync() : false; }
function folderForLegacyPath(raw) {
  let parent = defaultFolder();
  const folder = normalizeFolder(raw);
  for (const title of folder ? folder.split("/") : []) {
    let folder = parent.children.find(item => item.url == null && item.title === title);
    if (!folder) {
      const created = nativeCreate({ parentId: parent.id, title }, false);
      folder = nodes().get(created.id);
    }
    parent = folder;
  }
  return parent;
}
function validateTree(candidate) {
  if (!Array.isArray(candidate)) return false;
  const ids = new Set();
  function valid(node, parentId) {
    if (!node || typeof node.id !== "string" || !node.id || ids.has(node.id) || typeof node.title !== "string"
      || !Number.isFinite(node.dateAdded) || typeof node.editable !== "boolean") return false;
    ids.add(node.id);
    if (node.parentId !== parentId) return false;
    if (node.url != null) return typeof node.url === "string" && normalizeHttpUrl(node.url) !== null && node.children === undefined;
    return typeof node.childrenEditable === "boolean" && Array.isArray(node.children) && node.children.every(child => valid(child, node.id));
  }
  return candidate.every(node => valid(node, undefined)) && [...ids].length > 1;
}
function init(file, { logger } = {}) {
  if (dirty && bookmarksFile) { try { persistSync(); } catch { dirty = false; } }
  bookmarksFile = typeof file === "string" ? file : "";
  dirty = false;
  tree = emptyTree();
  persistedTree = structuredClone(tree);
  installModel();
  if (!bookmarksFile || !fs.existsSync(bookmarksFile)) return;
  const { value: parsed } = readJsonFileWithRecovery(bookmarksFile, {
    fallback: () => [],
    validate: value => Array.isArray(value) || (value?.version === 2 && validateTree(value.tree)), logger,
  });
  if (!Array.isArray(parsed)) { tree = parsed.tree; persistedTree = structuredClone(tree); return; }
  tree = emptyTree(new Set(parsed.flatMap(entry => typeof entry?.id === "string" ? [entry.id.trim()] : [])));
  // Legacy arrays are read without rewriting the file. The first user mutation
  // persists the migrated tree, retaining bookmark IDs, metadata and ordering.
  const seen = new Set();
  parsed.forEach((entry, order) => {
    if (!entry || typeof entry !== "object") return;
    const url = normalizeHttpUrl(entry.url);
    if (!url) return;
    const folder = normalizeFolder(entry.folder), key = bookmarkKey(url, folder);
    if (seen.has(key)) return;
    seen.add(key);
    const parent = folderForLegacyPath(folder);
    nativeCreate({ ...entry, parentId: parent.id, url,
      title: typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : url,
      source: normalizeSource(entry.source, "imported"),
      dateAdded: Number.isFinite(Number(entry.addedAt)) ? Number(entry.addedAt) : Date.now(), legacyOrder: order }, false);
  });
  persistedTree = structuredClone(tree);
}
function folderPath(node, all) {
  const names = [];
  for (let parent = all.get(node.parentId); parent; parent = all.get(parent.parentId)) {
    if (parent.folderType !== "root" && !(parent.folderType === "bookmarks-bar" && parent.storage === "local")) names.unshift(parent.title);
  }
  return names.join("/");
}
function legacyBookmark(node, all = nodes()) {
  return { id: node.id, url: node.url, title: node.title, folder: folderPath(node, all),
    source: normalizeSource(node.source), addedAt: node.dateAdded };
}
function list({ text = "", folder = "", source = "all" } = {}) {
  const query = typeof text === "string" ? text.trim().toLocaleLowerCase() : "";
  const folderFilter = typeof folder === "string" ? folder.trim().toLocaleLowerCase() : "";
  const sourceFilter = typeof source === "string" && source.trim() ? source.trim() : "all";
  const all = nodes();
  return [...all.values()].filter(item => item.url != null)
    .sort((a, b) => (a.legacyOrder ?? 0) - (b.legacyOrder ?? 0))
    .map(item => legacyBookmark(item, all)).filter(item =>
      (sourceFilter === "all" || item.source === sourceFilter)
      && (!folderFilter || item.folder.toLocaleLowerCase().includes(folderFilter))
      && (!query || `${item.title} ${item.url} ${item.folder}`.toLocaleLowerCase().includes(query)));
}
function add(entry) {
  if (!entry || typeof entry !== "object") throw new TypeError("Bookmark entry is required");
  const url = normalizeHttpUrl(entry.url);
  if (!url) throw new TypeError("Bookmark requires a valid http(s) URL");
  const folder = normalizeFolder(entry.folder), title = typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : url;
  const existing = list().find(item => bookmarkKey(item.url, item.folder) === bookmarkKey(url, folder));
  if (existing) { nativeUpdate(existing.id, { title }); return legacyBookmark(nodes().get(existing.id)); }
  const parent = folderForLegacyPath(folder);
  const created = nativeCreate({ parentId: parent.id, url, title, source: normalizeSource(entry.source) });
  return legacyBookmark(nodes().get(created.id));
}
function update(idOrPayload, maybePatch = null) {
  const id = typeof idOrPayload === "string" ? idOrPayload.trim() : String(idOrPayload?.id || "").trim();
  const patch = typeof idOrPayload === "string" ? maybePatch ?? {} : idOrPayload;
  const current = nodes().get(id);
  if (!current?.url || !patch) return null;
  const url = patch.url === undefined ? current.url : normalizeHttpUrl(patch.url);
  if (!url) throw new TypeError("Bookmark requires a valid http(s) URL");
  const folder = patch.folder === undefined ? folderPath(current, nodes()) : normalizeFolder(patch.folder);
  const parent = folderForLegacyPath(folder);
  if (parent.id !== current.parentId) nativeMove(id, { parentId: parent.id });
  current.url = url;
  if (patch.title !== undefined) current.title = typeof patch.title === "string" && patch.title.trim() ? patch.title.trim() : url;
  if (patch.source !== undefined) current.source = normalizeSource(patch.source, current.source);
  const duplicateIds = list().filter(item => item.id !== id && bookmarkKey(item.url, item.folder) === bookmarkKey(url, folder)).map(item => item.id);
  duplicateIds.forEach(duplicate => nativeRemove(duplicate, false));
  commit();
  return legacyBookmark(current);
}
function remove(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return false;
  const all = nodes(), found = ids.map(id => all.get(String(id || ""))).filter(item => item?.url != null && item.editable);
  if (!found.length) return false;
  [...new Set(found.map(item => item.id))].forEach(id => nativeRemove(id, false));
  commit(); return true;
}
function clear() {
  // The legacy API clears saved URLs; real folders remain independently owned.
  [...nodes().values()].filter(item => item.url != null && item.editable).forEach(item => nativeRemove(item.id, false));
  commit(); return true;
}
function importBookmarks(itemsOrPayload, options = {}) {
  const payload = Array.isArray(itemsOrPayload) ? { items: itemsOrPayload, ...options }
    : itemsOrPayload && typeof itemsOrPayload === "object" ? { ...options, ...itemsOrPayload } : { items: [] };
  const items = Array.isArray(payload.items) ? payload.items : [], existingKeys = new Set(list().map(item => bookmarkKey(item.url, item.folder)));
  let imported = 0, skippedExisting = 0, skippedInvalid = 0;
  const now = Date.now(), firstOrder = nextLegacyOrder() - items.length;
  items.forEach((item, index) => {
    const url = normalizeHttpUrl(item?.url);
    if (!url) { skippedInvalid++; return; }
    const folder = normalizeFolder(item.folder), key = bookmarkKey(url, folder);
    if (existingKeys.has(key)) { skippedExisting++; return; }
    existingKeys.add(key);
    const parent = folderForLegacyPath(folder);
    nativeCreate({ ...item, parentId: parent.id, url, title: typeof item.title === "string" && item.title.trim() ? item.title.trim() : url,
      source: normalizeSource(item.source, normalizeSource(payload.source, "imported")),
      dateAdded: Number.isFinite(Number(item.addedAt)) ? Number(item.addedAt) : Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : now,
      legacyOrder: firstOrder + index }, false);
    imported++;
  });
  if (imported) commit();
  const bookmarks = list();
  return { imported, skippedExisting, skippedInvalid, total: bookmarks.length, bookmarks };
}
function getLibrary() { return bookmarksFile ? projectBookmarkLibrary(structuredClone(tree)) : null; }
function action(request) {
  if (!model || !bookmarksFile) return Promise.resolve({ ok: false, reason: "storage-unavailable" });
  // Capture the store when enqueuing. Its serialized source model checks the editor’s original URL.
  const owner = model;
  return owner.run(() => owner === model, () => {
    switch (request?.type) {
      case "save": return owner.saveBookmark(request);
      case "update": return owner.updateBookmark(request.id, { expectedUrl: request.expectedUrl,
        title: request.title, url: request.url, folderId: request.folderId });
      case "move": return owner.moveBookmark(request.id, { parentId: request.parentId, beforeId: request.beforeId });
      case "remove": return owner.removeBookmark(request.id, request.expectedUrl);
      case "create-folder": return owner.createFolder(request.title);
      case "rename-folder": return owner.renameFolder(request.id, request.title);
      case "remove-folder": return owner.removeFolder(request.id);
      default: return { ok: false, reason: "storage-unavailable" };
    }
  });
}

module.exports = { init, list, add, update, remove, clear, importBookmarks, flushSync, getLibrary, action };
