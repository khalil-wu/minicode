/* @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  window.__MINICODE_RUNTIME__ = undefined;
  localStorage.clear();
});

it.each([
  ["darwin", true, "newtab"],
  ["darwin", false, "tasks"],
  ["win32", true, "tasks"],
] as const)("restores the empty %s right panel (open=%s) as %s", async (platform, open, tab) => {
  vi.resetModules();
  window.__MINICODE_RUNTIME__ = { desktop: { platformInfo: { platform }, preferences: {} } } as never;
  localStorage.setItem("minicode.layout.right-open", open ? "1" : "0");
  const { useAppStore, waitComposerDraftRecovery } = await import(".");
  await waitComposerDraftRecovery();
  expect(useAppStore.getInitialState()).toMatchObject({ rightPanelOpen: open, rightStackTab: tab, rightStackTabLocked: false });
});

it.each([
  ["selected", "tasks", "tasks"],
  ["selected", "browser", "browser"],
  ["other", "tasks", "newtab"],
] as const)("reads the %s draft's %s tab only when selected (expected %s)", async (draft, tab, expected) => {
  vi.resetModules();
  const owner = "primary";
  window.__MINICODE_RUNTIME__ = { windowOwnerId: owner, desktop: { platformInfo: { platform: "darwin" }, preferences: {} } } as never;
  localStorage.setItem("minicode.layout.right-open", "1");
  localStorage.setItem(`minicode.conversationDraft.active:${owner}`, "selected");
  const layout = { rightPanelOpen: true, rightPanelExpanded: false, rightStackTab: tab, rightStackTabLocked: true };
  const key = JSON.stringify([owner, `client-draft:${owner}:${draft}`]);
  localStorage.setItem(`minicode.browserWorkbench:${key}`, JSON.stringify({ tabs: [], activeId: "", layout }));
  const { useAppStore, waitComposerDraftRecovery } = await import(".");
  await waitComposerDraftRecovery();
  expect(useAppStore.getInitialState()).toMatchObject({ ...layout, rightStackTab: expected, rightStackTabLocked: draft === "selected" });
});
