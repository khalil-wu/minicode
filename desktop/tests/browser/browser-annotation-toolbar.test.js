"use strict";

const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createAnnotationToolbars } = require("../../browser-annotation-toolbar");

async function fixture(editorDirectory) {
  let nextId = 1;
  const commands = [], calls = [], children = [];
  let prefs;
  const owner = Object.assign(new EventEmitter(), {
    webContents: { getZoomFactor: () => 1 }, getContentBounds: () => ({ width: 1246, height: 911 }),
    isDestroyed: () => false, isFocused: () => true,
    contentView: {
      addChildView: view => children.push(view),
      removeChildView: view => children.splice(children.indexOf(view), 1),
    },
  });
  const key = Symbol("owner");
  const page = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const frame = { x: 627, y: 96, width: 619, height: 815 };
  const entry = { key, window: owner, presented: true, view: { getBounds: () => frame, webContents: page } };
  const isolated = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler(fn) { this.request = fn; },
    setPermissionCheckHandler(fn) { this.check = fn; },
    setDisplayMediaRequestHandler(fn) { this.display = fn; },
    webRequest: { onBeforeRequest(fn) { this.allow = fn; } },
  });
  class Surface {
    constructor(options) {
      prefs = options.webPreferences;
      this.webContents = Object.assign(new EventEmitter(), {
        id: nextId++, mainFrame: {}, isFocused: () => true, focus() {},
        send: (channel, command) => commands.push({ channel, ...command }),
        isDestroyed() { return !!this.closed; },
        close() { this.closed = true; this.emit("destroyed"); },
        setWindowOpenHandler(handler) { this.popup = handler; },
        setZoomFactor(value) { this.zoom = value; },
        loadURL(url) { this.url = url; return Promise.resolve(); },
        getURL() { return this.url; },
      });
    }
    setVisible(value) { this.visible = value; }
    setBackgroundColor(color) { this.background = color; }
    setBounds(rect) { this.bounds = rect; }
  }
  const api = createAnnotationToolbars(Surface, { fromPartition(name, opts) {
    assert.ok(!name.startsWith("persist:")); assert.equal(opts.cache, false); return isolated;
  } }, () => editorDirectory);
  const config = { requestId: "active-marker-owner", active: () => entry.key === key, notify: action => calls.push(action),
    state: { labels: {}, canSubmit: true, markersVisible: true, busy: false, count: 1 } };
  api.sync(entry, config);
  await Promise.resolve();
  const view = children[0], contents = view.webContents;
  const event = { sender: contents, senderFrame: contents.mainFrame };
  const post = (action, data = {}, sender = event) => api.receive(sender, { token: commands[0].token, action, ...data });
  assert.equal(post("size", { width: 340.96 }), true);
  return { api, entry, page, config, event, view, commands, contents, frame, isolated, owner, children, post, calls, prefs };
}

test("a non-navigable toolbar gets no guest or network privileges", async () => {
  const { prefs, contents, isolated, children } = await fixture();
  assert.equal(prefs.webviewTag, false);
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.nodeIntegrationInSubFrames, false);
  assert.equal(prefs.webSecurity, true);
  assert.equal(prefs.devTools, false);
  assert.equal(prefs.session, isolated);
  assert.match(prefs.preload, /browser-annotation-toolbar-preload\.js$/);
  assert.equal(isolated.check(), false);
  isolated.request(null, "geolocation", value => assert.equal(value, false));
  isolated.display(null, value => assert.deepEqual(value, {}));
  assert.deepEqual(contents.popup(), { action: "deny" });
  for (const type of ["will-navigate", "will-frame-navigate", "will-redirect", "will-attach-webview", "will-download"]) {
    let prevented = false;
    (type === "will-download" ? isolated : contents).emit(type, { preventDefault() { prevented = true; } });
    assert.equal(prevented, true, type);
  }
  for (const url of ["https://example.test/", "file:///something-else", "data:text/html,test", contents.url]) {
    isolated.webRequest.allow({ url, webContentsId: contents.id }, ({ cancel }) => assert.equal(cancel, url !== contents.url));
  }
  contents.emit("did-navigate", null, "about:blank");
  assert.equal(contents.isDestroyed(), true);
  assert.equal(children.length, 0);
});

test("holding original only affects committed changes and releasing or disposing restores the preview", async () => {
  const { api, entry, config, event, commands, post, page } = await fixture();
  const held = [];
  assert.equal(post("original"), false);
  const changes = { ...config, state: { ...config.state, hasQueuedTweaks: true }, showOriginal: on => held.push(on) };
  api.sync(entry, changes);
  assert.equal(post("original", {}, { sender: page, senderFrame: event.senderFrame }), false);
  assert.equal(post("original", { token: "expired" }), false);
  assert.equal(post("original"), true);
  assert.equal(post("original"), true);
  assert.deepEqual(held, [true]);
  assert.equal(commands.at(-1).original, true);
  assert.equal(post("restore"), true);
  assert.equal(commands.at(-1).original, false);
  assert.equal(post("original"), true);
  entry.presented = false;
  api.sync(entry, changes);
  assert.equal(post("original"), false);
  entry.presented = true;
  assert.equal(post("original"), true);
  api.dispose(entry);
  assert.deepEqual(held, [true, false, true, false, true, false]);
});

test("only a live toolbar main frame bound to its current owner can request submission", async () => {
  const { api, config, entry, view, commands, event, post, owner, contents, calls, page, children } = await fixture();
  assert.equal(post("send", {}, { sender: page, senderFrame: event.senderFrame }), false);
  assert.equal(post("send", {}, { ...event, senderFrame: {} }), false);
  assert.equal(post("send", { token: "expired" }), false);
  assert.equal(post("navigate"), false);
  assert.equal(post("send"), true);
  owner.isFocused = () => false;
  assert.equal(post("send"), false);
  owner.isFocused = () => true;
  contents.isFocused = () => false;
  assert.equal(post("send"), false);
  contents.isFocused = () => true;
  config.state.canSubmit = false;
  api.sync(entry, config);
  assert.equal(post("send"), false);
  assert.equal(post("add"), true);
  entry.presented = false;
  api.sync(entry, config);
  assert.equal(view.visible, false);
  assert.equal(post("discard"), false);
  entry.presented = true;
  entry.key = Symbol("changed");
  assert.equal(post("capture"), false);
  api.sync(entry, config);
  assert.equal(children.length, 0);
  assert.equal(contents.isDestroyed(), true);
  assert.equal(post("exit"), false);
  assert.deepEqual(calls, ["send", "add"]);
  assert.ok(commands.every(command => !("url" in command || "comment" in command)));
});

test("movement, zoom and resizing remain inside page bounds; closing the page tears down its surface", async () => {
  const { api, config, entry, view, post, commands, owner, contents, page, children, frame } = await fixture();
  assert.deepEqual(view.bounds, { x: 766, y: 855, width: 341, height: 40 });
  assert.equal(post("drag", { dx: 100, dy: 100 }), false);
  assert.equal(post("grab"), true);
  assert.equal(post("drag", { dx: -10000, dy: -10000 }), true);
  assert.deepEqual(view.bounds, { x: 643, y: 112, width: 341, height: 40 });
  assert.equal(post("release"), true);
  assert.equal(post("step", { dx: Infinity, dy: 1 }), false);
  assert.equal(post("reset"), true);
  assert.equal(post("step", { dx: 10, dy: -10 }), true);
  assert.deepEqual(view.bounds, { x: 776, y: 845, width: 341, height: 40 });
  api.setSuspended(entry, true);
  assert.equal(commands.at(-1).suspended, true);
  const before = commands.length;
  api.sync(entry, config);
  assert.equal(commands.length, before, "no duplicate state messages");
  owner.webContents.getZoomFactor = () => 1.25;
  frame.width = 300;
  api.sync(entry, config);
  assert.equal(contents.zoom, 1.25);
  assert.deepEqual(view.bounds, { x: 647, y: 831, width: 260, height: 50 });
  page.emit("destroyed");
  assert.equal(children.length, 0);
  assert.equal(contents.isDestroyed(), true);
  assert.equal(owner.listenerCount("closed"), 0);
});

function testAssets(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-editor-"));
  const assets = path.join(dir, "assets");
  fs.mkdirSync(assets);
  t.after(() => fs.rmSync(dir, { recursive: true }));
  fs.writeFileSync(path.join(dir, "browser-comment-editor.html"),
    '<link href="./assets/editor.css"><script type="module" src="./assets/editor.js"></script>');
  for (const name of ["editor.js", "other.js", "editor.css"]) fs.writeFileSync(path.join(assets, name), "");
  return dir;
}

async function editorFixture(t, dir = testAssets(t)) {
  const state = await fixture(dir);
  const { api, config, entry, children, commands, contents } = state;
  const model = {
    ...config, editor: true, requestId: "private-editor",
    state: { adjusting: { revision: 2, declarations: [{ property: "width" }] }, canSend: true, acknowledged: 0 },
  };
  t.after(() => api.dispose(entry));
  entry.presented = false;
  api.sync(entry, model);
  await Promise.resolve();
  assert.equal(contents.isDestroyed(), true);
  const editor = children[0];
  const sender = editor?.webContents;
  const origin = { sender, senderFrame: sender?.mainFrame };
  const token = commands.at(-1).token;
  const post = (control, event = origin, secret = token) =>
    api.receive(event, { token: secret, action: "editor", control });
  return { ...state, model, editor, sender, post, token };
}

test("editor uses the same toolbar slot and only that editor's declared assets", async t => {
  const { editor, sender, children, token, entry, model, isolated, frame, calls, api, post, page } = await editorFixture(t);
  assert.equal(children.length, 1);
  assert.equal(editor.visible, false);
  const permit = (name, resourceType, webContentsId = sender.id) => {
    let allowed;
    isolated.webRequest.allow({ url: new URL(name, sender.url).href, resourceType, webContentsId },
      response => { allowed = !response.cancel; });
    return allowed;
  };
  assert.ok(permit(sender.url, "mainFrame"));
  assert.ok(permit("assets/editor.js", "script"));
  assert.ok(permit("assets/editor.css", "stylesheet"));
  assert.ok(!permit("assets/other.js", "script"));
  assert.ok(!permit("assets/editor.js", "script", 12345));
  assert.ok(!permit("assets/editor.js", "mainFrame"));
  assert.ok(!permit("https://example.test/", "script"));
  assert.ok(!permit("file:///index.html", "mainFrame"));
  assert.ok(!permit("assets/editor.js?query", "script"));
  assert.ok(!post({ action: "mounted" }, { sender, senderFrame: {} }));
  assert.ok(!post({ action: "mounted" }, { sender: page, senderFrame: sender.mainFrame }));
  assert.ok(!post({ action: "mounted" }, undefined, token + "-wrong"));
  assert.ok(post({ action: "mounted" }));
  assert.ok(!post({ action: "mounted" }));
  assert.ok(!post({ action: "cancel" }));
  assert.equal(editor.visible, false);
  entry.presented = true;
  api.sync(entry, model);
  assert.equal(editor.visible, true);
  assert.deepEqual(editor.bounds, { ...frame, width: frame.width - 8, height: frame.height - 8 });
  assert.ok(!api.receive({ sender, senderFrame: sender.mainFrame }, { action: "send", token }));
  assert.ok(!post({ action: "delete-comment" }));
  assert.ok(!post({ action: "preview-comment", values: { selector: "body" }, revision: 1 }));
  assert.ok(post({ action: "preview-comment", values: { width: "220px" }, revision: 1 }));
  assert.ok(!post({ action: "preview-comment", values: { width: "200px" }, revision: 1 }));
  const save = { action: "save", text: "wider", revision: 3 };
  assert.ok(!post(save));
  model.state.acknowledged = 1;
  model.state.adjusting.revision = 3;
  api.sync(entry, model);
  assert.ok(!post({ ...save, revision: 2 }));
  sender.isFocused = () => false;
  assert.ok(!post({ ...save, action: "submit-direct" }));
  assert.ok(post(save));
  sender.emit("render-process-gone");
  assert.equal(children.length, 0);
  assert.ok(!post(save));
  assert.deepEqual(calls.map(item => item.action), ["mounted", "preview-comment", "save", "unavailable"]);
});

test("a symlink replacing a declared editor script keeps the local renderer fallback", async t => {
  const dir = testAssets(t);
  const script = path.join(dir, "assets", "editor.js");
  fs.unlinkSync(script);
  fs.symlinkSync("other.js", script);
  const { editor, calls } = await editorFixture(t, dir);
  assert.equal(editor, undefined);
  assert.deepEqual(calls, [{ action: "unavailable" }]);
});
