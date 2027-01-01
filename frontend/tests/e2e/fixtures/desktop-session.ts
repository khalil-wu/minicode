import { _electron, expect, test as base, type Dialog, type ElectronApplication, type Page } from "@playwright/test";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { electronFrontendEnv, isolatedElectronArgs, pythonExecutable } from "./electron";

const root = path.resolve(import.meta.dirname, "../../../..");
const electron = createRequire(path.join(root, "desktop/package.json"))("electron") as string;
type Profile = "primary" | "alternate";
type Desktop = { app: ElectronApplication; page: Page; profile: string; restart: (target?: Profile, options?: { cancelLocalRestore?: boolean }) => Promise<Page> };

export const test = base.extend<{ desktop: Desktop }>({
  desktop: async ({}, use, info) => {
    const profiles = new Map<Profile, string>();
    const prepareProfile = async (target: Profile) => {
      const existing = profiles.get(target);
      if (existing) return existing;
      const directory = await mkdtemp(path.join(tmpdir(), "mc-desktop-"));
      profiles.set(target, directory);
      await Promise.all([
        mkdir(path.join(directory, "codex"), { recursive: true }),
        mkdir(path.join(directory, "claude"), { recursive: true }),
      ]);
      await writeFile(path.join(directory, "desktop-preferences.json"), JSON.stringify({
        localeOverride: "zh-CN", defaultTaskDirectory: directory, confirmBeforeClose: "never", miniQuickChatEnabled: false,
      }));
      return directory;
    };
    try {
      let profile = await prepareProfile("primary");
      const socket = createServer();
      await new Promise<void>((resolve, reject) => socket.once("error", reject).listen(0, "127.0.0.1", resolve));
      const port = (socket.address() as { port: number }).port;
      await new Promise<void>(resolve => socket.close(() => resolve()));
      const { ELECTRON_RUN_AS_NODE: _nodeMode, ...environment } = process.env;
      const launch = (cancelLocalRestore = false) => {
        const launchEnv = {
          ...environment,
          MINICODE_E2E_CANCEL_LOCAL_RESTORE: cancelLocalRestore ? "1" : "0",
          CODEX_HOME: path.join(profile, "codex"),
          CLAUDE_CONFIG_DIR: path.join(profile, "claude"),
        };
        return _electron.launch({
          executablePath: electron, args: isolatedElectronArgs(path.join(import.meta.dirname, "offscreen-desktop.cjs"), profile),
          cwd: path.join(root, "desktop"),
          env: { ...launchEnv, ...electronFrontendEnv("", undefined, launchEnv), MINICODE_PYTHON: pythonExecutable(),
            MINICODE_USER_DATA_DIR: profile, MINICODE_STATE_ROOT: profile, MINICODE_BACKEND_PORT: String(port),
            MINICODE_CONFIG_DIR: path.join(profile, "config"),
            MINICODE_SYSTEM_CONFIG_FILE: path.join(profile, "system.toml"), MINICODE_REQUIREMENTS_FILE: path.join(profile, "requirements.toml"),
            MINICODE_MANAGED_SETTINGS_DIR: path.join(profile, "managed"), LLM_PROVIDER: "custom", CUSTOM_MODEL: "", CUSTOM_BASE_URL: "",
            CUSTOM_API_KEY: "", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "" },
        });
      };
      const errors: string[] = [];
      const ready = async (app: ElectronApplication) => {
        // The launch handle can still refer to Electron's bootstrap context.
        // Wait for the connected application before querying the main process.
        const page = await app.firstWindow();
        page.on("pageerror", error => errors.push(error.message));
        await page.waitForFunction(() => {
          const state = (window as any).__zustandStore?.getState();
          return state?.isConnected && state.composerDraftsReady;
        }, null, { timeout: 45_000 });
        const isolation = await app.evaluate(({ app }) => ({
          testKeychain: app.commandLine.hasSwitch("use-mock-keychain"),
          credentials: process.env.MINICODE_CREDENTIALS_STORE, codexCredentials: process.env.CODEX_CREDENTIALS_STORE,
          pythonKeyring: process.env.PYTHON_KEYRING_BACKEND,
          requested: app.commandLine.getSwitchValue("user-data-dir"),
          profile: app.getPath("userData"), session: app.getPath("sessionData"),
          userData: process.env.MINICODE_USER_DATA_DIR, state: process.env.MINICODE_STATE_ROOT, config: process.env.MINICODE_CONFIG_DIR,
        }));
        expect(isolation).toMatchObject({ profile, userData: profile, state: profile, config: path.join(profile, "config") });
        if (process.platform === "darwin") expect(isolation).toMatchObject({
          testKeychain: true, requested: profile,
          credentials: "ephemeral", codexCredentials: "ephemeral", pythonKeyring: "keyring.backends.null.Keyring",
        });
        if (environment.MINICODE_E2E_ISOLATION_ROOT) expect(isolation.session).toBe(path.join(profile, "session-data"));
        return page;
      };
      let app = await launch();
      let running = true;
      const close = async () => {
        if (!running) return;
        // Electron resumes the close after it has committed pending drafts.
        // Playwright's automatic beforeunload response races that acknowledgement.
        const context = app.context();
        const observeUnload = (dialog: Dialog) => { expect(dialog.type()).toBe("beforeunload"); };
        context.on("dialog", observeUnload);
        try {
          await app.close();
        } finally {
          context.off("dialog", observeUnload);
        }
        running = false;
      };
      try {
        let page = await ready(app);
        await use({
          get app() { return app; }, get page() { return page; }, get profile() { return profile; },
          async restart(target, options) {
            const next = target ? await prepareProfile(target) : profile;
            await close();
            profile = next;
            app = await launch(options?.cancelLocalRestore);
            running = true;
            page = await ready(app);
            return page;
          },
        });
        expect(errors).toEqual([]);
        if (info.status !== info.expectedStatus) await page.screenshot({ path: info.outputPath("desktop-failure.png"), timeout: 3000 }).catch(() => {});
      } catch (error) {
        if (running) await app.windows()[0]?.screenshot({ path: info.outputPath("desktop-failure.png"), timeout: 3000 }).catch(() => {});
        throw error;
      } finally {
        await close();
      }
    } finally {
      const cleanup = await Promise.allSettled(Array.from(profiles.values(), directory =>
        rm(directory, { recursive: true, force: true, maxRetries: 3 })));
      const failures = cleanup.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, "Failed to clean up disposable desktop profiles");
    }
  },
});
