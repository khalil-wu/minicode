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

test("workspace search preserves token scores and highlighted positions across separators and case", () => {
  const { scoreWorkspaceSearchMatch } = require("../../workspace-search-worker");
  const cases = [
    ["src\\UI\\README.md", "readme.MD", 1000, [7, 8, 9, 10, 11, 12, 13, 14, 15]],
    ["src/FooBar.ts", "Fo", 793, [4, 5]],
    ["src/FooBar.ts", "bar", 594, [7, 8, 9]],
    ["src/FooBar.ts", "src", 400, [0, 1, 2]],
    ["src/FooBar.ts", " FBt ", 195, [4, 7, 11]],
    ["src/FooBar.ts", "Foo\tbar foo", 757, [4, 5, 6, 7, 8, 9]],
    ["src/汉字/文件.ts", "件", 598, [8]],
    ["src/İ.Ts", "i", 796, [4]],
    ["src/FooBar.ts", "   ", 1, []],
  ];
  for (const [file, query, score, indices] of cases) {
    assert.deepEqual(scoreWorkspaceSearchMatch(file, query), { score, matched_indices: indices });
  }
  assert.equal(scoreWorkspaceSearchMatch("src/FooBar.ts", "foo missing"), null);
});

test("workspace search returns the same bounded ranking as a full stable sort and cancels without partial hits", async (t) => {
  const { runWorkspaceSearch, scoreWorkspaceSearchMatch } = require("../../workspace-search-worker");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-ranking-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = Array.from({ length: 215 }, (_, i) => "module-file-" + i + ".ts");
  files.push("zzz/中文 目录/file.ts", "zzz/中文 目录/FILE-a.ts", ".gitignore", "zzz/.gitignore");
  const directories = ["zzz", "zzz/中文 目录"];
  fs.mkdirSync(path.join(root, directories[1]), { recursive: true });
  for (const file of files) fs.writeFileSync(path.join(root, file), "");
  fs.writeFileSync(path.join(root, ".gitignore"), "*.bin\n");
  fs.writeFileSync(path.join(root, "zzz/.gitignore"), "*.ts\n!中文 目录/*.ts\n");
  fs.writeFileSync(path.join(root, "zzz/ignored-file.ts"), "");
  fs.writeFileSync(path.join(root, directories[1], "ignored-file.bin"), "");

  for (const [query, maxResults, searchKind] of [
    ["file.ts", 1, "file"], ["file", 20, "file"], ["File\tTs", 4.5, "all"],
    ["", 500, "all"], ["", 3, "folder"], ["miss", 20, "all"],
  ]) {
    const candidates = [
      ...(searchKind === "folder" ? [] : files),
      ...(searchKind === "file" ? [] : directories),
    ];
    const expected = candidates.flatMap((relativePath) => {
      const match = scoreWorkspaceSearchMatch(relativePath, query);
      return match ? [{
        path: relativePath, name: path.posix.basename(relativePath), ...match,
        kind: directories.includes(relativePath) ? "folder" : "file",
      }] : [];
    }).sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, Math.min(maxResults, 200));
    const result = await runWorkspaceSearch({ workspaceRoot: root, query, maxResults, searchKind });
    assert.deepEqual(result.results, expected);
    assert.equal(result.visited_entries, files.length + directories.length + 2);
    assert.equal(result.truncated, false);
  }

  let checks = 0;
  const cancelled = await runWorkspaceSearch({ workspaceRoot: root, query: "file", isCancelled: () => ++checks === 2 });
  assert.equal(cancelled.cancelled, true);
  assert.deepEqual(cancelled.results, []);
  assert.equal(cancelled.truncated, false);
});

test("workspace search lets in-flight cancellation run during a wide, flat directory", async (t) => {
  const { runWorkspaceSearch } = require("../../workspace-search-worker");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-flat-search-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(root, "file-" + i), "");

  let checks = 0;
  let cancelled = false;
  const result = await runWorkspaceSearch({
    workspaceRoot: root, query: "file",
    isCancelled() {
      // Queue cancellation after the directory read, while ranking its first batch.
      if (++checks === 2) setImmediate(() => { cancelled = true; });
      return cancelled;
    },
  });
  assert.equal(result.cancelled, true);
  assert.ok(result.visited_entries > 0 && result.visited_entries < 300);
  assert.deepEqual(result.results, []);
});
