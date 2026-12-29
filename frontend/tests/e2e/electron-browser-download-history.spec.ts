import { expect, type Page } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "./fixtures/desktop-session";

// Let Electron finish its own beforeunload handshake on each restart.
function followDesktopClose(page: Page) {
  page.on("dialog", dialog => { if (dialog.type() !== "beforeunload") void dialog.dismiss(); });
}

async function openDownloads(page: Page) {
  followDesktopClose(page);
  await page.keyboard.press("ControlOrMeta+,");
  await page.locator('button[data-settings-panel="browser"]').click();
  await page.getByRole("button", { name: "管理下载历史记录" }).click();
  const history = page.locator(".settings-browser-download-history");
  await expect(history).toHaveAccessibleName("下载历史记录");
  return history;
}

test("download history searches by address, preserves files on removal and restores the cleared list", async ({ desktop }) => {
  test.setTimeout(90_000);
  followDesktopClose(desktop.page);
  const savedFile = path.join(desktop.profile, "saved.txt");
  const records = path.join(desktop.profile, "browser-downloads.json");
  const now = Date.now();
  await writeFile(savedFile, "retained download");
  await writeFile(records, JSON.stringify([
    { id: "saved", filename: "saved.txt", path: savedFile, url: "https://sample.invalid/one", state: "completed", startedAt: now },
    { id: "missing", filename: "missing.txt", path: path.join(desktop.profile, "missing.txt"), url: "https://sample.invalid/two", state: "completed", startedAt: now - 2 * 86400_000 },
  ]));

  const page = await desktop.restart();
  const history = await openDownloads(page);
  const days = history.locator(".settings-browser-history-day-toggle");
  await expect(days).toHaveCount(2);
  await expect(days.first()).toHaveAttribute("aria-expanded", "true");
  await expect(days.last()).toHaveAttribute("aria-expanded", "false");
  await expect(history.getByRole("button", { name: "打开 saved.txt" })).toBeEnabled();
  await days.last().click();
  await expect(history.getByText("已删除")).toBeVisible();
  await expect(history.getByRole("button", { name: /^missing\.txt/ })).toBeDisabled();
  await days.first().click();
  const search = history.getByRole("textbox", { name: "搜索下载历史记录" });
  await search.fill("sample.invalid/one");
  await expect(days).toHaveCount(1);
  await expect(days.first()).toHaveAttribute("aria-expanded", "true");
  await history.getByRole("button", { name: "从下载历史记录中移除" }).click();
  await expect(history.getByText("没有匹配的下载项")).toBeVisible();
  await expect.poll(async () => JSON.parse(await readFile(records, "utf8"))).toEqual([expect.objectContaining({ id: "missing" })]);
  await history.getByRole("button", { name: "清空搜索" }).click();
  await expect(search).toBeFocused();
  await expect(history.getByText("已删除")).toBeVisible();
  await history.getByRole("button", { name: "清除全部" }).click();
  await expect(history.getByText("暂无下载内容")).toBeVisible();
  await expect(history.getByRole("button", { name: "清除全部" })).toBeDisabled();
  await expect.poll(async () => JSON.parse(await readFile(records, "utf8"))).toEqual([]);
  expect(await readFile(savedFile, "utf8")).toBe("retained download");
  await page.getByRole("navigation", { name: "面包屑导航" }).getByRole("button", { name: "浏览器" }).click();
  await expect(page.getByRole("button", { name: "管理下载历史记录" })).toBeVisible();

  const reopened = await openDownloads(await desktop.restart());
  await expect(reopened.getByText("暂无下载内容")).toBeVisible();
  await expect(reopened.getByRole("textbox", { name: "搜索下载历史记录" })).toHaveValue("");
});
