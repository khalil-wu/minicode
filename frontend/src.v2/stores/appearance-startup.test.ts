/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
import { installAppThemeTokens } from "../../tests/support/app-theme-tokens";

it("applies saved colors during the original renderer-store startup without opening Appearance", async () => {
  expect(getComputedStyle(document.documentElement).getPropertyValue("--surface-base")).toBe("");
  localStorage.setItem("minicode.theme", "light");
  localStorage.setItem("minicode.appearance.colors", JSON.stringify({ light: { surface: "#e8edf3", accent: "#267c51", ink: "#1a1c1f" }, dark: null }));
  localStorage.setItem("minicode.textScale", "1.125");
  localStorage.setItem("minicode.workbench.preferences", JSON.stringify({ composerSpellCheck: false }));
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) as MediaQueryList;
  try {
    vi.resetModules();
    const { useAppStore } = await import(".");
    expect(useAppStore.getState().settingsOpen).toBe(false);
    expect(useAppStore.getState().workbenchPreferences.composerSpellCheck).toBe(false);
    expect(useAppStore.getState().resolvedTheme).toBe("light");
    expect(document.documentElement.style.getPropertyValue("--surface-base")).toBe("#e8edf3");
    expect(document.documentElement.style.getPropertyValue("--accent-primary")).toBe("#267c51");
    expect(document.documentElement.style.getPropertyValue("--app-text-scale")).toBe("1.125");
    expect(localStorage.getItem("minicode.textScale")).toBe("1.125");
  } finally { localStorage.clear(); window.matchMedia = originalMatchMedia; }
});

it.each([
  { variant: "light", prefersLight: true, surface: "#ffffff", ink: "#1a1c1f", foreground: "#1a1c1f", under: "rgb(246, 246, 246)" },
  { variant: "dark", prefersLight: false, surface: "#181818", ink: "#ffffff", foreground: "#dfdfdf", under: "rgb(20, 20, 20)" },
] as const)("generates the absent $variant defaults during the original renderer-store startup", async ({ variant, prefersLight, surface, ink, foreground, under }) => {
  localStorage.clear();
  const root = document.documentElement;
  const originalStyle = root.style.cssText;
  const originalMatchMedia = window.matchMedia;
  const addedListeners = vi.spyOn(window, "addEventListener");
  const removeTokens = installAppThemeTokens();
  root.style.cssText = "";
  root.dataset.theme = variant;
  const editor = Object.fromEntries(["--editor-background", "--editor-foreground", "--editor-selection", "--editor-find-match"]
    .map(token => [token, getComputedStyle(root).getPropertyValue(token)]));
  window.matchMedia = query => ({ matches: query === "(prefers-color-scheme: light)" && prefersLight,
    addEventListener() {}, removeEventListener() {} }) as MediaQueryList;
  try {
    vi.resetModules();
    const { useAppStore, waitComposerDraftRecovery, waitEditorDraftRecovery } = await import(".");
    await Promise.all([waitComposerDraftRecovery(), waitEditorDraftRecovery()]);
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, themeMode: "system", resolvedTheme: variant,
      appearanceColors: { light: null, dark: null }, appearanceThemes: { light: null, dark: null } });
    expect(root.dataset.theme).toBe(variant);
    expect(root.dataset.codeTheme).toBeUndefined();
    expect(root.style.getPropertyValue("--codex-base-accent")).toBe("#339cff");
    expect(root.style.getPropertyValue("--codex-base-surface")).toBe(surface);
    expect(root.style.getPropertyValue("--codex-base-ink")).toBe(ink);
    expect(root.style.getPropertyValue("--text-primary")).toBe(foreground);
    for (const token of ["--desktop-shell-background", "--surface-sunken", "--workbench-sidebar"]) {
      expect(root.style.getPropertyValue(token)).toBe(under);
    }
    for (const [token, value] of Object.entries(editor)) {
      expect(root.style.getPropertyValue(token)).toBe("");
      expect(getComputedStyle(root).getPropertyValue(token)).toBe(value);
    }
    for (const key of ["minicode.theme", "minicode.appearance.light", "minicode.appearance.dark"]) {
      expect(localStorage.getItem(key)).toBeNull();
    }
  } finally {
    for (const [type, listener, options] of addedListeners.mock.calls) window.removeEventListener(type, listener, options);
    addedListeners.mockRestore();
    root.style.cssText = originalStyle;
    removeTokens(); localStorage.clear(); window.matchMedia = originalMatchMedia;
  }
});

it.each([[11, 24], [14.5, 24], [14.555, 13.555], [16, 24]])("restores a saved %spx base and %spx code without a legacy prose override", async (size, codeSize) => {
  localStorage.clear();
  localStorage.setItem("minicode.textScale", String(size / 14));
  localStorage.setItem("minicode.codeFontBase", "12");
  localStorage.setItem("minicode.codeTextScale", String(codeSize / 12));
  localStorage.setItem("minicode.workbench.preferences", JSON.stringify({ proseSize: 20, tabSize: 2 }));
  const root = document.documentElement;
  const savedRoot = root.style.cssText, savedBody = document.body.style.cssText;
  const addedListeners = vi.spyOn(window, "addEventListener");
  for (const element of [root, document.body]) {
    element.style.setProperty("--mc-font-reading", "20px");
    element.style.setProperty("--prose-font-size", "20px");
  }
  try {
    vi.resetModules();
    const { useAppStore, waitComposerDraftRecovery, waitEditorDraftRecovery } = await import(".");
    await Promise.all([waitComposerDraftRecovery(), waitEditorDraftRecovery()]);
    expect(useAppStore.getState().settingsOpen).toBe(false);
    expect(useAppStore.getState().textScale * 14).toBeCloseTo(size, 12);
    expect(useAppStore.getState().workbenchPreferences).toMatchObject({ proseSize: 20, tabSize: 2 });
    for (const element of [root, document.body]) {
      expect(element.style.getPropertyValue("--font-ui-size")).toBe(`${size}px`);
      expect(element.style.getPropertyValue("--text-base")).toBe(`${Math.round(size)}px`);
      expect(element.style.getPropertyValue("--mc-font-reading")).toBe("");
      expect(element.style.getPropertyValue("--prose-font-size")).toBe("");
    }
    expect(root.style.getPropertyValue("--font-code-size")).toBe(`${codeSize}px`);
    expect(JSON.parse(localStorage.getItem("minicode.workbench.preferences")!)).toMatchObject({ proseSize: 20 });
  } finally {
    for (const [type, listener, options] of addedListeners.mock.calls) window.removeEventListener(type, listener, options);
    addedListeners.mockRestore();
    root.style.cssText = savedRoot; document.body.style.cssText = savedBody; localStorage.clear();
  }
});

it("recovers cleanly on cold startup when appearance, permissions, and preferences localStorage are corrupted", async () => {
  localStorage.clear();
  localStorage.setItem("minicode.composer.permissionMode", "read-only");
  localStorage.setItem("minicode.appearance.light", "{truncated-json");
  localStorage.setItem("minicode.appearance.dark", JSON.stringify({
    colors: { accent: "#123456", surface: "#181818", ink: "#ffffff" },
    theme: { codeThemeId: "removed-legacy-theme-id", contrast: 60, opaqueWindows: false, semanticColors: { diffAdded: "#00ff00", diffRemoved: "#ff0000", skill: "#aabbcc" } },
  }));
  localStorage.setItem("minicode.appearance.themes", "{bad-legacy");
  localStorage.setItem("minicode.workbench.preferences", "null");
  localStorage.setItem("minicode.keyboard.bindings", "[null, 123]");
  localStorage.setItem("minicode.agentPromptDrafts", "null");
  localStorage.setItem("minicode.editor.review-kept", "null");
  const addedListeners = vi.spyOn(window, "addEventListener");
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) as MediaQueryList;
  try {
    vi.resetModules();
    const { useAppStore, waitComposerDraftRecovery, waitEditorDraftRecovery } = await import(".");
    await Promise.all([waitComposerDraftRecovery(), waitEditorDraftRecovery()]);
    expect(useAppStore.getState().permissionMode).toBe("confirm");
    expect(useAppStore.getState().appearanceColors.light).toBeNull();
    expect(useAppStore.getState().appearanceColors.dark).toEqual({ accent: "#123456", surface: "#181818", ink: "#ffffff" });
    expect(useAppStore.getState().appearanceThemes).toEqual({ light: null, dark: null });
    expect(useAppStore.getState().promptDrafts).toEqual({});
    expect(useAppStore.getState().agentEditReviewKept).toEqual({});
  } finally {
    for (const [type, listener, options] of addedListeners.mock.calls) window.removeEventListener(type, listener, options);
    addedListeners.mockRestore();
    localStorage.clear();
    window.matchMedia = originalMatchMedia;
  }
});

it("W7FE5-01: does not throw during startup migration when localStorage is full (QuotaExceededError)", async () => {
  localStorage.clear();
  localStorage.setItem("minicode.appearance.colors.light", JSON.stringify({ accent: "#123456", surface: "#ffffff", ink: "#111111" }));
  const originalSetItem = Storage.prototype.setItem;
  const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
    if (key.startsWith("minicode.appearance")) {
      throw new DOMException("Storage full", "QuotaExceededError");
    }
    return originalSetItem.call(this, key, value);
  });
  try {
    const { readAppearanceStorage, readAppearanceVariant } = await import("../lib/appearance-storage");
    expect(() => readAppearanceStorage()).not.toThrow();
    expect(() => readAppearanceVariant("light")).not.toThrow();
  } finally {
    setItemSpy.mockRestore();
    localStorage.clear();
  }
});

it.each([false, true])("restores pointer cursors from the correct owner during cold renderer startup (desktop=%s)", async desktop => {
  localStorage.clear();
  localStorage.setItem("minicode.usePointerCursors", "1");
  const previousRuntime = window.__MINICODE_RUNTIME__;
  if (desktop) window.__MINICODE_RUNTIME__ = { desktop: { preferences: {} } } as never;
  else delete window.__MINICODE_RUNTIME__;
  const root = document.documentElement, body = document.body;
  const rootStyle = root.style.cssText, bodyStyle = body.style.cssText;
  const addedListeners = vi.spyOn(window, "addEventListener");
  try {
    vi.resetModules();
    const { useAppStore, waitComposerDraftRecovery, waitEditorDraftRecovery } = await import(".");
    await Promise.all([waitComposerDraftRecovery(), waitEditorDraftRecovery()]);
    expect(useAppStore.getState().settingsOpen).toBe(false);
    expect(useAppStore.getState().pointerCursors).toBe(!desktop);
    expect(root.dataset.pointerCursors).toBe(String(!desktop));
    for (const element of [root, body]) expect(element.style.getPropertyValue("--cursor-interaction")).toBe(desktop ? "" : "pointer");
    expect(localStorage.getItem("minicode.usePointerCursors")).toBe("1");
  } finally {
    for (const [type, listener, options] of addedListeners.mock.calls) window.removeEventListener(type, listener, options);
    addedListeners.mockRestore();
    root.style.cssText = rootStyle; body.style.cssText = bodyStyle;
    window.__MINICODE_RUNTIME__ = previousRuntime;
    localStorage.clear();
  }
});
