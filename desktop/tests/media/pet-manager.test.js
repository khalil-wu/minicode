"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");

const assetRoot = path.resolve(desktopRoot, "../frontend/public/pets");
function harness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-pets-test-"));
  const handles = new Map();
  const listeners = new Map();
  const windows = [];
  const openedFolders = [];
  const settingsOwners = [];
  const changes = [];
  const openedTasks = [];
  const openedMain = [];
  const taskActions = [];
  const followups = [];
  const clock = { now: Date.now() };
  const timers = [];
  let actionError = null;
  let contextMenu;
  const main = { getBounds: () => ({ x: 100, y: 100, width: 1000, height: 700 }) };
  class Window extends EventEmitter {
    constructor(options) { super(); this.options = options; this.visible = false; this.destroyed = false; this.bounds = { x: 0, y: 0, width: options.width, height: options.height }; this.webContents = new EventEmitter(); this.webContents.sent = []; this.webContents.send = (...args) => this.webContents.sent.push(args); this.webContents.setWindowOpenHandler = handler => { this.webContents.openHandler = handler; }; windows.push(this); }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    setMenuBarVisibility() {}
    setIgnoreMouseEvents(ignored, options) { this.mouseIgnored = ignored; this.mouseOptions = options; }
    setFocusable(value) { this.focusable = value; }
    focus() { this.focused = true; }
    setBounds(bounds) { this.bounds = bounds; }
    getBounds() { return this.bounds; }
    setPosition(x, y) { this.bounds = { ...this.bounds, x, y }; }
    async loadFile(file) { this.file = file; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    destroy() { this.destroyed = true; this.visible = false; this.emit("closed"); }
  }
  const moduleValue = { exports: {} };
  const electron = {
    BrowserWindow: Window, app: { getLocale: () => "en-US" },
    ipcMain: { handle: (name, fn) => handles.set(name, fn), removeHandler: name => handles.delete(name), on: (name, fn) => listeners.set(name, fn), removeAllListeners: name => listeners.delete(name) },
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 2000, height: 1200 } }), getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 2000, height: 1200 } }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 2000, height: 1200 } }) },
    shell: { openPath: async folder => { openedFolders.push(folder); return ""; } },
    Menu: { buildFromTemplate: template => { contextMenu = template; return { popup() {} }; } },
  };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "pet-manager.js"), "utf8"), {
    module: moduleValue, __dirname: desktopRoot, Buffer, Date: class extends Date { static now() { return clock.now; } },
    setTimeout(callback, delay) { const timer = { callback, delay, unref() {} }; timers.push(timer); return timer; }, clearTimeout(timer) { timer.cleared = true; },
    require: name => name === "electron" ? electron : name === "./utils" ? { atomicWriteTextSync(file, value) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); } } : requireDesktop(name),
  });
  const manager = moduleValue.exports.createPetManager({ configRoot: root, builtinAssetRoot: assetRoot, getMainWindow: () => main, onOpenSettings: owner => settingsOwners.push(owner),
    onOpenMain: owner => openedMain.push(owner), onOpenTask: (owner, id) => openedTasks.push({ owner, id }),
    onTaskAction: async (owner, taskId, actionId) => { taskActions.push({ owner, taskId, actionId }); if (actionError) throw new Error(actionError); },
    onTaskFollowup: async (owner, taskId, prompt) => { followups.push({ owner, taskId, prompt }); if (actionError) throw new Error(actionError); }, onStateChanged: state => changes.push(state) });
  t.after(() => { manager.dispose(); assert.equal(path.dirname(root), os.tmpdir()); assert.match(path.basename(root), /^minicode-pets-test-/); fs.rmSync(root, { recursive: true, force: true }); });
  return { ...moduleValue.exports, manager, root, main, windows, handles, listeners, openedFolders, settingsOwners, openedTasks, openedMain, taskActions, followups, changes, clock, timers,
    setActionError(value) { actionError = value; }, get menu() { return contextMenu; } };
}
function customPet(root, name = "fixture-pet") {
  const directory = path.join(root, "pets", name);
  fs.mkdirSync(directory, { recursive: true });
  fs.copyFileSync(path.join(assetRoot, "codex.webp"), path.join(directory, "spritesheet.webp"));
  fs.writeFileSync(path.join(directory, "pet.json"), JSON.stringify({ displayName: "Fixture Pet", description: "Local fixture", spriteVersionNumber: 2, spritesheetPath: "spritesheet.webp" }));
  return directory;
}

test("follow-up focuses only on user input and sends the preserved prompt to its real owner", async t => {
  const h = harness(t);
  await h.manager.initialize();
  h.manager.publishActivity({ running: true, waiting: false, failed: false, review: false,
    tasks: [{ id: "actual-task", title: "Actual task", status: "running", followUpAllowed: true }] }, "actual-owner");
  await h.manager.toggleMini();
  const window = h.windows[0];
  const act = h.handles.get("minicode:pets:mini-action");
  await act({ sender: window.webContents }, "focus-followup", { taskId: "actual-task" });
  assert.equal(window.focusable, true);
  assert.equal(window.focused, true);
  await act({ sender: window.webContents }, "task-followup", { taskId: "actual-task", prompt: "Keep the exact message" });
  assert.deepEqual(h.followups, [{ owner: "actual-owner", taskId: "actual-task", prompt: "Keep the exact message" }]);
  window.emit("blur");
  assert.equal(window.focusable, false);
  h.setActionError("Actual backend refusal");
  await assert.rejects(act({ sender: window.webContents }, "task-followup", { taskId: "actual-task", prompt: "Retained on failure" }), /Actual backend refusal/);
});

test("pet initialization loads the nine real Source atlases without opening a native window", async t => {
  const h = harness(t);
  const state = await h.manager.initialize();
  assert.deepEqual(Array.from(state.pets, pet => pet.id), ["codex", "dewey", "fireball", "hoots", "rocky", "seedy", "stacky", "bsod", "null-signal"]);
  assert.equal(state.size, 112); assert.equal(state.miniOpen, false); assert.equal(h.windows.length, 0);
  assert.equal(state.petDirectory, path.join(h.root, "pets"));
  for (const pet of state.pets) { const dimensions = h.imageDimensions(fs.readFileSync(path.join(assetRoot, `${pet.assetRef}.webp`))); assert.equal(dimensions.width, 1536); assert.equal(dimensions.height, 2288); }
});

test("None persists independently of visibility and resizes an open Mini to its real bar layout", async t => {
  const h = harness(t); await h.manager.initialize();
  await h.manager.update({ size: 180, selectedPetId: null });
  assert.equal(h.windows.length, 0);
  let saved = JSON.parse(fs.readFileSync(path.join(h.root, "pets-settings.json"), "utf8"));
  assert.equal(saved.selectedPetId, null); assert.equal(saved.size, 180); assert.equal(saved.miniOpen, false);
  await h.manager.toggleMini();
  const window = h.windows[0];
  assert.equal(window.visible, true); assert.equal(window.bounds.width, 408); assert.equal(window.bounds.height, 64);
  assert.equal(h.manager.getState().selectedPetId, null);
  await h.manager.update({ selectedPetId: "dewey" });
  assert.equal(window.visible, true); assert.equal(window.bounds.width, 204); assert.equal(window.bounds.height, 219);
  await h.manager.update({ selectedPetId: null });
  assert.equal(window.visible, true); assert.equal(window.bounds.width, 408); assert.equal(window.bounds.height, 64);
  saved = JSON.parse(fs.readFileSync(path.join(h.root, "pets-settings.json"), "utf8"));
  assert.equal(saved.selectedPetId, null); assert.equal(saved.miniOpen, true); assert.equal(saved.size, 180);
});

test("restoring saved None opens only the bar and preserves the saved size", async t => {
  const h = harness(t);
  fs.writeFileSync(path.join(h.root, "pets-settings.json"), JSON.stringify({ selectedPetId: null, size: 224, miniOpen: true, petVisible: true }));
  await h.manager.initialize(); await h.manager.restoreMini();
  assert.equal(h.manager.getState().selectedPetId, null); assert.equal(h.manager.getState().size, 224);
  assert.equal(h.windows[0].bounds.width, 408); assert.equal(h.windows[0].bounds.height, 64); assert.equal(h.windows[0].visible, true);
});

test("Refresh reads real local pet packages and preserves malformed records as visible issues", async t => {
  const h = harness(t); await h.manager.initialize();
  customPet(h.root);
  const broken = path.join(h.root, "pets", "broken"); fs.mkdirSync(broken); fs.writeFileSync(path.join(broken, "pet.json"), "{broken");
  const state = await h.manager.refresh();
  assert.equal(state.pets[0].id, "custom:fixture-pet");
  assert.equal(state.issues.length, 1); assert.match(state.issues[0], /broken.*pet\.json/);
  assert.match(await h.manager.getSprite("custom:fixture-pet"), /^data:image\/webp;base64,/);
  await h.manager.update({ selectedPetId: "custom:fixture-pet", size: 160 });
  const saved = JSON.parse(fs.readFileSync(path.join(h.root, "pets-settings.json"), "utf8"));
  assert.equal(saved.selectedPetId, "custom:fixture-pet"); assert.equal(saved.size, 160);
  await h.manager.openFolder(); assert.deepEqual(h.openedFolders, [path.join(h.root, "pets")]);
  await assert.rejects(h.manager.update({ selectedPetId: "invented-pet" }), /Unsupported pet preference/);
  await assert.rejects(h.manager.update({ size: 300 }), /Unsupported pet preference/);
  assert.equal(h.windows.length, 0);
});

test("Wake, Tuck, visibility, size and the two context actions consume one native Mini instance", async t => {
  const h = harness(t); await h.manager.initialize();
  assert.equal((await h.manager.toggleMini()).miniOpen, true);
  const window = h.windows[0];
  assert.equal(window.options.transparent, true); assert.equal(window.options.focusable, false); assert.equal(window.options.webPreferences.nodeIntegration, false);
  assert.equal(window.mouseIgnored, true);
  h.handles.get("minicode:pets:mini-action")({ sender: window.webContents }, "pointer-interaction", { enabled: true });
  assert.equal(window.mouseIgnored, false);
  assert.equal(window.webContents.openHandler().action, "deny");
  await h.manager.update({ size: 224, reducedMotion: true });
  assert.equal(window.getBounds().width, 248); assert.equal(h.manager.getState().reducedMotion, true);
  assert.equal((await h.manager.toggleMini()).miniOpen, false);
  assert.equal((await h.manager.toggleMini()).miniOpen, true);
  assert.equal(h.windows.length, 1);
  h.handles.get("minicode:pets:mini-action")({ sender: window.webContents }, "context-menu");
  assert.deepEqual(Array.from(h.menu, item => item.label), ["Settings", "Hide Mini", "Close Mini"]);
  h.menu[0].click(); assert.equal(h.settingsOwners[0], h.main);
  h.menu[2].click(); assert.equal(h.manager.getState().miniOpen, false); assert.equal(window.destroyed, false);
  await h.manager.toggleMini();
  await h.manager.update({ petVisible: false });
  assert.equal(h.manager.getState().miniOpen, false); assert.equal(h.manager.getState().petVisible, false);
  assert.equal(h.windows.length, 1);
});

test("profile visibility updates show and hide the real existing Mini instead of only changing its saved preference", async t => {
  const h = harness(t); await h.manager.initialize();
  assert.equal(h.manager.getState().petVisible, true);
  assert.equal(h.manager.getState().miniOpen, false);
  const shown = await h.manager.update({ petVisible: true });
  assert.equal(shown.petVisible, true); assert.equal(shown.miniOpen, true);
  assert.equal(h.windows.length, 1); assert.equal(h.windows[0].visible, true);
  const hidden = await h.manager.update({ petVisible: false });
  assert.equal(hidden.petVisible, false); assert.equal(hidden.miniOpen, false);
  assert.equal(h.windows[0].visible, false); assert.equal(h.windows[0].destroyed, false);
  const restored = await h.manager.update({ petVisible: true });
  assert.equal(restored.petVisible, true); assert.equal(restored.miniOpen, true);
  assert.equal(h.windows.length, 1); assert.equal(h.changes.at(-1).miniOpen, true);
});

test("real window owners aggregate activity until their own lifecycle releases it", async t => {
  const h = harness(t); await h.manager.initialize();
  const idle = { running: false, waiting: false, failed: false, review: false, tasks: [] };
  h.manager.publishActivity({ ...idle, running: true }, "window-a");
  h.manager.publishActivity(idle, "window-b"); assert.equal(h.manager.getState().activity.running, true);
  h.manager.publishActivity({ ...idle, waiting: true }, "window-b");
  assert.deepEqual(JSON.parse(JSON.stringify(h.manager.getState().activity)), { ...idle, running: true, waiting: true });
  h.manager.releaseActivity("window-a"); assert.deepEqual(JSON.parse(JSON.stringify(h.manager.getState().activity)), { ...idle, waiting: true });
  h.manager.releaseActivity("window-b"); assert.deepEqual(JSON.parse(JSON.stringify(h.manager.getState().activity)), idle);
});

test("native drag stays on its display and private IPC rejects unrelated renderers", async t => {
  const h = harness(t); await h.manager.initialize(); await h.manager.toggleMini();
  const window = h.windows[0]; const event = { sender: window.webContents };
  assert.throws(() => h.handles.get("minicode:pets:mini-get-state")({ sender: {} }), /requires the Mini window/);
  const action = h.handles.get("minicode:pets:mini-action");
  const bounds = window.getBounds();
  action(event, "drag-start", { x: bounds.x + 5, y: bounds.y + 5 });
  action(event, "drag-move", { x: 9000, y: 9000 });
  action(event, "drag-end", { x: 9000, y: 9000 });
  const final = window.getBounds();
  assert.ok(final.x + final.width <= 2000 && final.y + final.height <= 1200);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.root, "pets-settings.json"))).position, { x: final.x + 12, y: final.y + 12 });
});

test("attention cards keep true task identities, deduplicate owners and route to the owning main thread", async t => {
  const h = harness(t); await h.manager.initialize();
  const idle = { running: false, waiting: false, failed: false, review: false, tasks: [] };
  h.manager.publishActivity({ ...idle, running: true, tasks: [{ id: "shared", title: "Actual running chat", status: "running" }] }, "window-a");
  h.manager.publishActivity({ ...idle, waiting: true, tasks: [{ id: "shared", title: "Actual approval", status: "waiting" }] }, "window-b");
  assert.equal(h.manager.getState().activity.tasks.length, 1);
  assert.equal(h.manager.getState().activity.tasks[0].title, "Actual approval");
  await h.manager.toggleMini();
  const window = h.windows[0]; const event = { sender: window.webContents };
  assert.equal(window.getBounds().width, 354);
  const action = h.handles.get("minicode:pets:mini-action");
  action(event, "open-main"); assert.equal(h.openedMain.length, 1);
  action(event, "open-task", { id: "shared" }); assert.deepEqual(h.openedTasks, [{ owner: "window-b", id: "shared" }]);
  assert.throws(() => action(event, "open-task", { id: "invented" }), /no longer available/);
  h.manager.releaseActivity("window-b");
  action(event, "open-task", { id: "shared" }); assert.deepEqual(h.openedTasks.at(-1), { owner: "window-a", id: "shared" });
});

test("only the request's actual action reaches its owner and a backend rejection keeps the request", async t => {
  const h = harness(t); await h.manager.initialize();
  h.manager.publishActivity({ running: false, waiting: true, failed: false, review: false,
    tasks: [{ id: "approval-chat", title: "Actual request", status: "waiting", detail: "Actual command", actions: [{ id: "request-7:allow", label: "Allow once" }] }] }, "request-owner");
  await h.manager.toggleMini();
  const action = h.handles.get("minicode:pets:mini-action"); const event = { sender: h.windows[0].webContents };
  assert.throws(() => action(event, "task-action", { taskId: "approval-chat", actionId: "invented" }), /no longer available/);
  h.setActionError("Backend rejected the actual request");
  await assert.rejects(action(event, "task-action", { taskId: "approval-chat", actionId: "request-7:allow" }), /Backend rejected/);
  assert.equal(h.manager.getState().activity.tasks[0].actions[0].id, "request-7:allow");
  assert.deepEqual(h.taskActions[0], { owner: "request-owner", taskId: "approval-chat", actionId: "request-7:allow" });
  h.setActionError(null);
  await action(event, "task-action", { taskId: "approval-chat", actionId: "request-7:allow" });
  assert.equal(h.manager.getState().activity.tasks.length, 1);
  h.manager.publishActivity({ running: false, waiting: false, failed: false, review: false, tasks: [] }, "request-owner");
  assert.equal(h.manager.getState().activity.tasks.length, 0);
});

test("the native notification Mute chat entry persists only Mini suppression and Unmute restores the retained task", async t => {
  const h = harness(t); await h.manager.initialize();
  const active = { running: true, waiting: false, failed: false, review: false, tasks: [{ id: "actual", title: "Actual task", status: "running", turnKey: "turn-1" }] };
  h.manager.publishActivity(active, "task-owner"); await h.manager.toggleMini();
  const event = { sender: h.windows[0].webContents };
  h.handles.get("minicode:pets:mini-action")(event, "task-context-menu", { taskId: "actual" });
  assert.deepEqual(Array.from(h.menu, item => item.label), ["Reply to Actual task", "Mute chat", "Dismiss Actual task"]);
  h.menu[1].click();
  assert.deepEqual(Array.from(h.manager.getState().mutedConversationIds), ["actual"]);
  assert.equal(h.manager.getState().activity.tasks.length, 0);
  assert.equal(h.manager.getState().activity.running, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.root, "pets-settings.json"))).mutedConversationIds, ["actual"]);
  await h.manager.initialize();
  h.manager.publishActivity(active, "task-owner");
  assert.equal(h.manager.getState().activity.tasks.length, 0);
  h.manager.setNotificationMuted({ conversationId: "actual", muted: false });
  assert.equal(h.manager.getState().activity.tasks[0].title, "Actual task");
  const priorBroadcasts = h.changes.length;
  h.manager.setNotificationMuted({ conversationId: "not-currently-active", muted: true });
  assert.equal(h.changes.length, priorBroadcasts + 1);
  assert.equal(h.changes.at(-1).mutedConversationIds.includes("not-currently-active"), true);
});

test("a failed Mini mute keeps the task and exposes the real persistence error", async t => {
  const h = harness(t); await h.manager.initialize();
  h.manager.publishActivity({ running: true, waiting: false, failed: false, review: false, tasks: [{ id: "actual", title: "Actual task", status: "running" }] }, "owner");
  await h.manager.toggleMini();
  h.handles.get("minicode:pets:mini-action")({ sender: h.windows[0].webContents }, "task-context-menu", { taskId: "actual" });
  assert.deepEqual(Array.from(h.menu, item => item.label), ["Reply to Actual task", "Mute chat", "Dismiss Actual task"]);
  t.mock.method(fs, "writeFileSync", () => { throw new Error("Actual preference disk failure"); });
  h.menu[1].click();
  assert.equal(h.manager.getState().activity.tasks.length, 1);
  assert.deepEqual(Array.from(h.manager.getState().mutedConversationIds), []);
  const [channel, message] = h.windows[0].webContents.sent.at(-1);
  assert.equal(channel, "minicode:pets:mini-error");
  assert.match(message, /Actual preference disk failure/);
});

test("Mini notification menu exposes reply, stop, mute toggle and dismiss, and the pet menu unmutes muted chats", async t => {
  const h = harness(t); await h.manager.initialize();
  const stopAction = { id: JSON.stringify({ type: "interrupt", conversation_id: "actual" }), label: "Stop" };
  h.manager.publishActivity({ running: true, waiting: false, failed: false, review: false,
    tasks: [{ id: "actual", title: "Actual task", status: "running", turnKey: "turn-1", actions: [stopAction] }] }, "owner");
  await h.manager.toggleMini();
  const window = h.windows[0];
  const event = { sender: window.webContents };
  h.handles.get("minicode:pets:mini-action")(event, "task-context-menu", { taskId: "actual" });
  assert.deepEqual(Array.from(h.menu, item => item.label), ["Reply to Actual task", "Stop Actual task", "Mute chat", "Dismiss Actual task"]);
  h.menu[0].click();
  assert.equal(window.focusable, true); assert.equal(window.focused, true);
  assert.deepEqual(window.webContents.sent.find(([channel]) => channel === "minicode:pets:mini-focus-followup"), ["minicode:pets:mini-focus-followup", "actual"]);
  h.menu[1].click(); await Promise.resolve();
  assert.deepEqual(h.taskActions, [{ owner: "owner", taskId: "actual", actionId: stopAction.id }]);
  h.menu[2].click();
  assert.deepEqual(Array.from(h.manager.getState().mutedConversationIds), ["actual"]);
  assert.equal(h.manager.getState().activity.tasks.length, 0);
  h.handles.get("minicode:pets:mini-action")(event, "context-menu");
  assert.deepEqual(Array.from(h.menu, item => item.label), ["Settings", "Hide Mini", "Close Mini", "Unmute chat"]);
  h.menu[3].click();
  assert.deepEqual(Array.from(h.manager.getState().mutedConversationIds), []);
  assert.equal(h.manager.getState().activity.tasks[0].title, "Actual task");
  h.handles.get("minicode:pets:mini-action")(event, "task-context-menu", { taskId: "actual" });
  assert.deepEqual(Array.from(h.menu, item => item.label), ["Reply to Actual task", "Stop Actual task", "Mute chat", "Dismiss Actual task"]);
  h.menu[3].click();
  assert.equal(h.manager.getState().activity.tasks.length, 0);
});

test("dismiss targets one turn and source expiration removes only the attention card", async t => {
  const h = harness(t); await h.manager.initialize();
  const active = { running: false, waiting: true, failed: false, review: false, tasks: [{ id: "actual", title: "Actual request", status: "waiting", turnKey: "turn-1", updatedAt: h.clock.now }] };
  h.manager.publishActivity(active, "owner"); await h.manager.toggleMini();
  const action = h.handles.get("minicode:pets:mini-action"); const event = { sender: h.windows[0].webContents };
  assert.throws(() => action(event, "dismiss-task", { taskId: "actual", turnKey: "old-turn" }), /has changed/);
  action(event, "dismiss-task", { taskId: "actual", turnKey: "turn-1" });
  h.manager.publishActivity(active, "owner"); assert.equal(h.manager.getState().activity.tasks.length, 0);
  h.manager.publishActivity({ ...active, tasks: [{ ...active.tasks[0], turnKey: "turn-2" }] }, "owner");
  assert.equal(h.manager.getState().activity.tasks.length, 1);
  assert.equal(h.timers.at(-1).delay, 86_400_000);
  h.clock.now += 86_400_000; h.timers.at(-1).callback();
  assert.equal(h.manager.getState().activity.tasks.length, 0);
  assert.equal(h.manager.getState().activity.waiting, true);
});

test("Review routes the unchanged request to the original main window without an approval response", async t => {
  const h = harness(t); await h.manager.initialize();
  h.manager.publishActivity({ running: false, waiting: true, failed: false, review: false,
    tasks: [{ id: "actual", title: "Actual complex input", status: "waiting", actions: [{ id: "open-original", label: "Review", openInMainWindow: true }] }] }, "actual-owner");
  await h.manager.toggleMini();
  await h.handles.get("minicode:pets:mini-action")({ sender: h.windows[0].webContents }, "task-action", { taskId: "actual", actionId: "open-original" });
  assert.deepEqual(h.openedTasks, [{ owner: "actual-owner", id: "actual" }]);
  assert.deepEqual(h.taskActions, []);
  assert.equal(h.manager.getState().activity.tasks.length, 1);
});

test("FE-PETS-FAILED-SIZE-PREFERENCE-LEAKS: failed atomic size write does not leak into memory or subsequent unrelated preference saves", async t => {
  const h = harness(t);
  await h.manager.initialize();
  await h.manager.update({ size: 112, selectedPetId: "codex" });
  const prefFile = path.join(h.root, "pets-settings.json");
  const backupFile = path.join(h.root, "pets-settings.backup.json");
  fs.renameSync(prefFile, backupFile);
  fs.mkdirSync(prefFile);

  await assert.rejects(() => h.manager.update({ size: 224 }), /EISDIR|directory/i);
  assert.equal(h.manager.getState().size, 112);
  assert.equal(h.manager.getState().selectedPetId, "codex");

  fs.rmdirSync(prefFile);
  fs.renameSync(backupFile, prefFile);
  assert.equal(JSON.parse(fs.readFileSync(prefFile, "utf8")).size, 112);

  // Subsequent unrelated selection update must not carry over failed size=224.
  const next = await h.manager.update({ selectedPetId: "dewey" });
  assert.equal(next.selectedPetId, "dewey");
  assert.equal(next.size, 112);
  const persisted = JSON.parse(fs.readFileSync(prefFile, "utf8"));
  assert.equal(persisted.selectedPetId, "dewey");
  assert.equal(persisted.size, 112);
});

test("NAT-13, SKL-08 & DTX-09: macOS panel/all-workspaces, Win32 borderless options, display hotplug reclamping + cleanup, corrupt config recovery, and syncLocale", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-pets-w4-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1) Corrupt pets-settings.json recovers cleanly instead of paralyzing minicode:pets:* IPCs
  const prefFile = path.join(root, "pets-settings.json");
  fs.writeFileSync(prefFile, "{broken-json", "utf8");

  let workArea = { x: 0, y: 0, width: 1920, height: 1080 };
  const screenEmitter = new EventEmitter();
  const screenMock = Object.assign(screenEmitter, {
    getPrimaryDisplay: () => ({ workArea }),
    getDisplayMatching: () => ({ workArea }),
    getDisplayNearestPoint: () => ({ workArea }),
  });

  const runForPlatform = async (platform) => {
    const windows = [];
    const handles = new Map();
    const stateEvents = [];
    let currentLocale = "en-US";
    class Win extends EventEmitter {
      constructor(opts) {
        super();
        this.opts = opts;
        this.visible = false;
        this.destroyed = false;
        this.bounds = { x: 0, y: 0, width: opts.width, height: opts.height };
        this.alwaysOnTopArgs = null;
        this.workspacesArgs = null;
        this.webContents = Object.assign(new EventEmitter(), {
          sent: [],
          send: (...args) => this.webContents.sent.push(args),
          setWindowOpenHandler() {},
        });
        windows.push(this);
      }
      isDestroyed() { return this.destroyed; }
      isVisible() { return this.visible; }
      setMenuBarVisibility() {}
      setAlwaysOnTop(...args) { this.alwaysOnTopArgs = args; }
      setVisibleOnAllWorkspaces(...args) { this.workspacesArgs = args; }
      setIgnoreMouseEvents() {}
      setFocusable() {}
      setBounds(b) { this.bounds = b; }
      getBounds() { return this.bounds; }
      setPosition(x, y) { this.bounds = { ...this.bounds, x, y }; }
      async loadFile() {}
      showInactive() { this.visible = true; }
      hide() { this.visible = false; }
      destroy() { this.destroyed = true; this.visible = false; this.emit("closed"); }
    }
    const modBox = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "pet-manager.js"), "utf8"), {
      module: modBox, __dirname: desktopRoot, Buffer, Date, setTimeout, clearTimeout,
      require: name => name === "electron"
        ? {
          BrowserWindow: Win, app: { getLocale: () => currentLocale },
          ipcMain: { handle: (n, fn) => handles.set(n, fn), removeHandler: n => handles.delete(n) },
          screen: screenMock,
          shell: { openPath: async () => "" },
          Menu: { buildFromTemplate: () => ({ popup() {} }) },
        }
        : name === "./utils"
          ? { atomicWriteTextSync(f, v) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, v); } }
          : requireDesktop(name),
    });
    const mgr = modBox.exports.createPetManager({
      configRoot: root, builtinAssetRoot: assetRoot,
      getMainWindow: () => ({ getBounds: () => ({ x: 100, y: 100, width: 1000, height: 700 }) }),
      onOpenSettings() {}, onOpenMain() {}, onOpenTask() {}, onTaskAction() {}, onTaskFollowup() {},
      onStateChanged: s => stateEvents.push(s),
      getLocale: () => currentLocale,
      platform,
    });
    await mgr.initialize();
    await mgr.toggleMini();
    return { mgr, win: windows[0], stateEvents, setLocale: l => { currentLocale = l; } };
  };

  // macOS checks
  const mac = await runForPlatform("darwin");
  assert.equal(mac.win.opts.type, "panel");
  assert.equal(mac.win.opts.enableLargerThanScreen, true);
  assert.equal(mac.win.opts.visualEffectState, "active");
  assert.deepEqual(JSON.parse(JSON.stringify(mac.win.alwaysOnTopArgs)), [true, "floating"]);
  assert.deepEqual(JSON.parse(JSON.stringify(mac.win.workspacesArgs)), [true, { visibleOnFullScreen: true, skipTransformProcessType: true }]);
  assert.equal(screenEmitter.listenerCount("display-added"), 1);
  assert.equal(screenEmitter.listenerCount("display-removed"), 1);
  assert.equal(screenEmitter.listenerCount("display-metrics-changed"), 1);

  // Shrink display workArea -> display-removed re-clamps window inside visible workArea
  workArea = { x: 0, y: 0, width: 800, height: 600 };
  screenEmitter.emit("display-removed");
  assert.ok(mac.win.bounds.x + mac.win.bounds.width <= 800, "window must be re-clamped inside new display width");
  assert.ok(mac.win.bounds.y + mac.win.bounds.height <= 600, "window must be re-clamped inside new display height");

  // syncLocale refreshes localized pet metadata and broadcasts to Mini window
  mac.setLocale("zh-CN");
  const zhState = mac.mgr.syncLocale();
  assert.equal(zhState.pets[0].description, "经典的 Mini 智能伙伴。");
  assert.equal(mac.win.webContents.sent.at(-1)[1].locale, "zh-CN");

  // dispose unregisters all 3 screen listeners
  mac.mgr.dispose();
  assert.equal(screenEmitter.listenerCount("display-added"), 0);
  assert.equal(screenEmitter.listenerCount("display-removed"), 0);
  assert.equal(screenEmitter.listenerCount("display-metrics-changed"), 0);

  // Windows checks
  workArea = { x: 0, y: 0, width: 1920, height: 1080 };
  const win32 = await runForPlatform("win32");
  assert.equal(win32.win.opts.accentColor, false);
  assert.equal(win32.win.opts.roundedCorners, false);
  assert.equal(win32.win.opts.thickFrame, false);
  assert.deepEqual(win32.win.workspacesArgs, [true]);
  win32.mgr.dispose();
  assert.equal(screenEmitter.listenerCount("display-metrics-changed"), 0);
});

test("W10DW4-07 & W10DW4-04: corrupt pets-settings recovery preserves diagnostic issues across refresh() and openMini opens pet even when miniOpen was false", async t => {
  const h = harness(t);
  fs.writeFileSync(path.join(h.root, "pets-settings.json"), "{corrupt-json", "utf8");

  const afterInit = await h.manager.initialize();
  assert.equal(afterInit.issues.length, 1, "recovery diagnostic must survive initialize() -> refresh()");
  assert.match(afterInit.issues[0], /recovered from corrupt settings/i);
  const afterSecondRefresh = await h.manager.refresh();
  assert.equal(afterSecondRefresh.issues.length, 1, "recovery diagnostic must not be wiped by subsequent refresh()");
  assert.match(afterSecondRefresh.issues[0], /recovered from corrupt settings/i);

  // When miniOpen is false, restoreMini stays closed whereas openMini (used by PiP 'Send to Pet') genuinely shows Mini
  assert.equal(h.manager.getState().miniOpen, false);
  await h.manager.restoreMini();
  assert.equal(h.manager.getState().miniOpen, false);
  const opened = await h.manager.openMini({ conversationId: "conv-pip-1", frame: { title: "Live Browser" } });
  assert.equal(opened.miniOpen, true, "openMini must visibly open the desktop pet from PiP Send-to-Pet");
  const lastStateMsg = h.windows[0].webContents.sent.at(-1);
  assert.equal(lastStateMsg[0], "minicode:pets:mini-state");
  assert.equal(lastStateMsg[1].pipContext?.conversationId, "conv-pip-1");
});

test("SETTINGS-04: petVisibility always-visible vs on-demand, openAvatarOverlay shortcut register/rollback/dispose, and custom pet v1->v2 upgrade", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-pets-settings04-"));
  const handles = new Map();
  const windows = [];
  const registeredShortcuts = new Map();
  const unregisteredShortcuts = [];
  let rejectShortcut = null;
  class FakeWin extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.visible = false;
      this.destroyed = false;
      this.focused = false;
      this.focusable = false;
      this.bounds = { x: 0, y: 0, width: options.width, height: options.height };
      this.webContents = Object.assign(new EventEmitter(), {
        sent: [],
        send(...args) { this.sent.push(args); },
        setWindowOpenHandler() {},
      });
      windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    setMenuBarVisibility() {}
    setIgnoreMouseEvents() {}
    setFocusable(v) { this.focusable = v; }
    focus() { this.focused = true; }
    show() { this.visible = true; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    setBounds(b) { this.bounds = b; }
    getBounds() { return this.bounds; }
    async loadFile() {}
    destroy() { this.destroyed = true; this.visible = false; this.emit("closed"); }
  }
  const moduleValue = { exports: {} };
  const electron = {
    BrowserWindow: FakeWin,
    app: { getLocale: () => "en-US" },
    ipcMain: { handle: (name, fn) => handles.set(name, fn), removeHandler: (name) => handles.delete(name) },
    screen: {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }),
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }),
    },
    shell: { openPath: async () => "" },
    Menu: { buildFromTemplate: () => ({ popup() {} }) },
  };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "pet-manager.js"), "utf8"), {
    module: moduleValue, __dirname: desktopRoot, Buffer, Date, setTimeout, clearTimeout,
    require: (name) => name === "electron"
      ? electron
      : name === "./utils"
        ? { atomicWriteTextSync(file, value) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); } }
        : requireDesktop(name),
  });
  const globalShortcut = {
    register(acc, cb) {
      if (acc === rejectShortcut) return false;
      registeredShortcuts.set(acc, cb);
      return true;
    },
    unregister(acc) {
      unregisteredShortcuts.push(acc);
      registeredShortcuts.delete(acc);
    },
  };
  const manager = moduleValue.exports.createPetManager({
    configRoot: root,
    builtinAssetRoot: assetRoot,
    getMainWindow: () => ({ getBounds: () => ({ x: 0, y: 0, width: 1000, height: 700 }) }),
    onOpenSettings: () => {},
    onOpenMain: () => {},
    onOpenTask: () => {},
    onTaskAction: async () => {},
    onTaskFollowup: async () => {},
    onStateChanged: () => {},
    globalShortcut,
  });
  t.after(() => {
    manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Create a real v1 custom pet (1536x1872 PNG header)
  const makePng = (w, h) => {
    const buf = Buffer.alloc(32);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buf, 0);
    buf.writeUInt32BE(w, 16);
    buf.writeUInt32BE(h, 20);
    return buf;
  };
  const v1Dir = path.join(root, "pets", "legacy-pet");
  fs.mkdirSync(v1Dir, { recursive: true });
  fs.writeFileSync(path.join(v1Dir, "spritesheet.png"), makePng(1536, 1872));
  fs.writeFileSync(path.join(v1Dir, "pet.json"), JSON.stringify({
    displayName: "Legacy Pet",
    description: "v1 spritesheet",
    spriteVersionNumber: 1,
    spritesheetPath: "spritesheet.png",
  }));

  const initState = await manager.initialize();
  assert.equal(initState.petVisibility, "always-visible");
  const legacyPet = initState.pets.find((p) => p.id === "custom:legacy-pet");
  assert.equal(legacyPet.spriteVersionNumber, 1);
  assert.equal(legacyPet.upgradeDirectoryPath, v1Dir);
  assert.equal(legacyPet.needsUpgrade, true);

  // 1) openAvatarOverlay shortcut register, conflict rollback, invoke, and unregister
  const withShortcut = manager.setOpenAvatarOverlayShortcut("CommandOrControl+Shift+M");
  assert.equal(withShortcut.openAvatarOverlayShortcut, "CommandOrControl+Shift+M");
  assert.equal(withShortcut.openAvatarOverlayShortcutActive, true);
  assert.equal(registeredShortcuts.has("CommandOrControl+Shift+M"), true);

  rejectShortcut = "CommandOrControl+Shift+X";
  assert.throws(() => manager.setOpenAvatarOverlayShortcut("CommandOrControl+Shift+X"), /already in use/);
  assert.equal(manager.getState().openAvatarOverlayShortcut, "CommandOrControl+Shift+M");

  // 2) Switch to on-demand visibility: invoking via shortcut focuses & opens, blur hides automatically, restoreMini stays hidden
  await manager.update({ petVisibility: "on-demand" });
  assert.equal(manager.getState().petVisibility, "on-demand");
  await manager.invokeAvatarOverlay();
  assert.equal(manager.getState().miniOpen, true);
  assert.equal(windows[0].focused, true);
  windows[0].emit("blur");
  assert.equal(manager.getState().miniOpen, false, "on-demand Mini must hide when user clicks away (blur)");
  await manager.restoreMini();
  assert.equal(manager.getState().miniOpen, false, "on-demand Mini must not auto-open on restoreMini");

  // 3) updateCustomPet without v2 spritesheet reports honest regeneration requirement without corrupting v1 manifest
  const needsRegen = await manager.updateCustomPet("custom:legacy-pet");
  assert.equal(needsRegen.upgraded, false);
  assert.equal(needsRegen.requiresSpritesheetRegeneration, true);
  assert.equal(needsRegen.upgradeDirectoryPath, v1Dir);
  assert.deepEqual({ ...needsRegen.expectedDimensions }, { width: 1536, height: 2288 });

  // Providing real 1536x2288 v2 PNG upgrades atomically and removes upgradeDirectoryPath
  const upgraded = await manager.updateCustomPet({
    id: "custom:legacy-pet",
    spritesheetBytes: makePng(1536, 2288),
  });
  assert.equal(upgraded.upgraded, true);
  assert.equal(upgraded.pet.spriteVersionNumber, 2);
  assert.equal(upgraded.pet.upgradeDirectoryPath, undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(v1Dir, "pet.json"), "utf8")).spriteVersionNumber, 2);

  // Dispose unregisters shortcut
  manager.dispose();
  assert.ok(unregisteredShortcuts.includes("CommandOrControl+Shift+M"));
});
