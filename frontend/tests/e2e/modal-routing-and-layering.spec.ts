import { expect, test } from "@playwright/test";

test.describe("Modal routing and layering", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await expect(page.locator('.composer-input-region [data-composer-input]').first()).toBeVisible();
  });

  test("browser application menus stay open after the triggering click and dismiss on demand", async ({ page }) => {
    const nav = page.getByRole("navigation", { name: "应用程序菜单" });
    const menu = page.getByRole("menu");
    for (const [label, item] of [["文件", "新聊天"], ["编辑", "撤销"], ["视图", "打开终端"], ["帮助", "键盘快捷键"]]) {
      const trigger = nav.getByRole("button", { name: label, exact: true });
      await trigger.click();
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
      await expect(menu.getByRole("menuitem", { name: item, exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await expect(trigger).toHaveAttribute("aria-expanded", "false");
    }
    const view = nav.getByRole("button", { name: "视图" });
    await view.click();
    await expect(menu).toBeVisible();
    await view.click();
    await expect(menu).toHaveCount(0);
    await view.click();
    await expect(menu).toBeVisible();
    await page.getByRole("textbox", { name: "消息输入", exact: true }).click();
    await expect(menu).toHaveCount(0);
  });

  test("opening Settings closes the Command palette", async ({ page }) => {
    await page.keyboard.press("ControlOrMeta+K");
    const commandPalette = page.getByRole("dialog", { name: "命令面板" });
    await expect(commandPalette).toBeVisible();

    await page.keyboard.press("ControlOrMeta+,");

    await expect(page.getByRole("main", { name: "设置" })).toBeVisible();
    await expect(commandPalette).toHaveCount(0);
    // Desktop chrome remains available while Settings hides the work area.
    await expect(page.locator(".header-bar")).toBeVisible();
    await expect(page.locator(".chat-pane-main")).toBeHidden();
  });

  test("only one modal overlay is mounted", async ({ page }) => {
    await page.keyboard.press("ControlOrMeta+K");

    await expect(page.locator(".overlay-backdrop")).toHaveCount(1);
    await expect(page.getByRole("dialog", { name: "命令面板" })).toBeVisible();
  });

  test("Escape closes the current modal", async ({ page }) => {
    await page.keyboard.press("ControlOrMeta+K");
    const commandPalette = page.getByRole("dialog", { name: "命令面板" });
    await expect(commandPalette).toBeVisible();

    await page.keyboard.press("Escape");

    await expect(commandPalette).toHaveCount(0);
  });

  test("the command palette layer sits above app chrome", async ({ page }) => {
    await page.keyboard.press("ControlOrMeta+K");

    const overlay = page.locator(".overlay-backdrop");
    const header = page.locator(".header-bar");
    const [overlayZ, headerZ] = await Promise.all([
      overlay.evaluate((element) => Number.parseInt(getComputedStyle(element).zIndex || "0", 10)),
      header.evaluate((element) => Number.parseInt(getComputedStyle(element).zIndex || "0", 10)),
    ]);

    expect(overlayZ).toBeGreaterThan(headerZ);
    await expect(page.getByRole("dialog", { name: "命令面板" })).toBeVisible();
  });
});

test.describe("Shell resilience", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
  });

  test("an unrelated custom error event does not blank the workbench", async ({ page }) => {
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("composer-error", { detail: new Error("Test error") }));
    });

    await expect(page.locator('.composer-input-region [data-composer-input]').first()).toBeVisible();
  });

  test("an invalid URL event does not crash the workbench", async ({ page }) => {
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("test-invalid-url", {
        detail: { url: "not-a-valid-url://test" },
      }));
    });

    await expect(page.locator("body")).toBeVisible();
    await expect(page.locator('.composer-input-region [data-composer-input]').first()).toBeVisible();
  });
});
