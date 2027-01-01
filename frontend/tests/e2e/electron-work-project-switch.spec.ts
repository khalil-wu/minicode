import { expect, type ElectronApplication, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "./fixtures/desktop-session";

type ProjectDesktop = { page: Page; app: ElectronApplication; profile: string };

async function registerProject({ page, app, profile }: ProjectDesktop, name: string, git: boolean) {
  const input = page.getByRole("textbox", { name: "消息输入", exact: true });
  const hero = page.locator("h1.workbench-empty-title").getByRole("button");
  const picker = page.locator(".composer-project-trigger");
  const menu = page.locator(".composer-project-menu");
  const option = (label: string) => menu.getByRole("option", { name: label, exact: true });
  const directory = path.join(profile, name);
  await mkdir(directory);
  if (git) execFileSync("git", ["-C", directory, "init", "--template=", "-b", "main"], { windowsHide: true });
  // Replace the OS folder chooser only. Registration and switching go through the desktop API.
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = (async (_win, options) => options?.properties?.includes("openDirectory")
      ? { canceled: false, filePaths: [folder] } : { canceled: true, filePaths: [] }) as typeof dialog.showOpenDialog;
  }, directory);
  await option("新建项目").click();
  await expect(menu).toBeHidden();
  const dialog = page.getByRole("dialog", { name: "创建项目", exact: true });
  await dialog.getByRole("button", { name: "添加", exact: true }).click();
  await expect(dialog.locator(".mc-project-source-title")).toHaveText(name);
  const projectName = dialog.getByRole("textbox", { name: "项目名称" });
  await expect(projectName).toHaveValue("");
  await projectName.fill(name);
  await dialog.getByRole("button", { name: "创建项目", exact: true }).click();
  const trust = page.getByRole("dialog", { name: "信任此文件夹吗？" });
  await expect(trust.getByRole("listitem")).toHaveText(directory);
  const registered = page.waitForResponse(response =>
    new URL(response.url()).pathname === "/api/projects" && response.request().method() === "POST");
  await trust.getByRole("button", { name: "信任文件夹", exact: true }).click();
  const response = await registered;
  expect(response.ok()).toBe(true);
  expect(await response.json()).toMatchObject({ project: { name, path: directory, source_folders: [directory] } });
  await expect(trust).toBeHidden();
  await expect(dialog).toBeHidden();
  await picker.click();
  await expect(option(name)).toBeVisible();
  await option(name).click();
  await expect(hero).toHaveText(name);
  await expect(input).toBeFocused();
  return directory;
}

test("worktree suggestions follow a local Git draft and stay dismissed after restart", async ({ desktop }, info) => {
  test.setTimeout(90_000);
  const { app, page } = desktop;
  const input = page.getByRole("textbox", { name: "消息输入", exact: true });
  const banner = page.getByTestId("composer-worktree-suggestion-banner");
  const location = page.locator(".composer-scope-location");
  const draft = "Keep my changes while I start another task";
  await input.fill(draft);
  await expect(banner).toHaveCount(0);
  await page.locator(".composer-project-trigger").click();
  const project = await registerProject(desktop, "Worktree", true);
  await input.fill("unrelated worktreesuffix");
  await expect(banner).toHaveCount(0);
  await input.fill(draft);
  await expect(banner).toBeVisible();
  await expect(banner.getByRole("button")).toHaveCount(3);
  await expect(page.getByTestId("composer-tip")).toHaveCount(0);
  const create = banner.getByRole("button", { name: "新建工作树" });
  const help = banner.getByRole("button", { name: "了解更多" });
  const dismiss = banner.getByRole("button", { name: "对工作树建议不感兴趣" });
  // 49173 jpg7 / zoXi use the control foreground, not the chat surface.
  await page.evaluate(() => (window as any).__zustandStore.getState().setThemeMode("dark"));
  await expect(create).toHaveCSS("color", "rgb(45, 45, 45)");
  await expect(create).toHaveCSS("background-color", "rgb(223, 223, 223)");
  await expect(help).toHaveCSS("color", "rgba(255, 255, 255, 0.498)");
  await expect(dismiss).toHaveCSS("color", "rgba(255, 255, 255, 0.498)");
  await create.hover();
  await page.mouse.down();
  try {
    await expect(create).toHaveCSS("background-color", "rgb(237, 237, 237)");
  } finally {
    await page.mouse.move(4, 4);
    await page.mouse.up();
  }
  await expect(location).toHaveAttribute("data-location-kind", "local");
  await help.focus();
  await page.keyboard.press("Tab");
  await expect(create).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dismiss).toBeFocused();
  await page.evaluate(() => (window as any).__zustandStore.getState().setThemeMode("light"));
  await expect(create).toHaveCSS("color", "rgb(255, 255, 255)");
  await input.focus();
  await banner.screenshot({ path: info.outputPath("worktree-banner.png") });

  // Exercise the renderer and native URL handler, intercepting only the OS handoff.
  const probe = await app.evaluateHandle(({ shell }) => {
    const original = shell.openExternal;
    const calls: string[] = [];
    shell.openExternal = async value => { calls.push(value); };
    return { original, calls };
  });
  try {
    await help.click();
    await expect.poll(() => probe.evaluate(state => state.calls)).toEqual(["https://developers.openai.com/codex/app/worktrees"]);
  } finally {
    await app.evaluate(({ shell }, state) => { shell.openExternal = state.original; }, probe);
    await probe.dispose();
  }
  await create.click();
  await expect(location).toHaveAttribute("data-location-kind", "worktree");
  await expect(banner).toHaveCount(0);
  await expect(input).toBeFocused();
  await expect(input).toHaveText(draft);
  expect(execFileSync("git", ["-C", project, "worktree", "list", "--porcelain"], { encoding: "utf8" })
    .match(/^worktree /gm)).toHaveLength(1);

  await location.click();
  const target = page.getByTestId("execution-target-menu");
  await expect(target.locator("[data-target-action=create-worktree]")).toHaveAttribute("aria-pressed", "true");
  await target.getByRole("button", { name: "本地工作区" }).click();
  await expect(location).toHaveAttribute("data-location-kind", "local");
  await dismiss.click();
  await expect(banner).toHaveCount(0);
  await expect(input).toHaveText(draft);
  const restarted = await desktop.restart();
  await expect(restarted.getByRole("textbox", { name: "消息输入", exact: true })).toHaveText(draft);
  await expect(restarted.locator("h1.workbench-empty-title")).toContainText("Worktree");
  expect(await restarted.evaluate(() => localStorage.getItem("worktree-onboarding-state-v1"))).toBe("dismissed");
  await expect(restarted.getByTestId("composer-worktree-suggestion-banner")).toHaveCount(0);
});

test("new chat restores an unsent workspace draft on immediate restart and remembers clearing it", async ({ desktop }, info) => {
  test.setTimeout(90_000);
  const textbox = async (page: Page) => {
    await page.waitForFunction(() => {
      const store = (window as Window & { __zustandStore?: { getState(): { composerDraftsReady: boolean } } }).__zustandStore;
      return store?.getState().composerDraftsReady;
    });
    return page.getByRole("textbox", { name: "消息输入", exact: true });
  };
  const draft = "保留这条未发送的消息";
  const initial = await textbox(desktop.page);
  await expect(initial).toHaveText("");
  // Restart before the debounced write. The native close barrier owns the flush.
  await initial.fill(draft);
  const restored = await textbox(await desktop.restart());
  await expect(restored).toHaveText(draft);
  await restored.screenshot({ path: info.outputPath("workspace-draft.png") });
  await restored.fill("");
  await expect(await textbox(await desktop.restart())).toHaveText("");
});

test("new chat switches registered projects from the hero and composer while preserving each unsent draft", async ({ desktop: { app, page, profile } }, info) => {
  test.setTimeout(90_000);
  const owner = await app.browserWindow(page);
  try {
    // The desktop unload coordinator acknowledges durable drafts itself.
    page.on("dialog", dialog => { expect(dialog.type()).toBe("beforeunload"); });
    await owner.evaluate(window => window.setContentSize(1016, 705));
    await app.evaluate(({ Menu, BrowserWindow }) => {
      const command = Menu.getApplicationMenu()?.items.flatMap(item => item.submenu?.items ?? [])
        .find(item => item.visible && ["缩小", "Zoom Out"].includes(item.label));
      if (!command) throw new Error("Desktop Zoom Out command is missing");
      command.click(command, BrowserWindow.getAllWindows()[0], {} as never);
    });
    await expect.poll(() => owner.evaluate(window => window.webContents.getZoomFactor())).toBeCloseTo(0.9);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const title = page.locator("h1.workbench-empty-title");
    const hero = title.getByRole("button");
    const picker = page.locator(".composer-project-trigger");
    const menu = page.locator(".composer-project-menu");
    const search = menu.getByRole("combobox", { name: "搜索项目", exact: true });
    const option = (name: string) => menu.getByRole("option", { name, exact: true });
    const active = async (name: string) => {
      await expect(search).toBeFocused();
      await expect(option(name)).toHaveAttribute("aria-selected", "true");
      await expect(search).toHaveAttribute("aria-activedescendant", (await option(name).getAttribute("id"))!);
    };
    const input = page.getByRole("textbox", { name: "消息输入", exact: true });
    const metrics: Record<string, unknown> = {};
    const capture = async (name: string) => {
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      });
      const png = await owner.evaluate(async window => (await window.capturePage()).toPNG().toString("base64"));
      await writeFile(info.outputPath(name + ".png"), Buffer.from(png, "base64"));
      metrics[name] = await page.evaluate(() => {
        const rect = (element: Element) => {
          const { x, y, width, height } = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          return { x, y, width, height, font: style.font, padding: style.padding,
            underline: style.textUnderlineOffset, color: style.color, radius: style.borderRadius };
        };
        const measure = (selector: string) => Array.from(document.querySelectorAll(selector), rect);
        return { dpr: devicePixelRatio, title: measure(".workbench-empty-title"), hero: measure(".workbench-empty-project"),
          menu: measure(".composer-project-menu"), search: measure(".composer-project-menu input"),
          items: measure(".composer-project-menu button"), icons: measure(".composer-project-menu svg") };
      });
    };
    const addProject = (name: string, git: boolean) => registerProject({ page, app, profile }, name, git);

    await expect(title).toHaveText("我们要构建什么？");
    await picker.click();
    await expect(search).toBeFocused();
    await capture("projects-empty");
    await addProject("MiniCode", true);
    await expect(title).toHaveText("你想让我们在 MiniCode 中构建什么？");
    await hero.click();
    await expect(search).toBeFocused();
    await expect(option("MiniCode").locator(".composer-project-selected")).toBeVisible();
    await active("MiniCode");
    await capture("projects-one");
    await search.press("Escape");
    await expect(hero).toBeFocused();
    await input.fill("Alpha draft");
    await hero.click();
    await addProject("Notes", false);
    await expect(title).toHaveText("我们应该在Notes中做些什么？");
    await expect(input).toHaveText("");
    await input.fill("Beta draft");
    await hero.press("Enter");
    await expect(search).toBeFocused();
    await capture("projects-two");
    await search.fill("nomatch");
    await expect(option("MiniCode")).toBeHidden();
    await expect(option("Notes")).toBeHidden();
    await expect(menu.getByText("未找到项目", { exact: true })).toBeVisible();
    await search.press("Enter");
    await expect(menu).toBeVisible();
    await active("新建项目");
    await capture("projects-no-matches");
    await search.fill("mini");
    await active("MiniCode");
    await search.press("ArrowDown");
    await active("新建项目");
    await search.press("End");
    await active("不在项目中工作");
    await search.press("ArrowDown");
    await active("不在项目中工作");
    await search.press("ArrowUp");
    await active("新建项目");
    await search.press("Home");
    await active("MiniCode");
    await search.press("Control+n");
    await active("新建项目");
    await search.press("Control+p");
    await active("MiniCode");
    await page.keyboard.press("Enter");
    await expect(hero).toHaveText("MiniCode");
    await expect(input).toHaveText("Alpha draft");
    await expect(input).toBeFocused();
    await picker.click();
    await expect(search).toBeFocused();
    await capture("projects-composer");
    await option("Notes").click();
    await expect(input).toHaveText("Beta draft");
    await hero.click();
    await option("不在项目中工作").click();
    await expect(hero).toBeHidden();
    await expect(input).toBeFocused();
    await expect(title).toHaveText("我们要构建什么？");
    await picker.click();
    await option("Notes").click();
    await expect(input).toHaveText("Beta draft");
    await expect(button("新聊天")).toBeVisible();
    await expect.poll(() => page.evaluate(() => {
      const state = (window as any).__zustandStore.getState();
      return state.composerDraftsReady && state.composerDraftRevision > 0 &&
        !state.composerDraftStoragePending && !state.composerDraftStorageError;
    })).toBe(true);
    await writeFile(info.outputPath("projects-metrics.json"), JSON.stringify(metrics, null, 2));
  } finally {
    await owner.dispose();
  }
});
