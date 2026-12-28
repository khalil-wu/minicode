/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installAppThemeTokens } from "../../tests/support/app-theme-tokens";
import { emptyAppearanceColors } from "../lib/appearance-colors";
import { emptyAppearanceThemes } from "../lib/appearance-themes";
import { APPEARANCE_STORAGE_KEYS as keys, readAppearanceStorage, readAppearanceVariant, writeAppearanceVariant } from "../lib/appearance-storage";
import { useAppStore } from ".";

const media = vi.hoisted(() => ({ light: true, callbacks: new Set<() => void>() }));
const mediaQuery = vi.hoisted(() => (query: string) => ({
  get matches() { return query === "(prefers-color-scheme: light)" && media.light; },
  addEventListener: (_name: string, callback: () => void) => { if (query === "(prefers-color-scheme: light)") media.callbacks.add(callback); },
  removeEventListener: (_name: string, callback: () => void) => media.callbacks.delete(callback),
}));
vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { writable: true, value: mediaQuery }));
const highlighting = vi.hoisted(() => ({ prepare: vi.fn(async () => {}) }));
vi.mock("../lib/code-highlighting", () => ({ prepareCodeHighlighting: highlighting.prepare }));
const colors = { accent: "#223344", surface: "#fafafa", ink: "#111111" };
const theme = { codeThemeId: "github" as const, contrast: 75, opaqueWindows: true,
  semanticColors: { diffAdded: "#22aa33", diffRemoved: "#aa3322", skill: "#aabbcc" } };
let removeTokens: () => void;
beforeEach(() => {
  vi.stubGlobal("matchMedia", mediaQuery); media.light = true;
  localStorage.clear(); removeTokens = installAppThemeTokens();
  highlighting.prepare.mockReset().mockResolvedValue(undefined);
  useAppStore.setState({ appearanceColors: emptyAppearanceColors(), appearanceThemes: emptyAppearanceThemes() });
  useAppStore.getState().setThemeMode("light");
});
afterEach(() => { localStorage.clear(); removeTokens(); vi.unstubAllGlobals(); });
const notify = (key: string | null, storageArea = localStorage) =>
  window.dispatchEvent(new StorageEvent("storage", { key, storageArea }));

it("adopts another window's mode and paired theme without touching drafts, attachments or editor models", () => {
  const before = useAppStore.getState();
  writeAppearanceVariant("dark", { colors, theme });
  localStorage.setItem(keys.mode, "dark");
  notify(keys.dark);
  const state = useAppStore.getState();
  expect(state).toMatchObject({ themeMode: "dark", resolvedTheme: "dark", appearanceColors: { dark: colors },
    appearanceThemes: { dark: theme } });
  expect(document.documentElement.style.getPropertyValue("--surface-base")).toBe(colors.surface);
  expect(document.documentElement.dataset.codeTheme).toBe("github");
  for (const key of ["draft", "attachments", "workspaceComposerDrafts", "editorTabs", "conversationWorkbenchStates"] as const) {
    expect(state[key]).toBe(before[key]);
  }
});

it("patches the latest persisted colors and retains the other window's matching theme and opposite variant", () => {
  // The peer write is persisted before its storage event reaches this window.
  writeAppearanceVariant("light", { colors, theme });
  writeAppearanceVariant("dark", { colors: { ...colors, surface: "#101010" }, theme: { ...theme, codeThemeId: "dracula" } });
  useAppStore.getState().setAppearanceColor("light", "accent", "#445566");
  expect(readAppearanceVariant("light")).toEqual({ colors: { ...colors, accent: "#445566" },
    theme: { ...theme, accentSource: "custom" } });
  expect(readAppearanceVariant("dark")).toEqual({ colors: { ...colors, surface: "#101010" },
    theme: { ...theme, codeThemeId: "dracula" } });
  expect(useAppStore.getState().appearanceColors).toEqual(readAppearanceStorage().appearanceColors);
});

it("does not let an old asynchronous theme import overwrite a newer peer edit", async () => {
  let finish!: () => void;
  highlighting.prepare.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const importing = useAppStore.getState().importAppearanceTheme("light", { codeThemeId: "dracula",
    theme: { ...colors, ...theme, accentSource: "custom" } });
  await vi.waitFor(() => expect(highlighting.prepare).toHaveBeenCalled());
  writeAppearanceVariant("light", { colors, theme });
  notify(keys.light);
  finish(); expect(await importing).toBe(false);
  expect(readAppearanceVariant("light")).toEqual({ colors, theme });
  expect(useAppStore.getState().appearanceThemes.light).toEqual(theme);
});

it("keeps a later local color edit when an earlier import finishes", async () => {
  let finish!: () => void;
  highlighting.prepare.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const importing = useAppStore.getState().importAppearanceTheme("light", { codeThemeId: "dracula",
    theme: { ...colors, ...theme, accentSource: "custom" } });
  await vi.waitFor(() => expect(highlighting.prepare).toHaveBeenCalled());
  useAppStore.getState().setAppearanceColor("light", "accent", "#998877");
  const edited = readAppearanceVariant("light");
  expect(edited.colors?.accent).toBe("#998877");
  finish(); expect(await importing).toBe(false);
  expect(readAppearanceVariant("light")).toEqual(edited);
  expect(useAppStore.getState().appearanceColors.light).toEqual(edited.colors);
  expect(useAppStore.getState().appearanceThemes.light).toEqual(edited.theme);
  expect(document.documentElement.dataset.codeTheme).toBe(edited.theme?.codeThemeId);
});

it("uses the latest storage snapshot on clear and ignores other storage areas and unrelated keys", () => {
  writeAppearanceVariant("light", { colors, theme }); notify(keys.light);
  localStorage.removeItem(keys.light);
  notify(keys.light, sessionStorage);
  notify("unrelated");
  expect(useAppStore.getState().appearanceColors.light).toEqual(colors);
  notify(null);
  expect(useAppStore.getState().appearanceColors.light).toBeNull();
  expect(document.documentElement.dataset.codeTheme).toBeUndefined();
});

it("repaints absent defaults from the registered system-color callback and retains explicit modes and authored work", () => {
  const state = useAppStore.getState();
  state.setThemeMode("system");
  expect(useAppStore.getState().resolvedTheme).toBe("light");
  expect(document.documentElement.style.getPropertyValue("--desktop-shell-background")).toBe("rgb(246, 246, 246)");
  media.light = false;
  expect(media.callbacks.size).toBeGreaterThan(0);
  media.callbacks.forEach(callback => callback());
  expect(useAppStore.getState()).toMatchObject({ themeMode: "system", resolvedTheme: "dark",
    appearanceColors: { light: null, dark: null }, appearanceThemes: { light: null, dark: null } });
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(document.documentElement.style.getPropertyValue("--desktop-shell-background")).toBe("rgb(20, 20, 20)");
  expect(document.documentElement.style.getPropertyValue("--codex-base-ink")).toBe("#ffffff");
  expect(document.documentElement.style.getPropertyValue("--text-primary")).toBe("#dfdfdf");
  expect(localStorage.getItem(keys.mode)).toBe("system");
  expect(readAppearanceVariant("light")).toEqual({ colors: null, theme: null });
  expect(readAppearanceVariant("dark")).toEqual({ colors: null, theme: null });
  state.setThemeMode("light");
  media.callbacks.forEach(callback => callback());
  expect(useAppStore.getState()).toMatchObject({ themeMode: "light", resolvedTheme: "light" });
  expect(document.documentElement.style.getPropertyValue("--desktop-shell-background")).toBe("rgb(246, 246, 246)");
  for (const key of ["draft", "attachments", "workspaceComposerDrafts", "editorTabs", "conversationWorkbenchStates"] as const) {
    expect(useAppStore.getState()[key]).toBe(state[key]);
  }
});

it.each(["light", "dark"] as const)("adopts another window's %s Codex reset without erasing its peer variant, Cursor palette or authored work", variant => {
  const state = useAppStore.getState();
  state.setThemeMode(variant);
  const root = document.documentElement;
  const editor = Object.fromEntries(["--editor-background", "--editor-foreground", "--editor-selection", "--editor-find-match"]
    .map(token => [token, getComputedStyle(root).getPropertyValue(token)]));
  const peer = variant === "light" ? "dark" : "light";
  writeAppearanceVariant(peer, { colors: { ...colors, surface: "#778899" }, theme });
  writeAppearanceVariant(variant, { colors, theme }); notify(keys[variant]);
  expect(root.style.getPropertyValue("--surface-base")).toBe(colors.surface);
  const savedPeer = localStorage.getItem(keys[peer]);
  writeAppearanceVariant(variant, { colors: null, theme: null });
  expect(useAppStore.getState().appearanceThemes[variant]).toEqual(theme);
  window.dispatchEvent(new StorageEvent("storage", { key: keys[variant], storageArea: localStorage,
    newValue: JSON.stringify({ colors, theme }) }));
  expect(useAppStore.getState()).toMatchObject({ themeMode: variant, resolvedTheme: variant,
    appearanceColors: { [variant]: null }, appearanceThemes: { [variant]: null } });
  expect(root.dataset.codeTheme).toBeUndefined();
  expect(root.style.getPropertyValue("--codex-base-accent")).toBe("#339cff");
  expect(root.style.getPropertyValue("--codex-base-ink")).toBe(variant === "light" ? "#1a1c1f" : "#ffffff");
  expect(root.style.getPropertyValue("--text-primary")).toBe(variant === "light" ? "#1a1c1f" : "#dfdfdf");
  expect(root.style.getPropertyValue("--desktop-shell-background")).toBe(variant === "light" ? "rgb(246, 246, 246)" : "rgb(20, 20, 20)");
  for (const [token, value] of Object.entries(editor)) {
    expect(root.style.getPropertyValue(token)).toBe("");
    expect(getComputedStyle(root).getPropertyValue(token)).toBe(value);
  }
  expect(localStorage.getItem(keys[peer])).toBe(savedPeer);
  expect(readAppearanceVariant(variant)).toEqual({ colors: null, theme: null });
  for (const key of ["draft", "attachments", "workspaceComposerDrafts", "editorTabs", "conversationWorkbenchStates"] as const) {
    expect(useAppStore.getState()[key]).toBe(state[key]);
  }
});
