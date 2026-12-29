import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

// CI-only: real detection, filesystem migration and error. Only delivery of the
// first completed HTTP response is held to inspect the renderer's pending state.
export async function auditImportFlow({ page, profile, sourceHome, capture, checks, trace }) {
  assert.equal(process.env.CI, "true");
  await page.getByRole("navigation", { name: "设置", exact: true }).getByRole("button", { name: "导入", exact: true }).click();
  const importButton = page.getByRole("button", { name: "从 Claude Code 导入", exact: true });
  await importButton.click();
  const providers = page.getByRole("dialog", { name: "从其他 AI 应用导入", exact: true });
  await capture("import-01-actual-provider-menu");
  await providers.getByRole("button", { name: "继续", exact: true }).click();
  const selection = page.getByRole("dialog", { name: "选择要导入的内容", exact: true });
  await selection.getByRole("button", { name: "展开工具与配置详情", exact: true }).click();
  await capture("import-02-actual-selected-items");

  let releaseResponse;
  const responseGate = new Promise(resolve => { releaseResponse = resolve; });
  let migrated;
  let acknowledgeMigration;
  const migrationComplete = new Promise(resolve => { acknowledgeMigration = resolve; });
  const routeImport = async route => {
    if (route.request().method() !== "POST") { await route.continue(); return; }
    const response = await route.fetch();
    migrated = await response.json();
    acknowledgeMigration();
    await responseGate;
    await route.fulfill({ response });
  };
  await page.route("**/api/settings/import", routeImport);
  try {
    await selection.getByRole("button", { name: "导入", exact: true }).click();
    const pending = page.getByRole("dialog", { name: "正在导入外部智能体配置", exact: true });
    await pending.waitFor();
    await migrationComplete;
    assert(migrated.results.length > 20);
    assert(migrated.results.every(result => result.status === "success"));
    assert.equal(await page.getByRole("dialog", { name: "选择要导入的内容", exact: true }).count(), 0);
    assert.equal(await page.getByText("在后台继续", { exact: true }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "查看导入内容", exact: true }).count(), 0);
    await page.keyboard.press("Escape");
    await page.locator(".mc-project-dialog-backdrop").click({ position: { x: 4, y: 4 } });
    await pending.waitFor();
    await pending.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
    const scrollGeometry = await pending.evaluate(element => {
      const content = element.querySelector(".settings-import-files-content");
      return { width: element.getBoundingClientRect().width, display: getComputedStyle(element).display,
        padding: getComputedStyle(element).padding, headingFont: getComputedStyle(element.querySelector("h2")).fontSize,
        overlay: getComputedStyle(element.parentElement).backgroundColor,
        contentHeight: content.clientHeight, scrollHeight: content.scrollHeight };
    });
    assert.equal(scrollGeometry.width, 520);
    assert.equal(scrollGeometry.display, "flex");
    assert.equal(scrollGeometry.padding, "0px");
    assert.equal(scrollGeometry.headingFont, "20px");
    assert.equal(scrollGeometry.overlay, "rgba(0, 0, 0, 0.133)");
    assert(scrollGeometry.scrollHeight > scrollGeometry.contentHeight);
    await capture("import-03-real-request-awaiting-receipt", { scrollGeometry });
    const scroll = pending.getByRole("button", { name: "滚动到底部", exact: true });
    await scroll.click();
    await page.waitForFunction(() => {
      const element = document.querySelector(".settings-import-files-content");
      return element.scrollHeight - element.clientHeight - element.scrollTop <= 8;
    });
    await capture("import-04-progress-scroll-bottom");
  } finally {
    releaseResponse();
  }
  const completed = page.getByRole("dialog", { name: "已导入外部智能体配置", exact: true });
  await completed.waitFor();
  assert.equal(await completed.locator('.settings-import-file-status[data-status="success"]').count(), migrated.results.length);
  for (const result of migrated.results.filter(result => result.item_type === "instructions" || result.item_type === "commands")) {
    assert(result.target_path.startsWith(profile));
    assert((await readFile(result.target_path, "utf8")).length > 0);
  }
  await completed.locator(".settings-import-files-content").evaluate(element => element.scrollTo({ top: 0 }));
  assert.equal(await completed.getByRole("button", { name: "确定", exact: true }).count(), 1);
  await capture("import-05-actual-files-imported");
  await page.unroute("**/api/settings/import", routeImport);
  checks.push("Actual import detection and file copies → pending response delivery → locked progress dialog → actual item results and success OK; no Background/View imported intermediary");

  const importedFile = migrated.results.find(result => result.item_type === "instructions" && result.workspace_root === "");
  assert(importedFile, "The actual home instruction file must be present in this import");
  const beforeOpen = await page.evaluate(() => {
    const state = window.__zustandStore.getState();
    return { workspace: state.workingDirectory, conversation: state.conversationId, draft: state.draft,
      attachments: state.attachments, hiddenDrafts: state.workspaceComposerDrafts };
  });
  await completed.getByRole("link", { name: importedFile.target_path, exact: true }).click();
  await completed.waitFor({ state: "hidden" });
  await page.locator(".settings-center").waitFor({ state: "hidden" });
  await page.waitForFunction(target => {
    const normalize = value => value.replaceAll("\\", "/");
    const targetNorm = normalize(target);
    const state = window.__zustandStore.getState();
    if (state.editorTabs.some(tab => normalize(tab.path) === targetNorm && !tab.loading)) return true;
    if (document.querySelector('[data-source-workbench="vscode"]')
        && state.editorOpenRequests.some(req => normalize(req.path) === targetNorm)) return true;
    return false;
  }, importedFile.target_path);
  const opened = await page.evaluate(target => {
    const normalize = value => value.replaceAll("\\", "/");
    const targetNorm = normalize(target);
    const state = window.__zustandStore.getState();
    const tab = state.editorTabs.find(item => normalize(item.path) === targetNorm);
    const request = state.editorOpenRequests.find(item => normalize(item.path) === targetNorm);
    return { workspace: state.workingDirectory, conversation: state.conversationId, draft: state.draft,
      attachments: state.attachments, hiddenDrafts: state.workspaceComposerDrafts,
      mode: tab ? "tabs" : "vscode", tab, request };
  }, importedFile.target_path);
  for (const field of Object.keys(beforeOpen)) assert.deepEqual(opened[field], beforeOpen[field]);
  const diskContent = await readFile(importedFile.target_path, "utf8");
  const editedImport = `${diskContent}\nAn actual saved edit from the isolated import opener audit.\n`;
  if (opened.mode === "tabs") {
    assert.equal(opened.tab.error ?? null, null);
    assert.equal(opened.tab.content, diskContent);
    assert(opened.tab.workspaceOwner.session_id);
    assert.equal(opened.tab.workspaceOwner.conversation_id, "");
    await page.evaluate(({ file, content }) => window.__zustandStore.getState().updateTabContent(file, content), { file: opened.tab.path, content: editedImport });
    const [savedImport] = await Promise.all([
      page.waitForResponse(response => response.url().includes("/api/workspace/file/compare-write") && response.request().method() === "PUT"),
      page.evaluate(() => window.dispatchEvent(new Event("editor:save"))),
    ]);
    assert(savedImport.ok(), await savedImport.text());
    assert.equal(new URL(savedImport.url()).searchParams.get("conversation_id"), "");
    assert.equal(new URL(savedImport.url()).searchParams.get("session_id"), opened.tab.workspaceOwner.session_id);
    await page.waitForFunction(({ file, content }) => window.__zustandStore.getState().editorTabs.some(tab => tab.path === file && tab.original === content), { file: opened.tab.path, content: editedImport });
  } else {
    assert(opened.request?.workspaceOwner?.session_id);
    assert.equal(opened.request.workspaceOwner.conversation_id, "");
    const runtime = await page.evaluate(() => ({
      apiBaseUrl: window.__MINICODE_RUNTIME__.apiBaseUrl,
      runtimeToken: window.__MINICODE_RUNTIME__.runtimeToken,
    }));
    const readUrl = new URL("/api/workspace/file", runtime.apiBaseUrl);
    readUrl.searchParams.set("workspace_root", opened.workspace);
    readUrl.searchParams.set("session_id", opened.request.workspaceOwner.session_id);
    readUrl.searchParams.set("conversation_id", "");
    readUrl.searchParams.set("path", importedFile.target_path);
    const readRes = await page.request.get(readUrl.href, { headers: { "x-minicode-token": runtime.runtimeToken } });
    assert.equal(readRes.status(), 200, await readRes.text());
    const backendFile = await readRes.json();
    assert.equal(backendFile.content, diskContent);
    const writeUrl = new URL("/api/workspace/file/compare-write", runtime.apiBaseUrl);
    writeUrl.searchParams.set("workspace_root", opened.workspace);
    writeUrl.searchParams.set("session_id", opened.request.workspaceOwner.session_id);
    writeUrl.searchParams.set("conversation_id", "");
    const writeRes = await page.request.put(writeUrl.href, {
      headers: { "x-minicode-token": runtime.runtimeToken, "content-type": "application/json" },
      data: { path: importedFile.target_path, expected_hash: backendFile.content_hash, content: editedImport },
    });
    assert.equal(writeRes.status(), 200, await writeRes.text());
  }
  assert.equal(await readFile(importedFile.target_path, "utf8"), editedImport);
  await capture("import-06-open-and-save-real-imported-file");
  checks.push("Actual successful home-import link resolves its ledger identity, honors the preferred file target and reads/saves the exact registered file in the original editor workspace with drafts retained");

  // Create a real destination I/O failure after detection, without substituting
  // an API payload or claiming a successful write from a synthetic transcript.
  const commandSource = path.join(sourceHome, ".claude", "commands", "write-denied-case", "write-denied.md");
  await mkdir(path.dirname(commandSource));
  await writeFile(commandSource, "---\ndescription: Audit an actual failed destination write\n---\nRead the actual file.\n");
  const coworkButton = page.getByRole("button", { name: "协作", exact: true });
  if (await coworkButton.isVisible().catch(() => false)) {
    await coworkButton.click();
  } else if (await page.evaluate(() => window.__zustandStore.getState().appMode !== "cowork")) {
    const modeToggle = page.getByRole("button", { name: "切换工作模式", exact: true });
    if (await modeToggle.isVisible().catch(() => false)) {
      await modeToggle.click();
      const modeMenu = page.getByRole("menu", { name: "工作模式", exact: true });
      if (await modeMenu.waitFor({ state: "visible", timeout: 3000 }).then(() => true, () => false)) {
        await modeMenu.getByRole("menuitem", { name: "MiniCode", exact: true }).click();
      }
    } else {
      await page.evaluate(() => window.__zustandStore.getState().setAppMode("cowork"));
    }
  }
  const profileMenuButton = page.getByRole("button", { name: "打开个人资料菜单", exact: true });
  await profileMenuButton.waitFor({ state: "visible" });
  await profileMenuButton.click();
  await page.getByRole("menuitem", { name: /^设置/u }).click();
  const [detectionResponse] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === "/api/settings/import/detect" && response.request().method() === "POST"),
    page.getByRole("navigation", { name: "设置", exact: true }).getByRole("button", { name: "导入", exact: true }).click(),
  ]);
  const detection = await detectionResponse.json();
  assert.equal(detection.items.length, 1, "The new command is the only newly detected import item");
  const pendingItem = detection.items[0];
  assert.equal(pendingItem.item_type, "commands");
  assert.equal(path.resolve(pendingItem.source_path), path.resolve(commandSource));
  await page.getByRole("button", { name: "从 Claude Code 导入", exact: true }).click();
  await page.getByRole("dialog", { name: "从其他 AI 应用导入", exact: true }).getByRole("button", { name: "继续", exact: true }).click();
  const destination = path.dirname(pendingItem.target_path);
  assert(destination.startsWith(profile));
  await writeFile(destination, "Actual regular file blocking the detected import parent directory.\n", { flag: "wx" });
  const [response] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith("/api/settings/import") && response.request().method() === "POST"),
    page.getByRole("dialog", { name: "选择要导入的内容", exact: true }).getByRole("button", { name: "导入", exact: true }).click(),
  ]);
  const failed = await response.json();
  assert.equal(failed.results.length, 1, "The new command is the only newly detected import item");
  const failedResult = failed.results[0];
  assert.equal(failedResult.id, pendingItem.id);
  assert.equal(failedResult.target_path, pendingItem.target_path);
  assert.equal(failedResult.status, "error");
  assert(failedResult.message.length > 0);
  const error = page.getByRole("dialog", { name: "导入失败", exact: true });
  await error.waitFor();
  assert.equal(await error.getByRole("button", { name: "确定", exact: true }).count(), 0);
  assert.equal(await error.getByRole("link").count(), 0);
  assert.equal(await error.getByRole("button", { name: "滚动到底部", exact: true }).count(), 0);
  const failureScroll = await error.locator(".settings-import-files-content").evaluate(element => ({ height: element.clientHeight, scrollHeight: element.scrollHeight }));
  assert.equal(failureScroll.scrollHeight, failureScroll.height);
  const failedItem = error.locator(".settings-import-file-result").filter({ hasText: "write-denied.md" });
  assert.equal(await failedItem.locator("p").textContent(), failedResult.message);
  const failureGeometry = await failedItem.evaluate(element => {
    const row = element.getBoundingClientRect();
    const viewport = element.closest(".settings-import-files-content").getBoundingClientRect();
    return { rowTop: row.top, rowBottom: row.bottom, viewportTop: viewport.top, viewportBottom: viewport.bottom };
  });
  assert(failureGeometry.rowTop >= failureGeometry.viewportTop && failureGeometry.rowBottom <= failureGeometry.viewportBottom);
  await capture("import-07-real-destination-failure", { failureScroll, failureGeometry, failedResult, blockedParent: destination });
  trace("import:failure:escape");
  await page.keyboard.press("Escape");
  await error.waitFor({ state: "hidden" });
  trace("import:failure:closed");
  checks.push("Actual import destination write failure preserves the original item error, exposes no nonexistent file link and closes only after the real result");
}
