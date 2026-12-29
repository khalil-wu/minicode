import { expect, type Page } from "@playwright/test";
import { createServer } from "node:http";
import { test } from "./fixtures/desktop-session";
import { installNativeContextMenuProbe } from "./fixtures/native-context-menu";
import type { BrowserBookmarkLibraryAction } from "../../src/desktop/runtime";

const menu = (page: Page, name: string) => page.getByRole("menu", { name, exact: true });
const item = (page: Page, name: string) => page.getByRole("menuitem", { name, exact: true });
const more = (page: Page) => page.getByRole("button", { name: "浏览器选项", exact: true });
const barToggle = (page: Page) => page.getByRole("menuitemcheckbox", { name: "显示书签栏" });
const bar = (page: Page) => page.getByRole("toolbar", { name: "书签栏" });
const library = (page: Page) => page.evaluate(() => window.__MINICODE_RUNTIME__!.desktop!.browser!.bookmarkLibrary!());

async function openMenu(page: Page) {
  await more(page).click();
  await item(page, "书签").click();
  await expect(menu(page, "书签")).toBeVisible();
}

async function start(page: Page, url: string) {
  await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
  await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
  await page.keyboard.press("ControlOrMeta+t");
  const address = page.getByRole("textbox", { name: "搜索或输入网址", exact: true });
  await address.fill(url);
  await address.press("Enter");
  await expect(page.getByRole("tab", { name: /Permission fixture/ })).toBeVisible();
}

test("bookmarks use the same menu, star, visibility setting, manager and saved tree after restart", async ({ desktop }) => {
  test.setTimeout(110_000);
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>" + (req.url === "/nested" ? "Destination" : "Permission fixture") + "</title>");
  });
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/";
    const { page } = desktop;
    await start(page, url);
    await openMenu(page);
    await expect(item(page, "暂无书签")).toBeDisabled();
    await expect(barToggle(page)).not.toBeChecked();
    await item(page, "将此标签页添加到书签…").click();
    const editor = page.getByRole("dialog", { name: "编辑书签" });
    await expect(editor.getByRole("textbox", { name: "名称" })).toHaveValue("Permission fixture");
    await page.keyboard.press("Escape");
    await expect(editor).toBeHidden();
    await expect(bar(page)).toHaveCount(0);
    await openMenu(page);
    await barToggle(page).click();
    await expect(menu(page, "浏览器选项")).toHaveCount(0);
    await expect(bar(page)).toBeVisible();
    await expect(bar(page)).toContainText("Permission fixture");

    // Use the desktop owner for all mutations, including nesting past six levels.
    const path = await page.evaluate(async url => {
      const api = window.__MINICODE_RUNTIME__!.desktop!.browser!;
      const action = async (request: BrowserBookmarkLibraryAction) => {
        const result = await api.bookmarkAction!(request);
        if (!result.ok) throw new Error(result.reason);
        return result.value;
      };
      let parent: string | undefined;
      const path = [];
      for (let i = 0; i < 9; i++) {
        const title = i ? "目录 " + i : "收藏夹";
        const folder = await action({ type: "create-folder", title });
        if (!folder) throw new Error("Missing folder");
        if (parent) await action({ type: "move", id: folder.id, parentId: parent });
        parent = folder.id;
        path.push(title);
      }
      await action({ type: "save", title: "Nested page", url: url + "nested", folderId: parent });
      return path;
    }, url);
    await openMenu(page);
    await expect(barToggle(page)).toBeChecked();
    for (const name of path) {
      await item(page, name).press("ArrowRight");
      await expect(menu(page, name)).toBeVisible();
    }
    await expect(item(page, "Nested page")).toBeFocused();
    for (const name of path.slice().reverse()) {
      await page.keyboard.press("Escape");
      await expect(menu(page, name)).toHaveCount(0);
      await expect(item(page, name)).toBeFocused();
    }
    await barToggle(page).click();
    await expect(bar(page)).toHaveCount(0);
    await openMenu(page);
    await item(page, "书签管理器").click();
    await expect(page.getByTestId("browser-bookmarks-settings")).toBeVisible();

    const next = await desktop.restart();
    await expect.poll(async () => (await library(next))?.bookmarks.length).toBe(2);
    await start(next, url);
    await openMenu(next);
    await expect(barToggle(next)).not.toBeChecked();
    await expect(bar(next)).toHaveCount(0);
    for (const name of path) await item(next, name).press("ArrowRight");
    const tabs = next.getByRole("tab");
    const count = await tabs.count();
    await item(next, "Nested page").click({ modifiers: ["Shift"] });
    await expect(tabs).toHaveCount(count + 1);
    await expect(next.getByRole("tab", { name: /Destination/ })).toBeVisible();
    await openMenu(next);
    await item(next, "Permission fixture").click();
    await expect(tabs).toHaveCount(count + 1);
    await expect(next.getByRole("tab", { name: /Destination/ })).toHaveCount(0);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("a cold first frame can arrive after the bookmark dialog has hidden the native guest", async ({ desktop }, info) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>Permission fixture</title><body style='background:#c5e4fa'><h1>First frame</h1>");
  });
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/";
    const { page, app } = desktop;
    await start(page, url);
    const guest = app.context().pages().find(candidate => candidate.url() === url);
    if (!guest) throw new Error("Missing browser document");
    await expect(guest.getByRole("heading")).toHaveText("First frame");
    await guest.waitForFunction(() => performance.getEntriesByType("paint").length > 0);
    const owner = await app.browserWindow(page);
    const probe = await owner.evaluateHandle((window, url) => {
      const view = window.contentView.children.find((child: Electron.View): child is Electron.WebContentsView =>
        "webContents" in child && (child as Electron.WebContentsView).webContents.getURL() === url);
      if (!view) throw new Error("Missing guest view");
      const wc = view.webContents;
      const capture = wc.capturePage;
      let release!: () => void;
      const delayed = new Promise<void>(resolve => { release = resolve; });
      const visibility: boolean[] = [];
      wc.capturePage = async (...args: Parameters<Electron.WebContents['capturePage']>) => {
        visibility.push(view.getVisible());
        // Reproduce a cold compositor's initial rejection. The retry reads
        // the actual local document, and only its delivery is held back.
        if (visibility.length === 1) throw new Error("UnknownVizError");
        const result = await capture.apply(wc, args);
        await delayed;
        return result;
      };
      return {
        read: () => ({ visibility, visible: view.getVisible(), bounds: view.getBounds() }),
        restore: () => { wc.capturePage = capture; release(); },
      };
    }, url);
    try {
      await page.keyboard.press("ControlOrMeta+d");
      const editor = page.getByRole("dialog", { name: "编辑书签" });
      await expect(editor).toBeVisible();
      const image = page.locator(".mc-browser-occluded-snapshot");
      await expect.poll(() => probe.evaluate(p => p.read())).toMatchObject({
        visibility: [true, true], visible: false, bounds: { width: 0, height: 0 },
      });
      await expect(image).toHaveCount(0);
      await probe.evaluate(p => p.restore());
      await expect(image).toBeVisible();
      expect(await image.evaluate(async (el: HTMLImageElement) => {
        await el.decode();
        const context = document.createElement("canvas").getContext("2d")!;
        context.drawImage(el, Math.floor(el.naturalWidth / 2), Math.floor(el.naturalHeight / 2), 1, 1, 0, 0, 1, 1);
        return Array.from(context.getImageData(0, 0, 1, 1).data);
      })).toEqual([197, 228, 250, 255]);
      await expect(editor).toBeVisible();
      expect((await probe.evaluate(p => p.read())).visible).toBe(false);
      await page.screenshot({ path: info.outputPath("bookmark-cold-readback.png") });
      await page.keyboard.press("Escape");
      await expect(editor).toBeHidden();
      await expect(page.getByRole("tooltip")).toHaveText("编辑书签");
      await page.keyboard.press("Escape");
      await expect(image).toHaveCount(0);
      await expect.poll(() => probe.evaluate(p => p.read())).toMatchObject({ visible: true });
      await expect(guest).toHaveURL(url);
    } finally {
      await probe.evaluate(p => p.restore());
      await probe.dispose();
      await owner.dispose();
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("reloading the same URL behind the bookmark dialog never leaves the previous document on screen", async ({ desktop }, info) => {
  let revision = 0;
  const server = createServer((req, res) => {
    if (req.url !== "/") { res.writeHead(404).end(); return; }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(`<!doctype html><title>Permission fixture</title><style>body{margin:40px;background:${revision ? "#fdf4e5" : "#e8f5fe"}}h1{padding-top:46vh}</style><h1>Revision ${++revision}</h1>`);
  });
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/";
    const { page, app } = desktop;
    await start(page, url);
    const guest = app.context().pages().find(candidate => candidate.url() === url);
    if (!guest) throw new Error("Missing browser document");
    const heading = guest.getByRole("heading");
    await expect(heading).toHaveText("Revision 1");
    const target = () => page.evaluate(async url => {
      const { conversationId } = (window as any).__zustandStore.getState();
      const targets = await window.__MINICODE_RUNTIME__!.desktop!.embeddedBrowser!.list({ conversationId });
      return targets.find(tab => tab.url === url);
    }, url);
    const star = page.getByRole("button", { name: "将此页面加入书签", exact: true });
    await star.hover();
    await expect(page.getByRole("tooltip")).toBeVisible();
    await page.mouse.move(350, 300);
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await expect.poll(async () => (await target())?.sessionState).toBe("live-attached");
    const before = await target();
    expect(before?.navigationGeneration).toEqual(expect.any(Number));
    await page.keyboard.press("ControlOrMeta+d");
    const editor = page.getByRole("dialog", { name: "编辑书签" });
    await expect(editor).toBeVisible();
    const frame = page.locator(".mc-browser-occluded-snapshot");
    await expect(frame).toBeVisible();
    await frame.evaluate(image => (image as HTMLImageElement).decode());
    await page.screenshot({ path: info.outputPath("bookmark-original-frame.png") });
    const previous = await frame.getAttribute("src");
    expect(previous).toMatch(/^data:image\/png;base64,.+/);
    await guest.reload({ waitUntil: "domcontentloaded" });
    await expect(heading).toHaveText("Revision 2");
    await expect.poll(async () => (await target())?.navigationGeneration).toBeGreaterThan(before!.navigationGeneration!);
    await expect.poll(() => frame.evaluateAll(images => images.map(image => image.getAttribute("src")))).not.toContain(previous);
    await expect(editor).toBeVisible();
    await page.screenshot({ path: info.outputPath("bookmark-invalidated-frame.png") });
    await page.keyboard.press("Escape");
    await expect(editor).toBeHidden();
    // RoXY.G restores keyboard focus to the star. Its hint independently
    // overlaps the native surface and Escape dismisses just that hint.
    await expect(page.getByRole("button", { name: "编辑书签", exact: true })).toBeFocused();
    await expect(page.getByRole("tooltip")).toHaveText("编辑书签");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await expect.poll(async () => (await target())?.sessionState).toBe("live-attached");
    await expect(heading).toBeVisible();
    await guest.screenshot({ path: info.outputPath("bookmark-restored-document.png") });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("native bookmark actions show the URL, edit safely, restore focus and open in the intended tab", async ({ desktop }) => {
  test.setTimeout(100_000);
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>" + (req.url === "/" ? "Permission fixture" : "Destination") + "</title><p>Local document</p>");
  });
  const { app, page } = desktop;
  const native = await installNativeContextMenuProbe(app);
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/";
    await start(page, url);
    const saved = await page.evaluate(url => window.__MINICODE_RUNTIME__!.desktop!.browser!.bookmarkAction!({
      type: "save", url, title: "Original",
    }), url);
    expect(saved.ok).toBe(true);
    const openActions = async (label: string) => {
      await openMenu(page);
      const row = item(page, label);
      await row.click({ button: "right" });
      const nativeMenu = await native.waitForMenu();
      expect(nativeMenu.items.map(({ label, enabled }) => [label, enabled])).toEqual([
        ["打开", true], ["在新标签页中打开", true], ["编辑书签…", true],
      ]);
    };
    await openMenu(page);
    const row = item(page, "Original");
    await row.hover();
    await expect(page.getByRole("tooltip").filter({ hasText: url })).toBeVisible();
    await row.click({ button: "right" });
    await native.waitForMenu();
    await native.dismiss();
    await expect(row).toBeVisible();
    await expect(page.getByRole("dialog", { name: "编辑书签" })).toHaveCount(0);
    await row.click({ button: "right" });
    await native.waitForMenu();
    await native.choose("编辑书签…");
    const dialog = page.getByRole("dialog", { name: "编辑书签", exact: true });
    await expect(dialog).toHaveAttribute("aria-modal", "true");
    await expect(menu(page, "浏览器选项")).toHaveCount(0);
    const name = dialog.getByRole("textbox", { name: "名称" });
    const address = dialog.getByRole("textbox", { name: "URL" });
    await expect(name).toBeFocused();
    await expect(name).toHaveValue("Original");
    await name.fill("Unsaved");
    await dialog.getByRole("button", { name: "文件夹" }).click();
    await page.getByRole("menuitem", { name: "新建文件夹", exact: true }).click();
    const folderName = dialog.getByRole("textbox", { name: "文件夹名称", exact: true });
    await folderName.fill("No save");
    await page.keyboard.press("Escape");
    await expect(folderName).toHaveCount(0);
    await expect(name).toHaveValue("Unsaved");
    await address.fill("not a URL");
    await address.press("Enter");
    await expect(address).toHaveAttribute("aria-invalid", "true");
    await expect(dialog.getByRole("alert")).toHaveText("请输入有效的 HTTP 或 HTTPS URL");
    await dialog.getByRole("button", { name: "取消对书签的更改" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(more(page)).toBeFocused();
    expect((await library(page))?.folders).toHaveLength(0);
    expect((await library(page))?.bookmarks).toMatchObject([{ title: "Original", url }]);

    await openActions("Original");
    await native.choose("编辑书签…");
    await name.fill("Updated");
    await address.fill(url + "saved");
    await dialog.getByRole("button", { name: "保存对书签所做的更改" }).click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(async () => (await library(page))?.bookmarks).toMatchObject([{ title: "Updated", url: url + "saved" }]);
    const count = await page.getByRole("tab").count();
    await openActions("Updated");
    await native.choose("打开");
    await expect(page.getByRole("tab", { name: /Destination/ })).toBeVisible();
    await expect(page.getByRole("tab")).toHaveCount(count);
    await openActions("Updated");
    await native.choose("在新标签页中打开");
    await expect(page.getByRole("tab")).toHaveCount(count + 1);
    await expect(page.getByRole("tab", { name: /Destination/ })).toHaveCount(2);
  } finally {
    try { await native.dispose(); }
    finally {
      server.closeAllConnections();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
});

test("compact bar opens only direct children, persists horizontal moves and hides clipped buttons from keyboard users", async ({ desktop }) => {
  test.setTimeout(110_000);
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>" + (req.url === "/" ? "Permission fixture" : "Destination") + "</title>");
  });
  const { app, page } = desktop;
  const native = await installNativeContextMenuProbe(app);
  let disposed = false;
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/";
    await start(page, url);
    await openMenu(page);
    await barToggle(page).click();
    const strip = bar(page);
    const button = (name: string) => strip.getByRole("button", { name, exact: true });
    const context = async () => {
      const rect = await strip.boundingBox();
      if (!rect) throw new Error("Missing bookmarks bar");
      await strip.click({ button: "right", position: { x: rect.width - 3, y: 10 } });
      const opened = await native.waitForMenu();
      expect(opened.items.filter(row => row.type !== "separator").map(row => row.label)).toEqual([
        "添加网页…", "添加文件夹…", "书签管理器", "✓ 显示书签栏",
      ]);
    };
    await expect(strip).toBeVisible();
    await expect(strip.getByRole("button")).toHaveCount(0);
    await context();
    await native.choose("添加文件夹…");
    const dialog = page.getByRole("dialog", { name: "新建文件夹" });
    const field = dialog.getByRole("textbox", { name: "文件夹名称" });
    await field.fill("Draft");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(strip).toBeFocused();
    await expect(button("Draft")).toHaveCount(0);
    await context();
    await native.choose("添加文件夹…");
    await field.fill("收藏夹");
    await dialog.getByRole("button", { name: "保存文件夹" }).click();
    const folder = button("收藏夹");
    await expect(folder).toBeVisible();
    await folder.click();
    await expect(item(page, "暂无书签")).toBeDisabled();
    await page.keyboard.press("Escape");
    await context();
    await native.choose("添加网页…");
    const editor = page.getByRole("dialog", { name: "编辑书签" });
    await expect(editor).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(editor).toHaveCount(0);
    const saved = button("Permission fixture");
    await expect(saved).toBeVisible();
    await saved.click({ button: "right" });
    const actions = await native.waitForMenu();
    expect(actions.items.map(row => row.label)).toEqual(["打开", "在新标签页中打开", "编辑书签…"]);
    await native.dismiss();

    const ordered = async () => (await library(page))?.tree[0]?.children?.[0]?.children?.map(node => node.title);
    await expect.poll(ordered).toEqual(["收藏夹", "Permission fixture"]);
    // A floating bookmark must not disappear behind the native web page.
    const from = await saved.boundingBox();
    if (!from) throw new Error("Missing saved bookmark");
    await page.mouse.move(from.x + 40, from.y + 10);
    await page.mouse.down();
    try {
      await page.mouse.move(from.x + 55, from.y + 10);
      await page.mouse.move(from.x + 60, from.y + 200, { steps: 6 });
      const floating = page.locator("[inert] > .mc-bookmark-pill");
      await expect(floating).toHaveText("Permission fixture");
      await expect(page.locator(".mc-browser-occluded-snapshot")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(floating).toHaveCount(0);
    } finally {
      await page.mouse.up();
    }
    await expect(page.locator(".mc-browser-occluded-snapshot")).toHaveCount(0);
    await expect.poll(ordered).toEqual(["收藏夹", "Permission fixture"]);
    const drag = async (offset: number) => {
      const a = await saved.boundingBox(), b = await folder.boundingBox();
      if (!a || !b) throw new Error("Missing draggable bookmark");
      await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
      await page.mouse.down();
      await page.mouse.move(b.x + offset, b.y + b.height / 2, { steps: 14 });
      await expect(strip.locator(".bookmark-drag-row").filter({ hasText: "收藏夹" }))
        .toHaveAttribute("data-drop-placement", offset === 15 ? "before" : "inside");
      await page.mouse.up();
    };
    // Keep the drop inside the folder's first quarter but beyond the resize handle.
    await drag(15);
    await expect.poll(ordered).toEqual(["Permission fixture", "收藏夹"]);
    await drag(40);
    await expect.poll(ordered).toEqual(["收藏夹"]);
    await expect(saved).toHaveCount(0);
    await folder.press("ArrowDown");
    await expect(item(page, "Permission fixture")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(folder).toBeFocused();

    const dragToBar = async (label: string, cancel: boolean) => {
      const source = item(page, label);
      await source.scrollIntoViewIfNeeded();
      const a = await source.boundingBox(), b = await folder.boundingBox();
      if (!a || !b) throw new Error("Missing menu row or toolbar folder");
      await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
      await page.mouse.down();
      try {
        await page.mouse.move(b.x + 15, b.y + b.height / 2, { steps: 16 });
        await expect(page.locator("[inert] > .mc-bookmark-pill").filter({ hasText: label })).toBeVisible();
        await expect(strip.locator('[data-drop-placement="before"]').filter({ hasText: "收藏夹" })).toHaveCount(1);
        if (cancel) await page.keyboard.press("Escape");
      } finally {
        await page.mouse.up();
      }
      await expect(page.locator("[data-dragging]")).toHaveCount(0);
      await expect(page.locator("[inert] > .mc-bookmark-pill")).toHaveCount(0);
    };
    await folder.click();
    await dragToBar("Permission fixture", true);
    await expect.poll(ordered).toEqual(["收藏夹"]);
    await expect(menu(page, "收藏夹")).toHaveCount(0);
    await expect(folder).toBeFocused();
    await folder.click();
    await dragToBar("Permission fixture", false);
    await expect.poll(ordered).toEqual(["Permission fixture", "收藏夹"]);
    await expect(saved).toBeVisible();
    await expect(page.getByRole("tab", { name: /Destination/ })).toHaveCount(0);
    if (await menu(page, "收藏夹").count()) await page.keyboard.press("Escape");
    await drag(40);
    await expect.poll(ordered).toEqual(["收藏夹"]);
    if (await menu(page, "收藏夹").count()) await page.keyboard.press("Escape");

    await page.evaluate(async url => {
      const api = window.__MINICODE_RUNTIME__!.desktop!.browser!;
      for (let i = 1; i <= 16; i++) {
        const result = await api.bookmarkAction!({ type: "save", title: "Saved page " + i, url: url + i });
        if (!result.ok) throw new Error(result.reason);
      }
    }, url);
    const overflow = button("更多书签");
    await expect(overflow).toBeVisible();
    await expect(button("Saved page 16")).toHaveCount(0);
    await expect(strip.locator("[data-bookmark-pill][aria-hidden=true]").last()).toHaveAttribute("inert", "");
    await overflow.click();
    await expect(item(page, "Saved page 1")).toHaveCount(0);
    await dragToBar("Saved page 15", false);
    await expect.poll(async () => (await ordered())?.slice(0, 2)).toEqual(["Saved page 15", "收藏夹"]);
    await expect(page.getByRole("tab", { name: /Destination/ })).toHaveCount(0);
    if (!(await item(page, "Saved page 16").count())) await overflow.click();
    await item(page, "Saved page 16").hover();
    await item(page, "Saved page 16").click({ modifiers: ["Shift"] });
    await expect(page.getByRole("tab", { name: /Destination/ })).toHaveCount(1);
    await button("Saved page 1").click({ button: "middle" });
    await expect(page.getByRole("tab", { name: /Destination/ })).toHaveCount(2);
    await context();
    await native.choose("✓ 显示书签栏");
    await expect(strip).toHaveCount(0);
    await openMenu(page);
    await expect(barToggle(page)).not.toBeChecked();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await native.dispose();
    disposed = true;
    const next = await desktop.restart();
    await start(next, url);
    await expect(bar(next)).toHaveCount(0);
    await openMenu(next);
    await barToggle(next).click();
    await bar(next).getByRole("button", { name: "收藏夹" }).click();
    await expect(item(next, "Permission fixture")).toBeVisible();
  } finally {
    try { if (!disposed) await native.dispose(); }
    finally {
      server.closeAllConnections();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
});
