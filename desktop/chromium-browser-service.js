"use strict";

const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");

const execute = promisify(execFile);
const launch = (program, args, options) => new Promise((resolve, reject) => {
  const child = spawn(program, args, { ...options, stdio: "ignore" });
  child.on("error", reject);
  child.on("close", code => code ? reject(new Error(`${program} exited with code ${code}`)) : resolve());
});
const FAMILIES = ["chrome", "edge", "brave", "opera", "vivaldi"];
// Native registry 79895 pairs each Linux installation with its own profile root.
const CHROME_LINUX_INSTALLATIONS = [
  { commands: ["google-chrome", "google-chrome-stable"], userDataDirName: "google-chrome" },
  { commands: ["chromium", "chromium-browser"], userDataDirName: "chromium" },
  { commands: ["google-chrome-beta"], userDataDirName: "google-chrome-beta" },
  { commands: ["google-chrome-unstable"], userDataDirName: "google-chrome-unstable" },
  { commands: ["google-chrome-for-testing"], userDataDirName: "google-chrome-for-testing" },
];
const absent = error => error?.code === "ENOENT" || error?.code === "ENOTDIR";
const denied = error => error?.code === "EPERM" || error?.code === "EACCES";

class ChromiumBrowserService {
  constructor({ registry, registryPath, platform = process.platform, env = process.env,
    homeDir = os.homedir(), filesystem = fs, runCommand } = {}) {
    this.registry = registry;
    this.registryPath = registryPath;
    this.platform = platform;
    this.env = env;
    this.homeDir = homeDir;
    this.fs = filesystem;
    this.runCommand = runCommand ?? execute;
    this.launchCommand = runCommand ?? launch;
    this.paths = platform === "win32" ? path.win32 : path;
  }

  async config() {
    if (this.registry) return this.registry;
    return JSON.parse(await this.fs.readFile(this.registryPath, "utf8"));
  }

  async browser(browserFamily) {
    if (!FAMILIES.includes(browserFamily)) throw new Error("Invalid Chromium browser family");
    const registry = await this.config();
    const metadata = registry.browserDiagnostics?.find(item => item.browserFamily === browserFamily);
    const extension = registry.browserExtensions?.find(item => item.browserFamily === browserFamily);
    if (!metadata || !extension) throw new Error("Chromium browser registry is unavailable");
    return { ...metadata, extension };
  }

  async exists(file, directory = false) {
    try { const stat = await this.fs.stat(file); return directory ? stat.isDirectory() : true; }
    catch (error) { if (absent(error)) return false; throw error; }
  }

  linuxInstallations(browser) {
    if (browser.browserFamily === "chrome") return CHROME_LINUX_INSTALLATIONS;
    return [{ commands: browser.linux.commands, userDataDirName: browser.linux.userDataDirectorySegments.slice(1).join("/") }];
  }

  configHome(browser) {
    return (browser.browserFamily === "chrome" && this.env.CHROME_CONFIG_HOME)
      || this.env.XDG_CONFIG_HOME || this.paths.join(this.homeDir, ".config");
  }

  userDataRoots(browser) {
    const join = (...parts) => this.paths.join(...parts);
    if (this.platform === "darwin") return [join(this.homeDir, ...browser.macos.userDataDirectorySegments)];
    if (this.platform === "win32") return [...new Set([
      this.env.LOCALAPPDATA || join(this.homeDir, "AppData", "Local"),
      this.env.APPDATA || join(this.homeDir, "AppData", "Roaming"),
    ].map(root => join(root, ...browser.windows.userDataDirectorySegments)))];
    if (this.platform === "linux") return this.linuxInstallations(browser).map(item => join(this.configHome(browser), item.userDataDirName));
    return [];
  }

  // SmCW/KS reports installed across all profiles; enabled/last-used readiness is separate.
  async hasExtension(root, extensionId) {
    let entries;
    try { entries = await this.fs.readdir(root, { withFileTypes: true }); }
    catch (error) { if (absent(error)) return false; throw error; }
    for (const profile of [root, ...entries.filter(item => item.isDirectory()).map(item => this.paths.join(root, item.name))]) {
      let parsedPreferences = false;
      for (const filename of ["Secure Preferences", "Preferences"]) {
        try {
          const document = JSON.parse(await this.fs.readFile(this.paths.join(profile, filename), "utf8"));
          if (!document || typeof document !== "object" || Array.isArray(document)) continue;
          const extensions = document.extensions;
          if (extensions !== undefined && (!extensions || typeof extensions !== "object" || Array.isArray(extensions))) continue;
          if ([extensions?.settings, extensions?.opsettings].some(settings => settings !== undefined
            && (!settings || typeof settings !== "object" || Array.isArray(settings)))) continue;
          parsedPreferences = true;
          for (const settings of [extensions?.settings, extensions?.opsettings]) {
            const entry = settings?.[extensionId];
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
            if (entry.path !== undefined && (typeof entry.path !== "string" || !entry.path.trim())) continue;
            const candidates = entry.path === undefined ? [this.paths.join(profile, "Extensions", extensionId)] : [
              this.paths.resolve(profile, entry.path.trim()), this.paths.resolve(profile, "Extensions", entry.path.trim()),
            ];
            for (const candidate of candidates) if (await this.exists(candidate, true)) return true;
          }
        } catch (error) { if (denied(error)) throw error; }
      }
      if (!parsedPreferences && await this.exists(this.paths.join(profile, "Extensions", extensionId), true)) return true;
    }
    return false;
  }

  async getExtensionStatus({ browserFamily }) {
    const browser = await this.browser(browserFamily);
    const installUrl = browser.extension.storeUrl ?? null;
    try {
      for (const extensionId of browser.extension.extensionIds) {
        this.extensionId(extensionId);
        for (const root of this.userDataRoots(browser)) {
          if (await this.hasExtension(root, extensionId)) return { installUrl, installedExtensionId: extensionId };
        }
      }
      return { installUrl, installedExtensionId: null };
    } catch (error) {
      return { installUrl, installedExtensionId: null, detectionError: denied(error) ? "permission-denied" : "unknown" };
    }
  }

  extensionId(value) {
    if (typeof value !== "string" || !/^[a-p]{32}$/.test(value.trim())) throw new Error("Invalid Chromium extension id");
    return value.trim();
  }

  async pathCommand(commands) {
    for (const command of commands) for (const directory of (this.env.PATH || "").split(this.platform === "win32" ? ";" : ":").filter(Boolean)) {
      const candidate = this.paths.join(directory, command);
      try { await this.fs.access(candidate, 1); return candidate; } catch {}
    }
    return null;
  }

  async browserCommand(browser, extensionId) {
    if (this.platform === "win32") {
      const roots = [this.env.LOCALAPPDATA && this.paths.join(this.env.LOCALAPPDATA, "Programs"),
        this.env.ProgramFiles || this.env.PROGRAMFILES, this.env["ProgramFiles(x86)"] || this.env["PROGRAMFILES(X86)"],
        this.env.LOCALAPPDATA || this.paths.join(this.homeDir, "AppData", "Local")].filter(Boolean);
      for (const root of roots) {
        const candidate = this.paths.join(root, ...browser.windows.installPathSegments);
        if (await this.exists(candidate)) return candidate;
      }
      try {
        const command = this.paths.join(this.env.SystemRoot || this.env.windir || "C:\\Windows", "System32", "where.exe");
        const result = await this.runCommand(command, browser.windows.commandNames, { encoding: "utf8", timeout: 5000, windowsHide: true, env: this.env });
        return result.stdout.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? null;
      } catch { return null; }
    }
    if (this.platform !== "linux") return null;
    const installations = this.linuxInstallations(browser);
    let matchedInstallation = false;
    if (extensionId) for (const installation of installations) {
      if (!await this.hasExtension(this.paths.join(this.configHome(browser), installation.userDataDirName), extensionId)) continue;
      matchedInstallation = true;
      const command = await this.pathCommand(installation.commands);
      if (command) return command;
    }
    if (matchedInstallation) return null;
    for (const installation of installations) {
      const command = await this.pathCommand(installation.commands);
      if (command) return command;
    }
    return null;
  }

  async getInstalledBrowserFamilies() {
    const installed = await Promise.all(FAMILIES.map(async browserFamily => {
      const browser = await this.browser(browserFamily);
      if (this.platform === "darwin") {
        try {
          const result = await this.runCommand("/usr/bin/mdfind", [`kMDItemCFBundleIdentifier == "${browser.macos.bundleId}"`], { encoding: "utf8", timeout: 5000, env: this.env });
          if (result.stdout.split(/\r?\n/).map(line => line.trim()).some(candidate => candidate.endsWith(".app"))) return browserFamily;
        } catch {}
        return null;
      }
      return await this.browserCommand(browser) ? browserFamily : null;
    }));
    return installed.filter(Boolean);
  }

  async open(browser, url, extensionId) {
    if (this.platform === "darwin") {
      await this.launchCommand("/usr/bin/open", ["-b", browser.macos.bundleId, url], { env: this.env });
      return;
    }
    if (this.platform !== "win32" && this.platform !== "linux") throw new Error("Opening Chromium browser URLs is only supported on macOS, Windows, and Linux");
    const command = await this.browserCommand(browser, extensionId);
    if (!command) throw new Error(`${browser.displayName} is not installed`);
    await this.launchCommand(command, [url], { env: this.env, windowsHide: true });
  }

  async openExtensionSettings({ browserFamily, extensionId }) {
    const browser = await this.browser(browserFamily), id = this.extensionId(extensionId);
    await this.open(browser, `${browser.extensionManagementUrl}/?id=${id}`, id);
  }

  async openUrl({ browserFamily, url }) {
    const browser = await this.browser(browserFamily);
    if (url !== browser.extensionManagementUrl) {
      if (typeof url !== "string" || new URL(url).protocol !== "https:") throw new Error("Invalid Chromium browser URL");
    }
    await this.open(browser, url);
  }
}

module.exports = { ChromiumBrowserService, FAMILIES };
