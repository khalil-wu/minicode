import { describe, expect, it } from "vitest";
import { promptFileReference } from "./prompt-file-reference";

// Literal public contracts read from RKuX.q/B/Y, soyF.n/cQ,
// Klk8.SI/fn/xM/d and bnxy.yy/eI -> ZIaK. No native evaluation or mocks.
describe("prompt file-resource presentation contracts", () => {
  it.each([
    { name: "HTTPS file-shaped URL", href: "https://example.com/main.ts", label: "main.ts" },
    { name: "HTTP URL with a line number", href: "http://example.com/main.ts:7", label: "main.ts:7" },
    { name: "www address", href: "www.example.com/main.ts", label: "main.ts" },
    { name: "email address", href: "mailto:person@example.com", label: "Email" },
    { name: "telephone number", href: "tel:+861234567890", label: "Call" },
    { name: "ordinary prose", href: "please inspect this", label: "Source" },
  ])("returns null for $name", ({ href, label }) => {
    expect(promptFileReference(href, label)).toBeNull();
  });

  it.each([
    { name: "extensionless absolute POSIX file", href: "/repo/README", label: "",
      expected: { reference: { path: "/repo/README" }, label: "README", tooltipText: "/repo/README", isDirectory: false } },
    { name: "relative file with its authored path label", href: "src/main.ts", label: "src/main.ts",
      expected: { reference: { path: "src/main.ts" }, label: "main.ts", tooltipText: "src/main.ts", isDirectory: false } },
    { name: "POSIX file URL", href: "file:///repo/My%20File.ts", label: "",
      expected: { reference: { path: "/repo/My File.ts" }, label: "My File.ts", tooltipText: "/repo/My File.ts", isDirectory: false } },
    { name: "localhost file URL", href: "file://localhost/repo/main.ts", label: "",
      expected: { reference: { path: "/repo/main.ts" }, label: "main.ts", tooltipText: "/repo/main.ts", isDirectory: false } },
    { name: "Windows drive path", href: "C:/work/main.ts", label: "",
      expected: { reference: { path: String.raw`C:\work\main.ts` }, label: "main.ts", tooltipText: String.raw`C:\work\main.ts`, isDirectory: false } },
    { name: "Windows file URL", href: "file:///C:/work/My%20File.ts", label: "",
      expected: { reference: { path: String.raw`C:\work\My File.ts` }, label: "My File.ts", tooltipText: String.raw`C:\work\My File.ts`, isDirectory: false } },
    { name: "UNC path with forward slashes", href: "//server/share/src/main.ts", label: "",
      expected: { reference: { path: String.raw`\\server\share\src\main.ts` }, label: "main.ts", tooltipText: String.raw`\\server\share\src\main.ts`, isDirectory: false } },
    { name: "UNC path with backslashes", href: String.raw`\\server\share\src\main.ts`, label: "",
      expected: { reference: { path: String.raw`\\server\share\src\main.ts` }, label: "main.ts", tooltipText: String.raw`\\server\share\src\main.ts`, isDirectory: false } },
    { name: "file URL with a remote share host", href: "file://server/share/src/main.ts", label: "",
      expected: { reference: { path: String.raw`\\server\share\src\main.ts` }, label: "main.ts", tooltipText: String.raw`\\server\share\src\main.ts`, isDirectory: false } },
    { name: "absolute directory", href: "/repo/src/", label: "Source files",
      expected: { reference: { path: "/repo/src/" }, label: "Source files", tooltipText: "/repo/src/", isDirectory: true } },
    { name: "relative directory", href: "src/", label: "Source files",
      expected: { reference: { path: "src/" }, label: "Source files", tooltipText: "src/", isDirectory: true } },
  ])("preserves the actual local target for $name", ({ href, label, expected }) => {
    expect(promptFileReference(href, label)).toEqual(expected);
  });

  it.each([
    { name: "colon range", href: "/repo/main.ts:7:2-10:8",
      expected: { reference: { path: "/repo/main.ts", line: 7, column: 2, endLine: 10, endColumn: 8 },
        label: "main.ts (lines 7-10, columns 2-8)", tooltipText: "/repo/main.ts (lines 7-10, columns 2-8)", isDirectory: false } },
    { name: "en dash range", href: "/repo/main.ts:7:2–10:8",
      expected: { reference: { path: "/repo/main.ts", line: 7, column: 2, endLine: 10, endColumn: 8 },
        label: "main.ts (lines 7-10, columns 2-8)", tooltipText: "/repo/main.ts (lines 7-10, columns 2-8)", isDirectory: false } },
    { name: "line and column hash range", href: "/repo/main.ts#L7C2-L10C8",
      expected: { reference: { path: "/repo/main.ts", line: 7, column: 2, endLine: 10, endColumn: 8 },
        label: "main.ts (lines 7-10, columns 2-8)", tooltipText: "/repo/main.ts (lines 7-10, columns 2-8)", isDirectory: false } },
    { name: "file URL hash range", href: "file:///repo/main.ts#L7C2-L10C8",
      expected: { reference: { path: "/repo/main.ts", line: 7, column: 2, endLine: 10, endColumn: 8 },
        label: "main.ts (lines 7-10, columns 2-8)", tooltipText: "/repo/main.ts (lines 7-10, columns 2-8)", isDirectory: false } },
    { name: "file URL with Markdown-encoded en dash", href: "file:///repo/My%20File.rst:7:2%E2%80%9310:8",
      expected: { reference: { path: "/repo/My File.rst", line: 7, column: 2, endLine: 10, endColumn: 8 },
        label: "My File.rst (lines 7-10, columns 2-8)", tooltipText: "/repo/My File.rst (lines 7-10, columns 2-8)", isDirectory: false } },
    { name: "Windows line position", href: String.raw`C:\work\main.ts:7`,
      expected: { reference: { path: String.raw`C:\work\main.ts`, line: 7 },
        label: "main.ts (line 7)", tooltipText: String.raw`C:\work\main.ts (line 7)`, isDirectory: false } },
    { name: "identical range endpoints", href: "/repo/main.ts#L7C2-L7C2",
      expected: { reference: { path: "/repo/main.ts", line: 7, column: 2, endLine: 7, endColumn: 2 },
        label: "main.ts (line 7, column 2)", tooltipText: "/repo/main.ts (line 7, column 2)", isDirectory: false } },
  ])("retains location fields and native label wording for $name", ({ href, expected }) => {
    expect(promptFileReference(href, "")).toEqual(expected);
  });

  it.each([
    { name: "HTML section", href: "/repo/index.html#details",
      expected: { reference: { path: "/repo/index.html", urlFragment: "details" },
        label: "index.html#details", tooltipText: "/repo/index.html#details", isDirectory: false } },
    { name: "encoded section on a relative HTM file", href: "docs/index.htm#part%202",
      expected: { reference: { path: "docs/index.htm", urlFragment: "part 2" },
        label: "index.htm#part 2", tooltipText: "docs/index.htm#part 2", isDirectory: false } },
    { name: "HTML line fragment", href: "/repo/index.html#L4",
      expected: { reference: { path: "/repo/index.html", line: 4 },
        label: "index.html (line 4)", tooltipText: "/repo/index.html (line 4)", isDirectory: false } },
  ])("distinguishes the actual HTML fragment from a location for $name", ({ href, expected }) => {
    expect(promptFileReference(href, "")).toEqual(expected);
  });

  it.each([
    { name: "spaces and encoded filename punctuation", href: "/repo/My%20File%23one%3Ftwo.ts",
      expected: { reference: { path: "/repo/My File#one?two.ts" }, label: "My File#one?two.ts", tooltipText: "/repo/My File#one?two.ts", isDirectory: false } },
    { name: "encoded separator in a relative path", href: "src%2FMy%20File%23one%3Ftwo.ts",
      expected: { reference: { path: "src/My File#one?two.ts" }, label: "My File#one?two.ts", tooltipText: "src/My File#one?two.ts", isDirectory: false } },
    { name: "double encoded percent in a file URL", href: "file:///repo/literal%2520.ts",
      expected: { reference: { path: "/repo/literal%20.ts" }, label: "literal%20.ts", tooltipText: "/repo/literal%20.ts", isDirectory: false } },
    { name: "encoded colon and en dash in a filename", href: "file:///repo/name%3A7%E2%80%9310.rst",
      expected: { reference: { path: "/repo/name:7–10.rst" }, label: "name:7–10.rst", tooltipText: "/repo/name:7–10.rst", isDirectory: false } },
    { name: "literal percent filename", href: "/repo/percent%25name.ts",
      expected: { reference: { path: "/repo/percent%name.ts" }, label: "percent%name.ts", tooltipText: "/repo/percent%name.ts", isDirectory: false } },
    { name: "malformed authored percent sequence", href: "src/bad%ZZ.ts",
      expected: { reference: { path: "src/bad%ZZ.ts" }, label: "bad%ZZ.ts", tooltipText: "src/bad%ZZ.ts", isDirectory: false } },
  ])("keeps the native decoding result for $name", ({ href, expected }) => {
    expect(promptFileReference(href, "")).toEqual(expected);
  });

  it.each([
    { name: "authored code label without a location", href: "/repo/main.ts", label: "`main.ts`",
      expected: { reference: { path: "/repo/main.ts" }, label: "`main.ts`", tooltipText: "/repo/main.ts", isDirectory: false } },
    { name: "trimmed ordinary label with a location", href: "/repo/main.ts:7", label: "  Read source  ",
      expected: { reference: { path: "/repo/main.ts", line: 7 }, label: "Read source (line 7)", tooltipText: "/repo/main.ts (line 7)", isDirectory: false } },
    { name: "matching code label with an obsolete location", href: "/repo/main.ts:7", label: "``main.ts:99``",
      expected: { reference: { path: "/repo/main.ts", line: 7 }, label: "main.ts (line 7)", tooltipText: "/repo/main.ts (line 7)", isDirectory: false } },
    { name: "matching relative label with an obsolete location", href: "/repo/src/main.ts:7", label: "src/main.ts:99",
      expected: { reference: { path: "/repo/src/main.ts", line: 7 }, label: "src/main.ts (line 7)", tooltipText: "/repo/src/main.ts (line 7)", isDirectory: false } },
    { name: "case folded Windows label with an obsolete location", href: String.raw`d:\work\main.ts:7`, label: String.raw`D:\WORK\MAIN.TS:99`,
      expected: { reference: { path: String.raw`d:\work\main.ts`, line: 7 }, label: String.raw`D:\WORK\MAIN.TS (line 7)`, tooltipText: String.raw`d:\work\main.ts (line 7)`, isDirectory: false } },
    { name: "unrelated file-shaped label", href: "/repo/main.ts:7", label: "other.ts:99",
      expected: { reference: { path: "/repo/main.ts", line: 7 }, label: "other.ts:99 (line 7)", tooltipText: "/repo/main.ts (line 7)", isDirectory: false } },
    { name: "already formatted label", href: "/repo/main.ts:7", label: "main.ts (line 7)",
      expected: { reference: { path: "/repo/main.ts", line: 7 }, label: "main.ts (line 7)", tooltipText: "/repo/main.ts (line 7)", isDirectory: false } },
  ])("uses the authored plain label and actual target for $name", ({ href, label, expected }) => {
    expect(promptFileReference(href, label)).toEqual(expected);
  });
});
