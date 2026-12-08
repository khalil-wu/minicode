"use strict";

const { ThreadReadStateOwner } = require("./source-thread-read-state");
const { contentOwnerKey } = require("./source-thread-read-state-content-owner");

// Dedicated main/renderer adapter. Identity and host keys come exclusively
// from the captured native connection and its context reader.
function createDesktopThreadReadState({ globalState, context, registry, connection }) {
  const listHostKeys = () => {
    const key = context.getHostKey("local");
    return key == null ? {} : { local: key };
  };
  const owner = new ThreadReadStateOwner({
    globalState,
    readIdentity: () => context.readIdentity(),
    getHostKey: hostId => context.getHostKey(hostId),
    listHostKeys,
    onIdentityChanged: callback => context.subscribeIdentity(callback),
    onHostsChanged: callback => {
      let before = JSON.stringify(listHostKeys());
      return registry.subscribe(() => { const after = JSON.stringify(listHostKeys()); if (before !== after) { before = after; callback(); } });
    },
  });
  const entries = new Map();
  let disposed = false;
  function entryFor(sender) {
    let entry = entries.get(sender);
    if (!entry) {
      entry = { generation: 0, session: null, pending: null, subscribed: false };
      entry.destroyed = () => remove(sender);
      sender.once("destroyed", entry.destroyed);
      entries.set(sender, entry);
    }
    return entry;
  }
  function emit(sender, entry, event) { if (entry.subscribed && !sender.isDestroyed()) sender.send("minicode:threadReadState:event", event); }
  async function bind(sender, entry) {
    if (disposed || sender.isDestroyed()) return { status: "unavailable" };
    if (entry.session) return { status: "ready", unreadThreadIds: [...entry.unread] };
    if (entry.pending) return entry.pending;
    const generation = entry.generation;
    const current = () => !disposed && !sender.isDestroyed() && entries.get(sender) === entry && entry.generation === generation;
    const pending = Promise.resolve().then(async () => {
      const captured = await owner.captureContext("local");
      if (!captured || !current()) return { status: "unavailable" };
      const result = await owner.open(event => {
        if (!current()) return;
        if (event.type === "retired") {
          entry.generation += 1;
          entry.session = null;
          entry.pending = null;
          emit(sender, entry, event);
        } else if (event.type === "snapshot") {
          entry.unread = new Set(event.unreadThreadIdsByHostId.local ?? []);
          emit(sender, entry, { type: "ready", unreadThreadIds: [...entry.unread] });
        } else if (event.hostId === "local") {
          if (event.hasUnreadTurn) entry.unread?.add(event.threadId);
          else entry.unread?.delete(event.threadId);
          emit(sender, entry, event);
        }
      });
      if (result.status !== "ready") return result;
      if (!current() || !captured.isCurrent()) { result.session.unsubscribe(); return { status: "unavailable" }; }
      entry.session = result.session;
      entry.unread = new Set(result.unreadThreadIdsByHostId.local ?? []);
      const state = { status: "ready", unreadThreadIds: [...entry.unread] };
      emit(sender, entry, { type: "ready", unreadThreadIds: state.unreadThreadIds });
      return state;
    }).finally(() => { if (entry.pending === pending) entry.pending = null; });
    entry.pending = pending;
    return pending;
  }
  function remove(sender) {
    const entry = entries.get(sender);
    if (!entry) return;
    entries.delete(sender);
    sender.removeListener("destroyed", entry.destroyed);
    entry.generation += 1;
    entry.session?.unsubscribe();
  }
  const stopIdentity = context.subscribeIdentity(() => {
    for (const [sender, entry] of entries) if (entry.subscribed) void bind(sender, entry).catch(() => emit(sender, entry, { type: "unavailable" }));
  });
  async function clearConfirmation(sender, value, expectedGeneration) {
    if (disposed || sender.isDestroyed()) return { status: "unavailable" };
    const captured = await owner.captureContext("local");
    if (!captured || !captured.isCurrent() || expectedGeneration !== undefined && expectedGeneration !== owner.generation) return { status: "unavailable" };
    const identity = captured.context.identity;
    const ownerKey = contentOwnerKey(identity.kind === "chatgpt" ? identity : null);
    if (value !== undefined) {
      if (typeof value !== "boolean") throw new TypeError("Invalid clear-unreads confirmation preference");
      globalState.setClearConfirmation(ownerKey, value);
    }
    return { status: "ready", skipConfirmation: globalState.getClearConfirmation(ownerKey), generation: owner.generation };
  }
  return {
    owner,
    async read(sender, expectedGeneration) {
      if (disposed || sender.isDestroyed()) return { status: "unavailable" };
      const result = await bind(sender, entryFor(sender));
      return expectedGeneration !== undefined && expectedGeneration !== owner.generation ? { status: "unavailable" } : result;
    },
    async set(sender, threadId, hasUnreadTurn) {
      if (typeof threadId !== "string" || !threadId || typeof hasUnreadTurn !== "boolean") throw new TypeError("Invalid thread read-state operation");
      if (disposed || sender.isDestroyed()) return { status: "unavailable" };
      const entry = entryFor(sender), result = await bind(sender, entry);
      return result.status === "ready" ? entry.session?.set({ hostId: "local", threadId, hasUnreadTurn }) ?? { status: "retired" } : { status: "unavailable" };
    },
    async subscribe(sender) { if (disposed || sender.isDestroyed()) return { status: "unavailable" }; const entry = entryFor(sender); entry.subscribed = true; return bind(sender, entry); },
    async markRead(sender, threadIds, expectedGeneration) {
      if (!Array.isArray(threadIds) || threadIds.some(id => typeof id !== "string" || !id)) throw new TypeError("Invalid thread read-state operation");
      if (disposed || sender.isDestroyed()) return { status: "unavailable" };
      const entry = entryFor(sender), result = await bind(sender, entry);
      if (expectedGeneration !== undefined && expectedGeneration !== owner.generation) return { status: "retired" };
      return result.status === "ready" ? entry.session?.markRead({ local: threadIds }) ?? { status: "retired" } : { status: "unavailable" };
    },
    readClearConfirmation: sender => clearConfirmation(sender),
    setClearConfirmation: (sender, value, expectedGeneration) => clearConfirmation(sender, value, expectedGeneration),
    unsubscribe: remove,
    projectStartupRows(rows) {
      const principal = connection.getCachedAuthenticatedPrincipal();
      if (!principal || connection.getPendingAccountChange() != null) return rows.map(row => ({ ...row, unread: undefined }));
      const unread = owner.readForStartup({ kind: "chatgpt", ...principal }, "local");
      return rows.map(row => (row.hostId ?? "local") === "local" ? { ...row, unread: undefined,
        ...(unread == null ? {} : { startupReadState: { ...principal, hasUnreadTurn: unread.includes(row.threadId) } }) } : row);
    },
    dispose() { disposed = true; stopIdentity(); owner.dispose(); for (const sender of entries.keys()) remove(sender); },
  };
}

function registerThreadReadStateIpc({ ipcMain, withMainSender, isLocalSender, getThreadReadState }) {
  for (const method of ["read", "set", "subscribe", "unsubscribe", "markRead", "readClearConfirmation", "setClearConfirmation"]) {
    const channel = `minicode:threadReadState:${method}`;
    ipcMain.handle(channel, withMainSender(channel, (event, ...args) => {
      if (!isLocalSender(event)) return { status: "unavailable" };
      const service = getThreadReadState();
      return service ? service[method](event.sender, ...args) : { status: "unavailable" };
    }));
  }
}

module.exports = { createDesktopThreadReadState, registerThreadReadStateIpc };
