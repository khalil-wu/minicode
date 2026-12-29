import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/desktop-session";

const connection = {
  id: "agy-google", provider: "antigravity", name: "Antigravity", enabled: true, state: "ready",
  can_run: true, binary_path: "", runtime: { available: true }, auth: { status: "signed_in", label: "Google" },
  models: Object.entries({
    Neon: ["High", "XHigh", "Medium", "Low"], Carbon: ["Medium", "High", "Low"], Helium: ["High", "XHigh"],
  }).flatMap(([name, levels]) => levels.map(level => ({
    id: `${name}-${level}`.toLowerCase(), name: `Gemini ${name} (${level})`,
  }))),
};

async function picker(page: Page) {
  // Electron owns the beforeunload acknowledgement while saving the draft.
  page.on("dialog", dialog => { expect(dialog.type()).toBe("beforeunload"); });
  // Supply only the discovery response. The draft and its restart recovery use
  // the production store and the isolated Electron profile.
  await page.route("**/api/official-agents", route => route.fulfill({ json: { connections: [connection], providers: [] } }));
  const trigger = page.locator(".composer-model-select:visible").first();
  await trigger.waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event("official-agents:connections-changed")));
  return {
    trigger,
    rows: page.locator(".composer-model-official-group button"),
    control: page.locator("[data-reasoning-slider]"),
    views: page.locator(".composer-model-views"),
    async assertTier(name: string, level: string, id: string) {
      await expect(trigger).toHaveAccessibleName(`模型与推理强度：Gemini ${name}，${level}`);
      const account = await page.evaluate(() => {
        const state = (window as any).__zustandStore.getState();
        return state.conversationDrafts[state.activeConversationDraftId]?.officialAccount;
      });
      expect(account).toEqual({ connectionId: connection.id, provider: connection.provider, label: connection.name, model: id });
    },
  };
}

test("Antigravity Gemini effort changes keep the real draft model through keyboard, menu and restart", async ({ desktop }) => {
  const { trigger, rows, control, views, assertTier } = await picker(desktop.page);
  await trigger.click();
  if (await views.getAttribute("data-view") === "simple") await views.locator(".composer-model-view-toggle").click();
  await expect(rows).toHaveText(["Gemini Neon", "Gemini Carbon", "Gemini Helium"]);
  await rows.first().click();
  await assertTier("Neon", "高", "neon-high");
  await control.press("ArrowRight");
  await expect(control).toBeFocused();
  await assertTier("Neon", "极高", "neon-xhigh");
  await control.press("Enter");
  await expect(views).toHaveCount(0);
  await trigger.click();
  await views.locator(".composer-model-view-toggle").click();
  await expect(rows.first()).toHaveAttribute("aria-checked", "true");
  await expect(views.getByRole("menuitemradio", { name: "neon-xhigh" })).toHaveCount(0);
  await rows.nth(1).click();
  await assertTier("Carbon", "中", "carbon-medium");
  await control.press("ArrowRight");
  await assertTier("Carbon", "高", "carbon-high");
  await views.locator(".composer-model-view-toggle").click();
  await rows.last().click();
  await assertTier("Helium", "高", "helium-high");
  await control.press("ArrowRight");
  await assertTier("Helium", "极高", "helium-xhigh");
  await views.locator(".composer-model-view-toggle").click();
  await rows.first().click();
  await assertTier("Neon", "极高", "neon-xhigh");
  await desktop.page.keyboard.press("Escape");
  await expect(views).toHaveCount(0);
  const next = await picker(await desktop.restart());
  await next.assertTier("Neon", "极高", "neon-xhigh");
  await next.trigger.click();
  await expect(next.views.locator(".composer-effort-thumb")).toHaveAttribute("aria-valuenow", "3");
});

test("General and search can hide and restore Gemini levels without an API catalog or an extra account read", async ({ desktop }) => {
  test.setTimeout(90_000);
  const { page } = desktop;
  let reads = 0;
  page.on("request", request => { if (new URL(request.url()).pathname === "/api/official-agents") reads++; });
  const { trigger, rows, views, assertTier } = await picker(page);
  await trigger.click();
  if (await views.getAttribute("data-view") === "simple") await views.locator(".composer-model-view-toggle").click();
  await rows.first().click();
  await assertTier("Neon", "高", "neon-high");
  await page.keyboard.press("Escape");

  const sidebar = page.locator(".settings-workspace-sidebar");
  const settings = async (count: number) => {
    await page.keyboard.press("ControlOrMeta+,");
    const search = sidebar.getByRole("searchbox");
    await search.fill("可用推理级别");
    await sidebar.locator(".settings-search-result").filter({ hasText: "可用推理级别" }).click();
    const levels = page.locator("#general-available-reasoning-efforts").getByRole("button");
    await expect(levels).toHaveAccessibleName(`可用推理级别，当前：已选择 ${count} 个`);
    return levels;
  };
  const before = reads;
  const levels = await settings(4);
  const menu = page.getByRole("menu", { name: "可用推理级别" });
  const hide = async (name: string, remaining: number) => {
    await levels.click();
    const item = menu.getByRole("menuitemcheckbox", { name, exact: true });
    await expect(item).toHaveAttribute("aria-checked", "true");
    await item.click();
    await expect(levels).toHaveAccessibleName(`可用推理级别，当前：已选择 ${remaining} 个`);
    await expect(levels).toBeEnabled();
  };
  await hide("高", 3);
  await hide("极高", 2);
  expect(reads).toBe(before);
  await sidebar.locator(".settings-back-button").click();
  await assertTier("Neon", "高", "neon-high");
  await trigger.click();
  await expect(views.locator(".composer-effort-thumb")).toHaveAttribute("aria-valuenow", "2");
  await views.locator(".composer-model-view-toggle").click();
  await expect(rows).toHaveText(["Gemini Neon", "Gemini Carbon"]);
  await rows.last().click();
  await assertTier("Carbon", "中", "carbon-medium");
  await page.keyboard.press("Escape");

  await settings(2);
  await hide("中", 1);
  await hide("轻度", 0);
  const retained = await page.evaluate(async () => (await (window as any).__MINICODE_RUNTIME__.desktop.preferences.get()).enabledReasoningEfforts);
  expect(retained).toEqual(["ultra", "persistent"]);
  await sidebar.locator(".settings-back-button").click();
  await trigger.click();
  await expect(rows).toHaveText(["Gemini Carbon"]);
  await rows.first().click();
  await expect(rows.first()).toBeFocused();
  await assertTier("Carbon", "中", "carbon-medium");
  await page.keyboard.press("Escape");

  await settings(0);
  await levels.click();
  await menu.getByRole("menuitem", { name: "使用默认设置", exact: true }).click();
  await expect(levels).toHaveAccessibleName("可用推理级别，当前：已选择 4 个");
  await sidebar.locator(".settings-back-button").click();
  await trigger.click();
  await views.locator(".composer-model-view-toggle").click();
  await expect(rows).toHaveText(["Gemini Neon", "Gemini Carbon", "Gemini Helium"]);
  await expect(rows.nth(1)).toHaveAttribute("aria-checked", "true");
});
