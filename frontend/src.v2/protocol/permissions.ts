import type { PermissionMode } from "../stores/types";

export type BackendPermissionMode = PermissionMode;
export const DEFAULT_UI_PERMISSION_MODE: PermissionMode = "confirm";

export const normalizeUiPermissionMode = (mode: unknown): PermissionMode => {
  const normalized = String(mode ?? "").trim().toLowerCase();
  if (normalized === "confirm") return "confirm";
  if (normalized === "plan") return "plan";
  if (normalized === "auto") return "auto";
  if (normalized === "bypass") return "bypass";
  throw new Error(`Unsupported permission mode: ${String(mode)}`);
};

export const safeNormalizeUiPermissionMode = (
  mode: unknown,
  fallback: PermissionMode = DEFAULT_UI_PERMISSION_MODE,
): PermissionMode => {
  const normalized = String(mode ?? "").trim().toLowerCase();
  if (!normalized || normalized === "ask_permissions") return "confirm";
  if (normalized === "confirm") return "confirm";
  if (normalized === "plan") return "plan";
  if (normalized === "auto") return "auto";
  if (normalized === "bypass") return "bypass";
  return fallback;
};

export const initialUiPermissionMode = (stored: unknown): PermissionMode => {
  return safeNormalizeUiPermissionMode(stored, DEFAULT_UI_PERMISSION_MODE);
};

export const toBackendPermissionMode = (mode: PermissionMode): BackendPermissionMode => {
  return mode;
};

export const fromBackendPermissionMode = (mode: unknown): PermissionMode => {
  return safeNormalizeUiPermissionMode(mode, DEFAULT_UI_PERMISSION_MODE);
};
