import { _electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isolatedElectronArgs, electronFrontendEnv, pythonExecutable, sourceEditor } from "./fixtures/electron";

const root = path.resolve(import.meta.dirname, "../../..");
const electron = createRequire(path.join(root, "desktop/package.json"))("electron") as string;
const input = (page: Page) => page.getByRole("textbox", { name: "消息输入", exact: true });
const snapshot = (page: Page) => page.evaluate(() => {
  const state = (window as any).__zustandStore.getState();
  const sidebar = document.querySelector(state.settingsOpen ? ".settings-workspace-sidebar" : ".mc-sidebar-left");
  if (!sidebar) throw new Error(`Missing desktop sidebar (mode=${state.appMode}, settings=${state.settingsOpen}, viewport=${innerWidth})`);
  const rail = document.querySelector(".mc-navigation-rail");
  return { width: state.leftSidebarWidth, expanded: state.leftSidebarExpandedWidth,
    conversationId: state.conversationId, draft: state.draft,
    attachments: state.attachments.map((item: any) => ({ id: item.id, name: item.name, status: item.status })),
    owner: window.__MINICODE_RUNTIME__!.windowOwnerId,
    geometry: { sidebar: sidebar.getBoundingClientRect().width, rail: rail?.getBoundingClientRect().width ?? 0,
      viewport: innerWidth, dpr: devicePixelRatio, uiFont: getComputedStyle(sidebar).fontFamily },
    legacy: localStorage.getItem("minicode.layout.left-expanded-width") };
});

async function settle(page: Page) {
  await page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.allSettled(document.getAnimations().filter(animation =>
      animation.effect?.getComputedTiming().iterations !== Infinity).map(animation => animation.finished));
  });
}

test("host width survives legacy migration, independent windows, settings and cold restart with drafts", async ({}, testInfo) => {
  test.setTimeout(180_000);
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), "minicode-sidebar-host-e2e-")));
  const workspace = path.join(profile, "workspace");
  const preferenceFile = path.join(profile, "desktop-preferences.json");
  await mkdir(path.join(workspace, ".vscode"), { recursive: true });
  await writeFile(path.join(workspace, ".vscode/settings.json"), JSON.stringify({ "files.autoSave": "off" }));
  await mkdir(path.join(profile, "data"));
  await writeFile(path.join(profile, "data/trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
  await writeFile(path.join(profile, "settings.json"), JSON.stringify({ agent: { code_mode_only: false } }));
  await writeFile(preferenceFile, JSON.stringify({ localeOverride: "zh-CN", defaultTaskDirectory: workspace, confirmBeforeClose: "never" }));
  await writeFile(path.join(workspace, "sidebar-draft.ts"), "export const saved = true;\n");
  const evidence: Record<string, any> = { pageErrors: [], snapshots: {}, hostWrites: [] };
  let app: ElectronApplication | undefined, primary: Page | undefined;
  const preferences = async () => JSON.parse(await readFile(preferenceFile, "utf8"));
  const capture = async (page: Page, name: string) => {
    await settle(page);
    evidence.snapshots[name] = await snapshot(page);
    const nativeWindow = await app!.browserWindow(page);
    const image = await nativeWindow.evaluate(async window => (await window.webContents.capturePage()).toPNG().toString("base64"));
    await writeFile(testInfo.outputPath(`${name}.png`), Buffer.from(image, "base64"));
  };
  const ready = async (page: Page) => {
    page.on("pageerror", error => evidence.pageErrors.push(error.message));
    // Electron's will-prevent-unload owner already handles this after committing drafts.
    page.on("dialog", dialog => { if (dialog.type() !== "beforeunload") void dialog.dismiss(); });
    await page.waitForFunction(() => (window as any).__zustandStore?.getState().isConnected);
    await expect(page.locator(".mc-sidebar-left")).toBeVisible();
    await settle(page);
  };
  const start = async () => {
    const socket = createServer(); await new Promise<void>(resolve => socket.listen(0, "127.0.0.1", resolve));
    const port = (socket.address() as { port: number }).port;
    await new Promise<void>(resolve => socket.close(() => resolve()));
    const { ELECTRON_RUN_AS_NODE: _nodeMode, ...environment } = process.env;
    app = await _electron.launch({ executablePath: electron,
      args: isolatedElectronArgs(path.join(root, "frontend/tests/e2e/fixtures/offscreen-desktop.cjs"), profile), cwd: path.join(root, "desktop"),
      env: { ...environment, MINICODE_PYTHON: pythonExecutable(),
        MINICODE_USER_DATA_DIR: profile, MINICODE_BACKEND_PORT: String(port),
        ...electronFrontendEnv(),
        MINICODE_CONFIG_DIR: path.join(profile, "config"), MINICODE_SYSTEM_CONFIG_FILE: path.join(profile, "absent.toml"),
        MINICODE_REQUIREMENTS_FILE: path.join(profile, "absent-requirements.toml"), MINICODE_MANAGED_SETTINGS_DIR: path.join(profile, "managed"),
        LLM_PROVIDER: "custom", CUSTOM_API_KEY: "", CUSTOM_BASE_URL: "", CUSTOM_MODEL: "", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "",
      } });
    primary = await app.firstWindow();
    await ready(primary);
    return primary;
  };
  const openWindow = async (page: Page) => {
    const next = app!.waitForEvent("window");
    await page.evaluate(async () => {
      await window.__MINICODE_RUNTIME__!.desktop!.windowControls.openConversation((window as any).__zustandStore.getState().conversationId);
    });
    const opened = await next; await ready(opened); return opened;
  };
  const reload = async (page: Page) => {
    const loaded = page.waitForEvent("domcontentloaded");
    await (await app!.browserWindow(page)).evaluate(window => window.webContents.reload());
    await loaded; await ready(page);
  };
  const drag = async (page: Page, delta: number, owner = ".mc-sidebar-left") => {
    // The old workspace can still be visible while the settings chunk mounts.
    const handle = page.locator(owner + " .mc-sidebar-left-resize-handle:visible");
    await expect(handle).toHaveCount(1);
    await settle(page);
    const box = (await handle.boundingBox())!;
    const before = await preferences();
    await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
    await expect(handle.locator('[data-panel-resizer="vertical"]')).toHaveCSS("cursor", "col-resize");
    await page.mouse.down();
    await expect(handle).toHaveAttribute("data-resizing", "true");
    await page.mouse.move(box.x + box.width - 2 + delta, box.y + box.height / 2, { steps: 5 });
    expect((await preferences()).sidebarWidth).toBe(before.sidebarWidth);
    await page.mouse.up(); await settle(page);
    const state = await snapshot(page);
    await expect.poll(() => preferences().then(value => value.sidebarWidth)).toBe(state.expanded);
    evidence.hostWrites.push(state.expanded);
    return state.expanded;
  };
  try {
    const first = await start();
    const initial = await snapshot(first);
    expect(initial.width).toBe(260);
    expect(initial.geometry.rail).toBe(0);
    // Codex w3cH.R aligns the title and actions to the reading direction.
    const heading = first.locator(".mc-sidebar-left .mc-sidebar-project-heading:has(.mc-sidebar-section-actions)").first();
    await heading.hover();
    const insets = await heading.evaluate(row => {
      const original = row.getAttribute("dir");
      const measure = (dir: "ltr" | "rtl") => {
        row.setAttribute("dir", dir);
        const { left, right } = row.getBoundingClientRect();
        const title = row.querySelector(".mc-sidebar-project-label")!.getBoundingClientRect();
        const actions = row.querySelector(".mc-sidebar-section-actions")!.getBoundingClientRect();
        return dir === "ltr" ? [title.left - left, right - actions.right] : [right - title.right, actions.left - left];
      };
      try { return { ltr: measure("ltr"), rtl: measure("rtl") }; }
      finally {
        if (original === null) row.removeAttribute("dir");
        else row.setAttribute("dir", original);
      }
    });
    expect(insets).toEqual({ ltr: [8, 6], rtl: [8, 6] });
    const projects = first.locator('[data-app-action-sidebar-section-heading="Projects"]');
    const toggle = projects.getByRole("heading", { name: "项目", level: 2 }).getByRole("button");
    await toggle.press("Enter");
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(projects).toHaveAttribute("data-app-action-sidebar-section-collapsed", "true");
    await expect.poll(() => first.evaluate(() =>
      JSON.parse(localStorage.getItem("minicode.sidebar.conversations.state") ?? "{}")?.collapsedGroups,
    )).toContain("builtin:projects");
    // Seed an existing pre-migration profile; subsequent writes use actual pointer/IPC paths.
    await first.evaluate(() => {
      localStorage.setItem("minicode.layout.left-width", "0");
      localStorage.setItem("minicode.layout.left-expanded-width", "373.75");
    });
    await reload(first);
    await expect(projects).toHaveAttribute("data-app-action-sidebar-section-collapsed", "true");
    await toggle.press("Space");
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(projects).toHaveAttribute("data-app-action-sidebar-section-collapsed", "false");
    expect((await snapshot(first)).width).toBe(373.75);
    expect((await preferences()).sidebarWidth).toBe(373.75);
    await first.evaluate(workspace => (window as any).__zustandStore.getState().createConversation({
      bindWorkspace: true, workspaceRoot: workspace, appMode: "cowork",
    }), workspace);
    await expect.poll(() => snapshot(first).then(value => Boolean(value.conversationId))).toBe(true);
    const file = path.join(workspace, "sidebar-draft.ts");
    const workbench = (page: Page) => expect(page.locator('[data-source-workbench="vscode"]'))
      .toHaveAttribute("data-source-status", "ready", { timeout: 45_000 });
    await first.evaluate(file => (window as any).__zustandStore.getState().openEditorFile(file), file);
    await workbench(first);
    const editor = await sourceEditor(app!, first, file);
    await expect.poll(editor.read, { timeout: 15_000 }).toEqual({ text: "export const saved = true;", dirty: false });
    await editor.insert("/* 保留编辑器草稿 */ ");
    const unsaved = { text: "/* 保留编辑器草稿 */ export const saved = true;", dirty: true };
    await expect.poll(editor.read).toEqual(unsaved);
    await first.evaluate(() => (window as any).__zustandStore.getState().setAppMode("cowork"));
    await input(first).fill("主窗口未发送草稿 — R01 012345");
    const transfer = await first.evaluateHandle(() => {
      const data = new DataTransfer(); data.items.add(new File(["Sidebar draft attachment"], "sidebar-draft.txt", { type: "text/plain" })); return data;
    });
    await first.locator(".composer-container").first().dispatchEvent("drop", { dataTransfer: transfer }); await transfer.dispose();
    await expect.poll(() => snapshot(first).then(value => value.attachments)).toMatchObject([{ name: "sidebar-draft.txt", status: "ready" }]);
    const authored = await snapshot(first);
    const second = await openWindow(first);
    expect((await snapshot(second)).width).toBe(373.75);
    expect((await snapshot(second)).owner).not.toBe(authored.owner);
    await input(second).fill("第二窗口的独立草稿");
    await (await app!.browserWindow(first)).evaluate(window => window.webContents.setZoomFactor(1.25));
    await settle(first);
    const firstWidth = await drag(first, 17.5);
    expect(Number.isInteger(firstWidth)).toBe(false);
    expect((await snapshot(second)).width).toBe(373.75);
    await second.getByRole("button", { name: "收起左侧栏", exact: true }).click();
    await second.getByRole("button", { name: "打开左侧栏", exact: true }).click();
    expect((await preferences()).sidebarWidth).toBe(firstWidth);
    await capture(second, "existing-window-independent");
    await first.getByRole("button", { name: "打开个人资料菜单", exact: true }).click();
    await first.getByRole("menuitem", { name: "设置", exact: true }).click();
    await first.waitForFunction(() => (window as any).__zustandStore.getState().settingsOpen);
    const settingsWidth = await drag(first, 13.5, ".settings-workspace-sidebar");
    await capture(first, "settings-shared-width");
    await first.keyboard.press("Escape");
    await first.waitForFunction(() => !(window as any).__zustandStore.getState().settingsOpen);
    await expect(input(first)).toHaveText(authored.draft);
    expect((await snapshot(first)).attachments).toEqual(authored.attachments);
    await expect.poll(editor.read).toEqual(unsaved);
    await editor.dispose();
    await reload(second);
    expect((await snapshot(second)).width).toBe(settingsWidth);
    await expect(input(second)).toHaveText("第二窗口的独立草稿");
    const secondWidth = await drag(second, 21.25);
    expect((await snapshot(first)).width).toBe(settingsWidth);
    const third = await openWindow(second);
    expect((await snapshot(third)).width).toBe(secondWidth);
    await capture(third, "new-window-host-width");
    await first.getByRole("button", { name: "收起左侧栏", exact: true }).click();
    expect((await preferences()).sidebarWidth).toBe(secondWidth);
    await app!.close(); app = undefined;
    const restarted = await start();
    expect((await snapshot(restarted)).width).toBe(secondWidth);
    await expect(input(restarted)).toHaveText(authored.draft);
    expect((await snapshot(restarted)).attachments).toEqual(authored.attachments);
    await restarted.evaluate(() => (window as any).__zustandStore.getState().setAppMode("code"));
    await workbench(restarted);
    const restored = await sourceEditor(app!, restarted, file);
    await expect.poll(restored.read, { timeout: 15_000 }).toEqual(unsaved);
    await restored.dispose();
    await restarted.evaluate(() => (window as any).__zustandStore.getState().setAppMode("cowork"));
    await expect(input(restarted)).toHaveText(authored.draft);
    expect(await readFile(path.join(workspace, "sidebar-draft.ts"), "utf8")).toBe("export const saved = true;\n");
    expect((await snapshot(restarted)).legacy).toBe("373.75");
    await capture(restarted, "cold-restart-draft-and-attachment");
    expect(await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some(window => window.isVisible()))).toBe(false);
    expect(evidence.pageErrors).toEqual([]);
    evidence.passed = true;
  } catch (error) {
    evidence.failure = String(error);
    throw error;
  } finally {
    try {
      evidence.preferences = await preferences();
      await writeFile(testInfo.outputPath("evidence.json"), JSON.stringify(evidence, null, 2));
      if (!evidence.passed && primary && !primary.isClosed()) {
        await primary.screenshot({ path: testInfo.outputPath("failure.png") }).catch(() => {});
      }
    } finally {
      try { await app?.close(); }
      finally { await rm(profile, { recursive: true, force: true }); }
    }
  }
});
