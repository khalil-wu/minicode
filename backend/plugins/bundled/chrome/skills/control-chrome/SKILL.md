---
name: control-chrome
description: "Control the user's external Chrome or Chromium browser for tasks that depend on existing Chrome state such as open tabs, logged-in sessions, or extensions, and diagnose Chrome extension and Native Messaging Host setup. Prefer purpose-built connectors, APIs, or CLIs when available."
---

# Chrome

## Stop: choose the right surface before any browser action

Explicit browser intent wins: if the user names Chrome, Edge, or their external browser, or asks to open, show, or navigate to a page, inspect its visual or interactive state, or interact with its UI, continue with Chrome and do not substitute a connector.

Otherwise, treat a URL or open browser tab as context, not browser intent. Before each semantic operation on a linked resource, you MUST query available and deferred tools for an applicable connector, API, or CLI. Use the non-browser tool when available. Use Chrome when no such tool exists, the tool cannot access the resource or lacks a required capability, or UI work remains.

If this plugin is listed as available in the session, open and follow this skill before reporting that Chrome is unavailable or falling back to Computer Use or standalone Playwright.

## Progressive Documentation

Read relevant docs under `docs/` (indexed in `docs/documents.json`) on demand:
- `docs/chrome-troubleshooting.md`: diagnose Chrome/Edge/Brave/Opera/Vivaldi installation, extension enablement, and Native Messaging Host manifest problems.
- `docs/chrome-file-upload-troubleshooting.md`: resolve file upload issues in Chromium extension-backed sessions.
- `docs/tab-claiming-chrome.md` and `docs/session-naming.md`: claiming open user tabs and naming sessions cleanly.
- `docs/browser-safety.md` and `docs/confirmations.md`: safety boundaries and user confirmations before interacting with new sites or sensitive actions.
- `docs/accessibility.md`, `docs/file-uploads.md`, `docs/screenshots.md`, `docs/webmcp.md`: page interaction references.
- `docs/capabilities/tab/**/*.md`: specialized capabilities (`browserAuth`, `browsingIssue`, `cdp`, `checkout`, `pageAssets`, `siwc`, `webmcp`).

## Bootstrap & Browser Selection

Run browser setup through the Node REPL `js` tool (`mcp__node_repl__js`). When invoking from code-mode `exec`, begin the outer `exec` script with `// @exec: {"max_output_tokens": 20000}`.

Keep user-facing updates natural and never expose internal plumbing (`node_repl`, `REPL`, module imports) unless the user specifically asks. Turn-end cleanup is handled automatically by the plugin's `Stop` / `Interrupt` / `SubagentStop` hooks invoking `node_repl.turn_ended`.

An explicit Chrome or Edge request is a hard constraint — never silently fall back to the in-app browser:

```js
// Explicit Chrome selection
const chrome = await agent.browsers.get("chrome");
nodeRepl.write(await chrome.documentation());
```

```js
// Explicit Edge selection
const edge = await agent.browsers.get("edge");
nodeRepl.write(await edge.documentation());
```

```js
// Unspecified external browser extension
const browser = await agent.browsers.get("extension");
nodeRepl.write(await browser.documentation());
```

If Chrome or Edge is unavailable because the browser extension is missing or not connected, tell the user that the browser needs the MiniCode browser extension and direct them to **Settings → Computer use** to install or enable it. Do not inspect browser cookies, passwords, or private session stores; diagnostics must remain read-only.

## Extension & Native Messaging Host Diagnostics

When Chrome/Chromium extension setup, installation, or Native Messaging Host communication fails, run the read-only bundled diagnostic scripts from this plugin's root directory before retrying or asking the user to reinstall:

```bash
# Node.js diagnostic (extension + Native Messaging Host manifest)
node scripts/check_chrome_extension.mjs --browser chrome --json

# Python diagnostic (equivalent read-only checks across Chromium profiles & NativeMessagingHosts)
python3 scripts/check_chrome_extension.py --browser chrome --json
```

Supported flags:
- `--browser chrome|edge|brave|opera|vivaldi|all` (defaults to `chrome`)
- `--check-extension` (only inspect Chromium profiles & `Extensions`/`Preferences`)
- `--check-native-host` (only inspect `NativeMessagingHosts` manifests)
- `--json` (machine-readable report including exit code and actionable remediation)

Environment overrides for targeted diagnosis:
- `MINICODE_CHROMIUM_USER_DATA_DIR` / `MINICODE_CHROME_USER_DATA_DIR` (or legacy `CODEX_CHROMIUM_USER_DATA_DIR` / `CODEX_CHROME_USER_DATA_DIR`)
- `MINICODE_CHROMIUM_PREFERENCES_PATH` (or legacy `CODEX_CHROMIUM_PREFERENCES_PATH`)
- `MINICODE_NATIVE_HOST_MANIFEST_PATH` / `MINICODE_CHROMIUM_NATIVE_HOST_MANIFEST_PATH` (or legacy `CODEX_CHROMIUM_NATIVE_HOST_MANIFEST_PATH`)

Do not install, overwrite, or repair Native Messaging Host manifests automatically without explicit user permission. If the native host manifest is missing or malformed, instruct the user to reinstall or re-enable the Chrome plugin from **Settings → Computer use**.
