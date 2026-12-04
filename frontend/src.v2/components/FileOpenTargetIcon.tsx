import type { FileOpenTarget } from "../desktop/runtime";

export function FileOpenTargetIcon({ target }: { target?: FileOpenTarget | null }) {
  if (!target) return null;
  const icon = target.icon || (target.id === "minicode" ? "apps/minicode.svg" : undefined);
  return icon ? <img src={icon.startsWith("data:") ? icon : `${import.meta.env.BASE_URL}${icon}`}
    alt="" width={16} height={16} style={{ objectFit: "contain" }} /> : null;
}
