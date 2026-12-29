import { expect, type ElectronApplication } from "@playwright/test";

type NativeItem = {
  id: string;
  label: string;
  enabled: boolean;
  checked: boolean;
  type: string;
  accelerator: string | null;
  iconSize: { width: number; height: number } | null;
  submenu?: NativeItem[];
};

/**
 * Keep the real preload, IPC validation, Electron menu template, callbacks
 * and owner. Replace only the OS popup so a hidden test window never puts an
 * interactive menu on the desktop. Dispose before closing the test app.
 */
export async function installNativeContextMenuProbe(app: ElectronApplication) {
  const probe = await app.evaluateHandle(({ app, Menu }) => {
    if (!app.commandLine.hasSwitch("use-mock-keychain") || !app.commandLine.getSwitchValue("user-data-dir")) {
      throw new Error("Only an isolated Electron test session may inspect native menus.");
    }
    const original = Menu.prototype.popup;
    type Popup = NonNullable<Parameters<typeof original>[0]>;
    type MenuType = InstanceType<typeof Menu>;
    let active: { menu: MenuType; options: Popup } | null = null;
    const read = (menu: MenuType): NativeItem[] => menu.items.map(item => ({
      id: item.id,
      label: item.label,
      enabled: item.enabled,
      checked: item.checked,
      type: item.type,
      accelerator: item.accelerator ?? null,
      iconSize: item.icon && typeof item.icon !== "string" ? item.icon.getSize() : null,
      ...(item.submenu ? { submenu: read(item.submenu) } : {}),
    }));
    const dismiss = () => {
      const old = active;
      active = null;
      old?.options.callback?.();
    };
    const popup: typeof original = function (this: MenuType, options = {}) {
      dismiss();
      active = { menu: this, options };
    };
    Menu.prototype.popup = popup;
    return {
      current: () => active && {
        items: read(active.menu),
        x: active.options.x, y: active.options.y, windowId: active.options.window?.id,
      },
      // Read only the current macOS template alpha, at the requested backing
      // scale. Keep icon bytes out of the normal command and label snapshots.
      readIconMasks(scaleFactor: number) {
        if (!active) throw new Error("No active native menu");
        const masks: Array<{ path: string[]; alpha: number[] }> = [];
        const inspect = (menu: MenuType, parent: string[]) => {
          for (const item of menu.items) {
            const path = [...parent, item.label];
            if (item.icon && typeof item.icon !== "string") {
              const bitmap = item.icon.toBitmap({ scaleFactor });
              const alpha: number[] = [];
              for (let offset = 3; offset < bitmap.length; offset += 4) alpha.push(bitmap[offset]);
              masks.push({ path, alpha });
            }
            if (item.submenu) inspect(item.submenu, path);
          }
        };
        inspect(active.menu, []);
        return masks;
      },
      choose(path: string[]) {
        if (!active || !path.length) throw new Error("No native menu selection");
        let menu: MenuType | undefined = active.menu;
        for (const [index, label] of path.entries()) {
          const item: MenuType["items"][number] | undefined = menu?.items.find(candidate => candidate.label === label);
          if (!item || !item.enabled || !item.visible) throw new Error("Unavailable native menu item " + label);
          if (index + 1 === path.length) {
            if (item.submenu || !item.click) throw new Error("Expected a native menu command");
            try { item.click(); } finally { dismiss(); }
            return;
          }
          menu = item.submenu;
        }
      },
      dismiss,
      dispose() {
        if (Menu.prototype.popup === popup) Menu.prototype.popup = original;
        dismiss();
      },
    };
  });
  return {
    async waitForMenu() {
      await expect.poll(() => probe.evaluate(state => !!state.current()), { timeout: 10_000 }).toBe(true);
      const menu = await probe.evaluate(state => state.current());
      if (!menu) throw new Error("Native menu was dismissed before inspection");
      return menu;
    },
    readIconMasks: (scaleFactor: number) => probe.evaluate((state, factor) => state.readIconMasks(factor), scaleFactor),
    choose: (label: string | string[]) => probe.evaluate((state, path) =>
      state.choose(path), Array.isArray(label) ? label : [label]),
    dismiss: () => probe.evaluate(state => state.dismiss()),
    async dispose() {
      try { await probe.evaluate(state => state.dispose()); }
      finally { await probe.dispose(); }
    },
  };
}
