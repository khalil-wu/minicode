import type { ServerEventEnvelope } from "../protocol/events";

// The same operation reaches other windows without a private command ID.
// Older servers may supply only a command ID or neither identifier.
export function compactionNoticeId(event: ServerEventEnvelope): string {
  if (event.turn_id) return `system-compact-status:turn:${event.turn_id}`;
  return event.client_command_id ? `system-compact-status:${event.client_command_id}` : "system-compact-status";
}
