import { expect } from "@playwright/test";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "./fixtures/desktop-session";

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
    const action = page.getByRole("navigation", { name: "工作区导航" }).getByRole("button", { name: "代码审查", exact: true });
    const review = page.getByRole("region", { name: "代码审查工作区" });
    await action.click();
    await expect(review).toBeVisible();
    await expect(review).toBeFocused();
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
    await review.getByRole("button", { name: "关闭", exact: true }).click();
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
  const chooseFolder = async (folder: string) => {
    // Provide a deterministic, isolated selection to the real desktop trust handler.
    await app.evaluate(({ dialog }, directory) => {
      dialog.showOpenDialog = (async (_win, options) => options?.properties?.includes("openDirectory")
        ? { canceled: false, filePaths: [directory] } : { canceled: true, filePaths: [] }) as typeof dialog.showOpenDialog;
    }, folder);
    expect(await page.evaluate(() => (window as any).__MINICODE_RUNTIME__.desktop.pickWorkspaceDirectory())).toBe(folder);
  };
  await page.evaluate(() => {
    const state = (window as any).__zustandStore.getState();
    state.setAppMode("cowork");
    state.setLeftSidebarWidth(260);
    state.setWorkingDirectory("");
  });
  const action = page.getByRole("navigation", { name: "工作区导航" }).getByRole("button", { name: "代码审查", exact: true });
  const review = page.getByRole("region", { name: "代码审查工作区" });
  const list = review.getByRole("listbox");
  const input = review.getByRole("textbox", { name: "输入 GitHub PR 或 GitLab MR 链接" });
  const filter = review.getByRole("searchbox", { name: "筛选 Pull Requests" });
  const events: { path: string; folder: number; state: string | null; status: number }[] = [];
  page.on("response", response => {
    const url = new URL(response.url());
    if (!/^\/api\/workspace\/(github\/prs|gitlab\/mrs)$/.test(url.pathname)) return;
    events.push({ path: url.pathname, folder: roots.indexOf(url.searchParams.get("workspace_root") || ""),
      state: url.searchParams.get("state"), status: response.status() });
  });
  await action.click();
  await expect(list).toContainText("请先选择或打开一个工作区目录");
  await input.fill("not a PR");
  await review.getByRole("button", { name: "打开", exact: true }).click();
  await expect(page.getByText("请输入有效的 GitHub PR 链接、GitLab MR 链接或编号。")).toBeVisible();
  expect(events).toEqual([]);
  const selectFolder = async (index: number) => page.evaluate(root => (window as any).__zustandStore.getState().setWorkingDirectory(root), roots[index]);
  const retry = review.getByRole("button", { name: "刷新" });
  const alert = list.getByRole("alert");
  await selectFolder(0);
  await expect.poll(() => events.at(-1)).toEqual({ path: "/api/workspace/github/prs", folder: 0, state: "open", status: 409 });
  await expect(alert).toContainText("Workspace folder does not exist.");
  await mkdir(roots[0]);
  await retry.click();
  await expect.poll(() => events.at(-1)).toEqual({ path: "/api/workspace/github/prs", folder: 0, state: "open", status: 403 });
  await expect(alert).toContainText("Workspace folder is not trusted.");
  await chooseFolder(roots[0]);
  await retry.click();
  await expect.poll(() => events.at(-1)).toEqual({ path: "/api/workspace/github/prs", folder: 0, state: "open", status: 200 });
  await expect(alert).toHaveCount(0);
  await expect(list).toContainText(/GitHub|Pull Request/);
  await review.getByRole("tab", { name: "GitLab (Beta)" }).click();
  await expect.poll(() => events.at(-1)).toEqual({ path: "/api/workspace/gitlab/mrs", folder: 0, state: "open", status: 200 });
  for (const [name, state] of [["已关闭", "closed"], ["已合并", "merged"], ["全部", "all"], ["开放", "open"]]) {
    const tab = review.getByRole("tab", { name, exact: true });
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect.poll(() => events.at(-1)).toEqual({ path: "/api/workspace/gitlab/mrs", folder: 0, state, status: 200 });
  }
  await review.getByRole("tab", { name: "GitHub", exact: true }).click();
  await expect.poll(() => events.at(-1)?.path).toBe("/api/workspace/github/prs");
  await filter.fill("pending review");
  const beforeRefresh = events.length;
  await retry.click();
  await expect.poll(() => events.length).toBeGreaterThan(beforeRefresh);
  await review.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(review).toBeHidden();
  const beforeHidden = events.length;
  await mkdir(roots[1]);
  await chooseFolder(roots[1]);
  await selectFolder(1);
  await page.waitForTimeout(350); // A retained, hidden route must not query the new workspace.
  expect(events).toHaveLength(beforeHidden);
  await action.click();
  await expect.poll(() => events.at(-1)).toEqual({ path: "/api/workspace/github/prs", folder: 1, state: "open", status: 200 });
  await expect(filter).toHaveValue("pending review");
  await page.keyboard.press("Escape");
  await expect(review).toBeHidden();
  await writeFile(info.outputPath("actions.json"), JSON.stringify({ events, beforeRefresh, beforeHidden }));
});
