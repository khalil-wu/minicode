"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

function chromeUserDataRoot(platform = process.platform, environment = process.env, home = os.homedir()) {
  if (platform === "win32") return path.join(environment.LOCALAPPDATA, "Google", "Chrome", "User Data");
  if (platform === "darwin") return path.join(home, "Library", "Application Support", "Google", "Chrome");
  return path.join(home, ".config", "google-chrome");
}

function chromiumUserDataRoots(platform = process.platform, environment = process.env, home = os.homedir()) {
  if (platform === "win32") {
    const local = environment.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return [
      { source: "chrome", appName: "Google Chrome", rootPath: path.join(local, "Google", "Chrome", "User Data") },
      { source: "edge", appName: "Microsoft Edge", rootPath: path.join(local, "Microsoft", "Edge", "User Data") },
      { source: "brave", appName: "Brave", rootPath: path.join(local, "BraveSoftware", "Brave-Browser", "User Data") },
      { source: "chromium", appName: "Chromium", rootPath: path.join(local, "Chromium", "User Data") },
    ];
  }
  if (platform === "darwin") {
    const support = path.join(home, "Library", "Application Support");
    return [
      { source: "chrome", appName: "Google Chrome", rootPath: path.join(support, "Google", "Chrome") },
      { source: "edge", appName: "Microsoft Edge", rootPath: path.join(support, "Microsoft Edge") },
      { source: "brave", appName: "Brave", rootPath: path.join(support, "BraveSoftware", "Brave-Browser") },
      { source: "arc", appName: "Arc", rootPath: path.join(support, "Arc", "User Data") },
      { source: "chromium", appName: "Chromium", rootPath: path.join(support, "Chromium") },
    ];
  }
  return [
    { source: "chrome", appName: "Google Chrome", rootPath: path.join(home, ".config", "google-chrome") },
    { source: "edge", appName: "Microsoft Edge", rootPath: path.join(home, ".config", "microsoft-edge") },
    { source: "brave", appName: "Brave", rootPath: path.join(home, ".config", "BraveSoftware", "Brave-Browser") },
    { source: "chromium", appName: "Chromium", rootPath: path.join(home, ".config", "chromium") },
  ];
}

function readChromiumBookmarks(profilePath) {
  const file = path.join(profilePath, "Bookmarks");
  if (!fs.existsSync(file)) return [];
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  const items = [];
  const walk = (node, folder) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "url" && typeof node.url === "string") {
      try {
        const parsedUrl = new URL(node.url);
        if (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") {
          items.push({ url: parsedUrl.href, title: String(node.name || parsedUrl.href), folder });
        }
      } catch {}
      return;
    }
    if (Array.isArray(node.children)) {
      const nextFolder = node.name ? (folder ? `${folder}/${node.name}` : String(node.name)) : folder;
      for (const child of node.children) walk(child, nextFolder);
    }
  };
  for (const rootNode of Object.values(parsed.roots || {})) {
    walk(rootNode, "");
  }
  return items;
}

function listChromiumExtensions(profilePath) {
  const extensionsDir = path.join(profilePath, "Extensions");
  if (!fs.existsSync(extensionsDir)) return [];
  const results = [];
  let extIds = [];
  try {
    extIds = fs.readdirSync(extensionsDir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
  } catch {
    return [];
  }
  for (const extId of extIds) {
    const extRoot = path.join(extensionsDir, extId);
    let versions = [];
    try {
      versions = fs.readdirSync(extRoot, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort().reverse();
    } catch {
      continue;
    }
    for (const version of versions) {
      const manifestPath = path.join(extRoot, version, "manifest.json");
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        results.push({
          id: extId,
          version,
          name: String(manifest.name || extId),
          manifestVersion: Number(manifest.manifest_version) || 2,
          extensionPath: path.join(extRoot, version),
        });
        break;
      } catch {}
    }
  }
  return results;
}

function parseBooleanPolicyFlag(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized)) return true;
    if (["0", "false", "no", "off"].includes(normalized)) return false;
  }
  return null;
}

function stripTomlInlineComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseStrictTomlBoolean(rawValue) {
  const trimmed = String(rawValue || "").trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  return null;
}

function readInAppBrowserImportFlagFromObject(obj) {
  if (!obj || typeof obj !== "object") return null;
  // Check official camelCase & snake_case paths first:
  // requirements.inAppBrowser.allowExternalBrowserSettingsImport (Codex Desktop)
  // in_app_browser.allow_external_browser_settings_import (Codex Rust requirements.toml)
  const nestedCandidates = [
    obj.requirements?.inAppBrowser?.allowExternalBrowserSettingsImport,
    obj.requirements?.in_app_browser?.allow_external_browser_settings_import,
    obj.inAppBrowser?.allowExternalBrowserSettingsImport,
    obj.in_app_browser?.allow_external_browser_settings_import,
    obj.inAppBrowser?.allow_external_browser_settings_import,
    obj.in_app_browser?.allowExternalBrowserSettingsImport,
    obj.allowExternalBrowserSettingsImport,
    obj.allow_external_browser_settings_import,
  ];
  for (const val of nestedCandidates) {
    if (val === false) return false;
    if (val === true) return true;
  }
  // Legacy / custom alias support
  if (
    obj.allowBrowserProfileImport === false
    || obj.allowExternalBrowserImport === false
    || obj.allow_browser_profile_import === false
    || obj.allow_external_browser_import === false
    || obj.disableBrowserProfileImport === true
    || obj.disable_browser_profile_import === true
    || obj.browser?.allowProfileImport === false
    || obj.browser?.allowExternalImport === false
    || obj.browser?.disableProfileImport === true
    || obj.browser?.allowExternalBrowserSettingsImport === false
    || obj.browser?.allow_external_browser_settings_import === false
  ) {
    return false;
  }
  return null;
}

function parseInAppBrowserRequirementsToml(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      return readInAppBrowserImportFlagFromObject(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  let currentSection = "";
  let officialDecision = null;
  let legacyDeny = false;
  const lines = raw.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = stripTomlInlineComment(rawLine).trim();
    if (!line) continue;
    const sectionMatch = line.match(/^\[\s*([^\[\]]+?)\s*\]$/);
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim().replace(/^["']|["']$/g, "");
      continue;
    }
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    const value = line.slice(eqIndex + 1).trim();

    // 1) Official `[in_app_browser]` section key
    if (
      (currentSection === "in_app_browser" || currentSection === "inAppBrowser")
      && (key === "allow_external_browser_settings_import" || key === "allowExternalBrowserSettingsImport")
    ) {
      const boolVal = parseStrictTomlBoolean(value);
      if (boolVal !== null) officialDecision = boolVal;
      continue;
    }

    // 2) Official top-level dotted key: `in_app_browser.allow_external_browser_settings_import = false`
    if (
      !currentSection
      && (
        key === "in_app_browser.allow_external_browser_settings_import"
        || key === "inAppBrowser.allowExternalBrowserSettingsImport"
        || key === "allow_external_browser_settings_import"
        || key === "allowExternalBrowserSettingsImport"
      )
    ) {
      const boolVal = parseStrictTomlBoolean(value);
      if (boolVal !== null) officialDecision = boolVal;
      continue;
    }

    // 3) Official inline table: `in_app_browser = { allow_external_browser_settings_import = false }`
    if (!currentSection && (key === "in_app_browser" || key === "inAppBrowser") && value.startsWith("{") && value.endsWith("}")) {
      const inner = value.slice(1, -1);
      const inlineMatch = inner.match(/(?:^|,)\s*(?:allow_external_browser_settings_import|allowExternalBrowserSettingsImport)\s*=\s*(true|false)\b/);
      if (inlineMatch) {
        officialDecision = inlineMatch[1] === "true";
      }
      continue;
    }

    // 4) Legacy aliases
    if (
      (key === "allow_browser_profile_import" || key === "allow_external_browser_import")
      && parseStrictTomlBoolean(value) === false
    ) {
      legacyDeny = true;
    } else if (key === "disable_browser_profile_import" && parseStrictTomlBoolean(value) === true) {
      legacyDeny = true;
    }
  }
  if (officialDecision === false || legacyDeny) return false;
  if (officialDecision === true) return true;
  return null;
}

function isExternalBrowserImportAllowed({
  env = process.env,
  managedSettingsDir = env?.MINICODE_MANAGED_SETTINGS_DIR || "",
  requirementsFile = env?.MINICODE_REQUIREMENTS_FILE || "",
  preferences = null,
  requirements = null,
} = {}) {
  const disableEnv = parseBooleanPolicyFlag(env?.MINICODE_DISABLE_BROWSER_PROFILE_IMPORT);
  if (disableEnv === true) return false;
  const allowEnv = parseBooleanPolicyFlag(env?.MINICODE_ALLOW_BROWSER_PROFILE_IMPORT);
  if (allowEnv === false) return false;
  const officialAllowEnv = parseBooleanPolicyFlag(env?.MINICODE_ALLOW_EXTERNAL_BROWSER_SETTINGS_IMPORT);
  if (officialAllowEnv === false) return false;

  if (requirements && typeof requirements === "object") {
    if (readInAppBrowserImportFlagFromObject(requirements) === false) {
      return false;
    }
  }

  if (preferences && typeof preferences === "object") {
    if (readInAppBrowserImportFlagFromObject(preferences) === false) {
      return false;
    }
  }

  if (typeof managedSettingsDir === "string" && managedSettingsDir.trim()) {
    const baseDir = managedSettingsDir.trim();
    for (const filename of ["managed-settings.json", "settings.json", "requirements.json"]) {
      const candidate = path.join(baseDir, filename);
      if (!fs.existsSync(candidate)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
        if (readInAppBrowserImportFlagFromObject(parsed) === false) {
          return false;
        }
      } catch {
        // Ignore unreadable/malformed managed policy file
      }
    }
    const managedToml = path.join(baseDir, "requirements.toml");
    if (fs.existsSync(managedToml)) {
      try {
        if (parseInAppBrowserRequirementsToml(fs.readFileSync(managedToml, "utf8")) === false) {
          return false;
        }
      } catch {
        // Ignore unreadable requirements file
      }
    }
  }

  if (typeof requirementsFile === "string" && requirementsFile.trim() && fs.existsSync(requirementsFile.trim())) {
    try {
      const raw = fs.readFileSync(requirementsFile.trim(), "utf8");
      if (parseInAppBrowserRequirementsToml(raw) === false) {
        return false;
      }
    } catch {
      // Ignore unreadable requirements file
    }
  }

  return true;
}

function createBrowserProfileImporter({
  history,
  bookmarks = null,
  rootPath = null,
  roots = null,
  temporaryRoot = os.tmpdir(),
  isImportAllowed = () => true,
  getChromeHistoryDecision = null,
}) {
  function resolvedRoots() {
    if (Array.isArray(roots)) return roots;
    if (typeof rootPath === "string" && rootPath.trim()) {
      return [{ source: "chrome", appName: "Google Chrome", rootPath }];
    }
    return chromiumUserDataRoots();
  }

  function listImportableBrowserProfiles() {
    if (typeof isImportAllowed === "function" && isImportAllowed() === false) {
      return [];
    }
    const profiles = [];
    for (const browser of resolvedRoots()) {
      const browserRoot = browser.rootPath;
      if (!browserRoot) continue;
      const localStatePath = path.join(browserRoot, "Local State");
      if (!fs.existsSync(localStatePath)) continue;
      let localState;
      try {
        localState = JSON.parse(fs.readFileSync(localStatePath, "utf8"));
      } catch {
        continue;
      }
      if (localState.profile?.info_cache == null) continue;
      for (const [directory, info] of Object.entries(localState.profile.info_cache)) {
        const profilePath = path.resolve(browserRoot, directory);
        if (path.dirname(profilePath) !== path.resolve(browserRoot)) {
          throw new Error("Invalid browser profile directory");
        }
        const hasHistory = fs.existsSync(path.join(profilePath, "History"));
        const hasBookmarks = fs.existsSync(path.join(profilePath, "Bookmarks"));
        const hasCookies = fs.existsSync(path.join(profilePath, "Cookies")) || fs.existsSync(path.join(profilePath, "Network", "Cookies"));
        const hasPasswords = fs.existsSync(path.join(profilePath, "Login Data"));
        const hasExtensions = fs.existsSync(path.join(profilePath, "Extensions"));
        if (!hasHistory && !hasBookmarks && !hasCookies && !hasPasswords && !hasExtensions) continue;
        profiles.push({
          source: browser.source,
          appName: browser.appName,
          profileName: info.name,
          profileDirectoryName: directory,
          profilePath,
          rootPath: browserRoot,
          hasHistory,
          hasBookmarks,
          hasCookies,
          hasPasswords,
          hasExtensions,
        });
      }
    }
    return profiles;
  }

  async function importBrowserProfile(request) {
    if (typeof isImportAllowed === "function" && isImportAllowed() === false) {
      throw new Error("External browser settings import is disabled by policy");
    }
    const wantHistory = request?.importHistory === true;
    const wantBookmarks = request?.importBookmarks === true;
    const wantCookies = request?.importCookies === true;
    const wantPasswords = request?.importPasswords === true;
    const wantExtensions = request?.importExtensions === true;
    if (!wantHistory && !wantBookmarks && !wantCookies && !wantPasswords && !wantExtensions) {
      throw new Error("Select at least one browser data category to import");
    }
    if (wantExtensions && request?.allowUnverifiedExtensions !== true) {
      throw new Error("Importing browser extensions requires explicit allowUnverifiedExtensions confirmation");
    }
    const profile = listImportableBrowserProfiles().find(item => item.source === request.source && item.profilePath === request.profilePath);
    if (!profile) throw new Error("Browser profile is no longer importable");

    const response = { source: profile.source, profilePath: profile.profilePath };

    if (wantHistory) {
      const chromeHistoryDecision = typeof getChromeHistoryDecision === "function" ? getChromeHistoryDecision() : "ask";
      if (chromeHistoryDecision === "deny") {
        if (!wantBookmarks && !wantCookies && !wantPasswords && !wantExtensions) {
          throw new Error("External browser history access is disabled in Browser Use permissions.");
        }
        response.history = { status: "skipped", reason: "chrome_history_disabled", discovered: 0, imported: 0, skippedInvalid: 0, failed: 0 };
      } else if (!profile.hasHistory) {
        response.history = { status: "skipped", reason: "no_history_database", discovered: 0, imported: 0, skippedInvalid: 0, failed: 0 };
      } else {
        const directory = await fs.promises.mkdtemp(path.join(temporaryRoot, "minicode-browser-import-"));
        try {
          const snapshotPath = path.join(directory, "History");
          await fs.promises.copyFile(path.join(profile.profilePath, "History"), snapshotPath);
          const walPath = path.join(profile.profilePath, "History-wal");
          if (fs.existsSync(walPath)) await fs.promises.copyFile(walPath, `${snapshotPath}-wal`);
          const database = new DatabaseSync(snapshotPath, { readOnly: true });
          let rows;
          try {
            const statement = database.prepare("SELECT urls.url, urls.title, visits.visit_time AS visitTime FROM visits JOIN urls ON urls.id = visits.url ORDER BY visits.visit_time DESC, visits.id DESC");
            statement.setReadBigInts(true);
            rows = statement.all();
          } finally { database.close(); }
          const entries = [];
          let skippedInvalid = 0;
          for (const row of rows) {
            let url;
            try { url = new URL(row.url); }
            catch { skippedInvalid++; continue; }
            const visitTime = Number(row.visitTime / 1000n - 11644473600000n);
            if (!["http:", "https:"].includes(url.protocol) || row.visitTime <= 0n || !Number.isSafeInteger(visitTime)) {
              skippedInvalid++; continue;
            }
            entries.push({ url: url.href, title: row.title, visitTime });
          }
          const result = history.importVisits(entries, { originBrowser: profile.source });
          response.history = { status: "completed", discovered: rows.length, ...result, skippedInvalid, failed: 0 };
        } finally { await fs.promises.rm(directory, { recursive: true }); }
      }
    }

    if (wantBookmarks) {
      if (!profile.hasBookmarks) {
        response.bookmarks = { status: "skipped", reason: "no_bookmarks_file", discovered: 0, imported: 0, skippedExisting: 0, items: [] };
      } else {
        const items = readChromiumBookmarks(profile.profilePath);
        if (typeof bookmarks?.importBookmarks !== "function") {
          response.bookmarks = {
            status: "skipped",
            reason: "bookmark_store_unavailable",
            discovered: items.length,
            imported: 0,
            skippedExisting: 0,
            items,
          };
        } else {
          const result = await bookmarks.importBookmarks(items, { source: profile.source });
          const importedCount = typeof result === "number" ? result : (Number(result?.imported) || 0);
          const skippedExisting = typeof result === "object" && result !== null
            ? (Number(result.skippedExisting) || 0)
            : Math.max(0, items.length - importedCount);
          response.bookmarks = {
            status: "completed",
            discovered: items.length,
            imported: importedCount,
            skippedExisting,
            items,
          };
        }
      }
    }

    if (wantExtensions) {
      const extensions = listChromiumExtensions(profile.profilePath);
      response.extensions = { status: "completed", discovered: extensions.length, extensions };
    }

    if (wantCookies) {
      const allowlist = Array.isArray(request.cookieDomainAllowlist)
        ? request.cookieDomainAllowlist.map(d => String(d || "").trim().toLowerCase()).filter(Boolean)
        : [];
      response.cookies = {
        status: "unsupported_encrypted_storage",
        allowlist,
        imported: 0,
        reason: "OS-encrypted Chromium cookie stores require native platform keychain decryption",
      };
    }

    if (wantPasswords) {
      response.passwords = {
        status: "unsupported_encrypted_storage",
        imported: 0,
        reason: "OS-encrypted Chromium Login Data requires native platform keychain decryption",
      };
    }

    return response;
  }

  return {
    listImportableBrowserProfiles,
    importBrowserProfile,
    isImportAllowed: () => (typeof isImportAllowed === "function" ? isImportAllowed() !== false : true),
  };
}

module.exports = {
  createBrowserProfileImporter,
  isExternalBrowserImportAllowed,
  parseInAppBrowserRequirementsToml,
  readInAppBrowserImportFlagFromObject,
  chromeUserDataRoot,
  chromiumUserDataRoots,
  readChromiumBookmarks,
  listChromiumExtensions,
};
