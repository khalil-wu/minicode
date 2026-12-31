"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { normalizeDeepLinkTarget } = require("../../deep-link.js");
const {
  collectPendingRelaunchOpenEvents, consumeRelaunchOpenEvents, normalizeExternalOpenUrl, serializeRelaunchOpenEvents,
} = require("../../platform-resilience.js");

test("minicode:// onboarding deep links resolve to onboarding steps", () => {
  assert.deepEqual(normalizeDeepLinkTarget("minicode://welcome"), { kind: "onboarding", step: "welcome" });
  assert.deepEqual(normalizeDeepLinkTarget("minicode://select-workspace"), { kind: "onboarding", step: "select-workspace" });
  assert.deepEqual(normalizeDeepLinkTarget("minicode://first-run"), { kind: "onboarding", step: "first-run" });
  assert.deepEqual(normalizeDeepLinkTarget("codex://onboarding"), { kind: "onboarding", step: "welcome" });
  assert.deepEqual(normalizeDeepLinkTarget("minicode://onboarding/select-workspace"), { kind: "onboarding", step: "select-workspace" });
  assert.deepEqual(normalizeDeepLinkTarget("minicode://onboarding/select-project"), { kind: "onboarding", step: "select-workspace" });
  assert.deepEqual(normalizeDeepLinkTarget("minicode://onboarding?step=select-project"), { kind: "onboarding", step: "select-workspace" });
  assert.deepEqual(normalizeDeepLinkTarget("minicode://onboarding?step=select-workspace"), { kind: "onboarding", step: "select-workspace" });
  assert.deepEqual(normalizeDeepLinkTarget("minicode://onboarding?step=first-run"), { kind: "onboarding", step: "first-run" });
});

test("macOS open-url and relaunch preserve each canonical MiniCode onboarding step through dispatch", () => {
  const entries = [
    ["minicode://welcome", "welcome"],
    ["minicode://select-workspace", "select-workspace"],
    ["minicode://onboarding/select-project", "select-workspace"],
    ["minicode://onboarding?step=first-run", "first-run"],
  ].map(([rawUrl, step]) => {
    const target = normalizeExternalOpenUrl(rawUrl, normalizeDeepLinkTarget);
    assert.deepEqual(normalizeDeepLinkTarget(target), { kind: "onboarding", step });
    return { rawUrl, target };
  });
  const env = {};
  assert.equal(serializeRelaunchOpenEvents(collectPendingRelaunchOpenEvents(entries), env), true);
  const replayed = consumeRelaunchOpenEvents(env).urls.map(url =>
    normalizeDeepLinkTarget(normalizeExternalOpenUrl(url, normalizeDeepLinkTarget)));
  assert.deepEqual(replayed, entries.map(entry => entry.target));
  assert.deepEqual(consumeRelaunchOpenEvents(env).urls, []);
  assert.equal(normalizeExternalOpenUrl("codex://select-workspace", normalizeDeepLinkTarget), null);
});

test("already parsed onboarding targets must have exactly a kind and canonical step", () => {
  const valid = { kind: "onboarding", step: "select-workspace" };
  for (const target of [
    { kind: "onboarding" },
    { ...valid, step: "select-project" },
    { ...valid, step: "SELECT-WORKSPACE" },
    { ...valid, step: ["select-workspace"] },
    { ...valid, path: "/work" },
    Object.create(valid),
    Object.assign([], valid),
  ]) {
    assert.equal(normalizeDeepLinkTarget(target), null);
  }
});

test("Codex project picker aliases do not replace the active workspace", () => {
  assert.equal(normalizeDeepLinkTarget("codex://select-workspace"), null);
  assert.equal(normalizeDeepLinkTarget("codex://onboarding/select-project"), null);
  assert.equal(normalizeDeepLinkTarget("codex://onboarding/select-workspace"), null);
  assert.equal(normalizeDeepLinkTarget("codex://onboarding?step=select-project"), null);
  assert.equal(normalizeDeepLinkTarget("codex://onboarding?step=select-workspace"), null);
  assert.equal(normalizeDeepLinkTarget("CODEX://SELECT-WORKSPACE/"), null);
  assert.equal(normalizeDeepLinkTarget("codex://onboarding/%73elect-project"), null);
});

test("onboarding deep links fail closed on unknown steps, extra segments, params or hashes", () => {
  assert.equal(normalizeDeepLinkTarget("minicode://onboarding/unknown"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://onboarding?step=unknown"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://onboarding/a/b"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://welcome/extra"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://welcome?step=select-workspace"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://welcome?other=1"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://welcome#section"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://welcome?step=welcome&step=first-run"), null);
});
