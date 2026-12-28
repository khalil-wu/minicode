import { formatHex } from "culori";
import { z } from "zod";
import { defaultThemePreferences, type AppearanceThemeSelection, type AppearanceThemes } from "./appearance-themes";
import { fontStack, prepareThemeFonts } from "./theme-fonts";

export type AppearanceVariant = "light" | "dark";
export type AppearanceColorRole = "accent" | "surface" | "ink";
export type AppearanceColorValues = Record<AppearanceColorRole, string>;
export type AppearanceColors = Record<AppearanceVariant, AppearanceColorValues | null>;

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/).transform(value => value.toLowerCase());
export const appearanceColorValuesSchema = z.object({ accent: hexColor, surface: hexColor, ink: hexColor });
const colorValues = appearanceColorValuesSchema;
const savedColors = z.object({ light: colorValues.nullable(), dark: colorValues.nullable() });
export const emptyAppearanceColors = (): AppearanceColors => ({ light: null, dark: null });
// Codex desktop's normalized base colors also back inactive variants.
export const defaultAppearanceColors: Record<AppearanceVariant, AppearanceColorValues> = {
  light: { accent: "#339cff", surface: "#ffffff", ink: "#1a1c1f" },
  dark: { accent: "#339cff", surface: "#181818", ink: "#ffffff" },
};
export const parseAppearanceColors = (raw: string | null): AppearanceColors => {
  if (raw === null) return emptyAppearanceColors();
  try {
    const parsed: unknown = JSON.parse(raw);
    const full = savedColors.safeParse(parsed);
    if (full.success) return full.data;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const light = colorValues.nullable().safeParse(record.light);
      const dark = colorValues.nullable().safeParse(record.dark);
      return {
        light: light.success ? light.data : null,
        dark: dark.success ? dark.data : null,
      };
    }
  } catch {
    // Corrupted localStorage falls back to default colors rather than crashing startup.
  }
  return emptyAppearanceColors();
};

// Keep incomplete input local; commit only six hex digits.
export const colorInputDraft = (value: string) => `#${value.toUpperCase().replace(/[^0-9A-F]/g, "").slice(0, 6)}`;
export const completeColorInput = (value: string) => /^#[0-9A-F]{6}$/.test(value) ? value.toLowerCase() : null;

type RGB = [number, number, number];
const black: RGB = [0, 0, 0];
const white: RGB = [255, 255, 255];
const rgb = (color: string): RGB => [1, 3, 5].map(index => parseInt(color.slice(index, index + 2), 16)) as RGB;
const mix = (from: RGB, to: RGB, amount: number): RGB =>
  from.map((channel, index) => Math.round(channel + (to[index] - channel) * Math.min(1, Math.max(0, amount)))) as RGB;
const solid = (color: RGB) => `rgb(${color.join(", ")})`;
const alpha = (color: RGB, opacity: number) => `rgba(${color.join(", ")}, ${Math.min(1, Math.max(0, opacity)).toFixed(3).replace(/0+$/, "").replace(/\.$/, "")})`;
const luminance = (color: RGB) => color.map(channel => {
  const value = channel / 255;
  return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
}).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
const onAccent = (color: RGB) => {
  const [red, green, blue] = color;
  if (blue > red && blue > green) {
    const range = blue - Math.min(red, green);
    const hue = ((red - green) / range + 4) * 60;
    if (range / blue >= .8 && hue >= 205 && hue <= 212
      || range / blue >= .6 && hue >= 218 && hue <= 233 && luminance(color) <= .21) return solid(white);
  }
  return solid(luminance(color) > .179 ? black : white);
};

// Links and focus rings retain each native UI preset's colors until color or contrast edits
// activate the contrast selection shared by plain and tinted link surfaces.
type AccentTheme = readonly [accent: string, surface: string, ink: string, contrast: number, text: string, hover: string, ring: string];
type ChartColors = readonly [blue: string, purple: string];
const nativeChartColors: Partial<Record<AppearanceThemeSelection["codeThemeId"], Record<AppearanceVariant, ChartColors>>> = {
  "catppuccin": { light: ["#1e66f5", "#8839ef"], dark: ["#89b4fa", "#cba6f7"] },
  "everforest": { light: ["#3a94c5", "#df69ba"], dark: ["#7fbbb3", "#d699b6"] },
  "nord": { light: ["#81a1c1", "#b48ead"], dark: ["#81a1c1", "#b48ead"] },
  "rose-pine": { light: ["#56949f", "#907aa9"], dark: ["#9ccfd8", "#c4a7e7"] },
  "tokyo-night": { light: ["#7aa2f7", "#9d7cd8"], dark: ["#7aa2f7", "#9d7cd8"] },
};
const nativeAccentThemes: Record<AppearanceThemeSelection["codeThemeId"], Partial<Record<AppearanceVariant, AccentTheme>>> = {
  "codex": {
    light: ["#339cff", "#ffffff", "#1a1c1f", 45, "#0169cc", "#013566", "#0169cc"],
    dark: ["#339cff", "#181818", "#ffffff", 60, "#339cff", "#0285ff", "#0285ff"],
  },
  "absolutely": {
    light: ["#cc7d5e", "#f9f9f7", "#2d2d2b", 45, "#7a4b38", "#5c382a", "#7a4b38"],
    dark: ["#cc7d5e", "#2d2d2b", "#f9f9f7", 60, "#e6beaf", "#edd2c7", "#cc7d5e"],
  },
  "ayu": {
    dark: ["#e6b450", "#10141c", "#bfbdb6", 60, "#f3daa8", "#f6e5c2", "#e6b450"],
  },
  "catppuccin": {
    light: ["#8839ef", "#eff1f5", "#4c4f69", 45, "#52228f", "#3d1a6c", "#8839ef"],
    dark: ["#cba6f7", "#1e1e2e", "#cdd6f4", 60, "#e5d3fb", "#ede0fc", "#cba6f7"],
  },
  "dracula": {
    dark: ["#ff79c6", "#282a36", "#f8f8f2", 60, "#ffbce3", "#ffd0eb", "#ff79c6"],
  },
  "everforest": {
    light: ["#93b259", "#fdf6e3", "#5c6a72", 45, "#586b35", "#425028", "#586b35"],
    dark: ["#a7c080", "#2d353b", "#d3c6aa", 60, "#d3e0c0", "#e0e9d3", "#a7c080"],
  },
  "github": {
    light: ["#0969da", "#ffffff", "#1f2328", 45, "#074fa4", "#053f83", "#0969da"],
    dark: ["#1f6feb", "#0d1117", "#e6edf3", 60, "#b1cdf8", "#c7dbfa", "#1f6feb"],
  },
  "gruvbox": {
    light: ["#458588", "#fbf1c7", "#3c3836", 45, "#295052", "#1f3c3d", "#458588"],
    dark: ["#458588", "#282828", "#ebdbb2", 60, "#bed4d5", "#d1e1e1", "#458588"],
  },
  "linear": {
    light: ["#5e6ad2", "#fcfcfd", "#1b1b1b", 45, "#47509e", "#38407e", "#5e6ad2"],
    dark: ["#606acc", "#0f0f11", "#e3e4e6", 60, "#b0b5e6", "#c7cbed", "#606acc"],
  },
  "lobster": {
    dark: ["#ff5c5c", "#111827", "#e4e4e7", 60, "#ffaeae", "#ffc6c6", "#ff5c5c"],
  },
  "material": {
    dark: ["#80cbc4", "#212121", "#eeffff", 60, "#c0e5e2", "#d3edea", "#80cbc4"],
  },
  "matrix": {
    dark: ["#1eff5a", "#040805", "#b8ffca", 60, "#1eff5a", "#8fffad", "#1eff5a"],
  },
  "monokai": {
    dark: ["#99947c", "#272822", "#f8f8f2", 60, "#cccabe", "#dbdad1", "#99947c"],
  },
  "night-owl": {
    dark: ["#44596b", "#011627", "#d6deeb", 60, "#bec5cb", "#d0d6da", "#bec5cb"],
  },
  "nord": {
    dark: ["#88c0d0", "#2e3440", "#d8dee9", 60, "#c4e0e8", "#d5e9ef", "#88c0d0"],
  },
  "notion": {
    light: ["#3183d8", "#ffffff", "#37352f", 45, "#2562a2", "#1d4f82", "#3183d8"],
    dark: ["#3183d8", "#191919", "#d9d9d8", 60, "#98c1ec", "#b7d4f1", "#3183d8"],
  },
  "og": {
    dark: ["#10a37f", "#343541", "#d1d5db", 60, "#abdfd2", "#c3e8df", "#10a37f"],
  },
  "one": {
    light: ["#526fff", "#fafafa", "#383a42", 45, "#314399", "#253273", "#526fff"],
    dark: ["#4d78cc", "#282c34", "#abb2bf", 60, "#c1d0ed", "#d3ddf2", "#4d78cc"],
  },
  "oscurange": {
    dark: ["#f9b98c", "#0b0b0f", "#e6e6e6", 60, "#f9b98c", "#fcdcc6", "#f9b98c"],
  },
  "proof": {
    light: ["#3d755d", "#f5f3ed", "#2f312d", 45, "#2e5846", "#254638", "#3d755d"],
  },
  "raycast": {
    light: ["#ff6363", "#ffffff", "#030303", 45, "#993b3b", "#732d2d", "#993b3b"],
    dark: ["#ff6363", "#101010", "#fefefe", 60, "#ffb1b1", "#ffc8c8", "#ff6363"],
  },
  "rose-pine": {
    light: ["#d7827e", "#faf4ed", "#575279", 45, "#814e4c", "#613b39", "#814e4c"],
    dark: ["#ea9a97", "#232136", "#e0def4", 60, "#f5cdcb", "#f8dcdb", "#ea9a97"],
  },
  "sentry": {
    dark: ["#7055f6", "#2d2935", "#e6dff9", 60, "#cdc4fc", "#dbd5fd", "#cdc4fc"],
  },
  "solarized": {
    light: ["#b58900", "#fdf6e3", "#657b83", 45, "#6d5200", "#513e00", "#6d5200"],
    dark: ["#d30102", "#002b36", "#839496", 60, "#f0a6a6", "#f4c0c0", "#f0a6a6"],
  },
  "temple": {
    dark: ["#e4f222", "#02120c", "#c7e6da", 60, "#e4f222", "#f2f991", "#e4f222"],
  },
  "tokyo-night": {
    dark: ["#3d59a1", "#1a1b26", "#a9b1d6", 60, "#bbc5de", "#cfd6e8", "#bbc5de"],
  },
  "vercel": {
    light: ["#006aff", "#ffffff", "#171717", 40, "#0050bf", "#004099", "#006aff"],
    dark: ["#006efe", "#000000", "#ededed", 50, "#80b7ff", "#a6ccff", "#006efe"],
  },
  "vscode-plus": {
    light: ["#007acc", "#ffffff", "#000000", 45, "#005c99", "#00497a", "#007acc"],
    dark: ["#007acc", "#1e1e1e", "#d4d4d4", 60, "#a6d0ed", "#bfdef2", "#007acc"],
  },
  "xcode": {
    light: ["#0e0eff", "#ffffff", "#000000", 45, "#0b0bbf", "#080899", "#0e0eff"],
    dark: ["#5482ff", "#1f1f24", "#ffffff", 60, "#aac1ff", "#c3d3ff", "#5482ff"],
  },
};

type AccentRoles = readonly [text: string, hover: string, ring: string];
const nativeChatgptAccentColors: Partial<Record<AppearanceThemeSelection["codeThemeId"], Partial<Record<AppearanceVariant, AccentRoles>>>> = {
  catppuccin: { light: ["#1956ce", "#0b2558", "#1956ce"], dark: ["#a7c7fb", "#89b4fa", "#89b4fa"] },
  everforest: { light: ["#317ca5", "#153547", "#317ca5"], dark: ["#9fccc6", "#7fbbb3", "#7fbbb3"] },
  nord: { dark: ["#a1b9d1", "#81a1c1", "#81a1c1"] },
  "rose-pine": { light: ["#487c86", "#1f3539", "#487c86"], dark: ["#b5dbe2", "#9ccfd8", "#9ccfd8"] },
  "tokyo-night": { dark: ["#9bb9f9", "#7aa2f7", "#7aa2f7"] },
};

const linkContrastRatio = (text: RGB, background: RGB) => {
  const foreground = luminance(text) + .05, surface = luminance(background) + .05;
  return Math.max(foreground, surface) / Math.min(foreground, surface);
};
const linkLuminance = (color: RGB) => {
  const value = color.reduce((sum, channel, index) => sum + (channel / 255) ** 2.4 * [.2126729, .7151522, .072175][index], 0);
  return value >= .022 ? value : value + (.022 - value) ** 1.414;
};
const linkPerceptualContrast = (text: RGB, background: RGB) => {
  const ink = linkLuminance(text), surface = linkLuminance(background);
  if (Math.abs(surface - ink) < .0005) return 0;
  const value = surface > ink ? (surface ** .56 - ink ** .57) * 1.14 : (surface ** .65 - ink ** .62) * 1.14;
  return Math.abs(value) < .1 ? 0 : Math.abs((value > 0 ? value - .027 : value + .027) * 100);
};
const linkHex = (color: RGB) => "#" + color.map(channel => channel.toString(16).padStart(2, "0")).join("");
const linkBlend = (from: RGB, to: RGB, amount: number): RGB =>
  from.map((channel, index) => channel + (to[index] - channel) * amount) as RGB;

function appearanceAccentColors(colors: AppearanceColorValues, variant: AppearanceVariant, contrast: number, theme?: AppearanceThemeSelection | null): AccentRoles {
  const defaults = nativeAccentThemes.codex[variant]!;
  const preset = nativeAccentThemes[theme?.codeThemeId ?? "codex"][variant] ?? defaults;
  const [presetAccent, presetSurface, presetInk, presetContrast] = preset;
  const customPreset = preset !== defaults, chatgpt = theme?.accentSource === "chatgpt";
  const personalized = !chatgpt && (colors.accent.toLowerCase() !== presetAccent.toLowerCase()
    || !customPreset && theme?.accentSource === "custom");
  const editedSurface = colors.surface !== presetSurface || colors.ink !== presetInk || contrast !== presetContrast;
  if (!personalized && !editedSurface) {
    if (chatgpt && customPreset) return nativeChatgptAccentColors[theme.codeThemeId]?.[variant] ?? [defaults[4], defaults[5], defaults[6]];
    return [preset[4], preset[5], preset[6]];
  }

  const surface = rgb(colors.surface), accent = rgb(colors.accent);
  let backgrounds = [surface];
  if (personalized || customPreset && !chatgpt) {
    const tinted = (fill: RGB) => [surface, ...[.1, .17, .25].map(amount => linkBlend(surface, fill, amount))];
    const fill = [accent, black].find(candidate => linkContrastRatio(candidate, surface) >= 1.1
      && [black, white].some(text => tinted(candidate).every(background => linkContrastRatio(text, background) >= 4.5))) ?? white;
    backgrounds = tinted(fill);
  }
  const perceptualContrast = (text: RGB) => Math.min(...backgrounds.map(background => linkPerceptualContrast(text, background)));
  const darker = [.25, .4, .55, .75, 1].map(amount => linkHex(mix(accent, black, amount)));
  const lighter = [.5, .65, .75, .9, 1].map(amount => linkHex(mix(accent, white, amount)));
  const shades = perceptualContrast(black) > perceptualContrast(white) ? [...darker, ...lighter] : [...lighter, ...darker];
  const candidates = [colors.accent, ...shades, colors.ink]
    .filter(color => backgrounds.every(background => linkContrastRatio(rgb(color), background) >= 4.5));
  const text = candidates.find(color => perceptualContrast(rgb(color)) >= 60)
    ?? candidates.reduce((previous, color) => perceptualContrast(rgb(color)) > perceptualContrast(rgb(previous)) ? color : previous);
  const hover = candidates.slice(candidates.indexOf(text) + 1).find(color => color !== text)
    ?? candidates.find(color => color !== text) ?? text;
  return [text, hover, linkContrastRatio(accent, surface) >= 3 ? colors.accent : text];
}

/** Derive the chrome color tokens for a variant from the three authored colors.
 * Theme selection/import also supplies contrast and semantic colors. Typography
 * and TextMate syntax stay owned by their existing consumers.
 */
export function appearanceColorTokens(colors: AppearanceColorValues, variant: AppearanceVariant, theme?: AppearanceThemeSelection | null): Record<string, string> {
  const light = variant === "light";
  const defaults = defaultThemePreferences(variant);
  const original = defaultAppearanceColors[variant];
  const preferences = { ...defaults, ...theme };
  const [chartBlue, chartPurple] = nativeChartColors[theme?.codeThemeId ?? "codex"]?.[variant] ?? ["#0285ff", "#924ff7"];
  const baseline = defaults.contrast;
  const authoredContrast = preferences.contrast;
  const strength = authoredContrast / 100 + (authoredContrast - baseline) / 60 * .7;
  const contrast = authoredContrast <= baseline ? strength : baseline / 100 + (strength - baseline / 100) * 2;
  const surface = rgb(colors.surface), ink = rgb(colors.ink), accent = rgb(colors.accent);
  const fonts = preferences.fonts;
  const defaultDark = !light && colors.accent === original.accent && colors.surface === original.surface && colors.ink === original.ink
    && authoredContrast === baseline && preferences.opaqueWindows === defaults.opaqueWindows
    && fonts?.code == null && fonts?.codeFace == null && fonts?.ui == null && fonts?.uiFace == null
    && fonts?.content == null && fonts?.contentFace == null
    && preferences.semanticColors.diffAdded === defaults.semanticColors.diffAdded
    && preferences.semanticColors.diffRemoved === defaults.semanticColors.diffRemoved;
  // The native default keeps white as the authored ink while rendering prose
  // with gray-fixed-150. Theme identity and skill color do not enter this check.
  const foregroundColor = defaultDark ? "#dfdfdf" : colors.ink;
  const foreground = rgb(foregroundColor);
  const editorOpaque = solid(mix(surface, light ? white : ink, light ? .12 : .07));
  const under = solid(mix(surface, light ? ink : black, (light ? .04 : .16) + (authoredContrast - baseline) * (light ? .0012 : .0015)));
  const controlColor = mix(surface, light ? white : ink, light ? .09 + contrast * .04 : .06 + contrast * .05);
  const control = solid(controlColor);
  const elevatedColor = mix(surface, light ? white : ink, light ? .16 + contrast * .12 : .08 + contrast * .08);
  const elevated = solid(elevatedColor);
  // Soft actions and segmented state use foreground alpha, independently of
  // the elevated secondary surface (which can be pure white).
  const soft = alpha(foreground, .025);
  const selected = alpha(foreground, .05);
  const neutralSoft = light ? alpha(mix(surface, white, .08 + contrast * .08), .96) : alpha(ink, .02 + contrast * .02);
  const hover = alpha(ink, light ? .08 + contrast * .04 : .05 + contrast * .03);
  const active = alpha(ink, light ? .16 + contrast * .08 : .07 + contrast * .05);
  const accentText = light ? colors.accent : solid(mix(accent, white, .3 + contrast * .15));
  const [linkText, linkTextHover, ring] = appearanceAccentColors(colors, variant, authoredContrast, theme);
  const accentSoft = solid(mix(light ? surface : black, accent, light ? .11 + contrast * .04 : .2 + contrast * .08));
  const accentSelected = solid(mix(light ? surface : black, accent, light ? .13 + contrast * .05 : .22 + contrast * .12));
  const accentHover = solid(mix(light ? surface : black, accent, light ? .12 + contrast * .045 : .21 + contrast * .1));
  const defaultCodexPalette = colors.accent.toLowerCase() === original.accent.toLowerCase()
    && colors.surface.toLowerCase() === original.surface.toLowerCase()
    && authoredContrast === baseline
    && (!theme?.codeThemeId || theme.codeThemeId === "codex");
  const defaultFrame = defaultCodexPalette && colors.ink.toLowerCase() === original.ink.toLowerCase();
  const textSelection = defaultCodexPalette ? (light ? "#e5f3ff" : "#00284d") : accentSelected;
  const border = alpha(ink, .06 + contrast * .04);
  const borderHeavy = alpha(ink, light ? .09 + contrast * .06 : .12 + contrast * .06);
  const borderLight = alpha(ink, light ? .04 + contrast * .02 : .03 + contrast * .02);
  const secondaryHover = alpha(ink, light ? .04 + contrast * .03 : .06 + contrast * .03);
  const focus = light ? colors.accent : alpha(mix(accent, white, .3 + contrast * .15), .7 + contrast * .1);
  const muted = alpha(ink, .45 + contrast * .1);
  const semantic = theme?.semanticColors;
  return {
    "--codex-base-accent": colors.accent,
    "--composer-send-accent": defaultCodexPalette && light ? "#2c67c5" : colors.accent,
    "--codex-base-surface": colors.surface,
    "--codex-base-ink": colors.ink,
    "--desktop-shell-background": under,
    "--desktop-page-frame": defaultFrame ? (light ? "#fbfbfb" : "#1e1e1e") : under,
    "--composer-project-background": defaultFrame ? (light ? "#f5f5f5" : "#282828") : under,
    "--app-color-background-editor-opaque": editorOpaque,
    "--desktop-frame-border": border,
    "--surface-sunken": under,
    "--surface-base": colors.surface,
    "--surface-sidebar": under,
    "--surface-page": colors.surface,
    "--surface-soft": soft,
    "--surface-selected": selected,
    "--codex-surface-secondary": under,
    "--codex-border-subtle": borderLight,
    "--codex-border-default": border,
    "--codex-border-strong": borderHeavy,
    // webview.asar v26.1218.51550: 953835.37b8cf3858.js@30293,@30513 emits --app-color-border / --app-color-border-heavy / --app-color-border-light;
    // a22ebfba2edf.css@228195,@228506,@233923,@234032,@234154 & c1686baad7bb.css@260145,@260456,@265873,@265982,@266104 alias --color-border* to them.
    "--color-border-subtle": borderLight,
    "--color-border": border,
    "--color-border-strong": borderHeavy,
    "--codex-background-secondary-ghost-hover": secondaryHover,
    "--codex-background-secondary-soft": alpha(ink, .04 + contrast * .02),
    "--codex-background-secondary-soft-hover": secondaryHover,
    "--codex-background-text-selection": textSelection,
    // 953835.37b8cf3858.js maps the settings search animation to the active accent.
    "--app-color-background-accent-active": accentSelected,
    "--color-background-attribution-highlight": "var(--app-color-background-accent-active)",
    "--codex-background-secondary-soft-alpha": secondaryHover,
    "--codex-background-neutral-soft-alpha": neutralSoft,
    "--codex-background-control": alpha(controlColor, .96),
    "--codex-background-control-opaque": control,
    "--codex-background-primary-solid-hover": light ? "#303030" : "#ededed",
    "--surface-panel": solid(mix(surface, light ? white : ink, light ? .18 + contrast * .008 : .03 + contrast * .03)),
    "--surface-raised": elevated,
    "--codex-surface-tertiary": light ? solid(mix(mix(surface, white, .08 + contrast * .08), ink, .04 + contrast * .02)) : editorOpaque,
    "--codex-surface-elevated": alpha(elevatedColor, .96),
    "--codex-background-composer-surface": elevated,
    "--surface-hover": secondaryHover,
    "--surface-active": active,
    "--workbench-sidebar": under,
    "--workbench-tool": control,
    "--menu-surface": control,
    "--workbench-hover": secondaryHover,
    "--workbench-active": active,
    "--app-color-simple-scrim": alpha(light ? black : ink, .08 + .04 * contrast),
    "--text-primary": foregroundColor,
    "--codex-icon-primary": light ? colors.ink : alpha(ink, .82 + contrast * .14),
    "--codex-text-foreground-secondary": alpha(ink, .65 + contrast * .1),
    "--codex-text-foreground-tertiary": light ? muted : alpha(ink, .42 + contrast * .13),
    "--text-secondary": alpha(foreground, .65),
    "--text-muted": muted,
    "--text-disabled": muted,
    "--text-on-accent": onAccent(accent),
    "--codex-switch-track-checked": theme?.accentSource === "custom" || (theme?.codeThemeId && theme.codeThemeId !== "codex") ? colors.accent : "#0285ff",
    "--text-info": accentText,
    "--border-subtle": border,
    "--border-soft": borderLight,
    "--border-strong": borderHeavy,
    "--border-focus": focus,
    "--focus-ring": focus,
    "--codex-ring-secondary": ring,
    "--accent-primary": colors.accent,
    "--accent-secondary": accentText,
    "--codex-link-primary-text": linkText,
    "--codex-link-primary-text-hover": linkTextHover,
    "--codex-chart-blue": chartBlue,
    "--codex-chart-purple": chartPurple,
    "--codex-text-chat-accent-purple": light ? "#7e14d0" : "#c8a4fb",
    "--accent-strong": colors.accent,
    "--accent-hover": colors.accent,
    "--accent-active": colors.accent,
    "--accent-soft": accentSoft,
    "--codex-editor-find-match-background": accentHover,
    "--state-info": accentText,
    "--state-info-soft": accentSoft,
    "--command-accent": colors.accent,
    "--command-accent-strong": accentText,
    "--command-border": focus,
    "--editor-background": solid(mix(surface, light ? white : ink, light ? .12 : .07)),
    "--editor-foreground": colors.ink,
    "--editor-line-number": muted,
    "--editor-line-number-active": colors.ink,
    "--editor-line-highlight": control,
    "--editor-selection": accentSelected,
    "--editor-selection-inactive": accentSoft,
    "--editor-indent-guide": border,
    "--editor-indent-guide-active": borderHeavy,
    "--editor-widget": elevated,
    "--editor-ghost-foreground": muted,
    "--editor-border": borderHeavy,
    "--editor-widget-selection": hover,
    "--editor-find-match": accentSelected,
    "--editor-find-range": accentSoft,
    ...(semantic ? {
      "--diff-added-foreground": semantic.diffAdded,
      "--diff-removed-foreground": semantic.diffRemoved,
      "--diff-added-background": alpha(rgb(semantic.diffAdded), light ? .15 : .23),
      "--diff-removed-background": alpha(rgb(semantic.diffRemoved), light ? .15 : .23),
      "--diff-added-word-background": alpha(rgb(semantic.diffAdded), light ? .15 : .23),
      "--diff-removed-word-background": alpha(rgb(semantic.diffRemoved), light ? .15 : .23),
      "--diff-add-text": semantic.diffAdded,
      "--diff-del-text": semantic.diffRemoved,
      "--diff-add-bg": alpha(rgb(semantic.diffAdded), light ? .15 : .23),
      "--diff-del-bg": alpha(rgb(semantic.diffRemoved), light ? .15 : .23),
    } : {}),
  };
}

const appliedRoots = new WeakSet<HTMLElement>();
const ownedTokens = Object.keys(appearanceColorTokens({ accent: "#000000", surface: "#000000", ink: "#ffffff" }, "dark", {
  codeThemeId: "vscode-plus", contrast: 60, opaqueWindows: false,
  semanticColors: { diffAdded: "#000000", diffRemoved: "#000000", skill: "#000000" },
}));
const baseTokens: Record<AppearanceColorRole, string> = { accent: "--codex-base-accent", surface: "--codex-base-surface", ink: "--codex-base-ink" };

export const effectiveAppearanceColors = (): AppearanceColorValues => {
  const style = getComputedStyle(document.documentElement);
  return Object.fromEntries(Object.entries(baseTokens).map(([role, token]) => [role, formatHex(style.getPropertyValue(token).trim())!])) as AppearanceColorValues;
};

export function applyAppearanceColors(variant: AppearanceVariant, saved: AppearanceColors, themes?: AppearanceThemes) {
  const root = document.documentElement;
  const theme = themes?.[variant];
  const fonts = theme?.fonts;
  for (const [property, key, base] of [
    ["--font-ui", "ui", "var(--font-app)"], ["--font-prose", "content", "var(--font-app)"],
    ["--font-mono", "code", "var(--font-mono-default)"],
  ] as const) {
    const family = fonts?.[key];
    if (family) root.style.setProperty(property, `${fontStack(family, fonts?.[`${key}Face`])}, ${base}`);
    else root.style.removeProperty(property!);
  }
  void prepareThemeFonts(fonts);
  if (!fonts?.content && fonts?.ui) root.style.setProperty("--font-prose", "var(--font-ui)");
  if (theme) root.dataset.codeTheme = theme.codeThemeId;
  else delete root.dataset.codeTheme;
  if (appliedRoots.has(root)) {
    for (const token of ownedTokens) root.style.removeProperty(token);
    appliedRoots.delete(root);
  }
  const colors = saved[variant];
  for (const [token, value] of Object.entries(appearanceColorTokens(colors ?? defaultAppearanceColors[variant], variant, theme))) {
    // Font and window preferences repaint chrome; authored colors retain the
    // existing ownership of the Cursor editor palette.
    if (colors === null && token.startsWith("--editor-")) continue;
    root.style.setProperty(token, value);
  }
  appliedRoots.add(root);
}
