/* @vitest-environment jsdom */
import { afterEach, expect, it } from "vitest";
import { useAppStore } from ".";
import { LS } from "./shared-helpers";
import { DEFAULT_SHORTCUT_BINDINGS } from "../lib/keyboard-shortcuts";

afterEach(() => { useAppStore.getState().resetShortcutBindings(); localStorage.clear(); });

it("adopts a peer keymap before settings mount, using the latest snapshot and preserving drafts", () => {
  useAppStore.setState({ settingsOpen: false, draft: "unfinished message" });
  localStorage.setItem(LS.shortcutBindings, JSON.stringify([{ command: "newConversation", key: "Mod+Shift+Y" }]));
  window.dispatchEvent(new StorageEvent("storage", {
    storageArea: localStorage, key: LS.shortcutBindings,
    newValue: JSON.stringify([{ command: "newConversation", key: "Mod+Shift+U" }]),
  }));
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, draft: "unfinished message",
    shortcutBindings: { newConversation: ["Mod+Shift+Y"] } });
  localStorage.removeItem(LS.shortcutBindings);
  window.dispatchEvent(new StorageEvent("storage", { storageArea: localStorage, key: null }));
  expect(useAppStore.getState().shortcutBindings.newConversation).toEqual(DEFAULT_SHORTCUT_BINDINGS.newConversation);
  expect(useAppStore.getState().draft).toBe("unfinished message");
});

it("ignores keymaps from session storage and unrelated storage changes", () => {
  useAppStore.getState().resetShortcutBindings();
  const before = useAppStore.getState().shortcutBindings;
  localStorage.setItem(LS.shortcutBindings, JSON.stringify([{ command: "newConversation", key: null }]));
  window.dispatchEvent(new StorageEvent("storage", { storageArea: sessionStorage, key: LS.shortcutBindings }));
  window.dispatchEvent(new StorageEvent("storage", { storageArea: localStorage, key: "unrelated" }));
  expect(useAppStore.getState().shortcutBindings).toBe(before);
});
