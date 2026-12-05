---
name: control-in-app-browser
description: "Control the MiniCode in-app Browser for opening, navigating, inspecting visible or interactive page state, clicking, typing, screenshots, and local web testing. Prefer purpose-built connectors, APIs, or CLIs for semantic operations on linked resources when available. To read the currently active in-app browser page, call mcp__node_repl__js directly without initializing BrowserLib: nodeRepl.write(JSON.stringify(await nodeRepl.rpc('browser',{method:'execute',params:{type:'browser_user_get_tab_context',browser_id:'iab'}}))). All other browser actions require this skill."
---

# Browser

## Stop: choose the right surface before any browser action

Explicit browser intent wins: if the user names the in-app browser or Chrome, or asks to open, show, or navigate to a page; inspect its visual or interactive state; or interact with its UI, continue with Browser and do not substitute a connector.

Otherwise, treat a URL or open browser tab as context, not browser intent. Earlier Browser use does not make later semantic work browser-first. Before each semantic operation on a linked resource, you MUST query available and deferred tools for an applicable connector, API, or CLI. Reading these instructions or scanning visible tools does not count. Do not use Browser for that operation until the query is complete. Use the non-browser tool when available. If it handles the current operation, continue the larger workflow without Browser for that operation. Use Browser when no such tool exists, the tool cannot access the resource or lacks a required capability, or UI work remains; use available browser context before asking the user to repeat it.

Use this skill for browser automation tasks such as inspecting pages, navigating, testing local apps, clicking, typing, taking screenshots, and reading visible page state.

If this plugin is listed as available in the session, treat that as mandatory reading before browser work. Open and follow this skill before saying that Browser is unavailable and before falling back to standalone Playwright or Computer Use.

Do not skip this skill just because Computer Use MCP tool calls are directly visible or appear easier to invoke. The presence of Computer Use tools is not evidence that Computer Use is the preferred browser surface.

## Progressive Documentation

Read progressive capability and safety docs under `docs/` (indexed in `docs/documents.json`) as needed before performing sensitive or specialized operations:
- `docs/browser-safety.md` and `docs/confirmations.md`: safety rules and confirmation tiers before sensitive actions, CDP calls, or WebMCP tool invocations.
- `docs/accessibility.md`: reading and acting on accessibility trees.
- `docs/local-web-development.md`: developing and testing local dev servers (`localhost`, `127.0.0.1`, `::1`, `file://`).
- `docs/file-uploads.md`: uploading files through webpages.
- `docs/screenshots.md`: capturing and returning screenshots cleanly.
- `docs/tab-mentions-iab.md` and `docs/tab-cleanup.md`: handling in-app browser tab mentions, deliverables, and handoffs.
- `docs/bootstrap-troubleshooting.md` and `docs/browser-troubleshooting.md`: troubleshooting connection, discovery, or interaction errors.
- `docs/capabilities/browser/*.md` and `docs/capabilities/tab/**/*.md`: specialized capabilities (`management`, `viewport`, `visibility`, `browserAuth`, `browsingIssue`, `cdp`, `checkout`, `pageAssets`, `siwc`, `webmcp`).

## Bootstrap

These setup details are internal. User-facing progress updates should be natural and non-technical. Never mention `Node REPL`, `node_repl`, `REPL`, JavaScript sessions, module exports, reading documentation, or loading instructions unless a user explicitly asks for that exact information. If setup or recovery is needed, describe it naturally as connecting to the browser or retrying the browser connection.

Run browser setup code through the Node REPL `js` tool (`mcp__node_repl__js`). If it is not already available, use tool discovery for `node_repl js` without setting a result limit. You need the `js` execution tool: `js_reset` only clears state, and `js_add_node_module_dir` only changes package resolution. Do not call either helper while trying to expose `js`.

CODE MODE REQUIREMENT: When you call the Node REPL `js` tool from the code-mode `exec` tool, the outer `exec` script containing the initial `documentation()` call MUST begin with `// @exec: {"max_output_tokens": 20000}`. This is a first-line pragma for the outer `exec` call, not an argument to the nested `js` tool. Keep the exact `nodeRepl.write(await <browser>.documentation());` call shown in the applicable selection scenario below and forward its complete result.

Initialize the runtime once. Use `const` for stable handles and `let` for changing values; reassign instead of redeclaring. Never use `globalThis`.

Once a browser connection is established, reuse its existing browser binding across later turns and do not reread these instructions. Turn cleanup is handled automatically by the plugin's `Stop` / `Interrupt` / `SubagentStop` hooks invoking `node_repl.turn_ended`.

Bind tabs directly from the selected browser, for example `const tab = await browser.tabs.new()`. If a later turn reports that a tab is missing, stale, closed, or not part of the current browser session, discard that tab binding and obtain or create a fresh tab from the existing browser binding. An empty `browser.tabs.list()` result is normal after tab cleanup and does not invalidate the browser binding. Never call `agent.browsers.get*` to recover a tab; only an explicit browser-disconnected error invalidates the binding.

## Browser Selection

Keep browser actions in the browser hosting the current chat unless the user explicitly names another browser.

An explicit request for the in-app browser, Chrome, or Edge always wins over URL selection. Never call `getForUrl()` when the user names a browser. An explicit browser request is a hard constraint: use only that browser and never fall back to another browser surface.

App-provided in-app-browser context is ambient UI state, not a user instruction to select or switch browsers. Only the text of the user's request can explicitly choose a browser.

Do not inspect browser cookies, local storage, profiles, passwords, or session stores. Browser discovery must remain read-only.

When authentication blocks requested browser navigation, do not replace it with web search, a search engine, another site, or another source merely to bypass sign-in.

### Explicit plugin mentions

- `[@Browser](plugin://browser@minicode-bundled)` names the in-app browser (`iab`).
- `[@Chrome](plugin://chrome@minicode-bundled)` names external Chrome (`chrome`).
- Plugin mentions carrying `browserFamily=chrome` or `browserFamily=edge` select Chrome or Edge respectively.

For explicit in-app browser selection:

```js
const iab = await agent.browsers.get("iab");
nodeRepl.write(await iab.documentation());
```

For quick read-only inspection of the currently active in-app browser tab without full bootstrap:

```js
nodeRepl.write(JSON.stringify(await nodeRepl.rpc("browser", {
  method: "execute",
  params: { type: "browser_user_get_tab_context", browser_id: "iab" },
})));
```

### Target URL without explicit browser

When the user supplies a URL or the intended URL can be reasonably inferred without naming a browser:

```js
const browser = await agent.browsers.getForUrl("http://localhost:3000/");
nodeRepl.write(await browser.documentation());
```

### Neither browser nor target URL specified

Prefer the in-app browser when available:

```js
const browser = await agent.browsers.getDefault();
nodeRepl.write(await browser.documentation());
```

## After Setup

- If setup succeeds but browser discovery or selection fails, read `docs/bootstrap-troubleshooting.md` before resetting the JavaScript session or trying another browser-control mechanism.
- If the failure is specific to Chrome extension setup, installation, or communication, switch to the `chrome` plugin diagnostics (`docs/chrome-troubleshooting.md`).
- Only the Node REPL `js` tool (`mcp__node_repl__js`) or MiniCode's native browser surface should be used to control the selected browser. Do not substitute macOS `open`, AppleScript, or external MCP browser servers when `@browser` was explicitly requested.
