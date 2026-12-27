"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  isPrivateOrLocalBrowserHost,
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

test("isPrivateOrLocalBrowserHost enforces strict trim, matched brackets, colon-before-suffix, RFC 4291 IPv6, and strict decimal IPv4", () => {
  const mustBeTrue = [
    // Valid local/localhost names (including whitespace & trailing dot)
    "localhost",
    " LOCALHOST ",
    "localhost.",
    "localhost.localdomain",
    "sub.localhost",
    "sub.localhost.",
    // Strict decimal IPv4 local/private/reserved ranges
    "0.0.0.0",
    "10.0.0.1",
    "100.64.0.1",
    "127.0.0.1",
    " 127.0.0.1 ",
    "127.0.0.1.",
    "169.254.169.254",
    "172.16.0.1",
    "192.0.2.1",
    "192.168.1.20",
    "198.18.0.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    // RFC 4291 IPv6 loopback, unspecified, deprecated ::/96 IPv4-compatible
    "::1",
    "[::1]",
    " [::1] ",
    "0:0:0:0:0:0:0:1",
    "0000::1",
    "::",
    "0:0:0:0:0:0:0:0",
    "::127.0.0.1",
    "::7f00:1",
    "::10.0.0.1",
    "::0.0.0.0",
    // IPv4-mapped ::ffff:0:0/96 (fail closed for all valid mapped IPv6)
    "::ffff:127.0.0.1",
    " [::ffff:127.0.0.1] ",
    "0:0::ffff:192.168.1.1",
    "::ffff:8.8.8.8",
    // RFC 8215 local-use NAT64 64:ff9b:1::/48, RFC 3849 doc 2001:db8::/32, ULA, link-local, multicast
    "64:ff9b:1::1",
    "64:ff9b:1::127.0.0.1",
    "2001:db8::1",
    "2001:0db8::1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "febf::1",
    "ff02::1",
  ];

  const mustBeFalse = [
    "",
    null,
    undefined,
    "   ",
    // Valid public hosts & IPv6
    "example.com",
    "8.8.8.8",
    "2606:2800:220:1:248:1893:25c8:1946",
    "64:ff9b::8.8.8.8",
    "fec0::1",
    // Mismatched / nested / trailing-dot brackets
    "[::1",
    "::1]",
    "[[::1]]",
    "[::1].",
    "[::ffff:127.0.0.1",
    "::ffff:127.0.0.1]",
    // Colon-bearing suffix spoofs
    "::ffff:foo.local",
    "::1.internal",
    "::1.localhost",
    "::ffff:sub.localhost",
    "foo:bar.lan",
    "foo:bar.home.arpa",
    // Zone IDs & malformed IPv6
    "::1%lo0",
    "[::1%25lo0]",
    "::ffff:127.0.0.01",
    ":::1",
    "0:0:0:0:0:0:1",
    // Octal / leading-zero / non-decimal / whitespace-in-octet IPv4
    "0177.0.0.1",
    "127.0.0.01",
    "127. 0. 0. 1",
    "127.0.0.+1",
    "127.0.0.1e0",
    "0x7f.0.0.1",
    "127.1",
    "2130706433",
  ];

  for (const host of mustBeTrue) {
    assert.equal(isPrivateOrLocalBrowserHost(host), true, `expected true for ${JSON.stringify(host)}`);
  }
  for (const host of mustBeFalse) {
    assert.equal(isPrivateOrLocalBrowserHost(host), false, `expected false for ${JSON.stringify(host)}`);
  }

  // End-to-end URL policy checks for non-canonical IPv6 & public IPv6
  assert.equal(assessBrowserNavigationPolicy("http://[0:0:0:0:0:0:0:1]:3000/").requiresPrivateNetworkApproval, true);
  assert.equal(assessBrowserNavigationPolicy("http://[64:ff9b:1::1]/").requiresPrivateNetworkApproval, true);
  assert.equal(assessBrowserNavigationPolicy("http://[::127.0.0.1]/").requiresPrivateNetworkApproval, true);
  assert.equal(assessBrowserNavigationPolicy("http://[2001:0db8::1]/").requiresPrivateNetworkApproval, true);
  assert.equal(assessBrowserNavigationPolicy("http://[64:ff9b::8.8.8.8]/").requiresPrivateNetworkApproval, false);
  assert.equal(assessBrowserNavigationPolicy("http://[2606:2800:220:1:248:1893:25c8:1946]/").requiresPrivateNetworkApproval, false);
  assert.equal(assessBrowserNavigationPolicy("http://localhost.:3000/").requiresPrivateNetworkApproval, true);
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
