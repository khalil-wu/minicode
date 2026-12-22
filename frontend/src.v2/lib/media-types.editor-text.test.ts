import { describe, expect, it } from "vitest";
import { isPreviewableMediaPath, isTextMediaType, mediaTypeForPath } from "./media-types";

describe("shared known text filename classification for editor entry points", () => {
  it.each([
    "astro", "bash", "php", "svelte", "c", "cc", "cpp", "cs", "css", "go", "h", "hpp", "html", "htm", "java", "js", "jsx",
    "json", "kt", "md", "mjs", "py", "rb", "rs", "scss", "sh", "sql", "swift", "toml", "ts", "tsx", "vue", "yaml", "yml",
    "txt", "mdx", "mts", "cts", "cjs", "less", "conf", "ini", "jsonl", "log", "ndjson", "rst", "tsv",
  ])("recognizes existing editor text .%s without a second menu whitelist", extension => {
    expect(isTextMediaType("", `src/kept#literal file.${extension}`)).toBe(true);
    expect(isTextMediaType("", `C:\\workspace\\KEPT.${extension.toUpperCase()}`)).toBe(true);
    expect(isPreviewableMediaPath(`kept.${extension}`)).toBe(false);
  });
  it.each(["png", "jpg", "svg", "pdf", "docx", "xlsx", "pptx", "odt", "zip", "gz", "exe", "dll", "bin", "woff", "wav", "mp3", "webm", "unknown", ""])("keeps .%s outside filename-only text editor classification", extension => {
    expect(isTextMediaType("", extension ? `original.${extension}` : "extensionless")).toBe(false);
  });
  it("preserves existing MIME classification and shared text formats", () => {
    expect(mediaTypeForPath("guide.mdx")).toBe("text/markdown");
    for (const extension of ["mts", "cts", "cjs", "less"]) expect(mediaTypeForPath(`module.${extension}`)).toBe("application/octet-stream");
    for (const extension of ["csv", "xml", "ps1"]) expect(isTextMediaType("", `known.${extension}`)).toBe(true);
    expect(isTextMediaType("application/json; charset=utf-8")).toBe(true);
    expect(isTextMediaType("text/plain")).toBe(true);
    expect(isPreviewableMediaPath("original.svg")).toBe(true);
    expect(isPreviewableMediaPath("original.pdf")).toBe(true);
  });
});
