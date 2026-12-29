import { expect, type Page } from "@playwright/test";
import { mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { frontendFile } from "./fixtures/electron";
import { test } from "./fixtures/full-task-session";

const draft = "unsent task fixture";
const site = "https://fixture.invalid/";
const ready = (page: Page) => page.waitForFunction(() => {
  const state = (window as any).__zustandStore?.getState();
  return state?.isConnected && state.composerDraftsReady;
});
const input = (page: Page) => page.getByRole("textbox", { name: "消息输入", exact: true });

test.describe.serial("full-task isolation", () => {
  let out: string;
  let conversation: string;
  let originalProfile: string;
  test.beforeAll(async () => {
    out = await mkdtemp(path.join(await realpath(tmpdir()), "mc-task-out-"));
    await mkdir(path.join(out, "config"));
  });
  test.afterAll(async () => {
    if (out) await rm(out, { recursive: true, force: true, maxRetries: 3 });
  });

  test("retains task data and the unsent draft only after close", async ({ task }) => {
    test.setTimeout(80_000);
    originalProfile = task.profile;
    await writeFile(path.join(task.profile, "settings.json"), "{}");
    await writeFile(path.join(task.profile, "desktop-preferences.json"), JSON.stringify({
      localeOverride: "zh-CN", defaultTaskDirectory: out, confirmBeforeClose: "never", miniQuickChatEnabled: false,
    }));
    const app = await task.launch({ out, file: frontendFile() });
    const page = await app.firstWindow();
    await ready(page);
    await app.evaluate(({ session }, url) => session.defaultSession.cookies.set({
      url, name: "test-only", value: "do-not-transfer", expirationDate: Date.now() / 1000 + 300,
    }), site);
    expect(await app.evaluate(async ({ session }, url) => (await session.defaultSession.cookies.get({ url })).length, site)).toBe(1);
    await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBeTruthy();
    conversation = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
    await input(page).fill(draft);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().draft)).toBe(draft);
    expect(await readdir(path.join(out, "state"))).toEqual([]);
    await task.close();
    expect((await readdir(path.join(out, "state"))).sort()).toEqual([
      "data", "desktop-preferences.json", "session-data", "settings.json",
    ]);
    expect(await readdir(path.join(out, "state", "session-data"))).toEqual(["IndexedDB"]);
  });

  for (const layout of ["session-data", "legacy"]) {
    test(`restores ${layout} drafts into a new Chromium profile without the former cookie`, async ({ task }) => {
      test.setTimeout(80_000);
      if (layout === "legacy") {
        await rename(path.join(out, "state", "session-data", "IndexedDB"), path.join(out, "state", "IndexedDB"));
      }
      expect(task.profile).not.toBe(originalProfile);
      await expect(readdir(originalProfile)).rejects.toMatchObject({ code: "ENOENT" });
      const app = await task.launch({ out, file: frontendFile(), restore: true });
      const page = await app.firstWindow();
      await ready(page);
      expect(await app.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        return window.isVisible() && !window.isFocused();
      })).toBe(true);
      expect(await app.evaluate(({ session }, url) => session.defaultSession.cookies.get({ url }), site)).toEqual([]);
      await page.evaluate(id => (window as any).__zustandStore.getState().requestConversationSwitch(id), conversation);
      await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBe(conversation);
      await expect(input(page)).toHaveText(draft);
      await task.close();
    });
  }
});
