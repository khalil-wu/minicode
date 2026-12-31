import { expect, type ElectronApplication, type Page } from "@playwright/test";
import { mkdir, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "./fixtures/desktop-session";

test.describe.configure({ timeout: 90_000 });
const editor = (page: Page) => page.locator(".personalization-instructions-page");
const input = (page: Page) => editor(page).getByRole("textbox", { name: "自定义指令" });
const edit = (page: Page) => page.getByRole("button", { name: "编辑 MiniCode 自定义指令" });
const action = (page: Page, name: string) => editor(page).getByRole("button", { name, exact: true });

// Observe responses from the main process without replacing the IPC handler, fetch or server.
async function observe(app: ElectronApplication) {
  const records = await app.evaluateHandle(() => {
    const http: string[] = [];
    process.getBuiltinModule("node:diagnostics_channel")!.channel("undici:request:headers").subscribe(event => {
      const { request, response } = event as { request: { method: string; path: string }; response: { statusCode: number } };
      if (request.path === "/api/settings/personalization") http.push(request.method + " " + response.statusCode);
    });
    return http;
  });
  return () => records.jsonValue();
}

async function openSettings(page: Page) {
  if (!await page.locator("main.settings-center").isVisible()) await page.keyboard.press("ControlOrMeta+,");
  await expect(page.locator("main.settings-center")).toBeVisible();
  return page.getByRole("searchbox", { name: "搜索设置" });
}

test("settings search wraps keyboard focus, clears, and locates instructions without opening the editor", async ({ desktop: { app, page } }, info) => {
  const http = await observe(app);
  const search = await openSettings(page);
  const results = page.locator(".settings-search-result");
  await search.fill("no-match-6041");
  await expect(results).toHaveCount(0);
  await search.press("Enter");
  await expect(search).toBeFocused();
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await search.fill("浏览器");
  await expect.poll(() => results.count()).toBeGreaterThan(1);
  await search.press("ArrowUp");
  await expect(results.last()).toHaveAttribute("data-highlighted", "true");
  await search.press("ArrowDown");
  await expect(results.first()).toHaveAttribute("data-highlighted", "true");
  await expect(search).toHaveAttribute("aria-activedescendant", (await results.first().getAttribute("id"))!);
  await page.screenshot({ path: info.outputPath("settings-search.png") });
  await page.locator(".settings-navigation-header .settings-search-clear").click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("");
  await expect(search).not.toHaveAttribute("aria-activedescendant");
  await search.fill("AGENTS.md");
  const result = page.getByRole("button", { name: "MiniCode 指令，个性化", exact: true });
  await expect(result).toBeVisible();
  await search.press("ArrowDown");
  await expect(result).toHaveAttribute("data-highlighted", "true");
  await search.press("Enter");
  const row = page.locator("#personalization-codex-local-instructions");
  await expect(row).toBeFocused();
  await expect(row).toBeInViewport();
  await expect(edit(page)).toBeVisible();
  await expect(editor(page)).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("instructions-target.png") });
  expect(await http()).toEqual([]);
});

test("instruction changes survive restart, discard protects saved bytes, clearing leaves the override intact", async ({ desktop }, info) => {
  const { page, profile } = desktop;
  const file = path.join(profile, "config", "AGENTS.md");
  const override = path.join(profile, "config", "AGENTS.override.md");
  const http = await observe(desktop.app);
  const search = await openSettings(page);
  await search.fill("AGENTS.md");
  await page.getByRole("button", { name: "MiniCode 指令，个性化", exact: true }).click();
  await edit(page).click();
  await expect(input(page)).toHaveValue("");
  await expect(action(page, "保存")).toBeDisabled();
  await action(page, "返回").click();
  await expect(edit(page)).toBeFocused();
  await edit(page).click();
  const text = "示例项目\n  Example ✓\n";
  await input(page).fill(text);
  await action(page, "取消").click();
  const dialog = page.getByRole("dialog", { name: "放弃更改？" });
  await expect(dialog).toBeVisible();
  await page.screenshot({ path: info.outputPath("discard-instructions.png") });
  await dialog.getByRole("button", { name: "继续编辑" }).click();
  await expect(input(page)).toHaveValue(text);
  await action(page, "保存").click();
  await expect(edit(page)).toBeFocused();
  expect(await readFile(file, "utf8")).toBe(text);
  await edit(page).click();
  await expect(input(page)).toHaveValue(text);
  await input(page).fill("discard me");
  await action(page, "返回").click();
  await dialog.getByRole("button", { name: "放弃更改", exact: true }).click();
  await expect(edit(page)).toBeFocused();
  expect(await readFile(file, "utf8")).toBe(text);
  expect(await http()).toEqual(["GET 200", "GET 200", "PUT 200", "GET 200"]);
  await writeFile(override, "Override example\n", { flag: "wx" });
  const next = await desktop.restart();
  const restarted = await observe(desktop.app);
  await openSettings(next);
  await next.locator('button[data-settings-panel="personalization"]').click();
  await edit(next).click();
  await expect(input(next)).toHaveValue(text);
  await expect(next.getByTestId("personalization-override-warning")).toBeVisible();
  await next.screenshot({ path: info.outputPath("instructions-restarted.png") });
  await input(next).fill("  \n\t");
  await input(next).press("ControlOrMeta+Enter");
  await expect(edit(next)).toBeVisible();
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(override, "utf8")).toBe("Override example\n");
  await edit(next).click();
  await expect(input(next)).toHaveValue("");
  expect(await restarted()).toEqual(["GET 200", "PUT 200", "GET 200"]);
});

test("instruction navigation guards sidebar, Back to app and global shortcuts after a save from search", async ({ desktop: { app, page, profile } }, info) => {
  const http = await observe(app);
  const file = path.join(profile, "config", "AGENTS.md");
  const search = await openSettings(page);
  const personalization = page.locator('button[data-settings-panel="personalization"]');
  const shortcuts = page.locator('button[data-settings-panel="shortcuts"]');
  const back = page.getByRole("link", { name: "返回应用", exact: true });
  const dialog = page.getByRole("dialog", { name: "放弃更改？" });
  const discard = dialog.getByRole("button", { name: "放弃更改", exact: true });
  const saved = "只保留这条指令。\nPreserve whitespace ✓\n";
  const draft = saved + "Never write this draft.";

  // Bind an unassigned action through the actual recorder in the disposable profile.
  await shortcuts.click();
  const row = page.locator('.settings-shortcut-row[data-shortcut-id="keyboardShortcuts"]');
  const key = "Alt+Shift+7";
  await expect(row.locator('kbd[data-unassigned="true"]')).toBeVisible();
  await row.locator(".settings-shortcut-edit button").first().click();
  await expect(row.locator('input[data-shortcut-recording="true"]')).toBeFocused();
  await page.keyboard.press(key);
  await expect(row.locator('kbd[data-unassigned="false"]')).toBeVisible();

  await personalization.click();
  await edit(page).click();
  await expect(input(page)).toHaveValue("");
  await input(page).fill(saved);
  await page.keyboard.press("ControlOrMeta+f");
  await expect(search).toBeFocused();
  await page.keyboard.press("ControlOrMeta+s");
  await expect(edit(page)).toBeFocused();
  expect(await readFile(file, "utf8")).toBe(saved);
  expect(await http()).toEqual(["GET 200", "PUT 200"]);

  await edit(page).click();
  await expect(input(page)).toHaveValue(saved);
  await input(page).fill(draft);
  await page.locator('button[data-settings-panel="general"]').click();
  await expect(dialog).toBeVisible();
  await expect(personalization).toHaveAttribute("aria-current", "page");
  await page.keyboard.press(key);
  await expect(dialog).toHaveCount(1);
  await dialog.getByRole("button", { name: "继续编辑" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(input(page)).toHaveValue(draft);
  await back.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(back).toBeFocused();
  await expect(input(page)).toHaveValue(draft);
  await back.click();
  await discard.click();
  await expect(page.locator("main.settings-center")).toBeHidden();
  expect(await readFile(file, "utf8")).toBe(saved);

  await openSettings(page);
  await personalization.click();
  await edit(page).click();
  await expect(input(page)).toHaveValue(saved);
  await input(page).fill(draft);
  await page.keyboard.press(key);
  await expect(dialog).toBeVisible();
  await expect(personalization).toHaveAttribute("aria-current", "page");
  await page.screenshot({ path: info.outputPath("instructions-shortcut-confirm.png") });
  await discard.click();
  await expect(shortcuts).toHaveAttribute("aria-current", "page");
  await row.locator('.settings-shortcut-slot-actions button[title="恢复默认快捷键"]').click();
  await expect(row.locator('kbd[data-unassigned="true"]')).toBeVisible();
  await personalization.click();
  await edit(page).click();
  await expect(input(page)).toHaveValue(saved);
  expect(await readFile(file, "utf8")).toBe(saved);
  expect(await http()).toEqual(["GET 200", "PUT 200", "GET 200", "GET 200", "GET 200"]);
});

test("instruction load and save failures can be retried without losing the draft", async ({ desktop: { app, page, profile } }, info) => {
  const http = await observe(app);
  const dir = path.join(profile, "config");
  const file = path.join(dir, "AGENTS.md");
  await mkdir(dir, { recursive: true });
  // Invalid UTF-8 and an occupied destination trigger real read and write errors in the disposable profile.
  await writeFile(file, Buffer.from([0xff]), { flag: "wx" });
  await openSettings(page);
  await page.locator('button[data-settings-panel="personalization"]').click();
  await edit(page).click();
  await expect(editor(page).getByRole("alert")).toContainText("说明加载失败");
  await expect(action(page, "保存")).toBeDisabled();
  await page.screenshot({ path: info.outputPath("instructions-read-failure.png") });
  await unlink(file);
  await action(page, "重试").click();
  await expect(input(page)).toHaveValue("");
  await mkdir(file);
  await input(page).fill("Retry example");
  await action(page, "保存").click();
  await expect(editor(page).getByRole("alert")).toHaveText("说明保存失败");
  await expect(input(page)).toHaveValue("Retry example");
  await expect(action(page, "保存")).toBeEnabled();
  await page.screenshot({ path: info.outputPath("instructions-write-failure.png") });
  await rmdir(file);
  await input(page).press("ControlOrMeta+s");
  await expect(edit(page)).toBeFocused();
  expect(await readFile(file, "utf8")).toBe("Retry example");
  expect(await http()).toEqual(["GET 500", "GET 200", "PUT 500", "PUT 200"]);
});
