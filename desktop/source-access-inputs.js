"use strict";

const { QueryClient, sourceZod: rs } = require("./source-access-inputs-dependencies");
const { awaitWithSignal } = require("./source-app-server-auth");

// Exact native accessInputs schemas (mx/mT/mA, mP/m_, fG/fJ).
const requestProfile = rs.gMt("kind", [rs.Ikc({ kind: rs.euz("codex"), language: rs.YjP() }), rs.Ikc({ kind: rs.euz("chatgpt-native"), language: rs.YjP(), deviceId: rs.YjP().min(1), accountId: rs.YjP().optional() }), rs.Ikc({ kind: rs.euz("chatgpt-browser"), language: rs.YjP(), deviceId: rs.YjP().min(1), accountId: rs.YjP().optional() })]);
const chatgptRequestProfile = rs.KCZ([requestProfile.options[1], requestProfile.options[2]]);
const publishedProfile = rs.Ikc({ accountId: rs.YjP().min(1), userId: rs.YjP().min(1), profile: chatgptRequestProfile });
const campaign = rs.Ikc({ plugin_id: rs.YjP().min(1), campaign_id: rs.YjP().min(1) });
const workspaceSettings = rs._H3({ workspace_id: rs.YjP().optional(), plugin_incentives_ui_enabled: rs.zMY().optional(), plugin_incentive_campaigns: rs.YOg(campaign).optional(), beta_settings: rs.g1P(rs.YjP(), rs.zMY()), beta_settings_str: rs.g1P(rs.YjP(), rs.YjP()).optional(), beta_settings_dict: rs.g1P(rs.YjP(), rs.g1P(rs.YjP(), rs.YjP())).optional(), permissions: rs.YOg(rs.YjP()).nullable().optional(), access_request: rs.Ikc({ request_url: rs.YjP(), instructions: rs.YjP().nullable().optional() }).nullable().optional(), file_library_auto_reference_admin_control_retired: rs.zMY().optional(), admin_work_mode_enabled: rs.zMY().optional(), admin_work_local_enabled: rs.zMY().optional(), workspace_banner_available: rs.zMY().optional(), desktop_app_beta_policy: rs.k5n(["blocked", "optional_default_off", "optional_default_on", "required"]).optional(), allow_third_party_gpts: rs.k5n(["allow_all", "allow_none", "allow_specific"]).optional(), usage_limit_increase_request: rs.gMt("kind", [rs._H3({ kind: rs.euz("openai_native") }), rs._H3({ kind: rs.euz("disabled") }), rs._H3({ kind: rs.euz("custom"), instructions: rs.YjP().nullable().optional(), request_url: rs.YjP().nullable().optional() })]).nullable().optional(), member_profiles_enabled: rs.zMY().optional(), member_profiles_sharing: rs.k5n(["private", "workspace"]).nullable().optional() });
const accountsCheck = rs.Ikc({ accounts: rs.YOg(rs.Ikc({ id: rs.YjP(), account_user_id: rs.YjP(), account_user_role: rs.k5n(["account-owner", "account-admin", "analytics-viewer", "standard-user"]), structure: rs.YjP(), plan_type: rs.YjP(), is_zdr: rs.zMY(), is_openai_internal: rs.zMY(), account_residency_region: rs.YjP().optional(), can_access_with_session: rs.zMY().optional(), enable_account_switching: rs.zMY().optional(), is_deactivated: rs.zMY().optional(), is_fedramp_compliant_workspace: rs.zMY().optional(), workspace_backend_origin: rs.k5n(["NO_CONSTRAINT", "https://gov.chatgpt.com"]).nullable().optional(), account_routing_override: rs.k5n(["NO_CONSTRAINT", "us", "us_cr", "eu_cr"]).nullable().optional(), sso_connection_name: rs.YjP().nullable().optional(), name: rs.YjP().nullable().optional(), profile_picture_url: rs.YjP().nullable().optional() })).optional(), default_account_id: rs.YjP().nullable().optional(), account_ordering: rs.YOg(rs.YjP()).optional() });
const querySources = rs.k5n(["account-info", "accounts-check", "workspace-settings"]);

// Native 99620.WL comparison intentionally excludes expiration from identity.
function sameReadIdentity(left, right) {
  return left.kind === "chatgpt" ? right.kind === "chatgpt" && left.accountId === right.accountId && left.userId === right.userId : right.kind === "execution-storage" && left.authMode === right.authMode;
}

class AuthenticatedFetchError extends Error {
  constructor(status, errorCode, retryAfter) { super(`Authenticated desktop fetch failed (${status})`); this.status = status; this.errorCode = errorCode; this.retryAfter = retryAfter; }
}

// fQ owns the captured local connection, native QueryClient, owner epoch,
// retirement signal, and exact account/profile-scoped request cache.
class AccessInputs {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 60000, structuralSharing: false } } });
  subscribers = new Set();
  retirement = new AbortController();
  disposed = false;
  published = null;
  connectionDisposers = [];
  constructor(registry, localConnection, readContext, fetchAuthenticatedJson) {
    Object.assign(this, { registry, localConnection, readContext, fetchAuthenticatedJson });
    this.unsubscribeRegistry = registry.subscribe(({ hostId, type, connection }) => {
      if (hostId !== "local") return;
      for (const dispose of this.connectionDisposers) dispose();
      this.connectionDisposers = [];
      this.invalidateOwner();
      if (type === "added") {
        this.connectionDisposers.push(connection.registerInternalAuthenticatedPrincipalChangeHandler(() => this.invalidateOwner()));
        this.connectionDisposers.push(connection.registerInternalNotificationHandler(event => { if (event.method === "account/updated") this.invalidateOwner(); }, { methods: ["account/updated"] }));
        this.connectionDisposers.push(connection.registerInternalConnectionStateHandler(() => this.invalidateOwner()));
      }
    });
  }
  async readLocalChatGptAuth() {
    const retirement = this.retirement;
    const connection = this.registry.getMaybeConnection("local");
    if (this.disposed) return { status: "unavailable", reason: "retired" };
    if (connection == null || connection !== this.localConnection) return { status: "unavailable", reason: "connection" };
    try {
      const result = await awaitWithSignal(connection.readLocalChatGptAuth(), AbortSignal.any([retirement.signal, AbortSignal.timeout(10000)]));
      if (this.disposed || retirement.signal.aborted || this.registry.getMaybeConnection("local") !== connection) return { status: "unavailable", reason: "retired" };
      return result;
    } catch { return { status: "unavailable", reason: retirement.signal.aborted ? "retired" : "connection" }; }
  }
  readAccountInfo(force = false) {
    return this.readQuery(["account-info"], 5000, force, async () => {
      let hasChatGptToken = false;
      try {
        const token = await this.registry.getConnection("local").getAuthToken({ refreshToken: false });
        if (!token) return { accountId: null, userId: null, authenticatedUserId: null, plan: null, email: null, computeResidency: null, hasChatGptToken };
        hasChatGptToken = true;
        const payload = token.split(".")[1];
        if (!payload) throw new Error("Missing token payload");
        const claims = rs.g1P(rs.YjP(), rs.L5J()).parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
        const auth = claims["https://api.openai.com/auth"];
        const profile = claims["https://api.openai.com/profile"];
        const accountId = auth && typeof auth === "object" ? auth.chatgpt_account_id : null;
        const userId = auth && typeof auth === "object" ? auth.chatgpt_user_id : null;
        const authenticatedUserId = auth && typeof auth === "object" && "user_id" in auth ? auth.user_id ?? userId : userId;
        const plan = auth && typeof auth === "object" ? auth.chatgpt_plan_type : null;
        const computeResidency = auth && typeof auth === "object" ? auth.chatgpt_compute_residency : null;
        const email = profile && typeof profile === "object" ? profile.email : null;
        if (typeof accountId === "string" && typeof userId === "string") return { accountId, userId, authenticatedUserId: typeof authenticatedUserId === "string" && authenticatedUserId.length > 0 ? authenticatedUserId : null, plan: typeof plan === "string" ? plan : null, email: typeof email === "string" ? email : null, computeResidency: typeof computeResidency === "string" ? computeResidency : null, hasChatGptToken };
      } catch { /* source fallback retains hasChatGptToken; no credential is logged */ }
      return { accountId: null, userId: null, authenticatedUserId: null, plan: null, email: null, computeResidency: null, hasChatGptToken };
    });
  }
  async publishChatGptRequestProfile(input) {
    const value = publishedProfile.parse(input);
    const retirement = this.retirement;
    const connection = this.registry.getMaybeConnection("local");
    if (this.disposed || connection !== this.localConnection) return false;
    let context;
    try { context = await awaitWithSignal(this.readContext("local"), AbortSignal.any([retirement.signal, AbortSignal.timeout(10000)])); }
    catch (error) { if (retirement.signal.aborted) return false; throw error; }
    if (!this.disposed && !retirement.signal.aborted && this.registry.getMaybeConnection("local") === connection && context?.identity.kind === "chatgpt" && context.identity.accountId === value.accountId && context.identity.userId === value.userId) {
      this.published = { identity: context.identity, profile: value.profile };
      return true;
    }
    return false;
  }
  getChatGptReadInputs(identity) {
    const published = this.published;
    return !this.disposed && published != null && this.registry.getMaybeConnection("local") === this.localConnection && sameReadIdentity(published.identity, identity) ? { connection: this.localConnection, profile: published.profile, signal: this.retirement.signal } : null;
  }
  readAccounts(language, force = false) {
    language = rs.YjP().parse(language);
    return this.readQuery(["accounts-check", language], 60000, force, async signal => accountsCheck.parse(await this.fetchAuthenticatedJson("/wham/accounts/check", { signal, requestProfile: { kind: "codex", language } })));
  }
  readWorkspaceSettings(input, noCache = false) {
    const accountId = rs.YjP().parse(input.accountId);
    const profile = requestProfile.parse(input.profile);
    return this.readQuery(["workspace-settings", accountId, profile], 60000 * !noCache, false, async signal => workspaceSettings.parse(await this.fetchAuthenticatedJson(`/accounts/${encodeURIComponent(accountId)}/settings`, { signal, requestProfile: profile })));
  }
  async invalidateWorkspaceSettings(accountId) {
    if (this.disposed) return;
    const key = ["workspace-settings", rs.YjP().parse(accountId)];
    await Promise.all([this.queryClient.cancelQueries({ queryKey: key }), this.queryClient.invalidateQueries({ queryKey: key })]);
    this.emit({ type: "query", source: "workspace-settings", accountId });
  }
  async invalidate(source) {
    if (this.disposed) return;
    const key = [querySources.parse(source)];
    await Promise.all([this.queryClient.cancelQueries({ queryKey: key }), this.queryClient.invalidateQueries({ queryKey: key })]);
    this.emit(source === "workspace-settings" ? { type: "query", source, accountId: undefined } : { type: "query", source });
  }
  invalidateQueryCache(key) {
    if (key[0] === "accounts" && key[1] === "settings" && key.length === 3) {
      const account = rs.YjP().safeParse(key[2]);
      if (account.success) void this.invalidateWorkspaceSettings(account.data);
      return;
    }
    for (const source of querySources.options) {
      const prefix = { "account-info": ["vscode", "account-info"], "accounts-check": ["accounts", "check"], "workspace-settings": ["accounts", "settings"] }[source];
      if (key.length <= prefix.length && key.every((value, index) => value === prefix[index])) void this.invalidate(source);
    }
  }
  // Electron adapts the native RPC subscriber lifetime to a sender-owned listener.
  subscribe(callback) {
    if (this.disposed) throw new Error("Account input owner disposed");
    this.subscribers.add(callback);
    return () => { this.subscribers.delete(callback); };
  }
  async readQuery(key, staleTime, force, query) {
    if (this.disposed) return { status: "unavailable", reason: "retired" };
    const connection = this.registry.getMaybeConnection("local");
    if (connection == null || connection !== this.localConnection) return { status: "unavailable", reason: "connection" };
    const retirement = this.retirement;
    const signal = AbortSignal.any([retirement.signal, AbortSignal.timeout(10000)]);
    const current = () => !this.disposed && !retirement.signal.aborted && this.registry.getMaybeConnection("local") === connection;
    try {
      const before = await awaitWithSignal(this.readContext("local"), signal);
      if (!current()) return { status: "unavailable", reason: "retired" };
      if (before == null) return { status: "unavailable", reason: "identity" };
      if (key[0] !== "account-info" && before.identity.kind !== "chatgpt") return { status: "unavailable", reason: "unsupported-auth" };
      const scopedKey = [...key, before];
      if (force) await this.queryClient.invalidateQueries({ queryKey: scopedKey });
      if (!current()) return { status: "unavailable", reason: "retired" };
      const data = await awaitWithSignal(this.queryClient.fetchQuery({ queryKey: scopedKey, staleTime, queryFn: ({ signal: querySignal }) => {
        const combined = AbortSignal.any([retirement.signal, querySignal, AbortSignal.timeout(10000)]);
        return awaitWithSignal(query(combined), combined);
      } }), signal);
      const after = await awaitWithSignal(this.readContext("local"), signal);
      if (!current()) return { status: "unavailable", reason: "retired" };
      if (after == null || after.executionHostKey !== before.executionHostKey || !sameReadIdentity(after.identity, before.identity)) {
        this.invalidateOwner();
        return { status: "unavailable", reason: "retired" };
      }
      const state = this.queryClient.getQueryState(scopedKey);
      if (state?.data !== data || state.isInvalidated) return { status: "unavailable", reason: "retired" };
      return { status: "ready", data };
    } catch (error) {
      if (!current()) return { status: "unavailable", reason: "retired" };
      return { status: "error", message: error instanceof Error ? error.message : "Account input read failed", httpStatus: error instanceof AuthenticatedFetchError ? error.status : null, errorCode: error instanceof AuthenticatedFetchError ? error.errorCode : undefined };
    }
  }
  invalidateOwner() {
    this.retirement.abort();
    this.retirement = new AbortController();
    this.queryClient.clear();
    this.published = null;
    this.emit({ type: "identity" });
  }
  emit(event) { for (const callback of this.subscribers) Promise.resolve().then(() => callback(event)).catch(() => {}); }
  dispose() {
    this.disposed = true;
    this.unsubscribeRegistry();
    for (const dispose of this.connectionDisposers) dispose();
    this.connectionDisposers = [];
    this.invalidateOwner();
    this.subscribers.clear();
  }
}

module.exports = { AccessInputs, AuthenticatedFetchError, sameReadIdentity, requestProfile, accountsCheck, workspaceSettings };
