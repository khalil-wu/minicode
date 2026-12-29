"use strict";

const test = require("node:test");
const { mock } = require("node:test");
const assert = require("node:assert/strict");
const { AccessInputs } = require("../../source-access-inputs");
const { AppServerConnectionRegistry, tokenPrincipal } = require("../../source-app-server-auth");
const { HttpFetch } = require("../../source-http-fetch");
const { requestBrowserExtensionSettings } = require("../../source-browser-extension-settings");

// Exercise the real desktop account cache and authenticated transport with
// synthetic accounts. No network or browser profile is used by the fixture.
test.before(() => mock.timers.enable({ apis: ["setTimeout"] }));
test.after(() => mock.timers.reset());
const identity = { accountId: "test-account", userId: "test-user" };
const base = "https://chatgpt.com/backend-api";
const settings = "/wham/browser/settings";
const bundle = "/wham/config/bundle";
const inventory = "/wham/accounts/check";
const origin = "https://example.test";
const initial = { revision: 0, preferences: { history_approval_mode: "never_ask", full_cdp_access_enabled: true },
  rules: { origin: { [origin]: "allow" }, download: { [origin]: "deny" }, full_cdp: { [origin]: "deny" } } };
const edit = { operation: "site", origin, values: { origin: "default", download: "deny", upload: "allow" } };
const setHistory = { operation: "preferences", chromeHistoryApprovalMode: "disabled" };

function fixture(t, options = {}) {
  const f = { requests: [], events: [], document: structuredClone(initial), active: true,
    account: { id: identity.accountId, account_user_id: "account-user", account_user_role: "standard-user",
      structure: "personal", plan_type: "plus", is_zdr: false, is_openai_internal: false, ...options.account } };
  const payload = { exp: 9999999999, "https://api.openai.com/auth": {
    user_id: identity.userId, chatgpt_user_id: "account-user", chatgpt_account_id: identity.accountId,
    chatgpt_plan_type: f.account.plan_type,
  } };
  const token = "test." + Buffer.from(JSON.stringify(payload)).toString("base64url") + ".fixture";
  f.context = { identity: { kind: "chatgpt", ...identity }, executionHostKey: "local-test" };
  f.local = {
    registerInternalAuthenticatedPrincipalChangeHandler: () => () => {},
    registerInternalNotificationHandler: () => () => {},
    registerInternalConnectionStateHandler: () => () => {},
    getCachedAuthToken: () => token, getAuthToken: async () => token,
    getBackendRequestAuth: async () => ({ token, routing: { kind: "default" }, signal: new AbortController().signal }),
    getCachedAuthenticatedPrincipal: () => tokenPrincipal(token),
    getRequestAuthenticatedPrincipal: async () => tokenPrincipal(token),
  };
  const registry = new AppServerConnectionRegistry();
  registry.addConnection("local", f.local);
  const http = new HttpFetch({ appServerConnectionRegistry: registry, env: {}, desktopOriginator: "codex_desktop",
    prodApiBaseUrl: base, applicationNetwork: {
      assertAllowed(url) { assert.ok([inventory, bundle, settings].some(path => url === base + path)); },
      async fetch(url, init) {
        const path = url.slice(base.length);
        const body = init.body && JSON.parse(init.body);
        f.requests.push({ path, method: init.method, redirect: init.redirect, body, language: init.headers["OAI-Language"] });
        if (path === inventory) return Response.json({ accounts: [f.account] });
        if (path === bundle) return Response.json({ requirements_toml: { enterprise_managed: [{ contents: options.policy ?? "" }] } });
        if (path !== settings) throw new Error("Unexpected URL");
        if (init.method === "PATCH") {
          if (f.onPatch) return f.onPatch(body, init.signal);
          f.document.revision++;
          Object.assign(f.document.preferences, body.preferences);
          for (const { resource, pattern, decision } of body.rule_updates ?? []) {
            f.document.rules[resource] ??= {};
            if (decision == null) delete f.document.rules[resource][pattern];
            else f.document.rules[resource][pattern] = decision;
          }
        }
        return Response.json(f.document);
      },
    } });
  f.inputs = new AccessInputs(registry, f.local, async () => f.context, (path, request) => http.fetchAuthenticatedJson(path, request));
  f.inputs.subscribe(event => f.events.push(event));
  t.after(() => f.inputs.dispose());
  f.read = (force = false) => requestBrowserExtensionSettings(f.inputs, false, { language: "zh-CN", force }, () => f.active);
  f.save = (mutation, expectedRevision = 0, owner = identity) => requestBrowserExtensionSettings(f.inputs, true,
    { language: "zh-CN", mutation, expectedRevision, identity: owner }, () => f.active);
  f.patches = () => f.requests.filter(item => item.method === "PATCH").map(item => item.body);
  return f;
}

test("personal accounts share a one-minute GET, omit the enterprise bundle and patch only explicit changes", async t => {
  const f = fixture(t);
  const [left, right] = await Promise.all([f.read(), f.read()]);
  assert.equal(left.status, "ready");
  assert.deepEqual(left, right);
  assert.deepEqual(left.data.identity, identity);
  assert.equal(left.data.revision, 0);
  assert.equal(left.data.settings.chromeHistoryApprovalMode, "neverAsk");
  assert.equal(left.data.settings.fullCdpAccessEnabled, true);
  assert.deepEqual(left.data.settings.sites, [{ origin, values: {
    origin: "allow", download: "block", upload: "default", webMcp: "default", fullCdp: "default",
  } }]);
  assert.deepEqual(f.requests.map(item => item.path), [inventory, settings]);
  assert.ok(f.requests.every(item => item.language === "zh-CN" && item.redirect === "error"));
  const receipt = await f.save({ ...edit, values: { origin: "default", download: "block", upload: "allow", webMcp: "default" } });
  assert.equal(receipt.status, "ready");
  assert.deepEqual(f.patches(), [{ expected_revision: 0, rule_updates: [
    { resource: "origin", pattern: origin, decision: null }, { resource: "download", pattern: origin, decision: "deny" },
    { resource: "upload", pattern: origin, decision: "allow" },
  ] }]);
  assert.equal(receipt.data.revision, 1);
  assert.deepEqual(await f.read(), receipt);
  assert.equal(f.requests.length, 3);
  assert.equal((await f.save(setHistory, 0)).httpStatus, 409);
  assert.equal((await f.save(setHistory, 1)).data.settings.chromeHistoryApprovalMode, "disabled");
  assert.deepEqual(f.patches()[1], { expected_revision: 1, preferences: { history_approval_mode: "disabled" } });
  assert.equal((await f.save({ operation: "remove", origin }, 2)).data.settings.sites.length, 0);
  assert.deepEqual(f.patches()[2].rule_updates.map(item => item.resource), ["download", "upload"]);
  assert.deepEqual(f.document.rules.full_cdp, { [origin]: "deny" });
  assert.deepEqual(f.events, Array(3).fill({ type: "browser-settings" }));
  await f.read(true);
  assert.deepEqual(f.requests.slice(-2).map(item => item.path), [inventory, settings]);
});

test("managed policy denies disabled controls, site grants and non-overridable defaults in the native owner", async t => {
  const f = fixture(t, { account: { structure: "workspace", plan_type: "enterprise" },
    policy: "[browser_use]\nallow_history_access=false\nallow_webmcp=false\nallow_global_persistent_approval=false\n"
      + "[features]\nbrowser_use_full_cdp_access=false\n[permissions.network]\ndenied_domains=['example.test']" });
  const result = await f.read();
  assert.equal(result.status, "ready");
  assert.deepEqual(f.requests.map(item => item.path), [inventory, bundle, settings]);
  assert.deepEqual(result.data.settings.extension, { history: false, tools: false, autoApprove: false, autoApproveHistory: false });
  assert.equal(result.data.settings.chromeHistoryApprovalMode, "disabled");
  assert.equal(result.data.settings.fullCdpAccessEnabled, false);
  for (const change of [setHistory, { operation: "preferences", fullCdpAccessEnabled: true },
    { operation: "default", resource: "origin", value: "allow" }, { operation: "preferences", webMcpEnabled: true },
    { ...edit, values: { origin: "allow" } }]) assert.equal((await f.save(change)).status, "error");
  assert.deepEqual(f.patches(), []);
  assert.equal((await f.save({ operation: "default", resource: "origin", value: "ask" })).status, "ready");
  assert.deepEqual(f.patches(), [{ expected_revision: 0, preferences: { approval_mode: "always_ask" } }]);
});

test("unavailable account, invalid configuration and unsupported fields cannot turn into implicit grants", async t => {
  const bad = fixture(t, { account: { structure: "workspace" }, policy: "broken" });
  assert.equal((await bad.read()).status, "error");
  assert.deepEqual(bad.requests.map(item => item.path), [inventory, bundle]);
  const f = fixture(t);
  assert.equal((await f.save(setHistory)).httpStatus, 409);
  assert.equal((await f.read()).status, "ready");
  for (const mutation of [edit, { ...edit, values: { fullCdp: "allow" } }, { ...edit, values: { origin: "ask" } },
    { ...edit, origin: "bad url" }, { ...edit, origin: "a".repeat(4097) },
    { operation: "preferences", iabHistoryApprovalMode: "neverAsk" },
    { operation: "preferences", chromeHistoryApprovalMode: "neverAsk", fullCdpAccessEnabled: true },
    { operation: "default", resource: "origin", value: "block" }, { operation: "default", resource: "constructor", value: "allow" },
  ]) assert.equal((await f.save(mutation)).status, "error");
  assert.equal((await f.save(setHistory, 0, { ...identity, userId: "changed" })).status, "unavailable");
  assert.equal((await f.save(setHistory, 0, { ...identity, accountId: "changed" })).status, "unavailable");
  f.context = { ...f.context, identity: { kind: "execution-storage", authMode: "apikey" } };
  assert.equal((await f.save(setHistory)).status, "unavailable");
  assert.deepEqual(f.patches(), []);
});

test("an interrupted or superseded PATCH cannot retry itself, leak an upstream error or populate the next account", async t => {
  for (const status of [401, 409, 422]) {
    const f = fixture(t);
    await f.read();
    f.onPatch = () => Response.json({ message: "private response" }, { status });
    const receipt = await f.save(setHistory);
    assert.equal(receipt.httpStatus, status);
    assert.doesNotMatch(JSON.stringify(receipt), /private response/);
    assert.equal((await f.save(setHistory)).httpStatus, 409);
    assert.equal(f.patches().length, 1);
    f.document.revision++;
    assert.equal((await f.read()).data.revision, 1);
    f.onPatch = null;
    assert.equal((await f.save(setHistory, 1)).status, "ready");
  }
});

test("a concurrent submission cannot run twice, and logout retires the in-flight result", async t => {
  const f = fixture(t);
  await f.read();
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  f.onPatch = (_body, signal) => { started.resolve(signal); return pending.promise; };
  const first = f.save(setHistory);
  const signal = await started.promise;
  assert.equal((await f.save(setHistory)).httpStatus, 409);
  assert.equal(f.patches().length, 1);
  f.inputs.invalidateOwner();
  assert.equal(signal.aborted, true);
  pending.resolve(Response.json({ ...initial, revision: 12 }));
  assert.equal((await first).status, "unavailable");
  assert.deepEqual(f.events, [{ type: "identity" }]);
  assert.equal((await f.read()).data.revision, 0);
});

test("a detached window at dispatch cannot save on behalf of its successor", async t => {
  const f = fixture(t);
  await f.read();
  const auth = f.local.getBackendRequestAuth;
  f.local.getBackendRequestAuth = async () => { f.active = false; return auth(); };
  assert.equal((await f.save(setHistory)).status, "unavailable");
  assert.equal(f.patches().length, 0);
});

test("extension-only switches and a valid bare site are scoped to the current cloud revision", async t => {
  const f = fixture(t, { account: { structure: "workspace", plan_type: "enterprise" } });
  assert.equal((await f.read()).data.settings.extension.tools, true);
  const writes = [
    { operation: "preferences", webMcpEnabled: false },
    { operation: "preferences", fullCdpAccessEnabled: false },
    { operation: "default", resource: "upload", value: "allow" },
    { operation: "site", origin: "*.example.test", values: { webMcp: "allow" } },
  ];
  for (const [revision, mutation] of writes.entries()) assert.equal((await f.save(mutation, revision)).status, "ready");
  assert.deepEqual(f.patches(), [
    { expected_revision: 0, preferences: { webmcp_enabled: false } },
    { expected_revision: 1, preferences: { full_cdp_access_enabled: false } },
    { expected_revision: 2, preferences: { upload_approval_mode: "never_ask" } },
    { expected_revision: 3, rule_updates: [{ resource: "webmcp", pattern: "*.example.test", decision: "allow" }] },
  ]);
});

test("inactive and unauthenticated accounts never reach the extension API", async t => {
  for (const account of [{ is_deactivated: true }, { can_access_with_session: false }, { id: "other-owner" }]) {
    const f = fixture(t, { account });
    assert.equal((await f.read()).status, "unavailable");
    assert.deepEqual(f.requests.map(item => item.path), [inventory]);
  }
  const f = fixture(t);
  f.local.getRequestAuthenticatedPrincipal = async () => null;
  assert.equal((await f.read()).status, "unavailable");
  assert.deepEqual(f.requests, []);
});

test("reject malformed snapshots and discard invalid save receipts before a clean reload", async t => {
  const f = fixture(t);
  f.document.preferences.history_approval_mode = "silently-allow";
  assert.equal((await f.read()).status, "error");
  f.document = structuredClone(initial);
  assert.equal((await f.read()).status, "ready");
  f.onPatch = () => Response.json({ ...initial, revision: null, extra: "private data" });
  const failed = await f.save(setHistory);
  assert.equal(failed.status, "error");
  assert.doesNotMatch(JSON.stringify(failed), /private data/);
  assert.equal((await f.save(setHistory)).httpStatus, 409);
  assert.equal((await f.read()).data.revision, 0);
});
