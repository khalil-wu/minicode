"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const vm = require("node:vm");
const { createCommentPreviews, previewRect } = require("../../browser-comment-preview");

const point = { x: 75, y: 80, width: 619, height: 568 };
const size = { width: 185, height: 44 };
const frame = { x: 100, y: 120, width: 619, height: 568 };
const request = (extra = {}) => ({ point, anchorId: "first", text: "Note", live: () => true, ...extra });

function fixture(load = async () => {}) {
  const windows = [];
  const owner = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isVisible: () => true, isFocused: () => true,
    getContentBounds: () => ({ x: 80, y: 30 }),
  });
  const view = Object.assign(new EventEmitter(), {
    webContents: new EventEmitter(), getBounds: () => ({ ...frame, x: 20, y: 90 }),
  });
  const entry = { window: owner, view };
  class Child extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.body = {};
      this.states = {};
      this.shown = 0;
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler: handler => { this.allowPopup = handler; },
        getURL: () => this.url,
        executeJavaScriptInIsolatedWorld: async (world, [{ code }]) => {
          this.world = world;
          const bubble = {
            style: {}, getBoundingClientRect: () => ({ width: 184.5703125 }),
            classList: { toggle: (name, on) => { this.states[name] = on; } },
          };
          const document = { getElementById: id => id === "bubble" ? bubble : this.body };
          return vm.runInNewContext(code, { document, atob, TextDecoder });
        },
      });
      windows.push(this);
    }
    loadURL(url) { this.url = url; return load(this); }
    setIgnoreMouseEvents(...args) { this.clickThrough = args; }
    setBounds(bounds) { this.bounds = bounds; }
    showInactive() { this.shown++; this.visible = true; }
    isVisible() { return !!this.visible; }
    hide() { this.visible = false; }
    isDestroyed() { return !!this.destroyed; }
    destroy() { assert.ok(!this.destroyed); this.destroyed = true; this.emit("closed"); }
  }
  return { owner, view, entry, windows, previews: createCommentPreviews(Child) };
}

test("preview placement reserves room for the editor, switches sides and scales the marker point", () => {
  const position = changes => previewRect(frame, { ...point, ...changes }, size);
  assert.deepEqual(position({}), { x: 188, y: 168, width: 209, height: 64 });
  assert.deepEqual(position({ x: 585 }), { x: 463, y: 168, width: 209, height: 64 });
  assert.deepEqual(position({ x: 310 }), { x: 306, y: 215, width: 209, height: 64 });
  assert.deepEqual(position({ x: 310, y: 540 }), { x: 306, y: 580, width: 209, height: 64 });
  assert.deepEqual(position({ x: 150, y: 160, width: 1238, height: 1136 }), position({}));
});

test("inert, click-through preview renders only text and follows the active owner", async () => {
  const { previews, windows, entry, owner, view } = fixture();
  const text = '<strong title="note">评论</strong>\nSecond line';
  assert.equal(await previews.show(entry, request({ text, dark: true })), true);
  const [child] = windows;
  assert.equal(child.options.parent, owner);
  assert.equal(child.options.focusable, false);
  assert.equal(child.options.show, false);
  assert.equal(child.shown, 1);
  assert.deepEqual(child.clickThrough, [true, { forward: true }]);
  const preferences = child.options.webPreferences;
  assert.ok(preferences.sandbox && preferences.contextIsolation && preferences.webSecurity);
  assert.ok(!preferences.javascript && !preferences.nodeIntegration && !preferences.webviewTag);
  assert.ok(child.world > 0);
  assert.ok(!decodeURIComponent(child.url).includes("评论"));
  assert.match(decodeURIComponent(child.url), /default-src 'none'/);
  assert.equal(child.body.textContent, text);
  assert.deepEqual(child.states, { dark: true, lines: true });
  assert.equal(child.bounds.height, 88);
  assert.deepEqual(child.allowPopup(), { action: "deny" });
  let blocked = 0;
  for (const name of ["will-navigate", "will-redirect"]) child.webContents.emit(name, { preventDefault: () => blocked++ });
  assert.equal(blocked, 2);
  owner.getContentBounds = () => ({ x: 60, y: 90 });
  owner.emit("move");
  assert.deepEqual(child.bounds, { x: 168, y: 216, width: 209, height: 88 });
  view.webContents.emit("did-navigate-in-page", {}, "#child", false);
  assert.ok(!child.isDestroyed());
  view.webContents.emit("did-navigate-in-page", {}, "#page", true);
  assert.ok(child.isDestroyed());
  for (const target of [child, child.webContents, owner, view, view.webContents]) assert.deepEqual(target.eventNames(), []);
});

test("hover races cannot reopen a dismissed preview or let a previous anchor hide the next one", async () => {
  let resolve;
  const loaded = new Promise(done => { resolve = done; });
  const { previews, windows, entry, owner } = fixture(() => loaded);
  const pending = previews.show(entry, request());
  previews.hide(entry, "first");
  const next = previews.show(entry, request({ anchorId: "second", text: "Second" }));
  resolve();
  assert.equal(await pending, false);
  assert.equal(await next, true);
  assert.equal(windows.length, 1);
  const [child] = windows;
  assert.equal(child.body.textContent, "Second");
  previews.hide(entry, "first");
  assert.ok(child.isVisible());
  previews.hide(entry, "second");
  assert.ok(!child.isVisible());
  owner.emit("blur");
  assert.ok(child.isDestroyed());
});

test("bad points, stale ownership, rejected loads and interrupted renders never present private text", async () => {
  const { previews, windows, entry } = fixture();
  for (const input of [{ x: Infinity }, { width: 0 }, { y: 600 }, { height: -1 }]) {
    assert.equal(await previews.show(entry, request({ point: { ...point, ...input } })), false);
  }
  assert.equal(await previews.show(entry, request({ live: () => false })), false);
  assert.equal(windows.length, 0);
  let live = true;
  const stale = previews.show(entry, request({ live: () => live }));
  live = false;
  assert.equal(await stale, false);
  assert.ok(windows[0].isDestroyed());
  assert.equal(windows[0].shown, 0);
  const broken = fixture(() => Promise.reject(new Error("Load aborted")));
  assert.equal(await broken.previews.show(broken.entry, request()), false);
  assert.ok(broken.windows[0].isDestroyed());
  const altered = fixture(async child => { child.url = "about:blank"; });
  assert.equal(await altered.previews.show(altered.entry, request()), false);
  assert.equal(altered.windows[0].body.textContent, undefined);
  assert.ok(altered.windows[0].isDestroyed());
});

test("all owner, view, and renderer teardown events destroy pending previews and remove listeners", async () => {
  for (const [target, name] of [["owner", "resize"], ["owner", "hide"], ["owner", "minimize"], ["owner", "closed"],
    ["view", "bounds-changed"], ["guest", "destroyed"], ["guest", "did-navigate"], ["guest", "render-process-gone"],
    ["renderer", "render-process-gone"]]) {
    const { entry, previews, windows, owner, view } = fixture();
    const result = previews.show(entry, request());
    const [child] = windows;
    ({ owner, view, guest: view.webContents, renderer: child.webContents })[target].emit(name);
    assert.equal(await result, false, name);
    assert.ok(child.isDestroyed(), name);
    assert.equal(child.shown, 0, name);
    assert.deepEqual(owner.eventNames(), [], name);
  }
});
