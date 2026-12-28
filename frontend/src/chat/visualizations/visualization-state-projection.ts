import { visualizationPassiveContext, type VisualizationPassiveContext,
  type VisualizationUntrustedAttachment } from "../../../../backend/conversations/visualization_projection.mjs";
import {
  hasVisualizationStateForThread,
  markVisualizationThreadActive,
  readVisualizationStateRecords,
  resetVisualizationThreadStateForTests,
  type VisualizationDisplayOwner,
} from "./visualization-service";

export { visualizationPassiveContext } from "../../../../backend/conversations/visualization_projection.mjs";
export {
  hasVisualizationStateForThread,
  markVisualizationThreadActive,
  resetVisualizationThreadStateForTests,
};
export type { VisualizationPassiveContext, VisualizationPassiveItem, VisualizationUntrustedAttachment }
  from "../../../../backend/conversations/visualization_projection.mjs";

/** Called with the submitting owner's display host/thread, including queued replay. */
export async function readVisualizationPassiveContext(
  owner: VisualizationDisplayOwner,
  attachments?: readonly VisualizationUntrustedAttachment[],
  signal?: AbortSignal,
): Promise<VisualizationPassiveContext | undefined> {
  const records = await readVisualizationStateRecords(owner, signal);
  const display = { hostId: owner.displayHostId, threadId: owner.displayThreadId };
  return visualizationPassiveContext(records, display, attachments);
}
