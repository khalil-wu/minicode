"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { Worker } = require("node:worker_threads");
const { THREAD_READ_STATE_KEY, ATOM_STATE_KEY } = require("./source-thread-read-state");
const { OWNER_ATOMS_PREFIX, CLEAR_UNREADS_CONFIRMATION_KEY } = require("./source-thread-read-state-content-owner");

// Narrow transport adapter for the source eP global-state methods used by eMp.
// The copied kk SQLite implementation runs in a worker, as in the source app.
class ThreadReadStateGlobalStore {
  state = new Map();
  dirty = new Set();
  pendingAtoms = new Map();
  persistScheduled = false;
  persistQueued = Promise.resolve();
  pending = new Map();
  nextId = 0;
  closed = false;
  workerFailure = null;
  constructor({ directory, logger = () => {} }) {
    this.logger = logger;
    fs.mkdirSync(directory, { recursive: true });
    this.filePath = path.join(directory, ".codex-global-state.sqlite");
    let workerPath = path.join(__dirname, "source-thread-read-state-worker.js");
    if (workerPath.includes(`${path.sep}app.asar${path.sep}`)) workerPath = workerPath.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
    this.worker = new Worker(workerPath, { workerData: { databasePath: this.filePath, legacyPath: path.join(directory, ".codex-global-state.json") } });
    this.worker.on("message", message => {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
      else pending.resolve(message.value);
    });
    this.worker.on("error", error => this.rejectPending(error));
    this.worker.on("exit", code => { if (!this.closed || this.pending.size) this.rejectPending(new Error(`Global state worker exited (${code})`)); });
    this.readyPromise = this.call("open").then(state => { this.state = state; });
  }
  ready() { return this.readyPromise; }
  call(method, params) {
    if (this.closed) return Promise.reject(new Error("Global state store is closed"));
    if (this.workerFailure) return Promise.reject(this.workerFailure);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.worker.postMessage({ id, method, params }); }
      catch (error) { this.pending.delete(id); reject(error); }
    });
  }
  rejectPending(error) { this.workerFailure = error; for (const pending of this.pending.values()) pending.reject(error); this.pending.clear(); }
  get(key) { return this.state.get(key) ?? null; }
  set(key, value) {
    if (![THREAD_READ_STATE_KEY, ATOM_STATE_KEY].includes(key)) throw new Error("Unsupported thread read-state global key");
    if (value === undefined) this.state.delete(key);
    else this.state.set(key, value);
    this.dirty.add(key);
    this.queueGlobalStatePersistence();
  }
  update(key, update) { this.set(key, update(this.get(key))); }
  getClearConfirmation(ownerKey) { return this.state.get(`${OWNER_ATOMS_PREFIX}${ownerKey}`)?.[CLEAR_UNREADS_CONFIRMATION_KEY] === true; }
  setClearConfirmation(ownerKey, value) {
    if (typeof value !== "boolean") throw new TypeError("Invalid clear-unreads confirmation preference");
    const key = `${OWNER_ATOMS_PREFIX}${ownerKey}`;
    const stored = this.state.get(key);
    const atoms = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
    this.state.set(key, { ...atoms, [CLEAR_UNREADS_CONFIRMATION_KEY]: value });
    this.dirty.add(key);
    this.queueGlobalStatePersistence();
  }
  pendingChanges() { return new Map(Array.from(this.dirty, key => [key, this.state.get(key)])); }
  async writeDatabase(changes) {
    const dirty = this.dirty, atoms = this.pendingAtoms;
    this.dirty = new Set();
    this.pendingAtoms = new Map();
    try { await this.call("write", { changes, atoms }); }
    catch (error) {
      for (const key of dirty) this.dirty.add(key);
      for (const [key, value] of atoms) this.pendingAtoms.set(key, new Map([...value, ...this.pendingAtoms.get(key) ?? []]));
      throw error;
    }
  }
  async persist(throwOnError = false) {
    try { await this.writeDatabase(this.pendingChanges()); }
    catch (error) { if (throwOnError) throw error; this.logger(error); }
  }
  queueGlobalStatePersistence() {
    if (!this.persistScheduled) {
      this.persistScheduled = true;
      this.persistQueued = this.persistQueued.catch(() => {}).then(() => { this.persistScheduled = false; return this.persist(); });
    }
  }
  flushOrThrow() { return this.persistQueued = this.persistQueued.catch(() => {}).then(() => this.persist(true)); }
  async close() {
    if (this.closed) return;
    try { await this.ready(); await this.flushOrThrow(); await this.call("close"); }
    finally { this.closed = true; this.rejectPending(new Error("Global state store is closed")); await this.worker.terminate(); }
  }
}

module.exports = { ThreadReadStateGlobalStore };
