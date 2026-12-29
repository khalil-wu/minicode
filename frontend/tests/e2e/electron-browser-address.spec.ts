import { expect } from "@playwright/test";
import { createServer } from "node:http";
import { test } from "./fixtures/desktop-session";

test("the address centers independently, reveals commands on hover and opens the draft without navigating", async ({ desktop: { app, page } }, info) => {
  const visits: string[] = [];
  const server = createServer((request, response) => {
    visits.push(request.url!);
    response.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    response.end("<!doctype html><title>Permission fixture</title><body style='background:white'></body>");
  });
  // Replace only the final OS handoff. Renderer events, address normalization,
  // native navigation and the sender-validated IPC handler run unchanged.
  const probe = await app.evaluateHandle(({ shell }) => {
    const original = shell.openExternal;
    const calls: string[] = [];
    shell.openExternal = async value => { calls.push(value); };
    return { original, calls };
  });
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const host = "127.0.0.1:" + (server.address() as { port: number }).port;
    const url = "http://" + host + "/";
    await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
    await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
    await page.keyboard.press("ControlOrMeta+t");
    const address = page.getByRole("textbox", { name: "搜索或输入网址", exact: true });
    const toolbar = page.locator(".mc-browser-toolbar");
    const control = toolbar.locator(".mc-browser-address");
    const site = toolbar.getByRole("button", { name: "查看网站信息" });
    const external = toolbar.getByRole("button", { name: "在外部浏览器中打开" });
    await expect(address).toBeVisible();
    await expect(site).toHaveCount(0);
    await expect(external).toHaveCount(0);
    await address.fill(url);
    await address.press("Enter");
    await expect(page.getByRole("tab", { name: /Permission fixture/ })).toBeVisible();
    const guest = app.context().pages().find(candidate => candidate.url() === url)!;
    await page.mouse.move(390, 300);
    await expect(address).not.toBeFocused();
    await expect(address).toHaveValue(host);
    const previewScheduling = () => app.evaluate(({ webContents }, url) => {
      const view = webContents.getAllWebContents().find(view => view.getURL() === url);
      if (!view) throw new Error("Local preview vanished during scheduling check");
      return { captured: view.isBeingCaptured(), throttled: view.getBackgroundThrottling() };
    }, url);
    await expect.poll(previewScheduling).toMatchObject({ throttled: false });
    await expect(site.locator("svg")).toHaveCSS("opacity", "0");
    await expect(external).toHaveCSS("opacity", "0");
    await expect(toolbar.getByRole("button", { name: "将此页面加入书签" })).toBeVisible();
    await expect(toolbar.getByRole("button", { name: "下载", exact: true })).toHaveCount(0);
    await expect(toolbar.getByRole("button", { name: "画中画实时预览" })).toHaveCount(0);
    await expect(toolbar).toHaveCSS("height", "49px");
    await expect(control).toHaveCSS("height", "32px");
    await expect(address).toHaveCSS("text-align", "center");
    await expect.poll(async () => {
      const bar = (await toolbar.boundingBox())!;
      const text = (await address.boundingBox())!;
      return Math.abs((bar.x + bar.width / 2) - (text.x + text.width / 2));
    }).toBeLessThan(1);
    await toolbar.screenshot({ path: info.outputPath("address-idle.png") });
    await address.hover();
    await expect(site.locator("svg")).toHaveCSS("opacity", "1");
    await expect(external).toHaveCSS("opacity", "1");
    await toolbar.screenshot({ path: info.outputPath("address-hover.png") });
    await site.click();
    await expect(site).toHaveAttribute("aria-expanded", "true");
    const dialog = page.getByRole("dialog", { name: "站点信息", exact: true });
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(site).toHaveAttribute("aria-expanded", "false");
    await external.click();
    await expect.poll(() => probe.evaluate(state => state.calls)).toEqual([url]);
    await address.click();
    await expect(address).toHaveValue(url);
    await expect(address).toHaveCSS("text-align", "start");
    await expect(control.locator(".mc-browser-address-site")).toHaveAttribute("inert", "");
    await expect(control.locator(".mc-browser-address-site")).toHaveCSS("width", "0px");
    await expect(site).toHaveCount(0);
    await address.fill(host + "/draft");
    // c5vc.L explicitly puts the navigation hints under the button.
    await toolbar.getByRole("button", { name: "重新加载页面" }).hover();
    await expect(page.getByRole("tooltip")).toHaveText("重新加载页面");
    // Renderer screenshots alone cannot show the native compositor's z-order.
    // A tooltip crossing the toolbar boundary must remain readable over the
    // live page, without changing the page identity or editing the draft.
    const owner = await app.browserWindow(page);
    const native = () => owner.evaluate((window, url) => {
      const guest = window.contentView.children.find((child: Electron.View): child is Electron.WebContentsView =>
        "webContents" in child && (child as Electron.WebContentsView).webContents.getURL() === url);
      if (!guest) throw new Error("Missing browser page");
      return { id: guest.webContents.id, visible: guest.getVisible(), ...guest.getBounds() };
    }, url);
    try {
      const hint = await page.getByRole("tooltip").boundingBox();
      const surface = await page.locator(".mc-browser-surface").boundingBox();
      expect(hint!.y + hint!.height).toBeGreaterThan(surface!.y);
      const snapshot = page.locator(".mc-browser-occluded-snapshot");
      await expect(snapshot).toBeVisible();
      await expect.poll(native).toMatchObject({ visible: false, width: 0, height: 0 });
      // The Electron debugger can keep a capture active even while hidden.
      // Desktop 49173 eyh throttles a hidden guest only after capture stops.
      await expect.poll(async () => {
        const { captured, throttled } = await previewScheduling();
        return throttled === !captured;
      }).toBe(true);
      const { id } = await native();
      // c5vc.A uses the default top placement for the external command.
      // Crossing from a bottom hint back to it must restore the same guest.
      await external.hover();
      const externalHint = page.getByRole("tooltip");
      await expect(externalHint).toHaveText("在外部浏览器中打开");
      const buttonBox = await external.boundingBox();
      await expect.poll(async () => {
        const box = await externalHint.boundingBox();
        return box ? box.y + box.height : Number.POSITIVE_INFINITY;
      }).toBeLessThanOrEqual(buttonBox!.y);
      await expect(snapshot).toHaveCount(0);
      await expect.poll(native).toMatchObject({ id, visible: true });
      await expect(address).toHaveValue(host + "/draft");
      await external.click();
      await expect(page.getByRole("tooltip")).toHaveCount(0);
      await expect(snapshot).toHaveCount(0);
      await expect.poll(native).toMatchObject({ id, visible: true });
      await expect.poll(previewScheduling).toMatchObject({ throttled: false });
    } finally {
      await owner.dispose();
    }
    await expect(address).toBeFocused();
    await expect.poll(() => probe.evaluate(state => state.calls)).toEqual([url, url + "draft"]);
    await expect(guest).toHaveURL(url);
    expect(visits).not.toContain("/draft");
    await address.press("Escape");
    await expect(address).toHaveValue(host);
    await address.fill(host);
    await address.press("Enter");
    await expect.poll(() => visits.filter(v => v === "/").length).toBe(2);
    await expect(guest).toHaveURL(url);
    expect(await app.evaluate(({ webContents }, url) => webContents.getAllWebContents()
      .filter(view => view.getURL() === url).map(view => view.navigationHistory.length()), url)).toEqual([1]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await app.evaluate(({ shell }, state) => { shell.openExternal = state.original; }, probe);
    await probe.dispose();
  }
});
