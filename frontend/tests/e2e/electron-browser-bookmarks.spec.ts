import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures/desktop-session";
import { createServer } from "node:http";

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
  await expect(button(page.locator(".settings-panel-toolbar"), "前进")).toBeDisabled();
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
  await button(popup, "取消对书签的更改").click();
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
  await button(next.locator(".settings-panel-toolbar"), "返回").click();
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
    await button(popup, "取消对书签的更改").click();
  }
});

test("the address star and Cmd/Ctrl+D edit one saved page until explicit removal", async ({ desktop }, info) => {
  const { page, app } = desktop;
  const server = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end("<!doctype html><title>Permission fixture</title><body style='background:white'></body>");
  });
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/";
    await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
    await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
    await page.keyboard.press("ControlOrMeta+t");
    const address = page.getByRole("textbox", { name: "搜索或输入网址", exact: true });
    await address.fill(url);
    await address.press("Enter");
    await expect(page.getByRole("tab", { name: /Permission fixture/ })).toBeVisible();
    const guest = app.context().pages().find(candidate => candidate.url() === url);
    expect(guest).toBeTruthy();
    const add = button(page, "将此页面加入书签");
    const edit = button(page, "编辑书签");
    const popup = page.getByRole("dialog", { name: "编辑书签", exact: true });
    const title = popup.getByRole("textbox", { name: "名称" });
    const stored = async () => (await library(page)).bookmarks.filter(row => row.url === url);
    await add.click();
    await expect(title).toHaveValue("Permission fixture");
    await expect(popup.getByRole("textbox", { name: "URL" })).toHaveValue(url);
    await expect(title).toBeFocused();
    const [created] = await stored();
    expect(created).toBeDefined();
    await expect(edit).toHaveAttribute("aria-expanded", "true");
    await page.screenshot({ path: info.outputPath("bookmark-star-open.png") });
    await title.fill("Unsaved changes");
    await edit.click();
    await expect(title).toBeFocused();
    await expect(title).toHaveValue("Unsaved changes");
    await popup.getByRole("button", { name: /文件夹/ }).click();
    await page.getByRole("menuitem", { name: "新建文件夹", exact: true }).click();
    await popup.getByRole("textbox", { name: "文件夹名称" }).fill("Not committed");
    await page.keyboard.press("Escape");
    await expect(popup.getByRole("textbox", { name: "文件夹名称" })).toHaveCount(0);
    await expect(title).toHaveValue("Unsaved changes");
    await button(popup, "取消对书签的更改").click();
    await expect(popup).toBeHidden();
    await expect(edit).toBeFocused();
    expect(await stored()).toEqual([created]);
    expect((await library(page)).folders.some(row => row.title === "Not committed")).toBe(false);
    await page.keyboard.press("ControlOrMeta+d");
    await expect(title).toHaveValue(created.title);
    await title.fill("Revised title");
    await title.press("Enter");
    await expect(popup).toBeHidden();
    await expect.poll(stored).toMatchObject([{ id: created.id, title: "Revised title", url }]);
    await expect(guest!).toHaveURL(url);
    await edit.click();
    await expect(title).toHaveValue("Revised title");
    await page.keyboard.press("Escape");
    await expect(edit).toHaveAttribute("aria-expanded", "false");
    // 49173 c5vc / RoXY: Esc restores keyboard focus to the star. Reverse
    // traversal skips the inert site trigger until the address loses focus.
    const checkRing = async (name: string, width: number, inset = true) => {
      const target = button(page, name);
      await expect(target).toBeFocused();
      const actual = await target.evaluate(el => {
        const css = getComputedStyle(el);
        return {
          visible: el.matches(":focus-visible"),
          width: el.getBoundingClientRect().width,
          outline: css.outlineStyle,
          shadow: css.boxShadow,
          color: css.getPropertyValue("--codex-ring-secondary").trim(),
        };
      });
      expect(actual).toMatchObject({ visible: true, width, outline: "none" });
      expect(actual.shadow).toContain("0px 0px 0px 2px");
      expect(actual.shadow.includes("inset")).toBe(inset);
      expect(actual.color).toMatch(/^#[0-9a-f]{6}$/i);
      const rgb = actual.color.slice(1).match(/../g)!.map(hex => Number.parseInt(hex, 16));
      expect(actual.shadow).toContain("rgb(" + rgb.join(", ") + ")");
    };
    await checkRing("编辑书签", 28);
    await page.keyboard.press("Shift+Tab");
    await checkRing("在外部浏览器中打开", 28);
    const externalTip = page.getByRole("tooltip").filter({ hasText: "在外部浏览器中打开" });
    await expect(externalTip).toBeVisible();
    const externalBounds = await button(page, "在外部浏览器中打开").boundingBox();
    await expect.poll(async () => {
      const box = await externalTip.boundingBox();
      return box ? box.y + box.height : Number.POSITIVE_INFINITY;
    }).toBeLessThanOrEqual(externalBounds!.y);
    await page.keyboard.press("Shift+Tab");
    await expect(address).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await checkRing("提出修改要求", 32);
    const keycap = page.getByRole("tooltip").locator("kbd");
    await expect(keycap).toBeVisible();
    await expect(keycap).toHaveCSS("height", "18px");
    await expect(keycap).toHaveCSS("color", await keycap.evaluate(el => getComputedStyle(el.closest('[role="tooltip"]')!).color));
    await page.keyboard.press("Shift+Tab");
    await checkRing("重新加载页面", 28, false);
    await page.keyboard.press("Tab");
    await checkRing("提出修改要求", 32);
    await page.keyboard.press("Tab");
    await checkRing("查看网站信息", 28);
    await page.keyboard.press("Tab");
    await expect(address).toBeFocused();
    await page.keyboard.press("Tab");
    await checkRing("在外部浏览器中打开", 28);
    await page.keyboard.press("Tab");
    await checkRing("编辑书签", 28);
    await page.keyboard.press("Tab");
    await checkRing("浏览器选项", 32, false);
    await expect(guest!).toHaveURL(url);
    await edit.click();
    await button(popup, "移除").click();
    await expect(add).toBeVisible();
    await expect(popup).toBeHidden();
    await expect.poll(stored).toEqual([]);
    await expect(guest!).toHaveURL(url);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
