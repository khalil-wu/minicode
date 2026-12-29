import { expect, type Page } from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "./fixtures/desktop-session";

test.describe.configure({ timeout: 90_000 });

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const navigate = (page: Page, name: string) => page.locator("nav.mc-sidebar-nav").getByRole("button", { name, exact: true }).click();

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
    if (new URL(response.url()).pathname === "/api/projects" && response.ok()) requests.push(response.request().method());
  });
  await navigate(page, "项目");
  const dialog = page.getByRole("dialog");
  const name = dialog.getByRole("textbox", { name: "项目名称" });
  const create = dialog.getByRole("button", { name: "创建", exact: true });
  await button(page, "创建").click();
  await expect(create).toBeDisabled();
  await button(page, "添加此电脑上的文件夹").click();
  await expect(dialog).toContainText(folder);
  await dialog.getByRole("button", { name: /^移除文件夹/ }).click();
  await expect(dialog).not.toContainText(folder);
  await expect(name).toHaveValue("example-folder");
  await name.fill("  ");
  await expect(create).toBeDisabled();
  await name.fill("项".repeat(80));
  await expect(create).toBeEnabled();
  await name.fill("项".repeat(81));
  await expect(create).toBeDisabled();
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await name.clear();
  await expect(create).toBeDisabled();
  await button(page, "添加此电脑上的文件夹").click();
  await expect(name).toHaveValue("example-folder");
  await expect(dialog).toContainText(folder);
  await name.fill("Example 项目");
  await expect(name).toHaveValue("Example 项目");
  await create.click();
  await expect(dialog).toBeHidden();
  const row = page.locator(".mc-project-row").filter({ hasText: "Example" });
  await expect(row.locator(".mc-project-name")).toHaveText("Example 项目");
  const search = page.getByPlaceholder("搜索项目");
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
  for (const [action, next] of [["取消置顶项目", "置顶项目"], ["置顶项目", "取消置顶项目"]]) {
    await row.hover();
    await row.getByRole("button", { name: action, exact: true }).click();
    await expect(row.getByRole("button", { name: next, exact: true })).toBeVisible();
  }
  const menu = async () => {
    await row.hover();
    await row.getByRole("button", { name: "项目操作", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: /^归档聊天/ })).toBeDisabled();
  };
  await menu();
  await page.getByRole("menuitem", { name: /^编辑/ }).click();
  await name.fill("Example 修改后");
  await button(page, "保存").click();
  await expect(row.locator(".mc-project-name")).toHaveText("Example 修改后");
  await navigate(page, "定时任务");
  await expect(page.locator("main.scheduled-tasks-main")).toBeVisible();
  await navigate(page, "项目");
  await expect(row.locator(".mc-project-name")).toHaveText("Example 修改后");
  expect(requests.filter(method => method !== "GET")).toEqual(["POST", "PATCH", "PATCH", "PATCH"]);
  for (const action of ["取消", "移除"]) {
    await menu();
    await page.getByRole("menuitem", { name: "移除项目" }).click();
    await expect(dialog).toBeVisible();
    if (action === "取消") await page.screenshot({ path: info.outputPath("project-remove.png") });
    await dialog.getByRole("button", { name: action, exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(row).toHaveCount(action === "取消" ? 1 : 0);
    expect(await readFile(file, "utf8")).toBe("Original workspace contents\n");
  }
});

test("Scheduled filters, prompt validation, pause, resume, rename and confirmed deletion", async ({ desktop: { page } }, info) => {
  const click = (name: string) => button(page, name).click();
  const action = async (name: string) => {
    await click("定时任务操作");
    await page.getByRole("menuitem", { name, exact: true }).click();
  };
  await navigate(page, "定时任务");
  const filter = async (label: string) => {
    await click("筛选任务");
    const choice = page.getByRole("menuitemradio", { name: label, exact: true });
    await choice.click();
    await expect(choice).toBeHidden();
    await click("筛选任务");
    await expect(choice).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
  };
  await click("新建任务");
  const prompt = page.getByPlaceholder("说明…");
  const create = button(page, "创建");
  await expect(create).toBeDisabled();
  await prompt.fill("   ");
  await expect(create).toBeDisabled();
  await prompt.fill("仅用于本地回归，不执行任何操作。");
  await click("高级");
  const archive = page.getByRole("switch", { name: "运行后自动归档" });
  await archive.click();
  await expect(archive).toHaveAttribute("aria-checked", "true");
  await archive.click();
  await expect(archive).toHaveAttribute("aria-checked", "false");
  await create.click();
  const title = page.getByRole("textbox", { name: "任务名称" });
  await expect(title).toHaveValue("仅用于本地回归，不执行任何操作。");
  await action("暂停");
  const task = page.locator(".scheduled-task-row");
  await expect(task).toContainText("已暂停");
  await filter("进行中");
  await expect(task).toHaveCount(0);
  await filter("已暂停");
  await expect(task).toHaveCount(1);
  await filter("已完成");
  await expect(task).toHaveCount(0);
  await filter("所有任务");
  await expect(task).toHaveCount(1);
  await action("恢复");
  await expect(task).not.toContainText("已暂停");
  await title.fill("Schedule 验证");
  await title.press("Enter");
  await expect(task).toContainText("Schedule 验证");
  await click("关闭任务详情");
  await click("搜索定时任务");
  const search = page.getByPlaceholder("搜索定时任务");
  await search.fill("no-match-123");
  await expect(task).toHaveCount(0);
  await expect(page.locator(".scheduled-task-note")).toContainText(/没有匹配|未找到/);
  await search.press("Escape");
  await expect(button(page, "搜索定时任务")).toBeFocused();
  await click("搜索定时任务");
  await expect(search).toHaveValue("no-match-123");
  await search.fill(" sCheDule 验证 ");
  await expect(task).toHaveCount(1);
  await search.clear();
  await search.press("Escape");
  await navigate(page, "项目");
  await expect(page.locator("main.mc-projects-page")).toBeVisible();
  await navigate(page, "定时任务");
  await task.locator(".scheduled-task-select").click();
  await expect(title).toHaveValue("Schedule 验证");
  await page.screenshot({ path: info.outputPath("task-details.png") });
  await action("删除");
  await click("取消");
  await expect(title).toHaveValue("Schedule 验证");
  await action("删除");
  await click("删除定时任务");
  await expect(task).toHaveCount(0);
  await expect(title).toBeHidden();
  await navigate(page, "项目");
  await navigate(page, "定时任务");
  await expect(button(page, "新建任务")).toBeEnabled();
  await expect(task).toHaveCount(0);
});
