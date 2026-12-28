"use strict";
const { desktopRoot } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Execute the production dispatcher. The two WebContents represent the full
// source editor and the existing MiniCode renderer in the same owner window.
function fixture(platform = "darwin") {
  const source = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8")
    .match(/function sendWorkbenchMenuEvent\([\s\S]*?\n\}/)[0];
  const events = [], keys = [], focused = [];
  const owner = { isDestroyed: () => false, webContents: { send: (channel, payload) => events.push({ channel, payload }) } };
  const editor = { focus: () => focused.push("workbench"), sendInputEvent: key => keys.push(key) };
  let inputSurface = "workbench", visible = true;
  const route = vm.runInNewContext(`${source}\nsendWorkbenchMenuEvent;`, {
    process: { platform },
    windowManager: { getFocusedMainWindow: () => owner, focusMainWindow: window => focused.push(window) },
    vscodeWorkbenchHost: {
      getActiveWebContents: window => window === owner && visible ? editor : null,
      getInputSurface: window => window === owner ? inputSurface : null,
    },
  });
  return { owner, events, keys, focused, route,
    setSurface: value => { inputSurface = value; }, setVisible: value => { visible = value; } };
}

test("source editor history and find receive their original keyboard commands", () => {
  const f = fixture();
  for (const [action, key, shifted] of [["undo-app-action", "Z", false], ["redo-app-action", "Z", true], ["find-in-thread", "F", false], ["find-next-in-thread", "G", false], ["find-previous-in-thread", "G", true]]) {
    assert.equal(f.route(`minicode:menu:${action}`), true);
    const inputs = f.keys.splice(0);
    assert.deepEqual(inputs.map(input => input.type), ["keyDown", "keyUp"]);
    for (const input of inputs) {
      assert.equal(input.keyCode, key);
      assert.deepEqual(Array.from(input.modifiers), shifted ? ["meta", "shift"] : ["meta"]);
    }
  }
  assert.equal(f.events.length, 0);
});

test("MiniCode chat history and find stay in its renderer while the source editor remains visible", () => {
  const f = fixture();
  f.setSurface("chat");
  for (const channel of ["minicode:menu:undo-app-action", "minicode:menu:redo-app-action", "minicode:menu:find-in-thread", "minicode:menu:find-next-in-thread", "minicode:menu:find-previous-in-thread"]) {
    assert.equal(f.route(channel), true);
    assert.equal(f.events.at(-1).channel, channel);
  }
  assert.equal(f.keys.length, 0);
  assert.ok(f.focused.every(window => window === f.owner));
});

test("a hidden source view releases menu ownership to the main renderer", () => {
  const f = fixture();
  f.setVisible(false);
  for (const channel of ["minicode:menu:undo-app-action", "minicode:menu:find-next-in-thread", "minicode:menu:find-previous-in-thread"]) {
    assert.equal(f.route(channel), true);
    assert.equal(f.events.at(-1).channel, channel);
  }
  assert.equal(f.keys.length, 0);
});

test("source keyboard routing cannot capture a different or destroyed window", () => {
  const f = fixture();
  const sent = [];
  const sibling = { isDestroyed: () => false, webContents: { send: channel => sent.push(channel) } };
  assert.equal(f.route("minicode:menu:undo-app-action", sibling), true);
  assert.deepEqual(sent, ["minicode:menu:undo-app-action"]);
  assert.equal(f.keys.length, 0);
  assert.equal(f.events.length, 0);
  assert.equal(f.route("minicode:menu:undo-app-action", { isDestroyed: () => true }), false);
});

test("Windows source redo uses the original Control+Y binding", () => {
  const f = fixture("win32");
  f.route("minicode:menu:redo-app-action");
  assert.equal(f.keys[0].keyCode, "Y");
  assert.deepEqual(Array.from(f.keys[0].modifiers), ["control"]);
});

for (const platform of ["win32", "linux"]) {
  test(`${platform} source Find Next and Previous use original F3 bindings without Control`, () => {
    const f = fixture(platform);
    for (const [channel, modifiers] of [["find-next-in-thread", []], ["find-previous-in-thread", ["shift"]]]) {
      assert.equal(f.route(`minicode:menu:${channel}`), true);
      const inputs = f.keys.splice(0);
      assert.deepEqual(inputs.map(input => input.type), ["keyDown", "keyUp"]);
      for (const input of inputs) {
        assert.equal(input.keyCode, "F3");
        assert.deepEqual(Array.from(input.modifiers), modifiers);
      }
    }
    assert.equal(f.events.length, 0);
  });
}
