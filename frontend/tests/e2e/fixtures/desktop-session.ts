import { _electron, expect, test as base, type ElectronApplication, type Page } from "@playwright/test";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { electronFrontendEnv, isolatedElectronArgs, pythonExecutable } from "./electron";

const root = path.resolve(import.meta.dirname, "../../../..");
const electron = createRequire(path.join(root, "desktop/package.json"))("electron") as string;
type Desktop = { app: ElectronApplication; page: Page; profile: string; restart: () => Promise<Page> };

export const test = base.extend<{ desktop: Desktop }>({
  desktop: async ({}, use, info) => {
    const profile = await mkdtemp(path.join(tmpdir(), "mc-desktop-"));
    try {
      const socket = createServer();
      await new Promise<void>((resolve, reject) => socket.once("error", reject).listen(0, "127.0.0.1", resolve));
      const port = (socket.address() as { port: number }).port;
      await new Promise<void>(resolve => socket.close(() => resolve()));
      await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({
        localeOverride: "zh-CN", defaultTaskDirectory: profile, confirmBeforeClose: "never", miniQuickChatEnabled: false,
      }));
      const { ELECTRON_RUN_AS_NODE: _nodeMode, ...environment } = process.env;
      const launch = () => _electron.launch({
        executablePath: electron, args: isolatedElectronArgs(path.join(import.meta.dirname, "offscreen-desktop.cjs"), profile),
        cwd: path.join(root, "desktop"),
        env: { ...environment, ...electronFrontendEnv(), MINICODE_PYTHON: pythonExecutable(),
          MINICODE_USER_DATA_DIR: profile, MINICODE_BACKEND_PORT: String(port), MINICODE_CONFIG_DIR: path.join(profile, "config"),
          MINICODE_SYSTEM_CONFIG_FILE: path.join(profile, "system.toml"), MINICODE_REQUIREMENTS_FILE: path.join(profile, "requirements.toml"),
          MINICODE_MANAGED_SETTINGS_DIR: path.join(profile, "managed"), LLM_PROVIDER: "custom", CUSTOM_MODEL: "", CUSTOM_BASE_URL: "",
          CUSTOM_API_KEY: "", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "" },
      });
      const errors: string[] = [];
      const ready = async (app: ElectronApplication) => {
        if (process.platform === "darwin") {
          const isolation = await app.evaluate(({ app }) => ({
            testKeychain: app.commandLine.hasSwitch("use-mock-keychain"),
            profile: app.getPath("userData"),
          }));
          expect(isolation).toEqual({ testKeychain: true, profile });
        }
        const page = await app.firstWindow();
        page.on("pageerror", error => errors.push(error.message));
        await page.waitForFunction(() => (window as any).__zustandStore?.getState().isConnected, null, { timeout: 45_000 });
        return page;
      };
      let app = await launch();
      try {
        let page = await ready(app);
        await use({
          get app() { return app; }, get page() { return page; }, profile,
          async restart() {
            await app.close();
            app = await launch();
            page = await ready(app);
            return page;
          },
        });
        expect(errors).toEqual([]);
        if (info.status !== info.expectedStatus) await page.screenshot({ path: info.outputPath("desktop-failure.png"), timeout: 3000 }).catch(() => {});
      } catch (error) {
        await app.windows()[0]?.screenshot({ path: info.outputPath("desktop-failure.png"), timeout: 3000 }).catch(() => {});
        throw error;
      } finally {
        await app.close();
      }
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  },
});
