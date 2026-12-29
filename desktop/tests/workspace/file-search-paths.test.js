"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

test("minicode:fs:searchFiles resolves trusted in-workspace absolute paths while blocking outside and symlink escapes", async () => {
  const handlers = new Map();
  const mainFrame = { url: "file:///minicode/index.html" };
  const webContents = { mainFrame, getURL: () => mainFrame.url };
  const win = { isDestroyed: () => false, webContents };
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-search-abs-"));
  const workspace = path.join(tempRoot, "workspace");
  const outside = path.join(tempRoot, "outside");
  const deepDir = path.join(workspace, "src", "中文 目录");
  fs.mkdirSync(deepDir, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const targetFile = path.join(deepDir, "exact file.ts");
  const outsideFile = path.join(outside, "secret.ts");
  fs.writeFileSync(targetFile, "export const x = 1;\n", "utf8");
  fs.writeFileSync(outsideFile, "secret\n", "utf8");
  const escapeLink = path.join(workspace, "escape.ts");
  try {
    fs.symlinkSync(outsideFile, escapeLink);
  } catch {
    // Ignore on platforms where symlinks are unavailable.
  }

  const security = require("../../security");
  security.init({
    initialRoots: [workspace],
    readOnlyRoots: [],
    userOutputRoots: [],
    trustedRootsFile: path.join(tempRoot, "trusted-roots.json"),
  });

  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox,
    __dirname: desktopRoot,
    process,
    console,
    setTimeout,
    clearTimeout,
    require(name) {
      if (name === "electron") {
        return {
          ipcMain: { on() {}, handle(channel, handler) { handlers.set(channel, handler); } },
          dialog: {},
          shell: {},
          app: { getPath: () => tempRoot, isPackaged: false, getVersion: () => "0.0.0" },
        };
      }
      if (name === "./security") return security;
      return requireDesktop(name);
    },
  });
  moduleBox.exports.init({
    getWindowForSender: (sender) => (sender === webContents ? win : null),
    getWindowRecord: () => ({ windowInstanceId: "fixture-window" }),
  });
  moduleBox.exports.registerIpcHandlers();
  const searchHandler = handlers.get("minicode:fs:searchFiles");
  assert.equal(typeof searchHandler, "function");
  const event = { sender: webContents, senderFrame: mainFrame };

  try {
    const exact = await searchHandler(event, workspace, `  ${targetFile}  `, 20, "file");
    assert.equal(exact.results.length, 1);
    assert.equal(exact.results[0].path, "src/中文 目录/exact file.ts");
    assert.equal(exact.results[0].name, "exact file.ts");

    const dir = await searchHandler(event, workspace, deepDir, 20, "file");
    assert.equal(dir.results.length, 0);
    assert.equal(dir.empty_reason, "directory");

    const missing = await searchHandler(event, workspace, path.join(deepDir, "missing.ts"), 20, "file");
    assert.equal(missing.results.length, 0);
    assert.equal(missing.empty_reason, undefined);

    const out = await searchHandler(event, workspace, outsideFile, 20, "file");
    assert.equal(out.results.length, 0);
    assert.equal(out.empty_reason, "outside_workspace");

    if (fs.existsSync(escapeLink)) {
      const escaped = await searchHandler(event, workspace, escapeLink, 20, "file");
      assert.equal(escaped.results.length, 0);
      assert.equal(escaped.empty_reason, "outside_workspace");
    }

    const fuzzy = await searchHandler(event, workspace, "exact file", 20, "file");
    assert.equal(fuzzy.results[0].path, "src/中文 目录/exact file.ts");
  } finally {
    moduleBox.exports.disposeSearchWorkers?.();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
