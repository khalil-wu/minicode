"use strict";
const { desktopRoot } = require("../support/desktop");
const { isolatedElectronArgs } = require("../support/isolated-electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

if (process.env.MINICODE_BROWSER_CAPTURE_TEST_CHILD === "1") {
  const { app, BrowserWindow, ipcMain, nativeImage, screen } = require("electron");
  const http = require("node:http");
  const manager = require("../../embedded-browser-manager");
  const { buildUpdatePreflight } = require("../../updater");
  app.setPath("userData", process.env.MINICODE_BROWSER_CAPTURE_TEST_PROFILE);
  app.whenReady().then(async () => {
    const area = screen.getPrimaryDisplay().workArea;
    const window = new BrowserWindow({ width: 1000, height: 750, show: false,
      x: area.x + area.width - 24, y: area.y, skipTaskbar: true });
    async function focusForNativeInput(contents, label) {
      assert.equal(contents.getOwnerBrowserWindow(), window);
      process.stdout.write(`[capture] ${label} preparing native focus ${JSON.stringify({
        windowVisible: window.isVisible(), windowFocused: window.isFocused(), contentsFocused: contents.isFocused(),
        applicationHidden: process.platform === "darwin" ? app.isHidden() : undefined,
        applicationActive: process.platform === "darwin" ? app.isActive() : undefined,
        windowFocusable: window.isFocusable(),
      })}\n`);
      if (process.platform === "darwin") {
        // NSApp activation is a request. Wait for its actual active state before
        // makeKeyAndOrderFront, which window.focus invokes on this same window.
        await new Promise(resolve => {
          const activated = () => { app.removeListener("did-become-active", activated); resolve(); };
          if (app.isActive()) { resolve(); return; }
          app.once("did-become-active", activated);
          app.focus({ steal: true });
          process.stdout.write(`[capture] ${label} native application activation requested ${JSON.stringify({
            applicationActive: app.isActive(), windowFocused: window.isFocused(),
          })}\n`);
          if (app.isActive()) activated();
        });
        assert.equal(app.isActive(), true);
        process.stdout.write(`[capture] ${label} native application is active; requesting the original key window\n`);
      }
      await new Promise(resolve => {
        const focused = () => { window.removeListener("focus", focused); resolve(); };
        window.once("focus", focused);
        window.focus();
        process.stdout.write(`[capture] ${label} native key-window request returned ${JSON.stringify({
          applicationActive: process.platform === "darwin" ? app.isActive() : undefined,
          windowFocused: window.isFocused(), windowFocusable: window.isFocusable(),
        })}\n`);
        if (window.isFocused()) focused();
      });
      assert.equal(window.isFocused(), true);
      process.stdout.write(`[capture] ${label} native window is key; requesting the original WebContents first responder\n`);
      await new Promise(resolve => {
        const focused = () => { contents.removeListener("focus", focused); resolve(); };
        contents.once("focus", focused);
        contents.focus();
        if (contents.isFocused()) focused();
      });
      assert.equal(contents.isFocused(), true);
      process.stdout.write(`[capture] ${label} original WebContents ${contents.id} is focused\n`);
    }
    const browserEvents = [];
    const sendToHost = window.webContents.send.bind(window.webContents);
    window.webContents.send = (channel, ...args) => {
      if (channel === "minicode:embeddedBrowser:event") browserEvents.push(args[0]);
      sendToHost(channel, ...args);
    };
    let receiveNativePost;
    const nativePost = new Promise(resolve => { receiveNativePost = resolve; });
    let receiveNativeBackground;
    const nativeBackgroundRequests = [];
    const nativeBackground = new Promise(resolve => { receiveNativeBackground = resolve; });
    const streamBytes = Buffer.alloc(128 * 1024, "original resumable download;");
    const streamResponses = new Set();
    let streamReleased = false;
    const server = http.createServer((request, response) => {
      if (request.url === "/stream-download") {
        const range = request.headers.range ? /^bytes=(\d+)-(\d*)$/.exec(request.headers.range) : null;
        const offset = range ? Number(range[1]) : 0;
        const end = range?.[2] ? Number(range[2]) + 1 : streamBytes.length;
        response.writeHead(range ? 206 : 200, { "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="original-stream.bin"', "accept-ranges": "bytes",
          etag: '"original-stream-v1"', "content-length": end - offset,
          ...(range ? { "content-range": `bytes ${offset}-${end - 1}/${streamBytes.length}` } : {}) });
        if (streamReleased || range) response.end(streamBytes.subarray(offset, end));
        else {
          response.write(streamBytes.subarray(0, 64 * 1024));
          streamResponses.add(response);
          response.once("close", () => streamResponses.delete(response));
        }
        return;
      }
      if (request.url === "/agent-download") {
        response.writeHead(200, { "content-type": "text/plain", "content-disposition": 'attachment; filename="original-download.txt"' });
        response.end("original native download bytes");
        return;
      }
      if (request.url === "/native-background") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end("<!doctype html><h1>Native background destination</h1>");
        const observation = { method: request.method, referrer: request.headers.referer };
        nativeBackgroundRequests.push(observation);
        receiveNativeBackground(observation);
        return;
      }
      if (request.url === "/native-post") {
        process.stdout.write(`[capture] original native ${request.method} reached /native-post\n`);
        let body = "";
        request.on("data", chunk => { body += chunk; });
        request.on("end", () => {
          response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          response.end("<!doctype html><h1>Native POST destination</h1>");
          receiveNativePost({ method: request.method, body, contentType: request.headers["content-type"] });
        });
        return;
      }
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end('<!doctype html><style>html,body{margin:0;background:rgb(17,133,71);color:white;font:32px sans-serif}h1{margin:80px}</style><h1>Actual browser capture</h1>');
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    manager.init({ getWindowByInstanceId: () => window,
      appendDesktopLog: message => process.stdout.write(`[capture] ${message}\n`) });
    try {
      await window.loadURL("data:text/html,<h1>MiniCode capture host</h1>");
      const url = `http://127.0.0.1:${server.address().port}/`;
      await manager.executeControlCommand({ action: "navigate", conversation_id: "capture-owner", url, window_instance_id: "fixture-window" }, {
        requestPresentation: true,
        navigationAuthorization: { kind: "owned_preview", url, conversation_id: "capture-owner" },
      });
      process.stdout.write("[capture] owned page navigation complete\n");
      const target = manager.listTargets("capture-owner", "fixture-window")[0];
      const view = window.contentView.children.find((child) => child.webContents?.id !== window.webContents.id);
      const metrics = await view.webContents.executeJavaScript("({width:innerWidth,height:innerHeight})");
      const host = window.getContentBounds();
      assert.deepEqual(view.getBounds(), { x: 0, y: 0, width: host.width, height: host.height });
      // Native DIP-to-pixel rounding may move CSS dimensions by one pixel.
      assert.ok(Math.abs(metrics.width - host.width) <= 1);
      assert.ok(Math.abs(metrics.height - host.height) <= 1);
      assert.equal(view.getVisible(), false);
      assert.equal(window.isVisible(), false);
      const interrupted = new AbortController();
      const hiddenCapture = manager.executeControlCommand({ action: "screenshot", target_id: target.id,
        conversation_id: "capture-owner", window_instance_id: "fixture-window" }, { signal: interrupted.signal });
      const cancelled = assert.rejects(hiddenCapture, /test cancellation/);
      interrupted.abort(new Error("test cancellation"));
      await cancelled;
      process.stdout.write("[capture] hidden screenshot waiter cancelled\n");

      // This is the native presentation performed by BrowserPanel. The host
      // stays unfocused and only a narrow edge lies inside the desktop.
      window.showInactive();
      manager.activate(target.id, "capture-owner", "fixture-window");
      assert.equal(view.getVisible(), false);
      const resultPromise = manager.executeControlCommand({ action: "screenshot", target_id: target.id,
        conversation_id: "capture-owner", window_instance_id: "fixture-window" });
      manager.setBounds({ id: target.id, conversation_id: "capture-owner", x: 0, y: 0, width: 900, height: 600, window_instance_id: "fixture-window" });
      process.stdout.write("[capture] owner activated and native viewport presented\n");
      const result = await resultPromise;
      const buffer = Buffer.from(result.data, "base64");
      const image = nativeImage.createFromBuffer(buffer);
      assert.equal(image.isEmpty(), false);
      assert.ok(buffer.length > 1000);
      assert.ok(result.width >= 900 && result.height >= 600);
      const pixel = image.toBitmap().subarray(0, 3);
      // The native compositor's color conversion on macOS can round a
      // channel by one level. Keep this a check of the actual page color.
      const expectedPixel = [71, 133, 17];
      assert.ok(expectedPixel.every((channel, index) => Math.abs(pixel[index] - channel) <= 1),
        `Unexpected page color (BGR): ${Array.from(pixel)}`);
      assert.equal(view.webContents.getURL(), url);
      assert.equal(manager.listTargets("capture-owner", "fixture-window").length, 1);
      process.stdout.write(`Real same-page compositor capture ${result.width}x${result.height}, ${buffer.length} bytes; hidden wait cancellation and ownership passed.\n`);
      let originalChild;
      app.once("web-contents-created", (_event, contents) => {
        originalChild = contents;
        process.stdout.write(`[capture] Chromium created original child WebContents ${contents.id}\n`);
        contents.on("did-start-navigation", ({ url: destination, isMainFrame }) => {
          if (isMainFrame) process.stdout.write(`[capture] original child ${contents.id} navigating ${destination}\n`);
        });
        contents.on("did-fail-load", (_event, code, description, destination, isMainFrame) => {
          if (isMainFrame) process.stderr.write(`[capture] original child ${contents.id} load ${code} ${description} ${destination}\n`);
        });
        contents.on("preload-error", (_event, preloadPath, error) => {
          process.stderr.write(`[capture] original child ${contents.id} preload ${preloadPath}: ${error.stack || error}\n`);
        });
        contents.on("console-message", ({ message }) => {
          process.stdout.write(`[capture] original child ${contents.id} console ${message}\n`);
        });
        contents.on("before-mouse-event", (_event, input) => {
          process.stdout.write(`[capture] original child ${contents.id} native ${input.type} ${input.button} ${input.x},${input.y}\n`);
        });
      });
      // Preserve the unfocused narrow-edge capture above, then present this
      // original page before the native input that authorizes its popup.
      window.setPosition(area.x, area.y); window.show();
      const postButton = await view.webContents.executeJavaScript(`(() => {
        const form = document.createElement('form'); form.action = '/native-post'; form.method = 'POST'; form.target = '_blank'; form.rel = 'opener';
        const input = document.createElement('input'); input.name = 'original'; input.value = 'native value'; form.append(input);
        const button = document.createElement('button'); button.type = 'submit'; button.textContent = 'Submit original native POST';
        button.style = 'position:fixed;left:12px;top:12px;width:300px;height:40px;z-index:10'; form.append(button);
        window.originalNativePostInput = {};
        button.addEventListener('mousedown', event => { window.originalNativePostInput.mouseDownTrusted = event.isTrusted; });
        form.addEventListener('submit', event => { window.originalNativePostInput.submitTrusted = event.isTrusted; });
        document.body.append(form);
        const rect = button.getBoundingClientRect(); return { x: Math.round(rect.x + 30), y: Math.round(rect.y + 15) };
      })()`);
      await manager.executeControlCommand({ action: "screenshot", target_id: target.id,
        conversation_id: "capture-owner", window_instance_id: "fixture-window" });
      await focusForNativeInput(view.webContents, "original parent POST");
      process.stdout.write("[capture] submitting original POST form through its native button\n");
      view.webContents.sendInputEvent({ type: "mouseDown", ...postButton, button: "left", clickCount: 1 });
      view.webContents.sendInputEvent({ type: "mouseUp", ...postButton, button: "left", clickCount: 1 });
      assert.deepEqual(await nativePost, { method: "POST", body: "original=native+value", contentType: "application/x-www-form-urlencoded" });
      assert.deepEqual(await view.webContents.executeJavaScript("window.originalNativePostInput"),
        { mouseDownTrusted: true, submitTrusted: true });
      const child = window.contentView.children.find(candidate => candidate !== view && candidate.webContents?.id !== window.webContents.id);
      assert.equal(child.webContents, originalChild);
      if (child.webContents.isLoading()) await new Promise(resolve => child.webContents.once("did-finish-load", resolve));
      assert.equal(await child.webContents.executeJavaScript("window.opener !== null"), true);
      const childPreferences = child.webContents.getLastWebPreferences();
      assert.equal(childPreferences.nodeIntegration, false); assert.equal(childPreferences.contextIsolation, true);
      assert.equal(childPreferences.sandbox, true);
      process.stdout.write(`[capture] original child configured native preload ${JSON.stringify(child.webContents._getPreloadScript())}\n`);
      assert.equal(child.webContents.getURL(), new URL("/native-post", url).href);
      assert.equal(manager.listTargets("capture-owner", "fixture-window").length, 2);
      assert.equal(manager.listTargets("another-owner", "fixture-window").length, 0);
      process.stdout.write("[capture] native child POST body, original opener and conversation owner preserved\n");
      const childTarget = manager.listTargets("capture-owner", "fixture-window").find(item => item.url === new URL("/native-post", url).href);
      process.stdout.write("[capture] presenting the original child for native preload input\n");
      manager.activate(childTarget.id, "capture-owner", "fixture-window");
      manager.setBounds({ id: childTarget.id, conversation_id: "capture-owner", x: 0, y: 0, width: 900, height: 600, window_instance_id: "fixture-window" });
      const preloadLinkUrl = new URL("/native-preload-link", url).href;
      const preloadLink = await child.webContents.executeJavaScript(`(() => {
        const link = document.createElement('a'); link.href = ${JSON.stringify(preloadLinkUrl)}; link.textContent = 'Original preload link';
        link.style = 'position:fixed;left:12px;top:72px;width:240px;height:36px;display:block;z-index:20'; document.body.append(link);
        for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'auxclick']) {
          document.addEventListener(type, event => {
            const anchor = event.composedPath().find(node => node instanceof HTMLAnchorElement);
            console.info('original native DOM input ' + JSON.stringify({ type: event.type, trusted: event.isTrusted,
              button: event.button, buttons: event.buttons, ctrlKey: event.ctrlKey, metaKey: event.metaKey,
              target: event.target.nodeName, anchor: anchor?.href }));
          }, true);
        }
        const rect = link.getBoundingClientRect();
        const point = { x: Math.round(rect.x + 30), y: Math.round(rect.y + 15) };
        console.info('original native DOM hit ' + JSON.stringify({ point, href: document.elementFromPoint(point.x, point.y)?.closest('a')?.href }));
        return point;
      })()`);
      process.stdout.write(`[capture] original child link prepared at ${preloadLink.x},${preloadLink.y}\n`);
      await manager.executeControlCommand({ action: "screenshot", target_id: childTarget.id,
        conversation_id: "capture-owner", window_instance_id: "fixture-window" });
      process.stdout.write("[capture] original child link reached its presented compositor frame\n");
      const originalPreloadClick = new Promise(resolve => ipcMain.once("minicode:browserLink:click", (event, request) => {
        const accepted = manager.handleLinkClick(event, request);
        event.returnValue = accepted;
        resolve({ senderId: event.sender.id, sameFrame: event.senderFrame === child.webContents.mainFrame, request, accepted });
      }));
      await focusForNativeInput(child.webContents, "original child modifier click");
      process.stdout.write("[capture] original child and its native window focused; submitting modifier input\n");
      const modifiers = [process.platform === "darwin" ? "meta" : "control"];
      child.webContents.sendInputEvent({ type: "mouseDown", ...preloadLink, button: "left", clickCount: 1, modifiers });
      child.webContents.sendInputEvent({ type: "mouseUp", ...preloadLink, button: "left", clickCount: 1, modifiers });
      const preloadFact = await originalPreloadClick;
      assert.equal(preloadFact.senderId, child.webContents.id); assert.equal(preloadFact.sameFrame, true); assert.equal(preloadFact.accepted, true);
      assert.equal(preloadFact.request.documentUrl, new URL("/native-post", url).href); assert.equal(preloadFact.request.url, preloadLinkUrl);
      assert.equal(child.webContents.getURL(), new URL("/native-post", url).href);
      assert.ok(browserEvents.some(event => event.type === "external-link-request" && event.id === childTarget.id
        && event.conversationId === "capture-owner" && event.requestedUrl === preloadLinkUrl));
      process.stdout.write("[capture] original sandboxed child preload consumed the native modifier click through its existing owner/frame IPC\n");

      manager.activate(target.id, "capture-owner", "fixture-window");
      const backgroundUrl = new URL("/native-background", url).href;
      const backgroundLink = await view.webContents.executeJavaScript(`(() => {
        const link = document.createElement('a'); link.href = ${JSON.stringify(backgroundUrl)}; link.textContent = 'Original background link';
        link.style = 'position:fixed;left:12px;top:72px;width:240px;height:36px;display:block;z-index:20'; document.body.append(link);
        const rect = link.getBoundingClientRect(); return { x: Math.round(rect.x + 30), y: Math.round(rect.y + 15) };
      })()`);
      await manager.executeControlCommand({ action: "screenshot", target_id: target.id,
        conversation_id: "capture-owner", window_instance_id: "fixture-window" });
      const backgroundCreated = new Promise(resolve => app.once("web-contents-created", (_event, contents) => {
        const loaded = new Promise(done => contents.once("did-finish-load", done));
        resolve({ contents, loaded });
      }));
      process.stdout.write("[capture] middle-clicking the original page link for native OpenURLFromTab\n");
      await focusForNativeInput(view.webContents, "original page middle click");
      view.webContents.sendInputEvent({ type: "mouseDown", ...backgroundLink, button: "middle", clickCount: 1 });
      view.webContents.sendInputEvent({ type: "mouseUp", ...backgroundLink, button: "middle", clickCount: 1 });
      const [backgroundRequest, background] = await Promise.all([nativeBackground, backgroundCreated]);
      await background.loaded;
      assert.deepEqual(backgroundRequest, { method: "GET", referrer: url });
      // Chromium can navigate its original WebContents directly. Count real
      // requests, whether createWindow adopts it or explicitly loads a view.
      assert.deepEqual(nativeBackgroundRequests, [{ method: "GET", referrer: url }]);
      assert.equal(await background.contents.executeJavaScript("window.opener === null"), true);
      assert.equal(background.contents.getURL(), backgroundUrl);
      const backgroundTarget = manager.listTargets("capture-owner", "fixture-window").find(item => item.url === backgroundUrl);
      const backgroundEvent = browserEvents.find(event => event.type === "page" && event.id === backgroundTarget.id);
      assert.equal(backgroundEvent.active, false); assert.equal(backgroundEvent.insertToRightOfTabId, target.id);
      assert.equal(manager.listTargets("capture-owner", "fixture-window").find(item => item.active).id, target.id);
      assert.equal(view.getVisible(), true); assert.equal(background.contents.getOwnerBrowserWindow(), window);
      assert.equal(manager.listTargets("another-owner", "fixture-window").length, 0);
      process.stdout.write("[capture] native background request loaded once with original referrer, no invented opener and original active page\n");
      const downloadDirectory = path.join(app.getPath("userData"), "owned-downloads");
      fs.mkdirSync(downloadDirectory);
      manager.setBrowserSettings({ downloadDirectory, promptForDownloadLocation: true });
      let agentControl = { id: "capture-native-agent-owner", turnId: "capture-native-turn" };
      const executeAgent = (payload, control) => manager.executeControlCommand(payload, { ...control,
        browserCapture: manager.captureControlRequest(payload, control) });
      const downloadUrl = new URL("/agent-download", url).href;
      await executeAgent({ action: "allow_download", target_id: target.id, conversation_id: "capture-owner",
        window_instance_id: "fixture-window", url: downloadUrl }, { agentControl });
      const downloadDone = new Promise((resolve, reject) => view.webContents.session.once("will-download", (event, item, contents) => {
        if (event.defaultPrevented) { reject(new Error("The exact native download URL was not admitted")); return; }
        assert.equal(contents, view.webContents);
        item.once("done", (_done, state) => resolve({ item, state }));
      }));
      process.stdout.write("[capture] exact native HTTP download authorized; starting original anchor\n");
      const [, downloaded] = await Promise.all([executeAgent({ action: "evaluate", target_id: target.id, conversation_id: "capture-owner", window_instance_id: "fixture-window",
        expression: `(() => { const link=document.createElement('a'); link.href=${JSON.stringify(downloadUrl)}; link.download='original-download.txt'; document.body.append(link); link.click(); return true; })()` }, { agentControl }), downloadDone]);
      assert.equal(downloaded.state, "completed");
      assert.equal(fs.readFileSync(downloaded.item.getSavePath(), "utf8"), "original native download bytes");
      const ownedDownloads = await manager.executeControlCommand({ action: "list_downloads", conversation_id: "capture-owner", window_instance_id: "fixture-window" });
      assert.equal(ownedDownloads.value.length, 1); assert.equal(ownedDownloads.value[0].isUserInitiated, false);
      assert.equal(ownedDownloads.value[0].path, downloaded.item.getSavePath());
      process.stdout.write("[capture] original native DownloadItem completed with exact URL permission, bytes, save path and owner\n");
      await executeAgent({ action: "set_blob_download_origin", target_id: target.id, conversation_id: "capture-owner",
        window_instance_id: "fixture-window", origin: new URL(url).origin }, { agentControl });
      const blobDone = new Promise((resolve, reject) => view.webContents.session.once("will-download", (event, item) => {
        if (event.defaultPrevented) { reject(new Error("The original main-frame blob event did not admit the native download")); return; }
        item.once("done", (_done, state) => resolve({ item, state }));
      }));
      process.stdout.write("[capture] original main-frame blob origin authorized; starting dynamic blob anchor\n");
      const [, blob] = await Promise.all([executeAgent({ action: "evaluate", target_id: target.id, conversation_id: "capture-owner", window_instance_id: "fixture-window",
        expression: "(() => { const link=document.createElement('a'); link.href=URL.createObjectURL(new Blob(['original main-frame blob bytes'],{type:'text/plain'})); link.download='original-blob.txt'; document.body.append(link); link.click(); return true; })()" }, { agentControl }), blobDone]);
      assert.equal(blob.state, "completed"); assert.equal(fs.readFileSync(blob.item.getSavePath(), "utf8"), "original main-frame blob bytes");
      assert.equal(manager.releaseAgentControl({ conversation_id: "capture-owner", window_instance_id: "fixture-window", control: agentControl }), 1);
      assert.equal(view.webContents.debugger.isAttached(), false);
      process.stdout.write("[capture] original main-frame Page.downloadWillBegin produced and consumed the dynamic blob permission\n");
      agentControl = { id: "capture-native-stream-owner", turnId: "capture-native-stream-turn" };
      const streamUrl = new URL("/stream-download", url).href;
      await executeAgent({ action: "allow_download", target_id: target.id, conversation_id: "capture-owner",
        window_instance_id: "fixture-window", url: streamUrl }, { agentControl });
      const streamStarted = new Promise((resolve, reject) => view.webContents.session.once("will-download", (event, item, contents) => {
        if (event.defaultPrevented) { reject(new Error("The original streaming download was not admitted")); return; }
        assert.equal(contents, view.webContents);
        const record = manager.listDownloads().find(record => record.url === streamUrl);
        const done = new Promise(finish => item.once("done", (_event, state) => finish(state)));
        resolve({ item, record, done });
      }));
      console.log("[capture] authorized controlled HTTP stream; waiting for its original DownloadItem");
      const streamLaunch = executeAgent({ action: "evaluate", target_id: target.id,
        conversation_id: "capture-owner", window_instance_id: "fixture-window",
        expression: `(() => { const link=document.createElement('a'); link.href=${JSON.stringify(streamUrl)}; link.download='original-stream.bin'; document.body.append(link); link.click(); return true; })()` }, { agentControl });
      const stream = await streamStarted;
      await streamLaunch;
      console.log("[capture] received the original streaming DownloadItem; requesting native pause");
      assert.ok(stream.item.getReceivedBytes() < streamBytes.length);
      await manager.runDownloadAction({ action: "pause", id: stream.record.id });
      assert.equal(stream.item.isPaused(), true);
      const paused = manager.listDownloads().find(record => record.id === stream.record.id);
      assert.equal(paused.state, "paused"); assert.equal(paused.canResume, true);
      assert.equal(manager.getActiveDownloadIds().includes(stream.record.id), true);
      const blockedUpdate = buildUpdatePreflight({ activeDownloadIds: manager.getActiveDownloadIds() });
      const downloadCheck = blockedUpdate.checks.find(check => check.code === "download.active");
      assert.equal(downloadCheck.severity, "blocking"); assert.ok(downloadCheck.details.ids.includes(stream.record.id));
      console.log("[capture] native pause and the active-download update blocker verified; requesting native resume");
      await manager.runDownloadAction({ action: "resume", id: stream.record.id });
      assert.equal(stream.item.isPaused(), false);
      streamReleased = true;
      for (const response of streamResponses) response.end(streamBytes.subarray(64 * 1024));
      assert.equal(await stream.done, "completed");
      assert.deepEqual(fs.readFileSync(stream.item.getSavePath()), streamBytes);
      const completedStream = manager.listDownloads().find(record => record.id === stream.record.id);
      assert.equal(completedStream.state, "completed"); assert.equal(completedStream.path, stream.item.getSavePath());
      assert.equal(manager.getActiveDownloadIds().includes(stream.record.id), false);
      assert.ok(buildUpdatePreflight({ activeDownloadIds: manager.getActiveDownloadIds() }).checks.some(check => check.code === "download.clear" && check.severity === "pass"));
      assert.equal(manager.releaseAgentControl({ conversation_id: "capture-owner", window_instance_id: "fixture-window", control: agentControl }), 1);
      console.log("[capture] original native DownloadItem paused, blocked update restart, resumed with exact bytes and released the restart blocker on completion");

      manager.close({ id: target.id, conversation_id: "capture-owner", window_instance_id: "fixture-window" });
      assert.equal(child.webContents.isDestroyed(), false); assert.equal(background.contents.isDestroyed(), false);
      assert.equal(await child.webContents.executeJavaScript("document.querySelector('h1').textContent"), "Native POST destination");
      assert.equal(manager.listTargets("capture-owner", "fixture-window").length, 2);
      process.stdout.write("[capture] adopted and browser-created tabs outlived closure of their original source tab\n");
      manager.disposeAll(); window.destroy(); server.close(); app.exit(0);
    } catch (error) {
      process.stderr.write(`${error.stack || error}\n`);
      manager.disposeAll(); window.destroy(); server.close(); app.exit(1);
    }
  });
} else {
  const { test } = require("node:test");
  const { spawn } = require("node:child_process");
  const { once } = require("node:events");
  async function waitForClose(closed, milliseconds) {
    let timer;
    try {
      return await Promise.race([
        closed,
        new Promise(resolve => { timer = setTimeout(() => resolve({ timedOut: true }), milliseconds); }),
      ]);
    } finally { clearTimeout(timer); }
  }
  test("agent browser captures the same presented page's real compositor frame", { timeout: 25000 }, async () => {
    const tempRoot = path.resolve(os.tmpdir());
    const prefix = "minicode-browser-capture-e2e-";
    const profile = fs.mkdtempSync(path.join(tempRoot, prefix));
    const env = { ...process.env, MINICODE_BROWSER_CAPTURE_TEST_CHILD: "1", MINICODE_BROWSER_CAPTURE_TEST_PROFILE: profile };
    delete env.ELECTRON_RUN_AS_NODE;
    const args = process.platform === "win32" ? [] : ["--no-sandbox", "--disable-gpu"];
    const child = spawn(require("electron"), [...args, ...isolatedElectronArgs(__filename, profile)], { cwd: desktopRoot, env, windowsHide: true });
    const closed = once(child, "close").then(([code, signal]) => ({ code, signal, timedOut: false }));
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; process.stdout.write(chunk); });
    child.stderr.on("data", (chunk) => { output += chunk; process.stderr.write(chunk); });
    let timeout;
    let exit;
    let passed = false;
    try {
      exit = await Promise.race([closed, new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Electron browser capture timed out after 20000ms")), 20000);
      })]);
      assert.equal(exit.code, 0, output);
      assert.equal(exit.signal, null, output);
      passed = true;
    } catch (error) {
      process.stderr.write(`${error.stack || error}\n`);
      throw error;
    } finally {
      clearTimeout(timeout);
      if (!exit) {
        child.kill("SIGTERM");
        exit = await waitForClose(closed, 1000);
        if (exit.timedOut) {
          child.kill("SIGKILL");
          exit = await waitForClose(closed, 1000);
        }
      }
      if (!passed) process.stderr.write(`[capture] failed profile retained: ${profile}\n`);
      assert.equal(exit.timedOut, false,
        `Owned Electron process or its stdio are still open; profile retained: ${profile}`);
      if (passed) {
        assert.equal(path.dirname(path.resolve(profile)), tempRoot);
        assert.ok(path.basename(profile).startsWith(prefix));
        fs.rmSync(profile, { recursive: true, force: true });
      }
    }
  });
}
