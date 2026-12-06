"use strict";
// Read-only audit. Full local module and original conflict handler; external
// preference/helper, keymap persistence and OS shortcut APIs are memory fixtures.
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const assert = require("node:assert/strict"), crypto = require("node:crypto");
const root = path.resolve(__dirname, "../../../..");
const source = fs.readFileSync(path.join(root, "desktop/mini-quick-chat.js"), "utf8");
const hash = text => crypto.createHash("sha256").update(text).digest("hex");
function asarRead(archive, internal) {
  const fd = fs.openSync(archive, "r");
  try {
    const h = Buffer.alloc(16); fs.readSync(fd, h, 0, 16, 0);
    const j = Buffer.alloc(h.readUInt32LE(12)); fs.readSync(fd, j, 0, j.length, 16);
    let e = JSON.parse(j.toString()); for (const p of internal.split("/")) e = e.files[p];
    const b = Buffer.alloc(e.size); fs.readSync(fd, b, 0, b.length, 8 + h.readUInt32LE(4) + Number(e.offset));
    return b.toString("utf8");
  } finally { fs.closeSync(fd); }
}
const original = asarRead("/Applications/ChatGPT.app/Contents/Resources/app.asar", ".vite/build/early-bootstrap-916-a10132c76362bf99.js");
const start = original.indexOf("async function eta(e,t)"), end = original.indexOf("function eto(e,t)", start);
assert.ok(start > 0 && end > start);
const originalHandler = original.slice(start, end);
const box = { exports: {} };
vm.runInNewContext(source, {
  module: box, exports: box.exports, __dirname: path.join(root, "desktop"), process: { platform: "darwin" }, URL,
  require(name) {
    if (name === "node:path") return path;
    if (name === "node:os") return { homedir: () => "/memory" };
    if (name === "node:fs") return {};
    if (name === "node:child_process") return { execFile() { throw Error("No processes allowed"); } };
    if (name === "./window-lifecycle") return { closeWindowsAfterDraftCommit() { throw Error("No windows allowed"); } };
    throw Error("Unexpected dependency " + name);
  },
});
async function localCase(configuredHotkey, conflict, enabled = true) {
  const registrations = [], reads = [], errors = [];
  const manager = box.exports.createMiniQuickChat({
    platform: "darwin", readFeatureGate: () => enabled, onError: e => errors.push(String(e)),
    detectHotkeyConflictsAsync: options => box.exports.detectMacQuickChatHotkeyConflictsAsync({
      ...options, homeDir: "/memory", readPlistObject: async file => {
        reads.push(file);
        return file.endsWith("com.raycast.macos.plist") ? { raycastGlobalHotkey: conflict ? "Option-49" : "Command-49" } : null;
      },
    }),
    globalShortcut: { unregister() {}, register(accelerator) { registrations.push(accelerator); return true; } },
  });
  const state = await manager.registerGlobalHotkeyAsync(configuredHotkey);
  assert.equal(errors.length, 0);
  return { state, registrations, reads };
}
async function referenceCase(explicit, conflict) {
  let state = { bindings: explicit ? [{ command: "openAvatarOverlay", key: "Alt+Space" }] : [], primaryNumberShortcutTarget: "sidebar" };
  const writes = [], reads = [];
  const eta = vm.runInNewContext(originalHandler + ";eta", {
    process: { platform: "darwin" }, JSON,
    ty: {
      PU3: async () => state,
      pxW: async update => { writes.push(update); state = { ...state, bindings: [{ command: update.commandId, key: null }] }; return state; },
    },
    uo: { EN: ({ keymapState }) => {
      const override = keymapState.bindings.find(b => b.command === "openAvatarOverlay");
      return override ? override.key : "Alt+Space";
    } },
    etn: () => "/memory/native-helper", rE: { execFile: "memory-exec" },
    ie: { promisify: () => async (...args) => { reads.push(args); return { stdout: JSON.stringify({ raycast: conflict ? "Option-49" : "Command-49", systemConflict: false, unavailable: [] }) }; } },
    ets: { parse: x => x }, eti: () => ({ info() {} }),
  });
  const result = await eta(state);
  const override = result.bindings.find(b => b.command === "openAvatarOverlay");
  return { state: result, effectiveHotkey: override ? override.key : "Alt+Space", writes, reads };
}
(async () => {
  const cases = [];
  for (const explicit of [false, true]) {
    for (const conflict of [false, true]) {
      const local = await localCase(explicit ? "Alt+Space" : null, conflict);
      const reference = await referenceCase(explicit, conflict);
      assert.equal(local.state.registeredAccelerator, conflict ? "CommandOrControl+Shift+Space" : "Alt+Space");
      assert.equal(reference.effectiveHotkey, conflict && !explicit ? null : "Alt+Space");
      assert.equal(reference.reads.length, explicit ? 0 : 1);
      cases.push({ explicit, conflict, local, reference });
    }
  }
  const cleared = await localCase("", true), disabled = await localCase(null, true, false);
  for (const control of [cleared, disabled]) { assert.equal(control.registrations.length, 0); assert.equal(control.reads.length, 0); }
  process.stdout.write(JSON.stringify({ scope: "Full local module/detector and original eta conflict handler. Native helper, preference reads, OS registration and keymap persistence are memory fixtures; no app UI, OS settings or processes executed.", hashes: { local: hash(source), originalMain: hash(original) }, originalOffsetsUtf16: [start, end], cases, controls: { cleared, disabled } }, null, 2) + "\n");
})().catch(error => { console.error(error); process.exitCode = 1; });
