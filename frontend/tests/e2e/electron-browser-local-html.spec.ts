import { expect } from "@playwright/test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "./fixtures/desktop-session";

test("local HTML external opening requires the active trusted document and survives a declined OS handoff", async ({ desktop }, info) => {
  const { app, page, profile } = desktop;
  const root = await mkdtemp(path.join(tmpdir(), "mc-html-"));
  try {
    const workspace = path.join(root, "workspace");
    await mkdir(workspace);
    const file = path.join(workspace, "本地 #100%.HTML");
    const other = path.join(workspace, "other.htm");
    const outside = path.join(root, "outside.html");
    for (const [filename, title] of [[file, "Local HTML fixture"], [other, "Other fixture"], [outside, "Outside fixture"]]) {
      await writeFile(filename, `<!doctype html><meta charset="utf-8"><title>${title}</title><h1>${title}</h1>`);
    }
    await mkdir(path.join(profile, "data"), { recursive: true });
    await writeFile(path.join(profile, "data/trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
    const trusted = await page.evaluate(path => (window as any).__MINICODE_RUNTIME__.desktop.trustWorkspace(path), workspace);
    expect(trusted).toBe(await realpath(workspace));
    await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
    await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
    await page.evaluate(() => (window as any).__zustandStore.getState().setRightStackTab("browser"));
    const address = page.getByRole("textbox", { name: "搜索或输入网址", exact: true });
    const url = pathToFileURL(await realpath(file)).href + "?display=1#section";
    await address.fill(url);
    await address.press("Enter");
    await expect(page.getByRole("tab", { name: /Local HTML fixture/ })).toBeVisible();
    const guest = app.context().pages().find(candidate => candidate.url() === url)!;
    await expect(guest.getByRole("heading")).toHaveText("Local HTML fixture");
    const source = await page.evaluate(async url => {
      const conversationId = (window as any).__zustandStore.getState().conversationId;
      const tabs = await (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.list({ conversationId });
      return { conversationId, id: tabs.find((item: { url: string }) => item.url === url).id };
    }, url);
    const open = (url: string, id = source.id) => page.evaluate(payload =>
      (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.openLocalHtml(payload), { ...source, id, url });
    // Keep real native sender, file admission and navigation. Stop only at
    // the OS handoff so tests never launch a user's external applications.
    const probe = await app.evaluateHandle(({ shell }) => {
      const original = shell.openExternal;
      const calls: string[] = [];
      shell.openExternal = async url => {
        calls.push(url);
        if (calls.length === 1) throw new Error("Declined OS handoff");
      };
      return { original, calls };
    });
    try {
      expect(await page.evaluate(url => (window as any).__MINICODE_RUNTIME__.desktop.openExternal(url), url)).toBe(false);
      expect(await open(pathToFileURL(other).href)).toBe(false);
      expect(await open(url, "unrelated")).toBe(false);
      expect(await probe.evaluate(state => state.calls)).toEqual([]);
      expect(await open(url)).toBe(false);
      expect(await open(url)).toBe(true);
      const external = page.getByRole("button", { name: "在外部浏览器中打开", exact: true });
      await page.mouse.move(350, 350);
      await expect(external).toHaveCSS("opacity", "1");
      await expect(page.getByRole("button", { name: "查看网站信息" })).toHaveCount(0);
      await external.click();
      await expect.poll(() => probe.evaluate(state => state.calls)).toEqual([url, url, url]);
      await address.fill(pathToFileURL(other).href);
      await external.click();
      await expect(address).toBeFocused();
      await expect(page.getByText("无法在外部浏览器中打开", { exact: true })).toBeVisible();
      await address.press("Escape");
      await expect(guest).toHaveURL(url);
      await page.screenshot({ path: info.outputPath("local-html.png") });
      const inactive = pathToFileURL(outside).href;
      await address.fill(inactive);
      await address.press("Enter");
      await expect(guest.getByRole("heading")).toHaveText("Outside fixture");
      expect(await open(url)).toBe(false);
      expect(await open(inactive)).toBe(false);
      await external.click();
      await expect.poll(() => probe.evaluate(state => state.calls)).toEqual([url, url, url]);
    } finally {
      await app.evaluate(({ shell }, state) => { shell.openExternal = state.original; }, probe);
      await probe.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
