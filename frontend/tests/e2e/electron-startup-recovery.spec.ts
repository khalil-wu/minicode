import { _electron, expect, test, type ElectronApplication } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { isolatedElectronArgs, electronFrontendEnv } from "./fixtures/electron";

const desktop = path.resolve(import.meta.dirname, "../../../desktop");
const electron = createRequire(path.join(desktop, "package.json"))("electron") as string;

test("startup recovery can reveal logs, retry a failed sidecar, and quit on the first click", async ({}, testInfo) => {
  const profile = await mkdtemp(path.join(tmpdir(), "minicode-startup-"));
  const log = path.join(profile, "desktop.log");
  let app: ElectronApplication | undefined;
  try {
    await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({
      miniQuickChatEnabled: false, confirmBeforeClose: "never", defaultTaskDirectory: profile,
    }));
    const { ELECTRON_RUN_AS_NODE: _nodeMode, ...environment } = process.env;
    app = await _electron.launch({ executablePath: electron, cwd: desktop,
      args: isolatedElectronArgs(path.join(import.meta.dirname, "fixtures/offscreen-desktop.cjs"), profile),
      env: { ...environment, ...electronFrontendEnv(), MINICODE_USER_DATA_DIR: profile,
        MINICODE_CONFIG_DIR: path.join(profile, "config"), MINICODE_STATE_ROOT: profile,
        MINICODE_SKIP_BACKEND: "0", MINICODE_BACKEND_HOST: "127.0.0.1",
        MINICODE_PYTHON: path.join(profile, "missing-python"),
      },
    });
    const desktopApp = app;
    const recoveryPage = () => desktopApp.windows().find(page => page.url().endsWith("/startup-error.html"));
    await expect.poll(() => !!recoveryPage()).toBe(true);
    const recovery = recoveryPage()!;
    await expect(recovery.locator("#logPath")).toContainText("desktop.log");
    await expect.poll(() => desktopApp.windows().length).toBe(1);
    await desktopApp.evaluate(({ shell }) => {
      shell.showItemInFolder = file => { (globalThis as any).revealedDesktopLog = file; };
    });
    await recovery.getByRole("button", { name: "Open desktop log" }).click();
    await expect.poll(() => desktopApp.evaluate(() => (globalThis as any).revealedDesktopLog)).toBe(log);
    await recovery.getByRole("button", { name: "Retry startup" }).click();
    await expect.poll(() => readFile(log, "utf8")).toContain("startup attempt failed (startup-retry)");
    await expect(recovery.getByRole("button", { name: "Retry startup" })).toBeEnabled();
    await expect.poll(() => desktopApp.windows().length).toBe(1);
    await recovery.screenshot({ path: testInfo.outputPath("retry.png") });
    const closed = desktopApp.waitForEvent("close", { timeout: 5_000 });
    await Promise.all([closed, recovery.getByRole("button", { name: "Quit MiniCode" }).click()]);
    app = undefined;
    expect(await readFile(log, "utf8")).not.toMatch(/cleanup failed|shutdown failed/);
  } finally {
    if (app) await app.evaluate(({ app }) => app.exit(1)).catch(() => {});
    await testInfo.attach("desktop.log", { path: log }).catch(() => {});
    await rm(profile, { recursive: true, force: true });
  }
});
