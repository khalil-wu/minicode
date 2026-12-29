import { expect } from "@playwright/test";
import { pathToFileURL } from "node:url";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "./fixtures/desktop-session";
import { installNativeContextMenuProbe } from "./fixtures/native-context-menu";

test("a clipped workspace strip scrolls, switches tabs and reveals the selection after narrowing", async ({ desktop: { app, page } }, info) => {
  test.setTimeout(60_000);
  const composer = page.locator("[data-composer-input]:visible").first();
  await composer.fill("Narrow workspace draft");
  const track = page.locator(".mc-sidebar-right-tabs");
  const tabs = track.locator('[data-panel-tab-present="true"] [role="tab"]');
  for (let count = 1; count <= 10; count++) {
    await composer.press("ControlOrMeta+t");
    await expect(tabs).toHaveCount(count);
  }
  await expect(track).toHaveAttribute("data-overflow", "true");
  await expect(page.locator("[data-panel-tab-overflow]")).toHaveCount(0);
  await expect(track).toHaveCSS("mask-image", /linear-gradient/);
  await expect.poll(() => app.evaluate(({ Menu }) =>
    Menu.getApplicationMenu()?.items.flatMap(menu => menu.submenu?.items ?? [])
      .filter(item => item.accelerator?.match(/^Ctrl\+(?:Shift\+)?(?:Tab|PageUp|PageDown)$/))
      .map(item => item.accelerator).sort(),
  )).toEqual(process.platform === "darwin"
    ? ["Ctrl+Shift+Tab", "Ctrl+Tab"]
    : ["Ctrl+PageDown", "Ctrl+PageUp", "Ctrl+Shift+Tab", "Ctrl+Tab"]);
  const checkSelected = async (index: number) => {
    await expect(tabs.nth(index)).toHaveAttribute("aria-selected", "true");
    await expect(track.locator('[role="tab"][aria-selected="true"]')).toHaveCount(1);
    await expect.poll(() => tabs.nth(index).evaluate(tab => {
      const rect = tab.getBoundingClientRect(), strip = tab.closest('[role="tablist"]')!.getBoundingClientRect();
      return Math.max(strip.left - rect.left, rect.right - strip.right);
    })).toBeLessThanOrEqual(0.5);
  };
  await checkSelected(9);
  await tabs.last().press("Home");
  await checkSelected(0);
  await expect.poll(() => track.evaluate(el => el.scrollLeft)).toBe(0);
  const position = (await track.boundingBox())!;
  await page.mouse.move(position.x + 45, position.y + position.height / 2);
  await page.mouse.wheel(0, 92);
  await expect.poll(() => track.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  await page.mouse.wheel(0, 2000);
  await expect.poll(() => track.evaluate(el => Math.abs(el.scrollLeft + el.clientWidth - el.scrollWidth))).toBeLessThan(1);
  await tabs.last().click();
  await checkSelected(9);
  await tabs.last().press("ArrowRight");
  await checkSelected(0);
  await tabs.first().press("End");
  await checkSelected(9);
  const owner = await app.browserWindow(page);
  await owner.evaluate(win => win.setContentSize(990, 850));
  await expect.poll(() => track.evaluate(el => el.clientWidth)).toBeLessThan(position.width);
  await checkSelected(9);
  await tabs.last().press("ControlOrMeta+1");
  await checkSelected(0);
  await tabs.first().press("ControlOrMeta+9");
  await checkSelected(9);
  await tabs.last().press("Control+Tab");
  await checkSelected(0);
  await tabs.first().press("Control+Shift+Tab");
  await checkSelected(9);
  await page.mouse.move(8, 580);
  await page.screenshot({ path: info.outputPath("workspace-tabs-narrow.png") });
  await expect(composer).toHaveText("Narrow workspace draft");
});

test("pressing the upper half of a sidebar close button keeps the icon and hit target centered", async ({ desktop: { app, page, profile } }, info) => {
  test.setTimeout(60_000);
  const workspace = path.join(profile, "workspace");
  const documentPath = path.join(workspace, "panel-audio.html");
  const native = process.platform === "darwin" ? await installNativeContextMenuProbe(app) : null;
  try {
    await mkdir(workspace);
    // A workspace document exercises the native tab without a separate local network prompt.
    await writeFile(documentPath, "<!doctype html><title>Panel audio</title><h1>Panel audio</h1>");
    const composer = page.locator("[data-composer-input]:visible").first();
    await composer.fill("Unsent draft");
    const tabs = page.locator('[data-panel-tab-present="true"] [data-sidebar-tab-frame="browser"]');
    for (const count of [1, 2, 3]) {
      await composer.press("ControlOrMeta+t");
      await expect(tabs).toHaveCount(count);
    }
    const selected = tabs.locator('button[role="tab"][aria-selected="true"]');
    const activeId = await selected.getAttribute("id");
    for (const active of [false, true]) {
      await composer.focus();
      const tab = tabs.and(page.locator(active ? '[data-active="true"]' : '[data-active="false"]')).last();
      const close = tab.locator("[data-panel-tab-close]");
      await composer.hover();
      await expect(close).toHaveCSS("opacity", active ? "1" : "0");
      await expect(close).toHaveCSS("pointer-events", active ? "auto" : "none");
      // The close button has tabindex=-1. Set keyboard modality before moving focus explicitly.
      await page.keyboard.press("Tab");
      const mainButton = tab.getByRole("tab");
      await mainButton.focus();
      await expect(mainButton).toHaveCSS("outline-style", "auto");
      await expect(mainButton).toHaveCSS("outline-offset", "0px");
      await expect(close).toHaveCSS("opacity", "1");
      await close.focus();
      await expect(close).toHaveCSS("box-shadow", /0px 0px 0px 2px/);
      await expect(close).toHaveCSS("outline-offset", "0px");
      await composer.focus();
      await tab.hover();
      await close.hover();
      const bounds = (await close.boundingBox())!;
      expect([bounds.width, bounds.height]).toEqual([20, 20]);
      const glyph = close.locator("[data-panel-tab-close-icon]");
      await expect(glyph).toHaveCSS("mask-image", /apps\/thread-project-remove\.svg/);
      await expect(glyph).toHaveCSS("width", "14px");
      await expect(glyph).toHaveCSS("height", "14px");
      const x = bounds.x + bounds.width / 2;
      const y = bounds.y + bounds.height / 4;
      await page.mouse.move(x, y);
      const hoverBackground = await close.evaluate(button => getComputedStyle(button).backgroundColor);
      await page.mouse.down();
      try {
        const held = await close.evaluate((button, { x, y }) => {
          const center = (node: Element) => { const r = node.getBoundingClientRect(); return r.y + r.height / 2; };
          return { pressed: button.matches(":active"), hit: button.contains(document.elementFromPoint(x, y)),
            button: center(button), icon: center(button.querySelector("[data-panel-tab-close-icon]")!),
            tab: center(button.closest("[data-sidebar-tab-frame]")!) };
        }, { x, y });
        expect(held.pressed).toBe(true);
        expect(held.button).toBeCloseTo(bounds.y + bounds.height / 2, 1);
        expect(held.icon).toBeCloseTo(held.tab, 1);
        expect(held.hit).toBe(true);
        await page.screenshot({ path: info.outputPath(active ? "active-pressed.png" : "inactive-pressed.png") });
        await expect(composer).toBeFocused();
        await expect(close).toHaveAttribute("tabindex", "-1");
        expect(await close.evaluate(button => getComputedStyle(button).backgroundColor)).not.toBe(hoverBackground);
      } finally { await page.mouse.up(); }
      await expect(tabs).toHaveCount(active ? 1 : 2);
      if (!active) await expect(selected).toHaveAttribute("id", activeId!);
    }
    // After a drag, the visible order no longer matches the browser's creation order.
    const keys = () => tabs.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-workspace-tab-key")));
    await composer.press("ControlOrMeta+t");
    await expect(tabs).toHaveCount(2);
    await expect(page.getByRole("textbox", { name: "搜索或输入网址" })).toBeFocused();
    const [first, second] = await keys();
    // Address focus precedes the width animation. Resolve a stable hit on
    // the new tab so the pointer cannot land on its expanding neighbour.
    const dragSource = tabs.last().getByRole("tab");
    await dragSource.hover({ position: { x: 18, y: 13 } });
    const to = (await tabs.first().boundingBox())!;
    await page.mouse.down();
    expect(await dragSource.evaluate(button => button.matches(":active"))).toBe(true);
    await page.mouse.move(to.x + 8, to.y + 13, { steps: 12 });
    await page.mouse.up();
    await expect.poll(keys).toEqual([second, first]);
    const tabMenu = page.getByRole("menu", { name: "标签页操作" });
    const choose = async (label: string) => {
      if (!native) return tabMenu.getByRole("menuitem", { name: label, exact: true }).click();
      const menu = await native.waitForMenu();
      expect(menu.items.find(item => item.label === label)).toMatchObject({ enabled: true, iconSize: { width: 16, height: 16 } });
      if (label === "取消标签页静音") await writeFile(info.outputPath("tab-menu.json"), JSON.stringify(menu));
      await native.choose(label);
    };
    for (const shortcut of ["Shift+F10", "ContextMenu"]) {
      const activeTab = await selected.getAttribute("id");
      const button = tabs.first().getByRole("tab");
      // Sample the button at the actual keyboard gesture. The preceding
      // reorder animation may still be settling during native icon rendering.
      const origin = await button.evaluateHandle(node => {
        const point = { x: -1, y: -1 };
        node.addEventListener("contextmenu", () => {
          const bounds = node.getBoundingClientRect();
          point.x = Math.trunc(bounds.left);
          point.y = Math.trunc(bounds.bottom);
        }, { once: true });
        return point;
      });
      await button.press(shortcut);
      if (native) {
        const menu = await native.waitForMenu();
        expect(menu).toMatchObject(await origin.jsonValue());
        expect(menu.items.find(item => item.label === "在右侧打开新标签页")).toMatchObject({ enabled: true, accelerator: "T" });
        expect(menu.items.find(item => item.label === "移至新窗口")).toMatchObject({ enabled: false });
        await expect(button).toBeFocused();
      } else {
        await expect(tabMenu).toBeFocused();
        await expect(tabMenu.getByRole("menuitem", { name: "在右侧打开新标签页" })).toBeVisible();
      }
      await expect(selected).toHaveAttribute("id", activeTab!);
      if (native) await native.dismiss();
      else await page.keyboard.press("Escape");
      await expect(tabMenu).toHaveCount(0);
      await origin.dispose();
      await expect(button).toBeFocused();
      await expect.poll(keys).toEqual([second, first]);
    }
    for (const label of ["在右侧打开新标签页", "复制标签页"]) {
      const before = await keys();
      await tabs.first().click({ button: "right" });
      await choose(label);
      await expect(tabs).toHaveCount(before.length + 1);
      await expect(tabs.nth(1).getByRole("tab")).toHaveAttribute("aria-selected", "true");
      const after = await keys();
      expect(before).not.toContain(after[1]);
      expect(after.filter((_, index) => index !== 1)).toEqual(before);
      await expect(page.getByRole("textbox", { name: "搜索或输入网址" })).toBeFocused();
    }
    // A trailing mute control moves the close button into the tab's action row.
    const address = page.getByRole("textbox", { name: "搜索或输入网址" });
    await address.fill(pathToFileURL(documentPath).href);
    await address.press("Enter");
    const audioTab = tabs.filter({ has: page.getByRole("tab", { name: "Panel audio" }) });
    await expect(audioTab).toHaveCount(1);
    // Observe the actual guest, independently of the toolbar and the tab badge.
    const nativeMute = () => app.evaluate(({ webContents }) => webContents.getAllWebContents()
      .filter(view => view.getTitle() === "Panel audio").map(view => view.isAudioMuted()));
    await expect.poll(nativeMute).toEqual([false]);
    await audioTab.getByRole("tab").click({ button: "right" });
    await choose("将标签页静音");
    await expect(audioTab.locator('[data-muted="true"]')).toBeVisible();
    await expect.poll(nativeMute).toEqual([true]);
    await page.screenshot({ path: info.outputPath("browser-muted.png") });
    // Use the tab menu to reverse and then reapply the browser action via its owner.
    for (const [label, muted] of [["取消标签页静音", false], ["将标签页静音", true]] as const) {
      await audioTab.getByRole("tab").press("Shift+F10");
      if (!native && !muted) await page.screenshot({ path: info.outputPath("tab-menu.png") });
      await choose(label);
      await expect.poll(nativeMute).toEqual([muted]);
      await expect(audioTab.locator('[data-muted="true"]')).toHaveCount(muted ? 1 : 0);
    }
    const inlineClose = audioTab.locator("[data-panel-tab-close]");
    await expect(inlineClose).toHaveCSS("position", "relative");
    await expect(inlineClose).toHaveCSS("opacity", "1");
    await tabs.first().getByRole("tab").click();
    await composer.hover();
    await expect(inlineClose).toHaveCSS("opacity", "0");
    await expect(inlineClose).toHaveCSS("pointer-events", "none");
    await audioTab.hover();
    await expect(inlineClose).toHaveCSS("opacity", "1");
    await inlineClose.click({ position: { x: 10, y: 5 } });
    await expect(audioTab).toHaveCount(0);
    await expect.poll(nativeMute).toEqual([]);
    await expect(tabs.first().getByRole("tab")).toHaveAttribute("aria-selected", "true");
    const remaining = await keys();
    for (const modifier of ["Shift", "Alt", "Control", "Meta"]) {
      await selected.press(modifier + "+Delete");
      await expect.poll(keys).toEqual(remaining);
      await expect(selected).toBeFocused();
    }
    await expect(selected).toHaveAttribute("aria-keyshortcuts", "Delete");
    await selected.press("Delete");
    await expect.poll(keys).toEqual(remaining.slice(1));
    await expect(selected).toBeFocused();
    const inactive = tabs.locator('button[role="tab"][aria-selected="false"]').first();
    const survivor = await selected.getAttribute("id");
    await inactive.press("Delete");
    await expect(tabs).toHaveCount(1);
    await expect(selected).toHaveAttribute("id", survivor!);
    await expect(selected).toBeFocused();
    await selected.press("Delete");
    await expect(tabs).toHaveCount(0);
    await expect(composer).toBeFocused();
    await expect(composer).toHaveText("Unsent draft");
    await page.screenshot({ path: info.outputPath("draft-restored.png") });
  } finally {
    await native?.dispose();
  }
});
