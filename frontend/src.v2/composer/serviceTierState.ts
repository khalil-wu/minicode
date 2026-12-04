import { useSyncExternalStore } from "react";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { useAppStore } from "../stores";

export type ServiceTierValue = "" | "fast" | "flex" | "priority";

const VALID_TIERS = new Set<string>(["", "fast", "flex", "priority"]);
const listeners = new Set<() => void>();
const byConversation = new Map<string, ServiceTierValue>();
let fallbackTier: ServiceTierValue = "";

const notify = () => {
  for (const listener of listeners) listener();
};

export const normalizeServiceTier = (value: unknown): ServiceTierValue => {
  const raw = String(value ?? "").trim().toLowerCase();
  if (!raw || raw === "default" || raw === "off" || raw === "standard") return "";
  if (raw === "on") return "fast";
  return VALID_TIERS.has(raw) ? (raw as ServiceTierValue) : "";
};

export const setProjectedServiceTier = (conversationId: string | null | undefined, value: unknown): void => {
  const normalized = normalizeServiceTier(value);
  const key = String(conversationId || "").trim();
  if (key) {
    if (byConversation.get(key) === normalized) return;
    byConversation.set(key, normalized);
  } else {
    if (fallbackTier === normalized) return;
    fallbackTier = normalized;
  }
  notify();
};

export const clearProjectedServiceTier = (conversationId: string): void => {
  if (byConversation.delete(conversationId)) notify();
};

export const getServiceTier = (conversationId: string | null | undefined): ServiceTierValue => {
  const key = String(conversationId || "").trim();
  if (key && byConversation.has(key)) return byConversation.get(key)!;
  return fallbackTier;
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export const useServiceTier = (conversationId: string | null | undefined): ServiceTierValue =>
  useSyncExternalStore(subscribe, () => getServiceTier(conversationId), () => "");

export const applyServiceTierSetting = async (
  nextTier: ServiceTierValue,
  conversationId?: string | null,
): Promise<{ ok: boolean; serviceTier: ServiceTierValue; message?: string }> => {
  const state = useAppStore.getState();
  const ownerId = String(conversationId ?? state.conversationId ?? "").trim();
  const previous = getServiceTier(ownerId);
  setProjectedServiceTier(ownerId, nextTier);
  try {
    const activeTurnId = ownerId && state.isStreaming && state.conversationId === ownerId
      ? [...state.messages].reverse().find(message => message.role === "assistant" && message.turnId)?.turnId ?? ""
      : "";
    if (ownerId && activeTurnId) {
      const turnResult = await sendClientCommandAwaitResult({
        type: "turn.settings.update",
        conversation_id: ownerId,
        turn_id: activeTurnId,
        service_tier: nextTier || "default",
      }, "turn.settings.update");
      if (commandResultSucceeded(turnResult)) {
        const applied = normalizeServiceTier(turnResult.data?.service_tier ?? nextTier);
        setProjectedServiceTier(ownerId, applied);
        return { ok: true, serviceTier: applied };
      }
    }
    const result = await sendClientCommandAwaitResult({
      type: "llm.config.set",
      ...(ownerId ? { conversation_id: ownerId } : {}),
      service_tier: nextTier || "default",
    }, "llm.config.set");
    if (!commandResultSucceeded(result)) {
      setProjectedServiceTier(ownerId, previous);
      return { ok: false, serviceTier: previous, message: result.message || "Failed to update service tier." };
    }
    const applied = normalizeServiceTier(result.data?.service_tier ?? nextTier);
    setProjectedServiceTier(ownerId, applied);
    return { ok: true, serviceTier: applied };
  } catch (error) {
    setProjectedServiceTier(ownerId, previous);
    return { ok: false, serviceTier: previous, message: error instanceof Error ? error.message : String(error) };
  }
};
