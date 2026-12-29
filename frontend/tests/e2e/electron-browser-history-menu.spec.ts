import { _electron, expect, test, type ElectronApplication } from "@playwright/test";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isolatedElectronArgs, electronFrontendEnv, pythonExecutable } from "./fixtures/electron";

const root = path.resolve(import.meta.dirname, "../../..");
const electron = createRequire(path.join(root, "desktop/package.json"))("electron") as string;

test("browser history menus open from their triggers and keep settings active", async ({}) => {
  test.setTimeout(60_000);
  const profile = await mkdtemp(path.join(tmpdir(), "minicode-browser-history-"));
  const workspace = path.join(profile, "workspace");
  let app: ElectronApplication | undefined;
  try {
    await mkdir(workspace);
    await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({
      localeOverride: "zh-CN", defaultTaskDirectory: workspace, confirmBeforeClose: "never", miniQuickChatEnabled: false,
    }));
    await writeFile(path.join(profile, "browser-history.json"), JSON.stringify([
      { id: "fixture-agent", url: "http://127.0.0.1/agent", title: "Agent fixture visit", visitTime: Date.now(), source: "agent" },
      { id: "fixture-other", url: "http://127.0.0.1/other", title: "Other fixture visit", visitTime: Date.now() - 1000, source: "other" },
    ]));
    const socket = createServer();
    await new Promise<void>(resolve => socket.listen(0, "127.0.0.1", resolve));
    const port = (socket.address() as { port: number }).port;
    await new Promise<void>(resolve => socket.close(() => resolve()));
    const { ELECTRON_RUN_AS_NODE: _nodeMode, ...environment } = process.env;
    app = await _electron.launch({ executablePath: electron, cwd: path.join(root, "desktop"),
      args: isolatedElectronArgs(path.join(import.meta.dirname, "fixtures/offscreen-desktop.cjs"), profile),
      env: { ...environment, ...electronFrontendEnv(), MINICODE_PYTHON: pythonExecutable(),
        MINICODE_USER_DATA_DIR: profile, MINICODE_BACKEND_PORT: String(port), MINICODE_CONFIG_DIR: path.join(profile, "config"),
        MINICODE_SYSTEM_CONFIG_FILE: path.join(profile, "system.toml"), MINICODE_REQUIREMENTS_FILE: path.join(profile, "requirements.toml"),
        MINICODE_MANAGED_SETTINGS_DIR: path.join(profile, "managed"), LLM_PROVIDER: "custom", CUSTOM_API_KEY: "", CUSTOM_BASE_URL: "", CUSTOM_MODEL: "",
      } });
    const page = await app.firstWindow();
    await page.waitForFunction(() => (window as any).__zustandStore?.getState().isConnected);
    await page.keyboard.press("ControlOrMeta+,");
    await page.locator('button[data-settings-panel="browser"]').click();
    await page.getByRole("button", { name: "管理浏览历史" }).click();
    const history = page.locator(".settings-browser-history");
    const filter = history.getByRole("button", { name: "筛选浏览历史" });
    const menu = page.getByRole("menu");
    const agent = history.getByRole("link", { name: "打开 Agent fixture visit" });
    const other = history.getByRole("link", { name: "打开 Other fixture visit" });
    await expect(agent).toBeVisible();
    await expect(other).toBeVisible();
    await filter.click();
    await expect(menu.getByRole("menuitemradio", { name: "全部" })).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(filter).toBeFocused();
    await expect(history).toBeVisible();
    await filter.press("Enter");
    await menu.getByRole("menuitemradio", { name: "智能体" }).click();
    await expect(filter).toHaveAccessibleName("筛选浏览历史记录：智能体");
    await expect(agent).toBeVisible();
    await expect(other).toBeHidden();
    await filter.click();
    await expect(menu.getByRole("menuitemradio", { name: "智能体" })).toHaveAttribute("aria-checked", "true");
    await menu.getByRole("menuitemradio", { name: "其他" }).click();
    await expect(agent).toBeHidden();
    await expect(other).toBeVisible();
    const actions = history.getByRole("button", { name: "Other fixture visit 的操作" });
    await actions.click();
    await expect(menu.getByRole("menuitem", { name: "打开页面" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(actions).toBeFocused();
    await expect(history).toBeVisible();
    await actions.click();
    await menu.getByRole("menuitem", { name: "从历史记录中移除" }).click();
    await expect(other).toBeHidden();
    await filter.click();
    await menu.getByRole("menuitemradio", { name: "全部" }).click();
    await expect(agent).toBeVisible();
    await expect(other).toBeHidden();
    const search = history.getByRole("textbox", { name: "搜索浏览历史记录" });
    await search.fill("Other fixture visit");
    await expect(history.getByText("没有匹配的页面")).toBeVisible();
    await history.getByRole("button", { name: "清空搜索" }).click();
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("");
    await expect(agent).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "管理浏览历史" })).toBeVisible();
  } finally {
    await app?.close();
    await rm(profile, { recursive: true, force: true });
  }
});
