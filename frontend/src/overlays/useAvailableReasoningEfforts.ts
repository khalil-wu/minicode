import { useMemo } from "react";
import { antigravityTiers } from "../composer/antigravity-models";
import { useOfficialAccounts } from "../hooks/useOfficialAccounts";
import { orderReasoningEfforts } from "../lib/reasoning-effort-label";
import { isOfficialAccountReady } from "../protocol/official-agents";
import { useAppStore } from "../stores";

/** Search and General must offer the same levels, including hidden ones.
 * Read the composer's account snapshot without starting another refresh or poll. */
export function useAvailableReasoningEfforts() {
  const models = useAppStore(state => state.availableModelOptions);
  const { connections } = useOfficialAccounts(false);
  return useMemo(() => {
    const levels = models.flatMap(model => model.reasoningEffortLevels);
    for (const connection of connections) {
      if (connection.provider !== "antigravity" || !isOfficialAccountReady(connection)) continue;
      for (const tier of antigravityTiers(connection).values()) levels.push(tier.level);
    }
    return orderReasoningEfforts(levels);
  }, [models, connections]);
}
