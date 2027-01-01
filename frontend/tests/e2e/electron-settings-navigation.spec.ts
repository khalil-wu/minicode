import { expect, type Locator, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "./fixtures/desktop-session";
import { pythonExecutable } from "./fixtures/electron";

const navigation = "button[data-settings-panel]";
const sections = [
  "general", "appearance", "notifications", "voice", "config", "personalization", "pets", "shortcuts",
  "import", "archived", "storage", "plugins", "computerUse", "browser", "hooks", "connections",
  "codeReview", "workspaceGit", "advanced", "worktrees",
];

async function openSection(page: Page, id: string) {
  const button = page.locator(`button[data-settings-panel="${id}"]`);
  await button.click();
  await expect(button).toHaveAttribute("aria-current", "page");
  await expect(page.locator(navigation + '[aria-current="page"]')).toHaveCount(1);
  const content = page.locator(".settings-center-main");
  await expect(content).toHaveAttribute("data-settings-panel", id);
  await expect(content.locator("[data-settings-tab]:visible")).toHaveCount(1);
  const pane = content.locator(`[data-settings-tab="${id}"]`);
  await expect(pane).toBeVisible();
  await expect(pane).toContainText(/\S/);
  return pane;
}

test("appearance reset restores keyboard focus and keeps the independent contrast choice across restart", async ({ desktop }, testInfo) => {
  const { page } = desktop;
  const openAppearance = async (target: Page) => {
    await target.keyboard.press("ControlOrMeta+,");
    return openSection(target, "appearance");
  };
  const pane = await openAppearance(page);
  const trigger = pane.getByRole("button", { name: /^高对比度模式/ });
  const reset = pane.getByRole("button", { name: "重置为默认设置", exact: true });
  const advanced = pane.getByRole("button", { name: "高级", exact: true });
  const font = pane.getByRole("spinbutton", { name: "界面字号" });
  const highContrast = (target: Page) => target.evaluate(async () =>
    (await (window as any).__MINICODE_RUNTIME__.desktop.preferences.get()).highContrast);
  await trigger.click();
  const menu = page.getByRole("menu", { name: "高对比度模式" });
  await expect(menu.getByRole("menuitemradio")).toHaveText(["系统", "开启", "关闭"]);
  await expect(trigger.locator("svg")).toHaveCSS("width", "14px");
  await expect(menu).toHaveCSS("padding", "6px");
  await expect(menu.getByRole("menuitemradio").first().locator(".mc-select-option-label")).toHaveCSS("font-weight", "500");
  await expect(menu.getByRole("menuitemradio", { checked: true })).toHaveText("系统");
  await page.screenshot({ path: testInfo.outputPath("contrast-popup.png") });
  await menu.getByRole("menuitemradio", { name: "开启" }).click();
  await expect.poll(() => highContrast(page)).toBe("on");
  await expect(page.locator("html")).toHaveAttribute("data-contrast", "high");
  await expect(reset).toHaveCount(0);
  await advanced.click();
  await expect(font).toHaveValue("14");
  await font.fill("15");
  await font.press("Enter");
  await expect(reset).toBeEnabled();
  await reset.focus();
  await page.keyboard.press("Enter");
  await expect(advanced).toBeFocused();
  await expect(font).toHaveValue("14");
  await expect(reset).toHaveCount(0);
  await expect(trigger).toContainText("开启");
  await page.locator(".settings-back-button").click();
  const restored = await desktop.restart();
  const restoredPane = await openAppearance(restored);
  await expect.poll(() => highContrast(restored)).toBe("on");
  const restoredTrigger = restoredPane.getByRole("button", { name: /^高对比度模式/ });
  await expect(restoredTrigger).toContainText("开启");
  await expect(restored.locator("html")).toHaveAttribute("data-contrast", "high");
  for (const [name, value] of [["关闭", "off"], ["系统", "system"]]) {
    await restoredTrigger.click();
    await restored.getByRole("menuitemradio", { name, exact: true }).click();
    await expect.poll(() => highContrast(restored)).toBe(value);
    if (value === "off") await expect(restored.locator("html")).toHaveAttribute("data-contrast", "normal");
  }
});

async function checkMenus(page: Page, pane: Locator) {
  const triggers = pane.locator("button.mc-select-trigger:visible:enabled");
  for (const trigger of await triggers.all()) {
    const label = await trigger.getAttribute("aria-label");
    const role = await trigger.getAttribute("aria-haspopup");
    await test.step(`Open and dismiss ${label}`, async () => {
      expect(["menu", "listbox", "dialog"]).toContain(role);
      const popup = page.locator(`[role="${role}"]:visible`);
      await expect(trigger).toHaveAttribute("aria-expanded", "false");
      await trigger.click();
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
      await expect(popup).toBeVisible();
      if (role === "dialog") await expect(popup.getByRole("listbox")).toBeVisible();
      await expect(popup.locator(role === "menu" ? '[role^="menuitem"]' : '[role="option"]').first()).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(popup).toHaveCount(0);
      await expect(trigger).toHaveAttribute("aria-expanded", "false");
      await expect(trigger).toHaveAttribute("aria-label", label!);
    });
  }
}

async function checkShortcutRows(page: Page, pane: Locator) {
  const rows = pane.locator(".settings-shortcut-row[data-shortcut-id]");
  await expect(rows.locator(".settings-shortcut-edit").first()).toBeVisible();
  const ids = await rows.evaluateAll(elements => elements.map(row => row.getAttribute("data-shortcut-id")));
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).toEqual(expect.arrayContaining(["newConversation", "composerSubmit"]));
  for (const category of ["聊天", "语音", "导航", "浏览器", "编程", "其他", "全部"]) {
    const button = pane.locator(".settings-shortcut-category-pills").getByText(category, { exact: true });
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
    if (category === "全部") await expect(rows).toHaveCount(ids.length);
    else {
      expect(await rows.count()).toBeGreaterThan(0);
      expect(await rows.count()).toBeLessThan(ids.length);
    }
  }
  const search = pane.getByRole("textbox", { name: "搜索键盘快捷键" });
  await search.fill("new-key-that-does-not-exist");
  await expect(rows).toHaveCount(0);
  await pane.locator(".settings-shortcut-clear").click();
  await expect(rows).toHaveCount(ids.length);
  await pane.getByRole("button", { name: "按键搜索" }).click();
  await expect(pane.getByRole("textbox", { name: "捕获搜索快捷键" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("");

  for (const id of ids) await test.step(`Shortcut ${id}`, async () => {
    const row = pane.locator(`.settings-shortcut-row[data-shortcut-id="${id}"]`);
    const keys = row.locator("kbd");
    const original = await keys.allTextContents();
    const slots = row.locator(".settings-shortcut-slot");
    expect(original.length).toBeGreaterThan(0);
    for (const [index, slot] of (await slots.all()).entries()) {
      const edit = slot.locator(".settings-shortcut-edit button").first();
      const capture = row.locator('input[data-shortcut-recording="true"]');
      await edit.click();
      await expect(capture).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(capture).toHaveCount(0);
      await expect(keys).toHaveText(original);
      if (await slot.locator('kbd[data-unassigned="true"]').count()) continue;
      await edit.hover();
      await slot.locator(".settings-shortcut-append").click();
      await expect(capture).toBeFocused();
      await expect(slots).toHaveCount(original.length + 1);
      await row.locator(".settings-shortcut-cancel").click();
      await expect(capture).toHaveCount(0);
      await expect(keys).toHaveText(original);
      // Only exercise deletion in this disposable, uncustomized profile.
      await slot.locator(".settings-shortcut-delete").click();
      await expect(row.locator('kbd:not([data-unassigned="true"])')).toHaveText(original.filter((_, i) => i !== index));
      const reset = row.locator('.settings-shortcut-slot-actions button[title="恢复默认快捷键"]');
      await reset.click();
      await expect(reset).toHaveCount(0);
      await expect(keys).toHaveText(original);
    }
  });
}

async function checkBrowserPages(pane: Locator) {
  for (const [name, heading] of [
    ["管理书签", "书签"], ["管理浏览历史", "浏览历史记录"], ["管理下载历史记录", "下载历史记录"],
    ["管理扩展程序", "扩展程序"], ["管理 联系信息", "联系信息"], ["管理 密码管理器", "密码管理器"], ["管理网站设置", "网站设置"],
  ]) await test.step(name, async () => {
    const entry = pane.getByRole("button", { name, exact: true });
    await entry.click();
    await expect(entry).toBeHidden();
    await expect(pane).toContainText(heading);
    const toolbar = pane.page().locator(".settings-panel-toolbar");
    await expect(toolbar.getByRole("button", { name: "前进" })).toBeDisabled();
    await expect(toolbar.locator('[aria-current="page"]')).toHaveText(heading);
    const back = toolbar.getByRole("button", { name: "返回", exact: true });
    if (["管理扩展程序", "管理 联系信息", "管理 密码管理器"].includes(name)) {
      await expect(back).toBeDisabled();
      await toolbar.getByRole("button", { name: "浏览器", exact: true }).click();
    } else {
      await back.click();
    }
    await expect(entry).toBeVisible();
  });
}

test.describe.configure({ timeout: 240_000 });

const createColdChat = async (profile: string) => {
  const fixture = [
    "import os, sys, time",
    "from pathlib import Path",
    "from backend.conversations.repository import ConversationRepository",
    "repo = ConversationRepository(Path(sys.argv[1]) / 'data' / 'conversations')",
    "chat = repo.create_conversation(title='Compression test', transcript=[{'id':'original','role':'user','content':'fixture ' * 5000}])",
    "history = max((p for p in repo.history_paths(chat.id) if p.is_file()), key=lambda p:p.stat().st_size)",
    "old = time.time() - 8 * 86400",
    "os.utime(history, (old, old))",
    "print(history.name)",
  ].join("\n");
  const { stdout } = await promisify(execFile)(pythonExecutable(), ["-B", "-c", fixture, profile], {
    cwd: path.resolve(import.meta.dirname, "../../.."), env: { ...process.env, MINICODE_STATE_ROOT: profile },
  });
  return path.join(profile, "data", "conversations", stdout.trim());
};

const readColdChat = async (profile: string, file: string) => {
  const fixture = [
    "import sys",
    "from pathlib import Path",
    "from backend.conversations.compression import read_history_bytes",
    "sys.stdout.buffer.write(read_history_bytes(Path(sys.argv[1])))",
  ].join("\n");
  const { stdout } = await promisify(execFile)(pythonExecutable(), ["-B", "-c", fixture, file], {
    cwd: path.resolve(import.meta.dirname, "../../.."), env: { ...process.env, MINICODE_STATE_ROOT: profile }, encoding: "buffer",
  });
  return stdout;
};

test("General plugin settings survive restart and managed overrides preserve the user choice", async ({ desktop }) => {
  const { profile } = desktop;
  const open = async (page: Page) => {
    await page.keyboard.press("ControlOrMeta+,");
    const sidebar = page.locator(".settings-workspace-sidebar");
    await sidebar.getByRole("searchbox").fill("插件");
    await sidebar.getByRole("button", { name: "插件，常规", exact: true }).click();
    const row = page.locator("#general-plugins");
    await expect(row).toBeFocused();
    await expect(row).toBeInViewport();
    await expect(row).toContainText("允许 MiniCode 使用已安装的插件");
    return { row, toggle: row.getByRole("switch", { name: "切换插件" }) };
  };
  const saved = async () => JSON.parse(await readFile(path.join(profile, "settings.json"), "utf8")).features.plugins;
  const first = await open(desktop.page);
  await expect(first.toggle).toBeChecked();
  await first.toggle.click();
  await expect(first.row).toContainText("重启 MiniCode 以应用此更改");
  await expect(first.toggle).not.toBeChecked();
  await expect.poll(saved).toBe(false);
  await desktop.page.locator(".settings-back-button").click();

  const restored = await open(await desktop.restart());
  await expect(restored.toggle).not.toBeChecked();
  await restored.toggle.click();
  await expect(restored.row).toContainText("重启 MiniCode 以应用此更改");
  await expect.poll(saved).toBe(true);
  await desktop.page.locator(".settings-back-button").click();

  await writeFile(path.join(profile, "requirements.toml"), "[features]\nplugins = false\n");
  const managed = await open(await desktop.restart());
  await expect(managed.toggle).not.toBeChecked();
  await expect(managed.toggle).toBeDisabled();
  expect(await saved()).toBe(true);
});

test("saved history compression only runs on restart and preserves readable chat bytes", async ({ desktop }) => {
  const { profile } = desktop;
  const open = async (page: Page) => {
    await page.keyboard.press("ControlOrMeta+,");
    const sidebar = page.locator(".settings-workspace-sidebar");
    await sidebar.getByRole("searchbox").fill("压缩本地保存的聊天历史记录");
    await sidebar.getByRole("button", { name: "压缩本地保存的聊天历史记录，常规", exact: true }).click();
    const row = page.locator("#general-rollout-compression");
    await expect(row).toBeFocused();
    await expect(row).toBeInViewport();
    const toggle = row.getByRole("switch", { name: "压缩本地保存的聊天历史记录" });
    await expect(toggle).toBeEnabled();
    return toggle;
  };
  const saved = async () => JSON.parse(await readFile(path.join(profile, "desktop-preferences.json"), "utf8")).localHistoryCompression;
  const file = await createColdChat(profile);
  const original = await readFile(file);
  const first = await open(desktop.page);
  await expect(first).not.toBeChecked();
  await first.click();
  await expect(first).toBeChecked();
  await expect(first).toBeEnabled();
  await expect.poll(saved).toBe(true);
  await desktop.page.locator(".settings-back-button").click();
  expect((await readFile(file)).equals(original)).toBe(true);
  expect(existsSync(file + ".zst")).toBe(false);

  const second = await open(await desktop.restart());
  await expect(second).toBeChecked();
  await expect.poll(() => existsSync(file + ".zst")).toBe(true);
  expect(existsSync(file)).toBe(false);
  expect((await readColdChat(profile, file)).equals(original)).toBe(true);

  const next = await createColdChat(profile);
  const unchanged = await readFile(next);
  await second.click();
  await expect(second).not.toBeChecked();
  await expect(second).toBeEnabled();
  await expect.poll(saved).toBe(false);
  await desktop.page.locator(".settings-back-button").click();
  const third = await open(await desktop.restart());
  await expect(third).not.toBeChecked();
  expect((await readFile(next)).equals(unchanged)).toBe(true);
  expect(existsSync(next + ".zst")).toBe(false);
  expect((await readColdChat(profile, file)).equals(original)).toBe(true);
});

test("auto-archive settings keep the keyboard choice through restart and restore Never", async ({ desktop }) => {
  const title = "自动归档不活跃的聊天";
  const open = async (page: Page) => {
    await page.keyboard.press("ControlOrMeta+,");
    const sidebar = page.locator(".settings-workspace-sidebar");
    await sidebar.getByRole("searchbox").fill(title);
    await sidebar.getByRole("button", { name: `${title}，常规`, exact: true }).click();
    const row = page.locator("#general-auto-archive");
    await expect(row).toBeInViewport();
    await expect(row).toBeFocused();
    return { sidebar, trigger: row.getByRole("button"), menu: page.getByRole("menu", { name: title }) };
  };
  const savedDays = async () => JSON.parse(await readFile(path.join(desktop.profile, "desktop-preferences.json"), "utf8")).autoArchiveAfterDays;
  const { page } = desktop;
  const first = await open(page);
  await expect(first.trigger).toHaveText("永不");
  await first.trigger.press("ArrowDown");
  const choices = first.menu.getByRole("menuitemradio");
  await expect(choices).toHaveText(["永不", "1 天", "7 天", "14 天", "30 天", "90 天"]);
  await expect(choices.first()).toBeFocused();
  await expect(choices.first()).toBeChecked();
  await page.keyboard.press("End");
  await expect(choices.last()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(first.trigger).toBeFocused();
  await expect(first.trigger).toHaveText("永不");
  await first.trigger.press("ArrowDown");
  await expect(choices.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(choices.nth(2)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(first.trigger).toHaveText("7 天");
  await expect.poll(savedDays).toBe(7);
  await first.sidebar.locator(".settings-back-button").click();

  const restored = await open(await desktop.restart());
  await expect(restored.trigger).toHaveText("7 天");
  await restored.trigger.click();
  await expect(restored.menu.getByRole("menuitemradio", { name: "7 天" })).toBeChecked();
  await restored.menu.getByRole("menuitemradio", { name: "永不" }).click();
  await expect(restored.trigger).toHaveText("永不");
  await expect.poll(savedDays).toBe(0);
  await restored.sidebar.locator(".settings-back-button").click();
});

test("desktop settings reserves navigation fill for selection and keyboard search", async ({ desktop: { page } }) => {
  await page.keyboard.press("ControlOrMeta+,");
  const sidebar = page.locator(".settings-workspace-sidebar");
  const general = sidebar.locator('button[data-settings-panel="general"]');
  const appearance = sidebar.locator('button[data-settings-panel="appearance"]');
  const transparent = "rgba(0, 0, 0, 0)";
  await general.click();
  await appearance.hover();
  await expect(appearance).toHaveCSS("background-color", transparent);
  const selected = await general.evaluate(button => getComputedStyle(button).backgroundColor);
  expect(selected).not.toBe(transparent);

  await general.press("ArrowDown");
  await expect(appearance).toHaveAttribute("aria-current", "page");
  await expect(appearance).toHaveCSS("background-color", selected);
  await expect(general).toHaveCSS("background-color", transparent);

  const search = sidebar.getByRole("searchbox");
  await search.fill("浏览器");
  const first = sidebar.locator(".settings-search-result").first();
  await first.hover();
  await expect(first).toHaveCSS("background-color", transparent);
  await search.press("ArrowDown");
  await expect(first).toHaveAttribute("data-highlighted", "true");
  await expect(first).toHaveCSS("background-color", selected);
  await sidebar.locator(".settings-search-clear").click();
  await expect(search).toBeFocused();
  await expect(appearance).toHaveCSS("background-color", selected);
  await sidebar.locator(".settings-back-button").click();
  await expect(sidebar).toBeHidden();
});

test("desktop composer settings keep their values after navigation and restart", async ({ desktop }) => {
  const openComposerSettings = async (page: Page) => {
    if (!await page.locator("main.settings-center").isVisible()) await page.keyboard.press("ControlOrMeta+,");
    const pane = await openSection(page, "general");
    const plain = pane.getByRole("switch", { name: "纯文本编辑器", exact: true });
    const send = pane.getByRole("button", { name: /^发送消息，当前：/ });
    await expect(send).toBeEnabled();
    return { plain, send };
  };

  const { page } = desktop;
  const { plain, send } = await openComposerSettings(page);
  await expect(plain).toHaveAttribute("aria-checked", "false");
  await plain.press("Space");
  await expect(plain).toHaveAttribute("aria-checked", "true");
  await expect(plain).toHaveCSS("box-shadow", /0px 0px 0px 2px/);

  const restingFill = await send.evaluate(button => getComputedStyle(button).backgroundColor);
  await send.hover();
  await expect(send).toHaveCSS("transition-duration", "0s");
  await expect(send).toHaveCSS("background-color", restingFill);
  await send.click();
  await expect(send).not.toHaveCSS("background-color", restingFill);
  const menu = page.getByRole("menu", { name: "发送消息" });
  const items = menu.getByRole("menuitem");
  await expect(items).toHaveCount(3);
  const elevated = await menu.evaluate(node => getComputedStyle(node).getPropertyValue("--codex-surface-elevated-secondary").trim());
  expect(elevated).toBeTruthy();
  await expect(menu).toHaveCSS("--menu-surface", elevated);
  await page.keyboard.press("Escape");
  await expect(send).toBeFocused();
  await expect(send).toHaveText("按 Enter");

  await send.press("Enter");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(items.nth(1)).toBeFocused();
  const selected = await items.nth(1).innerText();
  await page.keyboard.press("Enter");
  await expect(send).toHaveText(selected);
  const file = path.join(desktop.profile, "desktop-preferences.json");
  await expect.poll(async () => JSON.parse(await readFile(file, "utf8"))).toMatchObject({
    composerPlainTextMode: true,
    sendShortcut: "cmdIfMultiline",
  });

  await openSection(page, "appearance");
  const returned = await openComposerSettings(page);
  await expect(returned.plain).toHaveAttribute("aria-checked", "true");
  await expect(returned.send).toHaveText(selected);
  const restored = await openComposerSettings(await desktop.restart());
  await expect(restored.plain).toHaveAttribute("aria-checked", "true");
  await expect(restored.send).toHaveText(selected);
});

test("desktop settings navigation, menus, browser subpages and shortcut bindings", async ({ desktop: { page } }, info) => {
  // VoiceSettings enumerates asynchronously, then refreshes after the mic menu
  // opens. Use known aliases for both reads and never request real mic access.
  await page.evaluate(() => {
    const devices = ["audioinput", "audiooutput"].flatMap((kind) => {
      const label = kind === "audioinput" ? "Test Microphone" : "Test Speaker";
      return ["default", kind + "-1"].map(deviceId => ({
        kind, deviceId, groupId: kind, label: deviceId === "default" ? "Default - " + label : label,
      }));
    });
    Object.defineProperties(navigator.mediaDevices, {
      enumerateDevices: { configurable: true, value: async () => devices },
      getUserMedia: { configurable: true, value: async () => new MediaStream() },
    });
  });
  const visited: Record<string, number> = {};
  await page.keyboard.press("ControlOrMeta+,");
  await expect(page.locator("main.settings-center")).toBeVisible();
  const tabs = await page.locator(navigation + ":visible").evaluateAll(buttons => buttons.map(b => b.getAttribute("data-settings-panel")!));
  expect(new Set(tabs).size).toBe(tabs.length);
  expect(tabs).toEqual(expect.arrayContaining(sections));
  for (const tab of tabs) await test.step(tab, async () => {
    const pane = await openSection(page, tab);
    if (tab === "voice") {
      await expect(pane.getByRole("button", { name: /麦克风设备.*Test Microphone/ })).toBeVisible();
      await expect(pane.getByRole("button", { name: /输出扬声器.*Test Speaker/ })).toBeVisible();
    }
    // The instance list joins the enabled triggers only after /instances resolves.
    // Waiting here keeps Playwright's nth() locators on the same controls.
    if (tab === "codeReview") {
      await expect(pane.getByRole("button", { name: "GitHub 实例，当前：github.com", exact: true })).toBeEnabled();
    }
    await checkMenus(page, pane);
    visited[tab] = await pane.locator("button.mc-select-trigger:visible:enabled").count();
    if (tab === "browser") await checkBrowserPages(pane);
    if (tab === "shortcuts") await checkShortcutRows(page, pane);
  });
  await page.locator(".settings-back-button").click();
  await expect(page.locator("main.settings-center")).toBeHidden();
  await expect(page.getByRole("textbox", { name: "消息输入" })).toBeVisible();
  await writeFile(info.outputPath("settings-navigation.json"), JSON.stringify(visited));
});
