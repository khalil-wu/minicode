/* @vitest-environment jsdom */
import { beforeEach, describe, expect, it } from "vitest";
import { fileContentSearchDisplay, fileContentSearchHistoryKey, useFileContentSearchHistory,
  type FileContentSearchDisplay, type FileContentSearchResult } from "./file-content-search-state";

beforeEach(() => { localStorage.clear(); useFileContentSearchHistory.setState({ groups: [] }); });
const empty: FileContentSearchResult = { matches: [], loading: false, limited: false, error: null };
const result: FileContentSearchResult = { ...empty, matches: [{ path: "/root/a.ts", root: "/root", relativePath: "a.ts",
  line: 1, column: 1, preview: "needle", matchRanges: [{ start: 0, end: 6 }] }] };

describe("native file search history", () => {
  it("retains authored queries and the current mask while bounded history moves reused values to the front", () => {
    const key = fileContentSearchHistoryKey("source", ["/project"]);
    const remember = useFileContentSearchHistory.getState().remember;
    for (let index = 0; index < 40; index++) remember(key, `query ${index}`, ` *.type${index} `, true);
    remember(key, "query 20", " *.type20 ", false);
    let group = useFileContentSearchHistory.getState().groups[0];
    expect(group.queries).toHaveLength(30); expect(group.masks).toHaveLength(20);
    expect(group.queries[0]).toBe("query 20"); expect(group.fileMask).toBe(" *.type20 ");
    expect(group.masks[0]).toBe("*.type39");
    remember(key, "  authored query  ", " *.type20 ", true);
    remember(key, "   ", " ", true);
    group = useFileContentSearchHistory.getState().groups[0];
    expect(group.queries[0]).toBe("  authored query  "); expect(group.masks[0]).toBe("*.type20");
    expect(group.queries).not.toContain("   "); expect(group.masks).not.toContain("");
  });

  it("isolates histories by the host and project roots, caps groups and restores the persisted history", async () => {
    const remember = useFileContentSearchHistory.getState().remember;
    for (let index = 0; index < 25; index++) remember(fileContentSearchHistoryKey(`host${index}`, ["/project"]), `query${index}`, "*.ts", true);
    expect(useFileContentSearchHistory.getState().groups).toHaveLength(20);
    const key = fileContentSearchHistoryKey("source", ["/project", "/docs"]);
    remember(key, "source query", "*.md", true);
    remember(fileContentSearchHistoryKey("local", ["/project", "/docs"]), "local query", "*.txt", true);
    const persisted = localStorage.getItem("files-content-search-history")!;
    useFileContentSearchHistory.setState({ groups: [] });
    localStorage.setItem("files-content-search-history", persisted);
    await useFileContentSearchHistory.persist.rehydrate();
    expect(useFileContentSearchHistory.getState().groups.find(group => group.key === key)).toMatchObject({ queries: ["source query"], fileMask: "*.md" });
    expect(useFileContentSearchHistory.getState().groups[0].queries).toEqual(["local query"]);
  });
});

describe("finished rows while a native search refreshes", () => {
  it("retains finished results during the same-root refresh until that request completes", () => {
    const previous: FileContentSearchDisplay = { key: "source/root", query: "needle", requestKey: "first", result, refreshing: false };
    const loading = { ...empty, loading: true };
    const refreshing = fileContentSearchDisplay(previous, { key: previous.key, query: "next", requestKey: "second", result: loading });
    expect(refreshing.result).toBe(result); expect(refreshing.refreshing).toBe(true);
    const partial = fileContentSearchDisplay(refreshing, { key: previous.key, query: "next", requestKey: "second", result: { ...result, loading: true } });
    expect(partial.result).toBe(result); expect(partial.refreshing).toBe(true);
    const completed = fileContentSearchDisplay(partial, { key: previous.key, query: "next", requestKey: "second", result: empty });
    expect(completed.result).toBe(empty); expect(completed.refreshing).toBe(false);
  });

  it("clears rows on a changed host/root scope, an invalid query and an actual completed error", () => {
    const previous: FileContentSearchDisplay = { key: "source/root", query: "needle", requestKey: "first", result, refreshing: false };
    const loading = { ...empty, loading: true };
    expect(fileContentSearchDisplay(previous, { key: "other/root", query: "needle", requestKey: "first", result: loading }).result).toBe(loading);
    expect(fileContentSearchDisplay(previous, { key: previous.key, query: "", requestKey: "invalid", result: empty }).result).toBe(empty);
    const rejected = { ...empty, error: "search-failed" as const };
    expect(fileContentSearchDisplay(previous, { key: previous.key, query: "next", requestKey: "rejected", result: rejected }).result).toBe(rejected);
  });
});
