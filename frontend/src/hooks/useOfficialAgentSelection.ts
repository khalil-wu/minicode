import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useAppStore } from "../stores";
import { getWebSocket } from "./useWebSocket";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { pushToast } from "../overlays/ToastContainer";
import type { TranslationKey } from "../i18n";

export type OfficialAgentConnectionState = "disabled" | "checking" | "not_installed" | "signed_out" | "error" | "ready" | "unverified";
export type OfficialAgentSelection = {
  binding: { connection_id: string; provider: string; label: string; model: string; reasoning_effort?: string } | null;
  models: import("../protocol/official-agents").OfficialAgentModel[];
  connection?: { id: string; name: string; enabled: boolean; can_run: boolean; state: OfficialAgentConnectionState } | null;
  unavailable_reason?: OfficialAgentConnectionState | "removed" | null;
};
type Snapshot = { owner: string; selection?: OfficialAgentSelection; error?: string };
const changedEvent = "official-agents:connections-changed";

const cachedSelections = new Map<string, OfficialAgentSelection>();
const cacheListeners = new Set<() => void>();
const notifySelectionCache = () => { for (const listener of cacheListeners) listener(); };
const writeSelectionCache = (conversationId: string | null | undefined, selection: OfficialAgentSelection | undefined) => {
  const key = String(conversationId || "").trim();
  if (!key) return;
  if (selection) cachedSelections.set(key, selection);
  else cachedSelections.delete(key);
  notifySelectionCache();
};
const subscribeSelectionCache = (listener: () => void) => {
  cacheListeners.add(listener);
  return () => { cacheListeners.delete(listener); };
};

/** Reactive read of the last fetched official-account binding for a conversation (shared by FooterRow, Composer, ChatPane). */
export function useCachedOfficialAgentSelection(conversationId: string | null | undefined): OfficialAgentSelection | undefined {
  const key = String(conversationId || "").trim();
  return useSyncExternalStore(
    subscribeSelectionCache,
    () => (key ? cachedSelections.get(key) : undefined),
    () => undefined,
  );
}

export const resetOfficialSelectionCacheForTests = () => {
  cachedSelections.clear();
  notifySelectionCache();
};

export const notifyOfficialAgentsChanged = () => { window.dispatchEvent(new Event(changedEvent)); };
export const officialAgentUnavailableMessage = (reason?: string | null): TranslationKey | "" => {
  const messages: Record<string, TranslationKey> = {
    disabled: "账号已停用，请在模型与账号中启用。",
    checking: "正在验证账号，请等待验证完成。",
    not_installed: "智能体尚未安装，请在模型与账号中查看安装指南。",
    signed_out: "账号未登录，请在模型与账号中登录。",
    error: "账号验证失败，请在模型与账号中检查连接。",
    unverified: "账号尚未验证，请在模型与账号中验证连接。",
    removed: "此对话的账号已移除，请使用可用账号新建对话。",
  };
  return messages[reason ?? ""] ?? (reason ? "账号不可用，请在模型与账号中检查连接。" : "");
};

/** The settings page and composer read the same session-owned official binding. */
export function useOfficialAgentSelection(visible: boolean) {
  const conversationId = useAppStore(state => state.conversationId);
  const isConnected = useAppStore(state => state.isConnected);
  const blocked = useAppStore(state => Boolean(state.pendingConversationSwitchId) || state.isStreaming);
  const sessionId = getWebSocket()?.sessionId;
  const owner = conversationId && sessionId && isConnected ? JSON.stringify([sessionId, conversationId]) : "";
  const active = visible && Boolean(owner);
  const currentOwner = useRef(""); currentOwner.current = active ? owner : "";
  const request = useRef<AbortController>();
  const epoch = useRef(0);
  const mutation = useRef<symbol>();
  const [snapshot, setSnapshot] = useState<Snapshot>({ owner: "" });
  const [busy, setBusy] = useState(false);
  const current = active && snapshot.owner === owner ? snapshot : undefined;
  const route = useCallback(() => {
    const url = new URL(`/api/official-agents/conversations/${encodeURIComponent(conversationId!)}`, apiBase());
    url.searchParams.set("session_id", sessionId!); return url;
  }, [conversationId, sessionId]);

  const read = useCallback(() => {
    if (!active || mutation.current) return;
    request.current?.abort(); const controller = request.current = new AbortController(), revision = ++epoch.current;
    void fetchWithTimeout(route(), { headers: authHeaders(), signal: controller.signal, cache: "no-store" }).then(async response => {
      if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      return await response.json() as OfficialAgentSelection;
    }).then(selection => {
      if (!controller.signal.aborted && currentOwner.current === owner && epoch.current === revision) {
        setSnapshot({ owner, selection });
        writeSelectionCache(conversationId, selection);
      }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted && currentOwner.current === owner && epoch.current === revision) setSnapshot(previous => ({
        ...(previous.owner === owner ? previous : {}), owner, error: error instanceof Error ? error.message : String(error),
      }));
    });
  }, [active, owner, route]);

  useEffect(() => {
    currentOwner.current = active ? owner : "";
    setBusy(false); mutation.current = undefined;
    // The retained settings page can miss a rebind while hidden. A previous
    // null binding must not authorize an API save on the next visit.
    setSnapshot(previous => previous.owner ? { owner: "" } : previous);
    if (!active) return;
    read(); window.addEventListener(changedEvent, read);
    return () => {
      window.removeEventListener(changedEvent, read);
      currentOwner.current = ""; epoch.current += 1; request.current?.abort(); mutation.current = undefined;
    };
  }, [active, owner, read]);

  const mutate = useCallback(async (method: "PATCH" | "PUT" | "DELETE", body?: Record<string, unknown>, onSuccess?: () => void) => {
    if (!active || blocked || mutation.current || !owner) return false;
    const operation = mutation.current = Symbol(); setBusy(true);
    epoch.current += 1; request.current?.abort();
    const controller = request.current = new AbortController();
    const owned = () => currentOwner.current === owner && mutation.current === operation;
    try {
      const response = await fetchWithTimeout(route(), {
        method,
        headers: authHeaders({ ...(body ? { "Content-Type": "application/json" } : {}) }),
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      const selection = await response.json() as OfficialAgentSelection;
      if (owned()) {
        setSnapshot({ owner, selection });
        writeSelectionCache(conversationId, selection);
        onSuccess?.();
        return true;
      }
      return false;
    } catch (error) {
      if (owned()) pushToast(error instanceof Error ? error.message : String(error), "error");
      return false;
    } finally { if (owned()) { mutation.current = undefined; setBusy(false); } }
  }, [active, blocked, conversationId, owner, route]);

  const select = useCallback(async (model: string, reasoning_effort?: string | null): Promise<boolean> => {
    if (!active || blocked || mutation.current || !current?.selection?.binding || current.selection.unavailable_reason) {
      return false;
    }
    const currentEffort = current.selection.binding.reasoning_effort ?? undefined;
    const requestedEffort = reasoning_effort === undefined ? currentEffort : (reasoning_effort ?? undefined);
    if (model === current.selection.binding.model && requestedEffort === currentEffort) {
      return true;
    }
    return mutate("PATCH", { model, ...(reasoning_effort !== undefined ? { reasoning_effort } : {}) }, notifyOfficialAgentsChanged);
  }, [active, blocked, current?.selection?.binding, current?.selection?.unavailable_reason, mutate]);

  const rebind = useCallback(async (connectionId: string, model: string, reasoning_effort?: string | null) => {
    return mutate("PUT", {
      connection_id: connectionId,
      model,
      ...(reasoning_effort !== undefined ? { reasoning_effort } : {}),
    }, notifyOfficialAgentsChanged);
  }, [mutate]);

  const unbind = useCallback(async () => {
    if (!current?.selection?.binding) return false;
    return mutate("DELETE", undefined, notifyOfficialAgentsChanged);
  }, [current?.selection?.binding, mutate]);

  return { owner, active, selection: current?.selection, error: current?.error, busy, blocked, read, select, rebind, unbind };
}
