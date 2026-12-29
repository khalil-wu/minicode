import { expect } from "@playwright/test";
import { test } from "./fixtures/desktop-session";
import { installNativeContextMenuProbe } from "./fixtures/native-context-menu";

test("the native context menu keeps its owner, nested commands, disabled state and cancellation", async ({ desktop: { app, page } }) => {
  const probe = await installNativeContextMenuProbe(app);
  const owner = await app.browserWindow(page);
  const popup = () => page.evaluate(() => (window as any).__MINICODE_RUNTIME__.desktop.menu.showContextMenu([
    { id: "pin", label: "Pin", accelerator: "P", iconMask: new Uint8Array(32 * 32).fill(255) },
    { label: "Copy", submenu: [{ id: "path", label: "Path", enabled: false }, { id: "link", label: "Link" }] },
    { type: "separator" },
    { id: "close", label: "Close", accelerator: "W" },
  ], { x: 110, y: 29 }));
  try {
    const expected = await owner.evaluate(win => ({
      x: Math.round(110 * win.webContents.getZoomFactor()), y: Math.round(29 * win.webContents.getZoomFactor()), windowId: win.id,
    }));
    const selection = popup();
    const menu = await probe.waitForMenu();
    expect(menu).toMatchObject(expected);
    expect(menu.items).toMatchObject([
      { label: "Pin", accelerator: "P", enabled: true },
      { label: "Copy", submenu: [{ label: "Path", enabled: false }, { label: "Link", enabled: true }] },
      { type: "separator" },
      { label: "Close", accelerator: "W" },
    ]);
    if (process.platform === "darwin") expect(menu.items[0].iconSize).toEqual({ width: 16, height: 16 });
    await expect(probe.choose(["Copy", "Path"])).rejects.toThrow("Unavailable native menu item");
    await probe.choose(["Copy", "Link"]);
    expect(await selection).toBe("link");
    const cancelled = popup();
    await probe.waitForMenu();
    await probe.dismiss();
    expect(await cancelled).toBeNull();
  } finally {
    await probe.dispose();
    await owner.dispose();
  }
});
