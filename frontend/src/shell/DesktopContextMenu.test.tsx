// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DesktopContextMenu } from "./SidebarNativeMenu";

const bridge = vi.hoisted(() => ({ platform: "darwin", show: vi.fn() }));
vi.mock("../desktop/runtime", async load => ({ ...await load<typeof import("../desktop/runtime")>(),
  desktop: () => ({ platformInfo: { platform: bridge.platform }, menu: { showContextMenu: bridge.show } }),
}));
const anchor = document.createElement("button");
const run = vi.fn(), close = vi.fn();
const items = [{ label: "Reload", menuShortcut: "R", onClick: run }, { label: "Close", disabled: true, onClick: run }];
const position = { x: 80, y: 300, anchor };
const show = (shortcuts = true) => <StrictMode>
  <DesktopContextMenu onClose={close} items={items} position={position} anchor={anchor}
    menuShortcuts={shortcuts} ariaLabel="Tab menu" />
</StrictMode>;

beforeEach(() => {
  document.body.append(anchor);
  bridge.show.mockReset();
  run.mockClear();
  close.mockClear();
});
afterEach(() => { cleanup(); anchor.remove(); });

it.each([["darwin", true], ["linux", false], ["win32", false]] as const)(
  "passes only the coordinates and one native template on %s with shortcuts %s", async (platform, shortcuts) => {
    bridge.platform = platform;
    let reply!: (value: string) => void;
    bridge.show.mockReturnValue(new Promise(resolve => { reply = resolve; }));
    const menu = render(show(shortcuts));
    await act(async () => {});
    menu.rerender(show(shortcuts));
    expect(bridge.show).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ id: "1", label: "Reload", accelerator: "R", enabled: true }),
      expect.objectContaining({ id: "2", label: "Close", enabled: false }),
    ], { x: 80, y: 300 });
    expect(screen.queryByRole("menu")).toBeNull();
    await act(async () => { reply("1"); });
    expect(run).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

it.each(["win32", "linux"])("uses the local letter only in the open web menu on %s", platform => {
  bridge.platform = platform;
  render(show());
  const menu = screen.getByRole("menu", { name: "Tab menu" });
  for (const modifier of [{ shiftKey: true }, { altKey: true }, { ctrlKey: true }, { metaKey: true },
    { repeat: true }, { isComposing: true }]) fireEvent.keyDown(menu, { key: "r", ...modifier });
  expect(run).not.toHaveBeenCalled();
  fireEvent.keyDown(menu, { key: "r" });
  expect(bridge.show).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
});
