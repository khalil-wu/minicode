import { expect, type Page } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "./fixtures/desktop-session";
import { openSidebarDestination } from "./fixtures/sidebar-destination";

// Simulate a completed turn and the corresponding ChatGPT in-conversation offer.
// The conversation, ProseMirror editor, scheduler and navigation are real.
async function startConversation(page: Page) {
  const createdId = await page.evaluate(async () => {
    const store = (window as any).__zustandStore;
    const creating = store.getState().createConversation({ bindWorkspace: false, appMode: "cowork" });
    const conversationId = store.getState().pendingConversationCreateId;
    if (!await creating || !conversationId) throw new Error("Conversation creation failed");
    return conversationId;
  });
  // A restored conversation id can be visible until the new thread has loaded.
  await page.waitForFunction(id => {
    const state = (window as any).__zustandStore.getState();
    return state.conversationId === id && !state.pendingConversationSwitchId && !state.pendingConversationCreateId
      && state.conversations.some((item: { id: string }) => item.id === id);
  }, createdId);
  await expect(page.getByRole("textbox", { name: "消息输入", exact: true })).toBeVisible();
  await page.evaluate(() => {
    const store = (window as any).__zustandStore;
    const { conversationId } = store.getState();
    const messages = [
      { id: "question", turnId: "turn", role: "user", content: "整理本周进展", timestamp: 1, artifacts: [] },
      { id: "answer", turnId: "turn", role: "assistant", content: "整理完成。", timestamp: 2, artifacts: [],
        blocks: [{ type: "text", content: "整理完成。", source: "model_final", status: "completed" }] },
    ];
    store.setState({ messages, conversationMessages: { [conversationId]: messages } });
  });
}

async function offer(page: Page, id: string) {
  await page.evaluate(id => {
    const store = (window as any).__zustandStore;
    store.setState({ inConversationBeacon: {
      beacon: { beacon_id: "codex_composer_tip_" + id.replaceAll("-", "_"),
        ui_info: { type: "beacon_banner_info", dismiss_variant: "dismiss_on_send" } },
      eventMetadata: { conversationId: store.getState().conversationId, messageId: "answer" },
    } });
  }, id);
  await expect(page.getByTestId("composer-tip")).toHaveAttribute("data-tip-id", id);
}

test("the voice tip, footer and app shortcut share onboarding and never dictate on cancel", async ({ desktop }, info) => {
  const { page } = desktop;
  await startConversation(page);
  // Supply a local voice capability and reject any attempt to record.
  await page.evaluate(() => {
    const store = (window as any).__zustandStore;
    localStorage.removeItem("minicode.realtime.onboardingCompleted");
    localStorage.setItem("minicode.realtime.voice", "miko");
    (window as any).microphoneCalls = 0;
    navigator.mediaDevices.getUserMedia = async () => {
      (window as any).microphoneCalls++;
      throw new Error("Unexpected audio capture before consent");
    };
    store.setState({ runtimeCapabilities: { ...store.getState().runtimeCapabilities,
      realtime: { enabled: true, configured: true, transports: ["websocket"], version: "v2",
        model: "local-test", inputSampleRate: 24000, inputChannels: 1 } } });
  });
  const dialog = page.getByTestId("realtime-voice-onboarding-modal");
  const button = page.getByRole("button", { name: "开始语音聊天", exact: true });
  const input = page.getByRole("textbox", { name: "消息输入", exact: true });
  await offer(page, "voice-chat");
  await input.fill("语音草稿");
  await expect(page.getByTestId("composer-tip")).toHaveCount(0);
  await input.fill("");
  await expect(page.getByTestId("composer-tip-action")).toHaveText("开始语音");
  await page.getByTestId("composer-tip").screenshot({ path: info.outputPath("tip-voice.png") });
  await page.getByTestId("composer-tip-action").click();
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId("realtime-voice-option-marin")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("realtime-voice-option-miko")).toHaveCount(0);
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("composer-tip")).toHaveCount(0);
  await button.click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "关闭引导弹窗" }).click();
  await expect(dialog).toHaveCount(0);
  if (process.platform === "darwin") {
    await input.focus();
    await page.keyboard.press("Control+Shift+v");
    await expect(dialog.getByRole("button", { name: "关闭引导弹窗" })).toBeFocused();
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }
  await expect(input).toHaveText("");
  expect(await page.evaluate(() => [(window as any).microphoneCalls,
    localStorage.getItem("minicode.realtime.onboardingCompleted")])).toEqual([0, null]);

  // Switching the workspace version should reload the host catalog without
  // losing an existing preference that's only supported by the new version.
  await page.keyboard.press("ControlOrMeta+,");
  await page.locator('button[data-settings-panel="voice"]').click();
  const choose = page.getByTestId("voice-realtime-voice-choose");
  await expect(choose).toHaveText("Marin");
  await page.evaluate(() => {
    const store = (window as any).__zustandStore;
    const { runtimeCapabilities } = store.getState();
    store.setState({ runtimeCapabilities: { ...runtimeCapabilities,
      realtime: { ...runtimeCapabilities.realtime, version: "v3" } } });
  });
  await expect(choose).toHaveText("Miko");
  await choose.click();
  await expect(page.getByTestId("voice-realtime-voice-option-miko")).toHaveAttribute("aria-checked", "true");
  await expect(page.locator('[data-testid^="voice-realtime-voice-option-"]')).toHaveCount(26);
  await page.getByTestId("voice-realtime-voice-dialog").screenshot({ path: info.outputPath("voice-v3.png") });
  await page.getByTestId("voice-realtime-dialog-cancel").click();
  await expect(page.getByTestId("voice-realtime-voice-dialog")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(input).toBeVisible();
});

test("the extension offer opens Computer Use, and disabled notifications use the OS settings handoff", async ({ desktop }, info) => {
  const { app, page } = desktop;
  await startConversation(page);
  const tip = page.getByTestId("composer-tip");
  const action = page.getByTestId("composer-tip-action");
  const input = page.getByRole("textbox", { name: "消息输入", exact: true });
  await input.fill("未发送的内容");
  await offer(page, "browser-use");
  await expect(action).toHaveText("安装扩展程序");
  await tip.screenshot({ path: info.outputPath("tip-browser.png") });
  await action.click();
  await expect(page.locator(".settings-center-main")).toHaveAttribute("data-settings-panel", "computerUse");
  await expect(page.getByTestId("computer-use-desktop-default")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(tip).toHaveCount(0);
  await expect(input).toHaveText("未发送的内容");

  if (process.platform !== "darwin" && process.platform !== "win32") return;
  // Exercise preload, IPC and main.js. Substitute only the OS permission
  // response and the external handoff, never modifying the user's settings.
  const probe = await app.evaluateHandle(({ Notification, shell }) => {
    const descriptor = Object.getOwnPropertyDescriptor(Notification, "getPermissionStatus");
    const original = shell.openExternal;
    const calls: string[] = [];
    Object.defineProperty(Notification, "getPermissionStatus", { configurable: true, value: async () => "denied" });
    shell.openExternal = async value => { calls.push(value); };
    return { descriptor, original, calls };
  });
  try {
    await offer(page, "notifications");
    await expect(action).toHaveText("启用通知");
    await tip.screenshot({ path: info.outputPath("tip-notifications.png") });
    expect(await probe.evaluate(state => state.calls)).toEqual([]);
    await action.click();
    await expect.poll(() => probe.evaluate(state => state.calls)).toEqual([process.platform === "darwin"
      ? "x-apple.systempreferences:com.apple.Notifications-Settings.extension" : "ms-settings:notifications"]);
    await expect(tip).toHaveCount(0);
    await expect(input).toHaveText("未发送的内容");
  } finally {
    await app.evaluate(({ Notification, shell }, state) => {
      shell.openExternal = state.original;
      if (state.descriptor) Object.defineProperty(Notification, "getPermissionStatus", state.descriptor);
      else Reflect.deleteProperty(Notification, "getPermissionStatus");
    }, probe);
    await probe.dispose();
  }
});

test("web search keeps the unsent text and task tips go directly to a cancellable editor", async ({ desktop }, info) => {
  const { page } = desktop;
  await startConversation(page);
  const input = page.getByRole("textbox", { name: "消息输入", exact: true });
  const tip = page.getByTestId("composer-tip");
  const action = page.getByTestId("composer-tip-action");
  const draft = "本周报告 搜索网络，查找与此工作相关的最新信息。";
  await expect(tip).toHaveCount(0);
  await input.fill("本周报告");
  await offer(page, "web-search");
  await expect(action).toHaveText("搜索网页");
  await page.mouse.move(4, 4);
  await tip.screenshot({ path: info.outputPath("tip-search.png") });
  await tip.hover();
  await tip.getByRole("button", { name: "关闭提示" }).click();
  await expect(tip).toHaveCount(0);
  await expect(input).toHaveText("本周报告");
  await offer(page, "web-search");
  await action.click();
  await expect(tip).toHaveCount(0);
  await expect(input).toHaveText(draft);
  await expect(input).toBeFocused();

  await offer(page, "scheduled-tasks");
  await expect(action).toHaveText("安排任务");
  await action.click();
  const setup = page.getByRole("dialog", { name: "设置定时任务", exact: true });
  const prompt = setup.getByRole("textbox", { name: "说明…" });
  const cancel = setup.getByRole("button", { name: "取消", exact: true });
  await expect(setup).toBeVisible();
  await prompt.fill("只保存草稿");
  await page.screenshot({ path: info.outputPath("tip-task.png") });
  await cancel.click();
  await expect(setup).toBeHidden();
  await expect(page.getByTestId("scheduled-welcome-actions")).toBeVisible();
  const folder = page.getByRole("navigation", { name: "定时任务文件夹", exact: true });
  await folder.getByRole("button", { name: "添加", exact: true }).click();
  await expect(prompt).toHaveValue("只保存草稿");
  await cancel.click();
  const current = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
  await openSidebarDestination(page, "新聊天");
  await expect(input).toHaveText("");
  const row = page.locator(`[data-session-thread-id="${current}"]`);
  await row.click();
  await expect(input).toHaveText(draft);
  await expect(tip).toHaveCount(0);
});

test("connector tips prefill an editable plugin search and Escape keeps the conversation draft", async ({ desktop }, info) => {
  test.setTimeout(60_000);
  const { page } = desktop;
  await startConversation(page);
  const input = page.getByRole("textbox", { name: "消息输入", exact: true });
  const query = page.getByRole("textbox", { name: "搜索插件", exact: true });
  await input.fill("保留原聊天内容");
  for (const [id, search] of [["google-drive", "Google Drive"], ["gmail", "Gmail"], ["calendar", "Calendar"], ["plugins", ""]]) {
    await offer(page, id);
    await page.getByTestId("composer-tip-action").click();
    await expect(query).toHaveValue(search);
    if (id === "gmail") {
      await page.screenshot({ path: info.outputPath("tip-gmail.png") });
      await page.locator(".plugin-search-clear").click();
      await expect(query).toHaveValue("");
      await expect(query).toBeFocused();
    }
    await query.fill("保留到本次搜索结束");
    await query.press("Escape");
    await expect(query).toBeHidden();
    await expect(input).toHaveText("保留原聊天内容");
    await expect(page.getByTestId("composer-tip")).toHaveCount(0);
  }
  await offer(page, "multiple-active-threads");
  await page.getByTestId("composer-tip-action").click();
  await expect(input).toHaveText("");
  await expect(page.getByTestId("composer-tip")).toHaveCount(0);
  await page.locator("[data-session-row]").first().click();
  await expect(input).toHaveText("保留原聊天内容");
});

test("a Sites tip resolves the installed plugin and inserts its catalog identity without sending", async ({ desktop }, info) => {
  test.setTimeout(60_000);
  const id = "sites@openai-curated-remote";
  // Metadata-only package in the disposable profile. No external catalog or plugin code.
  const plugin = path.join(desktop.profile, "extensions", "plugins", "installed", id);
  const manifest = path.join(plugin, ".minicode-plugin");
  await mkdir(manifest, { recursive: true });
  await writeFile(path.join(manifest, "plugin.json"), JSON.stringify({ name: "sites", version: "1.0.0" }));
  await writeFile(path.join(desktop.profile, "settings.json"), JSON.stringify({
    feature_flags: { plugins: true }, plugins: { [id]: { enabled: true } },
  }));
  const page = await desktop.restart();
  await startConversation(page);
  const input = page.getByRole("textbox", { name: "消息输入", exact: true });
  await input.fill("网站主题");
  const inventory = page.waitForResponse(response => new URL(response.url()).pathname === "/api/plugins");
  await offer(page, "sites");
  const response = await inventory;
  expect(response.ok()).toBe(true);
  expect((await response.json()).plugins).toEqual(expect.arrayContaining([expect.objectContaining({ id, enabled: true, path: plugin })]));
  await page.getByTestId("composer-tip-action").click();
  await expect(input).toHaveText(/网站主题 根据这个想法创建网站：/);
  await expect(input).toBeFocused();
  const chip = input.locator("[data-composer-reference]");
  await expect(chip).toHaveCount(1);
  const reference = { kind: "plugin", configName: id, path: "plugin://" + id, pluginPath: plugin };
  expect(JSON.parse((await chip.getAttribute("data-composer-reference"))!)).toMatchObject(reference);
  const selected = () => page.evaluate(() => (window as any).__zustandStore.getState().selectedMentions);
  expect(await selected()).toMatchObject([reference]);
  await input.screenshot({ path: info.outputPath("tip-sites.png") });
  await input.press("ControlOrMeta+z");
  await expect(input).toHaveText("网站主题");
  expect(await selected()).toEqual([]);
});

test("a local skill tip appends a real mention and undoes the entire insertion", async ({ desktop }, info) => {
  test.setTimeout(60_000);
  const directory = path.join(desktop.profile, "config", "skills", "documents");
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, "SKILL.md");
  await writeFile(file, "---\nname: documents\ndescription: Local document fixture\n---\n\nDocument fixture.\n");
  const page = await desktop.restart();
  await startConversation(page);
  const input = page.getByRole("textbox", { name: "消息输入", exact: true });
  const chip = input.locator("[data-composer-reference]");
  await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().availableSkills
    .map((s: { path: string }) => s.path))).toContain(file);
  await input.fill("保留原文");
  await input.press("ControlOrMeta+a");
  await offer(page, "documents");
  await page.getByTestId("composer-tip-action").click();
  await expect(input).toBeFocused();
  await expect(input).toContainText("保留原文 将这项内容整理成我可以下载和分享的文档。");
  await expect(chip).toHaveCount(1);
  expect(JSON.parse((await chip.getAttribute("data-composer-reference"))!)).toMatchObject({ kind: "skill", name: "documents", path: file });
  const selected = () => page.evaluate(() => (window as any).__zustandStore.getState().selectedSkills);
  expect(await selected()).toMatchObject([{ name: "documents", path: file }]);
  await input.screenshot({ path: info.outputPath("tip-documents.png") });
  await input.press("ControlOrMeta+z");
  await expect(input).toHaveText("保留原文");
  await expect(chip).toHaveCount(0);
  expect(await selected()).toEqual([]);
  await expect(page.getByTestId("composer-tip")).toHaveCount(0);
});
