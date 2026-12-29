import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures/desktop-session";

test.describe.configure({ timeout: 150_000 });
const labels: Record<string, string> = {
  camera: "摄像头", microphone: "麦克风", geolocation: "位置", notifications: "通知", "clipboard-read": "剪贴板",
  localNetwork: "本地网络", loopbackNetwork: "设备上的应用", automaticDownloads: "自动下载", usb: "USB 设备",
  javascript: "JavaScript", images: "图片", popups: "弹出式窗口和重定向", sound: "声音", cookies: "第三方 Cookie",
  ads: "侵入性广告", backgroundSync: "后台同步", embeddedContent: "嵌入内容", handlers: "协议处理程序",
  pdfDocuments: "PDF 文档", insecureContent: "不安全内容", mediaKeySystem: "受保护内容 ID",
};
const decisions: Record<string, string> = {
  ask: "询问", allow: "允许", block: "阻止", "open-in-browser": "在浏览器中打开 PDF", download: "下载 PDF",
};
type Policy = {
  categories: { id: string; defaultSettings: string[]; allowedSettings: string[] }[];
  defaults: Record<string, string>;
  sites: { origin: string; settings: Record<string, string> }[];
};
// The renderer sends all mutations. Read back the main process policy over the real preload bridge.
const policy = (page: Page): Promise<Policy> => page.evaluate(() =>
  (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.getSitePolicy());
const button = (root: Page | Locator, name: string) => root.getByRole("button", { name, exact: true });

async function openSites(page: Page) {
  if (!await page.locator("main.settings-center").isVisible()) await page.keyboard.press("ControlOrMeta+,");
  await page.locator('button[data-settings-panel="browser"]').click();
  await button(page, "管理网站设置").click();
  const panel = page.getByRole("region", { name: "网站设置", exact: true });
  await expect(panel.getByRole("heading", { name: "网站设置", exact: true })).toBeVisible();
  return panel;
}

async function choose(page: Page, trigger: Locator, label: string) {
  await trigger.click();
  const list = page.getByRole("listbox");
  await list.getByRole("option", { name: label, exact: true }).click();
  await expect(list).toBeHidden();
}

test("every browser site category exposes the right controls and restores its native default", async ({ desktop: { page } }, info) => {
  const panel = await openSites(page);
  const initial = await policy(page);
  expect(initial.categories.map(item => item.id).sort()).toEqual(Object.keys(labels).sort());
  for (const name of ["其他权限", "其他内容设置"]) {
    const group = button(panel, name);
    await expect(group).toHaveAttribute("aria-expanded", "false");
    for (const state of [true, false, true]) {
      await group.click();
      await expect(group).toHaveAttribute("aria-expanded", String(state));
    }
  }
  const rows = panel.locator("button.settings-browser-site-row[aria-label]");
  await expect(rows).toHaveCount(initial.categories.length);
  const addSite = panel.getByRole("textbox", { name: "添加网站" });
  for (const { id, defaultSettings, allowedSettings } of initial.categories) await test.step(labels[id], async () => {
    const label = labels[id];
    const original = initial.defaults[id];
    const summary = id === "insecureContent" ? "默认阻止" : decisions[original];
    await button(panel, label + " " + summary).click();
    await expect(panel.getByRole("heading", { name: label, exact: true })).toBeVisible();
    const select = panel.locator("button.mc-select-trigger");
    await expect(addSite).toHaveCount(id === "pdfDocuments" ? 0 : 1);
    await expect(panel.getByRole("textbox", { name: "搜索网站权限" })).toHaveCount(id === "pdfDocuments" ? 0 : 1);
    await expect(select).toHaveCount(["pdfDocuments", "insecureContent"].includes(id) ? 1 : 2);
    if (id !== "insecureContent") {
      const trigger = select.first();
      await expect(trigger).toHaveAccessibleName(label + "，当前：" + decisions[original]);
      await trigger.click();
      const list = page.getByRole("listbox", { name: label, exact: true });
      await expect(list.getByRole("option")).toHaveText(defaultSettings.map(x => decisions[x]));
      await page.keyboard.press("Escape");
      await expect(list).toBeHidden();
      const other = defaultSettings.find(x => x !== original)!;
      expect(other).toBeDefined();
      for (const setting of [other, original]) {
        await choose(page, trigger, decisions[setting]);
        await expect(trigger).toHaveAccessibleName(label + "，当前：" + decisions[setting]);
        await expect.poll(async () => (await policy(page)).defaults).toEqual({ ...initial.defaults, [id]: setting });
      }
    } else await expect(panel).toContainText("默认阻止");
    if (id !== "pdfDocuments") {
      await expect(button(panel, "添加")).toBeDisabled();
      await select.last().click();
      await expect(page.getByRole("listbox").getByRole("option")).toHaveText(allowedSettings.map(x => decisions[x]));
      await page.keyboard.press("Escape");
      await expect(page.getByRole("listbox")).toBeHidden();
    }
    await page.screenshot({ path: info.outputPath("category-" + id + ".png") });
    await button(page.locator(".settings-panel-toolbar nav"), "网站设置").click();
    await expect(rows).toHaveCount(initial.categories.length);
  });
  expect(await policy(page)).toEqual(initial);
});

test("a site exception validates input, survives restart and resets camera and microphone independently", async ({ desktop }, info) => {
  const { page } = desktop;
  const panel = await openSites(page);
  const origin = "https://camera.example.test";
  const before = await policy(page);
  expect(before.sites).toEqual([]);
  await button(panel, "摄像头 询问").click();
  const address = panel.getByRole("textbox", { name: "添加网站" });
  const add = button(panel, "添加");
  await address.fill("   ");
  await expect(add).toBeDisabled();
  await address.fill("invalid address");
  await add.click();
  await expect(panel.getByRole("alert")).toBeVisible();
  await expect(address).toHaveValue("invalid address");
  expect(await policy(page)).toEqual(before);
  await address.fill(origin + "/docs");
  await choose(page, panel.locator("form .mc-select-trigger"), "阻止");
  await add.click();
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(address).toHaveValue("");
  const site = button(panel, origin + " 阻止");
  await expect(site).toBeVisible();
  const query = panel.getByRole("textbox", { name: "搜索网站权限" });
  await query.fill("absent");
  await expect(site).toHaveCount(0);
  await expect(panel).toContainText("未找到匹配的网站权限");
  await query.fill(" CAMERA ");
  await site.click();
  await expect(button(panel, "摄像头，当前：阻止")).toBeVisible();
  const mic = panel.getByRole("button", { name: /^麦克风，当前：默认设置/ });
  await choose(page, mic, "阻止");
  const expected = [{ origin, settings: { camera: "block", microphone: "block" } }];
  await expect.poll(async () => (await policy(page)).sites).toEqual(expected);
  await page.screenshot({ path: info.outputPath("site-detail.png") });
  const next = await desktop.restart();
  const reopened = await openSites(next);
  expect((await policy(next)).sites).toEqual(expected);
  await button(reopened, origin).click();
  await choose(next, button(reopened, "麦克风，当前：阻止"), "默认设置：询问");
  await expect.poll(async () => (await policy(next)).sites).toEqual([{ origin, settings: { camera: "block" } }]);
  await button(reopened, "重置权限").click();
  await expect.poll(() => policy(next)).toEqual(before);
  await expect(reopened.getByRole("heading", { name: origin, exact: true })).toBeVisible();
  await button(next.locator(".settings-panel-toolbar nav"), "网站设置").click();
  await expect(button(reopened, origin)).toHaveCount(0);
  await expect(reopened).toContainText("尚未保存网站权限");
});

test("a legacy renderer exception cannot override, reappear after or erase a native permission reset", async ({ desktop }) => {
  const { page } = desktop;
  const origin = "https://local-network.example.test";
  const legacyOnly = "https://stale.example.test";
  const key = "minicode.browser.extendedSitePolicy.v1";
  const legacy = JSON.stringify({
    defaults: { localNetwork: "block" },
    sites: { [origin]: { localNetwork: "allow" }, [legacyOnly]: { cookies: "allow" } },
  });
  const initial = await policy(page);
  await page.evaluate(async ({ key, legacy, origin }) => {
    localStorage.setItem(key, legacy);
    await (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser
      .setSitePolicy({ origin, category: "localNetwork", setting: "block" });
  }, { key, legacy, origin });
  const panel = await openSites(page);
  await button(panel, origin).click();
  const access = panel.locator('button[aria-label^="本地网络，当前："]');
  await expect(access).toHaveAccessibleName("本地网络，当前：阻止");
  await choose(page, access, "默认设置：询问");
  await expect(access).toHaveAccessibleName("本地网络，当前：默认设置：询问");
  await expect.poll(() => policy(page)).toEqual(initial);
  await button(page.locator(".settings-panel-toolbar nav"), "网站设置").click();
  await expect(button(panel, legacyOnly)).toHaveCount(0);
  await expect(button(panel, origin)).toHaveCount(0);
  await expect(panel).toContainText("尚未保存网站权限");
  const next = await desktop.restart();
  const reopened = await openSites(next);
  await expect(reopened).toContainText("尚未保存网站权限");
  expect(await policy(next)).toEqual(initial);
  expect(await next.evaluate(key => localStorage.getItem(key), key)).toBe(legacy);
});
