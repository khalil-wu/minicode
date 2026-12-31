"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { RealtimeVoiceHotkey, REALTIME_VOICE_HOTKEY_CHANNEL } = require("../../realtime-voice-hotkey");

function fakeGlobalShortcut(behavior = {}) {
  const registered = new Map();
  return {
    registered,
    register(accelerator, callback) {
      if (behavior.fail?.has(accelerator)) return false;
      if (behavior.throw?.has(accelerator)) throw new Error("Invalid accelerator");
      registered.set(accelerator, callback);
      return true;
    },
    unregister(accelerator) {
      registered.delete(accelerator);
    },
  };
}

function fakeWindow({ focused = false, destroyed = false } = {}) {
  const events = [];
  const window = {
    events,
    focused: false,
    minimized: false,
    visible: true,
    isDestroyed: () => destroyed,
    isMinimized: () => window.minimized,
    isVisible: () => window.visible,
    restore() { window.minimized = false; },
    show() { window.visible = true; },
    focus() { window.focused = true; },
    webContents: { send(channel, payload) { events.push({ channel, payload }); } },
  };
  return window;
}

test("registers the realtime voice accelerator, unregisters previous bindings and clears on null", () => {
  const globalShortcut = fakeGlobalShortcut();
  const controller = new RealtimeVoiceHotkey({ globalShortcut });
  assert.deepEqual(controller.getState(), { accelerator: null, registered: false, conflict: false, error: "" });

  const first = controller.registerGlobalHotkey("CommandOrControl+Shift+V");
  assert.equal(first.registered, true);
  assert.equal(first.accelerator, "CommandOrControl+Shift+V");
  assert.ok(globalShortcut.registered.has("CommandOrControl+Shift+V"));

  const second = controller.registerGlobalHotkey("Alt+Space");
  assert.equal(second.registered, true);
  assert.equal(second.accelerator, "Alt+Space");
  assert.equal(globalShortcut.registered.has("CommandOrControl+Shift+V"), false);
  assert.ok(globalShortcut.registered.has("Alt+Space"));

  const cleared = controller.registerGlobalHotkey(null);
  assert.equal(cleared.registered, false);
  assert.equal(cleared.accelerator, null);
  assert.equal(globalShortcut.registered.size, 0);
});

test("reports conflicts and restores the previously registered accelerator", () => {
  const globalShortcut = fakeGlobalShortcut({ fail: new Set(["Alt+Space"]) });
  const controller = new RealtimeVoiceHotkey({ globalShortcut });
  controller.registerGlobalHotkey("CommandOrControl+Shift+V");
  const failed = controller.registerGlobalHotkey("Alt+Space");
  assert.equal(failed.registered, true);
  assert.equal(failed.accelerator, "CommandOrControl+Shift+V");
  assert.equal(failed.conflict, true);
  assert.equal(failed.error, "conflict");
  assert.ok(globalShortcut.registered.has("CommandOrControl+Shift+V"));

  const invalidShortcut = fakeGlobalShortcut({ throw: new Set(["NotAKey"]) });
  const invalid = new RealtimeVoiceHotkey({ globalShortcut: invalidShortcut });
  const state = invalid.registerGlobalHotkey("NotAKey");
  assert.equal(state.registered, false);
  assert.equal(state.error, "Invalid accelerator");
});

test("trigger focuses the focused or first main window and dispatches the hotkey event", () => {
  const globalShortcut = fakeGlobalShortcut();
  const focused = fakeWindow();
  const other = fakeWindow();
  const controller = new RealtimeVoiceHotkey({
    globalShortcut,
    getMainWindows: () => [other, focused],
    getFocusedMainWindow: () => focused,
  });
  controller.registerGlobalHotkey("CommandOrControl+Shift+V");
  globalShortcut.registered.get("CommandOrControl+Shift+V")();
  assert.equal(focused.focused, true);
  assert.equal(other.events.length, 0);
  assert.equal(focused.events.length, 1);
  assert.equal(focused.events[0].channel, REALTIME_VOICE_HOTKEY_CHANNEL);
  assert.deepEqual(focused.events[0].payload.accelerator, "CommandOrControl+Shift+V");

  focused.minimized = true;
  focused.visible = false;
  controller.trigger();
  assert.equal(focused.minimized, false);
  assert.equal(focused.visible, true);

  const noFocused = fakeWindow();
  const fallback = new RealtimeVoiceHotkey({
    globalShortcut,
    getMainWindows: () => [noFocused],
    getFocusedMainWindow: () => null,
  });
  assert.equal(fallback.trigger(), true);
  assert.equal(noFocused.events.length, 1);

  controller.dispose();
  assert.equal(globalShortcut.registered.has("CommandOrControl+Shift+V"), false);
  assert.equal(controller.trigger(), false);
});
