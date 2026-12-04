"use strict";

// Browser Use's public raw-CDP gate is narrower than its internal debugger.
const RAW_DOMAINS = new Set(["Accessibility", "Audits", "Console", "CSS", "Debugger", "DOM", "DOMDebugger", "DOMSnapshot",
  "Emulation", "Fetch", "IO", "Input", "Inspector", "Log", "Network", "Overlay", "Page", "Performance", "Profiler", "Runtime", "Tracing", "WebAudio"]);
const BLOCKED_METHODS = new Set(["DOM.getFileInfo", "DOM.setFileInputFiles", "Input.dispatchKeyEvent", "Input.setInterceptDrags",
  "Input.dispatchDragEvent", "Network.clearBrowserCookies", "Network.deleteDeviceBoundSession", "Network.enableDeviceBoundSessions",
  "Network.getAllCookies", "Network.getResponseBody", "Network.getResponseBodyForInterception", "Network.setCookieControls", "Network.setExtraHTTPHeaders",
  "Network.setRequestInterception", "Network.takeResponseBodyForInterceptionAsStream", "Network.continueInterceptedRequest",
  "Network.getCertificate", "Network.loadNetworkResource", "Network.replayXHR", "Page.addScriptToEvaluateOnLoad",
  "Page.addScriptToEvaluateOnNewDocument", "Page.crash", "Page.disable", "Page.getNavigationHistory", "Page.resetNavigationHistory",
  "Page.setAdBlockingEnabled", "Page.setBypassCSP", "Page.setDocumentContent", "Page.setDownloadBehavior", "Page.setInterceptFileChooserDialog",
  "Page.setRPHRegistrationMode", "Page.setSPCTransactionMode", "Tracing.requestMemoryDump", "Page.navigate", "Page.navigateToHistoryEntry", "Fetch.disable"]);

function assertRawCdpMethod(method, params = {}) {
  const domain = method.slice(0, method.indexOf("."));
  const trace = params.traceConfig;
  const prohibitedParams = (method === "Fetch.continueResponse" || method === "Fetch.fulfillRequest") && params.binaryResponseHeaders != null
    || method === "Fetch.continueRequest" && params.headers != null
    || method === "Network.configureDurableMessages" && params.maxTotalBufferSize != null
    || method === "Network.enable" && params.enableDurableMessages === true
    || method === "Page.createIsolatedWorld" && params.grantUniveralAccess === true
    || method === "Page.reload" && params.scriptToEvaluateOnLoad != null
    || method === "Tracing.start" && (params.perfettoConfig != null || params.tracingBackend === "system"
      || typeof params.options === "string" && params.options.split(",").some(option => option.trim() === "enable-systrace")
      || trace && (trace.enableSystrace === true || trace.memoryDumpConfig != null));
  if (!RAW_DOMAINS.has(domain) || BLOCKED_METHODS.has(method) || prohibitedParams
    || domain === "Input" && !["Input.dispatchMouseEvent", "Input.insertText"].includes(method)) {
    const guidance = method === "DOM.setFileInputFiles" ? " Use upload_files for the original file input."
      : method === "Page.navigate" ? " Use navigate so the destination can be authorized."
      : method === "Page.reload" ? " Use the browser's reload action." : "";
    throw new Error(`This method is not supported through raw CDP.${guidance}`);
  }
  if (method === "Fetch.enable" && (!Array.isArray(params.patterns) || params.patterns.length === 0 || params.patterns.some(pattern =>
    !pattern || typeof pattern.resourceType !== "string" || !pattern.resourceType.trim() || pattern.resourceType === "Document"))) {
    throw new Error("Use explicit non-Document resourceType patterns; Browser Use owns document navigation.");
  }
}

function stringUrl(method, object, key, label = key, required = false) {
  if (!Object.hasOwn(object, key)) {
    if (required) throw new Error(`${method} ${label} is required so Browser Use can authorize the affected origin.`);
    return [];
  }
  if (typeof object[key] !== "string") throw new Error(`${method} ${label} must be a string when set.`);
  return [object[key]];
}

function cookieUrls(method, cookie, prefix = "") {
  for (const key of ["domain", "sourcePort", "sourceScheme"]) if (Object.hasOwn(cookie, key)) {
    throw new Error(`${method} ${prefix}${key} is not supported; use ${prefix}url so Browser Use can authorize the affected origin.`);
  }
  const urls = stringUrl(method, cookie, "url", `${prefix}url`, true);
  if (cookie.partitionKey != null) {
    if (typeof cookie.partitionKey !== "object" || Array.isArray(cookie.partitionKey)) throw new Error(`${method} ${prefix}partitionKey must be an object when set.`);
    urls.push(...stringUrl(method, cookie.partitionKey, "topLevelSite", `${prefix}partitionKey.topLevelSite`));
  }
  return urls;
}

function rawCdpSubjectUrls(method, params = {}) {
  assertRawCdpMethod(method, params);
  if (method === "Fetch.continueRequest") return stringUrl(method, params, "url");
  if (method === "Network.setCookie" || method === "Network.deleteCookies") return cookieUrls(method, params);
  if (method === "Page.deleteCookie") return stringUrl(method, params, "url", "url", true);
  if (method === "Network.setCookies") {
    if (params.cookies == null) return [];
    if (!Array.isArray(params.cookies)) throw new Error(`${method} cookies must be an array when set.`);
    return params.cookies.flatMap((cookie, index) => {
      if (!cookie || typeof cookie !== "object" || Array.isArray(cookie)) throw new Error(`${method} cookies[${index}] must be an object.`);
      return cookieUrls(method, cookie, `cookies[${index}].`);
    });
  }
  if (method === "Network.getCookies") {
    if (!Array.isArray(params.urls) || params.urls.length === 0 || params.urls.some(url => typeof url !== "string")) {
      throw new Error(`${method} urls must include at least one URL so Browser Use can authorize every affected origin.`);
    }
    return params.urls;
  }
  if (method === "Fetch.continueResponse" || method === "Fetch.fulfillRequest") {
    if (params.responseHeaders == null) return [];
    if (!Array.isArray(params.responseHeaders) || params.responseHeaders.some(header =>
      !header || typeof header.name !== "string" || typeof header.value !== "string")) {
      throw new Error(`${method} responseHeaders entries must include string name and value fields.`);
    }
    return params.responseHeaders.filter(header => header.name.trim().toLowerCase() === "location").map(header => header.value);
  }
  return [];
}

module.exports = { assertRawCdpMethod, rawCdpSubjectUrls };
