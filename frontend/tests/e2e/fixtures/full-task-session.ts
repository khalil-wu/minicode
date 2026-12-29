import { _electron, expect, test as base, type ElectronApplication } from "@playwright/test";
import { cp, lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { electronFrontendEnv, isolatedElectronArgs, pythonExecutable } from "./electron";

const desktop = path.resolve(import.meta.dirname, "../../../../desktop");
const electron = createRequire(path.join(desktop, "package.json"))("electron") as string;

// Only the task's own files and the renderer's IndexedDB drafts cross launches.
// Never use a retained directory as the profile for a mock keychain.
async function copyTaskState(from: string, to: string, session: string, restoring: boolean) {
  const drafts = path.join("session-data", "IndexedDB");
  const sessionDrafts = path.join(session, "IndexedDB");
  const retainedDrafts = path.join(restoring ? from : to, drafts);
  const entries = ["data", "settings.json", "desktop-preferences.json"].map(name =>
    [path.join(from, name), path.join(to, name)]);
  if (restoring) {
    // Previously completed manual tests stored IndexedDB directly in userData.
    const source = await lstat(retainedDrafts).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    entries.push([source ? retainedDrafts : path.join(from, "IndexedDB"), sessionDrafts]);
  } else {
    entries.push([sessionDrafts, retainedDrafts]);
  }
  for (const [source, destination] of entries) {
    if (await realpath(source) !== source) throw new Error("Expected task data without linked directories");
    await cp(source, destination, {
      recursive: true, force: false, errorOnExist: true,
      async filter(file) {
        const stat = await lstat(file);
        if (stat.isSymbolicLink()) throw new Error("Refusing to copy linked task data");
        return stat.isFile() || stat.isDirectory();
      },
    });
  }
}

type Options = {
  out: string;
  file: string;
  restore?: boolean;
  provider?: Record<string, string>;
};

type TaskSession = { profile: string; launch: (options: Options) => Promise<ElectronApplication>; close: () => Promise<void> };

export const test = base.extend<{ task: TaskSession }>({
  task: async ({}, use) => {
    const profile = await mkdtemp(path.join(await realpath(tmpdir()), "mc-task-"));
    const session = process.env.MINICODE_E2E_ISOLATION_ROOT ? path.join(profile, "session-data") : profile;
    let running: ElectronApplication | undefined;
    let retained: string | undefined;
    async function close() {
      if (!running) return;
      await running.close();
      running = undefined;
      if (retained) await copyTaskState(profile, retained, session, false);
    }
    async function launch({ out, file, provider, restore }: Options) {
      const state = path.join(out, "state");
      if (restore) {
        await copyTaskState(state, profile, session, true);
      } else {
        await mkdir(state);
        retained = state;
      }
      const server = createServer();
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      const port = (server.address() as AddressInfo).port;
      await new Promise<void>(resolve => server.close(() => resolve()));
      const { ELECTRON_RUN_AS_NODE: _node, MINICODE_REAL_E2E_API_KEY: _input, ...env } = process.env;
      running = await _electron.launch({
        executablePath: electron, cwd: desktop,
        args: isolatedElectronArgs(path.join(import.meta.dirname, "inactive-desktop.cjs"), profile),
        env: {
          ...env, CUSTOM_API_KEY: "", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "", ...provider,
          ...electronFrontendEnv("", file), MINICODE_PYTHON: pythonExecutable(),
          MINICODE_USER_DATA_DIR: profile, MINICODE_STATE_ROOT: profile, MINICODE_CONFIG_DIR: path.join(out, "config"),
          MINICODE_BACKEND_PORT: String(port), PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8",
        },
      });
      // Electron owns the beforeunload handshake while persisting pending drafts.
      running.context().on("dialog", dialog => { expect(dialog.type()).toBe("beforeunload"); });
      const paths = await running.evaluate(({ app }) => ({
        profile: app.getPath("userData"), session: app.getPath("sessionData"),
        userData: process.env.MINICODE_USER_DATA_DIR, state: process.env.MINICODE_STATE_ROOT, config: process.env.MINICODE_CONFIG_DIR,
        mock: app.commandLine.hasSwitch("use-mock-keychain"), requested: app.commandLine.getSwitchValue("user-data-dir"),
        vault: process.env.MINICODE_CREDENTIALS_STORE, codex: process.env.CODEX_CREDENTIALS_STORE,
        keyring: process.env.PYTHON_KEYRING_BACKEND,
      }));
      expect(paths).toMatchObject({ profile, session, userData: profile, state: profile, config: path.join(out, "config") });
      if (process.platform === "darwin") expect(paths).toMatchObject({
        mock: true, requested: profile, vault: "ephemeral", codex: "ephemeral", keyring: "keyring.backends.null.Keyring",
      });
      return running;
    }
    try {
      await use({ profile, launch, close });
    } finally {
      try { await close(); }
      finally { await rm(profile, { recursive: true, force: true, maxRetries: 3 }); }
    }
  },
});
