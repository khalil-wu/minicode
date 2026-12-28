// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppearanceColors } from "./AppearanceColors";
import { useAppStore } from "../stores";
import { emptyAppearanceColors } from "../lib/appearance-colors";

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({ appearanceColors: emptyAppearanceColors(), settingsOpen: true });
  useAppStore.getState().setThemeMode("light");
});
afterEach(() => { cleanup(); localStorage.clear(); });

it("follows source YLKE autofocus and loops both TCPo slider tab stops before Escape restores the trigger", () => {
  render(<AppearanceColors />);
  const trigger = screen.getByRole("button", { name: "选择浅色前景颜色" });
  fireEvent.click(trigger);
  const color = screen.getByRole("slider", { name: "Color" });
  const hue = screen.getByRole("slider", { name: "Hue" });
  expect(document.activeElement).toBe(color);
  fireEvent.keyDown(color, { key: "Tab" });
  expect(document.activeElement).toBe(hue);
  fireEvent.keyDown(hue, { key: "Tab" });
  expect(document.activeElement).toBe(color);
  fireEvent.keyDown(color, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(hue);
  fireEvent.keyDown(hue, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(useAppStore.getState().settingsOpen).toBe(true);
});

it("keeps source hex sanitization drafts separate from committed appearance colors", () => {
  render(<AppearanceColors />);
  const input = screen.getByRole("textbox", { name: "浅色前景颜色" });
  fireEvent.change(input, { target: { value: "##12z" } });
  expect(input).toHaveProperty("value", "#12");
  expect(useAppStore.getState().appearanceColors.light).toBeNull();
  fireEvent.change(input, { target: { value: "##12ABEFxyz99" } });
  expect(input).toHaveProperty("value", "#12ABEF");
  expect(useAppStore.getState().appearanceColors.light?.ink).toBe("#12abef");
  fireEvent.change(input, { target: { value: "#f" } });
  fireEvent.blur(input);
  expect(input).toHaveProperty("value", "#12ABEF");
});

it("guards color popover Escape against IME composition and defaultPrevented while stopping propagation", () => {
  const parentSpy = vi.fn();
  render(
    <div onKeyDown={parentSpy}>
      <AppearanceColors />
    </div>,
  );
  const trigger = screen.getByRole("button", { name: "选择浅色前景颜色" });
  fireEvent.click(trigger);
  const color = screen.getByRole("slider", { name: "Color" });

  fireEvent.keyDown(color, { key: "Escape", isComposing: true });
  fireEvent.keyDown(color, { key: "Escape", keyCode: 229 });
  expect(screen.getByRole("dialog", { name: "浅色前景颜色" })).toBeTruthy();
  expect(parentSpy).not.toHaveBeenCalled();

  const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  prevented.preventDefault();
  act(() => { color.dispatchEvent(prevented); });
  expect(screen.getByRole("dialog", { name: "浅色前景颜色" })).toBeTruthy();

  parentSpy.mockClear();
  const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  act(() => { color.dispatchEvent(esc); });
  expect(esc.defaultPrevented).toBe(true);
  expect(parentSpy).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});
