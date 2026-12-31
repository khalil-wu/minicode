"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { normalizeDeepLinkTarget } = require("../../deep-link.js");

test("minicode:// onboarding deep links resolve to onboarding steps", () => {
  assert.deepEqual(normalizeDeepLinkTarget("minicode://welcome"), { kind: "onboarding", step: "welcome" });
  assert.deepEqual(normalizeDeepLinkTarget("minicode://select-workspace"), { kind: "onboarding", step: "select-workspace" });
  assert.deepEqual(normalizeDeepLinkTarget("minicode://first-run"), { kind: "onboarding", step: "first-run" });
  assert.deepEqual(normalizeDeepLinkTarget("codex://onboarding"), { kind: "onboarding", step: "welcome" });
  assert.deepEqual(normalizeDeepLinkTarget("minicode://onboarding/select-workspace"), { kind: "onboarding", step: "select-workspace" });
  assert.deepEqual(normalizeDeepLinkTarget("minicode://onboarding/select-project"), { kind: "onboarding", step: "select-workspace" });
  assert.deepEqual(normalizeDeepLinkTarget("minicode://onboarding?step=first-run"), { kind: "onboarding", step: "first-run" });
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
