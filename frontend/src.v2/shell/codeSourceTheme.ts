import { createContext, useContext, type CSSProperties } from "react";
import type { VSCodeWorkbenchChrome } from "../desktop/runtime";

export type CodeSourceThemeStyle = CSSProperties & Partial<Record<`--${string}`, string>>;

// A read-only projection of the current sourceChrome, including through React
// portals. The existing workbench presentation remains its only owner.
export const CodeSourceThemeContext = createContext<CodeSourceThemeStyle | undefined>(undefined);
export const useCodeSourceThemeStyle = () => useContext(CodeSourceThemeContext);

/** VS Code MIT registry roles; see NOTICE.source-code-theme. */
export function codeSourceThemeStyle(theme: VSCodeWorkbenchChrome["theme"]): CodeSourceThemeStyle | undefined {
  if (!theme) return undefined;
  const style: CodeSourceThemeStyle = {
    colorScheme: theme.type === "dark" || theme.type === "hcDark" ? "dark" : "light",
  };
  for (const [key, value] of Object.entries(theme.colors)) {
    if (key.startsWith("--vscode-") && typeof value === "string" && value.trim()) {
      style[key as `--${string}`] = value;
    }
  }
  const color = (...ids: string[]) => ids.map(id => style[`--vscode-${id.replaceAll(".", "-")}`])
    .find(value => value !== undefined);
  const bind = (names: `--${string}`[], value: string | undefined) => {
    // CSS-wide initial blocks inheritance of the unrelated app preset when a
    // role is absent. This new object never merges a previous theme snapshot.
    for (const name of names) style[name] = value ?? "initial";
  };

  bind(["--text-primary", "--codex-base-ink", "--source-chat-foreground"], color("foreground"));
  bind(["--text-secondary", "--text-tertiary", "--text-muted"], color("descriptionForeground"));
  bind(["--text-disabled"], color("disabledForeground"));
  bind(["--color-codex-editor-cursor"], color("input.foreground", "foreground"));
  bind(["--surface-base", "--surface-page", "--editor-background", "--codex-base-surface", "--source-chat-background"], color("editor.background"));
  bind(["--editor-foreground"], color("editor.foreground"));
  bind(["--surface-sunken", "--surface-sidebar", "--surface-panel", "--workbench-sidebar"], color("sideBar.background"));
  bind(["--surface-soft", "--surface-subtle", "--composer-background", "--codex-background-composer-surface",
    "--codex-background-control", "--codex-background-control-opaque"], color("input.background"));
  bind(["--surface-raised", "--workbench-tool"], color("editorWidget.background"));
  bind(["--surface-elevated", "--menu-surface", "--menu-background-color"], color("menu.background", "dropdown.background"));
  bind(["--surface-island", "--codex-surface-elevated-secondary", "--codex-model-picker-background"], color("dropdown.background"));
  bind(["--surface-hover", "--workbench-hover", "--composer-ghost-hover", "--codex-background-secondary-ghost-hover"], color("list.hoverBackground"));
  bind(["--surface-active", "--surface-selected", "--workbench-active"], color("list.activeSelectionBackground"));

  const border = color("editorWidget.border", "contrastBorder") ?? "transparent";
  bind(["--border-subtle", "--border-default", "--border-soft", "--border-strong", "--color-border",
    "--codex-border-subtle", "--codex-border-default", "--codex-border-strong"], border);
  bind(["--border-focus", "--focus-ring", "--codex-ring-secondary"], color("focusBorder"));
  bind(["--accent-primary", "--accent-gradient", "--codex-model-picker-accent"], color("button.background"));
  bind(["--accent-hover", "--accent-active", "--accent-gradient-active"], color("button.hoverBackground"));
  bind(["--text-on-accent", "--codex-model-picker-on-accent"], color("button.foreground"));
  bind(["--text-info", "--codex-link-primary-text"], color("textLink.foreground"));
  bind(["--codex-link-primary-text-hover"], color("textLink.activeForeground"));
  bind(["--state-danger", "--color-text-danger"], color("errorForeground"));
  bind(["--codex-context-tooltip-background"], color("editorHoverWidget.background", "editorWidget.background"));
  bind(["--codex-context-tooltip-text"], color("editorHoverWidget.foreground", "editorWidget.foreground", "foreground"));

  // Retain these existing surfaces' shadow geometry, using the live registry
  // color rather than the global preset's baked-in light/dark color.
  const shadow = color("widget.shadow");
  bind(["--codex-shadow-xl"], shadow ? `0 8px 16px -4px ${shadow}` : "none");
  bind(["--shadow-lg"], shadow ? `0 10px 30px ${shadow}` : "none");
  bind(["--codex-model-picker-overlay-shadow"],
    `0 0 0 .5px ${color("menu.border", "contrastBorder") ?? "transparent"}, ${shadow ? `0 8px 16px -4px ${shadow}` : "0 0 transparent"}`);
  bind(["--menu-shadow", "--shadow-popover"],
    `0 0 0 var(--hairline-width) ${border}, ${shadow ? `0 8px 24px -6px ${shadow}` : "0 0 transparent"}`);
  return style;
}
