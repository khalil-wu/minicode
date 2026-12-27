"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const policy = require("./managed-network-policy");
const security = require("./security");
const { isLoopbackHost: sandboxIsLoopbackHost } = require("./sandbox-services");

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
    // Bug fix: non-IP tail after ::ffff: must never recurse into isLoopbackHost
    "::ffff:localhost",
    "::ffff:sub.localhost",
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

  // Verify exact parity with sandbox-services isLoopbackHost except where:
  // (a) sandbox-services intentionally classifies unspecified bind-all addresses and
  //     localhost.localdomain as blocked, or
  // (b) known Batch 31 normalization gaps in sandbox-services.js (missing .trim(),
  //     unmatched bracket regex /^\[|\]$/g, and .endsWith(".localhost") before colon check).
  const intentionalBlockOnlyDiffs = new Set([
    "0.0.0.0",
    "::",
    "0:0:0:0:0:0:0:0",
    "0::0",
    "::ffff:0.0.0.0",
    "0:0:0:0:0:ffff:0::",
    "::0.0.0.0",
    "localhost.localdomain",
  ]);
  const knownSandboxServicesNormalizationDiffs = new Map([
    [" [::1] ", { policy: true, sandbox: false }],
    ["::ffff:sub.localhost", { policy: false, sandbox: true }],
    ["[::1", { policy: false, sandbox: true }],
    ["::1]", { policy: false, sandbox: true }],
  ]);
  for (const host of [...mustBeTrue, ...mustBeFalse]) {
    if (intentionalBlockOnlyDiffs.has(host)) {
      assert.equal(sandboxIsLoopbackHost(host), true, `sandbox-services expected block-true for ${JSON.stringify(host)}`);
      assert.equal(policy.isLoopbackHost(host), false, `managed-network-policy expected exempt-false for ${JSON.stringify(host)}`);
      continue;
    }
    if (knownSandboxServicesNormalizationDiffs.has(host)) {
      const expected = knownSandboxServicesNormalizationDiffs.get(host);
      assert.equal(policy.isLoopbackHost(host), expected.policy, `policy mismatch for ${JSON.stringify(host)}`);
      assert.equal(sandboxIsLoopbackHost(host), expected.sandbox, `sandbox mismatch for ${JSON.stringify(host)}`);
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
  const baseRt = process.env.MINICODE_TEST_RT || path.join(__dirname, "..", ".tmp");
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
});
