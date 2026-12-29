"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseRequirements, allowsExtension, allowsDefault, allowsSite, allowsGlobalApproval, webMcpAvailable } =
  require("../../source-browser-requirements");

const bundle = (...layers) => ({ requirements_toml: { enterprise_managed: layers.map(contents => ({ contents })) } });

test("extension requirements use the source TOML layers and independently gate history, defaults, and elevated access", () => {
  assert.equal(parseRequirements({}), null);
  assert.equal(parseRequirements(bundle()), null);
  const policy = parseRequirements(bundle(
    "[browser_use]\nallow_history_access = false\n[features]\nbrowser_use_full_cdp_access = false",
    "[browser_use]\nallow_history_access = true\nallow_global_persistent_approval = false\n[browser_use.default_origin_policy]\nuploads = 'deny'",
  ));
  assert.equal(allowsExtension(policy), true);
  assert.equal(allowsDefault(policy, "history"), false);
  assert.equal(allowsDefault(policy, "upload"), false);
  assert.equal(allowsDefault(policy, "download"), true);
  assert.equal(allowsDefault(policy, "fullCdp"), false);
  assert.equal(allowsGlobalApproval(policy), false);
  assert.equal(allowsExtension(parseRequirements(bundle("[feature_requirements]\nbrowser_use_external = false"))), false);
  assert.equal(allowsExtension(parseRequirements(bundle("allow_browser_and_computer_use = false"))), false);
  assert.equal(allowsExtension(parseRequirements(bundle("[features]\nin_app_browser = false"))), true);
});

test("host-only rules check both schemes, canonical wildcards, network restrictions and explicit site denials", () => {
  const policy = parseRequirements(bundle(
    "[browser_use.origins.'https://*.example.test']\ndownloads = 'deny'\npersistent_approval = false",
    "[permissions.network.domains]\n'blocked.test' = 'deny'",
  ));
  assert.equal(allowsSite(policy, "a.example.test", "download"), false);
  assert.equal(allowsSite(policy, "a.example.test", "persistentApproval"), false);
  assert.equal(allowsSite(policy, "https://A.Example.Test:443", "download"), false);
  assert.equal(allowsSite(policy, "http://a.example.test", "download"), true);
  assert.equal(allowsSite(policy, "blocked.test", "origin"), false);
  assert.equal(allowsSite(policy, "unrelated.test", "origin"), true);
  assert.equal(allowsSite(policy, "not a host", "origin"), false);
});

test("malformed and contradictory bundles do not fall back to unrestricted access", () => {
  for (const input of [
    bundle("[browser_use"), bundle("[browser_use]\nallow_history_access = 'yes'"),
    bundle("[network_proxy]\nenabled = true\n[permissions.network]\nenabled = false"),
    bundle("[browser_use.origins.'https://a.test']\naccess = 'always'"),
    { requirements_toml: { enterprise_managed: true } },
  ]) assert.throws(() => parseRequirements(input), /requirements bundle is invalid/);
});

test("enterprise WebMCP is controlled by policy, personal plans retain the source feature gate", () => {
  assert.equal(webMcpAvailable(true, false, "business"), false);
  assert.equal(webMcpAvailable(false, undefined, "enterprise"), true);
  assert.equal(webMcpAvailable(false, true, "plus"), false);
  assert.equal(webMcpAvailable(true, undefined, "plus"), true);
});
