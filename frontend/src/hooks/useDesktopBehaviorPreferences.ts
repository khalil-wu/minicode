import { useEffect, useLayoutEffect } from "react";
import { resolveShortcutKeymap } from "../lib/shortcut-keymap";
import { useDesktopPreferences } from "./useDesktopPreferences";
import { useAppStore } from "../stores";
import { desktop, isDesktop } from "../desktop/runtime";
import { mirrorDictationPreferences } from "../lib/dictation-preferences";
import { applyHighContrast, applyPointerCursors, highContrastFor } from "../stores/shared-helpers";

export function useDesktopBehaviorPreferences() {
  const { preferences } = useDesktopPreferences();
  const platform = desktop()?.platformInfo.platform;
  useLayoutEffect(() => {
    const enabled = platform === "darwin" && Boolean(preferences?.useFontSmoothing);
    document.documentElement.toggleAttribute("data-font-smoothing", enabled);
    for (const element of [document.documentElement, document.body]) {
      if (enabled) element.style.setProperty("-webkit-font-smoothing", "antialiased");
      else element.style.removeProperty("-webkit-font-smoothing");
    }
  }, [platform, preferences?.useFontSmoothing]);
  useLayoutEffect(() => {
    const preference = preferences?.highContrast;
    if (preference !== "system" && preference !== "on" && preference !== "off") return;
    const highContrast = highContrastFor(preference);
    applyHighContrast(highContrast);
    const state = useAppStore.getState();
    if (state.highContrastPreference !== preference || state.highContrast !== highContrast) {
      useAppStore.setState({ highContrastPreference: preference, highContrast });
    }
  }, [preferences?.highContrast]);
  useLayoutEffect(() => {
    if (typeof preferences?.usePointerCursors !== "boolean") return;
    const enabled = preferences.usePointerCursors;
    applyPointerCursors(enabled);
    if (useAppStore.getState().pointerCursors !== enabled) useAppStore.setState({ pointerCursors: enabled });
  }, [preferences?.usePointerCursors]);
  useLayoutEffect(() => {
    if (typeof preferences?.composerSpellCheck !== "boolean") return;
    const state = useAppStore.getState();
    if (state.workbenchPreferences.composerSpellCheck !== preferences.composerSpellCheck) {
      useAppStore.setState({ workbenchPreferences: { ...state.workbenchPreferences, composerSpellCheck: preferences.composerSpellCheck } });
    }
  }, [preferences?.composerSpellCheck]);
  useEffect(() => {
    if (preferences) {
      const state = useAppStore.getState();
      if (state.defaultTerminalLocation !== preferences.defaultTerminalLocation
        || state.composerPlainTextMode !== preferences.composerPlainTextMode
        || state.primaryNumberShortcutTarget !== preferences.primaryNumberShortcutTarget) {
        useAppStore.setState({ defaultTerminalLocation: preferences.defaultTerminalLocation,
          composerPlainTextMode: preferences.composerPlainTextMode,
          ...(state.primaryNumberShortcutTarget !== preferences.primaryNumberShortcutTarget && preferences.primaryNumberShortcutTarget
            ? { primaryNumberShortcutTarget: preferences.primaryNumberShortcutTarget,
                shortcutBindings: resolveShortcutKeymap(state.shortcutKeymap, preferences.primaryNumberShortcutTarget) }
            : {}),
        });
      }
    }
    if (preferences) {
      const state = useAppStore.getState();
      // Missing host fields retain preferences authored before desktop sharing.
      if (preferences.sendShortcut !== undefined && state.sendShortcut !== preferences.sendShortcut)
        state.setSendShortcut(preferences.sendShortcut);
      if (preferences.followUpBehavior !== undefined && state.followUpBehavior !== preferences.followUpBehavior)
        state.setFollowUpBehavior(preferences.followUpBehavior);
      mirrorDictationPreferences(preferences);
    }
  }, [preferences]);
  useEffect(() => {
    if (isDesktop()) return;
    const changed = (event: StorageEvent) => {
      if (event.key === "minicode.default-terminal-location" && (event.newValue === "bottom" || event.newValue === "right"))
        useAppStore.setState({ defaultTerminalLocation: event.newValue });
      if (event.key === "minicode.composer-plain-text" && (event.newValue === "true" || event.newValue === "false"))
        useAppStore.setState({ composerPlainTextMode: event.newValue === "true" });
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, []);
}
