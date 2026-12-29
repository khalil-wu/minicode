import { expect, type ElectronApplication, type Page, type TestInfo } from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "./fixtures/desktop-session";
import { sourceEditor, sourceWorkbench } from "./fixtures/electron";

// Electron's window lifecycle owns beforeunload, including after a restart.
function followDesktopClose(page: Page) {
  page.on("dialog", dialog => { if (dialog.type() !== "beforeunload") void dialog.dismiss(); });
}

// Use the page's visible Code child even when the host retains older workspaces.
async function workbench(app: ElectronApplication, page: Page) {
  const view = await sourceWorkbench(app, page);
  try {
    return await view.evaluate(async child => {
      if (!child || child.webContents.isDestroyed()) return null;
      const ready = await child.webContents.executeJavaScript('!!document.querySelector(".monaco-workbench .explorer-folders-view")');
      return ready ? child.webContents.id : null;
    });
  } finally {
    await view.dispose();
  }
}

async function openFolder(app: ElectronApplication, page: Page, root: string) {
  const original = await app.evaluateHandle(({ dialog }) => dialog.showOpenDialog);
  await app.evaluate(({ dialog }, directory) => {
    dialog.showOpenDialog = async (...args: any[]) => args.at(-1)?.properties?.includes("openDirectory")
      ? { canceled: false, filePaths: [directory] } : { canceled: true, filePaths: [] };
  }, root);
  try {
    const before = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
    await page.keyboard.press("ControlOrMeta+o");
    await expect.poll(() => page.evaluate(() => {
      const state = (window as any).__zustandStore.getState();
      return { workspace: state.workingDirectory, mode: state.appMode, id: state.conversationId };
    }), { timeout: 25_000 }).toEqual({ workspace: root, mode: "code", id: expect.any(String) });
    const conversation = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
    expect(conversation).toBeTruthy();
    expect(conversation).not.toBe(before);
    await expect.poll(() => workbench(app, page), { timeout: 45_000 }).toEqual(expect.any(Number));
    return { conversation, id: (await workbench(app, page))! };
  } finally {
    await app.evaluate(({ dialog }, original) => { dialog.showOpenDialog = original; }, original);
    await original.dispose();
  }
}

async function clickSource(app: ElectronApplication, id: number, selector: string) {
  await expect.poll(() => app.evaluate(async ({ webContents }, { id, selector }) => {
    const view = webContents.fromId(id)!;
    const position = await view.executeJavaScript("(" + ((selector: string) => {
      const target = document.querySelector<HTMLElement>(selector);
      if (!target?.offsetWidth) return null;
      const rect = target.getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    }).toString() + ")(" + JSON.stringify(selector) + ")");
    if (!position) return false;
    view.focus();
    view.sendInputEvent({ type: "mouseMove", ...position });
    view.sendInputEvent({ type: "mouseDown", ...position, button: "left", clickCount: 1 });
    view.sendInputEvent({ type: "mouseUp", ...position, button: "left", clickCount: 1 });
    return true;
  }, { id, selector }), { timeout: 15_000 }).toBe(true);
}

async function captureSource(app: ElectronApplication, id: number, info: TestInfo, name: string) {
  const png = await app.evaluate(async ({ webContents }, id) => {
    const view = webContents.fromId(id)!;
    await view.executeJavaScript("document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))");
    return (await view.capturePage()).toPNG().toString("base64");
  }, id);
  await writeFile(info.outputPath(name + ".png"), Buffer.from(png, "base64"));
}

test("native Code workspace opens the selected folder, saves, undoes and closes its last editor back to chat", async ({ desktop: { app, page, profile } }, info) => {
  test.setTimeout(120_000);
  followDesktopClose(page);
  const root = path.join(profile, "workspace");
  const file = path.join(root, "README.md");
  const original = "# Test project\nOwned file.\n";
  await mkdir(root);
  await writeFile(file, original);
  await writeFile(path.join(root, "preview.md"), "# Preview\n");
  const { conversation, id } = await openFolder(app, page, root);
  const click = (selector: string) => clickSource(app, id, selector);
  const snapshot = (name: string) => captureSource(app, id, info, name);
  const inspect = <T>(read: () => T) => app.evaluate(({ webContents }, [viewId, js]) =>
    webContents.fromId(viewId)!.executeJavaScript(js), [id, "(" + read.toString() + ")()"] as const) as Promise<T>;
  const shortcut = (keyCode: string) => app.evaluate(({ webContents }, { id, keyCode }) => {
    const view = webContents.fromId(id)!;
    view.focus();
    for (const type of ["keyDown", "keyUp"] as const) {
      view.sendInputEvent({ type, keyCode, modifiers: [process.platform === "darwin" ? "meta" : "control"] });
    }
  }, { id, keyCode });
  const readme = '.explorer-folders-view .monaco-list-row[aria-label="README.md"]';
  await expect.poll(() => inspect(() => !!document.querySelector('.explorer-folders-view [role="tree"], .explorer-folders-view [role="treegrid"]'))).toBe(true);
  const composer = page.getByRole("textbox", { name: "消息输入", exact: true });
  await composer.fill("Keep the chat visible after closing code.");
  await snapshot("explorer");
  const chat = page.locator("[data-source-code-chat]");
  const toggleChat = '.part.titlebar .action-label[aria-label="聊天"]';
  const sourceSize = () => inspect(() => [innerWidth, innerHeight]);
  const initialSize = await sourceSize();
  const owner = await app.browserWindow(page);
  const hostSize = await owner.evaluate(window => window.getContentSize());
  await click(toggleChat);
  await expect(chat).toBeHidden();
  await expect.poll(sourceSize).toEqual(hostSize);
  // Compare with a standalone Code OSS view at the same dimensions. Use the
  // measured native size so display scale and window insets are preserved.
  await owner.evaluate((window, [width, height]) => window.setContentSize(width, height), initialSize);
  await expect.poll(sourceSize).toEqual(initialSize);
  await click(readme);
  const editor = await sourceEditor(app, page, file);
  try {
    const content = async () => (await editor.read())?.text;
    await expect.poll(content, { timeout: 15_000 }).toBe(original.trimEnd());
    const tabs = () => inspect(() => document.querySelectorAll(".part.editor .tab").length);
    const active = () => inspect(() => document.querySelector(".part.editor .tab.active .label-name")?.textContent);
    await click('.explorer-folders-view .monaco-list-row[aria-label="preview.md"]');
    await expect.poll(active).toBe("preview.md");
    await expect.poll(tabs).toBe(1);
    await expect.poll(editor.read).toBeNull();
    await expect.poll(() => inspect(() => document.querySelector(".part.editor .view-lines .view-line")?.textContent?.replace(/\u00a0/g, " "))).toBe("# Preview");
    await snapshot("preview-replaced");
    await click(readme);
    await expect.poll(content).toBe(original.trimEnd());
    await expect.poll(tabs).toBe(1);
    await click(".part.editor .monaco-editor[data-uri] .view-lines .view-line");
    await editor.insert("EDIT_");
    await expect.poll(content).toContain("EDIT_");
    await shortcut("z");
    await expect.poll(content).toBe(original.trimEnd());
    await expect.poll(() => readFile(file, "utf8")).toBe(original);
    await editor.insert("SAVED_");
    await shortcut("s");
    await expect.poll(() => readFile(file, "utf8")).toContain("SAVED_");
    const saved = await readFile(file, "utf8");
    expect(saved.replace("SAVED_", "")).toBe(original);
    await expect.poll(content).toBe(saved.trimEnd());
    await expect.poll(editor.read).toEqual({ text: saved.trimEnd(), dirty: false });
    await snapshot("saved");
    await owner.evaluate((window, [width, height]) => window.setContentSize(width, height), hostSize);
    await expect.poll(sourceSize).toEqual(hostSize);
    await click(toggleChat);
    await expect(chat).toBeVisible();
    await expect.poll(sourceSize).toEqual(initialSize);
    await expect(composer).toHaveText("Keep the chat visible after closing code.");
    await expect.poll(tabs).toBe(1);
    await expect.poll(() => inspect(() => document.querySelector(".part.editor .tab.active .label-name")?.textContent)).toBe("README.md");
    await click(".part.editor .tab.active .tab-actions .action-label");
    await expect.poll(tabs).toBe(0);
    await expect.poll(() => page.evaluate(() => {
      const state = (window as any).__zustandStore.getState();
      return { focused: state.panelSlots.find((slot: any) => slot.focused)?.kind,
        tabs: state.editorTabs.length, conversation: state.conversationId, mode: state.appMode };
    })).toEqual({ focused: "chat", tabs: 0, conversation, mode: "code" });
    await expect(composer).toBeVisible();
    await expect(composer).toHaveText("Keep the chat visible after closing code.");
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().panelSlots
      .map((slot: any) => slot.kind))).toEqual(["chat", "editor"]);
    await snapshot("last-close-source");
    await page.locator("[data-source-code-chat]").screenshot({ path: info.outputPath("last-close-chat.png") });
    await click(readme);
    await expect.poll(content, { timeout: 15_000 }).toBe(saved.trimEnd());
  } finally {
    await editor.dispose();
    await owner.dispose();
  }
});

test("Code keeps same-name edits with their workspace and restores the active draft", async ({ desktop }, info) => {
  test.setTimeout(150_000);
  const { app, page, profile } = desktop;
  followDesktopClose(page);
  const editors: Awaited<ReturnType<typeof sourceEditor>>[] = [];
  const open = async (name: string) => {
    const root = path.join(profile, name);
    const file = path.join(root, "index.ts");
    const text = "export const source = '" + name + "';";
    await mkdir(path.join(root, ".vscode"), { recursive: true });
    await writeFile(path.join(root, ".vscode/settings.json"), JSON.stringify({ "files.autoSave": "off" }));
    await writeFile(file, text + "\n");
    const { id } = await openFolder(app, page, root);
    await clickSource(app, id, '.explorer-folders-view .monaco-list-row[aria-label="index.ts"]');
    const editor = await sourceEditor(app, page, file);
    editors.push(editor);
    await expect.poll(editor.read, { timeout: 15_000 }).toEqual({ text, dirty: false });
    await clickSource(app, id, ".part.editor .monaco-editor[data-uri] .view-lines .view-line");
    const marker = "/* " + name + " */";
    await editor.insert(marker);
    await expect.poll(editor.read).toEqual({ text: text + marker, dirty: true });
    // The original working-copy tracker vetoes closing until the current edit
    // has a backup. Check its read-only preflight without committing a shutdown.
    await expect.poll(() => app.evaluate(({ webContents }, id) => webContents.fromId(id)!.executeJavaScript(`
      (async () => {
        const base = document.getElementById("vscode-workbench-web-base-url").getAttribute("data-settings");
        const source = await import(base + "/out/vs/code/browser/workbench/workbench.js");
        return source.commands.executeCommand("_minicode.checkWindowClose");
      })()
    `), id), { timeout: 12_000 }).toBe(true);
    await captureSource(app, id, info, name + "-draft");
    return { editor, file, text, draft: text + marker, root, id };
  };

  let first: Awaited<ReturnType<typeof open>>;
  let second: Awaited<ReturnType<typeof open>>;
  try {
    first = await open("first");
    await clickSource(app, first.id, '.part.titlebar .action-label[aria-label="切换工作模式"]');
    await expect.poll(() => app.evaluate(({ webContents }, id) => webContents.fromId(id)!.executeJavaScript(
      '[...document.querySelectorAll(".monaco-menu .action-menu-item")].map(item => [item.textContent, item.classList.contains("checked")])',
    ), first.id)).toEqual([["MiniCode", false], ["Code", true]]);
    await captureSource(app, first.id, info, "mode-menu");
    await clickSource(app, first.id, ".monaco-menu .action-menu-item:not(.checked)");
    await expect(page.locator(".mc-sidebar-left")).toBeVisible();
    second = await open("second");
    expect(second.id).not.toBe(first.id);
    await expect.poll(first.editor.read).toEqual({ text: first.draft, dirty: true });
    const wrongWorkspace = await sourceEditor(app, page, first.file);
    editors.push(wrongWorkspace);
    expect(await wrongWorkspace.read()).toBeNull();
    await expect(wrongWorkspace.insert("stale")).rejects.toThrow("Code file is not active");
    await expect(first.editor.insert("stale")).rejects.toThrow("Code view is not visible");
  } finally {
    await Promise.all(editors.map(editor => editor.dispose()));
  }

  const next = await desktop.restart();
  followDesktopClose(next);
  await expect.poll(() => next.evaluate(() => (window as any).__zustandStore.getState().workingDirectory), { timeout: 15_000 }).toBe(second.root);
  await expect(next.locator('[data-source-workbench="vscode"]')).toHaveAttribute("data-source-status", "ready", { timeout: 45_000 });
  const restored = await sourceEditor(desktop.app, next, second.file);
  try {
    await expect.poll(restored.read, { timeout: 15_000 }).toEqual({ text: second.draft, dirty: true });
    await captureSource(desktop.app, (await workbench(desktop.app, next))!, info, "restored");
    expect(await readFile(first.file, "utf8")).toBe(first.text + "\n");
    expect(await readFile(second.file, "utf8")).toBe(second.text + "\n");
  } finally {
    await restored.dispose();
  }
});
