/* @vitest-environment jsdom */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../desktop/runtime", async (importOriginal) => {
  const original = await importOriginal<typeof import("../desktop/runtime")>();
  return { ...original, isDesktop: () => false };
});

import {
  readPluginViewerPreferences,
  removePreferredUrlViewer,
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

it("reads the committed map after acquiring the shared viewer lock, including URL removals", async () => {
  const other = preferredViewerStorageKey("local", "txt");
  const url = MCP_DEEP_LINK_SERVER_PREFIX + "first";
  const sibling = MCP_DEEP_LINK_SERVER_PREFIX + "second";
  const request = vi.fn(async (_key: string, write: () => Promise<unknown>) => {
    // Another window commits while this one waits for its turn.
    localStorage.setItem("minicode:preferredViewers", JSON.stringify({ [other]: "default" }));
    localStorage.setItem("minicode:preferredUrlViewers", JSON.stringify({ [url]: "old", [sibling]: "new" }));
    return write();
  });
  vi.stubGlobal("navigator", { locks: { request } });
  try {
    expect(await savePreferredFileViewer("local", "csv", "sheet")).toEqual({
      [other]: "default", [preferredViewerStorageKey("local", "csv")]: "sheet",
    });
    expect(await savePreferredUrlViewer(url, "changed")).toEqual({ [url]: "changed", [sibling]: "new" });
    expect(await removePreferredUrlViewer(url)).toEqual({ [sibling]: "new" });
    expect(request).toHaveBeenCalledTimes(3);
  } finally {
    vi.unstubAllGlobals();
  }
});
