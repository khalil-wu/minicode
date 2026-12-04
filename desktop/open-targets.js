"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { shell } = require("electron");
const { pathToFileURL, URL } = require("node:url");
const nativeOpenFileExtensions = require("./native-open-file-extensions.json");

// Codex ebH: macOS recommended native application bundle IDs per non-code file
// extension. Paired with native-open-file-extensions.json (+ "html") so non-code
// files resolve to concrete native macOS applications with dynamic app icons.
const NATIVE_EXTENSION_MAC_BUNDLE_IDS = new Map([
  ["pdf", ["com.apple.Preview"]],
  ["png", ["com.apple.Preview"]],
  ["jpg", ["com.apple.Preview"]],
  ["jpeg", ["com.apple.Preview"]],
  ["gif", ["com.apple.Preview"]],
  ["bmp", ["com.apple.Preview"]],
  ["tiff", ["com.apple.Preview"]],
  ["ico", ["com.apple.Preview"]],
  ["webp", ["com.apple.Preview"]],
  ["mov", ["com.apple.QuickTimePlayerX"]],
  ["mp4", ["com.apple.QuickTimePlayerX"]],
  ["m4v", ["com.apple.QuickTimePlayerX"]],
  ["avi", ["com.apple.QuickTimePlayerX"]],
  ["mkv", ["com.apple.QuickTimePlayerX"]],
  ["webm", ["com.apple.QuickTimePlayerX"]],
  ["mpg", ["com.apple.QuickTimePlayerX"]],
  ["mpeg", ["com.apple.QuickTimePlayerX"]],
  ["mp3", ["com.apple.QuickTimePlayerX"]],
  ["wav", ["com.apple.QuickTimePlayerX"]],
  ["m4a", ["com.apple.QuickTimePlayerX"]],
  ["aac", ["com.apple.QuickTimePlayerX"]],
  ["aiff", ["com.apple.QuickTimePlayerX"]],
  ["aif", ["com.apple.QuickTimePlayerX"]],
  ["flac", ["com.apple.QuickTimePlayerX"]],
  ["caf", ["com.apple.QuickTimePlayerX"]],
  ["zip", ["com.apple.archiveutility"]],
  ["tar", ["com.apple.archiveutility"]],
  ["gz", ["com.apple.archiveutility"]],
  ["tgz", ["com.apple.archiveutility"]],
  ["bz2", ["com.apple.archiveutility"]],
  ["tbz", ["com.apple.archiveutility"]],
  ["xz", ["com.apple.archiveutility"]],
  ["txz", ["com.apple.archiveutility"]],
  ["7z", ["com.apple.archiveutility"]],
  ["rar", ["com.apple.archiveutility"]],
  ["sketch", ["com.bohemiancoding.sketch3"]],
  ["fig", ["com.figma.Desktop"]],
  ["psd", ["com.adobe.Photoshop"]],
  ["ai", ["com.adobe.illustrator"]],
  ["indd", ["com.adobe.InDesign"]],
  ["xd", ["com.adobe.xd"]],
  ["doc", ["com.microsoft.Word", "com.apple.iWork.Pages"]],
  ["docx", ["com.microsoft.Word", "com.apple.iWork.Pages"]],
  ["xls", ["com.microsoft.Excel", "com.apple.iWork.Numbers"]],
  ["xlsm", ["com.microsoft.Excel", "com.apple.iWork.Numbers"]],
  ["xlsx", ["com.microsoft.Excel", "com.apple.iWork.Numbers"]],
  ["csv", ["com.microsoft.Excel", "com.apple.iWork.Numbers"]],
  ["ppt", ["com.microsoft.Powerpoint", "com.apple.iWork.Keynote"]],
  ["pptx", ["com.microsoft.Powerpoint", "com.apple.iWork.Keynote"]],
  ["key", ["com.apple.iWork.Keynote"]],
  ["pages", ["com.apple.iWork.Pages"]],
  ["numbers", ["com.apple.iWork.Numbers"]],
]);

const NATIVE_OPEN_FILE_EXTENSION_SET = new Set(
  Array.isArray(nativeOpenFileExtensions)
    ? nativeOpenFileExtensions.map(ext => String(ext || "").trim().toLowerCase()).filter(Boolean)
    : [...NATIVE_EXTENSION_MAC_BUNDLE_IDS.keys(), "html"],
);

const MAC_NATIVE_BUNDLE_APPS = {
  "com.apple.Preview": { id: "preview", label: "Preview", bundles: ["/System/Applications/Preview.app", "/Applications/Preview.app"] },
  "com.apple.QuickTimePlayerX": { id: "quickTimePlayer", label: "QuickTime Player", bundles: ["/System/Applications/QuickTime Player.app", "/Applications/QuickTime Player.app"] },
  "com.apple.archiveutility": { id: "archiveUtility", label: "Archive Utility", bundles: ["/System/Library/CoreServices/Applications/Archive Utility.app"] },
  "com.bohemiancoding.sketch3": { id: "sketch", label: "Sketch", bundles: ["/Applications/Sketch.app"] },
  "com.figma.Desktop": { id: "figma", label: "Figma", bundles: ["/Applications/Figma.app"] },
  "com.adobe.Photoshop": { id: "photoshop", label: "Adobe Photoshop", bundles: ["/Applications/Adobe Photoshop.app"], prefix: "Adobe Photoshop" },
  "com.adobe.illustrator": { id: "illustrator", label: "Adobe Illustrator", bundles: ["/Applications/Adobe Illustrator.app"], prefix: "Adobe Illustrator" },
  "com.adobe.InDesign": { id: "indesign", label: "Adobe InDesign", bundles: ["/Applications/Adobe InDesign.app"], prefix: "Adobe InDesign" },
  "com.adobe.xd": { id: "adobeXd", label: "Adobe XD", bundles: ["/Applications/Adobe XD.app"], prefix: "Adobe XD" },
  "com.microsoft.Word": { id: "microsoftWord", label: "Microsoft Word", bundles: ["/Applications/Microsoft Word.app"] },
  "com.apple.iWork.Pages": { id: "pages", label: "Pages", bundles: ["/Applications/Pages.app", "/System/Applications/Pages.app"] },
  "com.microsoft.Excel": { id: "microsoftExcel", label: "Microsoft Excel", bundles: ["/Applications/Microsoft Excel.app"] },
  "com.apple.iWork.Numbers": { id: "numbers", label: "Numbers", bundles: ["/Applications/Numbers.app", "/System/Applications/Numbers.app"] },
  "com.microsoft.Powerpoint": { id: "microsoftPowerPoint", label: "Microsoft PowerPoint", bundles: ["/Applications/Microsoft PowerPoint.app"] },
  "com.apple.iWork.Keynote": { id: "keynote", label: "Keynote", bundles: ["/Applications/Keynote.app", "/System/Applications/Keynote.app"] },
};

// Target availability and launch arguments follow the installed Codex
// open-in-targets catalog. Each platform advertises only detected applications.
const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
const programRoots = [path.join(localAppData, "Programs"), process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean);
const windowsApps = path.join(localAppData, "Microsoft", "WindowsApps");
const shortcutRoots = [
  process.env.APPDATA && path.join(process.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs"),
  process.env.ProgramData && path.join(process.env.ProgramData, "Microsoft", "Windows", "Start Menu", "Programs"),
].filter(Boolean);

const exists = file => new Promise(resolve => fs.exists(file, resolve));
async function firstExisting(paths) {
  for (const file of paths) if (await exists(file)) return file;
  return null;
}

function runProbe(command, args, encoding = "utf8", timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], ...(timeout ? { timeout } : {}) });
    const chunks = [];
    child.stdout.on("data", chunk => chunks.push(chunk));
    child.stderr.resume();
    child.once("error", reject);
    child.once("close", status => resolve({ status, stdout: Buffer.concat(chunks).toString(encoding) }));
  });
}

async function commandPath(...names) {
  const directories = (process.env.Path ?? process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const extensions = process.platform === "win32" ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";") : [];
  for (const name of names) for (const directory of directories) {
    for (const suffix of path.extname(name) ? [""] : ["", ...extensions]) {
      const candidate = path.join(directory.replace(/^"|"$/g, ""), `${name}${suffix}`);
      if (await exists(candidate)) return candidate;
    }
  }
  return null;
}

function installedPath(paths) {
  return firstExisting(programRoots.flatMap(root => paths.map(parts => path.join(root, ...parts))));
}

function executableBeside(command, name) {
  const directory = path.dirname(command);
  const candidates = path.basename(directory).toLowerCase() === "bin"
    ? [path.join(path.dirname(directory), name), path.join(directory, name)]
    : [path.join(directory, name)];
  return firstExisting(candidates);
}

async function codeExecutable(command, name, directory) {
  const found = await commandPath(command);
  if (found) return await executableBeside(found, name) ?? (path.basename(found).toLowerCase() === name.toLowerCase() ? found : null);
  return installedPath([[directory, name]]);
}

async function findShortcut(names) {
  const wanted = new Set(names.map(name => name.toLowerCase()));
  const find = async directory => {
    if (!await exists(directory)) return null;
    for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
      const candidate = path.join(directory, entry.name);
      if (entry.isFile() && wanted.has(entry.name.toLowerCase())) return candidate;
      if (entry.isDirectory()) {
        const result = await find(candidate);
        if (result) return result;
      }
    }
    return null;
  };
  for (const root of shortcutRoots) {
    const result = await find(root);
    if (result) return result;
  }
  return null;
}

async function terminalExecutable() {
  const direct = await commandPath("wt.exe") ?? path.join(windowsApps, "wt.exe");
  if (await exists(direct)) return direct;
  const shortcut = await findShortcut(["Terminal.lnk", "Windows Terminal.lnk"]);
  return shortcut ? shell.readShortcutLink(shortcut).target : null;
}

async function cursorExecutable() {
  const command = await commandPath("cursor");
  if (command) {
    if (path.basename(command).toLowerCase() === "cursor.exe") return command;
    const directory = path.dirname(command);
    if (path.basename(directory).toLowerCase() === "bin"
      && path.basename(path.dirname(directory)).toLowerCase() === "app"
      && path.basename(path.dirname(path.dirname(directory))).toLowerCase() === "resources") {
      const executable = path.join(directory, "..", "..", "..", "Cursor.exe");
      if (await exists(executable)) return executable;
    }
  }
  return installedPath([["Cursor", "Cursor.exe"]]);
}

async function visualStudioExecutable() {
  const command = await commandPath("devenv.exe", "devenv");
  if (command) return command;
  const installed = await installedPath(["2022", "2019", "2017"].flatMap(version =>
    ["Community", "Professional", "Enterprise", "Preview", "BuildTools"].map(edition =>
      ["Microsoft Visual Studio", version, edition, "Common7", "IDE", "devenv.exe"])));
  if (installed) return installed;
  const finder = await installedPath([["Microsoft Visual Studio", "Installer", "vswhere.exe"]]);
  if (!finder) return null;
  const result = await runProbe(finder, ["-products", "*", "-all", "-find", "**\\Common7\\IDE\\devenv.exe", "-utf8", "-nologo", "-prerelease"]);
  return result.status === 0 ? firstExisting(result.stdout.split(/\r?\n/).map(file => file.trim()).filter(Boolean)) : null;
}

async function jetBrainsExecutable(commands, prefixes, executables, extraPaths = []) {
  const command = await commandPath(...commands);
  if (command) return command;
  for (const root of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean)) {
    const directory = path.join(root, "JetBrains");
    if (!await exists(directory)) continue;
    for (const entry of (await fs.promises.readdir(directory)).sort((a, b) => b.localeCompare(a))) {
      if (!prefixes.some(prefix => entry.toLowerCase().startsWith(prefix))) continue;
      const executable = await firstExisting(executables.map(name => path.join(directory, entry, "bin", name)));
      if (executable) return executable;
    }
  }
  return installedPath(extraPaths);
}

async function wslInstalled() {
  const command = await commandPath("wsl.exe");
  if (!command) return false;
  const status = await runProbe(command, ["--status"]);
  if (status.status !== 0) return false;
  const list = await runProbe(command, ["--list", "--verbose"], "utf16le");
  if (list.status !== 0) return false;
  if (list.stdout.split(/\r?\n/).some(line => line.trim().startsWith("*"))) return true;
  const quiet = await runProbe(command, ["--list", "--quiet"], "utf16le");
  return quiet.status === 0 && quiet.stdout.split(/\r?\n/).some(line => line.trim().toLowerCase().startsWith("ubuntu"));
}

function containingDirectory(file) { return fs.statSync(file).isDirectory() ? file : path.dirname(file); }
const codeArgs = (file, line, column = 1) => line == null ? [file] : ["--goto", `${file}:${line}:${column}`];
const locationArgs = (file, line, column = 1) => [line == null ? file : `${file}:${line}:${column}`];
const jetBrainsArgs = (file, line, column = 1) => line == null ? [file] : ["--line", String(line), "--column", String(column), file];

const windowsTargets = [
  { id: "vscode", label: "VS Code", icon: "vscode.png", kind: "editor", detect: () => codeExecutable("code", "Code.exe", "Microsoft VS Code"), args: codeArgs },
  { id: "vscodeInsiders", label: "VS Code Insiders", icon: "vscode-insiders.png", kind: "editor", detect: () => codeExecutable("code-insiders", "Code - Insiders.exe", "Microsoft VS Code Insiders"), args: codeArgs },
  { id: "visualStudio", label: "Visual Studio", icon: "vscode.png", kind: "editor", detect: visualStudioExecutable, args: file => [file] },
  { id: "cursor", label: "Cursor", icon: "cursor.png", kind: "editor", detect: cursorExecutable, args: codeArgs },
  { id: "sublimeText", label: "Sublime Text", icon: "sublime-text.png", kind: "editor", detect: async () => {
    const command = await commandPath("subl.exe", "subl");
    return command ? await executableBeside(command, "sublime_text.exe") ?? command : installedPath([["Sublime Text", "sublime_text.exe"], ["Sublime Text", "subl.exe"]]);
  }, args: locationArgs },
  { id: "zed", label: "Zed", icon: "zed.png", kind: "editor", detect: async () => await commandPath("zed.exe", "zed") ?? installedPath([["Zed", "Zed.exe"]]), args: locationArgs },
  { id: "antigravity", label: "Antigravity", icon: "antigravity.png", kind: "editor", detect: async () => await commandPath("antigravity.exe", "antigravity.cmd", "antigravity")
    ?? installedPath(["Antigravity", "antigravity"].flatMap(directory => [[directory, "Antigravity.exe"], [directory, "bin", "antigravity.cmd"], [directory, "resources", "app", "bin", "antigravity.cmd"]])), iconPath: () => null, args: codeArgs },
  { id: "githubDesktop", label: "GitHub Desktop", icon: "vscode.png", kind: "editor", detect: async () => {
    const command = await commandPath("github.exe", "github");
    if (command) return await executableBeside(command, "GitHubDesktop.exe") ?? command;
    return await firstExisting([path.join(localAppData, "GitHubDesktop", "GitHubDesktop.exe"), path.join(localAppData, "GitHub Desktop", "GitHubDesktop.exe")])
      ?? installedPath([["GitHub Desktop", "GitHubDesktop.exe"], ["GitHubDesktop", "GitHubDesktop.exe"]]);
  }, args: file => [containingDirectory(file)] },
  { id: "fileManager", label: "File Explorer", icon: "file-explorer.png", kind: "fileManager", detect: () => path.join(process.env.SystemRoot ?? process.env.windir, "explorer.exe") },
  { id: "terminal", label: "Terminal", icon: "microsoft-terminal.png", kind: "terminal", detect: terminalExecutable, iconPath: () => null, detached: true, args: file => ["-d", containingDirectory(file)] },
  { id: "gitBash", label: "Git Bash", icon: "vscode.png", kind: "terminal", detect: async () => {
    const command = await commandPath("git-bash.exe", "git-bash");
    return command ? await executableBeside(command, "git-bash.exe") ?? command : installedPath([["Git", "git-bash.exe"], ["Git", "bin", "bash.exe"]]);
  }, iconPath: async executable => await findShortcut(["Git Bash.lnk"]) ?? await installedPath([["Git", "git-bash.exe"]]) ?? executable, args: file => [`--cd=${containingDirectory(file)}`] },
  { id: "cmder", label: "Cmder", icon: "cmder.png", kind: "terminal", detect: async () => {
    const root = process.env.CMDER_ROOT?.trim();
    if (root && await exists(path.join(root, "Cmder.exe"))) return path.join(root, "Cmder.exe");
    const command = await commandPath("cmder.exe", "cmder");
    if (command) return command;
    const shortcut = await findShortcut(["Cmder.lnk"]);
    return shortcut ? shell.readShortcutLink(shortcut).target : null;
  }, args: file => ["/START", containingDirectory(file)] },
  { id: "wsl", label: "WSL", icon: "terminal.png", kind: "terminal", detect: async () => await wslInstalled() ? terminalExecutable() : null,
    iconPath: async () => await findShortcut(["WSL.lnk"]) ?? firstExisting([path.join(windowsApps, "wsl.exe")]), detached: true, args: file => {
      const directory = containingDirectory(file);
      const distro = directory.match(/^(?:\\\\|\/\/)(?:\?[\\/]UNC[\\/])?(?:wsl\$|wsl\.localhost)[\\/]([^\\/]+)/i)?.[1];
      return ["-d", directory, "wsl.exe", ...(distro ? ["-d", distro] : [])];
    } },
  ...[
    ["androidStudio", "Android Studio", "android-studio.png", "studio", ["android studio"], [["Android", "Android Studio", "bin", "studio64.exe"], ["Android", "Android Studio", "bin", "studio.exe"]]],
    ["intellij", "IntelliJ IDEA", "intellij.png", "idea", ["intellij idea", "idea"], []],
    ["rider", "Rider", "rider.png", "rider", ["rider"], []],
    ["pycharm", "PyCharm", "pycharm.png", "pycharm", ["pycharm"], []],
    ["webstorm", "WebStorm", "webstorm.svg", "webstorm", ["webstorm"], []],
    ["phpstorm", "PhpStorm", "phpstorm.png", "phpstorm", ["phpstorm"], []],
  ].map(([id, label, icon, command, prefixes, extraPaths]) => ({ id, label, icon, kind: "editor", args: jetBrainsArgs,
    detect: () => jetBrainsExecutable([`${command}64.exe`, `${command}.exe`, command], prefixes, [`${command}64.exe`, `${command}.exe`], extraPaths) })),
];

// Codex searches system and per-user Applications, including versioned
// bundles and JetBrains Toolbox. A directory name alone is never a CLI.
const macApplicationRoots = ["/Applications", path.join(os.homedir(), "Applications")];
const macVariants = file => file.startsWith("/Applications/")
  ? [file, path.join(macApplicationRoots[1], file.slice("/Applications/".length))] : [file];
const macExisting = files => firstExisting(files.flatMap(macVariants));
async function macEntries(directory) {
  try { return await fs.promises.readdir(directory); } catch { return []; }
}
async function macBundle(prefix) {
  for (const root of macApplicationRoots) for (const name of await macEntries(root)) {
    if (name.toLowerCase().startsWith(prefix.toLowerCase()) && name.toLowerCase().endsWith(".app")) {
      const candidate = path.join(root, name);
      if (await exists(candidate)) return candidate;
    }
  }
  return null;
}
async function macBundleExecutable(prefix, executable) {
  for (const root of macApplicationRoots) for (const name of await macEntries(root)) {
    if (name.toLowerCase().startsWith(prefix.toLowerCase()) && name.toLowerCase().endsWith(".app")) {
      const candidate = path.join(root, name, "Contents", "MacOS", executable);
      if (await exists(candidate)) return candidate;
    }
  }
  return null;
}
function macIconPath(executable) {
  const index = executable.indexOf(".app/");
  return index < 0 ? executable : executable.slice(0, index + 4);
}
const macCodeArgs = (file, line, column = 1) => ["--goto", line == null ? file : `${file}:${line}:${column}`];
function macCodeTarget(id, label, icon, bundles, command) {
  return { id, label, icon, kind: "editor", args: macCodeArgs,
    detect: () => macExisting(bundles.map(bundle => `/Applications/${bundle}.app/Contents/Resources/app/bin/${command}`)) };
}
async function macCursor() {
  const bundles = ["/Applications/Cursor.app", "/Applications/Cursor Preview.app", "/Applications/Cursor Nightly.app"];
  const discovered = await macBundle("Cursor");
  if (discovered) bundles.push(discovered);
  for (const bundle of bundles.flatMap(macVariants)) {
    const executable = path.join(bundle, "Contents", "MacOS", "Cursor");
    const cli = path.join(bundle, "Contents", "Resources", "app", "out", "cli.js");
    if (await exists(executable) && await exists(cli)) return { executable, cli };
  }
  return null;
}
function macCursorEnvironment() {
  const environment = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  if (environment.NODE_OPTIONS !== undefined) environment.VSCODE_NODE_OPTIONS = environment.NODE_OPTIONS;
  if (environment.NODE_REPL_EXTERNAL_MODULE !== undefined) environment.VSCODE_NODE_REPL_EXTERNAL_MODULE = environment.NODE_REPL_EXTERNAL_MODULE;
  delete environment.NODE_OPTIONS;
  delete environment.NODE_REPL_EXTERNAL_MODULE;
  return environment;
}
async function macJetBrains(label, executable) {
  const direct = await macExisting([`/Applications/${label}.app/Contents/MacOS/${executable}`])
    ?? await macBundleExecutable(label, executable);
  if (direct) return direct;
  const root = path.join(os.homedir(), "Library", "Application Support", "JetBrains", "Toolbox", "apps");
  const newest = directory => macEntries(directory).then(names => names.sort((a, b) => b.localeCompare(a)));
  for (const product of await newest(root)) for (const channel of await newest(path.join(root, product))) {
    for (const version of await newest(path.join(root, product, channel))) {
      const directory = path.join(root, product, channel, version);
      for (const name of await newest(directory)) {
        if (!name.toLowerCase().startsWith(label.toLowerCase()) || !name.toLowerCase().endsWith(".app")) continue;
        const candidate = path.join(directory, name, "Contents", "MacOS", executable);
        if (await exists(candidate)) return candidate;
      }
    }
  }
  return null;
}
const shellQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
function editorTokens(value) {
  const result = [];
  let token = "", quote = "", started = false;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (char === "\\" && quote !== "'") {
      if (++index === value.length) return null;
      token += value[index]; started = true;
    } else if (quote) {
      if (char === quote) quote = ""; else token += char;
    } else if (char === "'" || char === '"') { quote = char; started = true; }
    else if (/\s/.test(char)) { if (started) result.push(token); token = ""; started = false; }
    else { token += char; started = true; }
  }
  if (quote) return null;
  if (started) result.push(token);
  return result.length ? result : null;
}
async function macTerminalEditor(file, line, column) {
  if (fs.statSync(file).isDirectory()) return null;
  const editor = process.env.VISUAL?.trim() || process.env.EDITOR?.trim() || await commandPath("nvim", "vim", "nano", "less");
  if (!editor) return null;
  const tokens = editorTokens(editor);
  if (!tokens) return `cd ${shellQuote(path.dirname(file))} && ${editor} ${shellQuote(file)}`;
  const name = path.basename(tokens[0]).replace(/\.exe$/i, "").toLowerCase();
  const location = line == null ? [] : ["vim", "nvim"].includes(name) ? [`+call cursor(${line},${column ?? 1})`]
    : name === "nano" ? [`+${line},${column ?? 1}`] : name === "less" ? [`+${line}g`] : [];
  const separator = tokens.indexOf("--");
  const args = separator < 0 ? [...tokens, ...location, file] : [...tokens.slice(0, separator), ...location, ...tokens.slice(separator), file];
  return `cd ${shellQuote(path.dirname(file))} && ${args.map(shellQuote).join(" ")}`;
}
function macAppTarget(id, label, icon, bundles, appName = label, kind = "editor") {
  const installed = () => macExisting(bundles);
  return { id, label, icon, kind, detect: async () => await installed() ? "/usr/bin/open" : null,
    iconPath: installed, args: file => ["-a", appName, kind === "terminal" ? containingDirectory(file) : file],
    ...(kind !== "terminal" ? {} : { open: async (target, file, line, column) => {
      const editor = await macTerminalEditor(file, line, column);
      if (editor && ["terminal", "iterm2", "kitty", "ghostty"].includes(id)) {
        const escaped = editor.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
        const command = ["terminal", "iterm2"].includes(id) ? "/usr/bin/osascript" : "/usr/bin/open";
        const args = id === "terminal" ? ["-e", `tell application "Terminal" to do script "${escaped}"`]
          : id === "iterm2" ? ["-e", `tell application "iTerm"\ncreate window with default profile\ntell current session of current window to write text "${escaped}"\nend tell`]
          : ["-na", id === "kitty" ? "kitty.app" : "Ghostty.app", "--args", ...(id === "ghostty" ? ["-e"] : []), process.env.SHELL?.trim() || "/bin/zsh", "-lc", editor];
        try { await launchTarget({ ...target, executable: command, args: () => args }, file); return; } catch { /* Native directory fallback. */ }
      }
      await launchTarget(target, file, line, column);
    } }),
  };
}
async function macXcode() {
  const app = await macBundle("Xcode") ?? await macExisting(["/Applications/Xcode.app"]);
  let xed = null;
  try {
    const probe = await runProbe("/usr/bin/xcode-select", ["-p"], "utf8", 1000);
    if (probe.status === 0 && probe.stdout.trim()) xed = await firstExisting([path.join(probe.stdout.trim(), "usr", "bin", "xed")]);
  } catch { /* Xcode may be installed without active developer tools. */ }
  xed ??= app ? await firstExisting([path.join(app, "Contents", "Developer", "usr", "bin", "xed")]) : null;
  return xed || app ? { app, xed } : null;
}
async function xcodeProject(file) {
  let directory = containingDirectory(file), swiftPackage = null;
  for (;;) {
    const names = await macEntries(directory);
    const project = names.find(name => name.endsWith(".xcworkspace")) ?? names.find(name => name.endsWith(".xcodeproj"));
    if (project) return path.join(directory, project);
    if (swiftPackage === null && names.includes("Package.swift")) swiftPackage = directory;
    const parent = path.dirname(directory);
    if (parent === directory) return swiftPackage;
    directory = parent;
  }
}
const darwinTargets = [
  macCodeTarget("vscode", "VS Code", "vscode.png", ["Visual Studio Code", "Code"], "code"),
  macCodeTarget("vscodeInsiders", "VS Code Insiders", "vscode-insiders.png", ["Visual Studio Code - Insiders", "Code - Insiders"], "code"),
  { id: "cursor", label: "Cursor", icon: "cursor.png", kind: "editor", detect: async () => (await macCursor())?.executable ?? null,
    env: macCursorEnvironment, args: async (file, line, column) => {
      const cursor = await macCursor();
      if (!cursor) throw new Error("Cursor CLI entrypoint not available");
      return [cursor.cli, ...macCodeArgs(file, line, column)];
    } },
  macCodeTarget("devin", "Devin Desktop", "vscode.png", ["Devin"], "devin-desktop"),
  ...[["bbedit", "BBEdit"], ["emacs", "Emacs"]].map(([id, label]) => ({
    ...macAppTarget(id, label, "vscode.png", [`/Applications/${label}.app`]),
    detect: async () => await macBundle(label) ? "/usr/bin/open" : null, iconPath: () => macBundle(label),
  })),
  { id: "sublimeText", label: "Sublime Text", icon: "sublime-text.png", kind: "editor", args: locationArgs,
    detect: async () => {
      const command = await commandPath("subl");
      if (command) return command;
      const bundle = await macBundle("Sublime Text");
      return (bundle ? await firstExisting([path.join(bundle, "Contents", "SharedSupport", "bin", "subl")]) : null)
        ?? macExisting(["/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl"]);
    } },
  { id: "zed", label: "Zed", icon: "zed.png", kind: "editor", args: locationArgs,
    detect: async () => await commandPath("zed") ?? await macExisting(["Zed", "Zed Preview", "Zed Nightly"].map(name => `/Applications/${name}.app/Contents/MacOS/zed`)) ?? macBundleExecutable("Zed", "zed"),
    open: async (target, file, line, column) => {
      const bundle = macIconPath(target.executable);
      if (!bundle.endsWith(".app")) return launchTarget(target, file, line, column);
      await launchTarget({ ...target, executable: "/usr/bin/open", args: () => ["-a", bundle, file] }, file);
      if (line != null) try { await launchTarget({ ...target, executable: await commandPath("zed") ?? target.executable }, file, line, column); } catch { /* Native app was opened successfully. */ }
    } },
  macCodeTarget("windsurf", "Windsurf", "vscode.png", ["Windsurf"], "windsurf"),
  // Antigravity 2.x installs its editor in Antigravity IDE.app. The Hub
  // has no file-open handler, so both bundle names require the actual CLI.
  macCodeTarget("antigravity", "Antigravity", "antigravity.png", ["Antigravity", "Antigravity IDE"], "antigravity"),
  { id: "fileManager", label: "Finder", icon: "finder.png", kind: "fileManager",
    detect: () => "/usr/bin/open", iconPath: () => null, args: file => ["-R", file] },
  macAppTarget("terminal", "Terminal", "terminal.png", ["/System/Applications/Utilities/Terminal.app"], "Terminal", "terminal"),
  macAppTarget("iterm2", "iTerm2", "terminal.png", ["/Applications/iTerm.app", "/Applications/iTerm2.app"], "iTerm", "terminal"),
  macAppTarget("kitty", "Kitty", "terminal.png", ["/Applications/kitty.app"], "kitty", "terminal"),
  macAppTarget("ghostty", "Ghostty", "terminal.png", ["/Applications/Ghostty.app"], "Ghostty", "terminal"),
  macAppTarget("warp", "Warp", "terminal.png", ["/Applications/Warp.app"], "Warp", "terminal"),
  { id: "xcode", label: "Xcode", icon: "vscode.png", kind: "editor", detect: async () => { const found = await macXcode(); return found?.xed ?? found?.app ?? null; },
    iconPath: async () => (await macXcode())?.app ?? null, args: file => [file],
    open: async (target, file, line) => {
      const found = await macXcode();
      if (!found) throw new Error("Xcode is no longer installed");
      const project = found.xed ? await xcodeProject(file) : null;
      const args = found.xed ? [...(project ? ["--project", project] : []), ...(line == null ? [] : ["--line", String(line)]), file] : ["-a", found.app, file];
      await launchTarget({ ...target, executable: found.xed ?? "/usr/bin/open", args: () => args }, file);
    } },
  ...[["androidStudio", "Android Studio", "android-studio.png", "studio"], ["intellij", "IntelliJ IDEA", "intellij.png", "idea"],
    ["rider", "Rider", "rider.png", "rider"], ["goland", "GoLand", "vscode.png", "goland"], ["rustrover", "RustRover", "vscode.png", "rustrover"],
    ["pycharm", "PyCharm", "pycharm.png", "pycharm"], ["webstorm", "WebStorm", "webstorm.svg", "webstorm"], ["phpstorm", "PhpStorm", "phpstorm.png", "phpstorm"]]
    .map(([id, label, icon, executable]) => ({ id, label, icon, kind: "editor", detect: () => macJetBrains(label, executable), args: jetBrainsArgs })),
  { ...macAppTarget("textmate", "TextMate", "vscode.png", ["/Applications/TextMate.app"]),
    detect: async () => await macBundle("TextMate") ? "/usr/bin/open" : null, iconPath: () => macBundle("TextMate"),
    args: (file, line, column = 1) => {
      if (line == null) return ["-a", "TextMate", file];
      const url = new URL("txmt://open/");
      url.searchParams.set("url", pathToFileURL(file).toString());
      url.searchParams.set("line", String(line)); url.searchParams.set("column", String(column));
      return ["-a", "TextMate", url.toString()];
    } },
];
const linuxTargets = [
  { id: "vscode", label: "VS Code", icon: "vscode.png", kind: "editor", detect: () => commandPath("code"), args: codeArgs },
  { id: "vscodeInsiders", label: "VS Code Insiders", icon: "vscode-insiders.png", kind: "editor", detect: () => commandPath("code-insiders"), args: codeArgs },
  { id: "cursor", label: "Cursor", icon: "cursor.png", kind: "editor", detect: () => commandPath("cursor"), args: codeArgs },
  { id: "sublimeText", label: "Sublime Text", icon: "sublime-text.png", kind: "editor", detect: () => commandPath("subl"), args: locationArgs },
  { id: "zed", label: "Zed", icon: "zed.png", kind: "editor", detect: () => commandPath("zed"), args: locationArgs },
  { id: "windsurf", label: "Windsurf", icon: "vscode.png", kind: "editor", detect: () => commandPath("windsurf"), args: codeArgs },
  { id: "antigravity", label: "Antigravity", icon: "antigravity.png", kind: "editor", detect: () => commandPath("antigravity"), args: codeArgs },
  { id: "fileManager", label: "File Manager", icon: "file-explorer.png", kind: "fileManager", detect: () => commandPath("xdg-open"), args: file => [containingDirectory(file)] },
];
const platformTargets = process.platform === "win32" ? windowsTargets : process.platform === "darwin" ? darwinTargets : linuxTargets;

const FILE_OPEN_TARGET_IDS = [...new Set(["minicode", "system", ...windowsTargets.map(target => target.id), ...darwinTargets.map(target => target.id), ...linuxTargets.map(target => target.id)])];

// On macOS getFileIcon(.app) may return a non-empty generic application icon.
// Keep the bundled brand artwork (and terminal fallback) instead of replacing it.
const macBundledIconTargets = new Set(["vscode", "vscodeInsiders", "cursor", "sublimeText", "zed", "antigravity", "fileManager",
  "androidStudio", "intellij", "rider", "pycharm", "webstorm", "phpstorm"]);

async function fileOpenTarget(id) {
  if (id === "minicode") return { id, label: "MiniCode", kind: "editor", hidden: true, icon: "favicon.svg", iconPath: null };
  if (id === "system") return { id, label: "Default app", kind: "systemDefault", hidden: true, icon: "apps/file-explorer.png" };
  const target = platformTargets.find(target => target.id === id);
  if (!target) return null;
  const executable = await target.detect();
  if (!executable) return null;
  const bundledIcon = process.platform === "darwin" && (macBundledIconTargets.has(id) || target.kind === "terminal");
  const iconPath = bundledIcon ? null : target.iconPath ? await target.iconPath(executable) : process.platform === "darwin" ? macIconPath(executable) : executable;
  return { ...target, executable, icon: `apps/${target.icon}`, iconPath };
}

function normalizedExtension(filePathOrExt) {
  if (typeof filePathOrExt !== "string") return "";
  const trimmed = filePathOrExt.trim();
  if (!trimmed) return "";
  const base = path.basename(trimmed);
  if (base.includes(".")) {
    const ext = path.extname(base).slice(1).toLowerCase();
    return ext;
  }
  return trimmed.replace(/^\.+/, "").toLowerCase();
}

function isNativeOpenFileExtension(filePathOrExt) {
  const ext = normalizedExtension(filePathOrExt);
  return Boolean(ext && NATIVE_OPEN_FILE_EXTENSION_SET.has(ext));
}

function recommendedMacBundleIdsForExtension(filePathOrExt) {
  const ext = normalizedExtension(filePathOrExt);
  return [...(NATIVE_EXTENSION_MAC_BUNDLE_IDS.get(ext) || [])];
}

async function resolveMacBundleAppPath(bundleId, pathExists = exists) {
  const entry = MAC_NATIVE_BUNDLE_APPS[bundleId];
  if (!entry) return null;
  const candidates = entry.bundles.flatMap(macVariants);
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate;
  }
  if (entry.prefix) {
    const discovered = await macBundle(entry.prefix);
    if (discovered && await pathExists(discovered)) return discovered;
  }
  return null;
}

async function resolveFileOpenTargetForPath(filePath, { platform = process.platform, pathExists = exists } = {}) {
  const extension = normalizedExtension(filePath);
  if (!extension || !NATIVE_OPEN_FILE_EXTENSION_SET.has(extension)) return null;
  const bundleIds = recommendedMacBundleIdsForExtension(extension);
  if (platform === "darwin") {
    for (const bundleId of bundleIds) {
      const appPath = await resolveMacBundleAppPath(bundleId, pathExists);
      if (appPath) {
        const meta = MAC_NATIVE_BUNDLE_APPS[bundleId];
        return {
          id: "system",
          recommendedTargetId: meta.id,
          bundleId,
          label: meta.label,
          kind: "systemDefault",
          hidden: true,
          icon: "apps/file-explorer.png",
          iconPath: appPath,
          appPath,
          extension,
          isNativeExtension: true,
        };
      }
    }
  }
  return {
    id: "system",
    recommendedTargetId: "system",
    bundleIds,
    label: "Default app",
    kind: "systemDefault",
    hidden: true,
    icon: "apps/file-explorer.png",
    iconPath: typeof filePath === "string" ? filePath : null,
    appPath: null,
    extension,
    isNativeExtension: true,
  };
}

async function fileOpenTargets() {
  const ids = platformTargets.length
    ? ["minicode", ...platformTargets.flatMap(target => target.id === "fileManager" ? ["system", target.id] : [target.id])]
    : ["minicode", "system"];
  return (await Promise.all(ids.map(fileOpenTarget))).filter(Boolean);
}

async function openInTarget(target, file, line, column) {
  if (target.id === "fileManager" && process.platform === "win32") {
    if (fs.statSync(file).isFile()) { shell.showItemInFolder(file); return; }
    const error = await shell.openPath(file);
    if (error) throw new Error(error);
    return;
  }
  if (target.id === "system") {
    const error = await shell.openPath(file);
    if (error) throw new Error(error);
    return;
  }
  if (target.open) return target.open(target, file, line, column);
  return launchTarget(target, file, line, column);
}

async function launchTarget(target, file, line, column) {
  const args = await target.args(file, line, column);
  if (target.detached) {
    await new Promise((resolve, reject) => {
      const child = spawn(target.executable, args.map(argument => argument.replaceAll(";", "\\;")), { detached: true, stdio: "ignore" });
      child.once("error", reject);
      child.once("spawn", () => { child.unref(); resolve(); });
    });
    return;
  }
  const batch = /\.(cmd|bat)$/i.test(target.executable);
  await new Promise((resolve, reject) => {
    const child = spawn(batch ? process.env.ComSpec ?? "cmd.exe" : target.executable, batch ? ["/d", "/s", "/c", target.executable, ...args] : args, { stdio: "ignore", windowsHide: true, ...(target.env ? { env: target.env() } : {}) });
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error(`${target.label} exited with code ${code}`)));
  });
}

module.exports = {
  FILE_OPEN_TARGET_IDS,
  NATIVE_EXTENSION_MAC_BUNDLE_IDS,
  MAC_NATIVE_BUNDLE_APPS,
  fileOpenTarget,
  fileOpenTargets,
  isNativeOpenFileExtension,
  recommendedMacBundleIdsForExtension,
  resolveFileOpenTargetForPath,
  openInTarget,
};
