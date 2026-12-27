import { useCallback, useEffect, useState } from "react";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "./api";
import { getWebSocket } from "../hooks/useWebSocket";
import { useAppStore } from "../stores";
import { pushToast } from "../overlays/ToastContainer";

export type SidebarSection = { id: string; name: string; appearance: { icon?: string | null; color?: string | null } | null; item_keys: string[] };
export type ThreadResourceReference = { id: string; attachment_type: string; identity_key: string; payload: unknown; created_at: number };
export const SIDEBAR_SECTIONS_EVENT = "minicode-sidebar-sections";

export async function threadMetadataRequest<T>(path: string, init?: RequestInit, sessionId = getWebSocket()?.sessionId): Promise<T> {
  if (!sessionId) throw new Error("The original session is not connected");
  const url = new URL(`/api/thread-metadata${path}`, apiBase());
  url.searchParams.set("session_id", sessionId);
  const response = await fetchWithTimeout(url, { ...init, headers: authHeaders({ "Content-Type": "application/json", ...init?.headers }) });
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  return response.json() as Promise<T>;
}

export function normalizeSidebarSections(value: unknown): SidebarSection[] {
  if (!Array.isArray(value)) return [];
  const normalized: SidebarSection[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const section = entry as SidebarSection;
    if (Array.isArray(section.item_keys) && section.item_keys.every(key => typeof key === "string")) {
      normalized.push(section);
    } else {
      normalized.push({
        ...section,
        item_keys: Array.isArray(section.item_keys)
          ? section.item_keys.filter((key): key is string => typeof key === "string")
          : [],
      });
    }
  }
  return normalized;
}

export function useSidebarSections() {
  const connected = useAppStore(state => state.isConnected);
  const [sections, setSections] = useState<SidebarSection[]>([]);
  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    let receivedProjection = false;
    const apply = (event: Event) => {
      receivedProjection = true;
      setSections(normalizeSidebarSections((event as CustomEvent<unknown>).detail));
    };
    window.addEventListener(SIDEBAR_SECTIONS_EVENT, apply);
    void threadMetadataRequest<{ sections?: unknown } | null>("/sections", { signal: controller.signal })
      .then(result => {
        if (!controller.signal.aborted && !receivedProjection) {
          setSections(normalizeSidebarSections(result?.sections));
        }
      })
      .catch(error => { if (!controller.signal.aborted) pushToast(String(error), "error"); });
    return () => { controller.abort(); window.removeEventListener(SIDEBAR_SECTIONS_EVENT, apply); };
  }, [connected]);
  const mutate = useCallback(async <T,>(path: string, body?: unknown, method = "POST") => {
    return threadMetadataRequest<T>(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }, []);
  return { sections, mutate };
}
