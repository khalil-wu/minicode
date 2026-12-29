import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures/desktop-session";

test.describe.configure({ timeout: 90_000 });
const button = (root: Page | Locator, name: string) => root.getByRole("button", { name, exact: true });
const dialog = (page: Page) => page.getByRole("dialog", { name: "书签", exact: true });
const original = "https://docs.example.test/guide";
const revised = "https://docs.example.test/final?rev=2#top";
type Entry = { id: string; url: string; title: string; folderId?: string };
const library = (page: Page): Promise<{ bookmarks: Entry[]; folders: { id: string; title: string }[] }> =>
  page.evaluate(() => (window as any).__MINICODE_RUNTIME__.desktop.browser.bookmarkLibrary());
const seed = async (page: Page) => {
  // The desktop bridge creates a saved page without opening an external website.
  const result = await page.evaluate(url => (window as any).__MINICODE_RUNTIME__.desktop.browser.bookmarkAction({
    type: "save", title: "Guide", url,
  }), original);
  expect(result.ok).toBe(true);
  return result.value as Entry;
};
async function openManager(page: Page) {
  if (!await page.locator("main.settings-center").isVisible()) await page.keyboard.press("ControlOrMeta+,");
  await page.locator('button[data-settings-panel="browser"]').click();
  await button(page, "管理书签").click();
  const panel = page.getByTestId("browser-bookmarks-settings");
  await expect(panel.getByRole("heading", { name: "书签" })).toBeVisible();
  return panel;
}

test("bookmark editor validates URL, saves a title, URL and folder together and persists across restart", async ({ desktop }, info) => {
  const page = desktop.page;
  const { id } = await seed(page);
  const panel = await openManager(page);
  const popup = dialog(page);
  await expect(button(panel, "前进")).toBeDisabled();
  await button(panel, "管理 Guide").click();
  await page.screenshot({ path: info.outputPath("bookmark-editor.png") });
  const url = popup.locator('input[inputmode="url"]');
  await expect(url).toHaveValue(original);
  const name = popup.getByRole("textbox", { name: "名称", exact: true });
  const save = button(popup, "保存对书签所做的更改");
  const openTab = button(popup, "在新标签页中打开");
  await expect(openTab).toBeEnabled();
  await name.fill("   ");
  await expect(save).toBeDisabled();
  await name.fill("Revised Guide");
  await expect(openTab).toBeDisabled();
  for (const invalid of ["", "not a website", "ftp://docs.example.test/"]) {
    await url.fill(invalid);
    await save.click();
    await expect(url).toHaveAttribute("aria-invalid", "true");
    await expect(popup.getByRole("alert")).toContainText("HTTP");
    expect((await library(page)).bookmarks).toMatchObject([{ id, title: "Guide", url: original }]);
  }
  await page.screenshot({ path: info.outputPath("bookmark-invalid.png") });
  await url.fill(revised);
  await expect(popup.getByRole("alert")).toHaveCount(0);
  await button(popup, "取消对书签所做的更改").click();
  await expect(popup).toBeHidden();
  await button(panel, "管理 Guide").click();
  await expect(url).toHaveValue(original);
  await expect(name).toHaveValue("Guide");
  await name.fill("Revised Guide");
  await url.fill(revised);
  await button(popup, "文件夹").click();
  await page.getByRole("menuitem", { name: "新建文件夹" }).click();
  const folder = popup.getByRole("textbox", { name: "文件夹名称" });
  await folder.fill(" QA 资料 ");
  await button(popup, "保存文件夹").click();
  await expect(button(popup, "文件夹")).toHaveText("QA 资料");
  await save.click();
  await expect(popup).toBeHidden();
  const folderId = (await library(page)).folders[0].id;
  const expected = { id, url: revised, title: "Revised Guide", folderId };
  expect((await library(page)).bookmarks).toMatchObject([expected]);
  await expect(panel.getByRole("link")).toHaveCount(0);
  const next = await desktop.restart();
  const restored = await openManager(next);
  expect((await library(next)).bookmarks).toMatchObject([expected]);
  const query = restored.getByRole("textbox", { name: "搜索书签" });
  await query.fill("absent");
  await expect(restored).toContainText("没有匹配的书签");
  await query.fill(" FINAL?rev=2 ");
  const link = restored.getByRole("link", { name: expected.title });
  await expect(link).toHaveAttribute("href", revised);
  await next.screenshot({ path: info.outputPath("bookmark-restored.png") });
  await button(restored, "清空搜索").click();
  await expect(query).toBeFocused();
  await button(restored, "管理 QA 资料").click();
  await button(dialog(next), "移除文件夹").click();
  await expect(link).toHaveAttribute("href", revised);
  expect((await library(next)).bookmarks[0].folderId).toBeUndefined();
  await button(restored, "管理 Revised Guide").click();
  await button(dialog(next), "移除").click();
  await expect(restored).toContainText("此文件夹中没有书签");
  expect(await library(next)).toMatchObject({ bookmarks: [], folders: [] });
  await button(restored, "返回").click();
  await expect(button(next, "管理书签")).toBeVisible();
});

test("a concurrent URL change cannot be overwritten or deleted by a stale bookmark editor", async ({ desktop: { page } }, info) => {
  const { id } = await seed(page);
  const panel = await openManager(page);
  const popup = dialog(page);
  for (const [action, other] of [["保存对书签所做的更改", revised], ["移除", original]] as const) {
    await button(panel, "管理 Guide").click();
    const title = popup.getByRole("textbox", { name: "名称", exact: true });
    await title.fill("Unsaved changes");
    const changed = await page.evaluate(({ id, url }) =>
      (window as any).__MINICODE_RUNTIME__.desktop.browser.updateBookmark(id, { url }), { id, url: other });
    expect(changed.url).toBe(other);
    await expect(panel.getByRole("link", { name: "Guide" })).toHaveAttribute("href", other);
    await button(popup, action).click();
    await expect(popup.getByRole("alert")).toBeVisible();
    await expect(title).toHaveValue("Unsaved changes");
    await expect(button(popup, "移除")).toBeDisabled();
    await expect(button(popup, "保存对书签所做的更改")).toBeDisabled();
    expect((await library(page)).bookmarks).toMatchObject([{ id, url: other, title: "Guide" }]);
    await page.screenshot({ path: info.outputPath(other === revised ? "bookmark-stale-update.png" : "bookmark-stale-delete.png") });
    await button(popup, "取消对书签所做的更改").click();
  }
});
