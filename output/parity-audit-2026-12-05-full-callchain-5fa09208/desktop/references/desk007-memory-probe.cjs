"use strict";

// Reads only the production source; persistent sessions and both app lifetimes
// are in memory. Does not enumerate real user-data or create Electron sessions.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const repo = path.resolve(__dirname, "../../../..");
const file = "desktop/sandbox-services.js";
const source = fs.readFileSync(path.join(repo, file), "utf8");
const moduleFixture = { exports: {} };
const dependencies = {
  "node:path": path, "node:fs": {}, "node:net": require("node:net"), "node:crypto": crypto,
  "./mcp-annotation-runtime": { MCP_ANNOTATION_BINDING_NAME: "fixture", MCP_ANNOTATION_WORLD_NAME: "fixture",
    SITE_AUTH_WINDOW_MS: 5000, buildMcpAnnotationRuntimeScript: () => "" },
  "./managed-network-policy": { isManagedBlockedUrl: () => false, readManagedBlockedHosts: () => [],
    markManagedNetworkSession() {} },
};
vm.runInNewContext(source, { module: moduleFixture, exports: moduleFixture.exports,
  __dirname: "/fixture/desktop", URL, URLSearchParams, performance: { now: () => 0 },
  require(name) {
    if (!Object.hasOwn(dependencies, name)) throw new Error(`Unexpected dependency: ${name}`);
    return dependencies[name];
  },
});
const persistentSessions = new Map(), cleared = [];
const session = { fromPartition(partition) {
  if (!persistentSessions.has(partition)) persistentSessions.set(partition, {
    savedSiteData: false, setWebsiteReportingEnabled() {}, setPermissionCheckHandler() {},
    setPermissionRequestHandler() {}, on() {}, webRequest: { onBeforeRequest() {} },
    protocol: { handle() {} }, async clearData() { this.savedSiteData = false; cleared.push(partition); },
  });
  return persistentSessions.get(partition);
} };
function freshApplication() {
  return moduleFixture.exports.createSandboxServices({ session, ipcMain: { on() {} }, logger() {}, clock: () => 0 });
}
(async () => {
  const first = freshApplication();
  const backend = "http://127.0.0.1:43210";
  const frame = `http://mcp-app-${"a".repeat(48)}.localhost:43210/mcp-app/frame/fixture`;
  const connector = first.mcpAppSandbox.prepare(1, frame, backend);
  const app = first.mcpAppSandbox.prepare(1, frame, backend, { appId: "fixture-app" });
  for (const partition of [connector.partition, app.partition]) {
    persistentSessions.get(partition).savedSiteData = true;
  }
  // A new createSandboxServices models process restart: no previously opened
  // connector/app exists in its private mcpSessions map.
  const restarted = freshApplication();
  await restarted.mcpAppSandbox.clearData();
  const result = { scope: "Full production sandbox-services module with memory-only session persistence",
    clearedPartitions: cleared,
    retainedOldPartitions: [connector.partition, app.partition].map(partition => ({
      partition, savedSiteData: persistentSessions.get(partition).savedSiteData,
    })),
    sourceSha256: crypto.createHash("sha256").update(source).digest("hex"),
  };
  assert.deepEqual(cleared, ["persist:minicode-mcp-apps"]);
  assert(result.retainedOldPartitions.every(item => item.savedSiteData));
  console.log(JSON.stringify(result, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });
