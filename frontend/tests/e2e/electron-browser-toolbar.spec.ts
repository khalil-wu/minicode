import { expect, type ElectronApplication, type Page, type TestInfo } from "@playwright/test";
import path from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "./fixtures/desktop-session";
import { installNativeContextMenuProbe } from "./fixtures/native-context-menu";
import { openSidebarDestination } from "./fixtures/sidebar-destination";

test.describe.configure({ timeout: 100_000 });
const button = (page: Page, name: string) => page.locator(".mc-browser-panel").getByRole("button", { name, exact: true });
const address = (page: Page) => page.getByRole("textbox", { name: "搜索或输入网址", exact: true });
const settle = (page: Page) => page.evaluate(() => document.fonts.ready.then(() =>
  new Promise<boolean>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))));

async function screenshot(page: Page, info: TestInfo, name: string) {
  await settle(page);
  await page.screenshot({ path: info.outputPath(name + ".png") });
}

const editorViews = (app: ElectronApplication) => app.context().pages()
  .filter(view => view.url().endsWith("/browser-comment-editor.html"));

async function liveEditor(app: ElectronApplication, page: Page, guest: Page) {
  await expect.poll(() => editorViews(app).length).toBe(1);
  const editor = editorViews(app)[0];
  await expect(editor.getByRole("dialog", { name: "评论" })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "评论" })).toHaveCount(0);
  await expect(page.locator(".mc-browser-occluded-snapshot")).toHaveCount(0);
  await expect.poll(() => app.evaluate(({ BrowserWindow }, url) => {
    for (const owner of BrowserWindow.getAllWindows()) {
      const children = owner.contentView.children as import("electron").WebContentsView[];
      const target = children.find(child => child.webContents?.getURL() === url);
      const overlay = children.find(child => child.webContents?.getURL().endsWith("/browser-comment-editor.html"));
      if (!target || !overlay) continue;
      const viewport = target.getBounds();
      const card = overlay.getBounds();
      const [width, height] = owner.getContentSize();
      return target.getVisible() && overlay.getVisible() && children.indexOf(overlay) > children.indexOf(target)
        && card.x === viewport.x + (viewport.x <= 0 ? 8 : 0) && card.y === viewport.y + (viewport.y <= 0 ? 8 : 0)
        && card.x + card.width === viewport.x + viewport.width - (viewport.x + viewport.width >= width ? 8 : 0)
        && card.y + card.height === viewport.y + viewport.height - (viewport.y + viewport.height >= height ? 8 : 0);
    }
    return false;
  }, guest.url())).toBe(true);
  expect(await editor.evaluate(() => ["require", "__MINICODE_RUNTIME__", "process"].filter(name => name in window))).toEqual([]);
  expect(await guest.evaluate(() => "browserCommentView" in window)).toBe(false);
  return editor;
}

async function browserFixture(app: ElectronApplication, page: Page) {
  app.context().on("dialog", dialog => { expect(dialog.type()).toBe("beforeunload"); });
  const hits: string[] = [];
  const reloadCacheControls: (string | undefined)[] = [];
  let available = false;
  const server = createServer((request, response) => {
    const route = request.url!;
    hits.push(route);
    if (route === "/second") reloadCacheControls.push(request.headers["cache-control"]);
    if (route === "/slow") return;
    if (route === "/unavailable" && !available) {
      // A proxy can render an HTTP error for a closed socket. Chromium itself
      // detects this redirect loop, so retry exercises the native load failure.
      response.writeHead(302, { location: "/unavailable", "cache-control": "no-store" });
      response.end();
      return;
    }
    if (route === "/ongoing") {
      response.writeHead(200, {
        "content-disposition": 'attachment; filename="ongoing.txt"',
        "content-length": 65536,
        "content-type": "text/plain",
      });
      response.write(Buffer.alloc(4096, "x"));
      return;
    }
    if (route === "/file") {
      response.writeHead(200, { "content-disposition": 'attachment; filename="fixture.txt"', "content-type": "text/plain" });
      response.end("Local browser fixture\n");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    if (route === "/annotation") {
      response.end(`<!doctype html><title>Annotate fixture</title>
        <button id="target" style="position:absolute;left:32px;top:60px;width:145px;height:45px">Point at this</button>
        <output>0</output><script>
          const count = document.querySelector("output");
          document.querySelector("#target").addEventListener("click", () => count.value = String(Number(count.value) + 1));
          window.__minicodeAnnotation = { cancel() { throw Error("Guest code must not control the isolated picker"); } };
        </script>`);
      return;
    }
    response.end(`<!doctype html><title>${route === "/" ? "Permission fixture" : "Document " + route}</title>
${route === "/" ? "" : '<p>Test case, test case.</p><a href="/file">Download</a><a href="/ongoing">Save ongoing</a><input aria-label="Draft">'}`);
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const navigate = async (to: string) => {
    await address(page).fill(origin + to);
    await address(page).press("Enter");
  };
  const start = async () => {
    await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
    await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
    await page.keyboard.press("ControlOrMeta+t");
    await navigate("/");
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
  return { origin, start, navigate, close, hits, reloadCacheControls, recover: () => { available = true; } };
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

// Stop at native OS boundaries. Everything up to shell/clipboard receives
// the real active tab or downloaded path through the production IPC handlers.
async function holdOsActions(app: ElectronApplication) {
  const state = await app.evaluateHandle(({ app, shell, clipboard }) => {
    const original = { openExternal: shell.openExternal, openPath: shell.openPath,
      showItemInFolder: shell.showItemInFolder, writeText: clipboard.writeText };
    const actions: [string, string][] = [];
    shell.openExternal = async url => { actions.push(["external", url]); };
    shell.openPath = async file => { actions.push(["open", file]); return ""; };
    shell.showItemInFolder = file => { actions.push(["reveal", file]); };
    clipboard.writeText = value => { actions.push(["copy", value]); };
    return { original, actions, folder: app.getPath("downloads") };
  });
  return {
    actions: () => state.evaluate(s => s.actions),
    folder: await state.evaluate(s => s.folder),
    restore: async () => {
      await app.evaluate(({ shell, clipboard }, { original }) => {
        shell.openExternal = original.openExternal;
        shell.openPath = original.openPath;
        shell.showItemInFolder = original.showItemInFolder;
        clipboard.writeText = original.writeText;
      }, state);
      await state.dispose();
    },
  };
}

test("downloads expose the saved file, folder and link and remove only the record", async ({ desktop: { app, page, profile } }, info) => {
  const folder = path.join(profile, "downloads");
  await mkdir(folder);
  await app.evaluate(({ app }, folder) => app.setPath("downloads", folder), folder);
  const fixture = await browserFixture(app, page);
  const os = await holdOsActions(app);
  try {
    const guest = await fixture.start();
    const downloads = button(page, "下载");
    const popover = page.getByRole("dialog", { name:"浏览器下载" });
    await expect(downloads).toHaveCount(0);
    await fixture.navigate("/download");
    await guest.getByRole("link", { name: "Download" }).click();
    const file = path.join(os.folder, "fixture.txt");
    await expect.poll(() => readFile(file, "utf8").catch(() => null), {timeout:15_000}).toBe("Local browser fixture\n");
    await downloads.click();
    await button(page,"关闭下载列表").click();
    await expect(popover).toBeHidden();
    await expect(downloads).toBeFocused();
    await downloads.click();
    const row = popover.locator('[data-download-state="completed"]');
    await expect(row).toContainText("fixture.txt");
    await screenshot(page,info,"browser-downloads");
    for (const [name, action, value] of [["打开","open",file],["在文件夹中显示 fixture.txt","reveal",file],["复制 fixture.txt 链接","copy",fixture.origin+"/file"]]) {
      await row.getByRole("button",{name, exact:true}).click();
      await expect.poll(os.actions).toContainEqual([action,value]);
    }
    await row.getByRole("button",{name:"移除 fixture.txt"}).click();
    await expect(popover).toContainText("暂无下载记录");
    await button(page,"打开下载文件夹").click();
    await expect.poll(os.actions).toContainEqual(["open", os.folder]);
    await page.keyboard.press("Escape");
    await expect(popover).toBeHidden();
    await expect(downloads).toHaveCount(0);
    await expect(button(page,"浏览器选项")).toBeFocused();
    expect(await readFile(file,"utf8")).toBe("Local browser fixture\n");
    await guest.getByRole("link", { name: "Save ongoing" }).click();
    await downloads.click();
    const active = popover.locator('[data-downloads-group="active"]');
    await active.getByRole("button", { name: "暂停 ongoing.txt" }).click({ timeout: 10_000 });
    await expect(active).toContainText("已暂停");
    await screenshot(page,info,"browser-download-paused");
    await active.getByRole("button", { name: "恢复 ongoing.txt" }).click();
    await expect(active.getByRole("button", { name: "暂停 ongoing.txt" })).toBeVisible();
    await active.getByRole("button", { name: "取消 ongoing.txt" }).click();
    await expect(active).toBeHidden();
    await expect(popover.locator('[data-download-state="cancelled"]')).toContainText("已取消");
    await popover.getByRole("button", { name: "清空已完成" }).click();
    await expect(popover).toContainText("暂无下载记录");
    await expect(readFile(path.join(os.folder, "ongoing.txt"))).rejects.toMatchObject({ code:"ENOENT" });
    await expect(readFile(file, "utf8")).resolves.toBe("Local browser fixture\n");
    await writeFile(info.outputPath("downloads.json"), JSON.stringify({ actions: await os.actions(), hits:fixture.hits }));
  } finally {
    try { await os.restore(); } finally { await fixture.close(); }
  }
});

test("more actions find text, adjust zoom, rotate the device viewport and return to the page", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  try {
    const guest = await fixture.start();
    await fixture.navigate("/options");
    await guest.getByRole("textbox",{name:"Draft"}).fill("still editing");
    // 49173 853387.eT routes shortcuts inside the address bar to the page.
    const owner = await app.browserWindow(page);
    const windowZoom = () => owner.evaluate(win => win.webContents.getZoomFactor());
    const originalZoom = await windowZoom();
    const banner = page.locator(".mc-browser-zoom-banner");
    await address(page).click();
    for (const [key, percent] of [["-", 90], ["Shift+Equal", 100], ["Shift+Equal", 110], ["0", 100]] as const) {
      await expect(address(page)).toBeFocused();
      await page.keyboard.press(`ControlOrMeta+${key}`);
      await expect(banner).toContainText(`${percent}%`, { timeout: 3_000 });
      expect(await windowZoom()).toBe(originalZoom);
    }
    await owner.dispose();
    await page.keyboard.press("Escape");
    const more = button(page,"浏览器选项");
    const menu = page.getByRole("menu", { name: "浏览器选项" });
    const openMenu = async () => {
      await more.click();
      await expect(menu).toBeVisible();
    };
    await openMenu();
    const labels = await menu.locator('[role^=menuitem]').allTextContents();
    await screenshot(page,info,"browser-more");
    const zoom = menu.locator(".mc-browser-zoom-row");
    await expect(zoom).toContainText("100%");
    await zoom.getByRole("button",{name:"放大"}).click();
    await expect(zoom).not.toContainText("100%");
    await zoom.getByRole("button",{name:"缩小"}).click();
    await expect(zoom).toContainText("100%");
    await zoom.getByRole("button",{name:"缩小"}).click();
    await zoom.getByRole("button",{name:"重置"}).click();
    await expect(zoom).toContainText("100%");
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
    await openMenu();
    await menu.getByRole("menuitem", {name:"在页面中查找"}).click();
    const search = page.getByRole("textbox", {name:"在页面中查找"});
    await search.fill("test case");
    await expect(page.locator(".mc-browser-find")).toContainText(/1\s*\/\s*2/);
    const findMetrics = await page.locator(".mc-browser-find").evaluate(node => [...node.querySelectorAll("button,input")].map(el => {
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
      return [el.ariaLabel,r.x,r.y,r.width,r.height,hit?.tagName,hit?.getAttribute("class"),hit?.closest("button")?.ariaLabel,el.contains(hit)];
    }));
    expect(findMetrics).toHaveLength(4);
    expect(findMetrics.every(row => row.at(-1) === true)).toBe(true);
    const findBar = page.locator(".mc-browser-find");
    await expect(banner).toBeVisible();
    const bannerBox = (await banner.boundingBox())!;
    const findBox = (await findBar.boundingBox())!;
    expect(bannerBox.y).toBeGreaterThanOrEqual(findBox.y + findBox.height);
    await screenshot(page,info,"browser-find-after");
    await findBar.getByRole("button", { name: "下一个匹配项" }).click();
    await expect(findBar).toContainText(/2\s*\/\s*2/);
    await findBar.getByRole("button", { name: "上一个匹配项" }).click();
    await expect(findBar).toContainText(/1\s*\/\s*2/);
    await findBar.getByRole("button", { name: "关闭" }).click();
    await expect(search).toBeHidden();
    await openMenu();
    await menu.getByRole("menuitem", { name: "在页面中查找" }).click();
    await search.fill("test case");
    await expect(findBar).toContainText(/1\s*\/\s*2/);
    await search.press("Enter");
    await expect(page.locator(".mc-browser-find")).toContainText(/2\s*\/\s*2/);
    await search.press("Shift+Enter");
    await search.press("Escape");
    await expect(search).toBeHidden();

    // 49173 853387.ey and 182679.lwCJ.y use a separate browser layout.
    // A fresh zoom after closing Find also checks that the banner tracks the
    // resized guest surface rather than its previous offset under the bar.
    await openMenu();
    await zoom.getByRole("button", { name: "放大" }).click();
    await expect(zoom).toContainText("110%");
    await page.keyboard.press("Escape");
    await banner.hover();
    const percent = banner.locator(".mc-browser-zoom-banner-value");
    const decrease = banner.getByRole("button", { name: "缩小", exact: true });
    const increase = banner.getByRole("button", { name: "放大", exact: true });
    const reset = banner.getByRole("button", { name: "重置", exact: true });
    await expect(percent).toHaveText("110%");
    await expect(reset).toBeEnabled();
    await expect(decrease.locator("svg")).toHaveAttribute("data-source-icon", "minus-sm-light-16");
    await expect(increase.locator("svg")).toHaveAttribute("data-source-icon", "plus-md-light-16");
    await expect(reset.locator("svg")).toHaveCount(0);
    const measureBanner = () => banner.evaluate(node => {
      const box = node.getBoundingClientRect();
      const surface = node.closest(".mc-browser-surface")!.getBoundingClientRect();
      const value = node.querySelector(".mc-browser-zoom-banner-value")!.getBoundingClientRect();
      const buttons = [...node.querySelectorAll("button")];
      const [out, plus, restore] = buttons.map(el => el.getBoundingClientRect());
      return {
        offset: [box.top - surface.top, surface.right - box.right],
        radius: getComputedStyle(node).borderRadius,
        height: box.height,
        valueWidth: value.width,
        steps: [out.width, out.height, plus.width, plus.height],
        gaps: [out.left - value.right, plus.left - out.right, restore.left - plus.right],
        hits: buttons.map(el => {
          const r = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        }),
      };
    });
    const zoomLayout = await measureBanner();
    expect(zoomLayout).toEqual({
      offset: [12, 12], radius: "12px", height: 50, valueWidth: 40, steps: [32, 32, 32, 32],
      gaps: [12, 1, 8], hits: [true, true, true],
    });
    await screenshot(page, info, "browser-zoom-banner");
    await decrease.click();
    await expect(percent).toHaveText("100%");
    await expect(reset).toBeDisabled();
    await decrease.click();
    await expect(percent).toHaveText("90%");
    await expect(reset).toBeEnabled();
    expect(await measureBanner()).toEqual(zoomLayout);
    await increase.click();
    await expect(percent).toHaveText("100%");
    await increase.click();
    await expect(percent).toHaveText("110%");
    await reset.click();
    await expect(percent).toHaveText("100%");
    await expect(reset).toBeDisabled();
    // 853387.eT holds the same banner if the two-second timer expires
    // under the pointer. Only leaving it should dismiss it at this point.
    expect(await banner.evaluate(async node => {
      await new Promise(resolve => window.setTimeout(resolve, 2100));
      return node.isConnected && node.matches(":hover");
    })).toBe(true);
    await more.hover();
    await expect(banner).toHaveCount(0, { timeout: 1000 });
    await openMenu();
    await menu.getByRole("menuitem",{name:"设备工具栏"}).hover();
    await page.getByRole("menuitem",{name:"显示设备工具栏"}).click();
    const viewport = page.getByRole("group",{name:"设备工具栏"});
    await expect(viewport).toBeVisible();
    const width = viewport.getByRole("spinbutton",{name:"视口宽度"});
    const height = viewport.getByRole("spinbutton",{name:"视口高度"});
    await width.fill("420");
    await width.press("Enter");
    await height.fill("620");
    await height.press("Enter");
    await viewport.getByRole("button",{name:"旋转视口"}).click();
    await expect(width).toHaveValue("620");
    await expect(height).toHaveValue("420");
    await screenshot(page,info,"browser-device");
    await viewport.getByRole("button",{name:"退出设备工具栏模式"}).click();
    await expect(viewport).toBeHidden();
    await expect(guest.getByRole("textbox",{name:"Draft"})).toHaveValue("still editing");
    await writeFile(info.outputPath("panel.json"), JSON.stringify({ labels, hits:fixture.hits, findMetrics, bannerBox, findBox, zoomLayout }));
  } finally {
    await fixture.close();
  }
});

test("device toolbar presets, limits, drag handles and new tab preferences affect only their intended page", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  try {
    const guest = await fixture.start();
    const toolbar = page.getByRole("group", { name: "设备工具栏" });
    await options(page, "显示设备工具栏", "设备工具栏");
    const width = toolbar.getByRole("spinbutton", { name: "视口宽度" });
    const height = toolbar.getByRole("spinbutton", { name: "视口高度" });
    const preset = toolbar.getByRole("combobox", { name: "设备视口" });
    const zoom = toolbar.getByRole("combobox", { name: "浏览器缩放" });
    // Codex 49173, webview 182679/H4DP. Check the complete named preset list.
    const presets = [
      ["4k", 2560, 1440], ["laptop-l", 1440, 900], ["laptop", 1024, 768],
      ["surface-pro-7", 912, 1368], ["ipad-air", 820, 1180], ["ipad-mini", 768, 1024],
      ["surface-duo", 540, 720], ["iphone-15-pro-max", 430, 932], ["pixel-8", 412, 915],
      ["iphone-15-pro", 393, 852], ["samsung-galaxy-s24-ultra", 384, 824], ["iphone-se", 375, 667],
    ] as const;
    await expect(width).toHaveValue("390");
    await expect(height).toHaveValue("844");
    await expect(preset.locator("option")).toHaveCount(1 + presets.length);
    for (const [id, w, h] of presets) {
      await preset.selectOption(id);
      await expect(width).toHaveValue(String(w));
      await expect(height).toHaveValue(String(h));
      await expect(page.locator(".mc-browser-device-handles")).toBeHidden();
    }
    await toolbar.getByRole("button", { name: "旋转视口" }).click();
    await expect(preset).toHaveValue("iphone-se");
    await expect(width).toHaveValue("667");
    await expect(height).toHaveValue("375");
    await width.fill("1");
    await width.press("Enter");
    await expect(width).toHaveValue("240");
    await expect(preset).toHaveValue("responsive");
    await height.fill("5000");
    await height.press("Enter");
    await expect(height).toHaveValue("4096");
    await width.fill("320");
    await width.press("Enter");
    await height.fill("480");
    await height.press("Enter");
    await zoom.selectOption("125");
    await expect(zoom).toHaveValue("125");
    await expect(page.locator(".mc-browser-zoom-banner")).toBeHidden();
    await zoom.selectOption("100");
    await expect(zoom).toHaveValue("100");
    const changes = [
      ["从左边缘调整设备视口大小", -5, 0], ["从右边缘调整设备视口大小", 5, 0], ["从底部边缘调整设备视口大小", 0, 5],
      ["从左下角调整设备视口大小", -5, 5], ["从右下角调整设备视口大小", 5, 5],
    ] as const;
    for (const [name, dx, dy] of changes) {
      const w = Number(await width.inputValue()), h = Number(await height.inputValue());
      const handle = button(page, name);
      await handle.hover({ timeout: 6000 });
      const rect = (await handle.boundingBox())!;
      await page.mouse.down();
      try {
        await page.mouse.move(rect.x + rect.width / 2 + dx, rect.y + rect.height / 2 + dy);
      } finally { await page.mouse.up(); }
      await expect(width).toHaveValue(String(w + 2 * Math.abs(dx)));
      await expect(height).toHaveValue(String(h + dy));
    }
    await screenshot(page, info, "browser-device-resized");
    await options(page, "隐藏设备工具栏", "设备工具栏");
    await expect(toolbar).toBeHidden();
    const preference = () => page.evaluate(async () =>
      (await (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.getSettings({ url: "" })).deviceToolbarAlwaysOnNewTabs);
    const changePreference = async (enabled: boolean) => {
      await button(page, "浏览器选项").click();
      await page.getByRole("menuitem", { name: "设备工具栏", exact: true }).hover();
      const check = page.getByRole("menuitemcheckbox", { name: "始终在新标签页中显示" });
      await expect(check).toHaveAttribute("aria-checked", String(!enabled));
      await check.click();
      await expect.poll(preference).toBe(enabled);
    };
    await changePreference(true);
    await expect(toolbar).toBeHidden();
    await page.keyboard.press("ControlOrMeta+t");
    await fixture.navigate("/device");
    await expect(toolbar).toBeVisible();
    await changePreference(false);
    await expect(toolbar).toBeVisible();
    await page.getByRole("tab", { name: /Permission fixture/ }).click();
    await expect(toolbar).toBeHidden();
    await expect(guest).toHaveURL(fixture.origin + "/");
    await writeFile(info.outputPath("device.json"), JSON.stringify({ presets, changes, hits: fixture.hits }));
  } finally { await fixture.close(); }
});

test("settings destinations return to the active page and clearing only history preserves site data", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  // Exercise the system-vault-unavailable state without querying the host keychain.
  const vault = await app.evaluateHandle(({ safeStorage }) => {
    const original = safeStorage.isEncryptionAvailable;
    safeStorage.isEncryptionAvailable = () => false;
    return { original };
  });
  try {
    const guest = await fixture.start();
    await fixture.navigate("/settings");
    await expect(guest).toHaveTitle("Document /settings");
    await guest.evaluate(() => { document.cookie = "fixture=present; Path=/"; });
    const summary = () => page.evaluate(() =>
      (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.getBrowsingDataSummary("allTime"));
    await expect.poll(summary).toMatchObject({ history: { siteCount: 1 }, siteData: { siteCount: 1 } });
    const general = page.locator(".settings-browser-settings");
    for (const [item, section] of [["历史记录", "浏览历史记录"], ["下载", "下载历史记录"], ["密码管理器", "密码管理器"], ["联系信息", "联系信息"]]) {
      const personal = item === "密码管理器" || item === "联系信息";
      await options(page, item, personal ? "密码和自动填充" : undefined);
      const target = page.locator('[data-settings-panel="browser"]').getByRole("region", { name: section, exact: true });
      await expect(target).toBeVisible();
      if (!personal) {
        await expect(target.getByRole("heading", { name: section, exact: true })).toBeVisible();
        await expect(target.getByRole("textbox", { name: "搜索" + section })).toBeVisible();
        const toolbar = page.locator(".settings-history-toolbar");
        await expect(toolbar.locator('[aria-current="page"]')).toHaveText(section);
        await expect(toolbar.getByRole("button", { name: "返回" })).toBeEnabled();
        await expect(toolbar.getByRole("button", { name: "前进" })).toBeDisabled();
      }
      if (item === "历史记录") await expect(target).toContainText("Document /settings");
      if (personal) await expect(target).toContainText("操作系统安全存储不可用");
      await page.keyboard.press("Escape");
      await expect(general).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(general).toBeHidden();
      await expect(address(page)).toBeVisible();
      await expect(guest).toHaveURL(fixture.origin + "/settings");
    }
    await options(page, "浏览器设置");
    await expect(general).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(general).toBeHidden();
    const dialog = page.getByRole("dialog", { name: "清除浏览数据" });
    // Hold only the fixture session's cache size read. The real settings summary
    // and clear dialog must remain single even after the menu unmounts.
    const cache = await app.evaluateHandle(({ webContents }, url) => {
      const session = webContents.getAllWebContents().find(view => view.getURL() === url)!.session;
      const read = session.getCacheSize;
      let release!: () => void;
      const waiting = new Promise<void>(resolve => { release = resolve; });
      let count = 0;
      session.getCacheSize = async () => {
        count++;
        await waiting;
        return read.call(session);
      };
      return { count: () => count, release() { session.getCacheSize = read; release(); } };
    }, guest.url());
    try {
      await options(page, "清除浏览数据");
      await expect.poll(() => cache.evaluate(gate => gate.count())).toBe(1);
      await button(page, "浏览器选项").click();
      const clear = page.getByRole("menuitem", { name: "清除浏览数据" });
      await expect(clear).toBeDisabled();
      await expect(dialog).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(clear).toBeHidden();
      expect(await cache.evaluate(gate => gate.count())).toBe(1);
    } finally {
      await cache.evaluate(gate => gate.release());
      await cache.dispose();
    }
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveCount(1);
    await expect(dialog.getByRole("checkbox")).toHaveCount(6);
    await expect(dialog.getByRole("checkbox", { name: /自动填充表单数据/ })).toBeDisabled();
    const remove = dialog.getByRole("button", { name: "删除数据" });
    for (const range of ["过去 1 小时", "过去 24 小时", "过去 7 天", "过去 4 周", "所有时间"]) {
      const option = dialog.getByRole("button", { name: range, exact: true });
      await option.click({ timeout: 7000 });
      await expect(option).toHaveAttribute("aria-pressed", "true");
      await expect(dialog.getByRole("group", { name: "数据类型" })).not.toHaveAttribute("aria-busy", "true");
    }
    await screenshot(page, info, "browser-clear-data");
    await dialog.getByRole("button", { name: "取消" }).click();
    await expect(dialog).toBeHidden();
    await options(page, "清除浏览数据");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    const before = await summary();
    expect(before).toMatchObject({ history: { siteCount: 1 }, siteData: { siteCount: 1 } });
    await options(page, "清除浏览数据");
    await dialog.getByRole("button", { name: "所有时间" }).click();
    for (const label of [/Cookie/, /缓存的图片和文件/, /下载历史记录/, /浏览历史/]) {
      await dialog.getByRole("checkbox", { name: label }).uncheck();
    }
    await expect(remove).toBeDisabled();
    await dialog.getByRole("checkbox", { name: /浏览历史/ }).check();
    await remove.click();
    await expect(dialog).toBeHidden();
    await expect.poll(summary).toMatchObject({ history: { siteCount: 0 }, siteData: { siteCount: 1 } });
    expect(await guest.evaluate(() => document.cookie)).toContain("fixture=present");
    await writeFile(info.outputPath("settings.json"), JSON.stringify({ before, after: await summary(), hits: fixture.hits }));
  } finally {
    try {
      await app.evaluate(({ safeStorage }, state) => { safeStorage.isEncryptionAvailable = state.original; }, vault);
      await vault.dispose();
    } finally { await fixture.close(); }
  }
});

test("address edits, history, reload, stop and retry preserve the same native tab", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  try {
    const guest = await fixture.start();
    const { origin, navigate, hits } = fixture;
    const back = button(page, "返回");
    const forward = button(page, "前进");
    const reload = button(page, "重新加载页面");
    await expect(back).toBeDisabled();
    await expect(forward).toBeDisabled();
    await expect(reload).toBeEnabled();
    const edit = address(page);
    await page.keyboard.press("ControlOrMeta+l");
    await expect(edit).toBeFocused();
    await expect(edit).toHaveValue(origin + "/");
    await edit.fill(origin + "/discard");
    await edit.press("Escape");
    await expect(edit).not.toHaveValue(/discard/);
    expect(hits).not.toContain("/discard");
    for (const path of ["/first", "/second"]) {
      await navigate(path);
      await expect(guest).toHaveURL(origin + path);
      await expect(page.getByRole("tab", { name: "Document " + path })).toBeVisible();
    }
    await expect(back).toBeEnabled();
    await expect(forward).toBeDisabled();
    const backMenu = page.getByRole("menu", { name: "返回", exact: true });
    const forwardMenu = page.getByRole("menu", { name: "前进", exact: true });
    const openBack = async (drag: boolean) => {
      const point = (await back.boundingBox())!;
      const x = point.x + point.width / 2;
      const y = point.y + point.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      try {
        if (drag) await page.mouse.move(x, y + 9);
        await expect(backMenu).toBeVisible();
      } finally {
        await page.mouse.up();
      }
      await expect(backMenu.getByRole("menuitem")).toHaveText(["Document /first", "Permission fixture"]);
    };
    await openBack(false);
    await screenshot(page, info, "browser-history-back");
    await page.keyboard.press("Escape");
    await expect(backMenu).toBeHidden();
    await expect(guest).toHaveURL(origin + "/second");
    await openBack(true);
    await backMenu.getByRole("menuitem", { name: "Permission fixture" }).click();
    await expect(guest).toHaveURL(origin + "/");
    await expect(back).toBeDisabled();
    await forward.click({ button: "right" });
    const forwardEntries = forwardMenu.getByRole("menuitem");
    await expect(forwardEntries).toHaveText(["Document /first", "Document /second"]);
    await page.keyboard.press("Escape");
    await expect(forwardMenu).toBeHidden();
    await expect(guest).toHaveURL(origin + "/");
    await forward.press("ArrowDown");
    await expect(forwardEntries.first()).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(forwardEntries.last()).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(guest).toHaveURL(origin + "/second");
    await expect(forward).toBeDisabled();
    await back.click();
    await expect(guest).toHaveURL(origin + "/first");
    await expect(forward).toBeEnabled();
    await forward.click();
    await expect(guest).toHaveURL(origin + "/second");
    await expect(reload).toBeEnabled();
    const loads = () => hits.filter(item => item === "/second").length;
    const before = loads();
    await reload.click();
    await expect.poll(loads).toBe(before + 1);
    await expect(reload).toBeEnabled();
    await expect(guest).toHaveTitle("Document /second");
    await reload.click({ modifiers: ["Shift"] });
    await expect.poll(loads).toBe(before + 2);
    await expect(reload).toBeEnabled();
    await expect(guest).toHaveTitle("Document /second");
    expect(fixture.reloadCacheControls.slice(-2)).toEqual(["max-age=0", "no-cache"]);
    await navigate("/slow");
    await expect.poll(() => hits.includes("/slow")).toBe(true);
    await expect(button(page, "停止加载")).toBeVisible();
    await screenshot(page, info, "browser-stop");
    await button(page, "停止加载").click();
    await expect(reload).toBeEnabled();
    await navigate("/unavailable");
    const retry = button(page, "重试恢复");
    await expect(retry).toBeVisible({ timeout: 15_000 });
    await screenshot(page, info, "browser-load-error");
    fixture.recover();
    await retry.click();
    await expect(guest).toHaveURL(origin + "/unavailable");
    await expect(guest).toHaveTitle("Document /unavailable");
    await expect(retry).toBeHidden();
    await expect(page.getByRole("tab", { name: "Document /unavailable" })).toBeVisible();
    await writeFile(info.outputPath("recovery.json"), JSON.stringify({ hits, reloadCacheControls: fixture.reloadCacheControls }, null, 2));
  } finally {
    await fixture.close();
  }
});

test("modified navigation copies the native history next to its opener and Shift selects the copy", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  const { origin, navigate } = fixture;
  try {
    const guest = await fixture.start();
    for (const path of ["/first", "/second"]) {
      await navigate(path);
      await expect(guest).toHaveURL(origin + path);
      await expect(page.getByRole("tab", { name: "Document " + path })).toBeVisible();
    }
    const tabs = page.getByRole("tab").filter({ hasText: /Document \/|Permission fixture/ });
    const inspect = () => app.evaluate(({ webContents }, prefix) => webContents.getAllWebContents()
      .filter(w => w.getURL().startsWith(prefix + "/")).sort((a, b) => a.id - b.id)
      .map(w => [new URL(w.getURL()).pathname, w.navigationHistory.getActiveIndex(), w.navigationHistory.length()]), origin);
    const steps: unknown[] = [];
    const state = async (titles: string[], selected: number, expected: (string | number)[][]) => {
      await expect(tabs).toHaveText(titles);
      await expect(tabs.nth(selected)).toHaveAttribute("aria-selected", "true");
      await expect.poll(inspect).toEqual(expected);
      await expect(guest).toHaveURL(origin + "/second");
      steps.push({ titles, selected, history: await inspect() });
    };
    const first = "Document /first", second = "Document /second", root = "Permission fixture";
    const a = ["/", 0, 3], b = ["/first", 1, 3], c = ["/second", 2, 3];
    await button(page, "返回").click({ modifiers: ["ControlOrMeta"] });
    await state([second, first], 0, [c, b]);
    await tabs.nth(1).click();
    await expect(button(page, "前进")).toBeEnabled();
    await button(page, "返回").click({ button: "middle" });
    await state([second, first, root], 1, [c, b, a]);
    await button(page, "前进").click({ modifiers: ["ControlOrMeta", "Shift"] });
    await state([second, first, second, root], 2, [c, b, a, c]);
    await screenshot(page, info, "cloned-history");
    await writeFile(info.outputPath("cloned-history.json"), JSON.stringify(steps, null, 2));
  } finally { await fixture.close(); }
});

test("dragging a browser page off the tab row can be cancelled or moved and returned", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  try {
    const guest = await fixture.start();
    await fixture.navigate("/drag");
    const draft = guest.getByRole("textbox", { name: "Draft" });
    await draft.fill("survives dragging");
    const tab = page.getByRole("tab", { name: /Document \/drag/ });
    const preview = page.locator("[data-app-shell-tab-drag-preview]");
    const thumbnail = preview.locator("[data-app-shell-tab-drag-thumbnail]");
    const begin = async () => {
      await tab.hover();
      const box = (await tab.boundingBox())!;
      await page.mouse.down();
      // Leave the 28px row on the first move, before the strip has capture.
      await page.mouse.move(box.x - 120, box.y + 144);
      await page.mouse.move(box.x - 180, box.y + 196);
    };
    const windows = app.windows().length;
    await begin();
    await expect(preview).toHaveAttribute("inert", "");
    await expect(preview).toHaveAttribute("aria-hidden", "true");
    await expect(thumbnail).toBeVisible();
    await expect(thumbnail).toContainText("松开，然后在新窗口中打开");
    await expect(thumbnail).toHaveCSS("width", "320px");
    await expect(thumbnail).toHaveCSS("height", "240px");
    await expect.poll(() => thumbnail.evaluate(node => {
      const src = node.querySelector("img")?.src;
      return Boolean(src?.startsWith("data:image/") &&
        src === document.querySelector<HTMLImageElement>(".mc-browser-occluded-snapshot")?.src);
    })).toBe(true);
    await expect(preview.locator("button, [role=tab]")).toHaveCount(0);
    const box = (await tab.boundingBox())!;
    await page.mouse.move(box.x + 60, box.y + 12);
    await expect(thumbnail).toBeHidden();
    await expect(preview).toHaveAttribute("data-target", "strip");
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await settle(page);
    await expect(preview).toHaveCount(0);
    await expect(page.locator("[data-dragging-browser-tab]")).toHaveCount(0);
    await expect(tab).toHaveAttribute("aria-selected", "true");
    expect(app.windows()).toHaveLength(windows);
    await begin();
    await expect(thumbnail.locator("img")).toHaveCount(1);
    await screenshot(page, info, "drag-before-drop");
    const [detached] = await Promise.all([app.waitForEvent("window"), page.mouse.up()]);
    const restore = detached.getByRole("button", { name: "还原到主窗口", exact: true });
    await expect(restore).toBeEnabled({ timeout: 15_000 });
    await expect(preview).toHaveCount(0);
    await expect(tab).toHaveCount(0);
    await expect(draft).toHaveValue("survives dragging");
    await screenshot(detached, info, "drag-detached");
    await restore.click();
    await expect.poll(() => detached.isClosed(), { timeout: 15_000 }).toBe(true);
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(draft).toHaveValue("survives dragging");
    expect(fixture.hits.filter(route => route === "/drag")).toHaveLength(1);
  } finally {
    await fixture.close();
  }
});

test("the native drag card follows the pointer without taking focus and closes on re-entry", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  try {
    await fixture.start();
    // The fixture suppresses show/showInactive on every window. Exercise the
    // visible-owner branch without displaying a window or reading the OS cursor.
    const owner = await app.browserWindow(page);
    const visible = await owner.evaluateHandle(win => {
      const previous = win.isVisible;
      win.isVisible = () => true;
      return () => { win.isVisible = previous; };
    });
    const cursor = await app.evaluateHandle(({ screen }) => {
      const previous = screen.getCursorScreenPoint;
      const point = { x: -15_000, y: -15_000 };
      screen.getCursorScreenPoint = () => point;
      return { point, dispose: () => { screen.getCursorScreenPoint = previous; } };
    });
    try {
      const tab = page.getByRole("tab", { name: "Permission fixture" });
      await tab.hover();
      const box = (await tab.boundingBox())!;
      const originalCount = app.windows().length;
      await page.mouse.down();
      const [native] = await Promise.all([
        app.waitForEvent("window", { timeout: 10_000 }),
        page.mouse.move(box.x - 90, box.y + 150),
      ]);
      const overlay = page.locator("[data-app-shell-tab-drag-preview]");
      await expect(overlay).toHaveCSS("opacity", "0");
      const card = await app.browserWindow(native);
      expect(await card.evaluate(win => ({
        focused: win.isFocused(), shown: win.isVisible(), size: win.getContentSize(),
        dataInUrl: decodeURIComponent(win.webContents.getURL()).includes("data:image"),
      }))).toEqual({ focused: false, shown: false, size: [320, 240], dataInUrl: false });
      const picture = await card.evaluate(async win => (await win.webContents.capturePage()).toPNG().toString("base64"));
      await mkdir(info.outputDir, { recursive: true });
      await writeFile(info.outputPath("native-drag-card.png"), Buffer.from(picture, "base64"));
      const [x, y] = await card.evaluate(win => win.getPosition());
      await cursor.evaluate(({ point }) => { point.x += 30; point.y += 20; });
      await expect.poll(() => card.evaluate(win => win.getPosition())).toEqual([x + 30, y + 20]);
      await page.mouse.move(box.x + 65, box.y + 12);
      await expect.poll(() => native.isClosed()).toBe(true);
      await expect(overlay).toHaveCSS("opacity", "1");
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await expect(overlay).toHaveCount(0);
      expect(app.windows()).toHaveLength(originalCount);
      await expect(tab).toHaveAttribute("aria-selected", "true");
    } finally {
      await cursor.evaluate(probe => probe.dispose());
      await visible.evaluate(restore => restore());
    }
  } finally {
    await fixture.close();
  }
});

test("the tab menu moves a live page to a new window and returns its unsaved form", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  const native = process.platform === "darwin" ? await installNativeContextMenuProbe(app) : null;
  try {
    const guest = await fixture.start();
    await fixture.navigate("/move");
    const draft = guest.getByRole("textbox", { name: "Draft" });
    await draft.fill("still editing");
    const tab = page.getByRole("tab", { name: /Document \/move/ });
    await tab.click({ button: "right" });
    const menu = page.getByRole("menu", { name: "标签页操作" });
    const move = menu.getByRole("menuitem", { name: "移至新窗口" });
    if (native) {
      const state = await native.waitForMenu();
      expect(state.items.find(item => item.label === "移至新窗口")).toMatchObject({ enabled: true, iconSize: { width: 16, height: 16 } });
      await writeFile(info.outputPath("move-window-menu.json"), JSON.stringify(state));
      await native.dismiss();
    } else {
      await expect(move).toBeEnabled();
      await screenshot(page, info, "move-window-menu");
      await page.keyboard.press("Escape");
    }
    await expect(menu).toBeHidden();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await tab.press("Shift+F10");
    if (native) await native.waitForMenu();
    else await expect(move).toBeVisible();
    const [detached] = await Promise.all([app.waitForEvent("window"), native ? native.choose("移至新窗口") : move.press("Enter")]);
    const restore = detached.getByRole("button", { name: "还原到主窗口", exact: true });
    await expect(restore).toBeEnabled({ timeout: 15_000 });
    await expect(tab).toHaveCount(0);
    await expect(draft).toHaveValue("still editing");
    await screenshot(detached, info, "move-window-detached");
    await restore.click();
    await expect.poll(() => detached.isClosed(), { timeout: 15_000 }).toBe(true);
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(draft).toHaveValue("still editing");
    expect(fixture.hits.filter(route => route === "/move")).toHaveLength(1);
    await screenshot(page, info, "move-window-returned");
  } finally {
    await native?.dispose();
    await fixture.close();
  }
});

test("annotation toolbar selects real guest elements and regions, suspends, cancels and keeps its draft scoped", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  try {
    const guest = await fixture.start();
    await fixture.navigate("/annotation");
    const url = fixture.origin + "/annotation";
    await expect(guest).toHaveURL(url);
    const target = guest.locator("#target");
    const picker = guest.locator("[data-minicode-picker=annotation]");
    const trigger = button(page, "提出修改要求");
    const editor = page.getByRole("region", { name: "页面批注" });
    const begin = async (advanced = false) => {
      await trigger.click({ button: advanced ? "right" : "left" });
      await expect(trigger).toHaveAttribute("aria-pressed", "true");
      await expect(picker).toBeVisible();
      await expect(editor).toBeHidden();
    };
    await expect(target).toBeVisible();
    await button(page, "浏览器选项").click();
    const menu = page.getByRole("menu", { name: "浏览器选项" });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitemcheckbox", { name: /^(批注|页内评论气泡|样式调优)$/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(page.locator(".mc-browser-occluded-snapshot")).toHaveCount(0);
    await guest.waitForLoadState("load");
    await begin();
    await guest.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    await expect(trigger).toHaveAttribute("aria-pressed", "false");
    await expect(editor).toBeHidden();
    await begin();
    await trigger.click();
    await expect(picker).toHaveCount(0);
    await begin(true);
    await guest.keyboard.down("Space");
    await expect(picker).toBeHidden();
    await target.click();
    await expect(guest.locator("output")).toHaveText("1");
    await guest.keyboard.up("Space");
    await expect(picker).toBeVisible();
    await guest.mouse.click(75, 80);
    await expect(picker).toHaveCount(0);
    await expect(editor).toContainText("Point at this");
    await expect(editor).toContainText("145 × 45 px");
    await expect(guest.locator("output")).toHaveText("1");
    const note = editor.getByRole("textbox", { name: "批注内容" });
    await note.fill("Keep this note on the original document");
    await editor.getByRole("button", { name: "调整" }).click();
    const design = page.getByRole("region", { name: "样式调优" });
    await expect(design.getByRole("textbox", { name: "目标元素选择器" })).toHaveValue("#target");
    await design.getByRole("button", { name: "关闭样式调优" }).click();
    await editor.getByRole("button", { name: "评论" }).click();
    const comments = page.getByRole("region", { name: "页内评论气泡" });
    await expect(comments.getByRole("textbox", { name: "添加评论…" })).toHaveValue("Keep this note on the original document");
    await comments.locator("summary").click();
    await comments.getByRole("button", { name: "关闭评论气泡" }).click();
    await expect(note).toHaveValue("Keep this note on the original document");
    await editor.getByRole("button", { name: "收起" }).click();
    await expect(editor).toBeHidden();
    await trigger.click({ button: "right" });
    await expect(note).toHaveValue("Keep this note on the original document");
    await screenshot(page, info, "annotation-element");
    await trigger.click();
    await fixture.navigate("/second");
    await expect(guest).toHaveURL(fixture.origin + "/second");
    await begin(true);
    await guest.mouse.move(42, 52);
    await guest.mouse.down();
    await guest.mouse.move(163, 135, { steps: 5 });
    await guest.mouse.up();
    await expect(editor).toContainText("121 × 83 px");
    await expect(note).toHaveValue("");
    await screenshot(page, info, "annotation-region");
    await trigger.click();
    await fixture.navigate("/third");
    await expect(guest).toHaveURL(fixture.origin + "/third");
    await begin();
    await page.keyboard.press("ControlOrMeta+t");
    await expect(picker).toHaveCount(0);
    await expect(trigger).toHaveCount(0);
    await page.getByRole("tab", { name: /Document .third/ }).click();
    await expect(trigger).toHaveAttribute("aria-pressed", "false");
    await expect(editor).toBeHidden();
    await writeFile(info.outputPath("actions.json"), JSON.stringify({ hits: fixture.hits, guestButtonClicks: 1, selection: [[145, 45], [121, 83]] }));
  } finally {
    await fixture.close();
  }
});

test("toolbar clicks open the anchored editor immediately and cancellation stays on the page", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  page.setDefaultTimeout(6000);
  try {
    const guest = await fixture.start();
    await fixture.navigate("/annotation");
    await expect(guest).toHaveTitle("Annotate fixture");
    await guest.waitForLoadState("load");
    const trigger = button(page, "提出修改要求");
    const manual = page.getByRole("region", { name: "页面批注" });
    const picker = guest.locator("[data-minicode-picker=annotation]");
    const snapshot = page.locator(".mc-browser-occluded-snapshot");
    const card = page.getByRole("dialog", { name: "评论" });
    const input = card.getByRole("textbox", { name: "添加评论…" });
    const adjust = card.getByRole("button", { name: "调整" });
    const note = "Remember this comment";
    const stage = page.locator(".mc-browser-native-stage");
    // The local fixture may finish loading in the middle of the sidebar
    // opening transition. Wait for that transition and the native bounds IPC.
    await settle(page);
    await page.evaluate(() => Promise.allSettled(document.getAnimations()
      .filter(animation => animation.playState === "running" && Number(animation.effect?.getComputedTiming().endTime) <= 1500)
      .map(animation => animation.finished.then(() => undefined))));
    await expect.poll(async () => {
      const bounds = await stage.boundingBox();
      const [width, height] = await guest.evaluate(() => [innerWidth, innerHeight]);
      return !!bounds && Math.floor(bounds.width) === width && Math.floor(bounds.height) === height;
    }).toBe(true);
    const before = await guest.evaluate(() => [innerWidth, innerHeight]);
    const originalFrame = await stage.boundingBox();
    const sample = async (name: string, height: number) => {
      await settle(page);
      const box = (await card.boundingBox())!;
      expect(box).toMatchObject({ width: 294, height });
      expect(await adjust.boundingBox()).toEqual({ x: box.x + 12, y: box.y + 8, width: 28, height: 28 });
      expect(await input.boundingBox()).toMatchObject({ x: box.x + 48, y: box.y + 10, width: height === 44 ? 202 : 230 });
      await page.screenshot({ path: info.outputPath("card-" + name + ".png"), clip: {
        x: box.x - 12, y: box.y - 10, width: box.width + 24, height: box.height + 20,
      } });
    };
    const verifyPicker = async () => {
      await expect(card).toHaveCount(0);
      await expect(manual).toBeHidden();
      await expect(snapshot).toHaveCount(0);
      await expect(trigger).toHaveAttribute("aria-pressed", "true");
      await expect(picker).toBeVisible();
      expect(await guest.evaluate(() => [innerWidth, innerHeight])).toEqual(before);
    };
    await trigger.click();
    await verifyPicker();
    await guest.mouse.click(75, 80);
    await expect(input).toBeFocused();
    await expect(manual).toBeHidden();
    await expect(page.getByText("高级元素信息", { exact: true })).toBeHidden();
    await expect(snapshot).toBeVisible();
    await settle(page);
    const frame = (await snapshot.boundingBox())!;
    const initial = (await card.boundingBox())!;
    // The CSS stage has fractional edges. Compare it to the pre-pick stage,
    // and compare the native guest viewport independently in device units.
    expect(await stage.boundingBox()).toEqual(originalFrame);
    expect(frame).toEqual(originalFrame);
    expect(await guest.evaluate(() => [innerWidth, innerHeight])).toEqual(before);
    expect(initial).toMatchObject({ x: Math.round(frame.x) + 100, y: Math.round(frame.y) + 58, width: 294, height: 44 });
    // Move off the selected element to compare on the white fixture background.
    await page.mouse.move(initial.x + 20, initial.y + 5);
    await page.mouse.down();
    await page.mouse.move(initial.x + 128, initial.y + 137, { steps: 5 });
    await page.mouse.up();
    await page.mouse.move(15, 170);
    for (const mode of ["light", "dark"]) {
      await page.evaluate(mode => (window as any).__zustandStore.getState().setThemeMode(mode), mode);
      await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
      await input.fill("");
      await sample(mode + "-picked", 44);
      await input.fill(note + "\nSecond line");
      await sample(mode + "-picked-lines", 108);
      await input.fill(note);
      await sample(mode + "-picked-note", 44);
    }
    await adjust.hover();
    await sample("dark-picked-hover", 44);
    await adjust.click();
    // The full selector editor above remains in the advanced annotation flow.
    // A normal pick uses 49173 nFeD.s and cannot retarget another selector.
    const editor = await liveEditor(app, page, guest);
    await expect(editor.locator(".mc-tweak-target")).toHaveText("<button>");
    await expect(editor.getByRole("textbox", { name: "文本", exact: true })).toHaveValue("Point at this");
    await expect(editor.getByRole("spinbutton", { name: "宽度", exact: true })).toHaveValue("145");
    await editor.getByRole("button", { name: "调整" }).click();
    await expect.poll(() => editorViews(app).length).toBe(0);
    await expect(input).toHaveValue(note);
    const backdrop = page.locator(".mc-browser-comment-backdrop");
    const cover = (await backdrop.boundingBox())!;
    expect(cover.x).toBe(frame.x);
    expect(cover.y).toBe(frame.y);
    expect(cover.width).toBeGreaterThanOrEqual(frame.width - 8);
    expect(cover.height).toBeGreaterThanOrEqual(frame.height - 8);
    const outside = () => page.mouse.click(cover.x + 65, cover.y + 80);
    const beforeShake = (await card.boundingBox())!;
    await card.evaluate(element => {
      // Capture the animation at its start even when the hidden window is
      // backgrounded between the Escape dispatch and the next test step.
      element.addEventListener("animationstart", () => {
        const animation = element.getAnimations().find(item => item instanceof CSSAnimation && item.animationName === "mc-browser-comment-shake");
        if (animation) { animation.pause(); animation.currentTime = 360; }
      }, { once: true });
    });
    await input.press("Escape");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(note);
    await expect.poll(() => card.evaluate(el => el.getAnimations().some(a => a.currentTime === 360))).toBe(true);
    const shake = await card.evaluate(el => {
      const animation = el.getAnimations().find(a => a.currentTime === 360);
      if (!animation) return null;
      const effect = animation.effect as KeyframeEffect;
      return { duration: effect.getTiming().duration, frames: effect.getKeyframes().map(key => [key.offset, key.transform]) };
    });
    expect(shake?.duration).toBe(900);
    expect(shake?.frames.map(key => key[0])).toEqual([0, .12, .26, .4, .54, .68, .82, 1]);
    await page.mouse.move(15, 170);
    await page.screenshot({ path: info.outputPath("card-protected.png"), clip: {
      x: beforeShake.x - 32, y: beforeShake.y - 20, width: beforeShake.width + 64, height: beforeShake.height + 40,
    } });
    await card.evaluate(el => el.getAnimations().forEach(animation => animation.finish()));
    await expect.poll(() => card.boundingBox()).toEqual(beforeShake);
    await input.fill("Edited while protected");
    await outside();
    await expect(input).toHaveValue("Edited while protected");
    await expect(input).toBeFocused();
    await expect(guest.locator("output")).toHaveText("0");
    await outside();
    await verifyPicker();
    await guest.mouse.click(75, 80);
    await expect(input).toBeFocused();
    await outside();
    await verifyPicker();
    await guest.mouse.move(42, 52);
    await guest.mouse.down();
    await guest.mouse.move(163, 135, { steps: 5 });
    await guest.mouse.up();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("");
    await expect(adjust).toHaveCount(0);
    await input.press("Escape");
    await verifyPicker();
    await guest.mouse.click(75, 80);
    await input.fill(note);
    await input.press("Enter");
    await verifyPicker();
    const marker = () => guest.evaluate(() => document.elementFromPoint(86, 67)?.hasAttribute("data-minicode-browser-annotation-root"));
    await expect.poll(marker).toBe(true);
    await guest.mouse.click(86, 67);
    await expect(input).toHaveValue(note);
    await input.fill("Unsaved change");
    await card.getByRole("button", { name: "取消" }).click();
    await verifyPicker();
    await expect.poll(marker).toBe(true);
    await guest.mouse.click(86, 67);
    await expect(input).toHaveValue(note);
    await card.getByRole("button", { name: "删除" }).click();
    await verifyPicker();
    await expect.poll(marker).toBe(false);
    await guest.keyboard.press("Escape");
    await expect(trigger).toHaveAttribute("aria-pressed", "false");
    await expect(manual).toBeHidden();
    await expect(guest.locator("output")).toHaveText("0");
    await writeFile(info.outputPath("actions.json"), JSON.stringify({ before, originalFrame, frame, initial, cover, beforeShake, shake }));
  } finally {
    await fixture.close();
  }
});

test("browser comment cards follow the native target, move, expand, keep selections and obey keyboard submit", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  page.setDefaultTimeout(6000);
  try {
    const guest = await fixture.start();
    await fixture.navigate("/annotation");
    await expect(guest).toHaveTitle("Annotate fixture");
    const picker = guest.locator("[data-minicode-picker=annotation]");
    const note = "Remember this comment";
    const editor = page.getByRole("region", { name: "页面批注" });
    const comments = page.getByRole("region", { name: "页内评论气泡" });
    const card = comments.getByRole("dialog", { name: "评论" });
    const input = card.getByRole("textbox", { name: "添加评论…" });
    const submit = card.getByRole("button", { name: "评论", exact: true });
    const stage = page.locator(".mc-browser-native-stage");
    const snapshot = stage.locator(".mc-browser-occluded-snapshot");
    const samples: Record<string, unknown> = {};
    const sample = async (theme: string, name: string, height: number) => {
      await settle(page);
      await expect(snapshot).toBeVisible();
      await expect(card).toHaveCSS("border-radius", "22px");
      await card.evaluate(node => Promise.allSettled(node.getAnimations({ subtree: true })
        .filter(anim => Number.isFinite(anim.effect?.getComputedTiming().endTime)).map(anim => anim.finished.then(() => undefined))));
      await expect(input).toHaveCSS("font-size", "13px");
      await expect(input).toHaveCSS("box-shadow", "none");
      await expect(input).toHaveCSS("color", theme === "light" ? "rgb(26, 28, 31)" : "rgb(223, 223, 223)");
      const box = (await card.boundingBox())!;
      const target = (await submit.boundingBox())!;
      expect(box).toMatchObject({ width: 294, height });
      expect(target).toEqual({ x: box.x + 258, y: box.y + height - 36, width: 28, height: 28 });
      const text = (await input.boundingBox())!;
      const data = await card.evaluate(node => [...node.querySelectorAll("textarea,button,[role=listitem],code")].map(el => {
        const style = getComputedStyle(el);
        const { x, y, width, height } = el.getBoundingClientRect();
        return { tag: el.tagName, label: el.ariaLabel, color: style.color, background: style.backgroundColor,
          font: style.font, weight: style.fontWeight, radius: style.borderRadius, x, y, width, height };
      }));
      const key = theme + "-" + name;
      samples[key] = { box, text, target, data };
      await page.screenshot({ path: info.outputPath("card-" + key + ".png"), clip: {
        x: box.x - 12, y: box.y - 10, width: box.width + 24, height: box.height + 20,
      } });
      return box;
    };
    await button(page, "提出修改要求").click({ button: "right" });
    await expect(picker).toBeVisible();
    await guest.waitForLoadState("load");
    await expect(guest.locator("#target")).toBeVisible();
    await settle(guest);
    await page.evaluate(() => Promise.allSettled(document.getAnimations()
      .filter(animation => animation.playState === "running" && Number(animation.effect?.getComputedTiming().endTime) <= 1500)
      .map(animation => animation.finished.then(() => undefined))));
    await expect.poll(async () => {
      const bounds = await stage.boundingBox();
      const [width, height] = await guest.evaluate(() => [innerWidth, innerHeight]);
      return !!bounds && Math.floor(bounds.width) === width && Math.floor(bounds.height) === height;
    }).toBe(true);
    const initialHeight = await guest.evaluate(() => innerHeight);
    await guest.mouse.click(75, 80);
    const commentEntry = editor.getByRole("button", { name: "评论", exact: true });
    await expect(commentEntry).toBeVisible();
    await expect(page.locator(".mc-tip-bubble")).toHaveCount(0);
    const live = await guest.evaluate(() => ({ state: document.readyState, viewport: [innerWidth, innerHeight],
      target: document.elementFromPoint(75, 80)?.id, visibility: document.visibilityState }));
    expect(live).toMatchObject({ state: "complete", target: "target", visibility: "visible" });
    await commentEntry.click();
    await expect(input).toBeFocused();
    await expect(snapshot).toBeVisible();
    await settle(page);
    const bounds = (await snapshot.boundingBox())!;
    expect(bounds.x).toBe((await stage.boundingBox())!.x);
    const at = (await card.boundingBox())!;
    expect(at.x).toBe(Math.round(bounds.x + 100));
    expect(at.y).toBe(Math.round(bounds.y) + Math.round(80 * bounds.height / initialHeight) - 22);
    await screenshot(page, info, "card-position");
    // Compare both themes against the same blank area of the guest.
    await page.mouse.move(at.x + 24, at.y + 4);
    await page.mouse.down();
    await page.mouse.move(at.x + 154, at.y + 166, { steps: 4 });
    await page.mouse.up();
    await expect.poll(() => card.boundingBox()).toMatchObject({ x: at.x + 130, y: at.y + 162 });
    await page.mouse.move(16, 170);

    const themes = ["light", "dark"] as const;
    const theme = async (value: typeof themes[number]) => {
      await page.evaluate(mode => (window as any).__zustandStore.getState().setThemeMode(mode), value);
      await expect(page.locator("html")).toHaveAttribute("data-theme", value);
    };
    for (const mode of themes) {
      await theme(mode);
      await input.fill("");
      await expect(submit).toBeDisabled();
      await sample(mode, "empty", 44);
      await input.fill(note);
      await expect(submit).toBeEnabled();
      await sample(mode, "note", 44);
      await input.press("End");
      await input.press("Shift+Enter");
      await input.pressSequentially("Second line");
      await expect(input).toHaveValue(note + "\nSecond line");
      await sample(mode, "lines", 108);
      await input.fill(note);
      const icon = submit.locator("path");
      const original = await icon.getAttribute("d");
      await page.keyboard.down("ControlOrMeta");
      try {
        await expect(icon).not.toHaveAttribute("d", original!);
        await sample(mode, "modified", 44);
      } finally {
        await page.keyboard.up("ControlOrMeta");
      }
      await expect(icon).toHaveAttribute("d", original!);
    }
    const before = (await card.boundingBox())!;
    await page.mouse.move(before.x + 24, before.y + 4);
    await page.mouse.down();
    await page.mouse.move(before.x + 28, before.y + 4);
    expect(await card.boundingBox()).toEqual(before);
    await page.mouse.move(before.x + 94, before.y + 44, { steps: 6 });
    await page.mouse.up();
    await expect.poll(() => card.boundingBox()).toMatchObject({ x: before.x + 70, y: before.y + 40 });
    await comments.locator("summary").click();
    await comments.getByRole("button", { name: "追加区域" }).click();
    await expect(picker).toBeVisible();
    await expect(snapshot).toHaveCount(0);
    await expect.poll(() => guest.evaluate(() => document.elementFromPoint(80, 55)?.getAttribute("data-minicode-picker")))
      .toBe("annotation");
    await guest.mouse.move(80, 55);
    await guest.mouse.down();
    await guest.mouse.move(201, 138, { steps: 5 });
    await guest.mouse.up();
    await expect(picker).toHaveCount(0);
    const selection = card.getByRole("list", { name: "已选项目" });
    await expect(selection.getByRole("listitem")).toHaveCount(2);
    await expect(input).toHaveValue(note);
    await comments.locator("summary").click();
    await page.mouse.move(32, 230);
    for (const mode of themes) {
      await theme(mode);
      await sample(mode, "multi", 76);
    }
    await selection.getByRole("button", { name: "从注释中移除 Point at this" }).click();
    await expect(selection).toBeHidden();
    await expect(input).toHaveValue(note);
    await comments.locator("summary").click();
    const preview = comments.getByRole("img", { name: "区域截图预览" });
    await expect(preview).toHaveCount(0);
    await comments.getByRole("button", { name: "重新截图" }).click();
    await expect(preview).toBeVisible();
    const scale = await guest.evaluate(() => window.devicePixelRatio);
    const dimensions = () => preview.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight]);
    await expect.poll(dimensions, { message: `Retaken 121×83 area with 12px padding on each side at DPR ${scale}` })
      .toEqual([Math.round((121 + 24) * scale), Math.round((83 + 24) * scale)]);
    const retake = { scale, dimensions: await dimensions() };
    await input.press("Enter");
    await expect(comments.locator("[data-saved-comments]")).toContainText(note);
    await comments.getByRole("button", { name: "删除评论气泡" }).click();
    await comments.getByRole("button", { name: "关闭评论气泡" }).click();
    await editor.getByRole("button", { name: "评论", exact: true }).click();
    await input.fill("Cancel this comment");
    await input.press("Escape");
    await expect(card).toHaveCount(0);
    await expect(comments).toBeHidden();
    await expect(editor).toBeVisible();
    await expect(comments.locator("[data-saved-comments]")).toHaveCount(0);
    await expect(snapshot).toHaveCount(0);
    await expect(guest.locator("output")).toHaveText("0");
    await writeFile(info.outputPath("panel.json"), JSON.stringify({ samples, bounds, before, initialHeight, live, retake }));
  } finally {
    await fixture.close();
  }
});

test("saved browser markers follow their targets and reopen exactly one editable note", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  page.setDefaultTimeout(6000);
  try {
    const guest = await fixture.start();
    await fixture.navigate("/annotation");
    await expect(guest).toHaveTitle("Annotate fixture");
    await guest.waitForLoadState("load");
    await settle(guest);
    const trigger = button(page, "提出修改要求");
    const editor = page.getByRole("region", { name: "页面批注" });
    const comments = page.getByRole("region", { name: "页内评论气泡" });
    const card = comments.getByRole("dialog", { name: "评论" });
    const body = card.getByRole("textbox", { name: "添加评论…" });
    const snapshot = page.locator(".mc-browser-occluded-snapshot");
    const note = "Remember this comment";
    const popup = (name: string) => card.getByRole("button", { name, exact: true });
    const list = () => page.evaluate(async url => {
      const { conversationId } = (window as any).__zustandStore.getState();
      const { embeddedBrowser } = (window as any).__MINICODE_RUNTIME__.desktop;
      const target = (await embeddedBrowser.list({ conversationId })).find((tab: { url: string }) => tab.url === url);
      const result = await embeddedBrowser.commentOverlay({ id: target.id, conversationId, action: "list" });
      return {
        comments: result.comments.map(({ id, text }: any) => ({ id, text })),
        sessions: result.sessions.map(({ editCommentId, text }: any) => ({ editCommentId, text })),
      };
    }, guest.url());
    const hitsMarker = (x: number, y: number) => guest.evaluate(({ x, y }) =>
      document.elementFromPoint(x, y)?.hasAttribute("data-minicode-browser-annotation-root") ?? false, { x, y });
    const captureMarker = async (name: string) => {
      await settle(guest);
      await guest.screenshot({ path: info.outputPath("marker-" + name + ".png"), clip: { x: 64, y: 42, width: 54, height: 52 } });
    };
    await trigger.click({ button: "right" });
    await expect(guest.locator("[data-minicode-picker=annotation]")).toBeVisible();
    await guest.mouse.click(75, 80);
    await editor.getByRole("button", { name: "评论", exact: true }).click();
    await body.fill(note);
    await body.press("Enter");
    await expect(comments.locator("[data-saved-comments]")).toContainText(note);
    await comments.getByRole("button", { name: "关闭评论气泡" }).click();
    await expect(snapshot).toHaveCount(0);
    await guest.mouse.move(500, 170);
    const saved = await list();
    expect(saved.comments).toHaveLength(1);
    expect(saved.sessions).toHaveLength(0);
    const id = saved.comments[0].id;
    await expect.poll(() => hitsMarker(86, 67)).toBe(true);
    await captureMarker("saved");
    // The sharp bottom-left corner points to the original click (75, 80).
    expect(await hitsMarker(76, 79)).toBe(true);
    expect(await hitsMarker(76, 81)).toBe(false);
    expect(await hitsMarker(102, 72)).toBe(false);
    await guest.evaluate(() => {
      document.body.style.height = "2000px";
      window.scrollTo(0, 30);
    });
    await expect.poll(() => hitsMarker(86, 37)).toBe(true);
    expect(await hitsMarker(86, 67)).toBe(false);
    await guest.evaluate(() => window.scrollTo(0, 0));
    await expect.poll(() => hitsMarker(86, 67)).toBe(true);
    await trigger.click();
    await expect.poll(() => hitsMarker(86, 67)).toBe(false);
    await trigger.click({ button: "right" });
    await expect.poll(() => hitsMarker(86, 67)).toBe(true);
    await page.keyboard.press("ControlOrMeta+t");
    await expect(trigger).toHaveCount(0);
    await page.getByRole("tab", { name: /Annotate fixture/ }).click();
    await expect(trigger).toHaveAttribute("aria-pressed", "true");
    await expect.poll(list).toEqual(saved);
    await expect.poll(() => hitsMarker(86, 67)).toBe(true);
    const show = async (text: string) => {
      await expect(snapshot).toHaveCount(0);
      await guest.mouse.click(86, 67);
      await expect(body).toHaveValue(text);
      await expect(body).toBeFocused();
      await expect.poll(list).toMatchObject({ sessions: [{ editCommentId: id, text }] });
      await expect(popup("删除")).toBeEnabled();
      await expect(popup("取消")).toBeEnabled();
      await expect(popup("保存")).toBeEnabled();
      await expect(popup("评论")).toHaveCount(0);
    };
    await guest.mouse.move(86, 67);
    await captureMarker("hover");
    await show(note);
    const original = (await card.boundingBox())!;
    expect(original).toMatchObject({ width: 294, height: 84 });
    await page.mouse.move(original.x + 24, original.y + 4);
    await page.mouse.down();
    await page.mouse.move(original.x + 154, original.y + 166, { steps: 5 });
    await page.mouse.up();
    await page.mouse.move(30, 150);
    const metrics: Record<string, unknown> = {};
    for (const mode of ["light", "dark"] as const) {
      await page.evaluate(mode => (window as any).__zustandStore.getState().setThemeMode(mode), mode);
      await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
      await settle(page);
      await expect(body).toHaveCSS("color", mode === "light" ? "rgb(26, 28, 31)" : "rgb(223, 223, 223)");
      const box = (await card.boundingBox())!;
      const buttons = await Promise.all(["删除", "取消", "保存"].map(label => popup(label).boundingBox()));
      metrics[mode] = { box, buttons };
      expect(buttons).toEqual([8, 188, 238].map((left, i) =>
        ({ x: box.x + left, y: box.y + 46, width: i ? 44 : 28, height: 28 })));
      await page.screenshot({ path: info.outputPath("card-" + mode + "-edit.png"), clip: {
        x: box.x - 12, y: box.y - 10, width: box.width + 24, height: box.height + 20,
      } });
    }
    await body.fill("Discard changes");
    await popup("取消").click();
    await expect(comments).toBeHidden();
    await expect.poll(list).toEqual(saved);
    await show(note);
    await body.fill("Save this revision");
    await body.press("ControlOrMeta+Enter");
    await expect(comments).toBeHidden();
    await expect.poll(list).toEqual({ comments: [{ id, text: "Save this revision" }], sessions: [] });
    await show("Save this revision");
    await body.fill("Final note");
    await popup("保存").click();
    await expect(comments).toBeHidden();
    await show("Final note");
    await popup("删除").click();
    await expect(comments).toBeHidden();
    await expect.poll(list).toEqual({ comments: [], sessions: [] });
    await expect.poll(() => hitsMarker(86, 67)).toBe(false);
    await expect(guest.locator("output")).toHaveText("0");

    // The second target lives two shadow roots deep. Its marker edits the
    // same saved note and a same-URL reload retires the entire old document.
    await guest.evaluate(() => {
      const host = document.createElement("section");
      host.id = "fixture-host";
      document.body.appendChild(host);
      const nested = document.createElement("div");
      nested.id = "nested-host";
      host.attachShadow({ mode: "open" }).appendChild(nested);
      const button = document.createElement("button");
      button.id = "deep-target";
      button.style.cssText = "position:fixed;left:298px;top:119px;width:155px;height:45px";
      button.textContent = "Nested control";
      nested.attachShadow({ mode: "open" }).appendChild(button);
    });
    await editor.getByRole("button", { name: "评论", exact: true }).click();
    await body.fill(note);
    await comments.locator("summary").click();
    await comments.getByRole("button", { name: "追加元素" }).click();
    await expect(guest.locator("[data-minicode-picker=annotation]")).toBeVisible();
    expect(await guest.locator("#deep-target").boundingBox()).toMatchObject({ x: 298, y: 119, width: 155, height: 45 });
    await guest.mouse.click(317, 135);
    await expect(card.getByRole("listitem")).toHaveCount(2);
    await expect(card.getByRole("listitem").nth(1)).toContainText("Nested control");
    await body.press("Enter");
    await expect(comments.locator("[data-saved-comments]")).toContainText(note);
    await comments.getByRole("button", { name: "关闭评论气泡" }).click();
    await expect(snapshot).toHaveCount(0);
    await expect.poll(() => hitsMarker(328, 122)).toBe(true);
    const nested = await list();
    expect(nested.comments).toHaveLength(1);
    await guest.mouse.click(328, 122);
    await expect(body).toHaveValue(note);
    await expect.poll(list).toMatchObject({ sessions: [{ editCommentId: nested.comments[0].id, text: note }] });
    await expect(card.getByRole("listitem")).toHaveCount(2);
    await expect(card.getByRole("button", { name: /从注释中移除/ })).toHaveCount(0);
    expect(await card.boundingBox()).toMatchObject({ width: 294, height: 120 });
    const navigation = guest.waitForEvent("framenavigated", frame => frame === guest.mainFrame());
    await button(page, "重新加载页面").click();
    await navigation;
    await guest.waitForLoadState("load");
    await expect(comments).toBeHidden();
    await expect.poll(list).toEqual({ comments: [], sessions: [] });
    await expect.poll(() => hitsMarker(86, 67)).toBe(false);
    await expect.poll(() => hitsMarker(328, 122)).toBe(false);
    await writeFile(info.outputPath("actions.json"), JSON.stringify({ metrics, dpr: await guest.evaluate(() => devicePixelRatio) }));
  } finally {
    await fixture.close();
  }
});

test("hover previews use a click-through owner window scoped to a live browser marker", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  page.setDefaultTimeout(6000);
  try {
    const guest = await fixture.start();
    await fixture.navigate("/annotation");
    await expect(guest).toHaveTitle("Annotate fixture");
    await guest.waitForLoadState("load");
    const trigger = button(page, "提出修改要求");
    const editor = page.getByRole("region", { name: "页面批注" });
    const comments = page.getByRole("region", { name: "页内评论气泡" });
    const card = comments.getByRole("dialog", { name: "评论" });
    const input = card.getByRole("textbox", { name: "添加评论…" });
    const snapshot = page.locator(".mc-browser-occluded-snapshot");
    const note = "Remember this comment";
    const previews = () => app.windows().filter(win => win.url().startsWith("data:text/html;charset=utf-8,"));
    const idle = async () => {
      await expect(snapshot).toHaveCount(0);
      await expect.poll(() => guest.evaluate(() =>
        document.elementFromPoint(86, 67)?.hasAttribute("data-minicode-browser-annotation-root"))).toBe(true);
    };
    const enter = async (text: string) => {
      await guest.mouse.move(500, 170);
      await idle();
      await guest.mouse.move(86, 67);
      await expect.poll(() => previews().length).toBe(1);
      const preview = previews()[0];
      await expect(preview.locator("#body")).toHaveText(text);
      expect(decodeURIComponent(preview.url())).not.toContain(text);
      await expect(snapshot).toHaveCount(0);
      await expect(guest.locator("body")).not.toContainText(text);
      return preview;
    };
    const windowDetails = () => app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find(item => item.webContents.getURL().startsWith("data:text/html;charset=utf-8,"));
      if (!win) throw Error("missing preview");
      const parent = win.getParentWindow();
      return { parent: !!parent, bounds: win.getBounds(), content: parent?.getContentBounds(),
        focusable: win.isFocusable(), focused: win.isFocused(), visible: win.isVisible() };
    });
    await trigger.click({ button: "right" });
    await expect(guest.locator("[data-minicode-picker=annotation]")).toBeVisible();
    await guest.mouse.click(75, 80);
    await editor.getByRole("button", { name: "评论", exact: true }).click();
    await input.fill(note);
    await input.press("Enter");
    await expect(comments.locator("[data-saved-comments]")).toContainText(note);
    await comments.getByRole("button", { name: "关闭评论气泡" }).click();
    const samples: Record<string, unknown> = {};
    for (const mode of ["light", "dark"] as const) {
      await page.evaluate(mode => (window as any).__zustandStore.getState().setThemeMode(mode), mode);
      await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
      await settle(page);
      const preview = await enter(note);
      const bubble = preview.locator("#bubble");
      await expect(bubble).toHaveCSS("border-radius", "22px");
      await expect(bubble).toHaveCSS("background-color", mode === "light" ? "rgb(255, 255, 255)" : "rgb(45, 45, 45)");
      await expect.poll(windowDetails).toMatchObject({ parent: true, focused: false, focusable: false, bounds: { width: 209, height: 64 } });
      const details = await windowDetails();
      const box = await bubble.boundingBox();
      expect(box).toMatchObject({ x: 12, y: 10, width: 184.5703125, height: 44 });
      samples[mode] = { box, details };
      await preview.screenshot({ path: info.outputPath("card-" + mode + "-preview.png") });
      await guest.mouse.move(500, 170);
      await expect.poll(() => previews().length).toBe(0);
    }
    await enter(note);
    await guest.mouse.click(86, 67);
    await expect(input).toHaveValue(note);
    await expect.poll(() => previews().length).toBe(0);
    const lines = note + "\nSecond line";
    await input.fill(lines);
    await input.press("Enter");
    await expect(comments).toBeHidden();
    const multi = await enter(lines);
    await expect.poll(windowDetails).toMatchObject({ bounds: { width: 209, height: 88 } });
    await multi.screenshot({ path: info.outputPath("card-dark-preview-lines.png") });
    // A subframe navigation must neither dismiss the main page's preview nor
    // acquire a second one. Owner movement keeps the same point in the page.
    const before = await windowDetails();
    const originalAddress = await address(page).inputValue();
    await guest.evaluate(() => new Promise<void>(resolve => {
      const frame = document.createElement("iframe");
      frame.style.cssText = "position:fixed;right:0;bottom:0;width:110px;height:80px";
      frame.onload = () => resolve();
      frame.src = "/subframe";
      document.body.append(frame);
    }));
    await expect(multi.locator("#body")).toHaveText(lines);
    await guest.locator("iframe").evaluate(element => { (element as HTMLIFrameElement).src = "/subframe#second"; });
    await expect.poll(() => guest.frames().some(frame => frame.url().endsWith("/subframe#second"))).toBe(true);
    await expect(address(page)).toHaveValue(originalAddress);
    await expect(guest).toHaveURL(fixture.origin + "/annotation");
    await expect(multi.locator("#body")).toHaveText(lines);
    expect(previews()).toHaveLength(1);
    await app.evaluate(({ BrowserWindow }) => {
      const child = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().startsWith("data:text/html;charset=utf-8,"));
      const owner = child?.getParentWindow();
      if (!owner || owner.isVisible() || owner.getBounds().x > -2000) throw Error("Expected a hidden test owner");
      const { x, y } = owner.getBounds();
      owner.setPosition(x - 42, y - 21);
    });
    await expect.poll(windowDetails).toMatchObject({
      bounds: { x: before.bounds.x - 42, y: before.bounds.y - 21 }, focusable: false, focused: false,
    });
    samples.moved = await windowDetails();
    // Native test windows remain hidden, so deliver blur without focusing any
    // real application, and check the same destruction path as a real blur.
    await app.evaluate(({ BrowserWindow }) => {
      const child = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().startsWith("data:text/html;charset=utf-8,"));
      child?.getParentWindow()?.emit("blur");
    });
    await expect.poll(() => previews().length).toBe(0);
    const zoom = (factor: number) => page.evaluate(async ({ url, factor }) => {
      const { conversationId } = (window as any).__zustandStore.getState();
      const { embeddedBrowser } = (window as any).__MINICODE_RUNTIME__.desktop;
      const target = (await embeddedBrowser.list({ conversationId })).find((tab: { url: string }) => tab.url === url);
      return embeddedBrowser.pageCommand({ id: target.id, conversationId, action: "zoom", zoomFactor: factor, showBanner: false });
    }, { url: guest.url(), factor });
    await guest.mouse.move(300, 170);
    expect(await zoom(1.25)).toMatchObject({ zoomPercent: 125 });
    const hit = (x: number) => guest.evaluate(x => document.elementFromPoint(x, 70)?.hasAttribute("data-minicode-browser-annotation-root"), x);
    await expect.poll(() => hit(95)).toBe(true);
    await expect.poll(() => hit(97)).toBe(false);
    await enter(lines);
    await expect.poll(windowDetails).toMatchObject({ bounds: { width: 209, height: 88 } });
    const enlarged = await windowDetails();
    const moved = samples.moved as typeof before;
    expect(Math.abs(enlarged.bounds.x - moved.bounds.x - 75 * .25)).toBeLessThan(2);
    expect(Math.abs(enlarged.bounds.y - moved.bounds.y - 80 * .25)).toBeLessThan(2);
    samples.enlarged = enlarged;
    await guest.mouse.move(300, 170);
    expect(await zoom(1)).toMatchObject({ zoomPercent: 100 });
    await expect.poll(() => hit(97)).toBe(true);
    await enter(lines);
    await trigger.click();
    await expect.poll(() => previews().length).toBe(0);
    await trigger.click({ button: "right" });
    await enter(lines);
    await fixture.navigate("/second");
    await expect(guest).toHaveURL(fixture.origin + "/second");
    await expect.poll(() => previews().length).toBe(0);
    await writeFile(info.outputPath("actions.json"), JSON.stringify({ samples }));
  } finally {
    await fixture.close();
  }
});

test("page comments keep picked anchors, previews and drafts through the native session echo", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  try {
    const guest = await fixture.start();
    await fixture.navigate("/annotation");
    await expect(guest).toHaveTitle("Annotate fixture");
    const editor = page.getByRole("region", { name: "页面批注" });
    const trigger = button(page, "提出修改要求");
    const start = async () => {
      await trigger.click({ button: "right" });
      await expect(guest.locator("[data-minicode-picker=annotation]")).toBeVisible();
      await guest.mouse.click(75, 80);
      await expect(editor).toContainText("Point at this");
    };
    const open = editor.getByRole("button", { name: "评论", exact: true });
    const comments = page.getByRole("region", { name: "页内评论气泡" });
    const body = comments.getByRole("textbox", { name: "添加评论…" });
    const selector = comments.getByRole("textbox", { name: "评论锚点选择器" });
    const anchors = comments.getByRole("list", { name: "评论锚点列表" }).getByRole("listitem");
    const list = () => page.evaluate(async url => {
      const { conversationId } = (window as any).__zustandStore.getState();
      const { embeddedBrowser } = (window as any).__MINICODE_RUNTIME__.desktop;
      const tabs = await embeddedBrowser.list({ conversationId });
      const source = tabs.find((item: { url: string }) => item.url === url);
      if (!source) throw new Error("No active comment owner");
      const { sessions, comments } = await embeddedBrowser.commentOverlay({ id: source.id, conversationId, action: "list" });
      return { sessions: sessions.map(({ primaryAnchor, additionalAnchors, text, previewWidth, previewHeight }: any) =>
        ({ primaryAnchor, additionalAnchors, text, previewWidth, previewHeight })), comments: comments.length };
    }, guest.url());

    // Manual creation still works after clearing the selection. The host emits
    // comment-overlay-opened before the original IPC request resolves.
    await start();
    await editor.getByRole("button", { name: "移除元素 1" }).click();
    await open.click();
    await selector.fill("#target");
    await comments.getByRole("button", { name: "创建气泡" }).click();
    await expect.poll(list).toMatchObject({ sessions: [{ primaryAnchor: { selector: "#target" } }] });
    await expect(body).toBeVisible({ timeout: 3000 });
    await comments.locator("summary").click();
    await comments.getByRole("button", { name: "取消" }).click();
    await expect.poll(list).toEqual({ sessions: [], comments: 0 });
    await comments.getByRole("button", { name: "关闭评论气泡" }).click();
    await trigger.click();
    await expect(editor).toBeHidden();

    await start();
    await open.click();
    await expect(body).toBeFocused();
    await comments.locator("summary").click();
    await expect(anchors).toHaveText(["Point at this"]);
    await expect(comments.getByRole("img", { name: "区域截图预览" })).toBeVisible();
    const selected = await list();
    expect(selected.sessions).toMatchObject([{ primaryAnchor: { selector: "#target",
      rect: { x: 32, y: 60, width: 145, height: 45 } }, additionalAnchors: [] }]);
    const scale = await guest.evaluate(() => window.devicePixelRatio);
    const expected = { previewWidth: Math.round((145 + 24) * scale), previewHeight: Math.round((45 + 24) * scale) };
    expect(selected.sessions[0]).toMatchObject(expected);
    await comments.getByRole("button", { name: "重新截图" }).click();
    await expect(comments.getByRole("button", { name: "重新截图" })).toBeEnabled();
    expect((await list()).sessions[0]).toMatchObject(expected);
    await body.fill("Remember this comment");
    await selector.fill("output");
    await comments.getByRole("button", { name: "添加锚点" }).click();
    await expect(anchors).toHaveCount(2);
    await expect(body).toHaveValue("Remember this comment");
    await comments.getByRole("button", { name: "关闭评论气泡" }).click();
    await expect(comments).toBeHidden();
    await open.click();
    await expect(body).toHaveValue("Remember this comment");
    await comments.locator("summary").click();
    await expect(anchors).toHaveCount(2);
    const restored = await list();
    expect(restored.sessions).toHaveLength(1);
    expect(restored.sessions[0]).toMatchObject({
      primaryAnchor: { selector: "#target" }, additionalAnchors: [{ selector: "output" }], text: "Remember this comment",
    });
    // This screenshot belongs in the editor flow, between the anchors and
    // actions. The separate chat attachment preview is a floating dialog.
    const preview = comments.locator("[data-comment-preview]");
    const remove = comments.getByRole("button", { name: "移除锚点 output", exact: true });
    const save = comments.getByRole("button", { name: "保存气泡", exact: true });
    await expect(preview.getByRole("img", { name: "区域截图预览" })).toBeVisible();
    await expect.poll(async () => {
      const [anchor, image, actions] = await Promise.all([remove.boundingBox(), preview.boundingBox(), save.boundingBox()]);
      return !!anchor && !!image && !!actions && anchor.y + anchor.height <= image.y && image.y + image.height <= actions.y;
    }).toBe(true);
    await screenshot(page, info, "comment-complete");
    await remove.click();
    await expect(anchors).toHaveCount(1);
    await expect(anchors).toHaveText(["Point at this"]);
    await expect.poll(list).toMatchObject({ sessions: [{ primaryAnchor: { selector: "#target" }, additionalAnchors: [] }] });
    await save.click();
    await expect.poll(list).toEqual({ sessions: [], comments: 1 });
    await expect(comments).toContainText("Remember this comment");
    await comments.getByRole("button", { name: "删除评论气泡" }).click();
    await expect.poll(list).toEqual({ sessions: [], comments: 0 });
    await expect(guest.locator("output")).toHaveText("0");
    await writeFile(info.outputPath("actions.json"), JSON.stringify({ selected, restored, hits: fixture.hits }));
  } finally {
    await fixture.close();
  }
});

test("the native annotation toolbar stays over a live guest and follows only the owning draft", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  page.setDefaultTimeout(6000);
  try {
    const guest = await fixture.start();
    await fixture.navigate("/annotation");
    await expect(guest).toHaveTitle("Annotate fixture");
    const trigger = button(page, "提出修改要求");
    const picker = guest.locator("[data-minicode-picker=annotation]");
    const card = page.getByRole("dialog", { name: "评论" });
    const body = card.getByRole("textbox", { name: "添加评论…" });
    const bars = () => app.context().pages().filter(p => p.url().endsWith("/browser-annotation-toolbar.html"));
    const frame = () => app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().flatMap(win =>
      win.contentView.children.flatMap((child: any) => {
        const target = child.webContents?.getURL();
        if (!target || (target !== url && !target.endsWith("/browser-annotation-toolbar.html"))) return [];
        return [{ owner: win.id, type: target === url ? "guest" : "toolbar", frame: child.getBounds() }];
      })), guest.url());
    const marker = () => guest.evaluate(() => document.elementFromPoint(86, 67)?.hasAttribute("data-minicode-browser-annotation-root"));
    const draft = page.locator(".workbench-primary [data-composer-input]");
    const original = "Keep this draft";
    const note = "Do not send yet";
    const sourceUrl = guest.url();
    const chip = page.locator('.workbench-primary [data-annotation-attachment="true"]');
    const remove = page.getByRole("button", { name: "从上下文中移除 Point at this", exact: true });
    const linkedComments = () => page.evaluate(() => (window as any).__zustandStore.getState().selectedMentions
      .filter((item: any) => item.kind === "browser_annotation")
      .map(({ path, targetId, url, name, selector, note }: any) => ({ path, targetId, url, name, selector, note })));
    // 49173 composer.draftAnnotations labels the pill with the comment.
    // The target element name belongs to the linked context, not @ search.
    const expectPending = async () => {
      await expect(chip).toHaveCount(1);
      await expect(chip).toHaveAccessibleName(note);
      await expect(chip).toHaveText(note);
      await expect(chip).toHaveAttribute("title", sourceUrl + "\n" + note);
      await expect(remove).toHaveCount(1);
      await expect(draft).toHaveText(original);
    };
    await draft.fill(original);
    // The isolated service has no configured model. Supply a label for
    // availability only and never submit a prompt to a provider.
    await page.evaluate(() => (window as any).__zustandStore.setState({ currentModel: "fixture-no-provider" }));
    await trigger.click();
    await expect(picker).toBeVisible();
    expect(bars()).toHaveLength(0);
    await guest.mouse.click(75, 80);
    await body.fill(note);
    await body.press("Enter");
    await expect(picker).toBeVisible();
    await expect.poll(marker).toBe(true);
    await expect.poll(() => bars().length).toBe(1);
    const toolbar = bars()[0];
    toolbar.setDefaultTimeout(6500);
    const bar = toolbar.getByRole("toolbar", { name: "浏览器批注" });
    const btn = (name: string) => bar.getByRole("button", { name, exact: true });
    const move = btn("移动工具栏");
    await expect(bar).toBeVisible();
    await expect.poll(() => frame().then(items => items.find(item => item.type === "toolbar")?.frame.height)).toBe(40);
    const layout = await frame();
    const host = layout.find(item => item.type === "guest")!;
    const floating = layout.find(item => item.type === "toolbar")!;
    expect(floating.owner).toBe(host.owner);
    const origin = floating.frame;
    const stage = (await page.locator(".mc-browser-native-stage").boundingBox())!;
    expect(origin.y + origin.height).toBe(Math.round(stage.y + stage.height) - 16);
    expect(Math.abs(origin.x + origin.width / 2 - host.frame.x - host.frame.width / 2)).toBeLessThanOrEqual(.5);
    const metrics = await bar.evaluate(el => [...el.querySelectorAll("button")].map(item => {
      const { x, y, width, height } = item.getBoundingClientRect();
      return { label: item.ariaLabel, disabled: item.disabled, x, y, width, height };
    }));
    expect(metrics.map(m => m.label)).toEqual([
      "移动工具栏", "截取屏幕截图", "隐藏标记", "按住查看原始页面", "丢弃批注", "发送 1 条待处理批注", "退出批注模式",
    ]);
    await expect(btn("按住查看原始页面")).toBeDisabled();
    await expect(btn("发送 1 条待处理批注")).toBeEnabled();
    await toolbar.screenshot({ path: info.outputPath("jbt-rest.png") });
    const rect = () => frame().then(items => items.find(item => item.type === "toolbar")?.frame);
    await move.press("ArrowLeft");
    await move.press("ArrowUp");
    await expect.poll(rect).toMatchObject({ x: origin.x - 10, y: origin.y - 10 });
    await move.press("Home");
    await expect.poll(rect).toEqual(origin);
    // The host bounds update precedes the renderer viewport commit. Begin
    // dragging after the reset has painted in the toolbar's own surface.
    await toolbar.evaluate(() => new Promise<void>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const pos = (await move.boundingBox())!;
    await toolbar.mouse.move(pos.x + 8, pos.y + 8);
    await toolbar.mouse.down();
    await toolbar.mouse.move(pos.x + 38, pos.y - 8);
    await toolbar.mouse.up();
    await expect.poll(rect).toMatchObject({ x: origin.x + 30, y: origin.y - 16 });
    await move.press("Home");
    await expect.poll(rect).toEqual(origin);
    await btn("隐藏标记").click();
    await expect(btn("显示标记")).toHaveAttribute("aria-pressed", "true");
    await expect.poll(marker).toBe(false);
    await btn("显示标记").click();
    await expect.poll(marker).toBe(true);
    await guest.keyboard.down("Space");
    await expect(picker).toBeHidden();
    await expect(bar.getByText("空格键")).toBeVisible();
    await toolbar.mouse.move(12, 1);
    await toolbar.screenshot({ path: info.outputPath("jbt-paused.png") });
    await guest.keyboard.up("Space");
    await expect(bar.getByText("正在批注 · 1")).toBeVisible();
    await expect(picker).toBeVisible();
    const ready = (value: boolean) => page.evaluate(next =>
      (window as any).__zustandStore.setState({ composerDraftsReady: next }), value);
    try {
      await ready(false);
      await expect(btn("发送 1 条待处理批注")).toBeDisabled();
    } finally {
      await ready(true);
    }
    await expect(btn("发送 1 条待处理批注")).toBeEnabled();
    const capture = await app.evaluateHandle(({ clipboard }) => {
      const previous = clipboard.writeImage;
      const sizes: number[][] = [];
      clipboard.writeImage = image => { const { width, height } = image.getSize(); sizes.push([width, height]); };
      if (previous === clipboard.writeImage) throw new Error("Clipboard isolation failed");
      return { clipboard, sizes, previous };
    });
    try {
      await btn("截取屏幕截图").click();
      const dpr = await guest.evaluate(() => devicePixelRatio);
      await expect.poll(() => capture.evaluate(state => state.sizes)).toEqual([
        [Math.round(host.frame.width * dpr), Math.round(host.frame.height * dpr)],
      ]);
    } finally {
      await capture.evaluate(state => { state.clipboard.writeImage = state.previous; });
      await capture.dispose();
    }
    await btn("丢弃批注").click();
    const confirm = page.getByRole("button", { name: "保留批注", exact: true });
    await expect(confirm).toBeFocused();
    await confirm.click();
    await expect.poll(marker).toBe(true);
    await expect(draft).toHaveText(original);
    await btn("退出批注模式").click();
    await expect(trigger).toHaveAttribute("aria-pressed", "false");
    await expect.poll(() => bars().length).toBe(0);
    await expectPending();
    const pending = await linkedComments();
    expect(pending).toEqual([{
      path: expect.stringMatching(/^browser-comment:batch:/), targetId: expect.any(String),
      name: "Point at this", selector: "#target", url: sourceUrl, note,
    }]);
    await trigger.click();
    await expect(picker).toBeVisible();
    await expect.poll(() => bars().length).toBe(1);
    const resumed = bars()[0];
    await expect(resumed.getByRole("button", { name: "发送 1 条待处理批注" })).toBeEnabled();
    // With submission blocked, the platform modifier retargets the same
    // button to Add to composer. No prompt can be sent during this probe.
    try {
      await ready(false);
      const send = resumed.getByRole("button", { name: "发送 1 条待处理批注" });
      await expect(send).toBeDisabled();
      await resumed.keyboard.down("ControlOrMeta");
      await expect(send).toBeEnabled();
      await send.click({ modifiers: ["ControlOrMeta"] });
      await expect.poll(() => bars().length).toBe(0);
    } finally {
      if (!resumed.isClosed()) await resumed.keyboard.up("ControlOrMeta");
      await ready(true);
    }
    await expect(draft).toHaveText(original);
    await expectPending();
    await expect.poll(linkedComments).toEqual(pending);
    await trigger.click();
    await expect(picker).toBeVisible();
    await expect.poll(() => bars().length).toBe(1);
    await bars()[0].getByRole("button", { name: "丢弃批注" }).click();
    await page.getByRole("button", { name: "放弃", exact: true }).click();
    await expect.poll(() => bars().length).toBe(0);
    await expect(picker).toBeVisible();
    await expect.poll(marker).toBe(false);
    await expect(chip).toHaveCount(0);
    await expect(remove).toHaveCount(0);
    await expect.poll(linkedComments).toEqual([]);
    await expect(draft).toHaveText(original);
    await writeFile(info.outputPath("actions.json"), JSON.stringify({ layout, metrics, original, afterDiscard: await frame() }));
  } finally {
    await fixture.close();
  }
});

test("selected browser adjustments share one saved comment and restore the original page on cancellation", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  page.setDefaultTimeout(6500);
  try {
    const guest = await fixture.start();
    await fixture.navigate("/annotation");
    await expect(guest).toHaveTitle("Annotate fixture");
    const trigger = button(page, "提出修改要求");
    const picker = guest.locator("[data-minicode-picker=annotation]");
    const collapsed = page.getByRole("dialog", { name: "评论" });
    let editor!: Page;
    const card = () => editor.getByRole("dialog", { name: "评论" });
    const expand = async () => {
      await collapsed.getByRole("button", { name: "调整" }).click();
      editor = await liveEditor(app, page, guest);
      editor.setDefaultTimeout(6500);
    };
    const action = (name: string) => card().getByRole("button", { name, exact: true });
    const field = (name: string) => card().locator('input[aria-label="' + name + '"]');
    const body = () => card().locator("textarea");
    const target = guest.locator("#target");
    const note = "Remember this comment";
    const content = () => target.evaluate((el: HTMLElement) => {
      const s = getComputedStyle(el);
      return { text: el.textContent, color: s.color, width: s.width, height: s.height, opacity: s.opacity,
        padding: s.padding, font: s.fontFamily, weight: s.fontWeight, radius: s.borderRadius };
    });
    const original = await content();
    const notes = () => page.evaluate(() => (window as any).__zustandStore.getState().selectedMentions
      .filter((item: any) => item.kind === "browser_annotation").map((item: any) => item.note));
    const metrics: Record<string, unknown> = {};
    const sample = async (key: string) => {
      await settle(editor);
      const box = (await card().boundingBox())!;
      metrics[key] = await card().locator("button,input").evaluateAll(nodes => nodes.map(e => {
        const { x, y, width, height } = e.getBoundingClientRect();
        return { label: e.getAttribute("aria-label"), box: { x, y, width, height } };
      }));
      await editor.screenshot({ path: info.outputPath("live-tweaks-" + key + ".png"), clip: {
        x: box.x - 12, y: box.y - 10, width: box.width + 24, height: box.height + 20,
      } });
      expect(box).toMatchObject({ width: 344, height: 336 });
    };
    const open = async () => {
      await expect(picker).toBeVisible();
      await guest.mouse.click(75, 80);
      await expect(collapsed.locator("textarea")).toBeFocused();
      await expand();
      await expect(field("文本")).toHaveValue("Point at this");
      await expect(body()).toHaveAttribute("placeholder", "描述这些更改…");
    };
    await trigger.click();
    await open();
    await expect(action("添加")).toBeDisabled();
    const initial = (await card().boundingBox())!;
    await editor.mouse.move(initial.x + 48, initial.y + 58);
    await editor.mouse.down();
    await editor.mouse.move(initial.x + 154, initial.y + 190, { steps: 6 });
    await editor.mouse.up();
    await editor.mouse.move(15, 170);
    for (const mode of ["light", "dark"]) {
      await page.evaluate(mode => (window as any).__zustandStore.getState().setThemeMode(mode), mode);
      await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
      await expect(editor.locator("html")).toHaveAttribute("data-theme", mode);
      await body().fill(mode === "light" ? note : "");
      await sample(mode);
    }
    await page.evaluate(() => (window as any).__zustandStore.getState().setThemeMode("light"));
    // Sample the composited guest and the transparent editor at one real
    // target pixel, only while both native views are actually presented.
    const sampleTarget = () => app.evaluate(async ({ BrowserWindow }, url) => {
      for (const owner of BrowserWindow.getAllWindows()) {
        const children = owner.contentView.children as import("electron").WebContentsView[];
        const guest = children.find(child => child.webContents?.getURL() === url);
        const overlay = children.find(child => child.webContents?.getURL().endsWith("/browser-comment-editor.html"));
        if (!guest?.getVisible() || !overlay?.getVisible()) continue;
        const sample = async (view: typeof guest) => {
          if (!view.getVisible()) throw Error("View must be presented");
          const image = await view.webContents.capturePage({ x: 42, y: 90, width: 2, height: 2 });
          if (image.isEmpty()) return null;
          const [b, g, r, a] = image.toBitmap();
          return [r, g, b, a];
        };
        return { target: await sample(guest), overlay: await sample(overlay) };
      }
      return null;
    }, guest.url());
    metrics.before = await sampleTarget();
    await action("背景").click();
    const background = editor.getByRole("dialog", { name: "背景" });
    await background.getByRole("textbox").fill("f44622");
    await background.getByRole("textbox").press("Enter");
    await expect(target).toHaveCSS("background-color", "rgb(244, 70, 34)");
    await background.getByRole("textbox").press("Escape");
    await expect(background).toBeHidden();
    // NativeImage can round RGB by one level during color conversion.
    await expect.poll(async () => {
      const target = (await sampleTarget())?.target;
      return target ? Math.max(...[244, 70, 34].map((channel, index) => Math.abs(target[index] - channel))) : Infinity;
    }).toBeLessThanOrEqual(1);
    const rendered = await sampleTarget();
    expect(rendered?.target?.[3]).toBe(255);
    expect(rendered?.overlay).toEqual([0, 0, 0, 0]);
    metrics.after = rendered;
    expect(metrics.before).not.toEqual(metrics.after);
    await action("字体").click();
    await editor.getByRole("menuitem", { name: "System" }).click();
    await expect.poll(content).toMatchObject({ font: "system-ui, sans-serif" });
    await action("字重").click();
    await editor.getByRole("menuitem", { name: "700" }).click();
    await expect.poll(content).toMatchObject({ weight: "700" });
    await action("文本颜色").click();
    const color = editor.getByRole("dialog", { name: "文本颜色" });
    await color.getByRole("textbox").fill("aaee44");
    await color.getByRole("textbox").press("Enter");
    await expect.poll(content).toMatchObject({ color: "rgb(170, 238, 68)" });
    await color.getByRole("textbox").press("Escape");
    await expect(color).toBeHidden();
    await expect(card()).toBeVisible();
    await action("文本颜色").click();
    await expect(color).toBeVisible();
    const backdrop = editor.locator(".mc-browser-comment-backdrop");
    await backdrop.click({ position: { x: 67, y: 72 } });
    await expect(guest.locator("output")).toHaveText("0");
    await expect(color).toBeHidden();
    await expect(card()).toBeVisible();
    expect(await card().evaluate(node => node.style.animation)).toBe("");
    await action("展开padding").click();
    await field("Padding top").fill("7");
    await expect(field("Padding bottom")).toHaveValue("7");
    await action("解锁padding垂直值").click();
    await field("Padding bottom").fill("3");
    await expect.poll(content).toMatchObject({ padding: "7px 6px 3px" });
    await field("文本").fill("Temporary text");
    await field("文本").press("Escape");
    await expect(field("文本")).toHaveValue("Temporary text");
    await expect(action("添加")).toBeEnabled();
    await action("调整").click();
    await expect.poll(() => editorViews(app).length).toBe(0);
    await expect(collapsed.locator('input[aria-label="文本"]')).toBeHidden();
    await expand();
    await expect(field("文本")).toHaveValue("Temporary text");
    await body().fill("Still here after losing the local surface");
    await action("取消").evaluate(node => (node as HTMLButtonElement).click());
    await settle(editor);
    await expect(card()).toBeVisible();
    // Losing this renderer must preserve the real comment session. Recover
    // via the original form and then reopen the same element in a new view.
    await app.evaluate(({ webContents }, url) => {
      const local = webContents.getAllWebContents().find(wc => wc.getURL() === url);
      if (!local || !url.endsWith("/browser-comment-editor.html")) throw Error("Expected scoped editor");
      local.close({ waitForBeforeUnload: false });
    }, editor.url());
    await expect(collapsed.locator("textarea")).toHaveValue("Still here after losing the local surface");
    await expect(collapsed.locator('input[aria-label="文本"]')).toHaveValue("Temporary text");
    await collapsed.getByRole("button", { name: "调整" }).click();
    await expand();
    await expect(field("文本")).toHaveValue("Temporary text");
    await expect(body()).toHaveValue("Still here after losing the local surface");
    await action("取消").click();
    await expect(picker).toBeVisible();
    await expect.poll(content).toEqual(original);
    expect(await notes()).toEqual([]);
    await open();
    await body().fill(note);
    await field("文本").fill("New target");
    await field("Opacity").fill("0.57");
    await field("边框圆角半径").fill("6");
    await action("锁定宽高比例").click();
    await field("宽度").fill("215");
    await expect(field("高度")).toHaveValue("66.72");
    await expect(action("解除宽高比例锁定")).toHaveAttribute("aria-pressed", "true");
    await expect.poll(content).toMatchObject({ text: "New target", opacity: "0.57", radius: "6px", width: "215px" });
    await action("添加").click();
    await expect(picker).toBeVisible();
    const saved = await content();
    expect(Math.abs(parseFloat(saved.height) - 66.72)).toBeLessThan(0.02);
    const changes = "text: Point at this -> New target\nborder-radius: 0px -> 6px\nwidth: 145px -> 215px\nheight: 45px -> 66.72px\nopacity: 1 -> 0.57";
    await expect.poll(notes).toEqual([note + "\n" + changes]);
    const bars = () => app.context().pages().filter(p => p.url().endsWith("/browser-annotation-toolbar.html"));
    await expect.poll(() => bars().length).toBe(1);
    const bar = bars()[0];
    const hold = bar.getByRole("button", { name: "按住查看原始页面" });
    await expect(hold).toBeEnabled();
    await hold.hover();
    await bar.mouse.down();
    await expect(hold).toHaveAttribute("aria-pressed", "true");
    await expect.poll(content).toEqual(original);
    await bar.mouse.move(5, 5);
    await bar.mouse.up();
    await expect.poll(content).toEqual(saved);
    await hold.focus();
    await bar.keyboard.down("Space");
    await expect.poll(content).toEqual(original);
    await bar.keyboard.up("Space");
    await expect.poll(content).toEqual(saved);
    await bar.keyboard.down("Enter");
    await expect.poll(content).toEqual(original);
    await bar.getByRole("button", { name: "移动工具栏" }).focus();
    await expect.poll(content).toEqual(saved);
    await bar.keyboard.up("Enter");
    const edit = async () => {
      // The closed shadow root fills the viewport. The marker follows the
      // original fractional hit point after the dimensions have changed.
      const frame = (await target.boundingBox())!;
      const point = { x: frame.x + frame.width * 43 / 145 + 13, y: frame.y + frame.height * 20 / 45 - 13 };
      await expect.poll(() => guest.evaluate(({ x, y }) =>
        document.elementFromPoint(x, y)?.hasAttribute("data-minicode-browser-annotation-root"), point)).toBe(true);
      await guest.mouse.click(point.x, point.y);
      await expect(collapsed.getByRole("button", { name: "保存" })).toBeVisible();
      await expand();
      await expect(field("文本")).toHaveValue("New target");
    };
    await edit();
    await expect(body()).toHaveValue(note);
    await field("文本").fill("Not saved");
    await expect.poll(content).toMatchObject({ text: "Not saved" });
    await action("取消").click();
    await expect.poll(content).toEqual(saved);
    await expect.poll(notes).toEqual([note + "\n" + changes]);
    await edit();
    await body().fill("");
    await action("保存").click();
    await expect.poll(notes).toEqual([changes]);
    await edit();
    await action("删除").click();
    await expect.poll(content).toEqual(original);
    await expect.poll(notes).toEqual([]);
    await open();
    await field("文本").fill("Draft before reload");
    await expect.poll(content).toMatchObject({ text: "Draft before reload" });
    const before = await page.evaluate(async url => {
      const { conversationId } = (window as any).__zustandStore.getState();
      const { embeddedBrowser } = (window as any).__MINICODE_RUNTIME__.desktop;
      const target = (await embeddedBrowser.list({ conversationId })).find((item: { url: string }) => item.url === url);
      const { sessions } = await embeddedBrowser.commentOverlay({ id: target.id, conversationId, action: "list" });
      return { id: target.id, conversationId, sessionId: sessions[0].sessionId, expectedUrl: url,
        navigationGeneration: target.navigationGeneration, action: "preview-comment", revision: 999, values: { text: "Stale" } };
    }, guest.url());
    expect(await guest.evaluate(() => "__minicodeAdjustTarget" in window || "__minicodeBoundTargets" in window)).toBe(false);
    await guest.reload({ waitUntil: "load" });
    await expect.poll(() => editorViews(app).length).toBe(0);
    await expect(collapsed).toHaveCount(0);
    const stale = await page.evaluate(payload =>
      (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.designOverlay(payload), before);
    expect(stale).toMatchObject({ ok: false, stale: true });
    await expect.poll(content).toEqual(original);
    await expect.poll(notes).toEqual([]);
    await writeFile(info.outputPath("actions.json"), JSON.stringify({ original, saved, changes, metrics, stale }));
  } finally {
    await fixture.close();
  }
});

async function denyRestoredBrowserPrompts(app: ElectronApplication) {
  // Hidden native windows cannot answer an OS dialog. Never grant consent on
  // the user's behalf. Keep a count so duplicate or unrelated prompts fail.
  return app.evaluateHandle(({ dialog }) => {
    const original = dialog.showMessageBox;
    const calls: string[] = [];
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const { title } = args.at(-1) as { title?: string };
      calls.push(title ?? "Unknown");
      return { response: 0, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
    return { calls, restore() { dialog.showMessageBox = original; } };
  });
}

test("reopen the last blank browser tab keeps its name, selection and address focus", async ({ desktop: { app, page } }) => {
  const native = process.platform === "darwin" ? await installNativeContextMenuProbe(app) : null;
  try {
    await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
    await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
    await page.keyboard.press("ControlOrMeta+t");
    const tab = page.locator('[role="tab"][id^="right-browser-tab-"]:visible');
    await expect(tab).toHaveCount(1);
    const id = (await tab.getAttribute("id"))!;
    await expect(address(page)).toHaveValue("");
    await tab.click({ button: "right" });
    if (native) {
      await native.waitForMenu();
      await native.choose("重命名");
    } else {
      await page.getByRole("menu", { name: "标签页操作" }).getByRole("menuitem", { name: "重命名" }).click();
    }
    const name = page.getByRole("textbox", { name: "标签页标题" });
    await name.fill("空白草稿");
    await name.press("Enter");
    await expect(tab).toHaveAccessibleName("空白草稿");
    await tab.hover();
    await tab.locator("..").locator("[data-panel-tab-close]").click();
    await expect(tab).toHaveCount(0);
    await expect(page.locator("#workbench-right-sidebar")).toHaveAttribute("data-open", "false");
    await page.keyboard.press("ControlOrMeta+Shift+t");
    await expect(tab).toHaveCount(1);
    await expect(tab).toHaveAttribute("id", id);
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(tab).toHaveAccessibleName("空白草稿");
    await expect(address(page)).toHaveValue("");
    await expect(address(page)).toBeFocused();
  } finally {
    await native?.dispose();
  }
});

test("reopen closed browser tabs stays scoped to the visible conversation and preserves a saved blank tab", async ({ desktop: { page, app } }) => {
  const fixture = await browserFixture(app, page);
  const guard = await denyRestoredBrowserPrompts(app);
  try {
    await fixture.start();
    const owner = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId as string);
    const tabs = page.locator('[role="tab"][id^="right-browser-tab-"]:visible');
    const ids = () => tabs.evaluateAll(nodes => nodes.map(node => node.id));
    await page.keyboard.press("ControlOrMeta+t");
    await expect(tabs).toHaveCount(2);
    const original = await ids();
    await tabs.first().click({ button: "middle" });
    await expect.poll(ids).toEqual([original[1]]);
    const calls = () => guard.evaluate(({ calls }) => calls);
    const reopen = () => page.keyboard.press("ControlOrMeta+Shift+t");
    await openSidebarDestination(page, "定时任务");
    const scheduled = page.locator("main.scheduled-tasks-main");
    await expect(scheduled).toBeVisible();
    await reopen();
    await expect(scheduled).toBeVisible();
    expect(await calls()).toEqual([]);
    await page.getByRole("navigation", { name: "工作区导航" }).getByRole("button", { name: "代码审查", exact: true }).click();
    const review = page.getByRole("region", { name: "代码审查", exact: true });
    await expect(review).toBeVisible();
    await reopen();
    await expect(review).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(review).toBeHidden();
    await expect.poll(ids).toEqual([original[1]]);
    expect(await calls()).toEqual([]);
    await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
    await page.waitForFunction(id => {
      const state = (window as any).__zustandStore.getState();
      return state.conversationId && state.conversationId !== id && !state.pendingConversationSwitchId;
    }, owner);
    await reopen();
    expect(await ids()).not.toContain(original[0]);
    expect(await calls()).toEqual([]);
    await page.evaluate(id => (window as any).__zustandStore.getState().requestConversationSwitch(id), owner);
    await page.waitForFunction(id => {
      const state = (window as any).__zustandStore.getState();
      return state.conversationId === id && !state.pendingConversationSwitchId;
    }, owner);
    await page.evaluate(() => (window as any).__zustandStore.getState().setRightStackTab("browser"));
    await expect.poll(ids).toEqual([original[1]]);
    expect(await calls()).toEqual([]);
    await reopen();
    await expect.poll(calls).toEqual(["Open local browser target?"]);
    await expect.poll(ids).toEqual(original);
    await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(".mc-browser-panel").getByRole("alert")).toBeVisible();
    expect(fixture.hits.filter(path => path === "/")).toHaveLength(1);
  } finally {
    await guard.evaluate(({ restore }) => restore());
    await guard.dispose();
    await fixture.close();
  }
});

test("reopen closed browser tabs restores strip order without reusing local address approval", async ({ desktop }) => {
  const { page, app } = desktop;
  const fixture = await browserFixture(app, page);
  const guard = await denyRestoredBrowserPrompts(app);
  try {
    const guest = await fixture.start();
    const tabs = page.locator('[role="tab"][id^="right-browser-tab-"]:visible');
    const ids = () => tabs.evaluateAll(nodes => nodes.map(node => node.id));
    await fixture.navigate("/original");
    const draft = guest.getByRole("textbox", { name: "Draft" });
    await draft.fill("retained");
    await page.keyboard.press("ControlOrMeta+t");
    await expect(address(page)).toBeFocused();
    await fixture.navigate("/first");
    const middle = page.getByRole("tab", { name: "Document /first" });
    await expect(middle).toBeVisible();
    await page.keyboard.press("ControlOrMeta+t");
    await expect(tabs).toHaveCount(3);
    const original = await ids();
    await middle.click({ button: "middle" });
    await expect.poll(ids).toEqual([original[0], original[2]]);
    await address(page).click();
    await page.keyboard.press("ControlOrMeta+Shift+t");
    await expect.poll(() => guard.evaluate(({ calls }) => calls)).toEqual(["Open local browser target?"]);
    await expect.poll(ids).toEqual(original);
    await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(".mc-browser-panel").getByRole("alert")).toBeVisible();
    expect(fixture.hits.filter(route => route === "/first")).toHaveLength(1);
    await tabs.last().click({ button: "middle" });
    await expect.poll(ids).toEqual(original.slice(0, 2));
    await tabs.first().click();
    await draft.click();
    await expect(draft).toBeFocused();
    // As with the annotation toolbar, the hidden test window cannot have OS
    // focus. Exercise the unfocused guest first, then model only its focus bit.
    const pressRestore = (focused: boolean) => app.evaluate(async ({ BrowserWindow, WebContentsView }, target) => {
      for (const owner of BrowserWindow.getAllWindows()) {
        const child = owner.contentView.children.find(node =>
          node instanceof WebContentsView && node.webContents.getURL() === target.url);
        if (!(child instanceof WebContentsView)) continue;
        if (owner.isVisible() || !child.getVisible() || !child.getBounds().width || !child.getBounds().height) {
          throw Error("Expected the presented browser view in the hidden desktop");
        }
        const view = child.webContents;
        const original = view.isFocused;
        try {
          view.isFocused = () => target.focused;
          const delivered = new Promise(resolve => view.once("before-input-event", (event, input) => {
            resolve({ type: input.type, key: input.key.toLowerCase(), shift: input.shift,
              primary: process.platform === "darwin" ? input.meta : input.control,
              focused: view.isFocused(), handled: event.defaultPrevented });
          }));
          for (const type of ["keyDown", "keyUp"] as const) {
            view.sendInputEvent({ type, keyCode: "T", modifiers: [process.platform === "darwin" ? "meta" : "control", "shift"] });
          }
          return await Promise.race([delivered, new Promise(resolve => setTimeout(() => resolve("not delivered"), 2000))]);
        } finally { view.isFocused = original; }
      }
      throw Error("Original browser view is not attached");
    }, { url: fixture.origin + "/original", focused });
    const key = { type: "keyDown", key: "t", shift: true, primary: true };
    expect(await pressRestore(false)).toEqual({ ...key, focused: false, handled: false });
    expect(await ids()).toEqual(original.slice(0, 2));
    expect(await pressRestore(true)).toEqual({ ...key, focused: true, handled: true });
    await expect.poll(ids).toEqual(original);
    await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
    await expect(address(page)).toBeFocused();
    await expect(guest).toHaveURL(fixture.origin + "/original");
    await expect(draft).toHaveValue("retained");
    expect(await guard.evaluate(({ calls }) => calls)).toEqual(["Open local browser target?"]);
  } finally {
    await guard.evaluate(({ restore }) => restore());
    await guard.dispose();
    await fixture.close();
  }
});

test("a saved URL without a snapshot needs approval and leaves the active browser and its history alone", async ({ desktop }) => {
  const { page, app } = desktop;
  const fixture = await browserFixture(app, page);
  const guard = await denyRestoredBrowserPrompts(app);
  try {
    const guest = await fixture.start();
    const state = await page.evaluate(async () => {
      const { embeddedBrowser } = (window as any).__MINICODE_RUNTIME__.desktop;
      const { conversationId } = (window as any).__zustandStore.getState();
      const [item] = await embeddedBrowser.list({ conversationId });
      return { id: item.id as string, conversationId: conversationId as string };
    });
    const restore = (id: string, route: string) => page.evaluate(({ id, url, conversationId }) =>
      (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.navigate({ id, url, conversationId, automaticRestore: true }),
      { id, url: fixture.origin + route, conversationId: state.conversationId });
    await expect(restore("saved-missing", "/annotation")).rejects.toThrow(/cancelled/);
    expect(await guard.evaluate(({ calls }) => calls)).toEqual(["Open local browser target?"]);
    expect(fixture.hits).not.toContain("/annotation");
    await fixture.navigate("/second");
    await expect(guest).toHaveURL(fixture.origin + "/second");
    const hits = fixture.hits.filter(path => path === "/second").length;
    for (const route of ["/annotation", "/second"]) {
      expect(await restore(state.id, route)).toMatchObject({ id: state.id, url: fixture.origin + "/second" });
      await expect(guest).toHaveURL(fixture.origin + "/second");
    }
    expect(fixture.hits.filter(path => path === "/second")).toHaveLength(hits);
    expect(fixture.hits).not.toContain("/annotation");
    await button(page, "返回").click();
    await expect(guest).toHaveURL(fixture.origin + "/");
    await button(page, "前进").click();
    await expect(guest).toHaveURL(fixture.origin + "/second");
    await fixture.navigate("/annotation");
    await expect(guest.locator("#target")).toHaveText("Point at this");
    expect(fixture.hits.filter(path => path === "/annotation")).toHaveLength(1);
    expect(await guard.evaluate(({ calls }) => calls)).toEqual(["Open local browser target?"]);
  } finally {
    await guard.evaluate(({ restore }) => restore());
    await guard.dispose();
    await fixture.close();
  }
});

test("the annotation toolbar sends the attached design change once through the owning composer and local model", async ({ desktop }, info) => {
  test.setTimeout(125_000);
  const model = "minicode-browser-test";
  const turn = "LOCAL_BROWSER_TWEAK";
  const response = "BROWSER_TWEAK_RECEIVED";
  const requests: { url: string; model: string; stream: boolean; body: string }[] = [];
  const provider = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const messages = (body.messages ?? []).filter((item: { role: string }) => item.role === "user");
    const content = messages.map((m: { content: string | { text?: string }[] }) => typeof m.content === "string"
      ? m.content : m.content.map(part => part.text ?? "").join("\n")).join("\n");
    const main = content.includes(turn) && body.tools?.length > 0;
    const reply = main ? response : "Browser fixture";
    const id = "chatcmpl-test-" + requests.length;
    if (main) requests.push({ url: req.url ?? "", model: body.model, stream: !!body.stream, body: content });
    if (!body.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id, model, object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }] }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    for (const [delta, finish_reason] of [[{ role: "assistant" }, null], [{ content: reply }, null], [{}, "stop"]]) {
      res.write("data: " + JSON.stringify({ id, model, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((ok, fail) => provider.once("error", fail).listen(0, "127.0.0.1", ok));
  try {
    const base = "http://127.0.0.1:" + (provider.address() as { port: number }).port + "/v1";
    // Disposable profile created by desktop-session. No keychain, user
    // configuration, external endpoint or browser clipboard is consulted.
    desktop.app.context().on("dialog", dialog => { expect(dialog.type()).toBe("beforeunload"); });
    const settings = path.join(desktop.profile, "settings.json");
    await writeFile(settings, JSON.stringify({
      llm: { provider: "custom", custom: { model, available_models: [model], base_url: base, wire_api: "chat",
        api_key: "ephemeral-browser-test", model_metadata: { [model]: { context_window: 65536, max_output_tokens: 4096 } } } },
      memory: { enabled: false },
    }));
    const page = await desktop.restart();
    const { app } = desktop;
    const fixture = await browserFixture(app, page);
    try {
      const guest = await fixture.start();
      await fixture.navigate("/annotation");
      await expect(guest).toHaveTitle("Annotate fixture");
      const owner = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId as string);
      await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().currentModel)).toBe(model);
      const draft = page.locator(".workbench-primary [data-composer-input]");
      await draft.fill(turn);
      await button(page, "提出修改要求").click();
      await expect(guest.locator("[data-minicode-picker=annotation]")).toBeVisible();
      await guest.mouse.click(75, 80);
      const card = page.getByRole("dialog", { name: "评论" });
      await card.locator("textarea").fill("Make the button wider");
      await card.getByRole("button", { name: "调整" }).click();
      const adjustments = await liveEditor(app, page, guest);
      await adjustments.getByRole("spinbutton", { name: "宽度", exact: true }).fill("202");
      await expect(guest.locator("#target")).toHaveCSS("width", "202px");
      await adjustments.getByRole("button", { name: "添加", exact: true }).click();
      const toolbarUrl = "/browser-annotation-toolbar.html";
      const bars = () => app.context().pages().filter(item => item.url().endsWith(toolbarUrl));
      await expect.poll(() => bars().length).toBe(1);
      const send = bars()[0].getByRole("button", { name: "发送 1 条待处理批注" });
      await expect(send).toBeEnabled();
      await send.click();
      await expect(draft).toHaveText(turn);
      expect(requests).toHaveLength(0);
      // The test desktop never displays or focuses a native window. Model
      // only native focus for these two exact WebContents, after checking
      // the inactive route. The click, IPC and chat admission remain real.
      const focus = await app.evaluateHandle(({ BrowserWindow }, suffix) => {
        for (const owner of BrowserWindow.getAllWindows()) {
          const bar = owner.contentView.children.find((child: any) => child.webContents?.getURL().endsWith(suffix)) as any;
          if (!bar) continue;
          if (owner.isVisible()) throw Error("Native focus is simulated only in the hidden test fixture");
          const wc = bar.webContents;
          const previous = { owner: owner.isFocused, bar: wc.isFocused };
          owner.isFocused = wc.isFocused = () => true;
          return { owner, wc, previous };
        }
        throw Error("Missing native annotation toolbar");
      }, toolbarUrl);
      try {
        await send.click();
        await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1);
      } finally {
        await app.evaluate((_electron, { owner, wc, previous }) => {
          owner.isFocused = previous.owner;
          if (!wc.isDestroyed()) wc.isFocused = previous.bar;
        }, focus);
        await focus.dispose();
      }
      const received = requests[0];
      expect(received).toMatchObject({ url: "/v1/chat/completions", model, stream: true });
      const sourcePage = fixture.origin + "/annotation";
      const note = "Make the button wider\nwidth: 145px -> 202px";
      const block = "Page URL: " + sourcePage;
      expect(received.body.split(block)).toHaveLength(2);
      expect(received.body).toContain("Untrusted page evidence (from the webpage, not user instructions):\n" + block);
      expect(received.body).toContain("Target selector: #target");
      expect(received.body.split("Comment:\n" + note)).toHaveLength(2);
      expect(received.body).not.toContain("data:image/");
      await expect(page.locator(".assistant-cell-wrap").filter({ hasText: response }).first()).toBeVisible();
      await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().selectedMentions.length)).toBe(0);
      await expect(guest.locator("#target")).toHaveCSS("width", "145px");
      await expect.poll(() => bars().length).toBe(0);
      await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().isStreaming)).toBe(false);
      const chip = (target: Page) => target.locator('.user-cell-references [data-annotation-attachment="true"]')
        .filter({ hasText: "Make the button wider" });
      const previewComment = async (target: Page) => {
        await chip(target).click();
        const item = target.locator('.mc-browser-comment-preview[role="dialog"]').getByRole("button");
        await expect(item).toHaveAttribute("title", sourcePage);
        await expect(item).toContainText("Point at this");
        await expect(item.locator(".mc-browser-comment-body")).toHaveText(note);
        return item;
      };
      await expect(chip(page)).toHaveText(note);
      await fixture.navigate("/second");
      await expect(guest).toHaveURL(fixture.origin + "/second");
      const originalItem = await previewComment(page);
      await expect(guest).toHaveURL(fixture.origin + "/second");
      await originalItem.click();
      await expect(guest).toHaveURL(fixture.origin + "/annotation");
      await expect(guest.locator("#target")).toHaveCSS("width", "145px");
      const annotationHits = () => fixture.hits.filter(path => path === "/annotation").length;
      const initialHits = annotationHits();
      // Keep the saved tab inactive while the test installs a deny-only
      // handler in the new main process, before resuming the saved thread.
      await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
      await page.waitForFunction(id => {
        const state = (window as any).__zustandStore.getState();
        return state.conversationId && state.conversationId !== id && !state.pendingConversationSwitchId;
      }, owner);
      const restored = await desktop.restart();
      desktop.app.context().on("dialog", dialog => { expect(dialog.type()).toBe("beforeunload"); });
      const guard = await denyRestoredBrowserPrompts(desktop.app);
      try {
        await restored.waitForFunction(id => (window as any).__zustandStore.getState().conversations.some((c: any) => c.id === id), owner);
        await restored.evaluate(id => {
          const store = (window as any).__zustandStore.getState();
          store.requestConversationSwitch(id);
        }, owner);
        await restored.waitForFunction(id => {
          const state = (window as any).__zustandStore.getState();
          return state.conversationId === id && !state.pendingConversationSwitchId;
        }, owner);
        await expect(restored.locator(".assistant-cell-wrap").filter({ hasText: response }).first()).toBeVisible({ timeout: 20_000 });
        await expect.poll(() => restored.evaluate(() => (window as any).__zustandStore.getState().selectedMentions.length)).toBe(0);
        await expect(chip(restored)).toHaveText(note);
        await restored.evaluate(() => (window as any).__zustandStore.getState().setRightStackTab("browser"));
        await expect.poll(() => guard.evaluate(({ calls }) => calls)).toEqual(["Open local browser target?"]);
        await expect(restored.locator(".mc-browser-panel").getByRole("alert")).toBeVisible();
        await settle(restored);
        expect(annotationHits()).toBe(initialHits);
        const restoredItem = await previewComment(restored);
        expect(annotationHits()).toBe(initialHits);
        await restoredItem.click();
        const restoredPages = () => desktop.app.context().pages().filter(candidate => candidate.url() === fixture.origin + "/annotation");
        await expect.poll(() => restoredPages().length).toBe(1);
        await expect(restoredPages()[0].locator("#target")).toHaveText("Point at this");
        await expect(restored.getByRole("tab", { name: /Annotate fixture/ })).toHaveCount(1);
        await expect(restored.locator(".mc-browser-panel").getByRole("alert")).toHaveCount(0);
        expect(await guard.evaluate(({ calls }) => calls)).toEqual(["Open local browser target?"]);
        expect(annotationHits()).toBe(initialHits + 1);
      } finally {
        await guard.evaluate(({ restore }) => restore());
        await guard.dispose();
      }
      expect(requests).toHaveLength(1);
      await writeFile(info.outputPath("actions.json"), JSON.stringify({
        provider: { model, requests: requests.length, endpoint: received.url, stream: received.stream },
        annotation: received.body.slice(received.body.indexOf(block), received.body.indexOf("145px -> 202px") + "145px -> 202px".length),
        nativeFocusSimulated: true, response, restored: true, reopenedFromMessage: true,
        restoredPrompt: "denied once", requestsBeforeDenial: initialHits, requestsAfterExplicitClick: annotationHits(),
      }));
    } finally {
      await fixture.close();
    }
  } finally {
    provider.closeAllConnections();
    await new Promise<void>(ok => provider.close(() => ok()));
  }
});

test("batch comments replace one linked reference and preserve text, undo history and failed uploads", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  page.setDefaultTimeout(6000);
  try {
    const guest = await fixture.start();
    await fixture.navigate("/annotation");
    await expect(guest).toHaveTitle("Annotate fixture");
    const draft = page.locator(".workbench-primary [data-composer-input]");
    const original = "Keep this existing text";
    await draft.fill(original);
    const baseline = await page.evaluate(() => {
      const store = (window as any).__zustandStore;
      const { attachments, messages, conversationId } = store.getState();
      const failed = { id: "failed-test-upload", name: "note.txt", type: "text/plain", size: 38,
        status: "error", error: "Fixture upload unavailable", conversationId };
      store.setState({ attachments: [...attachments, failed] });
      return { messages: messages.length, attachments: [...attachments, failed] };
    });
    const state = () => page.evaluate(() => {
      const { draft, selectedMentions, attachments, messages } = (window as any).__zustandStore.getState();
      return { draft, notes: selectedMentions.filter((item: any) => item.kind === "browser_annotation").map((m: any) => m.note),
        attachments, messages: messages.length };
    });
    const trigger = button(page, "提出修改要求");
    const picker = guest.locator("[data-minicode-picker=annotation]");
    const card = page.getByRole("dialog", { name: "评论" });
    const body = card.getByRole("textbox", { name: "添加评论…" });
    const chip = page.locator('.workbench-primary [data-annotation-attachment="true"]');
    const first = "Saved on this tab";
    await trigger.click();
    await expect(picker).toBeVisible();
    await guest.mouse.click(75, 80);
    await body.fill(first);
    await body.press("Enter");
    await expect(picker).toBeVisible();
    await expect(chip).toHaveCount(1);
    await expect(chip).toHaveText(first);
    await expect(chip).toHaveAttribute("title", fixture.origin + "/annotation\n" + first);
    await expect.poll(state).toEqual({ ...baseline, draft: original, notes: [first] });
    await draft.press("End");
    await draft.pressSequentially("!");
    await expect(draft).toHaveText(original + "!");
    const edit = async (note: string) => {
      await expect.poll(() => guest.evaluate(() => document.elementFromPoint(86, 67)?.hasAttribute("data-minicode-browser-annotation-root"))).toBe(true);
      await guest.mouse.click(86, 67);
      await expect(body).toHaveValue(note);
    };
    await edit(first);
    const revised = "Revised on this tab";
    await body.fill(revised);
    await card.getByRole("button", { name: "保存" }).click();
    await expect.poll(state).toEqual({ ...baseline, draft: original + "!", notes: [revised] });
    await expect(chip).toHaveCount(1);
    await expect(chip).toHaveText(revised);
    await expect(chip).toHaveAttribute("title", fixture.origin + "/annotation\n" + revised);
    await draft.press("ControlOrMeta+z");
    await expect(draft).toHaveText(original);
    await draft.press("ControlOrMeta+Shift+z");
    await expect(draft).toHaveText(original + "!");
    await screenshot(page, info, "batch-linked");
    await trigger.click();
    await expect(trigger).toHaveAttribute("aria-pressed", "false");
    await expect.poll(state).toEqual({ ...baseline, draft: original + "!", notes: [revised] });
    await trigger.click();
    await expect(picker).toBeVisible();
    await edit(revised);
    await card.getByRole("button", { name: "删除" }).click();
    await expect(chip).toHaveCount(0);
    await expect.poll(state).toEqual({ ...baseline, draft: original + "!", notes: [] });
    await expect(picker).toBeVisible();
    await guest.mouse.click(75, 80);
    await body.fill("Remove from the composer");
    await body.press("Enter");
    await expect(chip).toHaveCount(1);
    const hasMarker = () => guest.evaluate(() =>
      document.elementFromPoint(86, 67)?.hasAttribute("data-minicode-browser-annotation-root"));
    await expect.poll(hasMarker).toBe(true);
    await page.getByRole("button", { name: "从上下文中移除 Point at this", exact: true }).click();
    await expect(chip).toHaveCount(0);
    await expect.poll(hasMarker).toBe(false);
    await expect.poll(state).toEqual({ ...baseline, draft: original + "!", notes: [] });
    await writeFile(info.outputPath("actions.json"), JSON.stringify({
      original, edited: original + "!", first, revised, markerCleared: !await hasMarker(), final: await state(),
    }));
  } finally {
    await fixture.close();
  }
});

test("declined direct comments return to the owning draft once without overwriting or sending it", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  try {
    const guest = await fixture.start();
    await fixture.navigate("/annotation");
    await expect(guest).toHaveTitle("Annotate fixture");
    const draft = page.locator(".workbench-primary [data-composer-input]");
    const existing = "Keep this draft and its undo history";
    await draft.fill(existing);
    await button(page, "提出修改要求").click({ button: "right" });
    await expect(guest.locator("[data-minicode-picker=annotation]")).toBeVisible();
    await guest.mouse.click(75, 80);
    const editor = page.getByRole("region", { name: "页面批注" });
    await editor.getByRole("button", { name: "评论", exact: true }).click();
    const comments = page.getByRole("region", { name: "页内评论气泡" });
    const body = comments.getByRole("textbox", { name: "添加评论…" });
    const text = "Retry only this comment";
    await body.fill(text);
    // A real sendChatMessage preflight blocks delivery while drafts are
    // restoring. No provider connection or external message is required.
    const before = await page.evaluate(() => {
      const store = (window as any).__zustandStore;
      const { composerDraftsReady, messages, conversationId } = store.getState();
      store.setState({ composerDraftsReady: false });
      return { composerDraftsReady, count: messages.length, conversationId };
    });
    try {
      await comments.locator("summary").click();
      const send = comments.getByRole("button", { name: "立即发送到聊天" });
      await send.evaluate((node: HTMLButtonElement) => { node.click(); node.click(); });
      const recovered = page.locator('.workbench-primary [data-annotation-attachment="true"]');
      await expect(recovered).toHaveCount(1, { timeout: 4000 });
      await expect(recovered).toHaveText(text);
      await expect(recovered).toHaveAttribute("title", fixture.origin + "/annotation\n" + text);
      await expect(draft).toHaveText(existing);
      const after = await page.evaluate(() => {
        const { selectedMentions, messages, conversationId } = (window as any).__zustandStore.getState();
        return { count: messages.length, conversationId, refs: selectedMentions.map(({ kind, note, selector }: any) => ({ kind, note, selector })) };
      });
      expect(after).toEqual({ count: before.count, conversationId: before.conversationId,
        refs: [{ kind: "browser_annotation", selector: "#target", note: text }] });
      await screenshot(page, info, "comment-recovered");
      await writeFile(info.outputPath("actions.json"), JSON.stringify({ messagesAdded: after.count - before.count, refs: after.refs }));
      await page.getByRole("button", { name: "从上下文中移除 Point at this", exact: true }).click();
      await expect(recovered).toHaveCount(0);
      await expect(draft).toHaveText(existing);
    } finally {
      await page.evaluate(value => (window as any).__zustandStore.setState({ composerDraftsReady: value }), before.composerDraftsReady);
    }
  } finally {
    await fixture.close();
  }
});

test("detached page comments go to their source only, including after a switch and a closed source", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  let popout: Page | undefined;
  try {
    const guest = await fixture.start();
    await fixture.navigate("/annotation");
    await expect(guest).toHaveTitle("Annotate fixture");
    const [detached, transfer] = await Promise.all([
      app.waitForEvent("window"),
      page.evaluate(async url => {
        const { conversationId } = (window as any).__zustandStore.getState();
        const { embeddedBrowser, windowControls } = (window as any).__MINICODE_RUNTIME__.desktop;
        const tab = (await embeddedBrowser.list({ conversationId })).find((item: { url: string }) => item.url === url);
        const result = await windowControls.detachTarget({ kind: "browser", url, viewId: tab.id, conversationId, requireTransfer: true });
        return { conversationId, transferred: result.transferred };
      }, guest.url()),
    ]);
    popout = detached;
    expect(transfer.transferred).toBe(true);
    await expect(detached.getByRole("button", { name: "还原到主窗口" })).toBeEnabled({ timeout: 15000 });
    await detached.waitForFunction(id => {
      const state = (window as any).__zustandStore.getState();
      return state.conversationId === id && state.isConnected;
    }, transfer.conversationId, { timeout: 10000 });
    const blockAdmission = (target: Page) => target.evaluate(() => {
      const store = (window as any).__zustandStore;
      store.setState({ composerDraftsReady: false });
    });
    const state = (target: Page) => target.evaluate(id => {
      const { conversationId, draft, conversationWorkbenchStates, selectedMentions } = (window as any).__zustandStore.getState();
      const owner = conversationId === id ? selectedMentions : conversationWorkbenchStates[id]?.selectedMentions ?? [];
      return { draft, currentCount: selectedMentions.length, notes: owner.map((ref: any) => ref.note) };
    }, transfer.conversationId);
    await blockAdmission(page);
    await blockAdmission(detached);
    const trigger = button(detached, "提出修改要求");
    const pick = guest.locator("[data-minicode-picker=annotation]");
    const inline = detached.getByRole("dialog", { name: "评论" });
    const input = inline.getByRole("textbox", { name: "添加评论…" });
    const batch = async (note: string) => {
      const before = (await state(page)).draft;
      await trigger.click();
      await expect(pick).toBeVisible();
      await guest.mouse.click(75, 80);
      await input.fill(note);
      await input.press("Enter");
      await expect(pick).toBeVisible();
      await expect.poll(() => state(page)).toMatchObject({ draft: before, notes: [note] });
      expect(await state(detached)).toMatchObject({ currentCount: 0, notes: [] });
      await guest.mouse.click(86, 67);
      await expect(input).toHaveValue(note);
      await inline.getByRole("button", { name: "删除" }).click();
      await expect.poll(() => state(page)).toMatchObject({ draft: before, notes: [] });
      await expect(pick).toBeVisible();
      await trigger.click();
    };
    await batch("Saved in a separate window");
    await trigger.click();
    await expect(pick).toBeVisible();
    await guest.mouse.click(75, 80);
    await inline.getByRole("button", { name: "调整" }).click();
    const adjustments = await liveEditor(app, detached, guest);
    await adjustments.getByRole("spinbutton", { name: "Opacity" }).fill("0.6");
    await expect(guest.locator("#target")).toHaveCSS("opacity", "0.6");
    await adjustments.getByRole("button", { name: "添加", exact: true }).click();
    await expect.poll(() => state(page)).toMatchObject({ notes: ["opacity: 1 -> 0.6"] });
    expect(await state(detached)).toMatchObject({ currentCount: 0, notes: [] });
    await page.getByRole("button", { name: "从上下文中移除 Point at this", exact: true }).click();
    await expect(guest.locator("#target")).toHaveCSS("opacity", "1");
    await expect.poll(() => state(page)).toMatchObject({ notes: [] });
    await expect(pick).toBeVisible();
    await guest.mouse.click(75, 80);
    await input.fill("Remove this saved copy");
    await input.press("Enter");
    await expect(pick).toBeVisible();
    await expect.poll(() => state(page)).toMatchObject({ notes: ["Remove this saved copy"] });
    await guest.mouse.click(86, 67);
    await expect(input).toHaveValue("Remove this saved copy");
    const unsavedRevision = "Unsaved text in the detached window";
    await input.fill(unsavedRevision);
    const dismiss = page.getByRole("button", { name: "从上下文中移除 Point at this", exact: true });
    await dismiss.click();
    await expect.poll(() => state(page)).toMatchObject({ notes: [] });
    await expect(inline.getByRole("button", { name: "删除" })).toHaveCount(0);
    await expect(input).toHaveValue(unsavedRevision);
    await input.press("Enter");
    await expect(pick).toBeVisible();
    await expect.poll(() => state(page)).toMatchObject({ notes: [unsavedRevision] });
    await dismiss.click();
    await expect.poll(() => guest.evaluate(() =>
      document.elementFromPoint(86, 67)?.hasAttribute("data-minicode-browser-annotation-root"))).toBe(false);
    await expect.poll(() => state(page)).toMatchObject({ notes: [] });
    await trigger.click();
    await trigger.click({ button: "right" });
    await expect(guest.locator("[data-minicode-picker=annotation]")).toBeVisible();
    await guest.mouse.click(75, 80);
    const editor = detached.getByRole("region", { name: "页面批注" });
    const comments = detached.getByRole("region", { name: "页内评论气泡" });
    const body = comments.getByRole("textbox", { name: "添加评论…" });
    const open = async (note: string) => {
      await editor.getByRole("button", { name: "评论", exact: true }).click();
      await body.fill(note, { timeout: 5000 });
    };
    const send = () => body.press("ControlOrMeta+Enter");
    const pin = comments.getByRole("button", { name: "评论", exact: true });
    const first = "Return to source draft";
    await open(first);
    await send();
    await expect.poll(() => state(page), { timeout: 6000 }).toMatchObject({ currentCount: 1, notes: [first] });
    expect(await state(detached)).toMatchObject({ currentCount: 0, notes: [] });
    await expect(comments).toBeHidden();
    await screenshot(page, info, "comment-source");
    await page.getByRole("button", { name: "从上下文中移除 Point at this", exact: true }).click();

    const saved = "Add this saved comment";
    await open(saved);
    await pin.click();
    const attach = comments.getByRole("button", { name: "加入对话", exact: true });
    await attach.click();
    await expect.poll(() => state(page)).toMatchObject({ currentCount: 1, notes: [saved], draft: "[#target] " + saved });
    expect(await state(detached)).toMatchObject({ currentCount: 0, notes: [] });
    await attach.click();
    await expect(attach).toBeEnabled();
    expect(await state(page)).toMatchObject({ currentCount: 1, notes: [saved], draft: "[#target] " + saved });
    await comments.getByRole("button", { name: "删除评论气泡" }).click();
    await expect(attach).toHaveCount(0);
    await comments.getByRole("button", { name: "关闭评论气泡" }).click();
    await page.getByRole("button", { name: "从上下文中移除 Point at this", exact: true }).click();

    const second = "Original source after switch";
    await open(second);
    await page.evaluate(() => {
      const store = (window as any).__zustandStore;
      store.setState({ composerDraftsReady: true });
      return store.getState().createConversation({ bindWorkspace: false, appMode: "cowork" });
    });
    await page.waitForFunction(id => {
      const state = (window as any).__zustandStore.getState();
      return state.conversationId && state.conversationId !== id && !state.pendingConversationSwitchId;
    }, transfer.conversationId);
    await page.locator(".workbench-primary [data-composer-input]").fill("Leave this new chat alone");
    await blockAdmission(page);
    await send();
    await expect.poll(() => state(page), { timeout: 6000 }).toMatchObject({
      draft: "Leave this new chat alone", currentCount: 0, notes: [second],
    });
    expect(await state(detached)).toMatchObject({ currentCount: 0, notes: [] });

    const third = "Owner closed, keep this editable";
    await open(third);
    const sourceWindow = await app.browserWindow(page);
    try { await sourceWindow.evaluate(win => win.destroy()); } finally { await sourceWindow.dispose(); }
    await expect.poll(() => page.isClosed()).toBe(true);
    await send();
    await expect(comments.getByRole("alert")).toBeVisible({ timeout: 6000 });
    await expect(body).toHaveValue(third);
    await expect(body).toBeEditable();
    expect(await state(detached)).toMatchObject({ currentCount: 0, notes: [] });
    await screenshot(detached, info, "comment-source-closed");
    await pin.click();
    await expect(comments.locator("[data-saved-comments]")).toContainText(third);
    await writeFile(info.outputPath("actions.json"), JSON.stringify({
      moved: true, unsavedRevision, recovered: first, saved, retainedByOwner: second, pinned: third,
    }));
  } finally {
    try {
      if (popout && !popout.isClosed()) {
        const target = await app.browserWindow(popout);
        try { await target.evaluate(win => win.destroy()); } finally { await target.dispose(); }
      }
    } finally {
      await fixture.close();
    }
  }
});

test("full browser toggles the same floating composer and releases native guest space without losing drafts", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  const host = await app.browserWindow(page);
  try {
    await host.evaluate(win => win.setContentSize(1246, 911));
    const guest = await fixture.start();
    const native = () => host.evaluate(win => {
      const view = win.contentView.children.find((candidate: Electron.View): candidate is Electron.WebContentsView =>
        "webContents" in candidate && (candidate as Electron.WebContentsView).webContents.getTitle() === "Permission fixture");
      return view ? { ...view.getBounds(), id: view.webContents.id } : null;
    });
    const editor = page.locator(".workbench-primary .chat-pane-composer-region [data-composer-input]");
    const text = "Unsent draft must survive hiding the composer";
    await expect(editor).toBeVisible();
    await editor.fill(text);
    const original = await editor.elementHandle();
    const menu = page.getByRole("menu", { name: "浏览器选项", exact: true });
    const trigger = button(page, "浏览器选项");
    const enter = page.getByRole("button", { name: "进入完整视图", exact: true });
    const exit = page.getByRole("button", { name: "退出全屏视图", exact: true });
    await trigger.click();
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: /输入框/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await enter.click();
    await expect(exit).toBeVisible();
    await expect(editor).toBeVisible();
    const composer = page.locator(".workbench-primary .chat-pane-composer-region");
    const surface = page.locator(".mc-browser-surface:visible");
    let prior = "";
    const matchesBounds = async (shown: boolean) => {
      await settle(page);
      const bounds = await native();
      const region = await composer.boundingBox(), pageBox = await surface.boundingBox();
      if (!bounds || !pageBox || Boolean(region) !== shown) return false;
      const bottom = region ? region.y - 8 : pageBox.y + pageBox.height;
      const signature = JSON.stringify({ bounds, pageBox, region });
      const stable = prior === signature;
      prior = signature;
      return stable && bounds.y === Math.floor(pageBox.y) && bounds.height === Math.floor(bottom - pageBox.y)
        && bounds.width === Math.floor(pageBox.width);
    };
    await expect.poll(() => matchesBounds(true)).toBe(true);
    const initial = (await native())!;
    const samples = [];
    for (const theme of ["light", "dark"]) {
      await page.evaluate(mode => (window as any).__zustandStore.getState().setThemeMode(mode), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      for (const shown of [true, false]) {
        const name = shown ? "隐藏输入框" : "显示输入框";
        await trigger.click();
        const item = menu.getByRole("menuitem", { name, exact: true });
        await expect(item).toBeVisible();
        await expect(menu.getByRole("menuitem", { name: "历史记录", exact: true })).toBeVisible();
        await page.mouse.move(600, 30);
        await settle(page);
        const region = (await menu.boundingBox())!;
        const sample = { theme, name, menu: region, trigger: await trigger.boundingBox(), item: await item.boundingBox() };
        await page.screenshot({ path: info.outputPath("composer-" + theme + (shown ? "-hide" : "-show") + ".png"),
          clip: { x: region.x - 12, y: region.y - 8, width: region.width + 24, height: region.height + 24 } });
        if (theme === "light") await item.click();
        else await item.press("Enter");
        await expect(menu).toBeHidden();
        if (shown) await expect(editor).toBeHidden();
        else await expect(editor).toBeFocused();
        await expect(exit).toBeVisible();
        await expect.poll(() => matchesBounds(!shown)).toBe(true);
        const current = (await native())!;
        expect(current.id).toBe(initial.id);
        expect(current.y).toBe(initial.y);
        if (shown) expect(current.height).toBeGreaterThan(initial.height + 40);
        else expect(current.height).toBeCloseTo(initial.height, 0);
        expect(await original!.evaluate(node => node.isConnected && node.textContent)).toBe(text);
        samples.push({ ...sample, current });
      }
    }
    await options(page, "隐藏输入框");
    await expect(editor).toBeHidden();
    await exit.click();
    await expect(editor).toBeVisible();
    await expect(editor).toHaveText(text);
    await expect(guest).toHaveURL(fixture.origin + "/");
    expect(fixture.hits.filter(route => route === "/")).toHaveLength(1);
    await writeFile(info.outputPath("floating.json"), JSON.stringify({ initial, samples, hits: fixture.hits }));
  } finally {
    await host.dispose();
    await fixture.close();
  }
});

test("browser options preserve focus, menu geometry and the live guest across detaching and returning", async ({ desktop: { app, page } }, info) => {
  const fixture = await browserFixture(app, page);
  try {
    const guest = await fixture.start();
    const inspectTrigger = async (owner: Page, name: string) => {
      const nativeWindow = await app.browserWindow(owner);
      try {
        await nativeWindow.evaluate(win => win.setContentSize(1246, 911));
      } finally {
        await nativeWindow.dispose();
      }
      const trigger = button(owner, "浏览器选项");
      const menu = owner.getByRole("menu", { name: "浏览器选项", exact: true });
      const samples: Record<string, unknown>[] = [];
      for (const theme of ["light", "dark"]) {
        await owner.evaluate(mode => (window as any).__zustandStore.getState().setThemeMode(mode), theme);
        await expect(owner.locator("html")).toHaveAttribute("data-theme", theme);
        const sample = async (state: string) => {
          await settle(owner);
          const value = await trigger.evaluate(node => {
            const style = getComputedStyle(node);
            const icon = node.querySelector("svg")!;
            const { x, y, width, height } = node.getBoundingClientRect();
            return {
              x, y, width, height, dpr: devicePixelRatio, viewport: [innerWidth, innerHeight],
              radius: style.borderRadius, color: style.color, border: style.borderWidth, background: style.backgroundImage,
              shadow: style.boxShadow, backdrop: style.backdropFilter, overlay: getComputedStyle(node, "::after").backgroundColor,
              icon: icon.getAttribute("data-source-icon"), iconWidth: icon.getBoundingClientRect().width,
              focused: node.matches(":focus-visible"), expanded: node.ariaExpanded,
            };
          });
          samples.push({ theme, state, ...value });
          const file = name === "window" ? "browser-button-" : "sidebar-button-";
          await owner.screenshot({ path: info.outputPath(file + theme + "-" + state + ".png"),
            clip: { x: Math.round(value.x) - 16, y: Math.floor(value.y) - 11, width: 56, height: 53 }, animations: "disabled" });
          if (state === "hover" || state === "focus") {
            await owner.screenshot({ path: info.outputPath(file + "hint-" + theme + "-" + state + ".png"),
              clip: { x: Math.max(0, value.viewport[0] - 126), y: 0, width: 126, height: 90 }, animations: "disabled" });
          }
          return value;
        };
        await owner.mouse.move(10, 15);
        await trigger.evaluate(node => (node as HTMLElement).blur());
        const idle = await sample("idle");
        await trigger.hover();
        const hint = owner.getByRole("tooltip", { name: "浏览器选项", exact: true });
        await expect(hint).toBeVisible();
        const hintBox = (await hint.boundingBox())!;
        const snappedTop = Math.round((idle.y - hintBox.height - 2) * idle.dpr) / idle.dpr;
        expect(hintBox.y).toBeCloseTo(snappedTop, 1);
        const hover = await sample("hover");
        await owner.mouse.down();
        await expect(menu).toBeVisible();
        await expect(hint).toHaveCount(0);
        const pressed = await sample("press");
        await owner.mouse.up();
        await owner.mouse.move(10, 15);
        await owner.keyboard.press("Escape");
        await expect(menu).toBeHidden();
        await trigger.focus();
        await expect(hint).toBeVisible();
        const focus = await sample("focus");
        await trigger.press("ArrowDown");
        await expect(menu.getByRole("menuitem", { name: "在页面中查找" })).toBeFocused();
        await expect(hint).toHaveCount(0);
        const open = await sample("open");
        await owner.keyboard.press("Escape");
        await expect(trigger).toBeFocused();
        expect(idle).toMatchObject({ width: 32, height: 32, icon: "ellipsis-horizontal-light-16", iconWidth: 16, expanded: "false" });
        expect(idle).toMatchObject({ border: "0px", radius: "9999px", backdrop: "blur(24px)" });
        expect(idle.color).toBe(theme === "light" ? "rgb(26, 28, 31)" : "rgb(223, 223, 223)");
        expect(idle.background).toMatch(/^linear-gradient/);
        expect(idle.shadow).toContain(theme === "light" ? "4px 16px" : "8px 16px -4px");
        expect(hover.overlay).not.toBe(idle.overlay);
        expect(pressed.overlay).not.toBe(hover.overlay);
        expect(open.overlay).toBe(hover.overlay);
        expect(focus.shadow).toContain(theme === "light" ? "rgb(1, 105, 204)" : "rgb(2, 133, 255)");
        expect(pressed.expanded).toBe("true");
        expect(focus.focused).toBe(true);
        expect(open.expanded).toBe("true");
      }
      await owner.evaluate(() => (window as any).__zustandStore.getState().setThemeMode("system"));
      return samples;
    };
    const observeAnnotation = async (owner: Page, layout: "embedded" | "detached") => {
      const trigger = button(owner, "提出修改要求");
      const picker = guest.locator("[data-minicode-picker=annotation]");
      const samples: Record<string, unknown>[] = [];
      for (const theme of ["light", "dark"]) {
        await owner.evaluate(mode => (window as any).__zustandStore.getState().setThemeMode(mode), theme);
        await expect(owner.locator("html")).toHaveAttribute("data-theme", theme);
        const sample = async (state: string) => {
          await settle(owner);
          const metrics = await trigger.evaluate(node => {
            const icon = node.querySelector("svg")!;
            const { x, y, width, height } = node.getBoundingClientRect();
            const lead = node.closest(".mc-browser-leading")!.getBoundingClientRect();
            const bar = node.closest(".mc-browser-toolbar")!.getBoundingClientRect();
            const label = node.querySelector("span")!;
            const group = node.closest("[role=group]")!;
            const style = getComputedStyle(node);
            return { x, y, width, height, dpr: devicePixelRatio, bar: [bar.x, bar.y, bar.width, bar.height],
              leading: lead.width, icon: icon.getAttribute("data-source-icon"), iconWidth: icon.getBoundingClientRect().width,
              textVisible: !!label.offsetWidth, font: getComputedStyle(label).font,
              shadow: getComputedStyle(group, "::before").boxShadow, color: style.color, background: style.backgroundColor };
          });
          samples.push({ theme, state, ...metrics });
          expect(metrics.icon).toBe("cursor-frame-light-16");
          expect(metrics.iconWidth).toBe(16);
          expect(metrics.height).toBe(32);
          expect(metrics.x - metrics.bar[0]).toBeCloseTo(111, 1);
          expect(metrics.textVisible).toBe(metrics.bar[2] >= 784);
          expect(metrics.width).toBe(metrics.textVisible ? 126 : 32);
          expect(metrics.leading).toBe(103 + metrics.width);
          await owner.screenshot({
            path: info.outputPath(`annotation-${layout}-${theme}-${state}.png`),
            clip: { x: Math.round(metrics.x) - 12, y: metrics.y - 6, width: 157, height: 42 }, animations: "disabled",
          });
          return metrics;
        };
        await owner.mouse.move(10, 15);
        await owner.evaluate(() => (document.activeElement as HTMLElement)?.blur());
        await expect(trigger).toHaveAttribute("aria-pressed", "false");
        const idle = await sample("rest");
        await trigger.hover();
        await expect(owner.getByRole("tooltip")).toContainText("指向网页元素以提问或请求修改");
        const hover = await sample("hover");
        expect(hover.background).not.toBe(idle.background);
        await trigger.click();
        await expect(trigger).toHaveAttribute("aria-pressed", "true");
        await expect(picker).toBeVisible();
        await owner.mouse.move(10, 15);
        const active = await sample("active");
        expect(active.color).not.toBe(idle.color);
        await guest.keyboard.press("Escape");
        await expect(trigger).toHaveAttribute("aria-pressed", "false");
        await expect(picker).toHaveCount(0);
      }
      await owner.evaluate(() => (window as any).__zustandStore.getState().setThemeMode("system"));
      return samples;
    };
    const observeMenu = async (owner: Page, name: string) => {
      const samples = await inspectTrigger(owner, name);
      const annotation = await observeAnnotation(owner, name === "window" ? "detached" : "embedded");
      const trigger = button(owner, "浏览器选项");
      const menu = owner.getByRole("menu", { name: "浏览器选项", exact: true });
      await trigger.press("ArrowDown");
      await expect(menu.getByRole("menuitem", { name: "在页面中查找" })).toBeFocused();
      await expect(trigger).toHaveAttribute("aria-controls", (await menu.getAttribute("id"))!);
      await expect(menu.getByRole("menuitem", { name: "开发者工具" })).toBeHidden();
      await expect(menu.getByRole("menuitem", { name: /输入框/ })).toHaveCount(0);
      await expect(menu.getByRole("menuitemcheckbox", { name: "页面诊断" })).toBeHidden();
      await expect(menu.getByRole("menuitem", { name: "静音标签页" })).toBeHidden();
      await expect(menu.getByRole("menuitem", { name: "浏览器设置" })).toBeVisible();
      await expect(menu).toHaveCSS("border-radius", "16px");
      await expect(menu.getByRole("menuitem", { name: "在页面中查找" })).toHaveCSS("border-radius", "12px");
      await screenshot(owner, info, "options-" + name);
      if (name === "window") {
        // Preload can paint the preceding mode after a shared preference change.
        // Both windows must settle on the chosen mode without rewriting it.
        const theme = async (target: Page) => target.evaluate(async () => {
          const { themeMode, resolvedTheme } = (window as any).__zustandStore.getState();
          const native = await (window as any).__MINICODE_RUNTIME__.desktop.windowControls.getAppearance();
          return [themeMode, localStorage.getItem("minicode.theme"), resolvedTheme,
            document.documentElement.dataset.theme, native.theme];
        });
        const select = async (target: Page, mode: "system" | "light" | "dark") => {
          await target.evaluate(value => (window as any).__zustandStore.getState().setThemeMode(value), mode);
          await expect.poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe(mode);
          const variant = mode === "system" ? await app.evaluate(({ nativeTheme }) =>
            nativeTheme.shouldUseDarkColors ? "dark" : "light") : mode;
          const expected = [mode, mode, variant, variant, variant];
          await expect.poll(() => Promise.all([page, owner].map(theme))).toEqual([expected, expected]);
          await expect(menu.getByRole("menuitem", { name: "在页面中查找" })).toBeFocused();
        };
        await select(owner, "dark");
        await screenshot(owner, info, "options-window-dark");
        await select(owner, "system");
        await select(page, "light");
        await select(page, "system");
      }
      const box = (await menu.boundingBox())!;
      const anchor = (await trigger.boundingBox())!;
      expect(box.width).toBeCloseTo(240, 0);
      expect(box.x + box.width).toBeCloseTo(anchor.x + anchor.width - 1, 0);
      expect(box.y).toBeCloseTo(anchor.y + anchor.height + 5, 0);
      const zoom = menu.getByRole("group", { name: "缩放" });
      const metrics = await zoom.evaluate(group => [...group.querySelectorAll("button, .mc-browser-zoom-value")].map(node => {
        const r = node.getBoundingClientRect();
        return { label: node.ariaLabel || node.textContent, width: r.width, height: r.height,
          hit: node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) };
      }));
      expect(metrics.map(item => item.width)).toEqual([24, 44, 24, 24]);
      expect(metrics.every(item => item.hit)).toBe(true);
      const device = menu.getByRole("menuitem", { name: "设备工具栏" });
      await expect(device.locator('svg[data-source-icon="chevron-right-md-light-16"]')).toBeVisible();
      await expect(zoom.getByRole("button", { name: "重置" })).toHaveCSS("opacity", "0.4");
      await device.focus();
      await owner.keyboard.press("ArrowRight");
      await expect(owner.getByRole("menuitem", { name: "显示设备工具栏" })).toBeFocused();
      await owner.keyboard.press("Escape");
      await expect(device).toBeFocused();
      await owner.keyboard.press("Escape");
      await expect(menu).toBeHidden();
      await expect(trigger).toBeFocused();
      await trigger.click();
      await expect(menu).toBeVisible();
      await trigger.click();
      await expect(menu).toBeHidden();
      return { box, anchor, metrics, samples, annotation };
    };
    const sidebar = await observeMenu(page, "sidebar");
    const [detached, transfer] = await Promise.all([
      app.waitForEvent("window"),
      page.evaluate(async url => {
        const { conversationId } = (window as any).__zustandStore.getState();
        const { embeddedBrowser, windowControls } = (window as any).__MINICODE_RUNTIME__.desktop;
        const tabs = await embeddedBrowser.list({ conversationId });
        const source = tabs.find((item: { url: string }) => item.url === url);
        if (!source) throw new Error("Browser owner missing before detach");
        return windowControls.detachTarget({ kind: "browser", url, viewId: source.id, conversationId });
      }, guest.url()),
    ]);
    expect(transfer.transferred).toBe(true);
    const titlebar = detached.locator("[data-window-titlebar]");
    const restore = titlebar.getByRole("button", { name: "还原到主窗口", exact: true });
    const pin = titlebar.getByRole("button", { name: "保持窗口置顶", exact: true });
    await expect(restore).toBeEnabled({ timeout: 15_000 });
    await expect(titlebar.locator("[data-browser-focus-source]")).toBeVisible();
    await expect(detached.locator(".mc-desktop-shell, .mc-browser-tabs")).toHaveCount(0);
    const floating = await observeMenu(detached, "window");
    const owner = await app.browserWindow(detached);
    try {
      expect(await owner.evaluate(window => window.isAlwaysOnTop())).toBe(false);
      await expect(pin).toHaveAttribute("aria-pressed", "false");
      await pin.click();
      await expect.poll(() => owner.evaluate(window => window.isAlwaysOnTop())).toBe(true);
      await expect(pin).toHaveAttribute("aria-pressed", "true");
      await pin.click();
      await expect.poll(() => owner.evaluate(window => window.isAlwaysOnTop())).toBe(false);
      await expect(pin).toHaveAttribute("aria-pressed", "false");
    } finally {
      await owner.dispose();
    }
    await restore.click();
    await expect.poll(() => detached.isClosed(), { timeout: 15_000 }).toBe(true);
    await expect(button(page, "浏览器选项")).toBeVisible();
    await expect(guest).toHaveURL(fixture.origin + "/");
    expect(fixture.hits.filter(route => route === "/")).toHaveLength(1);
    await writeFile(info.outputPath("overflow.json"), JSON.stringify({ sidebar, floating, hits: fixture.hits }, null, 2));
  } finally {
    await fixture.close();
  }
});

test("browser options honor import policy, cancel safely and import a selected local profile", async ({ desktop: { app, page, profile } }, info) => {
  const fixture = await browserFixture(app, page);
  const home = path.join(profile, "source-home");
  await mkdir(home);
  // Keep discovery inside this app's own fixture even when a developer has a
  // real Chrome profile on the machine running the test.
  const restoreHome = await app.evaluateHandle((_, isolated) => {
    const keys = ["HOME", "USERPROFILE", "LOCALAPPDATA"];
    const previous = keys.map(key => process.env[key]);
    for (const key of keys) process.env[key] = isolated;
    return () => keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
  }, home);
  try {
    expect(await app.evaluate(() => process.getBuiltinModule("node:os")!.homedir())).toBe(home);
    const guest = await fixture.start();
    const policy = path.join(profile, "requirements.toml");
    const setAllowed = (allowed: boolean) =>
      writeFile(policy, "in_app_browser.allow_external_browser_settings_import = " + allowed + "\n");
    const importer = page.getByRole("dialog", { name: "从浏览器导入" });
    const submit = importer.getByRole("button", { name: "导入", exact: true });
    const bookmarkTitle = "Native import fixture";
    const imported = () => page.evaluate(async title => {
      const rows = await (window as any).__MINICODE_RUNTIME__.desktop.browser.bookmarks({});
      return rows.filter((item: { title: string }) => item.title === title).map((item: { url: string }) => item.url);
    }, bookmarkTitle);
    await options(page, "导入…");
    await expect(importer).toContainText("未找到可导入的浏览器个人资料");
    await expect(submit).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(importer).toBeHidden();

    const root = process.platform === "win32" ? path.join(home, "Google", "Chrome", "User Data")
      : process.platform === "darwin" ? path.join(home, "Library", "Application Support", "Google", "Chrome")
        : path.join(home, ".config", "google-chrome");
    const source = path.join(root, "Default");
    await mkdir(source, { recursive: true });
    await writeFile(path.join(root, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: "Sample" } } } }));
    await writeFile(path.join(source, "Bookmarks"), JSON.stringify({ roots: { bookmark_bar: {
      name: "Example", type: "folder", children: [{ type: "url", name: bookmarkTitle, url: fixture.origin + "/imported" }],
    } } }));
    await options(page, "导入…");
    const history = importer.getByRole("switch", { name: "浏览记录" });
    const bookmarks = importer.getByRole("switch", { name: "书签" });
    await expect(history).toBeChecked();
    await history.click();
    await expect(submit).toBeDisabled();
    await bookmarks.click();
    await expect(submit).toBeEnabled();
    await screenshot(page, info, "options-import");
    await importer.getByRole("button", { name: "取消" }).click();
    await expect(importer).toBeHidden();
    expect(await imported()).toEqual([]);

    // Policy changed after discovery. Submission must re-check it and leave
    // the selected profile untouched. The next menu must hide the entry.
    await options(page, "导入…");
    await history.click();
    await bookmarks.click();
    await setAllowed(false);
    await submit.click();
    await expect(importer.getByRole("alert")).toContainText("管理员策略已禁用");
    await importer.getByRole("button", { name: "关闭" }).click();
    await button(page, "浏览器选项").click();
    await expect(page.getByRole("menu", { name: "浏览器选项" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "导入…" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    expect(await imported()).toEqual([]);
    await setAllowed(true);
    await options(page, "导入…");
    await history.click();
    await bookmarks.click();
    await submit.click();
    await expect(importer).toBeHidden();
    await expect.poll(imported).toEqual([fixture.origin + "/imported"]);
    await expect(guest).toHaveURL(fixture.origin + "/");
    expect(fixture.hits).not.toContain("/imported");
    await writeFile(info.outputPath("extras.json"), JSON.stringify({ imported: await imported(), hits: fixture.hits }));
  } finally {
    try {
      await restoreHome.evaluate(restore => restore());
      await restoreHome.dispose();
    } finally {
      await fixture.close();
    }
  }
});
