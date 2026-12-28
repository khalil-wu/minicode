/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UserMessageCell } from "./UserMessageCell";
import { TranscriptSearchContext } from "../TranscriptSearchContext";
import { useAppStore } from "../../stores";

const fixture = vi.hoisted(() => {
  const resize: { callback: ResizeObserverCallback; targets: Set<Element> }[] = [];
  const intersection: { callback: IntersectionObserverCallback; targets: Set<Element>; root?: Element | Document | null }[] = [];
  class Resize {
    record: typeof resize[number];
    constructor(callback: ResizeObserverCallback) { this.record = { callback, targets: new Set() }; resize.push(this.record); }
    observe(target: Element) { this.record.targets.add(target); }
    unobserve(target: Element) { this.record.targets.delete(target); }
    disconnect() { this.record.targets.clear(); }
  }
  class Intersection {
    record: typeof intersection[number];
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.record = { callback, targets: new Set(), root: options?.root }; intersection.push(this.record);
    }
    observe(target: Element) { this.record.targets.add(target); }
    unobserve(target: Element) { this.record.targets.delete(target); }
    disconnect() { this.record.targets.clear(); }
  }
  return { Resize, Intersection, resize, intersection, send: vi.fn(() => true), copy: vi.fn(async () => {}), width: 280, height: 60 };
});

vi.mock("../../hooks/useWebSocket", () => ({ getWebSocket: () => ({ send: fixture.send, sessionId: "source-test" }) }));
vi.mock("../../protocol/ws-outbox", async load => ({
  ...await load<typeof import("../../protocol/ws-outbox")>(), sendClientCommand: fixture.send,
}));

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", fixture.Resize);
  vi.stubGlobal("IntersectionObserver", fixture.Intersection);
  fixture.resize.length = 0; fixture.intersection.length = 0;
  fixture.width = 280; fixture.height = 60; fixture.send.mockClear(); fixture.copy.mockClear();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: fixture.copy } });
  useAppStore.setState({ conversationId: "receiver", conversations: [], conversationMessages: {}, sideChats: {},
    messages: [], isStreaming: false, isConnected: true, pendingConversationSwitchId: null, workingDirectory: "C:/receiver",
    draft: "keep the receiver's draft", attachments: [], retainedComposerInputs: {} });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function () {
    return this.hasAttribute("data-user-message-measurement") ? fixture.width : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function () {
    return this.hasAttribute("data-user-message-measurement") ? fixture.height : 0;
  });
  const computed = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation(element => element.hasAttribute("data-user-message-measurement")
    ? { ...computed(element), fontSize: "14px", lineHeight: "20px" } as CSSStyleDeclaration : computed(element));
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const cell = (content: string) => ({ kind: "user_message" as const, id: "attributed-user", content, createdAt: 1,
  messageSource: { kind: "codex_delegation" as const, sourceThreadId: "source-chat" } });

function resizeMeasurement(element: Element, width: number, height: number) {
  fixture.width = width; fixture.height = height;
  act(() => {
    for (const observer of fixture.resize) if (observer.targets.has(element)) {
      observer.callback([{ target: element, contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver);
    }
  });
}

describe("another chat's attributed user message", () => {
  it("requests the real source chat without changing the confirmed owner or receiver draft", () => {
    const attachment = { id: "draft-note", name: "notes.txt", type: "text/plain", size: 1, status: "ready" as const };
    useAppStore.setState({ attachments: [attachment] });
    const view = render(<UserMessageCell cell={cell("source input")} conversationId="receiver" workspaceRoot="C:/receiver" />);
    const source = screen.getByRole("button", { name: "由 MiniCode 从另一个聊天发送" });
    expect(source.getAttribute("data-source-thread-id")).toBe("source-chat");
    expect(source.querySelector("img")?.getAttribute("src")).toMatch(/favicon\.svg$/);
    expect(source.nextElementSibling).toBe(view.container.querySelector(".user-cell-text-group"));
    fireEvent.click(source);
    expect(fixture.send).toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.switch", conversation_id: "source-chat" }));
    expect(useAppStore.getState()).toMatchObject({ conversationId: "receiver", pendingConversationSwitchId: "source-chat",
      draft: "keep the receiver's draft", attachments: [attachment] });
  });

  it("measures the two-line boundary again after resize and preserves rich text", () => {
    fixture.height = 40;
    const view = render(<UserMessageCell cell={cell("第一行\n**第二行**\n第三行")} conversationId="receiver" workspaceRoot="C:/receiver" />);
    const measurement = view.container.querySelector("[data-user-message-measurement]")!;
    expect(view.container.querySelector("strong")?.textContent).toBe("第二行");
    expect(screen.queryByRole("button", { name: "显示更多" })).toBeNull();
    resizeMeasurement(measurement, 280, 42);
    const content = view.container.querySelector<HTMLElement>(".user-cell-delegation-content")!;
    expect(content.dataset.collapsed).toBe("true"); expect(content.style.maxHeight).toBe("2lh");
    expect(content.classList.contains("user-cell-content-collapsed")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "显示更多" }));
    expect(content.dataset.collapsed).toBe("false"); expect(content.style.maxHeight).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "显示更少" }));
    resizeMeasurement(measurement, 0, 100);
    expect(screen.queryByRole("button", { name: "显示更多" })).toBeNull();
    resizeMeasurement(measurement, 280, 60);
    expect(screen.getByRole("button", { name: "显示更多" }).getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps clipped links out of keyboard navigation until they are visible or expanded", () => {
    const view = render(<UserMessageCell cell={cell("first\nsecond\n[website](https://example.com) and [file](src/main.ts:13)")}
      conversationId="receiver" workspaceRoot="C:/receiver" />);
    const clipped = view.container.querySelector(".user-cell-delegation-content")!;
    const website = clipped.querySelector("a[href]")!;
    const file = clipped.querySelector('[data-file-reference][role="button"]')!;
    const observer = fixture.intersection.find(item => item.root === clipped)!;
    expect(website.hasAttribute("inert")).toBe(true); expect(file.hasAttribute("inert")).toBe(true);
    act(() => observer.callback([
      { target: website, isIntersecting: true, intersectionRatio: .5 },
      { target: file, isIntersecting: true, intersectionRatio: .5 },
    ] as IntersectionObserverEntry[], {} as IntersectionObserver));
    expect(website.hasAttribute("inert")).toBe(false); expect(file.hasAttribute("inert")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "显示更多" }));
    expect(website.hasAttribute("inert")).toBe(false); expect(file.hasAttribute("inert")).toBe(false);
    expect(file.getAttribute("aria-hidden")).toBeNull();
  });

  it("copies the whole input and retains the user's disclosure choice through transcript search", async () => {
    const text = `start\n${"long attributed input ".repeat(70)}ACTUAL-END`;
    const element = (search: boolean, content = text) => <TranscriptSearchContext.Provider value={search}>
      <UserMessageCell cell={cell(content)} conversationId="receiver" workspaceRoot="C:/receiver" />
    </TranscriptSearchContext.Provider>;
    const view = render(element(false));
    expect(view.container.textContent).not.toContain("ACTUAL-END");
    fireEvent.click(screen.getByRole("button", { name: "复制消息" }));
    expect(fixture.copy).toHaveBeenCalledExactlyOnceWith(text);
    await act(async () => {});
    view.rerender(element(true));
    expect(view.container.textContent).toContain("ACTUAL-END");
    expect(screen.queryByRole("button", { name: "显示更少" })).toBeNull();
    view.rerender(element(false));
    expect(view.container.textContent).not.toContain("ACTUAL-END");
    fireEvent.click(screen.getByRole("button", { name: "显示更多" }));
    view.rerender(element(true)); view.rerender(element(false));
    expect(view.container.textContent).toContain("ACTUAL-END");
    expect(screen.getByRole("button", { name: "显示更少" }).getAttribute("aria-expanded")).toBe("true");
    view.rerender(element(false, `${text} changed`));
    expect(view.container.textContent).not.toContain("ACTUAL-END");
  });
});
