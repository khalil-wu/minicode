/* @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import { getDefaultShortcutBindings, SHORTCUT_DEFINITIONS } from "../lib/keyboard-shortcuts";
import { runExtendedShortcutAction } from "./extended-shortcut-actions";

const waitTick = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  delete window.__MINICODE_RUNTIME__;
  vi.restoreAllMocks();
});

it("exposes Codex Mini overlay shortcut copy and platform default bindings", () => {
  const definitions = Object.fromEntries(SHORTCUT_DEFINITIONS.map((definition) => [definition.id, definition]));
  expect(definitions.openAvatarOverlay).toMatchObject({ label: "显示迷你界面", description: "在任意位置显示迷你界面", action: "Show Mini" });
  expect(definitions.hideMiniOverlay).toMatchObject({ label: "隐藏迷你界面", description: "隐藏迷你界面", action: "Hide Mini" });
  expect(definitions.wakeMiniOverlay).toMatchObject({ label: "唤醒 Mini", description: "唤醒 Mini", action: "Wake Mini" });
  expect(definitions.tuckAwayMiniOverlay).toMatchObject({ label: "收起 Mini", description: "收起 Mini", action: "Tuck away Mini" });
  const isMac = navigator.platform.startsWith("Mac");
  expect(getDefaultShortcutBindings().openAvatarOverlay).toEqual([isMac ? "Alt+Space" : "Super+Alt+P"]);
});

it("uses explicit hide and wake from the main window without toggling an unfocused Mini", async () => {
  const hide = vi.fn(async () => true);
  const wake = vi.fn(async () => true);
  const toggle = vi.fn(async () => ({ state: "focused", visible: true, focused: true }));
  const getHotkeyState = vi.fn(async () => ({ visible: true }));
  window.__MINICODE_RUNTIME__ = {
    desktop: { quickChat: { hide, wake, toggle, getHotkeyState } },
  } as unknown as typeof window.__MINICODE_RUNTIME__;
  for (const action of ["hideMiniOverlay", "tuckAwayMiniOverlay", "wakeMiniOverlay"] as const) {
    expect(runExtendedShortcutAction(action, () => [])).toBe(true);
  }
  await waitTick();
  expect(hide).toHaveBeenCalledTimes(2);
  expect(wake).toHaveBeenCalledOnce();
  expect(toggle).not.toHaveBeenCalled();
  expect(getHotkeyState).not.toHaveBeenCalled();
  runExtendedShortcutAction("openAvatarOverlay", () => []);
  expect(toggle).toHaveBeenCalledOnce();
});

it("respects visibility for hide/wake when an older preload only offers toggle", async () => {
  let visible = false;
  const toggle = vi.fn(async () => {
    visible = !visible;
    return { state: visible ? "opened" : "hidden", visible, focused: visible };
  });
  const getHotkeyState = vi.fn(async () => ({
    enabled: true, configuredHotkey: null, registeredAccelerator: "Alt+Space", visible,
  }));
  window.__MINICODE_RUNTIME__ = {
    desktop: { quickChat: { open: vi.fn(async () => true), toggle, getHotkeyState } },
  } as unknown as typeof window.__MINICODE_RUNTIME__;

  runExtendedShortcutAction("openAvatarOverlay", () => []);
  await vi.waitFor(() => expect(toggle).toHaveBeenCalledTimes(1), { timeout: 5000 });
  expect(visible).toBe(true);

  runExtendedShortcutAction("hideMiniOverlay", () => []);
  await vi.waitFor(() => expect(toggle).toHaveBeenCalledTimes(2), { timeout: 5000 });
  expect(visible).toBe(false);
  runExtendedShortcutAction("hideMiniOverlay", () => []);
  await waitTick();
  expect(toggle).toHaveBeenCalledTimes(2);

  runExtendedShortcutAction("wakeMiniOverlay", () => []);
  await vi.waitFor(() => expect(toggle).toHaveBeenCalledTimes(3), { timeout: 5000 });
  expect(visible).toBe(true);
  runExtendedShortcutAction("wakeMiniOverlay", () => []);
  await waitTick();
  expect(toggle).toHaveBeenCalledTimes(3);

  runExtendedShortcutAction("tuckAwayMiniOverlay", () => []);
  await vi.waitFor(() => expect(toggle).toHaveBeenCalledTimes(4), { timeout: 5000 });
  expect(visible).toBe(false);
});

it("falls back to the pet Mini window when the Quick Chat API is unavailable", async () => {
  let miniOpen = false;
  const toggleMini = vi.fn(async () => {
    miniOpen = !miniOpen;
    return { miniOpen };
  });
  window.__MINICODE_RUNTIME__ = {
    desktop: { pets: { toggleMini, getState: vi.fn(async () => ({ miniOpen })) } },
  } as unknown as typeof window.__MINICODE_RUNTIME__;

  runExtendedShortcutAction("openAvatarOverlay", () => []);
  await vi.waitFor(() => expect(toggleMini).toHaveBeenCalledTimes(1), { timeout: 5000 });
  expect(miniOpen).toBe(true);
  runExtendedShortcutAction("hideMiniOverlay", () => []);
  await vi.waitFor(() => expect(toggleMini).toHaveBeenCalledTimes(2), { timeout: 5000 });
  expect(miniOpen).toBe(false);
  runExtendedShortcutAction("wakeMiniOverlay", () => []);
  await vi.waitFor(() => expect(toggleMini).toHaveBeenCalledTimes(3), { timeout: 5000 });
  expect(miniOpen).toBe(true);
});
