import { expect } from "@playwright/test";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "./fixtures/desktop-session";
import { requestFolderConsent } from "./fixtures/project-consent";

test("the work sidebar opens code review over the live browser and releases it on Escape", async ({ desktop: { app, page } }, info) => {
  test.setTimeout(90_000);
  const owner = await app.browserWindow(page);
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end('<!doctype html><title>Review companion</title><input aria-label="Guest note">');
  });
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/";
    await owner.evaluate(window => window.setContentSize(1246, 911));
    await page.evaluate(() => {
      const state = (window as any).__zustandStore.getState();
      state.setThemeMode("light");
      state.setLeftSidebarWidth(260);
      return state.createConversation({ bindWorkspace: false, appMode: "cowork" });
    });
    await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
    await page.keyboard.press("ControlOrMeta+t");
    const address = page.getByRole("textbox", { name: "搜索或输入网址", exact: true });
    await address.fill(url);
    await address.press("Enter");
    await expect(page.getByRole("tab", { name: /Review companion/ })).toBeVisible();
    const guest = app.context().pages().find(candidate => candidate.url() === url);
    if (!guest) throw new Error("Missing native browser guest");
    const note = guest.getByRole("textbox", { name: "Guest note" });
    await note.fill("Unsaved browser note");
    const visible = () => owner.evaluate((window, url) => window.contentView.children.find(
      (child: Electron.View) => "webContents" in child && (child as Electron.WebContentsView).webContents.getURL() === url,
    )?.getVisible(), url);
    await expect.poll(visible).toBe(true);
    const navigation = page.getByRole("navigation", { name: "工作区导航" });
    const action = navigation.getByRole("button", { name: "代码审查", exact: true });
    const review = page.getByRole("region", { name: "代码审查", exact: true });
    await action.click();
    await expect(review).toBeVisible();
    await expect(review).toBeFocused();
    await expect(action).toHaveAttribute("aria-current", "page");
    await expect(review.getByRole("heading", { name: "代码审查", level: 1 })).toBeVisible();
    await expect.poll(visible).toBe(false);
    await page.screenshot({ path: info.outputPath("sidebar-review.png") });
    await page.keyboard.press("Escape");
    await expect(review).toBeHidden();
    await expect.poll(visible).toBe(true);
    await expect(action).toBeFocused();
    await expect(note).toHaveValue("Unsaved browser note");
    await action.press("Enter");
    await expect(review).toBeVisible();
    await expect.poll(visible).toBe(false);
    // The inbox is a retained page. Switching destinations closes it without replacing the current thread.
    await navigation.getByRole("button", { name: "插件", exact: true }).click();
    await expect(review).toBeHidden();
    await page.getByRole("button", { name: "返回应用", exact: true }).click();
    await expect(action).toBeVisible();
    await expect(review).toBeHidden();
    await expect.poll(visible).toBe(true);
    await expect(note).toHaveValue("Unsaved browser note");
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await owner.dispose();
  }
});

test("code review uses the current trusted folder, retains filters and stops fetching while closed", async ({ desktop: { app, page, profile } }, info) => {
  test.setTimeout(90_000);
  const roots = [path.join(profile, "Review A"), path.join(profile, "Review B")];
  const addTrustedProject = async (folder: string) => {
    // Open the desktop menu command over the current route. Only the OS picker
    // is substituted. A selection alone must not grant access to the folder.
    await app.evaluate(({ dialog, Menu, BrowserWindow }, directory) => {
      dialog.showOpenDialog = (async (_win, options) => options?.properties?.includes("openDirectory")
        ? { canceled: false, filePaths: [directory] } : { canceled: true, filePaths: [] }) as typeof dialog.showOpenDialog;
      const command = Menu.getApplicationMenu()?.items.flatMap(item => item.submenu?.items ?? [])
        .find(item => item.visible && ["新建项目…", "New Project…"].includes(item.label));
      if (!command?.enabled) throw new Error("Desktop New Project command is unavailable");
      command.click(command, BrowserWindow.getAllWindows()[0], {} as never);
    }, folder);
    const name = path.basename(folder);
    const project = page.getByRole("dialog", { name: "创建项目", exact: true });
    await project.getByRole("button", { name: "添加", exact: true }).click();
    await expect(project.locator(".mc-project-source-title")).toHaveText(name);
    await project.getByRole("textbox", { name: "项目名称" }).fill(name);
    const trust = await requestFolderConsent(page, project.getByRole("button", { name: "创建项目", exact: true }), folder);
    const registration = page.waitForResponse(response =>
      new URL(response.url()).pathname === "/api/projects" && response.request().method() === "POST");
    await trust.getByRole("button", { name: "信任文件夹", exact: true }).click();
    expect(await (await registration).json()).toMatchObject({ project: { path: folder, name, source_folders: [folder] } });
    await expect(trust).toBeHidden();
    await expect(project).toBeHidden();
  };
  await page.evaluate(() => {
    const state = (window as any).__zustandStore.getState();
    state.setAppMode("cowork");
    state.setLeftSidebarWidth(260);
    state.setWorkingDirectory("");
  });
  const action = page.getByRole("navigation", { name: "工作区导航" }).getByRole("button", { name: "代码审查", exact: true });
  const review = page.getByRole("region", { name: "代码审查", exact: true });
  const inbox = review.getByRole("main");
  const search = review.getByRole("combobox", { name: "搜索或粘贴审查链接" });
  const tabs = review.getByRole("tablist", { name: "代码审查分区" });
  const events: { path: string; folder: number; state: string | null; limit: string | null; status: number }[] = [];
  page.on("response", response => {
    const url = new URL(response.url());
    if (!/^\/api\/workspace\/(github\/prs|gitlab\/mrs)$/.test(url.pathname)) return;
    events.push({ path: url.pathname, folder: roots.indexOf(url.searchParams.get("workspace_root") || ""),
      state: url.searchParams.get("state"), limit: url.searchParams.get("limit"), status: response.status() });
  });
  const expectListResponse = async (provider: "github" | "gitlab", folder: number, status: number) => {
    const path = provider === "github" ? "/api/workspace/github/prs" : "/api/workspace/gitlab/mrs";
    await expect.poll(() => events.at(-1)).toEqual({ path, folder, state: "all", limit: "50", status });
    await expect(inbox).toHaveAttribute("aria-busy", "false");
  };
  await action.click();
  await expect(inbox.getByRole("status")).toContainText("请先选择或打开一个工作区目录");
  await expect(tabs.getByRole("tab", { name: "我创建的" })).toHaveAttribute("aria-selected", "true");
  // 49173 KZSe uses one search/link input. Its listbox is only for recently viewed reviews.
  await page.keyboard.press("/");
  await expect(search).toBeFocused();
  await search.fill("not a PR");
  await search.press("Enter");
  await expect(inbox.getByRole("grid", { name: "搜索结果" })).toBeVisible();
  await expect(inbox.getByRole("status")).toHaveText("未找到匹配的审查请求");
  await expect(inbox.getByRole("button", { name: /^打开 / })).toHaveCount(0);
  await search.fill("https://github.com/openai/codex/pull/42");
  await expect(inbox.getByRole("button", { name: "打开 openai/codex #42", exact: true })).toBeVisible();
  await search.fill("#42");
  await expect(inbox.getByRole("button", { name: "打开 #42", exact: true })).toBeVisible();
  await review.getByRole("button", { name: "清除搜索" }).click();
  await expect(search).toHaveValue("");
  expect(events).toEqual([]);
  const selectFolder = async (index: number) => page.evaluate(root => (window as any).__zustandStore.getState().setWorkingDirectory(root), roots[index]);
  const refresh = review.getByRole("button", { name: "刷新", exact: true });
  const alert = inbox.getByRole("alert");
  const retry = alert.getByRole("button", { name: "未能加载全部审查。请重试" });
  await selectFolder(0);
  await expectListResponse("github", 0, 409);
  await expect(alert).toContainText("Workspace folder does not exist.");
  await mkdir(roots[0]);
  await retry.click();
  await expectListResponse("github", 0, 403);
  await expect(alert).toContainText("Workspace folder is not trusted.");
  await addTrustedProject(roots[0]);
  await expect(alert).toContainText("Workspace folder is not trusted.");
  await retry.click();
  await expectListResponse("github", 0, 200);
  await expect(alert).toHaveCount(0);
  await expect(inbox.getByRole("status")).toContainText(/GitHub|Pull Request/);
  await review.getByRole("button", { name: "切换平台（当前：GitHub）" }).click();
  await expectListResponse("gitlab", 0, 200);
  const beforeTabs = events.length;
  for (const [name, empty] of [["待审查", "暂无审查请求"], ["我创建的", "暂无未关闭或最近合并的请求"]]) {
    const tab = tabs.getByRole("tab", { name, exact: true });
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(inbox.getByRole("status")).toContainText(empty);
  }
  expect(events).toHaveLength(beforeTabs);
  await review.getByRole("button", { name: "切换平台（当前：GitLab）" }).click();
  await expectListResponse("github", 0, 200);
  await search.fill("pending review");
  const beforeRefresh = events.length;
  await refresh.click();
  await expect.poll(() => events.length).toBeGreaterThan(beforeRefresh);
  await expectListResponse("github", 0, 200);
  await page.keyboard.press("Escape");
  await expect(review).toBeHidden();
  const beforeHidden = events.length;
  await mkdir(roots[1]);
  await addTrustedProject(roots[1]);
  await selectFolder(1);
  await page.waitForTimeout(350); // A retained, hidden route must not query the new workspace.
  expect(events).toHaveLength(beforeHidden);
  await action.click();
  await expectListResponse("github", 1, 200);
  await expect(search).toHaveValue("pending review");
  await page.keyboard.press("Escape");
  await expect(review).toBeHidden();
  await writeFile(info.outputPath("actions.json"), JSON.stringify({ events, beforeRefresh, beforeHidden }));
});
