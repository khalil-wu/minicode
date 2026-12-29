/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import type { ChatMessage } from "../stores/types";
import { MessageList } from "./MessageList";
import { ComposerTextarea } from "../composer/ComposerTextarea";
import { releaseConversationReadingState } from "./transcript-reading-state";

const owner = "conv-navigation-a";
const otherOwner = "conv-navigation-b";
const scrollSelector = '[data-testid="message-list-scroll"]';
const NativeAbortController = globalThis.AbortController;
const bounds = (left: number, top: number, width: number, height: number) => ({
  x: left, y: top, left, top, width, height, right: left + width, bottom: top + height, toJSON() {},
}) as DOMRect;

function transcript(count: number, prefix = "history-a"): ChatMessage[] {
  return Array.from({ length: count }, (_, index) => [
    { id: `${prefix}-user-${index}`, role: "user" as const, content: `${prefix} question ${index}`, artifacts: [], timestamp: index * 2 },
    { id: `${prefix}-assistant-${index}`, role: "assistant" as const, content: `${prefix} answer ${index}`, artifacts: [], timestamp: index * 2 + 1,
      blocks: [{ type: "text" as const, itemId: `${prefix}-final-${index}`, content: `${prefix} answer ${index}`, source: "model_final", status: "completed" as const, isStreaming: false }] },
  ]).flat();
}

function marker(id: string): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(`[data-thread-user-message-navigation-item-id="${id}"]`);
}

describe("MessageList navigation reveal and follow chain", () => {
  const geometry = { height: 11800 };
  const placements: ScrollToOptions[] = [];
  const jumps: { id: string | undefined; options: boolean | ScrollIntoViewOptions | undefined }[] = [];
  const controllers: AbortController[] = [];
  let scrollToDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    geometry.height = 11800;
    placements.length = 0;
    jumps.length = 0;
    controllers.length = 0;
    releaseConversationReadingState(owner);
    releaseConversationReadingState(otherOwner);
    useAppStore.setState({
      conversationId: owner, activeConversationDraftId: null,
      conversations: [{ id: owner, title: "Navigation A", updatedAt: "" }, { id: otherOwner, title: "Navigation B", updatedAt: "" }],
      messages: transcript(50), isStreaming: false, reducedMotion: true, appMode: "chat", workingDirectory: "/workspace",
      pendingConversationSwitchId: null, pendingConversationCreateId: null, messageRevealTarget: null,
      conversationHydration: {}, conversationHistoryPages: {}, preparingComposerMessages: {}, retainedComposerInputs: {}, turnDiffs: {},
      composerDraftsReady: true, draft: "", attachments: [],
    });

    // JSDOM supplies no layout. Keep the real virtualizer and expose the
    // viewport and measured row geometry it would receive from the browser.
    const originalRect = Element.prototype.getBoundingClientRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const scroll = this.matches(scrollSelector) ? this as HTMLElement : this.closest<HTMLElement>(scrollSelector);
      if (this.matches(scrollSelector)) return bounds(0, 0, 1000, 400);
      if (this.hasAttribute("data-thread-user-message-navigation-content")) return bounds(64, -(scroll?.scrollTop ?? 0), 872, geometry.height);
      if (this.getAttribute("data-testid") === "virtual-turn-list") return bounds(64, -(scroll?.scrollTop ?? 0), 872, Number.parseFloat((this as HTMLElement).style.height));
      const prompt = this.matches("[data-user-message-bubble], .user-cell-attachment-image");
      const messageId = prompt ? this.closest("[data-message-id]")?.getAttribute("data-message-id") : this.getAttribute("data-message-id");
      const rowIndex = this.hasAttribute("data-index") ? Number(this.getAttribute("data-index")) : messageId?.match(/-user-(\d+)$/)?.[1];
      if (rowIndex !== undefined) return bounds(64, Number(rowIndex) * 228 + (prompt ? 8 : 0) - (scroll?.scrollTop ?? 0), 872, prompt ? 70 : 220);
      return originalRect.call(this);
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.matches(scrollSelector) ? 1000 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.matches(scrollSelector) ? 400 : this.hasAttribute("data-index") ? 220 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.matches(scrollSelector) ? 400 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.matches(scrollSelector) ? geometry.height : 0;
    });
    scrollToDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: function (this: HTMLElement, options: ScrollToOptions) {
      if (this.matches(scrollSelector)) placements.push(options);
      if (options.top !== undefined) this.scrollTop = options.top;
      this.dispatchEvent(new Event("scroll"));
    } });
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element, options?: boolean | ScrollIntoViewOptions) {
      jumps.push({ id: (this as HTMLElement).dataset.messageId, options });
      const scroll = this.closest<HTMLElement>(scrollSelector);
      if (scroll) {
        scroll.scrollTop += this.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
        scroll.dispatchEvent(new Event("scroll"));
      }
    });
    vi.stubGlobal("AbortController", class extends NativeAbortController {
      constructor() { super(); controllers.push(this); }
    });
  });

  afterEach(() => {
    cleanup();
    releaseConversationReadingState(owner);
    releaseConversationReadingState(otherOwner);
    if (scrollToDescriptor) Object.defineProperty(HTMLElement.prototype, "scrollTo", scrollToDescriptor);
    else delete (HTMLElement.prototype as Partial<HTMLElement>).scrollTo;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useAppStore.setState({ conversationId: null, conversations: [], messages: [], isStreaming: false, turnDiffs: {}, workingDirectory: "" });
  });

  const appendReplyDelta = (text: string, height: number) => {
    geometry.height = height;
    act(() => useAppStore.setState(state => ({ isStreaming: true, messages: state.messages.map((message, index) => index === state.messages.length - 1
      ? { ...message, content: message.content + text, isStreaming: true,
        blocks: [...message.blocks!, { type: "text", itemId: `delta-${text}`, content: text, source: "model_final", status: "partial", isStreaming: true }] }
      : message) })));
  };
  const nextFrame = () => act(async () => {
    await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)));
  });

  it("keeps the keyboard subscription through assistant deltas and opens the latest completed preview", async () => {
    render(<MessageList />);
    await screen.findByRole("navigation");
    const last = marker("history-a-user-49")!;
    const registrations = vi.spyOn(document, "addEventListener");
    appendReplyDelta(" live", 12000);
    await nextFrame();
    act(() => useAppStore.getState().appendAgentMessageDelta("history-a-final-49", " data", owner, "history-a-assistant-49", "model_final"));
    await nextFrame();
    const next = transcript(50);
    const reply = next.at(-1)!;
    reply.content = "new completed answer";
    reply.blocks = [{ type: "text", itemId: "history-a-final-49", content: reply.content, source: "model_final", status: "completed", isStreaming: false }];
    act(() => useAppStore.setState(state => ({ messages: [...state.messages.slice(0, -1), reply], isStreaming: false })));
    await nextFrame();
    expect(registrations.mock.calls.filter(([event]) => event === "keydown")).toHaveLength(0);
    expect(marker("history-a-user-49")).toBe(last);
    fireEvent.focus(last);
    expect(within(await screen.findByRole("dialog")).getByText("new completed answer")).toBeTruthy();
  });

  it("reveals an earlier loaded user through the full-history virtualizer before jumping", async () => {
    const errors = vi.spyOn(console, "error");
    const view = render(<MessageList />);
    await screen.findByRole("navigation");
    expect(view.container.querySelector('[data-message-id="history-a-user-0"]')).toBeNull();
    fireEvent.click(marker("history-a-user-0")!);
    const message = await within(screen.getByTestId("message-list-scroll")).findByText("history-a question 0", {}, { timeout: 4000 });
    await waitFor(() => expect(jumps).toContainEqual({ id: "history-a-user-0", options: { block: "start", behavior: "instant" } }));
    expect(screen.getByTestId("virtual-turn-list").contains(message)).toBe(true);
    expect(view.container.querySelectorAll(".chat-turn").length).toBeLessThan(50);
    expect(screen.getByText("history-a answer 49")).toBeTruthy();
    expect(screen.getByTestId("message-list-scroll").scrollTop).toBe(0);
    expect(errors.mock.calls.flat().join(" ")).not.toContain("flushSync was called from inside a lifecycle method");
  });

  function observeRowSizes() {
    const sizes = new Map<Element, (height: number) => void>();
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(element: Element) {
        if (!element.hasAttribute("data-index")) return;
        sizes.set(element, height => this.callback([{
          target: element, borderBoxSize: [{ blockSize: height, inlineSize: 872 }],
        } as unknown as ResizeObserverEntry], this));
      }
      unobserve(element: Element) { sizes.delete(element); }
      disconnect() { sizes.clear(); }
    });
    return sizes;
  }

  it("continues following a live reply when measurements above the viewport arrive after the initial snap", async () => {
    const sizes = observeRowSizes();
    render(<MessageList />);
    await screen.findByRole("navigation");
    const scroll = screen.getByTestId("message-list-scroll");
    await waitFor(() => expect(scroll.scrollTop).toBe(geometry.height));
    await nextFrame();
    const row = scroll.querySelector<HTMLElement>('[data-index]')!;
    expect(sizes.has(row)).toBe(true);
    // The virtualizer can write an offset before the observer of the whole
    // transcript sees its new height. This is not a user scroll upstream.
    geometry.height += 1200;
    Object.defineProperty(row, "offsetHeight", { configurable: true, value: 293 });
    act(() => sizes.get(row)!(293));
    await nextFrame();
    appendReplyDelta(" after resize", 13300);
    await waitFor(() => expect(scroll.scrollTop).toBe(geometry.height));
  });

  it("waits for the virtualizer to commit a late prompt measurement before releasing its destination", async () => {
    const sizes = observeRowSizes();
    render(<MessageList />);
    await screen.findByRole("navigation");
    const scroll = screen.getByTestId("message-list-scroll");
    fireEvent.click(marker("history-a-user-6")!);
    await act(async () => { await Promise.resolve(); });
    const previous = scroll.querySelector<HTMLElement>('[data-index="5"]')!;
    expect(sizes.has(previous)).toBe(true);
    // The preceding question arrives after the reply's first paint, while the
    // virtualizer still uses the old row height for the target's transform.
    Object.defineProperty(previous, "offsetHeight", { configurable: true, value: 293 });
    appendReplyDelta(" during measurement", 11873);
    const prompt = await waitFor(() => {
      const row = scroll.querySelector<HTMLElement>('[data-message-id="history-a-user-6"]');
      expect(row).not.toBeNull();
      return row!;
    });
    for (let frame = 0; frame < 4; frame++) await nextFrame();
    expect(jumps).toEqual([]);
    prompt.getBoundingClientRect = () => bounds(64, 6 * 228 + 73 - scroll.scrollTop, 872, 220);
    act(() => sizes.get(previous)!(293));
    await waitFor(() => expect(jumps).toEqual([{ id: "history-a-user-6", options: { block: "start", behavior: "instant" } }]));
    await nextFrame();
    expect(scroll.scrollTop).toBe(6 * 228 + 73);
    expect(scroll.textContent).toContain("during measurement");
  });

  it("places only the newest virtual destination and waits for measured rows through live deltas", async () => {
    render(<MessageList />);
    await screen.findByRole("navigation");
    const scroll = screen.getByTestId("message-list-scroll");
    placements.length = 0;
    fireEvent.click(marker("history-a-user-0")!);
    const first = controllers.at(-1)!;
    fireEvent.click(marker("history-a-user-20")!);
    expect(first.signal.aborted).toBe(true);
    expect(placements).toEqual([]);
    await act(async () => { await Promise.resolve(); });
    expect(placements).toEqual([{ top: 20 * 228 - 10, behavior: "instant" }]);
    expect(jumps).toEqual([]);
    appendReplyDelta(" while revealing", 12000);
    // Late row measurements can move the viewport before the final alignment.
    scroll.scrollTop += 144;
    fireEvent.scroll(scroll);
    await waitFor(() => expect(jumps).toEqual([{ id: "history-a-user-20", options: { block: "start", behavior: "instant" } }]));
    await nextFrame();
    expect(placements).toHaveLength(1);
    expect(scroll.scrollTop).toBe(20 * 228);
    expect(scroll.textContent).toContain("while revealing");
  });

  it.each(["wheel", "pointer", "End"])("cancels a queued virtual jump on %s instead of overriding the user", async input => {
    render(<MessageList />);
    await screen.findByRole("navigation");
    const scroll = screen.getByTestId("message-list-scroll");
    fireEvent.click(marker("history-a-user-0")!);
    const request = controllers.at(-1)!;
    await act(async () => { await Promise.resolve(); });
    if (input === "End") {
      scroll.focus();
      fireEvent.keyDown(scroll, { key: "End" });
    } else {
      if (input === "wheel") fireEvent.wheel(scroll, { deltaY: 120 });
      else fireEvent.pointerDown(scroll);
      scroll.scrollTop = 320;
      fireEvent.scroll(scroll);
    }
    expect(request.signal.aborted).toBe(true);
    await nextFrame();
    await nextFrame();
    expect(jumps).toEqual([]);
    expect(scroll.scrollTop).toBe(input === "End" ? geometry.height : 320);
  });

  it("reveals the preceding history gap through Alt navigation before the virtualizer mounts it", async () => {
    const view = render(<MessageList />);
    await screen.findByRole("navigation");
    expect(view.container.querySelector('[data-message-id="history-a-user-0"]')).toBeNull();
    const scroll = screen.getByTestId("message-list-scroll");
    act(() => {
      scroll.scrollTop = 0;
      fireEvent.keyDown(scroll, { key: "ArrowDown", altKey: true });
    });
    const message = await within(scroll).findByText("history-a question 0", {}, { timeout: 4000 });
    await waitFor(() => expect(jumps).toContainEqual({ id: "history-a-user-0", options: { block: "start", behavior: "instant" } }));
    expect(screen.getByTestId("virtual-turn-list").contains(message)).toBe(true);
    expect(view.container.querySelectorAll(".chat-turn").length).toBeLessThan(50);
    expect(scroll.scrollTop).toBe(0);
  });

  it.each([false, true])("lets the actual composer recall history on unmodified ArrowUp while Alt+ArrowUp navigates history and retains draft (rich=%s)", async rich => {
    geometry.height = 1084;
    const draft = "菜单键盘保留内容";
    const attachments = [{ id: "retained-file", name: "notes.txt", type: "text/plain", size: 23, status: "ready" as const }];
    useAppStore.setState({ messages: transcript(4), draft, attachments });
    const change = vi.fn();
    const recall = vi.fn(() => "Earlier prompt");
    const props = { value: draft, rich, onChange: change, onSubmit: vi.fn() };
    const view = render(<><MessageList /><ComposerTextarea {...props} onRecallHistory={recall} /></>);
    await screen.findByRole("navigation");
    const input = screen.getByRole("textbox", { name: "消息输入" });
    input.focus();
    jumps.length = 0;
    change.mockClear();
    expect(fireEvent.keyDown(input, { key: "ArrowUp" })).toBe(false);
    expect(recall).toHaveBeenCalledExactlyOnceWith("up");
    expect(change).toHaveBeenCalledExactlyOnceWith("Earlier prompt", { start: 14, end: 14 }, undefined);
    expect(jumps).toEqual([]);
    const guardedHistory = vi.fn(() => "Should not recall");
    view.rerender(<><MessageList /><ComposerTextarea {...props} onRecallHistory={guardedHistory} /></>);
    const scroll = screen.getByTestId("message-list-scroll");
    act(() => {
      scroll.scrollTop = 684;
      fireEvent.scroll(scroll);
      // W5FE1-05: Alt+ArrowUp inside an editable composer input must not hijack editing to jump history.
      fireEvent.keyDown(input, { key: "ArrowUp", altKey: true });
    });
    expect(jumps).toEqual([]);
    expect(guardedHistory).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
    // Moving focus out of the editable input lets Alt+ArrowUp navigate transcript history while retaining draft & attachments.
    act(() => {
      input.blur();
      fireEvent.keyDown(scroll, { key: "ArrowUp", altKey: true });
    });
    await waitFor(() => expect(jumps).toContainEqual({ id: "history-a-user-2", options: { block: "start", behavior: "instant" } }));
    expect(guardedHistory).not.toHaveBeenCalled();
    expect(change).toHaveBeenCalledOnce();
    expect(screen.getByRole("textbox", { name: "消息输入" })).toBe(input);
    expect(rich ? input.textContent : (input as HTMLTextAreaElement).value).toBe(draft);
    expect(useAppStore.getState().draft).toBe(draft);
    expect(useAppStore.getState().attachments).toBe(attachments);
  });

  it("cancels a pending history reveal when the active conversation changes", async () => {
    const view = render(<MessageList />);
    await screen.findByRole("navigation");
    let transaction!: AbortController;
    act(() => {
      fireEvent.click(marker("history-a-user-0")!);
      transaction = controllers.at(-1)!;
      geometry.height = 1084;
      useAppStore.setState({ conversationId: otherOwner, messages: transcript(4, "history-b"), isStreaming: false });
    });
    expect(transaction.signal.aborted).toBe(true);
    await waitFor(() => expect(marker("history-b-user-0")).not.toBeNull());
    expect(view.container.querySelector('[data-message-id="history-a-user-0"]')).toBeNull();
    expect(jumps.some(jump => jump.id === "history-a-user-0")).toBe(false);
    fireEvent.click(marker("history-b-user-0")!);
    await waitFor(() => expect(jumps).toContainEqual({ id: "history-b-user-0", options: { block: "start", behavior: "instant" } }));
  });

  it.each(["wheel", "pointer", "keyboard"])("holds navigation reading through reply growth and resumes after %s input", async (input) => {
    geometry.height = 1084;
    useAppStore.setState({ messages: transcript(4) });
    render(<MessageList />);
    await screen.findByRole("navigation");
    const scroll = screen.getByTestId("message-list-scroll");
    fireEvent.click(marker("history-a-user-3")!);
    await waitFor(() => expect(jumps).toContainEqual({ id: "history-a-user-3", options: { block: "start", behavior: "instant" } }));
    expect(scroll.scrollTop).toBe(684);
    appendReplyDelta("first delta", 1400);
    await waitFor(() => expect(scroll.textContent).toContain("first delta"));
    await nextFrame();
    expect(scroll.scrollTop).toBe(684);
    scroll.scrollTop = 1000;
    if (input === "wheel") fireEvent.wheel(scroll, { deltaY: 120 });
    else if (input === "pointer") fireEvent.pointerDown(scroll);
    else fireEvent.keyDown(scroll, { key: "ArrowDown" });
    fireEvent.scroll(scroll);
    appendReplyDelta("second delta", 1800);
    await waitFor(() => expect(scroll.scrollTop).toBe(1800));
  });

  it("restores following from the return-to-bottom action after a navigation jump", async () => {
    geometry.height = 1084;
    useAppStore.setState({ messages: transcript(4) });
    render(<MessageList />);
    await screen.findByRole("navigation");
    const scroll = screen.getByTestId("message-list-scroll");
    fireEvent.click(marker("history-a-user-0")!);
    await waitFor(() => expect(jumps).toContainEqual({ id: "history-a-user-0", options: { block: "start", behavior: "instant" } }));
    expect(scroll.scrollTop).toBe(0);
    appendReplyDelta("held delta", 1400);
    await nextFrame();
    expect(scroll.scrollTop).toBe(0);
    fireEvent.click(screen.getByTestId("scroll-to-bottom-button"));
    await waitFor(() => expect(scroll.scrollTop).toBe(1400));
    appendReplyDelta("following delta", 1800);
    await waitFor(() => expect(scroll.scrollTop).toBe(1800));
  });
});
