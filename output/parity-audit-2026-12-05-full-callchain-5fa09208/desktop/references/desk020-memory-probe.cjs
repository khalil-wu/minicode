"use strict";
// Exact production quit/confirmation callbacks and full quick-chat module.
// BrowserWindow, dialogs, native helper and OS registrations are memory fixtures.
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const assert = require("node:assert/strict"), crypto = require("node:crypto");
const root = path.resolve(__dirname, "../../../..");
const ts = require(path.join(root, "frontend/node_modules/typescript"));
const read = p => fs.readFileSync(path.join(root, p), "utf8");
const hash = text => crypto.createHash("sha256").update(text).digest("hex");
const miniSource = read("desktop/mini-quick-chat.js"), mainSource = read("desktop/main.js"), windowSource = read("desktop/window-manager.js");
function extract(source, predicate, name) {
  const sf = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let found;
  function visit(node) { if (predicate(node, sf)) { assert.equal(found, undefined, "ambiguous " + name); found = node; } ts.forEachChild(node, visit); }
  visit(sf); assert.ok(found, "missing " + name);
  const node = ts.isCallExpression(found) ? found.arguments[1] : found.initializer;
  return { source: node.getText(sf), range: [sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, sf.getLineAndCharacterOfPosition(node.end).line + 1] };
}
const call = (receiver, event) => (n, sf) => ts.isCallExpression(n) && n.expression.getText(sf) === receiver && n.arguments[0]?.text === event;
const localQuit = extract(mainSource, call("app.on", "before-quit"), "main-before-quit");
const cancelled = extract(mainSource, (n, sf) => ts.isPropertyAssignment(n) && n.name.getText(sf) === "onMainWindowCloseCancelled", "main-close-cancelled");
const close = extract(windowSource, call("mainWindow.on", "close"), "window-close");
const miniBox = { exports: {} };
vm.runInNewContext(miniSource, {
  module: miniBox, exports: miniBox.exports, __dirname: path.join(root, "desktop"), process: { platform: "darwin" }, URL,
  require(name) {
    if (name === "node:path") return path;
    if (name === "node:os") return { homedir: () => "/memory" };
    if (["node:fs", "node:child_process"].includes(name)) return {};
    if (name === "./window-lifecycle") return { closeWindowsAfterDraftCommit() { throw Error("No windows allowed"); } };
    throw Error("Unexpected dependency " + name);
  },
});
async function localCase() {
  const registrations = new Map(), registrationLog = [], dialogs = [], events = [];
  const mini = miniBox.exports.createMiniQuickChat({ platform: "darwin", readFeatureGate: () => true,
    globalShortcut: { register(key, fn) { registrations.set(key, fn); registrationLog.push(["register", key]); return true; }, unregister(key) { registrations.delete(key); registrationLog.push(["unregister", key]); } },
  });
  await mini.registerGlobalHotkeyAsync("CommandOrControl+Shift+K");
  const before = [...registrations.keys()];
  const ctx = vm.createContext({
    quitCleanupComplete: false, quitCleanupStarted: false, rollbackPreparationInProgress: false, appQuitRequested: false,
    miniQuickChat: mini, dictationSetup: { dispose() {}, cancelClose() {} },
    browserHistory: { flushSync() {} }, browserBookmarks: { flushSync() {} }, utils: { flushDesktopLogSync() {} },
    backendSidecar: { requestBackendStop() {}, resetStopRequested() {} }, appendDesktopLog() {},
  });
  const onCancelled = vm.runInContext("(" + cancelled.source + ")", ctx);
  const win = { isDestroyed: () => false, emit: (...args) => events.push(args) };
  const record = { unsentReviewComments: { count: 1 } };
  const winContext = vm.createContext({
    record, mainWindow: win, Number,
    desktopPreferences: { needsCloseConfirmation: () => false, getPreferences: () => ({ localeOverride: "en-US" }) },
    dialog: { showMessageBox: async (_win, options) => { dialogs.push(options); return { response: 0 }; } },
    onMainWindowCloseCancelled: onCancelled, clearWindowStateSaveTimer() {}, persistWindowState() {},
  });
  const onClose = vm.runInContext("(" + close.source + ")", winContext);
  win.close = () => onClose({ preventDefault() { events.push(["window-close-prevented"]); } });
  ctx.windowManager = { getMainWindows: () => [win], getAuxiliaryWindows: () => [] };
  const onQuit = vm.runInContext("(" + localQuit.source + ")", ctx);
  onQuit({ preventDefault() { events.push(["app-quit-prevented"]); } });
  await Promise.resolve(); await Promise.resolve();
  const afterCancel = { registrations: [...registrations.keys()], state: mini.getHotkeyState(), appQuitRequested: ctx.appQuitRequested };
  assert.equal(dialogs.length, 1); assert.equal(afterCancel.appQuitRequested, false);
  assert.equal(before.length, 1); assert.equal(afterCancel.registrations.length, 0);
  assert.equal(afterCancel.state.configuredHotkey, before[0]); assert.equal(afterCancel.state.registeredAccelerator, null);
  await mini.registerGlobalHotkeyAsync();
  assert.equal(registrations.size, 1);
  return { before, afterCancel, afterExplicitRebind: [...registrations.keys()], registrationLog, events, dialogCount: dialogs.length };
}
function asarRead(archive, internal) {
  const fd = fs.openSync(archive, "r");
  try {
    const h = Buffer.alloc(16); fs.readSync(fd, h, 0, 16, 0);
    const j = Buffer.alloc(h.readUInt32LE(12)); fs.readSync(fd, j, 0, j.length, 16);
    let e = JSON.parse(j.toString()); for (const p of internal.split("/")) e = e.files[p];
    const b = Buffer.alloc(e.size); fs.readSync(fd, b, 0, b.length, 8 + h.readUInt32LE(4) + Number(e.offset)); return b.toString("utf8");
  } finally { fs.closeSync(fd); }
}
const original = asarRead("/Applications/ChatGPT.app/Contents/Resources/app.asar", ".vite/build/early-bootstrap-916-a10132c76362bf99.js");
const start = original.indexOf('td.app.on("before-quit",e=>{if(function') + 'td.app.on("before-quit",'.length;
const end = original.indexOf('),td.app.on("activate"', start);
assert.ok(start > 100 && end > start);
function referenceCase(response) {
  const events = [];
  const context = vm.createContext({
    process: { platform: "darwin", env: {} }, y: false,
    td: { app: { getAppPath: () => "/memory/app", getName: () => "Reference", isPackaged: true }, dialog: { showMessageBoxSync: () => response } },
    o4: () => ({ isPrivacySettingsTerminationRequest: () => false }),
    t: { canQuitWithoutPrompt: () => false, markQuitApproved: () => events.push("approved") },
    h: () => true, n: { markAppQuitting: () => events.push("mark-app-quitting") },
    uk: { F$: () => ({ formatMessage: () => "memory confirmation" }) }, eM7: {}, eOe: {}, eOt: {}, eOr: {},
    ty: { tZQ: () => ({ warning() {} }) },
  });
  const callback = vm.runInContext("(" + original.slice(start, end) + ")", context);
  callback({ preventDefault: () => events.push("prevented") });
  assert.equal(context.y, response === 1);
  assert.deepEqual(events, response === 1 ? ["approved", "mark-app-quitting"] : ["prevented"]);
  return { events, appQuitting: context.y };
}
(async () => {
  process.stdout.write(JSON.stringify({ scope: "Real local main before-quit and window close/cancel callbacks plus full mini module. Real reference before-quit callback. Window/dialog/OS APIs are memory fixtures; no Electron, keyboard registration or real quit executed.", hashes: { mini: hash(miniSource), main: hash(mainSource), windowManager: hash(windowSource), originalMain: hash(original) }, localRanges: { quit: localQuit.range, close: close.range, cancelled: cancelled.range }, originalOffsetsUtf16: [start, end], local: await localCase(), reference: { cancel: referenceCase(0), approveControl: referenceCase(1) } }, null, 2) + "\n");
})().catch(error => { console.error(error); process.exitCode = 1; });
