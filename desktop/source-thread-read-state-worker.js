"use strict";

const fs = require("node:fs");
const { parentPort, workerData } = require("node:worker_threads");
const { NativeGlobalStateDatabase } = require("./source-thread-read-state-database");
const { THREAD_READ_STATE_KEY, threadReadStateSchema } = require("./source-thread-read-state");

// Native eY/eB/ej import contract: primary JSON, backup JSON, then empty state.
// Only the unread key is validated here; other global settings remain opaque.
function legacyState(filePath) {
  for (const candidate of [filePath, `${filePath}.bak`]) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const value = JSON.parse(fs.readFileSync(candidate, "utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected global state to be a JSON object");
      const state = new Map(Object.entries(value));
      if (state.has(THREAD_READ_STATE_KEY) && !threadReadStateSchema.safeParse(state.get(THREAD_READ_STATE_KEY)).success) state.delete(THREAD_READ_STATE_KEY);
      return state;
    } catch { /* Native loader tries the backup after an invalid primary. */ }
  }
  return new Map();
}

let database;
parentPort.on("message", ({ id, method, params }) => {
  try {
    let value;
    if (method === "open") {
      database = new NativeGlobalStateDatabase(workerData.databasePath, () => legacyState(workerData.legacyPath));
      value = database.read();
      if (value.has(THREAD_READ_STATE_KEY) && !threadReadStateSchema.safeParse(value.get(THREAD_READ_STATE_KEY)).success) value.delete(THREAD_READ_STATE_KEY);
    } else if (method === "write") {
      if (!database) throw new Error("Global state database is unavailable");
      database.write(params.changes, params.atoms);
    } else if (method === "close") {
      database?.close();
      database = undefined;
    } else throw new Error("Unknown global state database operation");
    parentPort.postMessage({ id, value });
  } catch (error) {
    parentPort.postMessage({ id, error: { message: error.message, code: error.code } });
  }
});
