"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeDeepLinkTarget } = require("../../deep-link");

test("AUDIT261205-FE-012: review deep links preserve PR identity, left/right side, target line, and comparison metadata", () => {
  assert.deepEqual(
    normalizeDeepLinkTarget(
      "minicode://review?pr=https%3A%2F%2Fgithub.com%2Forg%2Frepo%2Fpull%2F42&path=src%2Fold.ts&line=19&side=left&hostId=ssh-1&account=octocat&baseRevision=base123&headRevision=head456",
    ),
    {
      kind: "review",
      pullRequest: "https://github.com/org/repo/pull/42",
      path: "src/old.ts",
      line: 19,
      side: "left",
      hostId: "ssh-1",
      account: "octocat",
      baseRevision: "base123",
      headRevision: "head456",
    },
  );

  // Codex parity (yJ85): PR review link with path + line defaults side to "right" when omitted.
  assert.deepEqual(
    normalizeDeepLinkTarget(
      "codex://review?pr=https%3A%2F%2Fgithub.com%2Forg%2Frepo%2Fpull%2F42&path=src%2Fapp.ts&line=7",
    ),
    {
      kind: "review",
      pullRequest: "https://github.com/org/repo/pull/42",
      path: "src/app.ts",
      line: 7,
      side: "right",
    },
  );

  // GitLab merge request deep link.
  assert.deepEqual(
    normalizeDeepLinkTarget(
      "minicode://review?pullRequest=https%3A%2F%2Fgitlab.example.com%2Fgroup%2Fsub%2Frepo%2F-%2Fmerge_requests%2F17&path=lib%2Fx.py&line=12&side=right",
    ),
    {
      kind: "review",
      pullRequest: "https://gitlab.example.com/group/sub/repo/-/merge_requests/17",
      path: "lib/x.py",
      line: 12,
      side: "right",
    },
  );

  // PR-only review link retains exact compact shape.
  assert.deepEqual(
    normalizeDeepLinkTarget("minicode://review?pr=https://github.com/org/repo/pull/12"),
    {
      kind: "review",
      pullRequest: "https://github.com/org/repo/pull/12",
    },
  );

  // Local review link with explicit diffFilter keeps side separate from staging filter.
  assert.deepEqual(
    normalizeDeepLinkTarget("minicode://review?path=src/app.ts&line=42&side=left&diffFilter=branch"),
    {
      kind: "review",
      path: "src/app.ts",
      line: 42,
      side: "left",
      diffFilter: "branch",
    },
  );

  // Object form validates and defaults side for PR file:line targets.
  assert.deepEqual(
    normalizeDeepLinkTarget({
      kind: "review",
      pullRequest: "https://github.com/org/repo/pull/99",
      path: "src/index.ts",
      line: 88,
    }),
    {
      kind: "review",
      pullRequest: "https://github.com/org/repo/pull/99",
      path: "src/index.ts",
      line: 88,
      side: "right",
    },
  );
});

test("AUDIT261205-FE-012: review deep links reject malformed PR URLs, invalid sides, non-positive lines, and unknown/conflicting params", () => {
  assert.equal(normalizeDeepLinkTarget("minicode://review?pr=javascript:alert(1)"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://review?pr=https://example.com/not-a-pr"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://review?path=src/a.ts&line=10&side=staged"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://review?path=src/a.ts&line=0&side=left"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://review?path=src/a.ts&line=-3&side=left"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://review?path=&line=10&side=left"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://review?path=src/a.ts&diffFilter=invalid"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://review?pr=https://github.com/o/r/pull/1&pullRequest=https://github.com/o/r/pull/2"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://review/extra?path=src/a.ts"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://review?path=src/a.ts&evil=1"), null);
  assert.equal(normalizeDeepLinkTarget({ kind: "review", pullRequest: "https://example.com/nope", path: "a.ts", line: 1 }), null);
  assert.equal(normalizeDeepLinkTarget({ kind: "review", path: "a.ts", line: 1, side: "staged" }), null);
});
