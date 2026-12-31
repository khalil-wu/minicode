/* @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import { shortcutSearchMatcher } from "./shortcut-search";

afterEach(() => { vi.restoreAllMocks(); });

it("compares accelerator prefixes one chord at a time and rejects malformed modifiers", () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const matches = (query: string, binding = "Mod+K Ctrl+ArrowUp") => shortcutSearchMatcher(query, false)(binding);
  for (const query of ["⌘K", "Ｃｍｄ＋Ｋ ⌃↑", "cmd+k ctrl+up", "CmdOrCtrl+k ⌃+↑"]) expect(matches(query), query).toBe(true);
  for (const query of ["⌘", "cmd+cmd+k", "cmd+q+k", "cmd+k up", "cmd+k ctrl+up f2"]) expect(matches(query), query).toBe(false);
  expect(matches("cmd+shift+/", "Mod+Shift+Slash")).toBe(true);
  expect(matches("⌘?", "Mod+Shift+Slash")).toBe(true);
  expect(shortcutSearchMatcher("cmd+k", true)("Mod+K")).toBe(false);
  expect(shortcutSearchMatcher("⌘K", true)("Mod+K Ctrl+ArrowUp")).toBe(true);
});

it("resolves CommandOrControl and Win on Windows", () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  expect(shortcutSearchMatcher("cmdorctrl+k", false)("Mod+K")).toBe(true);
  expect(shortcutSearchMatcher("ctrl+k", false)("Command+K")).toBe(false);
  expect(shortcutSearchMatcher("Meta+k", false)("Command+K")).toBe(true);
});
