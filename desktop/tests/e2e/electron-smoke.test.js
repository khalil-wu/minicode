"use strict";
const { desktopRoot } = require("../support/desktop");
const { isolatedElectronArgs, isolatedCredentialEnv } = require("../support/isolated-electron");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { externalPeerEnvironment } = require("../support/external-peer");

const electronPath = require("electron");

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server.address().port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function waitForClose(closed, timeoutMs = 5000) {
  let timer;
  try {
    return await Promise.race([
      closed.then((exit) => ({ ...exit, timedOut: false })),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function createSmokePage(port, closeBeforeQuit) {
  return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>MiniCode Electron Smoke</title></head>
  <body>
    <main id="status">booting</main>
    <script>
      (async () => {
        const runtime = window.__MINICODE_RUNTIME__;
        const payload = {
          hasRuntime: Boolean(runtime),
          isDesktop: runtime?.desktop?.platformInfo?.isDesktop === true,
          apiBaseUrl: runtime?.apiBaseUrl || "",
          wsBaseUrl: runtime?.wsBaseUrl || "",
          hasRuntimeToken: typeof runtime?.runtimeToken === "string" && runtime.runtimeToken.length >= 16,
          windowOwnerId: runtime?.windowOwnerId,
          windowInstanceId: runtime?.windowInstanceId,
          hasSandboxSetup: typeof runtime?.desktop?.sandbox?.setup === "function",
          hasMenuPopup: typeof runtime?.desktop?.menu?.popup === "function",
          nodeIntegrationBlocked: typeof window.require === "undefined",
          diagnosticsOk: false,
          diagnosticsHasElectron: false,
          embeddedBrowserOk: false,
          selfTrustRejected: false,
          error: "",
        };
        try {
          const browserConversationId = "e2e-browser-conversation";
          console.log("[minicode-smoke] diagnostics.export");
          const diagnostics = await runtime.desktop.diagnostics.export();
          payload.diagnosticsOk = Boolean(diagnostics && diagnostics.path);
          payload.diagnosticsHasElectron = Boolean(diagnostics?.payload?.runtime?.electron);
          console.log("[minicode-smoke] embeddedBrowser.create");
          const browserState = await runtime.desktop.embeddedBrowser.create({
            id: "e2e-browser-tab",
            // This smoke test verifies the trusted IPC surface.  It must not
            // drive a private-network navigation because production correctly
            // requires an interactive user approval for loopback targets.
            // Dedicated manager tests cover that approval boundary.
            url: "about:blank",
            conversationId: browserConversationId,
          });
          console.log("[minicode-smoke] embeddedBrowser.list");
          const browserTabs = await runtime.desktop.embeddedBrowser.list({ conversationId: browserConversationId });
          console.log("[minicode-smoke] embeddedBrowser.setBounds");
          const boundsOk = await runtime.desktop.embeddedBrowser.setBounds({
            id: "e2e-browser-tab",
            x: 20,
            y: 80,
            width: 320,
            height: 220,
            conversationId: browserConversationId,
          });
          console.log("[minicode-smoke] embeddedBrowser.reload");
          const reloadOk = await runtime.desktop.embeddedBrowser.runAction({ id: "e2e-browser-tab", conversationId: browserConversationId, action: "reload" });
          console.log("[minicode-smoke] embeddedBrowser.close");
          let closedEvent;
          const removeBrowserListener = runtime.desktop.embeddedBrowser.onEvent((event) => {
            if (event.type === "closed" && event.id === "e2e-browser-tab") closedEvent = event;
          });
          const closeOk = await runtime.desktop.embeddedBrowser.close({ id: "e2e-browser-tab", conversationId: browserConversationId });
          await new Promise((resolve) => setTimeout(resolve, 100));
          removeBrowserListener();
          payload.embeddedBrowserOk = browserState?.id === "e2e-browser-tab"
            && browserTabs.some((tab) => tab.id === "e2e-browser-tab")
            && boundsOk && reloadOk && closeOk
            && closedEvent?.conversationId === browserConversationId;
          console.log("[minicode-smoke] workspace.trust");
          const trustResult = await runtime.desktop.trustWorkspace("${os.homedir().replace(/\\/g, "\\\\")}");
          payload.workspaceTrustResult = trustResult;
          payload.selfTrustRejected = trustResult === "";
        } catch (error) {
          payload.error = String(error && error.message ? error.message : error);
        }
        console.log("[minicode-smoke] report");
        document.getElementById("status").textContent = "done";
        await fetch("http://127.0.0.1:${port}/e2e-done", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        setTimeout(() => {
          if (${closeBeforeQuit}) runtime.desktop.windowControls.close("button");
          else runtime.desktop.menu.execute("quit");
        }, 0);
      })();
    </script>
  </body>
</html>`;
}

test("Electron app boots real BrowserWindow with preload runtime and guarded IPC", { timeout: 30000 },
  t => runSmoke(t, false));
if (process.platform === "darwin") {
  test("macOS hides the last primary window until explicit Quit releases its resources", { timeout: 30000 },
    t => runSmoke(t, true));
}

async function runSmoke(t, closeBeforeQuit) {
  const peer = await externalPeerEnvironment();
  let resolveDone;
  let rejectDone;
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  const requests = [];
  const requestPaths = [];
  const releasedWindows = [];

  const server = http.createServer((req, res) => {
    requestPaths.push(`${req.method || "GET"} ${req.url || ""}`);
    if (req.url === "/health" || req.url === "/readyz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", ready: true, desktop_bridge_fingerprint: peer.fingerprint }));
      return;
    }
    if (req.url === "/" || req.url === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(createSmokePage(server.address().port, closeBeforeQuit));
      return;
    }
    if (req.url === "/embedded") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>Embedded Browser Smoke</title><p>embedded browser ready</p>");
      return;
    }
    if (req.url === "/api/workspace/language/lifecycle" && req.method === "POST") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        releasedWindows.push({
          body: JSON.parse(body),
          runtimeToken: req.headers["x-minicode-token"],
          lifecycleToken: req.headers["x-minicode-desktop-lifecycle-token"],
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    if (req.url === "/e2e-done" && req.method === "POST") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        try {
          const payload = JSON.parse(body);
          requests.push(payload);
          resolveDone(payload);
          res.writeHead(204);
          res.end();
        } catch (error) {
          rejectDone(error);
          res.writeHead(400);
          res.end(String(error));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  const port = await listen(server);
  t.after(() => closeServer(server));
  const baseUrl = `http://127.0.0.1:${port}`;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-electron-e2e-"));
  const entry = path.join(userDataDir, "owned-close-entry.cjs");
  fs.writeFileSync(entry, `const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const isolation = require(${JSON.stringify(require.resolve("../support/isolated-electron"))});
isolation.configureIsolatedElectron(app);
app.once('browser-window-created', (_, window) => {
  isolation.observePrimaryWindowHide(window, () => process.stdout.write('[smoke] native window hidden\\n'));
  window.once('closed', () => process.stdout.write('[smoke] native window closed\\n'));
});
app.once('will-quit', () => {
  assert.equal(BrowserWindow.getAllWindows().length, 0);
  process.stdout.write('[smoke] normal Quit completed\\n');
});
app.once('before-quit', () => process.stdout.write('[smoke] before-quit observed\\n'));
if (${closeBeforeQuit}) {
  require('node:readline').createInterface({ input: process.stdin }).once('line', command => {
    assert.equal(command, 'quit');
    // Match the DESK-004 lifecycle in external-backend-electron.test.js.
    const windows = BrowserWindow.getAllWindows();
    assert.equal(windows.length, 1);
    assert.equal(windows[0].isVisible(), false);
    process.stdout.write('[smoke] requested Quit after close\\n');
    app.quit();
  });
}
require(${JSON.stringify(path.join(desktopRoot, "main.js"))});
`, "utf8");
  // The smoke app runs inside an isolated CI display. Linux Electron builds
  // cannot rely on a correctly installed SUID sandbox helper in that runner,
  // so disable Chromium's sandbox for this test process only.
  const electronArgs = ["--disable-gpu"];
  if (process.platform !== "win32") electronArgs.push("--no-sandbox");
  electronArgs.push(...isolatedElectronArgs(entry, userDataDir));
  const child = spawn(electronPath, electronArgs, {
    cwd: desktopRoot,
    env: {
      ...process.env,
      ...peer.env,
      ...isolatedCredentialEnv(),
      ELECTRON_ENABLE_LOGGING: "1",
      MINICODE_SKIP_BACKEND: "1",
      MINICODE_BACKEND_STARTUP_TIMEOUT_MS: "5000",
      MINICODE_API_BASE_URL: baseUrl,
      MINICODE_WS_BASE_URL: `ws://127.0.0.1:${port}`,
      MINICODE_FRONTEND_URL: `${baseUrl}/`,
      MINICODE_RUNTIME_TOKEN: "e2e-runtime-token-1234567890",
      MINICODE_USER_DATA_DIR: userDataDir,
      MINICODE_DISABLE_HARDWARE_ACCELERATION: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  // `exit` does not prove the child's inherited stdout/stderr handles closed.
  // Keep the real close receipt from spawn, including an already-exited child.
  const childClosed = once(child, "close").then(([code, signal]) => ({ code, signal }));

  let stdout = "";
  let stderr = "";
  let resolveNativeHide;
  const nativeHidden = new Promise((resolve) => { resolveNativeHide = resolve; });
  let resolveNativeClose;
  const nativeClosed = new Promise((resolve) => { resolveNativeClose = resolve; });
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString();
    if (stdout.includes("[smoke] native window hidden")) resolveNativeHide({ nativeHidden: true });
    if (stdout.includes("[smoke] native window closed")) resolveNativeClose({ nativeClosed: true });
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  let timeoutId;
  try {
    const timeout = new Promise((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error("Electron smoke timed out")), 25000);
    });
    const payload = await Promise.race([done, timeout, childClosed.then((exit) => {
      throw new Error(`Electron closed before the smoke report: ${JSON.stringify(exit)}`);
    })]);
    clearTimeout(timeoutId);

    assert.equal(payload.hasRuntime, true);
    assert.equal(payload.isDesktop, true);
    assert.equal(payload.apiBaseUrl, baseUrl);
    assert.equal(payload.wsBaseUrl, `ws://127.0.0.1:${port}`);
    assert.equal(payload.hasRuntimeToken, true);
    assert.equal(payload.hasSandboxSetup, true);
    assert.equal(payload.hasMenuPopup, true);
    assert.equal(payload.nodeIntegrationBlocked, true);
    assert.equal(payload.diagnosticsOk, true);
    assert.equal(payload.diagnosticsHasElectron, true);
    assert.equal(payload.embeddedBrowserOk, true);
    assert.equal(
      payload.selfTrustRejected,
      true,
      `renderer workspace trust result: ${JSON.stringify(payload)}`,
    );
    assert.equal(payload.error, "");
    assert.equal(requests.length, 1);
    if (closeBeforeQuit) {
      const hide = await waitForClose(nativeHidden, 3000);
      assert.equal(hide.timedOut, false, "Closing the last macOS window must hide it");
      assert.equal(child.exitCode, null, "Closing the last macOS window must leave the app running until Quit");
      assert.doesNotMatch(stdout, /before-quit observed|native window closed/);
      assert.deepEqual(releasedWindows, []);
      child.stdin.end("quit\n");
    }
    const windowClose = await waitForClose(nativeClosed, 3000);
    assert.equal(windowClose.timedOut, false, "Quit did not close the actual native window");
    const exit = await waitForClose(childClosed, 3000);
    assert.equal(exit.timedOut, false, "Electron did not complete its normal desktop shutdown");
    assert.equal(exit.code, 0);
    assert.equal(exit.signal, null);
    assert.match(stdout, /\[smoke\] normal Quit completed/);
    if (closeBeforeQuit) {
      assert.match(stdout, /native window hidden.*requested Quit after close.*before-quit observed.*native window closed.*normal Quit completed/s);
    }
    assert.deepEqual(releasedWindows, [{
      body: { action: "release_window", window_owner_id: payload.windowOwnerId, window_instance_id: payload.windowInstanceId },
      runtimeToken: "e2e-runtime-token-1234567890",
      lifecycleToken: peer.env.MINICODE_EMBEDDED_BROWSER_TOKEN,
    }]);
  } catch (error) {
    throw new Error(`${error.message}\n--- requests ---\n${requestPaths.join("\n")}`
      + `\n--- child ---\nexitCode=${child.exitCode} signalCode=${child.signalCode}`
      + `\n--- electron stdout ---\n${stdout}\n--- electron stderr ---\n${stderr}`, { cause: error });
  } finally {
    clearTimeout(timeoutId);
    let exit = await waitForClose(childClosed, 3000);
    if (exit.timedOut) {
      child.kill("SIGKILL");
      exit = await waitForClose(childClosed, 3000);
    }
    assert.equal(exit.timedOut, false, "Owned Electron process and its stdio are still open; preserving its profile");
    if (exit.code === 0 && exit.signal === null) {
      assert.equal(path.dirname(path.resolve(userDataDir)), path.resolve(os.tmpdir()));
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  }
}
