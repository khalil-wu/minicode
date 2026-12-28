import { agentPathDisplayName } from "../../lib/agent-view-model";
import type { CollaborationCellEntry } from "./cell-types";

const opaqueIdentity = /^(?:(?:subagent|agent|thread|call|session|run)[-_:][\w-]+|[a-f0-9]{8,}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;

/** Keep the row label and requested transcript title on the same name owner. */
export function collaborationAgentDisplayName(
  entry: CollaborationCellEntry,
  agentTitle?: string,
  fallbackName = "子智能体",
): string {
  const id = entry.agentId;
  const label = entry.agentLabel;
  const namedLabel = label && !opaqueIdentity.test(label) && !["Agent", "子智能体", "子任务"].includes(label) ? label : "";
  const title = agentTitle && agentTitle !== "子任务" ? agentTitle : "";
  const identityName = entry.agentIdentity?.split("/").filter(Boolean).at(-1);
  const namedIdentity = identityName && !opaqueIdentity.test(identityName) ? agentPathDisplayName(entry.agentIdentity!) || "" : "";
  const namedId = !entry.agentRecipientConfirmed && !opaqueIdentity.test(id) ? id.split("/").filter(Boolean).at(-1) : "";
  return id ? title || entry.agentDisplayName || namedIdentity || namedLabel || namedId || fallbackName : "";
}
