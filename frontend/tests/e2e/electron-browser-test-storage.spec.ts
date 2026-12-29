import { expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "./fixtures/desktop-session";

async function openContacts(page: Page) {
  await page.keyboard.press("ControlOrMeta+,");
  await page.locator('button[data-settings-panel="browser"]').click();
  await page.getByRole("button", { name: "管理 联系信息", exact: true }).click();
  return page.getByRole("region", { name: "联系信息", exact: true });
}

test.describe("macOS browser test storage", () => {
  test.skip(process.platform !== "darwin", "macOS Keychain isolation");
  test("a disposable desktop uses its test keychain for both launches and clears only contact data", async ({ desktop }) => {
    const checkLaunch = async () => {
      // Electron owns beforeunload while it commits drafts. Playwright must
      // not race it by also sending Page.handleJavaScriptDialog on restart.
      desktop.page.on("dialog", dialog => { if (dialog.type() !== "beforeunload") void dialog.dismiss(); });
      await desktop.page.waitForFunction(() => (window as any).__zustandStore.getState().composerDraftsReady);
      const options = await desktop.app.evaluate(({ app }) => ({
        testKeychain: app.commandLine.hasSwitch("use-mock-keychain"),
        requested: app.commandLine.getSwitchValue("user-data-dir"),
        actual: app.getPath("userData"),
      }));
      expect(options).toEqual({ testKeychain: true, requested: desktop.profile, actual: desktop.profile });
    };
    await checkLaunch();
    const marker = "MiniCode synthetic test contact";
    const saved = await desktop.page.evaluate(async marker => {
      const api = (window as any).__MINICODE_RUNTIME__.desktop.browserPersonalData;
      await api.saveContact({ fullName: marker, organization: "", addressLine1: "", addressLine2: "",
        city: "", region: "", postalCode: "", country: "", email: "fixture@example.invalid", phone: "" });
      return api.listContacts();
    }, marker);
    expect(saved).toMatchObject([{ fullName: marker }]);
    const stored = await readFile(path.join(desktop.profile, "browser-personal-data.enc"), "utf8");
    expect(stored).not.toContain(marker);
    expect(JSON.parse(stored)).toMatchObject({ version: 1, encrypted: expect.any(String) });
    const inspect = async () => {
      await expect(await openContacts(desktop.page)).toContainText(marker);
    };
    await inspect();
    await desktop.restart();
    await checkLaunch();
    const contacts = () => desktop.page.evaluate(() =>
      (window as any).__MINICODE_RUNTIME__.desktop.browserPersonalData.listContacts());
    expect(await contacts()).toEqual(saved);
    await inspect();
    await desktop.page.evaluate(() => (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser
      .clearBrowsingData({ timeRange: "allTime", dataTypes: ["formData"] }));
    expect(await contacts()).toEqual([]);
  });

  test("personal data failures do not echo provider input or overwrite the saved contact", async ({ desktop }, info) => {
    test.setTimeout(90_000);
    const ready = async () => {
      desktop.page.on("dialog", dialog => { expect(dialog.type()).toBe("beforeunload"); });
      await desktop.page.waitForFunction(() => (window as any).__zustandStore.getState().composerDraftsReady);
    };
    await ready();
    const file = path.join(desktop.profile, "browser-personal-data.enc");
    const saved = await desktop.page.evaluate(async () => {
      const api = (window as any).__MINICODE_RUNTIME__.desktop.browserPersonalData;
      await api.saveContact({ fullName: "Synthetic contact", organization: "", addressLine1: "", addressLine2: "",
        city: "", region: "", postalCode: "", country: "", email: "first@example.invalid", phone: "" });
      return (await api.listContacts())[0];
    });
    const original = await readFile(file, "utf8");
    expect(original).not.toContain(saved.email);
    await desktop.restart();
    await ready();

    // Only the disposable test keychain can receive these synthetic faults.
    const probe = await desktop.app.evaluateHandle(({ app, safeStorage }) => {
      if (!app.commandLine.hasSwitch("use-mock-keychain")) throw new Error("Test keychain required");
      const original = { read: safeStorage.decryptString, write: safeStorage.encryptString };
      const state = { fault: "" };
      safeStorage.decryptString = value => {
        if (state.fault === "read") throw new Error("LEAKCHK synthetic read error");
        if (state.fault === "decode") return "LEAKCHK malformed synthetic record";
        return original.read.call(safeStorage, value);
      };
      safeStorage.encryptString = value => {
        if (state.fault === "write") throw new Error("LEAKCHK synthetic write error");
        return original.write.call(safeStorage, value);
      };
      return { state, original };
    });
    const updated = { ...saved, email: "updated@example.invalid" };
    const contacts = () => desktop.page.evaluate(() =>
      (window as any).__MINICODE_RUNTIME__.desktop.browserPersonalData.listContacts());
    try {
      for (const fault of ["read", "decode", "write"]) {
        await probe.evaluate(({ state }, fault) => { state.fault = fault; }, fault);
        const message = await desktop.page.evaluate(async ({ fault, updated }) => {
          const api = (window as any).__MINICODE_RUNTIME__.desktop.browserPersonalData;
          try {
            if (fault === "write") await api.saveContact(updated);
            else await api.listContacts();
            return "";
          } catch (error) { return String(error); }
        }, { fault, updated });
        expect(message).not.toContain("LEAKCHK");
        expect(message).toContain(fault === "decode" ? "Invalid browser personal data." : "secure storage is unavailable.");
        if (fault === "read") {
          const panel = await openContacts(desktop.page);
          await expect(panel.getByRole("alert")).toHaveText("操作系统安全存储不可用，无法管理浏览器个人数据。");
          await expect(panel).not.toContainText(saved.fullName);
          await panel.screenshot({ path: info.outputPath("contact-storage-error.png") });
        }
        expect(await readFile(file, "utf8")).toBe(original);
      }
      expect(await contacts()).toEqual([saved]);
    } finally {
      await desktop.app.evaluate(({ safeStorage }, { original }) => {
        safeStorage.decryptString = original.read;
        safeStorage.encryptString = original.write;
      }, probe);
      await probe.dispose();
    }

    await desktop.page.evaluate(record =>
      (window as any).__MINICODE_RUNTIME__.desktop.browserPersonalData.saveContact(record), updated);
    expect(await readFile(file, "utf8")).not.toContain(updated.email);
    await desktop.restart();
    await ready();
    expect(await contacts()).toMatchObject([{ id: saved.id, email: updated.email }]);
    await expect(await openContacts(desktop.page)).toContainText(saved.fullName);
  });
});
