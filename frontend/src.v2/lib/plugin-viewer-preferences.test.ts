import { describe, expect, it } from "vitest";
import { pluginViewerIcon } from "./plugin-viewer-preferences";

describe("file viewer approval icons", () => {
  it("scores pixel area within each theme and keeps the first tie", () => {
    expect(pluginViewerIcon({ icons: [
      { src: "data:neutral" },
      { src: "data:square", theme: "light", sizes: ["32x32"] },
      { src: " data:wide ", theme: "light", sizes: ["bad", " 65x16 "] },
      { src: "data:tie", theme: "light", sizes: ["16x65"] },
    ] })).toEqual({ logoUrl: "data:wide", logoDarkUrl: "data:neutral" });
  });

  it("ranks any and unspecified sizes equally and mirrors a lone theme", () => {
    expect(pluginViewerIcon({ icons: [
      { src: "data:large", theme: "dark", sizes: ["1024x1024"] },
      { src: "data:vector", theme: "dark", sizes: [" ANY "] },
      { src: "data:last", theme: "dark" },
    ], serverIcons: [{ src: "https://example.invalid/icon" }] })).toEqual({
      logoUrl: "data:vector", logoDarkUrl: "data:vector",
      serverIcon: { logoUrl: "https://example.invalid/icon", logoDarkUrl: "https://example.invalid/icon" },
    });
  });

  it("falls back to server metadata for unusable tool icons and accepts legacy catalogs", () => {
    expect(pluginViewerIcon({ icons: [{ src: "http://example.invalid" }, { src: "file:///icon" }],
      serverIcons: [{ src: "data:server" }] })).toEqual({ logoUrl: "data:server", logoDarkUrl: "data:server" });
    expect(pluginViewerIcon({ icon: { src: "data:legacy" } })?.logoUrl).toBe("data:legacy");
    expect(pluginViewerIcon({ icon: { src: "javascript:noop" } })).toBeUndefined();
  });
});
