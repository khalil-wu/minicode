import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/desktop-session";

async function setUserMessageCount(page: Page, count: number) {
  await page.evaluate((count) => {
    const store = (window as any).__zustandStore;
    const { conversationId } = store.getState();
    const messages = Array.from({ length: count }, (_, i) => {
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
  }, count);
}

test("the collapsed sidebar leaves short chats empty and restores saved markers on the fourth message", async ({ desktop }) => {
  const { page } = desktop;
  await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
  await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
  await page.evaluate(() => (window as any).__zustandStore.getState().setLeftSidebarWidth(0));
  const rail = page.locator(".thread-navigation-rail");
  const first = page.locator('[data-thread-user-message-navigation-item-id="user-0"]');
  let saved = false;
  for (const count of [1, 2, 3, 4, 3, 4]) {
    await setUserMessageCount(page, count);
    await expect(page.locator('[data-message-id="user-' + (count - 1) + '"]')).toBeAttached();
    await expect(rail).toHaveCount(count < 4 ? 0 : 1);
    await expect(page.locator(".thread-topic-rail-trigger")).toHaveCount(0);
    if (count === 4) {
      await expect(rail.locator("button")).toHaveCount(4);
      await first.focus();
      await page.keyboard.press("ArrowRight");
      const toggle = page.locator("[data-thread-user-message-navigation-tooltip-preview] button[aria-pressed]");
      await expect(toggle).toBeFocused();
      await expect(toggle).toHaveAttribute("aria-pressed", String(saved));
      if (!saved) await page.keyboard.press("Enter");
      saved = true;
      await expect(toggle).toHaveAttribute("aria-pressed", "true");
      await page.keyboard.press("Escape");
      await expect(first).toBeFocused();
    }
  }
});

test("long chat navigation lands on measured prompts and restores bookmark focus with reduced motion", async ({ desktop }) => {
  test.setTimeout(75_000);
  const { page } = desktop;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
  await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
  await setUserMessageCount(page, 100);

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
  // No wheel or key input should be needed when a late measured row above
  // the viewport changes the virtual height of a freshly opened transcript.
  await expect.poll(() => scroll.evaluate(async viewport => {
    for (let frame = 0; frame < 8; frame++) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      const latest = viewport.querySelector('[data-message-id="user-99"]');
      if (!latest || latest.getBoundingClientRect().top >= viewport.getBoundingClientRect().bottom
        || Math.abs(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop) > 1) return false;
    }
    return true;
  })).toBe(true);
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

test("pinned chat hit targets move with virtual slots during a reduced-motion reorder", async ({ desktop }) => {
  test.setTimeout(60_000);
  const { page } = desktop;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
  await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
  await page.evaluate(() => {
    const store = (window as any).__zustandStore;
    store.getState().setReducedMotion(true);
    const conversations = Array.from({ length: 85 }, (_, index) => ({
      id: `reorder-${index}`, title: `Pinned chat ${index}`, pinned: true,
      updatedAt: new Date(Date.now() - index * 1000).toISOString(),
    }));
    store.setState({ conversations: [...conversations, ...store.getState().conversations], pinnedConversationSortMode: "manual", pinnedConversationIds: conversations.map(chat => chat.id) });
  });
  const list = page.locator('[data-sidebar-sort-list="pinned"]');
  await expect(list.locator('[data-index="0"]')).toContainText("Pinned chat 0");
  const result = await list.evaluate(async container => {
    const store = (window as any).__zustandStore;
    const ids: string[] = [...store.getState().pinnedConversationIds];
    const before = container.getBoundingClientRect();
    const hit = () => document.elementFromPoint(before.left + 38, before.top + 16)
      ?.closest<HTMLElement>("[data-pinned-sortable-id]")?.dataset.pinnedSortableId;
    const original = hit();
    // Inspect the first commit. Waiting for the next paint would hide the old
    // transform returned during the reduced-motion transition.
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { observer.disconnect(); reject(new Error("Missing pinned order update")); }, 2500);
      const observer = new MutationObserver(() => {
        const first = container.querySelector('[data-index="0"]');
        if (!first?.querySelector('[data-pinned-sortable-id="reorder-1"]')) return;
        clearTimeout(timer);
        observer.disconnect();
        resolve({ original, current: hit(), offset: first.getBoundingClientRect().top - container.getBoundingClientRect().top });
      });
      observer.observe(container, { attributes: true, childList: true, subtree: true, attributeFilter: ["data-index"] });
      ids.splice(5, 0, ids.shift()!);
      store.setState({ pinnedConversationIds: ids });
    });
  });
  expect(result).toEqual({ original: "reorder-0", current: "reorder-1", offset: 0 });
});

test("the chat sidebar follows the resize handle on the first frame with reduced motion", async ({ desktop }) => {
  const { page } = desktop;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => (window as any).__zustandStore.setState({ reducedMotion: true }));
  await expect(page.locator("html")).toHaveAttribute("data-reduced-motion", "true");
  const handle = page.locator(".mc-sidebar-left-resize-handle:visible").first();
  await expect(handle).toBeVisible();
  const bounds = (await handle.boundingBox())!;
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(x, y);
  await expect(handle.locator('[data-panel-resizer="vertical"]')).toHaveCSS("cursor", "col-resize");
  await page.mouse.down();
  try {
    await expect(handle).toHaveAttribute("data-resizing", "true");
    const sidebar = page.locator(".mc-sidebar-left-inner:visible").first();
    await sidebar.evaluate(inner => {
      const store = (window as any).__zustandStore;
      const before = store.getState().leftSidebarWidth;
      const watcher = new MutationObserver(() => {
        const width = store.getState().leftSidebarWidth;
        if (width === before) return;
        watcher.disconnect();
        // Read in the same commit, before a CSS transition gets another frame.
        inner.setAttribute("data-first-resize-gap", String(Math.abs(inner.getBoundingClientRect().width - width)));
      });
      watcher.observe(document.querySelector(".mc-desktop-shell")!, { subtree: true, attributes: true, attributeFilter: ["style"] });
    });
    await page.mouse.move(x + 96, y, { steps: 4 });
    await expect(sidebar).toHaveAttribute("data-first-resize-gap", "0");
  } finally {
    await page.mouse.up();
  }
});
