import { _electron, expect, test, type ElectronApplication } from "@playwright/test";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { electronFrontendEnv, pythonExecutable } from "./electron-fixtures";

const root = path.resolve(import.meta.dirname, "../../..");
const electron = createRequire(path.join(root, "desktop/package.json"))("electron") as string;

test("pressing the upper half of a sidebar close button keeps the icon and hit target centered", async ({}) => {
  test.setTimeout(60_000);
  const profile = await mkdtemp(path.join(tmpdir(), "minicode-tab-close-"));
  const workspace = path.join(profile, "workspace");
  let app: ElectronApplication | undefined;
  try {
    await mkdir(workspace);
    await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({
      localeOverride: "zh-CN", defaultTaskDirectory: workspace, confirmBeforeClose: "never", miniQuickChatEnabled: false,
    }));
    const socket = createServer();
    await new Promise<void>(resolve => socket.listen(0, "127.0.0.1", resolve));
    const port = (socket.address() as { port: number }).port;
    await new Promise<void>(resolve => socket.close(() => resolve()));
    const { ELECTRON_RUN_AS_NODE: _nodeMode, ...environment } = process.env;
    app = await _electron.launch({ executablePath: electron, cwd: path.join(root, "desktop"),
      args: [path.join(import.meta.dirname, "fixtures/offscreen-desktop.cjs")],
      env: { ...environment, ...electronFrontendEnv(), MINICODE_PYTHON: pythonExecutable(),
        MINICODE_USER_DATA_DIR: profile, MINICODE_BACKEND_PORT: String(port), MINICODE_CONFIG_DIR: path.join(profile, "config"),
        MINICODE_SYSTEM_CONFIG_FILE: path.join(profile, "system.toml"), MINICODE_REQUIREMENTS_FILE: path.join(profile, "requirements.toml"),
        MINICODE_MANAGED_SETTINGS_DIR: path.join(profile, "managed"), LLM_PROVIDER: "custom", CUSTOM_API_KEY: "", CUSTOM_BASE_URL: "", CUSTOM_MODEL: "",
      } });
    const page = await app.firstWindow();
    await page.waitForFunction(() => (window as any).__zustandStore?.getState().isConnected);
    const composer = page.locator("[data-composer-input]:visible").first();
    await composer.fill("Unsent draft");
    const tabs = page.locator('[data-panel-tab-present="true"] [data-sidebar-tab-frame="browser"]');
    for (const count of [1, 2, 3]) {
      await composer.press("ControlOrMeta+t");
      await expect(tabs).toHaveCount(count);
    }
    const selected = tabs.locator('button[role="tab"][aria-selected="true"]');
    const activeId = await selected.getAttribute("id");
    for (const active of [false, true]) {
      await composer.focus();
      const tab = tabs.and(page.locator(active ? '[data-active="true"]' : '[data-active="false"]')).last();
      await tab.hover();
      const close = tab.locator("[data-panel-tab-close]");
      await close.hover();
      const bounds = (await close.boundingBox())!;
      const x = bounds.x + bounds.width / 2;
      const y = bounds.y + bounds.height / 4;
      await page.mouse.move(x, y);
      const hoverBackground = await close.evaluate(button => getComputedStyle(button).backgroundColor);
      await page.mouse.down();
      try {
        const held = await close.evaluate((button, { x, y }) => {
          const center = (node: Element) => { const r = node.getBoundingClientRect(); return r.y + r.height / 2; };
          return { pressed: button.matches(":active"), hit: button.contains(document.elementFromPoint(x, y)),
            button: center(button), icon: center(button.querySelector("svg")!), tab: center(button.closest("[data-sidebar-tab-frame]")!) };
        }, { x, y });
        expect(held.pressed).toBe(true);
        expect(held.button).toBeCloseTo(bounds.y + bounds.height / 2, 1);
        expect(held.icon).toBeCloseTo(held.tab, 1);
        expect(held.hit).toBe(true);
        await expect(composer).toBeFocused();
        await expect(close).toHaveAttribute("tabindex", "-1");
        expect(await close.evaluate(button => getComputedStyle(button).backgroundColor)).not.toBe(hoverBackground);
      } finally { await page.mouse.up(); }
      await expect(tabs).toHaveCount(active ? 1 : 2);
      if (!active) await expect(selected).toHaveAttribute("id", activeId!);
    }
    // After a drag, the visible order no longer matches the browser's creation order.
    const keys = () => tabs.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-workspace-tab-key")));
    await composer.press("ControlOrMeta+t");
    await expect(tabs).toHaveCount(2);
    await expect(page.getByRole("textbox", { name: "搜索或输入网址" })).toBeFocused();
    const [first, second] = await keys();
    // Address focus precedes the width animation. Resolve a stable hit on
    // the new tab so the pointer cannot land on its expanding neighbour.
    const dragSource = tabs.last().getByRole("tab");
    await dragSource.hover({ position: { x: 18, y: 13 } });
    const to = (await tabs.first().boundingBox())!;
    await page.mouse.down();
    expect(await dragSource.evaluate(button => button.matches(":active"))).toBe(true);
    await page.mouse.move(to.x + 8, to.y + 13, { steps: 12 });
    await page.mouse.up();
    await expect.poll(keys).toEqual([second, first]);
    for (const label of ["在右侧新建标签页", "复制标签页"]) {
      const before = await keys();
      await tabs.first().click({ button: "right" });
      await page.getByRole("menuitem", { name: label, exact: true }).click();
      await expect(tabs).toHaveCount(before.length + 1);
      await expect(tabs.nth(1).getByRole("tab")).toHaveAttribute("aria-selected", "true");
      const after = await keys();
      expect(before).not.toContain(after[1]);
      expect(after.filter((_, index) => index !== 1)).toEqual(before);
      await expect(page.getByRole("textbox", { name: "搜索或输入网址" })).toBeFocused();
    }
    await expect(composer).toHaveText("Unsent draft");
  } finally {
    await app?.close();
    await rm(profile, { recursive: true, force: true });
  }
});
