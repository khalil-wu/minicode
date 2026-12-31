/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopPreferencesPatch } from "../desktop/runtime";
import { useDesktopBehaviorPreferences } from "../hooks/useDesktopBehaviorPreferences";
import { resolveShortcutKeymap } from "../lib/shortcut-keymap";
import { useAppStore } from "../stores";
import { LS } from "../stores/shared-helpers";
import { ShortcutsTab } from "./ShortcutsTab";

function KeyboardSettings({ toolbar }: { toolbar: HTMLElement }) {
  useDesktopBehaviorPreferences();
  return <ShortcutsTab active toolbarHost={toolbar} />;
}

const initial = useAppStore.getState();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useAppStore.setState(initial);
  localStorage.clear();
});

// fwVb.KeyboardShortcutsSettings awaits composerEnterBehavior before the other resets.
// Keep the real confirmation root, preference owner, behavior mirror and keymap writer.
it.each([false, true])("retries a rejected Send reset in the same dialog using current preferences (peer reset: %s)", async peerReset => {
  const draft = "Preserve unsent shortcut draft";
  useAppStore.setState({ appMode: "cowork", draft, sendShortcut: "enter", shortcutKeymap: [], shortcutBindings: resolveShortcutKeymap([]) });
  expect(useAppStore.getState().setShortcutBinding("composerSubmit", "Shift+Enter").ok).toBe(true);
  const saved = localStorage.getItem(LS.shortcutBindings);
  expect(saved).toContain("Shift+Enter");

  const writes: (DesktopPreferencesPatch | string)[] = [];
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
    setItem.call(this, key, value);
    if (key === LS.shortcutBindings) writes.push(value);
  });
  let preferences: DesktopPreferencesPatch = {
    sendShortcut: "mod-enter", primaryNumberShortcutTarget: "sidebar", externalBrowserLinkShortcut: "alt",
    defaultTerminalLocation: "bottom", composerPlainTextMode: false,
  };
  const listeners = new Set<(prefs: DesktopPreferencesPatch) => void>();
  const publish = (patch: DesktopPreferencesPatch) => {
    preferences = { ...preferences, ...patch };
    listeners.forEach(listener => listener(preferences));
    return preferences;
  };
  let refuse!: (reason: Error) => void;
  vi.stubGlobal("__MINICODE_RUNTIME__", { desktop: {
    platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
    preferences: {
      get: async () => preferences,
      onChanged: (listener: (prefs: DesktopPreferencesPatch) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      set: async (patch: DesktopPreferencesPatch) => {
        writes.push(patch);
        if (writes.length === 1) return new Promise<never>((_, reject) => { refuse = reject; });
        return publish(patch);
      },
    },
  } });

  const toolbar = render(<header />).container;
  render(<KeyboardSettings toolbar={toolbar} />);
  await waitFor(() => expect(useAppStore.getState().sendShortcut).toBe("mod-enter"));
  const reset = within(toolbar).getByRole("button", { name: "全部重置为默认值" });
  fireEvent.click(reset);
  const dialog = await screen.findByRole("dialog", { name: "重置所有键盘快捷键？" });
  const confirm = within(dialog).getByRole("button", { name: "全部重置" });
  fireEvent.click(confirm);
  const send = { sendShortcut: "enter" };
  const number = { primaryNumberShortcutTarget: "tabs" };
  const external = { externalBrowserLinkShortcut: "primary" };
  await waitFor(() => expect(writes).toEqual([send]));
  expect(confirm.getAttribute("aria-busy")).toBe("true");
  expect(confirm).toHaveProperty("disabled", true);
  expect(within(dialog).getByRole("button", { name: "取消" })).toHaveProperty("disabled", true);
  fireEvent.click(confirm);
  fireEvent.keyDown(dialog, { key: "Escape" });
  await act(async () => refuse(new Error("fixture write refused")));

  expect((await within(dialog).findByRole("alert")).textContent).toBe("fixture write refused");
  expect(screen.getByRole("dialog")).toBe(dialog);
  expect(confirm).toHaveProperty("disabled", false);
  expect(writes).toEqual([send]);
  expect(preferences).toMatchObject({ sendShortcut: "mod-enter", primaryNumberShortcutTarget: "sidebar", externalBrowserLinkShortcut: "alt" });
  expect(useAppStore.getState()).toMatchObject({ draft, sendShortcut: "mod-enter", primaryNumberShortcutTarget: "sidebar",
    shortcutBindings: { composerSubmit: ["Shift+Enter"] } });
  expect(localStorage.getItem(LS.shortcutBindings)).toBe(saved);
  expect(localStorage.getItem(LS.sendShortcut)).toBe("mod-enter");

  // A peer can commit the first two defaults while the separate dialog root stays mounted.
  if (peerReset) act(() => { publish({ sendShortcut: "enter", primaryNumberShortcutTarget: "tabs" }); });
  fireEvent.click(confirm);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(writes).toEqual(peerReset ? [send, "[]", external] : [send, send, number, "[]", external]);
  expect(preferences).toMatchObject({ ...send, ...number, ...external });
  expect(useAppStore.getState()).toMatchObject({ draft, ...send, ...number, shortcutKeymap: [], shortcutBindings: resolveShortcutKeymap([]) });
  expect(localStorage.getItem(LS.shortcutBindings)).toBe("[]");
  expect(localStorage.getItem(LS.sendShortcut)).toBe("enter");
  expect(within(toolbar).queryByRole("button", { name: "全部重置为默认值" })).toBeNull();
});
