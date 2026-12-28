import { useMemo } from "react";
import { resolveModelServiceTiers } from "../composer/service-tier-state";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { useAppStore } from "../stores";

// Keep the general settings row and its search result on the same catalog.
export function useSettingsServiceTiers() {
  const model = useAppStore(state => state.currentModel);
  const options = useAppStore(state => state.availableModelOptions);
  const capabilities = useAppStore(state => state.runtimeCapabilities);
  return useMemo(() => resolveModelServiceTiers(model, options, capabilities?.provider_capabilities)
    .filter(tier => tier.id === "flex" || capabilityFeatureEnabled(capabilities,
      tier.id === "ultrafast" ? "ultrafast_mode" : "fast_mode")), [model, options, capabilities]);
}
