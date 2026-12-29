import { expect } from "@playwright/test";
import { test } from "./fixtures/desktop-session";
import { openSidebarDestination } from "./fixtures/sidebar-destination";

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
  await heading.hover();
  await expect(newPinned).toBeVisible();
  await sort.click();
  await expect(selected("最近更新")).toHaveAttribute("aria-checked", "true");
  await expect(selected("手动排序")).toHaveAttribute("aria-checked", "false");
  await page.keyboard.press("Escape");
  await expect(sort).toBeFocused();
  const restored = await desktop.restart();
  const restoredSort = restored.getByRole("button", { name: "置顶选项" });
  await restored.getByRole("heading", { name: "置顶" }).hover();
  await restoredSort.click();
  await expect(restored.getByRole("menuitemradio", { name: "最近更新" })).toHaveAttribute("aria-checked", "true");
  await restored.keyboard.press("Escape");
  await expect(restoredSort).toBeFocused();
});
