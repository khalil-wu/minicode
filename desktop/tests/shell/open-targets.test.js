"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const test = require("node:test");

function load(file, overrides, testProcess = process) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, file), "utf8"), {
    module, exports: module.exports, process: testProcess, Buffer, console,
    require(name) { return Object.hasOwn(overrides, name) ? overrides[name] : requireDesktop(name); },
  }, { filename: file });
  return module.exports;
}

function fixture(t, platform = "win32") {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "minicode-open-targets-")));
  t.after(() => {
    assert.equal(path.dirname(root), fs.realpathSync(os.tmpdir()));
    fs.rmSync(root, { recursive: true });
  });
  const env = { ...process.env, LOCALAPPDATA: path.join(root, "Local"), APPDATA: path.join(root, "Roaming"),
    ProgramFiles: path.join(root, "Programs"), "ProgramFiles(x86)": path.join(root, "Programs32"),
    ProgramData: path.join(root, "ProgramData"), SystemRoot: path.join(root, "Windows"),
    Path: path.join(root, "bin"), PATHEXT: ".com;.exe;.bat;.cmd", CMDER_ROOT: "" };
  const userHome = path.join(root, "home");
  if (platform === "darwin") Object.assign(env, { PATH: env.Path, VISUAL: "", EDITOR: "", SHELL: "/bin/zsh" });
  const physicalPath = file => platform === "darwin" && (file === "/Applications" || file.startsWith("/Applications/") || file.startsWith("/System/Applications/"))
    ? path.join(root, "mac-system", file) : file;
  const targetFs = { ...fs,
    exists: (file, callback) => fs.exists(physicalPath(file), callback),
    statSync: file => fs.statSync(physicalPath(file)),
    promises: { ...fs.promises, readdir: (file, options) => fs.promises.readdir(physicalPath(file), options) },
  };
  const launches = [], probes = [], reveals = [], openPaths = [];
  const shell = { readShortcutLink: file => ({ target: fs.readFileSync(file, "utf8") }),
    showItemInFolder: file => reveals.push(file), openPath: async file => { openPaths.push(file); return ""; } };
  const childProcess = {
    probe: () => ({ status: 1, stdout: "" }),
    launch: () => ({ status: 0 }),
    spawn(command, args, options) {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = { resume() {} };
      const record = { command, args: Array.from(args), options, unref: false };
      child.unref = () => { record.unref = true; };
      if (["--status", "--list", "-products", "-p"].includes(args[0])) {
        probes.push(record);
        Promise.resolve(childProcess.probe(command, args)).then(result => {
          if (result.stdout) child.stdout.emit("data", Buffer.from(result.stdout));
          child.emit("close", result.status);
        }, error => child.emit("error", error));
      } else {
        launches.push(record);
        Promise.resolve().then(() => childProcess.launch(command, args)).then(result => {
          child.emit("spawn"); child.emit("close", result.status);
        }, error => child.emit("error", error));
      }
      return child;
    },
  };
  const testProcess = { ...process, platform, env };
  const targets = load("open-targets.js", { electron: { shell }, "node:child_process": childProcess,
    "node:fs": targetFs, "node:os": { ...os, homedir: () => userHome } }, testProcess);
  const preferences = load("preferences.js", { "./open-targets": targets }, testProcess);
  const preferencesFile = path.join(root, "preferences.json");
  preferences.init(preferencesFile);
  const install = (file, contents = "executable fixture") => {
    const physical = physicalPath(file);
    fs.mkdirSync(path.dirname(physical), { recursive: true }); fs.writeFileSync(physical, contents); return file;
  };
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const file = install(path.join(workspace, "app.ts"), "export const value = 1;");
  return { root, userHome, physicalPath, env, targets, preferences, preferencesFile, testProcess, childProcess, shell, launches, probes, reveals, openPaths, install, workspace, file };
}

test("Windows discovery finds system installs, CLI executables, shortcuts and current JetBrains versions without advertising other platforms", async t => {
  const f = fixture(t);
  const code = f.install(path.join(f.env.ProgramFiles, "Microsoft VS Code", "Code.exe"));
  f.install(path.join(f.env.LOCALAPPDATA, "Programs", "Microsoft VS Code Insiders", "Code - Insiders.exe"));
  f.install(path.join(f.env.Path, "code-insiders.cmd"));
  // The CLI must resolve the sibling executable, rather than launching the cmd shim.
  const insidersCli = f.install(path.join(f.env.Path, "Code - Insiders.exe"));
  const cursor = f.install(path.join(f.env.ProgramFiles, "Cursor", "resources", "app", "bin", "cursor.cmd"));
  f.install(path.join(f.env.ProgramFiles, "Cursor", "Cursor.exe"));
  f.env.Path += path.delimiter + path.dirname(cursor);
  f.install(path.join(f.env.ProgramFiles, "JetBrains", "PyCharm 2024.1", "bin", "pycharm64.exe"));
  const pycharm = f.install(path.join(f.env.ProgramFiles, "JetBrains", "PyCharm 2026.2", "bin", "pycharm64.exe"));
  const terminal = f.install(path.join(f.root, "Terminal", "WindowsTerminal.exe"));
  f.install(path.join(f.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Terminals", "Windows Terminal.lnk"), terminal);
  f.install(path.join(f.env.ProgramFiles, "Windsurf", "Windsurf.exe"));
  const discovered = await f.targets.fileOpenTargets();
  assert.equal(discovered.find(target => target.id === "vscode").executable, code);
  assert.equal(discovered.find(target => target.id === "vscodeInsiders").executable, insidersCli);
  assert.equal(discovered.find(target => target.id === "cursor").executable, path.join(f.env.ProgramFiles, "Cursor", "Cursor.exe"));
  assert.equal(discovered.find(target => target.id === "pycharm").executable, pycharm);
  assert.equal(discovered.find(target => target.id === "terminal").executable, terminal);
  assert.equal(discovered.find(target => target.id === "system").hidden, true);
  assert.equal(discovered.find(target => target.id === "minicode").hidden, true);
  for (const id of ["windsurf", "warp", "goland", "rustrover", "wsl"]) assert.equal(discovered.some(target => target.id === id), false);
});

test("source target arguments distinguish directories, locations, file reveal and detached terminals", async t => {
  const f = fixture(t);
  for (const parts of [["Microsoft VS Code", "Code.exe"], ["Zed", "Zed.exe"], ["Git", "git-bash.exe"]]) f.install(path.join(f.env.ProgramFiles, ...parts));
  f.install(path.join(f.env.ProgramFiles, "JetBrains", "IntelliJ IDEA 2026.2", "bin", "idea64.exe"));
  f.install(path.join(f.env.LOCALAPPDATA, "Microsoft", "WindowsApps", "wt.exe"));
  const targets = await f.targets.fileOpenTargets();
  const target = id => targets.find(target => target.id === id);
  await f.targets.openInTarget(target("vscode"), f.workspace);
  await f.targets.openInTarget(target("vscode"), f.file, 7, 3);
  await f.targets.openInTarget(target("zed"), f.file, 7, 3);
  await f.targets.openInTarget(target("intellij"), f.file, 7, 3);
  await f.targets.openInTarget(target("gitBash"), f.file);
  await f.targets.openInTarget(target("terminal"), f.file);
  assert.deepEqual(f.launches.map(launch => launch.args), [
    [f.workspace], ["--goto", `${f.file}:7:3`], [`${f.file}:7:3`],
    ["--line", "7", "--column", "3", f.file], [`--cd=${f.workspace}`], ["-d", f.workspace],
  ]);
  assert.equal(f.launches.at(-1).options.detached, true);
  assert.equal(f.launches.at(-1).unref, true);
  await f.targets.openInTarget(target("fileManager"), f.file);
  await f.targets.openInTarget(target("fileManager"), f.workspace);
  assert.deepEqual(f.reveals, [f.file]);
  assert.deepEqual(f.openPaths, [f.workspace]);
});

test("actual target facade preserves the Source catalog slot for Default app without sorting later editor factories", async t => {
  const f = fixture(t);
  f.install(path.join(f.env.ProgramFiles, "Microsoft VS Code", "Code.exe"));
  f.install(path.join(f.env.ProgramFiles, "Cursor", "Cursor.exe"));
  f.install(path.join(f.env.ProgramFiles, "Antigravity", "Antigravity.exe"));
  f.install(path.join(f.env.LOCALAPPDATA, "Microsoft", "WindowsApps", "wt.exe"));
  f.install(path.join(f.env.ProgramFiles, "JetBrains", "WebStorm 2026.2", "bin", "webstorm64.exe"));
  const ids = (await f.targets.fileOpenTargets()).map(target => target.id);
  assert.deepEqual(Array.from(ids), ["minicode", "vscode", "cursor", "antigravity", "system", "fileManager", "terminal", "webstorm"]);
  f.preferences.setPreferences({ fileOpenTarget: "system" });
  assert.equal(f.preferences.getPreferences().fileOpenTarget, "system");
});

test("workspace preferences retain each path while global selection changes and survive a restart", t => {
  const f = fixture(t);
  const workspaceB = path.join(f.root, "workspaceB");
  f.preferences.setPreferredFileOpenTarget(f.workspace, "vscode");
  f.preferences.setPreferredFileOpenTarget(workspaceB, "cursor");
  f.preferences.setPreferences({ fileOpenTarget: "fileManager" });
  assert.equal(f.preferences.preferredFileOpenTarget(f.workspace), "vscode");
  assert.equal(f.preferences.preferredFileOpenTarget(workspaceB), "cursor");
  assert.equal(f.preferences.preferredFileOpenTarget(path.join(f.root, "workspaceC")), "fileManager");
  f.preferences.init(f.preferencesFile);
  assert.equal(f.preferences.preferredFileOpenTarget(f.workspace), "vscode");
  assert.equal(f.preferences.preferredFileOpenTarget(workspaceB), "cursor");
});

test("slow WSL probes yield the event loop and do not delay a selected editor or retain removed installs", { timeout: 3000 }, async t => {
  const f = fixture(t);
  const code = f.install(path.join(f.env.ProgramFiles, "Microsoft VS Code", "Code.exe"));
  f.install(path.join(f.env.Path, "wsl.exe"));
  f.install(path.join(f.env.LOCALAPPDATA, "Microsoft", "WindowsApps", "wt.exe"));
  let releaseStatus;
  f.childProcess.probe = (_command, args) => args[0] === "--status"
    ? new Promise(resolve => { releaseStatus = resolve; })
    : { status: 0, stdout: Buffer.from("* Ubuntu Running 2\r\n", "utf16le") };
  const discovery = f.targets.fileOpenTargets();
  const selected = await f.targets.fileOpenTarget("vscode");
  assert.equal(selected.executable, code);
  await f.targets.openInTarget(selected, f.file, 8, 2);
  assert.equal(f.launches[0].command, code);
  while (!releaseStatus) await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.probes.length, 1);
  releaseStatus({ status: 0, stdout: "" });
  const discovered = await discovery;
  assert.equal(discovered.some(target => target.id === "wsl"), true);
  assert.equal(f.probes.length, 2);
  assert.equal(f.probes.every(probe => probe.options.windowsHide && probe.options.stdio[1] === "pipe"), true);
  fs.unlinkSync(code);
  assert.equal(await f.targets.fileOpenTarget("vscode"), null);
});

test("asynchronous vswhere discovery preserves the first actual IDE path and propagates probe errors", async t => {
  const f = fixture(t);
  f.install(path.join(f.env.ProgramFiles, "Microsoft Visual Studio", "Installer", "vswhere.exe"));
  const executable = f.install(path.join(f.root, "CustomVisualStudio", "devenv.exe"));
  f.childProcess.probe = () => ({ status: 0, stdout: `${path.join(f.root, "removed.exe")}\r\n${executable}\r\n` });
  assert.equal((await f.targets.fileOpenTarget("visualStudio")).executable, executable);
  f.childProcess.probe = () => Promise.reject(new Error("Actual vswhere spawn failure"));
  await assert.rejects(f.targets.fileOpenTarget("visualStudio"), /Actual vswhere spawn failure/);
});

for (const layout of ["bin", "resources/app/bin", "cli-only"]) {
  test(`Antigravity ${layout} preserves its CLI driver and publishes the existing Source brand asset`, async t => {
    const f = fixture(t);
    const root = path.join(f.root, "ActualAntigravity");
    const directory = layout === "resources/app/bin" ? path.join(root, "resources", "app", "bin") : path.join(root, "bin");
    const launcher = f.install(path.join(directory, "antigravity.cmd"));
    if (layout !== "cli-only") f.install(path.join(root, "Antigravity.exe"));
    f.env.Path = directory;
    const target = (await f.targets.fileOpenTargets()).find(target => target.id === "antigravity");
    assert.equal(target.executable, launcher);
    assert.equal(target.iconPath, null);
    assert.equal(target.icon, "apps/antigravity.png");
    await f.targets.openInTarget(target, f.file, 11, 3);
    assert.equal(f.launches.at(-1).args.includes(launcher), true);
    assert.deepEqual(f.launches.at(-1).args.slice(-2), ["--goto", `${f.file}:11:3`]);
  });
}

test("preload forwards one-time target and workspace persistence fields without changing them", async () => {
  let runtime;
  const calls = [];
  const ipcRenderer = new EventEmitter();
  ipcRenderer.sendSync = () => ({ apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000" });
  ipcRenderer.invoke = (...args) => { calls.push(args); return Promise.resolve({ openInEditor: false }); };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    module, process: { ...process, env: {}, argv: [], contextIsolated: true }, console, window: {},
    require: () => ({ ipcRenderer, contextBridge: { exposeInMainWorld(_key, value) { runtime = value; } } }),
  });
  const options = { targetId: "terminal", workspaceRoot: "C:/workspace", persistPreferredTargetPath: "C:/workspace" };
  await runtime.desktop.openPreferredPath("C:/workspace", undefined, options);
  assert.deepEqual(calls[0], ["minicode:openPreferredPath", "C:/workspace", undefined, options]);
  await runtime.desktop.preferences.getTargets();
  assert.deepEqual(calls[1], ["minicode:preferences:getTargets"]);
});

test("actual IPC consumer persists workspace choice and broadcasts it, but explicit file selection stays temporary", async t => {
  const f = fixture(t);
  f.install(path.join(f.env.ProgramFiles, "Microsoft VS Code", "Code.exe"));
  f.install(path.join(f.env.ProgramFiles, "Cursor", "Cursor.exe"));
  const handlers = new Map(), broadcasts = [];
  const webContents = { mainFrame: {}, send: (channel, payload) => broadcasts.push({ channel, payload }) };
  const window = { webContents, isDestroyed: () => false };
  const electron = { shell: f.shell,
    app: { getLocale: () => "en-US", getFileIcon: async () => ({ isEmpty: () => false, toDataURL: () => "data:image/png;base64,fixture" }) },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} },
  };
  const security = require("../../security");
  security.init({ initialRoots: [f.workspace], userOutputRoots: [] });
  const ipc = load("ipc-handlers.js", { electron, "./open-targets": f.targets, "./security": security });
  ipc.init({ desktopPreferences: f.preferences, getMainWindows: () => [window], getPreferenceWindows: () => [window],
    getWindowForSender: sender => sender === webContents ? window : null,
    getWindowRecord: () => ({ windowInstanceId: "open-target-fixture" }) });
  ipc.registerIpcHandlers();
  const event = { sender: webContents, senderFrame: webContents.mainFrame };
  const open = handlers.get("minicode:openPreferredPath");
  await open(event, f.workspace, undefined, { targetId: "vscode", workspaceRoot: f.workspace, persistPreferredTargetPath: f.workspace });
  assert.equal(f.preferences.preferredFileOpenTarget(f.workspace), "vscode");
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].channel, "minicode:preferences:changed");
  assert.equal(broadcasts[0].payload.fileOpenTargetPerPath[f.workspace], "vscode");
  assert.equal("fileOpenTargets" in broadcasts[0].payload, false);
  await open(event, f.file, 11, { targetId: "cursor", workspaceRoot: f.workspace });
  assert.equal(f.preferences.preferredFileOpenTarget(f.workspace), "vscode");
  assert.equal(broadcasts.length, 1);
  assert.equal(path.basename(f.launches.at(-1).command), "Cursor.exe");
  await open(event, f.file, 7, { workspaceRoot: f.workspace });
  assert.equal(path.basename(f.launches.at(-1).command), "Code.exe");
  assert.deepEqual(f.launches.at(-1).args, ["--goto", `${f.file}:7:1`]);
  await assert.rejects(open(event, f.file, undefined, { targetId: "zed" }), /no longer installed/);
  const document = f.install(path.join(f.workspace, "report.pdf"));
  const launchCount = f.launches.length;
  await open(event, document, undefined, { workspaceRoot: f.workspace });
  assert.equal(f.openPaths.at(-1), document);
  assert.equal(f.launches.length, launchCount);
  await open(event, f.workspace, undefined, { workspaceRoot: f.workspace });
  assert.equal(f.openPaths.at(-1), f.workspace);
  assert.equal(f.launches.length, launchCount);
  await open(event, document, undefined, { targetId: "cursor", workspaceRoot: f.workspace });
  assert.equal(path.basename(f.launches.at(-1).command), "Cursor.exe");
  const originalLaunches = f.launches.length;
  const selectedInternal = await open(event, f.file, 9, { targetId: "minicode", workspaceRoot: f.workspace,
    persistPreferredTargetPath: f.workspace });
  assert.equal(selectedInternal.openInEditor, true);
  assert.equal(selectedInternal.path, f.file);
  assert.equal(f.launches.length, originalLaunches);
  assert.equal(f.preferences.preferredFileOpenTarget(f.workspace), "minicode");
  assert.equal(broadcasts.length, 2);
  assert.equal(broadcasts[1].payload.fileOpenTargetPerPath[f.workspace], "minicode");
  f.preferences.init(f.preferencesFile);
  assert.equal(f.preferences.preferredFileOpenTarget(f.workspace), "minicode");
  // Source persists an explicit target, including the actual file manager.
  await open(event, f.workspace, undefined, { targetId: "fileManager", workspaceRoot: f.workspace,
    persistPreferredTargetPath: f.workspace });
  assert.equal(f.preferences.preferredFileOpenTarget(f.workspace), "fileManager");
  assert.equal(broadcasts.length, 3);
  assert.equal(broadcasts[2].payload.fileOpenTarget, "fileManager");
  assert.equal(broadcasts[2].payload.fileOpenTargetPerPath[f.workspace], "fileManager");
  // Primary/header opens carry only targetId and remain temporary for editors.
  await open(event, f.file, 4, { targetId: "vscode", workspaceRoot: f.workspace });
  assert.equal(f.preferences.preferredFileOpenTarget(f.workspace), "fileManager");
  assert.equal(broadcasts.length, 3);
  const result = await open(event, document, undefined, { workspaceRoot: f.workspace, persistPreferredTargetPath: f.workspace });
  assert.equal(result.openInEditor, false);
  assert.equal(f.openPaths.at(-1), document);
  assert.equal(f.preferences.preferredFileOpenTarget(f.workspace), "fileManager");
  assert.equal(broadcasts.length, 3);
  // Existing global preference also suppresses implicit persistence on a new path.
  const otherWorkspace = path.join(f.root, "other-workspace");
  fs.mkdirSync(otherWorkspace);
  security.init({ initialRoots: [f.workspace, otherWorkspace], userOutputRoots: [] });
  await open(event, otherWorkspace, undefined, { workspaceRoot: otherWorkspace, persistPreferredTargetPath: otherWorkspace });
  assert.equal(f.preferences.preferredFileOpenTarget(otherWorkspace), "fileManager");
  assert.equal(Object.hasOwn(f.preferences.getPreferences().fileOpenTargetPerPath, otherWorkspace), false);
  assert.equal(broadcasts.length, 3);
});

test("macOS discovers actual system and user CLIs in source order and excludes the Antigravity Hub", async t => {
  const f = fixture(t, "darwin");
  const code = f.install("/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code");
  const insiders = f.install(path.join(f.userHome, "Applications/Code - Insiders.app/Contents/Resources/app/bin/code"));
  f.install("/Applications/Antigravity.app/Contents/MacOS/Antigravity");
  f.install("/Applications/Antigravity.app/Contents/Resources/app.asar", "Agentic Desktop Hub");
  f.install("/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal");
  f.install("/Applications/Warp.app/Contents/MacOS/Warp");
  const targets = await f.targets.fileOpenTargets();
  assert.deepEqual(Array.from(targets, target => target.id), ["minicode", "vscode", "vscodeInsiders", "system", "fileManager", "terminal", "warp"]);
  assert.equal(targets.find(target => target.id === "vscode").executable, code);
  assert.equal(targets.find(target => target.id === "vscode").iconPath, null);
  assert.equal(targets.find(target => target.id === "vscodeInsiders").executable, insiders);
  assert.equal(targets.find(target => target.id === "warp").iconPath, null);
  assert.equal(await f.targets.fileOpenTarget("antigravity"), null);
  for (const id of ["vscode", "vscodeInsiders"]) {
    const target = targets.find(target => target.id === id);
    await f.targets.openInTarget(target, f.workspace);
    await f.targets.openInTarget(target, f.file, 13, 4);
    assert.deepEqual(f.launches.at(-2).args, ["--goto", f.workspace]);
    assert.deepEqual(f.launches.at(-1).args, ["--goto", `${f.file}:13:4`]);
  }
  const cli = f.install(path.join(f.userHome, "Applications/Antigravity.app/Contents/Resources/app/bin/antigravity"));
  const antigravity = await f.targets.fileOpenTarget("antigravity");
  assert.equal(antigravity.executable, cli);
  assert.equal(antigravity.icon, "apps/antigravity.png");
  await f.targets.openInTarget(antigravity, f.file, 6, 2);
  assert.deepEqual(f.launches.at(-1).args, ["--goto", `${f.file}:6:2`]);
  fs.unlinkSync(f.physicalPath(cli));
  const ideCli = f.install("/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity");
  const separateIde = await f.targets.fileOpenTarget("antigravity");
  assert.equal(separateIde.executable, ideCli);
  assert.equal(separateIde.iconPath, null);
  await f.targets.openInTarget(separateIde, f.file, 9, 2);
  assert.equal(f.launches.at(-1).command, ideCli);
  assert.deepEqual(f.launches.at(-1).args, ["--goto", `${f.file}:9:2`]);
  fs.unlinkSync(f.physicalPath(code));
  assert.equal(await f.targets.fileOpenTarget("vscode"), null);
  for (const id of ["devin", "bbedit", "emacs", "windsurf", "iterm2", "kitty", "ghostty", "warp", "xcode", "goland", "rustrover", "textmate"]) {
    f.preferences.setPreferences({ fileOpenTarget: id });
    f.preferences.init(f.preferencesFile);
    assert.equal(f.preferences.getPreferences().fileOpenTarget, id);
  }
  assert.equal(f.probes.every(probe => probe.command === "/usr/bin/xcode-select" && probe.options.timeout === 1000), true);
});

test("macOS Cursor requires both native executable and CLI and transfers Node environment options", async t => {
  const f = fixture(t, "darwin");
  const executable = f.install("/Applications/Cursor Preview.app/Contents/MacOS/Cursor");
  assert.equal(await f.targets.fileOpenTarget("cursor"), null);
  const cli = f.install("/Applications/Cursor Preview.app/Contents/Resources/app/out/cli.js");
  Object.assign(f.env, { NODE_OPTIONS: "--max-old-space-size=4096", NODE_REPL_EXTERNAL_MODULE: "/actual/repl.js" });
  const target = await f.targets.fileOpenTarget("cursor");
  await f.targets.openInTarget(target, f.file, 8, 3);
  const launch = f.launches.at(-1);
  assert.equal(launch.command, executable);
  assert.deepEqual(launch.args, [cli, "--goto", `${f.file}:8:3`]);
  assert.equal(launch.options.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(launch.options.env.VSCODE_NODE_OPTIONS, f.env.NODE_OPTIONS);
  assert.equal(launch.options.env.VSCODE_NODE_REPL_EXTERNAL_MODULE, f.env.NODE_REPL_EXTERNAL_MODULE);
  assert.equal(Object.hasOwn(launch.options.env, "NODE_OPTIONS"), false);
  assert.equal(Object.hasOwn(launch.options.env, "NODE_REPL_EXTERNAL_MODULE"), false);
  fs.unlinkSync(f.physicalPath(cli));
  await assert.rejects(f.targets.openInTarget(target, f.file), /CLI entrypoint not available/);
});

test("macOS terminals open directories or quoted editor locations, with native failure falling back to the directory", async t => {
  const f = fixture(t, "darwin");
  for (const bundle of ["/System/Applications/Utilities/Terminal.app", "/Applications/iTerm2.app", "/Applications/kitty.app", "/Applications/Ghostty.app", "/Applications/Warp.app"]) {
    f.install(path.join(bundle, "Contents/Info.plist"));
  }
  const targets = await f.targets.fileOpenTargets();
  const target = id => targets.find(target => target.id === id);
  f.env.VISUAL = "nvim --";
  f.env.EDITOR = "nano";
  const quotedFile = f.install(path.join(f.workspace, "a'b $x.ts"));
  await f.targets.openInTarget(target("terminal"), f.workspace);
  assert.deepEqual(f.launches.at(-1).args, ["-a", "Terminal", f.workspace]);
  await f.targets.openInTarget(target("terminal"), quotedFile, 7, 2);
  assert.equal(f.launches.at(-1).command, "/usr/bin/osascript");
  assert.match(f.launches.at(-1).args[1], /\+call cursor\(7,2\)/);
  await f.targets.openInTarget(target("kitty"), quotedFile, 7, 2);
  assert.deepEqual(f.launches.at(-1).args.slice(0, 6), ["-na", "kitty.app", "--args", "/bin/zsh", "-lc", `cd '${f.workspace}' && 'nvim' '+call cursor(7,2)' '--' '${quotedFile.replaceAll("'", "'\\''")}'`]);
  await f.targets.openInTarget(target("ghostty"), f.file, 3, 1);
  assert.deepEqual(f.launches.at(-1).args.slice(0, 6), ["-na", "Ghostty.app", "--args", "-e", "/bin/zsh", "-lc"]);
  await f.targets.openInTarget(target("iterm2"), f.file, 5, 1);
  assert.match(f.launches.at(-1).args[1], /create window with default profile/);
  await f.targets.openInTarget(target("warp"), f.file);
  assert.deepEqual(f.launches.at(-1).args, ["-a", "Warp", f.workspace]);
  f.childProcess.launch = command => command === "/usr/bin/osascript" ? { status: 1 } : { status: 0 };
  await f.targets.openInTarget(target("terminal"), f.file, 5, 1);
  assert.deepEqual(f.launches.at(-1).args, ["-a", "Terminal", f.workspace]);
  f.env.VISUAL = "";
  f.env.EDITOR = "nano";
  await f.targets.openInTarget(target("kitty"), f.file, 9, 4);
  assert.ok(f.launches.at(-1).args.at(-1).includes("'nano' '+9,4'"));
  await f.targets.openInTarget(target("fileManager"), f.file);
  assert.deepEqual(f.launches.at(-1).args, ["-R", f.file]);
});

test("macOS native editor factories cover versioned bundles, Toolbox, Zed locations and TextMate URLs", async t => {
  const f = fixture(t, "darwin");
  const entries = [
    ["devin", "/Applications/Devin.app/Contents/Resources/app/bin/devin-desktop"],
    ["bbedit", "/Applications/BBEdit 15.app/Contents/MacOS/BBEdit"],
    ["emacs", "/Applications/Emacs 30.app/Contents/MacOS/Emacs"],
    ["sublimeText", "/Applications/Sublime Text 4.app/Contents/SharedSupport/bin/subl"],
    ["zed", "/Applications/Zed Preview.app/Contents/MacOS/zed"],
    ["windsurf", "/Applications/Windsurf.app/Contents/Resources/app/bin/windsurf"],
    ["goland", "/Applications/GoLand 2026.2.app/Contents/MacOS/goland"],
    ["rustrover", path.join(f.userHome, "Library/Application Support/JetBrains/Toolbox/apps/rustrover/ch-0/2026.2/RustRover.app/Contents/MacOS/rustrover")],
    ["textmate", "/Applications/TextMate 2.app/Contents/MacOS/TextMate"],
  ];
  for (const [, file] of entries) f.install(file);
  f.install(path.join(f.userHome, "Library/Application Support/JetBrains/Toolbox/apps/rustrover/ch-0/2025.1/RustRover.app/Contents/MacOS/rustrover"));
  const targets = await f.targets.fileOpenTargets();
  assert.deepEqual(Array.from(targets, target => target.id), ["minicode", ...entries.slice(0, 6).map(([id]) => id), "system", "fileManager", ...entries.slice(6).map(([id]) => id)]);
  for (const [id, executable] of entries.filter(([id]) => !["bbedit", "emacs", "textmate"].includes(id))) {
    assert.equal(targets.find(target => target.id === id).executable, executable);
  }
  const target = id => targets.find(target => target.id === id);
  await f.targets.openInTarget(target("goland"), f.file, 3, 2);
  assert.deepEqual(f.launches.at(-1).args, ["--line", "3", "--column", "2", f.file]);
  await f.targets.openInTarget(target("sublimeText"), f.file, 3, 2);
  assert.deepEqual(f.launches.at(-1).args, [`${f.file}:3:2`]);
  await f.targets.openInTarget(target("bbedit"), f.file, 3, 2);
  assert.deepEqual(f.launches.at(-1).args, ["-a", "BBEdit", f.file]);
  await f.targets.openInTarget(target("zed"), f.file, 3, 2);
  assert.deepEqual(f.launches.at(-2).args, ["-a", "/Applications/Zed Preview.app", f.file]);
  assert.deepEqual(f.launches.at(-1).args, [`${f.file}:3:2`]);
  await f.targets.openInTarget(target("textmate"), f.file, 3, 2);
  const url = new URL(f.launches.at(-1).args[2]);
  assert.equal(url.protocol, "txmt:");
  assert.equal(url.searchParams.get("url"), require("node:url").pathToFileURL(f.file).toString());
  assert.equal(url.searchParams.get("line"), "3");
  assert.equal(url.searchParams.get("column"), "2");
});

test("macOS Xcode uses the selected developer tools and nearest workspace, then native application fallback", async t => {
  const f = fixture(t, "darwin");
  const app = "/Applications/Xcode 26.app";
  f.install(`${app}/Contents/Info.plist`);
  const developer = path.join(f.root, "selected-developer");
  const xed = f.install(path.join(developer, "usr/bin/xed"));
  f.childProcess.probe = () => ({ status: 0, stdout: developer + "\n" });
  const workspace = path.join(f.workspace, "App.xcworkspace");
  f.install(path.join(workspace, "contents.xcworkspacedata"));
  f.install(path.join(f.workspace, "Package.swift"));
  const target = await f.targets.fileOpenTarget("xcode");
  assert.equal(target.executable, xed);
  assert.equal(target.iconPath, app);
  await f.targets.openInTarget(target, f.file, 4, 2);
  assert.deepEqual(f.launches.at(-1).args, ["--project", workspace, "--line", "4", f.file]);
  assert.equal(f.probes.every(probe => probe.options.timeout === 1000), true);
  f.childProcess.probe = () => ({ status: 1, stdout: "" });
  const fallback = await f.targets.fileOpenTarget("xcode");
  await f.targets.openInTarget(fallback, f.file, 4, 2);
  assert.equal(f.launches.at(-1).command, "/usr/bin/open");
  assert.deepEqual(f.launches.at(-1).args, ["-a", app, f.file]);
});

test("macOS settings IPC retains bundled brand icons and validates real installed targets again when opening", async t => {
  const f = fixture(t, "darwin");
  const code = f.install("/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code");
  f.install("/Applications/Antigravity.app/Contents/MacOS/Antigravity");
  f.install("/Applications/Warp.app/Contents/MacOS/Warp");
  const handlers = new Map(), icons = [];
  const webContents = { mainFrame: {}, send() {} };
  const window = { webContents, isDestroyed: () => false };
  const electron = { shell: f.shell,
    app: { getLocale: () => "zh-CN", getFileIcon: async file => {
      icons.push(file); return { isEmpty: () => false, toDataURL: () => "data:image/png;base64,fixture" };
    } },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} },
  };
  const security = require("../../security");
  security.init({ initialRoots: [f.workspace], userOutputRoots: [] });
  const ipc = load("ipc-handlers.js", { electron, "./open-targets": f.targets, "./security": security }, f.testProcess);
  ipc.init({ desktopPreferences: f.preferences, getMainWindows: () => [window], getPreferenceWindows: () => [window],
    getWindowForSender: sender => sender === webContents ? window : null,
    getWindowRecord: () => ({ windowInstanceId: "mac-open-target-fixture" }) });
  ipc.registerIpcHandlers();
  const event = { sender: webContents, senderFrame: webContents.mainFrame };
  const result = await handlers.get("minicode:preferences:getTargets")(event);
  assert.deepEqual(Array.from(result.fileOpenTargets, target => target.id), ["minicode", "vscode", "system", "fileManager", "warp"]);
  assert.equal(result.fileOpenTargets.find(target => target.id === "vscode").icon, "apps/vscode.png");
  assert.equal(result.fileOpenTargets.find(target => target.id === "warp").icon, "apps/terminal.png");
  assert.deepEqual(icons, []);
  f.preferences.setPreferences({ fileOpenTarget: "vscode" });
  f.preferences.init(f.preferencesFile);
  const open = handlers.get("minicode:openPreferredPath");
  await open(event, f.file, 14, { workspaceRoot: f.workspace });
  assert.equal(f.launches.at(-1).command, code);
  assert.deepEqual(f.launches.at(-1).args, ["--goto", `${f.file}:14:1`]);
  fs.unlinkSync(f.physicalPath(code));
  await assert.rejects(open(event, f.file, 14, { targetId: "vscode" }), /no longer installed/);
});

test("W8VIS-06 & SKL-09: default minicode target exposes brand icon without macOS getFileIcon lookup, and native extensions resolve macOS recommended app bundles", async t => {
  const f = fixture(t, "darwin");
  const minicodeTarget = await f.targets.fileOpenTarget("minicode");
  assert.equal(minicodeTarget.id, "minicode");
  assert.equal(minicodeTarget.icon, "favicon.svg");
  assert.equal(minicodeTarget.iconPath, null);

  // Verify extension catalog & macOS recommended app bundle resolution
  assert.equal(f.targets.isNativeOpenFileExtension("/tmp/diagram.fig"), true);
  assert.equal(f.targets.isNativeOpenFileExtension("/tmp/report.pdf"), true);
  assert.equal(f.targets.isNativeOpenFileExtension("/tmp/index.ts"), false);
  assert.deepEqual(Array.from(f.targets.recommendedMacBundleIdsForExtension("docx")), ["com.microsoft.Word", "com.apple.iWork.Pages"]);

  f.install("/Applications/Figma.app/Contents/Info.plist");
  const figResolved = await f.targets.resolveFileOpenTargetForPath("/tmp/mock.fig", { platform: "darwin" });
  assert.equal(figResolved.id, "system");
  assert.equal(figResolved.recommendedTargetId, "figma");
  assert.equal(figResolved.bundleId, "com.figma.Desktop");
  assert.equal(figResolved.label, "Figma");
  assert.equal(figResolved.iconPath, "/Applications/Figma.app");

  const fallbackResolved = await f.targets.resolveFileOpenTargetForPath("/tmp/slide.pptx", { platform: "darwin" });
  assert.equal(fallbackResolved.id, "system");
  assert.equal(fallbackResolved.isNativeExtension, true);
  assert.equal(fallbackResolved.iconPath, "/tmp/slide.pptx");
});
