import { expect, type Locator, type Request } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { test } from "./fixtures/desktop-session";
import { pythonExecutable } from "./fixtures/electron";

// Only report checks, never the contents of the desktop or backend logs.
function inspectArchive(file: string) {
  const result = execFileSync(pythonExecutable(), ["-I", "-B", "-c", [
    "import json, sys, zipfile",
    "with zipfile.ZipFile(sys.argv[1]) as archive:",
    "    assert archive.testzip() is None",
    "    names = archive.namelist()",
    "    report = json.loads(archive.read('report.json'))",
    "    assert 'manifest.json' in names",
    "    assert not any(b'only-fixture' in archive.read(name) for name in names)",
    "    summary = next((name for name in names if name.endswith('/feedback-summary.txt')), None)",
    "    reason = archive.read(summary).decode() if summary else report['reason']",
    "    assert 'requestId=demo-438' in reason and 'REDACTED' in reason",
    "    print(json.dumps({'desktop': bool(summary), 'logs': report.get('includeLogs'),",
    "        'attachments': sum(name.startswith('attachments/') for name in names)}))",
  ].join("\n"), file], { encoding: "utf8" });
  return JSON.parse(result);
}

test("feedback exports mask pasted values and retry the selected destination without overwriting", async ({ desktop }, info) => {
  test.setTimeout(90_000);
  const { app, page, profile } = desktop;
  page.setDefaultTimeout(12_000);
  await page.waitForFunction(() => (window as any).__zustandStore.getState().composerDraftsReady);
  await page.keyboard.press("ControlOrMeta+K");
  const palette = page.getByRole("dialog", { name: "命令面板" });
  await palette.getByRole("combobox").fill("feedback");
  await palette.getByRole("option", { name: /发送反馈与本地诊断归档/ }).click();
  const dialog = page.locator(".mc-feedback-dialog");
  const summary = dialog.getByTestId("feedback-summary-input");
  const save = dialog.getByRole("button", { name: "保存到本地…" });
  const logs = dialog.getByRole("checkbox");
  const saved = dialog.getByTestId("feedback-saved-path");
  const first = path.join(profile, "feedback-first.zip");
  const second = path.join(profile, "feedback-second.zip");
  const reason = "requestId=demo-438\nAuthorization: Basic header-only-fixture\nCookie: sid=cookie-only-fixture";
  await expect(save).toBeDisabled();
  await expect(logs).toBeChecked();
  await summary.fill(reason);

  const archive = await test.step("Export the independent desktop diagnostics ZIP through preload IPC", async () => {
    const result = await page.evaluate(async data => {
      const { reportId, path } = await (window as any).__MINICODE_RUNTIME__.desktop.diagnostics.export({
        extraAttachments: [{ name: "feedback-summary.txt", data }],
      });
      return { reportId, path };
    }, reason);
    expect(result.reportId).toMatch(/^mc-diag-/);
    expect(result.path).toBe(path.join(profile, "diagnostics", `${result.reportId}.zip`));
    expect(inspectArchive(result.path).desktop).toBe(true);
    return result.path;
  });

  // Only replace the OS dialog. Both the pickSavePath IPC handler and the local HTTP service run normally.
  const picker = await app.evaluateHandle(({ dialog }, paths) => {
    const original = dialog.showSaveDialog;
    type Options = { defaultPath: string; filters: Array<{ name: string; extensions: string[] }> };
    const calls: Options[] = [];
    dialog.showSaveDialog = async (...args: unknown[]) => {
      const { defaultPath, filters } = args[args.length - 1] as Options;
      calls.push({ defaultPath, filters });
      const filePath = paths.shift() ?? "";
      return { canceled: !filePath, filePath };
    };
    return { calls, restore: () => { dialog.showSaveDialog = original; } };
  }, ["", first, first, second]);
  const requests: string[] = [];
  const isSave = (req: Request) =>
    req.method() === "POST" && new URL(req.url()).pathname === "/api/feedback/save";
  const recordRequest = (req: Request) => {
    if (isSave(req)) requests.push(req.postDataJSON().savePath);
  };
  page.on("request", recordRequest);
  const exportFeedback = async (button: Locator, savePath: string, includeLogs: boolean, status = 200) => {
    const [response] = await Promise.all([
      page.waitForResponse(response => isSave(response.request())),
      button.click(),
    ]);
    expect(response.status()).toBe(status);
    expect(response.request().postDataJSON()).toMatchObject({ savePath, reason, includeLogs, classification: "bug" });
    if (status !== 200) return;
    const { promptHash, savedPath } = await response.json();
    expect(savedPath).toBe(savePath);
    expect(promptHash).toMatch(/^[a-f0-9]{64}$/);
    await expect(saved).toHaveText(savePath);
    await expect(dialog.getByTestId("feedback-report-id")).toHaveText(`fb-${promptHash.slice(0, 12)}`);
  };
  try {
    await save.click();
    await expect.poll(() => picker.evaluate(p => p.calls.length)).toBe(1);
    await expect(save).toBeEnabled();
    await expect(summary).toHaveValue(reason);
    await expect(saved).toHaveCount(0);
    await expect(dialog.getByTestId("feedback-error-panel")).toHaveCount(0);
    expect(requests).toEqual([]);

    await logs.uncheck();
    await exportFeedback(save, first, false);
    expect(inspectArchive(first)).toEqual({ desktop: false, logs: false, attachments: 0 });
    await dialog.getByTestId("feedback-archive-ready").screenshot({ path: info.outputPath("feedback-without-logs.png") });
    const original = await readFile(first);
    await exportFeedback(save, first, false, 409);
    await expect(dialog.getByTestId("feedback-error-panel")).toContainText("无法保存诊断信息。请换一个文件名后重试");
    await expect(saved).toHaveCount(0);
    expect((await readFile(first)).equals(original)).toBe(true);
    await logs.check();
    await exportFeedback(dialog.getByTestId("feedback-retry-btn"), second, true);
    await expect(dialog.getByTestId("feedback-error-panel")).toHaveCount(0);
    const retry = inspectArchive(second);
    expect(retry).toMatchObject({ desktop: false, logs: true });
    expect(retry.attachments).toBeGreaterThan(0);
    expect((await readFile(first)).equals(original)).toBe(true);
    expect(requests).toEqual([first, first, second]);
    const calls = await picker.evaluate(p => p.calls);
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      expect(path.basename(call.defaultPath)).toMatch(/^minicode-feedback-\d{4}-.+\.zip$/);
      expect(call.filters).toEqual([{ name: "ZIP", extensions: ["zip"] }]);
    }
  } finally {
    page.off("request", recordRequest);
    await picker.evaluate(p => p.restore());
    await picker.dispose();
  }
  expect((await readdir(path.dirname(archive))).filter(name => name.endsWith(".zip"))).toEqual([path.basename(archive)]);
  await dialog.getByTestId("feedback-archive-ready").screenshot({ path: info.outputPath("feedback-backend.png") });
  await dialog.locator("footer").getByRole("button", { name: "取消" }).click();
  await expect(dialog).toHaveCount(0);
});
