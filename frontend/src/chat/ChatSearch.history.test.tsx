// @vitest-environment jsdom
import { createRef } from "react";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatSearch } from "./ChatSearch";
import { MessageList, type MessageListHandle } from "./MessageList";
import { useAppStore } from "../stores";
import type { ChatMessage } from "../stores/types";
import { ExecCell } from "./cells/ExecCell";
import { CollaborationCell } from "./cells/CollaborationCell";
import { TranscriptSearchContext } from "./TranscriptSearchContext";
import { releaseConversationReadingState } from "./transcript-reading-state";
import * as historyPagination from "./history-pagination";

// Keep windowing/projection/search real; isolate the presentational renderer.
vi.mock("./components/ChatTurn", async () => {
  const { useTranscriptSearch } = await import("./TranscriptSearchContext");
  return {
    ChatTurn: ({ turn }: {
      turn: {
        id: string;
        userCell?: { content: string };
        committedCells?: Array<{ kind?: string; id?: string; error?: string }>;
        finalAnswerCell?: { markdownSource: string };
        activeCell?: { partialMarkdown: string };
      };
    }) => {
      const searching = useTranscriptSearch();
      return (
        <article data-turn={turn.id} data-message-id={turn.id}>
          {turn.userCell?.content}
          {turn.committedCells?.map((cell) =>
            cell.kind === "collaboration" && cell.error ? (
              <details key={cell.id} className="collaboration-delegated-error" open={searching}>
                <summary>process</summary>
                {cell.error}
              </details>
            ) : null,
          )}
          {turn.finalAnswerCell && (
            <div className="assistant-cell-wrap" data-message-id={turn.id}>
              {turn.finalAnswerCell.markdownSource}
            </div>
          )}
          {turn.activeCell?.partialMarkdown}
        </article>
      );
    },
  };
});

const initial = useAppStore.getState();
const pair = (index: number): ChatMessage[] => [
  { id: `user-${index}`, role: "user", content: `question ${index}`, artifacts: [], timestamp: index + 1 },
  { id: `assistant-${index}`, role: "assistant", content: index === 0 ? "historic-exact-needle" : `answer ${index}`,
    artifacts: [], timestamp: index + 1, terminalStatus: "completed", isStreaming: false,
    blocks: [{ type: "text", itemId: `answer-${index}`, source: "model_final", status: "completed", isStreaming: false, content: index === 0 ? "historic-exact-needle" : `answer ${index}` }] },
];
beforeEach(() => {
  releaseConversationReadingState("A");
  releaseConversationReadingState("B");
  useAppStore.setState({ ...initial, reducedMotion: true, messages: Array.from({ length: 60 }, (_, index) => pair(index)).flat(),
    conversationId: "A", conversations: [{ id: "A", title: "search owner", updatedAt: "2026-09-30" }],
    isStreaming: false, conversationHistoryPages: {}, turnDiffs: {}, workingDirectory: "" }, true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: vi.fn() });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function surface(searchActive: boolean) {
  const containerRef = createRef<HTMLDivElement>();
  return <><ChatSearch containerRef={containerRef} onClose={() => {}} />
    <main ref={containerRef}><MessageList searchActive={searchActive} /></main></>;
}

const searchMarks = (root: ParentNode = document) => Array.from(root.querySelectorAll<HTMLElement>("mark[data-search-match]"));
const activeSearchMarks = (root: ParentNode = document) => Array.from(root.querySelectorAll<HTMLElement>("mark[data-search-match][data-active]"));

describe("loaded transcript search", () => {
  it("highlights all matches with marks, toggles active match on navigation, and unwraps cleanly on close", () => {
    const containerRef = createRef<HTMLDivElement>();
    const view = render(<><ChatSearch containerRef={containerRef} onClose={() => {}} />
      <main ref={containerRef}><p>needle first</p><p>needle second</p><p>needle third</p></main></>);
    fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "needle" } });
    expect(view.getByText("1 个结果，共 3 个结果")).toBeTruthy();
    expect(searchMarks(containerRef.current!).length).toBe(3);
    expect(activeSearchMarks(containerRef.current!).map((m) => m.dataset.contentSearchMatchId)).toEqual(["0"]);

    fireEvent(window, new Event("chat:find-next"));
    expect(view.getByText("2 个结果，共 3 个结果")).toBeTruthy();
    expect(activeSearchMarks(containerRef.current!).map((m) => m.dataset.contentSearchMatchId)).toEqual(["1"]);
    expect(activeSearchMarks(containerRef.current!)[0].closest("p")?.textContent).toBe("needle second");

    fireEvent(window, new Event("chat:find-previous"));
    expect(view.getByText("1 个结果，共 3 个结果")).toBeTruthy();
    expect(activeSearchMarks(containerRef.current!).map((m) => m.dataset.contentSearchMatchId)).toEqual(["0"]);

    const containerEl = containerRef.current!;
    view.unmount();
    expect(searchMarks(containerEl).length).toBe(0);
    expect(containerEl.textContent).toBe("needle firstneedle secondneedle third");
    fireEvent(window, new Event("chat:find-next"));
    expect(searchMarks(containerEl).length).toBe(0);
  });
  it("finds a folded command output during search and restores its disclosure preference afterward", async () => {
    const containerRef = createRef<HTMLDivElement>();
    const cell = { kind: "exec" as const, id: "folded-command", command: "build", status: "success" as const, stdoutPreview: ["hidden-error-needle"], stderrPreview: [], collapsed: true, createdAt: 1 };
    const content = (active: boolean) => <><ChatSearch containerRef={containerRef} onClose={() => {}} /><main ref={containerRef}><TranscriptSearchContext.Provider value={active}><ExecCell cell={cell} /></TranscriptSearchContext.Provider></main></>;
    const view = render(content(false));
    expect(view.queryByText("hidden-error-needle")).toBeNull();
    view.rerender(content(true));
    fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "hidden-error-needle" } });
    await waitFor(() => expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy());
    expect(activeSearchMarks(containerRef.current!).map((m) => m.textContent).join("")).toBe("hidden-error-needle");
    view.rerender(content(false));
    expect(view.queryByText("hidden-error-needle")).toBeNull();
  });

  it("hides the scope footer when complete and shows the loaded-history boundary only when paginated", () => {
    const load = vi.spyOn(historyPagination, "loadEarlierConversationMessages").mockResolvedValue(undefined);
    const view = render(surface(true));
    expect(view.container.ownerDocument.querySelector(".chat-search-scope")).toBeNull();
    act(() => {
      useAppStore.setState({ conversationHistoryPages: { A: { beforeMessageId: "old", hasMore: true, loading: false } } });
    });
    expect(view.container.ownerDocument.querySelector(".chat-search-scope")).not.toBeNull();
    expect(view.getByText(/还有更早历史未检索/)).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "载入更早历史继续搜索" }));
    expect(load).toHaveBeenCalledWith("A");
  });
  it("mounts all loaded turns during search and restores virtualization while keeping the active match turn on close", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset?.testid === "message-list-scroll" ? 800 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset?.testid === "message-list-scroll" ? 600 : this.hasAttribute("data-index") ? 220 : 0;
    });
    const containerRef = createRef<HTMLDivElement>();
    const listRef = createRef<MessageListHandle>();
    const renderHarness = (searchActive: boolean) => (
      <>
        <ChatSearch
          containerRef={containerRef}
          onClose={() => { listRef.current?.captureSearchCloseAnchor(); }}
        />
        <main ref={containerRef}>
          <MessageList ref={listRef} searchActive={searchActive} />
        </main>
      </>
    );
    const view = render(renderHarness(true));
    expect(document.querySelector('[data-turn="assistant-0"]')).not.toBeNull();
    expect(document.querySelector('[data-turn="assistant-25"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="virtual-turn-list"]')).toBeNull();
    fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "historic-exact-needle" } });
    await waitFor(() => expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy());
    expect(activeSearchMarks().map((m) => m.textContent).join("")).toBe("historic-exact-needle");

    act(() => listRef.current?.captureSearchCloseAnchor());
    view.rerender(renderHarness(false));

    expect(document.querySelector('[data-testid="virtual-turn-list"]')).not.toBeNull();
    expect(document.querySelector('[data-turn="assistant-0"]')).not.toBeNull();
    expect(document.querySelector('[data-turn="assistant-25"]')).toBeNull();
    expect(view.queryByRole("button", { name: /显示更早的消息/ })).toBeNull();
  });

  it("recomputes the same query after actual streamed DOM text changes", async () => {
    const view = render(surface(true));
    fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "stream-exact-needle" } });
    expect(view.getByText("0 个结果")).toBeTruthy();
    act(() => {
      const messages = useAppStore.getState().messages.slice();
      messages[messages.length - 1] = { ...messages.at(-1)!, content: "stream-exact-needle",
        terminalStatus: undefined, isStreaming: true,
        blocks: [{ type: "text", itemId: "stream-tail", isStreaming: true, content: "stream-exact-needle" }] };
      useAppStore.setState({ messages, isStreaming: true });
    });
    await waitFor(() => expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy());
    expect(activeSearchMarks().map((m) => m.textContent).join("")).toBe("stream-exact-needle");
  });

  it("searches only its transcript ref, not composer or context text", () => {
    const containerRef = createRef<HTMLDivElement>();
    const view = render(<><ChatSearch containerRef={containerRef} onClose={() => {}} />
      <aside>not-a-transcript-needle</aside><main ref={containerRef}><p>actual transcript</p></main></>);
    fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "not-a-transcript-needle" } });
    expect(view.getByText("0 个结果")).toBeTruthy();
    expect(searchMarks(document).length).toBe(0);
  });

  it("uses original Unicode offsets, restores adjacent full-node marks, and clears marks when emptied", () => {
    const containerRef = createRef<HTMLDivElement>();
    const view = render(<><ChatSearch containerRef={containerRef} onClose={() => {}} />
      <main ref={containerRef}><p>İx [literal]</p><p data-testid="adjacent">qq</p></main></>);
    const input = view.getByLabelText("搜索对话内容");
    fireEvent.change(input, { target: { value: "x [literal]" } });
    expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy();
    expect(activeSearchMarks(containerRef.current!).map((m) => m.textContent).join("")).toBe("x [literal]");

    fireEvent.change(input, { target: { value: "q" } });
    expect(view.getByText("1 个结果，共 2 个结果")).toBeTruthy();
    expect(searchMarks(view.getByTestId("adjacent")).length).toBe(2);

    fireEvent.change(input, { target: { value: "" } });
    expect(searchMarks(containerRef.current!).length).toBe(0);
    expect(view.getByTestId("adjacent").textContent).toBe("qq");
    expect((view.getByRole("button", { name: "下一个匹配项" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("matches inline text without joining unrelated paragraphs", () => {
    const containerRef = createRef<HTMLDivElement>();
    const view = render(<><ChatSearch containerRef={containerRef} onClose={() => {}} />
      <main ref={containerRef}><p>join<strong>ed</strong></p><p>cat</p><p>alog</p></main></>);
    const input = view.getByLabelText("搜索对话内容");
    fireEvent.change(input, { target: { value: "joined" } });
    expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy();
    expect(activeSearchMarks(containerRef.current!).map((m) => m.textContent).join("")).toBe("joined");
    fireEvent.change(input, { target: { value: "catalog" } });
    expect(view.getByText("0 个结果")).toBeTruthy();
    expect(searchMarks(containerRef.current!).length).toBe(0);
  });

  it("retains the selected match without scrolling again during a streamed DOM update and preserves manual text selection", async () => {
    const containerRef = createRef<HTMLDivElement>();
    const view = render(<><ChatSearch containerRef={containerRef} onClose={() => {}} />
      <main ref={containerRef}><p>needle first</p><p>needle second</p><p data-tail>stream tail</p><p data-manual>manual anchor text</p></main></>);
    const manualNode = view.container.querySelector("[data-manual]")!.firstChild!;
    const manualRange = document.createRange();
    manualRange.setStart(manualNode, 0);
    manualRange.setEnd(manualNode, 6);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(manualRange);

    fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "needle" } });
    fireEvent.click(view.getByRole("button", { name: "下一个匹配项" }));
    expect(view.getByText("2 个结果，共 2 个结果")).toBeTruthy();
    expect(window.getSelection()?.toString()).toBe("manual");
    expect(activeSearchMarks(containerRef.current!)[0].closest("p")?.textContent).toBe("needle second");

    const scroll = vi.mocked(HTMLElement.prototype.scrollIntoView);
    scroll.mockClear();
    await act(async () => { view.container.querySelector("[data-tail]")!.textContent = "stream tail grew"; });
    await waitFor(() => expect(view.getByText("2 个结果，共 2 个结果")).toBeTruthy());
    expect(activeSearchMarks(containerRef.current!)[0].closest("p")?.textContent).toBe("needle second");
    expect(window.getSelection()?.toString()).toBe("manual");
    expect(scroll).not.toHaveBeenCalled();
    sel.removeAllRanges();
  });

  it("keeps document and shadow matches in displayed order and injects shadow mark stylesheet", async () => {
    const containerRef = createRef<HTMLDivElement>();
    let shadow: ShadowRoot;
    const view = render(<><ChatSearch containerRef={containerRef} onClose={() => {}} />
      <main ref={containerRef}><p>before ordinal</p><div ref={host => {
        if (!host) return;
        shadow = host.attachShadow({ mode: "open" });
        shadow.innerHTML = '<p>inside ordinal</p><p><span>Value</span><span>&nbsp;</span><span>1599</span></p><style>hidden ordinal stylesheet</style>';
      }} /><p>after ordinal</p></main></>);
    const input = view.getByLabelText("搜索对话内容");
    fireEvent.change(input, { target: { value: "ordinal" } });
    expect(view.getByText("1 个结果，共 3 个结果")).toBeTruthy();
    expect(shadow!.getElementById("codex-thread-find-shadow-style")?.textContent).toContain("mark[data-search-match][data-active]");
    expect(activeSearchMarks(containerRef.current!)[0].getRootNode()).toBe(document);
    expect(searchMarks(shadow!).length).toBe(1);

    fireEvent.keyDown(input, { key: "Enter" });
    expect(view.getByText("2 个结果，共 3 个结果")).toBeTruthy();
    expect(activeSearchMarks(shadow!)[0]?.getRootNode()).toBe(shadow!);

    fireEvent.keyDown(input, { key: "Enter" });
    expect(view.getByText("3 个结果，共 3 个结果")).toBeTruthy();
    expect(activeSearchMarks(containerRef.current!)[0].closest("p")?.textContent).toBe("after ordinal");

    fireEvent.change(input, { target: { value: "Value 1599" } });
    expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy();
    const shadowActive = activeSearchMarks(shadow!);
    expect(shadowActive.length).toBe(3);
    expect(shadowActive.map((m) => m.textContent).join("").replaceAll("\u00a0", " ")).toBe("Value 1599");

    fireEvent.change(input, { target: { value: "ordinalafter" } });
    expect(view.getByText("0 个结果")).toBeTruthy();
    expect(searchMarks(containerRef.current!).length + searchMarks(shadow!).length).toBe(0);
  });

  it("recomputes an unchanged query after text changes only inside a mounted shadow root", async () => {
    const containerRef = createRef<HTMLDivElement>();
    let shadow: ShadowRoot;
    const view = render(<><ChatSearch containerRef={containerRef} onClose={() => {}} />
      <main ref={containerRef}><div ref={host => {
        if (!host) return;
        shadow = host.attachShadow({ mode: "open" });
        shadow.innerHTML = '<p>old shadow evidence</p>';
      }} /></main></>);
    const lightDOM = containerRef.current!.innerHTML;
    fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "new-shadow-needle" } });
    expect(view.getByText("0 个结果")).toBeTruthy();
    await act(async () => { shadow!.querySelector("p")!.textContent = "new-shadow-needle"; });
    await waitFor(() => expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy());
    expect(containerRef.current!.innerHTML).toBe(lightDOM);
    expect(activeSearchMarks(shadow!).map((m) => m.textContent).join("")).toBe("new-shadow-needle");
  });

  it("follows app-resolved reducedMotion across on/OS-false, off/OS-true, and system preferences while keeping match state", () => {
    const containerRef = createRef<HTMLDivElement>();
    const matchMediaMock = vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("matchMedia", matchMediaMock);
    const scrolling = vi.mocked(HTMLElement.prototype.scrollIntoView);

    const view = render(<><ChatSearch containerRef={containerRef} onClose={() => {}} />
      <main ref={containerRef}><p>needle alpha</p><p>needle beta</p></main></>);
    const input = view.getByLabelText("搜索对话内容");

    // App "on" overrides OS false -> instant
    act(() => useAppStore.getState().setReducedMotionPreference("on"));
    scrolling.mockClear();
    fireEvent.change(input, { target: { value: "needle" } });
    expect(view.getByText("1 个结果，共 2 个结果")).toBeTruthy();
    expect(activeSearchMarks(containerRef.current!).map((m) => m.textContent).join("")).toBe("needle");
    expect(scrolling).toHaveBeenLastCalledWith({ block: "center", inline: "nearest", behavior: "instant" });

    // App "off" overrides OS true -> smooth
    matchMediaMock.mockReturnValue({ matches: true, addEventListener() {}, removeEventListener() {} });
    act(() => useAppStore.getState().setReducedMotionPreference("off"));
    scrolling.mockClear();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(view.getByText("2 个结果，共 2 个结果")).toBeTruthy();
    expect(scrolling).toHaveBeenLastCalledWith({ block: "center", inline: "nearest", behavior: "smooth" });

    // App "system" follows OS reduced=true -> instant
    act(() => useAppStore.getState().setReducedMotionPreference("system"));
    scrolling.mockClear();
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(view.getByText("1 个结果，共 2 个结果")).toBeTruthy();
    expect(scrolling).toHaveBeenLastCalledWith({ block: "center", inline: "nearest", behavior: "instant" });
    expect(document.activeElement).toBe(input);
  });

  it("reveals closed CollaborationCell error details and native <details> during search and restores them afterward", async () => {
    const containerRef = createRef<HTMLDivElement>();
    const errorCell = {
      kind: "collaboration" as const,
      id: "collab-err",
      action: "delegated" as const,
      status: "failed" as const,
      error: "hidden-collab-needle",
      entries: [{ agentId: "worker-1", agentLabel: "Worker One", agentStartedAt: 1 }],
      collapsed: true,
      createdAt: 1,
    };

    const view = render(
      <TranscriptSearchContext.Provider value={true}>
        <ChatSearch containerRef={containerRef} onClose={() => {}} />
        <main ref={containerRef}>
          <p>outside hidden-collab-needle</p>
          <CollaborationCell cell={errorCell} conversationId="A" />
          <details data-testid="native-detail">
            <summary>原生折叠块</summary>
            <div>native-detail-needle</div>
          </details>
        </main>
      </TranscriptSearchContext.Provider>,
    );

    const collabDetails = view.container.querySelector(".collaboration-delegated-error") as HTMLDetailsElement;
    const nativeDetails = view.getByTestId("native-detail") as HTMLDetailsElement;
    expect(collabDetails.open).toBe(true);
    expect(nativeDetails.open).toBe(false);

    const input = view.getByLabelText("搜索对话内容");
    fireEvent.change(input, { target: { value: "hidden-collab-needle" } });
    expect(view.getByText("1 个结果，共 2 个结果")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(view.getByText("2 个结果，共 2 个结果")).toBeTruthy();
    const activeCollab = activeSearchMarks(collabDetails);
    expect(activeCollab.map((m) => m.textContent).join("")).toBe("hidden-collab-needle");

    // Selecting a hit inside an ordinary closed <details> opens it cleanly, and clearing restores it.
    fireEvent.change(input, { target: { value: "native-detail-needle" } });
    expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy();
    expect(nativeDetails.open).toBe(true);
    expect(activeSearchMarks(nativeDetails).map((m) => m.textContent).join("")).toBe("native-detail-needle");

    fireEvent.change(input, { target: { value: "" } });
    expect(nativeDetails.open).toBe(false);
    expect(searchMarks(containerRef.current!).length).toBe(0);

    // Exiting TranscriptSearchContext restores the pre-search closed preference on CollaborationCell.
    view.rerender(
      <TranscriptSearchContext.Provider value={false}>
        <main ref={containerRef}>
          <CollaborationCell cell={errorCell} conversationId="A" />
        </main>
      </TranscriptSearchContext.Provider>,
    );
    expect(view.container.querySelector<HTMLDetailsElement>(".collaboration-delegated-error")?.open).toBe(false);
  });

  it("FE-CHAT-FIND-CLOSE-READING-POSITION: keeps earliest-turn, collapsed-process, and recent-turn viewport anchor on Escape/close across long/short turns without full-mounting permanently", async () => {
    // Prepare 45 turns (90 messages) with non-uniform long/short turn heights (440/220/620px),
    // a collapsed process <details> block at turn 2 (outside the 40-turn recent window),
    // and an unsent draft to reproduce both out-of-window earliest hits and in-window clamp jumps.
    const richMessages: ChatMessage[] = Array.from({ length: 45 }, (_, index) => {
      const text = index === 0
        ? "HISTORY_TARGET_00 earliest answer"
        : index === 44
          ? "RECENT_TARGET_44 latest answer"
          : `answer body ${index}`;
      return [
        { id: `u-${index}`, role: "user" as const, content: `question ${index}`, artifacts: [], timestamp: index + 1 },
        {
          id: `a-${index}`,
          role: "assistant" as const,
          content: text,
          artifacts: [],
          timestamp: index + 1,
          terminalStatus: "completed" as const,
          isStreaming: false,
          blocks: [
            ...(index === 2
              ? [{
                  type: "tool_call" as const,
                  record: {
                    id: "spawn-2",
                    name: "spawn_agent",
                    args: { name: "worker-2" },
                    status: "failed" as const,
                    startedAt: 2,
                    finishedAt: 3,
                    outputPreview: "COLLAPSED_PROCESS_NEEDLE",
                    delegations: [{ agent_id: "sub-2", name: "worker-2", started_at: 2, status: "failed" as const }],
                  },
                }]
              : []),
            { type: "text" as const, itemId: `ans-${index}`, source: "model_final" as const, status: "completed" as const, isStreaming: false, content: text },
          ],
        },
      ];
    }).flat();

    useAppStore.setState({
      messages: richMessages,
      conversationId: "A",
      conversations: [
        { id: "A", title: "History 45", updatedAt: "2026-11-27" },
        { id: "B", title: "Other owner", updatedAt: "2026-11-27" },
      ],
      conversationMessages: { B: pair(0) },
      draft: "UNSENT_CHAT_FIND_HISTORY",
    });

    const viewportHeight = 600;
    const turnHeight = (turnIndex: number) => (turnIndex === 44 ? 220 : turnIndex % 3 === 0 ? 440 : turnIndex % 3 === 1 ? 220 : 620);
    const turnTopOffset = (turnIndex: number) => {
      let top = 0;
      for (let i = 0; i < turnIndex; i += 1) top += turnHeight(i) + 10;
      return top;
    };
    const turnIndexFromId = (turnId: string | undefined) => {
      const idx = Number((turnId ?? "").replace(/^[au]-/, ""));
      return Number.isFinite(idx) ? idx : 0;
    };
    let scrollElRef: HTMLElement | null = null;
    const totalRenderedHeight = () => {
      if (!scrollElRef) return 0;
      const virtualEl = scrollElRef.querySelector<HTMLElement>('[data-testid="virtual-turn-list"]');
      const turnsInDom = Array.from(scrollElRef.querySelectorAll<HTMLElement>("[data-turn-id]"));
      if (virtualEl) {
        const lastVirtual = turnsInDom.find((el) => el.parentElement === virtualEl);
        const recentHeight = turnsInDom
          .filter((el) => el.parentElement !== virtualEl)
          .reduce((sum, el) => sum + turnHeight(turnIndexFromId(el.dataset.turnId)) + 10, 0);
        const virtualHeight = Number.parseFloat(virtualEl.style.height || "0") || 0;
        if (lastVirtual || recentHeight > 0) return Math.max(virtualHeight + recentHeight, viewportHeight);
      }
      const domHeight = turnsInDom.reduce((sum, el) => sum + turnHeight(turnIndexFromId(el.dataset.turnId)) + 10, 0);
      return Math.max(domHeight, viewportHeight);
    };

    const nativeClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    const nativeScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset?.testid === "message-list-scroll" ? 800 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      if (this.dataset?.testid === "message-list-scroll") return viewportHeight;
      if (this.hasAttribute("data-turn-id")) return turnHeight(turnIndexFromId(this.dataset.turnId));
      return 0;
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        if ((this as HTMLElement).dataset?.testid === "message-list-scroll") return viewportHeight;
        return nativeClientHeight?.get ? nativeClientHeight.get.call(this) : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        if ((this as HTMLElement).dataset?.testid === "message-list-scroll") return totalRenderedHeight();
        return nativeScrollHeight?.get ? nativeScrollHeight.get.call(this) : 0;
      },
    });

    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset?.testid === "message-list-scroll") {
        return { left: 0, top: 0, right: 800, bottom: viewportHeight, width: 800, height: viewportHeight, x: 0, y: 0, toJSON() {} } as DOMRect;
      }
      const scrollTop = scrollElRef?.scrollTop ?? 0;
      const turnHost = this.closest<HTMLElement>("[data-turn-id]");
      if (turnHost) {
        const idx = turnIndexFromId(turnHost.dataset.turnId);
        const height = turnHeight(idx);
        const top = turnTopOffset(idx) - scrollTop;
        if (this === turnHost || this.hasAttribute("data-message-id")) {
          return { left: 0, top, right: 800, bottom: top + height, width: 800, height, x: 0, y: top, toJSON() {} } as DOMRect;
        }
        if (this.matches?.("mark[data-search-match]")) {
          const markTop = top + 120;
          return { left: 20, top: markTop, right: 200, bottom: markTop + 20, width: 180, height: 20, x: 20, y: markTop, toJSON() {} } as DOMRect;
        }
      }
      return { left: 0, top: 0, right: 800, bottom: 20, width: 800, height: 20, x: 0, y: 0, toJSON() {} } as DOMRect;
    });

    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      if (!scrollElRef) return;
      const rect = this.getBoundingClientRect();
      scrollElRef.scrollTop = Math.max(0, scrollElRef.scrollTop + rect.top - 180);
    });

    try {
      const containerRef = createRef<HTMLDivElement>();
      const listRef = createRef<MessageListHandle>();
      const state = { open: true };
      const Harness = ({ open }: { open: boolean }) => {
        const close = () => {
          listRef.current?.captureSearchCloseAnchor();
          state.open = false;
          view.rerender(<Harness open={false} />);
        };
        return (
          <>
            {open && <ChatSearch containerRef={containerRef} onClose={close} />}
            <main ref={containerRef}>
              <TranscriptSearchContext.Provider value={open}>
                <MessageList ref={listRef} searchActive={open} />
              </TranscriptSearchContext.Provider>
            </main>
          </>
        );
      };
      const view = render(<Harness open />);
      scrollElRef = view.getByTestId("message-list-scroll");

      // 1) Earliest turn (outside 40-turn recent window): search & close via Escape.
      fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "HISTORY_TARGET_00" } });
      await waitFor(() => expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy());
      const preEarliestTop = document.querySelector<HTMLElement>('[data-turn-id="a-0"]')!.getBoundingClientRect().top;

      fireEvent.keyDown(view.getByLabelText("搜索对话内容"), { key: "Escape" });
      await waitFor(() => expect(view.queryByRole("search")).toBeNull());

      // Virtual list is restored (mid turns aren't permanently mounted), while a-0 remains visible near its reading position.
      expect(document.querySelector('[data-testid="virtual-turn-list"]')).not.toBeNull();
      expect(document.querySelector('[data-turn-id="a-20"]')).toBeNull();
      const postEarliestTurn = document.querySelector<HTMLElement>('[data-turn-id="a-0"]');
      expect(postEarliestTurn).not.toBeNull();
      expect(Math.abs(postEarliestTurn!.getBoundingClientRect().top - preEarliestTop)).toBeLessThanOrEqual(2);
      expect(useAppStore.getState().messages).toHaveLength(90);
      expect(useAppStore.getState().draft).toBe("UNSENT_CHAT_FIND_HISTORY");

      // 2) Collapsed process <details> hit outside recent 40-turn window (a-2, 620px tall): reveals during search, restores collapse on close, keeps a-2 anchored.
      view.rerender(<Harness open />);
      fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "COLLAPSED_PROCESS_NEEDLE" } });
      await waitFor(() => expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy());
      const preCollapsedDetails = document.querySelector<HTMLDetailsElement>('[data-turn-id="a-2"] .collaboration-delegated-error');
      expect(preCollapsedDetails?.open).toBe(true);
      const preCollapsedTop = document.querySelector<HTMLElement>('[data-turn-id="a-2"]')!.getBoundingClientRect().top;

      fireEvent.keyDown(view.getByLabelText("搜索对话内容"), { key: "Escape" });
      await waitFor(() => expect(view.queryByRole("search")).toBeNull());
      const postCollapsedTurn = document.querySelector<HTMLElement>('[data-turn-id="a-2"]');
      expect(postCollapsedTurn).not.toBeNull();
      expect(document.querySelector('[data-turn-id="a-20"]')).toBeNull();
      expect(postCollapsedTurn!.querySelector<HTMLDetailsElement>(".collaboration-delegated-error")?.open).toBe(false);
      expect(Math.abs(postCollapsedTurn!.getBoundingClientRect().top - preCollapsedTop)).toBeLessThanOrEqual(2);

      // 3) Reopen and search recent turn (a-44 near bottom): close via Close button -> stays at a-44 & resumes near-bottom follow for incoming reply.
      view.rerender(<Harness open />);
      fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "RECENT_TARGET_44" } });
      await waitFor(() => expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy());
      const preRecentTop = document.querySelector<HTMLElement>('[data-turn-id="a-44"]')!.getBoundingClientRect().top;
      expect(scrollElRef.scrollTop).toBeGreaterThan(15_000);

      fireEvent.click(view.getByRole("button", { name: "关闭搜索" }));
      await waitFor(() => expect(view.queryByRole("search")).toBeNull());

      const postRecentTurn = document.querySelector<HTMLElement>('[data-turn-id="a-44"]');
      expect(postRecentTurn).not.toBeNull();
      expect(Math.abs(postRecentTurn!.getBoundingClientRect().top - preRecentTop)).toBeLessThanOrEqual(2);
      expect(scrollElRef.scrollTop).toBeGreaterThan(15_000);
      expect(useAppStore.getState().messages).toHaveLength(90);
      expect(useAppStore.getState().draft).toBe("UNSENT_CHAT_FIND_HISTORY");

      // 4) User wheel scroll after close works freely, new incoming user turn follows bottom, and switching owner drops A's anchor.
      fireEvent.wheel(scrollElRef, { deltaY: -120 });
      act(() => {
        useAppStore.setState({
          messages: [...richMessages, { id: "u-45", role: "user", content: "follow-up after find", artifacts: [], timestamp: 99 }],
        });
      });
      await waitFor(() => expect(document.querySelector('[data-turn-id="u-45"]')).not.toBeNull());

      act(() => {
        useAppStore.setState({ conversationId: "B", messages: pair(0) });
      });
      expect(document.querySelector('[data-turn-id="a-0"]')).toBeNull();
      expect(useAppStore.getState().draft).toBe("UNSENT_CHAT_FIND_HISTORY");
    } finally {
      if (nativeClientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", nativeClientHeight);
      if (nativeScrollHeight) Object.defineProperty(HTMLElement.prototype, "scrollHeight", nativeScrollHeight);
    }
  });

  it("FE-CHAT-FIND-CLOSE-ANCHOR-ELEMENT-COLLISION: restores inner assistant container geometry when outer turn shares the same data-message-id", async () => {
    const messages: ChatMessage[] = Array.from({ length: 45 }, (_, index) => {
      const answer = index === 44 ? "RECENT_COLLISION_TARGET_44 answer paragraph" : `filler body ${index}`;
      return [
        { id: `u-${index}`, role: "user" as const, content: `prompt ${index}`, artifacts: [], timestamp: index + 1 },
        {
          id: `a-${index}`,
          role: "assistant" as const,
          content: answer,
          artifacts: [],
          timestamp: index + 1,
          terminalStatus: "completed" as const,
          isStreaming: false,
          blocks: [{ type: "text", itemId: `ans-${index}`, source: "model_final", status: "completed", isStreaming: false, content: answer }],
        },
      ];
    }).flat();

    useAppStore.setState({
      messages,
      conversationId: "A",
      conversations: [{ id: "A", title: "Collision 45", updatedAt: "2026-11-28" }],
      draft: "KEEP_COLLISION_DRAFT",
    });

    const viewportHeight = 600;
    const USER_AND_GAP_HEIGHT = 88.5;
    const turnHeight = (idx: number) => (idx === 44 ? 220 : 320);
    const turnTopOffset = (idx: number) => {
      let top = 0;
      for (let i = 0; i < idx; i += 1) top += turnHeight(i) + 10;
      return top;
    };
    const turnIndexFromId = (turnId: string | undefined) => {
      const idx = Number((turnId ?? "").replace(/^[au]-/, ""));
      return Number.isFinite(idx) ? idx : 0;
    };
    let scrollElRef: HTMLElement | null = null;
    const totalRenderedHeight = () => {
      if (!scrollElRef) return viewportHeight;
      const virtualEl = scrollElRef.querySelector<HTMLElement>('[data-testid="virtual-turn-list"]');
      const turnsInDom = Array.from(scrollElRef.querySelectorAll<HTMLElement>("[data-turn-id]"));
      if (virtualEl) {
        const recentHeight = turnsInDom
          .filter((el) => el.parentElement !== virtualEl)
          .reduce((sum, el) => sum + turnHeight(turnIndexFromId(el.dataset.turnId)) + 10, 0);
        const virtualHeight = Number.parseFloat(virtualEl.style.height || "0") || 0;
        if (virtualHeight + recentHeight > 0) return Math.max(virtualHeight + recentHeight, viewportHeight);
      }
      return Math.max(turnsInDom.reduce((sum, el) => sum + turnHeight(turnIndexFromId(el.dataset.turnId)) + 10, 0), viewportHeight);
    };

    const nativeClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    const nativeScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset?.testid === "message-list-scroll" ? 800 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      if (this.dataset?.testid === "message-list-scroll") return viewportHeight;
      if (this.hasAttribute("data-turn-id")) return turnHeight(turnIndexFromId(this.dataset.turnId));
      return 0;
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        if ((this as HTMLElement).dataset?.testid === "message-list-scroll") return viewportHeight;
        return nativeClientHeight?.get ? nativeClientHeight.get.call(this) : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        if ((this as HTMLElement).dataset?.testid === "message-list-scroll") return totalRenderedHeight();
        return nativeScrollHeight?.get ? nativeScrollHeight.get.call(this) : 0;
      },
    });

    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset?.testid === "message-list-scroll") {
        return { left: 0, top: 0, right: 800, bottom: viewportHeight, width: 800, height: viewportHeight, x: 0, y: 0, toJSON() {} } as DOMRect;
      }
      const scrollTop = scrollElRef?.scrollTop ?? 0;
      const turnHost = this.closest<HTMLElement>("[data-turn-id]");
      if (turnHost) {
        const idx = turnIndexFromId(turnHost.dataset.turnId);
        const height = turnHeight(idx);
        const outerTop = turnTopOffset(idx) - scrollTop;
        if (this.classList.contains("assistant-cell-wrap")) {
          const innerTop = outerTop + USER_AND_GAP_HEIGHT;
          return { left: 0, top: innerTop, right: 800, bottom: outerTop + height, width: 800, height: height - USER_AND_GAP_HEIGHT, x: 0, y: innerTop, toJSON() {} } as DOMRect;
        }
        if (this.matches?.("mark[data-search-match]")) {
          const markTop = outerTop + USER_AND_GAP_HEIGHT + 31;
          return { left: 20, top: markTop, right: 200, bottom: markTop + 20, width: 180, height: 20, x: 20, y: markTop, toJSON() {} } as DOMRect;
        }
        return { left: 0, top: outerTop, right: 800, bottom: outerTop + height, width: 800, height, x: 0, y: outerTop, toJSON() {} } as DOMRect;
      }
      return { left: 0, top: 0, right: 800, bottom: 20, width: 800, height: 20, x: 0, y: 0, toJSON() {} } as DOMRect;
    });

    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      if (!scrollElRef) return;
      const rect = this.getBoundingClientRect();
      scrollElRef.scrollTop = Math.max(0, scrollElRef.scrollTop + rect.top - 329.75);
    });

    try {
      const containerRef = createRef<HTMLDivElement>();
      const listRef = createRef<MessageListHandle>();
      const Harness = ({ open }: { open: boolean }) => {
        const close = () => {
          listRef.current?.captureSearchCloseAnchor();
          view.rerender(<Harness open={false} />);
        };
        return (
          <>
            {open && <ChatSearch containerRef={containerRef} onClose={close} />}
            <main ref={containerRef}>
              <TranscriptSearchContext.Provider value={open}>
                <MessageList ref={listRef} searchActive={open} />
              </TranscriptSearchContext.Provider>
            </main>
          </>
        );
      };
      const view = render(<Harness open />);
      scrollElRef = view.getByTestId("message-list-scroll");

      fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "RECENT_COLLISION_TARGET_44" } });
      await waitFor(() => expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy());

      const preOuter = document.querySelector<HTMLElement>('[data-turn-id="a-44"] article[data-message-id="a-44"]')!;
      const preInner = document.querySelector<HTMLElement>('[data-turn-id="a-44"] .assistant-cell-wrap[data-message-id="a-44"]')!;
      expect(preInner.getAttribute("data-cell-id")).toBeNull();
      const preInnerTop = preInner.getBoundingClientRect().top;
      expect(Math.round((preInnerTop - preOuter.getBoundingClientRect().top) * 10) / 10).toBe(USER_AND_GAP_HEIGHT);

      // 1) Escape close keeps the inner container anchored rather than aligning outerTop to innerTop (+88.5px shift).
      fireEvent.keyDown(view.getByLabelText("搜索对话内容"), { key: "Escape" });
      await waitFor(() => expect(view.queryByRole("search")).toBeNull());
      expect(document.querySelector('[data-testid="virtual-turn-list"]')).not.toBeNull();
      expect(searchMarks(containerRef.current!).length).toBe(0);
      const postEscapeInner = document.querySelector<HTMLElement>('[data-turn-id="a-44"] .assistant-cell-wrap[data-message-id="a-44"]')!;
      expect(Math.abs(postEscapeInner.getBoundingClientRect().top - preInnerTop)).toBeLessThanOrEqual(1);

      // 2) Reopen and close via button also keeps inner container anchored.
      view.rerender(<Harness open />);
      fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "RECENT_COLLISION_TARGET_44" } });
      await waitFor(() => expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy());
      const preCloseInnerTop = document.querySelector<HTMLElement>('[data-turn-id="a-44"] .assistant-cell-wrap[data-message-id="a-44"]')!.getBoundingClientRect().top;

      fireEvent.click(view.getByRole("button", { name: "关闭搜索" }));
      await waitFor(() => expect(view.queryByRole("search")).toBeNull());
      const postCloseInner = document.querySelector<HTMLElement>('[data-turn-id="a-44"] .assistant-cell-wrap[data-message-id="a-44"]')!;
      expect(Math.abs(postCloseInner.getBoundingClientRect().top - preCloseInnerTop)).toBeLessThanOrEqual(1);
      expect(useAppStore.getState().draft).toBe("KEEP_COLLISION_DRAFT");
    } finally {
      if (nativeClientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", nativeClientHeight);
      if (nativeScrollHeight) Object.defineProperty(HTMLElement.prototype, "scrollHeight", nativeScrollHeight);
    }
  });

  it("FE8-05 & W11UI-08: caps DOM matches at 250+, queries thread/searchOccurrences for unloaded history, and switches unified panel scopes", async () => {
    const { MAX_DOM_SEARCH_MATCHES } = await import("./ChatSearch");
    const containerRef = createRef<HTMLDivElement>();
    const repeated = Array.from({ length: MAX_DOM_SEARCH_MATCHES + 30 }, () => "needle").join(" ");
    const rpc = vi.fn(async () => ({
      data: [{ turnId: "older-turn-1", itemId: "older-item-1", messageId: "older-msg-1", snippet: "earlier historic needle match" }],
      nextCursor: null,
    }));
    act(() => {
      useAppStore.setState({
        rightStackTab: "diff",
        conversationHistoryPages: { A: { beforeMessageId: "old-cursor", hasMore: true, loading: false } },
      });
    });

    const view = render(
      <>
        <ChatSearch containerRef={containerRef} onClose={() => {}} searchOccurrencesRpc={rpc} />
        <main ref={containerRef}><p>{repeated}</p></main>
        <div className="mc-diff-panel"><p>diff-only-token</p></div>
      </>,
    );

    // 1. Capped match count at 250+
    fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "needle" } });
    expect(searchMarks(containerRef.current!).length).toBe(MAX_DOM_SEARCH_MATCHES);
    expect(document.querySelector(".chat-search-status-row")?.getAttribute("data-capped")).toBe("true");
    expect(document.querySelector(".chat-search-status-row")?.textContent).toContain(`${MAX_DOM_SEARCH_MATCHES}+`);

    // 2. Backend thread/searchOccurrences surfaces unloaded history hit and jumps via revealConversationMessage
    await waitFor(() => expect(rpc).toHaveBeenCalledWith("thread/searchOccurrences", expect.objectContaining({
      threadId: "A",
      searchTerm: "needle",
      limit: 200,
    })));
    const historyHit = await waitFor(() => view.getByText("earlier historic needle match"));
    fireEvent.click(historyHit);
    expect(useAppStore.getState().messageRevealTarget).toMatchObject({ conversationId: "A", messageId: "older-msg-1" });

    // 3. Unified multi-target scope switcher switches to Diff panel and highlights inside .mc-diff-panel
    const diffPill = document.querySelector<HTMLButtonElement>('[data-search-scope-pill="diff"]');
    expect(diffPill).toBeTruthy();
    fireEvent.click(diffPill!);
    fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "diff-only-token" } });
    expect(searchMarks(document.querySelector(".mc-diff-panel")!).length).toBe(1);
  });

  it("W14B-HOLD-01: queries real HTTP /search-occurrences endpoint, never auto-loads full history on 404/offline, and resolves turnId/itemId hits", async () => {
    const wsModule = await import("../hooks/useWebSocket");
    const historyModule = await import("./conversation-history");
    const completeSpy = vi.spyOn(historyModule, "loadCompleteConversationMessages");
    const wsSpy = vi.spyOn(wsModule, "getWebSocket").mockReturnValue({ sessionId: "sess-occ-1" } as never);
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/conversations/A/search-occurrences") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ turnId: "turn-old-9", itemId: "tool-call-9", snippet: "tool output match without messageId" }],
            nextCursor: null,
          }),
          text: async () => "",
        } as unknown as Response;
      }
      return { ok: false, status: 404, statusText: "Not Found", text: async () => "Not Found" } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchSpy);

    act(() => {
      useAppStore.setState({
        conversationHistoryPages: { A: { beforeMessageId: "old-cursor", hasMore: true, loading: false } },
      });
    });

    const containerRef = createRef<HTMLDivElement>();
    const view = render(
      <>
        <ChatSearch containerRef={containerRef} onClose={() => {}} />
        <main ref={containerRef}><p>loaded body</p></main>
      </>,
    );

    fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "tool output" } });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    const requestedUrl = new URL(String(fetchSpy.mock.calls[0][0]));
    expect(requestedUrl.pathname).toBe("/api/conversations/A/search-occurrences");
    expect(requestedUrl.searchParams.get("session_id")).toBe("sess-occ-1");
    expect(requestedUrl.searchParams.get("query")).toBe("tool output");
    expect(requestedUrl.searchParams.get("limit")).toBe("200");
    expect(Number(requestedUrl.searchParams.get("limit"))).toBeLessThanOrEqual(200);
    expect(completeSpy).not.toHaveBeenCalled();

    // Direct API helper also clamps explicit limit > 200 down to backend max 200.
    const { searchConversationOccurrences } = await import("../protocol/api");
    await searchConversationOccurrences("A", { sessionId: "sess-occ-1", query: "clamp", limit: 250 });
    const clampedUrl = new URL(String(fetchSpy.mock.calls[1][0]));
    expect(clampedUrl.searchParams.get("limit")).toBe("200");

    // Clicking a hit with only { turnId, itemId } (no messageId) resolves against later-loaded assistant/tool message.
    const hitBtn = await waitFor(() => view.getByText("tool output match without messageId"));
    fireEvent.click(hitBtn);
    const revealTarget = useAppStore.getState().messageRevealTarget;
    expect(revealTarget?.conversationId).toBe("A");
    const { resolveRevealedMessage } = await import("./reveal-conversation-message");
    const assistantWithTool: ChatMessage = {
      id: "assistant-old-9",
      role: "assistant",
      turnId: "turn-old-9",
      content: "done",
      timestamp: 1,
      artifacts: [],
      blocks: [{
        type: "tool_call",
        record: { id: "tool-call-9", name: "bash", args: {}, status: "success", startedAt: 1 },
      }],
    };
    expect(resolveRevealedMessage([assistantWithTool], revealTarget!)?.id).toBe("assistant-old-9");

    // 404 fallback must NEVER auto-call loadCompleteConversationMessages and must stay silent.
    fetchSpy.mockResolvedValueOnce({ ok: false, status: 404, statusText: "Not Found", text: async () => "" } as unknown as Response);
    fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "fallback-404" } });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(3));
    expect(completeSpy).not.toHaveBeenCalled();
    expect(view.queryByRole("alert")).toBeNull();

    // Offline (no sessionId) also must never auto-call loadCompleteConversationMessages.
    wsSpy.mockReturnValue(null);
    fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "offline-term" } });
    await new Promise((r) => setTimeout(r, 200));
    expect(completeSpy).not.toHaveBeenCalled();
  });

  it("W14B-HOLD-02: detects .mc-browser-panel, drives external browser/file scopes without Light DOM scanning, and reflects real counts", () => {
    const containerRef = createRef<HTMLDivElement>();
    const onClose = vi.fn();
    const browserEvents: Array<Record<string, unknown>> = [];
    const fileEvents: Array<Record<string, unknown>> = [];
    const onBrowser = (event: Event) => browserEvents.push((event as CustomEvent).detail as Record<string, unknown>);
    const onFile = (event: Event) => fileEvents.push((event as CustomEvent).detail as Record<string, unknown>);
    window.addEventListener("browser:find", onBrowser);
    window.addEventListener("file-viewer:find", onFile);
    try {
      const view = render(
        <>
          <ChatSearch containerRef={containerRef} onClose={onClose} />
          <main ref={containerRef}><p>chat text</p></main>
          <div className="mc-file-viewer"><p>light-dom-should-not-be-marked</p></div>
          <div className="mc-browser-panel"><p>browser host</p></div>
        </>,
      );

      // Both file and .mc-browser-panel scopes are detected.
      const filePill = document.querySelector<HTMLButtonElement>('[data-search-scope-pill="file"]');
      const browserPill = document.querySelector<HTMLButtonElement>('[data-search-scope-pill="browser"]');
      expect(filePill).toBeTruthy();
      expect(browserPill).toBeTruthy();

      // Switch to file scope: must NOT insert Light DOM <mark> inside .mc-file-viewer, and displays file-viewer:find-state counts.
      fireEvent.click(filePill!);
      fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "light-dom-should-not-be-marked" } });
      expect(searchMarks(document.querySelector(".mc-file-viewer")!).length).toBe(0);
      expect(fileEvents.at(-1)).toMatchObject({ query: "light-dom-should-not-be-marked", externalHost: true });
      act(() => {
        window.dispatchEvent(new CustomEvent("file-viewer:find-state", { detail: { tabId: "t1", current: 2, total: 5 } }));
      });
      expect(view.getByText("2 个结果，共 5 个结果")).toBeTruthy();
      fireEvent.click(view.getByRole("button", { name: "下一个匹配项" }));
      expect(fileEvents.at(-1)).toMatchObject({ query: "light-dom-should-not-be-marked", direction: "next", externalHost: true });

      // Switch to browser scope: closes file external session, sends browser:find with externalHost, displays browser:find-state counts.
      fireEvent.click(browserPill!);
      expect(fileEvents.some((e) => e.close === true && e.externalHost === true)).toBe(true);
      expect(browserEvents.at(-1)).toMatchObject({ query: "light-dom-should-not-be-marked", externalHost: true });
      act(() => {
        window.dispatchEvent(new CustomEvent("browser:find-state", { detail: { tabId: "b1", conversationId: "A", activeMatchOrdinal: 1, matches: 4 } }));
      });
      expect(view.getByText("1 个结果，共 4 个结果")).toBeTruthy();
      fireEvent.keyDown(view.getByLabelText("搜索对话内容"), { key: "Enter", shiftKey: true });
      expect(browserEvents.at(-1)).toMatchObject({ direction: "prev", externalHost: true });

      // Closing ChatSearch sends close: true to active browser scope.
      fireEvent.click(view.getByRole("button", { name: "关闭搜索" }));
      expect(browserEvents.at(-1)).toMatchObject({ close: true, externalHost: true });
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("browser:find", onBrowser);
      window.removeEventListener("file-viewer:find", onFile);
    }
  });

  it("AUDIT261205-FE-015: includes all returned history hits (>8) in main count, Enter/Up/Down navigation, and anchors same-item matchIndex across hydration", async () => {
    const { getRevealMessageLocator } = await import("./reveal-conversation-message");
    const containerRef = createRef<HTMLDivElement>();
    const historyOccurrences = [
      ...Array.from({ length: 8 }, (_, idx) => ({
        turnId: `turn-h-${idx}`,
        itemId: `item-h-${idx}`,
        messageId: `msg-h-${idx}`,
        snippet: `history match #${idx + 1} with needle`,
      })),
      // 9th and 10th occurrences live inside the SAME item/message
      {
        turnId: "turn-multi",
        itemId: "item-multi",
        messageId: "msg-multi",
        snippet: "first needle in shared item",
      },
      {
        turnId: "turn-multi",
        itemId: "item-multi",
        messageId: "msg-multi",
        snippet: "second needle in shared item",
      },
      {
        turnId: "turn-h-11",
        itemId: "item-h-11",
        messageId: "msg-h-11",
        snippet: "eleventh history needle",
      },
      {
        turnId: "turn-h-12",
        itemId: "item-h-12",
        messageId: "msg-h-12",
        snippet: "twelfth history needle",
      },
    ];
    const rpc = vi.fn(async () => ({ data: historyOccurrences, nextCursor: null }));
    act(() => {
      useAppStore.setState({
        conversationId: "A",
        messages: [],
        conversationHistoryPages: { A: { beforeMessageId: "old-cursor", hasMore: true, loading: false } },
      });
    });

    const view = render(
      <>
        <ChatSearch containerRef={containerRef} onClose={() => {}} searchOccurrencesRpc={rpc} />
        <main ref={containerRef}>
          <article data-message-id="loaded-1"><p>unrelated currently loaded message</p></article>
        </main>
      </>,
    );

    const input = view.getByLabelText("搜索对话内容");
    fireEvent.change(input, { target: { value: "needle" } });

    // All 12 returned history hits are rendered (no 8-item truncation) and counted in main status bar.
    await waitFor(() => expect(view.getAllByRole("listitem")).toHaveLength(12));
    expect(view.getByText("twelfth history needle")).toBeTruthy();
    expect(document.querySelector(".chat-search-status-row")?.textContent).toBe("0 个结果，共 12 个结果");

    const prevBtn = view.getByRole("button", { name: "上一个匹配项" }) as HTMLButtonElement;
    const nextBtn = view.getByRole("button", { name: "下一个匹配项" }) as HTMLButtonElement;
    expect(prevBtn.disabled).toBe(false);
    expect(nextBtn.disabled).toBe(false);

    // Enter navigates into the 1st history hit, Shift+Enter wraps to the 12th history hit.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(document.querySelector(".chat-search-status-row")?.textContent).toBe("1 个结果，共 12 个结果");
    expect(useAppStore.getState().messageRevealTarget).toMatchObject({ conversationId: "A", messageId: "msg-h-0" });

    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(document.querySelector(".chat-search-status-row")?.textContent).toBe("12 个结果，共 12 个结果");
    expect(useAppStore.getState().messageRevealTarget).toMatchObject({ conversationId: "A", messageId: "msg-h-12" });

    // Clicking the 10th hit (2nd occurrence inside msg-multi) passes matchIndex=1 through revealConversationMessage.
    fireEvent.click(view.getByText("second needle in shared item"));
    expect(document.querySelector(".chat-search-status-row")?.textContent).toBe("10 个结果，共 12 个结果");
    const revealTarget = useAppStore.getState().messageRevealTarget!;
    expect(revealTarget).toMatchObject({ conversationId: "A", messageId: "msg-multi" });
    expect(getRevealMessageLocator(revealTarget.requestId)).toMatchObject({
      messageId: "msg-multi",
      itemId: "item-multi",
      matchIndex: 1,
      query: "needle",
    });

    // Simulate async hydration of msg-multi into DOM + store: the 2nd <mark> in msg-multi becomes active (not 1st).
    const hydratedArticle = document.createElement("article");
    hydratedArticle.dataset.messageId = "msg-multi";
    hydratedArticle.dataset.turnId = "turn-multi";
    hydratedArticle.innerHTML = `<div data-item-id="item-multi"><p>first needle in shared item and second needle in shared item</p></div>`;
    containerRef.current!.prepend(hydratedArticle);
    act(() => {
      useAppStore.setState({
        messages: [
          {
            id: "msg-multi",
            role: "assistant",
            turnId: "turn-multi",
            content: "first needle in shared item and second needle in shared item",
            timestamp: 1,
            artifacts: [],
          },
        ],
      });
    });

    await waitFor(() => {
      const marks = searchMarks(hydratedArticle);
      expect(marks).toHaveLength(2);
      expect(marks[0].hasAttribute("data-active")).toBe(false);
      expect(marks[1].hasAttribute("data-active")).toBe(true);
    });

    // A later DOM recomputation prepending an earlier message must keep msg-multi's 2nd match active (no snap to 1st).
    const earlierArticle = document.createElement("article");
    earlierArticle.dataset.messageId = "msg-earlier";
    earlierArticle.innerHTML = `<p>another earlier needle hit</p>`;
    containerRef.current!.prepend(earlierArticle);

    await waitFor(() => {
      const allMarks = searchMarks(containerRef.current!);
      expect(allMarks).toHaveLength(3);
      const multiMarks = searchMarks(hydratedArticle);
      expect(multiMarks[0].hasAttribute("data-active")).toBe(false);
      expect(multiMarks[1].hasAttribute("data-active")).toBe(true);
    });
  });

});
