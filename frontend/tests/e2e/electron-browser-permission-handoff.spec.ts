import { expect } from "@playwright/test";
import { createServer } from "node:http";
import { test } from "./fixtures/desktop-session";

for (const decision of ["block", "allow-once"] as const) {
  test(`the native notification prompt follows its page and remembers only durable decisions (${decision})`, async ({ desktop }, info) => {
    test.setTimeout(90_000);
    const { app, page } = desktop;
    // Electron handles the native unload barrier when returning the tab or restarting.
    app.context().on("dialog", dialog => { expect(dialog.type()).toBe("beforeunload"); });
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(`<!doctype html><title>Permission fixture</title>
        <button id="request">Request permission</button>
        <script>document.querySelector("#request").onclick = async () => {
          document.body.dataset.result = "pending";
          document.body.dataset.result = await Notification.requestPermission();
        }</script>`);
    });
    try {
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      const origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
      const url = origin + "/";
      await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
      await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
      await page.evaluate(() => {
        const api = (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser;
        api.onEvent((event: { type: string }) => {
          if (event.type === "permission-requested") (window as any).__observedPermission = event;
        });
        (window as any).__zustandStore.getState().setRightStackTab("browser");
      });
      const address = page.getByRole("textbox", { name: "搜索或输入网址", exact: true });
      await address.fill(url);
      await address.press("Enter");
      await expect(page.getByRole("tab", { name: /Permission fixture/ })).toBeVisible();
      const guest = app.context().pages().find(candidate => candidate.url() === url)!;
      await guest.getByRole("button", { name: "Request permission" }).click();
      const first = page.getByTestId("browser-permission-prompt");
      await expect(first).toContainText(origin);
      if (decision === "block") await page.screenshot({ path: info.outputPath("permission-before-transfer.png") });
      const prompt = await page.evaluate(() => (window as any).__observedPermission);
      expect(prompt.permission).toBe("notifications");
      const [receiver, transfer] = await Promise.all([
        app.waitForEvent("window"),
        page.evaluate(({ url, id, conversationId }) =>
          (window as any).__MINICODE_RUNTIME__.desktop.windowControls.detachTarget({
            kind: "browser", url, viewId: id, conversationId,
          }), { url, id: prompt.id, conversationId: prompt.conversationId }),
      ]);
      expect(transfer.transferred).toBe(true);
      await expect(first).toBeHidden();
      const old = await page.evaluate(requestId =>
        (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.respondPermission({ requestId, decision: "allow" }), prompt.requestId);
      expect(old.handled).toBe(false);
      await expect(receiver.locator(".mc-header-thread-title-text")).toHaveText("新聊天");
      await expect(receiver.locator("[data-session-row][data-active=true] [data-thread-title]").first()).toHaveText("新聊天");
      await expect(receiver.getByRole("textbox", { name: "消息输入", exact: true })).toBeVisible();
      const next = receiver.getByTestId("browser-permission-prompt");
      await expect(next).toContainText(origin, { timeout: 15_000 });
      // Holding the original renderer checks that transfer neither replaced nor reloaded the requesting document.
      await expect(guest.locator("body")).toHaveAttribute("data-result", "pending");
      if (decision === "block") await receiver.screenshot({ path: info.outputPath("permission-after-transfer.png") });
      if (decision === "allow-once") {
        await receiver.getByRole("button", { name: "移回侧栏", exact: true }).click();
        await expect.poll(() => receiver.isClosed(), { timeout: 15_000 }).toBe(true);
        await expect(first).toContainText(origin);
        const currentRequestId = await page.evaluate(() => (window as any).__observedPermission.requestId);
        expect(currentRequestId).not.toBe(prompt.requestId);
        await expect(guest.locator("body")).toHaveAttribute("data-result", "pending");
        await page.screenshot({ path: info.outputPath("permission-returned.png") });
        await first.getByTestId("browser-permission-allow-once").click();
        await expect(first).toBeHidden();
      } else {
        await next.getByTestId("browser-permission-block").click();
        await expect(next).toBeHidden();
      }
      await expect(guest.locator("body")).toHaveAttribute("data-result", decision === "block" ? "denied" : "granted");
      const sites = await page.evaluate(async () => (await (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.getSitePolicy()).sites);
      expect(sites).toEqual(decision === "block" ? [{ origin, settings: { notifications: "block" } }] : []);
      const reopened = await desktop.restart();
      const persisted = await reopened.evaluate(async () => (await (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.getSitePolicy()).sites);
      expect(persisted).toEqual(sites);
      await expect(reopened.getByTestId("browser-permission-prompt")).toHaveCount(0);
    } finally {
      server.closeAllConnections();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
}
