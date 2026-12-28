import { describe, expect, it } from "vitest";
import { createChangedFileMatcher, createNativeTextMatcher } from "./native-text-matcher";

describe("Native Settings text policy", () => {
  it("retains native uppercase scoring while Changes keeps its normalized query", () => {
    const settings = createNativeTextMatcher("A");
    const changes = createChangedFileMatcher("A");
    expect(["A", "a"].map(settings)).toEqual([110529, 110019]);
    expect(["A", "a"].map(changes)).toEqual([110019, 110039]);
  });

  it("uses the Settings word boundaries after digits without changing Changes matching", () => {
    expect(createNativeTextMatcher("AB")("A1Bar")).toBeGreaterThan(0);
    expect(createChangedFileMatcher("AB")("A1Bar")).toBe(0);
  });

  it("preserves native empty-query, Chinese, path and long-pattern behavior", () => {
    expect(createNativeTextMatcher(" \t\n ")("anything")).toBe(0);
    expect(createNativeTextMatcher("字号")("界面字号")).toBeGreaterThan(0);
    const path = createNativeTextMatcher("src/file");
    expect(path("src/file.ts")).toBe(path("src\\file.ts"));
    expect(path("file.ts")).toBeGreaterThan(0);
    const pattern = "a".repeat(100);
    expect(createNativeTextMatcher(pattern)(`prefix${pattern}`)).toBeGreaterThan(0);
    expect(createNativeTextMatcher(pattern)("a".repeat(99))).toBe(0);
  });
});
