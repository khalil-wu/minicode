// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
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
