"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  assessBrowserNavigationPolicy,
  navigateChromeTarget,
  validateWebSocketDebuggerUrl,
} = require("./cdp-bridge");

test("browser navigation policy marks public targets as safe to navigate", () => {
  assert.deepEqual(assessBrowserNavigationPolicy("example.com/docs"), {
    url: "http://example.com/docs",
    host: "example.com",
    risk: "public",
    requiresPrivateNetworkApproval: false,
  });
});

test("browser navigation policy requires approval for local and private targets", () => {
  assert.deepEqual(assessBrowserNavigationPolicy("http://127.0.0.1:5173"), {
    url: "http://127.0.0.1:5173",
    host: "127.0.0.1",
    risk: "private_or_local",
    requiresPrivateNetworkApproval: true,
  });
  assert.equal(
    assessBrowserNavigationPolicy("http://192.168.1.20").requiresPrivateNetworkApproval,
    true,
  );
  assert.equal(
    assessBrowserNavigationPolicy("http://100.64.0.1").requiresPrivateNetworkApproval,
    true,
  );
  assert.equal(
    assessBrowserNavigationPolicy("http://[::ffff:127.0.0.1]").requiresPrivateNetworkApproval,
    true,
  );
  assert.throws(
    () => assessBrowserNavigationPolicy("https://user:secret@example.com"),
    /must not contain credentials/,
  );
});

test("navigateChromeTarget rejects private targets unless the main process grants approval", async () => {
  await assert.rejects(
    () => navigateChromeTarget("http://127.0.0.1:9222", "target-id", "http://localhost:3000"),
    /requires approval/,
  );
});

test("CDP discovery accepts only same-host loopback websocket targets", () => {
  const endpoint = "http://127.0.0.1:9222";
  assert.equal(
    validateWebSocketDebuggerUrl("ws://127.0.0.1:9222/devtools/page-1", endpoint),
    "ws://127.0.0.1:9222/devtools/page-1",
  );
  assert.equal(validateWebSocketDebuggerUrl("ws://169.254.169.254:9222/devtools/page-1", endpoint), "");
  assert.equal(validateWebSocketDebuggerUrl("ws://127.0.0.1:9999/devtools/page-1", endpoint), "");
  assert.equal(validateWebSocketDebuggerUrl("http://127.0.0.1:9222/devtools/page-1", endpoint), "");
  assert.equal(validateWebSocketDebuggerUrl("ws://localhost:9222/devtools/page-1", endpoint), "");

  // When discovery endpoint is localhost, Chrome commonly returns 127.0.0.1 or [::1] WebSocket URLs
  const localhostEndpoint = "http://localhost:9222";
  assert.equal(
    validateWebSocketDebuggerUrl("ws://127.0.0.1:9222/devtools/page-1", localhostEndpoint),
    "ws://127.0.0.1:9222/devtools/page-1",
  );
  assert.equal(
    validateWebSocketDebuggerUrl("ws://[::1]:9222/devtools/page-1", localhostEndpoint),
    "ws://[::1]:9222/devtools/page-1",
  );
  assert.equal(validateWebSocketDebuggerUrl("ws://192.168.1.2:9222/devtools/page-1", localhostEndpoint), "");

  // Batch 31: strict RFC 4291 8-hextet IPv6 + strict decimal IPv4 loopback via managed-network-policy
  assert.equal(
    validateWebSocketDebuggerUrl("ws://[0:0:0:0:0:0:0:1]:9222/devtools/page-1", "http://[::1]:9222"),
    "ws://[::1]:9222/devtools/page-1",
  );
  assert.equal(
    validateWebSocketDebuggerUrl("ws://[::ffff:127.0.0.1]:9222/devtools/page-1", "http://[::ffff:127.0.0.1]:9222"),
    "ws://[::ffff:7f00:1]:9222/devtools/page-1",
  );
  assert.equal(
    validateWebSocketDebuggerUrl("ws://[0:0::ffff:127.0.0.1]:9222/devtools/page-1", "http://[::ffff:7f00:1]:9222"),
    "ws://[::ffff:7f00:1]:9222/devtools/page-1",
  );
  assert.equal(
    validateWebSocketDebuggerUrl("ws://127.0.0.2:9222/devtools/page-1", "http://127.0.0.2:9222"),
    "ws://127.0.0.2:9222/devtools/page-1",
  );
  assert.equal(
    validateWebSocketDebuggerUrl("ws://sub.localhost:9222/devtools/page-1", "http://sub.localhost:9222"),
    "ws://sub.localhost:9222/devtools/page-1",
  );
  // WHATWG URL canonicalizes leading-zero/octal IPv4 to strict dotted-quad before matching (never returns raw form)
  assert.equal(
    validateWebSocketDebuggerUrl("ws://127.0.0.01:9222/devtools/page-1", "http://127.0.0.1:9222"),
    "ws://127.0.0.1:9222/devtools/page-1",
  );
  assert.equal(
    validateWebSocketDebuggerUrl("ws://127.0.0.01:9222/devtools/page-1", "http://127.0.0.2:9222"),
    "",
  );
  // Reject unspecified, deprecated ::/96 IPv4-compatible, non-loopback mapped IPv6, zone IDs, and malformed hosts
  for (const [wsUrl, ep] of [
    ["ws://0.0.0.0:9222/devtools/page-1", "http://0.0.0.0:9222"],
    ["ws://[::]:9222/devtools/page-1", "http://[::]:9222"],
    ["ws://[::ffff:0.0.0.0]:9222/devtools/page-1", "http://[::ffff:0.0.0.0]:9222"],
    ["ws://[::127.0.0.1]:9222/devtools/page-1", "http://[::127.0.0.1]:9222"],
    ["ws://[::7f00:1]:9222/devtools/page-1", "http://[::7f00:1]:9222"],
    ["ws://[::ffff:169.254.169.254]:9222/devtools/page-1", "http://[::ffff:169.254.169.254]:9222"],
    ["ws://[::1%25lo0]:9222/devtools/page-1", "http://[::1]:9222"],
    ["ws://[::ffff:sub.localhost]:9222/devtools/page-1", "http://localhost:9222"],
  ]) {
    assert.equal(validateWebSocketDebuggerUrl(wsUrl, ep), "", `expected rejection for ${wsUrl}`);
  }
});
