import { openWebInBrowser, type BrowserOpenOptions } from "./open-web-in-browser";

/** Markdown/web links belong in the embedded Browser. Preview is opened explicitly
 * by the preview tool/panel for a running local app. */
export function openWebTarget(url: string, options?: BrowserOpenOptions): boolean {
  return options ? openWebInBrowser(url, options) : openWebInBrowser(url);
}
