import type { VisualizationStyleVariables, VisualizationTheme } from "./visualization-document";

export const nativeVisualizationRoleNames = [
  "--color-surface", "--color-surface-elevated-secondary", "--color-text", "--codex-theme-accent-text",
  "--codex-theme-accent-background-subtle", "--color-border", "--color-border-strong", "--color-border-primary-outline",
  "--color-ring", "--color-background-primary-soft-alpha", "--color-codex-description", "--color-text-inverse",
  "--color-text-warning", "--color-chart-blue", "--color-chart-orange", "--color-chart-green", "--color-chart-red",
  "--color-chart-purple", "--color-chart-yellow", "--font-mono", "--font-sans", "--codex-chat-font-size",
  "--text-base", "--text-sm", "--text-sm--line-height", "--text-xs", "--font-ui-weight",
  "--spacing-button-toolbar-inline", "--radius-lg", "--radius-2xl", "--radius-md", "--radius-sm",
  "--codex-corner-shape", "--cursor-interaction", "--viewer-header-height-compact", "--viewer-header-height",
  "--color-background-info-solid", "--color-text-info",
] as const;
export type NativeVisualizationRoleName = typeof nativeVisualizationRoleNames[number];
export type ResolvedNativeVisualizationRoles = Readonly<Record<NativeVisualizationRoleName, string>>;

export interface NativeVisualizationAppearance {
  theme: VisualizationTheme;
  roles: ResolvedNativeVisualizationRoles;
  /** o6lh's native OKLCH series-2 through series-6 outputs, already resolved. */
  series: readonly [string, string, string, string, string];
}

/**
 * o6lh.r8 projects fully resolved native roles. Its hidden measuring element
 * reads text-sm before resolving text-sm--line-height; cursor comes from body.
 * qBrZ/preset/gmjH owners resolve colors before this projection. No MiniCode
 * surface, focus or syntax-color alias substitutes for a missing source role.
 */
export function nativeVisualizationStyleVariables(appearance: NativeVisualizationAppearance, options: {
  variant: "inline" | "live";
  background?: string;
  includeReviewColors?: boolean;
  pageHeaderDensity?: "compact" | "normal";
}): VisualizationStyleVariables {
  const roles = appearance.roles;
  const foreground = roles["--color-text"];
  const accent = roles["--codex-theme-accent-text"];
  const popover = roles["--color-surface-elevated-secondary"];
  const radius = roles["--radius-lg"];
  return {
    ...(options.pageHeaderDensity === undefined ? {} : { "--page-header-clearance": roles[
      options.pageHeaderDensity === "compact" ? "--viewer-header-height-compact" : "--viewer-header-height"] }),
    ...(options.includeReviewColors ? { "--color-background-info-solid": roles["--color-background-info-solid"],
      "--color-text-info": roles["--color-text-info"] } : {}),
    "--accent": roles["--codex-theme-accent-background-subtle"], "--accent-foreground": accent,
    "--background": options.variant === "live" ? popover : options.background ?? roles["--color-surface"],
    "--border": roles["--color-border"], "--border-strong": roles["--color-border-strong"],
    "--card": `color-mix(in oklab, ${foreground} 5%, transparent)`, "--card-foreground": foreground,
    "--corner-shape": roles["--codex-corner-shape"], "--control-spacing": roles["--spacing-button-toolbar-inline"],
    "--cursor-interaction": roles["--cursor-interaction"], "--destructive": roles["--color-text-warning"],
    "--font-mono": roles["--font-mono"], "--font-sans": roles["--font-sans"],
    "--font-size-base": roles[options.variant === "live" ? "--text-sm" : "--codex-chat-font-size"],
    "--font-weight-normal": options.variant === "live" ? "400" : roles["--font-ui-weight"],
    ...(options.variant === "live" ? { "--font-line-height-base": roles["--text-sm--line-height"],
      "--font-size-small": `max(11px, ${roles["--text-xs"]})`, "--icon-size": "18px" } : {}),
    "--foreground": foreground, "--input": roles["--color-border-primary-outline"],
    "--muted": `color-mix(in srgb, ${foreground} 10%, transparent)`, "--muted-foreground": roles["--color-codex-description"],
    "--popover": popover, "--popover-foreground": foreground, "--primary": accent,
    "--primary-foreground": roles["--color-text-inverse"], "--radius": radius, "--radius-lg": radius,
    "--radius-2xl": roles["--radius-2xl"], "--radius-md": roles["--radius-md"], "--radius-sm": roles["--radius-sm"],
    "--ring": roles["--color-ring"], "--secondary": roles["--color-background-primary-soft-alpha"],
    "--secondary-foreground": foreground,
    "--blue": roles["--color-chart-blue"], "--orange": roles["--color-chart-orange"], "--green": roles["--color-chart-green"],
    "--red": roles["--color-chart-red"], "--purple": roles["--color-chart-purple"], "--yellow": roles["--color-chart-yellow"],
    "--visualize-paint-gutter": "5px", "--viz-series-1": accent,
    "--viz-series-2": appearance.series[0], "--viz-series-3": appearance.series[1], "--viz-series-4": appearance.series[2],
    "--viz-series-5": appearance.series[3], "--viz-series-6": appearance.series[4],
  };
}

/** Final native roles after desktop, theme, preset, composer and window owners resolve them. */
export const nativeVisualizationChromeRoleNames = [
  "--spacing", "--font-sans", "--font-mono", "--font-ui-weight", "--font-weight-medium", "--font-weight-semibold",
  "--text-base", "--text-base--line-height", "--text-sm", "--text-sm--line-height", "--text-heading-md",
  "--leading-normal", "--tracking-normal", "--codex-chat-font-size", "--cursor-interaction",
  "--color-text", "--color-text-secondary", "--color-text-tertiary", "--color-text-danger", "--link-primary-text-color",
  "--color-codex-description", "--color-surface", "--color-surface-elevated", "--color-surface-elevated-secondary",
  "--color-surface-tertiary", "--color-dialog-overlay", "--color-border", "--color-border-subtle",
  "--color-border-primary-outline", "--color-border-danger-outline", "--color-background-danger-surface",
  "--color-background-primary-soft", "--color-background-primary-solid", "--color-background-primary-solid-hover",
  "--color-text-primary-solid", "--color-background-secondary-ghost-hover", "--color-ring",
  "--radius-md", "--radius-lg", "--radius-xl", "--radius-2xl", "--radius-3xl", "--radius-full",
  "--radius-button-action", "--codex-corner-shape", "--blur-xl", "--shadow-md", "--shadow-lg", "--shadow-2xl",
  "--default-transition-duration", "--default-transition-timing-function", "--spacing-token-button-composer-sm",
  "--transition-duration-relaxed", "--ease-enter-snappy",
  "--composer-layout-surface-fill", "--composer-layout-surface-backdrop-filter", "--composer-layout-surface-shadow",
  "--composer-surface-border-radius", "--composer-corner-shape", "--line-height-composer", "--min-height-composer",
  "--padding-composer-input", "--spacing-composer-input-footer", "--opacity-composer-placeholder",
  "--markdown-space", "--thread-content-max-width", "--thread-content-margin", "--thread-wide-block-inline-shift",
  "--padding-toolbar", "--markdown-wide-block-max-width",
] as const;
export type NativeVisualizationChromeRoleName = typeof nativeVisualizationChromeRoleNames[number];
export type VisualizationChromeVariables = Readonly<Record<NativeVisualizationChromeRoleName, string>>;
