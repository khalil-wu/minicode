import { expect } from "@playwright/test";
import { readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "./fixtures/desktop-session";

test.skip(process.platform !== "darwin", "Requires Electron's disposable macOS test keychain");

test("a fresh browser clears empty form data without opening the keychain and fills only a selected contact", async ({ desktop }, info) => {
  test.setTimeout(90_000);
  const { app, page, profile } = desktop;
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(`<!doctype html><title>Autofill fixture</title><form>
      <label>Name<input autocomplete="name"></label><label>Email<input type="email" autocomplete="email"></label>
      <label>Other<input autocomplete="off"></label></form>`);
  });
  // The native menu is the only UI boundary replaced. Its real contact command
  // still runs in the owner with the guest's actual frame and field selection.
  const probe = await app.evaluateHandle(({ app, Menu, safeStorage }) => {
    if (!app.commandLine.hasSwitch("use-mock-keychain")) throw new Error("Test keychain required");
    const original = { popup: Menu.prototype.popup, probe: safeStorage.isEncryptionAvailable,
      encrypt: safeStorage.encryptString, decrypt: safeStorage.decryptString };
    const counts = { probe: 0, encrypt: 0, decrypt: 0 };
    const menus: boolean[] = [];
    safeStorage.isEncryptionAvailable = () => { counts.probe++; return original.probe.call(safeStorage); };
    safeStorage.encryptString = value => { counts.encrypt++; return original.encrypt.call(safeStorage, value); };
    safeStorage.decryptString = value => { counts.decrypt++; return original.decrypt.call(safeStorage, value); };
    Menu.prototype.popup = function (options) {
      const contact = this.items.find(item => item.label === "联系信息")?.submenu?.items
        .find(item => item.label === "MiniCode test contact");
      menus.push(Boolean(contact));
      contact?.click();
      options?.callback?.();
    };
    return { original, counts, menus };
  });
  const counts = () => app.evaluate((_, state) => state.counts, probe);
  const menus = () => app.evaluate((_, state) => state.menus, probe);
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/";
    await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
    await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
    await page.keyboard.press("ControlOrMeta+t");
    const address = page.getByRole("textbox", { name: "搜索或输入网址", exact: true });
    await address.fill(url);
    await address.press("Enter");
    await expect(page.getByRole("tab", { name: /Autofill fixture/ })).toBeVisible();
    const guest = app.context().pages().find(candidate => candidate.url() === url)!;
    const email = guest.getByLabel("Email");
    await email.click();
    await email.click({ button: "right" });
    await expect.poll(menus).toEqual([false]);
    await expect(email).toHaveValue("");

    await page.locator(".mc-browser-panel").getByRole("button", { name: "浏览器选项", exact: true }).click();
    await page.getByRole("menuitem", { name: "清除浏览数据", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "清除浏览数据", exact: true });
    for (const name of [/浏览历史/, /Cookie 和网站数据/, /缓存的图片和文件/, /下载历史记录/]) {
      await dialog.getByRole("checkbox", { name }).uncheck();
    }
    await dialog.getByRole("checkbox", { name: /自动填充表单数据/ }).check();
    await expect(dialog.getByRole("checkbox", { checked: true })).toHaveCount(1);
    await page.screenshot({ path: info.outputPath("empty-form-data.png") });
    await dialog.getByRole("button", { name: "删除数据" }).click();
    await expect(dialog).toBeHidden();
    expect(await counts()).toEqual({ probe: 0, encrypt: 0, decrypt: 0 });
    expect(await readdir(profile)).not.toContain("browser-personal-data.enc");

    await page.evaluate(() => (window as any).__MINICODE_RUNTIME__.desktop.browserPersonalData.saveContact({
      fullName: "MiniCode test contact", organization: "", addressLine1: "", addressLine2: "",
      city: "", region: "", postalCode: "", country: "", email: "fixture@example.invalid", phone: "",
    }));
    expect((await counts()).encrypt).toBe(1);
    await email.click();
    await email.click({ button: "right" });
    await expect.poll(menus).toEqual([false, true]);
    await expect(email).toHaveValue("fixture@example.invalid");
    await expect(guest.getByLabel("Name")).toHaveValue("MiniCode test contact");
    await expect(guest.getByLabel("Other")).toHaveValue("");
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    try {
      await app.evaluate(({ Menu, safeStorage }, { original }) => {
        Menu.prototype.popup = original.popup;
        safeStorage.isEncryptionAvailable = original.probe;
        safeStorage.encryptString = original.encrypt;
        safeStorage.decryptString = original.decrypt;
      }, probe);
    } finally {
      await probe.dispose();
    }
  }
});
