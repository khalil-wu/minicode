import { _electron, expect, test, type ElectronApplication } from "@playwright/test";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isolatedElectronArgs, electronFrontendEnv, pythonExecutable } from "./fixtures/electron";

const root = path.resolve(import.meta.dirname, "../../..");
const electron = createRequire(path.join(root, "desktop/package.json"))("electron") as string;

test("pressing the upper half of a sidebar close button keeps the icon and hit target centered", async ({}, info) => {
  test.setTimeout(60_000);
  const profile = await mkdtemp(path.join(tmpdir(), "minicode-tab-close-"));
  const workspace = path.join(profile, "workspace");
  const documentPath = path.join(workspace, "panel-audio.html");
  let app: ElectronApplication | undefined;
  try {
    await mkdir(workspace);
    // A workspace document exercises the native tab without a separate local network prompt.
    await writeFile(documentPath, "<!doctype html><title>Panel audio</title><h1>Panel audio</h1>");
    await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({
      localeOverride: "zh-CN", defaultTaskDirectory: workspace, confirmBeforeClose: "never", miniQuickChatEnabled: false,
    }));
    const socket = createServer();
    await new Promise<void>(resolve => socket.listen(0, "127.0.0.1", resolve));
    const port = (socket.address() as { port: number }).port;
    await new Promise<void>(resolve => socket.close(() => resolve()));
    const { ELECTRON_RUN_AS_NODE: _nodeMode, ...environment } = process.env;
    app = await _electron.launch({ executablePath: electron, cwd: path.join(root, "desktop"),
      args: isolatedElectronArgs(path.join(import.meta.dirname, "fixtures/offscreen-desktop.cjs"), profile),
      env: { ...environment, ...electronFrontendEnv(), MINICODE_PYTHON: pythonExecutable(),
        MINICODE_USER_DATA_DIR: profile, MINICODE_BACKEND_PORT: String(port), MINICODE_CONFIG_DIR: path.join(profile, "config"),
        MINICODE_SYSTEM_CONFIG_FILE: path.join(profile, "system.toml"), MINICODE_REQUIREMENTS_FILE: path.join(profile, "requirements.toml"),
        MINICODE_MANAGED_SETTINGS_DIR: path.join(profile, "managed"), LLM_PROVIDER: "custom", CUSTOM_API_KEY: "", CUSTOM_BASE_URL: "", CUSTOM_MODEL: "",
      } });
    const page = await app.firstWindow();
    await page.waitForFunction(() => (window as any).__zustandStore?.getState().isConnected);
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
    for (const shortcut of ["Shift+F10", "ContextMenu"]) {
      const activeTab = await selected.getAttribute("id");
      const button = tabs.first().getByRole("tab");
      await button.press(shortcut);
      await expect(tabMenu).toBeFocused();
      await expect(tabMenu.getByRole("menuitem", { name: "在右侧打开新标签页" })).toBeVisible();
      await expect(selected).toHaveAttribute("id", activeTab!);
      await page.keyboard.press("Escape");
      await expect(tabMenu).toHaveCount(0);
      await expect(button).toBeFocused();
      await expect.poll(keys).toEqual([second, first]);
    }
    for (const label of ["在右侧打开新标签页", "复制标签页"]) {
      const before = await keys();
      await tabs.first().click({ button: "right" });
      await page.getByRole("menuitem", { name: label, exact: true }).click();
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
    const nativeMute = () => app!.evaluate(({ webContents }) => webContents.getAllWebContents()
      .filter(view => view.getTitle() === "Panel audio").map(view => view.isAudioMuted()));
    await expect.poll(nativeMute).toEqual([false]);
    await audioTab.getByRole("tab").click({ button: "right" });
    await tabMenu.getByRole("menuitem", { name: "将标签页静音", exact: true }).click();
    await expect(audioTab.locator('[data-muted="true"]')).toBeVisible();
    await expect.poll(nativeMute).toEqual([true]);
    await page.screenshot({ path: info.outputPath("browser-muted.png") });
    // Use the tab menu to reverse and then reapply the browser action via its owner.
    for (const [label, muted] of [["取消标签页静音", false], ["将标签页静音", true]] as const) {
      await audioTab.getByRole("tab").press("Shift+F10");
      if (!muted) await page.screenshot({ path: info.outputPath("tab-menu.png") });
      await tabMenu.getByRole("menuitem", { name: label, exact: true }).click();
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
    await app?.close();
    await rm(profile, { recursive: true, force: true });
  }
});
