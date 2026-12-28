import { useCallback, useEffect, useMemo, useState } from "react";
import { useAppStore } from "../stores";
import { fetchVoiceService, type VoiceServiceStatus } from "../protocol/voice";

export function useVoiceService(active = true) {
  const provider = useAppStore(state => state.workbenchPreferences.speechProvider);
  const model = useAppStore(state => state.workbenchPreferences.speechModel);
  const currentProvider = useAppStore(state => state.currentProvider);
  const currentProviderBaseUrl = useAppStore(state => state.currentProviderBaseUrl);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const request = useMemo(() => active ? { provider, model } : null,
    [active, provider, model, currentProvider, currentProviderBaseUrl, revision]);
  const [result, setResult] = useState<{
    request: typeof request; service: VoiceServiceStatus | null; error: string;
  } | null>(null);

  useEffect(() => {
    if (!active) return;
    window.addEventListener("dictation:service-changed", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("dictation:service-changed", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [active, refresh]);

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    void fetchVoiceService(request.provider, request.model, controller.signal).then(service => {
      if (!controller.signal.aborted) setResult({ request, service, error: "" });
    }).catch(error => {
      if (controller.signal.aborted) return;
      console.error("[dictation] Failed to read service capability", error);
      setResult({ request, service: null, error: error instanceof Error ? error.message : String(error) });
    });
    return () => controller.abort();
  }, [request]);

  const current = request && result?.request === request ? result : null;
  return { service: current?.service ?? null, error: current?.error ?? "",
    loading: request !== null && current === null, refresh };
}
