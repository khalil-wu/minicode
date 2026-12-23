/* @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => localStorage.clear());

it.each([[false, true, false], [true, true, true], [true, false, true]])(
  "restores right-open=%s and saved-pin=%s with summary hidden=%s",
  async (rightOpen, pinned, collapsed) => {
    localStorage.setItem("minicode.layout.right-open", rightOpen ? "1" : "0");
    localStorage.setItem("minicode.summary-pinned", pinned ? "1" : "0");
    vi.resetModules();
    const { useAppStore, waitComposerDraftRecovery } = await import(".");
    await waitComposerDraftRecovery();
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: rightOpen, compactPanel: null,
      contextCardPinned: pinned, contextCardCollapsed: collapsed });
    expect(localStorage.getItem("minicode.summary-pinned")).toBe(pinned ? "1" : "0");
  },
);

it.each([true, false])("seeds the selected draft's browser layout before the first sidebar render (open=%s)", async (open) => {
  vi.resetModules();
  const { draftWindowOwnerId } = await import("./draft-window-owner");
  const owner = draftWindowOwnerId();
  localStorage.setItem("minicode.layout.right-open", open ? "0" : "1");
  localStorage.setItem("minicode.summary-pinned", "1");
  localStorage.setItem(`minicode.conversationDraft.active:${owner}`, "selected");
  const layout = { rightPanelOpen: open, rightPanelExpanded: open, rightStackTab: "browser", rightStackTabLocked: true };
  const key = JSON.stringify([owner, `client-draft:${owner}:selected`]);
  localStorage.setItem(`minicode.browserWorkbench:${key}`, JSON.stringify({ tabs: [], activeId: "", layout }));
  const { useAppStore, waitComposerDraftRecovery } = await import(".");
  await waitComposerDraftRecovery();
  expect(useAppStore.getInitialState()).toMatchObject({ ...layout, contextCardCollapsed: open });
});
