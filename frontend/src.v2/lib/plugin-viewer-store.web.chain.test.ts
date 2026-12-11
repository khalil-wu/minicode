/* @vitest-environment jsdom */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../desktop/runtime", async (importOriginal) => {
  const original = await importOriginal<typeof import("../desktop/runtime")>();
  return { ...original, isDesktop: () => false };
});

import {
  readPluginViewerPreferences,
  savePreferredFileViewer,
  savePreferredUrlViewer,
} from "./plugin-viewer-store";
import { MCP_DEEP_LINK_SERVER_PREFIX, preferredViewerStorageKey } from "./plugin-viewer-preferences";

beforeEach(() => {
  window.localStorage.clear();
});

describe("web plugin viewer preference writes", () => {
  it("propagates localStorage failures so the existing settings retry row can observe them", async () => {
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage quota exceeded", "QuotaExceededError");
    });

    await expect(savePreferredFileViewer("local", "csv", "sheet-alpha")).rejects.toThrow("Storage quota exceeded");
    expect((await readPluginViewerPreferences()).preferredViewers).toEqual({});

    write.mockRestore();
    await savePreferredFileViewer("local", "csv", "sheet-alpha");
    expect((await readPluginViewerPreferences()).preferredViewers).toEqual({
      [preferredViewerStorageKey("local", "csv")]: "sheet-alpha",
    });
  });

  it("propagates URL viewer storage failures and recovers on a later write", async () => {
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("private browsing storage denied");
    });
    const key = `${MCP_DEEP_LINK_SERVER_PREFIX}https://owned.invalid`;

    await expect(savePreferredUrlViewer(key, '["owned-app"]')).rejects.toThrow("private browsing storage denied");
    expect((await readPluginViewerPreferences()).preferredUrlViewers).toEqual({});

    write.mockRestore();
    await savePreferredUrlViewer(key, '["owned-app"]');
    expect((await readPluginViewerPreferences()).preferredUrlViewers).toEqual({
      [key]: '["owned-app"]',
    });
  });
});
