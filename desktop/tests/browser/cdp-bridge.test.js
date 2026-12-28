"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  normalizeLoopbackCdpEndpoint,
  isPrivateOrLocalBrowserHost,
  assessBrowserNavigationPolicy,
  discoverChromeCdp,
  navigateChromeTarget,
  validateWebSocketDebuggerUrl,
} = require("../../cdp-bridge");
const { parseStrictIpv4Octets, isLoopbackHost } = require("../../managed-network-policy");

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

test("normalizeLoopbackCdpEndpoint reuses isLoopbackHost and keeps ::ffff:0:0/96 fail-closed in navigation policy", async () => {
  // Defaults and bare host:port inputs
  assert.equal(normalizeLoopbackCdpEndpoint(""), "http://127.0.0.1:9222");
  assert.equal(normalizeLoopbackCdpEndpoint(undefined), "http://127.0.0.1:9222");
  assert.equal(normalizeLoopbackCdpEndpoint("127.0.0.1"), "http://127.0.0.1:9222");
  assert.equal(normalizeLoopbackCdpEndpoint("127.0.0.2:9333"), "http://127.0.0.2:9333");

  // Batch 33: valid loopback forms via managed-network-policy isLoopbackHost
  assert.equal(normalizeLoopbackCdpEndpoint("http://127.0.0.2:9222"), "http://127.0.0.2:9222");
  assert.equal(normalizeLoopbackCdpEndpoint("http://[::ffff:127.0.0.1]:9222"), "http://[::ffff:7f00:1]:9222");
  assert.equal(normalizeLoopbackCdpEndpoint("http://[0:0::ffff:127.0.0.1]:9222"), "http://[::ffff:7f00:1]:9222");
  assert.equal(normalizeLoopbackCdpEndpoint("http://foo.localhost:9222"), "http://foo.localhost:9222");
  assert.equal(normalizeLoopbackCdpEndpoint("http://localhost.:9222"), "http://localhost.:9222");
  assert.equal(normalizeLoopbackCdpEndpoint("http://[0:0::1]:9222"), "http://[::1]:9222");
  assert.equal(normalizeLoopbackCdpEndpoint("http://[0:0:0:0:0:0:0:1]:9222"), "http://[::1]:9222");

  // WHATWG URL canonicalizes leading-zero/octal IPv4 to strict dotted-quad before isLoopbackHost;
  // raw non-URL helpers strictly reject leading-zero IPv4.
  assert.equal(normalizeLoopbackCdpEndpoint("http://127.0.0.01:9222"), "http://127.0.0.1:9222");
  assert.equal(normalizeLoopbackCdpEndpoint("http://0177.0.0.1:9222"), "http://127.0.0.1:9222");
  for (const leadingZero of ["127.0.0.01", "0177.0.0.1"]) {
    assert.equal(parseStrictIpv4Octets(leadingZero), null, `parseStrictIpv4Octets must reject ${leadingZero}`);
    assert.equal(isLoopbackHost(leadingZero), false, `isLoopbackHost must reject ${leadingZero}`);
    assert.equal(isPrivateOrLocalBrowserHost(leadingZero), false, `isPrivateOrLocalBrowserHost must reject ${leadingZero}`);
  }

  // Non-loopback, unspecified, deprecated ::/96 IPv4-compatible, non-loopback mapped IPv6, and spoofed suffixes rejected
  for (const rejected of [
    "http://[::ffff:8.8.8.8]:9222",
    "http://[::ffff:169.254.169.254]:9222",
    "http://[::ffff:0.0.0.0]:9222",
    "http://[::127.0.0.1]:9222",
    "http://[::7f00:1]:9222",
    "http://0.0.0.0:9222",
    "http://[::]:9222",
    "http://192.168.1.1:9222",
    "http://localhost.localdomain:9222",
    "http://evil.localhost.com:9222",
  ]) {
    assert.throws(
      () => normalizeLoopbackCdpEndpoint(rejected),
      /must be local/,
      `expected local-only rejection for ${rejected}`,
    );
  }
  assert.throws(() => normalizeLoopbackCdpEndpoint("https://127.0.0.1:9222"), /must use http:\/\//);
  assert.throws(() => normalizeLoopbackCdpEndpoint("ws://127.0.0.1:9222"), /must use http:\/\//);
  assert.throws(() => normalizeLoopbackCdpEndpoint("http://[::1%25lo0]:9222"), /Invalid Chrome DevTools endpoint/);
  assert.throws(() => normalizeLoopbackCdpEndpoint("http://[::ffff:sub.localhost]:9222"), /Invalid Chrome DevTools endpoint/);

  // Batch 34: normalizeHostnameForPolicy boundary cases across CDP endpoint / WS validation / navigation policy
  assert.equal(normalizeLoopbackCdpEndpoint("http://LOCALHOST.:9222"), "http://localhost.:9222");
  assert.equal(
    validateWebSocketDebuggerUrl("ws://127.0.0.1:9222/devtools/page-1", "http://LOCALHOST.:9222"),
    "ws://127.0.0.1:9222/devtools/page-1",
  );
  assert.equal(
    validateWebSocketDebuggerUrl("ws://[::1]:9222/devtools/page-1", "http://LOCALHOST.:9222"),
    "ws://[::1]:9222/devtools/page-1",
  );
  assert.equal(
    validateWebSocketDebuggerUrl("ws://localhost.:9222/devtools/page-1", "http://localhost:9222"),
    "ws://localhost.:9222/devtools/page-1",
  );
  assert.throws(() => normalizeLoopbackCdpEndpoint("http://0.1.2.3:9222"), /must be local/);
  assert.throws(() => normalizeLoopbackCdpEndpoint("http://[::ffff:0.1.2.3]:9222"), /must be local/);
  assert.throws(() => normalizeLoopbackCdpEndpoint("http://localhost.localdomain.:9222"), /must be local/);
  assert.throws(() => normalizeLoopbackCdpEndpoint("http://[0:0::1].:9222"), /Invalid Chrome DevTools endpoint/);
  assert.equal(isPrivateOrLocalBrowserHost("0.1.2.3"), true);
  assert.equal(isPrivateOrLocalBrowserHost("::ffff:0.1.2.3"), true);
  assert.equal(isPrivateOrLocalBrowserHost("localhost.localdomain."), true);

  // ::ffff:8.8.8.8 remains fail-closed in navigation policy while rejected as a CDP discovery endpoint
  assert.equal(isPrivateOrLocalBrowserHost("::ffff:8.8.8.8"), true);
  assert.equal(isPrivateOrLocalBrowserHost("[::ffff:808:808]"), true);
  assert.equal(assessBrowserNavigationPolicy("http://[::ffff:8.8.8.8]").requiresPrivateNetworkApproval, true);
  assert.equal(validateWebSocketDebuggerUrl("ws://[::ffff:8.8.8.8]:9222/devtools/page-1", "http://[::ffff:8.8.8.8]:9222"), "");

  // End-to-end discoverChromeCdp uses upgraded normalizeLoopbackCdpEndpoint
  const originalFetch = global.fetch;
  const requestedUrls = [];
  global.fetch = async (url) => {
    requestedUrls.push(String(url));
    return {
      ok: true,
      json: async () => String(url).endsWith("/json/version") ? { Browser: "fixture" } : [],
    };
  };
  try {
    const res = await discoverChromeCdp("http://[0:0::1]:9222");
    assert.equal(res.status, "connected");
    assert.equal(res.endpoint, "http://[::1]:9222");
    const mappedRes = await discoverChromeCdp("http://[::ffff:127.0.0.1]:9222");
    assert.equal(mappedRes.status, "connected");
    assert.equal(mappedRes.endpoint, "http://[::ffff:7f00:1]:9222");
    const subRes = await discoverChromeCdp("http://foo.localhost:9222");
    assert.equal(subRes.status, "connected");
    assert.equal(subRes.endpoint, "http://foo.localhost:9222");
    await assert.rejects(() => discoverChromeCdp("http://[::ffff:8.8.8.8]:9222"), /must be local/);
    assert.equal(requestedUrls.some((u) => u.includes("808:808") || u.includes("8.8.8.8")), false);
  } finally {
    global.fetch = originalFetch;
  }
});
