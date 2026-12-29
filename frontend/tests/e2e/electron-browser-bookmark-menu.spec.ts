import { expect, type Page } from "@playwright/test";
import { createServer } from "node:http";
import { test } from "./fixtures/desktop-session";
import type { BrowserBookmarkLibraryAction } from "../../src/desktop/runtime";

const menu = (page: Page, name: string) => page.getByRole("menu", { name, exact: true });
const item = (page: Page, name: string) => page.getByRole("menuitem", { name, exact: true });
const more = (page: Page) => page.getByRole("button", { name: "浏览器选项", exact: true });
const barToggle = (page: Page) => page.getByRole("menuitemcheckbox", { name: "显示书签栏" });
const bar = (page: Page) => page.getByRole("toolbar", { name: "书签栏" });
const library = (page: Page) => page.evaluate(() => window.__MINICODE_RUNTIME__!.desktop!.browser!.bookmarkLibrary!());

async function openMenu(page: Page) {
  await more(page).click();
  await item(page, "书签").click();
  await expect(menu(page, "书签")).toBeVisible();
}

async function start(page: Page, url: string) {
  await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
  await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
  await page.keyboard.press("ControlOrMeta+t");
  const address = page.getByRole("textbox", { name: "搜索或输入网址", exact: true });
  await address.fill(url);
  await address.press("Enter");
  await expect(page.getByRole("tab", { name: /Permission fixture/ })).toBeVisible();
}

test("bookmarks use the same menu, star, visibility setting, manager and saved tree after restart", async ({ desktop }) => {
  test.setTimeout(110_000);
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>" + (req.url === "/nested" ? "Destination" : "Permission fixture") + "</title>");
  });
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/";
    const { page } = desktop;
    await start(page, url);
    await openMenu(page);
    await expect(item(page, "暂无书签")).toBeDisabled();
    await expect(barToggle(page)).not.toBeChecked();
    await item(page, "将此标签页添加到书签…").click();
    const editor = page.getByRole("dialog", { name: "编辑书签" });
    await expect(editor.getByRole("textbox", { name: "名称" })).toHaveValue("Permission fixture");
    await page.keyboard.press("Escape");
    await expect(editor).toBeHidden();
    await expect(bar(page)).toHaveCount(0);
    await openMenu(page);
    await barToggle(page).click();
    await expect(menu(page, "浏览器选项")).toHaveCount(0);
    await expect(bar(page)).toBeVisible();
    await expect(bar(page)).toContainText("Permission fixture");

    // Use the desktop owner for all mutations, including nesting past six levels.
    const path = await page.evaluate(async url => {
      const api = window.__MINICODE_RUNTIME__!.desktop!.browser!;
      const action = async (request: BrowserBookmarkLibraryAction) => {
        const result = await api.bookmarkAction!(request);
        if (!result.ok) throw new Error(result.reason);
        return result.value;
      };
      let parent: string | undefined;
      const path = [];
      for (let i = 0; i < 9; i++) {
        const title = i ? "目录 " + i : "收藏夹";
        const folder = await action({ type: "create-folder", title });
        if (!folder) throw new Error("Missing folder");
        if (parent) await action({ type: "move", id: folder.id, parentId: parent });
        parent = folder.id;
        path.push(title);
      }
      await action({ type: "save", title: "Nested page", url: url + "nested", folderId: parent });
      return path;
    }, url);
    await openMenu(page);
    await expect(barToggle(page)).toBeChecked();
    for (const name of path) {
      await item(page, name).press("ArrowRight");
      await expect(menu(page, name)).toBeVisible();
    }
    await expect(item(page, "Nested page")).toBeFocused();
    for (const name of path.slice().reverse()) {
      await page.keyboard.press("Escape");
      await expect(menu(page, name)).toHaveCount(0);
      await expect(item(page, name)).toBeFocused();
    }
    await barToggle(page).click();
    await expect(bar(page)).toHaveCount(0);
    await openMenu(page);
    await item(page, "书签管理器").click();
    await expect(page.getByTestId("browser-bookmarks-settings")).toBeVisible();

    const next = await desktop.restart();
    await expect.poll(async () => (await library(next))?.bookmarks.length).toBe(2);
    await start(next, url);
    await openMenu(next);
    await expect(barToggle(next)).not.toBeChecked();
    await expect(bar(next)).toHaveCount(0);
    for (const name of path) await item(next, name).press("ArrowRight");
    const tabs = next.getByRole("tab");
    const count = await tabs.count();
    await item(next, "Nested page").click({ modifiers: ["Shift"] });
    await expect(tabs).toHaveCount(count + 1);
    await expect(next.getByRole("tab", { name: /Destination/ })).toBeVisible();
    await openMenu(next);
    await item(next, "Permission fixture").click();
    await expect(tabs).toHaveCount(count + 1);
    await expect(next.getByRole("tab", { name: /Destination/ })).toHaveCount(0);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
