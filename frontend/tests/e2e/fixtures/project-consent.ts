import { expect, type Locator, type Page, type Route } from "@playwright/test";

/** Capture the actual backend response before Chromium can discard the
 * Network.getResponseBody entry when a second lookup uses the same URL. */
export async function requestFolderConsent(page: Page, create: Locator, folder: string) {
  const match = (url: URL) => url.pathname === "/api/workspace/trust-state" && url.searchParams.get("path") === folder;
  let snapshot: unknown;
  const capture = async (route: Route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch({ maxRedirects: 0 });
    try {
      snapshot = await response.json();
      await route.fulfill({ response });
    } finally {
      await response.dispose();
    }
  };
  await page.route(match, capture);
  try {
    await create.click();
    const trust = page.getByRole("dialog", { name: "信任此文件夹吗？", exact: true });
    await expect(trust.getByRole("listitem")).toHaveText(folder);
    expect(snapshot).toMatchObject({ path: folder, trusted: false, trustLevel: null });
    return trust;
  } finally {
    await page.unroute(match, capture);
  }
}
