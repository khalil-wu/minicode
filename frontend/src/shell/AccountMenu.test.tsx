/* @vitest-environment jsdom */
import { useRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DesktopPetState } from "../desktop/runtime";
import { LanguageProvider } from "../i18n";
import { DEFAULT_SHORTCUT_BINDINGS, formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import { useAppStore } from "../stores";
import { ProfileAccountMenu } from "./AccountMenu";

const mocks = vi.hoisted(() => ({ pushToast: vi.fn() }));
vi.mock("../hooks/useDesktopPreferences", () => ({
  useDesktopPreferences: () => ({ preferences: { urlOpenTarget: "external-browser" }, error: "", update: vi.fn() }),
}));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: mocks.pushToast }));

function createPetsMock(initial: DesktopPetState) {
  let listener: ((state: DesktopPetState) => void) | undefined;
  return {
    getState: vi.fn(async () => initial),
    update: vi.fn(async () => initial),
    onStateChanged: vi.fn((cb: (state: DesktopPetState) => void) => {
      listener = cb;
      return () => { listener = undefined; };
    }),
    emit: (next: DesktopPetState) => listener?.(next),
  };
}

function mount(locale: "zh-CN" | "en-US", opts?: { pets?: ReturnType<typeof createPetsMock>; petState?: DesktopPetState }) {
  const onOpenSettings = vi.fn();
  const onClose = vi.fn();
  function Harness() {
    const trigger = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);
    return <>
      <button ref={trigger} type="button" onClick={() => setOpen(true)}>Profile trigger</button>
      {open && <ProfileAccountMenu
        position={{ x: 16, y: 16 }}
        anchor={trigger.current!}
        returnFocusTo={trigger.current!}
        pets={opts?.pets as never}
        petState={opts?.petState}
        onOpenSettings={onOpenSettings}
        onClose={() => { onClose(); setOpen(false); }}
      />}
    </>;
  }
  render(<LanguageProvider locale={locale}><Harness /></LanguageProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Profile trigger" }));
  return { onOpenSettings, onClose };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  useAppStore.setState({ shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS } });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  ["en-US", "Open profile menu"],
  ["zh-CN", "打开个人资料菜单"],
] as const)("sets the upstream aria-label in %s", (locale, ariaLabel) => {
  mount(locale);
  expect(screen.getByRole("menu", { name: ariaLabel })).toBeTruthy();
});

it("opens the personalization settings tab from the profile menu", () => {
  useAppStore.setState({ settingsOpen: false, settingsTab: "general" });
  mount("zh-CN");
  fireEvent.click(screen.getByRole("menuitem", { name: "个性化" }));
  expect(useAppStore.getState().settingsOpen).toBe(true);
  expect(useAppStore.getState().settingsTab).toBe("personalization");
});

it("shows Show Pet with its shortcut when closed and hides the shortcut when Hide Pet is shown", () => {
  const closedState: DesktopPetState = {
    petVisible: false,
    miniOpen: false,
    openAvatarOverlayShortcut: "CommandOrControl+Shift+P",
    openAvatarOverlayShortcutActive: true,
  } as DesktopPetState;
  const pets = createPetsMock(closedState);
  mount("en-US", { pets, petState: closedState });
  const root = screen.getByRole("menu", { name: "Open profile menu" });
  const items = within(root).getAllByRole("menuitem");
  expect(items.map(el => el.querySelector(".flex-fill.truncate")?.textContent)).toEqual(["Show Pet", "Personalization", "Settings", "Help"]);
  expect(items[0].textContent).toContain(formatShortcutForDisplay("Mod+Shift+P"));
  expect(items[2].textContent).toContain(formatShortcutForDisplay(DEFAULT_SHORTCUT_BINDINGS.settings));
  fireEvent.click(items[0]);
  expect(pets.update).toHaveBeenCalledExactlyOnceWith({ petVisible: true });

  cleanup();
  const openState: DesktopPetState = { ...closedState, petVisible: true, miniOpen: true };
  mount("en-US", { pets: createPetsMock(openState), petState: openState });
  const hideItem = screen.getByRole("menuitem", { name: "Hide Pet" });
  expect(hideItem.textContent).not.toContain(formatShortcutForDisplay("Mod+Shift+P"));
});

it("subscribes to pet state updates and surfaces update errors via toast", async () => {
  const closedState: DesktopPetState = { petVisible: false, miniOpen: false } as DesktopPetState;
  const pets = createPetsMock(closedState);
  pets.update.mockRejectedValueOnce(new Error("pet toggle failed"));
  mount("en-US", { pets });
  const showItem = await screen.findByRole("menuitem", { name: /Show Pet/ });
  act(() => pets.emit({ ...closedState, petVisible: true, miniOpen: true }));
  expect(await screen.findByRole("menuitem", { name: "Hide Pet" })).toBeTruthy();
  fireEvent.click(showItem);
  await act(async () => { await Promise.resolve(); });
  expect(mocks.pushToast).toHaveBeenCalledWith("Error: pet toggle failed", "error");
});

it("applies upstream opaque surface, light/dark menu ring, and browser icon opacity rules", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const accountCss = readFileSync(resolve(__dirname, "./AccountMenu.css"), "utf8");
  const styleEl = document.createElement("style");
  // Include base .context-menu-surface cascade rules from ui-polish.css to verify override specificity.
  styleEl.textContent = `
    .context-menu-surface {
      backdrop-filter: blur(8px);
      box-shadow: var(--codex-model-picker-overlay-shadow);
    }
    .context-menu-surface .mc-menu-leading-icon { opacity: .75; }
    ${accountCss}
  `;
  document.head.appendChild(styleEl);
  try {
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-minicode-window-type");
    mount("en-US");
    const rootMenu = screen.getByRole("menu", { name: "Open profile menu" });
    const rootStyle = getComputedStyle(rootMenu);
    expect(rootStyle.width).toBe("228px");
    expect(rootStyle.background).toBe("var(--codex-surface-elevated-secondary)");
    expect(rootStyle.backdropFilter).toBe("none");
    expect(rootStyle.boxShadow).toBe("0 0 0 .5px var(--codex-border-default), 0 8px 16px -4px #0000001f");

    fireEvent.click(within(rootMenu).getByRole("menuitem", { name: "Help" }));
    const helpMenu = screen.getByRole("menu", { name: "Help" });
    const helpStyle = getComputedStyle(helpMenu);
    expect(helpStyle.minWidth).toBe("min(220px, calc(100vw - 16px))");
    expect(helpStyle.background).toBe("var(--codex-surface-elevated-secondary)");
    expect(helpStyle.backdropFilter).toBe("none");
    expect(helpStyle.boxShadow).toBe("0 0 0 .5px var(--codex-border-default), 0 8px 16px -4px #0000001f");

    const leadingIcon = rootMenu.querySelector(".mc-menu-leading-icon")!;
    expect(getComputedStyle(leadingIcon).opacity).toBe("0.75");

    // Dark theme switches --menu-stroke to inset per a22ebfba2edf.css.
    document.documentElement.setAttribute("data-theme", "dark");
    expect(getComputedStyle(rootMenu).boxShadow).toBe("inset 0 0 0 .5px var(--codex-border-default), 0 8px 16px -4px #0000001f");
    expect(getComputedStyle(helpMenu).boxShadow).toBe("inset 0 0 0 .5px var(--codex-border-default), 0 8px 16px -4px #0000001f");

    // Browser window sets --profile-menu-icon-opacity to 1 per 18dacdad3718.css.
    document.documentElement.setAttribute("data-minicode-window-type", "browser");
    expect(getComputedStyle(leadingIcon).opacity).toBe("1");
  } finally {
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-minicode-window-type");
    styleEl.remove();
  }
});

it("applies outer .5px ring in light mode and inset .5px ring in dark mode to .mc-rail-explore-menu", () => {
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  const { resolve } = require("node:path") as typeof import("node:path");
  const shellMenusCss = readFileSync(resolve(__dirname, "./ShellMenus.css"), "utf8");
  const accountCss = readFileSync(resolve(__dirname, "./AccountMenu.css"), "utf8");
  const styleEl = document.createElement("style");
  // Include base .context-menu-surface rule from ui-polish.css to verify override specificity.
  styleEl.textContent = `
    .context-menu-surface {
      box-shadow: var(--codex-model-picker-overlay-shadow);
    }
    ${shellMenusCss}
    ${accountCss}
  `;
  document.head.appendChild(styleEl);
  const exploreMenu = document.createElement("div");
  exploreMenu.className = "context-menu-surface mc-rail-explore-menu";
  exploreMenu.setAttribute("role", "menu");
  document.body.appendChild(exploreMenu);
  try {
    document.documentElement.removeAttribute("data-theme");
    const lightStyle = getComputedStyle(exploreMenu);
    expect(lightStyle.boxShadow).toBe("0 0 0 .5px var(--codex-border-default), 0 8px 16px -4px #0000001f");
    expect(lightStyle.getPropertyValue("--menu-shadow").trim()).toBe("0 0 0 .5px var(--codex-border-default),0 8px 16px -4px #0000001f");
    // 946952.edf0b1fbea.js@1469882 uses contentWidth="sidebar" (182679@1142794: min-w-[172px] max-w-[240px]), no fixed 228px width.
    expect(lightStyle.width).toBe("auto");
    expect(lightStyle.minWidth).toBe("min(172px, calc(100vw - 16px))");
    expect(lightStyle.maxWidth).toBe("240px");

    document.documentElement.setAttribute("data-theme", "dark");
    expect(getComputedStyle(exploreMenu).boxShadow).toBe("inset 0 0 0 .5px var(--codex-border-default), 0 8px 16px -4px #0000001f");
    expect(getComputedStyle(exploreMenu).getPropertyValue("--menu-shadow").trim()).toBe("inset 0 0 0 .5px var(--codex-border-default),0 8px 16px -4px #0000001f");
  } finally {
    document.documentElement.removeAttribute("data-theme");
    exploreMenu.remove();
    styleEl.remove();
  }
});
