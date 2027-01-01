const { contextBridge, ipcRenderer, webFrame, webUtils } = require("electron");

function safeGetPathForFile(file) {
  if (!file || typeof webUtils?.getPathForFile !== "function") return "";
  try {
    const resolved = webUtils.getPathForFile(file);
    return typeof resolved === "string" ? resolved : "";
  } catch {
    return "";
  }
}

// Native host relay, using the same-window target for the packaged file origin.
ipcRenderer.on("minicode:visualization:host-init", (event, message) => {
  window.postMessage(message, "/", event.ports);
});

const DEFAULT_BACKEND_HOST = process.env.MINICODE_BACKEND_HOST || "127.0.0.1";
const DEFAULT_BACKEND_PORT = process.env.MINICODE_BACKEND_PORT || "8000";

function readRuntimeArgument(prefix) {
  const argument = process.argv.find(
    (value) => typeof value === "string" && value.startsWith(prefix),
  );
  return argument ? argument.slice(prefix.length) : "";
}

function readRuntimeConfig() {
  const value = ipcRenderer.sendSync("minicode:runtime:get");
  if (!value || typeof value !== "object") return null;
  if (typeof value.apiBaseUrl !== "string" || typeof value.wsBaseUrl !== "string") return null;
  return value;
}

const mainRuntimeConfig = readRuntimeConfig();
const remoteHostId = readRuntimeArgument("--minicode-remote-host-id=");
if (remoteHostId && mainRuntimeConfig?.remoteHost?.id !== remoteHostId) {
  throw new Error("The selected remote host's runtime binding is unavailable");
}

function readInitialWindowAppearance() {
  const fallback = {
    theme: "dark",
    systemThemeVariant: "dark",
    opaque: false,
    opaqueWindowSurfaceEnabled: false,
    supportsTranslucency: false,
    reducedMotionPreference: false,
    platform: process.platform,
    arch: process.arch || "",
  };
  try {
    const raw = ipcRenderer.sendSync("minicode:window:initialAppearance");
    if (!raw || typeof raw !== "object") return fallback;
    if (raw.theme !== "dark" && raw.theme !== "light") return fallback;
    const systemThemeVariant = raw.systemThemeVariant === "light" || raw.systemThemeVariant === "dark"
      ? raw.systemThemeVariant
      : raw.theme;
    return {
      theme: raw.theme,
      systemThemeVariant,
      opaque: Boolean(raw.opaque),
      opaqueWindowSurfaceEnabled: Boolean(raw.opaqueWindowSurfaceEnabled ?? raw.opaque),
      supportsTranslucency: Boolean(raw.supportsTranslucency),
      reducedMotionPreference: Boolean(raw.reducedMotionPreference),
      platform: typeof raw.platform === "string" && raw.platform ? raw.platform : process.platform,
      arch: typeof raw.arch === "string" ? raw.arch : (process.arch || ""),
    };
  } catch {
    return fallback;
  }
}

let currentInitialAppearance = readInitialWindowAppearance();
let currentSystemThemeVariant = currentInitialAppearance.systemThemeVariant;
const systemThemeVariantListeners = new Set();

function codexOsTag(plat) {
  if (plat === "darwin") return "macos";
  if (plat === "win32") return "windows";
  return "linux";
}

function applyAppearanceToRootElement(root, snapshot) {
  if (!root || !snapshot) return;
  const osTag = codexOsTag(snapshot.platform);
  const reduced = snapshot.reducedMotionPreference ? "true" : "false";
  const opaque = snapshot.opaque ? "true" : "false";
  if (root.dataset && typeof root.dataset === "object") {
    root.dataset.theme = snapshot.theme;
    root.dataset.codexOs = osTag;
    root.dataset.startupReducedMotion = reduced;
    root.dataset.opaqueSurface = opaque;
  } else if (typeof root.setAttribute === "function") {
    root.setAttribute("data-theme", snapshot.theme);
    root.setAttribute("data-codex-os", osTag);
    root.setAttribute("data-startup-reduced-motion", reduced);
    root.setAttribute("data-opaque-surface", opaque);
  }
}

function injectInitialAppearanceAttributes(snapshot) {
  if (typeof document === "undefined" || !document) return;
  if (document.documentElement) {
    applyAppearanceToRootElement(document.documentElement, snapshot);
    return;
  }
  if (typeof MutationObserver === "function") {
    const observer = new MutationObserver(() => {
      if (document.documentElement) {
        applyAppearanceToRootElement(document.documentElement, currentInitialAppearance);
        observer.disconnect();
      }
    });
    try {
      observer.observe(document, { childList: true });
    } catch { /* ignore in synthetic DOM environments */ }
  }
}

injectInitialAppearanceAttributes(currentInitialAppearance);

ipcRenderer.on("minicode:window:systemThemeVariantUpdated", (_event, update) => {
  if (!update || typeof update !== "object") return;
  const nextVariant = update.systemThemeVariant === "light" || update.systemThemeVariant === "dark"
    ? update.systemThemeVariant
    : (update.theme === "light" || update.theme === "dark" ? update.theme : currentSystemThemeVariant);
  const nextTheme = update.theme === "light" || update.theme === "dark" ? update.theme : nextVariant;
  currentSystemThemeVariant = nextVariant;
  currentInitialAppearance = {
    ...currentInitialAppearance,
    theme: nextTheme,
    systemThemeVariant: nextVariant,
    ...(typeof update.opaque === "boolean"
      ? { opaque: update.opaque, opaqueWindowSurfaceEnabled: update.opaque }
      : {}),
    ...(typeof update.supportsTranslucency === "boolean"
      ? { supportsTranslucency: update.supportsTranslucency }
      : {}),
  };
  if (typeof document !== "undefined" && document?.documentElement) {
    applyAppearanceToRootElement(document.documentElement, currentInitialAppearance);
  }
  for (const listener of [...systemThemeVariantListeners]) {
    try { listener(nextVariant, { ...currentInitialAppearance }); } catch { /* ignore */ }
  }
});
const apiBaseUrl =
  mainRuntimeConfig?.apiBaseUrl ||
  readRuntimeArgument("--minicode-api-base-url=") ||
  process.env.MINICODE_API_BASE_URL ||
  `http://${DEFAULT_BACKEND_HOST}:${DEFAULT_BACKEND_PORT}`;
const wsBaseUrl =
  mainRuntimeConfig?.wsBaseUrl ||
  readRuntimeArgument("--minicode-ws-base-url=") ||
  process.env.MINICODE_WS_BASE_URL ||
  `ws://${DEFAULT_BACKEND_HOST}:${DEFAULT_BACKEND_PORT}`;
const runtimeToken =
  mainRuntimeConfig?.runtimeToken ||
  process.env.MINICODE_RUNTIME_TOKEN ||
  "";
let runtimeRevision = Number(mainRuntimeConfig?.revision) || 0;
const currentRuntimeSnapshot = {
  revision: runtimeRevision,
  apiBaseUrl,
  wsBaseUrl,
  runtimeToken,
  remoteHost: mainRuntimeConfig?.remoteHost,
  windowOwnerId: mainRuntimeConfig?.windowOwnerId || readRuntimeArgument("--minicode-window-owner-id="),
  windowInstanceId: mainRuntimeConfig?.windowInstanceId || readRuntimeArgument("--minicode-window-instance-id="),
  windowBindingToken: mainRuntimeConfig?.windowBindingToken || "",
  vscodeWorkbench: mainRuntimeConfig?.vscodeWorkbench,
};
const runtimeUpdatedListeners = new Set();
const updateActivityRendererInstanceId = globalThis.crypto?.randomUUID?.()
  || `renderer-${Date.now()}-${Math.random().toString(36).slice(2)}`;
let updateActivityRevision = 0;
const deliveredDeepLinkIds = new Set();
const MAX_DELIVERED_DEEP_LINK_IDS = 128;

function rememberDeliveredDeepLinkId(id) {
  if (!id) return;
  deliveredDeepLinkIds.add(id);
  if (deliveredDeepLinkIds.size > MAX_DELIVERED_DEEP_LINK_IDS) {
    const oldest = deliveredDeepLinkIds.values().next().value;
    if (oldest !== undefined) deliveredDeepLinkIds.delete(oldest);
  }
}

function dispatchWindowCustomEvent(type, detail) {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  const event = typeof CustomEvent === "function"
    ? new CustomEvent(type, { detail })
    : Object.assign(typeof Event === "function" ? new Event(type) : { type }, { detail });
  window.dispatchEvent(event);
}

async function connectionCommand(action, ...args) {
  const result = await ipcRenderer.invoke(`minicode:connections:${action}`, ...args);
  if (!result.ok) {
    const error = new Error(result.error);
    if (result.code) error.code = result.code;
    if (result.details) error.details = result.details;
    throw error;
  }
  return result.value;
}

const runtimeConfig = {
  apiBaseUrl,
  wsBaseUrl,
  runtimeToken,
  remoteHost: mainRuntimeConfig?.remoteHost,
  windowOwnerId: mainRuntimeConfig?.windowOwnerId || readRuntimeArgument("--minicode-window-owner-id="),
  windowInstanceId: mainRuntimeConfig?.windowInstanceId || readRuntimeArgument("--minicode-window-instance-id="),
  windowBindingToken: mainRuntimeConfig?.windowBindingToken || "",
  initialNavigation: mainRuntimeConfig?.initialNavigation,
  desktop: {
    quickChat: {
      open: () => ipcRenderer.invoke("minicode:quickChat:open"),
      wake: () => ipcRenderer.invoke("minicode:quickChat:wake"),
      hide: () => ipcRenderer.invoke("minicode:quickChat:hide"),
      toggle: () => ipcRenderer.invoke("minicode:quickChat:toggle"),
      getHotkeyState: () => ipcRenderer.invoke("minicode:quickChat:getHotkeyState"),
      setHotkey: hotkey => ipcRenderer.invoke("minicode:quickChat:setHotkey", hotkey),
    },
    appshots: {
      get: () => ipcRenderer.invoke("minicode:appshots:get"),
      setHotkey: hotkey => ipcRenderer.invoke("minicode:appshots:setHotkey", hotkey),
      acceptIntro: () => ipcRenderer.invoke("minicode:appshots:acceptIntro"),
      publishRoute: route => ipcRenderer.invoke("minicode:appshots:publishRoute", route),
      frontmostWindow: () => ipcRenderer.invoke("minicode:appshots:frontmostWindow"),
      capture: async request => {
        const result = await ipcRenderer.invoke("minicode:appshots:capture", request);
        if (result.error) {
          const error = new Error(result.error);
          if (result.abandoned) error.name = "AbortError";
          throw error;
        }
        return result.context;
      },
      cancelCapture: id => ipcRenderer.invoke("minicode:appshots:cancelCapture", id),
      onStateChanged: callback => {
        const listener = (_event, value) => callback(value);
        ipcRenderer.on("minicode:appshots:stateChanged", listener);
        return () => ipcRenderer.removeListener("minicode:appshots:stateChanged", listener);
      },
      onShortcut: callback => {
        const listener = (_event, value) => callback(value);
        ipcRenderer.on("minicode:appshots:shortcut", listener);
        return () => ipcRenderer.removeListener("minicode:appshots:shortcut", listener);
      },
      onCaptureEvent: callback => {
        const listener = (_event, value) => callback(value);
        ipcRenderer.on("minicode:appshots:captureEvent", listener);
        return () => ipcRenderer.removeListener("minicode:appshots:captureEvent", listener);
      },
    },
    regionScreenshot: {
      getHotkeys: () => ipcRenderer.invoke("minicode:screenshot:getHotkeys"),
      setHotkeys: patch => ipcRenderer.invoke("minicode:screenshot:setHotkeys", patch),
      triggerSelection: payload => ipcRenderer.invoke("minicode:screenshot:triggerSelection", payload),
      consumePendingSelection: () => ipcRenderer.invoke("minicode:regionScreenshot:consumePendingSelection"),
      onSelectionShortcut: callback => {
        const listener = (_event, value) => callback(value);
        ipcRenderer.on("minicode:screenshot:selectionShortcut", listener);
        return () => ipcRenderer.removeListener("minicode:screenshot:selectionShortcut", listener);
      },
      onHotkeysChanged: callback => {
        const listener = (_event, value) => callback(value);
        ipcRenderer.on("minicode:screenshot:hotkeysChanged", listener);
        return () => ipcRenderer.removeListener("minicode:screenshot:hotkeysChanged", listener);
      },
    },
    cuaPip: {
      show: payload => ipcRenderer.invoke("minicode:cuaPip:show", payload),
      hide: () => ipcRenderer.invoke("minicode:cuaPip:hide"),
      pushFrame: frame => ipcRenderer.invoke("minicode:cuaPip:pushFrame", frame),
      getState: () => ipcRenderer.invoke("minicode:cuaPip:getState"),
      setHiddenGlobally: hidden => ipcRenderer.invoke("minicode:cuaPip:setHiddenGlobally", Boolean(hidden)),
      setHiddenForChat: (conversationId, hidden = true) => ipcRenderer.invoke("minicode:cuaPip:setHiddenForChat", { conversationId, hidden }),
      togglePosition: () => ipcRenderer.invoke("minicode:cuaPip:togglePosition"),
      onStateChanged: callback => {
        const listener = (_event, value) => callback(value);
        ipcRenderer.on("minicode:cuaPip:stateChanged", listener);
        return () => ipcRenderer.removeListener("minicode:cuaPip:stateChanged", listener);
      },
    },
    realtimeVoice: {
      claim: payload => ipcRenderer.invoke("minicode:realtimeVoice:claim", payload),
      update: payload => ipcRenderer.invoke("minicode:realtimeVoice:update", payload),
      release: payload => ipcRenderer.invoke("minicode:realtimeVoice:release", payload),
      ready: payload => ipcRenderer.invoke("minicode:realtimeVoice:ready", payload),
      reply: payload => ipcRenderer.invoke("minicode:realtimeVoice:reply", payload),
      controlActive: command => ipcRenderer.invoke("minicode:realtimeVoice:controlActive", command),
      toggleMicrophoneMute: () => ipcRenderer.invoke("minicode:realtimeVoice:controlActive", { type: "toggle-microphone-mute" }),
      toggleOutputMute: () => ipcRenderer.invoke("minicode:realtimeVoice:controlActive", { type: "toggle-output-mute" }),
      endCall: () => ipcRenderer.invoke("minicode:realtimeVoice:controlActive", { type: "stop" }),
      setDictationActive: active => ipcRenderer.invoke("minicode:realtimeVoice:setDictationActive", Boolean(active)),
      getState: () => ipcRenderer.invoke("minicode:realtimeVoice:getState"),
      setHotkey: payload => ipcRenderer.invoke("minicode:realtimeVoice:setHotkey", payload),
      getHotkeyState: () => ipcRenderer.invoke("minicode:realtimeVoice:getHotkeyState"),
      onHotkey: callback => {
        const listener = (_event, value) => callback(value);
        ipcRenderer.on("minicode:realtimeVoice:hotkey", listener);
        return () => ipcRenderer.removeListener("minicode:realtimeVoice:hotkey", listener);
      },
      onRequest: callback => {
        const listener = (_event, value) => callback(value);
        ipcRenderer.on("minicode:realtimeVoice:request", listener);
        return () => ipcRenderer.removeListener("minicode:realtimeVoice:request", listener);
      },
      onControl: callback => {
        const listener = (_event, value) => callback(value);
        ipcRenderer.on("minicode:realtimeVoice:control", listener);
        return () => ipcRenderer.removeListener("minicode:realtimeVoice:control", listener);
      },
      onControlState: callback => {
        const listener = (_event, value) => callback(value);
        ipcRenderer.on("minicode:realtimeVoice:controlState", listener);
        return () => ipcRenderer.removeListener("minicode:realtimeVoice:controlState", listener);
      },
    },
    playbackDucking: {
      setActive: active => ipcRenderer.invoke("minicode:playbackDucking:setActive", Boolean(active)),
    },
    help: {
      openAbout: () => ipcRenderer.invoke("minicode:help:openAbout"),
      openTaskManager: () => ipcRenderer.invoke("minicode:help:openTaskManager"),
      getTaskMetrics: () => ipcRenderer.invoke("minicode:help:getTaskMetrics"),
      toggleTrace: () => ipcRenderer.invoke("minicode:help:traceToggle"),
      getTraceState: () => ipcRenderer.invoke("minicode:help:traceGetState"),
      restartRecordStartup: () => ipcRenderer.invoke("minicode:help:restartRecordStartup"),
      onTraceStateChanged: callback => {
        const listener = (_event, value) => callback(value);
        ipcRenderer.on("minicode:trace:stateChanged", listener);
        return () => ipcRenderer.removeListener("minicode:trace:stateChanged", listener);
      },
    },
    dictation: {
      get: () => ipcRenderer.invoke("minicode:dictation:get"),
      getPreferences: () => ipcRenderer.invoke("minicode:dictation:getPreferences"),
      getSetup: () => ipcRenderer.invoke("minicode:dictation:getSetup"),
      openSetup: () => ipcRenderer.invoke("minicode:dictation:openSetup"),
      requestPermission: permission => ipcRenderer.invoke("minicode:dictation:requestPermission", permission),
      enable: () => ipcRenderer.invoke("minicode:dictation:enable"),
      getLocalRuntime: () => ipcRenderer.invoke("minicode:dictation:getLocalRuntime"),
      openProviderSettings: () => ipcRenderer.invoke("minicode:dictation:openProviderSettings"),
      consumeProviderSettings: () => ipcRenderer.invoke("minicode:dictation:consumeProviderSettings"),
      migratePreferences: legacy => ipcRenderer.invoke("minicode:dictation:migratePreferences", legacy),
      configure: patch => ipcRenderer.invoke("minicode:dictation:configure", patch),
      suspend: value => ipcRenderer.invoke("minicode:dictation:suspend", value),
      captureShortcut: value => ipcRenderer.invoke("minicode:dictation:captureShortcut", value),
      started: token => ipcRenderer.invoke("minicode:dictation:started", token),
      insert: (token, text) => ipcRenderer.invoke("minicode:dictation:insert", token, text),
      complete: token => ipcRenderer.invoke("minicode:dictation:complete", token),
      onEvent: callback => {
        const listener = (_event, value) => callback(value);
        ipcRenderer.on("minicode:dictation:event", listener);
        return () => ipcRenderer.removeListener("minicode:dictation:event", listener);
      },
      onState: callback => {
        const listener = (_event, value) => callback(value);
        ipcRenderer.on("minicode:dictation:state", listener);
        return () => ipcRenderer.removeListener("minicode:dictation:state", listener);
      },
      onCapture: callback => {
        const listener = (_event, value) => callback(value);
        ipcRenderer.on("minicode:dictation:capture", listener);
        return () => ipcRenderer.removeListener("minicode:dictation:capture", listener);
      },
    },
    mcpAppSandbox: {
      prepare: (frameUrl, options) => options === undefined
        ? ipcRenderer.invoke("minicode:mcpApp:prepare", frameUrl)
        : ipcRenderer.invoke("minicode:mcpApp:prepare", frameUrl, options),
      release: id => ipcRenderer.invoke("minicode:mcpApp:release", id),
      clearData: () => ipcRenderer.invoke("minicode:mcpApp:clearData"),
      setPermissionDeclarations: (id, declarations) => ipcRenderer.invoke("minicode:mcpApp:setPermissionDeclarations", id, declarations),
      setAnnotationState: (id, state) => ipcRenderer.invoke("minicode:mcpApp:setAnnotationState", id, state),
      getDiagnostics: id => ipcRenderer.invoke("minicode:mcpApp:getDiagnostics", id),
      copyDashboardChart: (identity, bytes) => ipcRenderer.invoke("minicode:mcpApp:copyDashboardChart", identity, bytes),
      onAnnotationEvent: callback => {
        const listener = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:mcpApp:annotationEvent", listener);
        return () => ipcRenderer.removeListener("minicode:mcpApp:annotationEvent", listener);
      },
      onNavigation: callback => {
        const listener = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:sandbox:navigation", listener);
        return () => ipcRenderer.removeListener("minicode:sandbox:navigation", listener);
      },
      onShortcut: callback => {
        const listener = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:sandbox:shortcut", listener);
        return () => ipcRenderer.removeListener("minicode:sandbox:shortcut", listener);
      },
    },
    visualizationSandbox: {
      registration: () => ipcRenderer.invoke("minicode:visualization:registration"),
      prepare: request => ipcRenderer.invoke("minicode:visualization:prepare", request),
      release: id => ipcRenderer.invoke("minicode:visualization:release", id),
      consumeUserGesture: request => ipcRenderer.invoke("minicode:visualization:consume-user-gesture", request),
      getDiagnostics: id => ipcRenderer.invoke("minicode:visualization:getDiagnostics", id),
      setNetworkPolicy: (id, policy) => ipcRenderer.invoke("minicode:visualization:setNetworkPolicy", id, policy),
      setLifecycle: (id, state) => ipcRenderer.invoke("minicode:visualization:setLifecycle", id, state),
      find: (id, text, options) => ipcRenderer.invoke("minicode:visualization:find", id, text, options),
      stopFind: (id, action) => ipcRenderer.invoke("minicode:visualization:stopFind", id, action),
    },
    browserPersonalData: {
      listPasswords: () => ipcRenderer.invoke("minicode:browserPersonalData:listPasswords"),
      getPassword: request => ipcRenderer.invoke("minicode:browserPersonalData:getPassword", request),
      savePassword: request => ipcRenderer.invoke("minicode:browserPersonalData:savePassword", request),
      removePassword: request => ipcRenderer.invoke("minicode:browserPersonalData:removePassword", request),
      undoRemovePassword: request => ipcRenderer.invoke("minicode:browserPersonalData:undoRemovePassword", request),
      listContacts: () => ipcRenderer.invoke("minicode:browserPersonalData:listContacts"),
      getContactSettings: () => ipcRenderer.invoke("minicode:browserPersonalData:listContacts", { includeSettings: true }),
      saveContact: request => ipcRenderer.invoke("minicode:browserPersonalData:saveContact", request),
      removeContact: request => ipcRenderer.invoke("minicode:browserPersonalData:removeContact", request),
      setAutofillSettings: patch => ipcRenderer.invoke("minicode:browserPersonalData:setAutofillSettings", patch),
    },
    connections: {
      list: () => connectionCommand("list"),
      discover: (kind) => connectionCommand("discover", kind),
      save: (connection) => connectionCommand("save", connection),
      saveMany: (connections) => connectionCommand("saveMany", connections),
      remove: (id) => connectionCommand("remove", id),
      connect: (id) => connectionCommand("connect", id),
      disconnect: (id) => connectionCommand("disconnect", id),
      open: (id) => connectionCommand("open", id),
      logout: (id, options) => connectionCommand("logout", id, options),
      authStatus: (id) => connectionCommand("authStatus", id),
      validatePath: (id, remotePath) => connectionCommand("validatePath", id, remotePath),
      onChanged: (callback) => {
        const handler = (_event, connections) => callback(connections);
        ipcRenderer.on("minicode:connections:changed", handler);
        return () => ipcRenderer.removeListener("minicode:connections:changed", handler);
      },
    },
    taskPresence: {
      update: snapshot => ipcRenderer.invoke("minicode:taskPresence:update", snapshot),
      updateThreadTitle: (conversationId, title) => ipcRenderer.invoke("minicode:taskPresence:updateThreadTitle", conversationId, title),
      clear: () => ipcRenderer.invoke("minicode:taskPresence:clear"),
    },
    power: {
      setDisplaySleepBlock: active => ipcRenderer.invoke("minicode:power:setDisplaySleepBlock", Boolean(active)),
      setDisplaySleepBlocked: active => ipcRenderer.invoke("minicode:power:setDisplaySleepBlock", Boolean(active)),
      onPowerEvent: callback => {
        const listener = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:power:event", listener);
        return () => ipcRenderer.removeListener("minicode:power:event", listener);
      },
    },
    startup: {
      onProgress: callback => {
        const listener = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:startup:progress", listener);
        return () => ipcRenderer.removeListener("minicode:startup:progress", listener);
      },
      finishStartupScreen: () => ipcRenderer.invoke("minicode:startup:dismissed"),
    },
    getInitialWindowAppearance: () => ({ ...currentInitialAppearance }),
    getSystemThemeVariant: () => currentSystemThemeVariant,
    subscribeToSystemThemeVariant: (callback) => {
      systemThemeVariantListeners.add(callback);
      return () => systemThemeVariantListeners.delete(callback);
    },
    getDesktopUserAgent: () => (
      typeof navigator !== "undefined" && typeof navigator.userAgent === "string" && navigator.userAgent
        ? navigator.userAgent
        : `MiniCodeDesktop/${process.platform}-${process.arch || ""}`
    ),
    isIntelMacBuild: () => process.platform === "darwin" && process.arch === "x64",
    getInitialSidebarBootstrap: () => ipcRenderer.sendSync("minicode:sidebar:bootstrap"),
    sidebar: {
      getInitialBootstrap: () => ipcRenderer.sendSync("minicode:sidebar:bootstrap"),
    },
    readGuidedDiagnosticsStatus: () => ipcRenderer.invoke("minicode:diagnostics:status"),
    threadReadState: {
      read: expectedGeneration => ipcRenderer.invoke("minicode:threadReadState:read", expectedGeneration),
      set: (threadId, hasUnreadTurn) => ipcRenderer.invoke("minicode:threadReadState:set", threadId, hasUnreadTurn),
      markRead: (threadIds, expectedGeneration) => ipcRenderer.invoke("minicode:threadReadState:markRead", threadIds, expectedGeneration),
      readClearConfirmation: () => ipcRenderer.invoke("minicode:threadReadState:readClearConfirmation"),
      setClearConfirmation: (value, expectedGeneration) => ipcRenderer.invoke("minicode:threadReadState:setClearConfirmation", value, expectedGeneration),
      onEvent: callback => {
        const listener = (_event, value) => callback(value);
        ipcRenderer.on("minicode:threadReadState:event", listener);
        if (ipcRenderer.listenerCount("minicode:threadReadState:event") === 1) void ipcRenderer.invoke("minicode:threadReadState:subscribe").catch(() => callback({ type: "unavailable" }));
        return () => {
          ipcRenderer.removeListener("minicode:threadReadState:event", listener);
          if (ipcRenderer.listenerCount("minicode:threadReadState:event") === 0) void ipcRenderer.invoke("minicode:threadReadState:unsubscribe").catch(() => {});
        };
      },
    },
    threadCatalog: {
      upsert: payload => ipcRenderer.invoke("minicode:threadCatalog:upsert", payload),
      remove: payload => ipcRenderer.invoke("minicode:threadCatalog:remove", payload),
      list: options => ipcRenderer.invoke("minicode:threadCatalog:list", options),
    },
    chatSearch: {
      query: payload => ipcRenderer.invoke("minicode:chatSearch:query", payload),
      onChunk: (callback) => {
        if (typeof callback !== "function") return () => {};
        const listener = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:chatSearch:chunk", listener);
        return () => ipcRenderer.removeListener?.("minicode:chatSearch:chunk", listener);
      },
    },
    preferences: {
      getStartupStatus: () => ipcRenderer.invoke("minicode:preferences:getStartupStatus"),
      openStartupSettings: () => ipcRenderer.invoke("minicode:preferences:openStartupSettings"),
      getOpenSourceLicenses: (options) => (
        options === undefined
          ? ipcRenderer.invoke("minicode:preferences:getOpenSourceLicenses")
          : ipcRenderer.invoke("minicode:preferences:getOpenSourceLicenses", options)
      ),
      pickNotificationSound: title => ipcRenderer.invoke("minicode:preferences:pickNotificationSound", title),
      importNotificationSound: payload => ipcRenderer.invoke("minicode:preferences:importNotificationSound", payload),
      previewNotificationSound: sound => ipcRenderer.invoke("minicode:preferences:previewNotificationSound", sound),
      chooseTaskDirectory: () => ipcRenderer.invoke("minicode:preferences:chooseTaskDirectory"),
      get: () => ipcRenderer.invoke("minicode:preferences:get"),
      initializeSidebarWidth: legacyWidth => ipcRenderer.sendSync("minicode:preferences:initializeSidebarWidth", legacyWidth),
      getTargets: () => ipcRenderer.invoke("minicode:preferences:getTargets"),
      getDockIconPreviews: () => ipcRenderer.invoke("minicode:preferences:getDockIconPreviews"),
      set: (patch) => ipcRenderer.invoke("minicode:preferences:set", patch),
      onChanged: (callback) => {
        const listener = (_event, value) => callback(value);
        ipcRenderer.on("minicode:preferences:changed", listener);
        return () => ipcRenderer.removeListener("minicode:preferences:changed", listener);
      },
    },
    openPreferredPath: (target, line, options) => ipcRenderer.invoke("minicode:openPreferredPath", target, line, options),
    saveFile: (filename, bytes) => ipcRenderer.invoke("minicode:saveFile", filename, bytes),
    imageContextMenu: { popup: (items, position) => ipcRenderer.invoke("minicode:image:contextMenu", items, position) },
    windowControls: {
      listFontFamilies: () => ipcRenderer.invoke("minicode:window:fontFamilies"),
      listFonts: () => ipcRenderer.invoke("minicode:window:fonts"),
      consumeInitialNavigation: () => ipcRenderer.sendSync("minicode:window:initialNavigation:consume"),
      openConversation: (conversationId) => ipcRenderer.invoke("minicode:window:openConversation", conversationId),
      detachTarget: (payload) => ipcRenderer.invoke("minicode:window:detachTarget", payload),
      focusSource: () => ipcRenderer.invoke("minicode:window:focusSource"),
      restoreDetachedTarget: (payload) => ipcRenderer.invoke("minicode:window:restoreDetachedTarget", payload),
      getState: () => ipcRenderer.invoke("minicode:window:state"),
      setTitle: (title) => ipcRenderer.invoke("minicode:window:setTitle", title),
      setAlwaysOnTop: (flag) => ipcRenderer.invoke("minicode:window:setAlwaysOnTop", Boolean(flag)),
      returnToMain: (payload) => (
        payload === undefined
          ? ipcRenderer.invoke("minicode:window:returnToMain")
          : ipcRenderer.invoke("minicode:window:returnToMain", payload)
      ),
      getAppearance: () => ipcRenderer.invoke("minicode:window:appearance:get"),
      setAppearance: (options) => ipcRenderer.invoke("minicode:window:appearance:set", options),
      onAppearanceChanged: (callback) => {
        const listener = (_event, state) => callback(state);
        ipcRenderer.on("minicode:window:appearance", listener);
        return () => ipcRenderer.removeListener("minicode:window:appearance", listener);
      },
      onStateChanged: (callback) => {
        const listener = (_event, state) => callback(state);
        ipcRenderer.on("minicode:window:state", listener);
        return () => ipcRenderer.removeListener("minicode:window:state", listener);
      },
      minimize: () => ipcRenderer.invoke("minicode:window:minimize"),
      focus: () => ipcRenderer.invoke("minicode:window:focus"),
      maximize: () => ipcRenderer.invoke("minicode:window:maximize"),
      close: (source) => source === "keyboard" || source === "button" ? ipcRenderer.invoke("minicode:window:close", source) : ipcRenderer.invoke("minicode:window:close"),
      captureUnloadIntent: () => ipcRenderer.sendSync("minicode:window:unload:capture"),
      cancelUnload: (id) => ipcRenderer.invoke("minicode:window:unload:cancel", id),
      resumeUnload: (id) => ipcRenderer.invoke("minicode:window:unload:resume", id),
    },
    notify: (payload) => ipcRenderer.invoke("minicode:notify", payload),
    hideNotifications: (selector) => ipcRenderer.invoke("minicode:notifications:hide", selector),
    muteThread: (conversationId) => ipcRenderer.invoke("minicode:notifications:muteThread", conversationId),
    unmuteThread: (conversationId) => ipcRenderer.invoke("minicode:notifications:unmuteThread", conversationId),
    isThreadMuted: (conversationId) => ipcRenderer.invoke("minicode:notifications:isThreadMuted", conversationId),
    getMutedThreads: () => ipcRenderer.invoke("minicode:notifications:getMutedThreads"),
    onMutedThreadsChanged: (callback) => {
      const listener = (_event, ids) => callback(ids);
      ipcRenderer.on("minicode:notifications:mutedThreadsChanged", listener);
      return () => ipcRenderer.removeListener("minicode:notifications:mutedThreadsChanged", listener);
    },
    onDotNotification: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("minicode:notifications:dotEvent", listener);
      return () => ipcRenderer.removeListener("minicode:notifications:dotEvent", listener);
    },
    notifications: {
      notify: (payload) => ipcRenderer.invoke("minicode:notify", payload),
      hide: (selector) => ipcRenderer.invoke("minicode:notifications:hide", selector),
      muteThread: (conversationId) => ipcRenderer.invoke("minicode:notifications:muteThread", conversationId),
      unmuteThread: (conversationId) => ipcRenderer.invoke("minicode:notifications:unmuteThread", conversationId),
      isThreadMuted: (conversationId) => ipcRenderer.invoke("minicode:notifications:isThreadMuted", conversationId),
      getMutedThreads: () => ipcRenderer.invoke("minicode:notifications:getMutedThreads"),
      onMutedThreadsChanged: (callback) => {
        const listener = (_event, ids) => callback(ids);
        ipcRenderer.on("minicode:notifications:mutedThreadsChanged", listener);
        return () => ipcRenderer.removeListener("minicode:notifications:mutedThreadsChanged", listener);
      },
      onDotNotification: (callback) => {
        const listener = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:notifications:dotEvent", listener);
        return () => ipcRenderer.removeListener("minicode:notifications:dotEvent", listener);
      },
    },
    shortcuts: {
      checkConflicts: (keymap, extraBindings) => ipcRenderer.invoke("minicode:shortcuts:checkConflicts", { keymap, extraBindings }),
    },
    getNotificationPermissionStatus: () => ipcRenderer.invoke("minicode:notifications:getPermissionStatus"),
    openNotificationSettings: () => ipcRenderer.invoke("minicode:notifications:openSettings"),
    notificationPermissionsSupported: process.platform === "darwin" || process.platform === "win32",
    getRuntimeConfig: () => ({ ...currentRuntimeSnapshot }),
    onRuntimeUpdated: (callback) => {
      runtimeUpdatedListeners.add(callback);
      return () => runtimeUpdatedListeners.delete(callback);
    },
    onDeepLink: (callback) => {
      let subscribed = true;
      const deliver = (payload) => {
        if (!subscribed || !payload || !payload.id || deliveredDeepLinkIds.has(payload.id)) return;
        rememberDeliveredDeepLinkId(payload.id);
        callback(payload);
      };
      const deliverMany = (result) => {
        if (Array.isArray(result)) {
          for (const item of result) deliver(item);
        } else {
          deliver(result);
        }
      };
      const handler = (_event, payload) => deliver(payload);
      ipcRenderer.on("minicode:deep-link", handler);
      void ipcRenderer.invoke("minicode:deepLink:pending").then(deliverMany);
      return () => {
        subscribed = false;
        ipcRenderer.removeListener("minicode:deep-link", handler);
      };
    },
    ackDeepLink: (id) => ipcRenderer.invoke("minicode:deepLink:ack", id),
    updates: {
      check: () => ipcRenderer.invoke("minicode:update:check"),
      download: () => ipcRenderer.invoke("minicode:update:download"),
      reportActivity: (payload, requestIds = []) => ipcRenderer.invoke("minicode:update:activity", {
        ...payload,
        revision: ++updateActivityRevision,
        rendererInstanceId: updateActivityRendererInstanceId,
        requestIds,
      }),
      onActivityRequest: (callback) => {
        const handler = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:update:activity:request", handler);
        return () => ipcRenderer.removeListener("minicode:update:activity:request", handler);
      },
      preflight: (payload = { reason: "user" }) => ipcRenderer.invoke("minicode:update:preflight", payload),
      install: (payload) => ipcRenderer.invoke("minicode:update:install", { ...payload, reason: payload?.reason ?? "user" }),
      getStatus: () => ipcRenderer.invoke("minicode:update:status:get"),
      onStatus: (callback) => {
        const handler = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:update:status", handler);
        return () => ipcRenderer.removeListener("minicode:update:status", handler);
      },
    },
    pickDirectory: () => ipcRenderer.invoke("minicode:pickDirectory"),
    projectSources: {
      pick: options => ipcRenderer.invoke("minicode:projectSources:pick", options),
      dropped: files => ipcRenderer.invoke("minicode:projectSources:dropped", files.map(safeGetPathForFile).filter(Boolean)),
      confirm: folders => ipcRenderer.invoke("minicode:projectSources:confirm", folders),
      clear: () => ipcRenderer.invoke("minicode:projectSources:clear"),
    },
    pickWorkspaceDirectory: selection => selection === undefined ? ipcRenderer.invoke("minicode:workspace:pickDirectory")
      : ipcRenderer.invoke("minicode:workspace:pickDirectory", selection),
    workspaceDirectoryEntries: (directoryPath, directoriesOnly) => ipcRenderer.invoke("minicode:workspace:directoryEntries", directoryPath, directoriesOnly),
    attachments: {
      pickFiles: pickerTitle => ipcRenderer.invoke("minicode:attachments:pickFiles", pickerTitle),
      countFolderFiles: folderPath => ipcRenderer.invoke("minicode:attachments:countFolderFiles", folderPath),
      importRemoteFile: request => ipcRenderer.invoke("minicode:attachments:importRemoteFile", request),
    },
    trustWorkspace: (path, options) => ipcRenderer.invoke("minicode:workspace:trust", path, options),
    openExternal: (target) => ipcRenderer.invoke("minicode:openExternal", target),
    openPath: (target) => ipcRenderer.invoke("minicode:openPath", target),
    revealPath: (target) => ipcRenderer.invoke("minicode:revealPath", target),
    accessInputs: {
      readLocalChatGptAuth: () => ipcRenderer.invoke("minicode:accessInputs:readLocalChatGptAuth"),
      readAccountInfo: force => ipcRenderer.invoke("minicode:accessInputs:readAccountInfo", force),
      readAccounts: (language, force) => ipcRenderer.invoke("minicode:accessInputs:readAccounts", language, force),
      readWorkspaceSettings: (request, noCache) => ipcRenderer.invoke("minicode:accessInputs:readWorkspaceSettings", request, noCache),
      readBrowserExtensionSettings: request => ipcRenderer.invoke("minicode:accessInputs:readBrowserExtensionSettings", request),
      updateBrowserExtensionSettings: request => ipcRenderer.invoke("minicode:accessInputs:updateBrowserExtensionSettings", request),
      publishChatGptRequestProfile: request => ipcRenderer.invoke("minicode:accessInputs:publishChatGptRequestProfile", request),
      invalidate: source => ipcRenderer.invoke("minicode:accessInputs:invalidate", source),
      invalidateWorkspaceSettings: accountId => ipcRenderer.invoke("minicode:accessInputs:invalidateWorkspaceSettings", accountId),
      invalidateQueryCache: key => ipcRenderer.invoke("minicode:accessInputs:invalidateQueryCache", key),
      onEvent: callback => {
        const listener = (_event, value) => callback(value);
        ipcRenderer.on("minicode:accessInputs:event", listener);
        if (ipcRenderer.listenerCount("minicode:accessInputs:event") === 1) void ipcRenderer.invoke("minicode:accessInputs:subscribe");
        let disposed = false;
        return () => {
          if (disposed) return;
          disposed = true;
          ipcRenderer.removeListener("minicode:accessInputs:event", listener);
          if (ipcRenderer.listenerCount("minicode:accessInputs:event") === 0) void ipcRenderer.invoke("minicode:accessInputs:unsubscribe");
        };
      },
    },
    settings: {
      listHosts: () => ipcRenderer.invoke("minicode:settings:listHosts"),
      request: (hostId, action, payload) => ipcRenderer.invoke("minicode:settings:request", hostId, action, payload),
      openTarget: request => ipcRenderer.invoke("minicode:settings:openTarget", request),
    },
    chromiumBrowser: {
      getInstalledBrowserFamilies: () => ipcRenderer.invoke("minicode:chromiumBrowser:getInstalledBrowserFamilies"),
      getExtensionStatus: request => ipcRenderer.invoke("minicode:chromiumBrowser:getExtensionStatus", request),
      openExtensionSettings: request => ipcRenderer.invoke("minicode:chromiumBrowser:openExtensionSettings", request),
      openUrl: request => ipcRenderer.invoke("minicode:chromiumBrowser:openUrl", request),
    },
    skills: {
      reveal: request => ipcRenderer.invoke("minicode:skills:reveal", request),
    },
    openDeepLink: (target) => ipcRenderer.invoke("minicode:deepLink:open", target),
    feedback: {
      pickSavePath: (defaultName) => ipcRenderer.invoke("minicode:feedback:pickSavePath", defaultName),
    },
    diagnostics: {
      export: (options) => (
        options === undefined
          ? ipcRenderer.invoke("minicode:diagnostics:export")
          : ipcRenderer.invoke("minicode:diagnostics:export", options)
      ),
      reveal: (archivePath) => ipcRenderer.invoke("minicode:diagnostics:reveal", archivePath),
      revealDiagnosticArchive: (archivePath) => ipcRenderer.invoke("minicode:diagnostics:reveal", archivePath),
      onProgress: (callback) => {
        const listener = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:diagnostics:progress", listener);
        return () => ipcRenderer.removeListener("minicode:diagnostics:progress", listener);
      },
    },
    platformInfo: {
      isDesktop: true,
      platform: process.platform,
      arch: process.arch,
    },
    fs: {
      listTree: (path) => ipcRenderer.invoke("minicode:fs:listTree", path),
      searchFiles: (rootPath, query, limit) => ipcRenderer.invoke("minicode:fs:searchFiles", rootPath, query, limit),
      searchFilesByKind: (rootPath, query, limit, kind) => ipcRenderer.invoke("minicode:fs:searchFiles", rootPath, query, limit, kind),
      readFile: (path, options) => options ? ipcRenderer.invoke("minicode:fs:readFile", path, options)
        : ipcRenderer.invoke("minicode:fs:readFile", path),
      deletePath: (path, recursive, confirm) => ipcRenderer.invoke("minicode:fs:deletePath", path, recursive, confirm),
      prepareDrag: (filePath) => ipcRenderer.invoke("minicode:fs:prepareDrag", { path: filePath }),
      startDrag: (filePath) => Boolean(ipcRenderer.sendSync("minicode:fs:startDrag", { path: filePath })),
      startLinkDrag: (payload) => Boolean(ipcRenderer.sendSync("minicode:fs:startLinkDrag", payload)),
      readDraggedImage: (url) => ipcRenderer.sendSync("minicode:fs:readDraggedImage", url),
      readDraggedImageAsync: (url) => ipcRenderer.invoke("minicode:fs:readDraggedImageAsync", url),
      getPathForFile: (file) => safeGetPathForFile(file),
    },
    webUtils: {
      getPathForFile: (file) => safeGetPathForFile(file),
    },
    terminal: {
      ackOutput: (sessionId, ack, conversationId) => ipcRenderer.invoke("minicode:pty:ackOutput", sessionId, ack, conversationId),
    },
    pty: {
      spawn: (cwd, conversationId, options) => (
        options === undefined
          ? ipcRenderer.invoke("minicode:pty:spawn", cwd, conversationId)
          : ipcRenderer.invoke("minicode:pty:spawn", cwd, conversationId, options)
      ),
      write: (sessionId, data, conversationId) => ipcRenderer.invoke("minicode:pty:write", sessionId, data, conversationId),
      resize: (sessionId, cols, rows, conversationId) => ipcRenderer.invoke("minicode:pty:resize", sessionId, cols, rows, conversationId),
      kill: (sessionId, conversationId) => ipcRenderer.invoke("minicode:pty:kill", sessionId, conversationId),
      restart: (sessionId, conversationId, options) => (
        options === undefined
          ? ipcRenderer.invoke("minicode:pty:restart", sessionId, conversationId)
          : ipcRenderer.invoke("minicode:pty:restart", sessionId, conversationId, options)
      ),
      killConversation: (conversationId, preserveHistory = false) => ipcRenderer.invoke("minicode:pty:killConversation", conversationId, preserveHistory),
      list: (conversationId) => ipcRenderer.invoke("minicode:pty:list", conversationId),
      snapshot: (sessionId, maxChars, conversationId) => ipcRenderer.invoke("minicode:pty:snapshot", sessionId, maxChars, conversationId),
      clear: (sessionId, conversationId) => ipcRenderer.invoke("minicode:pty:clear", sessionId, conversationId),
      ackExit: (sessionId, conversationId) => ipcRenderer.invoke("minicode:pty:ackExit", sessionId, conversationId),
      ackOutput: (sessionId, ack, conversationId) => ipcRenderer.invoke("minicode:pty:ackOutput", sessionId, ack, conversationId),
      onData: (callback) => {
        const handler = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:pty:data", handler);
        return () => ipcRenderer.removeListener("minicode:pty:data", handler);
      },
      onExit: (callback) => {
        const handler = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:pty:exit", handler);
        return () => ipcRenderer.removeListener("minicode:pty:exit", handler);
      }
    },
    pets: {
      getState: () => ipcRenderer.invoke("minicode:pets:getState"),
      refresh: () => ipcRenderer.invoke("minicode:pets:refresh"),
      update: (patch) => ipcRenderer.invoke("minicode:pets:update", patch),
      setOpenAvatarOverlayShortcut: (shortcut) => ipcRenderer.invoke("minicode:pets:setOpenAvatarOverlayShortcut", shortcut),
      updateCustomPet: (request) => ipcRenderer.invoke("minicode:pets:updateCustomPet", request),
      toggleMini: () => ipcRenderer.invoke("minicode:pets:toggleMini"),
      setNotificationMuted: (request) => ipcRenderer.invoke("minicode:pets:setNotificationMuted", request),
      openFolder: () => ipcRenderer.invoke("minicode:pets:openFolder"),
      getSprite: (id) => ipcRenderer.invoke("minicode:pets:getSprite", id),
      publishActivity: (activity) => ipcRenderer.invoke("minicode:pets:publishActivity", activity),
      onActionRequested: (callback) => {
        const listener = (_event, request) => callback(request);
        ipcRenderer.on("minicode:pets:actionRequested", listener);
        return () => ipcRenderer.removeListener("minicode:pets:actionRequested", listener);
      },
      completeAction: (result) => ipcRenderer.invoke("minicode:pets:completeAction", result),
      onStateChanged: (callback) => {
        const listener = (_event, state) => callback(state);
        ipcRenderer.on("minicode:pets:stateChanged", listener);
        return () => ipcRenderer.removeListener("minicode:pets:stateChanged", listener);
      },
    },
    env: {
      detect: () => ipcRenderer.invoke("minicode:env:detect"),
    },
    sandbox: {
      setup: () => ipcRenderer.invoke("minicode:sandbox:setup"),
      onNavigation: (callback) => {
        const listener = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:sandbox:navigation", listener);
        return () => ipcRenderer.removeListener("minicode:sandbox:navigation", listener);
      },
      onShortcut: (callback) => {
        const listener = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:sandbox:shortcut", listener);
        return () => ipcRenderer.removeListener("minicode:sandbox:shortcut", listener);
      },
    },
    menu: {
      popup: (key) => ipcRenderer.invoke("minicode:menu:popup", key),
      setState: (state) => ipcRenderer.invoke("minicode:menu:setState", state),
      execute: (action) => ipcRenderer.invoke("minicode:menu:execute", action),
      showContextMenu: (items, position) => ipcRenderer.invoke("minicode:menu:showContextMenu", items, position),
    },
    appHost: {
      tabDragPreview: (payload) => ipcRenderer.invoke("minicode:host:tabDragPreview", payload),
      getKeyboardLayout: () => ipcRenderer.invoke("minicode:host:getKeyboardLayout"),
      onKeyboardLayoutChanged: (callback) => {
        const listener = (_event, info) => callback(info);
        ipcRenderer.on("minicode:host:keyboardLayoutChanged", listener);
        return () => ipcRenderer.removeListener("minicode:host:keyboardLayoutChanged", listener);
      },
      openConfigToml: () => ipcRenderer.invoke("minicode:host:openConfigToml"),
      setUnsentReviewComments: (payload) => ipcRenderer.invoke("minicode:host:setUnsentReviewComments", payload),
    },
    browserImport: {
      listProfiles: () => ipcRenderer.invoke("minicode:browserProfileImport:list"),
      importData: (request) => ipcRenderer.invoke("minicode:browserProfileImport:import", request),
      isAllowed: () => ipcRenderer.invoke("minicode:browserProfileImport:isAllowed"),
    },
    browserProfileImport: {
      listImportableBrowserProfiles: () => ipcRenderer.invoke("minicode:browserProfileImport:list"),
      importBrowserProfile: (request) => ipcRenderer.invoke("minicode:browserProfileImport:import", request),
      isImportAllowed: () => ipcRenderer.invoke("minicode:browserProfileImport:isAllowed"),
      listBookmarks: (query) => ipcRenderer.invoke("minicode:browser:bookmarks", query),
    },
    browser: {
      bookmarkLibrary: () => ipcRenderer.invoke("minicode:browser:bookmarkLibrary"),
      bookmarkAction: (action) => ipcRenderer.invoke("minicode:browser:bookmarkAction", action),
      onBookmarkLibraryChanged: (callback) => {
        const listener = (_event, library) => callback(library);
        ipcRenderer.on("minicode:browser:bookmarkLibraryChanged", listener);
        return () => ipcRenderer.removeListener("minicode:browser:bookmarkLibraryChanged", listener);
      },
      history: (query) => ipcRenderer.invoke("minicode:browser:history", query),
      removeHistory: (ids) => ipcRenderer.invoke("minicode:browser:removeHistory", ids),
      bookmarks: (query) => ipcRenderer.invoke("minicode:browser:bookmarks", query),
      addBookmark: (item) => ipcRenderer.invoke("minicode:browser:addBookmark", item),
      updateBookmark: (idOrPatch, patch) => ipcRenderer.invoke("minicode:browser:updateBookmark", idOrPatch, patch),
      removeBookmarks: (ids) => ipcRenderer.invoke("minicode:browser:removeBookmarks", ids),
      importBookmarks: (items, options) => ipcRenderer.invoke("minicode:browser:importBookmarks", items, options),
      clearBookmarks: () => ipcRenderer.invoke("minicode:browser:clearBookmarks"),
      onBookmarksChanged: (callback) => {
        const listener = (_event, items) => callback(items);
        ipcRenderer.on("minicode:browser:bookmarksChanged", listener);
        return () => ipcRenderer.removeListener("minicode:browser:bookmarksChanged", listener);
      },
      discover: (endpoint) => ipcRenderer.invoke("minicode:browser:discover", endpoint),
      captureScreenshot: (endpoint, targetId) => ipcRenderer.invoke("minicode:browser:captureScreenshot", endpoint, targetId),
      navigate: (endpoint, targetId, url) => ipcRenderer.invoke("minicode:browser:navigate", endpoint, targetId, url),
      click: (endpoint, targetId, selector) => ipcRenderer.invoke("minicode:browser:click", endpoint, targetId, selector),
      type: (endpoint, targetId, selector, text) => ipcRenderer.invoke("minicode:browser:type", endpoint, targetId, selector, text),
    },
    vscodeWorkbench: {
      getParentZoomFactor: () => webFrame.getZoomFactor(),
      show: payload => ipcRenderer.invoke("minicode:vscodeWorkbench:show", payload),
      openFile: payload => ipcRenderer.invoke("minicode:vscodeWorkbench:openFile", payload),
      updateMigrationScope: payload => ipcRenderer.invoke("minicode:vscodeWorkbench:updateMigrationScope", payload),
      restoreLegacyDraft: payload => ipcRenderer.invoke("minicode:vscodeWorkbench:restoreLegacyDraft", payload),
      ackMigrationEvents: events => ipcRenderer.invoke("minicode:vscodeWorkbench:ackMigrationEvents", events),
      hide: () => ipcRenderer.invoke("minicode:vscodeWorkbench:hide"),
      resize: bounds => ipcRenderer.invoke("minicode:vscodeWorkbench:resize", bounds),
      getState: () => ipcRenderer.invoke("minicode:vscodeWorkbench:getState"),
      setInputSurface: surface => ipcRenderer.invoke("minicode:vscodeWorkbench:setInputSurface", surface),
      setShellState: state => ipcRenderer.invoke("minicode:vscodeWorkbench:setShellState", state),
      onShellAction: callback => {
        const listener = (_event, action) => callback(action);
        ipcRenderer.on("minicode:vscodeWorkbench:shellAction", listener);
        return () => ipcRenderer.removeListener("minicode:vscodeWorkbench:shellAction", listener);
      },
      onChromeChange: callback => {
        const listener = (_event, update) => callback(update);
        ipcRenderer.on("minicode:vscodeWorkbench:chromeChanged", listener);
        return () => ipcRenderer.removeListener("minicode:vscodeWorkbench:chromeChanged", listener);
      },
      claimWorkspaceFolderRequest: requestId => ipcRenderer.invoke("minicode:vscodeWorkbench:claimWorkspaceFolderRequest", requestId),
      finishWorkspaceFolderRequest: requestId => ipcRenderer.invoke("minicode:vscodeWorkbench:finishWorkspaceFolderRequest", requestId),
      onWorkspaceFolderRequest: callback => {
        const listener = (_event, request) => callback(request);
        ipcRenderer.on("minicode:vscodeWorkbench:workspaceFolderRequest", listener);
        return () => ipcRenderer.removeListener("minicode:vscodeWorkbench:workspaceFolderRequest", listener);
      },
    },
    embeddedBrowser: {
      fileUrl: path => ipcRenderer.invoke("minicode:embeddedBrowser:fileUrl", path),
      getSitePolicy: () => ipcRenderer.invoke("minicode:embeddedBrowser:getSitePolicy"),
      setSitePolicy: request => ipcRenderer.invoke("minicode:embeddedBrowser:setSitePolicy", request),
      setPermissionPromptMode: mode => ipcRenderer.invoke("minicode:embeddedBrowser:setPermissionPromptMode", mode),
      respondPermission: request => ipcRenderer.invoke("minicode:embeddedBrowser:respondPermission", request),
      removeSiteDevice: request => ipcRenderer.invoke("minicode:embeddedBrowser:removeSiteDevice", request),
      listSitePermissions: () => ipcRenderer.invoke("minicode:embeddedBrowser:listSitePermissions"),
      removeSitePermissions: request => ipcRenderer.invoke("minicode:embeddedBrowser:removeSitePermissions", request),
      pageCommand: payload => ipcRenderer.invoke("minicode:embeddedBrowser:pageCommand", payload),
      setAudioMuted: ({ browserTabId, conversationId, muted }) => ipcRenderer.invoke("minicode:embeddedBrowser:pageCommand", {
        action: "set-audio-muted", id: browserTabId, conversationId, muted,
      }),
      commentOverlay: payload => ipcRenderer.invoke("minicode:embeddedBrowser:commentOverlay", payload),
      designOverlay: payload => ipcRenderer.invoke("minicode:embeddedBrowser:designOverlay", payload),
      recover: payload => ipcRenderer.invoke("minicode:embeddedBrowser:recover", payload),
      downloads: () => ipcRenderer.invoke("minicode:embeddedBrowser:downloads"),
      downloadAction: payload => ipcRenderer.invoke("minicode:embeddedBrowser:downloadAction", payload),
      openDownloadFolder: id => ipcRenderer.invoke("minicode:embeddedBrowser:downloadAction", { id, action: "openFolder" }),
      revealDownload: id => ipcRenderer.invoke("minicode:embeddedBrowser:downloadAction", { id, action: "reveal" }),
      copyDownloadUrl: id => ipcRenderer.invoke("minicode:embeddedBrowser:downloadAction", { id, action: "copyUrl" }),
      copyDownloadPath: id => ipcRenderer.invoke("minicode:embeddedBrowser:downloadAction", { id, action: "copyPath" }),
      cancelDownload: id => ipcRenderer.invoke("minicode:embeddedBrowser:downloadAction", { id, action: "cancel" }),
      pauseDownload: id => ipcRenderer.invoke("minicode:embeddedBrowser:downloadAction", { id, action: "pause" }),
      resumeDownload: id => ipcRenderer.invoke("minicode:embeddedBrowser:downloadAction", { id, action: "resume" }),
      removeDownload: id => ipcRenderer.invoke("minicode:embeddedBrowser:downloadAction", { id, action: "remove" }),
      clearDownloads: () => ipcRenderer.invoke("minicode:embeddedBrowser:downloadAction", { action: "clear" }),
      acknowledgeDownloads: id => ipcRenderer.invoke("minicode:embeddedBrowser:downloadAction", { ...(id ? { id } : {}), action: "acknowledge" }),
      onDownloadsChanged: callback => {
        const listener = (_event, records) => callback(records);
        ipcRenderer.on("minicode:embeddedBrowser:downloadsChanged", listener);
        return () => ipcRenderer.removeListener("minicode:embeddedBrowser:downloadsChanged", listener);
      },
      onDownloadPeek: callback => {
        const listener = (_event, record) => callback(record);
        ipcRenderer.on("minicode:embeddedBrowser:downloadPeek", listener);
        return () => ipcRenderer.removeListener("minicode:embeddedBrowser:downloadPeek", listener);
      },
      onAttachImage: callback => {
        const listener = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:embeddedBrowser:attachImage", listener);
        return () => ipcRenderer.removeListener("minicode:embeddedBrowser:attachImage", listener);
      },
      capture: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:capture", payload),
      getBrowsingDataSummary: timeRange => ipcRenderer.invoke("minicode:embeddedBrowser:getBrowsingDataSummary", timeRange),
      clearBrowsingData: request => ipcRenderer.invoke("minicode:embeddedBrowser:clearBrowsingData", request),
      create: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:create", payload),
      list: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:list", payload),
      transferOwner: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:transferOwner", payload),
      activate: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:activate", payload),
      setBounds: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:setBounds", payload),
      navigate: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:navigate", payload),
      cloneTab: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:cloneTab", payload),
      openLocalHtml: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:openLocalHtml", payload),
      getNavigationHistory: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:getNavigationHistory", payload),
      goToHistoryEntry: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:goToHistoryEntry", payload),
      runAction: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:runAction", payload),
      inspect: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:inspect", payload),
      getSettings: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:getSettings", payload),
      setSettings: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:setSettings", payload),
      validateBrowserUseOrigin: (origin) => ipcRenderer.invoke("minicode:embeddedBrowser:validateBrowserUseOrigin", origin),
      onSettingsChanged: (callback) => {
        const listener = (_event, settings) => callback(settings);
        ipcRenderer.on("minicode:embeddedBrowser:settingsChanged", listener);
        return () => ipcRenderer.removeListener("minicode:embeddedBrowser:settingsChanged", listener);
      },
      clearSiteData: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:clearSiteData", payload),
      close: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:close", payload),
      closeConversation: (conversationId) => ipcRenderer.invoke("minicode:embeddedBrowser:closeConversation", conversationId),
      getPageRestoreResults: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:getPageRestoreResults", payload),
      acknowledgeTeardown: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:acknowledgeTeardown", payload),
      suspendTab: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:suspendTab", payload),
      restoreTab: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:restoreTab", payload),
      getLifecycleState: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:getLifecycleState", payload),
      onTeardownRequest: (callback) => {
        const handler = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:embeddedBrowser:teardownRequest", handler);
        return () => ipcRenderer.removeListener("minicode:embeddedBrowser:teardownRequest", handler);
      },
      cursorArrived: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:cursorArrived", payload),
      setCursorState: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:setCursorState", payload),
      setViewport: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:setViewport", payload),
      releaseAgentControl: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:releaseAgentControl", payload),
      onCursorState: (callback) => {
        const handler = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:embeddedBrowser:cursorState", handler);
        return () => ipcRenderer.removeListener("minicode:embeddedBrowser:cursorState", handler);
      },
      listExtensions: () => ipcRenderer.invoke("minicode:embeddedBrowser:listExtensions"),
      loadExtension: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:loadExtension", payload),
      removeExtension: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:removeExtension", payload),
      setExtensionEnabled: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:setExtensionEnabled", payload),
      setExtensionsToolbarVisible: (payload) => ipcRenderer.invoke("minicode:embeddedBrowser:setExtensionsToolbarVisible", payload),
      onExtensionsChanged: (callback) => {
        const handler = (_event, snapshot) => callback(snapshot);
        ipcRenderer.on("minicode:embeddedBrowser:extensionsChanged", handler);
        return () => ipcRenderer.removeListener("minicode:embeddedBrowser:extensionsChanged", handler);
      },
      onEvent: (callback) => {
        const handler = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:embeddedBrowser:event", handler);
        return () => ipcRenderer.removeListener("minicode:embeddedBrowser:event", handler);
      },
    },
    artifactSession: {
      ensureHost: () => ipcRenderer.invoke("minicode:artifactSession:ensureHost"),
      create: (payload) => ipcRenderer.invoke("minicode:artifactSession:create", payload),
      get: (sessionId) => ipcRenderer.invoke("minicode:artifactSession:get", sessionId),
      list: () => ipcRenderer.invoke("minicode:artifactSession:list"),
      applyOps: (payload) => ipcRenderer.invoke("minicode:artifactSession:applyOps", payload),
      export: (payload) => ipcRenderer.invoke("minicode:artifactSession:export", payload),
      markSaved: (sessionId, expectedRevision) => ipcRenderer.invoke("minicode:artifactSession:markSaved", sessionId, expectedRevision),
      retrySync: (sessionId) => ipcRenderer.invoke("minicode:artifactSession:retrySync", sessionId),
      close: (sessionId) => ipcRenderer.invoke("minicode:artifactSession:close", sessionId),
      openSlideshow: (payload) => ipcRenderer.invoke("minicode:artifactSession:openSlideshow", payload),
      syncSlideshow: (payload) => ipcRenderer.invoke("minicode:artifactSession:syncSlideshow", payload),
      closeSlideshow: (sessionId) => ipcRenderer.invoke("minicode:artifactSession:closeSlideshow", sessionId),
      onEvent: (callback) => {
        const handler = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:artifactSession:event", handler);
        return () => ipcRenderer.removeListener("minicode:artifactSession:event", handler);
      },
      onSlideshowState: (callback) => {
        const handler = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:artifactSession:slideshowState", handler);
        return () => ipcRenderer.removeListener("minicode:artifactSession:slideshowState", handler);
      },
    },
    appTools: {
      getStatus: () => ipcRenderer.invoke("minicode:appTools:getStatus"),
      respond: (payload) => ipcRenderer.invoke("minicode:appTools:response", payload),
      onRequest: (callback) => {
        const handler = (_event, payload) => callback(payload);
        ipcRenderer.on("minicode:appTools:request", handler);
        return () => ipcRenderer.removeListener("minicode:appTools:request", handler);
      },
    },
  },
};

ipcRenderer.on("minicode:runtime:changed", (_event, payload) => {
  const nextRevision = Number(payload?.revision) || 0;
  if (nextRevision <= runtimeRevision) return;
  const isReattach = payload?.reattach === true && payload?.forceReload !== true;
  if (isReattach) {
    runtimeRevision = nextRevision;
    currentRuntimeSnapshot.revision = nextRevision;
    if (typeof payload.apiBaseUrl === "string" && payload.apiBaseUrl) {
      currentRuntimeSnapshot.apiBaseUrl = payload.apiBaseUrl;
    }
    if (typeof payload.wsBaseUrl === "string" && payload.wsBaseUrl) {
      currentRuntimeSnapshot.wsBaseUrl = payload.wsBaseUrl;
    }
    if (typeof payload.runtimeToken === "string") {
      currentRuntimeSnapshot.runtimeToken = payload.runtimeToken;
    }
    if (payload.remoteHost && typeof payload.remoteHost === "object") {
      currentRuntimeSnapshot.remoteHost = payload.remoteHost;
    }
    if (!process.contextIsolated && typeof window !== "undefined" && window.__MINICODE_RUNTIME__) {
      Object.assign(window.__MINICODE_RUNTIME__, {
        apiBaseUrl: currentRuntimeSnapshot.apiBaseUrl,
        wsBaseUrl: currentRuntimeSnapshot.wsBaseUrl,
        runtimeToken: currentRuntimeSnapshot.runtimeToken,
        remoteHost: currentRuntimeSnapshot.remoteHost,
      });
    }
    const detail = { ...currentRuntimeSnapshot, reattach: true };
    dispatchWindowCustomEvent("minicode:runtime-updated", detail);
    for (const listener of [...runtimeUpdatedListeners]) {
      try { listener(detail); } catch {}
    }
    return;
  }
  runtimeRevision = nextRevision;
  window.location.reload();
});

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("online", () => {
    ipcRenderer.send("minicode:network:online");
  });
}

if (process.contextIsolated) {
  ipcRenderer.on("minicode:mcpApp:annotationEvent", (_event, detail) => dispatchWindowCustomEvent("minicode:mcp-app-annotation-event", detail));
  ipcRenderer.on("minicode:sandbox:navigation", (_event, detail) => dispatchWindowCustomEvent("minicode:sandbox-navigation", detail));
  ipcRenderer.on("minicode:sandbox:shortcut", (_event, detail) => dispatchWindowCustomEvent("minicode:sandbox-shortcut", detail));
  ipcRenderer.on("minicode:menu:new-chat", () => window.dispatchEvent(new Event("new-conversation")));
  ipcRenderer.on("minicode:menu:quick-chat", () => window.dispatchEvent(new Event("quick-chat")));
  ipcRenderer.on("minicode:menu:open-folder", () => window.dispatchEvent(new Event("open-import-modal")));
  ipcRenderer.on("minicode:menu:extensions-marketplace", () => {
    window.dispatchEvent(new CustomEvent("open-extensions-marketplace", { detail: { tab: "all" } }));
  });
  ipcRenderer.on("minicode:menu:settings", (_event, detail) => window.dispatchEvent(new CustomEvent("open-settings", { detail })));
  ipcRenderer.on("minicode:menu:open-pets-settings", () => window.dispatchEvent(new Event("open-pets-settings")));
  ipcRenderer.on("minicode:menu:focus-composer", () => window.dispatchEvent(new Event("composer:focus")));
  ipcRenderer.on("minicode:menu:undo-app-action", () => window.dispatchEvent(new Event("undo-app-action")));
  ipcRenderer.on("minicode:menu:redo-app-action", () => window.dispatchEvent(new Event("redo-app-action")));
  ipcRenderer.on("minicode:menu:image-preview-zoom", (_event, detail) => window.dispatchEvent(new CustomEvent("image-preview-zoom", { detail })));
  ipcRenderer.on("minicode:pets:refreshed", () => window.dispatchEvent(new Event("pets:refreshed")));
  for (const event of ["new-project", "new-temporary-chat", "toggle-full-view", "cycle-layout", "open-browser-tab", "focus-browser-address-bar", "toggle-file-tree", "toggle-bottom-panel", "toggle-pinned-summary", "toggle-side-panel", "open-review-tab", "toggle-review-tab", "toggle-workspace-tabs", "focus-tab-1", "focus-tab-2", "focus-tab-3", "focus-tab-4", "focus-tab-5", "focus-tab-6", "focus-tab-7", "focus-tab-8", "focus-tab-9", "find-in-thread", "find-next-in-thread", "find-previous-in-thread", "navigate-back", "navigate-forward", "previous-thread", "next-thread", "previous-tab", "next-tab", "open-shortcuts", "open-command-menu", "search-files", "search-chats", "rename-thread", "toggle-thread-pin", "archive-thread", "copy-deeplink", "copy-working-directory", "copy-session-id", "open-side-chat", "copy-last-code-block", "delete-chat", "mark-thread-unread", "open-thread-in-new-window", "send-feedback"]) {
    ipcRenderer.on(`minicode:menu:${event}`, () => window.dispatchEvent(new Event(event)));
  }
  ipcRenderer.on("minicode:menu:open-thread-in-main", (_event, detail) =>
    dispatchWindowCustomEvent("open-thread-in-main", detail));
  ipcRenderer.on("minicode:menu:focus-tab", (_event, detail) => {
    const focusTabEvent = typeof CustomEvent === "function"
      ? new CustomEvent("focus-tab", { detail })
      : Object.assign(new Event("focus-tab"), { detail });
    window.dispatchEvent(focusTabEvent);
  });
  ipcRenderer.on("minicode:menu:close-tab", (_event, detail) => {
    const closeEvent = typeof CustomEvent === "function"
      ? new CustomEvent("close-tab", { detail })
      : Object.assign(new Event("close-tab"), { detail });
    window.dispatchEvent(closeEvent);
  });
  ipcRenderer.on("minicode:menu:toggle-sidebar", () => window.dispatchEvent(new Event("toggle-sidebar")));
  ipcRenderer.on("minicode:menu:toggle-context", () => window.dispatchEvent(new Event("toggle-context")));
  ipcRenderer.on("minicode:shortcut:terminal", () => window.dispatchEvent(new Event("toggle-terminal")));
  ipcRenderer.on("minicode:shortcut:import", () => window.dispatchEvent(new Event("open-import-modal")));
  contextBridge.exposeInMainWorld("__MINICODE_RUNTIME__", runtimeConfig);
} else {
  window.__MINICODE_RUNTIME__ = runtimeConfig;
}
