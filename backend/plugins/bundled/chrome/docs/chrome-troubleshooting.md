# Chromium Browser Troubleshooting

## General guidance
- Use the selected browser family for every diagnostic command: `chrome`, `edge`, `brave`, `opera`, `vivaldi`, or `all`.
- If communication with the MiniCode browser extension ultimately fails, do not attempt to complete the request with AppleScript, shell automation, or another scripting substitute.
- Do not install, overwrite, or repair Native Messaging Host manifests yourself. If native-host setup appears broken, tell the user to reinstall or re-enable the Chrome plugin from **Settings → Computer use**.
- These checks diagnose browser installation, extension registration/enablement, and Native Messaging Host transport in read-only mode. They do not change Chrome DevTools Protocol behavior.

## Browser extension & Native Messaging Host checks
On the first extension-backed browser task in a session, try a lightweight browser-client call such as listing open tabs. If it fails, wait two seconds and retry that call once. Any non-error response means the extension is working.

If browser-client still cannot communicate with the selected browser, run the bundled read-only diagnostic script from the `chrome` plugin root directory (`backend/plugins/bundled/chrome`):

```bash
# Node.js diagnostic (checks browser installation, extension state, and NativeMessagingHosts manifest)
node scripts/check_chrome_extension.mjs --browser chrome --json

# Python diagnostic (equivalent read-only check)
python3 scripts/check_chrome_extension.py --browser chrome --json
```

Use `--browser edge`, `--browser brave`, `--browser opera`, `--browser vivaldi`, or `--browser all` to inspect other supported Chromium families configured in `scripts/extension-ids.json`.

### 1. The selected browser is not installed
Keep the first response short and non-technical. Check `browserAppInstalled` in the JSON output; explain that the selected browser is unavailable and ask whether the user wants to use another supported installed browser.

### 2. The selected browser is not running
Ask whether the user wants you to launch the selected browser, and wait for explicit permission before doing so.

### 3. The Native Messaging Host manifest is missing or invalid
Inspect the `nativeHost` object in the JSON report (`exists`, `correct`, `manifestPath`, `hostBinaryExists`, `allowedOrigins`, `problem`). Do not install or edit the manifest yourself. Tell the user to reinstall or re-enable the Chrome plugin from **Settings → Computer use**.

### 4. The MiniCode browser extension is missing or disabled
Inspect the `extension` object in the JSON report (`installed`, `registered`, `enabled`, `disabled`, `disableReasons`, `selectedProfileDirectory`). Tell the user:

`Cannot communicate with the MiniCode browser extension. Confirm that the extension is installed and enabled in the selected browser.`

Read the selected family's `extensionManagementUrl` from `scripts/extension-ids.json` (for example `chrome://extensions` or `edge://extensions`) and guide the user to verify the extension there. If the extension is disabled by browser or enterprise policy (`disableReasons`), report that state without attempting to override the policy.

### 5. The checks pass (`ready: true`) but communication still fails
Ask the user to confirm an active window is open in the selected profile (`selectedProfileDirectory`), wait two seconds, and retry browser-client setup once. If communication still fails, instruct the user to reinstall or re-enable the Chrome plugin from **Settings → Computer use**.

## Diagnostic Command Reference

### Full check (extension + Native Messaging Host)
```bash
node scripts/check_chrome_extension.mjs --browser chrome --json
python3 scripts/check_chrome_extension.py --browser chrome --json
```

### Extension-only check
Checks every usable profile (`Default`, `Profile N`) for configured extension IDs in `scripts/extension-ids.json`. Exit codes: `0` = installed and enabled, `1` = installed but disabled/unregistered, `2` = not installed, `3` = usage or runtime error.

```bash
node scripts/check_chrome_extension.mjs --browser chrome --check-extension --json
python3 scripts/check_chrome_extension.py --browser edge --check-extension --json
```

### Native Messaging Host-only check
Inspects platform-standard `NativeMessagingHosts` manifest paths and verifies `name`, `type === "stdio"`, `path` existence, and `allowed_origins`. Exit codes: `0` = valid, `1` = missing or invalid, `3` = usage or runtime error.

```bash
node scripts/check_chrome_extension.mjs --browser all --check-native-host --json
python3 scripts/check_chrome_extension.py --browser chrome --check-native-host --json
```

### Environment overrides
- `MINICODE_CHROMIUM_USER_DATA_DIR` / `MINICODE_CHROME_USER_DATA_DIR` (or legacy `CODEX_CHROMIUM_USER_DATA_DIR` / `CODEX_CHROME_USER_DATA_DIR`): override the Chromium user data directory.
- `MINICODE_CHROMIUM_PREFERENCES_PATH` / `MINICODE_CHROME_PREFERENCES_PATH` (or legacy `CODEX_CHROMIUM_PREFERENCES_PATH`): inspect a single profile `Preferences` file.
- `MINICODE_NATIVE_HOST_MANIFEST_PATH` / `MINICODE_CHROMIUM_NATIVE_HOST_MANIFEST_PATH` (or legacy `CODEX_CHROMIUM_NATIVE_HOST_MANIFEST_PATH`): inspect an explicit Native Messaging Host manifest file.
