import { expect } from "@playwright/test";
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
  const { page, profile } = desktop;
  page.setDefaultTimeout(12_000);
  await page.waitForFunction(() => (window as any).__zustandStore.getState().composerDraftsReady);
  await page.keyboard.press("ControlOrMeta+K");
  const palette = page.getByRole("dialog", { name: "命令面板" });
  await palette.getByRole("combobox").fill("feedback");
  await palette.getByRole("option", { name: /发送反馈与本地诊断归档/ }).click();
  const dialog = page.locator(".mc-feedback-dialog");
  const summary = dialog.getByTestId("feedback-summary-input");
  const savePath = dialog.getByTestId("feedback-save-path-input");
  const backend = dialog.getByTestId("feedback-save-backend-btn");
  const saved = dialog.getByTestId("feedback-saved-path");
  const first = path.join(profile, "feedback-first.zip");
  const second = path.join(profile, "feedback-second.zip");
  await savePath.fill(first);
  await summary.fill("requestId=demo-438\nAuthorization: Basic header-only-fixture\nCookie: sid=cookie-only-fixture");
  await dialog.getByTestId("feedback-export-btn").click();
  await expect(dialog.getByTestId("feedback-report-id")).toHaveText(/^mc-diag-/);
  const archive = await saved.innerText();
  expect(path.dirname(archive)).toBe(path.join(profile, "diagnostics"));
  expect(inspectArchive(archive).desktop).toBe(true);
  await dialog.getByTestId("feedback-archive-ready").screenshot({ path: info.outputPath("feedback-desktop.png") });

  await dialog.getByRole("checkbox").uncheck();
  await backend.click();
  await expect(saved).toHaveText(first);
  expect(inspectArchive(first)).toEqual({ desktop: false, logs: false, attachments: 0 });
  const original = await readFile(first);
  await backend.click();
  await expect(dialog.getByTestId("feedback-error-panel")).toBeVisible();
  expect((await readFile(first)).equals(original)).toBe(true);
  await savePath.fill(second);
  await dialog.getByRole("checkbox").check();
  await dialog.getByTestId("feedback-retry-btn").click();
  await expect(saved).toHaveText(second);
  const retry = inspectArchive(second);
  expect(retry).toMatchObject({ desktop: false, logs: true });
  expect(retry.attachments).toBeGreaterThan(0);
  expect((await readdir(path.dirname(archive))).filter(name => name.endsWith(".zip"))).toEqual([path.basename(archive)]);
  await dialog.getByTestId("feedback-archive-ready").screenshot({ path: info.outputPath("feedback-backend.png") });
  await dialog.locator("footer").getByRole("button", { name: "关闭" }).click();
  await expect(dialog).toHaveCount(0);
});
