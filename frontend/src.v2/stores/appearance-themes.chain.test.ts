/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installAppThemeTokens } from "../../tests/support/app-theme-tokens";
import { applyAppearanceColors, defaultAppearanceColors, effectiveAppearanceColors, emptyAppearanceColors, type AppearanceVariant } from "../lib/appearance-colors";
import { emptyAppearanceThemes, type AppearanceThemeSelection } from "../lib/appearance-themes";
import { loadCodeTheme } from "../lib/code-themes";
import { readAppearanceStorage, readAppearanceVariant } from "../lib/appearance-storage";
import { exportThemeString, parseThemeString } from "../lib/theme-sharing";
import { normalizeThemeFonts, type ThemeFontsPatch } from "../lib/theme-fonts";
import codeThemeReference from "../lib/code-themes-reference-seeds.json";
import { LS, initialAppearanceColors, initialAppearanceThemes, applyTheme } from "./shared-helpers";
import { useAppStore } from ".";

let removeTokens: () => void;
beforeEach(() => {
  localStorage.clear(); removeTokens = installAppThemeTokens();
  useAppStore.setState({ appearanceColors: emptyAppearanceColors(), appearanceThemes: emptyAppearanceThemes() });
  useAppStore.getState().setThemeMode("dark");
});
afterEach(() => {
  vi.restoreAllMocks();
  useAppStore.setState({ appearanceColors: emptyAppearanceColors(), appearanceThemes: emptyAppearanceThemes() });
  applyAppearanceColors("dark", emptyAppearanceColors());
  localStorage.clear(); removeTokens();
});

it("commits the real theme seed together, retains both variants and leaves drafts and typography untouched", async () => {
  const state = useAppStore.getState();
  const draft = state.draft, tabs = state.editorTabs, hidden = state.workspaceComposerDrafts, attachments = state.attachments;
  document.documentElement.style.setProperty("--app-text-scale", "1.125");
  document.documentElement.style.setProperty("--editor-font-family", "Authored font");
  await state.setCodeThemeId("dark", "github");
  const seed = (await loadCodeTheme("github", "dark")).chromeSeed;
  expect(initialAppearanceColors().dark).toEqual({ accent: seed.accent, surface: seed.surface, ink: seed.ink });
  expect(initialAppearanceThemes().dark).toMatchObject({ codeThemeId: "github", contrast: 60, semanticColors: seed.semanticColors });
  expect(document.documentElement.dataset.codeTheme).toBe("github");
  expect(document.documentElement.style.getPropertyValue("--diff-added-foreground")).toBe(seed.semanticColors.diffAdded);
  await state.setCodeThemeId("light", "one");
  expect(document.documentElement.dataset.codeTheme).toBe("github");
  state.setThemeMode("light");
  expect(document.documentElement.dataset.codeTheme).toBe("one");
  state.setThemeMode("dark");
  expect(document.documentElement.style.getPropertyValue("--surface-base")).toBe(seed.surface);
  expect(useAppStore.getState()).toMatchObject({ draft, editorTabs: tabs, workspaceComposerDrafts: hidden, attachments });
  expect(useAppStore.getState().editorTabs).toBe(tabs);
  expect(document.documentElement.style.getPropertyValue("--app-text-scale")).toBe("1.125");
  expect(document.documentElement.style.getPropertyValue("--editor-font-family")).toBe("Authored font");
});

it("imports fonts together with contrast and semantic colors and restores their typography on startup", async () => {
  const { chromeSeed } = await loadCodeTheme("github", "dark");
  const snapshot = { codeThemeId: "github" as const, theme: { ...chromeSeed, fonts: normalizeThemeFonts(chromeSeed.fonts), contrast: 85, opaqueWindows: true } };
  const share = JSON.parse(exportThemeString(snapshot, "dark").slice(15));
  share.theme.fonts = { code: "Other code font", content: "Other reading font", ui: "Other UI font" };
  expect(await useAppStore.getState().importAppearanceTheme("dark", parseThemeString(`codex-theme-v1:${JSON.stringify(share)}`, "dark"))).toBe(true);
  expect(initialAppearanceThemes().dark).toMatchObject({ contrast: 85, opaqueWindows: true, fonts: share.theme.fonts });
  expect(localStorage.getItem(LS.textScale)).toBeNull();
  expect(localStorage.getItem(LS.codeTextScale)).toBeNull();
  expect(localStorage.getItem(LS.appearanceDark)).toContain("Other");
  const selectedBackground = document.documentElement.style.getPropertyValue("--surface-base");
  applyAppearanceColors("dark", emptyAppearanceColors());
  expect(document.documentElement.dataset.codeTheme).toBeUndefined();
  expect(document.documentElement.style.getPropertyValue("--text-info")).not.toBe("");
  expect(effectiveAppearanceColors()).toEqual(defaultAppearanceColors.dark);
  expect(document.documentElement.style.getPropertyValue("--codex-link-primary-text")).toBe("#339cff");
  applyTheme("dark", readAppearanceStorage());
  expect(document.documentElement.dataset.codeTheme).toBe("github");
  expect(document.documentElement.style.getPropertyValue("--surface-base")).toBe(selectedBackground);
  expect(document.documentElement.style.getPropertyValue("--font-ui")).toContain('"Other UI font"');
  expect(document.documentElement.style.getPropertyValue("--font-prose")).toContain('"Other reading font"');
  expect(document.documentElement.style.getPropertyValue("--font-mono")).toContain('"Other code font"');
  expect(document.documentElement.style.getPropertyValue("--text-info")).not.toBe("");
});

it("propagates a failed persistence write without claiming a committed import", async () => {
  const { chromeSeed } = await loadCodeTheme("github", "dark");
  const failure = new Error("appearance storage write failed");
  const original = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (key === LS.appearanceDark) throw failure;
    original.call(this, key, value);
  });
  await expect(useAppStore.getState().importAppearanceTheme("dark", {
    codeThemeId: "github", theme: { ...chromeSeed, fonts: normalizeThemeFonts(chromeSeed.fonts), contrast: 60, opaqueWindows: false },
  })).rejects.toBe(failure);
  expect(initialAppearanceThemes().dark).toBeNull();
  expect(useAppStore.getState().appearanceThemes.dark).toBeNull();
});

it("lets content follow a chosen UI font, retains an explicit content face, and preserves the default typography on reset", async () => {
  const { chromeSeed } = await loadCodeTheme("github", "dark");
  const state = useAppStore.getState();
  const draft = state.draft, tabs = state.editorTabs;
  const theme = { ...chromeSeed, contrast: 60, opaqueWindows: false };
  await state.importAppearanceTheme("dark", { codeThemeId: "github", theme: { ...theme, fonts: { ui: "Fixture UI", content: null, code: "Fixture Mono" } } });
  expect(document.documentElement.style.getPropertyValue("--font-prose")).toBe("var(--font-ui)");
  expect(document.documentElement.style.getPropertyValue("--font-ui")).toContain('"Fixture UI"');
  await state.importAppearanceTheme("dark", { codeThemeId: "github", theme: { ...theme, fonts: { ui: "Fixture UI", content: "Fixture Content", code: "Fixture Mono" } } });
  expect(document.documentElement.style.getPropertyValue("--font-prose")).toContain('"Fixture Content"');
  state.setThemeMode("light");
  expect(document.documentElement.style.getPropertyValue("--font-ui")).toBe("");
  expect(document.documentElement.style.getPropertyValue("--font-prose")).toBe("");
  expect(document.documentElement.style.getPropertyValue("--font-mono")).toBe("");
  expect(useAppStore.getState()).toMatchObject({ draft, editorTabs: tabs });
});


it.each(["light", "dark"] as const)("retains the %s ChatGPT accent identity through non-accent edits, sharing, import and reload", async variant => {
  const state = useAppStore.getState();
  const peer = variant === "light" ? "dark" : "light";
  const authoredDraft = "尚未发送的主题切换草稿";
  const previousDraft = state.draft;
  const hidden = state.workspaceComposerDrafts, tabs = state.editorTabs, attachments = state.attachments;
  useAppStore.setState({ draft: authoredDraft });
  try {
    await state.setCodeThemeId(variant, "codex");
    expect(readAppearanceVariant(variant)).toEqual({ colors: null, theme: null });
    state.setAppearanceColor(variant, "surface", variant === "light" ? "#f3e8d7" : "#101317");
    state.setAppearanceColor(variant, "ink", variant === "light" ? "#21272c" : "#e2e8f0");
    await state.patchAppearanceTheme(variant, { contrast: 55 });
    const saved = readAppearanceVariant(variant);
    const snapshot = { codeThemeId: saved.theme!.codeThemeId, theme: { ...saved.theme!, ...saved.colors! } };
    const shared = exportThemeString(snapshot, variant);
    expect(parseThemeString(shared, variant).theme.accentSource).toBe("chatgpt");
    expect(await state.importAppearanceTheme(variant, parseThemeString(shared, variant))).toBe(true);
    expect(initialAppearanceThemes()[variant]!.accentSource).toBe("chatgpt");
    state.setThemeMode(peer);
    state.setThemeMode(variant);
    applyTheme(variant, readAppearanceStorage());
    expect(useAppStore.getState().appearanceThemes[variant]!.accentSource).toBe("chatgpt");
    expect(document.documentElement.style.getPropertyValue("--surface-base")).toBe(saved.colors!.surface);
    expect(useAppStore.getState().draft).toBe(authoredDraft);
    expect(useAppStore.getState().workspaceComposerDrafts).toBe(hidden);
    expect(useAppStore.getState().editorTabs).toBe(tabs);
    expect(useAppStore.getState().attachments).toBe(attachments);
    await state.setCodeThemeId(variant, "github");
    expect(readAppearanceVariant(variant).theme!.accentSource).toBe("custom");
    await state.setCodeThemeId(variant, "codex");
    expect(readAppearanceVariant(variant)).toEqual({ colors: null, theme: null });
    state.setAppearanceColor(variant, "accent", "#2468ac");
    expect(readAppearanceVariant(variant).theme!.accentSource).toBe("custom");
    const custom = readAppearanceVariant(variant);
    expect(parseThemeString(exportThemeString({ codeThemeId: "codex", theme: { ...custom.theme!, ...custom.colors! } }, variant), variant).theme.accentSource).toBe("custom");
  } finally { useAppStore.setState({ draft: previousDraft }); }
});

it("keeps the default ChatGPT identity when the first local edit changes only the surface", () => {
  expect(getComputedStyle(document.documentElement).getPropertyValue("--text-primary")).toBe("#dfdfdf");
  useAppStore.getState().setAppearanceColor("dark", "surface", "#101317");
  const saved = readAppearanceVariant("dark");
  expect(saved.theme).toMatchObject({ codeThemeId: "codex", accentSource: "chatgpt" });
  expect(saved.colors).toEqual({ ...defaultAppearanceColors.dark, surface: "#101317" });
  expect(document.documentElement.style.getPropertyValue("--text-primary")).toBe("#ffffff");
});

it("captures raw white ink when contrast is the first local edit of the native dark default", async () => {
  await useAppStore.getState().patchAppearanceTheme("dark", { contrast: 65 });
  const saved = readAppearanceVariant("dark");
  expect(saved.colors).toEqual(defaultAppearanceColors.dark);
  expect(document.documentElement.style.getPropertyValue("--codex-base-ink")).toBe("#ffffff");
  expect(document.documentElement.style.getPropertyValue("--text-primary")).toBe("#ffffff");
  const shared = exportThemeString({ codeThemeId: "codex", theme: { ...saved.theme!, ...saved.colors! } }, "dark");
  expect(parseThemeString(shared, "dark").theme.ink).toBe("#ffffff");
});

const defaultThemeChanges: { change: string; patch: Partial<AppearanceThemeSelection>; reset: Partial<AppearanceThemeSelection> }[] = [
  { change: "font", patch: { fonts: { code: null, ui: "Fixture UI", content: null } }, reset: { fonts: { code: null, ui: null, content: null } } },
  { change: "window opacity", patch: { opaqueWindows: true }, reset: { opaqueWindows: false } },
];
it.each(defaultThemeChanges)("repaints the complete chrome after a $change edit, mode switch and reload without persisting derived ink or changing drafts", async ({ patch, reset }) => {
  const state = useAppStore.getState();
  const root = document.documentElement;
  const editor = { background: getComputedStyle(root).getPropertyValue("--editor-background"),
    foreground: getComputedStyle(root).getPropertyValue("--editor-foreground") };
  await state.patchAppearanceTheme("dark", patch);
  expect(readAppearanceVariant("dark").colors).toBeNull();
  expect(readAppearanceVariant("dark").theme).toMatchObject(patch);
  expect(effectiveAppearanceColors()).toEqual(defaultAppearanceColors.dark);
  expect(root.style.getPropertyValue("--text-primary")).toBe("#ffffff");
  expect(getComputedStyle(root).getPropertyValue("--editor-background")).toBe(editor.background);
  expect(getComputedStyle(root).getPropertyValue("--editor-foreground")).toBe(editor.foreground);
  state.setThemeMode("light");
  expect(effectiveAppearanceColors()).toEqual(defaultAppearanceColors.light);
  state.setThemeMode("dark");
  applyTheme("dark", readAppearanceStorage());
  expect(effectiveAppearanceColors()).toEqual(defaultAppearanceColors.dark);
  expect(root.style.getPropertyValue("--text-primary")).toBe("#ffffff");
  expect(readAppearanceVariant("dark").colors).toBeNull();
  await state.patchAppearanceTheme("dark", reset);
  expect(root.style.getPropertyValue("--text-primary")).toBe("#dfdfdf");
  expect(effectiveAppearanceColors().ink).toBe("#ffffff");
  await state.setCodeThemeId("dark", "codex");
  expect(readAppearanceVariant("dark")).toEqual({ colors: null, theme: null });
  expect(root.style.getPropertyValue("--codex-base-ink")).toBe("#ffffff");
  expect(getComputedStyle(root).getPropertyValue("--text-primary")).toBe("#dfdfdf");
  expect(effectiveAppearanceColors()).toEqual(defaultAppearanceColors.dark);
  for (const key of ["draft", "attachments", "workspaceComposerDrafts", "editorTabs", "conversationWorkbenchStates"] as const) {
    expect(useAppStore.getState()[key]).toBe(state[key]);
  }
});


it.each(["light", "dark"] as const)("restores the %s Codex defaults after an authored theme and preserves the opposite variant and drafts", async variant => {
  const state = useAppStore.getState();
  const peer = variant === "light" ? "dark" : "light";
  const before = useAppStore.getState();
  const authored = { contrast: 85, opaqueWindows: true,
    fonts: { ui: "Fixture UI", content: "Fixture Content", code: "Fixture Mono" } };
  for (const mode of [peer, variant]) {
    const { chromeSeed } = await loadCodeTheme("github", mode);
    expect(await state.importAppearanceTheme(mode, { codeThemeId: "github", theme: { ...chromeSeed, ...authored } })).toBe(true);
  }
  state.setThemeMode(variant);
  expect(document.documentElement.style.getPropertyValue("--font-ui")).toContain('"Fixture UI"');
  expect(document.documentElement.style.getPropertyValue("--font-prose")).toContain('"Fixture Content"');
  expect(document.documentElement.style.getPropertyValue("--font-mono")).toContain('"Fixture Mono"');
  const savedPeer = readAppearanceVariant(peer);
  await state.setCodeThemeId(variant, "one");
  expect(readAppearanceVariant(variant).theme).toMatchObject({ ...authored, codeThemeId: "one", accentSource: "custom" });
  await state.setCodeThemeId(variant, "codex");
  expect(readAppearanceVariant(variant)).toEqual({ colors: null, theme: null });
  expect(readAppearanceVariant(peer)).toEqual(savedPeer);
  expect(initialAppearanceColors()[variant]).toBeNull();
  expect(initialAppearanceThemes()[variant]).toBeNull();
  const defaults = variant === "light"
    ? { accent: "#339cff", surface: "#ffffff", ink: "#1a1c1f" }
    : { accent: "#339cff", surface: "#181818", ink: "#ffffff" };
  expect(effectiveAppearanceColors()).toEqual(defaults);
  expect(document.documentElement.style.getPropertyValue("--codex-base-ink")).toBe(defaults.ink);
  expect(document.documentElement.style.getPropertyValue("--text-primary")).toBe(variant === "light" ? "#1a1c1f" : "#dfdfdf");
  const under = variant === "light" ? "rgb(246, 246, 246)" : "rgb(20, 20, 20)";
  for (const token of ["--desktop-shell-background", "--surface-sunken", "--workbench-sidebar"]) {
    expect(document.documentElement.style.getPropertyValue(token)).toBe(under);
  }
  for (const token of ["--editor-background", "--editor-foreground", "--editor-selection", "--editor-find-match"]) {
    expect(document.documentElement.style.getPropertyValue(token)).toBe("");
  }
  for (const token of ["--font-ui", "--font-prose", "--font-mono"]) {
    expect(document.documentElement.style.getPropertyValue(token)).toBe("");
  }
  expect(document.documentElement.dataset.codeTheme).toBeUndefined();
  for (const key of ["draft", "attachments", "workspaceComposerDrafts", "editorTabs", "conversationWorkbenchStates"] as const) {
    expect(useAppStore.getState()[key]).toBe(before[key]);
  }
  state.setThemeMode(peer);
  expect(document.documentElement.dataset.codeTheme).toBe("github");
  state.setThemeMode(variant);
  applyTheme(variant, readAppearanceStorage());
  expect(effectiveAppearanceColors()).toEqual(defaults);
  expect(document.documentElement.style.getPropertyValue("--desktop-shell-background")).toBe(under);
  expect(document.documentElement.dataset.codeTheme).toBeUndefined();
  expect(readAppearanceVariant(peer)).toEqual(savedPeer);
});

const referenceFonts = (id: string, variant: AppearanceVariant): ThemeFontsPatch => {
  const source = codeThemeReference.cases.find(item => item.id === id && item.variant === variant);
  if (!source || !("fonts" in source.seed)) throw new Error(`Missing independently extracted font patch: ${id}/${variant}`);
  return source.seed.fonts;
};

it.each(["light", "dark"] as const)("applies native UI-only and code-only preset patches in %s without dropping untouched families or faces", async variant => {
  const state = useAppStore.getState();
  const peer = variant === "light" ? "dark" : "light";
  const authored = { ui: "Fixture UI", content: "Fixture Reading", code: "Fixture Mono",
    uiFace: { family: "Fixture UI", fullName: "Fixture UI Heavy", postscriptName: "FixtureUI-Heavy" },
    contentFace: { family: "Fixture Reading", fullName: "Fixture Reading Italic", postscriptName: "FixtureReading-Italic" },
    codeFace: { family: "Fixture Mono", fullName: "Fixture Mono Medium", postscriptName: "FixtureMono-Medium" } };
  await state.patchAppearanceTheme(peer, { fonts: authored });
  await state.patchAppearanceTheme(variant, { fonts: authored });
  const savedPeer = readAppearanceVariant(peer);
  const before = useAppStore.getState();
  state.setThemeMode(variant);
  await state.setCodeThemeId(variant, "linear");
  const { uiFace: _uiFace, ...withoutUIFace } = authored;
  const linearFonts = { ...withoutUIFace, ...referenceFonts("linear", variant) };
  expect(readAppearanceVariant(variant).theme?.fonts).toEqual(linearFonts);
  expect(document.documentElement.style.getPropertyValue("--font-ui")).toBe('"Inter", var(--font-app)');
  expect(document.documentElement.style.getPropertyValue("--font-mono")).toContain("FixtureMono-Medium");
  await state.setCodeThemeId(variant, "xcode");
  const { codeFace: _codeFace, ...withoutChangedFaces } = linearFonts;
  const xcodeFonts = { ...withoutChangedFaces, ...referenceFonts("xcode", variant) };
  expect(readAppearanceVariant(variant).theme?.fonts).toEqual(xcodeFonts);
  expect(readAppearanceVariant(peer)).toEqual(savedPeer);
  applyTheme(variant, readAppearanceStorage());
  expect(initialAppearanceThemes()[variant]?.fonts).toEqual(xcodeFonts);
  expect(document.documentElement.style.getPropertyValue("--font-ui")).toBe('"Inter", var(--font-app)');
  expect(document.documentElement.style.getPropertyValue("--font-mono")).toBe(`${referenceFonts("xcode", variant).code}, var(--font-mono-default)`);
  expect(document.documentElement.style.getPropertyValue("--font-prose")).toContain("FixtureReading-Italic");
  for (const key of ["draft", "attachments", "workspaceComposerDrafts", "editorTabs", "conversationWorkbenchStates"] as const)
    expect(useAppStore.getState()[key]).toBe(before[key]);
});

it("persists native Matrix to OG font changes and restores the ChatGPT defaults without retaining stale faces", async () => {
  const state = useAppStore.getState();
  const authored = { ui: "Fixture UI", content: "Fixture Reading", code: "Fixture Mono",
    uiFace: { family: "Fixture UI", fullName: "Fixture UI Heavy", postscriptName: "FixtureUI-Heavy" },
    contentFace: { family: "Fixture Reading", fullName: "Fixture Reading Italic", postscriptName: "FixtureReading-Italic" },
    codeFace: { family: "Fixture Mono", fullName: "Fixture Mono Medium", postscriptName: "FixtureMono-Medium" } };
  await state.patchAppearanceTheme("dark", { fonts: authored });
  const before = useAppStore.getState();
  await state.setCodeThemeId("dark", "matrix");
  expect(readAppearanceVariant("dark").theme?.fonts).toEqual({ ...referenceFonts("matrix", "dark"),
    content: authored.content, contentFace: authored.contentFace });
  expect(document.documentElement.style.getPropertyValue("--font-ui")).toBe(`${referenceFonts("matrix", "dark").ui}, var(--font-app)`);
  expect(document.documentElement.style.getPropertyValue("--font-mono")).toBe("");
  await state.setCodeThemeId("dark", "og");
  expect(readAppearanceVariant("dark").theme?.fonts).toEqual(referenceFonts("og", "dark"));
  applyTheme("dark", readAppearanceStorage());
  expect(initialAppearanceThemes().dark?.fonts).toEqual(referenceFonts("og", "dark"));
  expect(document.documentElement.style.getPropertyValue("--font-ui")).toBe("Arial, sans-serif, var(--font-app)");
  expect(document.documentElement.style.getPropertyValue("--font-prose")).toBe("Arial, sans-serif, var(--font-app)");
  await state.setCodeThemeId("dark", "codex");
  expect(readAppearanceVariant("dark")).toEqual({ colors: null, theme: null });
  for (const font of ["--font-ui", "--font-prose", "--font-mono"])
    expect(document.documentElement.style.getPropertyValue(font)).toBe("");
  for (const key of ["draft", "attachments", "workspaceComposerDrafts", "editorTabs", "conversationWorkbenchStates"] as const)
    expect(useAppStore.getState()[key]).toBe(before[key]);
});

it("imports explicit default fonts instead of retaining old local families and faces", async () => {
  const state = useAppStore.getState();
  const face = { family: "Fixture UI", fullName: "Fixture UI Heavy", postscriptName: "FixtureUI-Heavy" };
  await state.patchAppearanceTheme("dark", { fonts: { code: "Fixture Mono", content: "Fixture Reading", ui: "Fixture UI", uiFace: face } });
  const { chromeSeed } = await loadCodeTheme("github", "dark");
  const snapshot = { codeThemeId: "github" as const, theme: { ...chromeSeed, contrast: 60, opaqueWindows: false,
    fonts: { code: null, content: null, ui: null, uiFace: face } } };
  expect(await state.importAppearanceTheme("dark", parseThemeString(exportThemeString(snapshot, "dark"), "dark"))).toBe(true);
  expect(readAppearanceVariant("dark").theme?.fonts).toEqual({ code: null, ui: null });
  applyTheme("dark", readAppearanceStorage());
  expect(initialAppearanceThemes().dark?.fonts).toEqual({ code: null, ui: null });
  for (const font of ["--font-ui", "--font-prose", "--font-mono"])
    expect(document.documentElement.style.getPropertyValue(font)).toBe("");
});
