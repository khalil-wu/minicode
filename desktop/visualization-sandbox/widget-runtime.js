"use strict";

(() => {
  const defaultResourceDomains = ["blob:", "data:", "https://persistent.oaistatic.com/plugins/visualize/",
    "https://cdnjs.cloudflare.com", "https://cdn.jsdelivr.net", "https://cdn.tailwindcss.com",
    "https://esm.sh", "https://fonts.bunny.net", "https://fonts.googleapis.com",
    "https://fonts.gstatic.com", "https://unpkg.com"];

  function isAlwaysBlockedIpv4Octets(a, b, c) {
    return a === 127
      || a === 0
      || (a === 169 && b === 254)
      || (a === 192 && b === 0 && (c === 0 || c === 2))
      || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
      || (a === 203 && b === 0 && c === 113)
      || a >= 224;
  }

  function isPrivateLanIpv4Octets(a, b) {
    return a === 10
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168);
  }

  function parseStrictIpv4Octets(host) {
    if (!/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){3}$/.test(host)) return null;
    const parts = host.split(".").map(Number);
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    return parts;
  }

  function extractIpv4FromMappedIpv6(host) {
    const match = /^(.*?)((?:::)|:)ffff(::|:)(.*)$/i.exec(host);
    if (!match) return null;
    const [, head, sep, postSep, tail] = match;
    if (postSep === "::") {
      if (sep !== ":" || !head || head.includes("::")) return null;
      const groups = head.split(":");
      if (groups.length !== 5 || groups.some(seg => !/^0{1,4}$/.test(seg))) return null;
      if (tail === "") return [0, 0, 0, 0];
      if (!/^[0-9a-f]{1,4}$/i.test(tail)) return null;
      const lo = parseInt(tail, 16);
      return [0, 0, (lo >> 8) & 0xff, lo & 0xff];
    }
    if (!tail || tail.includes("::")) return null;
    if (sep === "::") {
      const left = head ? head.split(":") : [];
      if (left.length > 4 || left.some(seg => !/^0{1,4}$/.test(seg))) return null;
    } else {
      if (!head) return null;
      if (head.includes("::")) {
        const halves = head.split("::");
        if (halves.length !== 2) return null;
        const left = halves[0] ? halves[0].split(":") : [];
        const right = halves[1] ? halves[1].split(":") : [];
        if (left.length + right.length >= 5) return null;
        if ([...left, ...right].some(seg => !/^0{1,4}$/.test(seg))) return null;
      } else {
        const groups = head.split(":");
        if (groups.length !== 5 || groups.some(seg => !/^0{1,4}$/.test(seg))) return null;
      }
    }
    if (tail.includes(".")) {
      const parts = parseStrictIpv4Octets(tail);
      return parts || "invalid";
    }
    const hexParts = tail.split(":");
    if (hexParts.length === 2 && hexParts.every(seg => /^[0-9a-f]{1,4}$/i.test(seg))) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
    }
    return "invalid";
  }

  function isBlockedLocalCspHost(source, { allowPrivateNetwork = false } = {}) {
    try {
      const parsed = new URL(source);
      const host = String(parsed.hostname || "").replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
      if (!host) return true;
      // Loopback is always blocked even for opt-in local-network-visualization-* sandboxes.
      if (host === "localhost" || host === "localhost.localdomain" || host.endsWith(".localhost") || host === "0.0.0.0") return true;
      if (host === "::1" || host === "::") return true;
      if (host.includes(":")) {
        const mappedV4 = extractIpv4FromMappedIpv6(host);
        if (mappedV4 === "invalid") return true;
        if (Array.isArray(mappedV4)) {
          if (isAlwaysBlockedIpv4Octets(mappedV4[0], mappedV4[1], mappedV4[2])) return true;
          return !allowPrivateNetwork && isPrivateLanIpv4Octets(mappedV4[0], mappedV4[1]);
        }
        if (/^ff[0-9a-f]{2}:/.test(host) || /^2001:0?db8:/.test(host)) {
          return true;
        }
        if (/^(?:(?:fc|fd)[0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(host)) {
          return !allowPrivateNetwork;
        }
      }
      if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan") || host.endsWith(".home.arpa")) {
        return !allowPrivateNetwork;
      }
      const parts = parseStrictIpv4Octets(host);
      if (parts) {
        if (isAlwaysBlockedIpv4Octets(parts[0], parts[1], parts[2])) return true;
        return !allowPrivateNetwork && isPrivateLanIpv4Octets(parts[0], parts[1]);
      }
      return false;
    } catch {
      return true;
    }
  }

  function sanitizeCspSources(sources, { allowNetwork = true, allowPrivateNetwork = false } = {}) {
    const out = [];
    const seen = new Set();
    for (const raw of Array.isArray(sources) ? sources : []) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (!trimmed || /[\s;,'\r\n\0]/.test(trimmed)) continue;
      if (trimmed === "blob:" || trimmed === "data:") {
        if (!seen.has(trimmed)) { seen.add(trimmed); out.push(trimmed); }
        continue;
      }
      if (!allowNetwork) continue;
      if (/^(?:https?|wss?):\/\/[^\s;,'"]+$/i.test(trimmed) && !isBlockedLocalCspHost(trimmed, { allowPrivateNetwork })) {
        if (!seen.has(trimmed)) { seen.add(trimmed); out.push(trimmed); }
      }
    }
    return out;
  }

  function buildDocumentCsp(csp, { disableNetworkRequests = false, disableNetwork = false, allowPrivateNetwork = false } = {}) {
    const blockNetwork = disableNetworkRequests === true
      || disableNetwork === true
      || csp?.disableNetworkRequests === true
      || csp?.disableNetwork === true;
    const allowNetwork = !blockNetwork;
    const allowPrivateConnect = allowNetwork && allowPrivateNetwork === true;
    const hasCustomCsp = csp && typeof csp === "object";
    const includeDefaults = !hasCustomCsp || csp.includeDefaultDomains !== false;
    const baseResourceSources = hasCustomCsp && Array.isArray(csp.resourceDomains)
      ? (includeDefaults ? [...defaultResourceDomains, ...csp.resourceDomains] : csp.resourceDomains)
      : defaultResourceDomains;
    const resourceSources = sanitizeCspSources(["blob:", "data:", ...baseResourceSources], { allowNetwork });
    const connectSources = sanitizeCspSources(
      hasCustomCsp && Array.isArray(csp.connectDomains) ? ["blob:", "data:", ...csp.connectDomains] : ["blob:", "data:"],
      { allowNetwork, allowPrivateNetwork: allowPrivateConnect },
    );
    const frameSources = sanitizeCspSources(
      hasCustomCsp && Array.isArray(csp.frameDomains) ? csp.frameDomains : [],
      { allowNetwork },
    );
    const baseUriSources = sanitizeCspSources(
      hasCustomCsp && Array.isArray(csp.baseUriDomains) ? csp.baseUriDomains : [],
      { allowNetwork },
    );
    const resourceToken = resourceSources.length > 0 ? resourceSources.join(" ") : "'none'";
    const connectToken = connectSources.length > 0 ? connectSources.join(" ") : "'none'";
    const frameToken = frameSources.length > 0 ? frameSources.join(" ") : "'none'";
    const baseUriToken = baseUriSources.length > 0 ? baseUriSources.join(" ") : "'none'";
    return [
      "default-src 'none'",
      `base-uri ${baseUriToken}`,
      "object-src 'none'",
      "form-action 'none'",
      `frame-src ${frameToken}`,
      `script-src 'unsafe-inline' 'unsafe-eval' ${resourceToken}`,
      `style-src 'unsafe-inline' ${resourceToken}`,
      `img-src ${resourceToken}`,
      `font-src ${resourceToken}`,
      `media-src ${resourceToken}`,
      `connect-src ${connectToken}`,
      "worker-src blob:",
    ].join("; ");
  }

  const documentCsp = buildDocumentCsp();

  class EventIterator {
    pending = [];
    events = [];
    ended = false;
    push(value) {
      if (this.ended) return;
      const next = this.pending.shift();
      if (next) next.resolve({ done: false, value }); else this.events.push(value);
    }
    next() {
      if (this.events.length > 0) return Promise.resolve({ done: false, value: this.events.shift() });
      if (this.ended) return Promise.resolve({ done: true, value: undefined });
      return new Promise((resolve, reject) => this.pending.push({ resolve, reject }));
    }
    finish() {
      this.ended = true;
      for (const next of this.pending.splice(0)) next.resolve({ done: true, value: undefined });
    }
    return() {
      this.events.length = 0;
      this.finish();
      return Promise.resolve({ done: true, value: undefined });
    }
    throw(error) {
      this.ended = true;
      this.events.length = 0;
      for (const next of this.pending.splice(0)) next.reject(error);
      return Promise.reject(error);
    }
  }

  /** This SDK executes inside the authored document. Electron stays in preload. */
  function installWidgetSdk({ runId, channelToken, widgetId, initialGlobals, disableExternalNavigation = false }) {
    const { port1: port, port2: remote } = new MessageChannel();
    const calls = new Map();
    let disposed = false;
    const globals = { ...initialGlobals };
    const apply = update => {
      Object.assign(globals, update);
      globalThis.dispatchEvent(new CustomEvent("openai:set_globals", { detail: { globals: update } }));
    };
    const call = (name, ...args) => new Promise((resolve, reject) => {
      if (disposed) {
        reject(Object.assign(Error("MCP sandbox RPC aborted."), { name: "AbortError" }));
        return;
      }
      const { port1: response, port2: transferred } = new MessageChannel();
      let finished = false;
      let timer;
      const finish = (callback, value) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        calls.delete(response);
        response.onmessage = null;
        response.close();
        callback(value);
      };
      calls.set(response, () => {
        response.postMessage(["ABORT"]);
        finish(reject, Object.assign(Error("MCP sandbox RPC aborted."), { name: "AbortError" }));
      });
      timer = setTimeout(() => finish(reject,
        Object.assign(Error("MCP sandbox RPC timed out."), { name: "TimeoutError" })), 30_000);
      response.onmessage = event => {
        const [type, value] = event.data;
        if (type === "RESOLVE") finish(resolve, value);
        else finish(reject, Object.assign(Error(value?.message || "MCP sandbox host call failed."), value));
      };
      try { port.postMessage(["CALL", name, ...args], [transferred]); }
      catch (error) { transferred.close(); finish(reject, error); }
    });
    port.onmessage = event => { if (event.data[0] === "GLOBALS") apply(event.data[1]); };
    port.start();
    const api = {
      callTool: (name, args) => call("callTool", name, args),
      sendFollowUpMessage: payload => call("sendFollowUpMessage", payload),
      openExternal: payload => disableExternalNavigation
        ? Promise.reject(Object.assign(Error("External navigation is disabled for this visualization."), { name: "SecurityError" }))
        : call("openExternal", payload),
      requestDisplayMode: async payload => {
        const result = await call("requestDisplayMode", payload);
        apply({ displayMode: result.mode });
        return result;
      },
      setWidgetState: async state => {
        apply({ widgetState: state });
        const result = await call("updateWidgetState", widgetId, state);
        // Ordinary p99M.tD acknowledges a persisted update with void.
        if (result !== undefined) throw Object.assign(Error("The host could not persist the model context update"), {
          code: -32000, data: { code: result?.code ?? "update_model_context_persistence_failed",
            retryable: result?.retryable ?? true },
        });
      },
    };
    globalThis.openai = new Proxy(api, {
      get(target, property) { return property in target ? target[property] : globals[property]; },
      set(_target, property, value) { globals[property] = value; return true; },
      ownKeys(target) { return [...new Set([...Reflect.ownKeys(target), ...Reflect.ownKeys(globals)])]; },
      getOwnPropertyDescriptor() { return { configurable: true, enumerable: true }; },
    });
    let fatalError = false;
    const onError = event => {
      if (disposed) return;
      if (event.target === globalThis) {
        fatalError = true;
        port.postMessage(["EVENT", { type: "error", errorSource: "runtime",
          error: { name: event.error?.name, message: event.message || "Inline visualization failed" } }]);
      }
    };
    const onUnhandledRejection = event => {
      if (disposed) return;
      fatalError = true;
      const reason = event?.reason;
      const name = reason instanceof Error ? reason.name : (typeof reason?.name === "string" ? reason.name : "UnhandledRejection");
      const message = reason instanceof Error
        ? reason.message
        : (typeof reason?.message === "string" ? reason.message : String(reason || "Unhandled promise rejection"));
      port.postMessage(["EVENT", { type: "error", errorSource: "runtime", error: { name, message } }]);
    };
    const dispose = () => {
      disposed = true;
      globalThis.removeEventListener("pagehide", dispose);
      globalThis.removeEventListener("error", onError);
      globalThis.removeEventListener("unhandledrejection", onUnhandledRejection);
      for (const abort of calls.values()) abort();
      port.onmessage = null;
      port.close();
    };
    globalThis.addEventListener("pagehide", dispose, { once: true });
    globalThis.addEventListener("error", onError);
    globalThis.addEventListener("unhandledrejection", onUnhandledRejection);
    try {
      globalThis.parent.postMessage({ type: "minicode-visualization-runtime-connect", runId, channelToken, port: remote }, "*", [remote]);
    } catch (error) { remote.close(); dispose(); throw error; }
    const rendered = () => {
      // Execution reaches this callback after the authored DOM and scripts have
      // loaded. Host init and webview load do not emit this generator status.
      port.postMessage(["EVENT", { type: "environment_status", status: 2 }]);
      port.postMessage(["EVENT", { type: "run_complete", wasFatalError: fatalError }]);
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", rendered, { once: true });
    else queueMicrotask(rendered);
  }

  function create(target, hostCall) {
    let current = null;
    let globals = {};
    const disposeDocument = () => {
      if (current === null) return;
      const document = current;
      current = null;
      target.removeEventListener("message", document.receive);
      for (const [response, request] of document.requests) {
        request.abort();
        response.onmessage = null;
        response.postMessage(["REJECT", { message: "MCP sandbox RPC aborted.", name: "AbortError" }]);
        response.close();
      }
      document.requests.clear();
      document.channel?.close(); document.frame.remove(); document.iterator.return();
    };
    const setGlobals = update => {
      Object.assign(globals, update);
      current?.channel?.postMessage(["GLOBALS", update]);
    };
    const setTheme = theme => {
      target.document.documentElement.style.colorScheme = theme;
      setGlobals({ theme });
    };
    const run = payload => {
      disposeDocument();
      const runId = target.crypto.randomUUID();
      const channelToken = target.crypto.randomUUID();
      const frame = target.document.createElement("iframe");
      // Never combine allow-scripts + allow-same-origin on a srcdoc iframe:
      // omitting allow-same-origin keeps the authored document in an opaque origin,
      // preventing DOM/runtime escape into bootstrap.html.
      frame.setAttribute("sandbox", "allow-scripts");
      frame.setAttribute("referrerpolicy", "no-referrer");
      frame.setAttribute("allow", "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-write 'none'");
      frame.title = "Interactive visualization";
      const iterator = new EventIterator();
      const runState = { frame, iterator, channel: null, receive: null, requests: new Map() };
      const initialGlobals = { ...globals, displayMode: payload.displayMode, maxWidth: payload.maxWidth,
        maxHeight: payload.maxHeight, theme: payload.theme, widgetState: payload.widgetState,
        toolInput: payload.toolInput, toolOutput: payload.toolOutput,
        toolResponseMetadata: payload.toolResponseMetadata, userAgent: payload.userAgent };
      runState.receive = event => {
        const message = event.data;
        const origin = typeof event.origin === "string" ? event.origin : "";
        const originAllowed = !origin || origin === "null" || (target.location?.origin && origin === target.location.origin);
        const transferredPort = (Array.isArray(event.ports) && event.ports[0]) || message?.port;
        if (current !== runState || !originAllowed || event.source !== frame.contentWindow
          || message?.type !== "minicode-visualization-runtime-connect" || message.runId !== runId
          || message.channelToken !== channelToken
          || !transferredPort || runState.channel !== null) return;
        runState.channel = transferredPort;
        transferredPort.onmessage = async request => {
          const [type, name, ...args] = request.data;
          if (type === "EVENT") {
            if (iterator.ended && name?.type === "error") {
              void Promise.resolve().then(() => hostCall("notifyEnvironmentError", [name.error], new AbortController().signal)).catch(() => {});
              return;
            }
            iterator.push(name);
            if (name.type === "run_complete") iterator.finish();
            return;
          }
          const [response] = request.ports;
          if (type !== "CALL" || response === undefined) return;
          const abort = new AbortController();
          runState.requests.set(response, abort);
          response.onmessage = message => {
            if (Array.isArray(message.data) && message.data[0] === "ABORT") abort.abort();
          };
          response.start();
          try {
            const result = await hostCall(name, args, abort.signal);
            if (runState.requests.has(response)) response.postMessage(["RESOLVE", result]);
          }
          catch (error) {
            if (runState.requests.has(response)) response.postMessage(["REJECT", error instanceof Error
              ? { message: error.message, name: error.name,
                ...(typeof error.code === "number" ? { code: error.code } : {}),
                ...(error.data === undefined ? {} : { data: error.data }) } : error]);
          }
          finally {
            if (runState.requests.delete(response)) { response.onmessage = null; response.close(); }
          }
        };
        transferredPort.start();
      };
      current = runState;
      target.addEventListener("message", runState.receive);
      const document = new target.DOMParser().parseFromString(payload.html, "text/html");
      const meta = document.createElement("meta");
      meta.httpEquiv = "Content-Security-Policy";
      let isLocalNetworkSandbox = false;
      try {
        const hash = typeof target.location?.hash === "string" ? target.location.hash.replace(/^#/, "") : "";
        const sandboxId = new URLSearchParams(hash).get("sandboxId") || "";
        isLocalNetworkSandbox = /^local-network-visualization-[0-9a-f]{16}$/.test(sandboxId);
      } catch {}
      meta.content = buildDocumentCsp(payload.csp, {
        disableNetworkRequests: payload.disableNetworkRequests === true,
        disableNetwork: payload.disableNetwork === true,
        allowPrivateNetwork: payload.allowPrivateNetwork === true && isLocalNetworkSandbox,
      });
      const script = document.createElement("script");
      script.textContent = `(${installWidgetSdk.toString()})(${JSON.stringify({
        runId,
        channelToken,
        widgetId: payload.widgetId,
        initialGlobals,
        disableExternalNavigation: payload.disableExternalNavigation === true,
      }).replaceAll("<", "\\u003c")});`;
      document.head.prepend(meta, script);
      frame.srcdoc = "<!doctype html>" + document.documentElement.outerHTML;
      target.document.body.append(frame);
      return iterator;
    };
    return { run, setGlobals, setTheme, dispose: disposeDocument };
  }

  const api = { create, EventIterator, documentCsp, buildDocumentCsp, installWidgetSdk };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.MiniCodeVisualizationRuntime = api;
})();
