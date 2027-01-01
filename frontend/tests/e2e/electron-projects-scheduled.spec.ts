import { expect, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "./fixtures/desktop-session";
import { pythonExecutable } from "./fixtures/electron";
import { installNativeContextMenuProbe } from "./fixtures/native-context-menu";
import { requestFolderConsent } from "./fixtures/project-consent";
import { openSidebarDestination as navigate } from "./fixtures/sidebar-destination";

test.describe.configure({ timeout: 90_000 });

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

test("scheduled results sync between two windows, cover unloaded pages and survive restart", async ({ desktop }, info) => {
  const file = path.join(desktop.profile, ".minicode", "scheduled_tasks.json");
  await mkdir(path.dirname(file), { recursive: true });
  const task = { id: "daily", name: "项目日报", prompt: "整理本地变更", schedule: "0 9 * * 1-5",
    kind: "cron", timezone: "Asia/Shanghai", enabled: false, workspace_root: "" };
  const older = { ...task, id: "weekly", name: "更早的周报" };
  const empty = { ...task, id: "new", name: "尚无结果的任务" };
  const runs = Array.from({ length: 204 }, (_, index) => {
    const at = new Date(Date.now() - (index + 1) * 3_600_000).toISOString();
    return { id: `run-${index}`, task_id: index === 203 ? older.id : task.id, workspace_root: "", status: "completed", conversation_id: `chat-${index}`,
      scheduled_at: at, started_at: at, finished_at: at, result_summary: `报告 ${index}`, read_at: null };
  });
  await writeFile(file, JSON.stringify({ version: 4, tasks: [task, older, empty], runs }));
  const stored = async () => JSON.parse(await readFile(file, "utf8")).runs as { id: string; read_at: number | null }[];
  const unread = async () => (await stored()).filter(row => row.read_at == null).length;
  const dot = (p: Page) => button(p, "更多").locator(".mc-sidebar-unread-dot");
  const page = await desktop.restart();
  await expect(dot(page)).toBeVisible();
  const opening = desktop.app.waitForEvent("window");
  await page.evaluate(() => window.__MINICODE_RUNTIME__!.desktop!.windowControls.openConversation(
    (window as any).__zustandStore.getState().conversationId,
  ));
  const second = await opening;
  await expect(dot(second)).toBeVisible();
  await navigate(page, "定时任务");
  await button(page, task.name).click();
  await expect(page.getByTestId("scheduled-latest-run")).toContainText("报告 0");
  await expect.poll(async () => (await stored()).find(r => r.id === "run-0")!.read_at).not.toBeNull();
  const row = page.getByTestId("scheduled-run-toggle-run-1");
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "标记为已读", exact: true }).click();
  const readAt = async () => (await stored()).find(r => r.id === "run-1")!.read_at;
  await expect.poll(readAt).not.toBeNull();
  const firstRead = await readAt();
  // The desktop window contains 200 results, including the summary. Four
  // more are outside it and must also be covered by the sidebar action.
  await expect.poll(unread).toBeGreaterThan(200);
  await expect(page.getByTestId("scheduled-run-toggle-run-199")).toHaveCount(1);
  await expect(page.getByTestId("scheduled-run-toggle-run-200")).toHaveCount(0);
  await expect(page.getByText("报告 102", { exact: true })).toHaveCount(0);
  await page.getByTestId("scheduled-run-toggle-run-102").click();
  await expect(page.getByText("报告 102", { exact: true })).toBeVisible();

  const native = await installNativeContextMenuProbe(desktop.app);
  try {
    await button(second, "更多").click();
    const item = second.getByRole("menuitem", { name: "定时任务", exact: true });
    await expect.poll(() => second.locator(".mc-sidebar-unread-dot").evaluateAll(nodes => nodes.map(node => {
      const box = node.getBoundingClientRect();
      const fill = getComputedStyle(node, "::before");
      return [box.width, box.height, box.y, fill.width, fill.height, fill.backgroundColor];
    }))).toEqual(Array(2).fill([20, 20, expect.any(Number), "8px", "8px", "rgb(2, 133, 255)"]));
    expect((await dot(second).boundingBox())!.y).toBe((await item.locator(".mc-sidebar-unread-dot").boundingBox())!.y);
    await second.screenshot({ path: info.outputPath("scheduled-more.png") });
    await item.press("Shift+F10");
    expect((await native.waitForMenu()).items.map(entry => entry.label)).toEqual(["全部标记为已读"]);
    await native.choose("全部标记为已读");
    await expect.poll(unread).toBe(0);
    expect(await readAt()).toBe(firstRead);
    await expect(dot(second)).toHaveCount(0);
    await expect(page.locator(".scheduled-task-history [data-unread=true]")).toHaveCount(0);

    await row.press("Shift+F10");
    await page.getByRole("menuitem", { name: "标记为未读", exact: true }).click();
    await expect(dot(second)).toBeVisible();
    await expect.poll(unread).toBe(1);
    await page.getByTestId("scheduled-history-actions").click();
    await page.getByRole("menuitem", { name: "全部标记为已读", exact: true }).click();
    await expect.poll(unread).toBe(0);
    await expect(dot(second)).toHaveCount(0);
  } finally {
    await native.dispose();
  }
  const restored = await desktop.restart();
  await navigate(restored, "定时任务");
  await button(restored, empty.name).click();
  await expect(restored.getByText("尚未运行", { exact: true })).toBeVisible();
  await expect(restored.getByRole("button", { name: "加载更多", exact: true })).toHaveCount(0);
  await button(restored, older.name).click();
  await expect(restored.getByTestId("scheduled-latest-run")).toContainText("报告 203");
  await button(restored, task.name).click();
  await expect(restored.getByTestId("scheduled-history-actions").filter({ visible: true })).toBeVisible();
  await expect(restored.locator(".scheduled-task-history [data-unread=true]")).toHaveCount(0);
  expect(await unread()).toBe(0);
});

test("scheduled results expand inline, preserve manual unread and confirm archive before switching chats", async ({ desktop }, info) => {
  const { profile } = desktop;
  const file = path.join(profile, ".minicode", "scheduled_tasks.json");
  await mkdir(path.dirname(file), { recursive: true });
  const repository = async (expression: string, id = "") => (await promisify(execFile)(pythonExecutable(), ["-B", "-c", [
    "import json, sys",
    "from pathlib import Path",
    "from backend.conversations.repository import ConversationRepository",
    "repo = ConversationRepository(Path(sys.argv[1]) / 'data' / 'conversations')",
    "print(json.dumps(" + expression + "))",
  ].join("\n"), profile, id], { cwd: path.resolve(import.meta.dirname, "../../.."), env: { ...process.env, MINICODE_STATE_ROOT: profile } })).stdout.trim();
  const chats: string[] = JSON.parse(await repository(
    "[repo.create_conversation(title='日报 ' + str(i), transcript=[{'role':'user','content':'历史内容 ' + str(i)}]).id for i in range(3)]",
  ));
  const task = { id: "daily", name: "项目日报", prompt: "整理本地变更", schedule: "0 9 * * 1-5",
    kind: "cron", timezone: "Asia/Shanghai", enabled: false, workspace_root: "" };
  const runs = chats.map((chat, i) => {
    const at = new Date(Date.now() - (i + 1) * 3_600_000).toISOString();
    return { id: "result-" + i, task_id: task.id, workspace_root: "", status: "completed", conversation_id: chat,
      scheduled_at: at, started_at: at, finished_at: at, read_at: null,
      result_summary: i ? "简报 " + i : Array.from({ length: 12 }, (_, j) => "最新消息 " + (j + 1)).join("\n") };
  });
  await writeFile(file, JSON.stringify({ version: 4, tasks: [task], runs }));
  const isRead = async (i: number) => JSON.parse(await readFile(file, "utf8")).runs
    .find((row: { id: string }) => row.id === runs[i].id).read_at !== null;
  const isArchived = async () => JSON.parse(await repository("repo.get_conversation_summary(sys.argv[2]).archived", chats[1]));
  const page = await desktop.restart();
  await navigate(page, "定时任务");
  await button(page, task.name).click();
  const latest = page.getByTestId("scheduled-latest-run");
  await expect.poll(() => isRead(0)).toBe(true);
  const text = latest.locator(".scheduled-run-text p");
  const lines = () => text.evaluate(p => Math.round(p.getBoundingClientRect().height / parseFloat(getComputedStyle(p).lineHeight)));
  await expect.poll(lines).toBe(9);
  await latest.getByRole("button", { name: "显示更多" }).click();
  await expect.poll(lines).toBe(12);
  await latest.getByRole("button", { name: "收起" }).click();
  await expect.poll(lines).toBe(9);
  await latest.getByTestId("scheduled-run-menu-result-0").click();
  await page.getByRole("menuitem", { name: "标记为未读" }).click();
  await expect.poll(() => isRead(0)).toBe(false);
  const first = page.getByTestId("scheduled-run-toggle-result-1");
  const second = page.getByTestId("scheduled-run-toggle-result-2");
  await expect(first).toContainText("日报 1");
  await first.press("Enter");
  await expect(first).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => isRead(1)).toBe(true);
  await expect(page.getByText("简报 1", { exact: true })).toBeVisible();
  await second.click();
  await expect(first).toHaveAttribute("aria-expanded", "false");
  await expect(second).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => isRead(2)).toBe(true);
  await second.click();
  await expect(second).toHaveAttribute("aria-expanded", "false");
  const archive = async () => {
    await first.click({ button: "right" });
    await page.getByRole("menuitem", { name: "归档", exact: true }).click();
    return page.locator(".mc-service-dialog-panel");
  };
  const dialog = await archive();
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(await isArchived()).toBe(false);
  await archive();
  await dialog.getByRole("button", { name: /归档/ }).click();
  await expect.poll(isArchived).toBe(true);
  await first.hover();
  await button(page, "取消归档").click();
  await expect.poll(isArchived).toBe(false);
  await expect(button(page, "取消归档")).toHaveCount(0);
  expect(await isRead(0)).toBe(false);
  await first.click();
  const expanded = page.locator(".scheduled-expanded-run");
  await expect(expanded).toContainText("简报 1");
  await page.screenshot({ path: info.outputPath("scheduled-expanded.png") });
  await expanded.getByRole("button", { name: "打开聊天" }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBe(chats[1]);
  await expect(page.getByText("历史内容 1", { exact: true })).toBeVisible();
});

test("scheduled details share the workspace divider and stay clickable after the sidebar collapses", async ({ desktop }, info) => {
  const file = path.join(desktop.profile, ".minicode", "scheduled_tasks.json");
  await mkdir(path.dirname(file), { recursive: true });
  const task = { id: "detail", name: "项目日报", prompt: "整理本地变更", schedule: "0 9 * * 1-5",
    kind: "cron", timezone: "Asia/Shanghai", enabled: false, workspace_root: "" };
  await writeFile(file, JSON.stringify({ version: 4, tasks: [task], runs: [] }));
  const page = await desktop.restart();
  const owner = await desktop.app.browserWindow(page);
  const size = async (width: number, height: number) => {
    await owner.evaluate((win, [w, h]) => win.setContentSize(w, h), [width, height]);
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width);
  };
  await size(1246, 911);
  await navigate(page, "定时任务");
  const trigger = button(page, task.name);
  await trigger.click();
  const pane = page.locator(".scheduled-task-detail");
  const divider = pane.getByRole("separator");
  const width = () => pane.evaluate(element => element.getBoundingClientRect().width);
  await expect.poll(width).toBeGreaterThan(480);
  const start = await width();
  const bounds = (await divider.boundingBox())!;
  const x = bounds.x + bounds.width / 2;
  await page.mouse.move(x, 180);
  await page.mouse.down();
  await page.mouse.move(x + 80, 180, { steps: 8 });
  await page.mouse.up();
  await expect.poll(width).toBe(start - 80);
  await divider.press("ArrowLeft");
  await expect.poll(width).toBe(start - 70);
  const moved = (await divider.boundingBox())!;
  await page.mouse.dblclick(moved.x + moved.width / 2, 180);
  await expect.poll(width).toBe(start);
  await size(640, 672);
  await expect.poll(width).toBe(320);
  await expect.poll(() => page.locator(".scheduled-workspace").evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  await page.mouse.move(40, 250);
  await page.screenshot({ path: info.outputPath("scheduled-narrow.png") });
  await page.getByTestId("scheduled-detail-menu").click();
  await expect(page.getByRole("menuitem", { name: "立即运行" })).toBeVisible();
  await page.keyboard.press("Escape");
  await button(page, "编辑任务").click();
  await expect(page.getByRole("dialog", { name: "编辑任务" })).toBeVisible();
  await page.keyboard.press("Escape");
  await button(page, "关闭任务详情").click();
  await expect(trigger).toBeFocused();
  await expect(pane).toHaveCount(0);
  await expect.poll(() => page.locator(".mc-header").evaluate(el => el.getBoundingClientRect().width)).toBe(640);
});

test("existing folder project persists changes and removal preserves its files", async ({ desktop: { app, page, profile } }, info) => {
  const folder = path.join(profile, "example-folder");
  const file = path.join(folder, "README.md");
  await mkdir(folder);
  await writeFile(file, "Original workspace contents\n");
  // Only substitute the OS picker. The renderer, project API and workspace list use the desktop backend.
  await app.evaluate(({ dialog }, directory) => {
    dialog.showOpenDialog = (async (win, options) => options?.properties?.includes("openDirectory")
      ? { canceled: false, filePaths: [directory] } : { canceled: true, filePaths: [] }) as typeof dialog.showOpenDialog;
  }, folder);
  const requests: string[] = [];
  page.on("response", response => {
    if (new URL(response.url()).pathname === "/api/projects" && response.ok() && response.request().method() !== "OPTIONS") {
      requests.push(response.request().method());
    }
  });
  await navigate(page, "项目");
  // 49173, 285293 t_ / 221322 bac0: the empty local index and its
  // populated toolbar open the same creator with different labels.
  const projects = page.locator("main.mc-projects-page");
  const start = projects.getByRole("button", { name: "新建项目", exact: true });
  const search = projects.getByRole("textbox", { name: "搜索项目" });
  await expect(start).toBeVisible();
  await expect(projects.getByRole("status")).toContainText("创建项目以整理聊天");
  await expect(search).toHaveCount(0);
  await start.click();
  const dialog = page.getByRole("dialog", { name: "创建项目", exact: true });
  const name = dialog.getByRole("textbox", { name: "项目名称" });
  const create = dialog.getByRole("button", { name: "创建项目", exact: true });
  const add = dialog.getByRole("button", { name: "添加", exact: true });
  const source = dialog.locator(".mc-project-source-title");
  await expect(name).toHaveValue("");
  await expect(create).toBeEnabled();
  await add.click();
  await expect(source).toHaveText("example-folder");
  await source.hover();
  await expect(page.getByRole("tooltip").filter({ hasText: folder })).toHaveText(folder);
  await dialog.getByRole("button", { name: "移除 example-folder", exact: true }).click();
  await expect(source).toHaveCount(0);
  await expect(name).toHaveValue("");
  await name.fill("  ");
  await expect(create).toBeEnabled();
  await name.clear();
  await add.click();
  await expect(source).toHaveText("example-folder");
  await expect(name).toHaveValue("");
  await name.fill("Example 项目");

  // 49173, 932800 YbrV. Selecting a source grants nothing. The second
  // trust lookup must still report an untrusted folder after cancellation.
  const consent = page.getByRole("dialog", { name: "信任此文件夹吗？", exact: true });
  const requestConsent = async () => {
    await requestFolderConsent(page, create, folder);
    await expect(create).toBeDisabled();
    await expect(name).toBeDisabled();
    expect(requests.filter(method => method !== "GET")).toEqual([]);
  };
  await requestConsent();
  await page.screenshot({ path: info.outputPath("project-folder-consent.png") });
  await consent.getByRole("button", { name: "取消", exact: true }).click();
  await expect(consent).toBeHidden();
  await expect(create).toBeFocused();
  await expect(name).toHaveValue("Example 项目");
  await expect(source).toHaveText("example-folder");
  await requestConsent();
  const registration = page.waitForResponse(response =>
    new URL(response.url()).pathname === "/api/projects" && response.request().method() === "POST");
  await consent.getByRole("button", { name: "信任文件夹", exact: true }).click();
  const registered = await registration;
  expect(registered.request().postDataJSON()).toMatchObject({ name: "Example 项目", source_folders: [folder] });
  expect(await registered.json()).toMatchObject({ project: { path: folder, name: "Example 项目", source_folders: [folder] } });
  await expect(consent).toBeHidden();
  await expect(dialog).toBeHidden();
  await expect(start).toHaveCount(0);
  await expect(projects.getByRole("button", { name: "创建", exact: true })).toBeEnabled();
  const row = page.locator(".mc-project-row").filter({ hasText: "Example" });
  await expect(row.locator(".mc-project-name")).toHaveText("Example 项目");
  await expect(row.locator(".mc-project-name")).toHaveAttribute("title", folder);
  await search.fill("nonexistent-project-987");
  await expect(row).toHaveCount(0);
  await expect(page.locator(".mc-projects-state")).toContainText(/没有匹配|未找到/);
  await search.fill(" eXamPLe 项目 ");
  await expect(row).toHaveCount(1);
  await search.clear();
  await row.hover();
  const expand = row.getByRole("button", { name: "展开/折叠项目" });
  await expand.click();
  await expect(expand).toHaveAttribute("aria-expanded", "true");
  await expect(row.locator(".mc-project-chats-empty")).toBeVisible();
  await expand.click();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  for (const [action, next] of [["置顶项目", "取消置顶项目"], ["取消置顶项目", "置顶项目"]]) {
    await row.hover();
    await row.getByRole("button", { name: action, exact: true }).click();
    await expect(row.getByRole("button", { name: next, exact: true })).toBeVisible();
  }
  const menu = async () => {
    await row.hover();
    await row.getByRole("button", { name: "项目操作", exact: true }).click();
    const items = page.getByRole("menu", { name: "项目操作" }).getByRole("menuitem");
    await expect(items).toHaveText(["新聊天", "置顶项目", "编辑项目", "归档聊天", "移除项目"]);
    await expect(page.getByRole("menuitem", { name: /^归档聊天/ })).toBeDisabled();
  };
  await menu();
  await page.screenshot({ path: info.outputPath("project-index-menu.png") });
  await page.getByRole("menuitem", { name: "新聊天", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "消息输入", exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const state = (window as any).__zustandStore.getState();
    const draft = state.conversationDrafts[state.activeConversationDraftId];
    return [state.projectsOpen, state.workingDirectory, draft?.bindWorkspace, draft?.workspaceRoot];
  })).toEqual([false, folder, true, folder]);
  await navigate(page, "项目");
  await menu();
  await page.getByRole("menuitem", { name: "编辑项目", exact: true }).click();
  // The 80-character error belongs to editing an existing local project.
  const edit = page.getByRole("dialog", { name: "编辑项目", exact: true });
  const editName = edit.getByRole("textbox", { name: "项目名称" });
  const save = edit.getByRole("button", { name: "保存", exact: true });
  await expect(editName).toHaveValue("Example 项目");
  await editName.fill("项".repeat(80));
  await expect(save).toBeEnabled();
  await editName.fill("项".repeat(81));
  await expect(save).toBeDisabled();
  await expect(editName).toHaveAttribute("aria-invalid", "true");
  await expect(edit.getByRole("alert")).toContainText("80");
  await editName.fill("Example 修改后");
  await expect(edit.getByRole("alert")).toHaveCount(0);
  await save.click();
  await expect(edit).toBeHidden();
  await expect(row.locator(".mc-project-name")).toHaveText("Example 修改后");
  await navigate(page, "定时任务");
  await expect(page.locator("main.scheduled-tasks-main")).toBeVisible();
  await navigate(page, "项目");
  await expect(row.locator(".mc-project-name")).toHaveText("Example 修改后");
  expect(requests.filter(method => method !== "GET")).toEqual(["POST", "PATCH", "PATCH", "PATCH"]);
  const removal = page.getByRole("dialog", { name: "移除 Example 修改后？", exact: true });
  for (const action of ["取消", "移除项目"]) {
    await menu();
    await page.getByRole("menuitem", { name: "移除项目" }).click();
    await expect(removal).toContainText("你电脑上的文件和现有聊天不会被删除");
    if (action === "取消") await page.screenshot({ path: info.outputPath("project-remove.png") });
    await removal.getByRole("button", { name: action, exact: true }).click();
    await expect(removal).toBeHidden();
    await expect(row).toHaveCount(action === "取消" ? 1 : 0);
    expect(await readFile(file, "utf8")).toBe("Original workspace contents\n");
  }
  await expect(start).toBeVisible();
  await expect(search).toHaveCount(0);
});

test("Scheduled filters, prompt validation, pause, resume, rename and confirmed deletion", async ({ desktop: { page } }, info) => {
  const click = (name: string) => button(page, name).click();
  const action = async (name: string) => {
    await click("定时任务操作");
    await page.getByRole("menuitem", { name, exact: true }).click();
  };
  await navigate(page, "定时任务");
  const directory = page.locator("nav.scheduled-tasks-sidebar");
  const filters = directory.getByRole("button", { name: "筛选和排序任务" });
  const search = directory.getByRole("searchbox", { name: "搜索定时任务", exact: true });
  const radio = page.getByRole("menuitemradio");
  const open = async (group: "状态" | "排序方式") => {
    await filters.click();
    await expect(filters).toHaveAttribute("aria-expanded", "true");
    await page.getByRole("menuitem", { name: group, exact: true }).click();
    const options = group === "状态" ? ["全部", "已开启", "已暂停", "已完成"] : [
      "默认", "下次运行", "最近更新", "名称", ...(await search.inputValue() ? ["相关性"] : []),
    ];
    await expect(radio).toHaveText(options);
    await expect(page.getByRole("menuitemradio", { checked: true })).toHaveCount(1);
  };
  let currentStatus = "全部";
  const filter = async (label: string) => {
    await open("状态");
    await expect(page.getByRole("menuitemradio", { checked: true })).toHaveText(currentStatus);
    await page.getByRole("menuitemradio", { name: label, exact: true }).click();
    await expect(filters).toHaveAttribute("aria-expanded", "false");
    currentStatus = label;
  };
  await expect(search).toHaveAttribute("id", "scheduled-table-search");
  await open("排序方式");
  await expect(page.getByRole("menuitemradio", { checked: true })).toHaveText("默认");
  await page.keyboard.press("Escape");
  await expect(radio).toHaveCount(0);
  await expect(filters).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(filters).toHaveAttribute("aria-expanded", "false");
  const table = directory.getByRole("table", { name: "定时任务" });
  const welcome = page.getByTestId("scheduled-welcome-actions");
  await expect(welcome).toBeVisible();
  await expect(table).toHaveCount(0);
  const setup = page.getByRole("dialog", { name: "设置定时任务", exact: true });
  const cancel = setup.getByRole("button", { name: "取消", exact: true });
  await directory.getByRole("button", { name: "添加", exact: true }).click();
  await expect(setup).toBeVisible();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await cancel.click();
  await expect(setup).toBeHidden();

  await click("日历视图");
  await directory.getByRole("button", { name: "新建", exact: true }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["在聊天中创建", "手动创建"]);
  await page.getByRole("menuitem", { name: "手动创建", exact: true }).click();
  await expect(setup).toBeVisible();
  await cancel.click();
  await expect(setup).toBeHidden();
  await click("列表视图");
  await expect(welcome).toBeVisible();
  await click("新建任务");
  const prompt = setup.getByPlaceholder("说明…");
  const create = setup.getByRole("button", { name: "创建", exact: true });
  await expect(create).toBeDisabled();
  await prompt.fill("   ");
  await expect(create).toBeDisabled();
  await prompt.fill("仅用于本地回归，不执行任何操作。");
  // 49173, 29274: archive applies only to tasks that create a new chat per run.
  const advanced = setup.getByRole("button", { name: "高级", exact: true });
  await expect(advanced).toHaveAttribute("aria-expanded", "false");
  await advanced.click();
  await expect(advanced).toHaveAttribute("aria-expanded", "true");
  const newChat = setup.getByRole("switch", { name: "每次运行时都开启新聊天", exact: true });
  const archive = setup.getByRole("switch", { name: "归档成功运行记录", exact: true });
  await expect(newChat).toHaveAttribute("aria-checked", "true");
  await expect(archive).toHaveAttribute("aria-checked", "false");
  await newChat.click();
  await expect(newChat).toHaveAttribute("aria-checked", "false");
  await expect(archive).toHaveCount(0);
  await newChat.click();
  await expect(newChat).toHaveAttribute("aria-checked", "true");
  await archive.click();
  await expect(archive).toHaveAttribute("aria-checked", "true");
  await advanced.click();
  await expect(archive).toBeHidden();
  await advanced.click();
  await expect(archive).toHaveAttribute("aria-checked", "true");
  await archive.click();
  await expect(archive).toHaveAttribute("aria-checked", "false");
  await create.click();
  await expect(setup).toBeHidden();
  const detail = page.locator(".scheduled-task-detail");
  const heading = detail.getByRole("heading");
  await expect(heading).toHaveText("仅用于本地回归，不执行任何操作。");
  await expect(detail.getByText("尚未运行", { exact: true })).toBeVisible();
  const edit = page.getByRole("dialog", { name: "编辑任务" });
  await expect(edit).toHaveCount(0);
  await click("编辑任务");
  const title = edit.getByRole("textbox", { name: "名称", exact: true });
  await expect(title).toHaveValue("仅用于本地回归，不执行任何操作。");
  await expect(edit.getByRole("button", { name: "保存", exact: true })).toBeDisabled();
  await edit.getByRole("button", { name: "高级" }).click();
  const savedArchive = edit.getByRole("switch", { name: "归档成功运行记录" });
  await expect(savedArchive).toHaveAttribute("aria-checked", "false");
  await edit.getByRole("button", { name: "取消" }).click();
  await expect(edit).toBeHidden();
  await expect(welcome).toHaveCount(0);
  await expect(table.getByRole("columnheader")).toHaveText(["任务", "下次运行", "已安排"]);
  await expect(table.getByRole("row")).toHaveCount(2);
  await action("暂停");
  const task = page.locator(".scheduled-task-row");
  await expect(task).toContainText("已暂停");
  await filter("已开启");
  await expect(task).toHaveCount(0);
  await expect(directory.getByRole("status")).toHaveText("没有符合筛选条件的任务");
  await filter("已暂停");
  await expect(task).toHaveCount(1);
  await filter("已完成");
  await expect(task).toHaveCount(0);
  await expect(directory.getByRole("status")).toHaveText("没有符合筛选条件的任务");
  await filter("全部");
  await expect(task).toHaveCount(1);
  await action("恢复");
  await expect(task).not.toContainText("已暂停");
  await click("编辑任务");
  await title.fill("未保存的草稿");
  await title.press("Escape");
  const discard = page.getByRole("dialog", { name: "放弃更改？", exact: true });
  await discard.getByRole("button", { name: "取消" }).click();
  await expect(title).toHaveValue("未保存的草稿");
  await edit.getByRole("button", { name: "关闭对话框" }).click();
  await discard.getByRole("button", { name: "放弃更改" }).click();
  await expect(edit).toBeHidden();
  await expect(heading).toHaveText("仅用于本地回归，不执行任何操作。");
  await click("编辑任务");
  await expect(title).toHaveValue("仅用于本地回归，不执行任何操作。");
  await title.fill("Schedule 验证");
  await title.press("Enter");
  await expect(edit).toBeHidden();
  await expect(task).toContainText("Schedule 验证");
  await click("关闭任务详情");
  await expect(task.locator(".scheduled-task-select")).toBeFocused();
  await expect(search).toHaveAttribute("placeholder", "搜索");
  await search.fill("no-match-123");
  await expect(task).toHaveCount(0);
  await expect(directory.getByRole("status")).toHaveText("没有符合筛选条件的任务");
  await expect(welcome).toHaveCount(0);
  await expect(table.getByRole("row")).toHaveCount(1);
  await search.blur();
  await search.focus();
  await expect(search).toHaveValue("no-match-123");
  await search.press("Escape");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("");
  await expect(task).toHaveCount(1);
  for (const name of ["下次运行", "最近更新", "名称", "默认"]) {
    await open("排序方式");
    await page.getByRole("menuitemradio", { name, exact: true }).click();
    await expect(filters).toHaveAttribute("aria-expanded", "false");
    await expect(task).toHaveCount(1);
  }
  await search.fill(" sCheDule 验证 ");
  await expect(task).toHaveCount(1);
  await open("排序方式");
  await page.getByRole("menuitemradio", { name: "相关性", exact: true }).click();
  await directory.getByRole("button", { name: "清空搜索" }).click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("");
  await open("排序方式");
  await expect(page.getByRole("menuitemradio", { checked: true })).toHaveText("默认");
  await page.getByRole("menuitemradio", { name: "默认", exact: true }).click();
  await search.focus();
  await search.press("Escape");
  await expect(search).toBeVisible();
  await expect(search).not.toBeFocused();
  await navigate(page, "项目");
  await expect(page.locator("main.mc-projects-page")).toBeVisible();
  await navigate(page, "定时任务");
  await task.locator(".scheduled-task-select").click();
  await expect(heading).toHaveText("Schedule 验证");
  await click("编辑任务");
  await expect(title).toHaveValue("Schedule 验证");
  await edit.getByRole("button", { name: "高级" }).click();
  await expect(savedArchive).toHaveAttribute("aria-checked", "false");
  await title.press("Escape");
  await expect(edit).toBeHidden();
  await page.screenshot({ path: info.outputPath("task-details.png") });
  const deletion = page.getByRole("dialog", { name: "删除 Schedule 验证？", exact: true });
  await action("删除");
  await deletion.getByRole("button", { name: "取消", exact: true }).click();
  await expect(deletion).toBeHidden();
  await expect(heading).toHaveText("Schedule 验证");
  await action("删除");
  await deletion.getByRole("button", { name: "删除定时任务", exact: true }).click();
  await expect(deletion).toBeHidden();
  await expect(task).toHaveCount(0);
  await expect(detail).toHaveCount(0);
  await expect(title).toBeHidden();
  await navigate(page, "项目");
  await navigate(page, "定时任务");
  await expect(button(page, "新建任务")).toBeEnabled();
  await expect(welcome).toBeVisible();
  await expect(table).toHaveCount(0);
  await expect(task).toHaveCount(0);
});
