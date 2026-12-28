export type CellStatus =
  | "pending"
  | "running"
  | "success"
  | "partial"
  | "failed"
  | "blocked"
  | "timeout"
  | "cancelled";

/** Visual tone. Fewer tones than statuses: several failures share one look. */
export type CellTone = "pending" | "running" | "success" | "partial" | "failed" | "cancelled";

const STATUS_TONES: Record<CellStatus, CellTone> = {
  pending: "pending",
  running: "running",
  success: "success",
  partial: "partial",
  failed: "failed",
  blocked: "failed",
  timeout: "failed",
  cancelled: "cancelled",
};

export const cellStatusTone = (status: CellStatus): CellTone => STATUS_TONES[status];

export const isRunningCellStatus = (status: CellStatus): boolean =>
  status === "running";

/** Map ActivityCellState.status onto the shared vocabulary. */
export const activityCellStatus = (
  status: "pending" | "pending_approval" | "running" | "done" | "partial" | "failed" | "interrupted",
): CellStatus => {
  if (status === "pending_approval") return "pending";
  if (status === "done") return "success";
  if (status === "interrupted") return "cancelled";
  return status;
};

/** Map ExecCellState.status onto the shared vocabulary. */
export const execCellStatus = (
  status: "pending" | "pending_approval" | "running" | "success" | "partial" | "failed" | "cancelled",
): CellStatus => (status === "pending_approval" ? "pending" : status);

/**
 * Single duration format for every cell: whole seconds, with sub-second work
 * omitted from the presentation. Recorded timestamps retain their precision.
 */
export function formatCellDuration(ms: number | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 1000) return "";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}
