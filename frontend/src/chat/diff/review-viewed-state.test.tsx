// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildReviewViewedScopeKey,
  diffFileViewedSignature,
  useReviewViewed,
  type ReviewViewedFile,
} from "./review-viewed-state";

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("review-viewed-state (AUDIT261205-FE-011)", () => {
  it("builds stable scope keys independent of transient refresh/version counters", () => {
    const first = buildReviewViewedScopeKey({
      hostId: "local",
      owner: "files:draft-1",
      scope: "git",
      source: "branch",
      baseBranch: "main",
    });
    const second = buildReviewViewedScopeKey({
      hostId: "local",
      owner: "files:draft-1",
      scope: "git",
      source: "branch",
      baseBranch: "main",
      commitSha: undefined,
      targetId: undefined,
    });
    const differentBranch = buildReviewViewedScopeKey({
      hostId: "local",
      owner: "files:draft-1",
      scope: "git",
      source: "branch",
      baseBranch: "release",
    });
    const differentHost = buildReviewViewedScopeKey({
      hostId: "ssh-prod",
      owner: "files:draft-1",
      scope: "git",
      source: "branch",
      baseBranch: "main",
    });

    expect(first).toBe(second);
    expect(first).not.toBe(differentBranch);
    expect(first).not.toBe(differentHost);
  });

  it("invalidates viewed signature on real revision, oid, rename, or patch changes", () => {
    const base: ReviewViewedFile = {
      path: "src/app.ts",
      status: "M",
      additions: 1,
      deletions: 1,
      patch: "@@ -1 +1 @@\n-a\n+b\n",
      revision: "branch:M:100644:aaa:100644:bbb",
      oldOid: "aaa",
      newOid: "bbb",
    };

    expect(diffFileViewedSignature(base)).toBe(diffFileViewedSignature({ ...base }));
    expect(diffFileViewedSignature(base)).not.toBe(diffFileViewedSignature({ ...base, revision: "branch:M:100644:aaa:100644:ccc" }));
    expect(diffFileViewedSignature(base)).not.toBe(diffFileViewedSignature({ ...base, newOid: "ccc" }));
    expect(diffFileViewedSignature(base)).not.toBe(diffFileViewedSignature({ ...base, oldPath: "src/legacy.ts" }));
    expect(diffFileViewedSignature(base)).not.toBe(diffFileViewedSignature({ ...base, patch: "@@ -1 +1 @@\n-a\n+c\n" }));
  });

  it("retains viewed progress across empty loading cycles and unchanged refreshes, and invalidates only changed files", () => {
    const scopeKey = buildReviewViewedScopeKey({
      hostId: "local",
      owner: "files:standalone",
      scope: "git",
      source: "branch",
      baseBranch: "main",
    });
    const initialFiles: ReviewViewedFile[] = [
      { path: "src/a.ts", status: "M", additions: 1, deletions: 0, patch: "+a1", revision: "rev-a-1" },
      { path: "src/b.ts", status: "M", additions: 1, deletions: 0, patch: "+b1", revision: "rev-b-1" },
    ];

    const { result, rerender } = renderHook(
      ({ files }) => useReviewViewed(scopeKey, files),
      { initialProps: { files: initialFiles } },
    );

    act(() => {
      expect(result.current.toggleViewed("src/a.ts")).toBe(true);
      expect(result.current.toggleViewed("src\\b.ts")).toBe(true);
    });
    expect(result.current.viewedCount).toBe(2);
    expect(result.current.isViewed("src/a.ts")).toBe(true);
    expect(result.current.isViewed("src/b.ts")).toBe(true);

    // Transient loading state (empty files array) must not wipe persisted viewed state.
    rerender({ files: [] });
    expect(result.current.viewedCount).toBe(0);

    // Refresh completes with unchanged files -> full viewed progress restored.
    rerender({ files: initialFiles.map((file) => ({ ...file })) });
    expect(result.current.viewedCount).toBe(2);
    expect(result.current.isViewed("src/a.ts")).toBe(true);
    expect(result.current.isViewed("src/b.ts")).toBe(true);

    // Only src/a.ts changes revision -> src/a.ts invalidates, unchanged src/b.ts remains viewed.
    rerender({
      files: [
        { path: "src/a.ts", status: "M", additions: 1, deletions: 0, patch: "+a1", revision: "rev-a-2" },
        { path: "src/b.ts", status: "M", additions: 1, deletions: 0, patch: "+b1", revision: "rev-b-1" },
      ],
    });
    expect(result.current.viewedCount).toBe(1);
    expect(result.current.isViewed("src/a.ts")).toBe(false);
    expect(result.current.isViewed("src/b.ts")).toBe(true);
  });
});
