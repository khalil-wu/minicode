"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { atomicWriteTextSync } = require("./utils");

let bookmarksFile = "";
let bookmarks = [];
let dirty = false;

function normalizeHttpUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function normalizeFolder(raw) {
  return typeof raw === "string" ? raw.trim().replace(/^\/+|\/+$/g, "") : "";
}

function normalizeSource(raw, fallback = "manual") {
  const value = typeof raw === "string" ? raw.trim() : "";
  return value || fallback;
}

function bookmarkKey(url, folder) {
  return `${url}\0${folder}`;
}

function serializeBookmarks(list) {
  return `${JSON.stringify(list, null, 2)}\n`;
}

function persistSync() {
  if (!bookmarksFile) {
    dirty = false;
    return false;
  }
  const dir = path.dirname(bookmarksFile);
  fs.mkdirSync(dir, { recursive: true });
  atomicWriteTextSync(bookmarksFile, serializeBookmarks(bookmarks));
  dirty = false;
  return true;
}

function flushSync() {
  if (!dirty || !bookmarksFile) return false;
  return persistSync();
}

function init(file) {
  if (dirty && bookmarksFile) {
    try {
      persistSync();
    } catch {
      dirty = false;
    }
  }
  bookmarksFile = typeof file === "string" ? file : "";
  dirty = false;
  if (!bookmarksFile || !fs.existsSync(bookmarksFile)) {
    bookmarks = [];
    return;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(bookmarksFile, "utf8"));
    if (!Array.isArray(parsed)) {
      bookmarks = [];
      return;
    }
    const seen = new Set();
    const loaded = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const url = normalizeHttpUrl(entry.url);
      if (!url) continue;
      const folder = normalizeFolder(entry.folder);
      const key = bookmarkKey(url, folder);
      if (seen.has(key)) continue;
      seen.add(key);
      loaded.push({
        id: typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : crypto.randomUUID(),
        url,
        title: typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : url,
        folder,
        source: normalizeSource(entry.source, "imported"),
        addedAt: Number.isFinite(Number(entry.addedAt)) ? Number(entry.addedAt) : Date.now(),
      });
    }
    bookmarks = loaded;
  } catch {
    bookmarks = [];
  }
}

function list({ text = "", folder = "", source = "all" } = {}) {
  const query = typeof text === "string" ? text.trim().toLocaleLowerCase() : "";
  const folderFilter = typeof folder === "string" ? folder.trim().toLocaleLowerCase() : "";
  const sourceFilter = typeof source === "string" && source.trim() ? source.trim() : "all";
  return bookmarks
    .filter((item) => {
      if (sourceFilter !== "all" && item.source !== sourceFilter) return false;
      if (folderFilter && !item.folder.toLocaleLowerCase().includes(folderFilter)) return false;
      if (query && !`${item.title} ${item.url} ${item.folder}`.toLocaleLowerCase().includes(query)) return false;
      return true;
    })
    .map((item) => ({ ...item }));
}

function add(entry) {
  if (!entry || typeof entry !== "object") {
    throw new TypeError("Bookmark entry is required");
  }
  const url = normalizeHttpUrl(entry.url);
  if (!url) {
    throw new TypeError("Bookmark requires a valid http(s) URL");
  }
  const folder = normalizeFolder(entry.folder);
  const title = typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : url;
  const source = normalizeSource(entry.source, "manual");
  const key = bookmarkKey(url, folder);
  const existing = bookmarks.find((item) => bookmarkKey(item.url, item.folder) === key);
  if (existing) {
    existing.title = title;
    dirty = true;
    persistSync();
    return { ...existing };
  }
  const created = {
    id: crypto.randomUUID(),
    url,
    title,
    folder,
    source,
    addedAt: Date.now(),
  };
  bookmarks.unshift(created);
  dirty = true;
  persistSync();
  return { ...created };
}

function remove(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return false;
  const idSet = new Set(ids.map((id) => String(id || "")));
  const next = bookmarks.filter((item) => !idSet.has(item.id));
  if (next.length === bookmarks.length) return false;
  bookmarks = next;
  dirty = true;
  persistSync();
  return true;
}

function clear() {
  bookmarks = [];
  dirty = true;
  persistSync();
  return true;
}

function importBookmarks(items, { source = "imported" } = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    return { imported: 0, skippedExisting: 0, skippedInvalid: 0, total: bookmarks.length };
  }
  const normalizedSource = normalizeSource(source, "imported");
  const existingKeys = new Set(bookmarks.map((item) => bookmarkKey(item.url, item.folder)));
  const added = [];
  let skippedExisting = 0;
  let skippedInvalid = 0;
  const now = Date.now();
  for (const item of items) {
    const url = normalizeHttpUrl(item?.url);
    if (!url) {
      skippedInvalid += 1;
      continue;
    }
    const folder = normalizeFolder(item?.folder);
    const key = bookmarkKey(url, folder);
    if (existingKeys.has(key)) {
      skippedExisting += 1;
      continue;
    }
    existingKeys.add(key);
    added.push({
      id: crypto.randomUUID(),
      url,
      title: typeof item?.title === "string" && item.title.trim() ? item.title.trim() : url,
      folder,
      source: normalizedSource,
      addedAt: Number.isFinite(Number(item?.addedAt)) ? Number(item.addedAt) : now,
    });
  }
  if (added.length > 0) {
    bookmarks = [...added, ...bookmarks];
    dirty = true;
    persistSync();
  }
  return {
    imported: added.length,
    skippedExisting,
    skippedInvalid,
    total: bookmarks.length,
  };
}

module.exports = {
  init,
  list,
  add,
  remove,
  clear,
  importBookmarks,
  flushSync,
};
