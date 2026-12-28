"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");

function api(platform = "win32") {
  const box = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "system-settings.js"), "utf8"), {
    module: box, process: { platform }, require: requireDesktop,
  });
  return box.exports;
}

test("login startup reads the actual packaged native status and development builds report unavailable", () => {
  const service = api();
  let calls = 0;
  const app = { isPackaged: true, getLoginItemSettings: () => { calls++; return { executableWillLaunchAtLogin: true }; } };
  assert.equal(service.getStartupStatus(app), true);
  assert.equal(calls, 1);
  assert.equal(service.getStartupStatus({ ...app, isPackaged: false }), null);
  assert.equal(api("linux").getStartupStatus(app), null);
  assert.equal(calls, 1);
  const failure = new Error("native startup status unavailable");
  assert.throws(() => service.getStartupStatus({ isPackaged: true, getLoginItemSettings() { throw failure; } }), error => error === failure);
});

test("the existing Windows Startup Apps URI is the only native destination", async () => {
  const opened = [];
  await api().openStartupSettings({ openExternal: async uri => opened.push(uri) });
  assert.deepEqual(opened, ["ms-settings:startupapps"]);
  assert.throws(() => api("linux").openStartupSettings({}), /Windows/);
});

test("the license reader returns the actual packaged notice and surfaces a missing artifact", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-notices-test-"));
  t.after(() => { assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); fs.rmSync(root, { recursive: true }); });
  const service = api();
  assert.throws(() => service.getOpenSourceLicenses({ getAppPath: () => root }), { code: "ENOENT" });
  fs.writeFileSync(path.join(root, "THIRD_PARTY_NOTICES.txt"), "Original third-party license\n许可原文", "utf8");
  assert.equal(service.getOpenSourceLicenses({ getAppPath: () => root }), "Original third-party license\n许可原文");
});

test("DTX-10: getOpenSourceLicensesAsync paginates asynchronously without splitting UTF-8, returns { text: null } when absent, and openStartupSettings uses English error code", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-notices-async-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const service = api("darwin");

  // English error message with structured code on non-Windows
  assert.throws(
    () => service.openStartupSettings({}),
    err => err.code === "ERR_UNSUPPORTED_PLATFORM" && /Windows/.test(err.message) && !/[\u4e00-\u9fff]/.test(err.message),
  );

  // Missing notice returns graceful { text: null }
  const missing = await service.getOpenSourceLicensesAsync({ getAppPath: () => root });
  assert.equal(missing.text, null);
  assert.equal(missing.hasMore, false);

  // Multi-byte UTF-8 paginated reading reconstructs exact original content without garbling
  const fullText = "License Header\n" + "开源协议内容-".repeat(120) + "END";
  fs.writeFileSync(path.join(root, "THIRD_PARTY_NOTICES.txt"), fullText, "utf8");
  let offset = 0;
  let assembled = "";
  let pages = 0;
  while (true) {
    const page = await service.getOpenSourceLicensesAsync({ getAppPath: () => root }, { offset, limit: 64 });
    assembled += page.text;
    pages += 1;
    assert.equal(page.text.includes("\uFFFD"), false, "pagination must never split a UTF-8 codepoint");
    if (!page.hasMore) break;
    offset = page.nextOffset;
  }
  assert.ok(pages > 2);
  assert.equal(assembled, fullText);
});
