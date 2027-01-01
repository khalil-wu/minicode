import { expect } from "@playwright/test";
import { test } from "./fixtures/desktop-session";
import { installNativeContextMenuProbe } from "./fixtures/native-context-menu";
import { openSidebarDestination } from "./fixtures/sidebar-destination";

test("a linked PR keeps the same click target when Archive appears", async ({ desktop: { page } }) => {
  await page.mouse.move(500, 400);
  await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
  const row = page.locator(".mc-sidebar-left [data-session-row][data-active=true]").first();
  await expect(row).toBeVisible();
  await page.evaluate(() => {
    const store = (window as any).__zustandStore;
    const { conversations, conversationId } = store.getState();
    store.setState({ conversations: conversations.map((c: { id: string }) => c.id !== conversationId ? c : {
      ...c, resourceReferences: [{ id: "pr-ref", attachment_type: "pull_request", created_at: 1,
        payload: { url: "https://example.invalid/pull/1" } }],
    }) });
  });
  const pr = row.locator(".mc-thread-pr-badge");
  const rail = row.locator(".mc-session-action-rail");
  await expect(pr).toBeVisible();
  await expect(rail).toHaveCSS("opacity", "0");
  const box = (await pr.boundingBox())!;
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(point.x, point.y);
  await expect(rail).toHaveCSS("opacity", "1");
  await expect(rail.getByRole("button", { name: "归档聊天", exact: true })).toBeVisible();
  expect(await pr.evaluate((el, p) => document.elementFromPoint(p.x, p.y)?.closest("button") === el, point)).toBe(true);
  await pr.click({ trial: true });
  await page.mouse.move(500, 400);
  await pr.focus();
  await expect(pr).toBeFocused();
  expect(await pr.boundingBox()).toEqual(box);
});

test("Scheduled and the plugin catalog open on the first click after Projects", async ({ desktop: { page } }, info) => {
  const open = (name: Parameters<typeof openSidebarDestination>[1]) => openSidebarDestination(page, name);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const composer = page.getByRole("textbox", { name: "消息输入" });
  const scheduled = page.locator("main.scheduled-tasks-main");
  const projects = page.locator("main.mc-projects-page");
  const plugins = page.locator("#extensions-panel-plugins");
  const skills = page.locator("#extensions-panel-skills");
  const text = "跨页面保留的未发送草稿";

  await open("定时任务");
  await expect(scheduled).toBeVisible();
  await open("新聊天");
  await composer.fill(text);
  await expect(composer).toHaveText(text);
  for (let visit = 0; visit < 2; visit++) {
    await open("项目");
    await expect(projects).toBeVisible();
    await open("定时任务");
    await expect(scheduled).toBeVisible();
    await expect(button("新建任务")).toBeEnabled();
    await expect(composer).toBeHidden();
    await expect(projects).toBeHidden();
  }
  await page.screenshot({ path: info.outputPath("scheduled.png") });
  await open("插件");
  await expect(plugins).toBeVisible();
  await button("技能").click();
  await expect(skills).toBeVisible();
  await button("返回应用").click();
  await expect(composer).toBeVisible();
  await expect(composer).toHaveText(text);
  await open("项目");
  await expect(projects).toBeVisible();
  await open("插件");
  await expect(skills).toBeVisible();
  await expect(projects).toBeHidden();
  await button("后退").click();
  await expect(plugins).toBeVisible();
  await expect(skills).toBeHidden();
  await expect(button("后退")).toBeDisabled();
  await button("前进").click();
  await expect(skills).toBeVisible();
  await expect(button("前进")).toBeDisabled();
  await page.screenshot({ path: info.outputPath("skills.png") });
  await button("返回应用").click();
  await page.keyboard.press("ControlOrMeta+,");
  await expect(page.locator("main.settings-center")).toBeVisible();
  await page.locator(".settings-back-button").click();
  await expect(composer).toBeVisible();
  await expect(composer).toHaveText(text);
  await page.screenshot({ path: info.outputPath("draft.png") });
});

test("Sidebar search navigates live results, ignores empty Enter and backs out of Theme before closing", async ({ desktop: { page } }, info) => {
  const search = page.locator(".mc-sidebar-left .mc-sidebar-heading").getByRole("button", { name: "搜索", exact: true });
  const dialog = page.locator('[role="dialog"][data-unified-search="true"]');
  const input = dialog.getByRole("combobox");
  const options = dialog.getByRole("option");
  const draft = "从搜索返回后保留这份草稿";
  const composer = page.getByRole("textbox", { name: "消息输入", exact: true });
  await openSidebarDestination(page, "新聊天");
  await composer.fill(draft);
  await search.click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("");
  const expectSelection = async (index: number) => {
    const row = options.nth(index);
    await expect(row).toHaveAttribute("aria-selected", "true");
    await expect(input).toHaveAttribute("aria-activedescendant", (await row.getAttribute("id"))!);
    await expect(input).toBeFocused();
  };
  await expect(options.first()).toContainText("新聊天");
  await expect(options.nth(1)).toContainText("打开文件夹");
  await expectSelection(0);
  await page.keyboard.press("End");
  await expectSelection(-1);
  await page.keyboard.press("Home");
  await expectSelection(0);
  await page.keyboard.press("Control+j");
  await expectSelection(1);
  if (process.platform === "darwin") {
    await page.keyboard.press("Meta+ArrowUp");
    await expectSelection(0);
    await page.keyboard.press("Meta+ArrowDown");
    await expectSelection(-1);
  }
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("tab", { selected: true })).toHaveText("聊天");
  await input.fill("无此聊天-8de542");
  await expect(dialog.locator(".command-palette-state")).toContainText("没有匹配结果");
  await expect(options).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("无此聊天-8de542");
  await dialog.screenshot({ path: info.outputPath("search-empty-chat.png") });

  await input.fill("");
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("tab", { selected: true })).toHaveText("操作");
  await dialog.getByRole("option", { name: /^主题/ }).click();
  await expect(input).toHaveAttribute("placeholder", "搜索主题…");
  await expect(input).toBeFocused();
  await expect(dialog.getByRole("tablist")).toHaveCount(0);
  await page.keyboard.press("Tab");
  await expect(input).toHaveAttribute("placeholder", "搜索主题…");
  await dialog.screenshot({ path: info.outputPath("search-theme.png") });
  await page.keyboard.press("Escape");
  await expect(dialog.getByRole("tab", { selected: true })).toHaveText("操作");
  await expect(input).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(search).toBeFocused();
  await expect(composer).toHaveText(draft);
});

test("Sidebar context menus customize the live destinations and restore focus after pinning and reset", async ({ desktop: { app, page } }, info) => {
  test.setTimeout(65_000);
  const sidebar = page.locator(".mc-sidebar-left");
  const nav = sidebar.locator("nav.mc-sidebar-nav");
  const button = (name: string) => nav.getByRole("button", { name, exact: true });
  const search = sidebar.getByRole("button", { name: "搜索", exact: true });
  const more = button("更多");
  const scheduled = button("定时任务");
  const panel = page.getByRole("dialog", { name: "自定义边栏", exact: true });
  const done = panel.getByRole("button", { name: "完成侧边栏自定义" });
  const checkbox = (name: string) => panel.getByRole("checkbox", { name, exact: true });
  const composer = page.getByRole("textbox", { name: "消息输入", exact: true });
  const draft = "侧栏自定义时保留的草稿";
  const owner = await app.browserWindow(page);
  const native = await installNativeContextMenuProbe(app);
  try {
    const windowId = await owner.evaluate(window => window.id);
    const inspect = async (labels: string[]) => {
      const menu = await native.waitForMenu();
      expect(menu.windowId).toBe(windowId);
      expect(menu.items.map(item => item.type === "separator" ? "|" : item.label)).toEqual(labels);
      expect(menu.items.filter(item => item.type !== "separator").every(item => item.enabled)).toBe(true);
    };
    // Expose Projects by switching to the flat list through the live section menu.
    await openSidebarDestination(page, "项目");
    await expect(page.locator("main.mc-projects-page")).toBeVisible();
    await openSidebarDestination(page, "新聊天");
    await composer.fill(draft);
    for (const row of [button("新聊天"), search, button("插件"), button("项目"), button("代码审查")]) {
      await row.click({ button: "right" });
      await inspect(["自定义边栏"]);
      await native.choose("自定义边栏");
      await expect(done).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(panel).toBeHidden();
      await expect(row).toBeFocused();
      await expect(composer).toHaveText(draft);
    }

    await search.press("Shift+F10");
    await inspect(["自定义边栏"]);
    await native.choose("自定义边栏");
    await expect(done).toBeFocused();
    await expect(panel.getByRole("checkbox")).toHaveCount(4);
    await expect(checkbox("插件")).toBeChecked();
    await expect(checkbox("定时任务")).not.toBeChecked();
    // 49173 BwGo.td + 8ede4fdf3d50.css surface-bjllBZ (Electron).
    const bounds = (await sidebar.locator(".mc-sidebar-left-inner").boundingBox())!;
    const first = (await button("新聊天").boundingBox())!;
    const dialog = (await panel.boundingBox())!;
    expect(dialog.x).toBeCloseTo(bounds.x + 5, 1);
    expect(dialog.y).toBeCloseTo(Math.max(bounds.y + 4, first.y - 4), 1);
    expect(dialog.width).toBeCloseTo(Math.max(220, bounds.width - 10), 1);
    expect(dialog.height).toBe(5 * 30 + 4 + 8);
    const rows = await panel.locator(".mc-sidebar-customize-header, [data-sidebar-customization-row]").evaluateAll(nodes =>
      nodes.map(node => { const rect = node.getBoundingClientRect(); return { y: rect.y, height: rect.height }; }));
    expect(rows).toEqual(Array.from({ length: 5 }, (_, index) => ({ y: dialog.y + 4 + index * 31, height: 30 })));
    await expect(panel.locator('[data-source-icon="drag-light-16"]')).toHaveCount(4);
    await panel.screenshot({ path: info.outputPath("sidebar-customization.png") });

    // Search still exists on close. The fallback to New chat applies only
    // when pinning the final hidden destination removes the More trigger.
    await done.click();
    await expect(search).toBeFocused();
    await more.press("ArrowUp");
    const customize = page.getByRole("menu", { name: "更多" }).getByRole("menuitem", { name: "自定义边栏" });
    await expect(customize).toBeFocused();
    await customize.press("Enter");
    await expect(done).toBeFocused();
    await expect(panel).toHaveAttribute("aria-modal", "true");
    await page.keyboard.press("Shift+Tab");
    await expect(panel.getByRole("button").last()).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(done).toBeFocused();
    const inputRect = (await composer.boundingBox())!;
    await page.mouse.click(inputRect.x + 8, inputRect.y + 8);
    await expect(panel).toBeHidden();
    await expect(more).toBeFocused();
    await expect(composer).toHaveText(draft);
    await more.press("ArrowUp");
    await customize.press("Enter");
    await expect(done).toBeFocused();
    await checkbox("定时任务").press("Space");
    await expect(checkbox("定时任务")).toBeChecked();
    await done.click();
    await expect(more).toHaveCount(0);
    await expect(button("新聊天")).toBeFocused();
    const readAt = () => page.evaluate(() => localStorage.getItem("minicode.automations.readAt"));
    const before = await readAt();
    await scheduled.press("ContextMenu");
    await inspect(["全部标记为已读", "|", "自定义边栏"]);
    await native.choose("全部标记为已读");
    await expect.poll(readAt).not.toBe(before);
    await expect(page.locator("main.scheduled-tasks-main")).toBeHidden();

    await scheduled.click({ button: "right" });
    await inspect(["全部标记为已读", "|", "自定义边栏"]);
    await native.choose("自定义边栏");
    await checkbox("插件").click();
    await expect(checkbox("插件")).not.toBeChecked();
    await panel.locator(".mc-sidebar-customize-title").click({ button: "right" });
    await inspect(["重置自定义设置"]);
    await native.choose("重置自定义设置");
    await expect(checkbox("插件")).toBeChecked();
    await expect(checkbox("定时任务")).not.toBeChecked();
    await done.press("Enter");
    await expect(panel).toBeHidden();
    await expect(more).toBeFocused();
    await more.press("ArrowDown");
    const menu = page.getByRole("menu", { name: "更多", exact: true });
    const item = menu.getByRole("menuitem", { name: "定时任务", exact: true });
    await expect(item).toBeFocused();
    await item.press("Shift+F10");
    await inspect(["全部标记为已读"]);
    await native.dismiss();
    await expect(more).toBeFocused();
    await expect(menu).toBeHidden();
    await expect(composer).toHaveText(draft);
  } finally {
    try { await native.dispose(); }
    finally { await owner.dispose(); }
  }
});

test("Pinned waits for the live sort preference after SQLite restores the chat", async ({ desktop }) => {
  const { page } = desktop;
  await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
  const row = page.locator("[data-session-row][data-active=true]").first();
  await row.hover();
  const id = await row.getAttribute("data-session-thread-id");
  expect(id).toBeTruthy();
  await row.locator(".session-row-pin button").click();
  const heading = page.getByRole("region", { name: "置顶" }).getByRole("heading", { name: "置顶" });
  const sort = page.getByRole("button", { name: "置顶选项" });
  const newPinned = page.getByRole("button", { name: "New chat in Pinned" });
  const selected = (label: string) => page.getByRole("menuitemradio", { name: label });
  await heading.hover();
  await expect(newPinned).toBeVisible();
  await expect(sort).toHaveCSS("pointer-events", "auto");
  await sort.press("ArrowUp");
  await expect(selected("手动排序")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(sort).toBeFocused();
  await sort.click();
  await selected("最近更新").click();
  await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().pinnedConversationSortMode)).toBe("updated_at");
  await expect.poll(() => page.evaluate(async threadId => {
    const rows = await (window as any).__MINICODE_RUNTIME__.desktop.threadCatalog.list({ limit: 200 });
    return rows.some((item: { threadId: string; pinned: boolean }) => item.threadId === threadId && item.pinned);
  }, id)).toBe(true);

  // Delay only delivery. Release the original server frames in order once the
  // catalog is visible so both startup states are deterministic on fast hosts.
  let waiting = true;
  const queued: Array<() => void> = [];
  await page.routeWebSocket(url => url.pathname === "/ws" && ["127.0.0.1", "localhost"].includes(url.hostname), socket => {
    const server = socket.connectToServer();
    server.onMessage(frame => {
      if (waiting) queued.push(() => socket.send(frame));
      else socket.send(frame);
    });
  });
  try {
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator(`[data-pinned-sortable-id="${id}"]`)).toBeVisible();
    await heading.hover();
    await expect(sort).toHaveCount(0);
    await expect(newPinned).toHaveCount(0);
    await expect.poll(() => queued.length).toBeGreaterThan(0);
  } finally {
    waiting = false;
    for (const send of queued) send();
  }
  // The server can restore the navigation and move Pinned under the
  // pointer. Hover the settled heading, then verify real mouse access.
  await expect(newPinned).toBeAttached();
  await heading.hover();
  await expect(newPinned).toBeVisible();
  await expect(sort).toHaveCSS("pointer-events", "auto");
  await expect(page.getByRole("menu", { name: "更多" })).toBeHidden();
  await sort.click();
  await expect(selected("最近更新")).toHaveAttribute("aria-checked", "true");
  await expect(selected("手动排序")).toHaveAttribute("aria-checked", "false");
  await page.keyboard.press("Escape");
  await expect(sort).toBeFocused();
  const restored = await desktop.restart();
  const restoredSort = restored.getByRole("button", { name: "置顶选项" });
  await expect(restoredSort).toBeAttached();
  await restored.getByRole("heading", { name: "置顶" }).hover();
  await expect(restoredSort).toHaveCSS("pointer-events", "auto");
  await restoredSort.click();
  await expect(restored.getByRole("menuitemradio", { name: "最近更新" })).toHaveAttribute("aria-checked", "true");
  await restored.keyboard.press("Escape");
  await expect(restoredSort).toBeFocused();
});

test("local onboarding requires explicit project selection and preserves the workbench on stray links", async ({ desktop: { app, page } }) => {
  const composer = page.getByRole("textbox", { name: "消息输入", exact: true });
  const title = page.getByRole("heading", { name: "选择项目", exact: true });
  const draft = "工作区入口不应覆盖草稿";
  await composer.fill(draft);
  await page.evaluate(() => { window.location.hash = "/select-workspace"; });
  await expect.poll(() => page.evaluate(() => location.hash)).toBe("");
  await expect(title).toHaveCount(0);
  await expect(composer).toHaveText(draft);

  const openUrl = async (url: string) => {
    expect(await app.evaluate(({ app }, link) => {
      let consumed = false;
      app.emit("open-url", { preventDefault: () => { consumed = true; } } as Electron.Event, link);
      return consumed;
    }, url)).toBe(true);
  };
  await openUrl("codex://select-workspace");
  await openUrl("minicode://welcome");
  await openSidebarDestination(page, "项目");
  await expect(page.locator("main.mc-projects-page")).toBeVisible();
  await expect(title).toHaveCount(0);
  await openSidebarDestination(page, "新聊天");
  await expect(composer).toHaveText(draft);
  await openUrl("minicode://select-workspace");
  await expect(title).toBeVisible();
  await expect(composer).toHaveCount(0);
  const add = page.getByRole("button", { name: "添加项目", exact: true });
  await add.click();
  await expect(page.getByTestId("onboarding-start-from-scratch")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(add).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("onboarding-skip")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(add).toBeFocused();
  await expect(add).toHaveCSS("outline-offset", "0px");
  await expect(add).toHaveCSS("box-shadow", /0px 0px 0px 2px/);
  const creation = page.waitForResponse(response =>
    new URL(response.url()).pathname === "/api/projects" && response.request().method() === "POST");
  await page.getByTestId("onboarding-skip").click();
  const result = await creation;
  expect(result.ok()).toBe(true);
  expect(result.request().postDataJSON()).toMatchObject({ source_folders: [], initialize_git_repository: true });
  await expect(title).toHaveCount(0);
  await expect(composer).toBeVisible();
});
