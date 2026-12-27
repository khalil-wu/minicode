// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SidebarSortMenu } from "./SidebarSortMenu";

afterEach(() => {
  cleanup();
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
});
