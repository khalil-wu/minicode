"use strict";

const { AppServerConnectionRegistry, AppServerAuthOwner, NativeStdioTransport } = require("./source-app-server-auth");
const { LocalAccessContext } = require("./source-access-context");
const { HttpFetch } = require("./source-http-fetch");
const { AccessInputs } = require("./source-access-inputs");
const { resolveAppServerRuntime } = require("./scripts/prepare-app-server-runtime");

// Main owns one local native connection. Its auth state is never synthesized
// from MiniCode model settings, backend quota responses, profile email or UI.
function createDesktopAccessInputs({ applicationNetwork, env = process.env, cwd, desktopDir, resourcesPath, isPackaged = false, version, executablePath, onRuntimeUnavailable = () => {}, spawnProcess }) {
  if (executablePath == null) {
    try { executablePath = resolveAppServerRuntime({ env, desktopDir, resourcesPath, isPackaged }); }
    catch (error) { onRuntimeUnavailable(error); }
  }
  const registry = new AppServerConnectionRegistry();
  let connection;
  const transport = new NativeStdioTransport({
    executablePath, cwd, env, spawnProcess,
    clientInfo: { name: "Codex Desktop", title: "Codex Desktop", version },
    onNotification: event => connection.handleNotification(event),
    onConnectionState: state => connection.handleConnectionState(state),
  });
  connection = new AppServerAuthOwner({ transport });
  registry.addConnection("local", connection);
  const context = new LocalAccessContext(registry, connection);
  const http = new HttpFetch({ appServerConnectionRegistry: registry, applicationNetwork, env, desktopOriginator: "codex_desktop", devApiBaseUrl: "http://localhost:8000/api", prodApiBaseUrl: "https://chatgpt.com/backend-api" });
  const inputs = new AccessInputs(registry, connection, hostId => context.getContext(hostId), (url, options) => http.fetchAuthenticatedJson(url, options));
  let disposed = false;
  return {
    inputs, registry, connection, transport, context,
    // Public, fixed endpoint from Codex WGkK. Never attach an account or error context.
    async readGuidedDiagnosticsStatus() {
      const url = "https://status.openai.com/api/v2/summary.json";
      applicationNetwork.assertAllowed(url);
      const response = await applicationNetwork.fetch(url, {
        method: "GET", credentials: "omit", redirect: "error", cache: "no-store",
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) throw new Error("OpenAI status unavailable");
      return response.json();
    },
    setSystemSuspended(suspended) { registry.setSystemSuspended(suspended); },
    async dispose() {
      if (disposed) return;
      disposed = true;
      inputs.dispose();
      context.dispose();
      registry.removeConnection("local");
      await connection.dispose();
    },
  };
}

// Native RPC listeners are owned by the requesting renderer lifetime. Each
// sender gets one listener, independent from other windows and main resources.
function registerAccessInputsIpc({ ipcMain, withMainSender, getAccessInputs, isLocalSender = () => false }) {
  const subscriptions = new Map();
  const channels = {
    readLocalChatGptAuth: "minicode:accessInputs:readLocalChatGptAuth",
    readAccountInfo: "minicode:accessInputs:readAccountInfo",
    readAccounts: "minicode:accessInputs:readAccounts",
    readWorkspaceSettings: "minicode:accessInputs:readWorkspaceSettings",
    publishChatGptRequestProfile: "minicode:accessInputs:publishChatGptRequestProfile",
    invalidate: "minicode:accessInputs:invalidate",
    invalidateWorkspaceSettings: "minicode:accessInputs:invalidateWorkspaceSettings",
    invalidateQueryCache: "minicode:accessInputs:invalidateQueryCache",
  };
  for (const [method, channel] of Object.entries(channels)) {
    ipcMain.handle(channel, withMainSender(channel, (_event, ...args) => {
      const inputs = getAccessInputs();
      if (inputs == null) {
        if (method.startsWith("read")) return { status: "unavailable", reason: "connection" };
        if (method === "publishChatGptRequestProfile") return false;
        return;
      }
      return inputs[method](...args);
    }));
  }
  for (const method of ["readBrowserExtensionSettings", "updateBrowserExtensionSettings"]) {
    const channel = `minicode:accessInputs:${method}`;
    ipcMain.handle(channel, withMainSender(channel, (event, request) => {
      const { sender, senderFrame } = event;
      const inputs = getAccessInputs();
      const current = () => !sender.isDestroyed() && sender.mainFrame === senderFrame
        && getAccessInputs() === inputs && isLocalSender(event);
      if (!inputs || !current()) return { status: "unavailable", reason: "connection" };
      return require("./source-browser-extension-settings").requestBrowserExtensionSettings(
        inputs, method === "updateBrowserExtensionSettings", request, current);
    }));
  }
  const unsubscribe = sender => {
    const subscription = subscriptions.get(sender);
    if (subscription == null) return;
    subscriptions.delete(sender);
    sender.removeListener("destroyed", subscription.destroyed);
    subscription.dispose();
  };
  for (const [method, handler] of Object.entries({
    subscribe: event => {
      const sender = event.sender;
      if (sender.isDestroyed() || subscriptions.has(sender)) return;
      const inputs = getAccessInputs();
      if (inputs == null) return;
      const destroyed = () => unsubscribe(sender);
      const dispose = inputs.subscribe(value => { if (!sender.isDestroyed()) sender.send("minicode:accessInputs:event", value); });
      subscriptions.set(sender, { destroyed, dispose });
      sender.once("destroyed", destroyed);
    },
    unsubscribe: event => unsubscribe(event.sender),
  })) {
    const channel = `minicode:accessInputs:${method}`;
    ipcMain.handle(channel, withMainSender(channel, handler));
  }
  return () => { for (const sender of subscriptions.keys()) unsubscribe(sender); };
}

module.exports = { createDesktopAccessInputs, registerAccessInputsIpc };
