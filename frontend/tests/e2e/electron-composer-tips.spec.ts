import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/desktop-session";
import { openSidebarDestination } from "./fixtures/sidebar-destination";

// Only the completed turn and the ChatGPT in-conversation offer are fixtures.
// The conversation, ProseMirror editor, scheduler and navigation are real.
async function startConversation(page: Page) {
  await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
  await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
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
