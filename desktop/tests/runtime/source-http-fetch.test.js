"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { HttpFetch, DesktopFetchTransportError, errorCode, attachBearer } = require("../../source-http-fetch");
const { AuthenticatedFetchError } = require("../../source-access-inputs");
const { AppServerConnectionRegistry, tokenPrincipal } = require("../../source-app-server-auth");
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const token = (claims = {}) => `test.${Buffer.from(JSON.stringify({ exp: 9999999999, "https://api.openai.com/auth": { chatgpt_account_id: "source-account", user_id: "source-user", ...claims } })).toString("base64url")}.fixture`;
function fixture(fetch = async () => Response.json({ owned: true })) {
  const value = token(), controller = new AbortController(), calls = [], reads = [], policies = [];
  const auth = { token: value, routing: { kind: "workspace", workspace: { backendOrigin: "https://gov.chatgpt.com", chatgptAccountId: "source-account", accountRoutingOverride: "us_cr" } }, signal: controller.signal };
  const local = { getCachedAuthToken: () => value, getAuthToken: async ({ refreshToken }) => { reads.push(refreshToken); return value; }, getBackendRequestAuth: async () => auth, getCachedAuthenticatedPrincipal: () => tokenPrincipal(value), getRequestAuthenticatedPrincipal: async () => tokenPrincipal(value) };
  const registry = new AppServerConnectionRegistry(); registry.addConnection("local", local);
  const http = new HttpFetch({ appServerConnectionRegistry: registry, applicationNetwork: { assertAllowed: url => policies.push(url), fetch: async (url, options) => { calls.push({ url, options }); return fetch(url, options); } }, desktopOriginator: "codex_desktop", devApiBaseUrl: "http://localhost:8000/api", prodApiBaseUrl: "https://chatgpt.com/backend-api", env: {}, chromeVersion: "150.0.0.0" });
  const options = () => ({ signal: new AbortController().signal, requestProfile: { kind: "codex", language: "zh-CN" } });
  return { http, local, registry, controller, calls, reads, policies, value, auth, options };
}

test("authenticated JSON attaches exact native profile, routing, headers and workspace redirect ownership", async () => {
  const f = fixture(); let dispatched = 0;
  assert.deepEqual(await f.http.fetchAuthenticatedJson("/wham/accounts/check?locale=zh", { ...f.options(), surface: "plugins", headers: { "X-OpenAI-Account-Routing-Override": "unowned", "X-OpenAI-Attach-Integrity-State": "unowned" }, onDispatch: () => { dispatched += 1; } }), { owned: true });
  const { url, options } = f.calls[0];
  assert.equal(url, "https://gov.chatgpt.com/backend-api/wham/accounts/check?locale=zh");
  assert.equal(options.method, "GET"); assert.equal(options.redirect, "error"); assert.equal(options.credentials, "same-origin");
  assert.equal(options.headers.Authorization, `Bearer ${f.value}`);
  assert.equal(options.headers["ChatGPT-Account-Id"], "source-account");
  assert.equal(options.headers["OAI-Language"], "zh-CN"); assert.equal(options.headers.originator, "codex_desktop");
  assert.equal(options.headers["X-Codex-Surface"], "plugins"); assert.equal(options.headers["X-OpenAI-Account-Routing-Override"], "us_cr");
  for (const key of ["Content-Type", "X-OpenAI-Attach-Auth", "X-OpenAI-Attach-Integrity-State"]) assert.equal(options.headers[key], undefined);
  assert.deepEqual(f.reads, []); assert.equal(dispatched, 1);
  assert.equal(options.headers["sec-ch-ua"], '"Chromium";v="150"');
  await f.http.fetchAuthenticatedJson("/accounts/a/settings", { ...f.options(), method: "POST", body: { beta_settings: {} } });
  assert.equal(f.calls[1].options.body, '{"beta_settings":{}}');
  assert.equal(f.calls[1].options.headers["Content-Type"], "application/json");
});

test("source base URL conversion and auth allowlist preserve localhost port and OpenAI subdomain boundaries", async () => {
  const f = fixture();
  assert.equal(f.http.ensureAbsoluteUrl("public-api/test"), "https://chatgpt.com/public-api/test");
  f.http.options.env = { CODEX_API_ENDPOINT: "localhost" };
  assert.equal(f.http.ensureAbsoluteUrl("public-api/test"), "http://localhost:8000/public/test");
  f.http.options.env = { CODEX_API_BASE_URL: "https://custom.openai.com/api///" };
  assert.equal(f.http.ensureAbsoluteUrl("/wham/test"), "https://custom.openai.com/api/wham/test");
  for (const [url, expected] of [["http://localhost:8000/api", true], ["http://localhost:8001/api", false], ["http://127.0.0.1:8000/api", false], ["https://status.openai.com", false], ["https://x.openai.com", true], ["https://ab.chatgpt.com", false], ["https://x.chatgpt.com", true], ["https://openai.com.evil.test", false], ["data:application/json,{}", false]]) assert.equal(f.http.isDesktopAuthAllowedUrl(url), expected, url);
  await assert.rejects(f.http.fetchAuthenticatedJson("https://external.test/secret", f.options()), error => error instanceof DesktopFetchTransportError && error.status === 400);
  assert.equal(f.calls.length, 0);
});

test("expected account mismatch rejects before dispatch and private expected-account header is consumed", async () => {
  const f = fixture();
  await assert.rejects(f.http.fetchAuthenticatedJson("/wham/accounts/check", { ...f.options(), headers: { "X-OpenAI-Expected-Account-Id": "other-account" } }), error => error.status === 409 && error.errorCode === "account_changed");
  assert.equal(f.calls.length, 0);
  await f.http.fetchAuthenticatedJson("/wham/accounts/check", { ...f.options(), headers: { "X-OpenAI-Expected-Account-Id": "source-account" } });
  assert.equal(f.calls[0].options.headers["X-OpenAI-Expected-Account-Id"], undefined);
});

test("401 refresh retries exactly once for the same owner, and changed principal retires before the retry is sent", async () => {
  for (const changed of [false, true]) {
    const f = fixture(async () => Response.json({ error: { code: "login_required" } }, { status: 401 }));
    f.local.getAuthToken = async () => { f.reads.push(true); return token(changed ? { user_id: "replacement-user" } : {}); };
    if (changed) await assert.rejects(f.http.fetchAuthenticatedJson("/wham/accounts/check", f.options()), { name: "AbortError" });
    else await assert.rejects(f.http.fetchAuthenticatedJson("/wham/accounts/check", f.options()), error => error instanceof AuthenticatedFetchError && error.status === 401 && error.errorCode === "login_required");
    assert.deepEqual(f.reads, [true]); assert.equal(f.calls.length, changed ? 1 : 2);
  }
});

test("native workspace IP, explicit never retry and POST form-fill suppress native auth refresh", async () => {
  const cases = [{ ip: true, path: "/wham/accounts/check", method: "GET" }, { retry: "never", path: "/wham/accounts/check", method: "GET" }, { path: "/flora/browser/form-fill", method: "POST" }];
  for (const entry of cases) {
    const f = fixture(async () => Response.json({ error: { code: entry.ip ? "validate_whitelist_failed" : "login_required", message: "fixture" } }, { status: 401 }));
    const result = await f.http.performDesktopFetch({ resolvedUrl: f.http.ensureAbsoluteUrl(entry.path), method: entry.method, retry: entry.retry, signal: new AbortController().signal, headers: { "X-OpenAI-Attach-Auth": "1" } });
    assert.equal(result.response.status, 401); assert.equal(f.calls.length, 1); assert.deepEqual(f.reads, []);
    if (entry.ip) assert.deepEqual(result.workspaceIpAuthorizationError, { errorCode: "ip_not_authorized", message: "fixture" });
  }
  const f = fixture(async () => Response.json({ error: { code: "login_required" } }, { status: 401 }));
  // Native fetchAuthenticatedResponse does not forward a retry property.
  await assert.rejects(f.http.fetchAuthenticatedJson("/wham/accounts/check", { ...f.options(), retry: "never" }));
  assert.equal(f.calls.length, 2);
});

test("expected principal is re-read from current registry owner after an asynchronous native auth load", async () => {
  const waiting = deferred(), f = fixture();
  f.local.getCachedAuthToken = () => undefined;
  f.local.getAuthToken = () => waiting.promise;
  const request = f.http.fetchAuthenticatedJson("/wham/accounts/check", { ...f.options(), expectedPrincipal: tokenPrincipal(f.value) });
  await new Promise(resolve => setImmediate(resolve));
  const replacement = { ...f.local, getCachedAuthenticatedPrincipal: () => tokenPrincipal(token({ user_id: "replacement-user" })) };
  f.registry.addConnection("local", replacement);
  waiting.resolve(f.value);
  await assert.rejects(request, { name: "AbortError" });
  assert.equal(f.calls.length, 0);
});

test("auth owner retirement during JSON or stream read cannot publish the response", async () => {
  const waiting = deferred(), f = fixture(async () => { await waiting.promise; return Response.json({ stale: true }); });
  const request = f.http.fetchAuthenticatedJson("/wham/accounts/check", f.options());
  await new Promise(resolve => setImmediate(resolve));
  f.controller.abort(new DOMException("Authenticated workspace changed", "AbortError")); waiting.resolve();
  await assert.rejects(request, { name: "AbortError" });
  const streamFixture = fixture(async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"stale":')); } })));
  const response = await streamFixture.http.fetchAuthenticatedResponse("/wham/accounts/check", streamFixture.options());
  const read = response.response.text();
  const retired = assert.rejects(read, { name: "AbortError" });
  streamFixture.controller.abort(new DOMException("Authenticated workspace changed", "AbortError")); await retired;
});

test("exact source error schemas preserve nested envelope precedence and reject malformed FedRAMP claims", () => {
  assert.equal(errorCode('{"extra":{"code":"extra"},"error_code":"root"}'), "extra");
  for (const envelope of [value => value, value => ({ extra: value }), value => ({ error: value }), value => ({ detail: value }), value => ({ detail: { error: value } }), value => ({ error: { error: value } })]) assert.equal(errorCode(JSON.stringify(envelope({ error_code: "preferred", file_parse_error_code: "other", code: "last" }))), "preferred");
  for (const value of [null, "not JSON", '{"code":""}', '{"error":{"code":2}}']) assert.equal(errorCode(value), undefined);
  const headers = { "X-OpenAI-Fedramp": "unowned" };
  attachBearer(headers, token({ chatgpt_account_is_fedramp: true })); assert.equal(headers["X-OpenAI-Fedramp"], "true");
  attachBearer(headers, token()); assert.equal(headers["X-OpenAI-Fedramp"], undefined);
  assert.throws(() => attachBearer({}, token({ chatgpt_account_is_fedramp: "true" })), /Invalid ChatGPT FedRAMP/);
});

test("native desktop profile preserves capability unavailable instead of inventing device authentication", async () => {
  const f = fixture();
  await assert.rejects(f.http.fetchAuthenticatedJson("/accounts/source/settings", { ...f.options(), requestProfile: { kind: "chatgpt-native", language: "en", deviceId: "captured-device" } }), /Desktop surface authentication owner is unavailable/);
  assert.equal(f.calls.length, 0);
});
