import { expect, type Page } from "@playwright/test";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "./fixtures/desktop-session";

async function openBrowserSettings(page: Page) {
  page.on("dialog", dialog => { if (dialog.type() !== "beforeunload") void dialog.dismiss(); });
  await page.keyboard.press("ControlOrMeta+,");
  await page.locator('button[data-settings-panel="browser"]').click();
  return page.locator(".settings-browser-settings");
}

test("download folder survives a cancelled picker and restart, then resets independently of the prompt", async ({ desktop }) => {
  test.setTimeout(90_000);
  const folder = path.join(desktop.profile, "Test Downloads");
  const file = path.join(desktop.profile, "browser-settings.json");
  const loadSettings = async () => JSON.parse(await readFile(file, "utf8"));
  await mkdir(folder);
  const settings = await openBrowserSettings(desktop.page);
  const choose = settings.getByRole("button", { name: "更改", exact: true });
  const prompt = settings.getByRole("switch", { name: "下载前询问保存位置" });
  await expect(prompt).not.toBeChecked();
  await expect(settings.getByText("系统下载文件夹")).toBeVisible();
  const original = await desktop.app.evaluateHandle(({ dialog }) => dialog.showOpenDialog);
  try {
    // Keep the production preload, IPC, manager and persistence path. Only replace the native chooser.
    await desktop.app.evaluate(({ dialog }, directory) => {
      let selected = false;
      dialog.showOpenDialog = async (...args: any[]) => {
        if (!args.at(-1)?.properties?.includes("openDirectory")) throw new Error("Unexpected file picker");
        if (selected) return { canceled: true, filePaths: [] };
        selected = true;
        return { canceled: false, filePaths: [directory] };
      };
    }, folder);
    await choose.click();
    await expect(settings.getByText(folder)).toBeVisible();
    await expect.poll(loadSettings).toMatchObject({ downloadDirectory: folder });
    await choose.click();
    await expect(choose).toBeEnabled();
    await prompt.click();
    await expect(prompt).toBeChecked();
    await expect(settings.getByText(folder)).toBeVisible();
    await expect(settings.getByRole("alert")).toHaveCount(0);
    await expect.poll(loadSettings).toMatchObject({ downloadDirectory: folder, promptForDownloadLocation: true });
  } finally {
    await desktop.app.evaluate(({ dialog }, showOpenDialog) => { dialog.showOpenDialog = showOpenDialog; }, original);
    await original.dispose();
  }

  const restored = await openBrowserSettings(await desktop.restart());
  await expect(restored.getByText(folder)).toBeVisible();
  await expect(restored.getByRole("switch", { name: "下载前询问保存位置" })).toBeChecked();
  await restored.getByRole("button", { name: "重置", exact: true }).click();
  await expect(restored.getByText("系统下载文件夹")).toBeVisible();
  await expect(restored.getByRole("button", { name: "重置", exact: true })).toHaveCount(0);
  await expect.poll(loadSettings).toMatchObject({ downloadDirectory: null, promptForDownloadLocation: true });
});

test("browser settings search reveals and focuses the matching download row", async ({ desktop: { page } }) => {
  await page.keyboard.press("ControlOrMeta+,");
  const sidebar = page.locator(".settings-workspace-sidebar");
  for (const [input, anchor] of [
    ["下载位置", "browser-download-location"],
    ["下载前询问保存位置", "browser-prompt-for-download-location"],
    ["下载历史记录", "browser-download-history"],
  ]) {
    await sidebar.getByRole("searchbox").fill(input);
    await sidebar.locator(".settings-search-result").filter({ hasText: input }).first().click();
    const target = page.locator("#" + anchor);
    await expect(target).toBeFocused();
    await expect(target).toBeInViewport();
  }
  await page.keyboard.press("Tab");
  const manage = page.getByRole("button", { name: "管理下载历史记录" });
  await expect(manage).toBeFocused();
  await manage.press("Enter");
  await expect(page.locator(".settings-browser-download-history")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(manage).toBeVisible();
});
