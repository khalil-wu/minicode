"use strict";

const path = require("node:path");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const {
  MCP_ANNOTATION_BINDING_NAME,
  SITE_AUTH_WINDOW_MS,
  buildMcpAnnotationRuntimeScript,
} = require("./mcp-annotation-runtime");

const MCP_APP_SCHEME = "minicode-mcp-host";
const MCP_APP_PARTITION = "persist:minicode-mcp-apps";
const VISUALIZATION_SCHEME = "minicode-visualization";
const VISUALIZATION_GUEST_CHANNEL = "minicode:visualization:guest-init";
const VISUALIZATION_HOST_CHANNEL = "minicode:visualization:host-init";
const REQUIRED_PORTS = ["navigate", "notifyMcpAppsHostContext", "notifyMcpAppsToolCancelled",
  "notifyMcpAppsToolInput", "notifyMcpAppsToolResult", "requestMcpAppsResourceTeardown",
  "runWidgetCode", "setAdditionalGlobals", "setSafeArea", "setTheme", "setWidgetData", "setWidgetView"];
const ALLOWED_PORTS = new Set([...REQUIRED_PORTS, "applyAutofillCandidate", "getCurrentPath",
  "notifyMcpAppsMcpNotification", "prepareEnvironment", "runUserCode", "screenshot", "stop"]);
const VISUALIZATION_RESOURCES = ["blob:", "data:", "https://persistent.oaistatic.com/plugins/visualize/",
  "https://cdnjs.cloudflare.com", "https://cdn.jsdelivr.net", "https://esm.sh", "https://fonts.bunny.net",
  "https://fonts.googleapis.com", "https://fonts.gstatic.com", "https://unpkg.com"].join(" ");
const VISUALIZATION_PARENT_CSP = ["default-src 'none'", "base-uri 'none'", "object-src 'none'", "form-action 'none'",
  `script-src 'self' 'unsafe-inline' 'unsafe-eval' ${VISUALIZATION_RESOURCES}`,
  `style-src 'unsafe-inline' ${VISUALIZATION_RESOURCES}`, `img-src ${VISUALIZATION_RESOURCES}`,
  `font-src ${VISUALIZATION_RESOURCES}`, `media-src ${VISUALIZATION_RESOURCES}`,
  "frame-src about: blob:", "connect-src blob: data:", "worker-src blob:"].join("; ");

function registerSandboxSchemes(protocol) {
  protocol.registerSchemesAsPrivileged([MCP_APP_SCHEME, VISUALIZATION_SCHEME].map(scheme => ({
    scheme, privileges: { standard: true, secure: true, supportFetchAPI: true },
  })));
}

const originOf = url => `${url.protocol}//${url.host}`;
const safeParseUrl = value => {
  if (typeof value !== "string" || !value) return null;
  try { return new URL(value); } catch { return null; }
};
const sameDocument = (left, right) => {
  const a = safeParseUrl(left), b = safeParseUrl(right);
  return a !== null && b !== null && a.protocol === b.protocol && a.host === b.host
    && a.pathname === b.pathname && a.search === b.search;
};
const parseViewInstanceId = value => {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
};
const visualizationInitIdFromUrl = value => {
  const url = safeParseUrl(value);
  if (!url || url.protocol !== `${VISUALIZATION_SCHEME}:`) return null;
  const initId = new URLSearchParams(url.hash.replace(/^#/, "")).get("initId");
  return initId && /^[A-Za-z0-9_-]{1,128}$/.test(initId) ? initId : null;
};
const validPortNames = names => Array.isArray(names) && names.every(name => typeof name === "string")
  && new Set(names).size === names.length && REQUIRED_PORTS.every(name => names.includes(name))
  && names.every(name => ALLOWED_PORTS.has(name));

/** Native Nh13.D iterates Unicode code points, not encoded bytes. */
function visualizationScopeHash(value) {
  let hash = 0xcbf29ce484222325n;
  for (const character of value) {
    hash ^= BigInt(character.codePointAt(0));
    hash = BigInt.asUintN(64, 1099511628211n * hash);
  }
  return hash.toString(16).padStart(16, "0").slice(0, 16);
}

/** One registered guest attachment chain owns both kinds, as in native main. */
function createSandboxServices({ session, ipcMain, logger, clock = () => performance.now() }) {
  const surfaces = new Map();
  const owners = new Map();
  const pendingGuests = new Map();
  const guests = new Map();
  const userActivations = new WeakMap();
  const visualizationSessions = new Map();
  const mcpSession = session.fromPartition(MCP_APP_PARTITION);
  const report = (reason, details) => logger(`visualization_sandbox.init_rejected ${JSON.stringify({ reason, ...details })}`);
  const guestSurface = contents => guests.get(contents.id)?.surface;

  mcpSession.setPermissionCheckHandler((contents, permission, origin) => {
    const surface = contents && guestSurface(contents);
    return permission === "mediaKeySystem" && surface?.kind === "mcp"
      && originOf(new URL(origin)) === surface.frameOrigin;
  });
  mcpSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const surface = guestSurface(contents);
    const sameFrame = surface?.kind === "mcp" && details.requestingUrl
      && originOf(new URL(details.requestingUrl)) === surface.frameOrigin;
    let allowed = sameFrame && permission === "mediaKeySystem";
    if (sameFrame && permission === "clipboard-sanitized-write") {
      const activation = userActivations.get(contents);
      userActivations.delete(contents);
      allowed = activation !== undefined && clock() - activation.at <= 5000;
    }
    callback(Boolean(allowed));
  });
  mcpSession.on("will-download", (event, item) => { event.preventDefault(); item.cancel(); });
  mcpSession.webRequest.onBeforeRequest((request, callback) => {
    const url = new URL(request.url);
    const supported = ["http:", "https:", "ws:", "wss:", "data:", "blob:", "about:", `${MCP_APP_SCHEME}:`].includes(url.protocol);
    const surface = guests.get(request.webContentsId)?.surface;
    callback({ cancel: !supported || request.resourceType === "mainFrame"
      && (surface?.kind !== "mcp" || !sameDocument(surface.src, request.url)) });
  });
  mcpSession.protocol.handle(MCP_APP_SCHEME, request => {
    const url = new URL(request.url);
    const surface = surfaces.get(url.pathname.slice(1));
    if (url.hostname !== "view" || surface?.kind !== "mcp") return new Response("MCP App has closed", { status: 410 });
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}iframe{width:100%;height:100%;border:0;display:block}</style></head><body><iframe sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer" allow="fullscreen *; encrypted-media *; clipboard-write *; camera 'none'; microphone 'none'; geolocation 'none'" allowfullscreen src="${surface.frameUrl}"></iframe></body></html>`;
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; frame-src ${surface.frameOrigin}`,
      "Cache-Control": "no-store" } });
  });

  function visualizationSession(partition) {
    if (visualizationSessions.has(partition)) return visualizationSessions.get(partition);
    const isolated = session.fromPartition(partition);
    isolated.setPermissionCheckHandler(() => false);
    isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    isolated.on("will-download", (event, item) => { event.preventDefault(); item.cancel(); });
    isolated.webRequest.onBeforeRequest((request, callback) => {
      const url = new URL(request.url);
      const supported = ["http:", "https:", "ws:", "wss:", "data:", "blob:", "about:", `${VISUALIZATION_SCHEME}:`].includes(url.protocol);
      const surface = guests.get(request.webContentsId)?.surface;
      callback({ cancel: !supported || request.resourceType === "mainFrame"
        && (surface?.kind !== "visualization" || !sameDocument(surface.src, request.url)) });
    });
    isolated.protocol.handle(VISUALIZATION_SCHEME, request => {
      const url = new URL(request.url);
      const surface = [...surfaces.values()].find(entry => entry.kind === "visualization"
        && entry.partition === partition && entry.origin === originOf(url));
      if (!surface) return new Response("Visualization has closed", { status: 410 });
      const files = { "/": "bootstrap.html", "/bootstrap.js": "bootstrap.js", "/widget-runtime.js": "widget-runtime.js" };
      const filename = files[url.pathname];
      if (!filename) return new Response(null, { status: 404 });
      const content = fs.readFileSync(path.join(__dirname, "visualization-sandbox", filename));
      return new Response(content, { headers: {
        "Content-Type": filename.endsWith(".html") ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8",
        // srcdoc inherits this policy. The authored document adds the narrower
        // native ordinary CSP; a self-only parent would block every inline script.
        "Content-Security-Policy": VISUALIZATION_PARENT_CSP,
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        "Permissions-Policy": "camera=(), microphone=(), geolocation=(), clipboard-write=()",
      } });
    });
    visualizationSessions.set(partition, isolated);
    return isolated;
  }

  function prepareMcpApp(ownerId, frameUrl, backendUrl) {
    const url = new URL(frameUrl), backend = new URL(backendUrl);
    if (url.protocol !== "http:" || !/^mcp-app-[a-f0-9]{48}\.localhost$/.test(url.hostname)
      || url.port !== backend.port || !/^\/mcp-app\/frame\/[A-Za-z0-9_-]+$/.test(url.pathname)
      || url.username || url.password || url.search || url.hash) {
      throw new TypeError("MCP App frame must belong to the connected local backend.");
    }
    const id = randomUUID(), src = `${MCP_APP_SCHEME}://view/${id}`;
    surfaces.set(id, { kind: "mcp", id, ownerId, frameUrl: url.href,
      frameOrigin: originOf(url), src, partition: MCP_APP_PARTITION, session: mcpSession });
    return { id, src, partition: MCP_APP_PARTITION };
  }

  function prepareVisualization(ownerId, { sandboxId, initId, scopeId, locale }) {
    if (![sandboxId, initId].every(value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value))) {
      throw new TypeError("Invalid visualization sandbox identity");
    }
    const id = randomUUID();
    const hostname = `codex-inline-visualization-${visualizationScopeHash(scopeId)}`;
    const url = new URL(`${VISUALIZATION_SCHEME}://${hostname}/`);
    url.search = new URLSearchParams({ app: "skybridge", locale, deviceType: "desktop", backgroundMode: "transparent" }).toString();
    url.hash = new URLSearchParams({ initId, sandboxId }).toString();
    const partition = `minicode-visualization-sandbox:${sandboxId}`;
    const surface = { kind: "visualization", id, ownerId, sandboxId, initId, src: url.href,
      origin: originOf(url), partition, session: visualizationSession(partition) };
    surfaces.set(id, surface);
    return { id, sandboxId, initId, src: surface.src, origin: surface.origin, partition };
  }

  const removePending = (sessionObj, target) => {
    const queue = pendingGuests.get(sessionObj);
    if (!queue) return false;
    const index = queue.indexOf(target);
    if (index < 0) return false;
    queue.splice(index, 1);
    clearTimeout(target.timer);
    if (queue.length === 0) pendingGuests.delete(sessionObj);
    return true;
  };

  function release(ownerId, id) {
    const surface = surfaces.get(id);
    if (surface?.ownerId !== ownerId) return;
    surfaces.delete(id);
    const queue = pendingGuests.get(surface.session);
    if (!queue) return;
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].surface === surface) removePending(surface.session, queue[i]);
    }
  }

  function consumeUserGesture(ownerId, { sandboxId, initId }) {
    const bound = [...guests.values()].find(entry => entry.surface.kind === "visualization"
      && entry.owner.id === ownerId && entry.surface.sandboxId === sandboxId && entry.surface.initId === initId);
    if (!bound || !surfaces.has(bound.surface.id)) return false;
    const activation = userActivations.get(bound.guest);
    userActivations.delete(bound.guest);
    return activation !== undefined && activation.sandboxId === sandboxId
      && activation.initId === initId && clock() - activation.at <= 5000;
  }

  function attachOwner(owner) {
    if (owners.has(owner.id)) return;
    owners.set(owner.id, owner);
    const onWillAttachWebview = (event, preferences, parameters) => {
      const surface = [...surfaces.values()].find(entry => entry.ownerId === owner.id
        && entry.src === parameters.src && entry.partition === parameters.partition);
      const viewInstanceId = parseViewInstanceId(parameters.instanceId);
      if (!surface || viewInstanceId === null) {
        if (surface) {
          logger(`sandbox.attach_rejected ${JSON.stringify({ ownerId: owner.id, surfaceId: surface.id, reason: "invalid_view_instance_id" })}`);
        }
        event.preventDefault();
        return;
      }
      const pendingEntry = { viewInstanceId, owner, surface, timer: null };
      pendingEntry.timer = setTimeout(() => {
        if (removePending(surface.session, pendingEntry)) {
          logger(`sandbox.attach_expired ${JSON.stringify({ ownerId: owner.id, surfaceId: surface.id })}`);
        }
      }, 30_000);
      pendingEntry.timer.unref?.();
      const queue = pendingGuests.get(surface.session) ?? [];
      queue.push(pendingEntry);
      pendingGuests.set(surface.session, queue);
      preferences.preload = path.join(__dirname, surface.kind === "mcp" ? "mcp-app-preload.js" : "visualization-preload.js");
      preferences.session = surface.session;
      preferences.partition = surface.partition;
      preferences.contextIsolation = true;
      preferences.nodeIntegration = false;
      preferences.nodeIntegrationInSubFrames = false;
      preferences.sandbox = true;
      preferences.webviewTag = false;
      preferences.webSecurity = true;
      preferences.allowRunningInsecureContent = false;
      preferences.disableDialogs = true;
    };
    const onDidAttachWebview = (_event, guest) => {
      const viewInstanceId = parseViewInstanceId(guest.viewInstanceId);
      const guestUrl = typeof guest.getURL === "function" ? String(guest.getURL() || "") : "";
      const guestInitId = visualizationInitIdFromUrl(guestUrl);
      const queue = pendingGuests.get(guest.session);
      const index = viewInstanceId === null || !queue ? -1 : queue.findIndex(entry => (
        entry.owner === owner
        && entry.owner.id === owner.id
        && entry.viewInstanceId === viewInstanceId
        && surfaces.has(entry.surface.id)
        && (entry.surface.kind === "visualization"
          ? (guestInitId === null || entry.surface.initId === guestInitId) && (!guestUrl || sameDocument(entry.surface.src, guestUrl))
          : !guestUrl || sameDocument(entry.surface.src, guestUrl))
      ));
      const pending = index >= 0 ? queue[index] : null;
      if (pending) removePending(guest.session, pending);
      if (!pending || guests.has(guest.id)) {
        logger(`sandbox.attach_unmatched ${JSON.stringify({ ownerId: owner.id, guestId: guest.id })}`);
        return;
      }
      const { surface } = pending;
      const bound = { owner, guest, surface, initialized: false };
      guests.set(guest.id, bound);
      const recordGesture = () => userActivations.set(guest, {
        at: clock(), sandboxId: surface.sandboxId, initId: surface.initId,
      });
      guest.on("before-mouse-event", (_event, input) => { if (input.type === "mouseDown") recordGesture(); });
      guest.on("before-input-event", (_event, input) => {
        if (input.type === "keyDown" && input.isAutoRepeat !== true && ["Enter", " "].includes(input.key)) recordGesture();
      });
      guest.setWindowOpenHandler(() => ({ action: "deny" }));
      guest.on("will-navigate", (event, target) => { if (!sameDocument(surface.src, event.url ?? target)) event.preventDefault(); });
      guest.on("will-frame-navigate", event => {
        const protocol = safeParseUrl(event.url)?.protocol;
        const allowed = event.isMainFrame ? sameDocument(surface.src, event.url)
          : protocol !== undefined && ["about:", "blob:", "data:", "http:", "https:"].includes(protocol);
        if (!allowed) event.preventDefault();
      });
      guest.on("will-redirect", (event, target) => {
        const url = event.url ?? target;
        const protocol = safeParseUrl(url)?.protocol;
        const allowed = event.isMainFrame ? sameDocument(surface.src, url)
          : protocol !== undefined && ["about:", "blob:", "data:", "http:", "https:"].includes(protocol);
        if (!allowed) event.preventDefault();
      });
      let debuggerAttached = false;
      const attachMcpAnnotationRuntime = () => {
        if (surface.kind !== "mcp" || !guest.debugger || typeof guest.debugger.attach !== "function") return;
        try {
          if (!guest.debugger.isAttached?.()) guest.debugger.attach("1.3");
          debuggerAttached = true;
          const scriptSource = buildMcpAnnotationRuntimeScript();
          void Promise.resolve()
            .then(() => guest.debugger.sendCommand("Runtime.enable"))
            .then(() => guest.debugger.sendCommand("Runtime.addBinding", { name: MCP_ANNOTATION_BINDING_NAME }))
            .then(() => guest.debugger.sendCommand("Page.enable"))
            .then(() => guest.debugger.sendCommand("Page.addScriptToEvaluateOnNewDocument", { source: scriptSource }))
            .then(() => guest.debugger.sendCommand("Runtime.evaluate", { expression: scriptSource, includeCommandLineAPI: false }))
            .catch(() => {});
          guest.debugger.on("message", (_dbgEvent, method, params) => {
            if (method !== "Runtime.bindingCalled" || params?.name !== MCP_ANNOTATION_BINDING_NAME) return;
            let parsed;
            try { parsed = JSON.parse(String(params.payload || "{}")); } catch { return; }
            if (!parsed || typeof parsed !== "object") return;
            const activation = userActivations.get(guest);
            const hostAuthorized = activation !== undefined && clock() - activation.at <= SITE_AUTH_WINDOW_MS;
            if (!owner.isDestroyed?.()) {
              owner.send("minicode:mcpApp:annotationEvent", {
                surfaceId: surface.id,
                hostAuthorized,
                ...parsed,
              });
            }
          });
        } catch {
          debuggerAttached = false;
        }
      };
      attachMcpAnnotationRuntime();
      guest.once("destroyed", () => {
        if (debuggerAttached && guest.debugger?.isAttached?.()) {
          try { guest.debugger.detach(); } catch {}
        }
        guests.delete(guest.id);
        userActivations.delete(guest);
      });
    };
    owner.on("will-attach-webview", onWillAttachWebview);
    owner.on("did-attach-webview", onDidAttachWebview);
    owner.once("destroyed", () => {
      owner.removeListener?.("will-attach-webview", onWillAttachWebview);
      owner.removeListener?.("did-attach-webview", onDidAttachWebview);
      owners.delete(owner.id);
      for (const [id, surface] of surfaces) if (surface.ownerId === owner.id) release(owner.id, id);
    });
  }

  ipcMain.on(VISUALIZATION_GUEST_CHANNEL, (event, message) => {
    const bound = guests.get(event.sender.id);
    if (!bound || bound.surface.kind !== "visualization") { report("unknown_guest", { guestId: event.sender.id }); return; }
    const { surface, owner } = bound;
    const reason = !message || message.type !== "init" ? "invalid_message"
      : bound.initialized ? "already_initialized"
      : !surfaces.has(surface.id) ? "surface_released"
      : message.origin !== surface.origin ? "origin_mismatch"
      : message.initId !== surface.initId ? "init_id_mismatch"
      : !validPortNames(message.portNames) ? "invalid_port_names"
      : event.ports.length !== message.portNames.length + 1 ? "port_count_mismatch"
      : event.senderFrame !== event.sender.mainFrame ? "non_main_frame"
      : owner.isDestroyed() ? "owner_destroyed" : null;
    if (reason !== null) { report(reason, { guestId: event.sender.id, sandboxId: surface.sandboxId }); return; }
    bound.initialized = true;
    owner.postMessage(VISUALIZATION_HOST_CHANNEL, {
      type: "init", sandboxId: surface.sandboxId, initId: surface.initId,
      origin: surface.origin, portNames: message.portNames,
    }, event.ports);
  });

  return {
    attachOwner,
    mcpAppSandbox: { prepare: prepareMcpApp, release,
      clearData: () => mcpSession.clearData({ dataTypes: ["cache", "siteData"] }) },
    visualizations: { prepare: prepareVisualization, release, consumeUserGesture,
      registration: () => ({ messagePorts: true, ordinaryVisualization: true }) },
  };
}

module.exports = { createSandboxServices, registerSandboxSchemes, VISUALIZATION_SCHEME,
  VISUALIZATION_GUEST_CHANNEL, VISUALIZATION_HOST_CHANNEL, REQUIRED_PORTS, visualizationScopeHash };
