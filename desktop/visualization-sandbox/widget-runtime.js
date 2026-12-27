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

  function parseIpv6Hextets(host) {
    if (typeof host !== "string" || !host) return null;
    const compressionIndex = host.indexOf("::");
    let leftTokens;
    let rightTokens = null;
    if (compressionIndex !== -1) {
      if (host.indexOf("::", compressionIndex + 1) !== -1) return null;
      const leftRaw = host.slice(0, compressionIndex);
      const rightRaw = host.slice(compressionIndex + 2);
      leftTokens = leftRaw ? leftRaw.split(":") : [];
      rightTokens = rightRaw ? rightRaw.split(":") : [];
    } else {
      leftTokens = host.split(":");
    }
    const parseTokens = (tokens, allowIpv4Tail) => {
      const out = [];
      for (let i = 0; i < tokens.length; i += 1) {
        const seg = tokens[i];
        if (!seg) return null;
        if (seg.includes(".")) {
          if (!allowIpv4Tail || i !== tokens.length - 1) return null;
          const ipv4 = parseStrictIpv4Octets(seg);
          if (!ipv4) return null;
          out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
        } else {
          if (!/^[0-9a-f]{1,4}$/i.test(seg)) return null;
          out.push(parseInt(seg, 16));
        }
      }
      return out;
    };
    const left = parseTokens(leftTokens, rightTokens === null);
    if (!left) return null;
    if (rightTokens === null) return left.length === 8 ? left : null;
    const right = parseTokens(rightTokens, true);
    if (!right) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    return [...left, ...new Array(missing).fill(0), ...right];
  }

  function isLoopbackIpv6Hextets(h) {
    return h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0
      && h[4] === 0 && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1);
  }

  function isAlwaysBlockedNonLoopbackIpv6Hextets(h) {
    return (
      // Deprecated IPv4-compatible ::/96 (excluding :: and ::1, handled as loopback)
      (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0
        && !(h[6] === 0 && (h[7] === 0 || h[7] === 1)))
      // RFC 8215 local-use NAT64 64:ff9b:1::/48
      || (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001)
      // RFC 3849 documentation 2001:db8::/32
      || (h[0] === 0x2001 && h[1] === 0x0db8)
      // Multicast ff00::/8
      || ((h[0] & 0xff00) === 0xff00)
    );
  }

  function isPrivateLanIpv6Hextets(h) {
    // ULA fc00::/7 or link-local fe80::/10
    return (h[0] & 0xfe00) === 0xfc00 || (h[0] & 0xffc0) === 0xfe80;
  }

  function extractIpv4FromMappedIpv6(host, hextets) {
    const h = hextets === undefined ? parseIpv6Hextets(host) : hextets;
    if (h) {
      if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
        return [(h[6] >> 8) & 0xff, h[6] & 0xff, (h[7] >> 8) & 0xff, h[7] & 0xff];
      }
      return null;
    }
    // Fail closed for valid IPv4-mapped prefix + malformed dotted-quad tail (e.g. 0::ffff:127.0.0.+1).
    const dottedMatch = /^(.*?)((?:::)|:)ffff:([^:]*\.[^:]*)$/i.exec(host);
    if (!dottedMatch) return null;
    const [, head, sep, tail] = dottedMatch;
    if (!tail) return null;
    const prefix = parseIpv6Hextets(`${head}${sep}ffff:0:0`);
    if (prefix && prefix[0] === 0 && prefix[1] === 0 && prefix[2] === 0 && prefix[3] === 0 && prefix[4] === 0 && prefix[5] === 0xffff) {
      return "invalid";
    }
    return null;
  }

  function isBlockedLocalCspHost(source, { allowPrivateNetwork = false } = {}) {
    try {
      const parsed = new URL(source);
      let host = String(parsed.hostname || "").trim();
      if (host.startsWith("[") && host.endsWith("]")) {
        host = host.slice(1, -1).trim();
      }
      host = host.replace(/\.+$/, "").toLowerCase();
      if (!host) return true;
      if (host.includes(":")) {
        const hextets = parseIpv6Hextets(host);
        if (hextets) {
          if (isLoopbackIpv6Hextets(hextets)) return true;
          const mappedV4 = extractIpv4FromMappedIpv6(host, hextets);
          if (Array.isArray(mappedV4)) {
            if (isAlwaysBlockedIpv4Octets(mappedV4[0], mappedV4[1], mappedV4[2])) return true;
            return !allowPrivateNetwork && isPrivateLanIpv4Octets(mappedV4[0], mappedV4[1]);
          }
          if (isAlwaysBlockedNonLoopbackIpv6Hextets(hextets)) return true;
          if (isPrivateLanIpv6Hextets(hextets)) return !allowPrivateNetwork;
          return false;
        }
        const mappedV4 = extractIpv4FromMappedIpv6(host, null);
        if (mappedV4 === "invalid") return true;
        // Fail-closed fallback for unparseable/zone-ID IPv6 prefixes (e.g. ffff:10.0.0.1) in raw non-URL CSP inputs.
        if (/^ff[0-9a-f]{2}:/.test(host) || /^2001:0?db8:/.test(host)) {
          return true;
        }
        if (/^(?:(?:fc|fd)[0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(host)) {
          return !allowPrivateNetwork;
        }
        return false;
      }
      // Loopback is always blocked even for opt-in local-network-visualization-* sandboxes.
      if (host === "localhost" || host === "localhost.localdomain" || host.endsWith(".localhost") || host === "0.0.0.0") return true;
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
