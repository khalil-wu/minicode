import { expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "./fixtures/desktop-session";

test("offscreen tray follows the desktop setting without creating a system icon", async ({ desktop }) => {
  test.setTimeout(120_000);
  const entry = path.join(import.meta.dirname, "fixtures/offscreen-desktop.cjs");
  const count = () => desktop.app.evaluate((_, filename) => {
    const load = process.getBuiltinModule("node:module").createRequire(filename);
    return load.cache[filename]?.exports.activeTrayCount() as number | undefined;
  }, entry);
  await expect.poll(count).toBe(1);
  if (process.platform !== "darwin") return;

  const open = async () => {
    const { page } = desktop;
    await page.keyboard.press("ControlOrMeta+,");
    await page.locator('button[data-settings-panel="general"]').click();
    return page.getByRole("switch", { name: "在菜单栏中显示 MiniCode" });
  };
  const saved = async () => JSON.parse(await readFile(path.join(desktop.profile, "desktop-preferences.json"), "utf8")).macMenuBarEnabled;
  const first = await open();
  await expect(first).toBeChecked();
  await first.click();
  await expect.poll(count).toBe(0);
  await expect.poll(saved).toBe(false);
  await desktop.page.locator(".settings-back-button").click();

  await desktop.restart();
  const restored = await open();
  await expect(restored).not.toBeChecked();
  expect(await count()).toBe(0);
  await restored.click();
  await expect.poll(count).toBe(1);
  await expect.poll(saved).toBe(true);
});
