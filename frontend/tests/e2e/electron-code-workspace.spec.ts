import { expect, type ElectronApplication } from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "./fixtures/desktop-session";
import { sourceEditor } from "./fixtures/electron";

// The native workbench is a child WebContentsView, outside the host DOM.
async function workbench(app: ElectronApplication) {
  return app.evaluate(async ({ webContents }) => {
    for (const view of webContents.getAllWebContents()) {
      if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(view.getURL())) continue;
      if (await view.executeJavaScript('!!document.querySelector(".monaco-workbench .explorer-folders-view")')) return view.id;
    }
    return null;
  });
}

test("native Code workspace opens the selected folder, saves, undoes and closes its last editor back to chat", async ({ desktop: { app, page, profile } }, info) => {
  test.setTimeout(120_000);
  page.on("dialog", dialog => { if (dialog.type() !== "beforeunload") void dialog.dismiss(); });
  const root = path.join(profile, "workspace");
  const file = path.join(root, "README.md");
  const original = "# Test project\nOwned file.\n";
  await mkdir(root);
  await writeFile(file, original);
  await app.evaluate(({ dialog }, directory) => {
    dialog.showOpenDialog = async (...args: any[]) => args.at(-1)?.properties?.includes("openDirectory")
      ? { canceled: false, filePaths: [directory] } : { canceled: true, filePaths: [] };
  }, root);
  const before = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
  await page.keyboard.press("ControlOrMeta+o");
  await expect.poll(() => page.evaluate(() => {
    const state = (window as any).__zustandStore.getState();
    return { workspace: state.workingDirectory, mode: state.appMode, id: state.conversationId };
  }), { timeout: 25_000 }).toEqual({ workspace: root, mode: "code", id: expect.any(String) });
  const conversation = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
  expect(conversation).toBeTruthy();
  expect(conversation).not.toBe(before);
  await expect.poll(() => workbench(app), { timeout: 45_000 }).toEqual(expect.any(Number));
  const id = (await workbench(app))!;
  const inspect = <T>(read: () => T) => app.evaluate(({ webContents }, [viewId, js]) =>
    webContents.fromId(viewId)!.executeJavaScript(js), [id, "(" + read.toString() + ")()"] as const) as Promise<T>;
  const click = async (selector: string) => {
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
  };
  const shortcut = (keyCode: string) => app.evaluate(({ webContents }, { id, keyCode }) => {
    const view = webContents.fromId(id)!;
    view.focus();
    for (const type of ["keyDown", "keyUp"] as const) {
      view.sendInputEvent({ type, keyCode, modifiers: [process.platform === "darwin" ? "meta" : "control"] });
    }
  }, { id, keyCode });
  const snapshot = async (name: string) => {
    const png = await app.evaluate(async ({ webContents }, id) =>
      (await webContents.fromId(id)!.capturePage()).toPNG().toString("base64"), id);
    await writeFile(info.outputPath(name + ".png"), Buffer.from(png, "base64"));
  };
  const readme = '.explorer-folders-view .monaco-list-row[aria-label="README.md"]';
  await expect.poll(() => inspect(() => !!document.querySelector('.explorer-folders-view [role="tree"], .explorer-folders-view [role="treegrid"]'))).toBe(true);
  const composer = page.getByRole("textbox", { name: "消息输入", exact: true });
  await composer.fill("Keep the chat visible after closing code.");
  await snapshot("explorer");
  await click(readme);
  const editor = await sourceEditor(app, page, file);
  try {
    const content = async () => (await editor.read())?.text;
    await expect.poll(content, { timeout: 15_000 }).toBe(original.trimEnd());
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
    await snapshot("saved");
    const tabs = () => inspect(() => document.querySelectorAll(".part.editor .tab").length);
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
    await page.screenshot({ path: info.outputPath("last-close.png") });
    await click(readme);
    await expect.poll(content, { timeout: 15_000 }).toBe(saved.trimEnd());
  } finally {
    await editor.dispose();
  }
});
