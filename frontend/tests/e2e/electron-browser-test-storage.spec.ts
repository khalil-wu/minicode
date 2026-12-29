import { expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "./fixtures/desktop-session";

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
      const { page } = desktop;
      await page.keyboard.press("ControlOrMeta+,");
      await page.locator('button[data-settings-panel="browser"]').click();
      await page.getByRole("button", { name: "管理 联系信息", exact: true }).click();
      const panel = page.getByRole("region", { name: "联系信息", exact: true });
      await expect(panel).toContainText(marker);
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
});
