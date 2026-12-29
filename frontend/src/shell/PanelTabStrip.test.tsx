/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PanelTabCloseButton } from "./PanelTabContent";
import { PanelTabStrip, type PanelTabItem } from "./PanelTabStrip";

let resize: () => void;
let containerWidth = 400;
let scrollWidth = 360;
let blurWindow: (state: { isFocused: boolean }) => void;
const unsubscribe = vi.fn();
vi.mock("../desktop/runtime", async load => ({ ...await load<typeof import("../desktop/runtime")>(),
  isDesktop: () => false,
  desktop: () => ({
    preferences: { initializeSidebarWidth: (legacy?: number) => ({ width: legacy ?? 340 }) },
    windowControls: { onStateChanged: (listener: typeof blurWindow) => { blurWindow = listener; return unsubscribe; } },
  }),
}));

function items(keys: string[], active = keys[0]): PanelTabItem[] {
  return keys.map(key => ({ key, active: key === active, render: disabled => <div data-workspace-tab-key={key}>
    <button role="tab" aria-selected={key === active} disabled={disabled}>{key}</button>
    <button data-panel-tab-close disabled={disabled} aria-label={`Close ${key}`}>×</button>
  </div> }));
}
function strip(keys: string[], options: { scope?: string; active?: string; dragging?: boolean; reducedMotion?: boolean } = {}) {
  return <PanelTabStrip scope={options.scope ?? "chat-a"} tabs={items(keys, options.active)} label="Panels"
    dragging={options.dragging ?? false} reducedMotion={options.reducedMotion ?? true} actions={() => <button>Add</button>} />;
}
const track = () => screen.getByRole("tablist");
const row = () => track().querySelector<HTMLElement>(".mc-sidebar-right-tab-row")!;
const slot = (key: string) => screen.getByRole("tab", { name: key }).closest<HTMLElement>(".mc-sidebar-right-tab-slot")!;
const locked = () => track().hasAttribute("data-pointer-close-lock");
const pressClose = (key: string) => fireEvent.pointerDown(screen.getByRole("button", { name: `Close ${key}` }), { button: 0 });

beforeEach(() => {
  containerWidth = 400; scrollWidth = 360; unsubscribe.mockClear();
  const actualStyle = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation(element => {
    const style = actualStyle(element);
    if (element.classList.contains("mc-sidebar-right-tab-content")) return { ...style, width: `${containerWidth}px`, direction: "ltr" } as CSSStyleDeclaration;
    if (element.classList.contains("mc-sidebar-right-tab-actions")) return { ...style, width: "40px", columnGap: "0px" } as CSSStyleDeclaration;
    if (element.classList.contains("mc-sidebar-right-tabs")) return { ...style, direction: style.direction, overflowX: style.overflowX,
      lineHeight: style.lineHeight, fontSize: style.fontSize, width: `${Math.min(containerWidth - 40, parseFloat((element as HTMLElement).style.width))}px` } as CSSStyleDeclaration;
    if (element.classList.contains("mc-sidebar-right-tab-row")) return { ...style, paddingInlineStart: (element as HTMLElement).style.paddingInlineStart || "0px" } as CSSStyleDeclaration;
    return style;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) { return containerWidth; });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(44);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return containerWidth - 40; });
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(() => scrollWidth);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({ left: 0, top: 0, right: containerWidth, bottom: 44, x: 0, y: 0, width: containerWidth, height: 44, toJSON() {} }));
  vi.stubGlobal("ResizeObserver", class { constructor(callback: () => void) { resize = callback; } observe() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("shared panel tab presentation", () => {
  it("does not activate the tab or close a pending owner when pressing the close glyph", () => {
    const onClose = vi.fn();
    const onActivate = vi.fn();
    const control = (pending: boolean) => <div onPointerDown={onActivate} onMouseDown={onActivate} onClick={onActivate}>
      <PanelTabCloseButton aria-label="Close shell" disabled={pending} aria-busy={pending} onClose={onClose} />
    </div>;
    const view = render(control(false));
    const button = screen.getByRole("button", { name: "Close shell" });
    const icon = button.querySelector("[data-panel-tab-close-icon]")!;
    expect(icon.getAttribute("aria-hidden")).toBe("true");
    fireEvent.pointerDown(icon);
    expect(fireEvent.mouseDown(icon)).toBe(false);
    fireEvent.click(icon);
    expect(onActivate).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
    view.rerender(control(true));
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.matches(":disabled")).toBe(true);
    button.click();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("fits the animated track until overflow or a close lock requires an unbounded row", async () => {
    const view = render(strip([]));
    view.rerender(strip(["A"]));
    await waitFor(() => expect(track().hasAttribute("data-allows-scrolling")).toBe(false));
    view.rerender(strip(["A", "B"]));
    await waitFor(() => expect(slot("A").style.width).toBe("180px"));
    pressClose("A");
    expect(track().hasAttribute("data-allows-scrolling")).toBe(true);
    fireEvent.pointerCancel(track());
    expect(track().hasAttribute("data-allows-scrolling")).toBe(false);
    act(() => { containerWidth = 205; resize(); });
    expect(track().hasAttribute("data-allows-scrolling")).toBe(true);
    act(() => { containerWidth = 220; resize(); });
    expect(track().hasAttribute("data-allows-scrolling")).toBe(false);
  });

  it("reveals once after shrink transforms settle and cancels a queued reveal on teardown", () => {
    const view = render(strip(["A", "B", "C", "D"], { active: "D" }));
    const selected = screen.getByRole("tab", { name: "D" }).closest("[data-workspace-tab-key]");
    const scroll = vi.mocked(Element.prototype.scrollIntoView);
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    try {
      scroll.mockClear();
      act(() => {
        containerWidth = 300;
        resize();
        containerWidth = 260;
        resize();
      });
      expect(scroll).not.toHaveBeenCalled();
      act(() => vi.advanceTimersToNextFrame());
      expect(scroll).toHaveBeenCalledTimes(1);
      expect(scroll.mock.instances[0]).toBe(selected);
      act(() => { containerWidth = 240; resize(); });
      view.unmount();
      act(() => vi.advanceTimersToNextFrame());
      expect(scroll).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reveals the live selection without using the browser scroll promise as effect cleanup", async () => {
    vi.mocked(Element.prototype.scrollIntoView).mockReturnValue(Promise.resolve() as unknown as void);
    const view = render(strip(["A", "B"]));
    const button = screen.getByRole("tab", { name: "B" });
    view.rerender(strip(["A", "B"], { active: "B" }));
    expect(screen.getByRole("tab", { name: "B" })).toBe(button);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    view.unmount();
  });

  it("reserves rename and measured action widths before sharing remaining space", async () => {
    const tabs = items(["A", "B", "C"]);
    const view = render(<PanelTabStrip scope="chat-a" tabs={tabs.map(tab => ({ ...tab, minWidth: tab.key === "A" ? 160 : 90 }))}
      label="Panels" dragging={false} reducedMotion actions={() => <button>Add</button>} />);
    await waitFor(() => expect(slot("A").style.width).toBe("160px"));
    expect(slot("B").style.width).toBe("100px");
    expect(slot("C").style.width).toBe("100px");
    view.rerender(<PanelTabStrip scope="chat-a" tabs={tabs.map(tab => ({ ...tab, minWidth: tab.key === "A" ? 160 : tab.key === "B" ? 136 : 90 }))}
      label="Panels" dragging={false} reducedMotion actions={() => <button>Add</button>} />);
    await waitFor(() => expect(slot("B").style.width).toBe("136px"));
    expect(slot("A").style.width).toBe("160px");
    expect(slot("C").style.width).toBe("90px");
    expect(track().style.width).toBe("386px");
  });

  it("keeps a pending or rejected tab live and commits geometry only after that key disappears", async () => {
    const view = render(strip(["A", "B", "C"]));
    await waitFor(() => expect(slot("A").style.width).toBe("120px"));
    pressClose("B");
    view.rerender(strip(["A", "B", "C"], { active: "B" }));
    expect(locked()).toBe(true);
    expect(screen.getByRole("tab", { name: "B" }).hasAttribute("disabled")).toBe(false);
    expect(slot("B").dataset.panelTabPresent).toBe("true");
    view.rerender(strip(["A", "C"]));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "B" })).toBeNull());
    expect(slot("A").style.width).toBe("120px");
    expect(row().style.minWidth).toBe("360px");
    pressClose("C");
    view.rerender(strip(["A"]));
    await waitFor(() => expect(slot("A").style.width).toBe("240px"));
    expect(locked()).toBe(true);
    fireEvent.wheel(track());
    await waitFor(() => expect(slot("A").style.width).toBe("240px"));
  });

  it("closing a wider action tab preserves the ordinary tabs' width", async () => {
    const renderTabs = (keys: string[]) => <PanelTabStrip scope="chat-a"
      tabs={items(keys).map(tab => ({ ...tab, minWidth: tab.key === "B" ? 136 : 90 }))}
      label="Panels" dragging={false} reducedMotion actions={() => <button>Add</button>} />;
    const view = render(renderTabs(["A", "B", "C"]));
    await waitFor(() => expect(slot("B").style.width).toBe("136px"));
    expect(slot("A").style.width).toBe("112px");
    pressClose("B");
    expect(slot("A").style.width).toBe("112px");
    expect(track().style.width).toBe("360px");
    view.rerender(renderTabs(["A", "C"]));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "B" })).toBeNull());
    expect(slot("A").style.width).toBe("112px");
    expect(slot("C").style.width).toBe("112px");
    expect(track().style.width).toBe("224px");
    expect(row().style.minWidth).toBe("360px");
  });

  it("does not create a pointer close lock while another tab is being renamed", async () => {
    const tabs = items(["A", "B"]);
    tabs[0] = { ...tabs[0], minWidth: 160, render: () => <input data-inline-rename-input aria-label="Rename A" /> };
    render(<PanelTabStrip scope="chat-a" tabs={tabs} label="Panels" dragging={false} reducedMotion actions={() => <button>Add</button>} />);
    await waitFor(() => expect(slot("B").style.width).toBe("180px"));
    pressClose("B");
    expect(locked()).toBe(false);
  });

  it("routes only unmodified vertical wheel steps that can scroll, including line, page and RTL steps", async () => {
    scrollWidth = 810;
    const keys = Array.from({ length: 9 }, (_, index) => String(index));
    const view = render(strip(keys));
    const node = track();
    const wheel = (props: WheelEventInit = {}) => fireEvent.wheel(node, { cancelable: true, deltaY: 37, ...props });
    expect(wheel()).toBe(false);
    expect(node.scrollLeft).toBe(37);
    node.style.lineHeight = "18px";
    expect(wheel({ deltaMode: WheelEvent.DOM_DELTA_LINE, deltaY: 2 })).toBe(false);
    expect(node.scrollLeft).toBe(73);
    node.style.lineHeight = "normal";
    node.style.fontSize = "13px";
    expect(wheel({ deltaMode: WheelEvent.DOM_DELTA_LINE, deltaY: -1 })).toBe(false);
    expect(node.scrollLeft).toBe(60);
    expect(wheel({ deltaMode: WheelEvent.DOM_DELTA_PAGE, deltaY: 1 })).toBe(false);
    expect(node.scrollLeft).toBe(420);
    expect(wheel()).toBe(false);
    expect(node.scrollLeft).toBe(450);
    expect(wheel()).toBe(true);
    node.style.direction = "rtl";
    node.scrollLeft = 0;
    expect(wheel()).toBe(false);
    expect(node.scrollLeft).toBe(-37);
    for (const props of [{ ctrlKey: true }, { shiftKey: true }, { altKey: true }, { metaKey: true },
      { deltaX: 2 }, { deltaY: 0 }, { cancelable: false }]) expect(wheel(props)).toBe(true);
    node.style.overflowX = "clip";
    expect(wheel()).toBe(true);
    expect(node.scrollLeft).toBe(-37);
    node.style.overflowX = "auto";
    view.rerender(strip(keys, { dragging: true }));
    expect(wheel()).toBe(true);
    view.rerender(strip(["a", "b"]));
    await waitFor(() => expect(node.hasAttribute("data-allows-scrolling")).toBe(false));
    expect(wheel()).toBe(true);
    expect(node.scrollLeft).toBe(-37);
    view.rerender(strip(keys));
    expect(wheel()).toBe(false);
    view.unmount();
    expect(wheel()).toBe(true);
  });

  it("retains scroll space while repeatedly closing the overflow tail", async () => {
    scrollWidth = 540;
    const view = render(strip(["A", "B", "C", "D", "E", "F"]));
    await waitFor(() => expect(slot("A").style.width).toBe("90px"));
    track().scrollLeft = 180;
    pressClose("F");
    view.rerender(strip(["A", "B", "C", "D", "E"]));
    expect(row().style.paddingInlineStart).toBe("90px");
    expect(row().style.minWidth).toBe("540px");
    pressClose("E");
    view.rerender(strip(["A", "B", "C", "D"]));
    expect(row().style.paddingInlineStart).toBe("180px");
    expect(slot("D").style.width).toBe("90px");
    fireEvent.wheel(track());
    expect(locked()).toBe(false);
    expect(row().style.paddingInlineStart).toBe("0px");
  });

  it("cancels delayed pointer leave on reentry, then unlocks after a complete 300ms leave", async () => {
    render(strip(["A", "B", "C"]));
    await waitFor(() => expect(slot("A").style.width).toBe("120px"));
    vi.useFakeTimers();
    try {
      pressClose("B");
      fireEvent.pointerMove(document.body, { clientX: 500, clientY: 150 });
      act(() => vi.advanceTimersByTime(299));
      expect(locked()).toBe(true);
      fireEvent.pointerMove(track(), { clientX: 200, clientY: 20 });
      act(() => vi.advanceTimersByTime(301));
      expect(locked()).toBe(true);
      fireEvent.pointerMove(document.body, { clientX: 500, clientY: 150 });
      act(() => vi.advanceTimersByTime(300));
      expect(locked()).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it.each(["key", "wheel", "outside", "cancel", "native-blur", "resize", "drag", "opening", "scope"])("releases the pointer lock on %s", async kind => {
    const view = render(strip(["A", "B", "C"]));
    await waitFor(() => expect(slot("A").style.width).toBe("120px"));
    pressClose("B");
    expect(locked()).toBe(true);
    if (kind === "key") fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    if (kind === "wheel") fireEvent.wheel(track());
    if (kind === "outside") fireEvent.pointerDown(document.body, { button: 0 });
    if (kind === "cancel") fireEvent.pointerCancel(track());
    if (kind === "native-blur") act(() => blurWindow({ isFocused: false }));
    if (kind === "resize") act(() => { containerWidth = 500; resize(); });
    if (kind === "drag") view.rerender(strip(["A", "B", "C"], { dragging: true }));
    if (kind === "opening") view.rerender(strip(["A", "B", "C", "D"]));
    if (kind === "scope") view.rerender(strip(["D", "E"], { scope: "chat-b" }));
    expect(locked()).toBe(false);
    expect(unsubscribe).toHaveBeenCalled();
  });

  it("retains the real face as disabled and inert during exit and removes it on completion", async () => {
    const view = render(strip(["A", "B"], { reducedMotion: false }));
    await waitFor(() => expect(slot("A").style.width).toBe("180px"));
    const outgoing = slot("A");
    view.rerender(strip(["B"], { reducedMotion: false }));
    expect(outgoing.isConnected).toBe(true);
    expect(outgoing.hasAttribute("inert")).toBe(true);
    expect(outgoing.querySelectorAll("button:disabled").length).toBe(2);
    expect(screen.queryByRole("tab", { name: "A" })).toBeNull();
    await waitFor(() => expect(outgoing.isConnected).toBe(false));
  });

  it("preserves a close lock on ordinary tab presses but releases it for macOS Control-click", async () => {
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
    render(strip(["A", "B", "C"]));
    await waitFor(() => expect(slot("A").style.width).toBe("120px"));
    pressClose("B");
    fireEvent.pointerDown(screen.getByRole("tab", { name: "A" }), { button: 0 });
    expect(locked()).toBe(true);
    fireEvent.pointerDown(screen.getByRole("tab", { name: "A" }), { button: 0, ctrlKey: true });
    expect(locked()).toBe(false);
  });

  it("hides an outgoing face during a new opening and drops it on scope replacement", async () => {
    const view = render(strip(["A", "B"], { reducedMotion: false }));
    const outgoing = slot("A");
    view.rerender(strip(["B"], { reducedMotion: false }));
    view.rerender(strip(["B", "C"], { reducedMotion: false }));
    expect(outgoing.style.display).toBe("none");
    view.rerender(strip(["D", "E"], { scope: "chat-b", reducedMotion: false }));
    expect(outgoing.isConnected).toBe(false);
    expect(view.container.querySelector('[data-panel-tab-present="false"]')).toBeNull();
  });

  it("does not retain the final tab after its owner becomes empty", () => {
    const view = render(strip(["A"], { reducedMotion: false }));
    const outgoing = slot("A");
    view.rerender(strip([], { reducedMotion: false }));
    expect(outgoing.isConnected).toBe(false);
    expect(locked()).toBe(false);
  });

  it("uses the native 90px floor and 240px cap for both single and multiple tabs", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const overflowSeen: boolean[] = [];
    const view = render(
      <PanelTabStrip
        scope="vis-08"
        tabs={items(["子智能体"])}
        label="Panels"
        dragging={false}
        reducedMotion
        actions={(overflow) => {
          overflowSeen.push(overflow);
          return <button type="button">Add</button>;
        }}
      />,
    );
    await waitFor(() => expect(slot("子智能体").style.width).toBe("240px"));

    view.rerender(
      <PanelTabStrip
        scope="vis-08"
        tabs={items(["变更", "打开文件", "上下文", "子智能体", "浏览器"])}
        label="Panels"
        dragging={false}
        reducedMotion
        actions={(overflow) => {
          overflowSeen.push(overflow);
          return <button type="button">Add</button>;
        }}
      />,
    );
    await waitFor(() => expect(slot("上下文").style.width).toBe("90px"));
    expect(overflowSeen.at(-1)).toBe(true);

    const shellCss = readFileSync(resolve(__dirname, "./shell.css"), "utf8");
    expect(shellCss).toContain('.mc-sidebar-right-tab-frame:has(.mc-sidebar-right-tab-close):is([data-active="true"], :hover, :focus-within)');
    expect(shellCss).toContain('html[data-reduced-motion="true"] .mc-sidebar-right-tab-close');
  });

  it("B6-W5: marks overflow on the tablist and renders separators only between adjacent inactive tabs", async () => {
    const view = render(strip(["A", "B", "C", "D"], { active: "C" }));
    await waitFor(() => expect(track().hasAttribute("data-overflow")).toBe(false));
    expect(slot("A").querySelector(".mc-sidebar-right-tab-separator")).not.toBeNull();
    expect(slot("B").querySelector(".mc-sidebar-right-tab-separator")).toBeNull();
    expect(slot("C").querySelector(".mc-sidebar-right-tab-separator")).toBeNull();
    expect(slot("D").querySelector(".mc-sidebar-right-tab-separator")).toBeNull();

    view.rerender(strip(["A", "B", "C", "D"], { active: "A" }));
    expect(slot("A").querySelector(".mc-sidebar-right-tab-separator")).toBeNull();
    expect(slot("B").querySelector(".mc-sidebar-right-tab-separator")).not.toBeNull();
    expect(slot("C").querySelector(".mc-sidebar-right-tab-separator")).not.toBeNull();
    expect(slot("D").querySelector(".mc-sidebar-right-tab-separator")).toBeNull();

    view.rerender(strip(["A", "B", "C", "D", "E"], { active: "A" }));
    await waitFor(() => expect(track().getAttribute("data-overflow")).toBe("true"));
  });
});
