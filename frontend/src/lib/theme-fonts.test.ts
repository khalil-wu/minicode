/* @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import { appearanceThemeSelectionSchema } from "./appearance-themes";
import { codeFontFamily, cssFontFamily, firstFontFamily, fontStack, mergeThemeFonts, normalizeThemeFonts, prepareThemeFonts, terminalFontFamily, themeFontAlias } from "./theme-fonts";

const documentFontsDescriptor = Object.getOwnPropertyDescriptor(document, "fonts");
afterEach(() => {
  vi.unstubAllGlobals();
  if (documentFontsDescriptor) Object.defineProperty(document, "fonts", documentFontsDescriptor);
  else Reflect.deleteProperty(document, "fonts");
  document.documentElement.style.removeProperty("--editor-font-family");
  document.documentElement.style.removeProperty("--font-mono");
});
it("retains quoted family lists and binds a local face only to its actual family", () => {
  const face = { family: "Fixture, Fancy", fullName: "Fixture, Fancy Medium", postscriptName: "Fixture-Medium" };
  expect(firstFontFamily('"Fixture, Fancy", monospace')).toBe("Fixture, Fancy");
  expect(firstFontFamily('"Quote\\\" Font", serif')).toBe('Quote" Font');
  expect(fontStack('"Fixture, Fancy", serif', face)).toContain(cssFontFamily(themeFontAlias(face)));
  expect(fontStack("Other font", face)).not.toContain("selected");
  expect(fontStack("var(--my-font)")).toBe("var(--my-font)");
});

it("normalizes complete Source fonts without rewriting stacks or retaining faces for default families", () => {
  const face = { family: "Fixture Family", fullName: "Fixture Family Heavy", postscriptName: "Fixture-Heavy" };
  const authored = { code: '  "Fixture Mono", ui-monospace  ', ui: "  Fixture UI  ", content: " \t ",
    codeFace: face, contentFace: face, uiFace: face };
  const before = structuredClone(authored);
  expect(normalizeThemeFonts(authored)).toEqual({ code: '"Fixture Mono", ui-monospace', ui: "Fixture UI", content: null,
    codeFace: face, uiFace: face });
  expect(authored).toEqual(before);
  expect(normalizeThemeFonts()).toEqual({ code: null, ui: null });
  expect(normalizeThemeFonts(null)).toEqual({ code: null, ui: null });
  expect(normalizeThemeFonts({ code: null, ui: " ", content: null, codeFace: face, uiFace: face, contentFace: face }))
    .toEqual({ code: null, ui: null });
  expect(normalizeThemeFonts({ code: "Mono", ui: "UI", content: " Reading ", contentFace: face }))
    .toEqual({ code: "Mono", ui: "UI", content: "Reading", contentFace: face });
});

it("merges partial font patches and invalidates only the explicitly patched family's old face", () => {
  const uiFace = { family: "UI", fullName: "UI Condensed", postscriptName: "UI-Condensed" };
  const contentFace = { family: "Reading", fullName: "Reading Italic", postscriptName: "Reading-Italic" };
  const codeFace = { family: "Mono", fullName: "Mono Medium", postscriptName: "Mono-Medium" };
  const fonts = { code: "Mono", ui: "UI", content: "Reading", uiFace, contentFace, codeFace };
  const before = structuredClone(fonts);
  expect(mergeThemeFonts(fonts)).toBe(fonts);
  expect(mergeThemeFonts(fonts, { ui: "Inter" })).toEqual({ code: "Mono", ui: "Inter", content: "Reading", contentFace, codeFace });
  expect(mergeThemeFonts(fonts, { code: null })).toEqual({ code: null, ui: "UI", content: "Reading", uiFace, contentFace });
  expect(mergeThemeFonts(fonts, { code: "Mono", codeFace: undefined }).codeFace).toBeUndefined();
  expect(mergeThemeFonts(fonts, { content: null }).contentFace).toBeUndefined();
  expect(mergeThemeFonts(fonts, { ui: "UI", uiFace })).toEqual(fonts);
  const newFace = { ...uiFace, postscriptName: "UI-Heavy" };
  expect(mergeThemeFonts(fonts, { uiFace: newFace })).toEqual({ ...fonts, uiFace: newFace });
  expect(fonts).toEqual(before);
});

it("loads the exact native PostScript/full-name face once and persists its complete identity", async () => {
  const face = { family: "Fixture Family", fullName: "Fixture Condensed Medium", postscriptName: "Fixture-CondensedMedium" };
  const calls: Array<{ family: string; source: string }> = [];
  const add = vi.fn();
  Object.defineProperty(document, "fonts", { configurable: true, value: { add } });
  vi.stubGlobal("FontFace", class { constructor(family: string, source: string) { calls.push({ family, source }); } async load() { return this; } });
  const fonts = { ui: '"Fixture Family"', content: null, code: null, uiFace: face };
  await Promise.all([prepareThemeFonts(fonts), prepareThemeFonts(fonts)]);
  expect(calls).toEqual([{ family: themeFontAlias(face), source: 'local("Fixture-CondensedMedium"), local("Fixture Condensed Medium")' }]);
  expect(add).toHaveBeenCalledTimes(1);
  const saved = appearanceThemeSelectionSchema.parse({ codeThemeId: "vscode-plus", contrast: 60, opaqueWindows: false,
    semanticColors: { diffAdded: "#00aa00", diffRemoved: "#aa0000", skill: "#9900ff" }, fonts });
  expect(saved.fonts?.uiFace).toEqual(face);
});

it("passes real font stacks to Canvas consumers rather than unresolved CSS variable syntax", () => {
  document.documentElement.style.setProperty("--editor-font-family", "var(--font-mono)");
  document.documentElement.style.setProperty("--font-mono", '"MiniCode selected Fixture-Medium", "Fixture", monospace');
  expect(codeFontFamily()).toBe('"MiniCode selected Fixture-Medium", "Fixture", monospace');
  document.documentElement.style.setProperty("--editor-font-family", "Authored Editor Font");
  expect(codeFontFamily()).toBe("Authored Editor Font");
});

it("resolves terminal font preferences with a generic monospace fallback and the selected native face", () => {
  expect(terminalFontFamily()).toBe("monospace");
  const fonts = { ui: null, code: "Fixture Mono", codeFace: { family: "Fixture Mono", fullName: "Fixture Mono Oblique", postscriptName: "FixtureMono-Oblique" } };
  expect(terminalFontFamily(fonts)).toBe('"MiniCode selected FixtureMono-Oblique", "Fixture Mono", monospace');
  expect(terminalFontFamily({ ...fonts, code: null })).toBe("monospace");
  expect(terminalFontFamily({ ...fonts, code: "Other Mono" })).toBe('"Other Mono", monospace');
  expect(terminalFontFamily({ ui: null, code: '"Comma, Mono", MONOSPACE' })).toBe('"Comma, Mono", MONOSPACE');
  expect(terminalFontFamily({ ui: null, code: '"monospace"' })).toBe('"monospace", monospace');
  expect(terminalFontFamily({ ui: null, code: '"Quote\\\", Font", monospace' })).toBe('"Quote\\\", Font", monospace');
});
