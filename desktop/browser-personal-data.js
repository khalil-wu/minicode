"use strict";

const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { atomicWriteTextSync } = require("./utils");

const CONTACT_FIELDS = ["fullName", "organization", "addressLine1", "addressLine2", "city", "region", "postalCode", "country", "email", "phone"];
const CONTACT_SUMMARY_ORDER = ["fullName", "email", "addressLine1", "phone", "organization", "addressLine2", "city", "region", "postalCode", "country"];
const PASSWORD_NOTE_MAX_LENGTH = 1000;
const STORAGE_UNAVAILABLE = "The operating system's secure storage is unavailable.";
const CONTACT_EMAIL_RE = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

function contactSummaryLabel(contact) {
  if (!contact || typeof contact !== "object") return "";
  for (const field of CONTACT_SUMMARY_ORDER) {
    const value = typeof contact[field] === "string" ? contact[field].trim() : "";
    if (value) return value;
  }
  return "";
}

function normalizePasswordNote(value, fallback = "") {
  if (value === undefined) return fallback;
  if (typeof value !== "string") throw new Error("Password note must be text.");
  if (value.length > PASSWORD_NOTE_MAX_LENGTH) throw new Error("Password note must be 1000 characters or fewer.");
  return value;
}

function passwordOrigin(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Enter a valid HTTP or HTTPS website URL.");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Password websites must use HTTP or HTTPS.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Password websites must use HTTP or HTTPS without URL credentials.");
  }
  return parsed.origin;
}

function parsePersonalData(text) {
  // JSON syntax errors can include a fragment of the decrypted input. Only
  // return application-owned error text to IPC callers and diagnostics.
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Invalid browser personal data.");
  }
}

function createBrowserPersonalData({ filePath, safeStorage }) {
  let data;
  let passwordRevision = 0;
  let contactRevision = 0;
  const removedPasswords = [];
  // An OS availability query can itself request access to the login keychain.
  // Rendering a capability must not attempt to open a personal-data store.
  const storageSupported = typeof safeStorage?.isEncryptionAvailable === "function"
    && typeof safeStorage.encryptString === "function" && typeof safeStorage.decryptString === "function";
  let storageUnavailable = false;
  const canClearContacts = () => storageSupported && !storageUnavailable;
  // Treat a missing file as empty, but never mistake an access error for
  // an empty profile or report a successful clear of inaccessible records.
  const hasStore = () => fs.statSync(filePath, { throwIfNoEntry: false }) !== undefined;
  const mayContain = kind => data === undefined ? hasStore() : data[kind].length > 0;
  function load({ optional = false } = {}) {
    // Recheck authorization even with a decoded cache, including after denial.
    try {
      storageUnavailable = !storageSupported || !safeStorage.isEncryptionAvailable() || safeStorage.getSelectedStorageBackend?.() === "basic_text";
    } catch {
      storageUnavailable = true;
    }
    if (storageUnavailable) {
      if (optional) return null;
      throw new Error(STORAGE_UNAVAILABLE);
    }
    if (data !== undefined) return data;
    if (!hasStore()) {
      data = { passwordAutofillEnabled: true, contactAutofillEnabled: true, passwords: [], contacts: [] };
      return data;
    }
    const stored = parsePersonalData(fs.readFileSync(filePath, "utf8"));
    if (stored?.version !== 1 || typeof stored.encrypted !== "string") throw new Error("Unsupported browser personal data file.");
    let plaintext;
    try {
      plaintext = safeStorage.decryptString(Buffer.from(stored.encrypted, "base64"));
    } catch {
      throw new Error(STORAGE_UNAVAILABLE);
    }
    const decoded = parsePersonalData(plaintext);
    if (!Array.isArray(decoded?.passwords) || !Array.isArray(decoded.contacts)
      || typeof decoded.passwordAutofillEnabled !== "boolean" || typeof decoded.contactAutofillEnabled !== "boolean") throw new Error("Invalid browser personal data.");
    data = decoded;
    return data;
  }
  function commit(next) {
    let encrypted;
    try {
      encrypted = safeStorage.encryptString(JSON.stringify(next));
    } catch {
      throw new Error(STORAGE_UNAVAILABLE);
    }
    if (!Buffer.isBuffer(encrypted) || !encrypted.length) throw new Error(STORAGE_UNAVAILABLE);
    atomicWriteTextSync(filePath, JSON.stringify({ version: 1, encrypted: encrypted.toString("base64") }));
    if (next.passwords !== data.passwords || next.passwordAutofillEnabled !== data.passwordAutofillEnabled) passwordRevision++;
    if (next.contacts !== data.contacts || next.contactAutofillEnabled !== data.contactAutofillEnabled) contactRevision++;
    data = next;
  }
  // The caller owns one synchronous authorization. Never carry a snapshot
  // through a menu, confirmation or another IPC call.
  function passwordById(current, id) {
    const item = current.passwords.find(record => record.id === id);
    if (!item) throw new Error("The saved password no longer exists.");
    return item;
  }
  function listPasswords() {
    const current = load({ optional: true });
    if (!current) return { available: false, passwordAutofillEnabled: false, contactAutofillEnabled: false, items: [] };
    return { available: true, passwordAutofillEnabled: current.passwordAutofillEnabled, contactAutofillEnabled: current.contactAutofillEnabled,
      items: current.passwords.map(({ id, origin, username }) => ({ id, origin, username })) };
  }
  function getPassword({ id }) {
    const item = passwordById(load(), id);
    return { ...item, note: typeof item.note === "string" ? item.note : "" };
  }
  // Keep the lookup synchronous and local. Never return the stored password
  // or retain an authorized snapshot while the user considers the prompt.
  function preparePasswordSave({ origin, username, password, oldPassword }) {
    username = username.trim();
    if (!mayContain("passwords")) {
      // A first submission may be cancelled without opening the keychain.
      if (!storageSupported || storageUnavailable || data?.passwordAutofillEnabled === false) return null;
      return { origin, username, revision: passwordRevision };
    }
    const current = load({ optional: true });
    if (!current?.passwordAutofillEnabled) return null;
    let previous = current.passwords.find(item => item.origin === origin && item.username === username);
    if (!previous && !username && oldPassword) {
      const matches = current.passwords.filter(item => item.origin === origin && item.password === oldPassword);
      if (matches.length === 1) previous = matches[0];
    }
    if (previous?.password === password) return null;
    return { origin, username: previous?.username ?? username, ...(previous ? { id: previous.id } : {}), revision: passwordRevision };
  }
  function confirmPasswordSave(prompt, password) {
    // A second window can edit a record or revoke autofill before Save.
    if (prompt.revision !== passwordRevision) return false;
    const current = load();
    if (!current.passwordAutofillEnabled) return false;
    writePassword(current, { id: prompt.id, origin: prompt.origin, username: prompt.username, password });
    return true;
  }
  function savePassword(raw) {
    if (typeof raw.origin !== "string" || typeof raw.username !== "string" || typeof raw.password !== "string" || !raw.password) throw new Error("Enter a website and password.");
    writePassword(load(), raw);
  }
  function writePassword(current, raw) {
    const existing = raw.id ? passwordById(current, raw.id) : null;
    const note = normalizePasswordNote(raw.note, typeof existing?.note === "string" ? existing.note : "");
    const origin = existing ? existing.origin : passwordOrigin(raw.origin);
    const record = { id: raw.id || randomUUID(), origin, username: raw.username.trim(), password: raw.password, note };
    if (current.passwords.some(item => item.id !== record.id && item.origin === record.origin && item.username === record.username)) throw new Error("A password for this website and username already exists.");
    commit({ ...current, passwords: [...current.passwords.filter(item => item.id !== record.id), record] });
  }
  function removePassword({ id }) {
    const current = load();
    const existing = passwordById(current, id);
    const removed = {
      id: existing.id,
      origin: existing.origin,
      username: existing.username,
      password: existing.password,
      note: typeof existing.note === "string" ? existing.note : "",
    };
    commit({ ...current, passwords: current.passwords.filter(item => item.id !== id) });
    const undoToken = randomUUID();
    removedPasswords.push({ token: undoToken, record: removed });
    if (removedPasswords.length > 20) removedPasswords.shift();
    return { id: removed.id, origin: removed.origin, username: removed.username, undoToken };
  }
  function undoRemovePassword(request = {}) {
    const current = load();
    const token = typeof request?.token === "string" && request.token ? request.token : "";
    const index = token
      ? removedPasswords.findIndex(entry => entry.token === token)
      : removedPasswords.length - 1;
    if (index < 0) throw new Error("There is no removed password to restore.");
    const { record } = removedPasswords[index];
    if (current.passwords.some(item => item.id === record.id || (item.origin === record.origin && item.username === record.username))) {
      throw new Error("A password for this website and username already exists.");
    }
    commit({ ...current, passwords: [...current.passwords, { ...record }] });
    removedPasswords.splice(index, 1);
    return { id: record.id, origin: record.origin, username: record.username };
  }
  function listContacts(options) {
    // A settings read authorizes the snapshot and its toggle together. Do not
    // read the password directory or probe the keychain a second time.
    const includeSettings = options?.includeSettings === true;
    const current = load({ optional: includeSettings });
    if (!current) return { available: false, contactAutofillEnabled: false, contacts: [] };
    const contacts = current.contacts.map(item => ({ ...item }));
    return includeSettings ? { available: true, contactAutofillEnabled: current.contactAutofillEnabled, contacts } : contacts;
  }
  function saveContact(raw) {
    const now = Date.now();
    const record = { id: raw.id || randomUUID() };
    for (const field of CONTACT_FIELDS) {
      if (typeof raw[field] !== "string") throw new Error("Contact fields must contain text.");
      record[field] = raw[field].trim();
    }
    if (!CONTACT_FIELDS.some(field => record[field])) throw new Error("Enter contact information.");
    if (record.email && !CONTACT_EMAIL_RE.test(record.email)) throw new Error("Enter a valid email address.");
    const current = load();
    const existing = raw.id ? current.contacts.find(item => item.id === raw.id) : null;
    if (raw.id && !existing) throw new Error("The saved contact no longer exists.");
    record.createdAt = Number.isFinite(Number(existing?.createdAt)) && Number(existing.createdAt) > 0
      ? Number(existing.createdAt)
      : now;
    record.updatedAt = now;
    commit({ ...current, contacts: [...current.contacts.filter(item => item.id !== record.id), record] });
  }
  function removeContact({ id }) {
    const current = load();
    if (!current.contacts.some(item => item.id === id)) throw new Error("The saved contact no longer exists.");
    commit({ ...current, contacts: current.contacts.filter(item => item.id !== id) });
  }
  function clearContacts(options = undefined) {
    if (!mayContain("contacts")) return true;
    const current = load();
    if (!current.contacts.length) return true;
    const since = Number(options && typeof options === "object" ? options.since : 0);
    if (Number.isFinite(since) && since > 0) {
      const remaining = current.contacts.filter(contact => {
        const ts = Number(contact?.updatedAt || contact?.createdAt || 0);
        return !Number.isFinite(ts) || ts < since;
      });
      if (remaining.length !== current.contacts.length) {
        commit({ ...current, contacts: remaining });
      }
      return true;
    }
    commit({ ...current, contacts: [] });
    return true;
  }
  function setAutofillSettings(patch) {
    const next = { ...load() };
    for (const field of ["passwordAutofillEnabled", "contactAutofillEnabled"]) {
      if (patch[field] !== undefined) {
        if (typeof patch[field] !== "boolean") throw new Error("Autofill settings must be boolean values.");
        next[field] = patch[field];
      }
    }
    commit(next);
    return { available: true, passwordAutofillEnabled: next.passwordAutofillEnabled, contactAutofillEnabled: next.contactAutofillEnabled };
  }
  // A native menu may outlive a save, deletion or toggle in another window.
  // Capture only revision counters, never records or an authorization.
  function captureAutofillRevision() {
    const passwords = passwordRevision;
    const contacts = contactRevision;
    return kind => kind === "password" ? passwords === passwordRevision : kind === "contact" && contacts === contactRevision;
  }
  function autofillChoices(origin, { password, contact }) {
    // A login email can match both kinds. Authorize the menu once and return
    // only labels and IDs. Resolving a selection always calls load() again.
    const hasCandidates = data === undefined ? (password || contact) && hasStore()
      : (password && data.passwords.length > 0) || (contact && data.contacts.length > 0);
    const current = hasCandidates ? load({ optional: true }) : null;
    return {
      passwords: password && current?.passwordAutofillEnabled
        ? current.passwords.filter(item => item.origin === origin).map(({ id, username }) => ({ id, username })) : [],
      contacts: contact && current?.contactAutofillEnabled
        ? current.contacts.map(item => ({ id: item.id, label: contactSummaryLabel(item) })) : [],
    };
  }
  function passwordForFill(id, origin) {
    const current = load();
    const item = passwordById(current, id);
    if (!current.passwordAutofillEnabled || item.origin !== origin) throw new Error("This password is not available for the current website.");
    return { username: item.username, password: item.password };
  }
  function contactForFill(id) {
    const current = load();
    if (!current.contactAutofillEnabled) throw new Error("Contact autofill is disabled.");
    const contact = current.contacts.find(item => item.id === id);
    if (!contact) throw new Error("The saved contact no longer exists.");
    return { ...contact };
  }
  return { listPasswords, getPassword, savePassword, removePassword, undoRemovePassword, listContacts, saveContact, removeContact, canClearContacts, clearContacts, setAutofillSettings,
    preparePasswordSave, confirmPasswordSave, captureAutofillRevision, autofillChoices, passwordForFill, contactForFill };
}

module.exports = { createBrowserPersonalData, passwordOrigin, contactSummaryLabel, CONTACT_FIELDS, PASSWORD_NOTE_MAX_LENGTH };
