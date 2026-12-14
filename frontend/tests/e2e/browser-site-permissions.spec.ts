import { expect, test } from "@playwright/test";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import type { BrowserSitePolicy } from "../../src.v2/desktop/runtime";

// Read the production category registry without initializing a profile or native views.
const { getSitePolicy } = createRequire(import.meta.url)("../../../desktop/embedded-browser-manager.js");

test("site settings keep every permission reachable from the anchored BrowserPanel", async ({ page }, testInfo) => {
  const policy: BrowserSitePolicy = getSitePolicy();
  await page.addInitScript((policy: BrowserSitePolicy) => {
    const embeddedBrowser = {
      pageCommand: async () => ({ hostname: location.hostname, origin: location.origin }),
      getSitePolicy: async () => policy,
      onSettingsChanged: () => () => {},
      setSitePolicy: async ({ origin, category, setting }: { origin: string; category: string; setting: string }) =>
        ({ ...policy, sites: [{ origin, settings: { [category]: setting } }] }),
    };
    Object.assign(window, { __MINICODE_RUNTIME__: { desktop: { embeddedBrowser, preferences: {} } } });
  }, policy);
  await page.route("**/src.v2/main.tsx*", route => route.fulfill({
    contentType: "text/javascript", body: 'import "/tests/e2e/fixtures/browser-site-permissions.tsx";',
  }));

  const evidence: object[] = [];
  const exerciseSiteSettings = async (width: number, height: number, scrollRequired: boolean) => {
    await page.setViewportSize({ width, height });
    await page.getByRole("button", { name: "站点信息" }).click();
    const dialog = page.getByRole("dialog", { name: "站点信息" });
    await dialog.getByRole("button", { name: "网站设置" }).click();
    const sound = dialog.getByRole("button", { name: /^声音，当前：/ });
    await expect(sound).toBeAttached();
    if (scrollRequired) await expect(sound).not.toBeInViewport();
    const permissions = dialog.locator(".mc-browser-site-permissions");

    // Place the pointer inside the scroll surface and use real mouse-wheel input.
    await page.mouse.move(170, 490);
    for (let n = 0; n < 8; n++) {
      await page.mouse.wheel(0, 135);
      await page.waitForTimeout(120);
    }
    await expect(sound).toBeInViewport({ ratio: 1 });
    await expect(permissions.getByRole("button").last()).toBeInViewport({ ratio: 1 });
    const back = dialog.getByRole("button", { name: "返回" });
    const close = dialog.getByRole("button", { name: "关闭" });
    await expect(back).toBeInViewport({ ratio: 1 });
    await expect(close).toBeInViewport({ ratio: 1 });
    const metrics = await page.evaluate(() => {
      const rect = (element: Element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return { x, y, width, height };
      };
      const panel = document.querySelector<HTMLElement>(".mc-browser-panel")!;
      const dialog = document.querySelector<HTMLElement>(".mc-browser-site-info")!;
      const list = document.querySelector<HTMLElement>(".mc-browser-site-permissions")!;
      const sound = list.querySelector<HTMLElement>('label:has(> span:first-child) .mc-select-trigger[aria-label^="声音，当前："]')!;
      return {
        viewport: { width: innerWidth, height: innerHeight },
        panelScrollTop: panel.scrollTop,
        dialog: rect(dialog),
        list: { ...rect(list), scrollTop: list.scrollTop, scrollHeight: list.scrollHeight },
        sound: rect(sound),
        labelWidths: Array.from(list.querySelectorAll("label > span"), label => label.clientWidth),
      };
    });
    expect(metrics.panelScrollTop).toBe(0);
    if (scrollRequired) expect(metrics.list.scrollTop).toBeGreaterThan(0);
    else expect(metrics.list.scrollHeight).toBeLessThanOrEqual(metrics.list.height);
    expect(metrics.sound.y).toBeGreaterThanOrEqual(metrics.list.y);
    expect(metrics.sound.y + metrics.sound.height).toBeLessThanOrEqual(metrics.list.y + metrics.list.height);
    expect(metrics.labelWidths.length).toBe(policy.categories.filter(category => category.supportsSiteExceptions !== false && category.id !== "pdfDocuments").length);
    expect(metrics.labelWidths.every(labelWidth => labelWidth > 0)).toBe(true);
    evidence.push(metrics);
    await page.screenshot({ path: testInfo.outputPath(`site-settings-${width}x${height}.png`), animations: "disabled" });

    await sound.click();
    await page.getByRole("option", { name: "阻止", exact: true }).click();
    await expect(sound).toHaveAccessibleName("声音，当前：阻止");
    await back.click();
    await expect(dialog.getByRole("button", { name: "网站设置" })).toBeInViewport({ ratio: 1 });
    await close.click();
    await expect(dialog).toHaveCount(0);
  };

  await page.goto("/");
  await exerciseSiteSettings(920, 688, true);
  await exerciseSiteSettings(320, 688, true);
  await exerciseSiteSettings(920, 1660, false);
  await writeFile(testInfo.outputPath("site-settings-geometry.json"), `${JSON.stringify(evidence, null, 2)}\n`);
});
