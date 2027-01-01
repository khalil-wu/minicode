import { expect, type ElectronApplication, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { test as desktopTest } from "./fixtures/desktop-session";
import { installNativeContextMenuProbe } from "./fixtures/native-context-menu";

const test = desktopTest.extend<{ nativeMenu: Awaited<ReturnType<typeof installNativeContextMenuProbe>> }>({
  nativeMenu: async ({ desktop }, use) => {
    const probe = await installNativeContextMenuProbe(desktop.app);
    try { await use(probe); }
    finally { await probe.dispose(); }
  },
});

const settle = (page: Page) => page.evaluate(async () => {
  await document.fonts.ready;
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
});

test("pinning during hover entry keeps equal insets for navigation, history and settings", async ({ desktop: { app, page } }, info) => {
  const owner = await app.browserWindow(page);
  const sidebar = page.locator(".mc-sidebar-left");
  const menu = page.locator("header.mc-header [data-app-shell-sidebar-trigger]");
  const geometry = () => sidebar.evaluate(node => {
    const rect = (selector: string) => node.querySelector(selector)!.getBoundingClientRect();
    const stage = document.querySelector(".workbench-stage")!.getBoundingClientRect();
    const rows = [".mc-sidebar-heading", ".mc-sidebar-primary-actions", ".mc-sidebar-mode-content", ".mc-sidebar-profile-button"];
    return {
      transform: getComputedStyle(node).transform,
      offsets: rows.map(selector => {
        const { left, right } = rect(selector);
        return [Math.round(left), Math.round(stage.left - right)];
      }),
    };
  });
  try {
    await owner.evaluate(win => win.setContentSize(964, 740));
    await page.evaluate(() => window.dispatchEvent(new FocusEvent("focus")));
    for (const zoom of [0.9, 1, 1.1]) {
      await owner.evaluate((win, value) => win.webContents.setZoomFactor(value), zoom);
      await page.mouse.move(520, 240);
      await settle(page);
      const expected = { transform: "none", offsets: [[8, 8], [8, 8], [8, 8], [8, 8]] };
      expect(await geometry()).toEqual(expected);
      // 49173 f$ empty row and ss settings trigger. Check layout pixels at
      // each scale, including the signed-out footer with no current project.
      for (const label of ["暂无项目", "暂无聊天"]) {
        const row = sidebar.getByText(label, { exact: true });
        await expect(row).toBeVisible();
        expect(await row.evaluate(node => {
          const style = getComputedStyle(node);
          return [style.fontSize, style.lineHeight, style.paddingLeft, style.opacity, Math.round(node.getBoundingClientRect().height)];
        })).toEqual(["14px", "21px", "8px", "0.5", 37]);
      }
      const footer = sidebar.locator(".mc-sidebar-profile-button");
      expect(await footer.evaluate(node => {
        const gear = node.querySelector('[data-source-icon="gear-light-16"]')!.getBoundingClientRect();
        const title = node.querySelector(".mc-sidebar-profile-label")!.getBoundingClientRect();
        return [getComputedStyle(node).borderRadius, ...[node.getBoundingClientRect().height, gear.left, gear.width, gear.height, title.left, title.height].map(Math.round)];
      })).toEqual(["8px", 32, 15, 18, 18, 39, 21]);
      await page.keyboard.press("ControlOrMeta+Shift+s");
      await expect(sidebar).toHaveCSS("width", "0px");
      await page.mouse.move(3, 210);
      await page.waitForFunction(() => {
        const panel = document.querySelector("[data-app-shell-floating-left-panel]");
        if (!panel) return false;
        const { opacity } = getComputedStyle(panel);
        return Number(opacity) > 0 && Number(opacity) < 1 && panel.getBoundingClientRect().left < 0;
      });
      await page.keyboard.press("ControlOrMeta+Shift+s");
      await expect(menu).toHaveAttribute("aria-expanded", "true");
      await expect(sidebar).toHaveCSS("opacity", "1");
      await settle(page);
      expect(await geometry()).toEqual(expected);
      if (zoom === 0.9) await page.screenshot({ path: info.outputPath("pinned-mid-animation.png") });
    }
  } finally {
    await owner.dispose();
  }
});

test("floating sidebar follows fullscreen state, focus, drag limits and nested help", async ({ desktop: { app, page } }, info) => {
  test.setTimeout(90_000);
  const owner = await app.browserWindow(page);
  const input = page.getByRole("textbox", { name: "消息输入", exact: true });
  const sidebar = page.locator(".mc-sidebar-left");
  const trigger = page.locator("header.mc-header [data-app-shell-sidebar-trigger]");
  const floating = page.getByTestId("app-shell-floating-left-panel");
  const pin = floating.getByRole("button", { name: "打开左侧栏", exact: true });
  const handle = floating.locator(".mc-sidebar-left-resize-handle");
  const preference = () => page.evaluate(() => {
    const { leftSidebarWidth: pinned, leftSidebarExpandedWidth: expanded } = (window as any).__zustandStore.getState();
    return { pinned, expanded };
  });
  const closed = async () => {
    await expect(floating).toHaveCount(0);
    await expect(sidebar).toHaveAttribute("aria-hidden", "true");
    await expect(sidebar).toHaveJSProperty("inert", true);
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
  };
  const open = async () => {
    await page.mouse.move(4, 223);
    await expect(floating).toHaveCSS("opacity", "1");
    await expect(pin).toBeVisible();
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(sidebar).toHaveJSProperty("inert", false);
  };
  const capture = async (name: string) => {
    await settle(page);
    const png = await owner.evaluate(async window => (await window.capturePage()).toPNG().toString("base64"));
    await writeFile(info.outputPath(name + ".png"), Buffer.from(png, "base64"));
  };
  // Exercise the window manager and preload without moving the user to another macOS Space.
  const windowState = async (full: boolean) => {
    await owner.evaluate((win, value) => {
      const original = Object.getOwnPropertyDescriptor(win, "isFullScreen");
      try {
        Object.defineProperty(win, "isFullScreen", { configurable: true, value: () => value });
        win.emit(value ? "enter-full-screen" : "leave-full-screen");
      } finally {
        if (original) Object.defineProperty(win, "isFullScreen", original);
        else Reflect.deleteProperty(win, "isFullScreen");
      }
    }, full);
    await expect.poll(() => page.locator("header.mc-header").evaluate(el =>
      parseFloat(getComputedStyle(el).getPropertyValue("--spacing-token-safe-header-left")) === 6)).toBe(full);
  };
  const samples = [];
  try {
    await owner.evaluate(win => win.setContentSize(1016, 705));
    const draft = "悬浮菜单不会改变草稿";
    await input.fill(draft);
    await page.mouse.move(660, 300);
    await page.keyboard.press("ControlOrMeta+Shift+s");
    await closed();
    const before = await trigger.boundingBox();
    await page.mouse.move(5, 223);
    await settle(page);
    await closed();
    // Dispatch focus signals explicitly. The isolated offscreen window is never activated.
    await page.evaluate(() => window.dispatchEvent(new FocusEvent("blur")));
    await page.mouse.move(4, 223);
    await settle(page);
    await closed();
    await page.evaluate(() => window.dispatchEvent(new FocusEvent("focus")));
    await expect(floating).toHaveCSS("opacity", "1");
    await expect(input).toBeFocused();
    await page.mouse.move(670, 300);
    await closed();

    for (const mode of ["light", "dark"] as const) {
      await page.evaluate(theme => (window as any).__zustandStore.getState().setThemeMode(theme), mode);
      await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
      if (process.platform === "darwin") await windowState(true);
      await open();
      const fullscreen = await pin.boundingBox();
      expect(fullscreen!.x).toBeCloseTo((await trigger.boundingBox())!.x, 0);
      if (process.platform === "darwin") expect(fullscreen!.x).toBeCloseTo(10, 0);
      await capture("float-fullscreen-" + mode);
      if (process.platform === "darwin") await windowState(false);
      await expect.poll(async () => (await pin.boundingBox())!.x).toBeCloseTo(before!.x, 0);
      const restored = await pin.boundingBox();
      const metrics = await preference();
      expect(metrics).toEqual({ pinned: 0, expanded: 260 });
      samples.push({ mode, fullscreen, restored, metrics });
      await capture("float-windowed-" + mode);
      await pin.click();
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
      await expect(floating).toHaveCount(0);
      await expect.poll(preference).toEqual({ pinned: 260, expanded: 260 });
      await trigger.click();
      await closed();
      await page.mouse.move(670, 300);
      await settle(page);
    }
    await open();
    const drag = async (x: number) => {
      const first = (await floating.boundingBox())!;
      await page.mouse.move(first.width - 4, 290);
      await expect(handle).toHaveAttribute("data-mouse-ready", "true");
      await page.mouse.down();
      try {
        await page.mouse.move(x, 290, { steps: 6 });
        await expect(floating).toHaveCount(1);
      } finally { await page.mouse.up(); }
      await expect(page.locator("body")).not.toHaveClass(/layout-dragging/);
    };
    await drag(50);
    await expect.poll(preference).toEqual({ pinned: 0, expanded: 240 });
    await expect(sidebar).toHaveAttribute("data-open", "true");
    await expect(floating).toHaveCSS("width", "240px");
    await capture("float-minimum-after");
    await drag(750);
    await expect.poll(preference).toEqual({ pinned: 0, expanded: 520 });
    await closed();
    await open();
    await page.mouse.dblclick(516, 290);
    await expect.poll(preference).toEqual({ pinned: 0, expanded: 260 });
    await closed();
    await open();

    const profile = floating.getByRole("button", { name: "打开个人资料菜单", exact: true });
    await profile.click();
    const help = page.getByRole("menuitem", { name: "帮助", exact: true });
    await help.hover();
    const shortcuts = page.getByRole("menuitem", { name: "键盘快捷键", exact: true });
    await expect(shortcuts).toBeVisible();
    await shortcuts.hover();
    await expect(floating).toHaveCSS("opacity", "1");
    await capture("float-help-submenu");
    await shortcuts.press("ArrowLeft");
    await expect(shortcuts).toBeHidden();
    await expect(help).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("menuitem", { name: "新功能", exact: true })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(shortcuts).toBeFocused();
    await page.keyboard.press("Enter");
    const dialog = page.locator(".mc-shortcuts-help-dialog");
    await expect(dialog).toBeVisible();
    await expect(help).toBeHidden();
    await page.mouse.move(665, 290);
    await closed();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(input).toHaveText(draft);
    await input.focus();
    await page.keyboard.press("ControlOrMeta+Shift+s");
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expect.poll(preference).toEqual({ pinned: 260, expanded: 260 });
    await expect(input).toBeFocused();
    await writeFile(info.outputPath("float-states.json"), JSON.stringify({ before, samples }, null, 2));
  } finally {
    await owner.dispose();
  }
});

test("More releases the floating sidebar after pointer, keyboard and context-menu handoffs", async ({ desktop: { app, page }, nativeMenu }) => {
  test.setTimeout(65_000);
  const input = page.getByRole("textbox", { name: "消息输入", exact: true });
  const sidebar = page.locator(".mc-sidebar-left");
  const floating = page.getByTestId("app-shell-floating-left-panel");
  const more = sidebar.getByRole("button", { name: "更多", exact: true });
  const menu = page.getByRole("menu", { name: "更多", exact: true });
  const row = menu.getByRole("menuitem", { name: "定时任务", exact: true });
  const context = page.getByRole("menu", { name: "定时任务", exact: true });
  const readAt = () => page.evaluate(() => localStorage.getItem("minicode.automations.readAt"));
  const initialReadAt = await readAt();
  const close = async () => {
    await expect(menu).toBeHidden();
    await expect(context).toBeHidden();
    await expect(floating).toHaveCount(0);
    await expect(sidebar).toHaveAttribute("aria-hidden", "true");
    await expect(sidebar).toHaveJSProperty("inert", true);
  };
  const open = async () => {
    await page.mouse.move(2, 180);
    await expect(floating).toHaveCSS("opacity", "1");
    await expect(more).toHaveAttribute("aria-expanded", "false");
  };
  const draft = "切换菜单时保留的草稿";
  await input.fill(draft);
  await expect(more).toBeVisible();
  await page.mouse.move(730, 323);
  await page.keyboard.press("ControlOrMeta+Shift+s");
  await close();
  for (const key of ["ArrowDown", "ArrowUp", "Enter", "Space"]) {
    await open();
    await more.press(key);
    if (key === "ArrowUp") {
      await expect(menu.getByRole("menuitem", { name: "自定义边栏", exact: true })).toBeFocused();
      await page.keyboard.press("ArrowUp");
    }
    await expect(row).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
    await expect(menu).toBeHidden();
    await more.hover();
    await expect(row).toBeVisible();
    const trigger = (await more.boundingBox())!;
    const item = (await row.boundingBox())!;
    const y = trigger.y + trigger.height / 2;
    // Travel through the space separating the trigger from the portal in both directions.
    for (let pass = 0; pass < 3; pass++) {
      // Dispatch one uninterrupted native pointer path. A Playwright round
      // trip at the gap can consume the full 100 ms stationary close delay.
      await app.evaluate(({ BrowserWindow }, points) => {
        const window = BrowserWindow.getAllWindows().find(win => win.webContents.getURL() === points.url);
        if (!window) throw new Error("Missing sidebar owner");
        for (const x of points.x) window.webContents.sendInputEvent({ type: "mouseMove", x: Math.round(x), y: Math.round(points.y) });
      }, { url: page.url(), x: [trigger.x + trigger.width - 1, trigger.x + trigger.width + 2, item.x + 12], y });
      await expect.poll(() => row.evaluate(node => node.matches(":hover"))).toBe(true);
      await expect(menu).toBeVisible();
      await expect(floating).toBeVisible();
    }
    if (key === "ArrowDown" || key === "ArrowUp") {
      await row.press(key === "ArrowDown" ? "Shift+F10" : "ContextMenu");
    } else await row.click({ button: "right" });
    const native = await nativeMenu.waitForMenu();
    expect(native.items).toMatchObject([{ label: "全部标记为已读", enabled: true }]);
    await expect(context).toBeHidden();
    await expect(menu).toBeHidden();
    await page.mouse.move(730, 323);
    await expect(floating).toBeVisible();
    await nativeMenu.dismiss();
    await close();
    expect(await readAt()).toBe(initialReadAt);
  }
  await open();
  await more.hover();
  await expect(row).toBeVisible();
  await page.mouse.move(730, 323);
  await close();
  await page.keyboard.press("ControlOrMeta+b");
  await expect(more).toBeVisible();
  await more.press("Enter");
  await expect(row).toBeFocused();
  await page.keyboard.press("ControlOrMeta+Shift+s");
  await close();
  await page.keyboard.press("ControlOrMeta+b");
  await expect(more).toBeVisible();
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await expect(input).toHaveText(draft);
});

const addSidebarProject = async (app: ElectronApplication, page: Page, profile: string) => {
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
    // A renderer-only seed can be overwritten by the startup workspace.recent.list.
    // Substitute only the OS picker and wait for the registered project.
    await app.evaluate(({ dialog }, directory) => {
      dialog.showOpenDialog = (async (_win, options) => options?.properties?.includes("openDirectory")
        ? { canceled: false, filePaths: [directory] } : { canceled: true, filePaths: [] }) as typeof dialog.showOpenDialog;
    }, project);
    await page.evaluate(() => {
      const state = (window as any).__zustandStore.getState();
      state.setThemeMode("light");
      state.setAppMode("cowork");
      state.setRightPanelOpen(false);
      state.setLeftSidebarWidth(260);
    });
    await page.waitForFunction(() => (window as any).__zustandStore.getState().recentWorkspacesStatus === "loaded");
    const addProject = page.getByRole("button", { name: "添加新项目", exact: true });
    await page.locator(".mc-sidebar-project-heading").filter({ has: addProject }).hover();
    await addProject.click();
    const dialog = page.getByRole("dialog", { name: "创建项目", exact: true });
    await dialog.getByRole("button", { name: "添加", exact: true }).click();
    await expect(dialog.locator(".mc-project-source-title")).toHaveText("MiniCode");
    const name = dialog.getByRole("textbox", { name: "项目名称", exact: true });
    await expect(name).toHaveValue("");
    await name.fill("MiniCode");
    await dialog.getByRole("button", { name: "创建项目", exact: true }).click();
    const trust = page.getByRole("dialog", { name: "信任此文件夹吗？" });
    await expect(trust.getByRole("listitem")).toHaveText(project);
    const registration = page.waitForResponse(response =>
      new URL(response.url()).pathname === "/api/projects" && response.request().method() === "POST");
    await trust.getByRole("button", { name: "信任文件夹", exact: true }).click();
    const response = await registration;
    expect(response.ok()).toBe(true);
    expect(await response.json()).toMatchObject({ project: { name: "MiniCode", path: project, source_folders: [project] } });
    await expect(trust).toBeHidden();
    await expect(dialog).toBeHidden();
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().workingDirectory)).toBe(project);
    await expect(page.locator("h1.workbench-empty-title").getByRole("button")).toHaveText("MiniCode");
    return { addProject, project };
  } finally {
    await owner.dispose();
  }
};

test("sidebar Git fork menu keeps an empty chat on its source after rejection", async ({ desktop: { app, page, profile }, nativeMenu }, info) => {
  test.setTimeout(90_000);
  const { project } = await addSidebarProject(app, page, profile);
  execFileSync("git", ["-C", project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "Initial"], { windowsHide: true });
  expect(await page.evaluate(workspaceRoot => (window as any).__zustandStore.getState()
    .createConversation({ bindWorkspace: true, workspaceRoot, appMode: "cowork" }), project)).toBe(true);
  const row = page.locator("[data-session-row][data-active=true]");
  await expect(row).toHaveCount(1);
  const thread = row.locator(":scope > button");
  const sourceId = await row.getAttribute("data-session-thread-id");
  expect(sourceId).toBeTruthy();
  const probe = await page.context().newCDPSession(page);
  const wire: Array<{ type: string; command?: string; level?: string; message?: string; conversation_id?: string; target?: string;
    data?: { branch_created?: boolean; branch_conversation_id?: string; allowed?: boolean } }> = [];
  try {
    await probe.send("Network.enable");
    const observe = (frame: { response: { opcode: number; payloadData: string } }) => {
      if (frame.response.opcode !== 1) return;
      const event = JSON.parse(frame.response.payloadData);
      if (["context.fork", "conversation.worktree.handoff.preflight", "conversation.worktree.handoff.execute"]
        .includes(event.command ?? event.type)) wire.push(event);
    };
    probe.on("Network.webSocketFrameReceived", observe);
    probe.on("Network.webSocketFrameSent", observe);
    await thread.click({ button: "right" });
    const menu = await nativeMenu.waitForMenu();
    const choices = menu.items.find(item => item.label === "分叉")?.submenu;
    expect(choices?.map(item => item.label)).toEqual(["创建聊天分支", "在新工作树中创建聊天分支"]);
    expect(choices?.every(item => item.enabled && item.iconSize?.width === 16)).toBe(true);
    const masks = (await nativeMenu.readIconMasks(2)).filter(icon => icon.path[0] === "分叉");
    await nativeMenu.choose(["分叉", "在新工作树中创建聊天分支"]);
    const modal = page.getByTestId("thread-handoff-modal");
    await expect.poll(() => wire.find(event => event.command === "context.fork")?.level).toBe("error");
    expect(wire.find(event => event.command === "context.fork")?.message).toContain("visible message");
    expect(wire.find(event => event.type === "context.fork")).toMatchObject({ conversation_id: sourceId });
    await expect(modal).toHaveCount(0);
    await expect(row).toHaveAttribute("data-session-thread-id", sourceId!);
    expect(wire.some(event => event.type.startsWith("conversation.worktree.handoff."))).toBe(false);
    const worktrees = execFileSync("git", ["-C", project, "worktree", "list", "--porcelain"],
      { encoding: "utf8", windowsHide: true }).split("\n").filter(line => line.startsWith("worktree "));
    expect(worktrees).toHaveLength(1);
    await writeFile(info.outputPath("git-fork.json"), JSON.stringify({ menu, masks }));
  } finally {
    await probe.detach();
  }
});

// LocalAccessContext.readIdentity requires an execution-storage owner or a
// signed-in account. Select the same offline provider shape used by the native
// app-server tests. Restart before installing the native menu probe.
const localThreadTest = test.extend({
  desktop: async ({ desktop }, use) => {
    const home = path.join(desktop.profile, "codex");
    const runtime = await desktop.app.evaluate(({ app }) => ({
      home: process.env.CODEX_HOME, userData: app.getPath("userData"), root: process.env.MINICODE_E2E_ISOLATION_ROOT,
    }));
    expect(runtime.home).toBe(home);
    expect(runtime.userData).toBe(desktop.profile);
    expect(await realpath(home)).toBe(home);
    if (runtime.root) {
      expect(home.startsWith(await realpath(runtime.root) + path.sep)).toBe(true);
      expect((await stat(home)).dev).toBe((await stat(runtime.root)).dev);
    }
    await writeFile(path.join(home, "config.toml"), [
      'model_provider = "paired_native_provider"',
      '[model_providers.paired_native_provider]',
      'name = "Paired native provider"',
      'base_url = "http://127.0.0.1:1/v1"',
      'wire_api = "responses"',
      "requires_openai_auth = false",
      "supports_websockets = false",
      "",
    ].join("\n"), { flag: "wx" });
    await desktop.restart();
    await expect.poll(() => desktop.page.evaluate(async () =>
      (await (window as any).__MINICODE_RUNTIME__.desktop.threadReadState.read()).status)).toBe("ready");
    await use(desktop);
  },
});

localThreadTest("unread threads keep their title color and swap their dot for actions", async ({ desktop: { page } }, info) => {
  await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
  const title = page.locator('button.mc-header-thread-title[aria-haspopup="menu"]');
  const choose = (name: string) => page.getByRole("menuitem", { name, exact: true }).click();
  await title.click();
  await choose("重命名");
  const dialog = page.getByRole("dialog", { name: "重命名聊天", exact: true });
  await dialog.getByRole("textbox").fill("你好");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  const row = page.locator(".mc-sidebar-left [data-session-row]").filter({ hasText: "你好" });
  const label = row.locator("[data-thread-title]");
  await expect(label).toBeVisible();
  const color = await label.evaluate(node => getComputedStyle(node).color);
  const id = await row.getAttribute("data-session-thread-id");
  const saved = () => page.evaluate(async id =>
    (await (window as any).__MINICODE_RUNTIME__.desktop.threadReadState.read()).unreadThreadIds.includes(id), id);
  await title.click();
  await choose("标记为未读");
  await expect.poll(saved).toBe(true);
  await page.getByRole("button", { name: "新聊天", exact: true }).first().click();
  await page.getByRole("textbox", { name: "消息输入", exact: true }).hover();
  const dot = row.locator(".mc-session-unread-dot");
  await expect(dot).toBeVisible();
  await expect(dot).toHaveCSS("width", "8px");
  await expect(dot).toHaveCSS("height", "8px");
  await expect(label).toHaveCSS("color", color);
  await row.screenshot({ path: info.outputPath("unread-thread.png") });
  await label.hover();
  await expect(dot).toBeHidden();
  await expect(row.locator(".mc-session-action-rail")).toHaveCSS("opacity", "1");
  await label.click();
  await expect(row).toHaveAttribute("data-active", "true");
  await expect(dot).toHaveCount(0);
  await title.click();
  await choose("标记为已读");
  await expect.poll(saved).toBe(false);
});

localThreadTest("sidebar thread menus retain native grouping, shortcuts and section placement", async ({ desktop: { app, page, profile }, nativeMenu }, info) => {
  test.setTimeout(90_000);
  const owner = await app.browserWindow(page);
  try {
    const { project } = await addSidebarProject(app, page, profile);
    expect(await page.evaluate(() => (window as any).__zustandStore.getState()
      .createConversation({ bindWorkspace: false, appMode: "cowork" }))).toBe(true);
    const row = page.locator("[data-session-row][data-active=true]");
    await expect(row).toHaveCount(1);
    const thread = row.locator(":scope > button");
    const capture = async (name: string) => {
      await settle(page);
      const png = await owner.evaluate(async win => (await win.capturePage()).toPNG().toString("base64"));
      await writeFile(info.outputPath(name + ".png"), Buffer.from(png, "base64"));
    };
    const title = page.locator('button.mc-header-thread-title[aria-haspopup="menu"]');
    await title.click();
    const titleMenu = page.locator(".mc-chat-actions-menu[id]");
    const rows = titleMenu.getByRole("menuitem");
    await expect(rows.nth(0)).toHaveAccessibleName("置顶");
    await expect(rows.nth(1)).toHaveAccessibleName("重命名");
    await expect(rows.nth(2)).toHaveAccessibleName("复制");
    await expect(rows.nth(3)).toHaveAccessibleName("标记为未读");
    await expect(titleMenu.locator(".mc-menu-shortcut")).toHaveText(["P", "R", "U", "S", "W", "A"]);
    await expect(rows.nth((await rows.count()) - 2)).toHaveAccessibleName("归档");
    await expect(rows.last()).toHaveAccessibleName("删除");
    const copy = titleMenu.getByRole("menuitem", { name: "复制", exact: true });
    await expect(copy).toBeVisible();
    await copy.hover();
    const flyout = page.getByRole("menu", { name: "复制", exact: true });
    await expect(flyout.getByRole("menuitem", { name: "复制深度链接" })).toBeVisible();
    await expect(flyout.locator(".mc-menu-shortcut")).toHaveText(["L", "M", "D"]);
    await capture("thread-title-copy");
    for (const dropdown of [titleMenu, flyout]) {
      await expect(dropdown).toHaveCSS("min-width", dropdown === titleMenu ? "220px" : "180px");
      await expect(dropdown).toHaveCSS("padding", "6px");
      await expect(dropdown).toHaveCSS("border-radius", "16px");
      await expect(dropdown).toHaveCSS("corner-shape", "round");
      const first = dropdown.getByRole("menuitem").first();
      await expect(first).toHaveCSS("border-radius", "12px");
      await expect(first).toHaveCSS("corner-shape", "round");
    }
    const parentBounds = (await titleMenu.boundingBox())!;
    const childBounds = (await flyout.boundingBox())!;
    expect(parentBounds.width).toBeLessThanOrEqual(282);
    expect(childBounds.x - parentBounds.x - parentBounds.width).toBeCloseTo(5, 0);
    expect(childBounds.y + 6).toBeCloseTo((await copy.boundingBox())!.y, 0);
    await page.keyboard.press("Escape");
    await expect(flyout).toBeHidden();
    await expect(titleMenu).toBeHidden();
    await expect(title).toBeFocused();

    const id = await row.getAttribute("data-session-thread-id");
    expect(id).toBeTruthy();
    const readProjection = () => page.evaluate(async id => {
      const snapshot = await (window as any).__MINICODE_RUNTIME__.desktop.threadReadState.read();
      const state = (window as any).__zustandStore.getState();
      return { owner: state.conversationId, status: snapshot.status,
        saved: snapshot.unreadThreadIds?.includes(id),
        projected: state.conversations.find((thread: { id: string }) => thread.id === id)?.hasUnreadTurn };
    }, id);
    await title.press("ArrowDown");
    await expect(rows.first()).toBeFocused();
    await page.keyboard.press("u");
    await expect(titleMenu).toBeHidden();
    await expect.poll(readProjection).toEqual({ owner: id, status: "ready", saved: true, projected: true });
    await title.click();
    const markRead = titleMenu.getByRole("menuitem", { name: "标记为已读" });
    await expect(markRead.locator(".mc-menu-shortcut")).toHaveText("U");
    await capture("thread-title-mark-read");
    await markRead.click();
    await expect(titleMenu).toBeHidden();
    await expect.poll(readProjection).toEqual({ owner: id, status: "ready", saved: false, projected: false });
    await thread.hover();
    await capture("thread-hover");
    await thread.click({ button: "right" });
    const menu = await nativeMenu.waitForMenu();
    const actions = ["置顶", "重命名", "复制", "-", "标记为未读", "移至项目", "移至分区", "-", "分叉", "-", "在新窗口中打开", "-", "归档", "删除"];
    expect(menu.items.map(item => item.label || "-")).toEqual(actions);
    expect(menu.items.flatMap(item => item.accelerator ?? [])).toEqual(["P", "R", "U", "W", "A"]);
    expect(menu.items.find(item => item.label === "复制")?.submenu?.map(item => [item.label, item.accelerator]))
      .toEqual([["复制深度链接", "L"], ["复制为 Markdown", "M"], ["复制工作目录", "D"]]);
    expect(menu.items.find(item => item.label === "移至项目")?.submenu?.map(item => item.label)).toEqual(["MiniCode"]);
    expect(menu.items.find(item => item.label === "分叉")?.submenu).toBeUndefined();
    const masks = await nativeMenu.readIconMasks(2);
    expect(masks).toHaveLength(14);
    for (const icon of masks) {
      expect(icon.alpha, icon.path.join(" / ")).toHaveLength(32 * 32);
      expect(Math.max(...icon.alpha)).toBeGreaterThan(0);
    }
    await nativeMenu.dismiss();
    await expect(thread).toHaveAttribute("aria-expanded", "false");
    const byKeyboard = async () => {
      await thread.focus();
      await page.keyboard.press("Shift+F10");
      return nativeMenu.waitForMenu();
    };
    const keyboard = await byKeyboard();
    expect(keyboard.items).toEqual(menu.items);
    await nativeMenu.choose("删除");
    const modal = page.getByRole("dialog");
    await expect(modal).toHaveAccessibleName("要删除聊天吗？");
    await modal.getByRole("button", { name: "取消" }).click();
    await expect(modal).toBeHidden();
    await expect(row).toHaveAttribute("data-session-thread-id", id!);
    await thread.click({ button: "right" });
    await nativeMenu.waitForMenu();
    await nativeMenu.choose("置顶");
    const pins = page.getByRole("region", { name: "置顶", exact: true });
    await expect(pins.locator("[data-session-thread-id]")).toHaveAttribute("data-session-thread-id", id!);
    await capture("thread-pinned");
    const pinned = await byKeyboard();
    expect(pinned.items.map(item => item.label || "-")).toEqual(["取消置顶", ...actions.slice(1)]);
    const pinnedMasks = await nativeMenu.readIconMasks(2);
    await nativeMenu.choose(["移至分区", "新建分区…"]);
    await modal.getByRole("textbox", { name: "分区名称" }).fill("Destination");
    const creation = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/sections")
      && response.request().method() === "POST");
    await modal.getByRole("button", { name: "创建分区", exact: true }).click();
    const response = await creation;
    expect(response.ok()).toBe(true);
    expect(response.request().postDataJSON()).toMatchObject({ item_keys: [`thread:${id}`] });
    const section = page.getByRole("region", { name: "Destination", exact: true });
    await expect(section.locator("[data-session-thread-id]")).toHaveAttribute("data-session-thread-id", id!);
    await expect(pins).toHaveCount(0);
    await capture("thread-section");
    await thread.click({ button: "right" });
    const moved = await nativeMenu.waitForMenu();
    expect(moved.items.find(item => item.label === "移至分区")?.submenu?.filter(item => item.type !== "separator")
      .map(item => item.label)).toEqual(["✓ Destination", "从“Destination”中移除", "新建分区…"]);
    const movedMasks = await nativeMenu.readIconMasks(2);
    await writeFile(info.outputPath("thread-menu.json"), JSON.stringify({ menu, masks, pinned, pinnedMasks, moved, movedMasks }));
    await nativeMenu.choose(["移至分区", "从“Destination”中移除"]);
    await expect(section.locator("[data-session-thread-id]")).toHaveCount(0);
    await expect(row).toHaveAttribute("data-session-thread-id", id!);

    // Z14h@10338485: header and row share the same assignment and undo actions.
    const chooseTitleItem = async (group: string, label: string) => {
      await title.click();
      await titleMenu.getByRole("menuitem", { name: group, exact: true }).hover();
      const groupMenu = page.getByRole("menu", { name: group, exact: true });
      await groupMenu.getByText(label, { exact: true }).click();
      await expect(titleMenu).toBeHidden();
    };
    const moveSection = async (label: string, assigned: boolean) => {
      const moved = page.waitForResponse(response =>
        new URL(response.url()).pathname.endsWith("/sections/move") && response.request().method() === "POST");
      await chooseTitleItem("移至分区", label);
      const receipt = await moved;
      expect(receipt.ok()).toBe(true);
      expect(receipt.request().postDataJSON()).toMatchObject({
        kind: "thread", id, section_id: assigned ? expect.any(String) : null,
      });
      await expect(section.locator("[data-session-thread-id]")).toHaveCount(assigned ? 1 : 0);
    };
    await moveSection("Destination", true);
    await moveSection("从“Destination”中移除", false);
    await chooseTitleItem("移至分区", "新建分区…");
    await expect(modal.getByRole("textbox", { name: "分区名称" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(modal).toBeHidden();

    const assignment = () => page.evaluate(id => {
      const state = (window as any).__zustandStore.getState();
      const current = state.conversations.find((chat: { id: string }) => chat.id === id);
      return [state.conversationId, current?.projectId ?? "", current?.workspaceRoot ?? ""];
    }, id);
    const initial = await assignment();
    expect(initial.slice(0, 2)).toEqual([id, ""]);
    await chooseTitleItem("移至项目", "MiniCode");
    await expect(modal).toHaveAccessibleName("将对话移至项目？");
    await modal.getByRole("button", { name: "取消", exact: true }).click();
    await expect(modal).toBeHidden();
    expect(await assignment()).toEqual(initial);
    await chooseTitleItem("移至项目", "MiniCode");
    await modal.getByRole("button", { name: "移至项目", exact: true }).click();
    await expect.poll(assignment).toEqual([id, project, initial[2]]);
    await chooseTitleItem("移至项目", "从“MiniCode”中移除");
    await expect.poll(assignment).toEqual(initial);
  } finally {
    await owner.dispose();
  }
});

test("sidebar project menus retain shortcuts, section placement and project actions", async ({ desktop: { app, page, profile }, nativeMenu }, info) => {
  test.setTimeout(90_000);
  const owner = await app.browserWindow(page);
  try {
    const { project } = await addSidebarProject(app, page, profile);
    const projectRow = page.locator(".mc-workspace-group-header").filter({ has: page.getByRole("button", { name: "MiniCode", exact: true }) });
    const folder = projectRow.getByRole("button", { name: "MiniCode", exact: true });
    const more = projectRow.getByRole("button", { name: "MiniCode 的项目操作", exact: true });
    const menu = page.getByRole("menu", { name: "项目操作", exact: true });
    const modal = page.getByRole("dialog");
    const capture = async (name: string) => {
      await settle(page);
      const png = await owner.evaluate(async win => (await win.capturePage()).toPNG().toString("base64"));
      await writeFile(info.outputPath(name + ".png"), Buffer.from(png, "base64"));
    };
    const open = async () => {
      await projectRow.hover();
      await more.click();
      await expect(more).toHaveAttribute("aria-expanded", "true");
      await expect(menu).toBeVisible();
    };
    const pinned = () => page.evaluate(path => (window as any).__zustandStore.getState().recentWorkspaces
      .find((workspace: { path: string }) => workspace.path === path)?.pinned, project);
    const metrics = async () => page.evaluate(() => {
      const measure = (element: Element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return {
          tag: element.tagName, role: element.getAttribute("role"), cls: element.getAttribute("class"),
          text: element.textContent?.trim().slice(0, 64), x, y, width, height, font: style.font,
          color: style.color, bg: style.backgroundColor, border: style.border, radius: style.borderRadius,
          corner: style.getPropertyValue("corner-shape"),
          shadow: style.boxShadow, padding: style.padding, margin: style.margin, gap: style.gap,
        };
      };
      return {
        dpr: devicePixelRatio, trigger: measure(document.querySelector(".mc-workspace-menu")!),
        title: measure(document.querySelector(".workbench-empty-title")!),
        all: [...document.querySelectorAll(".mc-project-menu, .mc-project-menu *")].map(measure),
      };
    });
    const ordinary = page.getByRole("region", { name: "项目", exact: true });
    const pins = page.getByRole("region", { name: "置顶", exact: true });
    const actions = ["置顶项目", "本地项目设置", "移至分区", "在 Finder 中显示", "归档聊天", "移除项目"];
    await expect.poll(pinned).toBe(false);
    await expect(ordinary.locator(".mc-workspace-group-header")).toBeVisible();
    await open();
    await expect(menu.getByRole("menuitem")).toHaveCount(actions.length);
    for (const label of actions) await expect(menu.getByRole("menuitem", { name: label, exact: true })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "归档聊天" })).toBeDisabled();
    const first = menu.getByRole("menuitem", { name: "置顶项目", exact: true });
    await expect(first).toBeFocused();
    await capture("project-sidebar");
    const initial = await metrics();
    const surface = initial.all.find(node => node.role === "menu")!;
    const checkCorners = ({ all }: typeof initial) => {
      for (const node of all) {
        if (node.role === "menu") expect(node).toMatchObject({ radius: "16px", corner: "round", padding: "6px" });
        if (node.role === "menuitem") expect(node).toMatchObject({ radius: "12px", corner: "round", padding: "5px 8px" });
      }
    };
    checkCorners(initial);
    expect(surface.width).toBeGreaterThanOrEqual(179.9);
    expect(surface.height).toBeCloseTo(210.4, 0);
    await writeFile(info.outputPath("project-metrics.json"), JSON.stringify(initial));
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(more).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(menu.getByRole("menuitem", { name: "移除项目" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(first).toBeFocused();
    await page.keyboard.press("e");
    await expect(modal.getByRole("textbox", { name: "项目名称" })).toHaveValue("MiniCode");
    await modal.getByRole("button", { name: "取消" }).click();
    await expect(modal).toBeHidden();
    await more.focus();
    await page.keyboard.press("Enter");
    await expect(menu).toBeVisible();
    await page.keyboard.press("p");
    await expect.poll(pinned).toBe(true);
    await expect(pins.locator(".mc-workspace-group-header")).toBeVisible();
    await expect(ordinary.locator(".mc-workspace-group-header")).toHaveCount(0);
    await expect(menu).toBeHidden();

    await folder.click({ button: "right" });
    const secondary = await nativeMenu.waitForMenu();
    expect(secondary.items.filter(item => item.type !== "separator").map(item => item.label)).toEqual(["取消置顶项目", ...actions.slice(1)]);
    expect(secondary.items.filter(item => item.accelerator).map(item => item.accelerator)).toEqual(["P", "E", "O", "A"]);
    expect(secondary.items.find(item => item.label === "归档聊天")?.enabled).toBe(false);
    await nativeMenu.choose("取消置顶项目");
    await expect.poll(pinned).toBe(false);
    await expect(ordinary.locator(".mc-workspace-group-header")).toBeVisible();
    await expect(pins).toHaveCount(0);
    await open();
    await menu.getByRole("menuitem", { name: "置顶项目", exact: true }).click();
    await expect.poll(pinned).toBe(true);

    const create = page.getByRole("menuitem", { name: "新建分区…", exact: true });
    // In the 705pt window the submenu crosses the translucent home title.
    // Repeat above the title in a taller window to distinguish the two surfaces.
    await owner.evaluate(win => win.setContentSize(1016, 905));
    await page.waitForFunction(() => window.innerHeight > 950);
    await open();
    await menu.getByRole("menuitem", { name: "移至分区" }).hover();
    await expect(create).toBeVisible();
    await capture("project-section-tall");
    const tall = await metrics();
    expect(tall.title.y).toBeGreaterThan(tall.all.find(node => node.text === "新建分区…" && node.role === "menuitem")!.y + 50);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await owner.evaluate(win => win.setContentSize(1016, 705));
    await page.waitForFunction(() => window.innerHeight < 800);
    for (const mode of ["dark", "light"] as const) {
      await page.evaluate(theme => (window as any).__zustandStore.getState().setThemeMode(theme), mode);
      await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
      await open();
      await expect(menu.getByRole("menuitem", { name: "取消置顶项目", exact: true })).toBeFocused();
      const suffix = mode === "dark" ? "-dark" : "";
      await capture("project-pinned" + suffix);
      await menu.getByRole("menuitem", { name: "移至分区" }).hover();
      await expect(create).toBeVisible();
      await capture("project-section" + suffix);
      const nested = await metrics();
      checkCorners(nested);
      const menus = nested.all.filter(node => node.role === "menu");
      expect(menus).toHaveLength(2);
      const flyout = menus[1]!;
      expect(flyout.x).toBeCloseTo(surface.x + surface.width - 3, 0);
      expect(flyout.height).toBeCloseTo(40.57, 0);
      await writeFile(info.outputPath("project-section-metrics" + suffix + ".json"), JSON.stringify(nested));
      if (mode === "dark") {
        await page.keyboard.press("Escape");
        await expect(menu).toBeHidden();
      }
    }
    await create.click();
    await modal.getByRole("textbox", { name: "分区名称" }).fill("Destination");
    await modal.getByRole("button", { name: "取消" }).click();
    await expect.poll(pinned).toBe(true);
    await expect(modal).toBeHidden();

    await folder.focus();
    await page.keyboard.press("Shift+F10");
    const keys = await nativeMenu.waitForMenu();
    expect(keys.items.find(item => item.label === "移至分区")?.submenu?.map(item => item.label)).toEqual(["新建分区…"]);
    await nativeMenu.choose(["移至分区", "新建分区…"]);
    await modal.getByRole("textbox", { name: "分区名称" }).fill("Destination");
    const creation = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/sections")
      && response.request().method() === "POST");
    await modal.getByRole("button", { name: "创建分区", exact: true }).click();
    const response = await creation;
    expect(response.ok()).toBe(true);
    expect(response.request().postDataJSON()).toMatchObject({ item_keys: [`project:${project}`] });
    await expect.poll(pinned).toBe(false);
    const section = page.getByRole("region", { name: "Destination", exact: true });
    await expect(section.locator(".mc-workspace-group-header")).toBeVisible();
    await capture("project-moved");
    const pinAction = async (key: string | null, target: string, append = false) => {
      await folder.focus();
      const moving = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/sections/move")
        && response.request().method() === "POST");
      if (key) await page.keyboard.press(key);
      else {
        await page.keyboard.press("Shift+F10");
        await nativeMenu.waitForMenu();
        await nativeMenu.choose("置顶项目");
      }
      const transition = await moving;
      expect(transition.ok()).toBe(true);
      expect(transition.request().postDataJSON()).toEqual({ kind: "project", id: project,
        section_id: target, ...(append ? { append: true } : {}) });
      await expect.poll(pinned).toBe(target === "pinned");
      await expect(section.locator(".mc-workspace-group-header")).toHaveCount(target === "pinned" ? 0 : 1);
      await expect(pins.locator(".mc-workspace-group-header")).toHaveCount(target === "pinned" ? 1 : 0);
      await expect(ordinary.locator(".mc-workspace-group-header")).toHaveCount(0);
    };
    const targetId = (await response.json()).section.id as string;
    await pinAction(null, "pinned");
    await capture("project-section-pinned");
    await pinAction("ControlOrMeta+z", targetId, true);
    await capture("project-section-restored");
    await pinAction("ControlOrMeta+Shift+z", "pinned");
    await pinAction("ControlOrMeta+z", targetId, true);
    await folder.click({ button: "right" });
    const moved = await nativeMenu.waitForMenu();
    expect(moved.items.find(item => item.label === "移至分区")?.submenu?.filter(item => item.type !== "separator")
      .map(item => item.label)).toEqual(["✓ Destination", "从“Destination”中移除", "新建分区…"]);
    const removal = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/sections/move")
      && response.request().method() === "POST");
    await nativeMenu.choose(["移至分区", "从“Destination”中移除"]);
    const removed = await removal;
    expect(removed.ok()).toBe(true);
    expect(removed.request().postDataJSON()).toMatchObject({ kind: "project", id: project, section_id: null });
    await expect(section.locator(".mc-workspace-group-header")).toHaveCount(0);
    await expect(folder).toBeVisible();
    await expect.poll(pinned).toBe(false);
    await writeFile(info.outputPath("project-actions.json"), JSON.stringify({ secondary, keys, moved }));
  } finally {
    await owner.dispose();
  }
});

test("hovering the collapsed sidebar overlays the empty workspace and retains menus without pinning", async ({ desktop: { app, page, profile }, nativeMenu }, info) => {
  test.setTimeout(90_000);
  const owner = await app.browserWindow(page);
  try {
    const { addProject } = await addSidebarProject(app, page, profile);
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
        more: box(".mc-sidebar-more button"), menu: box(".mc-sidebar-more-menu"),
        scheduled: box(".mc-sidebar-more-menu [role='menuitem']"),
        separator: box(".mc-sidebar-more-menu [role='separator']"),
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
    await capture("left-collapsed");
    const input = page.getByRole("textbox", { name: "消息输入", exact: true });
    await input.focus();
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
    const activeProject = panel.locator(".mc-workspace-group-header[data-active='true']");
    await expect(activeProject).toContainText("MiniCode");
    await expect(panel.getByRole("button", { name: "新聊天", exact: true })).not.toHaveAttribute("aria-current", "page");
    const navigation = panel.locator("nav.mc-sidebar-nav");
    await expect(navigation.getByRole("button")).toHaveText(["新聊天", "代码审查", "插件", "更多"]);
    const projectHeading = panel.locator(".mc-sidebar-project-heading").filter({ has: addProject });
    await projectHeading.hover();
    await expect(addProject).toHaveCSS("opacity", "1");
    await capture("left-project");
    const more = navigation.getByRole("button", { name: "更多", exact: true });
    const menu = page.getByRole("menu", { name: "更多" });
    const scheduled = menu.getByRole("menuitem", { name: "定时任务" });
    const checkMore = async (preview: Awaited<ReturnType<typeof measure>>) => {
      expect(preview.menu!.width).toBeCloseTo(172, 0);
      expect(preview.menu!.x - preview.more!.x - preview.more!.width).toBeCloseTo(5, 0);
      expect(preview.separator!.x).toBeCloseTo(preview.menu!.x, 1);
      expect(preview.separator!.width).toBeCloseTo(preview.menu!.width, 1);
      await expect(menu).toHaveCSS("border-radius", "16px");
      await expect(menu).toHaveCSS("corner-shape", "round");
      for (const item of [scheduled, menu.getByRole("menuitem", { name: "自定义边栏" })]) {
        await expect(item).toHaveCSS("border-radius", "12px");
        await expect(item).toHaveCSS("corner-shape", "round");
      }
    };
    await more.hover();
    await expect(scheduled).toBeVisible();
    await expect(input).toBeFocused();
    await expect(menu.getByRole("menuitem")).toHaveText(["定时任务", "自定义边栏"]);
    await expect(menu).toHaveCSS("opacity", "1");
    await capture("left-more");
    const preview = await measure();
    await checkMore(preview);
    expect(preview.scheduled!.y + preview.scheduled!.height / 2).toBeCloseTo(preview.more!.y + preview.more!.height / 2, 0);
    await scheduled.hover();
    await expect(panel).toBeVisible();
    await page.waitForTimeout(150); // Cross the trigger-to-portal gap and its 100ms close delay.
    await expect(menu).toBeVisible();
    await projectHeading.hover();
    await expect(menu).toBeHidden();
    await more.press("ArrowDown");
    await expect(scheduled).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
    await expect(menu).toBeHidden();
    await more.click();
    await expect(scheduled).toBeFocused();
    await panel.getByRole("button", { name: "切换模式，当前模式：MiniCode", exact: true }).click();
    await expect(menu).toBeHidden();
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
    await capture("left-floating-dark");
    await more.hover();
    await expect(menu).toHaveCSS("opacity", "1");
    await capture("left-more-dark");
    const darkPreview = await measure();
    await checkMore(darkPreview);
    await scheduled.click({ button: "right" });
    const readMenu = await nativeMenu.waitForMenu();
    expect(readMenu.items).toMatchObject([{ label: "全部标记为已读", enabled: true }]);
    if (process.platform === "darwin") expect(readMenu.items[0].iconSize).toEqual({ width: 16, height: 16 });
    expect(readMenu.windowId).toBe(await owner.evaluate(window => window.id));
    await writeFile(info.outputPath("scheduled-native-menu.json"), JSON.stringify(readMenu, null, 2));
    await expect(menu).toBeHidden();
    await more.hover();
    await page.waitForTimeout(250); // No hover preview while a native action is pending.
    await expect(menu).toBeHidden();
    const beforeRead = await page.evaluate(() => Date.now());
    await nativeMenu.choose("全部标记为已读");
    await expect.poll(() => page.evaluate(() => Number(localStorage.getItem("minicode.automations.readAt")))).toBeGreaterThanOrEqual(beforeRead);
    await expect(more).toBeFocused();
    await panel.getByRole("button", { name: "打开左侧栏", exact: true }).click();
    await expect(panel).toHaveCount(0);
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await page.mouse.move(620, 211);
    await expect.poll(async () => (await measure()).leftSidebarWidth).toBeCloseTo(resized.leftSidebarExpandedWidth, 0);
    const pinned = await measure();
    expect(pinned.stage!.x).toBeGreaterThan(collapsed.stage!.x);
    await writeFile(info.outputPath("floating.json"), JSON.stringify({ collapsed, hovering, preview, resized, dark, darkPreview, pinned }, null, 2));
  } finally {
    await owner.dispose();
  }
});

test("a floating sidebar yields only the intersecting WebContentsView and restores its page", async ({ desktop: { app, page } }, info) => {
  test.setTimeout(90_000);
  let visits = 0;
  const server = createServer((request, response) => {
    if (request.url === "/") visits++;
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end('<!doctype html><title>Sidebar fixture</title><body style="background: #bed7ff"><input aria-label="Guest draft"></body>');
  });
  const owner = await app.browserWindow(page);
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/";
    await owner.evaluate(window => window.setContentSize(1246, 911));
    await page.evaluate(() => {
      const state = (window as any).__zustandStore.getState();
      state.setThemeMode("light");
      state.setLeftSidebarWidth(0);
      return state.createConversation({ bindWorkspace: false, appMode: "cowork" });
    });
    await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
    await page.keyboard.press("ControlOrMeta+t");
    const address = page.getByRole("textbox", { name: "搜索或输入网址", exact: true });
    await address.fill(url);
    await address.press("Enter");
    await expect(page.getByRole("tab", { name: /Sidebar fixture/ })).toBeVisible();
    const guest = app.context().pages().find(view => view.url() === url);
    if (!guest) throw new Error("Native browser page is missing");
    const native = () => owner.evaluate((window, url) => {
      const view = window.contentView.children.find((child: Electron.View): child is Electron.WebContentsView =>
        "webContents" in child && (child as Electron.WebContentsView).webContents.getURL() === url);
      if (!view) throw new Error("WebContentsView is detached");
      return { id: view.webContents.id, visible: view.getVisible(), ...view.getBounds() };
    }, url);
    const stableNative = async () => {
      // The surface stays at its full width while the clipping sidebar moves.
      // The separator reaches its final hit area only at transition end.
      await page.waitForFunction(() => Array.from(document.querySelectorAll(".mc-sidebar-left, .mc-sidebar-right"))
        .every(node => node.getAnimations().every(animation => animation.effect?.getComputedTiming().iterations === Infinity
          || (!animation.pending && ["finished", "idle"].includes(animation.playState)))));
      await settle(page);
      let previous = await native();
      let matches = 0;
      await expect.poll(async () => {
        const current = await native();
        matches = current.visible && previous.x === current.x && previous.width === current.width
          && previous.y === current.y && previous.height === current.height ? matches + 1 : 0;
        previous = current;
        return matches;
      }, { intervals: [75] }).toBeGreaterThanOrEqual(3);
      return previous;
    };
    const draft = guest.getByRole("textbox", { name: "Guest draft" });
    await draft.fill("Keep me");
    const panel = page.getByTestId("app-shell-floating-left-panel");
    const snapshot = page.locator(".mc-browser-occluded-snapshot");
    const hover = async () => {
      await page.mouse.move(1, 30);
      await expect(panel).toHaveCSS("opacity", "1");
      await settle(page);
    };
    await expect.poll(async () => (await native()).x).toBeGreaterThanOrEqual(260);
    await expect.poll(async () => (await native()).visible).toBe(true);
    const split = await stableNative();
    await hover();
    expect(await native()).toEqual(split);
    await expect(snapshot).toHaveCount(0);
    // Offscreen Playwright routes mouse moves to each renderer separately.
    // Reproduce the boundary mouseout into the live native child explicitly.
    await page.evaluate(({ x, y }) => window.dispatchEvent(new MouseEvent("mouseout", {
      bubbles: true, relatedTarget: null, clientX: x + 20, clientY: y + 20,
    })), split);
    await guest.mouse.move(20, 20);
    await expect(panel).toHaveCount(0);
    await page.getByRole("button", { name: "进入完整视图", exact: true }).click();
    await expect.poll(async () => (await native()).x).toBeLessThan(260);
    await expect.poll(async () => (await native()).visible).toBe(true);
    await settle(page);
    const expanded = await stableNative();
    await hover();
    await expect(snapshot).toBeVisible();
    await expect.poll(() => snapshot.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
    const obscured = await native();
    expect(obscured).toMatchObject({ id: expanded.id, visible: false, width: 0, height: 0 });
    await page.screenshot({ path: info.outputPath("left-guest.png") });
    await page.mouse.move(560, 300);
    await expect(panel).toHaveCount(0);
    await expect(snapshot).toHaveCount(0);
    await expect.poll(native).toEqual(expanded);
    await expect(draft).toHaveValue("Keep me");
    await page.getByRole("button", { name: "退出全屏视图", exact: true }).click();
    await expect.poll(native).toEqual(split);
    expect(visits).toBe(1);
    await expect(draft).toHaveValue("Keep me");
    await writeFile(info.outputPath("device.json"), JSON.stringify({ split, expanded, obscured, restored: await native(), visits }));
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await owner.dispose();
  }
});
