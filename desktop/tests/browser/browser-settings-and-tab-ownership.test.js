"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");

function loadProduction(file, electron) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, file), "utf8"), {
    module, exports: module.exports, __dirname: desktopRoot, Buffer, URL, console, process,
    setTimeout, clearTimeout,
    require(name) { return name === "electron" ? electron : requireDesktop(name); },
  }, { filename: file });
  return module.exports;
}

function browserFixture() {
  const children = [];
  let id = 1;
  class Contents extends EventEmitter {
    constructor() {
      super(); this.id = id++; this.url = ""; this.dead = false;
      this.session = { on() {}, setPermissionCheckHandler() {}, setPermissionRequestHandler() {}, setDevicePermissionHandler() {}, webRequest: { onHeadersReceived() {} } };
    }
    setWindowOpenHandler() {}
    getURL() { return this.url; }
    getTitle() { return "fixture"; }
    isLoading() { return false; }
    isDestroyed() { return this.dead; }
    async loadURL(url) { this.url = url; }
    close() { this.dead = true; }
  }
  class View {
    constructor() { this.webContents = new Contents(); }
    getBounds() { return { width: 10, height: 10 }; }
    setBounds() {}
    setVisible() {}
  }
  const browser = loadProduction("embedded-browser-manager.js", {
    WebContentsView: View,
    app: { getPath() { throw new Error("No fixture settings path"); } },
    dialog: {},
  });
  browser.init({
    getBrowserUseRequirements: () => ({}),
    getManagedBlockedHosts: () => ["restricted.example"],
    getWindowByInstanceId: () => ({
      isDestroyed: () => false, webContents: { send() {} },
      getContentBounds: () => ({ width: 800, height: 600 }),
      contentView: {
        addChildView(view) { children.push(view); },
        removeChildView(view) { children.splice(children.indexOf(view), 1); },
      },
    }),
    lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  return { browser, children };
}

test("rejected browser settings leave download save preference and authorization unchanged", () => {
  const { browser } = browserFixture();
  const before = browser.getBrowserSettings();
  assert.equal(before.browserUse.networkBlocked, true);
  assert.ok(before.browserUse.blockingRules.some(rule => rule.origin === "restricted.example"));
  for (const [invalid, reason] of [
    [{ origin: "invalid" }, /valid HTTP or HTTPS origin/],
    [{ origin: "https://example.com", permission: "unknown" }, /Unsupported browser site permission/],
    [{ permission: "notifications" }, /require a valid origin/],
  ]) {
    assert.throws(() => browser.setBrowserSettings({ promptForDownloadLocation: true, ...invalid }), reason);
    assert.deepEqual(browser.getBrowserSettings(), before);
  }
});

test("concurrent tab creation cannot overwrite another owner's live view", async () => {
  const { browser, children } = browserFixture();
  const outcomes = await Promise.allSettled(["A", "B"].map((owner) => browser.create({
    id: "same", url: "https://example.com", conversation_id: owner, window_instance_id: "fixture-window" })));
  assert.equal(outcomes[0].status, "fulfilled");
  assert.equal(outcomes[1].status, "rejected");
  assert.match(outcomes[1].reason.message, /another conversation/);
  assert.equal(children.length, 1);
  assert.equal(browser.closeConversation("A", "fixture-window"), 1);
  assert.equal(children.length, 0);
  browser.disposeAll();
});

test("latest same-owner creation supersedes the old request and keeps one registered view", async () => {
  const { browser, children } = browserFixture();
  const outcomes = await Promise.allSettled([1, 2].map(() => browser.create({ id: "same", url: "https://example.com", conversation_id: "A", window_instance_id: "fixture-window" })));
  assert.equal(outcomes[0].status, "rejected");
  assert.match(outcomes[0].reason.message, /navigation was cancelled/);
  assert.equal(outcomes[1].status, "fulfilled");
  assert.equal(children.length, 1);
  assert.equal(browser.listTargets("A", "fixture-window").length, 1);
  const contents = children[0].webContents;
  browser.disposeAll();
  assert.equal(children.length, 0);
  assert.equal(contents.isDestroyed(), true);
});
