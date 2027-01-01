import type { ChromiumBrowserFamily, MiniCodeDesktop } from "./runtime";

export const CHROMIUM_BROWSER_FAMILIES: ChromiumBrowserFamily[] = ["chrome", "edge", "brave", "opera", "vivaldi"];

// Codex desktop 49173, IfzY. Each browser resolves independently. A
// detection error must not hide a successful detection in another browser.
export function readChromiumExtensionStatuses(browser: MiniCodeDesktop["chromiumBrowser"] | undefined) {
  return Promise.all(CHROMIUM_BROWSER_FAMILIES.map(async browserFamily => {
    if (browser) {
      try { return [browserFamily, await browser.getExtensionStatus({ browserFamily })] as const; }
      catch { /* Preserve the per-browser detection error. */ }
    }
    return [browserFamily, { installUrl: null, installedExtensionId: null, detectionError: "unknown" }] as const;
  }));
}
