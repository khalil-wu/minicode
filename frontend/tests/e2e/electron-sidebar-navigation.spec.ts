import { expect } from "@playwright/test";
import { test } from "./fixtures/desktop-session";

test("Scheduled and the plugin catalog open on the first click after Projects", async ({ desktop: { page } }, info) => {
  const sidebar = page.locator("nav.mc-sidebar-nav");
  const open = (name: string) => sidebar.getByRole("button", { name, exact: true }).click();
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
