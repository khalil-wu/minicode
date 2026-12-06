#!/usr/bin/env node
/**
 * Read-only diagnostics for external Chromium browser extension & Native Messaging Host.
 * Parity counterpart to check_chrome_extension.py with identical CLI & JSON contract.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(SCRIPT_DIR, 'extension-ids.json');

const EXIT_OK = 0;
const EXIT_NOT_READY = 1;
const EXIT_NOT_INSTALLED = 2;
const EXIT_RUNTIME_ERROR = 3;

const PROFILE_RE = /^Profile (\d+)$/;

function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

function getExpectedExtensionIds(config, browser) {
  const override = (process.env.MINICODE_CHROME_EXTENSION_IDS || '').trim();
  if (override) {
    const ids = override.split(',').map((s) => s.trim()).filter(Boolean);
    if (ids.length > 0) return ids;
  }
  return [...(browser.extensionIds || config.extensionIds || [])];
}

function getExpectedHostNames(config) {
  const override = (process.env.MINICODE_NATIVE_HOST_NAME || '').trim();
  if (override) return [override];
  const names = [];
  if (typeof config.extensionHostName === 'string' && config.extensionHostName.trim()) {
    names.push(config.extensionHostName.trim());
  }
  for (const legacy of config.legacyExtensionHostNames || []) {
    if (typeof legacy === 'string' && legacy.trim() && !names.includes(legacy.trim())) {
      names.push(legacy.trim());
    }
  }
  return names;
}

function linuxConfigHome(browser, homedir) {
  for (const varName of browser.linux?.configHomeEnvironmentVariables || []) {
    const value = (process.env[varName] || '').trim();
    if (value) return path.resolve(value);
  }
  return path.join(homedir, '.config');
}

function resolveUserDataDir(browser, platform, homedir) {
  const override =
    process.env.MINICODE_CHROMIUM_USER_DATA_DIR ||
    process.env.CODEX_CHROMIUM_USER_DATA_DIR ||
    (browser.browserFamily === 'chrome'
      ? process.env.MINICODE_CHROME_USER_DATA_DIR || process.env.CODEX_CHROME_USER_DATA_DIR
      : undefined);
  if (override) return path.resolve(override);

  if (platform === 'darwin') {
    return path.join(homedir, ...browser.macos.userDataDirectorySegments);
  }
  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(homedir, 'AppData', 'Local');
    return path.join(localAppData, ...browser.windows.userDataDirectorySegments);
  }
  const segments = browser.linux.userDataDirectorySegments || [];
  if (segments[0] === '.config') {
    return path.join(linuxConfigHome(browser, homedir), ...segments.slice(1));
  }
  return path.join(homedir, ...segments);
}

function resolvePreferencesOverride(browser) {
  const override =
    process.env.MINICODE_CHROMIUM_PREFERENCES_PATH ||
    process.env.CODEX_CHROMIUM_PREFERENCES_PATH ||
    (browser.browserFamily === 'chrome'
      ? process.env.MINICODE_CHROME_PREFERENCES_PATH || process.env.CODEX_CHROME_PREFERENCES_PATH
      : undefined);
  return override ? path.resolve(override) : null;
}

function resolveNativeHostManifestCandidates(browser, hostNames, platform, homedir, windowsCfg) {
  const override =
    process.env.MINICODE_NATIVE_HOST_MANIFEST_PATH ||
    process.env.MINICODE_CHROMIUM_NATIVE_HOST_MANIFEST_PATH ||
    process.env.CODEX_CHROMIUM_NATIVE_HOST_MANIFEST_PATH ||
    (browser.browserFamily === 'chrome'
      ? process.env.MINICODE_CHROME_NATIVE_HOST_MANIFEST_PATH || process.env.CODEX_CHROME_NATIVE_HOST_MANIFEST_PATH
      : undefined);
  if (override) return [path.resolve(override)];

  const candidates = [];
  if (platform === 'darwin') {
    for (const relDir of browser.macos.nativeMessagingManifestDirectories || []) {
      const base = path.join(homedir, ...relDir.split('/'));
      for (const hostName of hostNames) candidates.push(path.join(base, `${hostName}.json`));
    }
  } else if (platform === 'win32') {
    const relDir = windowsCfg?.manifestDirectory || 'AppData/Local/MiniCode/extension';
    const base = path.join(homedir, ...relDir.split('/'));
    for (const hostName of hostNames) candidates.push(path.join(base, `${hostName}.json`));
  } else {
    const cfgHome = linuxConfigHome(browser, homedir);
    for (const relDir of browser.linux.nativeMessagingManifestDirectories || []) {
      const parts = relDir.split('/');
      const base = parts[0] === '.config' ? path.join(cfgHome, ...parts.slice(1)) : path.join(homedir, ...parts);
      for (const hostName of hostNames) candidates.push(path.join(base, `${hostName}.json`));
    }
  }
  return candidates;
}

function detectBrowserInstalled(browser, platform, homedir) {
  if (platform === 'darwin') {
    return (browser.macos?.applicationNames || []).some(
      (appName) =>
        fs.existsSync(path.join('/Applications', appName)) ||
        fs.existsSync(path.join(homedir, 'Applications', appName)),
    );
  }
  if (platform === 'win32') {
    const roots = [
      process.env.PROGRAMFILES || 'C:\\Program Files',
      process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)',
      process.env.LOCALAPPDATA || path.join(homedir, 'AppData', 'Local'),
    ];
    const segs = browser.windows?.installPathSegments || [];
    return roots.some((root) => fs.existsSync(path.join(root, ...segs)));
  }
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const cmd of browser.linux?.commands || []) {
    for (const dir of pathDirs) {
      if (fs.existsSync(path.join(dir, cmd))) return true;
    }
  }
  return false;
}

function readJsonIfPresent(filePath) {
  if (!fs.existsSync(filePath)) return { data: null, error: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { data: parsed, error: null };
    }
    return { data: null, error: `${filePath} does not contain a JSON object` };
  } catch (error) {
    return { data: null, error: `Failed to parse ${filePath}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function profileSortKey(name) {
  if (name === 'Default') return 0;
  const match = PROFILE_RE.exec(name);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

function isUsableProfile(userDataDir, profileDir) {
  if (typeof profileDir !== 'string' || !profileDir) return false;
  return (
    fs.existsSync(path.join(userDataDir, profileDir, 'Preferences')) ||
    fs.existsSync(path.join(userDataDir, profileDir, 'Secure Preferences'))
  );
}

function getDisableReasons(raw) {
  if (Array.isArray(raw)) return raw.filter((v) => typeof v === 'number');
  if (typeof raw === 'number' && raw !== 0) return [raw];
  return [];
}

function inspectExtensionForProfile(profilePath, profileDir, extensionId) {
  let registered = false;
  let state = null;
  let unpackedPath = null;
  let disableReasons = [];
  let matchedPrefs = null;

  for (const filename of ['Secure Preferences', 'Preferences']) {
    const prefsPath = path.join(profilePath, filename);
    const { data: prefs } = readJsonIfPresent(prefsPath);
    const entry = prefs?.extensions?.settings?.[extensionId];
    if (entry && typeof entry === 'object') {
      matchedPrefs = prefsPath;
      registered = true;
      state = typeof entry.state === 'number' ? entry.state : null;
      unpackedPath = typeof entry.path === 'string' ? entry.path : null;
      disableReasons = getDisableReasons(entry.disable_reasons);
      break;
    }
  }

  const extensionsDir = path.join(profilePath, 'Extensions');
  const extensionDir = path.join(extensionsDir, extensionId);
  const versions =
    fs.existsSync(extensionDir) && fs.statSync(extensionDir).isDirectory()
      ? fs
          .readdirSync(extensionDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort()
      : [];

  const unpackedInstalled =
    unpackedPath !== null && fs.existsSync(unpackedPath) && fs.statSync(unpackedPath).isDirectory();
  const installed = versions.length > 0 || unpackedInstalled;
  const disabled = state === 0 || disableReasons.length > 0;
  const enabled = installed && registered && !disabled;

  return {
    extensionId,
    profileDirectory: profileDir,
    profilePath,
    preferencesPath: matchedPrefs,
    extensionsDirectory: extensionsDir,
    extensionPath: extensionDir,
    installed,
    registered,
    enabled,
    disabled,
    state,
    disableReasons,
    versions,
  };
}

function checkExtension(config, browser, platform, homedir) {
  const extensionIds = getExpectedExtensionIds(config, browser);
  const prefsOverride = resolvePreferencesOverride(browser);

  let userDataDir;
  let profileDirs;
  let selectedProfileDir = null;

  if (prefsOverride !== null) {
    const profilePath = path.dirname(prefsOverride);
    userDataDir = path.dirname(profilePath);
    profileDirs = [path.basename(profilePath)];
    selectedProfileDir = profileDirs[0];
  } else {
    userDataDir = resolveUserDataDir(browser, platform, homedir);
    if (!fs.existsSync(userDataDir) || !fs.statSync(userDataDir).isDirectory()) {
      return {
        checked: true,
        userDataDirectory: userDataDir,
        userDataDirectoryExists: false,
        selectedProfileDirectory: null,
        expectedExtensionIds: extensionIds,
        installed: false,
        enabled: false,
        profiles: [],
        problem: `Browser user data directory does not exist: ${userDataDir}`,
        exitCode: EXIT_NOT_INSTALLED,
      };
    }

    profileDirs = fs
      .readdirSync(userDataDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          (entry.name === 'Default' || PROFILE_RE.test(entry.name)) &&
          isUsableProfile(userDataDir, entry.name),
      )
      .map((entry) => entry.name)
      .sort((a, b) => profileSortKey(a) - profileSortKey(b));

    const { data: localState } = readJsonIfPresent(path.join(userDataDir, 'Local State'));
    const profileMeta = localState?.profile;
    if (profileMeta && typeof profileMeta === 'object') {
      if (isUsableProfile(userDataDir, profileMeta.last_used)) {
        selectedProfileDir = profileMeta.last_used;
      } else if (Array.isArray(profileMeta.last_active_profiles)) {
        const usable = profileMeta.last_active_profiles
          .filter((name) => isUsableProfile(userDataDir, name))
          .sort((a, b) => profileSortKey(a) - profileSortKey(b));
        if (usable.length > 0) selectedProfileDir = usable[usable.length - 1];
      }
    }
    if (!selectedProfileDir && profileDirs.length > 0) {
      selectedProfileDir = profileDirs[profileDirs.length - 1];
    }
  }

  if (profileDirs.length === 0) {
    return {
      checked: true,
      userDataDirectory: userDataDir,
      userDataDirectoryExists: true,
      selectedProfileDirectory: null,
      expectedExtensionIds: extensionIds,
      installed: false,
      enabled: false,
      profiles: [],
      problem: `No Chromium profile with Preferences found in ${userDataDir}`,
      exitCode: EXIT_NOT_INSTALLED,
    };
  }

  const profiles = profileDirs.map((pdir) => {
    const ppath = prefsOverride !== null ? path.dirname(prefsOverride) : path.join(userDataDir, pdir);
    const statuses = extensionIds.map((extId) => inspectExtensionForProfile(ppath, pdir, extId));
    const best =
      statuses.find((s) => s.enabled) || statuses.find((s) => s.installed) || statuses[0];
    return { ...best, selected: pdir === selectedProfileDir };
  });

  const selected = profiles.find((p) => p.selected) || profiles[0];
  const installed = Boolean(selected.installed);
  const enabled = Boolean(selected.enabled);
  const exitCode = enabled ? EXIT_OK : installed ? EXIT_NOT_READY : EXIT_NOT_INSTALLED;
  const problem = enabled
    ? null
    : installed
      ? `Extension ${selected.extensionId} is installed in profile '${selected.profileDirectory}' but disabled or unregistered.`
      : `MiniCode browser extension not installed in selected profile '${selected.profileDirectory}'.`;

  return {
    checked: true,
    userDataDirectory: userDataDir,
    userDataDirectoryExists: true,
    selectedProfileDirectory: selected.profileDirectory,
    extensionId: selected.extensionId,
    expectedExtensionIds: extensionIds,
    installed,
    enabled,
    profiles,
    problem,
    exitCode,
  };
}

function checkNativeHost(config, browser, platform, homedir) {
  const extensionIds = getExpectedExtensionIds(config, browser);
  const hostNames = getExpectedHostNames(config);
  const expectedOrigins = extensionIds.map((extId) => `chrome-extension://${extId}/`);
  const candidates = resolveNativeHostManifestCandidates(
    browser,
    hostNames,
    platform,
    homedir,
    config.windowsNativeMessaging || {},
  );
  const existing = candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
  const checkedPath = existing || candidates[0];

  if (!existing) {
    return {
      checked: true,
      manifestPath: checkedPath,
      checkedPaths: candidates,
      expectedHostNames: hostNames,
      expectedOrigins,
      exists: false,
      correct: false,
      hostBinaryPath: null,
      hostBinaryExists: false,
      problem: `Native Messaging Host manifest does not exist: ${checkedPath}`,
      exitCode: EXIT_NOT_READY,
    };
  }

  const { data: manifest, error: parseError } = readJsonIfPresent(existing);
  if (parseError || !manifest) {
    return {
      checked: true,
      manifestPath: existing,
      checkedPaths: candidates,
      expectedHostNames: hostNames,
      expectedOrigins,
      exists: true,
      correct: false,
      hostBinaryPath: null,
      hostBinaryExists: false,
      problem: parseError || `Invalid JSON manifest: ${existing}`,
      exitCode: EXIT_NOT_READY,
    };
  }

  const actualName = manifest.name;
  const actualType = manifest.type;
  const hostPathRaw = manifest.path;
  const allowedOrigins = Array.isArray(manifest.allowed_origins) ? manifest.allowed_origins : [];

  const nameMatches = typeof actualName === 'string' && hostNames.includes(actualName);
  const typeMatches = actualType === 'stdio';
  const hostBinaryExists =
    typeof hostPathRaw === 'string' && hostPathRaw.trim().length > 0 && fs.existsSync(hostPathRaw);
  const matchedOrigins = expectedOrigins.filter((origin) => allowedOrigins.includes(origin));
  const missingExpectedOrigins = expectedOrigins.filter((origin) => !allowedOrigins.includes(origin));
  const originsValid = matchedOrigins.length > 0;

  const problems = [];
  if (!nameMatches) problems.push(`manifest.name (${JSON.stringify(actualName)}) not in expected ${JSON.stringify(hostNames)}`);
  if (!typeMatches) problems.push(`manifest.type (${JSON.stringify(actualType)}) must be 'stdio'`);
  if (typeof hostPathRaw !== 'string' || !hostPathRaw.trim()) {
    problems.push('manifest.path is missing');
  } else if (!hostBinaryExists) {
    problems.push(`manifest.path target does not exist: ${hostPathRaw}`);
  }
  if (!originsValid) {
    problems.push(`allowed_origins does not authorize any expected extension origin (${expectedOrigins.join(', ')})`);
  }

  const correct = problems.length === 0;
  return {
    checked: true,
    manifestPath: existing,
    checkedPaths: candidates,
    expectedHostNames: hostNames,
    actualHostName: actualName,
    manifestType: actualType,
    expectedOrigins,
    allowedOrigins,
    missingExpectedOrigins,
    hostBinaryPath: typeof hostPathRaw === 'string' ? hostPathRaw : null,
    hostBinaryExists,
    exists: true,
    nameMatches,
    typeMatches,
    correct,
    problem: correct ? null : problems.join('; '),
    exitCode: correct ? EXIT_OK : EXIT_NOT_READY,
  };
}

function diagnoseBrowser(config, browser, { runExtension, runNativeHost, platform, homedir }) {
  const browserAppInstalled = detectBrowserInstalled(browser, platform, homedir);
  const extResult = runExtension ? checkExtension(config, browser, platform, homedir) : null;
  const hostResult = runNativeHost ? checkNativeHost(config, browser, platform, homedir) : null;

  const remediation = [];
  if (extResult && !extResult.enabled) {
    if (extResult.installed) {
      remediation.push(
        `Enable the MiniCode browser extension in ${browser.displayName} (${browser.extensionManagementUrl}).`,
      );
    } else {
      remediation.push(
        `Install the MiniCode browser extension for ${browser.displayName} via Settings -> Computer use.`,
      );
    }
  }
  if (hostResult && !hostResult.correct) {
    remediation.push(
      'Reinstall or re-enable the Chrome plugin from MiniCode Settings -> Computer use to register the Native Messaging Host manifest.',
    );
  }

  const extOk = extResult === null ? true : Boolean(extResult.enabled);
  const hostOk = hostResult === null ? true : Boolean(hostResult.correct);
  const ready = extOk && hostOk;

  let exitCode;
  if (ready) exitCode = EXIT_OK;
  else if (runExtension && !runNativeHost && extResult) exitCode = extResult.exitCode;
  else if (!extOk && extResult && !extResult.installed && !runNativeHost) exitCode = EXIT_NOT_INSTALLED;
  else exitCode = EXIT_NOT_READY;

  return {
    browserFamily: browser.browserFamily,
    browserName: browser.displayName,
    platform,
    browserAppInstalled,
    extensionManagementUrl: browser.extensionManagementUrl,
    ready,
    ok: ready,
    extension: extResult,
    nativeHost: hostResult,
    remediation,
    exitCode,
  };
}

function parseArgs(argv) {
  let browser = 'chrome';
  let checkExt = false;
  let checkHost = false;
  let json = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') help = true;
    else if (arg === '--json') json = true;
    else if (arg === '--check-extension') checkExt = true;
    else if (arg === '--check-native-host') checkHost = true;
    else if (arg === '--browser') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('Expected browser family after --browser');
      browser = value;
      i += 1;
    } else if (arg.startsWith('--browser=')) {
      browser = arg.slice('--browser='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { browser, checkExt, checkHost, json, help };
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(
      'Usage: node scripts/check_chrome_extension.mjs [--browser chrome|edge|brave|opera|vivaldi|all] [--check-extension] [--check-native-host] [--json]',
    );
    process.exit(EXIT_OK);
  }

  const config = loadConfig();
  const allBrowsers = config.browserDiagnostics || [];
  const family = parsed.browser.trim().toLowerCase();
  const targets =
    family === 'all'
      ? allBrowsers
      : allBrowsers.filter((b) => b.browserFamily === family);
  if (targets.length === 0) {
    console.error(`Unsupported browser family: ${parsed.browser}`);
    process.exit(EXIT_RUNTIME_ERROR);
  }

  const runExtension = parsed.checkExt || (!parsed.checkExt && !parsed.checkHost);
  const runNativeHost = parsed.checkHost || (!parsed.checkExt && !parsed.checkHost);
  const platform = process.platform;
  const homedir = os.homedir();

  const results = targets.map((browser) =>
    diagnoseBrowser(config, browser, { runExtension, runNativeHost, platform, homedir }),
  );

  const payload =
    results.length === 1
      ? results[0]
      : {
          ok: results.every((item) => item.ready),
          ready: results.every((item) => item.ready),
          platform,
          browsers: results,
          exitCode: results.every((item) => item.ready) ? EXIT_OK : EXIT_NOT_READY,
        };

  if (parsed.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    for (const item of results) {
      console.log(`Browser: ${item.browserName} (${item.browserFamily})`);
      console.log(`  Ready: ${item.ready ? 'yes' : 'no'}`);
      if (item.extension) {
        console.log(
          `  Extension: installed=${item.extension.installed ? 'yes' : 'no'}, enabled=${item.extension.enabled ? 'yes' : 'no'} (profile=${item.extension.selectedProfileDirectory || 'none'})`,
        );
        if (item.extension.problem) console.log(`    Problem: ${item.extension.problem}`);
      }
      if (item.nativeHost) {
        console.log(
          `  Native Host: exists=${item.nativeHost.exists ? 'yes' : 'no'}, correct=${item.nativeHost.correct ? 'yes' : 'no'} (${item.nativeHost.manifestPath})`,
        );
        if (item.nativeHost.problem) console.log(`    Problem: ${item.nativeHost.problem}`);
      }
      for (const step of item.remediation) console.log(`  Next step: ${step}`);
    }
  }

  process.exit(payload.exitCode);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(EXIT_RUNTIME_ERROR);
}
