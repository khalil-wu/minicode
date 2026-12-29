import { expect, type Page } from "@playwright/test";

/** Use the same registration and grouping controls as the work-mode sidebar. */
export async function openSidebarDestination(page: Page, name: "项目" | "定时任务" | "插件" | "新聊天") {
  const nav = page.locator("nav.mc-sidebar-nav");
  const destination = nav.getByRole("button", { name, exact: true });
  if (name === "定时任务") {
    const more = nav.getByRole("button", { name: "更多", exact: true });
    await more.click();
    const menu = page.getByRole("menu", { name: "更多" });
    await menu.getByRole("menuitem", { name, exact: true }).click();
    await expect(menu).toBeHidden();
    return;
  }
  if (name === "项目" && !(await destination.isVisible())) {
    const heading = page.getByRole("region", { name: "项目", exact: true }).locator(".mc-sidebar-project-heading");
    await heading.hover();
    await heading.getByRole("button", { name: "项目侧边栏选项" }).press("ArrowDown");
    await page.getByRole("menuitem", { name: "整理侧边栏" }).press("ArrowRight");
    await page.getByRole("menuitemradio", { name: "合并显示" }).click();
    await expect(nav.getByRole("button", { name: "项目侧边栏选项" })).toBeFocused();
  }
  await destination.click();
}
