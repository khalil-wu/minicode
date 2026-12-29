import { expect, type ElectronApplication, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../../../..");

/** Select the exact build under test without replacing a running app's dist. */
export function frontendFile(specFile?: string): string {
  return path.resolve(specFile || process.env.MINICODE_E2E_FRONTEND_FILE
    || process.env.MINICODE_FRONTEND_DIST_FILE || path.join(root, "frontend/dist/index.html"));
}

/** A file override takes precedence over the development URL in desktop's loader. */
export function electronFrontendEnv(developmentUrl = "", specFile?: string) {
  const override = specFile || process.env.MINICODE_E2E_FRONTEND_FILE || process.env.MINICODE_FRONTEND_DIST_FILE;
  return {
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

/** Code runs in a child WebContentsView. Read the active source tab and its
 * rendered lines from that window, including while the host switches modes. */
export async function sourceEditor(app: ElectronApplication, page: Page, file: string) {
  const owner = await app.browserWindow(page);
  const view = await owner.evaluateHandle(window => window.contentView.children.find((child: Electron.View) =>
    "webContents" in child && /^http:\/\/127\.0\.0\.1:\d+\//.test((child as Electron.WebContentsView).webContents.getURL()),
  ) as Electron.WebContentsView | undefined);
  await owner.dispose();
  const read = () => view.evaluate(async (child, name) => {
    if (!child || child.webContents.isDestroyed()) throw new Error("Code view closed");
    return child.webContents.executeJavaScript('(' + ((filename: string) => {
      const tab = document.querySelector(".part.editor .editor-group-container.active .tab.active");
      const editor = [...document.querySelectorAll<HTMLElement>(".part.editor .monaco-editor[data-uri]")]
        .find(element => decodeURIComponent(element.dataset.uri!).endsWith("/" + filename) && element.clientWidth);
      if (!editor || !tab?.textContent?.includes(filename)) return null;
      return { text: [...editor.querySelectorAll(".view-lines .view-line")]
        .map(line => line.textContent?.replace(/\u00a0/g, " ").trimEnd()).join("\n").trimEnd(),
        dirty: tab.classList.contains("dirty") };
    }).toString() + ')(' + JSON.stringify(name) + ')') as Promise<{ text: string; dirty: boolean } | null>;
  }, path.basename(file));
  return { read, dispose: () => view.dispose(), insert: (text: string) => view.evaluate(async (child, value) => {
    const contents = child!.webContents;
    contents.focus();
    await contents.insertText(value);
  }, text) };
}
