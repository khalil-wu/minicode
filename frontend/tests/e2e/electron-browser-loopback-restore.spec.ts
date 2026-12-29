import { chromium, expect, test, type Browser } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test as desktopTest } from "./fixtures/desktop-session";
import { isolatedElectronArgs, electronFrontendEnv, pythonExecutable } from "./fixtures/electron";

const desktop = path.resolve(import.meta.dirname, "../../../desktop");
const electron = createRequire(path.join(desktop, "package.json"))("electron") as string;

async function openLoopbackFixtures() {
  const visits = [0, 0];
  const servers = ["Restore fixture", "Sibling fixture"].map((title, index) =>
    createServer((request, response) => {
      if (request.url !== "/app") { response.writeHead(404); response.end(); return; }
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(`<!doctype html><title>${title}</title><h1>${title} ${++visits[index]}</h1>`);
    }));
  try {
    const urls: string[] = [];
    for (const server of servers) {
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      urls.push("http://127.0.0.1:" + (server.address() as { port: number }).port + "/app");
    }
    return { urls, visits, close };
  } catch (error) {
    await close();
    throw error;
  }

  async function close() {
    for (const server of servers) {
      server.closeAllConnections();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
}

test("a suspended manual loopback tab reaches the first restored document and reloads", async ({}, info) => {
  test.setTimeout(90_000);
  let app: ChildProcess | undefined;
  let browser: Browser | undefined;
  const { urls, visits, close } = await openLoopbackFixtures();
  let profile: string | undefined;
  try {
    profile = await mkdtemp(path.join(tmpdir(), "mc-resume-"));
    await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({
      localeOverride: "zh-CN", defaultTaskDirectory: profile, confirmBeforeClose: "never", miniQuickChatEnabled: false,
    }));
    const { ELECTRON_RUN_AS_NODE: _nodeMode, ...env } = process.env;
    // Playwright's default focus emulation marks hidden pages as captured.
    // Keep the production capture guard and attach without those overrides.
    app = spawn(electron, [
      "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1",
      ...(process.platform === "linux" ? ["--password-store=basic"] : []),
      ...(env.MINICODE_DISABLE_CHROMIUM_SANDBOX === "1" ? ["--no-sandbox"] : []),
      ...isolatedElectronArgs(path.join(import.meta.dirname, "fixtures/offscreen-desktop.cjs"), profile),
    ], { cwd: desktop, stdio: ["ignore", "ignore", "pipe"], env: {
      ...env, ...electronFrontendEnv(), MINICODE_PYTHON: pythonExecutable(), MINICODE_USER_DATA_DIR: profile,
      MINICODE_BACKEND_PORT: "0", MINICODE_CONFIG_DIR: path.join(profile, "config"),
      MINICODE_SYSTEM_CONFIG_FILE: path.join(profile, "system.toml"), MINICODE_REQUIREMENTS_FILE: path.join(profile, "requirements.toml"),
      MINICODE_MANAGED_SETTINGS_DIR: path.join(profile, "managed"), LLM_PROVIDER: "custom", CUSTOM_MODEL: "", CUSTOM_BASE_URL: "",
      CUSTOM_API_KEY: "", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "",
    } });
    const endpoint = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Electron did not announce its local endpoint")), 10_000);
      const error = () => { clearTimeout(timeout); reject(new Error("Electron quit before connecting")); };
      app!.once("error", error).once("exit", error);
      app!.stderr!.on("data", chunk => {
        const url = String(chunk).match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)/)?.[1];
        if (url) { clearTimeout(timeout); resolve(url); }
      });
    });
    browser = await chromium.connectOverCDP(endpoint, { noDefaults: true });
    const context = browser.contexts()[0];
    const page = context.pages()[0] ?? await context.waitForEvent("page");
    await page.waitForFunction(() => (window as any).__zustandStore?.getState().isConnected, null, { timeout: 30_000 });
    await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
    await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
    await page.evaluate(() => (window as any).__zustandStore.getState().setRightStackTab("browser"));
    const address = page.getByRole("textbox", { name: "搜索或输入网址", exact: true });
    await address.fill(urls[0]);
    await address.press("Enter");
    const tab = page.getByRole("tab", { name: /Restore fixture/ });
    await expect(tab).toBeVisible();
    const source = await page.evaluate(async url => {
      const conversationId = (window as any).__zustandStore.getState().conversationId;
      const tabs = await (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.list({ conversationId });
      return { id: tabs.find((item: { url: string }) => item.url === url).id, conversationId };
    }, urls[0]);
    const state = () => page.evaluate(async source => {
      const value = await (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.getLifecycleState(source);
      return value.tabs.find((item: { id: string }) => item.id === source.id);
    }, source);
    const original = context.pages().find(candidate => candidate.url() === urls[0])!;
    await expect(original.getByRole("heading")).toHaveText("Restore fixture 1");
    await page.keyboard.press("ControlOrMeta+t");
    await expect(address).toHaveValue("");
    await address.fill(urls[1]);
    await address.press("Enter");
    await expect(page.getByRole("tab", { name: /Sibling fixture/ })).toBeVisible();
    await expect.poll(async () => {
      const { reasons } = (await state()).protection;
      return Object.keys(reasons).filter(key => reasons[key]);
    }).toEqual([]);
    const requested = await page.evaluate(source =>
      (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.suspendTab(source), source);
    expect(requested.requested).toBe(true);
    await expect.poll(async () => (await state()).isSuspended).toBe(true);
    await expect.poll(() => original.isClosed()).toBe(true);
    await tab.click();
    await expect.poll(() => visits[0]).toBe(2);
    await expect.poll(async () => (await state()).isRestoring).toBe(false);
    await expect.poll(() => context.pages().some(candidate => candidate.url() === urls[0])).toBe(true);
    const fresh = context.pages().find(candidate => candidate.url() === urls[0])!;
    await expect(fresh.getByRole("heading")).toHaveText("Restore fixture 2");
    await page.getByRole("button", { name: "重新加载页面", exact: true }).click();
    await expect(fresh.getByRole("heading")).toHaveText("Restore fixture 3");
    expect(visits).toEqual([3, 1]);
    await page.screenshot({ path: info.outputPath("restored-loopback.png") });
  } finally {
    await browser?.close().catch(() => {});
    if (app?.pid && app.exitCode === null && app.signalCode === null) {
      const exited = once(app, "exit");
      const timer = setTimeout(() => app?.kill("SIGKILL"), 5_000);
      app.kill("SIGTERM");
      await exited.finally(() => clearTimeout(timer));
    }
    await close();
    if (profile) await rm(profile, { recursive: true, force: true });
  }
});

desktopTest("manual loopback history follows toolbar and menu choices between distinct origins", async ({ desktop }, info) => {
  desktopTest.setTimeout(90_000);
  const { app, page } = desktop;
  const { urls, visits, close } = await openLoopbackFixtures();
  try {
    await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
    await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
    await page.evaluate(() => (window as any).__zustandStore.getState().setRightStackTab("browser"));
    const address = page.getByRole("textbox", { name: "搜索或输入网址", exact: true });
    const navigation = page.getByRole("group", { name: "导航", exact: true });
    const back = navigation.getByRole("button", { name: "返回", exact: true });
    const forward = navigation.getByRole("button", { name: "前进", exact: true });
    await address.fill(urls[0]);
    await address.press("Enter");
    await expect(page.getByRole("tab", { name: /Restore fixture/ })).toBeVisible();
    const guest = app.context().pages().find(candidate => candidate.url() === urls[0])!;
    const heading = guest.getByRole("heading");
    await expect(heading).toHaveText("Restore fixture 1");
    const documents: number[] = [];
    guest.on("response", response => {
      if (response.request().isNavigationRequest()) documents.push(response.status());
    });
    await address.fill(urls[1]);
    await address.press("Enter");
    await expect(heading).toHaveText("Sibling fixture 1");
    await back.click();
    await expect(heading).toHaveText(/^Restore fixture /);
    const reloadedVisit = visits[0] + 1;
    await navigation.getByRole("button", { name: "重新加载页面", exact: true }).click();
    await expect(heading).toHaveText(`Restore fixture ${reloadedVisit}`);
    await forward.click();
    await expect(heading).toHaveText(/^Sibling fixture /);
    await back.click({ button: "right" });
    const item = page.getByRole("menuitem", { name: /Restore fixture/ });
    await expect(item).toBeVisible();
    await page.screenshot({ path: info.outputPath("loopback-history-menu.png") });
    await item.click();
    await expect(heading).toHaveText(/^Restore fixture /);
    await forward.press("ArrowDown");
    await page.getByRole("menuitem", { name: /Sibling fixture/ }).click();
    await expect(heading).toHaveText(/^Sibling fixture /);
    await expect(guest).toHaveURL(urls[1]);
    await expect(address).toHaveValue(urls[1].slice("http://".length));
    // A history traversal can be served from the back-forward cache. The
    // initial navigation and explicit reload must both reach the server.
    expect(documents.length).toBeGreaterThanOrEqual(2);
    expect(new Set(documents)).toEqual(new Set([200]));
    await page.screenshot({ path: info.outputPath("loopback-history.png") });
    // The old port is no longer the source tab's current manual target.
    // An explicit modified click can restore it into a fresh background view.
    const count = visits[0];
    await back.click({ modifiers: ["ControlOrMeta"] });
    await expect.poll(() => visits[0]).toBe(count + 1);
    const findCopy = () => app.context().pages().find(candidate => candidate !== guest && candidate.url() === urls[0]);
    await expect.poll(() => Boolean(findCopy())).toBe(true);
    await expect(findCopy()!.getByRole("heading")).toHaveText(`Restore fixture ${count + 1}`);
    await expect(guest).toHaveURL(urls[1]);
    await expect(page.getByRole("tab", { name: /Sibling fixture/ })).toHaveAttribute("aria-selected", "true");
    await page.screenshot({ path: info.outputPath("loopback-copy.png") });
  } finally {
    await close();
  }
});
