// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { SidebarSortMenu } from "./SidebarSortMenu";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("SidebarSortMenu IME and Escape propagation", () => {
  it("stops composing Escape propagation and ignores composing or defaultPrevented trigger keys", () => {
    const parentKeyDown = vi.fn();
    render(
      <div onKeyDown={parentKeyDown}>
        <SidebarSortMenu section="chats" mode="manual" onSelect={vi.fn()} />
      </div>,
    );

    const trigger = screen.getByRole("button", { name: "聊天侧边栏选项" });

    // Composing Escape must stop propagation and not open the menu
    fireEvent.keyDown(trigger, { key: "Escape", isComposing: true });
    fireEvent.keyDown(trigger, { key: "Escape", keyCode: 229 });
    expect(parentKeyDown).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();

    // Composing Enter / ArrowDown / Process must not open the menu
    fireEvent.keyDown(trigger, { key: "Process" });
    fireEvent.keyDown(trigger, { key: "ArrowDown", isComposing: true });
    fireEvent.keyDown(trigger, { key: "Enter", keyCode: 229 });
    expect(screen.queryByRole("menu")).toBeNull();

    // defaultPrevented ArrowDown / Enter must not open the menu
    const preventedArrow = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
    preventedArrow.preventDefault();
    trigger.dispatchEvent(preventedArrow);
    const preventedEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    preventedEnter.preventDefault();
    trigger.dispatchEvent(preventedEnter);
    expect(screen.queryByRole("menu")).toBeNull();

    // Normal ArrowDown opens the menu
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(screen.getByRole("menu", { name: "聊天侧边栏选项" })).toBeTruthy();
  });

  it("matches :where([data-theme=dark]) for single inset .5px ring at root and nested dark containers", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const style = document.createElement("style");
    style.textContent = readFileSync(resolve(__dirname, "./SidebarSortMenu.css"), "utf8");
    document.head.append(style);
    const prevTheme = document.documentElement.getAttribute("data-theme");
    const wrapper = document.createElement("div");
    wrapper.setAttribute("data-theme", "dark");
    document.body.append(wrapper);
    try {
      render(<SidebarSortMenu section="chats" mode="manual" onSelect={vi.fn()} />);
      fireEvent.keyDown(screen.getByRole("button", { name: "聊天侧边栏选项" }), { key: "ArrowDown" });
      const menu = screen.getByRole("menu", { name: "聊天侧边栏选项" });

      document.documentElement.setAttribute("data-theme", "light");
      const lightShadow = getComputedStyle(menu).getPropertyValue("--menu-shadow").trim();
      expect(lightShadow.match(/var\(--sort-menu-ring\)/g)).toHaveLength(1);
      expect(lightShadow).not.toContain("inset");
      expect(lightShadow).toContain("0 8px 16px -4px #0000001f");

      document.documentElement.setAttribute("data-theme", "dark");
      const rootDarkShadow = getComputedStyle(menu).getPropertyValue("--menu-shadow").trim();
      expect(rootDarkShadow.match(/var\(--sort-menu-ring\)/g)).toHaveLength(1);
      expect(rootDarkShadow).toContain("inset var(--sort-menu-ring)");
      expect(rootDarkShadow).toContain("0 8px 16px -4px #0000001f");

      // Nested [data-theme="dark"] inside light :root must still paint the inset ring.
      document.documentElement.setAttribute("data-theme", "light");
      const origParent = menu.parentNode;
      const origNext = menu.nextSibling;
      try {
        wrapper.append(menu);
        const nestedDarkShadow = getComputedStyle(menu).getPropertyValue("--menu-shadow").trim();
        expect(nestedDarkShadow.match(/var\(--sort-menu-ring\)/g)).toHaveLength(1);
        expect(nestedDarkShadow).toContain("inset var(--sort-menu-ring)");
        expect(nestedDarkShadow).toContain("0 8px 16px -4px #0000001f");
      } finally {
        if (origParent) origParent.insertBefore(menu, origNext);
      }
    } finally {
      if (prevTheme === null) document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", prevTheme);
      wrapper.remove();
      style.remove();
    }
  });

  it.each([
    { locale: "zh-CN" as const, expected: "项目侧边栏选项", obsolete: "选项" },
    { locale: "en-US" as const, expected: "Project sidebar options", obsolete: "Options" },
  ])("uses sidebarElectron.flatProjectSidebar.projectOptionsLabel as aria-label without a tooltip wrapper in $locale", ({ locale, expected, obsolete }) => {
    vi.useFakeTimers();
    render(
      <LanguageProvider locale={locale}>
        <SidebarSortMenu section="projects" mode="manual" onSelect={vi.fn()} />
      </LanguageProvider>,
    );

    const trigger = screen.getByRole("button", { name: expected });
    expect(trigger.getAttribute("aria-label")).toBe(expected);
    const icon = trigger.querySelector('svg[data-source-icon="sliders-light-16"]');
    expect(icon?.getAttribute("viewBox")).toBe("0 0 16 16");
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(trigger.getAttribute("aria-label")).not.toBe(obsolete);
    expect(trigger.getAttribute("title")).toBeNull();
    fireEvent.pointerEnter(trigger);
    act(() => {
      vi.advanceTimersByTime(200);
    });

    // Upstream Eq0M/cuHO renders the projects options button with aria-label and no Tooltip wrapper.
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(trigger.getAttribute("aria-describedby")).toBeNull();
  });
});
