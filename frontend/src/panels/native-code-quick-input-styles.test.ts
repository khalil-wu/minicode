/* @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { NativeCodeQuickInputService } from "./NativeCodeQuickInput";
import type { editor } from "monaco-editor";
import { installAppThemeTokens } from "../../tests/support/app-theme-tokens";
import { useAppStore } from "../stores";
import { defineMiniCodeMonacoTheme } from "./monaco-theme";

describe("source QuickInput selection states", () => {
  it("uses QuickInput colors when the native list receives active and combined focus selection", () => {
    // computeStyles uses registered native color IDs; it does not need a
    // controller or an editor. Exercise the actual shipped service method.
    const service = Object.create(NativeCodeQuickInputService.prototype) as NativeCodeQuickInputService;
    const styles = service.computeStyles().list;
    expect(styles.listActiveSelectionBackground).toBe("var(--vscode-quickInputList-focusBackground)");
    expect(styles.listFocusAndSelectionBackground).toBe("var(--vscode-quickInputList-focusBackground)");
    expect(styles.listActiveSelectionForeground).toBe("var(--vscode-quickInputList-focusForeground)");
    expect(styles.listFocusAndSelectionForeground).toBe("var(--vscode-quickInputList-focusForeground)");
    expect(styles.listActiveSelectionIconForeground).toBe("var(--vscode-quickInputList-focusIconForeground)");
  });

  it.each(["light", "dark"] as const)("resolves installed %s QuickInput colors only for default Code appearance", mode => {
    const previous = useAppStore.getState();
    const removeTokens = installAppThemeTokens();
    let colors: editor.IColors = {};
    const monaco = { editor: { defineTheme: (_name: string, data: editor.IStandaloneThemeData) => { colors = data.colors!; } } };
    try {
      document.documentElement.dataset.theme = mode;
      useAppStore.setState({ appMode: "code", appearanceColors: { light: null, dark: null } });
      defineMiniCodeMonacoTheme(monaco, mode);
      expect(colors).toMatchObject(mode === "light" ? {
        "quickInput.background": "#F8F8F8", "quickInput.foreground": "#3B3B3B",
        "quickInputList.focusBackground": "#005FB8", "quickInputList.focusForeground": "#FFFFFF",
        "quickInputList.focusIconForeground": "#FFFFFF", "quickInputList.focusHighlightForeground": "#FFFFFF",
        "input.background": "#FFFFFF", "input.border": "#CECECE", "input.placeholderForeground": "#767676", "focusBorder": "#005FB8",
      } : {
        "quickInput.background": "#222222", "quickInput.foreground": "#CCCCCC",
        "quickInputList.focusBackground": "#04395E", "quickInputList.focusForeground": "#FFFFFF",
        "quickInputList.focusIconForeground": "#FFFFFF", "quickInputList.focusHighlightForeground": "#2AAAFF",
        "input.background": "#313131", "input.border": "#3C3C3C", "input.placeholderForeground": "#989898", "focusBorder": "#0078D4",
      });
      const genericListColor = colors["list.activeSelectionBackground"];
      useAppStore.setState({ appMode: "cowork" });
      defineMiniCodeMonacoTheme(monaco, mode);
      expect(colors["quickInput.background"]).toBeUndefined();
      expect(colors["quickInputList.focusBackground"]).toBeUndefined();
      expect(colors["list.activeSelectionBackground"]).toBe(genericListColor);
      useAppStore.setState({ appMode: "code", appearanceColors: { light: { surface: "#345678", ink: "#abcdef", accent: "#2468ac" }, dark: { surface: "#345678", ink: "#abcdef", accent: "#2468ac" } } });
      defineMiniCodeMonacoTheme(monaco, mode);
      expect(colors["quickInput.background"]).toBeUndefined();
      expect(colors["quickInputList.focusBackground"]).toBeUndefined();
    } finally {
      useAppStore.setState({ appMode: previous.appMode, appearanceColors: previous.appearanceColors });
      document.documentElement.removeAttribute("data-theme");
      removeTokens();
    }
  });
});
