// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatPane } from "./ChatPane";
import { useAppStore } from "../stores";

vi.mock("./MessageList", () => ({ MessageList: () => <p>owned transcript</p> }));
vi.mock("../composer/Composer", () => ({ Composer: () => <textarea data-composer-input /> }));
vi.mock("./ChatContextCard", () => ({ ChatContextCard: () => null }));
vi.mock("./TurnChangeSummary", () => ({ TurnChangeSummary: () => null }));
const initial = useAppStore.getState();
beforeEach(() => {
  useAppStore.setState({ ...initial, conversationId: "A", pendingConversationSwitchId: null,
    appMode: "chat", conversationHydration: {} }, true);
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("chat search owner", () => {
  it("closes the previous search on a canonical owner change without an optimistic switch", async () => {
    render(<ChatPane />);
    act(() => window.dispatchEvent(new Event("chat:request-search")));
    expect(await screen.findByRole("search")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("搜索对话内容"), { target: { value: "owned" } });
    expect(document.querySelectorAll("mark[data-search-match]")).toHaveLength(1);
    act(() => useAppStore.setState({ conversationId: "B" }));
    expect(screen.queryByRole("search")).toBeNull();
    expect(document.querySelectorAll("mark[data-search-match]")).toHaveLength(0);
    expect(window.getSelection()?.toString()).toBe("");
    act(() => window.dispatchEvent(new Event("chat:request-search")));
    expect(await screen.findByLabelText("搜索对话内容")).toHaveProperty("value", "");
  });

  it("leaves the editor's find shortcut available while the editor panel owns focus", () => {
    useAppStore.setState({ appMode: "code", panelSlots: [{ id: "editor", kind: "editor", focused: true }] });
    render(<ChatPane />);
    fireEvent.keyDown(document, { key: "f", ctrlKey: true });
    expect(screen.queryByRole("search")).toBeNull();
  });

  it("publishes the floating composer region height onto workbench-stage for expanded right panels and clears it when collapsed", () => {
    let regionHeight = 148;
    let observerCallback: ResizeObserverCallback | null = null;
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: ResizeObserverCallback) { observerCallback = cb; }
      observe() {}
      disconnect() {}
    });
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList?.contains("chat-pane-composer-region")) {
        return { x: 0, y: 0, top: 600 - regionHeight, left: 0, right: 540, bottom: 600, width: 540, height: regionHeight, toJSON: () => ({}) } as DOMRect;
      }
      return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) } as DOMRect;
    });
    try {
      useAppStore.setState({ rightPanelOpen: true, rightPanelExpanded: true });
      const view = render(<div className="workbench-stage"><ChatPane /></div>);
      const stage = view.container.querySelector(".workbench-stage") as HTMLElement;
      expect(stage.style.getPropertyValue("--right-panel-composer-overlay-height")).toBe("148px");

      regionHeight = 212;
      act(() => { observerCallback?.([] as never, {} as ResizeObserver); });
      expect(stage.style.getPropertyValue("--right-panel-composer-overlay-height")).toBe("212px");

      act(() => { useAppStore.setState({ rightPanelExpanded: false }); });
      expect(stage.style.getPropertyValue("--right-panel-composer-overlay-height")).toBe("");
    } finally {
      rectSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
