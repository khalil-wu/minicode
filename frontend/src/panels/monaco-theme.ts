import { formatHex, formatHex8 } from "culori";
import type { editor } from "monaco-editor";
import { useAppStore } from "../stores";
import type { ResolvedTheme } from "../stores/types";
import type * as Monaco from "monaco-editor";
import type { CodeThemeId } from "../lib/code-themes";
import { effectiveAppearanceColors } from "../lib/appearance-colors";
import { createDiffPalette, loadDiffCodeColors, monacoDiffPaletteColors } from "../lib/diff-palette";

export const miniCodeMonacoThemeName = (theme: ResolvedTheme) => `minicode-${theme}`;

export function defineMiniCodeMonacoTheme(monaco: { editor: { defineTheme: (name: string, theme: editor.IStandaloneThemeData) => void } }, theme: ResolvedTheme) {
  const revision = (themeRequests.get(monaco) ?? 0) + 1;
  themeRequests.set(monaco, revision);
  const style = getComputedStyle(document.documentElement);
  const color = (token: string) => formatHex8(style.getPropertyValue(token).trim())!;
  const optionalColor = (token: string, fallback: string) => {
    const raw = style.getPropertyValue(token).trim();
    return formatHex8(raw || fallback) ?? formatHex8(fallback)!;
  };
  const syntax = (token: string) => formatHex(style.getPropertyValue(token).trim())!.slice(1);
  const isLight = theme === "light";
  const { appMode, appearanceColors } = useAppStore.getState();
  const codeThemeId = document.documentElement.dataset.codeTheme as CodeThemeId | undefined;
  const useCodeDefaults = appMode === "code" && !appearanceColors[theme] && (!codeThemeId || codeThemeId === "codex");
  // VS Code's default Light Modern and Dark Modern editor surfaces.
  const background = useCodeDefaults ? (isLight ? "#ffffff" : "#1f1f1f") : color("--editor-background");
  // Installed theme-defaults/themes/light_modern.json foreground mapping.
  const foreground = useCodeDefaults && isLight ? "#3B3B3B" : color("--editor-foreground");
  const data: editor.IStandaloneThemeData = {
    base: theme === "light" ? "vs" : "vs-dark",
    inherit: false,
    rules: [
      { token: "", foreground: syntax("--editor-foreground") },
      { token: "identifier", foreground: syntax("--editor-foreground") },
      { token: "variable", foreground: syntax("--editor-foreground") },
      { token: "comment", foreground: syntax("--editor-syntax-comment") },
      { token: "comment.doc", foreground: syntax("--editor-syntax-comment") },
      { token: "keyword", foreground: syntax("--editor-syntax-keyword") },
      { token: "keyword.control", foreground: syntax("--editor-syntax-keyword") },
      { token: "keyword.operator", foreground: syntax("--editor-syntax-punctuation") },
      { token: "operator", foreground: syntax("--editor-syntax-punctuation") },
      { token: "string", foreground: syntax("--editor-syntax-string") },
      { token: "string.escape", foreground: syntax("--editor-syntax-number") },
      { token: "string.regexp", foreground: syntax("--editor-syntax-string") },
      { token: "regexp", foreground: syntax("--editor-syntax-string") },
      { token: "number", foreground: syntax("--editor-syntax-number") },
      { token: "constant", foreground: syntax("--editor-syntax-number") },
      { token: "type", foreground: syntax("--editor-syntax-type") },
      { token: "type.identifier", foreground: syntax("--editor-syntax-type") },
      { token: "class", foreground: syntax("--editor-syntax-type") },
      { token: "namespace", foreground: syntax("--editor-syntax-type") },
      { token: "function", foreground: syntax("--editor-syntax-function") },
      { token: "function.predefined", foreground: syntax("--editor-syntax-function") },
      { token: "variable.predefined", foreground: syntax("--editor-syntax-property") },
      { token: "variable.parameter", foreground: syntax("--editor-foreground") },
      { token: "tag", foreground: syntax("--editor-syntax-tag") },
      { token: "attribute.name", foreground: syntax("--editor-syntax-attribute") },
      { token: "attribute.value", foreground: syntax("--editor-syntax-string") },
      { token: "attribute.value.number", foreground: syntax("--editor-syntax-number") },
      { token: "metatag", foreground: syntax("--editor-syntax-comment") },
      { token: "delimiter", foreground: syntax("--editor-syntax-punctuation") },
      { token: "delimiter.tag", foreground: syntax("--editor-syntax-punctuation") },
      { token: "delimiter.bracket", foreground: syntax("--editor-syntax-punctuation") },
      { token: "invalid", foreground: syntax("--state-danger") },
    ],
    colors: {
      "editor.background": background,
      // Installed Light Modern/Dark Modern editor-group separators.
      "editorGroup.border": isLight ? "#E5E5E5" : "#FFFFFF17",
      ...(useCodeDefaults && isLight ? { foreground, "descriptionForeground": foreground, "icon.foreground": foreground } : {}),
      "editor.foreground": foreground,
      "editorGhostText.foreground": color("--editor-ghost-foreground"),
      "editorGutter.background": background,
      "editorLineNumber.foreground": color("--editor-line-number"),
      "editorLineNumber.activeForeground": color("--editor-line-number-active"),
      "editorCursor.foreground": color("--editor-foreground"),
      "editor.selectionBackground": color("--editor-selection"),
      "editor.inactiveSelectionBackground": color("--editor-selection-inactive"),
      "editor.selectionHighlightBackground": color("--editor-selection-inactive"),
      "editor.lineHighlightBackground": color("--editor-line-highlight"),
      "editorIndentGuide.background1": color("--editor-indent-guide"),
      "editorIndentGuide.activeBackground1": color("--editor-indent-guide-active"),
      "editorBracketHighlight.foreground1": color("--editor-bracket-1"),
      "editorBracketHighlight.foreground2": color("--editor-bracket-2"),
      "editorBracketHighlight.foreground3": color("--editor-bracket-3"),
      "editorBracketHighlight.foreground4": color("--editor-bracket-1"),
      "editorBracketHighlight.foreground5": color("--editor-bracket-2"),
      "editorBracketHighlight.foreground6": color("--editor-bracket-3"),
      "editorBracketMatch.background": color("--editor-selection-inactive"),
      "editorBracketMatch.border": color("--editor-indent-guide-active"),
      "editor.findMatchBackground": color("--editor-find-match"),
      "editor.findMatchHighlightBackground": color("--editor-find-range"),
      "editor.findRangeHighlightBackground": isLight ? "#b4b4b440" : "#3a3d4166",
      "editorWidget.background": color("--editor-widget"),
      "editorWidget.foreground": color("--editor-foreground"),
      "editorWidget.border": color("--editor-border"),
      "widget.border": useCodeDefaults ? (isLight ? "#E5E5E5" : "#313131") : color("--editor-border"),
      "editorWidget.resizeBorder": optionalColor("--accent-primary", isLight ? "#005fb8" : "#0078d4"),
      "editorHoverWidget.background": color("--editor-widget"),
      "editorHoverWidget.foreground": color("--editor-foreground"),
      "editorHoverWidget.border": color("--editor-border"),
      "editorSuggestWidget.background": color("--editor-widget"),
      "editorSuggestWidget.border": color("--editor-border"),
      "editorSuggestWidget.foreground": color("--editor-foreground"),
      "editorSuggestWidget.selectedBackground": color("--editor-widget-selection"),
      "editorSuggestWidget.selectedForeground": color("--editor-foreground"),
      "editorSuggestWidget.selectedIconForeground": color("--editor-foreground"),
      "editorSuggestWidget.highlightForeground": color("--editor-foreground"),
      "editorSuggestWidget.focusHighlightForeground": color("--editor-foreground"),
      "editorStickyScroll.background": background,
      "editorStickyScroll.border": color("--editor-border"),
      "editorStickyScroll.shadow": isLight ? "#0000001a" : "#00000066",
      "editorStickyScrollHover.background": color("--editor-line-highlight"),
      "editorGutter.modifiedBackground": optionalColor("--accent-primary", isLight ? "#005fb8" : "#0078d4"),
      "editorGutter.addedBackground": color("--diff-added-foreground"),
      "editorGutter.deletedBackground": color("--diff-removed-foreground"),
      "editorOverviewRuler.border": color("--editor-border"),
      "scrollbar.shadow": isLight ? "#dddddd80" : "#00000080",
      "widget.shadow": isLight ? "#00000020" : "#0000005c",
      "focusBorder": optionalColor("--accent-primary", isLight ? "#005fb8" : "#0078d4"),
      "input.background": optionalColor("--surface-base", isLight ? "#ffffff" : "#1f1f1f"),
      "input.foreground": color("--editor-foreground"),
      "input.border": color("--editor-border"),
      "inputOption.activeBorder": optionalColor("--accent-primary", isLight ? "#005fb8" : "#0078d4"),
      "inputOption.activeBackground": optionalColor("--accent-soft", isLight ? "#005fb826" : "#0078d433"),
      "inputValidation.errorBorder": optionalColor("--state-danger", "#f14c4c"),
      "inputValidation.warningBorder": optionalColor("--state-warning", "#cca700"),
      "dropdown.background": color("--editor-widget"),
      "dropdown.foreground": color("--editor-foreground"),
      "dropdown.border": color("--editor-border"),
      "button.background": optionalColor("--accent-primary", isLight ? "#005fb8" : "#0078d4"),
      "button.foreground": "#ffffffff",
      "button.hoverBackground": optionalColor("--accent-hover", isLight ? "#0258a8" : "#1177bb"),
      "list.hoverBackground": color("--editor-line-highlight"),
      "list.activeSelectionBackground": color("--editor-widget-selection"),
      "list.activeSelectionForeground": color("--editor-foreground"),
      // Installed Light Modern / Dark Modern QuickInput and InputBox colors.
      // Keep quickInputList independent of the editor's generic list palette.
      ...(useCodeDefaults ? {
        "quickInput.background": isLight ? "#F8F8F8" : "#222222",
        "quickInput.foreground": isLight ? "#3B3B3B" : "#CCCCCC",
        "quickInputList.focusBackground": isLight ? "#005FB8" : "#04395E",
        "quickInputList.focusForeground": "#FFFFFF",
        "quickInputList.focusIconForeground": "#FFFFFF",
        "quickInputList.focusHighlightForeground": isLight ? "#FFFFFF" : "#2AAAFF",
        "focusBorder": isLight ? "#005FB8" : "#0078D4",
        "input.background": isLight ? "#FFFFFF" : "#313131",
        "input.foreground": isLight ? "#3B3B3B" : "#CCCCCC",
        "input.border": isLight ? "#CECECE" : "#3C3C3C",
        "input.placeholderForeground": isLight ? "#767676" : "#989898",
      } : {}),
      "menu.background": color("--editor-widget"),
      "menu.foreground": color("--editor-foreground"),
      "menu.border": color("--editor-border"),
      "menu.selectionBackground": color("--editor-widget-selection"),
      "menu.selectionForeground": color("--editor-foreground"),
      "scrollbarSlider.background": color("--border-soft"),
      "scrollbarSlider.hoverBackground": color("--border-strong"),
      "scrollbarSlider.activeBackground": color("--border-strong"),
      "minimap.background": background,
      "diffEditor.insertedLineBackground": color("--diff-added-background"),
      "diffEditor.removedLineBackground": color("--diff-removed-background"),
      "diffEditor.insertedTextBackground": color("--diff-added-word-background"),
      "diffEditor.removedTextBackground": color("--diff-removed-word-background"),
      "diffEditorGutter.insertedLineBackground": color("--diff-added-background"),
      "diffEditorGutter.removedLineBackground": color("--diff-removed-background"),
    },
  };
  const chrome = effectiveAppearanceColors();
  const semantic = { diffAdded: color("--diff-added-foreground"), diffRemoved: color("--diff-removed-foreground") };
  Object.assign(data.colors!, monacoDiffPaletteColors(createDiffPalette(theme,
    { fg: color("--editor-foreground"), bg: background }, chrome, semantic)));
  monaco.editor.defineTheme(miniCodeMonacoThemeName(theme), data);
  // The default path remains synchronous and does not load the grammar engine.
  if (codeThemeId || textMateLoaded) {
    return Promise.all([import("./monaco-textmate"), codeThemeId ? loadDiffCodeColors(codeThemeId, theme) : null]).then(([{ applyMonacoTextMate }, codeColors]) => {
      if (themeRequests.get(monaco) !== revision) return;
      if (codeColors) {
        const palette = createDiffPalette(theme, useCodeDefaults ? { ...codeColors, bg: background } : codeColors, chrome, semantic);
        Object.assign(data.colors!, monacoDiffPaletteColors(palette));
      }
      textMateLoaded = true;
      return applyMonacoTextMate(monaco as typeof Monaco, theme, codeThemeId ?? null, data);
    });
  }
}
let textMateLoaded = false;
const themeRequests = new WeakMap<object, number>();
