import { expect, type ElectronApplication, type Page, type TestInfo } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "./fixtures/desktop-session";

test.describe.configure({ timeout: 100_000 });
const button = (page: Page, name: string) => page.locator(".mc-browser-panel").getByRole("button", { name, exact: true });
const address = (page: Page) => page.getByRole("textbox", { name: "搜索或输入网址", exact: true });
const settle = (page: Page) => page.evaluate(() => document.fonts.ready.then(() =>
  new Promise<boolean>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))));

async function screenshot(page: Page, info: TestInfo, name: string) {
  await settle(page);
  await page.screenshot({ path: info.outputPath(name + ".png") });
}

async function browserFixture(app: ElectronApplication, page: Page) {
  app.context().on("dialog", dialog => { expect(dialog.type()).toBe("beforeunload"); });
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end("<!doctype html><title>Permission fixture</title><h1>Browser page</h1>");
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const start = async () => {
    await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
    await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
    await page.keyboard.press("ControlOrMeta+t");
    await address(page).fill(origin + "/");
    await address(page).press("Enter");
    await expect(page.getByRole("tab", { name: /Permission fixture/ })).toBeVisible();
    const guest = app.context().pages().find(candidate => candidate.url() === origin + "/");
    if (!guest) throw new Error("Native browser fixture is missing");
    const proxy = await app.evaluate(({ webContents }, url) =>
      webContents.getAllWebContents().find(view => view.getURL() === url)?.session.resolveProxy(url), guest.url());
    if (proxy && /^PROXY 127\.0\.0\.1:\d+$/.test(proxy)) console.log("BROWSER_PROXY", proxy);
    return guest;
  };
  const close = async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  };
  return { origin, start, close };
}

async function options(page: Page, item: string, parent?: string) {
  await button(page, "浏览器选项").click();
  const menu = page.getByRole("menu", { name: "浏览器选项" });
  await expect(menu).toBeVisible();
  if (parent) await menu.getByRole("menuitem", { name: parent, exact: true }).hover();
  await page.getByRole("menuitem", { name: item, exact: true }).click({ timeout: 7500 });
}

test("the single screenshot menu item copies the guest and can retry after a clipboard failure", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  try {
    const guest = await fixture.start();
    // Keep the system print dialog, save dialog and clipboard outside the test.
    // IPC dispatch, WebContents.capturePage and both result events stay real.
    const probe = await app.evaluateHandle(({ webContents, dialog, clipboard }, url) => {
      const view = webContents.getAllWebContents().find(contents => contents.getURL() === url)!;
      const original = { print: view.print, save: dialog.showSaveDialog, copy: clipboard.writeImage };
      const actions: string[] = [];
      const dimensions: number[][] = [];
      view.print = (_options, finish) => { actions.push("print"); finish?.(true, ""); };
      dialog.showSaveDialog = async () => {
        actions.push("save");
        return { canceled: true, filePath: "" };
      };
      clipboard.writeImage = image => {
        const { width, height } = image.getSize();
        dimensions.push([width, height]);
        actions.push("copy");
        if (dimensions.length === 1) throw new Error("Clipboard unavailable");
      };
      if (view.print === original.print || dialog.showSaveDialog === original.save || clipboard.writeImage === original.copy) {
        throw new Error("Could not isolate native print, save and clipboard actions");
      }
      return { view, actions, dimensions, original };
    }, guest.url());
    try {
      const actions = () => probe.evaluate(state => state.actions);
      await options(page, "打印");
      await expect.poll(actions).toEqual(["print"]);
      const copy = async () => {
        await button(page, "浏览器选项").click();
        const menu = page.getByRole("menu", { name: "浏览器选项" });
        await expect(menu.getByRole("menuitem", { name: /屏幕截图/ })).toHaveCount(1);
        await menu.getByRole("menuitem", { name: "截取屏幕截图" }).click();
        await expect(menu).toBeHidden();
      };
      await copy();
      await expect.poll(actions).toEqual(["print", "copy"]);
      await expect(page.getByText("无法截取屏幕截图", { exact: true })).toBeVisible();
      await expect(page.getByText("Clipboard unavailable")).toHaveCount(0);
      await screenshot(page, info, "browser-copy-failure");
      await copy();
      await expect.poll(actions).toEqual(["print", "copy", "copy"]);
      await expect(page.getByText("截图已保存到剪贴板", { exact: true })).toBeVisible();
      await expect(guest).toHaveURL(fixture.origin + "/");
      const dimensions = await probe.evaluate(state => state.dimensions);
      expect(dimensions).toHaveLength(2);
      expect(dimensions.flat().every(value => value > 100)).toBe(true);
      await screenshot(page, info, "browser-copy-success");
      await writeFile(info.outputPath("capture.json"), JSON.stringify({ actions: await actions(), dimensions }));
    } finally {
      await app.evaluate(({ dialog, clipboard }, { view, original }) => {
        view.print = original.print;
        dialog.showSaveDialog = original.save;
        clipboard.writeImage = original.copy;
      }, probe);
      await probe.dispose();
    }
  } finally {
    await fixture.close();
  }
});
