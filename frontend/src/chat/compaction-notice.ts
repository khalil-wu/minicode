// Legacy events without an item share progress and outcome within one
// command. Older servers can omit the command ID as well.
export function compactionNoticeId(commandId?: string): string {
  return commandId ? `system-compact-status:${commandId}` : "system-compact-status";
}
