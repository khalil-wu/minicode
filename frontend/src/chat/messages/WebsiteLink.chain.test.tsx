// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MouseEvent as ReactMouseEvent } from "react";
import { TipProvider } from "../../components/Tooltip";
import { WebsiteLink } from "./WebsiteLink";

const { openPreferred } = vi.hoisted(() => ({ openPreferred: vi.fn(async () => true) }));
vi.mock("../../lib/open-preferred-target", () => ({ openPreferredWebLink: openPreferred }));
vi.mock("../../desktop/runtime", async (original) => ({
  ...await original<typeof import("../../desktop/runtime")>(), isDesktop: () => true,
}));

const href = "https://cnb.cool/project/issues/497";
let anchorTop = 220;
const rect = (left: number, top: number, width: number, height: number) => ({
  left, top, width, height, right: left + width, bottom: top + height,
}) as DOMRect;
const trigger = () => screen.getByRole("link", { name: "结算校验 #497" });
function focusFromKeyboard() {
  const anchor = trigger();
  const matches = anchor.matches.bind(anchor);
  vi.spyOn(anchor, "matches").mockImplementation(selector => selector === ":focus-visible" || matches(selector));
  act(() => anchor.focus());
}
const hover = () => {
  fireEvent.pointerEnter(trigger().parentElement!);
  act(() => vi.advanceTimersByTime(700));
  return screen.getByRole("tooltip", { name: href });
};

beforeEach(() => {
  vi.useFakeTimers();
  openPreferred.mockClear();
  anchorTop = 220;
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(768);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("md-website-preview") ? rect(200, 244, 360, 46) : rect(200, anchorTop, 140, 20);
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("native website hover preview", () => {
  it("keeps the inline label plain and waits 700ms before showing the real domain and native open artwork", () => {
    const view = render(<WebsiteLink href={href} conversationId="thread-owner">结算校验 #497</WebsiteLink>);
    expect(view.container.querySelector(".brand-icon")).toBeNull();
    fireEvent.pointerEnter(trigger().parentElement!);
    act(() => vi.advanceTimersByTime(699));
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    const preview = screen.getByRole("tooltip", { name: href });
    expect(preview.textContent).toContain("cnb.cool");
    expect(preview.querySelector('.brand-icon')).not.toBeNull();
    expect(preview.querySelector('svg[data-source-icon="open-link-light-16"][width="16"]')).not.toBeNull();
    expect(preview.querySelector('h3,p,[role="status"]')).toBeNull();
    expect(preview.parentElement).toBe(document.body);
    expect(preview.style.left).toBe("0px");
    expect(preview.style.top).toBe("0px");
    expect(preview.style.transform).toBe("translate(200px, 244px)");
  });

  it("crosses the four-pixel gap and opens from the card with the original conversation and click modifiers", () => {
    render(<WebsiteLink href={href} conversationId="thread-owner">结算校验 #497</WebsiteLink>);
    const preview = hover();
    fireEvent.pointerLeave(trigger().parentElement!, { clientX: 210, clientY: 240 });
    fireEvent.pointerMove(document.body, { clientX: 210, clientY: 242 });
    expect(screen.getByRole("tooltip", { name: href })).toBe(preview);
    fireEvent.pointerEnter(preview);
    const open = preview.querySelector<HTMLAnchorElement>("a")!;
    fireEvent.pointerDown(open);
    expect(screen.getByRole("tooltip", { name: href })).toBe(preview);
    fireEvent.click(open, { metaKey: true, shiftKey: true });
    expect(openPreferred).toHaveBeenCalledOnce();
    expect(openPreferred).toHaveBeenCalledWith(href, "thread-owner", {
      ctrlKey: false, metaKey: true, altKey: false, shiftKey: true,
    });
  });

  it("keeps the existing preview while crossing a neighbouring link in the shared hover corridor", () => {
    render(<TipProvider><WebsiteLink href={href}>结算校验 #497</WebsiteLink>
      <WebsiteLink href="https://example.com/next">订单数据 #31</WebsiteLink></TipProvider>);
    const preview = hover();
    fireEvent.pointerLeave(trigger().parentElement!, { clientX: 210, clientY: 240 });
    fireEvent.pointerEnter(screen.getByRole("link", { name: "订单数据 #31" }).parentElement!);
    expect(screen.getByRole("tooltip", { name: href })).toBe(preview);
    expect(screen.queryByRole("tooltip", { name: "https://example.com/next" })).toBeNull();
    fireEvent.pointerMove(document.body, { clientX: 10, clientY: 10 });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("enters the open action with Tab and dismisses Escape before its enclosing surface", () => {
    const escape = vi.fn();
    render(<div onKeyDown={escape}><WebsiteLink href={href}>结算校验 #497</WebsiteLink></div>);
    focusFromKeyboard();
    const preview = screen.getByRole("tooltip", { name: href });
    const open = preview.querySelector("a")!;
    fireEvent.keyDown(trigger(), { key: "Tab" });
    expect(document.activeElement).toBe(open);
    fireEvent.keyDown(open, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(document.activeElement).toBe(trigger());
    expect(escape).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(trigger(), { key: "Escape" });
    expect(escape).toHaveBeenCalledTimes(2);
  });

  it("lets the last action Tab leave after restoring the actual trigger without reentering the detached portal", () => {
    render(<><WebsiteLink href={href}>结算校验 #497</WebsiteLink><button>后续操作</button></>);
    focusFromKeyboard();
    fireEvent.keyDown(trigger(), { key: "Tab" });
    const open = document.activeElement!;
    expect(open.textContent).toMatch(/打开|Open/);
    expect(fireEvent.keyDown(open, { key: "Tab" })).toBe(true);
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("places the card above a link when the lower viewport is under 384px and the upper space is larger", () => {
    anchorTop = 550;
    render(<WebsiteLink href={href}>结算校验 #497</WebsiteLink>);
    const preview = hover();
    expect(preview.style.left).toBe("0px");
    expect(preview.style.top).toBe("0px");
    expect(preview.style.transform).toBe("translate(200px, 500px)");
  });

  it("cancels pending hover on press and ignores touch or a pointer dragging with buttons down", () => {
    render(<WebsiteLink href={href}>结算校验 #497</WebsiteLink>);
    const anchor = trigger().parentElement!;
    fireEvent.pointerEnter(anchor);
    fireEvent.pointerDown(anchor);
    act(() => vi.advanceTimersByTime(700));
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.pointerLeave(anchor);
    fireEvent.pointerEnter(anchor, { pointerType: "touch" });
    act(() => vi.advanceTimersByTime(700));
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.pointerLeave(anchor);
    fireEvent.pointerEnter(anchor, { pointerType: "mouse", buttons: 1 });
    act(() => vi.advanceTimersByTime(700));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("dismisses on window blur, ancestor scrolling or leaving the real hover corridor", () => {
    const view = render(<div><WebsiteLink href={href}>结算校验 #497</WebsiteLink></div>);
    hover();
    fireEvent(window, new Event("blur"));
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.pointerLeave(trigger().parentElement!);
    hover();
    fireEvent.scroll(view.container);
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.pointerLeave(trigger().parentElement!);
    const preview = hover();
    fireEvent.pointerEnter(preview);
    fireEvent.pointerLeave(preview, { clientX: 210, clientY: 244 });
    fireEvent.pointerMove(document.body, { clientX: 10, clientY: 10 });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it.each([
    { preview: false, shiftKey: false }, { preview: false, shiftKey: true },
    { preview: true, shiftKey: false }, { preview: true, shiftKey: true },
  ])("routes middle click exactly once with its owner from preview=$preview, Shift=$shiftKey", ({ preview, shiftKey }) => {
    const primary = vi.fn(), auxiliary = vi.fn();
    render(<WebsiteLink href={href} conversationId="thread-owner" onClick={primary} onAuxClick={auxiliary}>结算校验 #497</WebsiteLink>);
    const anchor = preview ? hover().querySelector<HTMLAnchorElement>("a")! : trigger();
    const event = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1, shiftKey });
    expect(fireEvent(anchor, event)).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    expect(auxiliary).toHaveBeenCalledOnce();
    expect(primary).not.toHaveBeenCalled();
    expect(openPreferred).toHaveBeenCalledExactlyOnceWith(href, "thread-owner", {
      ctrlKey: false, metaKey: false, altKey: false, shiftKey,
    }, { disposition: shiftKey ? "new-tab" : "new-background-tab" });
  });

  it.each([false, true])("honors caller aux cancellation in preview=%s without invoking the primary handler", preview => {
    const primary = vi.fn(), auxiliary = vi.fn((event: ReactMouseEvent) => event.preventDefault());
    render(<WebsiteLink href={href} conversationId="thread-owner" onClick={primary} onAuxClick={auxiliary}>结算校验 #497</WebsiteLink>);
    const anchor = preview ? hover().querySelector<HTMLAnchorElement>("a")! : trigger();
    fireEvent(anchor, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    expect(auxiliary).toHaveBeenCalledOnce();
    expect(primary).not.toHaveBeenCalled();
    expect(openPreferred).not.toHaveBeenCalled();
  });

  it("leaves non-middle auxiliary clicks to the caller", () => {
    const auxiliary = vi.fn();
    render(<WebsiteLink href={href} onAuxClick={auxiliary}>结算校验 #497</WebsiteLink>);
    const event = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 2 });
    expect(fireEvent(trigger(), event)).toBe(true);
    expect(auxiliary).toHaveBeenCalledOnce();
    expect(openPreferred).not.toHaveBeenCalled();
  });

  it.each([
    { platform: "Win32", ctrlKey: true, metaKey: false, shiftKey: false },
    { platform: "MacIntel", ctrlKey: false, metaKey: true, shiftKey: true },
  ])("uses Ot7V's platform-primary disposition on $platform", ({ platform, ctrlKey, metaKey, shiftKey }) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    render(<WebsiteLink href={href} conversationId="thread-owner">结算校验 #497</WebsiteLink>);
    fireEvent.click(trigger(), { ctrlKey, metaKey, shiftKey });
    expect(openPreferred).toHaveBeenCalledExactlyOnceWith(href, "thread-owner", {
      ctrlKey, metaKey, altKey: false, shiftKey,
    }, { disposition: shiftKey ? "new-tab" : "new-background-tab" });
  });
});
