import { expect } from "@playwright/test";
import { readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "./fixtures/desktop-session";

test.skip(process.platform !== "darwin", "Requires Electron's disposable macOS test keychain");

test("a fresh browser clears empty form data without opening the keychain and fills only a selected contact", async ({ desktop }, info) => {
  test.setTimeout(90_000);
  const { app, page, profile } = desktop;
  app.context().on("dialog", dialog => { expect(dialog.type()).toBe("beforeunload"); });
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(`<!doctype html><title>Autofill fixture</title><form>
      <label>Name<input autocomplete="name"></label><label>Email<input type="email" autocomplete="email"></label>
      <label>Other<input autocomplete="off"></label></form>`);
  });
  // Delay a native menu command and acknowledge the page-changed message
  // without opening an OS dialog. Keep the real owner, guest frame and form.
  const probe = await app.evaluateHandle(({ app, Menu, safeStorage, dialog }) => {
    if (!app.commandLine.hasSwitch("use-mock-keychain")) throw new Error("Test keychain required");
    const original = { popup: Menu.prototype.popup, message: dialog.showMessageBox, probe: safeStorage.isEncryptionAvailable,
      encrypt: safeStorage.encryptString, decrypt: safeStorage.decryptString };
    const counts = { probe: 0, encrypt: 0, decrypt: 0 };
    const menus: boolean[] = [];
    const changes: (string | undefined)[] = [];
    dialog.showMessageBox = (...args: [Electron.BaseWindow, Electron.MessageBoxOptions] | [Electron.MessageBoxOptions]) => {
      if (args.length === 2 && args[1].message === "无法填写此表单。") {
        changes.push(args[1].detail);
        return Promise.resolve({ response: 0, checkboxChecked: false });
      }
      return Reflect.apply(original.message, dialog, args);
    };
    const delayed = { hold: false, choose: null as (() => void) | null };
    safeStorage.isEncryptionAvailable = () => { counts.probe++; return original.probe.call(safeStorage); };
    safeStorage.encryptString = value => { counts.encrypt++; return original.encrypt.call(safeStorage, value); };
    safeStorage.decryptString = value => { counts.decrypt++; return original.decrypt.call(safeStorage, value); };
    Menu.prototype.popup = function (options) {
      const contact = this.items.find(item => item.label === "联系信息")?.submenu?.items
        .find(item => item.label === "MiniCode test contact");
      menus.push(Boolean(contact));
      const choose = () => { contact?.click(); options?.callback?.(); };
      if (contact && delayed.hold) {
        delayed.hold = false;
        delayed.choose = choose;
        return;
      }
      choose();
    };
    return { original, counts, menus, delayed, changes };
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
      city: "Unused test city", region: "", postalCode: "", country: "", email: "fixture@example.invalid", phone: "",
    }));
    expect((await counts()).encrypt).toBe(1);
    // Observe only synthetic markers on this fixture frame. Never retain a
    // command body or any data from another page.
    const delivery = await app.evaluateHandle(({ webContents }, url) => {
      const frame = webContents.getAllWebContents().find(item => item.getURL() === url)?.mainFrame;
      if (!frame) throw new Error("Fixture frame missing");
      const original = frame.executeJavaScript;
      const sent: boolean[] = [];
      frame.executeJavaScript = (script, gesture) => {
        if (gesture && script.includes("fixture@example.invalid")) {
          sent.push(script.includes("Unused test city") || script.includes('"updatedAt":') || script.includes('"id":'));
        }
        return original.call(frame, script, gesture);
      };
      return { frame, original, sent };
    }, url);
    try {
      await email.click();
      await email.click({ button: "right" });
      await expect.poll(menus).toEqual([false, true]);
      await expect(email).toHaveValue("fixture@example.invalid");
      await expect(guest.getByLabel("Name")).toHaveValue("MiniCode test contact");
      await expect(guest.getByLabel("Other")).toHaveValue("");
      expect(await delivery.evaluate(state => state.sent)).toEqual([false]);
    } finally {
      await delivery.evaluate(({ frame, original }) => { frame.executeJavaScript = original; });
      await delivery.dispose();
    }

    // Hold only the native selection callback while the real guest changes
    // tabs or windows. A stale selection must not even decrypt the contact.
    const targets = () => guest.evaluate(() => Object.getOwnPropertyNames(globalThis)
      .filter(key => key.startsWith("__minicode_autofill_")).length);
    const holdSelection = async () => {
      await probe.evaluate(state => { state.delayed.hold = true; });
      await email.click();
      await email.click({ button: "right" });
      await expect.poll(() => probe.evaluate(state => Boolean(state.delayed.choose))).toBe(true);
      await expect.poll(targets).toBe(1);
    };
    const notices: string[] = [];
    const receiveStaleSelection = async (notice?: string, name = "") => {
      const before = await counts();
      await probe.evaluate(({ delayed }) => {
        const choose = delayed.choose;
        delayed.choose = null;
        if (!choose) throw new Error("No contact command awaiting selection");
        choose();
      });
      if (notice) notices.push(notice);
      await expect.poll(() => probe.evaluate(state => state.changes)).toEqual(notices);
      await expect.poll(targets).toBe(0);
      expect(await counts()).toEqual(before);
      await expect(email).toHaveValue("");
      await expect(guest.getByLabel("Name")).toHaveValue(name);
    };
    await email.fill("");
    await guest.getByLabel("Name").fill("");
    await holdSelection();
    const reload = page.locator(".mc-browser-panel").getByRole("button", { name: "重新加载页面", exact: true });
    await Promise.all([guest.waitForEvent("domcontentloaded"), reload.click()]);
    await receiveStaleSelection("浏览器页面已变化。");

    const changedForm = "此表单没有可填写的字段。";
    await holdSelection();
    await email.evaluate(field => field.replaceWith(field.cloneNode(true)));
    await receiveStaleSelection(changedForm);
    await holdSelection();
    await guest.getByLabel("Name").fill("Keep this edit");
    await receiveStaleSelection(changedForm, "Keep this edit");
    await guest.getByLabel("Name").fill("");

    await holdSelection();
    await page.evaluate(async () => {
      const personal = (window as any).__MINICODE_RUNTIME__.desktop.browserPersonalData;
      const [contact] = await personal.listContacts();
      if (contact?.fullName !== "MiniCode test contact") throw new Error("Synthetic contact missing");
      await personal.saveContact({ ...contact, email: "updated@example.invalid" });
    });
    await receiveStaleSelection();

    await holdSelection();
    await page.evaluate(async () => {
      const personal = (window as any).__MINICODE_RUNTIME__.desktop.browserPersonalData;
      await personal.setAutofillSettings({ contactAutofillEnabled: false });
      await personal.setAutofillSettings({ contactAutofillEnabled: true });
    });
    await receiveStaleSelection();

    const tab = page.getByRole("tab", { name: /Autofill fixture/ });
    await holdSelection();
    await page.keyboard.press("ControlOrMeta+t");
    await expect(tab).toHaveAttribute("aria-selected", "false");
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await receiveStaleSelection();

    await holdSelection();
    const [receiver, transfer] = await Promise.all([
      app.waitForEvent("window"),
      page.evaluate(async url => {
        const { conversationId } = (window as any).__zustandStore.getState();
        const { embeddedBrowser, windowControls } = (window as any).__MINICODE_RUNTIME__.desktop;
        const tabs = await embeddedBrowser.list({ conversationId });
        const source = tabs.find((item: { url: string }) => item.url === url);
        if (!source) throw new Error("Autofill owner missing before detach");
        return windowControls.detachTarget({ kind: "browser", url, viewId: source.id, conversationId });
      }, url),
    ]);
    expect(transfer.transferred).toBe(true);
    const titlebar = receiver.locator("[data-window-titlebar]");
    await expect(titlebar.locator(".mc-detached-page-title")).toHaveText("Autofill fixture", { timeout: 15_000 });
    await receiveStaleSelection();
    await email.click();
    await email.click({ button: "right" });
    await expect(email).toHaveValue("updated@example.invalid");
    await expect(guest.getByLabel("Name")).toHaveValue("MiniCode test contact");
    expect(await probe.evaluate(state => state.changes)).toEqual(notices);
    await titlebar.getByRole("button", { name: "还原到主窗口", exact: true }).click();
    await expect.poll(() => receiver.isClosed(), { timeout: 15_000 }).toBe(true);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    try {
      await app.evaluate(({ Menu, safeStorage, dialog }, { original }) => {
        Menu.prototype.popup = original.popup;
        dialog.showMessageBox = original.message;
        safeStorage.isEncryptionAvailable = original.probe;
        safeStorage.encryptString = original.encrypt;
        safeStorage.decryptString = original.decrypt;
      }, probe);
    } finally {
      await probe.dispose();
    }
  }
});
