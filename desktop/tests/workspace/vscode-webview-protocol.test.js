"use strict";
const { desktopRoot } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { registerVSCodeWebviewProtocol, WEBVIEW_CONSUMERS, VSCODE_WEBVIEW_SCHEME } = require("../../vscode-webview-protocol");

test("original webview shell serves only packaged consumers with original isolation headers and rejects foreign index renderers", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "minicode-webview-protocol-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const relative of WEBVIEW_CONSUMERS) {
    const original = await fs.readFile(path.join(desktopRoot, "../vendor/vscode", relative));
    await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await fs.writeFile(path.join(root, relative), original);
  }
  let handler, requestAdmission, unhandled = 0;
  const session = {
    protocol: { handle(scheme, value) { assert.equal(scheme, "vscode-webview"); handler = value; }, unhandle() { unhandled++; } },
    webRequest: { onBeforeRequest(value) { requestAdmission = value; } },
  };
  const owner = () => Object.assign(new EventEmitter(), { session, mainFrame: { processId: 42 }, isDestroyed: () => false });
  const first = owner(), second = owner();
  let blockedHost = "blocked.example";
  const managedHandler = (details, callback) => callback({ cancel: new URL(details.url).hostname === blockedHost });
  registerVSCodeWebviewProtocol(first, root, managedHandler);
  registerVSCodeWebviewProtocol(second, root, managedHandler);
  assert.throws(() => registerVSCodeWebviewProtocol(owner(), root + "-different"), /source runtime changed/);
  const admitted = (pathname, frame) => {
    let result;
    requestAdmission({ url: "vscode-webview://isolated-origin" + pathname, frame }, value => { result = !value.cancel; });
    return result;
  };
  assert.equal(admitted("/index.html", { processId: 42, isDestroyed: () => false }), true);
  assert.equal(admitted("/index.html", { processId: 71, isDestroyed: () => false }), false);
  assert.equal(admitted("/index.html", { processId: 42, isDestroyed: () => true }), false);
  assert.equal(admitted("/index.html", undefined), false);
  assert.equal(admitted("/service-worker.js", undefined), true);
  const network = url => { let result; requestAdmission({ url }, value => { result = value.cancel; }); return result; };
  assert.equal(network("https://blocked.example/api"), true);
  assert.equal(network("https://allowed.example/api"), false);
  blockedHost = "allowed.example";
  assert.equal(network("https://allowed.example/api"), true);
  const response = await handler(new Request("vscode-webview://isolated-origin/index.html?vscode-coi=3"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/html");
  assert.equal(response.headers.get("cross-origin-opener-policy"), "same-origin");
  assert.equal(response.headers.get("cross-origin-embedder-policy"), "require-corp");
  assert.equal(response.headers.get("cross-origin-resource-policy"), "cross-origin");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), await fs.readFile(path.join(root, WEBVIEW_CONSUMERS[0])));
  for (const resource of ["/../product.json", "/workspace/secret.txt", "/index.html/extra"]) {
    assert.equal((await handler(new Request("vscode-webview://isolated-origin" + resource))).status, 403);
  }
  await fs.unlink(path.join(root, WEBVIEW_CONSUMERS[0]));
  assert.equal((await handler(new Request("vscode-webview://isolated-origin/index.html"))).status, 500);
  assert.equal(VSCODE_WEBVIEW_SCHEME.privileges.allowServiceWorkers, true);
  first.emit("destroyed"); assert.equal(unhandled, 0);
  second.emit("destroyed"); assert.equal(unhandled, 1); assert.equal(requestAdmission, managedHandler);
  assert.equal(network("https://allowed.example/api"), true);
});
