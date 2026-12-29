"use strict";
const { desktopRoot } = require("../support/desktop");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const policy = require("../../managed-network-policy");
const security = require("../../security");
const { isLoopbackHost: sandboxIsLoopbackHost } = require("../../sandbox-services");

test("normalizeHostnameForPolicy trims, strips one bracket pair, strips trailing dots, lowercases, and preserves zone IDs", () => {
  assert.equal(policy.normalizeHostnameForPolicy(""), "");
  assert.equal(policy.normalizeHostnameForPolicy(null), "");
  assert.equal(policy.normalizeHostnameForPolicy(undefined), "");
  assert.equal(policy.normalizeHostnameForPolicy("   "), "");
  assert.equal(policy.normalizeHostnameForPolicy("[ ]"), "");
  assert.equal(policy.normalizeHostnameForPolicy(" [::1] "), "::1");
  assert.equal(policy.normalizeHostnameForPolicy(" [0:0::FFFF:127.0.0.1] "), "0:0::ffff:127.0.0.1");
  assert.equal(policy.normalizeHostnameForPolicy("Evil.COM..."), "evil.com");
  assert.equal(policy.normalizeHostnameForPolicy("[[::1]]"), "[::1]");
  assert.equal(policy.normalizeHostnameForPolicy("[::1%lo0]"), "::1%lo0");
  assert.equal(policy.normalizeHostnameForPolicy("[::1%25lo0]"), "::1%25lo0");
  assert.equal(policy.normalizeHostnameForPolicy("evil.com%25foo"), "evil.com%25foo");
});

test("isLoopbackHost enforces RFC 4291 8-hextet IPv6, strict decimal IPv4, and rejects spoofed/deprecated forms", () => {
  const mustBeTrue = [
    // RFC 6761 localhost names
    "localhost",
    "LOCALHOST",
    "localhost.",
    "localhost...",
    "sub.localhost",
    "mcp-app-abc.localhost.",
    // RFC 1122 strict decimal IPv4 loopback
    "127.0.0.0",
    "127.0.0.1",
    "127.12.34.56",
    "127.255.255.255",
    "127.0.0.1.",
    // RFC 4291 §2.5.3 IPv6 loopback (canonical & non-canonical)
    "::1",
    "[::1]",
    " [::1] ",
    "0:0:0:0:0:0:0:1",
    "0000:0000:0000:0000:0000:0000:0000:0001",
    "0000::1",
    "0::1",
    "::0001",
    "0:0:0::0:1",
    "0::0:0:1",
    // RFC 4291 §2.5.5.2 IPv4-mapped IPv6 loopback (dotted-quad & hex tails, intermediate compression)
    "::ffff:127.0.0.1",
    "::FFFF:127.0.0.1",
    "[::ffff:127.0.0.1]",
    "0:0:0:0:0:ffff:127.0.0.1",
    "0000:0000:0000:0000:0000:ffff:127.0.0.1",
    "0::ffff:127.0.0.1",
    "0:0::ffff:127.0.0.1",
    "0:0:0::ffff:127.0.0.1",
    "0:0:0:0::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:7f00:0001",
    "::ffff:7f00:0",
    "::ffff:7fff:ffff",
    "0:0:0:0:0:ffff:7f00:1",
    "0:0:0:0:0:ffff:7f00::",
    "0::ffff:7f00:0001",
    "[0:0::FFFF:7F00:0001]",
  ];

  const mustBeFalse = [
    "",
    null,
    undefined,
    "   ",
    // Non-loopback hostnames
    "evil.com",
    "notlocalhost",
    "evil.localhost.com",
    "localhost.localdomain",
    // Leading-zero / malformed / non-decimal IPv4 (bug fixes)
    "127.0.0.01",
    "0177.0.0.1",
    "127.00.0.1",
    "127.1",
    "127.0.1",
    "2130706433",
    "0x7f000001",
    "127.0.0.+1",
    "127.0.0.256",
    // Unspecified (must fail closed for deny-rule exemption)
    "0.0.0.0",
    "::",
    "0:0:0:0:0:0:0:0",
    "0::0",
    "::ffff:0.0.0.0",
    "0:0:0:0:0:ffff:0::",
    // Non-loopback IPv4 ranges
    "126.255.255.255",
    "128.0.0.1",
    "10.0.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    // Zone IDs rejected by strict RFC 4291 parser (matches CodexCLI, Batch 29, WHATWG URL)
    "::1%lo0",
    "::1%25lo0",
    "[::1%lo0]",
    "[::1%25lo0]",
    "::1%",
    "::ffff:127.0.0.1%lo0",
    "::ffff:7f00:1%25lo0",
    // Bug fix: non-IP tail after ::ffff: or colon-bearing local suffixes must never match
    "::ffff:localhost",
    "::ffff:sub.localhost",
    "::ffff:foo.local",
    "::1.localhost",
    "::1.internal",
    "foo:bar.localhost",
    "foo:bar.lan",
    "foo:bar.home.arpa",
    "::ffff:127.0.0.01",
    // Malformed / shifted mapped IPv6
    "::ffff:127.0.0.1::",
    "::ffff:127.0.0.1:0",
    "0:0:0:0:0:ffff:127.0.0.1:0",
    "0:0:0:0:1:ffff:127.0.0.1",
    "::fffe:127.0.0.1",
    "1::ffff:127.0.0.1",
    "::ffff:7eff:ffff",
    "::ffff:8000:0",
    "::ffff:10.0.0.1",
    "::ffff:192.168.1.1",
    "::ffff:8.8.8.8",
    // Deprecated IPv4-compatible ::/96 (RFC 4291 §2.5.5.1, excluded from loopback)
    "::127.0.0.1",
    "::7f00:1",
    "::7f00:0001",
    "::10.0.0.1",
    "0:0:0:0:0:0:127.0.0.1",
    "0:0:0:0:0:0:7f00:1",
    "::0.0.0.0",
    // Malformed IPv6 structure
    ":::1",
    "::1::",
    "0:0:0:0:0:0:0:0:1",
    "0:0:0:0:0:0:1",
    "00000::1",
    "::g1",
    "[[::1]]",
    "[::1",
    "::1]",
    "[::1].",
    // NAT64, documentation, link-local, ULA, multicast, public IPv6
    "64:ff9b::127.0.0.1",
    "64:ff9b:1::1",
    "64:ff9b:1::127.0.0.1",
    "2001:db8::1",
    "fe80::1",
    "fc00::1",
    "fd00::1",
    "ff02::1",
    "::1:0:0:0",
    "0:0:0:0:0:1::",
  ];

  for (const host of mustBeTrue) {
    assert.equal(policy.isLoopbackHost(host), true, `expected true for ${JSON.stringify(host)}`);
  }
  for (const host of mustBeFalse) {
    assert.equal(policy.isLoopbackHost(host), false, `expected false for ${JSON.stringify(host)}`);
  }

  // Verify exact parity with sandbox-services isLoopbackHost except where
  // sandbox-services intentionally classifies unspecified bind-all addresses and
  // localhost.localdomain as blocked. All prior Batch 31 normalization diffs
  // (" [::1] ", "::ffff:sub.localhost", "[::1", "::1]") now have exact parity.
  const intentionalBlockOnlyDiffs = new Set([
    "0.0.0.0",
    "0.1.2.3",
    "0.255.255.255",
    "::",
    "0:0:0:0:0:0:0:0",
    "0::0",
    "::ffff:0.0.0.0",
    "::ffff:0.1.2.3",
    "::ffff:0.255.255.255",
    "0:0:0:0:0:ffff::",
    "0:0:0:0:0:ffff::0",
    "0:0:0:0:0:ffff::1",
    "0:0:0:0:0:ffff:0::",
    "::ffff:00ff:ffff",
    "::0.0.0.0",
    "localhost.localdomain",
    "localhost.localdomain.",
    "LOCALHOST.LOCALDOMAIN",
  ]);
  for (const host of [...mustBeTrue, ...mustBeFalse, ...intentionalBlockOnlyDiffs]) {
    if (intentionalBlockOnlyDiffs.has(host)) {
      assert.equal(sandboxIsLoopbackHost(host), true, `sandbox-services expected block-true for ${JSON.stringify(host)}`);
      assert.equal(policy.isLoopbackHost(host), false, `managed-network-policy expected exempt-false for ${JSON.stringify(host)}`);
      continue;
    }
    assert.equal(
      policy.isLoopbackHost(host),
      sandboxIsLoopbackHost(host),
      `parity mismatch with sandbox-services for ${JSON.stringify(host)}`
    );
  }
});

test("isManagedBlockedUrl exempts only strict loopback and blocks spoofed, deprecated, and unspecified forms", () => {
  const denyAll = [
    "::1",
    "127.0.0.1",
    "0.0.0.0",
    "::",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:localhost",
    "::127.0.0.1",
    "::7f00:1",
    "0000::1",
    "0:0::ffff:127.0.0.1",
    "127.0.0.01",
    "evil.com",
    "*.blocked.corp",
  ];

  // Real URL strings: valid loopback remains exempt
  assert.equal(policy.isManagedBlockedUrl("http://[::1]:8000/api", denyAll), false);
  assert.equal(policy.isManagedBlockedUrl("http://[0000::1]:8000/api", denyAll), false);
  assert.equal(policy.isManagedBlockedUrl("http://[0:0::ffff:127.0.0.1]:8000/api", denyAll), false);
  assert.equal(policy.isManagedBlockedUrl("http://[::ffff:7f00:0001]:8000/api", denyAll), false);
  assert.equal(policy.isManagedBlockedUrl("http://127.0.0.1:8000/api", denyAll), false);
  assert.equal(policy.isManagedBlockedUrl("ws://sub.localhost:9000/ws", ["sub.localhost"]), false);

  // Synthetic parsed URL objects for uncanonicalized hostnames
  assert.equal(policy.isManagedBlockedUrl({ protocol: "http:", hostname: "[0000::1]" }, denyAll), false);
  assert.equal(policy.isManagedBlockedUrl({ protocol: "http:", hostname: "[0:0::ffff:127.0.0.1]" }, denyAll), false);
  assert.equal(policy.isManagedBlockedUrl({ protocol: "http:", hostname: "::ffff:localhost" }, denyAll), true);
  assert.equal(policy.isManagedBlockedUrl({ protocol: "http:", hostname: "::127.0.0.1" }, denyAll), true);
  assert.equal(policy.isManagedBlockedUrl({ protocol: "http:", hostname: "::7f00:1" }, denyAll), true);
  assert.equal(policy.isManagedBlockedUrl({ protocol: "http:", hostname: "127.0.0.01" }, denyAll), true);

  // Unspecified & trailing-dot deny bypasses remain blocked
  assert.equal(policy.isManagedBlockedUrl("http://0.0.0.0:8000/api", denyAll), true);
  assert.equal(policy.isManagedBlockedUrl("http://[::]:8000/api", denyAll), true);
  assert.equal(policy.isManagedBlockedUrl("https://evil.com./exfil", denyAll), true);
  assert.equal(policy.isManagedBlockedUrl("wss://api.blocked.corp./ws", denyAll), true);
  assert.equal(policy.isManagedBlockedUrl("https://allowed.example/ok", denyAll), false);

  // Non-http/ws protocols and invalid URLs return false
  assert.equal(policy.isManagedBlockedUrl("file:///etc/passwd", denyAll), false);
  assert.equal(policy.isManagedBlockedUrl("not a url", denyAll), false);
  assert.equal(policy.isManagedBlockedUrl("http://[::1%25lo0]:8000/", denyAll), false);
});

test("readManagedBlockedHosts merges env and policy JSON, session tracking uses WeakSet, and security.js re-exports exact functions", () => {
  const baseRt = process.env.MINICODE_TEST_RT || os.tmpdir();
  fs.mkdirSync(baseRt, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(baseRt, "mnp-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "managed-network-policy.json"),
      JSON.stringify({ blockedHosts: ["Deny.Example.", "*.Corp.Internal", 42, ""] }),
      "utf8"
    );
    const hosts = policy.readManagedBlockedHosts({
      userDataDir: tmpDir,
      env: { MINICODE_MANAGED_BLOCKED_HOSTS: "One.Test, Two.Test.;*.Three.Test" },
    });
    assert.deepEqual(
      Array.from(hosts).sort(),
      ["*.corp.internal", "*.three.test", "deny.example", "one.test", "two.test"]
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const ses = { id: "dedicated" };
  assert.equal(policy.isManagedNetworkSession(ses), false);
  assert.equal(policy.isManagedNetworkSession(null), false);
  policy.markManagedNetworkSession(ses);
  assert.equal(policy.isManagedNetworkSession(ses), true);

  // Caller compatibility: security.js re-exports the exact upgraded helpers
  assert.equal(security.isLoopbackHost, policy.isLoopbackHost);
  assert.equal(security.normalizeHostnameForPolicy, policy.normalizeHostnameForPolicy);
  assert.equal(security.hostMatchesManagedDenyRule, policy.hostMatchesManagedDenyRule);
  assert.equal(security.isManagedBlockedUrl, policy.isManagedBlockedUrl);
  assert.equal(security.readManagedBlockedHosts, policy.readManagedBlockedHosts);
  assert.equal(security.markManagedNetworkSession, policy.markManagedNetworkSession);
  assert.equal(security.isManagedNetworkSession, policy.isManagedNetworkSession);

  // Batch 32: exported shared RFC 4291 / strict IPv4 parser helpers reused by cdp-bridge.js
  assert.deepEqual(policy.parseStrictIpv4Octets("127.0.0.1"), [127, 0, 0, 1]);
  assert.equal(policy.parseStrictIpv4Octets("0177.0.0.1"), null);
  assert.equal(policy.parseStrictIpv4Octets("127.0.0.01"), null);
  assert.deepEqual(policy.parseIpv6Hextets("64:ff9b:1::1"), [0x0064, 0xff9b, 0x0001, 0, 0, 0, 0, 1]);
  assert.equal(policy.parseIpv6Hextets("::ffff:foo.local"), null);
  assert.equal(policy.parseIpv6Hextets("::1.internal"), null);

  // Batch 33: cross-module helper parity & deduplication checks
  const { normalizeLoopbackCdpEndpoint, isPrivateOrLocalBrowserHost } = require("../../cdp-bridge");
  for (const [input, expectedOk, expectedUrl] of [
    ["http://127.0.0.2:9222", true, "http://127.0.0.2:9222"],
    ["http://[::ffff:127.0.0.1]:9222", true, "http://[::ffff:7f00:1]:9222"],
    ["http://foo.localhost:9222", true, "http://foo.localhost:9222"],
    ["http://[0:0::1]:9222", true, "http://[::1]:9222"],
    ["http://[::ffff:8.8.8.8]:9222", false, null],
    ["http://0.0.0.0:9222", false, null],
    ["http://[::]:9222", false, null],
    ["http://[::127.0.0.1]:9222", false, null],
  ]) {
    const parsedHost = new URL(input).hostname;
    assert.equal(policy.isLoopbackHost(parsedHost), expectedOk, `isLoopbackHost mismatch for ${input}`);
    if (expectedOk) {
      assert.equal(normalizeLoopbackCdpEndpoint(input), expectedUrl);
    } else {
      assert.throws(() => normalizeLoopbackCdpEndpoint(input), /must be local/);
    }
  }
  assert.equal(isPrivateOrLocalBrowserHost("::ffff:8.8.8.8"), true);
  assert.equal(policy.isLoopbackHost("127.0.0.2"), true);
  assert.equal(policy.isLoopbackHost("foo.localhost"), true);
  assert.equal(policy.isLoopbackHost("[0:0::1]"), true);
  assert.equal(policy.isLoopbackHost("::ffff:127.0.0.1"), true);
  assert.equal(policy.isLoopbackHost("127.0.0.01"), false);
  assert.equal(policy.isLoopbackHost("0177.0.0.1"), false);
  assert.equal(policy.isLoopbackHost("::ffff:8.8.8.8"), false);

  for (const rel of ["sandbox-services.js", "embedded-browser-manager.js"]) {
    const src = fs.readFileSync(path.join(desktopRoot, rel), "utf8");
    assert.equal(src.includes("parseIpv4Host"), false, `${rel} must not contain local parseIpv4Host`);
    assert.equal(/^(?:const\s+parseIpv6Hextets\s*=|function\s+parseIpv6Hextets\s*\()/m.test(src), false, `${rel} must not contain local parseIpv6Hextets`);
    // Batch 34: normalizeHostnameForPolicy deduplication (aliases normalizeHostname / normalizeNetworkHost)
    assert.equal(src.includes("normalizeHostnameForPolicy"), true, `${rel} must reuse normalizeHostnameForPolicy`);
    assert.equal(/^(?:const\s+normalize(?:Hostname|NetworkHost)\s*=|function\s+normalize(?:Hostname|NetworkHost)\s*\()/m.test(src), false, `${rel} must not define a duplicate local hostname normalizer`);
    // Batch 35: shared private / always-blocked host helpers extracted into managed-network-policy.js
    for (const helperName of [
      "isLoopbackIpv6Hextets",
      "isAlwaysBlockedNonLoopbackIpv6Hextets",
      "isPrivateLanIpv6Hextets",
      "extractIpv4FromMappedIpv6",
      "isLoopbackIpv4",
      "isPrivateLanIpv4",
      "isAlwaysBlockedIpv4",
      "isLoopbackHost",
      "isAlwaysBlockedNonLoopbackHost",
      "isAlwaysBlockedHost",
      "isPrivateNetworkHost",
      "isPrivateOrLinkLocalHost",
    ]) {
      assert.equal(
        new RegExp(`^(?:const\\s+${helperName}\\s*=|function\\s+${helperName}\\s*\\()`, "m").test(src),
        false,
        `${rel} must not define duplicate local ${helperName}`,
      );
    }
  }
  const sandboxExports = require("../../sandbox-services");
  assert.equal(sandboxExports.isLoopbackHost, policy.isLocalOrUnspecifiedLoopbackHost);
  assert.equal(sandboxExports.isAlwaysBlockedNonLoopbackHost, policy.isAlwaysBlockedNonLoopbackHost);
  assert.equal(sandboxExports.isAlwaysBlockedHost, policy.isAlwaysBlockedHost);
  assert.equal(sandboxExports.isPrivateNetworkHost, policy.isPrivateNetworkHost);
  assert.equal(policy.isAlwaysBlockedHost("169.254.169.254"), true);
  assert.equal(policy.isAlwaysBlockedNonLoopbackHost("169.254.169.254"), true);
  assert.equal(policy.isAlwaysBlockedNonLoopbackHost("127.0.0.1"), false);
  assert.equal(policy.isPrivateNetworkHost("10.0.0.1"), true);
  assert.equal(policy.isPrivateNetworkHost("foo.internal"), true);
  assert.equal(policy.isPrivateNetworkHost("fd00::1"), true);
  assert.equal(policy.isPrivateNetworkHost("fe80::1"), true);
  assert.equal(policy.isPrivateNetworkHost("8.8.8.8"), false);
  assert.equal(policy.isPrivateOrLinkLocalHost("169.254.169.254"), true);
  assert.equal(policy.isPrivateOrLinkLocalHost("192.168.1.1"), true);
  assert.equal(policy.isPrivateOrLinkLocalHost("127.0.0.1"), false);
  assert.equal(policy.isPrivateOrLinkLocalHost("8.8.8.8"), false);
  const browserManagerSrc = fs.readFileSync(path.join(desktopRoot, "embedded-browser-manager.js"), "utf8");
  assert.equal(browserManagerSrc.includes("isLocalOrUnspecifiedLoopbackHost: isLoopbackHost"), true);
  assert.equal(browserManagerSrc.includes("isPrivateOrLinkLocalHost,"), true);
  const widgetSrc = fs.readFileSync(path.join(desktopRoot, "visualization-sandbox/widget-runtime.js"), "utf8");
  assert.equal(/\brequire\s*\(/.test(widgetSrc), false, "widget-runtime.js must remain zero-require");
});
