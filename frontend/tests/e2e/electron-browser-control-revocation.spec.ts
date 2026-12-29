import { expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { test } from "./fixtures/desktop-session";

async function openControlSetting(page: Page) {
  if (!await page.locator("main.settings-center").isVisible()) await page.keyboard.press("ControlOrMeta+,");
  await page.locator('button[data-settings-panel="browser"]').click();
  return page.getByRole("switch", { name: "允许 MiniCode 控制内置浏览器", exact: true });
}

test("disabling browser control revokes pending and session approvals and survives restart", async ({ desktop }, info) => {
  test.setTimeout(100_000);
  const { page, app, profile } = desktop;
  const persisted = async () => JSON.parse(await readFile(path.join(profile, "browser-settings.json"), "utf8"));
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end("<title>Browser control fixture</title><p id='approved'>Approved</p>");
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
    await expect(page.getByRole("tab", { name: /Browser control fixture/ })).toBeVisible();
    const guest = app.context().pages().find(candidate => candidate.url() === url)!;
    const marker = guest.locator("#approved");
    await expect(marker).toHaveText("Approved");
    const owner = await page.evaluate(() => ({
      conversation_id: (window as any).__zustandStore.getState().conversationId as string,
      window_instance_id: (window as any).__MINICODE_RUNTIME__.windowInstanceId as string,
    }));
    // Simulate only the approval owner's reply. The real control manager,
    // settings IPC, renderer and local WebContents handle the entire action.
    const control = await app.evaluateHandle((_electron, { owner, url }) => {
      const load = process.getBuiltinModule("node:module").createRequire(process.cwd() + "/main.js");
      const manager = load("./embedded-browser-manager.js");
      const target = manager.listTargets(owner.conversation_id, owner.window_instance_id)
        .find((tab: { url: string }) => tab.url === url);
      if (!target) throw new Error("Local browser fixture is not attached to its original owner");
      const payload = { ...owner, target_id: target.id, action: "evaluate",
        expression: "document.querySelector('#approved').textContent += '!'" };
      const actor = { agentControl: { id: "fixture-control", turnId: "fixture-turn" } };
      const capture = () => manager.captureControlRequest(payload, actor);
      const pending = capture();
      return {
        decision() { return capture().decision; },
        async approve(late: boolean) {
          const browserCapture = late ? pending : capture();
          return (await manager.executeControlCommand(payload, { ...actor, browserCapture })).value;
        },
      };
    }, { owner, url });
    try {
      expect(await control.evaluate(actor => actor.decision())).toBe("ask");
      expect(await control.evaluate(actor => actor.approve(false))).toBe("Approved!");
      expect(await control.evaluate(actor => actor.decision())).toBe("allow");
      await expect(marker).toHaveText("Approved!");

      const toggle = await openControlSetting(page);
      await expect(toggle).toBeChecked();
      await toggle.click();
      await expect(toggle).not.toBeChecked();
      expect((await persisted()).browserEnabled).toBe(false);
      await expect(control.evaluate(actor => actor.decision())).rejects.toThrow(/disabled/);
      await page.screenshot({ path: info.outputPath("browser-control-disabled.png") });
      await toggle.click();
      await expect(toggle).toBeChecked();
      await expect(control.evaluate(actor => actor.approve(true))).rejects.toThrow(/permissions changed/);
      await expect(marker).toHaveText("Approved!");
      expect(await control.evaluate(actor => actor.decision())).toBe("ask");
      expect(await control.evaluate(actor => actor.approve(false))).toBe("Approved!!");
      await expect(marker).toHaveText("Approved!!");
      await toggle.click();
      await expect(toggle).not.toBeChecked();
      const settings = await persisted();
      expect(settings.browserEnabled).toBe(false);
      expect(JSON.stringify(settings)).not.toContain(new URL(url).origin);
    } finally { await control.dispose(); }

    await desktop.restart();
    const toggle = await openControlSetting(desktop.page);
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(toggle).toBeChecked();
    expect((await persisted()).browserEnabled).toBe(true);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("browser permissions and site storage stay with the selected desktop profile", async ({ desktop }) => {
  test.setTimeout(130_000);
  const primary = desktop.profile;
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(`<title>Profile fixture</title>
      <button id="request">Notify</button><script>
      document.title += location.pathname;
      document.querySelector("#request").onclick = async () => {
        document.body.dataset.result = await Notification.requestPermission();
      };
      </script>`);
  });
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const settings = () => desktop.page.evaluate(async url => {
      const browser = (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser;
      return { enabled: (await browser.getSettings({ url })).browserEnabled, sites: (await browser.getSitePolicy()).sites };
    }, origin);
    const open = async (visit: string) => {
      const { page, app } = desktop;
      if (await page.locator("main.settings-center").isVisible()) await page.keyboard.press("Escape");
      app.context().on("dialog", dialog => { expect(dialog.type()).toBe("beforeunload"); });
      await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
      await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
      await page.keyboard.press("ControlOrMeta+t");
      const address = page.getByRole("textbox", { name: "搜索或输入网址", exact: true });
      const url = origin + "/" + visit;
      await address.fill(url);
      await address.press("Enter");
      await expect(page.getByRole("tab", { name: "Profile fixture/" + visit })).toBeVisible();
      await expect.poll(() => app.context().pages().some(candidate => candidate.url() === url)).toBe(true);
      return app.context().pages().find(candidate => candidate.url() === url)!;
    };
    const ask = async (guest: Page, choice: "allow-always" | "block") => {
      await guest.getByRole("button", { name: "Notify" }).click();
      const prompt = desktop.page.getByTestId("browser-permission-prompt");
      await expect(prompt).toContainText(origin);
      await prompt.getByTestId("browser-permission-" + choice).click();
      await expect(guest.locator("body")).toHaveAttribute("data-result", choice === "block" ? "denied" : "granted");
    };

    const first = await open("primary");
    await first.evaluate(() => localStorage.setItem("profile-marker", "primary"));
    await ask(first, "allow-always");
    const toggle = await openControlSetting(desktop.page);
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    const saved = { enabled: false, sites: [{ origin, settings: { notifications: "allow" } }] };
    expect(await settings()).toEqual(saved);

    await desktop.restart("alternate");
    expect(desktop.profile).not.toBe(primary);
    expect(await settings()).toEqual({ enabled: true, sites: [] });
    const second = await open("alternate");
    expect(await second.evaluate(() => localStorage.getItem("profile-marker"))).toBeNull();
    await second.evaluate(() => localStorage.setItem("profile-marker", "alternate"));
    await ask(second, "block");
    expect(await settings()).toEqual({ enabled: true, sites: [{ origin, settings: { notifications: "block" } }] });

    await desktop.restart("primary");
    expect(desktop.profile).toBe(primary);
    expect(await settings()).toEqual(saved);
    const restored = await open("restored");
    expect(await restored.evaluate(() => localStorage.getItem("profile-marker"))).toBe("primary");
    await restored.getByRole("button", { name: "Notify" }).click();
    await expect(restored.locator("body")).toHaveAttribute("data-result", "granted");
    await expect(desktop.page.getByTestId("browser-permission-prompt")).toHaveCount(0);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
