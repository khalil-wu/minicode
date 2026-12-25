import { expect, it } from "vitest";
import { hasBuiltInFileViewer } from "./built-in-file-viewer";

it.each(["report.XLSM", "clip.mp4a", "code.py", "model.ipynb", "a.zip", "Dockerfile", "a.tex", "a.txt", "a.svg", "a.csv"])("retains built-in support for %s", name => {
  expect(hasBuiltInFileViewer("/work/" + name)).toBe(true);
});

it.each(["report.mctest", "clip.mov", "a.heic", "file.tiff", "binary.wasm"])("permits viewer selection for %s", name => {
  expect(hasBuiltInFileViewer("/work/" + name)).toBe(false);
});

// 509236 AwDt._ delegates to mWJ5.s even for leading dots. Rixd.Z skips them.
it.each([".CSX", ".WEBMANIFEST", ".graphqls", ".xtx", "CODEOWNERS", "a.BUILD", "a.MdX", "C:\\work\\Containerfile"])("recognizes the language or editor key %s", name => {
  expect(hasBuiltInFileViewer(name)).toBe(true);
});

it.each([".pdf", ".mp3", ".txt", "codeowners", "a.build", "a.WASM", "/dir.sfx/webmanifest"])("keeps %s eligible for plugin approval", name => {
  expect(hasBuiltInFileViewer(name)).toBe(false);
});
