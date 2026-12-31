import { create } from "zustand";
import type { Tab } from "../overlays/settings-shared";
import { settingsTabForCodexSlug } from "./settings-route-slugs";

export type OnboardingStep = "welcome" | "select-workspace" | "first-run";

export type StandaloneRouteTarget =
  | { kind: "global-dictation" }
  | { kind: "onboarding"; step: OnboardingStep }
  | { kind: "mcp-app"; server: string; toolName: string; pluginId?: string }
  | {
    kind: "browser-handoff";
    threadId?: string;
    tabId?: string;
    connectionThreadId?: string;
    url?: string;
    title?: string;
  }
  | { kind: "diff"; path?: string; filter?: string; conversationId?: string }
  | { kind: "plan-summary"; conversationId?: string };

export type ExtraSettingsRouteTarget =
  | { kind: "debug" }
  | { kind: "extension" }
  | { kind: "chronicle" }
  | { kind: "mcp-extension"; server: string; toolName: string }
  | { kind: "browser-bookmarks" }
  | { kind: "computer-use-messages" }
  | { kind: "computer-use-browser"; browserFamily: string }
  | { kind: "open-source-licenses" }
  | { kind: "settings-section"; slug: string; tab: Tab; subpath?: string };

export interface ThreadReviewDeepLink {
  conversationId: string;
  view?: "review" | "diff" | "plan";
  diffFilter?: string;
  path?: string;
  line?: number;
}

function normalizePath(raw: string): string {
  const withoutHash = raw.replace(/^#/, "");
  const [pathOnly] = withoutHash.split("?");
  const cleaned = pathOnly.replace(/\/+$/, "");
  return cleaned || "/";
}

function parseQuery(search: string, hash: string): URLSearchParams {
  const hashQueryIndex = hash.indexOf("?");
  if (hashQueryIndex >= 0) {
    return new URLSearchParams(hash.slice(hashQueryIndex + 1));
  }
  return new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
}

function activeCandidatePath(pathname: string, hash: string): string {
  const hashPath = normalizePath(hash);
  if (hash && hashPath !== "/") return hashPath;
  return normalizePath(pathname);
}

// Desktop 49173, 946952 bOaq.z / DYof / kgZP. An onboarding URL is
// not a workspace override. Only carry a validated browser handoff through
// the local app redirect. Never navigate to the untrusted next URL itself.
export function localOnboardingDestination(search: string, hash: string): string {
  const next = parseQuery(search, hash).getAll("next");
  const prefix = "/browser/handoff?";
  if (next.length !== 1 || !next[0].startsWith(prefix) || next[0].includes("#")) return "/";
  const params = new URLSearchParams(next[0].slice(prefix.length));
  const threads = params.getAll("thread_id");
  const tabs = params.getAll("tab_id");
  const connections = params.getAll("connection_thread_id");
  const validThread = (value: string) => value.trim().length > 0 && new TextEncoder().encode(value).length <= 128;
  if (threads.length !== 1 || !validThread(threads[0])
      || tabs.length !== 1 || !/^[1-9][0-9]*$/.test(tabs[0]) || !Number.isSafeInteger(Number(tabs[0]))
      || connections.length > 1 || (connections.length === 1 && !validThread(connections[0]))) return "/";
  const safe = new URLSearchParams({ thread_id: threads[0], tab_id: tabs[0] });
  if (connections.length && connections[0] !== threads[0]) safe.set("connection_thread_id", connections[0]);
  return prefix + safe.toString();
}

export function parseStandaloneRoute(
  pathname: string,
  hash = "",
  search = "",
): StandaloneRouteTarget | null {
  const candidate = activeCandidatePath(pathname, hash);
  const lower = candidate.toLowerCase();
  const params = parseQuery(search, hash);

  if (lower === "/global-dictation") {
    return { kind: "global-dictation" };
  }
  if (lower === "/welcome" || lower === "/select-workspace" || lower === "/first-run") {
    return { kind: "onboarding", step: lower.slice(1) as OnboardingStep };
  }

  // /mcp-app/plugins/:pluginId/:toolName
  const pluginMcpMatch = candidate.match(/^\/mcp-app\/plugins\/([^/]+)\/([^/]+)$/i);
  if (pluginMcpMatch) {
    const pluginId = decodeURIComponent(pluginMcpMatch[1]);
    const toolName = decodeURIComponent(pluginMcpMatch[2]);
    return { kind: "mcp-app", server: `plugin:${pluginId}`, pluginId, toolName };
  }

  // /plugins/:pluginId/app/:toolName
  const pluginAppMatch = candidate.match(/^\/plugins\/([^/]+)\/app\/([^/]+)$/i);
  if (pluginAppMatch) {
    const pluginId = decodeURIComponent(pluginAppMatch[1]);
    const toolName = decodeURIComponent(pluginAppMatch[2]);
    return { kind: "mcp-app", server: `plugin:${pluginId}`, pluginId, toolName };
  }

  // /mcp-app/:server/:toolName
  const mcpMatch = candidate.match(/^\/mcp-app\/([^/]+)\/([^/]+)$/i);
  if (mcpMatch) {
    return {
      kind: "mcp-app",
      server: decodeURIComponent(mcpMatch[1]),
      toolName: decodeURIComponent(mcpMatch[2]),
    };
  }

  if (lower === "/browser/handoff") {
    return {
      kind: "browser-handoff",
      threadId: params.get("thread_id") || params.get("conversation_id") || undefined,
      tabId: params.get("tab_id") || undefined,
      connectionThreadId: params.get("connection_thread_id") || undefined,
      url: params.get("url") || undefined,
      title: params.get("title") || undefined,
    };
  }

  if (lower === "/diff") {
    return {
      kind: "diff",
      path: params.get("path") || undefined,
      filter: params.get("diffFilter") || params.get("filter") || undefined,
      conversationId: params.get("thread_id") || params.get("conversation_id") || undefined,
    };
  }

  if (lower === "/plan-summary") {
    return {
      kind: "plan-summary",
      conversationId: params.get("thread_id") || params.get("conversation_id") || undefined,
    };
  }

  return null;
}

export function parseExtraSettingsRoute(
  pathname: string,
  hash = "",
): ExtraSettingsRouteTarget | null {
  const candidate = activeCandidatePath(pathname, hash);
  const lower = candidate.toLowerCase();

  if (lower === "/settings/debug") return { kind: "debug" };
  if (lower === "/settings/extension") return { kind: "extension" };
  if (lower === "/settings/chronicle") return { kind: "chronicle" };
  if (lower === "/settings/open-source-licenses") return { kind: "open-source-licenses" };
  if (lower === "/settings/browser-use/bookmarks") return { kind: "browser-bookmarks" };
  if (lower === "/settings/computer-use/messages") return { kind: "computer-use-messages" };

  const computerUseBrowserMatch = candidate.match(/^\/settings\/computer-use\/([^/]+)$/i);
  if (computerUseBrowserMatch) {
    const family = decodeURIComponent(computerUseBrowserMatch[1]);
    if (family && family.toLowerCase() !== "messages") {
      return { kind: "computer-use-browser", browserFamily: family };
    }
  }

  const mcpPluginSettingsMatch = candidate.match(/^\/settings\/plugins\/([^/]+)\/([^/]+)$/i);
  if (mcpPluginSettingsMatch) {
    return {
      kind: "mcp-extension",
      server: decodeURIComponent(mcpPluginSettingsMatch[1]),
      toolName: decodeURIComponent(mcpPluginSettingsMatch[2]),
    };
  }

  // Codex 26.1218 settings routes: /settings/<section-slug>[/<subpath>].
  const settingsSlugMatch = candidate.match(/^\/settings\/([A-Za-z0-9._~-]+)(?:\/(.+))?$/);
  if (settingsSlugMatch) {
    const slug = settingsSlugMatch[1].toLowerCase();
    const tab = settingsTabForCodexSlug(slug);
    if (tab) {
      const subpath = (settingsSlugMatch[2] || "").replace(/^\/+|\/+$/g, "");
      return { kind: "settings-section", slug, tab, ...(subpath ? { subpath } : {}) };
    }
  }

  return null;
}

export function parseThreadReviewDeepLink(rawUrl: string): ThreadReviewDeepLink | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
    if (scheme !== "codex" && scheme !== "minicode") return null;
    const host = parsed.hostname.toLowerCase();
    const segments = parsed.pathname.split("/").filter(Boolean);
    let conversationId = "";
    if ((host === "threads" || host === "thread" || host === "conversations" || host === "conversation") && segments[0]) {
      conversationId = decodeURIComponent(segments[0]);
    } else if (segments[0]?.toLowerCase() === "threads" && segments[1]) {
      conversationId = decodeURIComponent(segments[1]);
    }
    if (!conversationId) return null;
    const viewParam = (parsed.searchParams.get("view") || "").trim().toLowerCase();
    const view = viewParam === "review" || viewParam === "diff" || viewParam === "plan" ? viewParam : undefined;
    const diffFilter = parsed.searchParams.get("diffFilter") || parsed.searchParams.get("filter") || undefined;
    const path = parsed.searchParams.get("path") || undefined;
    const rawLine = Number(parsed.searchParams.get("line"));
    const line = Number.isFinite(rawLine) && rawLine > 0 ? Math.floor(rawLine) : undefined;
    return { conversationId, view, diffFilter, path, line };
  } catch {
    return null;
  }
}

interface StandaloneRouteStore {
  activeRoute: StandaloneRouteTarget | null;
  debugModalOpen: boolean;
  setActiveRoute: (route: StandaloneRouteTarget | null) => void;
  openMcpApp: (target: { server: string; toolName: string; pluginId?: string }) => void;
  openOnboarding: (step?: OnboardingStep) => void;
  openBrowserHandoff: (target: Omit<Extract<StandaloneRouteTarget, { kind: "browser-handoff" }>, "kind">) => void;
  openStandaloneDiff: (target?: Omit<Extract<StandaloneRouteTarget, { kind: "diff" }>, "kind">) => void;
  openStandalonePlanSummary: (conversationId?: string) => void;
  closeStandaloneRoute: () => void;
  openDebugModal: () => void;
  closeDebugModal: () => void;
  toggleDebugModal: () => void;
}

export const useStandaloneRouteStore = create<StandaloneRouteStore>((set) => ({
  activeRoute: null,
  debugModalOpen: false,
  setActiveRoute: (activeRoute) => set({ activeRoute }),
  openMcpApp: ({ server, toolName, pluginId }) =>
    set({ activeRoute: { kind: "mcp-app", server, toolName, pluginId } }),
  openOnboarding: (step = "welcome") =>
    set({ activeRoute: { kind: "onboarding", step } }),
  openBrowserHandoff: (target) =>
    set({ activeRoute: { kind: "browser-handoff", ...target } }),
  openStandaloneDiff: (target) =>
    set({ activeRoute: { kind: "diff", ...target } }),
  openStandalonePlanSummary: (conversationId) =>
    set({ activeRoute: { kind: "plan-summary", conversationId } }),
  closeStandaloneRoute: () => {
    set({ activeRoute: null });
    if (typeof window !== "undefined" && parseStandaloneRoute(window.location.pathname, window.location.hash, window.location.search)) {
      try {
        window.history.replaceState(window.history.state, "", "/");
      } catch {
        // Ignore history restrictions in sandboxed environments
      }
    }
  },
  openDebugModal: () => set({ debugModalOpen: true }),
  closeDebugModal: () => set({ debugModalOpen: false }),
  toggleDebugModal: () => set((state) => ({ debugModalOpen: !state.debugModalOpen })),
}));
