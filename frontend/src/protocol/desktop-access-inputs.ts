import type { BrowserUseSettings, BrowserUseSettingsMutation } from "../desktop/runtime";

export interface BrowserExtensionSettings {
  identity: { accountId: string; userId: string };
  revision: string | number;
  settings: Omit<BrowserUseSettings, "iabHistoryApprovalMode"> & {
    extension: { history: boolean; autoApproveHistory: boolean; autoApprove: boolean; tools: boolean };
  };
}

export type DesktopAccessReadResult<T> =
  | { status: "ready"; data: T }
  | { status: "unavailable"; reason: "connection" | "retired" | "identity" | "unsupported-auth" }
  | { status: "error"; message: string; httpStatus: number | null; errorCode?: string };

export type DesktopRequestProfile =
  | { kind: "codex"; language: string }
  | { kind: "chatgpt-native" | "chatgpt-browser"; language: string; deviceId: string; accountId?: string };

export interface DesktopAccountInfo {
  accountId: string | null;
  userId: string | null;
  authenticatedUserId: string | null;
  plan: string | null;
  email: string | null;
  computeResidency: string | null;
  hasChatGptToken: boolean;
}

export interface DesktopAccount {
  id: string;
  account_user_id: string;
  account_user_role: "account-owner" | "account-admin" | "analytics-viewer" | "standard-user";
  structure: string;
  plan_type: string;
  is_zdr: boolean;
  is_openai_internal: boolean;
  account_residency_region?: string;
  can_access_with_session?: boolean;
  enable_account_switching?: boolean;
  is_deactivated?: boolean;
  is_fedramp_compliant_workspace?: boolean;
  workspace_backend_origin?: "NO_CONSTRAINT" | "https://gov.chatgpt.com" | null;
  account_routing_override?: "NO_CONSTRAINT" | "us" | "us_cr" | "eu_cr" | null;
  sso_connection_name?: string | null;
  name?: string | null;
  profile_picture_url?: string | null;
}

export interface DesktopAccountsCheck {
  accounts?: DesktopAccount[];
  default_account_id?: string | null;
  account_ordering?: string[];
}

export interface DesktopWorkspaceSettings {
  workspace_id?: string;
  plugin_incentives_ui_enabled?: boolean;
  plugin_incentive_campaigns?: Array<{ plugin_id: string; campaign_id: string }>;
  beta_settings: Record<string, boolean>;
  beta_settings_str?: Record<string, string>;
  beta_settings_dict?: Record<string, Record<string, string>>;
  permissions?: string[] | null;
  access_request?: { request_url: string; instructions?: string | null } | null;
  file_library_auto_reference_admin_control_retired?: boolean;
  admin_work_mode_enabled?: boolean;
  admin_work_local_enabled?: boolean;
  workspace_banner_available?: boolean;
  desktop_app_beta_policy?: "blocked" | "optional_default_off" | "optional_default_on" | "required";
  allow_third_party_gpts?: "allow_all" | "allow_none" | "allow_specific";
  usage_limit_increase_request?: { kind: "openai_native" | "disabled" } | { kind: "custom"; instructions?: string | null; request_url?: string | null } | null;
  member_profiles_enabled?: boolean;
  member_profiles_sharing?: "private" | "workspace" | null;
  [key: string]: unknown;
}

export type DesktopAccessInputSource = "account-info" | "accounts-check" | "workspace-settings";
export type DesktopAccessInputEvent = { type: "identity" } | { type: "browser-settings" } | { type: "query"; source: DesktopAccessInputSource; accountId?: string };

export interface DesktopAccessInputs {
  readLocalChatGptAuth(): Promise<DesktopAccessReadResult<{ expiresAtMs: number } | null>>;
  readAccountInfo(force?: boolean): Promise<DesktopAccessReadResult<DesktopAccountInfo>>;
  readAccounts(language: string, force?: boolean): Promise<DesktopAccessReadResult<DesktopAccountsCheck>>;
  readWorkspaceSettings(request: { accountId: string; profile: DesktopRequestProfile }, noCache?: boolean): Promise<DesktopAccessReadResult<DesktopWorkspaceSettings>>;
  readBrowserExtensionSettings?(request: { language: string; force?: boolean }): Promise<DesktopAccessReadResult<BrowserExtensionSettings>>;
  updateBrowserExtensionSettings?(request: {
    language: string; identity: BrowserExtensionSettings["identity"]; expectedRevision: string | number; mutation: BrowserUseSettingsMutation;
  }): Promise<DesktopAccessReadResult<BrowserExtensionSettings>>;
  publishChatGptRequestProfile(request: { accountId: string; userId: string; profile: Exclude<DesktopRequestProfile, { kind: "codex" }> }): Promise<boolean>;
  invalidate(source: DesktopAccessInputSource): Promise<void>;
  invalidateWorkspaceSettings(accountId: string): Promise<void>;
  invalidateQueryCache(key: readonly unknown[]): Promise<void>;
  onEvent(callback: (event: DesktopAccessInputEvent) => void): () => void;
}
