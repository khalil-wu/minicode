import { desktop } from "../desktop/runtime";

// 49173 o2Kf.p and c9r5.openBrowserProfileImportDialog gate both the launcher and the dialog.
export async function isBrowserProfileImportAllowed(): Promise<boolean> {
  const bridge = desktop()?.browserProfileImport;
  if (typeof bridge?.listImportableBrowserProfiles !== "function" || typeof bridge.importBrowserProfile !== "function") return false;
  try {
    return await bridge.isImportAllowed?.() === true;
  } catch {
    return false;
  }
}
