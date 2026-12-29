import { expect, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "./fixtures/desktop-session";

const settle = (page: Page) => page.evaluate(async () => {
  await document.fonts.ready;
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
});

test("hovering the collapsed sidebar overlays the empty workspace and retains menus without pinning", async ({ desktop: { app, page, profile } }, info) => {
  test.setTimeout(90_000);
  const owner = await app.browserWindow(page);
  try {
    // The 49173 reference uses a 1016 × 705 point window at 90% page zoom.
    await owner.evaluate(window => {
      window.setContentSize(1016, 705);
    });
    await app.evaluate(({ Menu, BrowserWindow }) => {
      const item = Menu.getApplicationMenu()?.items.flatMap(menu => menu.submenu?.items ?? [])
        .find(item => item.visible && ["缩小", "Zoom Out"].includes(item.label));
      if (!item) throw new Error("Desktop Zoom Out command is missing");
      item.click(item, BrowserWindow.getAllWindows()[0], {} as never);
    });
    await expect.poll(() => owner.evaluate(window => window.webContents.getZoomFactor())).toBeCloseTo(0.9);
    const project = path.join(profile, "MiniCode");
    await mkdir(project);
    execFileSync("git", ["-C", project, "init", "--template=", "-b", "main"], { windowsHide: true });
    await mkdir(path.join(profile, "data"), { recursive: true });
    await writeFile(path.join(profile, "data", "trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [project] }));
    await page.evaluate(root => (window as any).__MINICODE_RUNTIME__.desktop.trustWorkspace(root), project);
    await page.evaluate(project => {
      const store = (window as any).__zustandStore;
      store.getState().setThemeMode("light");
      store.getState().setAppMode("cowork");
      store.getState().setRightPanelOpen(false);
      store.getState().setLeftSidebarWidth(260);
      store.getState().setWorkingDirectory(project);
      store.getState().setRecentWorkspaces([{ path: project, name: "MiniCode", projectType: "project", named: true, lastOpened: Date.now() }]);
    }, project);
    const capture = async (name: string) => {
      await settle(page);
      const png = await owner.evaluate(async window => (await window.capturePage()).toPNG().toString("base64"));
      await writeFile(info.outputPath(name + ".png"), Buffer.from(png, "base64"));
    };
    const header = page.locator("header.mc-header");
    const trigger = header.locator("[data-app-shell-sidebar-trigger]");
    const panel = page.getByTestId("app-shell-floating-left-panel");
    const mark = page.locator(".workbench-empty-mark");
    const measure = () => page.evaluate(() => {
      const box = (selector: string) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const { x, y, width, height } = el.getBoundingClientRect();
        return { x, y, width, height };
      };
      const root = document.querySelector<HTMLElement>(".mc-sidebar-left")!;
      const style = getComputedStyle(root);
      const { leftSidebarWidth, leftSidebarExpandedWidth } = (window as any).__zustandStore.getState();
      return {
        width: innerWidth, height: innerHeight, dpr: devicePixelRatio, leftSidebarWidth, leftSidebarExpandedWidth,
        theme: document.documentElement.dataset.theme, bg: style.backgroundColor, radius: style.borderRadius,
        shadow: style.boxShadow, position: style.position,
        sidebar: box(".mc-sidebar-left"), heading: box(".mc-sidebar-heading"), stage: box(".workbench-stage"),
        mark: box(".workbench-empty-mark"), input: box(".composer-container"), title: box(".workbench-empty-title"),
        newChat: box(".mc-sidebar-nav [data-source-icon='sidebar-new-chat']"),
        search: box(".mc-sidebar-heading-actions button[aria-label='搜索']"),
        toggle: box(".mc-floating-sidebar-titlebar .mc-header-icon-button"),
      };
    });
    await expect(mark).toBeVisible();
    await expect(page.locator(".workbench-empty-title")).toContainText("中构建什么");
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await trigger.click();
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect.poll(async () => (await measure()).sidebar?.width).toBe(0);
    // Do not immediately re-open under the pointer which just collapsed it.
    await trigger.hover();
    await page.waitForTimeout(140); // Stay beyond the 100ms trigger delay while still over the collapse button.
    await expect(panel).toHaveCount(0);
    await expect(trigger).toBeVisible();
    await page.mouse.move(460, 250);
    await settle(page);
    const collapsed = await measure();
    await capture("left-v2-collapsed");
    await page.mouse.move(2, 220);
    await expect(panel).toBeVisible();
    await expect(panel).toHaveCSS("opacity", "1");
    await settle(page);
    const hovering = await measure();
    expect(hovering.position).toBe("fixed");
    expect(hovering.radius).toBe("10px");
    expect(hovering.leftSidebarWidth).toBe(0);
    expect(hovering.sidebar).toMatchObject({ x: 0, y: 0, width: 260 });
    expect(hovering.sidebar!.height).toBeCloseTo(hovering.height, 0);
    expect(hovering.heading!.height).toBeCloseTo(36, 0);
    expect(hovering.newChat!.y).toBeCloseTo(93, 0);
    expect(hovering.search!.x + hovering.search!.width).toBeCloseTo(252, 0);
    expect(hovering.mark).toEqual(collapsed.mark);
    expect(hovering.input).toEqual(collapsed.input);
    expect(hovering.stage).toEqual(collapsed.stage);
    await capture("left-v2-floating");
    await panel.getByRole("button", { name: "切换工作模式" }).click();
    await expect(page.getByRole("menu", { name: "工作模式" })).toBeVisible();
    await page.mouse.move(660, 300);
    await expect(panel).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await trigger.hover();
    await expect(panel).toBeVisible();
    await expect(panel).toHaveCSS("opacity", "1");
    await panel.getByRole("button", { name: "打开个人资料菜单" }).click();
    await expect(page.getByRole("menu")).toBeVisible();
    await page.mouse.move(610, 300);
    await expect(panel).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await page.mouse.move(1, 300);
    await expect(panel).toHaveCSS("opacity", "1");
    const handle = panel.locator(".mc-sidebar-left-resize-handle");
    await expect(handle).toHaveAttribute("data-mouse-ready", "true");
    await page.mouse.move(256, 300);
    await page.mouse.down();
    await page.mouse.move(340, 300, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => (await measure()).leftSidebarExpandedWidth).toBeCloseTo(344, 0);
    const resized = await measure();
    expect(resized.leftSidebarWidth).toBe(0);
    expect(resized.mark).toEqual(collapsed.mark);
    await page.mouse.move(650, 312);
    await expect(panel).toHaveCount(0);
    await page.mouse.move(1, 313);
    await expect(panel).toHaveCSS("opacity", "1");
    await page.evaluate(() => (window as any).__zustandStore.getState().setThemeMode("dark"));
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await settle(page);
    const dark = await measure();
    expect(dark.sidebar!.width).toBeCloseTo(resized.leftSidebarExpandedWidth, 0);
    expect(dark.bg).not.toEqual(hovering.bg);
    expect(dark.mark).toEqual(collapsed.mark);
    await capture("left-v2-floating-dark");
    await panel.getByRole("button", { name: "打开左侧栏", exact: true }).click();
    await expect(panel).toHaveCount(0);
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await page.mouse.move(620, 211);
    await expect.poll(async () => (await measure()).leftSidebarWidth).toBeCloseTo(resized.leftSidebarExpandedWidth, 0);
    const pinned = await measure();
    expect(pinned.stage!.x).toBeGreaterThan(collapsed.stage!.x);
    await writeFile(info.outputPath("floating.json"), JSON.stringify({ collapsed, hovering, resized, dark, pinned }, null, 2));
  } finally {
    await owner.dispose();
  }
});
