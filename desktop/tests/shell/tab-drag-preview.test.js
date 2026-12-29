"use strict";
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { createTabDragPreview } = require("../../tab-drag-preview");

const request = { action: "snapshot", id: "drag-1", bounds: { x: 12, y: 26, width: 320, height: 240 }, grabOffset: { x: 65, y: 12 } };
const frame = { isEmpty: () => false, toPNG: () => Buffer.from("private pixels") };

function fixture(t) {
  const captures = [], windows = [];
  const screen = { getCursorScreenPoint: () => ({ x: -100, y: 95 }) };
  const owner = {
    isDestroyed: () => false, isVisible: () => true, isFullScreen: () => false, getContentSize: () => [1246, 911],
    webContents: {
      isDestroyed: () => false, getZoomFactor: () => 2,
      capturePage: async bounds => { captures.push(bounds); return frame; },
    },
  };
  class Preview extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler: fn => { this.open = fn; },
        executeJavaScriptInIsolatedWorld: async (world, [{ code }]) => {
          assert.equal(world, 1001);
          assert.match(code, /data:image\/png;base64,/);
          assert.ok(code.includes(frame.toPNG().toString("base64")));
        },
        capturePage: async () => frame,
      });
      windows.push(this);
    }
    isDestroyed() { return Boolean(this.closed); }
    loadURL(url) { this.url = decodeURIComponent(url); return Promise.resolve(); }
    setSize(width, height) { this.size = [width, height]; }
    setIgnoreMouseEvents(ignore) { this.transparent = ignore; }
    setPosition(x, y) { this.position = [x, y]; }
    setOpacity(value) { this.opacity = value; }
    showInactive() { this.shown = true; }
    hide() { this.shown = false; }
    destroy() { this.closed = true; this.emit("closed"); }
  }
  const service = createTabDragPreview({ BrowserWindow: Preview, screen, platform: "darwin" });
  t.after(() => service.disposeTabDragPreview());
  return { ...service, owner, windows, captures, screen };
}

test("drag card rejects unsupported owners, malformed or offscreen bounds and excessive images", async t => {
  const { updateTabDragPreview: update, owner, captures, windows, screen } = fixture(t);
  for (const target of [null, { ...owner, isVisible: () => false }, { ...owner, isDestroyed: () => true },
    { ...owner, isFullScreen: () => true }]) {
    assert.equal((await update(request, target)).visible, false);
  }
  for (const patch of [{ x: -1 }, { x: 345 }, { width: 321 }, { y: NaN }, { width: Infinity }, { height: 0 }]) {
    assert.equal((await update({ ...request, bounds: { ...request.bounds, ...patch } }, owner)).visible, false);
  }
  screen.isCursorScreenPointSupported = () => false;
  assert.equal((await update(request, owner)).visible, false);
  assert.equal(captures.length, 0);
  screen.isCursorScreenPointSupported = () => true;
  owner.webContents.capturePage = async () => ({ ...frame, toPNG: () => Buffer.alloc(2_000_001) });
  assert.equal((await update(request, owner)).visible, false);
  owner.webContents.capturePage = async () => { throw Error("renderer gone"); };
  assert.equal((await update(request, owner)).visible, false);
  assert.equal(windows.length, 0);
});

test("drag card exposes no image URL and ignores other windows and stale cancellation", async t => {
  const { updateTabDragPreview: update, owner, windows, captures, hideTabDragPreview } = fixture(t);
  assert.equal((await update(request, owner)).visible, true);
  const [preview] = windows;
  assert.deepEqual(captures, [{ x: 24, y: 52, width: 640, height: 480 }]);
  assert.deepEqual(preview.size, [640, 480]);
  assert.deepEqual(preview.position, [-230, 71]);
  assert.equal(preview.shown, true);
  assert.equal(preview.transparent, true);
  assert.equal(preview.open().action, "deny");
  assert.equal(preview.options.focusable, false);
  assert.equal(preview.options.webPreferences.javascript, false);
  assert.match(preview.url, /default-src 'none'; img-src data:/);
  assert.ok(!preview.url.includes("base64,"));
  for (const other of [{ ...owner }, { ...owner, webContents: {} }]) {
    hideTabDragPreview(other);
    await update({ action: "cancel", id: request.id }, other);
  }
  await update({ action: "cancel", id: "stale" }, owner);
  assert.equal(preview.shown, true);
  preview.webContents.emit("render-process-gone");
  assert.equal(preview.closed, true);
  assert.equal(preview.shown, false);
});

test("drag card cancellation releases a pending capture and late frames cannot replace the new owner", async t => {
  const { updateTabDragPreview: update, owner, windows } = fixture(t);
  const capture = owner.webContents.capturePage;
  let release;
  owner.webContents.capturePage = () => new Promise(resolve => { release = resolve; });
  const pending = update(request, owner);
  update({ action: "cancel", id: request.id }, owner);
  assert.equal((await pending).visible, false);
  owner.webContents.capturePage = capture;
  const next = { ...owner };
  assert.equal((await update(request, next)).visible, true);
  release(frame);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(windows.length, 1);
  assert.equal(windows[0].shown, true);
  update({ action: "cancel", id: request.id }, next);
  assert.equal(windows[0].closed, true);
});
