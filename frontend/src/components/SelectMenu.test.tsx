// @vitest-environment jsdom

import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SelectMenu } from "./SelectMenu";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { LanguageProvider } from "../i18n";
import { PanelVisibilityContext } from "../shell/panel-visibility";

const ControlledSelect = ({ disabled = false }: { disabled?: boolean }) => {
  const [value, setValue] = useState("auto");
  return (
    <SelectMenu ariaLabel="推理强度" value={value} disabled={disabled} onValueChange={setValue}>
      <option value="auto">自动</option>
      <option value="low">低</option>
      <option value="high">高</option>
    </SelectMenu>
  );
};

const SearchableLanguages = ({ onValueChange }: { onValueChange: (value: string) => void }) => (
  <SelectMenu ariaLabel="Language" className="settings-select" align="end" menuWidth={240}
    value="zh-CN" onValueChange={onValueChange} search={{ placeholder: "Search languages", actionValue: "auto",
      matches: (value, query) => value.toLowerCase().includes(query.toLowerCase()) }}>
    <option value="auto">Auto detect</option><option value="en-US">English</option><option value="zh-CN">简体中文</option>
  </SelectMenu>
);

const ControlledEfforts = ({ disabled = false, onChange, onDefault }: {
  disabled?: boolean;
  onChange: (value: string[]) => void;
  onDefault?: () => void;
}) => {
  const [value, setValue] = useState(["low", "high"]);
  return <SelectMenu multiple ariaLabel="Available efforts" className="settings-select" value={value}
    selectedLabel={`${value.length} selected`} disabled={disabled}
    onValueChange={next => { onChange(next); setValue(next); }}
    optionActions={{ default: () => { onDefault?.(); setValue(["low", "high"]); } }}>
    <option value="low">Light</option><option value="minimal">Minimal</option><option value="high">High</option>
    <option value="persistent" disabled>Persistent</option><hr /><option value="default">Default</option>
  </SelectMenu>;
};

describe("SelectMenu", () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

  it("uses settings menu navigation and the checkbox glyph for a multiple selection", async () => {
    const change = vi.fn();
    render(<ControlledEfforts onChange={change} />);
    const trigger = screen.getByRole("button", { name: "Available efforts，当前：2 selected" });
    fireEvent.keyDown(trigger, { key: "ArrowUp" });
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const menu = screen.getByRole("menu", { name: "Available efforts" });
    expect(menu.getAttribute("aria-orientation")).toBe("vertical");
    const first = screen.getByRole("menuitemcheckbox", { name: "Light" });
    await waitFor(() => expect(document.activeElement).toBe(first));
    expect(first.querySelector(".mc-select-check svg")?.getAttribute("viewBox")).toBe("0 0 17 17");
    expect(first.querySelector(".mc-select-check svg")?.getAttribute("width")).toBe("16");
    fireEvent.keyDown(first, { key: "PageDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Default" }));
    fireEvent.keyDown(document.activeElement!, { key: "PageUp" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(change).not.toHaveBeenCalled();
  });

  it("keeps checkbox toggles open and skips disabled Persistent during keyboard navigation", async () => {
    const change = vi.fn();
    render(<ControlledEfforts onChange={change} />);
    const trigger = screen.getByRole("button", { name: "Available efforts，当前：2 selected" });
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "Available efforts" });
    await waitFor(() => expect(document.activeElement).toBe(menu));
    const light = screen.getByRole("menuitemcheckbox", { name: "Light" });
    fireEvent.click(light);
    expect(change).toHaveBeenLastCalledWith(["high"]);
    expect(light.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("menu", { name: "Available efforts" })).toBe(menu);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(light);
    fireEvent.keyDown(light, { key: "ArrowDown" });
    const minimal = screen.getByRole("menuitemcheckbox", { name: "Minimal" });
    expect(document.activeElement).toBe(minimal);
    fireEvent.keyDown(minimal, { key: " " });
    expect(change).toHaveBeenLastCalledWith(["high", "minimal"]);
    expect(minimal.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("menu", { name: "Available efforts" })).toBe(menu);
    fireEvent.keyDown(minimal, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitemcheckbox", { name: "High" }));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Default" }));
    expect((screen.getByRole("menuitemcheckbox", { name: "Persistent" }) as HTMLButtonElement).disabled).toBe(true);
    expect(change.mock.calls).toEqual([[["high"]], [["high", "minimal"]]]);
  });

  it.each(["mouse", "keyboard"])("executes Default as an ordinary closing action without saving its value (%s)", async opening => {
    const change = vi.fn(), reset = vi.fn();
    render(<ControlledEfforts onChange={change} onDefault={reset} />);
    const trigger = screen.getByRole("button", { name: "Available efforts，当前：2 selected" });
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "Available efforts" });
    await waitFor(() => expect(document.activeElement).toBe(menu));
    const action = screen.getByRole("menuitem", { name: "Default" });
    expect(action.hasAttribute("aria-checked")).toBe(false);
    expect(action.querySelector(".mc-select-check")?.getAttribute("data-visible")).toBe("false");
    if (opening === "keyboard") {
      fireEvent.keyDown(menu, { key: "End" });
      expect(document.activeElement).toBe(action);
      fireEvent.keyDown(action, { key: "Enter" });
    } else fireEvent.click(action);
    expect(reset).toHaveBeenCalledOnce();
    expect(change).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu", { name: "Available efforts" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    expect(screen.getByRole("menuitem", { name: "Default" }).hasAttribute("aria-checked")).toBe(false);
    expect(screen.getByRole("menuitemcheckbox", { name: "Light" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("menuitemcheckbox", { name: "High" }).getAttribute("aria-checked")).toBe("true");
  });

  it("routes hidden native multiple selection through the same Default action", async () => {
    const change = vi.fn(), reset = vi.fn();
    const view = render(<ControlledEfforts onChange={change} onDefault={reset} />);
    const trigger = screen.getByRole("button", { name: "Available efforts，当前：2 selected" });
    fireEvent.click(trigger);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("menu", { name: "Available efforts" })));
    const proxy = view.container.querySelector("select") as HTMLSelectElement;
    expect(proxy.multiple).toBe(true);
    Array.from(proxy.options).find(option => option.value === "default")!.selected = true;
    fireEvent.change(proxy);
    expect(reset).toHaveBeenCalledOnce();
    expect(change).not.toHaveBeenCalled();
    expect(Array.from(proxy.selectedOptions, option => option.value)).toEqual(["low", "high"]);
    expect(screen.queryByRole("menu", { name: "Available efforts" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    Array.from(proxy.options).find(option => option.value === "minimal")!.selected = true;
    fireEvent.change(proxy);
    expect(change).toHaveBeenCalledExactlyOnceWith(["low", "minimal", "high"]);
    expect(reset).toHaveBeenCalledOnce();
  });

  it("retires a multiple menu during saving and panel hiding while retaining acknowledged selections", async () => {
    const change = vi.fn();
    const Panel = ({ visible, saving = false }: { visible: boolean; saving?: boolean }) =>
      <PanelVisibilityContext.Provider value={visible}><ControlledEfforts disabled={saving} onChange={change} /></PanelVisibilityContext.Provider>;
    const view = render(<Panel visible />);
    const trigger = screen.getByRole("button", { name: "Available efforts，当前：2 selected" });
    fireEvent.click(trigger);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("menu", { name: "Available efforts" })));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Minimal" }));
    expect(change).toHaveBeenCalledExactlyOnceWith(["low", "high", "minimal"]);
    view.rerender(<Panel visible saving />);
    expect(screen.queryByRole("menu", { name: "Available efforts" })).toBeNull();
    expect(trigger).toHaveProperty("disabled", true);
    view.rerender(<Panel visible />);
    expect(screen.getByRole("button", { name: "Available efforts，当前：3 selected" })).toBe(trigger);
    expect(screen.queryByRole("menu", { name: "Available efforts" })).toBeNull();
    fireEvent.click(trigger);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("menu", { name: "Available efforts" })));
    expect(screen.getByRole("menuitemcheckbox", { name: "Minimal" }).getAttribute("aria-checked")).toBe("true");
    const focus = vi.spyOn(trigger, "focus");
    view.rerender(<Panel visible={false} />);
    expect(screen.queryByRole("menu", { name: "Available efforts" })).toBeNull();
    expect(focus).not.toHaveBeenCalled();
    view.rerender(<Panel visible />);
    expect(screen.queryByRole("menu", { name: "Available efforts" })).toBeNull();
    expect(screen.getByRole("button", { name: "Available efforts，当前：3 selected" })).toBe(trigger);
  });

  it.each(["mouse", "keyboard"])("focuses language search and keeps the configured check separate from navigation (%s)", async opening => {
    const change = vi.fn();
    render(<SearchableLanguages onValueChange={change} />);
    const trigger = screen.getByRole("button", { name: "Language，当前：简体中文" });
    if (opening === "keyboard") fireEvent.keyDown(trigger, { key: "ArrowDown" });
    else fireEvent.click(trigger);
    const input = screen.getByRole("combobox", { name: "Search languages" });
    await waitFor(() => expect(document.activeElement).toBe(input));
    const list = screen.getByRole("listbox", { name: "Language" });
    const english = within(list).getByRole("option", { name: "English" });
    const chinese = within(list).getByRole("option", { name: "简体中文" });
    expect(within(list).getAllByRole("option")).toHaveLength(2);
    expect(list.contains(screen.getByRole("option", { name: "Auto detect" }))).toBe(false);
    expect(input.getAttribute("aria-activedescendant")).toBe(english.id);
    expect(english.getAttribute("aria-selected")).toBe("true");
    expect(english.querySelector(".mc-select-check")?.getAttribute("data-visible")).toBe("false");
    expect(chinese.querySelector(".mc-select-check")?.getAttribute("data-visible")).toBe("true");
    fireEvent.pointerMove(chinese);
    expect(input.getAttribute("aria-activedescendant")).toBe(chinese.id);
    expect(english.getAttribute("aria-selected")).toBe("false");
    fireEvent.pointerMove(english);
    expect(input.getAttribute("aria-activedescendant")).toBe(english.id);
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: "End" });
    expect(input.getAttribute("aria-activedescendant")).toBe(chinese.id);
    fireEvent.keyDown(input, { key: "ArrowUp", metaKey: true });
    expect(input.getAttribute("aria-activedescendant")).toBe(english.id);
    fireEvent.keyDown(input, { key: "ArrowDown", metaKey: true });
    expect(input.getAttribute("aria-activedescendant")).toBe(chinese.id);
    fireEvent.keyDown(input, { key: "Home" });
    expect(document.activeElement).toBe(input);
    expect(change).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(change).toHaveBeenCalledExactlyOnceWith("en-US");
    expect(screen.queryByRole("dialog", { name: "Language" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps Auto detect active after hover and upward navigation until ArrowDown reaches the first language", async () => {
    const change = vi.fn();
    render(<SearchableLanguages onValueChange={change} />);
    fireEvent.click(screen.getByRole("button", { name: "Language，当前：简体中文" }));
    const input = screen.getByRole("combobox", { name: "Search languages" });
    await waitFor(() => expect(document.activeElement).toBe(input));
    const auto = screen.getByRole("option", { name: "Auto detect" });
    const english = screen.getByRole("option", { name: "English" });
    const chinese = screen.getByRole("option", { name: "简体中文" });
    fireEvent.pointerMove(auto);
    expect(auto.getAttribute("aria-selected")).toBe("true");
    expect(english.getAttribute("aria-selected")).toBe("false");
    expect(chinese.getAttribute("aria-selected")).toBe("false");
    expect(input.hasAttribute("aria-activedescendant")).toBe(false);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(change).not.toHaveBeenCalled();
    for (const upward of [{ key: "ArrowUp" }, { key: "p", ctrlKey: true }, { key: "k", ctrlKey: true }, { key: "ArrowUp", altKey: true }]) {
      fireEvent.keyDown(input, upward);
      expect(auto.getAttribute("aria-selected")).toBe("true");
      expect(input.hasAttribute("aria-activedescendant")).toBe(false);
      fireEvent.keyDown(input, { key: "Enter" });
      expect(change).not.toHaveBeenCalled();
    }
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe(english.id);
    expect(auto.getAttribute("aria-selected")).toBe("false");
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(change).toHaveBeenCalledExactlyOnceWith("en-US");
  });

  it("retains a hovered Auto detect value when an empty language list has no navigation target", async () => {
    const change = vi.fn();
    render(<SearchableLanguages onValueChange={change} />);
    fireEvent.click(screen.getByRole("button", { name: "Language，当前：简体中文" }));
    const input = screen.getByRole("combobox", { name: "Search languages" });
    await waitFor(() => expect(document.activeElement).toBe(input));
    fireEvent.change(input, { target: { value: "unmatched" } });
    expect(within(screen.getByRole("listbox", { name: "Language" })).queryAllByRole("option")).toHaveLength(0);
    const auto = screen.getByRole("option", { name: "Auto detect" });
    fireEvent.pointerMove(auto);
    for (const key of ["ArrowDown", "ArrowUp", "Home", "End"]) {
      fireEvent.keyDown(input, { key });
      expect(auto.getAttribute("aria-selected")).toBe("true");
      expect(input.hasAttribute("aria-activedescendant")).toBe(false);
    }
    fireEvent.keyDown(input, { key: "Enter" });
    expect(change).not.toHaveBeenCalled();
    fireEvent.click(auto);
    expect(change).toHaveBeenCalledExactlyOnceWith("auto");
  });

  it("ignores composition Enter and retains the local query through Escape and a hidden panel", async () => {
    const change = vi.fn();
    const Panel = ({ visible }: { visible: boolean }) => <PanelVisibilityContext.Provider value={visible}>
      <SearchableLanguages onValueChange={change} />
    </PanelVisibilityContext.Provider>;
    const view = render(<Panel visible />);
    const trigger = screen.getByRole("button", { name: "Language，当前：简体中文" });
    fireEvent.click(trigger);
    const input = screen.getByRole("combobox", { name: "Search languages" });
    await waitFor(() => expect(document.activeElement).toBe(input));
    fireEvent.change(input, { target: { value: "EN-us" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(change).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    expect(screen.getByRole("combobox", { name: "Search languages" })).toHaveProperty("value", "EN-us");
    view.rerender(<Panel visible={false} />);
    expect(screen.queryByRole("dialog", { name: "Language" })).toBeNull();
    view.rerender(<Panel visible />);
    expect(screen.queryByRole("dialog", { name: "Language" })).toBeNull();
    fireEvent.click(trigger);
    const reopened = screen.getByRole("combobox", { name: "Search languages" });
    await waitFor(() => expect(document.activeElement).toBe(reopened));
    expect(reopened).toHaveProperty("value", "EN-us");
    fireEvent.keyDown(reopened, { key: "Enter" });
    expect(change).toHaveBeenCalledExactlyOnceWith("en-US");
  });

  it("keeps Tab traversal available and activates the focused Auto detect button separately from the input", async () => {
    const change = vi.fn();
    render(<SearchableLanguages onValueChange={change} />);
    fireEvent.click(screen.getByRole("button", { name: "Language，当前：简体中文" }));
    const input = screen.getByRole("combobox", { name: "Search languages" });
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(true);
    const auto = screen.getByRole("option", { name: "Auto detect" });
    act(() => auto.focus());
    fireEvent.keyDown(auto, { key: "ArrowDown" });
    expect(screen.getByRole("option", { name: "简体中文" }).getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(auto);
    expect(change).not.toHaveBeenCalled();
    fireEvent.keyDown(auto, { key: "Enter" });
    expect(change).toHaveBeenCalledExactlyOnceWith("auto");
  });

  it.each(["", "settings-select"])("closes a %s select immediately and restores keyboard navigation on reopen", async (className) => {
    vi.useFakeTimers();
    const change = vi.fn();
    render(<SelectMenu ariaLabel="Scope" className={className} value="user" onValueChange={change}>
      <option value="project">Project</option><option value="user">User</option>
    </SelectMenu>);
    const trigger = screen.getByRole("button", { name: "Scope，当前：User" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    await act(async () => { await Promise.resolve(); });
    const menu = screen.getByRole("listbox");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
    expect(document.body.contains(menu)).toBe(false);
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    await act(async () => { await Promise.resolve(); });
    const reopened = screen.getByRole("listbox");
    expect(reopened).not.toBe(menu);
    expect(reopened.contains(document.activeElement)).toBe(true);
    act(() => vi.advanceTimersByTime(100));
    expect(screen.getByRole("listbox")).toBe(reopened);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(change).toHaveBeenCalledExactlyOnceWith("user");
  });

  it.each(["", "settings-select"])("closes a retained %s select on panel hide while preserving its selected value", async (className) => {
    const change = vi.fn();
    const Panel = ({ visible }: { visible: boolean }) => {
      const [value, setValue] = useState("main");
      return <PanelVisibilityContext.Provider value={visible}><SelectMenu ariaLabel="Baseline" className={className}
        value={value} onValueChange={next => { change(next); setValue(next); }}>
        <option value="main">Main</option><option value="feature">Feature</option>
      </SelectMenu></PanelVisibilityContext.Provider>;
    };
    const view = render(<Panel visible />);
    fireEvent.click(screen.getByRole("button", { name: "Baseline，当前：Main" }));
    fireEvent.click(screen.getByRole("option", { name: "Feature" }));
    const trigger = screen.getByRole("button", { name: "Baseline，当前：Feature" });
    fireEvent.click(trigger);
    await waitFor(() => expect(screen.getByRole("listbox").contains(document.activeElement)).toBe(true));
    const focus = vi.spyOn(trigger, "focus");
    view.rerender(<Panel visible={false} />);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(focus).not.toHaveBeenCalled();
    view.rerender(<Panel visible />);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("button", { name: "Baseline，当前：Feature" })).toBe(trigger);
    expect(change).toHaveBeenCalledExactlyOnceWith("feature");
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(screen.getByRole("listbox")).toBeTruthy();
  });

  it("portals out of clipping parents, bounds the menu to the viewport, and retains model typography", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 950, right: 1150, top: 100, bottom: 138, width: 200, height: 38 } as DOMRect);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(600);
    const { container } = render(<div style={{ overflow: "hidden" }}><SelectMenu ariaLabel="Model" value="one" className="mc-select-menu-mono" onValueChange={vi.fn()}><option value="one">One</option></SelectMenu></div>);
    fireEvent.click(screen.getByRole("button", { name: "Model，当前：One" }));
    const menu = screen.getByRole("listbox");
    expect(menu.parentElement).toBe(document.body);
    expect(container.contains(menu)).toBe(false);
    expect(menu.classList.contains("mc-select-menu-mono")).toBe(true);
    expect(Number.parseFloat(menu.style.left) + Number.parseFloat(menu.style.minWidth)).toBeLessThanOrEqual(window.innerWidth - 8);
    expect(Number.parseFloat(menu.style.top) + Number.parseFloat(menu.style.maxHeight)).toBeLessThanOrEqual(window.innerHeight - 8);
    fireEvent.scroll(menu);
    expect(screen.queryByRole("listbox")).toBe(menu);
    fireEvent.scroll(container.firstElementChild!);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("fits a tall settings menu to the available side and recomputes it on resize", () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(298);
    const change = vi.fn();
    render(<SelectMenu ariaLabel="Sound" className="settings-select" value="default" onValueChange={change}
      itemRole="menuitem" sideOffset={5} menuWidth={240} align="end" menuMaxHeight="viewport">
      <option value="default">Default</option><option value="classic">Classic</option>
    </SelectMenu>);
    const trigger = screen.getByRole("button", { name: /Sound/ });
    let bottom = 220;
    vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => ({ left: 530, right: 600,
      top: bottom - 28, bottom, width: 70, height: 28 } as DOMRect));
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu");
    expect(menu.style.top).toBe("225px");
    expect(Number.parseFloat(menu.style.maxHeight)).toBe(window.innerHeight - bottom - 12);
    expect(Number.parseFloat(menu.style.maxHeight)).toBeGreaterThan(298);
    bottom = window.innerHeight - 20;
    fireEvent.resize(window);
    expect(menu.getAttribute("data-placement")).toBe("top");
    expect(Number.parseFloat(menu.style.maxHeight)).toBe(bottom - 28 - 12);
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
    expect(change).not.toHaveBeenCalled();
  });

  it("allows Escape when all options are disabled", () => {
    render(<SelectMenu ariaLabel="Model" value="old" onValueChange={vi.fn()}><option value="old" disabled>Old</option></SelectMenu>);
    const trigger = screen.getByRole("button", { name: "Model，当前：Old" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps an open settings menu anchored through parent scrolling and viewport changes", async () => {
    let anchorTop = 100;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 400, right: 600, top: 100, bottom: 132, width: 200, height: 32 } as DOMRect);
    const change = vi.fn();
    const view = render(<section><SelectMenu ariaLabel="Scope" className="settings-select" value="user" onValueChange={change}>
      <option value="project">Project</option><option value="user">User</option>
    </SelectMenu><button>Outside</button></section>);
    const trigger = screen.getByRole("button", { name: "Scope，当前：User" });
    vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => ({ left: 400, right: 600, top: anchorTop,
      bottom: anchorTop + 32, width: 200, height: 32 } as DOMRect));
    fireEvent.click(trigger);
    const menu = screen.getByRole("listbox");
    await waitFor(() => expect(document.activeElement).toBe(menu));
    expect(menu.style.top).toBe("134px");
    anchorTop = 60;
    fireEvent.scroll(view.container.firstElementChild!);
    expect(screen.getByRole("listbox")).toBe(menu);
    expect(menu.style.top).toBe("94px");
    anchorTop = -100;
    fireEvent.resize(window);
    expect(screen.getByRole("listbox")).toBe(menu);
    expect(menu.style.top).toBe("8px");
    fireEvent.pointerDown(screen.getByRole("button", { name: "Outside" }));
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(change).not.toHaveBeenCalled();
  });

  it("opens settings on the menu with the mouse and on the first enabled item with the keyboard", async () => {
    const change = vi.fn();
    render(<SelectMenu ariaLabel="Scope" className="settings-select" value="user" onValueChange={change}>
      <option value="locked" disabled>Locked</option><option value="project">Project</option><option value="user">User</option>
    </SelectMenu>);
    const trigger = screen.getByRole("button", { name: "Scope，当前：User" });
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    fireEvent.click(trigger);
    const menu = screen.getByRole("listbox");
    await waitFor(() => expect(document.activeElement).toBe(menu));
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    expect(fireEvent.keyDown(menu, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(menu);
    expect(screen.getByRole("listbox")).toBe(menu);
    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(screen.getByRole("option", { name: "User" }));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("option", { name: "User" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("option", { name: "Project" })));
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(screen.getByRole("option", { name: "Project" }));
    fireEvent.keyDown(document.activeElement!, { key: "u" });
    expect(document.activeElement).toBe(screen.getByRole("option", { name: "User" }));
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: false });
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(change).toHaveBeenCalledExactlyOnceWith("user");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it.each(["menuitem", "menuitemradio"] as const)("commits a drag into a settings %s on release, without duplicating clicks", itemRole => {
    const change = vi.fn();
    render(<SelectMenu ariaLabel="Viewer" className="settings-select" itemRole={itemRole} value="beta" onValueChange={change}>
      <option value="builtin">Built-in</option><option value="beta">Beta</option><option value="locked" disabled>Locked</option>
    </SelectMenu>);
    const trigger = screen.getByRole("button", { name: /Viewer/ });
    fireEvent.pointerDown(trigger, { button: 0 });
    fireEvent.pointerUp(screen.getByRole(itemRole, { name: "Locked" }));
    expect(change).not.toHaveBeenCalled();
    fireEvent.pointerUp(screen.getByRole(itemRole, { name: "Built-in" }));
    expect(change).toHaveBeenCalledExactlyOnceWith("builtin");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    const beta = screen.getByRole(itemRole, { name: "Beta" });
    fireEvent.pointerDown(beta);
    fireEvent.pointerUp(beta);
    expect(change).toHaveBeenCalledTimes(1);
    fireEvent.click(beta);
    expect(change).toHaveBeenCalledTimes(2);
    expect(change).toHaveBeenLastCalledWith("beta");
  });

  it.each(["menuitem", "menuitemradio"] as const)("keeps a settings %s open across blur until focus lands outside", async itemRole => {
    const change = vi.fn();
    const panel = () => (<><SelectMenu ariaLabel="Viewer" className="settings-select" itemRole={itemRole} value="beta" onValueChange={change}>
      <option value="beta">Beta</option>
    </SelectMenu><button>Outside</button></>);
    const view = render(panel());
    const trigger = screen.getByRole("button", { name: /Viewer/ });
    fireEvent.click(trigger);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("menu")));
    const menu = screen.getByRole("menu");
    act(() => menu.blur());
    expect(screen.queryByRole("menu")).toBe(menu);
    await act(async () => view.rerender(panel()));
    expect(document.activeElement).toBe(document.body);
    expect(screen.queryByRole("menu")).toBe(menu);
    const outside = screen.getByRole("button", { name: "Outside" });
    act(() => outside.focus());
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(outside);
    expect(change).not.toHaveBeenCalled();
  });

  it.each(["menuitem", "menuitemradio"] as const)("dismisses a settings %s when focus returns to its trigger", async itemRole => {
    const change = vi.fn();
    render(<SelectMenu ariaLabel="Viewer" className="settings-select" itemRole={itemRole} value="beta" onValueChange={change}>
      <option value="beta">Beta</option>
    </SelectMenu>);
    const trigger = screen.getByRole("button", { name: /Viewer/ });
    fireEvent.click(trigger);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("menu")));
    act(() => trigger.focus());
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(change).not.toHaveBeenCalled();
  });

  it.each(["menuitem", "menuitemradio"] as const)("clears the hovered settings %s when the mouse leaves it", async itemRole => {
    const change = vi.fn();
    render(<SelectMenu ariaLabel="Viewer" className="settings-select" itemRole={itemRole} value="beta" onValueChange={change}>
      <option value="builtin">Built-in</option><option value="beta">Beta</option>
    </SelectMenu>);
    fireEvent.click(screen.getByRole("button", { name: /Viewer/ }));
    const menu = screen.getByRole("menu");
    await waitFor(() => expect(document.activeElement).toBe(menu));
    const last = screen.getByRole(itemRole, { name: "Beta" });
    fireEvent.mouseMove(last);
    expect(document.activeElement).toBe(last);
    fireEvent.pointerLeave(last, { pointerType: "touch" });
    expect(document.activeElement).toBe(last);
    fireEvent.pointerLeave(last, { pointerType: "mouse" });
    expect(document.activeElement).toBe(menu);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole(itemRole, { name: "Built-in" }));
    expect(change).not.toHaveBeenCalled();
  });

  it.each(["menuitem", "menuitemradio"] as const)("pages between enabled settings %s entries without committing a choice", async itemRole => {
    const change = vi.fn();
    render(<SelectMenu ariaLabel="Viewer" className="settings-select" itemRole={itemRole} value="alpha" onValueChange={change}>
      <option value="hidden" disabled>Hidden</option><option value="builtin">Built-in</option>
      <option value="alpha">Alpha</option><option value="beta">Beta</option><option value="locked" disabled>Locked</option>
    </SelectMenu>);
    const trigger = screen.getByRole("button", { name: /Viewer/ });
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu");
    await waitFor(() => expect(document.activeElement).toBe(menu));
    const first = screen.getByRole(itemRole, { name: "Built-in" });
    const last = screen.getByRole(itemRole, { name: "Beta" });
    expect(fireEvent.keyDown(menu, { key: "PageDown" })).toBe(false);
    expect(document.activeElement).toBe(last);
    for (const key of ["PageUp", "Home", "ArrowUp"]) {
      expect(fireEvent.keyDown(last, { key, shiftKey: true })).toBe(true);
      expect(document.activeElement).toBe(last);
    }
    fireEvent.keyDown(last, { key: "PageUp" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "PageDown" });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(last, { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
    expect(change).not.toHaveBeenCalled();
  });

  it("opens settings on primary pointer press and consumes its following click only once", async () => {
    const onOpen = vi.fn();
    render(<SelectMenu ariaLabel="Scope" className="settings-select" value="user" onValueChange={vi.fn()} onOpen={onOpen}>
      <option value="user">User</option>
    </SelectMenu>);
    const trigger = screen.getByRole("button", { name: "Scope，当前：User" });
    expect(trigger.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 20 21");
    expect(trigger.querySelector("svg")?.getAttribute("width")).toBe("14");
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent(trigger, new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    const menu = screen.getByRole("listbox");
    const check = screen.getByRole("option", { name: "User" }).querySelector(".mc-select-check svg");
    expect(check?.getAttribute("viewBox")).toBe("0 0 16 16");
    expect(check?.getAttribute("width")).toBe("16");
    expect(onOpen).toHaveBeenCalledTimes(1);
    fireEvent.click(trigger, { detail: 1 });
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("listbox")).toBe(menu);
    await waitFor(() => expect(document.activeElement).toBe(menu));
    fireEvent(trigger, new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    fireEvent.click(trigger, { detail: 1 });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(onOpen).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(onOpen).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it("keeps dynamic messages and separators outside keyboard selection and does not reopen on status updates", async () => {
    const onOpen = vi.fn(), onValueChange = vi.fn();
    const view = render(<SelectMenu ariaLabel="Microphone" className="settings-select" value="" onOpen={onOpen} onValueChange={onValueChange}
      status={<div role="status">Loading microphones</div>}>
      <option value="">System default</option><hr /><option value="usb">USB microphone</option>
    </SelectMenu>);
    const trigger = screen.getByRole("button", { name: "Microphone，当前：System default" });
    fireEvent.click(trigger);
    const menu = screen.getByRole("listbox");
    await waitFor(() => expect(document.activeElement).toBe(menu));
    expect(menu.contains(screen.getByRole("status"))).toBe(true);
    expect(screen.getAllByRole("option")).toHaveLength(2);
    expect(screen.getByRole("separator")).toBeTruthy();
    view.rerender(<SelectMenu ariaLabel="Microphone" className="settings-select" value="" onOpen={onOpen} onValueChange={onValueChange}
      status={<div role="alert">Unable to load microphones</div>}>
      <option value="">System default</option><hr /><option value="usb">USB microphone</option>
    </SelectMenu>);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(menu);
    expect(menu.contains(screen.getByRole("alert"))).toBe(true);
    expect(fireEvent.keyDown(menu, { key: "Tab" })).toBe(false);
    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(screen.getByRole("option", { name: "USB microphone" }));
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledExactlyOnceWith("usb");
    expect(document.activeElement).toBe(trigger);
    view.rerender(<SelectMenu ariaLabel="Microphone" className="settings-select" value="" disabled onOpen={onOpen} onValueChange={onValueChange}
      status={<div role="status">No microphones found</div>}><option value="">System default</option></SelectMenu>);
    fireEvent.click(trigger);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("anchors an intrinsically wider option menu at the trigger end instead of the selected label width", () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function () {
      return this.classList.contains("mc-select-popover") ? 380 : 120;
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
      return this.classList.contains("mc-select-popover")
        // Entrance transforms change paint bounds, not the eventual menu width.
        ? { left: 0, right: 376.2, top: 0, bottom: 80, width: 376.2, height: 80 } as DOMRect
        : { left: 600, right: 720, top: 100, bottom: 132, width: 120, height: 32 } as DOMRect;
    });
    render(<SelectMenu ariaLabel="实际选项" align="end" value="short" onValueChange={vi.fn()}>
      <option value="short">Short</option><option value="long">完整的已安装应用和真实版本名称</option>
    </SelectMenu>);
    fireEvent.click(screen.getByRole("button", { name: "实际选项，当前：Short" }));
    const menu = screen.getByRole("listbox");
    expect(menu.style.left).toBe("340px");
    expect(menu.style.minWidth).toBe("0px");
    expect(screen.getByRole("option", { name: "完整的已安装应用和真实版本名称" })).toBeTruthy();
  });

  it("snaps the fractional menu and trigger to the device grid only after computing the end alignment", () => {
    const density = vi.spyOn(window, "devicePixelRatio", "get").mockReturnValue(2);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(111);
    let right = 881.3125;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
      return this.classList.contains("mc-select-popover")
        ? { left: 0, right: 111.078125, top: 0, bottom: 126.28125, width: 111.078125, height: 126.28125 } as DOMRect
        : { left: right - 80, right, top: 489.2890625, bottom: 517.2890625, width: 80, height: 28 } as DOMRect;
    });
    render(<SelectMenu ariaLabel="Link" itemRole="menuitemradio" className="settings-select" align="end"
      sideOffset={4} popoverMargin={1} menuMaxHeight="viewport" value="primary" onValueChange={vi.fn()}>
      <option value="primary">⌘+Click</option>
    </SelectMenu>);
    fireEvent.click(screen.getByRole("button"));
    const positioner = screen.getByRole("menu").parentElement!;
    expect(positioner.style.transform).toBe("translate(768px, 521.5px)");
    right += 13.0625;
    fireEvent.scroll(window);
    expect(positioner.style.transform).toBe("translate(781.5px, 521.5px)");
    density.mockRestore();
  });

  it.each([undefined, 240])("preserves intrinsic narrow settings menus and explicit consumer widths (%s)", (menuWidth) => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function () {
      return this.classList.contains("mc-select-popover") ? menuWidth ?? 88 : 120;
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
      const width = this.classList.contains("mc-select-popover") ? menuWidth ?? 88 : 120;
      return { left: this.classList.contains("mc-select-popover") ? 0 : 600,
        right: this.classList.contains("mc-select-popover") ? width : 720,
        top: 100, bottom: 128, width, height: 28 } as DOMRect;
    });
    render(<SelectMenu ariaLabel="发送快捷键" className="settings-select" align="end" value="enter"
      menuWidth={menuWidth} onValueChange={vi.fn()}><option value="enter">Enter</option></SelectMenu>);
    fireEvent.click(screen.getByRole("button", { name: "发送快捷键，当前：Enter" }));
    const menu = screen.getByRole("listbox");
    expect(menu.style.left).toBe(`${720 - (menuWidth ?? 88)}px`);
    expect(menu.style.minWidth).toBe(`${menuWidth ?? 0}px`);
    expect(menu.style.width).toBe(menuWidth === undefined ? "" : "240px");
  });

  it("uses the same actual option icon in the selected trigger and menu without changing the option value", async () => {
    const change = vi.fn();
    render(<SelectMenu ariaLabel="文件打开位置" value="vscode" onValueChange={change}
      renderOptionIcon={(value) => <img src={`apps/${value}.svg`} alt="" />}>
      <option value="vscode">VS Code</option><option value="visualStudio">Visual Studio</option>
    </SelectMenu>);
    const trigger = screen.getByRole("button", { name: "文件打开位置，当前：VS Code" });
    expect(trigger.querySelector("img")?.getAttribute("src")).toBe("apps/vscode.svg");
    fireEvent.click(trigger);
    const selected = screen.getByRole("option", { name: "VS Code" });
    expect(selected.querySelector("img")?.getAttribute("src")).toBe("apps/vscode.svg");
    expect(selected.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("option", { name: "Visual Studio" }));
    expect(change).toHaveBeenCalledExactlyOnceWith("visualStudio");
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it.each([false, true])("returns portal option focus before a dialog handles Tab (reverse=%s)", async (reverse) => {
    function Dialog() {
      const ref = useFocusTrap(true);
      return <div role="dialog" ref={ref} tabIndex={-1}><button>Other</button><ControlledSelect /></div>;
    }
    render(<Dialog />);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Other" })));
    const trigger = screen.getByRole("button", { name: "推理强度，当前：自动" });
    trigger.focus();
    fireEvent.click(trigger);
    const option = screen.getByRole("option", { name: "自动" });
    await waitFor(() => expect(document.activeElement).toBe(option));
    const propagate = fireEvent.keyDown(option, { key: "Tab", shiftKey: reverse });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(reverse ? trigger : screen.getByRole("button", { name: "Other" }));
    expect(propagate).toBe(reverse);
  });

  it("opens a themed menu and updates the controlled value", () => {
    const { container } = render(<ControlledSelect />);

    const trigger = screen.getByRole("button", { name: "推理强度，当前：自动" });
    expect(trigger.querySelector("svg")?.getAttribute("data-source-icon")).toBe("chevron-down-md-light-16");
    expect(trigger.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 16 16");
    expect(trigger.querySelector("svg")?.getAttribute("width")).toBe("15");
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("option", { name: "高" }));

    expect(screen.getByRole("button", { name: "推理强度，当前：高" })).toBeTruthy();
    expect((container.querySelector("select") as HTMLSelectElement).value).toBe("high");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("does not open while disabled", () => {
    render(<ControlledSelect disabled />);

    const trigger = screen.getByRole("button", { name: "推理强度，当前：自动" });
    expect((trigger as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(trigger);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("closes with Escape and restores focus to the trigger", async () => {
    render(<ControlledSelect />);
    const trigger = screen.getByRole("button", { name: "推理强度，当前：自动" });

    fireEvent.click(trigger);
    const selected = screen.getByRole("option", { name: "自动" });
    fireEvent.keyDown(selected, { key: "Escape" });

    expect(screen.queryByRole("listbox")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("skips a disabled selected group and keeps Escape inside the select", async () => {
    const parentKey = vi.fn();
    render(<div onKeyDown={parentKey}>
      <SelectMenu ariaLabel="Model" value="old" onValueChange={vi.fn()}>
        <optgroup label="Unavailable" disabled><option value="old">Old</option></optgroup>
        <option value="new">New</option>
      </SelectMenu>
    </div>);
    fireEvent.click(screen.getByRole("button", { name: "Model，当前：Old" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("option", { name: "New" })));
    expect((screen.getByRole("option", { name: "Old" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(parentKey).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("typeaheads through actual enabled labels, cycles repeated letters and uses the hovered option for keyboard navigation", async () => {
    const change = vi.fn();
    render(<SelectMenu ariaLabel="Open target" value="alpha" onValueChange={change}>
      <option value="alpha">Alpha</option><option value="archive">Archive</option>
      <optgroup label="Unavailable" disabled><option value="disabled-beta">Beta unavailable</option></optgroup>
      <option value="beta">Beta</option><option value="bravo">Bravo</option>
    </SelectMenu>);
    fireEvent.click(screen.getByRole("button", { name: "Open target，当前：Alpha" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("option", { name: "Alpha" })));
    fireEvent.keyDown(document.activeElement!, { key: "b" });
    expect(document.activeElement).toBe(screen.getByRole("option", { name: "Beta", exact: true }));
    fireEvent.keyDown(document.activeElement!, { key: "b" });
    expect(document.activeElement).toBe(screen.getByRole("option", { name: "Bravo" }));
    fireEvent.mouseMove(screen.getByRole("option", { name: "Archive" }));
    expect(document.activeElement).toBe(screen.getByRole("option", { name: "Archive" }));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("option", { name: "Beta", exact: true }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(change).not.toHaveBeenCalled();
  });

  it("matches a multiword label incrementally without selecting on its space", async () => {
    const change = vi.fn();
    render(<SelectMenu ariaLabel="Target" value="file" onValueChange={change}>
      <option value="file">File Explorer</option><option value="visual-code">Visual Code</option><option value="visual-studio">Visual Studio</option>
    </SelectMenu>);
    fireEvent.click(screen.getByRole("button", { name: "Target，当前：File Explorer" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("option", { name: "File Explorer" })));
    for (const key of "visual s") fireEvent.keyDown(document.activeElement!, { key });
    expect(document.activeElement).toBe(screen.getByRole("option", { name: "Visual Studio" }));
    expect(change).not.toHaveBeenCalled();
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(change).toHaveBeenCalledExactlyOnceWith("visual-studio");
  });

  it("closes when focus leaves or the select becomes disabled", async () => {
    const view = render(<><ControlledSelect /><button>Next</button></>);
    fireEvent.click(screen.getByRole("button", { name: "推理强度，当前：自动" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("option", { name: "自动" })));
    fireEvent.blur(document.activeElement!, { relatedTarget: screen.getByRole("button", { name: "Next" }) });
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "推理强度，当前：自动" }));
    view.rerender(<><ControlledSelect disabled /><button>Next</button></>);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("localizes trigger accessible name and fallback labels between zh-CN and en-US", () => {
    const view = render(
      <LanguageProvider locale="en-US">
        <SelectMenu ariaLabel="Reasoning effort" value="" onValueChange={() => {}}>
          <option value="high">High</option>
        </SelectMenu>
      </LanguageProvider>
    );
    const trigger = screen.getByRole("button", { name: "Reasoning effort, current: None selected" });
    expect(trigger.textContent).toContain("Choose");

    view.rerender(
      <LanguageProvider locale="zh-CN">
        <SelectMenu ariaLabel="推理强度" value="" onValueChange={() => {}}>
          <option value="high">高</option>
        </SelectMenu>
      </LanguageProvider>
    );
    const zhTrigger = screen.getByRole("button", { name: "推理强度，当前：未选择" });
    expect(zhTrigger.textContent).toContain("请选择");
  });

  it("recovers focus and closes via Escape after an open menu refreshes and unmounts the focused option inside a modal", async () => {
    const onDialogEscape = vi.fn();
    function RefreshingModal({ options }: { options: string[] }) {
      const [value, setValue] = useState("old");
      const dialogRef = useFocusTrap(true);
      return (
        <div ref={dialogRef} role="dialog" aria-modal="true" tabIndex={-1}
          onKeyDown={(e) => { if (e.key === "Escape") onDialogEscape(); }}>
          <SelectMenu className="settings-select" ariaLabel="模型" value={value} onValueChange={setValue}>
            {options.map(opt => <option key={opt} value={opt}>{opt}</option>)}
          </SelectMenu>
        </div>
      );
    }
    const view = render(<RefreshingModal options={["old", "stay"]} />);
    const trigger = screen.getByRole("button", { name: "模型，当前：old" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    const oldOption = await screen.findByRole("option", { name: "old" });
    await waitFor(() => expect(document.activeElement).toBe(oldOption));

    view.rerender(<RefreshingModal options={["fresh", "stay"]} />);
    await waitFor(() => expect(screen.queryByRole("option", { name: "old" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("option", { name: "fresh" })));

    (document.activeElement as HTMLElement)?.blur();
    fireEvent.keyDown(document, { key: "Escape", keyCode: 229 });
    expect(screen.getByRole("listbox")).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(onDialogEscape).not.toHaveBeenCalled();
  });

  it("renders secondary selectedDescription alongside primary trigger label and optionDescriptions in options", () => {
    render(
      <SelectMenu
        ariaLabel="麦克风设备"
        className="settings-select"
        value=""
        selectedDescription="Built-in Mic"
        optionDescriptions={{ "": "Built-in Mic" }}
        onValueChange={() => {}}
      >
        <option value="">系统默认</option>
        <option value="usb">USB Mic</option>
      </SelectMenu>,
    );
    const trigger = screen.getByRole("button", { name: "麦克风设备，当前：系统默认（Built-in Mic）" });
    expect(trigger.querySelector(".mc-select-trigger-label")?.textContent).toBe("系统默认");
    expect(trigger.querySelector(".mc-select-trigger-description")?.textContent).toBe("Built-in Mic");
    fireEvent.click(trigger);
    const defaultOpt = screen.getByRole("option", { name: /系统默认/ });
    expect(defaultOpt.querySelector(".mc-select-option-label")?.textContent).toBe("系统默认");
    expect(defaultOpt.querySelector("small")?.textContent).toBe("Built-in Mic");
  });

  it("forwards popoverClassName onto the portaled listbox surface", () => {
    render(
      <SelectMenu
        ariaLabel="缩进模式与宽度"
        className="mc-editor-indent-select"
        popoverClassName="mc-editor-select-popover"
        value="spaces:2"
        onValueChange={() => {}}
      >
        <option value="spaces:2">Spaces: 2</option>
        <option value="tabs:4">Tabs: 4</option>
      </SelectMenu>,
    );
    fireEvent.click(screen.getByRole("button", { name: "缩进模式与宽度，当前：Spaces: 2" }));
    const listbox = screen.getByRole("listbox", { name: "缩进模式与宽度" });
    expect(listbox.classList.contains("mc-editor-select-popover")).toBe(true);
  });
});
