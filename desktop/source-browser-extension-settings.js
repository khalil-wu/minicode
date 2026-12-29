"use strict";

// 49173 webview/assets/async/188643.b1c3270cca.js, eIUT + SOMd.
// This endpoint belongs to the authenticated browser extension. It never
// reads, migrates or writes the local in-app browser permissions document.
const { awaitWithSignal } = require("./source-app-server-auth");
const { AuthenticatedFetchError } = require("./source-access-inputs");
const { readBrowserUseRequirements } = require("./browser-use-permissions");
const { parseRequirements, allowsExtension, allowsDefault, allowsGlobalApproval, allowsSite, webMcpAvailable } =
  require("./source-browser-requirements");

const settingsPath = "/wham/browser/settings";
const approvals = { origin: "approval_mode", download: "download_approval_mode", upload: "upload_approval_mode" };
const resources = { origin: "origin", download: "download", upload: "upload", webMcp: "webmcp" };
const decisions = { default: null, allow: "allow", block: "deny" };
const history = { alwaysAsk: "always_ask", neverAsk: "never_ask", disabled: "disabled" };
const activeWrites = new WeakSet();
const unavailable = reason => ({ status: "unavailable", reason });
const failure = (write, httpStatus = null) => ({ status: "error", httpStatus,
  message: write ? "Could not save browser extension settings" : "Could not load browser extension settings" });
const record = value => value != null && typeof value === "object" && !Array.isArray(value);
const validPattern = text => typeof text === "string" && text.length > 0 && text.length <= 8192
  && Array.from(text).length <= 4096 && !/[\p{White_Space}\p{C}]/u.test(text);
const validRevision = value => (typeof value === "string" && value.length > 0)
  || (Number.isSafeInteger(value) && value >= 0);
const sameOwner = (a, b) => a?.accountId === b.accountId && a?.userId === b.userId;
function validate(value) {
  if (!value) throw new TypeError("Invalid browser extension settings");
}

// Keep only the fields consumed by the extension matrix. Unknown fields,
// including account data, never cross the renderer boundary.
function readDocument(data) {
  validate(record(data) && validRevision(data.revision) && record(data.preferences) && record(data.rules));
  const { preferences: p } = data;
  const preferences = {};
  for (const key of [...Object.values(approvals), "history_approval_mode"]) {
    const mode = p[key] ?? "always_ask";
    validate(mode === "always_ask" || mode === "never_ask" || (key === "history_approval_mode" && mode === "disabled"));
    preferences[key] = mode;
  }
  for (const key of ["webmcp_enabled", "full_cdp_access_enabled"]) {
    const value = p[key] ?? (key === "webmcp_enabled");
    validate(typeof value === "boolean");
    preferences[key] = value;
  }
  const rules = {};
  for (const resource of Object.values(resources)) {
    const values = data.rules[resource] ?? {};
    validate(record(values));
    const entries = Object.entries(values);
    for (const [pattern, decision] of entries) validate(validPattern(pattern) && (decision === "allow" || decision === "deny"));
    rules[resource] = new Map(entries);
  }
  return { revision: data.revision, preferences, rules };
}

function capabilities(requirements, plan, local) {
  const enabled = allowsExtension(requirements);
  const global = enabled && allowsGlobalApproval(requirements) && local.allowGlobalPersistentApproval;
  const tools = enabled && webMcpAvailable(false, requirements?.browserUse?.allowWebmcp, plan);
  const fullCdp = enabled && local.allowFullCdp && requirements?.featureRequirements?.browser_use_full_cdp_access !== false;
  return {
    enabled, global, tools, fullCdp,
    history: enabled && allowsDefault(requirements, "history"),
    autoApprove: global && allowsDefault(requirements, "persistentApproval"),
    defaultAllowed: resource => enabled && (resource !== "webMcp" || tools)
      && allowsDefault(requirements, resource === "webMcp" ? "origin" : resource),
    siteAllowed: (origin, resource) => enabled && (resource !== "webMcp" || tools)
      && allowsSite(requirements, origin, resource === "webMcp" ? "origin" : resource)
      && allowsSite(requirements, origin, "persistentApproval"),
  };
}

function project(identity, doc, policy) {
  const { preferences: p, rules, revision } = doc;
  const blockingRules = [];
  const defaults = { fullCdp: "block" };
  const sites = new Map();
  for (const [resource, key] of Object.entries(resources)) {
    const allowed = policy.defaultAllowed(resource);
    if (!allowed) blockingRules.push({ resource, managed: true });
    defaults[resource] = !allowed ? "block" : resource === "webMcp"
      ? p.webmcp_enabled ? "allow" : "block"
      : policy.autoApprove && p[approvals[resource]] === "never_ask" ? "allow" : "ask";
    for (const [origin, decision] of rules[key]) {
      if (!sites.has(origin)) sites.set(origin, { origin, values: {
        origin: "default", download: "default", upload: "default", webMcp: "default", fullCdp: "default",
      } });
      sites.get(origin).values[resource] = decision === "allow" ? "allow" : "block";
    }
  }
  for (const site of sites.values()) for (const resource of Object.keys(resources)) {
    if (!policy.siteAllowed(site.origin, resource)) blockingRules.push({ resource, origin: site.origin, managed: true });
  }
  const mode = p.history_approval_mode;
  return { identity, revision, settings: {
    chromeHistoryApprovalMode: !policy.history || mode === "disabled" ? "disabled"
      : mode === "never_ask" && policy.global ? "neverAsk" : "alwaysAsk",
    fullCdpAccessEnabled: policy.fullCdp && p.full_cdp_access_enabled,
    fullCdpBlockedByPolicy: !policy.fullCdp,
    managedByPolicy: !policy.enabled,
    webMcpEnabled: policy.tools && p.webmcp_enabled,
    defaults, sites: [...sites.values()], blockingRules,
    extension: { history: policy.history, autoApproveHistory: policy.global, autoApprove: policy.autoApprove, tools: policy.tools },
  } };
}

function patchDocument(doc, mutation, policy) {
  validate(policy.enabled && record(mutation));
  const output = { expected_revision: doc.revision };
  if (mutation.operation === "preferences") {
    const keys = Object.keys(mutation).filter(key => key !== "operation");
    validate(keys.length === 1);
    const key = keys[0], value = mutation[key];
    if (key === "chromeHistoryApprovalMode") {
      validate(policy.history && typeof value === "string" && Object.hasOwn(history, value) && (value !== "neverAsk" || policy.global));
      output.preferences = { history_approval_mode: history[value] };
    } else if (key === "fullCdpAccessEnabled") {
      validate(policy.fullCdp && typeof value === "boolean");
      output.preferences = { full_cdp_access_enabled: value };
    } else {
      validate(key === "webMcpEnabled" && policy.tools && typeof value === "boolean");
      output.preferences = { webmcp_enabled: value };
    }
  } else if (mutation.operation === "default") {
    const { resource, value } = mutation;
    validate(typeof resource === "string" && Object.hasOwn(resources, resource) && policy.defaultAllowed(resource));
    if (resource === "webMcp") {
      validate(value === "allow" || value === "block");
      output.preferences = { webmcp_enabled: value === "allow" };
    } else {
      validate(value === "ask" || (value === "allow" && policy.autoApprove));
      output.preferences = { [approvals[resource]]: value === "allow" ? "never_ask" : "always_ask" };
    }
  } else {
    const { operation, origin, values } = mutation;
    validate(validPattern(origin) && (operation === "remove" || (operation === "site" && record(values))));
    const changes = operation === "remove" ? Object.keys(resources).map(resource => [resource, "default"]) : Object.entries(values);
    validate(changes.length > 0);
    output.rule_updates = [];
    for (const [resource, value] of changes) {
      validate(Object.hasOwn(resources, resource) && typeof value === "string" && Object.hasOwn(decisions, value));
      const key = resources[resource];
      if (value === "default" && !doc.rules[key].has(origin)) continue;
      validate(value === "default" || policy.siteAllowed(origin, resource));
      output.rule_updates.push({ resource: key, pattern: origin, decision: decisions[value] });
    }
    if (!output.rule_updates.length) return null;
  }
  return output;
}

// Capture the local owner before touching cloud data. Never accept an account,
// path, request header or revision from the renderer as an authority.
async function requestBrowserExtensionSettings(inputs, write, request, isLocal) {
  if (!inputs || !isLocal()) return unavailable("connection");
  const { registry, localConnection: local, queryClient } = inputs;
  const connected = () => !inputs.disposed && registry.getMaybeConnection("local") === local;
  const timeout = AbortSignal.timeout(10000);
  let retired;
  try {
    validate(record(request) && typeof request.language === "string" && /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,3}$/.test(request.language));
    if (!connected()) return unavailable("connection");
    const principal = await awaitWithSignal(local.getRequestAuthenticatedPrincipal(), timeout);
    if (!principal || !connected() || !isLocal()) return unavailable("identity");
    const identity = { accountId: principal.accountId, userId: principal.userId };
    if (write && !sameOwner(request.identity, identity)) return unavailable("identity");
    retired = inputs.retirement.signal;
    const signal = AbortSignal.any([retired, timeout]);
    const current = () => connected() && !signal.aborted && isLocal()
      && sameOwner(local.getCachedAuthenticatedPrincipal(), identity);
    const assertCurrent = () => { if (!current()) throw new DOMException("Owner changed", "AbortError"); };
    const readOwner = async () => {
      const context = await awaitWithSignal(inputs.readContext("local"), signal);
      assertCurrent();
      if (context?.identity.kind !== "chatgpt" || !sameOwner(context.identity, identity)) throw new DOMException("Owner changed", "AbortError");
      return context.executionHostKey;
    };
    const hostKey = await readOwner();
    const { language } = request;
    const force = !write && request.force === true;
    const info = await inputs.readAccountInfo(force);
    if (!current() || info.status !== "ready" || !info.data.hasChatGptToken
      || info.data.accountId !== identity.accountId || info.data.authenticatedUserId !== identity.userId) return unavailable("identity");
    const inventory = await inputs.readAccounts(language, force);
    assertCurrent();
    if (inventory.status !== "ready") return failure(write);
    const account = inventory.data.accounts?.find(entry => entry.id === identity.accountId);
    if (!account?.structure || account.is_deactivated || account.can_access_with_session === false) return unavailable("identity");
    const key = ["browser-settings", identity.userId, identity.accountId, hostKey];
    const configKey = ["browser-cloud-requirements", identity.userId, identity.accountId, hostKey];
    const fetchJson = (path, requestSignal, body) => {
      assertCurrent();
      return inputs.fetchAuthenticatedJson(path, {
        signal: requestSignal, requestProfile: { kind: "codex", language },
        expectedPrincipal: identity, onDispatch: assertCurrent, redirect: "error", retry: false,
        ...body && { method: "PATCH", body },
      });
    };
    const query = (queryKey, staleTime, endpoint, parse) => queryClient.fetchQuery({
      queryKey, staleTime: force ? 0 : staleTime, retry: false,
      queryFn: ({ signal: querySignal }) => {
        const combined = AbortSignal.any([retired, querySignal, AbortSignal.timeout(10000)]);
        return awaitWithSignal(fetchJson(endpoint, combined), combined).then(parse);
      },
    });
    const requirements = account.structure === "personal" ? null
      : await awaitWithSignal(query(configKey, 300000, "/wham/config/bundle", parseRequirements), signal);
    assertCurrent();
    const policy = capabilities(requirements, info.data.plan, readBrowserUseRequirements());
    let doc;
    if (!write) {
      doc = await awaitWithSignal(query(key, 60000, settingsPath, readDocument), signal);
    } else {
      const cached = queryClient.getQueryState(key);
      if (activeWrites.has(inputs) || !cached?.data || cached.isInvalidated || cached.data.revision !== request.expectedRevision) {
        return failure(true, 409);
      }
      doc = cached.data;
      const patch = patchDocument(doc, request.mutation, policy);
      if (patch) {
        activeWrites.add(inputs);
        try {
          await queryClient.cancelQueries({ queryKey: key });
          assertCurrent();
          if (queryClient.getQueryData(key) !== cached.data) return failure(true, 409);
          doc = readDocument(await awaitWithSignal(fetchJson(settingsPath, signal, patch), signal));
          await queryClient.cancelQueries({ queryKey: key });
          assertCurrent();
          queryClient.setQueryData(key, doc);
        } catch (error) {
          if (!retired.aborted) await queryClient.invalidateQueries({ queryKey: key });
          throw error;
        } finally {
          activeWrites.delete(inputs);
          if (!retired.aborted) inputs.emit({ type: "browser-settings" });
        }
      }
    }
    if (await readOwner() !== hostKey || queryClient.getQueryData(key) !== doc
      || queryClient.getQueryState(key)?.isInvalidated) return unavailable("retired");
    return { status: "ready", data: project(identity, doc, policy) };
  } catch (error) {
    if (retired?.aborted || !connected() || !isLocal() || error?.name === "AbortError") return unavailable("retired");
    return failure(write, error instanceof AuthenticatedFetchError ? error.status : null);
  }
}

module.exports = { requestBrowserExtensionSettings };
