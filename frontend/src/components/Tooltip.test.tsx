// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Tip, TipProvider } from "./Tooltip";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

it("places a separate shortcut beside the label and updates the key without changing focus", () => {
  const { rerender } = render(<Tip content="Back" shortcut="⌘["><button>Navigation</button></Tip>);
  const trigger = screen.getByRole("button");
  act(() => trigger.focus());
  const hint = screen.getByRole("tooltip");
  expect(hint.querySelector("kbd")?.textContent).toBe("⌘[");
  expect(hint.querySelector("kbd span span")?.textContent).toBe("[");
  rerender(<Tip content="Annotate" shortcut="⇧⌘."><button>Navigation</button></Tip>);
  expect(hint.querySelector("kbd")?.textContent).toBe("⇧⌘.");
  expect(hint.querySelector("kbd span")).toBeNull();
  rerender(<Tip content="Unavailable"><button>Navigation</button></Tip>);
  expect(hint.querySelector("kbd")).toBeNull();
  expect(hint.textContent).toBe("Unavailable");
  expect(document.activeElement).toBe(trigger);
});

function tooltipPosition(hint: HTMLElement) {
  expect(hint.style.left).toBe("0px");
  expect(hint.style.top).toBe("0px");
  const translation = hint.style.transform.match(/^translate\(([\d.]+)px, ([\d.]+)px\)$/);
  expect(translation).not.toBeNull();
  return { left: Number(translation![1]), top: Number(translation![2]) };
}

it("keeps controlled visibility with its owner while preserving the trigger on close", () => {
  const change = vi.fn();
  const content = <button>src/changed.ts</button>;
  const { rerender } = render(<Tip open={false} onOpenChange={change} interactive content={content}><button>Changes</button></Tip>);
  const trigger = screen.getByRole("button", { name: "Changes" });
  act(() => trigger.focus());
  expect(change).toHaveBeenLastCalledWith(true);
  expect(screen.queryByRole("tooltip")).toBeNull();
  rerender(<Tip open onOpenChange={change} interactive content={content}><button>Changes</button></Tip>);
  expect(screen.getByRole("tooltip")).toBeTruthy();
  fireEvent.keyDown(trigger, { key: "Tab" });
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "src/changed.ts" }));
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(change).toHaveBeenLastCalledWith(false);
  expect(document.activeElement).toBe(trigger);
  rerender(<Tip open={false} onOpenChange={change} interactive content={content}><button>Changes</button></Tip>);
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(screen.getByRole("button", { name: "Changes" })).toBe(trigger);
});

it("escapes a clipping pane, stays in the viewport and follows its trigger on resize", () => {
  let x = window.innerWidth - 24;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return (this.classList.contains("mc-tip")
      ? { left: x, right: x + 24, top: 2, bottom: 26, width: 24, height: 24 }
      : { left: 0, right: 140, top: 0, bottom: 28, width: 140, height: 28 }) as DOMRect;
  });
  render(<div style={{ overflow: "hidden", width: 24 }}><Tip content="完整提示"><button>主题</button></Tip></div>);
  const trigger = screen.getByRole("button", { name: "主题" });
  const matches = trigger.matches.bind(trigger);
  vi.spyOn(trigger, "matches").mockImplementation(selector => selector === ":focus-visible" || matches(selector));
  act(() => trigger.focus());
  const hint = screen.getByText("完整提示");
  expect(hint.parentElement).toBe(document.body);
  expect(tooltipPosition(hint).left + 140).toBeLessThanOrEqual(window.innerWidth - 8);
  expect(tooltipPosition(hint).top).toBe(28);
  x = 200;
  fireEvent(window, new Event("resize"));
  expect(tooltipPosition(hint).left).toBe(142);
  fireEvent.blur(trigger, { relatedTarget: null });
  expect(screen.queryByText("完整提示")).toBeNull();
});

it("keeps the original physical pixel when a sidebar hint is centered between CSS pixels", () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return (this.classList.contains("mc-tip")
      ? { left: 170, top: 259, bottom: 279, width: 20, height: 20 }
      : { width: 77.40625, height: 30 }) as DOMRect;
  });
  try {
    vi.stubGlobal("devicePixelRatio", 2);
    render(<Tip open content="置顶聊天"><button>Pin</button></Tip>);
    const hint = screen.getByRole("tooltip");
    expect(tooltipPosition(hint)).toEqual({ left: 141.5, top: 227 });
    expect(hint.style.willChange).toBe("transform");
    vi.stubGlobal("devicePixelRatio", 1);
    fireEvent(window, new Event("resize"));
    expect(tooltipPosition(hint)).toEqual({ left: 141, top: 227 });
    expect(hint.style.willChange).toBe("");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps an open Code chat hint clear of the native view when the sash moves", () => {
  let width = 300;
  let place: (() => void) | undefined;
  const chatLeft = () => window.innerWidth - width;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.dataset.sourceCodeChat) return new DOMRect(chatLeft(), 0, width, window.innerHeight);
    if (this.classList.contains("mc-tip")) return new DOMRect(chatLeft() + 89, 540, 28, 28);
    const wrapped = this.style.maxWidth === "154px";
    return new DOMRect(0, 0, wrapped ? 154 : 218, wrapped ? 48 : 30);
  });
  try {
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly callback: () => void) {}
      observe(node: HTMLElement) { if (node.dataset.sourceCodeChat) place = this.callback; }
      disconnect() {}
    });
    render(<aside data-source-code-chat="true"><input aria-label="Message" />
      <Tip content="Review hooks · 1 needs approval" delayDuration={0}><button>Review hooks</button></Tip>
    </aside>);
    const input = screen.getByRole("textbox");
    act(() => input.focus());
    vi.useFakeTimers();
    const target = screen.getByRole("button").parentElement!;
    fireEvent.pointerEnter(target);
    act(() => vi.runOnlyPendingTimers());
    const hint = screen.getByRole("tooltip");
    expect(tooltipPosition(hint)).toEqual({ left: chatLeft() + 8, top: 508 });
    expect(place).toBeDefined();
    width = 170;
    act(() => place!());
    expect(hint.style.maxWidth).toBe("154px");
    expect(tooltipPosition(hint)).toEqual({ left: chatLeft() + 8, top: 490 });
    width = 384;
    act(() => place!());
    expect(tooltipPosition(hint)).toEqual({ left: chatLeft() + 8, top: 508 });
    fireEvent.pointerLeave(target);
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(document.activeElement).toBe(input);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("waits for pointer intent and dismisses the open hint before the enclosing surface", () => {
  vi.useFakeTimers();
  const escape = vi.fn();
  render(<div onKeyDown={escape}><Tip content="关闭提示"><button>操作</button></Tip></div>);
  const trigger = screen.getByRole("button", { name: "操作" });
  fireEvent.pointerEnter(trigger.parentElement!);
  expect(screen.queryByText("关闭提示")).toBeNull();
  act(() => vi.advanceTimersByTime(150));
  expect(screen.queryByText("关闭提示")).not.toBeNull();
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(screen.queryByText("关闭提示")).toBeNull();
  expect(escape).not.toHaveBeenCalled();
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(escape).toHaveBeenCalledOnce();
});

it("positions a scoped context hint with its native gap while keeping other hint geometry", () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return (this.classList.contains("mc-tip")
      ? { left: 200, right: 212, top: 100, bottom: 112, width: 12, height: 12 }
      : { left: 0, right: 176, top: 0, bottom: 68, width: 176, height: 68 }) as DOMRect;
  });
  render(<TipProvider><Tip content="Context hint" sideOffset={4} contentClassName="mc-context-usage-tooltip"><button>Context</button></Tip>
    <Tip content="Ordinary hint"><button>Ordinary</button></Tip></TipProvider>);
  const contextTrigger = screen.getByRole("button", { name: "Context" });
  const ordinaryTrigger = screen.getByRole("button", { name: "Ordinary" });
  vi.spyOn(contextTrigger, "matches").mockReturnValue(true);
  vi.spyOn(ordinaryTrigger, "matches").mockReturnValue(true);
  act(() => contextTrigger.focus());
  const contextHint = screen.getByText("Context hint");
  expect(contextHint.classList.contains("mc-context-usage-tooltip")).toBe(true);
  expect(tooltipPosition(contextHint).top).toBe(28);
  act(() => ordinaryTrigger.focus());
  const ordinaryHint = screen.getByText("Ordinary hint");
  expect(ordinaryHint.classList.contains("mc-context-usage-tooltip")).toBe(false);
  expect(tooltipPosition(ordinaryHint).top).toBe(30);
  expect(screen.queryByText("Context hint")).toBeNull();
});

it("shares the short skip window between neighbouring hints", () => {
  vi.useFakeTimers();
  render(<TipProvider><Tip content="First hint"><button>First</button></Tip><Tip content="Second hint"><button>Second</button></Tip></TipProvider>);
  const first = screen.getByRole("button", { name: "First" }).parentElement!;
  const second = screen.getByRole("button", { name: "Second" }).parentElement!;
  fireEvent.pointerEnter(first);
  act(() => vi.advanceTimersByTime(149));
  expect(screen.queryByText("First hint")).toBeNull();
  act(() => vi.advanceTimersByTime(1));
  expect(screen.getByText("First hint")).toBeTruthy();
  fireEvent.pointerLeave(first);
  fireEvent.pointerEnter(second);
  expect(screen.getByText("Second hint")).toBeTruthy();
  fireEvent.pointerLeave(second);
  act(() => vi.advanceTimersByTime(300));
  fireEvent.pointerEnter(first);
  expect(screen.queryByText("First hint")).toBeNull();
  act(() => vi.advanceTimersByTime(150));
  expect(screen.getByText("First hint")).toBeTruthy();
});

it("dismisses a pointer hint when Escape comes from another focused control", () => {
  vi.useFakeTimers();
  const escape = vi.fn();
  render(<div onKeyDown={escape}><input aria-label="Draft" /><Tip content="Hint"><button>Action</button></Tip></div>);
  const draft = screen.getByRole("textbox", { name: "Draft" });
  act(() => draft.focus());
  fireEvent.pointerEnter(screen.getByRole("button", { name: "Action" }).parentElement!);
  act(() => vi.advanceTimersByTime(150));
  expect(screen.getByText("Hint")).toBeTruthy();
  fireEvent.keyDown(draft, { key: "Escape" });
  expect(screen.queryByText("Hint")).toBeNull();
  expect(document.activeElement).toBe(draft);
  expect(escape).not.toHaveBeenCalled();
  fireEvent.keyDown(draft, { key: "Escape" });
  expect(escape).toHaveBeenCalledOnce();
});

it("cancels pending pointer hints on press and ignores touch hover", () => {
  vi.useFakeTimers();
  render(<Tip content="Hint"><button>Action</button></Tip>);
  const anchor = screen.getByRole("button", { name: "Action" }).parentElement!;
  fireEvent.pointerEnter(anchor);
  fireEvent.pointerDown(anchor);
  act(() => vi.advanceTimersByTime(200));
  expect(screen.queryByText("Hint")).toBeNull();
  fireEvent.pointerLeave(anchor);
  fireEvent.pointerEnter(anchor, { pointerType: "touch" });
  act(() => vi.advanceTimersByTime(200));
  expect(screen.queryByText("Hint")).toBeNull();
});

it("checks whether focus was canceled or moved before activating a lazy trigger", async () => {
  let cancel = true;
  render(<div onFocus={event => { if (cancel) event.preventDefault(); }}>
    <Tip lazyTrigger content="Row hint"><button>Action</button></Tip>
    <button>Second</button>
  </div>);
  const button = screen.getByRole("button", { name: "Action" });
  const second = screen.getByRole("button", { name: "Second" });
  const matches = button.matches.bind(button);
  vi.spyOn(button, "matches").mockImplementation(selector => selector === ":focus-visible" || matches(selector));
  // jsdom caches the initial :focus-within result after changing buttons.
  const anchor = button.parentElement!;
  const anchorMatches = anchor.matches.bind(anchor);
  vi.spyOn(anchor, "matches").mockImplementation(selector => selector === ":focus-within"
    ? anchor.contains(document.activeElement) : anchorMatches(selector));
  await act(async () => { button.focus(); });
  expect(document.activeElement).toBe(button);
  expect(screen.queryByRole("tooltip")).toBeNull();
  cancel = false;
  act(() => second.focus());
  await act(async () => { button.focus(); second.focus(); });
  expect(screen.queryByRole("tooltip")).toBeNull();
  await act(async () => { button.focus(); });
  expect(screen.getByRole("tooltip").textContent).toBe("Row hint");
  act(() => second.focus());
  cancel = true;
  act(() => button.focus());
  expect(screen.getByRole("tooltip").textContent).toBe("Row hint");
});

it("opens on focus only when the trigger has visible keyboard focus", () => {
  render(<Tip content="Hint"><button>Action</button></Tip>);
  const trigger = screen.getByRole("button", { name: "Action" });
  const matches = vi.spyOn(trigger, "matches").mockReturnValue(false);
  fireEvent.focus(trigger);
  expect(screen.queryByText("Hint")).toBeNull();
  matches.mockReturnValue(true);
  fireEvent.focus(trigger);
  expect(screen.getByText("Hint")).toBeTruthy();
});
it("dismisses a keyboard hint first while keeping focus and the enclosing drawer open", () => {
  const escape = vi.fn();
  render(<div onKeyDown={escape}><Tip content="Keyboard hint"><button>Action</button></Tip></div>);
  const trigger = screen.getByRole("button", { name: "Action" });
  vi.spyOn(trigger, "matches").mockReturnValue(true);
  act(() => trigger.focus());
  expect(screen.getByText("Keyboard hint")).toBeTruthy();
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(screen.queryByText("Keyboard hint")).toBeNull();
  expect(escape).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(trigger);
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(escape).toHaveBeenCalledOnce();
});

it("W5FE2-12: exposes role=tooltip and aria-describedby on non-interactive tips, lets external dialog receive Escape, and handles plain text children safely", () => {
  const dialogEscape = vi.fn();
  render(
    <>
      <Tip open content="Plain hint">Plain text trigger</Tip>
      <div role="dialog" onKeyDown={dialogEscape}><button>Inside dialog</button></div>
    </>,
  );
  expect(screen.getByRole("tooltip")).toBeTruthy();
  expect(screen.getByRole("tooltip").getAttribute("aria-hidden")).toBeNull();
  fireEvent.keyDown(screen.getByRole("button", { name: "Inside dialog" }), { key: "Escape" });
  expect(dialogEscape).toHaveBeenCalledOnce();

  const nonInteractive = render(<Tip open content="Accessible tip"><button>Icon action</button></Tip>);
  const iconBtn = nonInteractive.getByRole("button", { name: "Icon action" });
  expect(iconBtn.getAttribute("aria-describedby")).toBeTruthy();
});

it("dismisses both pending and visible hints when the trigger consumes pointer and click events", () => {
  vi.useFakeTimers();
  render(<Tip content="Open in external browser">
    <button onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>Open</button>
  </Tip>);
  const trigger = screen.getByRole("button", { name: "Open" });
  const press = () => { fireEvent.pointerDown(trigger, { button: 0 }); fireEvent.click(trigger); };
  fireEvent.pointerMove(trigger);
  press();
  act(() => vi.advanceTimersByTime(300));
  expect(screen.queryByRole("tooltip")).toBeNull();
  fireEvent.pointerLeave(trigger);
  fireEvent.pointerMove(trigger);
  act(() => vi.advanceTimersByTime(300));
  expect(screen.getByRole("tooltip")).toBeTruthy();
  press();
  expect(screen.queryByRole("tooltip")).toBeNull();
});
