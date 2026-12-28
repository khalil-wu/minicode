// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextMenu } from "./ContextMenu";
import { useRef, useState } from "react";
import { PanelVisibilityContext } from "../shell/panel-visibility";
import { useEscapeKey } from "../hooks/useFocusTrap";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

const menuLayout = (width: number, height: number) => {
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(width);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(height);
};

describe("ContextMenu keyboard navigation", () => {
  it("keeps whole-tree Escape and the owning picker's callback as the default", () => {
    const close = vi.fn(), escape = vi.fn();
    render(<ContextMenu position={{ x: 0, y: 0 }} onClose={close} onEscape={escape} focusFirst
      items={[{ label: "Parent", submenu: [{ label: "Child" }] }]} />);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Child" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
    expect(escape).toHaveBeenCalledOnce();
  });

  it("keeps an opt-in checkbox submenu mounted while its controlled value changes", () => {
    const Harness = () => {
      const [checked, setChecked] = useState(true);
      const [open, setOpen] = useState(true);
      return open && <ContextMenu position={{ x: 0, y: 0 }} onClose={() => setOpen(false)}
        ariaLabel="Options" initialFocus="first" compactDropdown="keyboard" escapeBehavior="back"
        items={[{ label: "Show", submenu: [
          { label: "Archived chats", checkType: "checkbox", checked, closeOnSelect: false, onClick: () => setChecked(value => !value) },
        ] }]} />;
    };
    render(<Harness />);
    const parent = screen.getByRole("menuitem", { name: "Show" });
    fireEvent.click(parent);
    let checkbox = screen.getByRole("menuitemcheckbox", { name: "Archived chats" });
    expect(checkbox.getAttribute("aria-checked")).toBe("true");
    checkbox.focus();
    fireEvent.click(checkbox);
    checkbox = screen.getByRole("menuitemcheckbox", { name: "Archived chats" });
    expect(checkbox.getAttribute("aria-checked")).toBe("false");
    expect(screen.getAllByRole("menu")).toHaveLength(2);
    expect(parent.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(checkbox);
    fireEvent.keyDown(checkbox, { key: "Escape" });
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(document.activeElement).toBe(parent);
    fireEvent.keyDown(parent, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("keeps a checked menu item focused when its submenu moves under a stationary pointer", () => {
    const items = (archived: boolean) => [
      ...(!archived ? [{ label: "Sort" }] : []),
      { label: "Show", submenu: [
        { label: "Project chats", checked: true, checkType: "checkbox" as const },
        { label: "Archived chats", checked: archived, checkType: "checkbox" as const, closeOnSelect: false },
      ] },
    ];
    const menu = (archived: boolean) => <ContextMenu position={{ x: 0, y: 0 }} onClose={vi.fn()}
      compactDropdown="pointer" escapeBehavior="back" items={items(archived)} />;
    const view = render(menu(false));
    fireEvent.click(screen.getByRole("menuitem", { name: "Show" }));
    const row = screen.getByRole("menuitemcheckbox", { name: "Archived chats" });
    const point = { clientX: 400, clientY: 150 };
    fireEvent.mouseMove(row, point);
    fireEvent.click(row, point);
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue({ top: -28 } as DOMRect);
    view.rerender(menu(true));
    fireEvent.mouseLeave(row, point);
    expect(document.activeElement).toBe(row);
    const project = screen.getByRole("menuitemcheckbox", { name: "Project chats" });
    fireEvent.mouseMove(project, { clientX: 400, clientY: 92 });
    expect(document.activeElement).toBe(project);
    fireEvent.mouseLeave(project, { clientX: 620, clientY: 92 });
    expect(document.activeElement).toBe(project.closest('[role="menu"]'));
  });

  it("retains click-to-enter and legacy icons for regular context menus", () => {
    render(<ContextMenu position={{ x: 40, y: 30 }} onClose={vi.fn()} focusFirst
      items={[{ label: "More", submenu: [{ label: "Checked", checkType: "radio", checked: true }] }]} />);
    const parent = screen.getByRole("menuitem", { name: "More" });
    fireEvent.click(parent, { detail: 1 });
    const child = screen.getByRole("menuitemradio");
    expect(document.activeElement).toBe(child);
    expect(parent.querySelector('[data-menu-source-icon="submenu"]')).toBeTruthy();
    expect(child.querySelector('[data-sidebar-source-icon="sort-check"]')).toBeTruthy();
    for (const menu of screen.getAllByRole("menu")) expect(menu.style.padding).toBe("4px");
  });

  it("backs out of the topmost flyout after a rerender, even with focus still on its parent", () => {
    vi.useFakeTimers();
    const close = vi.fn(), escape = vi.fn();
    const menu = (x: number) => <ContextMenu position={{ x, y: 0 }} onClose={close} onEscape={escape}
      escapeBehavior="back" initialFocus="last" items={[
        { label: "First" }, { label: "Parent", submenu: [{ label: "Child", submenu: [{ label: "Leaf" }] }] },
        { label: "Disabled", disabled: true }, { label: "", separator: true },
      ]} />;
    const { rerender } = render(menu(0));
    const root = screen.getByRole("menu"), parent = screen.getByRole("menuitem", { name: "Parent" });
    expect(document.activeElement).toBe(parent);
    fireEvent.keyDown(parent, { key: "ArrowRight" });
    const child = screen.getByRole("menuitem", { name: "Child" });
    fireEvent.mouseMove(child);
    act(() => vi.advanceTimersByTime(200));
    rerender(menu(30));
    expect(document.activeElement).toBe(child);
    fireEvent.keyDown(child, { key: "Escape", isComposing: true });
    expect(screen.getAllByRole("menu")).toHaveLength(3);
    fireEvent.keyDown(child, { key: "Escape" });
    expect(screen.getAllByRole("menu")).toHaveLength(2);
    expect(document.activeElement).toBe(child);
    fireEvent.keyDown(child, { key: "Escape" });
    expect(screen.getByRole("menu")).toBe(root);
    expect(document.activeElement).toBe(parent);
    expect(close).not.toHaveBeenCalled();
    expect(escape).not.toHaveBeenCalled();
    fireEvent.keyDown(parent, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
    expect(escape).toHaveBeenCalledOnce();
  });

  it("does not let a stationary pointer steal focus from a keyboard-opened flyout", () => {
    vi.useFakeTimers();
    render(<ContextMenu position={{ x: 0, y: 0 }} onClose={vi.fn()} focusFirst items={[
      { label: "Parent", submenu: [{ label: "First" }, { label: "Last" }] },
    ]} />);
    const parent = screen.getByRole("menuitem", { name: "Parent" });
    fireEvent.keyDown(parent, { key: "ArrowRight" });
    const child = screen.getByRole("menuitem", { name: "First" });
    const last = screen.getByRole("menuitem", { name: "Last" });
    // Opening the flyout with the keyboard must not let the stationary pointer
    // choose a different row. A real pointer move still follows the source menu.
    expect(document.activeElement).toBe(child);
    fireEvent.keyDown(child, { key: "End" });
    expect(document.activeElement).toBe(last);
    fireEvent.mouseEnter(child);
    expect(document.activeElement).toBe(last);
    fireEvent.mouseMove(child);
    expect(document.activeElement).toBe(child);
  });

  it("renders optional row descriptions and reports Escape to the owning picker", () => {
    const close = vi.fn(), escape = vi.fn(), action = vi.fn();
    render(<ContextMenu position={{ x: 0, y: 0 }} onClose={close} onEscape={escape}
      items={[{ label: "Standard", description: "Default speed", onClick: action }]} />);
    const row = screen.getByRole("menuitem", { name: /Standard.*Default speed/ });
    expect(row.querySelector(".mc-menu-description")?.textContent).toBe("Default speed");
    fireEvent.keyDown(row, { key: "Escape", isComposing: true });
    expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(row, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
    expect(escape).toHaveBeenCalledOnce();
    expect(action).not.toHaveBeenCalled();
  });

  it("selects a described row without invoking the owning picker Escape callback", () => {
    const close = vi.fn(), escape = vi.fn(), action = vi.fn();
    render(<ContextMenu position={{ x: 0, y: 0 }} onClose={close} onEscape={escape}
      items={[{ label: "Custom", description: "Catalog description", onClick: action }]} />);
    fireEvent.click(screen.getByRole("menuitem", { name: /Custom.*Catalog description/ }));
    expect(close).toHaveBeenCalledOnce();
    expect(action).toHaveBeenCalledOnce();
    expect(escape).not.toHaveBeenCalled();
  });
  it.each(["pointer", "keyboard"])("closes immediately and opens again with %s", (input) => {
    vi.useFakeTimers();
    const Owner = () => {
      const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
      return <><button onClick={event => setAnchor(anchor ? null : event.currentTarget)}
        onKeyDown={event => { if (event.key === "ArrowDown") setAnchor(event.currentTarget); }}>Options</button>
        {anchor && <ContextMenu anchor={anchor} position={{ x: 0, y: 0 }} onClose={() => setAnchor(null)} items={[{ label: "Open" }]} />}</>;
    };
    render(<Owner />);
    const trigger = screen.getByRole("button", { name: "Options" });
    trigger.focus(); fireEvent.click(trigger);
    const previous = screen.getByRole("menu");
    fireEvent.keyDown(previous, { key: "Escape" });
    expect(document.body.contains(previous)).toBe(false);
    if (input === "pointer") { fireEvent.pointerDown(trigger); fireEvent.click(trigger); }
    else fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const reopened = screen.getByRole("menu");
    expect(reopened).not.toBe(previous);
    act(() => vi.advanceTimersByTime(100));
    expect(screen.getByRole("menu")).toBe(reopened);
  });

  it("retires an open menu and flyout when its retained panel hides without selecting or restoring hidden focus", () => {
    const action = vi.fn(), close = vi.fn();
    const Panel = ({ visible }: { visible: boolean }) => {
      const [open, setOpen] = useState(false);
      return <PanelVisibilityContext.Provider value={visible}>
        <button onClick={() => setOpen(true)}>Open options</button>
        {open && <ContextMenu position={{ x: 20, y: 20 }} onClose={() => { close(); setOpen(false); }} items={[
          { label: "Open in", submenu: [{ label: "Editor", onClick: action }] },
        ]} />}
      </PanelVisibilityContext.Provider>;
    };
    const view = render(<Panel visible />);
    const trigger = screen.getByRole("button", { name: "Open options" });
    trigger.focus(); fireEvent.click(trigger);
    screen.getByRole("menuitem", { name: "Open in" }).focus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(screen.getByRole("menuitem", { name: "Editor" })).toBeTruthy();
    const focus = vi.spyOn(trigger, "focus");
    view.rerender(<Panel visible={false} />);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(close).toHaveBeenCalledOnce();
    expect(focus).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
    view.rerender(<Panel visible />);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(trigger);
    screen.getByRole("menuitem", { name: "Open in" }).focus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    fireEvent.click(document.activeElement!);
    expect(action).toHaveBeenCalledOnce();
  });

  it("typeaheads and returns through a five-level submenu without selecting a different level", () => {
    const action = vi.fn(), close = vi.fn();
    render(<ContextMenu position={{ x: 0, y: 0 }} onClose={close} items={[
      { label: "Archive" }, { label: "Copy", submenu: [{ label: "Copy source", submenu: [{ label: "Files", submenu: [{ label: "Nested", submenu: [
        { label: "Unavailable", disabled: true }, { label: "Alpha" }, { label: "Beta", onClick: action },
      ] }] }] }] },
    ]} />);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "c" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Copy" }));
    for (const label of ["Copy source", "Files", "Nested", "Alpha"]) {
      fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
      expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: label }));
    }
    fireEvent.keyDown(document.activeElement!, { key: "b" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Beta" }));
    for (const shiftKey of [false, true]) {
      expect(fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey })).toBe(false);
      expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Beta" }));
      expect(close).not.toHaveBeenCalled();
    }
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Nested" }));
    expect(action).not.toHaveBeenCalled();
  });
  it("opens a submenu after separators with Right, navigates only that menu, and returns with Left", () => {
    const close = vi.fn(), choose = vi.fn();
    render(<ContextMenu position={{ x: 20, y: 20 }} onClose={close} items={[
      { label: "Rename" }, { label: "", separator: true },
      { label: "Open in", submenu: [{ label: "VS Code", onClick: choose }, { label: "File Explorer" }] },
    ]} />);
    const parent = screen.getByRole("menuitem", { name: "Open in" });
    parent.focus();
    fireEvent.keyDown(parent, { key: "ArrowRight" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "VS Code" }));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "File Explorer" }));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(screen.queryByRole("menuitem", { name: "VS Code" })).toBeNull();
    expect(document.activeElement).toBe(parent);
    expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(parent, { key: "ArrowRight" });
    fireEvent.click(screen.getByRole("menuitem", { name: "VS Code" }));
    expect(close).toHaveBeenCalledOnce();
    expect(choose).toHaveBeenCalledOnce();
  });
  it("stops at the first and last enabled items while skipping separators and disabled actions", () => {
    render(<ContextMenu position={{ x: 0, y: 0 }} onClose={vi.fn()} items={[
      { label: "Unavailable", disabled: true }, { label: "First" },
      { label: "", separator: true }, { label: "Last" },
    ]} />);
    const key = (value: string) => fireEvent.keyDown(document.activeElement!, { key: value });
    key("ArrowDown");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "First" }));
    key("ArrowDown");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Last" }));
    key("ArrowDown");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Last" }));
    key("End");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Last" }));
    key("Home");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "First" }));
    key("ArrowUp");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "First" }));
  });

  it("searches a multiword prefix without letting Space activate the focused native button", () => {
    const select = vi.fn();
    render(<ContextMenu position={{ x: 0, y: 0 }} onClose={vi.fn()} items={[
      { label: "Copy project", onClick: select }, { label: "Copy source", onClick: select },
    ]} />);
    for (const key of ["c", "o", "p", "y", " "]) {
      expect(fireEvent.keyDown(document.activeElement!, { key })).toBe(false);
    }
    fireEvent.keyDown(document.activeElement!, { key: "s" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Copy source" }));
    expect(select).not.toHaveBeenCalled();
  });

  it("waits 200ms before hovering open and cancels a pending flyout on leaving or keyboard input", () => {
    vi.useFakeTimers();
    render(<ContextMenu position={{ x: 20, y: 20 }} onClose={vi.fn()} items={[
      { label: "Help", submenu: [{ label: "Guide" }] },
    ]} />);
    const help = screen.getByRole("menuitem", { name: "Help" });
    fireEvent.mouseEnter(help);
    act(() => vi.advanceTimersByTime(250));
    expect(screen.queryByRole("menuitem", { name: "Guide" })).toBeNull();
    expect(document.activeElement).not.toBe(help);
    fireEvent.mouseMove(help);
    expect(document.activeElement).toBe(help);
    act(() => vi.advanceTimersByTime(199));
    expect(screen.queryByRole("menuitem", { name: "Guide" })).toBeNull();
    fireEvent.mouseLeave(help);
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByRole("menuitem", { name: "Guide" })).toBeNull();
    fireEvent.mouseMove(help);
    fireEvent.keyDown(help, { key: "h" });
    act(() => vi.advanceTimersByTime(200));
    expect(screen.queryByRole("menuitem", { name: "Guide" })).toBeNull();
    fireEvent.mouseMove(help);
    act(() => vi.advanceTimersByTime(200));
    expect(screen.getByRole("menuitem", { name: "Guide" })).toBeTruthy();
    expect(document.activeElement).toBe(help);
  });

  it("cancels pending and open children when their actual parent becomes disabled", () => {
    vi.useFakeTimers();
    const view = render(<ContextMenu position={{ x: 20, y: 20 }} onClose={vi.fn()} items={[{ label: "Open", submenu: [{ label: "Editor" }] }]} />);
    const parent = screen.getByRole("menuitem", { name: "Open" });
    fireEvent.mouseMove(parent);
    view.rerender(<ContextMenu position={{ x: 20, y: 20 }} onClose={vi.fn()} items={[{ label: "Open", disabled: true, submenu: [{ label: "Editor" }] }]} />);
    act(() => vi.advanceTimersByTime(200));
    expect(screen.queryByRole("menuitem", { name: "Editor" })).toBeNull();
    fireEvent.mouseMove(parent); fireEvent.click(parent);
    expect(screen.queryByRole("menuitem", { name: "Editor" })).toBeNull();
    view.rerender(<ContextMenu position={{ x: 20, y: 20 }} onClose={vi.fn()} items={[{ label: "Open", submenu: [{ label: "Editor" }] }]} />);
    parent.focus(); fireEvent.keyDown(parent, { key: "ArrowRight" });
    expect(screen.getByRole("menuitem", { name: "Editor" })).toBeTruthy();
    view.rerender(<ContextMenu position={{ x: 20, y: 20 }} onClose={vi.fn()} items={[{ label: "Open", disabled: true, submenu: [{ label: "Editor" }] }]} />);
    expect(screen.queryByRole("menuitem", { name: "Editor" })).toBeNull();
  });

  it.each(["right", "left"] as const)("keeps a diagonal path to a %s flyout from being intercepted by its sibling", side => {
    vi.useFakeTimers();
    menuLayout(180, 126);
    const left = side === "right" ? 100 : window.innerWidth - 224;
    const childLeft = side === "right" ? left + 184 : left - 184;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
      if (this.getAttribute("role") === "menu") {
        const x = this.getAttribute("aria-label") === "Open" ? childLeft : left;
        return { left: x, right: x + 180, top: 94, bottom: 220, width: 180, height: 126 } as DOMRect;
      }
      return { left: left + 7, right: left + 173, top: 100, bottom: 134, width: 166, height: 34 } as DOMRect;
    });
    render(<ContextMenu position={{ x: left, y: 50 }} onClose={vi.fn()} items={[
      { label: "Open", submenu: [{ label: "Editor" }] }, { label: "Sibling" },
    ]} />);
    const parent = screen.getByRole("menuitem", { name: "Open" });
    const sibling = screen.getByRole("menuitem", { name: "Sibling" });
    fireEvent.click(parent);
    const child = screen.getByRole("menu", { name: "Open" });
    expect(child.dataset.side).toBe(side);
    const leaveX = side === "right" ? left + 150 : left + 25;
    const siblingX = leaveX + (side === "right" ? 10 : -10);
    fireEvent.mouseMove(parent, { clientX: leaveX + (side === "right" ? -20 : 20), clientY: 120 });
    fireEvent.mouseMove(parent, { clientX: leaveX, clientY: 132 });
    fireEvent.mouseLeave(parent, { clientX: leaveX, clientY: 132 });
    fireEvent.mouseMove(sibling, { clientX: siblingX, clientY: 145 });
    expect(screen.getByRole("menuitem", { name: "Editor" })).toBeTruthy();
    expect(document.activeElement).toBe(parent);
    act(() => vi.advanceTimersByTime(300));
    fireEvent.mouseMove(sibling, { clientX: siblingX, clientY: 145 });
    expect(screen.queryByRole("menuitem", { name: "Editor" })).toBeNull();
    expect(document.activeElement).toBe(sibling);
    fireEvent.keyDown(sibling, { key: "ArrowUp" });
    expect(document.activeElement).toBe(parent);
  });

  it.each(["right", "left"] as const)("keeps a direct pointer jump into its %s flyout despite the previous direction", side => {
    menuLayout(180, 126);
    const parentLeft = side === "right" ? 20 : window.innerWidth - 190;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: parentLeft,
      right: parentLeft + 180, top: 100, bottom: 134, width: 180, height: 34 } as DOMRect);
    render(<ContextMenu position={{ x: parentLeft, y: 100 }} onClose={vi.fn()} items={[
      { label: "Open", submenu: [{ label: "Editor" }] },
    ]} />);
    const parent = screen.getByRole("menuitem", { name: "Open" });
    fireEvent.click(parent);
    const child = screen.getByRole("menuitem", { name: "Editor" });
    expect(screen.getByRole("menu", { name: "Open" }).dataset.side).toBe(side);
    fireEvent.mouseMove(parent, { clientX: 100, clientY: 120 });
    fireEvent.mouseMove(parent, { clientX: side === "left" ? 110 : 90, clientY: 120 });
    fireEvent.mouseOut(parent, { relatedTarget: child, clientX: side === "left" ? 10 : 350, clientY: 120 });
    expect(screen.getByRole("menuitem", { name: "Editor" })).toBe(child);
  });

  it("bottom-aligns Help using layout dimensions rather than its transformed paint bounds", () => {
    menuLayout(180, 126);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
      if (this.getAttribute("role") === "menu") return { left: 100, right: 278.2, top: 100, bottom: 224.74, width: 178.2, height: 124.74 } as DOMRect;
      return { left: 107, right: 273, top: 330, bottom: 364, width: 166, height: 34 } as DOMRect;
    });
    render(<ContextMenu position={{ x: 100, y: 100 }} onClose={vi.fn()} items={[
      { label: "Help", alignToParentBottom: true, submenu: [{ label: "Guide" }] },
    ]} />);
    fireEvent.click(screen.getByRole("menuitem", { name: "Help" }));
    const child = screen.getByRole("menu", { name: "Help" });
    expect(child.style.left).toBe("277px");
    expect(Number.parseFloat(child.style.top) + 126).toBe(368);
  });

  it("anchors the profile to the rail's actual end edge and keeps sizing local to the root", () => {
    menuLayout(228, 100);
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({ left: 16, right: 48, top: 600, bottom: 632, width: 32, height: 32 } as DOMRect);
    render(<ContextMenu position={{ x: 0, y: 0 }} anchor={trigger} side="right" align="end" alignOffset={-4}
      style={{ width: 228 }} onClose={vi.fn()} items={[{ label: "Help", submenuClassName: "opaque-help", submenu: [{ label: "Guide" }] }]} />);
    const root = screen.getByRole("menu");
    expect(root.style.left).toBe("52px");
    expect(root.style.top).toBe("536px");
    fireEvent.click(screen.getByRole("menuitem", { name: "Help" }));
    const child = screen.getByRole("menu", { name: "Help" });
    expect(child.classList.contains("opaque-help")).toBe(true);
    expect(child.style.width).toBe("");
    trigger.remove();
  });

  it("closes on Escape without sending it to the global interrupt handler", () => {
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();
    const close = vi.fn();
    const interrupt = vi.fn();
    window.addEventListener("keydown", interrupt);
    try {
      render(<ContextMenu position={{ x: 0, y: 0 }} onClose={close} items={[{ label: "Open" }]} />);
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
      expect(close).toHaveBeenCalledOnce();
      expect(interrupt).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(trigger);
    } finally {
      window.removeEventListener("keydown", interrupt);
      trigger.remove();
    }
  });
  it("restores the trigger after a keyboard action and allows the action's own focus target to take precedence", () => {
    const trigger = document.createElement("button");
    const target = document.createElement("input");
    document.body.append(trigger, target);
    const close = vi.fn();
    trigger.focus();
    const items = [{ label: "Copy" }, { label: "Open", onClick: () => target.focus() }];
    let view = render(<ContextMenu position={{ x: 0, y: 0 }} onClose={close} items={items} />);
    screen.getByRole("menuitem", { name: "Copy" }).focus();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy" }));
    expect(document.activeElement).toBe(trigger);
    view.unmount();
    view = render(<ContextMenu position={{ x: 0, y: 0 }} onClose={close} items={items} />);
    screen.getByRole("menuitem", { name: "Open" }).focus();
    fireEvent.click(screen.getByRole("menuitem", { name: "Open" }));
    expect(document.activeElement).toBe(target);
    expect(close).toHaveBeenCalledTimes(2);
    view.unmount(); trigger.remove(); target.remove();
  });

  it("closes before running the selected action once and preserves the action's focus", () => {
    vi.useFakeTimers();
    const target = document.createElement("input"); document.body.append(target);
    const action = vi.fn(() => target.focus()), close = vi.fn();
    const view = render(<ContextMenu position={{ x: 0, y: 0 }} onClose={close} items={[{ label: "Open", onClick: action }]} />);
    const item = screen.getByRole("menuitem", { name: "Open" });
    fireEvent.click(item);
    expect(close).toHaveBeenCalledOnce();
    expect(close.mock.invocationCallOrder[0]).toBeLessThan(action.mock.invocationCallOrder[0]);
    expect(action).toHaveBeenCalledOnce();
    fireEvent.click(item);
    expect(action).toHaveBeenCalledOnce();
    act(() => vi.advanceTimersByTime(100));
    expect(close).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(target);
    view.unmount(); target.remove();
  });

  it("does not schedule another dismissal after the menu owner unmounts", () => {
    vi.useFakeTimers();
    const close = vi.fn();
    const view = render(<ContextMenu position={{ x: 0, y: 0 }} onClose={close} items={[{ label: "Open" }]} />);
    const menu = screen.getByRole("menu");
    fireEvent.keyDown(menu, { key: "Escape" });
    view.unmount();
    act(() => vi.advanceTimersByTime(200));
    expect(close).toHaveBeenCalledOnce();
  });
  it("keeps a menu on screen after a negative launcher coordinate and a viewport resize", () => {
    menuLayout(200, 180);
    const box = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 200, height: 180 } as DOMRect);
    const view = render(<ContextMenu position={{ x: -50, y: window.innerHeight - 4 }} onClose={vi.fn()} items={[{ label: "Open" }]} />);
    const menu = screen.getByRole("menu");
    expect(menu.style.left).toBe("8px");
    expect(Number.parseFloat(menu.style.top) + 180).toBeLessThanOrEqual(window.innerHeight - 8);
    const previousHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 300 });
    fireEvent(window, new Event("resize"));
    expect(Number.parseFloat(menu.style.top) + 180).toBeLessThanOrEqual(292);
    Object.defineProperty(window, "innerHeight", { configurable: true, value: previousHeight });
    view.unmount(); box.mockRestore();
  });
  it("closes when a new overlay takes focus without moving that focus back to the old trigger", async () => {
    const trigger = document.createElement("button");
    const nextInput = document.createElement("input");
    document.body.append(trigger, nextInput); trigger.focus();
    const close = vi.fn();
    const view = render(<ContextMenu position={{ x: 20, y: 20 }} onClose={close} items={[{ label: "Open" }]} />);
    await act(async () => new Promise<void>((resolve) => window.setTimeout(resolve, 0)));
    act(() => nextInput.focus());
    expect(close).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(nextInput);
    view.unmount(); trigger.remove(); nextInput.remove();
  });
  it("keeps both menu levels anchored while the underlying pane scrolls without closing or stealing focus", async () => {
    menuLayout(180, 100);
    const pane = document.createElement("div");
    const trigger = document.createElement("button");
    pane.appendChild(trigger);
    document.body.appendChild(pane);
    let triggerTop = 100;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
      if (this === trigger) return { left: 150, right: 250, top: triggerTop, bottom: triggerTop + 34, width: 100, height: 34 } as DOMRect;
      if (this.getAttribute("role") === "menu") {
        const left = Number.parseFloat(this.style.left), top = Number.parseFloat(this.style.top);
        return { left, right: left + 180, top, bottom: top + 100, width: 180, height: 100 } as DOMRect;
      }
      const parent = this.closest<HTMLElement>('[role="menu"]')!;
      const left = Number.parseFloat(parent.style.left) + 4, top = Number.parseFloat(parent.style.top) + 4;
      return { left, right: left + 172, top, bottom: top + 34, width: 172, height: 34 } as DOMRect;
    });
    const close = vi.fn();
    const view = render(<ContextMenu position={{ x: 20, y: 20 }} anchor={trigger} onClose={close} items={[{ label: "Open", submenu: [{ label: "Editor" }] }]} />);
    await act(async () => new Promise<void>((resolve) => window.setTimeout(resolve, 0)));
    const root = screen.getByRole("menu");
    expect(root.style.top).toBe("140px");
    fireEvent.click(screen.getByRole("menuitem", { name: "Open" }));
    const child = screen.getByRole("menu", { name: "Open" });
    expect(child.style.top).toBe("140px");
    const focused = document.activeElement;
    fireEvent.scroll(child);
    expect(close).not.toHaveBeenCalled();
    triggerTop = 40;
    fireEvent.scroll(pane);
    expect(close).not.toHaveBeenCalled();
    expect(root.style.top).toBe("80px");
    expect(child.style.top).toBe("80px");
    expect(document.activeElement).toBe(focused);
    view.unmount(); pane.remove();
  });

  it("shields shifted items after dynamic insertion until the pointer moves >= 2px while preserving keyboard activation", () => {
    const onRename = vi.fn();
    const onArchive = vi.fn();
    const onDelete = vi.fn();
    const onScheduled = vi.fn();
    const baseItems = [
      { id: "rename", label: "重命名", onClick: onRename },
      { id: "archive", label: "归档", onClick: onArchive },
      { id: "delete", label: "删除", danger: true, onClick: onDelete },
    ];
    const expandedItems = [
      { id: "rename", label: "重命名", onClick: onRename },
      { id: "scheduled-task", label: "添加计划任务…", onClick: onScheduled },
      { id: "archive", label: "归档", onClick: onArchive },
      { id: "delete", label: "删除", danger: true, onClick: onDelete },
    ];

    // 1. Hover "删除", insert item above so "归档" moves into its slot -> same-position click blocked
    const view1 = render(<ContextMenu position={{ x: 20, y: 20 }} onClose={vi.fn()} items={baseItems} />);
    fireEvent.mouseMove(screen.getByRole("menuitem", { name: "删除" }), { clientX: 50, clientY: 120 });
    view1.rerender(<ContextMenu position={{ x: 20, y: 20 }} onClose={vi.fn()} items={expandedItems} />);
    const shiftedArchive1 = screen.getByRole("menuitem", { name: "归档" });
    fireEvent.pointerDown(shiftedArchive1, { clientX: 50, clientY: 120 });
    fireEvent.mouseDown(shiftedArchive1, { clientX: 50, clientY: 120 });
    fireEvent.click(shiftedArchive1, { clientX: 50, clientY: 120 });
    expect(onArchive).not.toHaveBeenCalled();
    expect(onDelete).not.toHaveBeenCalled();

    // 2. Deliberate pointer move >= 2px clears the displacement shield and allows click
    fireEvent.mouseMove(screen.getByRole("menu"), { clientX: 60, clientY: 128 });
    fireEvent.pointerDown(shiftedArchive1, { clientX: 60, clientY: 128 });
    fireEvent.mouseDown(shiftedArchive1, { clientX: 60, clientY: 128 });
    fireEvent.click(shiftedArchive1, { clientX: 60, clientY: 128 });
    expect(onArchive).toHaveBeenCalledTimes(1);
    view1.unmount();

    // 3. Pressing "删除" mid-press before dynamic insertion cancels stale click
    const view2 = render(<ContextMenu position={{ x: 20, y: 20 }} onClose={vi.fn()} items={baseItems} />);
    const delete2 = screen.getByRole("menuitem", { name: "删除" });
    fireEvent.mouseMove(delete2, { clientX: 50, clientY: 120 });
    fireEvent.pointerDown(delete2, { clientX: 50, clientY: 120 });
    fireEvent.mouseDown(delete2, { clientX: 50, clientY: 120 });
    view2.rerender(<ContextMenu position={{ x: 20, y: 20 }} onClose={vi.fn()} items={expandedItems} />);
    fireEvent.click(screen.getByRole("menuitem", { name: "归档" }), { clientX: 50, clientY: 120 });
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }), { clientX: 50, clientY: 120 });
    expect(onArchive).toHaveBeenCalledTimes(1);
    expect(onDelete).not.toHaveBeenCalled();
    view2.unmount();

    // 4. Keyboard focus on "删除" survives insertion above and Enter activates "删除"
    const view3 = render(<ContextMenu position={{ x: 20, y: 20 }} onClose={vi.fn()} items={baseItems} />);
    const delete3 = screen.getByRole("menuitem", { name: "删除" });
    delete3.focus();
    view3.rerender(<ContextMenu position={{ x: 20, y: 20 }} onClose={vi.fn()} items={expandedItems} />);
    expect(document.activeElement).toBe(delete3);
    fireEvent.keyDown(delete3, { key: "Enter" });
    fireEvent.click(delete3);
    expect(onDelete).toHaveBeenCalledTimes(1);
    view3.unmount();
  });

  it("repositions when trigger layout ancestors resize and dismisses without stealing focus when hidden", async () => {
    menuLayout(180, 90);
    const resizeCallbacks: ResizeObserverCallback[] = [];
    const observedTargets: Element[] = [];
    const OriginalResizeObserver = globalThis.ResizeObserver;
    class TrackingResizeObserver {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) { this.cb = cb; resizeCallbacks.push(cb); }
      observe(target: Element) { observedTargets.push(target); }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", TrackingResizeObserver);
    try {
      const onClose = vi.fn();
      let anchorLeft = 400;
      const Host = ({ hiddenAncestor = false }: { hiddenAncestor?: boolean }) => {
        const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
        return (
          <div data-testid="anc" hidden={hiddenAncestor || undefined}>
            <button onClick={(e) => setAnchor(e.currentTarget)}>More</button>
            {anchor && <ContextMenu anchor={anchor} position={{ x: 0, y: 0 }} side="bottom" align="end" onClose={() => { onClose(); setAnchor(null); }} items={[{ label: "Action" }]} />}
          </div>
        );
      };
      const view = render(<Host />);
      const trigger = screen.getByRole("button", { name: "More" });
      vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => ({
        x: anchorLeft,
        y: 30,
        left: anchorLeft,
        right: anchorLeft + 28,
        top: 30,
        bottom: 58,
        width: 28,
        height: 28,
        toJSON: () => ({}),
      }));

      fireEvent.click(trigger);
      const menu = screen.getByRole("menu");
      expect(menu.style.left).toBe("248px");
      expect(observedTargets).toContain(screen.getByTestId("anc"));

      anchorLeft = 720;
      act(() => {
        for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
      });
      expect(menu.style.left).toBe("568px");

      const focusSpy = vi.spyOn(trigger, "focus");
      await act(async () => {
        view.rerender(<Host hiddenAncestor />);
        await Promise.resolve();
      });
      expect(onClose).toHaveBeenCalledOnce();
      expect(screen.queryByRole("menu")).toBeNull();
      expect(focusSpy).not.toHaveBeenCalled();
    } finally {
      vi.stubGlobal("ResizeObserver", OriginalResizeObserver);
    }
  });

  it("dismisses a detached trigger through its parent child-list observer without restoring detached focus", async () => {
    const onClose = vi.fn();
    const Host = () => {
      const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
      return <div>
        <button onClick={event => setAnchor(event.currentTarget)}>Detach anchor</button>
        {anchor && <ContextMenu anchor={anchor} position={{ x: 0, y: 0 }} onClose={() => { onClose(); setAnchor(null); }} items={[{ label: "Action" }]} />}
      </div>;
    };
    render(<Host />);
    const trigger = screen.getByRole("button", { name: "Detach anchor" });
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu");
    const focus = vi.spyOn(trigger, "focus");
    await act(async () => { trigger.remove(); await Promise.resolve(); });
    expect(document.body.contains(menu)).toBe(false); expect(onClose).toHaveBeenCalledOnce();
    expect(focus).not.toHaveBeenCalled();
  });

  it("includes ActivityViewOptions restore-defaults in menu keyboard navigation and recovers focus when reset unmounts it", async () => {
    const { LanguageProvider } = await import("../i18n");
    const {
      ActivityViewOptions,
      DEFAULT_ACTIVITY_VIEW_OPTIONS,
      readActivityViewOptions,
      writeActivityViewOptions,
    } = await import("../shell/ActivityViewOptions");

    localStorage.clear();
    const changes: Array<typeof DEFAULT_ACTIVITY_VIEW_OPTIONS> = [];
    const onRefresh = vi.fn();
    const Harness = () => {
      const [options, setOptions] = useState(() => readActivityViewOptions());
      return (
        <LanguageProvider locale="zh-CN">
          <button type="button">Before sentinel</button>
          <ActivityViewOptions
            options={options}
            onChange={(next) => {
              changes.push(next);
              writeActivityViewOptions(next);
              setOptions(next);
            }}
            onRefresh={onRefresh}
            hasReadPriority={false}
            canMarkAllRead
            canArchive
            onMarkAllRead={vi.fn()}
            onArchive={vi.fn()}
          />
        </LanguageProvider>
      );
    };

    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "活动视图选项" });
    trigger.focus();
    fireEvent.click(trigger);

    // The display choices stay open when customization adds the reset button.
    const menu = screen.getByRole("menu");
    const pinnedItem = screen.getByRole("menuitemcheckbox", { name: "置顶" });
    fireEvent.click(pinnedItem);
    expect(readActivityViewOptions()).toEqual({ priority: true, pinned: true, scheduled: false });
    expect(onRefresh).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBe(menu);

    // Keyboard navigation (Home / ArrowUp) reaches the "恢复默认设置" menuitem, and Tab stays trapped inside the menu.
    fireEvent.keyDown(menu, { key: "Home" });
    const resetButton = screen.getByRole("menuitem", { name: "恢复默认设置" });
    expect(document.activeElement).toBe(resetButton);
    expect(fireEvent.keyDown(resetButton, { key: "Tab" })).toBe(false);
    expect(fireEvent.keyDown(resetButton, { key: "Tab", shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(resetButton);

    // Keyboard activation resets defaults once, keeps menu open, and moves focus onto a live item instead of document.body.
    changes.length = 0;
    fireEvent.keyDown(resetButton, { key: "Enter" });
    fireEvent.click(resetButton);
    expect(changes).toEqual([DEFAULT_ACTIVITY_VIEW_OPTIONS]);
    expect(onRefresh).toHaveBeenCalledOnce();
    expect(readActivityViewOptions()).toEqual({ priority: true, pinned: false, scheduled: false });
    expect(screen.queryByRole("menuitem", { name: "恢复默认设置" })).toBeNull();
    expect(screen.getByRole("menu")).toBe(menu);
    expect(document.activeElement).not.toBe(document.body);
    expect(menu.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole("menuitemcheckbox", { name: "优先事项部分" }));

    // Escape closes the open menu cleanly and returns focus to the trigger.
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("recovers focus into menu after pointer-clicking restore-defaults so Escape still closes the menu", async () => {
    const { LanguageProvider } = await import("../i18n");
    const {
      ActivityViewOptions,
      DEFAULT_ACTIVITY_VIEW_OPTIONS,
    } = await import("../shell/ActivityViewOptions");

    const onRefresh = vi.fn();
    const Harness = () => {
      const [options, setOptions] = useState({ ...DEFAULT_ACTIVITY_VIEW_OPTIONS, pinned: true });
      return (
        <LanguageProvider locale="zh-CN">
          <ActivityViewOptions
            options={options}
            onChange={setOptions}
            onRefresh={onRefresh}
            hasReadPriority={false}
            canMarkAllRead={false}
            canArchive={false}
            onMarkAllRead={vi.fn()}
            onArchive={vi.fn()}
          />
        </LanguageProvider>
      );
    };

    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "活动视图选项" });
    fireEvent.click(trigger);

    const resetButton = screen.getByRole("menuitem", { name: "恢复默认设置" });
    fireEvent.pointerDown(resetButton);
    resetButton.focus();
    fireEvent.click(resetButton);
    expect(onRefresh).toHaveBeenCalledOnce();

    const menu = screen.getByRole("menu");
    expect(document.activeElement).not.toBe(document.body);
    expect(menu.contains(document.activeElement)).toBe(true);

    // Arrow navigation continues working and Escape closes the menu returning focus to trigger.
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitemcheckbox", { name: "置顶" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("propagates mc-editor-menu-surface to nested submenus while keeping default menus unaffected", () => {
    menuLayout(200, 120);
    render(
      <ContextMenu
        className="mc-editor-menu-surface"
        position={{ x: 10, y: 10 }}
        onClose={vi.fn()}
        items={[{ label: "More", submenu: [{ label: "Nested" }] }]}
      />,
    );
    const root = screen.getByRole("menu");
    expect(root.classList.contains("mc-editor-menu-surface")).toBe(true);
    fireEvent.click(screen.getByRole("menuitem", { name: "More" }));
    const child = screen.getByRole("menu", { name: "More" });
    expect(child.classList.contains("mc-editor-menu-surface")).toBe(true);
  });

  it("A11Y-03: captures Escape on anchored ContextMenu before underlying useEscapeKey layer and restores anchor focus", () => {
    const closeUnderlying = vi.fn();
    const Host = () => {
      const pageRef = useRef<HTMLDivElement>(null);
      const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
      useEscapeKey(closeUnderlying, true, pageRef);
      return (
        <div ref={pageRef} tabIndex={-1}>
          <button type="button" onClick={event => setAnchor(event.currentTarget)}>More actions</button>
          {anchor && (
            <ContextMenu
              anchor={anchor}
              position={{ x: 0, y: 0 }}
              onClose={() => setAnchor(null)}
              items={[{ label: "Rename" }, { label: "Delete" }]}
            />
          )}
        </div>
      );
    };

    render(<Host />);
    const trigger = screen.getByRole("button", { name: "More actions" });
    trigger.focus();
    fireEvent.click(trigger);
    expect(screen.getByRole("menu")).toBeTruthy();

    // Even when focus stays on the anchor inside the underlying SettingsCenter/modal,
    // Escape must only close the ContextMenu in capture phase and NOT close the underlying layer.
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Escape", isComposing: true });
    expect(screen.getByRole("menu")).toBeTruthy();
    expect(closeUnderlying).not.toHaveBeenCalled();

    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(closeUnderlying).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);

    // Second Escape closes the underlying layer cleanly.
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(closeUnderlying).toHaveBeenCalledTimes(1);
  });

  it("respects explicit align=end on compactDropdown roots while preserving default start alignment for other menus", () => {
    menuLayout(180, 108);
    const prevWidth = window.innerWidth;
    const prevDpr = window.devicePixelRatio;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1362.5 });
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 1.6 });
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    let rect = { left: 1063.75, right: 1091.55, top: 200, bottom: 228, width: 27.8, height: 28 } as DOMRect;
    vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => rect);
    try {
      // Explicit align="end" (e.g. ProviderRowActions / upstream 999019): right-aligned to trigger
      const endView = render(
        <ContextMenu
          anchor={trigger}
          position={{ x: rect.right, y: rect.bottom }}
          side="bottom"
          align="end"
          compactDropdown="pointer"
          onClose={vi.fn()}
          items={[{ id: "switch", label: "切换提供商" }]}
        />,
      );
      const endMenu = screen.getByRole("menu");
      const endLeft = Number.parseFloat(endMenu.style.left);
      expect(endLeft).toBeCloseTo(910.375, 3);
      expect(endLeft + 180).toBeLessThanOrEqual(rect.right);
      endView.unmount();

      // Omitted align on compactDropdown (e.g. BrowserIntegrationTab): keeps original start default
      const defaultView = render(
        <ContextMenu
          anchor={trigger}
          position={{ x: 0, y: 0 }}
          compactDropdown="pointer"
          onClose={vi.fn()}
          items={[{ id: "open", label: "打开页面" }]}
        />,
      );
      expect(Number.parseFloat(screen.getByRole("menu").style.left)).toBeCloseTo(1064.75, 3);
      defaultView.unmount();

      // Explicit align="start" (e.g. SidebarSortMenu / ActivityViewOptions): stays start-aligned
      const startView = render(
        <ContextMenu
          anchor={trigger}
          position={{ x: 0, y: 0 }}
          align="start"
          compactDropdown="pointer"
          onClose={vi.fn()}
          items={[{ id: "sort", label: "排序" }]}
        />,
      );
      expect(Number.parseFloat(screen.getByRole("menu").style.left)).toBeCloseTo(1064.75, 3);
      startView.unmount();

      // Near left edge, align="end" clamps within viewport padding (snap(6) @ 1.6x + 1 = 7.25)
      rect = { left: 10, right: 38, top: 200, bottom: 228, width: 28, height: 28 } as DOMRect;
      const clampedView = render(
        <ContextMenu
          anchor={trigger}
          position={{ x: rect.right, y: rect.bottom }}
          align="end"
          compactDropdown="pointer"
          onClose={vi.fn()}
          items={[{ id: "switch", label: "切换提供商" }]}
        />,
      );
      expect(Number.parseFloat(screen.getByRole("menu").style.left)).toBeCloseTo(7.25, 3);
      clampedView.unmount();
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: prevWidth });
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: prevDpr });
      trigger.remove();
    }
  });

  it("allows the first click after initial placement settles while keeping displacement protection for real scroll", () => {
    menuLayout(180, 108);
    const pane = document.createElement("div");
    const trigger = document.createElement("button");
    pane.appendChild(trigger);
    document.body.appendChild(pane);
    let triggerBottom = 228;
    let settledTop = 234; // pre-placement / pre-transition top on mount
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === trigger) {
        return { left: 800, right: 828, top: triggerBottom - 28, bottom: triggerBottom, width: 28, height: 28 } as DOMRect;
      }
      if (this.getAttribute("role") === "menuitem") {
        return { left: 650, right: 820, top: settledTop, bottom: settledTop + 30, width: 170, height: 30 } as DOMRect;
      }
      return { left: 644, right: 824, top: settledTop - 6, bottom: settledTop + 102, width: 180, height: 108 } as DOMRect;
    });

    try {
      const onSwitch = vi.fn();
      const onClose = vi.fn();
      const view1 = render(
        <ContextMenu
          anchor={trigger}
          position={{ x: 828, y: 228 }}
          side="bottom"
          align="end"
          compactDropdown="pointer"
          onClose={onClose}
          items={[
            { id: "switch", label: "切换提供商", onClick: onSwitch },
            { id: "edit", label: "编辑提供商" },
          ]}
        />,
      );
      const menu1 = screen.getByRole("menu");
      // Default surface disables CSS transitions so reduced-motion 0.01ms never delays placement.
      expect(menu1.style.transitionProperty).toBe("none");

      // Simulate initial placement / animation completing before the pointer first enters the menu.
      settledTop = 239;
      const item1 = screen.getByRole("menuitem", { name: "切换提供商" });
      fireEvent.mouseMove(item1, { clientX: 720, clientY: 250 });
      expect(fireEvent.pointerDown(item1, { button: 0, clientX: 720, clientY: 250 })).toBe(true);
      expect(fireEvent.mouseDown(item1, { button: 0, clientX: 720, clientY: 250 })).toBe(true);
      fireEvent.click(item1, { detail: 1, clientX: 720, clientY: 250 });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onSwitch).toHaveBeenCalledTimes(1);
      view1.unmount();

      // Genuine scroll AFTER pointer intent still trips displacement protection until pointer moves >= 2px.
      onSwitch.mockClear();
      onClose.mockClear();
      triggerBottom = 228;
      settledTop = 239;
      const view2 = render(
        <ContextMenu
          anchor={trigger}
          position={{ x: 828, y: 228 }}
          side="bottom"
          align="end"
          compactDropdown="pointer"
          onClose={onClose}
          items={[
            { id: "switch", label: "切换提供商", onClick: onSwitch },
            { id: "edit", label: "编辑提供商" },
          ]}
        />,
      );
      const item2 = screen.getByRole("menuitem", { name: "切换提供商" });
      fireEvent.mouseMove(item2, { clientX: 720, clientY: 250 });
      triggerBottom = 268;
      settledTop = 279;
      fireEvent.scroll(pane);
      expect(fireEvent.pointerDown(item2, { button: 0, clientX: 720, clientY: 250 })).toBe(false);
      fireEvent.click(item2, { detail: 1, clientX: 720, clientY: 250 });
      expect(onSwitch).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();

      // Deliberate pointer movement >= 2px clears the scroll shield and allows selection.
      fireEvent.mouseMove(item2, { clientX: 724, clientY: 254 });
      expect(fireEvent.pointerDown(item2, { button: 0, clientX: 724, clientY: 254 })).toBe(true);
      fireEvent.click(item2, { detail: 1, clientX: 724, clientY: 254 });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onSwitch).toHaveBeenCalledTimes(1);
      view2.unmount();

      // Direct press without prior mouseMove after initial placement settles also works on first click.
      onSwitch.mockClear();
      onClose.mockClear();
      triggerBottom = 228;
      settledTop = 234;
      const view3 = render(
        <ContextMenu
          anchor={trigger}
          position={{ x: 828, y: 228 }}
          side="bottom"
          align="end"
          compactDropdown="pointer"
          style={{ transitionProperty: "opacity, transform" }}
          onClose={onClose}
          items={[
            { id: "switch", label: "切换提供商", onClick: onSwitch },
            { id: "edit", label: "编辑提供商" },
          ]}
        />,
      );
      expect(screen.getByRole("menu").style.transitionProperty).toBe("opacity, transform");
      settledTop = 239;
      const item3 = screen.getByRole("menuitem", { name: "切换提供商" });
      expect(fireEvent.pointerDown(item3, { button: 0, clientX: 720, clientY: 250 })).toBe(true);
      item3.focus();
      expect(fireEvent.mouseDown(item3, { button: 0, clientX: 720, clientY: 250 })).toBe(true);
      fireEvent.click(item3, { detail: 1, clientX: 720, clientY: 250 });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onSwitch).toHaveBeenCalledTimes(1);
      view3.unmount();
    } finally {
      pane.remove();
    }
  });
});
