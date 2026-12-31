import { expect, type ElectronApplication, type Page } from "@playwright/test";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "./fixtures/desktop-session";

async function openBrowserSettings(page: Page) {
  page.on("dialog", dialog => { if (dialog.type() !== "beforeunload") void dialog.dismiss(); });
  await page.keyboard.press("ControlOrMeta+,");
  await page.locator('button[data-settings-panel="browser"]').click();
  return page.locator(".settings-browser-settings");
}

test("an empty contact settings page checks storage once and notices revocation on the next visit", async ({ desktop: { app, page } }) => {
  const settings = await openBrowserSettings(page);
  const contacts = settings.getByRole("button", { name: /^管理\s*联系信息$/ });
  const passwords = settings.getByRole("button", { name: /^管理\s*密码管理器$/ });
  const back = page.locator(".settings-panel-toolbar nav").getByRole("button", { name: "浏览器", exact: true });
  const unavailable = page.getByText("操作系统安全存储不可用，无法管理浏览器个人数据。");
  await expect(contacts).toBeVisible();
  // A fresh isolated profile, with only the OS availability probe replaced.
  const probe = await app.evaluateHandle(({ safeStorage }) => {
    const original = safeStorage.isEncryptionAvailable;
    const state = { calls: 0, allowed: true, restore() { safeStorage.isEncryptionAvailable = original; } };
    safeStorage.isEncryptionAvailable = () => { state.calls++; return state.allowed; };
    return state;
  });
  try {
    await contacts.click();
    await expect(page.getByText("尚未保存地址")).toBeVisible();
    expect(await probe.evaluate(state => state.calls)).toBe(1);
    await back.click();
    await probe.evaluate(state => { state.allowed = false; });
    await contacts.click();
    await expect(unavailable).toBeVisible();
    await expect(page.getByRole("switch", { name: "保存并填写地址" })).toHaveCount(0);
    expect(await probe.evaluate(state => state.calls)).toBe(2);
    await back.click();
    await passwords.click();
    await expect(unavailable).toBeVisible();
    expect(await probe.evaluate(state => state.calls)).toBe(3);
    await back.click();
    await probe.evaluate(state => { state.allowed = true; });
    await passwords.click();
    await expect(page.getByText("暂未保存任何密码")).toBeVisible();
    await expect(page.getByRole("switch", { name: "自动填充密码" })).toBeChecked();
    expect(await probe.evaluate(state => state.calls)).toBe(4);
  } finally {
    await probe.evaluate(state => state.restore());
    await probe.dispose();
  }
});

test("autofill controls honor an isolated keychain, undo, revocation and restart", async ({ desktop }) => {
  test.skip(process.platform !== "darwin", "Requires the disposable macOS test keychain");
  test.setTimeout(90_000);
  const { app, page, profile } = desktop;
  const settings = await openBrowserSettings(page);
  const toolbar = page.locator(".settings-panel-toolbar");
  const back = toolbar.getByRole("button", { name: "浏览器", exact: true });
  const panel = page.locator(".settings-browser-personal-data");
  const actions = panel.getByRole("button", { name: /^密码操作/ });
  const probe = await app.evaluateHandle(({ app, safeStorage }, profile) => {
    if (!app.commandLine.hasSwitch("use-mock-keychain") || app.getPath("userData") !== profile
      || app.commandLine.getSwitchValue("user-data-dir") !== profile) throw new Error("Expected disposable keychain and profile");
    const original = safeStorage.isEncryptionAvailable;
    const state = { calls: 0, allowed: true, restore() { safeStorage.isEncryptionAvailable = original; } };
    safeStorage.isEncryptionAvailable = () => { state.calls++; return state.allowed && original.call(safeStorage); };
    return state;
  }, profile);
  try {
    await settings.getByRole("button", { name: /^管理\s*密码管理器$/ }).click();
    await panel.getByRole("button", { name: "添加", exact: true }).click();
    const add = page.getByRole("dialog", { name: "添加密码" });
    await add.getByLabel("网站", { exact: true }).fill("https://fixture.invalid");
    await add.getByLabel("用户名", { exact: true }).fill("test-only");
    await add.getByLabel("密码", { exact: true }).fill("not-a-real-credential");
    await add.getByRole("button", { name: "保存", exact: true }).click();
    const row = panel.getByRole("button", { name: "fixture.invalid test-only" });
    await row.click();
    const detail = page.getByRole("dialog", { name: "密码详情" });
    const password = detail.getByLabel("密码", { exact: true });
    await expect(password).toHaveAttribute("type", "password");
    await detail.getByRole("button", { name: "显示密码" }).click();
    await expect(password).toHaveAttribute("type", "text");
    await detail.getByRole("button", { name: "隐藏密码" }).click();
    await expect(password).toHaveAttribute("type", "password");
    await detail.getByRole("button", { name: "编辑" }).click();
    const edit = page.getByRole("dialog", { name: "编辑密码" });
    await edit.getByLabel("用户名", { exact: true }).fill("updated-test-only");
    await edit.getByRole("button", { name: "保存", exact: true }).click();
    await expect(detail.getByText("updated-test-only")).toBeVisible();
    await page.keyboard.press("Escape");
    await actions.click();
    await page.getByRole("menuitem", { name: "删除", exact: true }).click();
    await expect(panel.getByText("暂未保存任何密码")).toBeVisible();
    await panel.getByRole("button", { name: "撤销", exact: true }).click();
    const updated = panel.getByRole("button", { name: "fixture.invalid updated-test-only" });
    await expect(updated).toBeVisible();
    const toggle = panel.getByRole("switch", { name: "自动填充密码" });
    await probe.evaluate(state => { state.calls = 0; });
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    expect(await probe.evaluate(state => state.calls)).toBe(1);
    await probe.evaluate(state => { state.allowed = false; });
    await updated.click();
    await expect(panel.getByRole("alert")).toContainText("操作系统安全存储不可用");
    await expect(panel).not.toContainText("updated-test-only");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await probe.evaluate(state => state.calls)).toBe(2);
    await back.click();
    await probe.evaluate(state => { state.allowed = true; state.calls = 0; });
    await settings.getByRole("button", { name: /^管理\s*联系信息$/ }).click();
    const addresses = panel.getByRole("switch", { name: "保存并填写地址" });
    await addresses.click();
    await expect(addresses).not.toBeChecked();
    expect(await probe.evaluate(state => state.calls)).toBe(2);
    await back.click();
  } finally {
    await probe.evaluate(state => state.restore());
    await probe.dispose();
  }
  const encrypted = await readFile(path.join(profile, "browser-personal-data.enc"), "utf8");
  expect(encrypted).not.toContain("not-a-real-credential");
  expect(encrypted).not.toContain("updated-test-only");
  const after = await desktop.restart();
  const restored = await openBrowserSettings(after);
  await restored.getByRole("button", { name: /^管理\s*密码管理器$/ }).click();
  await expect(after.getByRole("switch", { name: "自动填充密码" })).not.toBeChecked();
  await expect(after.getByRole("button", { name: "fixture.invalid updated-test-only" })).toBeVisible();
  await after.keyboard.press("Escape");
  await restored.getByRole("button", { name: /^管理\s*联系信息$/ }).click();
  await expect(after.getByRole("switch", { name: "保存并填写地址" })).not.toBeChecked();
});

test("contact row actions follow their trigger through keyboard edits, cancellation and deletion", async ({ desktop: { page } }) => {
  test.skip(process.platform !== "darwin", "Requires the disposable macOS test keychain");
  const settings = await openBrowserSettings(page);
  const panel = page.locator(".settings-browser-personal-data");
  await settings.getByRole("button", { name: /^管理\s*联系信息$/ }).click();
  await panel.getByRole("button", { name: "添加", exact: true }).click();
  const add = page.getByRole("dialog", { name: "添加地址" });
  await add.getByLabel("姓名", { exact: true }).fill("Disposable contact");
  await add.getByRole("button", { name: "保存", exact: true }).click();
  const trigger = panel.getByRole("button", { name: "联系信息操作：Disposable contact" });
  const edit = page.getByRole("menuitem", { name: "编辑", exact: true });
  const remove = page.getByRole("menuitem", { name: "删除", exact: true });
  await trigger.click();
  await expect(edit).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await trigger.click();
  await expect(edit).toBeHidden();
  await trigger.press("Enter");
  await expect(edit).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await trigger.press("Space");
  await expect(edit).toBeFocused();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "编辑地址" });
  await dialog.getByLabel("姓名", { exact: true }).fill("Edited contact");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  const edited = panel.getByRole("button", { name: "联系信息操作：Edited contact" });
  await edited.click();
  await remove.click();
  const confirm = page.getByRole("dialog", { name: "删除地址" });
  await confirm.getByRole("button", { name: "取消" }).click();
  await expect(edited).toBeFocused();
  await edited.click();
  await remove.click();
  await confirm.getByRole("button", { name: "删除" }).click();
  await expect(panel.getByText("尚未保存地址")).toBeVisible();
  await expect(edited).toHaveCount(0);
});

test("download folder survives a cancelled picker and restart, then resets independently of the prompt", async ({ desktop }) => {
  test.setTimeout(90_000);
  const folder = path.join(desktop.profile, "Test Downloads");
  const file = path.join(desktop.profile, "browser-settings.json");
  const loadSettings = async () => JSON.parse(await readFile(file, "utf8"));
  await mkdir(folder);
  const settings = await openBrowserSettings(desktop.page);
  const choose = settings.getByRole("button", { name: "更改", exact: true });
  const prompt = settings.getByRole("switch", { name: "下载前询问保存位置" });
  await expect(prompt).not.toBeChecked();
  await expect(settings.getByText("系统下载文件夹")).toBeVisible();
  const original = await desktop.app.evaluateHandle(({ dialog }) => dialog.showOpenDialog);
  try {
    // Keep the production preload, IPC, manager and persistence path. Only replace the native chooser.
    await desktop.app.evaluate(({ dialog }, directory) => {
      let selected = false;
      dialog.showOpenDialog = async (...args: any[]) => {
        if (!args.at(-1)?.properties?.includes("openDirectory")) throw new Error("Unexpected file picker");
        if (selected) return { canceled: true, filePaths: [] };
        selected = true;
        return { canceled: false, filePaths: [directory] };
      };
    }, folder);
    await choose.click();
    await expect(settings.getByText(folder)).toBeVisible();
    await expect.poll(loadSettings).toMatchObject({ downloadDirectory: folder });
    await choose.click();
    await expect(choose).toBeEnabled();
    await prompt.click();
    await expect(prompt).toBeChecked();
    await expect(settings.getByText(folder)).toBeVisible();
    await expect(settings.getByRole("alert")).toHaveCount(0);
    await expect.poll(loadSettings).toMatchObject({ downloadDirectory: folder, promptForDownloadLocation: true });
  } finally {
    await desktop.app.evaluate(({ dialog }, showOpenDialog) => { dialog.showOpenDialog = showOpenDialog; }, original);
    await original.dispose();
  }

  const restored = await openBrowserSettings(await desktop.restart());
  await expect(restored.getByText(folder)).toBeVisible();
  await expect(restored.getByRole("switch", { name: "下载前询问保存位置" })).toBeChecked();
  await restored.getByRole("button", { name: "重置", exact: true }).click();
  await expect(restored.getByText("系统下载文件夹")).toBeVisible();
  await expect(restored.getByRole("button", { name: "重置", exact: true })).toHaveCount(0);
  await expect.poll(loadSettings).toMatchObject({ downloadDirectory: null, promptForDownloadLocation: true });
});

test("browser settings search reveals and focuses general and download controls", async ({ desktop: { page } }) => {
  await page.keyboard.press("ControlOrMeta+,");
  const sidebar = page.locator(".settings-workspace-sidebar");
  for (const [input, anchor] of [
    ["显示完整 URL", "browser-show-full-url"],
    ["浏览数据", "browser-browsing-data"],
    ["批注截图", "browser-annotation-screenshots"],
    ["下载位置", "browser-download-location"],
    ["下载前询问保存位置", "browser-prompt-for-download-location"],
    ["下载历史记录", "browser-download-history"],
  ]) {
    await sidebar.getByRole("searchbox").fill(input);
    await sidebar.locator(".settings-search-result").filter({ hasText: input }).first().click();
    const target = page.locator("#" + anchor);
    await expect(target).toBeFocused();
    await expect(target).toBeInViewport();
  }
  await page.keyboard.press("Tab");
  const manage = page.getByRole("button", { name: "管理下载历史记录" });
  await expect(manage).toBeFocused();
  await manage.press("Enter");
  await expect(page.locator(".settings-browser-download-history")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(manage).toBeVisible();
});

test("settings search can launch import and stops offering it when the policy is revoked", async ({ desktop: { page, profile } }) => {
  await page.keyboard.press("ControlOrMeta+,");
  const sidebar = page.locator(".settings-workspace-sidebar");
  const result = sidebar.locator(".settings-search-result").filter({ hasText: "导入…" });
  await sidebar.getByRole("searchbox").fill("导入…");
  await result.click();
  const trigger = page.locator("#browser-import-profile");
  await expect(trigger).toBeFocused();
  // Revoke before pressing the trigger, so the dialog must not enumerate profiles.
  const policy = path.join(profile, "requirements.toml");
  await writeFile(policy, "in_app_browser.allow_external_browser_settings_import = false\n", { flag: "wx" });
  try {
    await trigger.press("Enter");
    const dialog = page.getByRole("dialog", { name: "从浏览器导入" });
    await expect(dialog.getByRole("alert")).toContainText("管理员策略");
    await dialog.getByRole("button", { name: "取消" }).click();
    await expect(dialog).toBeHidden();
    await expect(trigger).toHaveCount(0);
    await sidebar.getByRole("searchbox").fill("导入…");
    await expect(result).toHaveCount(0);
  } finally {
    await unlink(policy);
  }
});

test("annotation screenshots menu supports cancellation, keyboard selection and restart", async ({ desktop }) => {
  const settings = await openBrowserSettings(desktop.page);
  const trigger = settings.getByRole("button", { name: /^批注截图/ });
  const item = desktop.page.getByRole("menuitem", { name: "仅限拖拽选中区域" });
  await expect(trigger).toHaveText("始终包含");
  await trigger.click();
  await expect(item).toBeVisible();
  await desktop.page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveText("始终包含");
  await trigger.press("ArrowDown");
  await expect(desktop.page.getByRole("menuitem", { name: "始终包含" })).toBeFocused();
  await desktop.page.keyboard.press("End");
  await expect(item).toBeFocused();
  await item.press("Enter");
  await expect(trigger).toHaveText("仅限拖拽选中区域");
  await expect(trigger).toBeFocused();
  const restored = await openBrowserSettings(await desktop.restart());
  await expect(restored.getByRole("button", { name: /^批注截图/ })).toHaveText("仅限拖拽选中区域");
});

test("link destinations, local URLs, address display and the external shortcut persist independently", async ({ desktop }) => {
  test.setTimeout(90_000);
  const page = desktop.page;
  const file = path.join(desktop.profile, "desktop-preferences.json");
  const readPreferences = async () => JSON.parse(await readFile(file, "utf8"));
  const settings = await openBrowserSettings(page);
  const manage = settings.getByRole("button", { name: /^网页 URL 和链接打开位置/ });
  const local = settings.getByRole("button", { name: /^本地 URL 打开位置/ });
  const showFull = settings.getByRole("switch", { name: "显示完整 URL" });
  await expect(local).toHaveText("MiniCode");
  await expect(showFull).not.toBeChecked();
  await manage.click();
  const child = page.getByRole("region", { name: "Link open destinations" });
  const web = child.getByRole("button", { name: /^Default/ });
  await expect(web).toHaveText("默认浏览器");
  await web.click();
  await expect(page.getByRole("menuitem")).toHaveText(["MiniCode", "默认浏览器"]);
  await page.keyboard.press("Escape");
  await expect(web).toBeFocused();
  await expect(web).toHaveText("默认浏览器");
  await web.press("ArrowDown");
  await page.keyboard.press("Home");
  await expect(page.getByRole("menuitem", { name: "MiniCode" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(web).toHaveText("MiniCode");
  await expect.poll(readPreferences).toMatchObject({ urlOpenTarget: "in-app-browser" });
  await page.keyboard.press("Escape");
  await expect(manage).toBeVisible();
  await local.click();
  await page.getByRole("menuitem", { name: "默认浏览器" }).click();
  await expect(local).toHaveText("默认浏览器");
  await showFull.click();
  await expect(showFull).toBeChecked();
  const sidebar = page.locator(".settings-workspace-sidebar");
  const search = sidebar.getByRole("searchbox");
  await search.fill("网页 URL 和链接打开位置");
  await sidebar.locator(".settings-search-result").filter({ hasText: "网页 URL 和链接打开位置" }).click();
  // 49173 CBcf.sA passes openLinks.id to T0yn.I in the breadcrumb.
  const breadcrumb = page.getByRole("navigation", { name: "面包屑导航" });
  const current = breadcrumb.locator('[aria-current="page"] #browser-default-link-target');
  await expect(current).toBeFocused();
  await expect(current).toHaveText("Link open destinations");
  await expect(current).toHaveAttribute("data-settings-search-entry", "browser-default-link-target");
  await expect(child.getByRole("heading", { name: "Link open destinations", level: 1 })).toBeVisible();
  await expect(web).toHaveText("MiniCode");
  await web.click();
  await page.keyboard.press("Escape");
  await expect(web).toBeFocused();
  await search.press("ArrowDown");
  await search.press("Enter");
  await expect(current).toBeFocused();
  await breadcrumb.getByRole("button", { name: "浏览器" }).click();
  await expect(local).toHaveText("默认浏览器");
  await search.fill("在默认浏览器中打开网页链接");
  await sidebar.locator(".settings-search-result").filter({ hasText: "在默认浏览器中打开网页链接" }).click();
  const shortcut = page.locator("#keyboard-shortcut-external-browser-link");
  await expect(shortcut).toBeFocused();
  await shortcut.getByRole("button").click();
  await page.getByRole("menuitemradio", { name: /^(⌥|Alt)\+单击$/ }).click();
  await expect.poll(readPreferences).toMatchObject({
    urlOpenTarget: "in-app-browser", localUrlOpenTarget: "external-browser",
    showFullUrl: true, externalBrowserLinkShortcut: "alt",
  });

  const reopened = await desktop.restart();
  const restored = await openBrowserSettings(reopened);
  await expect(restored.getByRole("button", { name: /^本地 URL 打开位置/ })).toHaveText("默认浏览器");
  await expect(restored.getByRole("switch", { name: "显示完整 URL" })).toBeChecked();
  await restored.getByRole("button", { name: /^网页 URL 和链接打开位置/ }).click();
  await expect(reopened.locator("#browser-web-default button")).toHaveText("MiniCode");
  await reopened.locator(".settings-panel-toolbar").getByRole("button", { name: "返回", exact: true }).click();
  await expect(restored).toBeVisible();
  await reopened.locator('button[data-settings-panel="shortcuts"]').click();
  await expect(reopened.locator("#keyboard-shortcut-external-browser-link button")).toHaveText(/^(⌥|Alt)\+单击$/);
});

test("settings search focuses the current browser breadcrumb and site history follows intermediate choices", async ({ desktop: { page } }) => {
  await page.keyboard.press("ControlOrMeta+,");
  const sidebar = page.locator(".settings-workspace-sidebar");
  const toolbar = page.locator(".settings-panel-toolbar");
  for (const [input, anchor] of [
    ["密码管理器", "browser-password-manager"],
    ["联系信息", "browser-contact-info"],
    ["扩展程序管理器", "browser-extension-manager"],
    ["书签", "browser-bookmarks"],
    ["网页 URL 和链接打开位置", "browser-default-link-target"],
    ["网站设置", "browser-site-settings"],
  ]) {
    await sidebar.getByRole("searchbox").fill(input);
    await sidebar.locator(".settings-search-result").filter({ hasText: input }).first().click();
    const target = toolbar.locator('[aria-current="page"] #' + anchor);
    await expect(target).toBeFocused();
    await expect(target).toBeInViewport();
    await expect(target).toHaveAttribute("data-settings-search-entry", anchor);
    await expect(page.locator("#" + anchor)).toHaveCount(1);
  }
  const forward = toolbar.getByRole("button", { name: "前进", exact: true });
  const current = toolbar.locator('[aria-current="page"]');
  await page.getByRole("button", { name: /^摄像头 / }).click();
  await expect(current).toHaveText("摄像头");
  await expect(forward).toBeDisabled();
  await toolbar.getByRole("button", { name: "网站设置" }).click();
  await expect(current).toHaveText("网站设置");
  await forward.click();
  await expect(current).toHaveText("摄像头");
  await page.keyboard.press("Escape");
  await expect(current).toHaveText("网站设置");
  await page.getByRole("button", { name: /^麦克风 / }).click();
  await expect(forward).toBeDisabled();
  await toolbar.getByRole("button", { name: "返回", exact: true }).click();
  await toolbar.getByRole("button", { name: "返回", exact: true }).click();
  await expect(page.getByRole("button", { name: "管理网站设置" })).toBeVisible();
});

test("browser site category search and deep links open the correct policy without changing it", async ({ desktop: { page } }) => {
  test.setTimeout(90_000);
  const policy = () => page.evaluate(() => (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.getSitePolicy());
  const before = await policy();
  await page.keyboard.press("ControlOrMeta+,");
  const sidebar = page.locator(".settings-workspace-sidebar");
  const toolbar = page.locator(".settings-panel-toolbar");
  const current = toolbar.locator('[aria-current="page"]');
  const pane = page.locator(".settings-browser-personal-data");
  const search = async (label: string) => {
    await sidebar.getByRole("searchbox").fill(label);
    await sidebar.locator(".settings-search-result").filter({
      has: page.locator(".settings-search-result-panel", { hasText: /^浏览器$/ }),
    }).getByText(label, { exact: true }).click({ timeout: 4_000 });
    await expect(current).toHaveText(label);
  };
  for (const label of [
    "摄像头", "麦克风", "位置", "剪贴板", "本地网络", "设备上的应用", "干扰性广告", "自动下载", "后台同步", "第三方 Cookie",
    "嵌入内容", "图像", "JavaScript", "通知", "弹出式窗口和重定向", "协议处理程序", "受保护内容 ID", "声音", "USB 设备",
  ]) {
    await search(label);
    await expect(toolbar.getByRole("button", { name: "网站设置" })).toBeVisible();
    await expect(pane.getByText("默认行为", { exact: true })).toBeVisible();
  }
  await search("网站设置");
  await expect(toolbar.locator("#browser-site-settings")).toBeFocused();
  await expect(toolbar.getByRole("button", { name: "前进", exact: true })).toBeEnabled();
  const open = async (suffix: string, title: string) => {
    expect(await page.evaluate(suffix => (window as any).__MINICODE_RUNTIME__.desktop.openDeepLink(
      "minicode://settings/browser-use/site-settings" + suffix), suffix)).toBe(true);
    await expect(current).toHaveText(title);
  };
  await open("/third-party-cookies", "第三方 Cookie");
  await open("/protocol-handlers", "协议处理程序");
  await open("/geolocation", "位置");
  await open("/automaticDownloads", "自动下载");
  await open("/clipboard", "剪贴板");
  await open("/camera?site=" + encodeURIComponent("https://fixture.invalid:7443/a?b=1"), "https://fixture.invalid:7443");
  await expect(pane.getByRole("button", { name: "重置权限" })).toBeVisible();
  await toolbar.getByRole("button", { name: "返回", exact: true }).click();
  await expect(current).toHaveText("网站设置");
  await toolbar.getByRole("button", { name: "前进", exact: true }).click();
  await expect(current).toHaveText("https://fixture.invalid:7443");
  await open("?site=" + encodeURIComponent("file:///example"), "网站设置");
  await open("#browser-site-usb-devices", "USB 设备");
  await open("", "网站设置");
  await toolbar.getByRole("button", { name: "浏览器", exact: true }).click();
  await page.getByRole("button", { name: "管理网站设置" }).click();
  await expect(toolbar.getByRole("button", { name: "前进", exact: true })).toBeDisabled();
  expect(await policy()).toEqual(before);
});

test("browser permission search and deep links focus each matching row without changing access", async ({ desktop: { page } }) => {
  const settings = await openBrowserSettings(page);
  const sidebar = page.locator(".settings-workspace-sidebar");
  const policy = () => page.evaluate(async () =>
    (await (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.getSettings({ url: "" })).browserUse);
  const before = await policy();
  await settings.getByRole("button", { name: "管理网站设置" }).click();
  for (const [label, id] of [
    ["历史记录", "browser-history-access"],
    ["默认使用网站工具", "browser-site-tools"],
    ["网站权限", "browser-website-permissions"],
    ["启用完整 CDP 访问权限", "browser-full-cdp"],
  ]) {
    await sidebar.getByRole("searchbox").fill(label);
    await sidebar.locator(".settings-search-result").filter({
      has: page.locator(".settings-search-result-panel", { hasText: /^浏览器$/ }),
    }).getByText(label, { exact: true }).click();
    const row = settings.locator("#" + id);
    await expect(row).toBeFocused();
    await expect(row).toBeInViewport();
    await page.keyboard.press("Tab");
    await expect(row.getByRole("button").or(row.getByRole("switch"))).toBeFocused();
    if (id === "browser-history-access" || id === "browser-website-permissions") {
      await page.keyboard.press("Enter");
      const overlay = page.getByRole(id === "browser-history-access" ? "listbox" : "dialog");
      await expect(overlay).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(overlay).toBeHidden();
    }
    expect(await page.evaluate(id => (window as any).__MINICODE_RUNTIME__.desktop.openDeepLink(
      "minicode://settings/browser-use#" + id), id)).toBe(true);
    await expect(row).toBeFocused();
  }
  expect(await policy()).toEqual(before);
});

test("website permission columns page together and restore a blocked site's preferences on restart", async ({ desktop }) => {
  test.setTimeout(90_000);
  const { app, page } = desktop;
  const origin = "https://blocked.example.test";
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1360, 960));
  await page.evaluate(async origin => {
    await (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.setSettings({
      browserUse: { operation: "site", origin, values: { origin: "allow", download: "block" } },
    });
  }, origin);
  const permissions = async (page: Page) => (await openBrowserSettings(page)).getByRole("table", { name: "网站权限" });
  const table = await permissions(page);
  const site = table.getByRole("row").filter({ hasText: origin });
  const next = table.getByRole("button", { name: "下一组权限" });
  const back = table.getByRole("button", { name: "上一组权限" });
  const siteName = site.getByRole("rowheader");
  await expect(table).toHaveAttribute("data-page-size", "3");
  await table.evaluate(table => table.scrollIntoView({ block: "center", behavior: "instant" }));
  const defaultBrowse = table.getByRole("button", { name: "默认浏览权限" });
  await defaultBrowse.press("ArrowDown");
  await expect(page.getByRole("menu")).toHaveCSS("width", "102px");
  await expect(page.getByRole("menuitem", { name: "需要批准" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(defaultBrowse).toBeFocused();
  const left = (await siteName.boundingBox())!.x;
  await next.click();
  await expect(next).toBeDisabled();
  await expect.poll(() => table.evaluate(t => Math.abs(t.scrollWidth - t.clientWidth - t.scrollLeft))).toBeLessThan(1);
  expect((await siteName.boundingBox())!.x).toBe(left);
  const tools = site.getByRole("button", { name: /的网站工具权限/ });
  await expect(tools).toHaveText("已启用");
  await tools.click();
  await page.getByRole("menuitem", { name: "已禁用" }).click();
  await expect(tools).toHaveText("已禁用");
  await back.click();
  await expect(back).toBeDisabled();
  await expect.poll(() => table.evaluate(t => t.scrollLeft)).toBe(0);
  await site.getByRole("button", { name: /的浏览权限/ }).click();
  await page.getByRole("menuitem", { name: "阻止" }).click();
  await expect(site.getByText("—")).toHaveCount(3);
  await expect(site.getByRole("button")).toHaveCount(2);

  const restored = await desktop.restart();
  const restoredTable = await permissions(restored);
  const restoredSite = restoredTable.getByRole("row").filter({ hasText: origin });
  await expect(restoredSite.getByText("—")).toHaveCount(3);
  await restoredSite.getByRole("button", { name: /的浏览权限/ }).click();
  await restored.getByRole("menuitem", { name: "需要批准" }).click();
  await expect(restoredSite.getByRole("button", { name: /的下载权限/ })).toHaveText("阻止");
  await expect(restoredSite.getByRole("button", { name: /的网站工具权限/ })).toHaveText("已禁用");
  const remove = restoredSite.getByRole("button", { name: /移除/ });
  await remove.click();
  const dialog = restored.getByRole("dialog");
  await expect(dialog).toHaveCSS("width", "420px");
  await expect(dialog.getByRole("button", { name: "取消" })).toBeFocused();
  await restored.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(remove).toBeFocused();
  await remove.press("Enter");
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(dialog).toBeHidden();
  await expect(remove).toBeFocused();
  await remove.click();
  await dialog.getByRole("button", { name: "移除" }).click();
  await expect(restoredSite).toHaveCount(0);
  expect(await restored.evaluate(async () =>
    (await (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.getSettings({ url: "" })).browserUse.sites)).toEqual([]);
});

test("adding a website preserves untouched in-app decisions including hidden CDP restrictions", async ({ desktop }) => {
  test.setTimeout(90_000);
  const { page } = desktop;
  const ready = async (page: Page) => {
    // Electron commits drafts on beforeunload and owns the close decision.
    page.on("dialog", dialog => { if (dialog.type() !== "beforeunload") void dialog.dismiss(); });
    await page.waitForFunction(() => (window as any).__zustandStore.getState().composerDraftsReady);
  };
  await ready(page);
  const origin = "https://example.test";
  await page.evaluate(async origin => {
    await (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.setSettings({
      browserUse: { operation: "site", origin, values: { origin: "allow", download: "block", fullCdp: "block" } },
    });
  }, origin);
  const rules = (page: Page) => page.evaluate(async () =>
    (await (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.getSettings({ url: "" })).browserUse.sites);
  const baseline = await rules(page);
  const settings = await openBrowserSettings(page);
  const add = settings.locator("#browser-website-permissions").getByRole("button", { name: "添加" });
  await add.click();
  const dialog = page.getByRole("dialog", { name: "添加网站权限" });
  const input = dialog.getByRole("textbox", { name: "网站" });
  const confirm = dialog.getByRole("button", { name: "添加" });
  await expect(input).toBeFocused();
  await expect(dialog).toHaveCSS("width", "420px");
  await expect(dialog.getByRole("heading")).toHaveCSS("font-size", "18px");
  await expect(confirm).toHaveCSS("height", "24px");
  const close = dialog.getByRole("button", { name: "关闭对话框" });
  await page.keyboard.press("Shift+Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(input).toBeFocused();
  await input.fill("https://example.test/path");
  await expect(input).toHaveAttribute("aria-invalid", "true");
  const invalid = dialog.getByRole("alert");
  await expect(invalid).toBeVisible();
  const danger = await invalid.evaluate(label => getComputedStyle(label).color);
  await expect(input).toHaveCSS("border-color", danger);
  await expect(input).not.toHaveCSS("box-shadow", "none");
  await expect(confirm).toBeDisabled();
  await input.press("Enter");
  await expect(dialog).toBeVisible();
  await input.fill("HTTPS://EXAMPLE.TEST:443");
  await expect(dialog.getByRole("status")).toBeVisible();
  await expect(invalid).toBeHidden();
  await expect(input).toHaveAttribute("aria-invalid", "false");
  await expect(input).not.toHaveCSS("border-color", danger);
  await expect(confirm).toBeDisabled();
  await dialog.getByRole("button", { name: "更多选项" }).click();
  await expect(dialog).toBeFocused();
  await expect(dialog.getByRole("button", { name: /CDP/ })).toHaveCount(0);
  const upload = dialog.getByRole("button", { name: /网站的上传权限/ });
  await upload.click();
  await expect(page.getByRole("menu")).toHaveCSS("width", "180px");
  await expect(page.getByRole("menuitem")).toHaveCount(4);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(upload).toBeFocused();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(dialog).toBeHidden();
  await expect(add).toBeFocused();
  await add.press("Enter");
  await expect(input).toHaveValue("");
  await close.click();
  await expect(dialog).toBeHidden();
  await expect(add).toBeFocused();
  expect(await rules(page)).toEqual(baseline);

  await add.click();
  await expect(input).toHaveValue("");
  await input.fill(origin);
  await expect(dialog.getByRole("status")).toBeVisible();
  await dialog.getByRole("button", { name: "更多选项" }).click();
  await upload.press("ArrowDown");
  await expect(page.getByRole("menuitem", { name: "使用默认设置" })).toBeFocused();
  await page.keyboard.press("End");
  await expect(page.getByRole("menuitem", { name: "阻止" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(upload).toHaveText("阻止");
  await confirm.click();
  await expect(dialog).toBeHidden();
  const saved = await rules(page);
  expect(saved).toEqual([{ ...baseline[0], values: { ...baseline[0].values, upload: "block" } }]);
  const restarted = await desktop.restart();
  await ready(restarted);
  expect(await rules(restarted)).toEqual(saved);
  const restored = (await openBrowserSettings(restarted)).getByRole("row").filter({ hasText: origin });
  await expect(restored.getByRole("button", { name: /的上传权限/ })).toHaveText("阻止");
  await expect(restored.getByRole("button", { name: /的下载权限/ })).toHaveText("阻止");
});

test("permission dialogs retain failed drafts and can close while a dispatched write finishes", async ({ desktop: { app, page } }) => {
  test.setTimeout(60_000);
  const panel = await openBrowserSettings(page);
  const origin = "https://permission-draft.example.test";
  // Keep the production guarded IPC path. Pause only the native commit and
  // deliberately lose the first acknowledgement in this isolated process.
  const gate = await app.evaluateHandle(() => {
    const load = process.getBuiltinModule("node:module").createRequire(process.cwd() + "/main.js");
    const manager = load("./embedded-browser-manager.js");
    const save = manager.setBrowserSettings;
    let release: ((commit: boolean) => void) | undefined;
    let attempts = 0;
    manager.setBrowserSettings = (patch: { browserUse?: unknown }) => {
      if (!patch.browserUse) return save(patch);
      attempts++;
      if (release) throw new Error("Unexpected second write");
      return new Promise(resolve => {
        release = commit => {
          release = undefined;
          resolve(commit ? save(patch) : undefined);
        };
      });
    };
    return {
      attempts: () => attempts,
      finish: (commit: boolean) => release?.(commit),
      restore: () => { release?.(false); manager.setBrowserSettings = save; },
    };
  });
  try {
    const add = panel.locator("#browser-website-permissions").getByRole("button", { name: "添加" });
    const dialog = page.getByRole("dialog");
    const input = dialog.getByRole("textbox");
    const submit = dialog.getByRole("button", { name: "添加", exact: true });
    const site = panel.getByRole("row").filter({ hasText: origin });
    const close = dialog.getByRole("button", { name: "关闭对话框" });
    const pending = async (attempt: number) => {
      await expect.poll(() => gate.evaluate(state => state.attempts())).toBe(attempt);
      await expect(dialog.locator('button[aria-busy="true"] [data-loading-indicator]')).toBeVisible();
      await expect(dialog.getByRole("button", { name: "取消" })).toBeDisabled();
      await expect(close).toBeEnabled();
    };
    await add.click();
    await input.fill(origin);
    await dialog.getByRole("button", { name: /网站的浏览权限/ }).click();
    await page.getByRole("menuitem", { name: "阻止" }).click();
    await submit.click();
    await pending(1);
    await gate.evaluate(state => state.finish(false));
    await expect(page.getByText("无法保存网站权限", { exact: true })).toBeVisible();
    await expect(input).toHaveValue(origin);
    await expect(site).toHaveCount(0);
    await submit.click();
    await pending(2);
    await close.click();
    await expect(dialog).toBeHidden();
    await gate.evaluate(state => state.finish(true));
    await expect(site).toBeVisible();
    await site.getByRole("button", { name: /移除/ }).click();
    await dialog.getByRole("button", { name: "移除", exact: true }).click();
    await pending(3);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await gate.evaluate(state => state.finish(true));
    await expect(site).toHaveCount(0);
    await expect(add).toBeEnabled();
    expect(await gate.evaluate(state => state.attempts())).toBe(3);
    expect(await page.evaluate(async () =>
      (await (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.getSettings({ url: "" })).browserUse.sites)).toEqual([]);
  } finally {
    await gate.evaluate(state => state.restore());
    await gate.dispose();
  }
});

test("the Chrome settings page writes only the authenticated extension and refreshes after a conflict", async ({ desktop: { app, page } }) => {
  test.setTimeout(70_000);
  page.on("dialog", dialog => { if (dialog.type() !== "beforeunload") void dialog.dismiss(); });
  const embedded = () => page.evaluate(async () =>
    (await (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.getSettings({ url: "" })).browserUse);
  const before = await embedded();
  // Use the actual preload, guarded IPC, extension service, revision cache
  // and component. Replace native browser detection and cloud I/O only.
  const probe = await app.evaluateHandle(() => {
    const load = process.getBuiltinModule("node:module").createRequire(process.cwd() + "/main.js");
    const { ChromiumBrowserService } = load("./chromium-browser-service.js");
    const service = load("./source-browser-extension-settings.js");
    const { AccessInputs, AuthenticatedFetchError } = load("./source-access-inputs.js");
    const { AppServerConnectionRegistry } = load("./source-app-server-auth.js");
    const registry = new AppServerConnectionRegistry();
    const identity = { accountId: "test-extension", userId: "test-user" };
    const local = {
      getRequestAuthenticatedPrincipal: async () => identity,
      getCachedAuthenticatedPrincipal: () => identity,
      registerInternalAuthenticatedPrincipalChangeHandler: () => () => {},
      registerInternalNotificationHandler: () => () => {},
      registerInternalConnectionStateHandler: () => () => {},
    };
    registry.addConnection("local", local);
    const writes: any[] = [];
    const doc = { revision: 1, preferences: { history_approval_mode: "always_ask" }, rules: {} as Record<string, Record<string, string>> };
    let unavailable = true;
    const fake = new AccessInputs(registry, local, async () => ({ executionHostKey: "test", identity: { kind: "chatgpt", ...identity } }),
      async (endpoint: string, request: any) => {
        if (endpoint !== "/wham/browser/settings") throw new Error("Unrecognized fixture endpoint");
        if (unavailable) { unavailable = false; throw new Error("Test-only unavailable response"); }
        if (request.method === "PATCH") {
          const body = request.body;
          writes.push(body);
          if (doc.revision++ === 1) throw new AuthenticatedFetchError(409);
          Object.assign(doc.preferences, body.preferences);
          for (const { resource, pattern, decision } of body.rule_updates ?? []) {
            doc.rules[resource] ??= {};
            if (decision == null) delete doc.rules[resource][pattern];
            else doc.rules[resource][pattern] = decision;
          }
        }
        return structuredClone(doc);
      });
    fake.readAccountInfo = async () => ({ status: "ready", data: {
      hasChatGptToken: true, accountId: identity.accountId, authenticatedUserId: identity.userId, plan: "plus",
    } });
    fake.readAccounts = async () => ({ status: "ready", data: { accounts: [{ id: identity.accountId, structure: "personal" }] } });
    const target = ChromiumBrowserService.prototype;
    const { getInstalledBrowserFamilies, getExtensionStatus } = target;
    const request = service.requestBrowserExtensionSettings;
    target.getInstalledBrowserFamilies = async () => ["chrome"];
    target.getExtensionStatus = async ({ browserFamily }: { browserFamily: string }) =>
      ({ installedExtensionId: browserFamily === "chrome" ? "test-extension" : null });
    service.requestBrowserExtensionSettings = (_inputs: unknown, ...args: unknown[]) => request(fake, ...args);
    return { writes, restore() {
      target.getInstalledBrowserFamilies = getInstalledBrowserFamilies;
      target.getExtensionStatus = getExtensionStatus;
      service.requestBrowserExtensionSettings = request;
      fake.dispose();
    } };
  });
  try {
    const accepted = await page.evaluate(() =>
      (window as any).__MINICODE_RUNTIME__.desktop.openDeepLink("minicode://settings/computer-use/google-chrome"));
    expect(accepted).toBe(true);
    const panel = page.getByTestId("computer-use-subpage-chrome");
    await expect(panel.getByText("无法加载浏览器扩展程序设置")).toBeVisible();
    await panel.getByRole("button", { name: "重试", exact: true }).click();
    const history = panel.getByRole("button", { name: /^浏览器历史记录权限/ });
    await history.click();
    await page.getByRole("option", { name: "永不允许" }).click();
    await expect(panel.getByRole("alert")).toContainText("浏览器设置已在其他位置更改");
    await expect(history).toHaveText("始终询问");
    await history.click();
    await page.getByRole("option", { name: "永不允许" }).click();
    await expect(history).toHaveText("永不允许");
    const add = panel.getByRole("button", { name: "添加", exact: true });
    await add.click();
    const dialog = page.getByRole("dialog", { name: "添加网站权限" });
    await dialog.getByRole("textbox").fill("*.example.test");
    await dialog.getByRole("button", { name: /网站的浏览权限/ }).click();
    await expect(page.getByRole("menuitem", { name: "需要批准" })).toHaveCount(0);
    await page.getByRole("menuitem", { name: "阻止" }).click();
    await dialog.getByRole("button", { name: "添加", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(panel.getByText("*.example.test", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await page.getByTestId("computer-use-open-chrome").click();
    await expect(history).toHaveText("永不允许");
    await expect(panel.getByText("*.example.test", { exact: true })).toBeVisible();
    expect(await probe.evaluate(state => state.writes)).toEqual([
      { expected_revision: 1, preferences: { history_approval_mode: "disabled" } },
      { expected_revision: 2, preferences: { history_approval_mode: "disabled" } },
      { expected_revision: 3, rule_updates: [{ resource: "origin", pattern: "*.example.test", decision: "deny" }] },
    ]);
    expect(await embedded()).toEqual(before);
  } finally {
    await page.keyboard.press("Escape").catch(() => {});
    await probe.evaluate(state => state.restore());
    await probe.dispose();
  }
});

test("browser deep links switch between the default and local URL rows without duplicate landmarks", async ({ desktop: { page } }) => {
  const open = async (path: string) => {
    const accepted = await page.evaluate(path =>
      (window as any).__MINICODE_RUNTIME__.desktop.openDeepLink("minicode://settings/browser-use" + path), path);
    expect(accepted).toBe(true);
  };
  await open("/link-destinations#browser-web-default");
  await expect(page.locator("#browser-web-default")).toBeFocused();
  await expect(page.getByRole("region", { name: "Link open destinations" })).toHaveCount(1);
  await open("#browser-local-url-target");
  await expect(page.locator("#browser-local-url-target")).toBeFocused();
  await page.getByRole("button", { name: "管理浏览历史", exact: true }).click();
  await expect(page.getByRole("region", { name: "浏览历史记录", exact: true })).toHaveCount(1);
  await open("/bookmarks#browser-bookmarks");
  await expect(page.locator("#browser-bookmarks")).toBeFocused();
  await expect(page.getByRole("region", { name: "书签", exact: true })).toHaveCount(1);
  const query = page.getByRole("textbox", { name: "搜索书签" });
  await query.fill("guide");
  await open("#browser-browsing-history");
  await expect(page.locator("#browser-browsing-history")).toBeFocused();
  await open("/bookmarks");
  await expect(query).toHaveValue("");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("browser-open-bookmarks-manager")).toBeVisible();
  await open("/link-destinations");
  await expect(page.locator("#browser-web-default button")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#browser-local-url-target")).toBeVisible();
});

test("the bookmark bar switch accepts keyboard changes and preserves off across restart", async ({ desktop }) => {
  test.setTimeout(90_000);
  const page = desktop.page;
  await openBrowserSettings(page);
  const sidebar = page.locator(".settings-workspace-sidebar");
  await sidebar.getByRole("searchbox").fill("显示书签栏");
  await sidebar.locator(".settings-search-result").filter({ hasText: "显示书签栏" }).click();
  await expect(page.locator("#browser-bookmarks-bar")).toBeFocused();
  const toggle = page.getByRole("switch", { name: "显示书签栏" });
  await page.keyboard.press("Tab");
  await expect(toggle).toBeFocused();
  await expect(toggle).not.toBeChecked();
  await page.keyboard.press("Space");
  await expect(toggle).toBeChecked();
  const mode = (target: Page) => target.evaluate(() => localStorage.getItem("minicode.browser.bookmarksBarMode.v1"));
  expect(await mode(page)).toBe("always");
  await page.keyboard.press("Enter");
  await expect(toggle).not.toBeChecked();
  expect(await mode(page)).toBe("never");
  const restored = await desktop.restart();
  const settings = await openBrowserSettings(restored);
  await expect(settings.getByRole("switch", { name: "显示书签栏" })).not.toBeChecked();
  expect(await mode(restored)).toBe("never");
});

test("bookmark settings retry an unavailable library through IPC and search the restored tree", async ({ desktop: { app, page } }) => {
  const saved = await page.evaluate(() => (window as any).__MINICODE_RUNTIME__.desktop.browser.bookmarkAction({
    type: "save", title: "Café Κόσμος", url: "https://guide.invalid/page",
  }));
  expect(saved.ok).toBe(true);
  const settings = await openBrowserSettings(page);
  // Keep the preload, IPC and main-process store. Temporarily fail only the
  // in-memory projection, then retry the original projection of the same tree.
  const restore = await app.evaluateHandle(() => {
    const load = process.getBuiltinModule("node:module").createRequire(process.cwd() + "/main.js");
    const bookmarks = load("./browser-bookmarks.js");
    const get = bookmarks.getLibrary;
    bookmarks.getLibrary = () => null;
    return () => { bookmarks.getLibrary = get; };
  });
  const manager = page.getByTestId("browser-bookmarks-settings");
  const reload = manager.getByRole("button", { name: "重新加载书签" });
  try {
    await settings.getByRole("button", { name: "管理书签" }).click();
    await reload.click();
    await expect(manager.getByRole("alert")).toHaveText("未能加载书签。请重试。");
  } finally {
    await restore.evaluate(reset => reset());
    await restore.dispose();
  }
  await reload.click();
  const link = manager.getByRole("link", { name: "Café Κόσμος" });
  await expect(link).toHaveAttribute("href", "https://guide.invalid/page");
  await manager.getByRole("textbox", { name: "搜索书签" }).fill("Cafe\u0301 κόσμοσ");
  await expect(link).toBeVisible();
  await expect(manager.getByRole("alert")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(settings.getByRole("button", { name: "管理书签" })).toBeVisible();
});

async function withUrlViewer(app: ElectronApplication, inspect: () => Promise<void>, installed = true) {
  const original = await app.evaluateHandle(() => globalThis.fetch);
  try {
    // Only substitute the local catalog response. Keep the settings bridge and
    // preferences IPC intact. No plugin or external browser is launched here.
    await app.evaluate((_, available) => {
      const request = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        if (input instanceof URL && input.pathname === "/api/settings/file-type-handlers/catalog"
          && input.searchParams.get("host_id") === "local" && init?.method === "GET") {
          const viewer = {
            hostId: "local", server: "owned-app", serverKey: '["owned-app"]', serverTitle: "Owned App",
            tool: { name: "open_link" }, resourceUri: "ui://owned-app/index.html",
            pluginId: "plugin.owned-app", title: "Owned App", patterns: ["https://owned.invalid/*"],
          };
          const other = {
            ...viewer, server: "other-app", serverKey: '["other-app"]', serverTitle: "Other App",
            resourceUri: "ui://other-app/index.html", pluginId: "plugin.other-app", title: "Other App",
            patterns: ["https://other.invalid/*"],
          };
          return Response.json({ hostId: "local", fileViewers: [], urlViewers: [available ? viewer : other] });
        }
        return request(input, init);
      };
    }, installed);
    await inspect();
  } finally {
    await app.evaluate((_, request) => { globalThis.fetch = request; }, original);
    await original.dispose();
  }
}

test("a disabled plugin remains off after restart and its URL binding outlives the catalog entry", async ({ desktop }) => {
  test.setTimeout(90_000);
  const key = 'mcp-plugin-links:["local","plugin.owned-app"]';
  const preferredUrlViewers = {
    "mcp-deep-link-server:https://owned.invalid": '["owned-app"]',
    "mcp-deep-link-server:https://other.invalid": '["other-app"]',
  };
  const file = path.join(desktop.profile, "desktop-preferences.json");
  const readPreferences = async () => JSON.parse(await readFile(file, "utf8"));
  const manage = (page: Page) => page.getByRole("button", { name: /^网页 URL 和链接打开位置/ });
  const toggle = (page: Page) => page.getByRole("switch", { name: "Owned App plugin" });
  const search = (page: Page) => page.locator(".settings-workspace-sidebar").getByRole("searchbox");
  const result = (page: Page) => page.locator(".settings-search-result").filter({ hasText: "Supported by plugins" });
  await desktop.page.evaluate(preferredUrlViewers =>
    (window as any).__MINICODE_RUNTIME__.desktop.preferences.set({ preferredUrlViewers }), preferredUrlViewers);
  await withUrlViewer(desktop.app, async () => {
    await openBrowserSettings(desktop.page);
    await search(desktop.page).fill("Supported by plugins");
    await result(desktop.page).click();
    await expect(desktop.page.locator("#file-handlers-urls")).toBeFocused();
    await expect(toggle(desktop.page)).toBeChecked();
    await expect(desktop.page.getByText("owned.invalid", { exact: true })).toBeVisible();
    await toggle(desktop.page).click();
    await expect(toggle(desktop.page)).not.toBeChecked();
    await expect.poll(readPreferences).toMatchObject({ preferredUrlViewers, [key]: false });
    await desktop.page.keyboard.press("Escape");
    await expect(manage(desktop.page)).toBeVisible();
    await desktop.page.evaluate(() => (window as any).__MINICODE_RUNTIME__.desktop.openDeepLink(
      "minicode://settings/browser-use/link-destinations#file-handlers-urls",
    ));
    await expect(desktop.page.locator("#file-handlers-urls")).toBeFocused();
    await expect(toggle(desktop.page)).toHaveAttribute("aria-checked", "false");
  });
  const restored = await desktop.restart();
  await withUrlViewer(desktop.app, async () => {
    await openBrowserSettings(restored);
    await manage(restored).click();
    await expect(toggle(restored)).toHaveAttribute("aria-checked", "false");
    await expect.poll(readPreferences).toMatchObject({ preferredUrlViewers, [key]: false });
    await restored.keyboard.press("Escape");
  });
  await withUrlViewer(desktop.app, async () => {
    await manage(restored).click();
    // Wait for the replacement catalog before asserting absence of the old viewer.
    await expect(restored.getByRole("switch", { name: "Other App plugin" })).toBeChecked();
    await expect(toggle(restored)).toHaveCount(0);
    await expect.poll(readPreferences).toMatchObject({ preferredUrlViewers, [key]: false });
    await restored.keyboard.press("Escape");
  }, false);
  await withUrlViewer(desktop.app, async () => {
    await manage(restored).click();
    await expect(toggle(restored)).toHaveAttribute("aria-checked", "false");
    await toggle(restored).click();
    await expect.poll(readPreferences).toMatchObject({ preferredUrlViewers, [key]: true });
    await restored.evaluate(() => (window as any).__MINICODE_RUNTIME__.desktop.preferences.set({ preferredUrlViewers: {} }));
    await expect(toggle(restored)).toHaveCount(0);
    await expect.poll(readPreferences).toMatchObject({ preferredUrlViewers: {}, [key]: true });
    await search(restored).fill("Supported by plugins");
    await expect(result(restored)).toHaveCount(0);
  });
});
