import { expect, type ElectronApplication, type Page } from "@playwright/test";
import { createRequire } from "node:module";
import { realpath, writeFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../../../..");

const { isolatedElectronArgs, isolatedCredentialEnv }: {
  isolatedElectronArgs(entry: string, profile: string): string[];
  isolatedCredentialEnv(launch?: NodeJS.ProcessEnv): Record<string, string>;
} = createRequire(import.meta.url)(path.join(root, "desktop/tests/support/isolated-electron.js"));

export { isolatedElectronArgs };

export function cancelledLocalRestores(app: ElectronApplication) {
  return app.evaluate((_, filename) => {
    const load = process.getBuiltinModule("node:module").createRequire(filename);
    return load.cache[filename]?.exports.cancelledLocalRestores as number | undefined;
  }, path.join(import.meta.dirname, "offscreen-desktop.cjs"));
}

/** Select the exact build under test without replacing a running app's dist. */
export function frontendFile(specFile?: string): string {
  return path.resolve(specFile || process.env.MINICODE_E2E_FRONTEND_FILE
    || process.env.MINICODE_FRONTEND_DIST_FILE || path.join(root, "frontend/dist/index.html"));
}

/** A file override takes precedence over the development URL in desktop's loader. */
export function electronFrontendEnv(developmentUrl = "", specFile?: string, launchEnv?: NodeJS.ProcessEnv) {
  const override = specFile || process.env.MINICODE_E2E_FRONTEND_FILE || process.env.MINICODE_FRONTEND_DIST_FILE;
  return {
    ...isolatedCredentialEnv(launchEnv),
    MINICODE_FRONTEND_URL: override ? "" : developmentUrl,
    MINICODE_FRONTEND_DIST_FILE: frontendFile(specFile),
  };
}

/** Use the same explicit host runtime for desktop and independent fixture IO. */
export function pythonExecutable(): string {
  return process.env.MINICODE_PYTHON || path.join(root,
    process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python");
}

/** Emit a real command in the host shell's language, preserving its IO and exit. */
export function hostShellCommand(windowsCommand: string, posixCommand: string): string {
  return process.platform === "win32" ? windowsCommand : posixCommand;
}

export interface NativeComposerPickerCall {
  ownerId: number;
  title: string;
  properties: string[];
  selectedPaths: string[];
}

export async function pickComposerFiles(app: ElectronApplication, page: Page, selectedPaths: string[], evidenceFile: string) {
  // Supply the operating-system selection, then exercise the production
  // picker IPC, stat/readFile, upload and composer ownership chain.
  await app.evaluate(({ dialog }, filePaths) => {
    const state = { original: dialog.showOpenDialog, calls: [] as NativeComposerPickerCall[] };
    (globalThis as any).__minicodeControlledNativePicker = state;
    dialog.showOpenDialog = (async (owner: any, options: any) => {
      state.calls.push({ ownerId: owner.id, title: options.title, properties: options.properties, selectedPaths: filePaths });
      return { canceled: false, filePaths };
    }) as typeof dialog.showOpenDialog;
  }, selectedPaths);
  let calls: NativeComposerPickerCall[] = [];
  try {
    await page.locator(".composer-container:visible").getByRole("button", { name: "添加文件等内容" }).click();
    await page.getByRole("menuitem", { name: "文件和文件夹" }).click();
    await expect.poll(() => app.evaluate(() => (globalThis as any).__minicodeControlledNativePicker.calls.length)).toBe(1);
    calls = await app.evaluate(() => (globalThis as any).__minicodeControlledNativePicker.calls);
    expect(calls[0]).toMatchObject({ title: "文件和文件夹", selectedPaths,
      properties: process.platform === "darwin" ? ["openFile", "openDirectory", "multiSelections"] : ["openFile", "multiSelections"] });
    expect(calls[0].ownerId).toBe(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].id));
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().attachments[0]?.status), { timeout: 20_000 }).toBe("ready");
  } finally {
    await app.evaluate(({ dialog }) => {
      dialog.showOpenDialog = (globalThis as any).__minicodeControlledNativePicker.original;
      delete (globalThis as any).__minicodeControlledNativePicker;
    });
    await writeFile(evidenceFile, JSON.stringify({
      boundary: "Electron dialog.showOpenDialog selection only", calls, pickerRestored: true,
    }, null, 2));
  }
}

/** Resolve the visible native Code view once. A window retains hidden source
 * views for previous workspaces and can also own local browser previews. */
export async function sourceWorkbench(app: ElectronApplication, page: Page) {
  const owner = await app.browserWindow(page);
  try {
    return await owner.evaluateHandle(window => window.contentView.children.find((child: Electron.View) => {
      if (!child.getVisible() || !("webContents" in child)) return false;
      const contents = (child as Electron.WebContentsView).webContents;
      return !contents.isDestroyed() && /^http:\/\/127\.0\.0\.1:\d+\//.test(contents.getURL())
        && /[\\/]minicode-vscode-[a-f0-9]+$/.test(contents.session.storagePath ?? "");
    }) as Electron.WebContentsView | undefined);
  } finally {
    await owner.dispose();
  }
}

/** Keep the original view available for reads while the host switches modes. */
export async function sourceEditor(app: ElectronApplication, page: Page, file: string) {
  const target = { path: (await realpath(file)).split(path.sep).join("/"), windows: process.platform === "win32" };
  const view = await sourceWorkbench(app, page);
  const read = () => view.evaluate(async (child, target) => {
    if (!child || child.webContents.isDestroyed()) throw new Error("Code view closed");
    return child.webContents.executeJavaScript('(' + ((target: { path: string; windows: boolean }) => {
      const group = document.querySelector(".part.editor .editor-group-container.active");
      const tab = group?.querySelector(".tab.active");
      if (!group || !tab?.textContent?.includes(target.path.split("/").at(-1)!)) return null;
      const editor = [...group.querySelectorAll<HTMLElement>(".monaco-editor[data-uri]")]
        .find(element => {
          if (!element.clientWidth) return false;
          const file = decodeURIComponent(new URL(element.dataset.uri!).pathname);
          return target.windows ? file.replace(/^\/(?=[A-Za-z]:\/)/, "").toLowerCase() === target.path.toLowerCase() : file === target.path;
        });
      if (!editor) return null;
      return { text: [...editor.querySelectorAll(".view-lines .view-line")]
        .map(line => line.textContent?.replace(/\u00a0/g, " ").trimEnd()).join("\n").trimEnd(),
        dirty: tab.classList.contains("dirty") };
    }).toString() + ')(' + JSON.stringify(target) + ')') as Promise<{ text: string; dirty: boolean } | null>;
  }, target);
  const insert = async (text: string) => {
    if (!await read()) throw new Error("Code file is not active");
    await view.evaluate(async (child, value) => {
      if (!child?.getVisible() || child.webContents.isDestroyed()) throw new Error("Code view is not visible");
      child.webContents.focus();
      await child.webContents.insertText(value);
    }, text);
  };
  return { read, insert, dispose: () => view.dispose() };
}
