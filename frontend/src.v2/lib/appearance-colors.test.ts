/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installAppThemeTokens } from "../../tests/support/app-theme-tokens";
import { appearanceColorTokens, applyAppearanceColors, colorInputDraft, completeColorInput, defaultAppearanceColors, effectiveAppearanceColors, emptyAppearanceColors, parseAppearanceColors, type AppearanceColorValues, type AppearanceVariant } from "./appearance-colors";
import { defaultThemePreferences, type AppearanceThemeSelection } from "./appearance-themes";

const darkDefaults = { codeThemeId: "codex" as const, ...defaultThemePreferences("dark"),
  fonts: { code: null, ui: null, content: null } };

describe("Codex chrome color contracts", () => {
  it("retains the desktop frame and project strip only for the original palettes", () => {
    const dark = appearanceColorTokens(defaultAppearanceColors.dark, "dark", darkDefaults);
    expect(dark["--desktop-page-frame"]).toBe("#1e1e1e");
    expect(dark["--desktop-shell-background"]).toBe(dark["--surface-sunken"]);
    expect(dark["--composer-project-background"]).toBe("#282828");
    expect(appearanceColorTokens(defaultAppearanceColors.light, "light")["--desktop-page-frame"]).toBe("#fbfbfb");
    const custom = appearanceColorTokens({ ...defaultAppearanceColors.light, surface: "#e8e8f0" }, "light");
    expect(custom["--desktop-shell-background"]).toBe(custom["--surface-sunken"]);
    expect(custom["--desktop-page-frame"]).toBe(custom["--surface-sunken"]);
    expect(appearanceColorTokens(defaultAppearanceColors.light, "light")["--composer-send-accent"]).toBe("#2c67c5");
    expect(custom["--composer-send-accent"]).toBe(custom["--codex-base-accent"]);
  });

  it("keeps partial hex drafts separate from the six-digit committed value", () => {
    expect(colorInputDraft(" #ab!2c ")).toBe("#AB2C");
    expect(completeColorInput("#AB2C")).toBeNull();
    expect(completeColorInput(colorInputDraft("abcDEF-extra"))).toBe("#abcdef");
    expect(parseAppearanceColors(null)).toEqual({ light: null, dark: null });
    expect(parseAppearanceColors('{"light":{"surface":"#FFEEDD","accent":"#336699","ink":"#112233"},"dark":null}')).toEqual({ light: { surface: "#ffeedd", accent: "#336699", ink: "#112233" }, dark: null });
    expect(parseAppearanceColors('{"light":{"surface":"red"},"dark":{}}')).toEqual({ light: null, dark: null });
    expect(parseAppearanceColors("{corrupt-json")).toEqual({ light: null, dark: null });
  });

  it("matches Source Pba/Bba/Rba RGB results at dark default contrast 60", () => {
    const tokens = appearanceColorTokens({ accent: "#2468ac", surface: "#101010", ink: "#d0d0d0" }, "dark");
    expect(tokens["--surface-base"]).toBe("#101010");
    expect(tokens["--workbench-sidebar"]).toBe("rgb(13, 13, 13)");
    expect(tokens["--workbench-tool"]).toBe("rgb(33, 33, 33)");
    expect(tokens["--editor-background"]).toBe("rgb(29, 29, 29)");
    expect(tokens["--editor-selection"]).toBe("rgb(11, 30, 50)");
    expect(tokens["--codex-editor-find-match-background"]).toBe("rgb(10, 28, 46)");
    expect(tokens["--codex-background-secondary-soft-alpha"]).toBe("rgba(208, 208, 208, 0.078)");
    expect(tokens["--codex-background-secondary-soft"]).toBe("rgba(208, 208, 208, 0.052)");
    expect(tokens["--codex-text-foreground-secondary"]).toBe("rgba(208, 208, 208, 0.71)");
    expect(tokens["--text-secondary"]).toBe("rgba(208, 208, 208, 0.65)");
    expect(tokens["--text-on-accent"]).toBe("rgb(255, 255, 255)");
    expect(tokens["--text-info"]).toBe("rgb(121, 163, 204)");
  });

  it("matches Source Pba/Bba/Iba RGB results at light default contrast 45", () => {
    const tokens = appearanceColorTokens({ accent: "#2468ac", surface: "#e1e2e3", ink: "#202122" }, "light");
    expect(tokens["--surface-base"]).toBe("#e1e2e3");
    expect(tokens["--workbench-sidebar"]).toBe("rgb(217, 218, 219)");
    expect(tokens["--editor-background"]).toBe("rgb(229, 229, 230)");
    expect(tokens["--text-primary"]).toBe("#202122");
    expect(tokens["--accent-primary"]).toBe("#2468ac");
    expect(tokens["--codex-editor-find-match-background"]).toBe("rgb(198, 209, 219)");
    expect(tokens["--codex-background-secondary-soft-alpha"]).toBe("rgba(32, 33, 34, 0.053)");
    expect(tokens["--codex-background-secondary-soft"]).toBe("rgba(32, 33, 34, 0.049)");
    expect(tokens["--codex-text-foreground-secondary"]).toBe("rgba(32, 33, 34, 0.695)");
    expect(tokens["--text-info"]).toBe("#2468ac");
    expect(Object.keys(tokens).some(key => /font|--fs-|--fw-|line-height|syntax/.test(key))).toBe(false);
  });

  it.each([
    ["dark", "#d0d0d0", 20, "rgba(208, 208, 208, 0.385)", "rgba(208, 208, 208, 0.052)"],
    ["dark", "#d0d0d0", 60, "rgba(208, 208, 208, 0.498)", "rgba(208, 208, 208, 0.078)"],
    ["dark", "#d0d0d0", 80, "rgba(208, 208, 208, 0.611)", "rgba(208, 208, 208, 0.104)"],
    ["light", "#202122", 20, "rgba(32, 33, 34, 0.441)", "rgba(32, 33, 34, 0.037)"],
    ["light", "#202122", 45, "rgba(32, 33, 34, 0.495)", "rgba(32, 33, 34, 0.053)"],
    ["light", "#202122", 80, "rgba(32, 33, 34, 0.647)", "rgba(32, 33, 34, 0.099)"],
  ] as const)("matches MR1J row colors for %s ink %s at contrast %i", (variant, ink, contrast, foreground, hover) => {
    const tokens = appearanceColorTokens({ ...defaultAppearanceColors[variant], ink }, variant,
      { codeThemeId: "codex", ...defaultThemePreferences(variant), contrast });
    expect(tokens["--codex-text-foreground-tertiary"]).toBe(foreground);
    expect(tokens["--codex-background-secondary-ghost-hover"]).toBe(hover);
    expect(tokens["--codex-background-secondary-soft-hover"]).toBe(hover);
  });

  it.each([
    ["light", 20, "0.038", "0.641"], ["light", 80, "0.079", "0.847"],
    ["dark", 20, "0.035", "0.623"], ["dark", 80, "0.069", "0.797"],
  ] as const)("derives MR1J badge colors from custom %s ink at contrast %i", (variant, contrast, background, foreground) => {
    const tokens = appearanceColorTokens({ ...defaultAppearanceColors[variant], ink: "#5588aa" }, variant,
      { codeThemeId: "codex", ...defaultThemePreferences(variant), contrast });
    expect(tokens["--codex-background-secondary-soft"]).toBe(`rgba(85, 136, 170, ${background})`);
    expect(tokens["--codex-text-foreground-secondary"]).toBe(`rgba(85, 136, 170, ${foreground})`);
  });

  it("keeps native white raw ink separate from the default dark foreground and its alpha roles", () => {
    const tokens = appearanceColorTokens(defaultAppearanceColors.dark, "dark", darkDefaults);
    expect(tokens["--codex-base-accent"]).toBe("#339cff");
    expect(tokens["--codex-base-surface"]).toBe("#181818");
    expect(tokens["--codex-base-ink"]).toBe("#ffffff");
    expect(tokens["--codex-editor-find-match-background"]).toBe("rgb(14, 42, 69)");
    expect(tokens["--text-primary"]).toBe("#dfdfdf");
    expect(tokens["--text-secondary"]).toBe("rgba(223, 223, 223, 0.65)");
    expect(tokens["--surface-selected"]).toBe("rgba(223, 223, 223, 0.05)");
    expect(tokens["--codex-background-secondary-soft-alpha"]).toBe("rgba(255, 255, 255, 0.078)");
    expect(tokens["--codex-background-secondary-soft"]).toBe("rgba(255, 255, 255, 0.052)");
    expect(tokens["--codex-text-foreground-secondary"]).toBe("rgba(255, 255, 255, 0.71)");
    expect(tokens["--app-color-simple-scrim"]).toBe("rgba(255, 255, 255, 0.104)");
    expect(tokens["--editor-foreground"]).toBe("#ffffff");
  });

  it.each([
    { variant: "light", under: "rgb(246, 246, 246)", border: "rgba(26, 28, 31, 0.078)",
      heavy: "rgba(26, 28, 31, 0.117)", subtle: "rgba(26, 28, 31, 0.049)", hover: "rgba(26, 28, 31, 0.053)" },
    { variant: "dark", under: "rgb(20, 20, 20)", border: "rgba(255, 255, 255, 0.084)",
      heavy: "rgba(255, 255, 255, 0.156)", subtle: "rgba(255, 255, 255, 0.042)", hover: "rgba(255, 255, 255, 0.078)" },
  ] as const)("projects the native desktop Markdown color roles for $variant", ({ variant, under, border, heavy, subtle, hover }) => {
    // Installed qBrZ/F5h5 desktop defaults, independently recorded in the theme audit.
    const tokens = appearanceColorTokens(defaultAppearanceColors[variant], variant);
    expect(tokens).toMatchObject({
      "--codex-surface-secondary": under,
      "--codex-border-default": border,
      "--codex-border-strong": heavy,
      "--codex-border-subtle": subtle,
      "--codex-background-secondary-ghost-hover": hover,
    });
  });

  it("keeps ChatGPT switch blue for default codex and applies authored accent for custom accentSource or named presets", () => {
    const colors = { ...defaultAppearanceColors.dark, accent: "#2468ac" };
    expect(appearanceColorTokens(colors, "dark", darkDefaults)["--codex-switch-track-checked"]).toBe("#0285ff");
    expect(appearanceColorTokens(colors, "dark", { ...darkDefaults, accentSource: "custom" })["--codex-switch-track-checked"]).toBe("#2468ac");
    expect(appearanceColorTokens(colors, "dark", { ...darkDefaults, codeThemeId: "github" })["--codex-switch-track-checked"]).toBe("#2468ac");
  });

  const face = { family: "Fixture", fullName: "Fixture Medium", postscriptName: "Fixture-Medium" };
  const changedDefaults: { change: string; colors?: Partial<AppearanceColorValues>; theme?: Partial<AppearanceThemeSelection> }[] = [
    { change: "accent", colors: { accent: "#2468ac" } },
    { change: "surface", colors: { surface: "#101317" } },
    { change: "ink", colors: { ink: "#eeeeee" } },
    { change: "contrast", theme: { contrast: 61 } },
    { change: "opaque windows", theme: { opaqueWindows: true } },
    { change: "UI font", theme: { fonts: { ...darkDefaults.fonts, ui: "Fixture" } } },
    { change: "code font", theme: { fonts: { ...darkDefaults.fonts, code: "Fixture" } } },
    { change: "content font", theme: { fonts: { ...darkDefaults.fonts, content: "Fixture" } } },
    { change: "UI face", theme: { fonts: { ...darkDefaults.fonts, uiFace: face } } },
    { change: "code face", theme: { fonts: { ...darkDefaults.fonts, codeFace: face } } },
    { change: "content face", theme: { fonts: { ...darkDefaults.fonts, contentFace: face } } },
    { change: "added diff color", theme: { semanticColors: { ...darkDefaults.semanticColors, diffAdded: "#123456" } } },
    { change: "removed diff color", theme: { semanticColors: { ...darkDefaults.semanticColors, diffRemoved: "#654321" } } },
  ];
  it.each(changedDefaults)("uses authored ink when the native default's $change changes", ({ colors: patch, theme }) => {
    const colors = { ...defaultAppearanceColors.dark, ...patch };
    const tokens = appearanceColorTokens(colors, "dark", { ...darkDefaults, ...theme });
    expect(tokens["--text-primary"]).toBe(colors.ink);
    expect(tokens["--codex-base-ink"]).toBe(colors.ink);
  });

  it("does not use accent source, code preset identity or skill color to identify the native default", () => {
    const tokens = appearanceColorTokens(defaultAppearanceColors.dark, "dark", {
      ...darkDefaults, codeThemeId: "github", accentSource: "custom",
      semanticColors: { ...darkDefaults.semanticColors, skill: "#654321" },
    });
    expect(tokens["--text-primary"]).toBe("#dfdfdf");
    expect(tokens["--codex-base-ink"]).toBe("#ffffff");
    expect(appearanceColorTokens(defaultAppearanceColors.dark, "dark")["--text-primary"]).toBe("#dfdfdf");
  });

  it.each([
    { variant: "dark", contrast: 60, scrim: "rgba(208, 208, 208, 0.104)" },
    { variant: "dark", contrast: 85, scrim: "rgba(208, 208, 208, 0.147)" },
    { variant: "light", contrast: 45, scrim: "rgba(0, 0, 0, 0.098)" },
    { variant: "light", contrast: 30, scrim: "rgba(0, 0, 0, 0.085)" },
  ] as const)("derives the Source simple scrim for $variant contrast $contrast", ({ variant, contrast, scrim }) => {
    const tokens = appearanceColorTokens({ accent: "#2468ac", surface: "#101010", ink: "#d0d0d0" }, variant,
      { codeThemeId: "codex", ...defaultThemePreferences(variant), contrast });
    expect(tokens["--app-color-simple-scrim"]).toBe(scrim);
  });

  it("uses Source foreground alpha roles on the saved white light palette", () => {
    const tokens = appearanceColorTokens({ accent: "#0169cc", surface: "#ffffff", ink: "#0d0d0d" }, "light");
    expect(tokens["--surface-soft"]).toBe("rgba(13, 13, 13, 0.025)");
    expect(tokens["--surface-selected"]).toBe("rgba(13, 13, 13, 0.05)");
    expect(tokens["--surface-raised"]).toBe("rgb(255, 255, 255)");
    const dark = appearanceColorTokens({ accent: "#0169cc", surface: "#101010", ink: "#ededed" }, "dark");
    expect(dark["--surface-soft"]).toBe("rgba(237, 237, 237, 0.025)");
    expect(dark["--surface-selected"]).toBe("rgba(237, 237, 237, 0.05)");
  });

  it.each([
    { variant: "dark", contrast: 85, info: "rgb(157, 187, 218)", sidebar: "rgb(13, 13, 13)", panel: "rgb(31, 31, 31)", control: "rgb(44, 44, 44)", secondary: "rgba(208, 208, 208, 0.65)" },
    { variant: "light", contrast: 30, info: "#2468ac", sidebar: "rgb(20, 20, 20)", panel: "rgb(59, 59, 59)", control: "rgb(39, 39, 39)", secondary: "rgba(208, 208, 208, 0.65)" },
  ] as const)("uses Source ess/tss/nss and custom textAccent at $variant contrast $contrast", ({ variant, contrast, info, sidebar, panel, control, secondary }) => {
    const tokens = appearanceColorTokens({ accent: "#2468ac", surface: "#101010", ink: "#d0d0d0" }, variant,
      { codeThemeId: "codex", ...defaultThemePreferences(variant), contrast });
    expect(tokens["--text-info"]).toBe(info);
    expect(tokens["--surface-sidebar"]).toBe(sidebar);
    expect(tokens["--surface-panel"]).toBe(panel);
    expect(tokens["--workbench-tool"]).toBe(control);
    expect(tokens["--text-secondary"]).toBe(secondary);
  });
});

describe("Codex primary link color ownership", () => {
  const cases: { name: string; variant: AppearanceVariant; colors?: Partial<AppearanceColorValues>;
    theme?: Partial<AppearanceThemeSelection>; text: string; hover: string }[] = [
    { name: "default light", variant: "light", text: "#0169cc", hover: "#013566" },
    { name: "default dark", variant: "dark", text: "#339cff", hover: "#0285ff" },
    { name: "custom light accent", variant: "light", colors: { accent: "#2468ac" }, theme: { accentSource: "custom" }, text: "#1b4e81", hover: "#163e67" },
    { name: "custom dark accent", variant: "dark", colors: { accent: "#2468ac" }, theme: { accentSource: "custom" }, text: "#b2cae2", hover: "#c8d9ea" },
    { name: "explicit custom light source at the original accent", variant: "light", theme: { accentSource: "custom" }, text: "#1f5e99", hover: "#174673" },
    { name: "explicit custom dark source at the original accent", variant: "dark", theme: { accentSource: "custom" }, text: "#99ceff", hover: "#b8dcff" },
    { name: "edited default light contrast", variant: "light", theme: { contrast: 46 }, text: "#2675bf", hover: "#1f5e99" },
    { name: "edited default dark contrast", variant: "dark", theme: { contrast: 61 }, text: "#99ceff", hover: "#b8dcff" },
    { name: "edited light surface", variant: "light", colors: { surface: "#101010" }, text: "#99ceff", hover: "#b8dcff" },
    { name: "edited dark ink", variant: "dark", colors: { ink: "#eeeeee" }, text: "#99ceff", hover: "#b8dcff" },
    { name: "Github light preset", variant: "light", colors: { accent: "#0969da", surface: "#ffffff", ink: "#1f2328" }, theme: { codeThemeId: "github", accentSource: "custom" }, text: "#074fa4", hover: "#053f83" },
    { name: "Github dark preset", variant: "dark", colors: { accent: "#1f6feb", surface: "#0d1117", ink: "#e6edf3" }, theme: { codeThemeId: "github", accentSource: "custom" }, text: "#b1cdf8", hover: "#c7dbfa" },
    { name: "Github dark edited accent", variant: "dark", colors: { accent: "#339cff", surface: "#0d1117", ink: "#e6edf3" }, theme: { codeThemeId: "github", accentSource: "custom" }, text: "#99ceff", hover: "#b8dcff" },
    { name: "Github light ChatGPT source", variant: "light", colors: { accent: "#0969da", surface: "#ffffff", ink: "#1f2328" }, theme: { codeThemeId: "github", accentSource: "chatgpt" }, text: "#0169cc", hover: "#013566" },
    { name: "Github dark ChatGPT source", variant: "dark", colors: { accent: "#1f6feb", surface: "#0d1117", ink: "#e6edf3" }, theme: { codeThemeId: "github", accentSource: "chatgpt" }, text: "#339cff", hover: "#0285ff" },
    { name: "Github dark edited surface", variant: "dark", colors: { accent: "#1f6feb", surface: "#808080", ink: "#e6edf3" }, theme: { codeThemeId: "github", accentSource: "custom" }, text: "#000000", hover: "#000000" },
    { name: "custom mixed surface", variant: "light", colors: { accent: "#199e80", surface: "#7e8389", ink: "#f9f8f7" }, theme: { accentSource: "custom" }, text: "#000000", hover: "#000000" },
    { name: "Absolutely light preset", variant: "light", colors: { accent: "#cc7d5e", surface: "#f9f9f7", ink: "#2d2d2b" }, theme: { codeThemeId: "absolutely", accentSource: "custom" }, text: "#7a4b38", hover: "#5c382a" },
    { name: "Absolutely dark preset", variant: "dark", colors: { accent: "#cc7d5e", surface: "#2d2d2b", ink: "#f9f9f7" }, theme: { codeThemeId: "absolutely", accentSource: "custom" }, text: "#e6beaf", hover: "#edd2c7" },
    { name: "Matrix raw accent link", variant: "dark", colors: { accent: "#1eff5a", surface: "#040805", ink: "#b8ffca" }, theme: { codeThemeId: "matrix", accentSource: "custom" }, text: "#1eff5a", hover: "#8fffad" },
    { name: "Proof light preset", variant: "light", colors: { accent: "#3d755d", surface: "#f5f3ed", ink: "#2f312d" }, theme: { codeThemeId: "proof", accentSource: "custom" }, text: "#2e5846", hover: "#254638" },
    { name: "Vercel native contrast", variant: "light", colors: { accent: "#006aff", surface: "#ffffff", ink: "#171717" }, theme: { codeThemeId: "vercel", accentSource: "custom", contrast: 40 }, text: "#0050bf", hover: "#004099" },
  ];

  it.each(cases)("uses native link colors for $name", ({ variant, colors, theme, text, hover }) => {
    const tokens = appearanceColorTokens({ ...defaultAppearanceColors[variant], ...colors }, variant,
      { codeThemeId: "codex", ...defaultThemePreferences(variant), ...theme });
    expect(tokens["--codex-link-primary-text"]).toBe(text);
    expect(tokens["--codex-link-primary-text-hover"]).toBe(hover);
  });

  it("keeps legacy authored accents without a saved source on the native custom path", () => {
    const tokens = appearanceColorTokens({ ...defaultAppearanceColors.dark, accent: "#2468ac" }, "dark");
    expect(tokens["--codex-link-primary-text"]).toBe("#b2cae2");
    expect(tokens["--codex-link-primary-text-hover"]).toBe("#c8d9ea");
  });

  it.each(["light", "dark"] as const)("keeps %s links independent of typography, opacity and semantic colors", variant => {
    const theme = { codeThemeId: "codex" as const, ...defaultThemePreferences(variant) };
    const tokens = appearanceColorTokens(defaultAppearanceColors[variant], variant, theme);
    const changed = appearanceColorTokens(defaultAppearanceColors[variant], variant, {
      ...theme, fonts: { ui: "Fixture UI", code: "Fixture Mono", content: "Fixture Content" }, opaqueWindows: true,
      semanticColors: { diffAdded: "#123456", diffRemoved: "#654321", skill: "#abcdef" },
    });
    expect(changed["--codex-link-primary-text"]).toBe(tokens["--codex-link-primary-text"]);
    expect(changed["--codex-link-primary-text-hover"]).toBe(tokens["--codex-link-primary-text-hover"]);
  });
});

describe("Codex secondary focus ring ownership", () => {
  it.each([
    { name: "low contrast custom accent", variant: "light", codeThemeId: "codex", colors: { accent: "#fefefe", surface: "#ffffff", ink: "#1a1c1f" }, ring: "#000000" },
    { name: "high contrast custom accent", variant: "dark", codeThemeId: "codex", colors: { accent: "#2468ac", surface: "#181818", ink: "#ffffff" }, ring: "#2468ac" },
    { name: "edited preset surface", variant: "dark", codeThemeId: "github", colors: { accent: "#1f6feb", surface: "#808080", ink: "#e6edf3" }, ring: "#000000" },
  ] as const)("matches native accent projection for $name", ({ variant, codeThemeId, colors, ring }) => {
    const theme = { ...defaultThemePreferences(variant), codeThemeId, accentSource: "custom" as const };
    expect(appearanceColorTokens(colors, variant, theme)["--codex-ring-secondary"]).toBe(ring);
  });

  it("keeps unedited default and preset rings distinct from their raw accent", () => {
    expect(appearanceColorTokens(defaultAppearanceColors.light, "light")["--codex-ring-secondary"]).toBe("#0169cc");
    expect(appearanceColorTokens(defaultAppearanceColors.dark, "dark")["--codex-ring-secondary"]).toBe("#0285ff");
    const colors = { accent: "#cc7d5e", surface: "#f9f9f7", ink: "#2d2d2b" };
    expect(appearanceColorTokens(colors, "light", { ...defaultThemePreferences("light"), codeThemeId: "absolutely", accentSource: "custom" })["--codex-ring-secondary"]).toBe("#7a4b38");
  });

  it("resolves ChatGPT accent roles through the selected preset's actual blue palette", () => {
    const colors = { accent: "#8839ef", surface: "#eff1f5", ink: "#4c4f69" };
    const preset = { ...defaultThemePreferences("light"), codeThemeId: "catppuccin" as const };
    expect(appearanceColorTokens(colors, "light", preset)).toMatchObject({
      "--codex-link-primary-text": "#1956ce", "--codex-link-primary-text-hover": "#0b2558", "--codex-ring-secondary": "#1956ce",
    });
    expect(appearanceColorTokens(colors, "light", { ...preset, accentSource: "custom" })["--codex-ring-secondary"]).toBe("#8839ef");
  });
});

describe("applied custom chrome colors", () => {
  let removeTokens: () => void;
  beforeEach(() => {
    removeTokens = installAppThemeTokens();
    document.documentElement.dataset.theme = "dark";
  });
  afterEach(() => {
    applyAppearanceColors("dark", emptyAppearanceColors());
    document.documentElement.style.removeProperty("--app-color-accent-purple");
    removeTokens();
  });

  it("registers the native default link pair before a saved theme is applied", () => {
    const root = document.documentElement;
    root.style.removeProperty("--codex-link-primary-text");
    root.style.removeProperty("--codex-link-primary-text-hover");
    expect(getComputedStyle(root).getPropertyValue("--codex-link-primary-text").trim()).toBe("#339cff");
    expect(getComputedStyle(root).getPropertyValue("--codex-link-primary-text-hover").trim()).toBe("#0285ff");
    root.dataset.theme = "light";
    expect(getComputedStyle(root).getPropertyValue("--codex-link-primary-text").trim()).toBe("#0169cc");
    expect(getComputedStyle(root).getPropertyValue("--codex-link-primary-text-hover").trim()).toBe("#013566");
  });

  it("matches tokens.css default --codex-border-* and --color-border* to tmDd output before a saved theme is applied", () => {
    const root = document.documentElement;
    const keys = [
      "--codex-border-subtle",
      "--codex-border-default",
      "--codex-border-strong",
      "--color-border-subtle",
      "--color-border",
      "--color-border-strong",
    ] as const;
    for (const variant of ["dark", "light"] as const) {
      root.dataset.theme = variant;
      for (const key of keys) root.style.removeProperty(key);
      const expected = appearanceColorTokens(defaultAppearanceColors[variant], variant);
      const style = getComputedStyle(root);
      for (const key of keys) {
        expect(style.getPropertyValue(key).trim().replace(/\s*,\s*/g, ", ")).toBe(expected[key]);
      }
    }
  });

  it("syncs --color-border-subtle, --color-border, and --color-border-strong dynamically alongside --codex-border-* on custom themes and reset", () => {
    const root = document.documentElement;
    applyAppearanceColors("light", { light: { ...defaultAppearanceColors.light, ink: "#202122" }, dark: null }, {
      light: { codeThemeId: "codex", ...defaultThemePreferences("light"), contrast: 80 },
      dark: null,
    });
    const lightExpected = appearanceColorTokens(
      { ...defaultAppearanceColors.light, ink: "#202122" },
      "light",
      { codeThemeId: "codex", ...defaultThemePreferences("light"), contrast: 80 },
    );
    expect(root.style.getPropertyValue("--color-border-subtle")).toBe(lightExpected["--codex-border-subtle"]);
    expect(root.style.getPropertyValue("--color-border")).toBe(lightExpected["--codex-border-default"]);
    expect(root.style.getPropertyValue("--color-border-strong")).toBe(lightExpected["--codex-border-strong"]);

    applyAppearanceColors("dark", { light: null, dark: { ...defaultAppearanceColors.dark, ink: "#d0d0d0" } }, {
      light: null,
      dark: { codeThemeId: "codex", ...defaultThemePreferences("dark"), contrast: 20 },
    });
    const darkExpected = appearanceColorTokens(
      { ...defaultAppearanceColors.dark, ink: "#d0d0d0" },
      "dark",
      { codeThemeId: "codex", ...defaultThemePreferences("dark"), contrast: 20 },
    );
    expect(root.style.getPropertyValue("--color-border-subtle")).toBe(darkExpected["--codex-border-subtle"]);
    expect(root.style.getPropertyValue("--color-border")).toBe(darkExpected["--codex-border-default"]);
    expect(root.style.getPropertyValue("--color-border-strong")).toBe(darkExpected["--codex-border-strong"]);

    root.dataset.theme = "dark";
    applyAppearanceColors("dark", emptyAppearanceColors());
    expect(root.style.getPropertyValue("--color-border-subtle")).toBe("rgba(255, 255, 255, 0.042)");
    expect(root.style.getPropertyValue("--color-border")).toBe("rgba(255, 255, 255, 0.084)");
    expect(root.style.getPropertyValue("--color-border-strong")).toBe("rgba(255, 255, 255, 0.156)");
  });

  it("replaces custom link colors when switching variants and restores the default source on reset", () => {
    const root = document.documentElement;
    const custom = { ...defaultAppearanceColors.dark, accent: "#2468ac" };
    applyAppearanceColors("dark", { light: null, dark: custom }, { light: null, dark: { ...darkDefaults, accentSource: "custom" } });
    expect(root.style.getPropertyValue("--codex-link-primary-text")).toBe("#b2cae2");
    expect(root.style.getPropertyValue("--codex-link-primary-text-hover")).toBe("#c8d9ea");
    expect(root.style.getPropertyValue("--accent-primary")).toBe("#2468ac");
    root.dataset.theme = "light";
    applyAppearanceColors("light", emptyAppearanceColors());
    expect(root.style.getPropertyValue("--codex-link-primary-text")).toBe("#0169cc");
    expect(root.style.getPropertyValue("--codex-link-primary-text-hover")).toBe("#013566");
    applyAppearanceColors("light", { light: defaultAppearanceColors.light, dark: null }, {
      light: { codeThemeId: "codex", ...defaultThemePreferences("light"), accentSource: "custom" }, dark: null,
    });
    expect(root.style.getPropertyValue("--codex-link-primary-text")).toBe("#1f5e99");
    expect(root.style.getPropertyValue("--codex-link-primary-text-hover")).toBe("#174673");
    applyAppearanceColors("light", emptyAppearanceColors());
    expect(root.style.getPropertyValue("--codex-link-primary-text")).toBe("#0169cc");
    expect(root.style.getPropertyValue("--codex-link-primary-text-hover")).toBe("#013566");
    expect(root.style.getPropertyValue("--accent-primary")).toBe("#339cff");
  });

  it("keeps model effort charts owned by the saved preset across custom accent edits, variant switches and reset", () => {
    const root = document.documentElement;
    const saved = { light: defaultAppearanceColors.light, dark: { ...defaultAppearanceColors.dark, accent: "#2468ac" } };
    const themes = {
      light: { ...defaultThemePreferences("light"), codeThemeId: "catppuccin" as const },
      dark: { ...darkDefaults, codeThemeId: "catppuccin" as const, accentSource: "custom" as const },
    };
    applyAppearanceColors("dark", saved, themes);
    expect(root.dataset.codeTheme).toBe("catppuccin");
    expect(root.style.getPropertyValue("--accent-primary")).toBe("#2468ac");
    expect(root.style.getPropertyValue("--codex-chart-blue")).toBe("#89b4fa");
    expect(root.style.getPropertyValue("--codex-chart-purple")).toBe("#cba6f7");
    root.dataset.theme = "light";
    applyAppearanceColors("light", saved, themes);
    expect(root.style.getPropertyValue("--codex-chart-blue")).toBe("#1e66f5");
    expect(root.style.getPropertyValue("--codex-chart-purple")).toBe("#8839ef");
    applyAppearanceColors("light", emptyAppearanceColors());
    expect(root.dataset.codeTheme).toBeUndefined();
    expect(root.style.getPropertyValue("--codex-chart-blue")).toBe("#0285ff");
    expect(root.style.getPropertyValue("--codex-chart-purple")).toBe("#924ff7");
  });

  it.each([
    { change: "fonts", theme: { ...darkDefaults, fonts: { ...darkDefaults.fonts, ui: "Fixture UI" } }, scrim: "rgba(255, 255, 255, 0.104)" },
    { change: "opaque windows", theme: { ...darkDefaults, opaqueWindows: true }, scrim: "rgba(255, 255, 255, 0.104)" },
    { change: "contrast", theme: { ...darkDefaults, contrast: 90 }, scrim: "rgba(255, 255, 255, 0.156)" },
  ])("recomputes chrome for $change with null saved colors while preserving the default Cursor editor palette", ({ theme, scrim }) => {
    const root = document.documentElement;
    const editor = { background: getComputedStyle(root).getPropertyValue("--editor-background"),
      foreground: getComputedStyle(root).getPropertyValue("--editor-foreground") };
    applyAppearanceColors("dark", emptyAppearanceColors(), { light: null, dark: theme });
    expect(effectiveAppearanceColors()).toEqual(defaultAppearanceColors.dark);
    expect(root.style.getPropertyValue("--text-primary")).toBe("#ffffff");
    expect(root.style.getPropertyValue("--app-color-simple-scrim")).toBe(scrim);
    expect(root.style.getPropertyValue("--editor-background")).toBe("");
    expect(root.style.getPropertyValue("--editor-foreground")).toBe("");
    expect(getComputedStyle(root).getPropertyValue("--editor-background")).toBe(editor.background);
    expect(getComputedStyle(root).getPropertyValue("--editor-foreground")).toBe(editor.foreground);
    applyAppearanceColors("dark", emptyAppearanceColors(), { light: null, dark: darkDefaults });
    expect(root.style.getPropertyValue("--text-primary")).toBe("#dfdfdf");
    expect(effectiveAppearanceColors().ink).toBe("#ffffff");
    applyAppearanceColors("dark", emptyAppearanceColors());
    expect(root.style.getPropertyValue("--codex-base-ink")).toBe("#ffffff");
    expect(root.style.getPropertyValue("--text-primary")).toBe("#dfdfdf");
    expect(effectiveAppearanceColors().ink).toBe("#ffffff");
    expect(getComputedStyle(root).getPropertyValue("--text-primary")).toBe("#dfdfdf");
  });

  it("replaces and resets the derived scrim while retaining the separate purple token owner", () => {
    const root = document.documentElement;
    root.style.setProperty("--app-color-accent-purple", "#123456");
    const colors = { accent: "#2468ac", surface: "#101010", ink: "#d0d0d0" };
    const dark = { codeThemeId: "codex" as const, ...defaultThemePreferences("dark"),
      semanticColors: { ...defaultThemePreferences("dark").semanticColors, skill: "#654321" } };
    applyAppearanceColors("dark", { light: null, dark: colors }, { light: null, dark });
    expect(root.style.getPropertyValue("--app-color-simple-scrim")).toBe("rgba(208, 208, 208, 0.104)");
    expect(root.style.getPropertyValue("--app-color-accent-purple")).toBe("#123456");
    applyAppearanceColors("light", { light: colors, dark: colors });
    expect(root.style.getPropertyValue("--app-color-simple-scrim")).toBe("rgba(0, 0, 0, 0.098)");
    expect(root.style.getPropertyValue("--app-color-accent-purple")).toBe("#123456");
    applyAppearanceColors("light", emptyAppearanceColors());
    expect(root.style.getPropertyValue("--app-color-simple-scrim")).toBe("rgba(0, 0, 0, 0.098)");
    expect(root.style.getPropertyValue("--app-color-accent-purple")).toBe("#123456");
  });

  it("uses the active accent for settings search highlights across theme changes", () => {
    const style = document.documentElement.style;
    const highlight = () => style.getPropertyValue("--color-background-attribution-highlight");
    const active = () => style.getPropertyValue("--app-color-background-accent-active");
    applyAppearanceColors("light", emptyAppearanceColors());
    expect(highlight()).toBe("var(--app-color-background-accent-active)");
    expect(active()).toBe("rgb(224, 240, 255)");
    applyAppearanceColors("dark", emptyAppearanceColors());
    expect(active()).toBe("rgb(15, 46, 74)");
    applyAppearanceColors("light", { light: { ...defaultAppearanceColors.light, accent: "#2468ac" }, dark: null });
    expect(active()).toBe("rgb(222, 232, 242)");
    expect(highlight()).toBe("var(--app-color-background-accent-active)");
  });

  it("derives Codex default blue text selection and lets custom themes override it", () => {
    expect(appearanceColorTokens(defaultAppearanceColors.light, "light")["--codex-background-text-selection"]).toBe("#e5f3ff");
    expect(appearanceColorTokens(defaultAppearanceColors.dark, "dark", darkDefaults)["--codex-background-text-selection"]).toBe("#00284d");
    const customAccent = appearanceColorTokens({ ...defaultAppearanceColors.light, accent: "#2468ac" }, "light");
    expect(customAccent["--codex-background-text-selection"]).toBe(customAccent["--editor-selection"]);
    const presetTheme = appearanceColorTokens(
      { accent: "#0969da", surface: "#ffffff", ink: "#1f2328" },
      "light",
      { codeThemeId: "github", ...defaultThemePreferences("light") },
    );
    expect(presetTheme["--codex-background-text-selection"]).toBe(presetTheme["--editor-selection"]);
  });

  it("emits and updates --codex-background-secondary-soft-hover dynamically with tmDd ink and contrast", () => {
    const style = document.documentElement.style;
    applyAppearanceColors("light", { light: { ...defaultAppearanceColors.light, ink: "#202122" }, dark: null }, {
      light: { codeThemeId: "codex", ...defaultThemePreferences("light"), contrast: 80 },
      dark: null,
    });
    expect(style.getPropertyValue("--codex-background-secondary-soft-hover")).toBe("rgba(32, 33, 34, 0.099)");
    applyAppearanceColors("dark", { light: null, dark: { ...defaultAppearanceColors.dark, ink: "#d0d0d0" } }, {
      light: null,
      dark: { codeThemeId: "codex", ...defaultThemePreferences("dark"), contrast: 20 },
    });
    expect(style.getPropertyValue("--codex-background-secondary-soft-hover")).toBe("rgba(208, 208, 208, 0.052)");
    applyAppearanceColors("dark", emptyAppearanceColors());
    expect(style.getPropertyValue("--codex-background-secondary-soft-hover")).toBe("rgba(255, 255, 255, 0.078)");
  });
});
