import { defaultAppearanceColors, type AppearanceColorValues, type AppearanceVariant } from "../../lib/appearance-colors";
import { defaultThemePreferences, type AppearanceThemeSelection } from "../../lib/appearance-themes";
import { fontStack } from "../../lib/theme-fonts";
import { nativeVisualizationColorTokens, type NativeVisualizationTheme } from "./native/visualization-color-roles.js";
import { nativeVisualizationSemanticTokens } from "./native/visualization-semantic-roles.js";
import { nativeVisualizationSeries } from "./native/visualization-series.js";
import presets from "./native/visualization-presets.json";
import { nativeVisualizationRoleNames, nativeVisualizationChromeRoleNames,
  type NativeVisualizationAppearance, type ResolvedNativeVisualizationRoles,
  type VisualizationChromeVariables } from "./visualization-theme";
import "./native/visualization-appearance-roles.css";

type PresetSeed = Omit<Partial<NativeVisualizationTheme>, "semanticColors" | "fonts"> & {
  semanticColors?: Partial<NativeVisualizationTheme["semanticColors"]>;
  fonts?: Partial<NativeVisualizationTheme["fonts"]>;
};
const nativePresets: Record<string, Partial<Record<AppearanceVariant, PresetSeed>>> = presets;

/** AVc2/lf1q resolve the preset; the actual saved colors and faces remain authored. */
function selectedNativeTheme(variant: AppearanceVariant, colors: AppearanceColorValues | null,
  selection: AppearanceThemeSelection | null) {
  const presetId = selection?.codeThemeId ?? "codex";
  const pair = nativePresets[presetId];
  const seed = pair?.[variant];
  const palette = (seed ?? pair?.[variant === "light" ? "dark" : "light"])?.palette;
  const defaults = { ...defaultAppearanceColors[variant], ...defaultThemePreferences(variant),
    fonts: { code: null, ui: null } };
  const preset: NativeVisualizationTheme = { ...defaults, ...seed,
    accentSource: seed === undefined ? "chatgpt" : "custom",
    fonts: { ...defaults.fonts, ...seed?.fonts },
    semanticColors: { ...defaults.semanticColors, ...seed?.semanticColors }, presetId, palette };
  const theme: NativeVisualizationTheme = { ...defaults, ...selection, ...colors,
    fonts: selection?.fonts ?? defaults.fonts, presetId, palette };
  return { preset, theme };
}

/** o6lh resolves each role through a real CSS property on an inherited measuring element. */
function propertyHint(name: string): Extract<keyof CSSStyleDeclaration, string> | null {
  if (name === "--font-sans" || name === "--font-mono") return "fontFamily";
  if (name.includes("weight")) return "fontWeight";
  if (name.startsWith("--text-") && !name.includes("line-height") || name === "--codex-chat-font-size") return "fontSize";
  if (name === "--text-sm--line-height" || name === "--text-base--line-height" || name === "--line-height-composer") return "lineHeight";
  if (name.startsWith("--radius-") || name === "--composer-surface-border-radius") return "borderRadius";
  if (name.startsWith("--color-") || name.startsWith("--codex-theme-accent-") || name === "--link-primary-text-color") return "color";
  if (name.includes("shadow")) return "boxShadow";
  if (name === "--composer-layout-surface-fill") return "backgroundColor";
  if (name === "--composer-layout-surface-backdrop-filter") return "backdropFilter";
  if (name === "--padding-composer-input") return "padding";
  if (name === "--spacing" || name.includes("height") || name.includes("width") || name.includes("margin")
    || name.includes("spacing") || name.includes("padding")) return "paddingInlineStart";
  return null;
}

function resolvedRole(style: CSSStyleDeclaration, measuring: HTMLElement, name: string) {
  const authored = style.getPropertyValue(name).trim();
  const hint = propertyHint(name);
  if (authored.length === 0 || hint === null) return authored;
  const properties = measuring.style as unknown as Record<string, string>;
  properties[hint] = `var(${name})`;
  return (getComputedStyle(measuring) as unknown as Record<string, string>)[hint].trim();
}

/** Native o6lh accepts resolved hex/rgb/srgb colors and has an explicit default accent. */
function seriesAccent(value: string, variant: AppearanceVariant) {
  const hex = value.trim().match(/^#([\da-f]{6})(?:[\da-f]{2})?$/i)?.[1];
  if (hex !== undefined) return `#${hex.toLowerCase()}`;
  const rgb = value.trim().match(/^rgba?\((.*)\)$/i)?.[1];
  const srgb = value.trim().match(/^color\(\s*srgb\s+(.*)\)$/i)?.[1];
  const channels = (rgb ?? srgb)?.split("/")[0].trim().split(/[,\s]+/).filter(Boolean).slice(0, 3).map(Number);
  if (channels?.length !== 3 || channels.some(Number.isNaN)) return variant === "dark" ? "#83c3ff" : "#339cff";
  return `#${channels.map(channel => Math.round(Math.max(0, Math.min(255, channel * (srgb === undefined ? 1 : 255))))
    .toString(16).padStart(2, "0")).join("")}`;
}

/** The visualization owns its native role scope; app chrome continues to own its own tokens. */
export function resolveOrdinaryVisualizationAppearance({ variant, colors, selection, textScale, pointerCursors }: {
  variant: AppearanceVariant; colors: AppearanceColorValues | null; selection: AppearanceThemeSelection | null;
  textScale: number; pointerCursors: boolean;
}): { appearance: NativeVisualizationAppearance; chromeVariables: VisualizationChromeVariables } {
  const { preset, theme } = selectedNativeTheme(variant, colors, selection);
  const derived = nativeVisualizationColorTokens(theme, variant);
  const semantic = nativeVisualizationSemanticTokens({ theme, preset, variant, surface: theme.surface,
    contentSurface: derived.surfaceUnder, defaultAccent: theme.accent });
  const variables: Record<string, string> = { ...derived.variables, "--app-color-text-secondary": "initial",
    "--app-color-text-primary-solid": "initial", ...semantic.variables };
  if (semantic.personalized) Object.assign(variables, {
    "--color-button-accent": "var(--color-background-accent-solid)",
    "--color-button-accent-hover": "var(--color-background-accent-solid-hover)",
    "--color-button-accent-active": "var(--color-background-accent-solid-active)",
    "--color-token-on-accent": "var(--color-text-accent-solid)", "--legacy-accent-link": "initial",
  });
  else {
    if (semantic.editedSurface) variables["--legacy-accent-link"] = "var(--color-text-accent)";
    Object.assign(variables, { "--color-background-accent-action": "var(--color-button-accent)",
      "--color-background-accent-action-hover": "var(--color-button-accent-hover)",
      "--color-background-accent-action-active": "var(--color-button-accent-active)",
      "--color-text-accent-action": "var(--color-token-on-accent)" });
  }
  const owner = document.createElement("div");
  owner.dataset.visualizationAppearanceRoles = "";
  owner.dataset.codexWindowType = "electron";
  owner.dataset.theme = variant;
  owner.dataset.appearancePreset = theme.presetId;
  owner.style.display = "none";
  owner.style.colorScheme = variant;
  owner.setAttribute("aria-hidden", "true");
  for (const [name, value] of Object.entries(variables)) owner.style.setProperty(name, value);
  const uiSize = Number((14 * textScale).toFixed(12));
  for (const [name, value] of Object.entries({ "--font-ui-size": `${uiSize}px`, "--text-base": `${Math.round(14 * textScale)}px`,
    "--text-sm": `${Math.round(13 * textScale)}px`, "--text-xs": `${Math.round(12 * textScale)}px`,
    "--cursor-interaction": pointerCursors ? "pointer" : "default" })) owner.style.setProperty(name, value);
  for (const [key, property] of [["ui", "--font-ui-family"], ["code", "--font-code-family"], ["content", "--font-content-family"]] as const) {
    const family = theme.fonts[key];
    if (family) owner.style.setProperty(property, fontStack(family, theme.fonts[`${key}Face`]));
  }
  const composer = owner.appendChild(document.createElement("div"));
  composer.dataset.visualizationComposerRoles = "";
  const measuring = composer.appendChild(document.createElement("div"));
  document.body.appendChild(owner);
  try {
    const style = getComputedStyle(composer);
    measuring.style.fontSize = `var(--text-sm)`;
    const roles = Object.fromEntries(nativeVisualizationRoleNames.map(name => [name, resolvedRole(style, measuring, name)])) as ResolvedNativeVisualizationRoles;
    const chromeVariables = Object.fromEntries(nativeVisualizationChromeRoleNames.map(name => [name, resolvedRole(style, measuring, name)])) as VisualizationChromeVariables;
    return { appearance: { theme: variant, roles,
      series: nativeVisualizationSeries(seriesAccent(roles["--codex-theme-accent-text"], variant), variant) }, chromeVariables };
  } finally { owner.remove(); }
}
