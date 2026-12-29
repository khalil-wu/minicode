"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const preferences = require("../../preferences");
const { RemoteDesktop } = require("../../remote-desktop");

test("per-plugin link switches survive restart and never modify saved URL origins", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-plugin-links-"));
  const file = path.join(dir, "preferences.json");
  const local = 'mcp-plugin-links:["local","owned"]';
  const remote = 'mcp-plugin-links:["remote","owned"]';
  const standalone = 'mcp-plugin-links:{"hostId":"local","serverName":"standalone","projectConfigScope":null}';
  const origins = { "mcp-deep-link-server:https://owned.invalid": '["owned"]' };
  try {
    preferences.init(file);
    preferences.setPreferences({ preferredUrlViewers: origins, [local]: false });
    preferences.setPreferences({ [remote]: true, [standalone]: false });
    preferences.init(file);
    assert.equal(preferences.getPreferences()[local], false);
    assert.equal(preferences.getPreferences()[remote], true);
    assert.equal(preferences.getPreferences()[standalone], false);
    assert.deepEqual(preferences.getPreferences().preferredUrlViewers, origins);
    for (const patch of [
      { [local]: "true" },
      { 'mcp-plugin-links:["local",""]': true },
      { "mcp-plugin-links:bad": true },
      { "mcp-plugin-links:": false },
      { 'mcp-plugin-links:["local","owned","extra"]': false },
      { 'mcp-plugin-links:{"hostId":"local","serverName":"standalone"}': true },
    ]) assert.throws(() => preferences.setPreferences(patch), /Unsupported desktop preference/);
    preferences.setPreferences({ [local]: true });
    preferences.init(file);
    assert.equal(preferences.getPreferences()[local], true);
    assert.deepEqual(preferences.getPreferences().preferredUrlViewers, origins);
    fs.writeFileSync(file, JSON.stringify({ [local]: "bad", preferredUrlViewers: origins }));
    preferences.init(file);
    assert.equal(preferences.getPreferences()[local], false);
    assert.deepEqual(preferences.getPreferences().preferredUrlViewers, origins);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("desktop preferences persist preferredViewers and preferredUrlViewers separately from general openers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-viewer-prefs-"));
  const file = path.join(dir, "preferences.json");
  try {
    preferences.init(file);
    assert.deepEqual(preferences.getPreferences().preferredViewers, {});
    assert.deepEqual(preferences.getPreferences().preferredUrlViewers, {});

    const viewerId = JSON.stringify(["sheet-alpha", "open_sheet", "ui://sheet-alpha/viewer.html", "plugin.sheet-alpha"]);
    const csvKey = JSON.stringify(["local", "csv"]);
    const remoteCsvKey = JSON.stringify(["ssh:box-1", "csv"]);
    const originKey = "mcp-deep-link-server:https://owned.invalid";

    preferences.setPreferences({
      fileOpenTarget: "vscode",
      urlOpenTarget: "external-browser",
      preferredViewers: {
        [csvKey]: viewerId,
        [remoteCsvKey]: "default",
      },
      preferredUrlViewers: {
        [originKey]: '["owned-app"]',
      },
    });

    // Reload from disk to verify persistence across restarts.
    preferences.init(file);
    const loaded = preferences.getPreferences();
    assert.equal(loaded.fileOpenTarget, "vscode");
    assert.equal(loaded.urlOpenTarget, "external-browser");
    assert.equal(loaded.preferredViewers[csvKey], viewerId);
    assert.equal(loaded.preferredViewers[remoteCsvKey], "default");
    assert.equal(loaded.preferredUrlViewers[originKey], '["owned-app"]');

    // Reject invalid shapes.
    assert.throws(() => preferences.setPreferences({ preferredViewers: ["bad"] }), /Unsupported desktop preference/);
    assert.throws(() => preferences.setPreferences({ preferredUrlViewers: { "https://bad": "x" } }), /Unsupported desktop preference/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("RemoteDesktop.settingsRequest routes read-viewer-catalog and open-plugin-viewer to selected host", async () => {
  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      ok: true,
      async json() {
        return { hostId: "ssh:box-1", fileViewers: [], urlViewers: [] };
      },
    };
  };
  try {
    const remote = Object.create(RemoteDesktop.prototype);
    remote.hosts = {
      hosts: new Map([
        [
          "ssh:box-1",
          {
            closed: false,
            status: "connected",
            runtime: () => ({ apiBaseUrl: "http://127.0.0.1:41999", runtimeToken: "tok-remote" }),
          },
        ],
      ]),
    };

    await remote.settingsRequest(
      "ssh:box-1",
      "read-viewer-catalog",
      { workspace_root: "/srv/repo" },
      { apiBaseUrl: "http://127.0.0.1:8000", runtimeToken: "tok-local" },
    );
    await remote.settingsRequest(
      "ssh:box-1",
      "open-plugin-viewer",
      { conversation_id: "c1", server: "s1", tool: "t1", resource_uri: "ui://s1/v", arguments: { path: "/srv/repo/a.csv" } },
      { apiBaseUrl: "http://127.0.0.1:8000", runtimeToken: "tok-local" },
    );

    assert.equal(calls.length, 2);
    assert.equal(
      calls[0].url,
      "http://127.0.0.1:41999/api/settings/file-type-handlers/catalog?host_id=ssh%3Abox-1&workspace_root=%2Fsrv%2Frepo",
    );
    assert.equal(calls[0].init.method, "GET");
    assert.equal(calls[0].init.headers["X-MiniCode-Token"], "tok-remote");

    assert.equal(calls[1].url, "http://127.0.0.1:41999/api/mcp/apps/viewer/open");
    assert.equal(calls[1].init.method, "POST");
    assert.equal(JSON.parse(calls[1].init.body).server, "s1");
  } finally {
    global.fetch = originalFetch;
  }
});
