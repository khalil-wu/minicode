import { describe, expect, it } from "vitest";
import { createDiffSelectionMatcher, diffCommentHunk, diffCommentPosition, parsePositionedDiff } from "./diff-comment-lines";

describe("Diff comment file coordinates", () => {
  it("selects real reversed and cross-side ranges without selecting omitted file coordinates", () => {
    const matches = createDiffSelectionMatcher(parsePositionedDiff("@@ -100,2 +200,2 @@\n-old one\n-old two\n+new one\n+new two\n@@ -500 +600 @@\n-later\n+changed"));
    const reversed = { start: { side: "right" as const, line: 201 }, end: { side: "right" as const, line: 200 } };
    expect(matches(reversed, { side: "right", line: 200 })).toBe(true);
    expect(matches(reversed, { side: "right", line: 201 })).toBe(true);
    expect(matches(reversed, { side: "left", line: 100 })).toBe(false);
    expect(matches(reversed, { side: "right", line: 300 })).toBe(false);
    const across = { start: { side: "right" as const, line: 200 }, end: { side: "left" as const, line: 101 } };
    expect(matches(across, { side: "left", line: 101 })).toBe(true);
    expect(matches(across, { side: "right", line: 200 })).toBe(true);
    expect(matches(across, { side: "right", line: 201 })).toBe(false);
    expect(matches({ ...across, end: { side: "left", line: 300 } }, { side: "right", line: 200 })).toBe(false);
  });
  it("retains both real counters through no-newline markers between a deletion and addition", () => {
    const lines = parsePositionedDiff("@@ -100 +200 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file");
    expect(lines.find(line => line.kind === "del")?.oldLine).toBe(100);
    expect(lines.find(line => line.kind === "add")?.newLine).toBe(200);
  });
  it("keeps same-side reverse selections sorted and cross-side endpoints in their authored direction", () => {
    expect(diffCommentPosition("a.ts", { start: { side: "right", line: 205 }, end: { side: "right", line: 200 } }))
      .toEqual({ path: "a.ts", side: "right", line: 205, start_line: 200 });
    expect(diffCommentPosition("a.ts", { start: { side: "right", line: 200 }, end: { side: "left", line: 100 } }))
      .toEqual({ path: "a.ts", side: "left", line: 100, start_side: "right", start_line: 200 });
  });
  it("sends selected actual partial hunks with Source CRLF and no invented gap text", () => {
    const patch = "diff --git a/a.ts b/a.ts\n@@ -100 +200 @@ first\n-old\n+new\n@@ -500 +600 @@ second\n-later old\n+later new";
    expect(diffCommentHunk(patch, { path: "a.ts", side: "right", line: 600 }))
      .toBe("@@ -500 +600 @@ second\r\n-later old\r\n+later new");
    expect(diffCommentHunk(patch, { path: "a.ts", side: "right", line: 600, start_side: "left", start_line: 100 }))
      .toBe("@@ -100 +200 @@ first\r\n-old\r\n+new\r\n@@ -500 +600 @@ second\r\n-later old\r\n+later new");
  });
  it("does not manufacture a location or hunk when a stored preview has no source coordinates", () => {
    expect(parsePositionedDiff("-old\n+new").filter(line => line.kind === "add").map(line => line.newLine)).toEqual([undefined]);
    expect(diffCommentHunk("-old\n+new", { path: "a.ts", side: "right", line: 1 })).toBeUndefined();
  });
  it("W6FE1-04: preserves no-newline markers in diffCommentHunk and keeps coordinates accurate across bare empty context lines", () => {
    const markerPatch = "@@ -1,1 +1,1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file";
    expect(diffCommentHunk(markerPatch, { path: "a.ts", side: "right", line: 1 }))
      .toBe("@@ -1,1 +1,1 @@\r\n-old\r\n\\ No newline at end of file\r\n+new\r\n\\ No newline at end of file");

    const bareBlank = parsePositionedDiff("@@ -10,3 +20,3 @@\n line1\n\n-old\n+new");
    expect(bareBlank.find((line) => line.kind === "del")?.oldLine).toBe(12);
    expect(bareBlank.find((line) => line.kind === "add")?.newLine).toBe(22);
  });
  it("W6FE1-05: normalizes reversed cross-side selections into document order when diff lines are supplied", () => {
    const lines = parsePositionedDiff("@@ -100,2 +200,2 @@\n-old one\n-old two\n+new one\n+new two");
    expect(diffCommentPosition("a.ts", { start: { side: "right", line: 201 }, end: { side: "left", line: 100 } }, lines))
      .toEqual({ path: "a.ts", side: "right", line: 201, start_side: "left", start_line: 100 });
  });
});
