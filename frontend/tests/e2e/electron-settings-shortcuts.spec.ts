import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/desktop-session";

async function openShortcuts(page: Page) {
  await page.keyboard.press("ControlOrMeta+,");
  await page.locator('button[data-settings-panel="shortcuts"]').click();
  const trigger = (id: string) => page.locator("#keyboard-shortcut-" + id).getByRole("button");
  const links = trigger("external-browser-link");
  await expect(links).toBeEnabled();
  return { links, tabs: trigger("number-preference"), chats: trigger("number-chats") };
}

const preferences = (page: Page) => page.evaluate(async () => {
  const { externalBrowserLinkShortcut, primaryNumberShortcutTarget } =
    await (window as any).__MINICODE_RUNTIME__.desktop.preferences.get();
  return [externalBrowserLinkShortcut, primaryNumberShortcutTarget];
});

test("shortcut menus follow layout shifts, preserve canceled edits and restore individual number bindings", async ({ desktop }) => {
  test.setTimeout(90_000);
  const { app, page } = desktop;
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1360, 960));
  const { links, tabs, chats } = await openShortcuts(page);
  expect(await preferences(page)).toEqual(["primary", "tabs"]);
  const menu = page.getByRole("menu");
  const radio = (value: string) => menu.locator(`[role="menuitemradio"][data-value="${value}"]`);
  const row = links.locator("xpath=ancestor::*[@id='keyboard-shortcut-external-browser-link']");
  await row.evaluate(row => row.scrollIntoView({ block: "center", behavior: "instant" }));
  await links.press("ArrowDown");
  await expect(menu.getByRole("menuitemradio")).toHaveCount(4);
  await expect(radio("primary")).toHaveAttribute("aria-checked", "true");
  // A translated parent changes neither the button size nor its scroll offsets.
  const position = async () => {
    const rect = (await menu.boundingBox())!;
    return [rect.x, rect.y];
  };
  const [x, y] = await position();
  await row.evaluate(row => { row.style.transform = "translate(-16px, 24px)"; });
  await expect.poll(position).toEqual([x - 16, y + 24]);
  await row.evaluate(row => { row.style.removeProperty("transform"); });
  await expect.poll(position).toEqual([x, y]);
  await page.keyboard.press("Escape");
  await expect(links).toBeFocused();
  expect(await preferences(page)).toEqual(["primary", "tabs"]);
  await links.click();
  await radio("alt").click();
  await expect.poll(() => preferences(page)).toEqual(["alt", "tabs"]);

  const primary = await tabs.innerText();
  const secondary = await chats.innerText();
  expect(primary).not.toBe(secondary);
  await tabs.click();
  await menu.getByRole("menuitem", { name: "自定义…" }).click();
  const slots = page.locator('.settings-shortcut-row[data-shortcut-id^="focusTab"]');
  await expect(slots).toHaveCount(9);
  const first = slots.first();
  await first.locator(".settings-shortcut-edit button").first().click();
  await expect(first.locator("[data-shortcut-recording]")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(first.locator("[data-shortcut-recording]")).toHaveCount(0);
  await first.locator(".settings-shortcut-delete").click();
  await expect(first.locator("kbd")).toHaveText("未分配");
  await expect(tabs).toHaveText("自定义");
  await tabs.click();
  await expect(menu.getByText("覆盖此行中单独做出的修改")).toHaveCount(2);
  await menu.getByRole("menuitem", { name: "隐藏各个快捷键" }).click();
  await expect(slots).toHaveCount(0);
  await tabs.click();
  await radio("sidebar").click();
  await expect(tabs).toHaveText(secondary);
  await expect(chats).toHaveText(primary);
  await expect.poll(() => preferences(page)).toEqual(["alt", "sidebar"]);
  await page.locator(".settings-back-button").click();
  await expect(page.locator("main.settings-center")).toBeHidden();

  const restored = await desktop.restart();
  const reopened = await openShortcuts(restored);
  await expect(reopened.tabs).toHaveText(secondary);
  await expect(reopened.chats).toHaveText(primary);
  expect(await preferences(restored)).toEqual(["alt", "sidebar"]);
  await reopened.links.click();
  await expect(restored.getByRole("menuitemradio", { checked: true })).toHaveAttribute("data-value", "alt");
  await restored.keyboard.press("Escape");
  await reopened.tabs.click();
  await restored.getByRole("menuitem", { name: "自定义…" }).click();
  await expect(restored.locator('[data-shortcut-id="focusTab1"] kbd[data-unassigned="false"]')).toBeVisible();
});
