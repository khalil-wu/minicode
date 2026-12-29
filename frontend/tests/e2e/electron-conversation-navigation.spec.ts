import { expect } from "@playwright/test";
import { test } from "./fixtures/desktop-session";

test("long chat navigation lands on measured prompts and restores bookmark focus with reduced motion", async ({ desktop }) => {
  test.setTimeout(75_000);
  const { page } = desktop;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
  await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
  await page.evaluate(() => {
    const store = (window as any).__zustandStore;
    const { conversationId } = store.getState();
    const messages = Array.from({ length: 100 }, (_, i) => {
      const content = `Reply ${i + 1} for the selected turn.`;
      const turnId = `turn-${i}`;
      return [
        { id: `user-${i}`, role: "user", content: `Question ${i + 1}`, turnId, timestamp: 2 * i + 1, artifacts: [] },
        { id: `assistant-${i}`, role: "assistant", content, turnId, timestamp: 2 * i + 2, artifacts: [], isStreaming: false,
          blocks: [{ type: "text", content, itemId: `text-${i}`, source: "model_final", status: "completed", isStreaming: false }] },
      ];
    }).flat();
    store.setState({
      messages, conversationMessages: { [conversationId]: messages }, reducedMotion: true,
      rightPanelOpen: false, rightPanelExpanded: false, isStreaming: false,
    });
  });

  const scroll = page.getByTestId("message-list-scroll");
  const marker = (index: number) => page.locator(`[data-thread-user-message-navigation-item-id="user-${index}"]`);
  const checkPrompt = async (index: number) => {
    await expect(marker(index)).toHaveAttribute("aria-current", "true");
    // A transient first paint can look correct before the row above it finishes
    // loading. Verify several frames after the virtualizer adjusts its offsets.
    await expect.poll(() => scroll.evaluate(async (viewport, id) => {
      for (let frame = 0; frame < 8; frame++) {
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        const row = viewport.querySelector(`[data-message-id="${id}"]`);
        if (!row || Math.abs(row.getBoundingClientRect().top - viewport.getBoundingClientRect().top) > 1) return false;
      }
      return true;
    }, `user-${index}`)).toBe(true);
  };

  await expect(marker(99)).toBeAttached();
  await scroll.hover();
  await page.mouse.wheel(0, 10000);
  await expect(marker(99)).toHaveAttribute("aria-current", "true");
  await marker(78).hover();
  const preview = page.locator("[data-thread-user-message-navigation-tooltip-preview]");
  await expect(preview).toContainText("Reply 79 for the selected turn.");
  await scroll.hover();
  await marker(77).focus();
  await page.keyboard.press("Tab");
  await expect(marker(78)).toBeFocused();
  await page.keyboard.press("ArrowRight");
  const bookmark = preview.locator("button[aria-pressed]");
  await expect(bookmark).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(bookmark).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(marker(78)).toBeFocused();
  await expect(preview).toHaveCount(0);
  await page.keyboard.press("ArrowRight");
  await expect(bookmark).toBeFocused();
  await page.keyboard.press("Escape");

  for (const index of [78, 63, 40, 21]) {
    await marker(index).click();
    await checkPrompt(index);
  }
  await scroll.hover();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Alt+ArrowUp");
  await checkPrompt(20);
  await page.keyboard.press("Alt+ArrowDown");
  await checkPrompt(21);
});
