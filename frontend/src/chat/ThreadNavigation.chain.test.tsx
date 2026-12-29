/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18n } from "../i18n";
import type { ChatMessage } from "../stores/types";
import { ThreadNavigation } from "./ThreadNavigation";
import { createNavigationUserSelector, groupNavigationItems, hasNavigationGutter, threadNavigationItems, waitForNavigationMessage, type ThreadNavigationItem } from "./thread-navigation";
import { inheritMessageTopology } from "../lib/message-changes";

const bounds = (left: number, top: number, width: number, height: number) => ({
  x: left, y: top, left, top, width, height, right: left + width, bottom: top + height, toJSON() {},
}) as DOMRect;

function navigationItems(count: number, prefix = "user"): ThreadNavigationItem[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index}`, turnKey: `${prefix}-turn-${index}`, isLoaded: true, isHeartbeat: false,
    getLabel: () => `Question ${index}`, getPreview: () => ({ response: `Answer ${index}`, outputs: [] }),
  }));
}

function transcript(items: ThreadNavigationItem[]) {
  const host = document.createElement("div");
  const scroll = document.createElement("div");
  scroll.className = "message-list-scroll";
  const content = document.createElement("div");
  content.setAttribute("data-thread-user-message-navigation-content", "");
  scroll.append(content);
  host.append(scroll);
  document.body.append(host);
  const geometry = { zoom: 1, gutter: 64 };
  Object.defineProperty(scroll, "offsetWidth", { configurable: true, value: 1000 });
  scroll.getBoundingClientRect = () => bounds(40, 0, 1000 * geometry.zoom, 400 * geometry.zoom);
  content.getBoundingClientRect = () => bounds(40 + geometry.gutter * geometry.zoom, 0, 872 * geometry.zoom, 800);
  const rows = items.map((item, index) => {
    const row = document.createElement("div");
    row.dataset.messageId = item.id;
    row.getBoundingClientRect = () => bounds(104, index * 200, 872, 100);
    row.scrollIntoView = vi.fn();
    const bubble = document.createElement("div");
    bubble.setAttribute("data-user-message-bubble", "");
    bubble.getBoundingClientRect = () => row.getBoundingClientRect();
    bubble.animate = vi.fn();
    row.append(bubble);
    content.append(row);
    return row;
  });
  return { host, scroll, content, rows, geometry, getScrollElement: () => scroll };
}

const frames = new Map<number, FrameRequestCallback>();
let nextFrame = 0;
function flushFrames() {
  act(() => {
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback(performance.now());
  });
}

function marker(id: string): HTMLButtonElement {
  return document.querySelector<HTMLButtonElement>(`[data-thread-user-message-navigation-item-id="${id}"]`)!;
}

function pointer(target: Element, type: string, init: MouseEventInit & { pointerId: number }) {
  const event = new MouseEvent(type, { bubbles: true, ...init });
  Object.defineProperty(event, "pointerId", { value: init.pointerId });
  fireEvent(target, event);
}

describe("ThreadNavigation native behavior chain", () => {
  let pointDescriptor: PropertyDescriptor | undefined;
  beforeEach(() => {
    nextFrame = 0;
    frames.clear();
    pointDescriptor = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const id = ++nextFrame;
      frames.set(id, callback);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
    vi.stubGlobal("IntersectionObserver", class {
      observe() {} unobserve() {} disconnect() {}
    });
  });
  afterEach(() => {
    cleanup();
    document.body.replaceChildren();
    frames.clear();
    if (pointDescriptor) Object.defineProperty(document, "elementFromPoint", pointDescriptor);
    else delete (document as Partial<Document>).elementFromPoint;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("requires four transcript user messages for the rail and excludes queued and async inputs", () => {
    const user = (id: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
      id, role: "user", content: id, artifacts: [], timestamp: 1, ...extra,
    });
    const messages = [user("one"), user("queued", { queueState: "queued" }),
      user("two"), user("async", { asyncRequestId: "question-request" }), user("three")];
    const items = threadNavigationItems(messages, "/workspace");
    expect(items.map(item => item.id)).toEqual(["one", "two", "three"]);
    const fixture = transcript(items);
    const props = { getScrollElement: fixture.getScrollElement, reducedMotion: false, onBeforeScroll: vi.fn(), onRevealItem: vi.fn(async () => {}) };
    const view = render(<ThreadNavigation {...props} items={items} />);
    flushFrames();
    expect(screen.queryByRole("navigation")).toBeNull();
    const four = threadNavigationItems([...messages, user("four")], "/workspace");
    view.rerender(<ThreadNavigation {...props} items={four} />);
    flushFrames();
    expect(screen.getByRole("navigation").querySelectorAll("[data-thread-user-message-navigation-item-id]")).toHaveLength(4);
    expect(marker("queued")).toBeNull();
    expect(marker("async")).toBeNull();
  });

  it("navigates fewer than four prompts by their bubbles even without the rail gutter", () => {
    const items = navigationItems(3);
    const fixture = transcript(items);
    fixture.geometry.gutter = 20;
    const bubbles = fixture.rows.map(row => row.querySelector<HTMLElement>("[data-user-message-bubble]")!);
    fixture.rows[0].getBoundingClientRect = () => bounds(104, -100, 872, 100);
    bubbles[0].getBoundingClientRect = () => bounds(104, 18, 872, 70);
    fixture.rows[1].getBoundingClientRect = () => bounds(104, -20, 872, 250);
    bubbles[1].getBoundingClientRect = () => bounds(104, 200, 872, 70);
    const hold = vi.fn();
    render(<ThreadNavigation getScrollElement={fixture.getScrollElement} items={items} reducedMotion={false} onBeforeScroll={hold} onRevealItem={async () => {}} />);
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(fireEvent.keyDown(fixture.scroll, { key: "ArrowDown", altKey: true })).toBe(false);
    expect(fixture.rows[1].scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "start", behavior: "smooth" });
    bubbles[0].getBoundingClientRect = () => bounds(104, -200, 872, 70);
    bubbles[1].getBoundingClientRect = () => bounds(104, 18, 872, 70);
    expect(fireEvent.keyDown(fixture.scroll, { key: "ArrowUp", altKey: true })).toBe(false);
    expect(fixture.rows[0].scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "start", behavior: "smooth" });
    expect(hold).toHaveBeenCalled();
    for (const bubble of bubbles) expect(bubble.animate).not.toHaveBeenCalled();
  });

  it.each([24, 25])("rechecks keyboard alignment after 350ms when the prompt is %s pixels from the viewport top", distance => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const items = navigationItems(2);
    const fixture = transcript(items);
    const target = fixture.rows[1];
    const bubble = target.querySelector<HTMLElement>("[data-user-message-bubble]")!;
    render(<ThreadNavigation getScrollElement={fixture.getScrollElement} items={items} reducedMotion={false} onBeforeScroll={() => {}} onRevealItem={async () => {}} />);
    fireEvent.keyDown(fixture.scroll, { key: "ArrowDown", altKey: true });
    expect(target.scrollIntoView).toHaveBeenCalledOnce();
    bubble.getBoundingClientRect = () => bounds(104, distance, 872, 70);
    act(() => { vi.advanceTimersByTime(349); });
    expect(target.scrollIntoView).toHaveBeenCalledOnce();
    act(() => { vi.advanceTimersByTime(1); });
    expect(target.scrollIntoView).toHaveBeenCalledTimes(distance === 24 ? 1 : 2);
    expect(bubble.animate).not.toHaveBeenCalled();
  });

  it("aligns an image-only prompt using its actual attachment target", () => {
    const items = navigationItems(3);
    const fixture = transcript(items);
    const row = fixture.rows[1];
    row.replaceChildren();
    row.getBoundingClientRect = () => bounds(104, -60, 872, 350);
    const attachment = document.createElement("button");
    attachment.className = "user-cell-attachment-image";
    attachment.getBoundingClientRect = () => bounds(104, 200, 140, 80);
    attachment.scrollIntoView = vi.fn();
    row.append(attachment);
    render(<ThreadNavigation getScrollElement={fixture.getScrollElement} items={items} reducedMotion={false} onBeforeScroll={() => {}} onRevealItem={async () => {}} />);
    fireEvent.keyDown(fixture.scroll, { key: "ArrowDown", altKey: true });
    expect(attachment.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "start", behavior: "smooth" });
    expect(row.scrollIntoView).not.toHaveBeenCalled();
  });

  it("yields to consumed keys, extra modifiers and another transcript owner", () => {
    const items = navigationItems(4);
    const fixture = transcript(items);
    render(<ThreadNavigation getScrollElement={fixture.getScrollElement} items={items} reducedMotion={false} onBeforeScroll={() => {}} onRevealItem={async () => {}} />);
    const consumed = new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true });
    consumed.preventDefault();
    fireEvent(fixture.scroll, consumed);
    for (const modifiers of [{}, { altKey: true, ctrlKey: true }, { altKey: true, metaKey: true }, { altKey: true, shiftKey: true }]) {
      fireEvent.keyDown(fixture.scroll, { key: "ArrowDown", ...modifiers });
    }
    const other = document.createElement("div");
    other.className = "message-list-scroll";
    const input = document.createElement("textarea");
    other.append(input);
    document.body.append(other);
    expect(fireEvent.keyDown(input, { key: "ArrowDown", altKey: true })).toBe(true);
    for (const row of fixture.rows) expect(row.scrollIntoView).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(fixture.scroll, { key: "ArrowDown", altKey: true })).toBe(false);
    expect(fixture.rows[1].scrollIntoView).toHaveBeenCalledOnce();
  });

  it("reuses prompt rows on store deltas and invalidates on edited, queued or reordered users", () => {
    const select = createNavigationUserSelector();
    const first: ChatMessage = { id: "first", role: "user", content: "first", artifacts: [], timestamp: 1 };
    const second = { ...first, id: "second" };
    const answer: ChatMessage = { ...first, id: "answer", role: "assistant" };
    const messages = [first, second, answer];
    const initial = select(messages);
    const delta = [first, second, { ...answer, content: "streaming" }];
    inheritMessageTopology(messages, delta, 2);
    const scan = vi.spyOn(delta, "filter");
    expect(select(delta)).toBe(initial);
    expect(scan).not.toHaveBeenCalled();
    expect(select([...delta])).toBe(initial);
    const edited = { ...first, content: "updated" };
    expect(select([edited, second, answer])).toEqual([edited, second]);
    expect(select([second, edited])).toEqual([second, edited]);
    expect(select([{ ...second, queueState: "queued" }, edited])).toEqual([edited]);
    expect(select([{ ...edited, asyncRequestId: "request" }])).toEqual([]);
  });

  it("reveals clipped current markers without scrolling for visible or superseded observations", () => {
    const items = navigationItems(70);
    const fixture = transcript(items);
    const checks: Array<{ root: Element | Document | null | undefined; notify: (target: Element, ratio: number) => void }> = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: IntersectionObserverCallback, options: IntersectionObserverInit) {
        checks.push({ root: options.root, notify: (target, ratio) => callback([
          { target, isIntersecting: ratio > 0, intersectionRatio: ratio } as IntersectionObserverEntry,
        ], this as unknown as IntersectionObserver) });
      }
      observe() {} unobserve() {} disconnect() {}
    });
    render(<ThreadNavigation getScrollElement={fixture.getScrollElement} items={items} reducedMotion={false} onBeforeScroll={() => {}} onRevealItem={async () => {}} />);
    flushFrames();
    const list = document.querySelector<HTMLElement>(".thread-navigation-list")!;
    Object.defineProperty(list, "clientHeight", { value: 100 });
    const layout = vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockReturnValue(160);
    const initial = checks.find(check => check.root === list)!;
    const rows = checks.find(check => check.root === fixture.scroll)!;
    act(() => rows.notify(fixture.rows[1], 1));
    expect(marker("user-1").getAttribute("aria-current")).toBe("true");
    act(() => initial.notify(marker("user-69"), 0));
    act(() => checks.at(-1)!.notify(marker("user-1"), 1));
    expect(layout).not.toHaveBeenCalled();
    act(() => rows.notify(fixture.rows[0], 1));
    act(() => checks.at(-1)!.notify(marker("user-0"), 0.5));
    expect(list.scrollTop).toBe(61);
  });

  it("follows the first visible marker across groups without searching the rail or losing preview focus", () => {
    const items = navigationItems(132);
    const fixture = transcript(items);
    let reportRows: (visible: number[], hidden?: number[]) => void;
    let tracked: Element | undefined;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: IntersectionObserverCallback, private options: IntersectionObserverInit) {
        if (options.root === fixture.scroll) reportRows = (visible, hidden = []) => {
          const entries = [...hidden, ...visible].map((index): IntersectionObserverEntry => {
            const target = fixture.rows[index];
            const rect = target.getBoundingClientRect();
            const isIntersecting = visible.includes(index);
            return {
              target, isIntersecting, time: performance.now(), boundingClientRect: rect,
              rootBounds: fixture.scroll.getBoundingClientRect(), intersectionRatio: isIntersecting ? 1 : 0,
              intersectionRect: isIntersecting ? rect : bounds(0, 0, 0, 0),
            };
          });
          callback(entries, this as unknown as IntersectionObserver);
        };
      }
      observe(target: Element) { if (this.options.root !== fixture.scroll) tracked = target; }
      unobserve() {}
      disconnect() {}
    });
    render(<ThreadNavigation getScrollElement={fixture.getScrollElement} items={items} reducedMotion={false}
      onBeforeScroll={() => {}} onRevealItem={async () => {}} onBookmarkChange={() => {}} />);
    flushFrames();
    const list = document.querySelector<HTMLElement>(".thread-navigation-list")!;
    const scans = vi.spyOn(list, "querySelector");
    const preview = marker("user-63");
    act(() => reportRows([64, 63]));
    expect(tracked).toBe(preview);
    expect(marker("user-64").getAttribute("aria-current")).toBe("true");

    act(() => preview.focus());
    fireEvent.keyDown(preview, { key: "ArrowRight" });
    const bookmark = screen.getByRole("dialog").querySelector("button")!;
    expect(document.activeElement).toBe(bookmark);
    act(() => reportRows([65], [63]));
    expect(tracked).toBe(marker("user-64"));
    expect(preview.hasAttribute("aria-current")).toBe(false);
    fireEvent.keyDown(bookmark, { key: "Escape" });
    expect(document.activeElement).toBe(preview);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(preview.getAttribute("aria-keyshortcuts")).toBe("ArrowRight");
    expect(preview.hasAttribute("aria-describedby")).toBe(false);
    const visibleAtFocus: string[] = [];
    const checkVisibility = (event: FocusEvent) => {
      const dialog = (event.target as Element).closest<HTMLElement>('[role="dialog"]');
      if (dialog) visibleAtFocus.push(getComputedStyle(dialog).visibility);
    };
    document.addEventListener("focusin", checkVisibility);
    try {
      expect(fireEvent.keyDown(preview, { key: "ArrowRight" })).toBe(false);
    } finally {
      document.removeEventListener("focusin", checkVisibility);
    }
    expect(visibleAtFocus).toEqual(["visible"]);
    const reopened = screen.getByRole("dialog");
    expect(reopened.getAttribute("aria-labelledby")).toBe(preview.id);
    expect(preview.getAttribute("aria-describedby")).toBe(reopened.id);
    expect(document.activeElement).toBe(reopened.querySelector("button"));
    fireEvent.pointerOver(marker("user-65"));
    expect(document.activeElement).toBe(reopened.querySelector("button"));
    expect(reopened.getAttribute("aria-labelledby")).toBe(preview.id);
    expect(scans).not.toHaveBeenCalled();
  });

  it("updates hover neighbors on both sides of a 64-item boundary and clears the old group", () => {
    const items = navigationItems(132);
    const fixture = transcript(items);
    render(<ThreadNavigation getScrollElement={fixture.getScrollElement} items={items} reducedMotion={false} onBeforeScroll={() => {}} onRevealItem={async () => {}} />);
    flushFrames();
    const distance = (index: number) => marker(items[index].id).firstElementChild?.getAttribute("data-neighbor-distance");
    fireEvent.pointerOver(marker(items[64].id));
    expect([60, 61, 63, 64, 67, 68].map(distance)).toEqual([null, "3", "1", "0", "3", null]);
    fireEvent.pointerOver(marker(items[128].id));
    expect([63, 64, 127, 128, 131].map(distance)).toEqual([null, null, "1", "0", "3"]);
    expect(screen.getByRole("tooltip").textContent).toContain("Answer 128");
  });

  it("updates only affected marker groups and reveals the latest item even when its ID is unchanged", () => {
    const language = renderHook(useI18n);
    const translate = vi.spyOn(language.result.current, "t");
    const items = navigationItems(130);
    const fixture = transcript(items.slice(-8));
    const onRevealItem = vi.fn(async () => null);
    const props = { getScrollElement: fixture.getScrollElement, reducedMotion: false, onBeforeScroll: vi.fn(), onRevealItem };
    const view = render(<ThreadNavigation {...props} items={items} />);
    flushFrames();
    const stable = marker("user-3");
    const translatedPositions = () => translate.mock.calls.flatMap(([, values]) => values?.position ?? []);
    expect(translatedPositions()).toContain(4);

    translate.mockClear();
    const updated = items.map((item, index) => ({ ...item, isBookmarked: index === 64,
      getLabel: () => "Revised " + index, getPreview: () => ({ response: "Updated answer " + index, outputs: [] }) }));
    view.rerender(<ThreadNavigation {...props} items={updated} />);
    expect(marker("user-64").querySelector("[data-bookmarked]")).toBeTruthy();
    expect(translatedPositions()).toContain(65);
    expect(translatedPositions()).not.toContain(4);
    expect(translatedPositions()).not.toContain(129);

    translate.mockClear();
    const appended = [...updated, ...navigationItems(1, "appended")];
    view.rerender(<ThreadNavigation {...props} items={appended} />);
    expect(marker("appended-0").getAttribute("aria-label")).toContain("131");
    expect(translatedPositions()).not.toContain(4);
    expect(translatedPositions()).not.toContain(65);
    expect(marker("user-3")).toBe(stable);

    fireEvent.click(stable);
    expect(onRevealItem).toHaveBeenCalledWith(updated[3], expect.anything());
    expect(screen.getByRole("tooltip").textContent).toContain("Updated answer 3");

    const reordered = appended.slice();
    [reordered[2], reordered[3]] = [reordered[3], reordered[2]];
    view.rerender(<ThreadNavigation {...props} items={reordered} />);
    expect(marker("user-3").getAttribute("aria-label")).toContain("3");
    expect(marker("user-2").getAttribute("aria-label")).toContain("4");
    expect(marker("user-64").querySelector("[data-bookmarked]")).toBeTruthy();
  });

  it("retains 64-item group and marker identities while prepending history", () => {
    const items = navigationItems(130);
    const groups = groupNavigationItems(items.map(item => item.id));
    expect(groups.map(group => group.itemIds.length)).toEqual([64, 64, 2]);
    const earlier = navigationItems(70, "earlier");
    const next = groupNavigationItems([...earlier, ...items].map(item => item.id), groups);
    for (const group of groups) {
      expect(next.find(candidate => candidate.key === group.key)).toEqual({ ...group, startIndex: group.startIndex + earlier.length });
    }
    const fixture = transcript(items);
    const props = { getScrollElement: fixture.getScrollElement, reducedMotion: false, onBeforeScroll: vi.fn(), onRevealItem: vi.fn(async () => {}) };
    const view = render(<ThreadNavigation {...props} items={items} />);
    flushFrames();
    const previousMarker = marker("user-80");
    const previousGroup = previousMarker.parentElement;
    view.rerender(<ThreadNavigation {...props} items={[...earlier, ...items]} />);
    expect(marker("user-80")).toBe(previousMarker);
    expect(previousMarker.parentElement).toBe(previousGroup);
    expect(previousMarker.getAttribute("aria-label")).toContain("151");
  });

  it.each([0.8, 1, 1.25, 2])("measures the 48 CSS pixel gutter at zoom %s", (zoom) => {
    const items = navigationItems(4);
    const fixture = transcript(items);
    fixture.geometry.zoom = zoom;
    fixture.geometry.gutter = 47.5;
    expect(hasNavigationGutter(fixture.scroll, fixture.content)).toBe(false);
    render(<ThreadNavigation getScrollElement={fixture.getScrollElement} items={items} reducedMotion={false} onBeforeScroll={() => {}} onRevealItem={async () => {}} />);
    flushFrames();
    expect(screen.queryByRole("navigation")).toBeNull();
    fixture.geometry.gutter = 48;
    expect(hasNavigationGutter(fixture.scroll, fixture.content)).toBe(true);
    fireEvent.resize(window);
    flushFrames();
    expect(screen.getByRole("navigation")).toBeTruthy();
  });

  it.each([
    { distance: 250, reducedMotion: false, behavior: "smooth", duration: 1400 },
    { distance: 401, reducedMotion: false, behavior: "instant", duration: 1400 },
    { distance: 250, reducedMotion: true, behavior: "instant", duration: 0 },
  ])("uses $behavior for a $distance pixel jump with reduced motion $reducedMotion", ({ distance, reducedMotion, behavior, duration }) => {
    const items = navigationItems(4);
    const fixture = transcript(items);
    const target = fixture.rows[0];
    target.getBoundingClientRect = () => bounds(104, distance, 872, 100);
    const hold = vi.fn();
    const reveal = vi.fn(async () => {});
    target.scrollIntoView = vi.fn(() => { expect(hold).toHaveBeenCalled(); });
    render(<ThreadNavigation getScrollElement={fixture.getScrollElement} items={items} reducedMotion={reducedMotion} onBeforeScroll={hold} onRevealItem={reveal} />);
    flushFrames();
    fireEvent.click(marker(items[0].id));
    expect(target.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "start", behavior });
    expect(target.firstElementChild!.animate).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ duration }));
    expect(reveal).not.toHaveBeenCalled();
  });

  it("scrubs to another marker once and suppresses the pointer-up click", () => {
    const items = navigationItems(4);
    const fixture = transcript(items);
    render(<ThreadNavigation getScrollElement={fixture.getScrollElement} items={items} reducedMotion={false} onBeforeScroll={() => {}} onRevealItem={async () => {}} />);
    flushFrames();
    const first = marker(items[0].id);
    const second = marker(items[1].id);
    const list = document.querySelector<HTMLElement>("[data-thread-user-message-navigation-rail-list]")!;
    list.getBoundingClientRect = () => bounds(16, 0, 36, 100);
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: vi.fn(() => second) });
    act(() => {
      pointer(first, "pointerdown", { pointerId: 7, button: 0, buttons: 1 });
      pointer(list, "pointermove", { pointerId: 7, buttons: 1, clientY: 20 });
      pointer(first, "pointerup", { pointerId: 7, button: 0, buttons: 0 });
      fireEvent.click(first);
    });
    expect(fixture.rows[1].scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "start", behavior: "instant" });
    expect(fixture.rows[0].scrollIntoView).not.toHaveBeenCalled();
    fireEvent.click(first);
    expect(fixture.rows[0].scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "start", behavior: "smooth" });
  });

  it("waits for two frames on the same mounted prompt after a delayed or replaced row", async () => {
    const items = navigationItems(4);
    const { scroll, content, rows } = transcript(items);
    rows[0].remove();
    const request = new AbortController();
    const settled = vi.fn();
    const result = waitForNavigationMessage(scroll, items[0].id, request.signal, 2).then(settled);
    flushFrames();
    flushFrames();
    content.append(rows[0]);
    flushFrames();
    flushFrames();
    const replacement = rows[0].cloneNode(true);
    rows[0].replaceWith(replacement);
    flushFrames();
    flushFrames();
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    flushFrames();
    await result;
    expect(settled).toHaveBeenCalledExactlyOnceWith(replacement);
    const cancelled = waitForNavigationMessage(scroll, items[0].id, request.signal, 2);
    flushFrames();
    request.abort();
    expect(await cancelled).toBeNull();
    expect(frames.size).toBe(0);
  });

  it("aborts an earlier reveal when a newer navigation target is selected", async () => {
    const items = navigationItems(4);
    const fixture = transcript(items);
    fixture.rows[0].remove();
    fixture.rows[1].remove();
    const pending: { signal: AbortSignal; finish: () => void }[] = [];
    const reveal = vi.fn((_item: ThreadNavigationItem, signal: AbortSignal) => new Promise<void>(finish => { pending.push({ signal, finish }); }));
    render(<ThreadNavigation getScrollElement={fixture.getScrollElement} items={items} reducedMotion={false} onBeforeScroll={() => {}} onRevealItem={reveal} />);
    flushFrames();
    fireEvent.click(marker(items[0].id));
    fireEvent.click(marker(items[1].id));
    expect(pending[0].signal.aborted).toBe(true);
    expect(pending[1].signal.aborted).toBe(false);
    await act(async () => { fixture.content.append(fixture.rows[0]); pending[0].finish(); });
    expect(fixture.rows[0].scrollIntoView).not.toHaveBeenCalled();
    await act(async () => { fixture.content.append(fixture.rows[1]); pending[1].finish(); });
    expect(fixture.rows[1].scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "start", behavior: "instant" });
  });

  it("retires a pending keyboard reveal when the pointer selects another prompt", async () => {
    const items = navigationItems(4);
    const fixture = transcript(items);
    fixture.rows[0].remove();
    let pending!: { signal: AbortSignal; finish: () => void };
    const reveal = (_item: ThreadNavigationItem, signal: AbortSignal) => new Promise<void>(finish => { pending = { signal, finish }; });
    render(<ThreadNavigation getScrollElement={fixture.getScrollElement} items={items} reducedMotion={false} onBeforeScroll={() => {}} onRevealItem={reveal} />);
    flushFrames();
    fireEvent.keyDown(fixture.scroll, { key: "ArrowDown", altKey: true });
    expect(pending.signal.aborted).toBe(false);
    fireEvent.click(marker(items[1].id));
    expect(pending.signal.aborted).toBe(true);
    expect(fixture.rows[1].scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "start", behavior: "smooth" });
    await act(async () => { fixture.content.append(fixture.rows[0]); pending.finish(); });
    expect(fixture.rows[0].scrollIntoView).not.toHaveBeenCalled();
  });

  it("retires an in-flight reveal when its conversation owner changes", async () => {
    const items = navigationItems(4);
    const original = transcript(items);
    original.rows[0].remove();
    let pending!: { signal: AbortSignal; finish: () => void };
    const reveal = (_item: ThreadNavigationItem, signal: AbortSignal) => new Promise<void>(finish => { pending = { signal, finish }; });
    const view = render(<ThreadNavigation key="original" getScrollElement={original.getScrollElement} items={items} reducedMotion={false} onBeforeScroll={() => {}} onRevealItem={reveal} />);
    flushFrames();
    fireEvent.click(marker(items[0].id));
    const incomingItems = navigationItems(4, "incoming");
    const incoming = transcript(incomingItems);
    view.rerender(<ThreadNavigation key="incoming" getScrollElement={incoming.getScrollElement} items={incomingItems} reducedMotion={false} onBeforeScroll={() => {}} onRevealItem={async () => {}} />);
    flushFrames();
    expect(pending.signal.aborted).toBe(true);
    await act(async () => { original.content.append(original.rows[0]); pending.finish(); });
    expect(original.rows[0].scrollIntoView).not.toHaveBeenCalled();
    fireEvent.click(marker(incomingItems[0].id));
    expect(incoming.rows[0].scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "start", behavior: "smooth" });
  });

  it("W11UI-01: opens the Topic Rail, toggles bookmarks via onBookmarkChange, and filters bookmarked turns", () => {
    const onBookmarkChange = vi.fn();
    const items: ThreadNavigationItem[] = [
      { id: "u0", turnKey: "t0", isLoaded: true, isHeartbeat: false, bookmarkId: "u0", isBookmarked: true,
        getLabel: () => "Build authentication flow", getPreview: () => ({ response: "Added OAuth", outputs: [] }) },
      { id: "u1", turnKey: "t1", isLoaded: true, isHeartbeat: false, bookmarkId: "u1", isBookmarked: false,
        getLabel: () => "Fix test coverage", getPreview: () => ({ response: "Added vitest", outputs: [] }) },
      { id: "u2", turnKey: "t2", isLoaded: true, isHeartbeat: false, bookmarkId: "u2", isBookmarked: false,
        getLabel: () => "Optimize git diff rendering", getPreview: () => ({ response: "Batched updates", outputs: [] }) },
      { id: "u3", turnKey: "t3", isLoaded: true, isHeartbeat: false, bookmarkId: "u3", isBookmarked: false,
        getLabel: () => "Deploy desktop package", getPreview: () => ({ response: "Built app", outputs: [] }) },
    ];
    const fixture = transcript(items);
    render(
      <ThreadNavigation
        getScrollElement={fixture.getScrollElement}
        items={items}
        reducedMotion={false}
        onBeforeScroll={() => {}}
        onRevealItem={async () => {}}
        onBookmarkChange={onBookmarkChange}
        hasPartialCoverage
      />,
    );
    flushFrames();

    fireEvent.click(screen.getByTestId("thread-topic-rail-trigger"));
    const rail = screen.getByTestId("thread-topic-rail");
    expect(rail.textContent).toContain("Build authentication flow");
    expect(rail.textContent).toContain("仅涵盖当前已加载回合");

    // Toggle bookmark on u1
    const bookmarkBtn = rail.querySelectorAll<HTMLButtonElement>(".thread-topic-rail-bookmark-btn")[1];
    fireEvent.click(bookmarkBtn);
    expect(onBookmarkChange).toHaveBeenCalledWith(items[1], true);

    // Filter to bookmarked turns only -> only u0 remains visible in the turn list
    fireEvent.click(screen.getByTestId("thread-bookmark-filter-toggle"));
    const filteredList = rail.querySelector(".thread-topic-rail-items")!;
    expect(filteredList.textContent).toContain("Build authentication flow");
    expect(filteredList.textContent).not.toContain("Fix test coverage");
  });

  it("W10FW2-10 (W11UI-01): anchors Topic Rail inside chat pane (no body portal), keeps >8 topics, and supports 1-3 turn bookmark trigger", () => {
    const onBookmarkChange = vi.fn();
    const shortItems: ThreadNavigationItem[] = [
      { id: "s0", turnKey: "t0", isLoaded: true, isHeartbeat: false, bookmarkId: "s0", isBookmarked: false,
        getLabel: () => "Short turn topic", getPreview: () => ({ response: "Done", outputs: [] }) },
      { id: "s1", turnKey: "t1", isLoaded: true, isHeartbeat: false, bookmarkId: "s1", isBookmarked: true,
        getLabel: () => "Second turn topic", getPreview: () => ({ response: "Ok", outputs: [] }) },
    ];
    const shortFixture = transcript(shortItems);
    const shortView = render(
      <ThreadNavigation
        getScrollElement={shortFixture.getScrollElement}
        items={shortItems}
        reducedMotion={false}
        onBeforeScroll={() => {}}
        onRevealItem={async () => {}}
        onBookmarkChange={onBookmarkChange}
      />,
    );
    flushFrames();
    expect(screen.queryByRole("navigation")).toBeNull();
    const shortTrigger = screen.getByTestId("thread-topic-rail-trigger");
    fireEvent.click(shortTrigger);
    const shortPanel = screen.getByTestId("thread-topic-rail");
    expect(shortPanel.parentElement).not.toBe(document.body);
    expect(shortPanel.closest(".thread-navigation-rail")).toBeTruthy();
    shortView.unmount();

    const topics = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta", "iota", "kappa"];
    const manyItems: ThreadNavigationItem[] = topics.map((word, index) => ({
      id: `m${index}`,
      turnKey: `mt${index}`,
      isLoaded: true,
      isHeartbeat: false,
      bookmarkId: `m${index}`,
      isBookmarked: false,
      getLabel: () => `${word}module task`,
      getPreview: () => ({ response: "ok", outputs: [] }),
    }));
    const manyFixture = transcript(manyItems);
    const manyView = render(
      <ThreadNavigation
        getScrollElement={manyFixture.getScrollElement}
        items={manyItems}
        reducedMotion={false}
        onBeforeScroll={() => {}}
        onRevealItem={async () => {}}
        onBookmarkChange={onBookmarkChange}
      />,
    );
    flushFrames();
    fireEvent.click(screen.getByTestId("thread-topic-rail-trigger"));
    const manyPanel = screen.getByTestId("thread-topic-rail");
    expect(manyPanel.parentElement).not.toBe(document.body);
    expect(manyPanel.closest(".thread-navigation-rail")).toBeTruthy();
    expect(manyPanel.querySelectorAll(".thread-topic-rail-chip").length).toBeGreaterThanOrEqual(10);
    manyView.unmount();
  });

  it("W5FE1-05: guards Alt+ArrowUp/Down inside Monaco/ProseMirror/open modals & menus, and waits via rAF after onRevealItem", async () => {
    const items = navigationItems(4);
    const fixture = transcript(items);
    fixture.rows[0].remove();
    const reveal = vi.fn(async () => {
      // Simulate React committing the revealed node on a subsequent frame instead of synchronously
    });
    render(<ThreadNavigation getScrollElement={fixture.getScrollElement} items={items} reducedMotion={false} onBeforeScroll={() => {}} onRevealItem={reveal} />);
    flushFrames();

    // 1. Inside Monaco editor: Alt+ArrowDown must NOT be intercepted
    const monaco = document.createElement("div");
    monaco.className = "monaco-editor";
    const monacoInput = document.createElement("textarea");
    monaco.append(monacoInput);
    document.body.append(monaco);
    expect(fireEvent.keyDown(monacoInput, { key: "ArrowDown", altKey: true })).toBe(true);
    for (const row of fixture.rows) expect(row.scrollIntoView).not.toHaveBeenCalled();
    monaco.remove();

    // 2. When a menu or modal dialog is open: Alt+ArrowDown must NOT be intercepted
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    expect(fireEvent.keyDown(fixture.scroll, { key: "ArrowDown", altKey: true })).toBe(true);
    for (const row of fixture.rows) expect(row.scrollIntoView).not.toHaveBeenCalled();
    dialog.remove();

    // 3. Deferred DOM mount after onRevealItem is waited via rAF and scrolled
    fireEvent.click(marker(items[0].id));
    await act(async () => { await Promise.resolve(); });
    expect(reveal).toHaveBeenCalledOnce();
    expect(fixture.rows[0].scrollIntoView).not.toHaveBeenCalled();
    fixture.content.append(fixture.rows[0]);
    flushFrames();
    await act(async () => { await Promise.resolve(); });
    expect(fixture.rows[0].scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "start", behavior: "instant" });
  });
});
