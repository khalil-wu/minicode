/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { TurnChangeSummary } from "./TurnChangeSummary";
import { handleDiffEvent } from "./diff-events";
import { handleControlEvent } from "./control-events";
import { LanguageProvider } from "../i18n";

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
});

const diff = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new";

beforeEach(() => {
  useAppStore.setState({
  conversationId: "owner",
  messages: [{ id: "answer", role: "assistant", content: "Working", turnId: "turn-one", artifacts: [], timestamp: 1, isStreaming: true }],
  conversationMessages: {}, conversationStreaming: {}, retainedComposerInputs: {}, preparingComposerMessages: {},
  turnDiffs: {}, isStreaming: true, draft: "Unsent original draft",
  diffReview: null,
  rightPanelOpen: false,
  pendingConversationSwitchId: null,
  pendingApproval: null, approvalQueue: [], pendingAskUser: null, askUserQueue: [], pendingDiffReview: null, diffReviewQueue: [],
  reducedMotion: true,
  });
  handleDiffEvent({ type: "turn.diff.updated", thread_id: "owner", conversation_id: "owner", turn_id: "turn-one",
    message_id: "answer", diff, revision: 1 });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("TurnChangeSummary", () => {
  it("opens exactly the displayed turn changes in view-only review", () => {
    render(<TurnChangeSummary />);
    expect(screen.getByText("1 个文件已更改")).toBeTruthy();
    expect(screen.getByLabelText("+1")).toBeTruthy();
    expect(screen.getByLabelText("-1")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "审阅本轮文件更改" }));
    expect(useAppStore.getState().diffReview).toMatchObject({ conversationId: "owner", turnId: "turn-one", diff, mode: "view", status: "viewing", selectedPath: "src/a.ts" });
    expect(useAppStore.getState().rightPanelOpen).toBe(true);
    expect(useAppStore.getState().rightStackTab).toBe("diff");
  });

  it("selects the actual hovered file and closes the list without replacing the composer draft or trigger", () => {
    vi.useFakeTimers();
    act(() => handleDiffEvent({ type: "turn.diff.updated", thread_id: "owner", conversation_id: "owner", turn_id: "turn-one",
      message_id: "answer", diff: `${diff}\n${diff.replaceAll("src/a.ts", "src/second.ts")}`, revision: 2 }));
    render(<><input aria-label="Current draft" defaultValue="Unsent original draft" /><TurnChangeSummary /></>);
    const draft = screen.getByRole("textbox", { name: "Current draft" });
    act(() => draft.focus());
    const trigger = screen.getByRole("button", { name: "审阅本轮文件更改" });
    fireEvent.pointerEnter(trigger.parentElement!);
    act(() => vi.advanceTimersByTime(150));
    expect(screen.getByRole("tooltip")).toBeTruthy();
    const second = screen.getByRole("button", { name: /src\/second.ts/ });
    expect(fireEvent.mouseDown(second)).toBe(false);
    expect(document.activeElement).toBe(draft);
    fireEvent.click(second);
    expect(useAppStore.getState().diffReview).toMatchObject({ conversationId: "owner", turnId: "turn-one", selectedPath: "src/second.ts" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(screen.getByRole("button", { name: "审阅本轮文件更改" })).toBe(trigger);
    expect(useAppStore.getState().draft).toBe("Unsent original draft");
    expect((draft as HTMLInputElement).value).toBe("Unsent original draft");
  });

  it("hides only for the current conversation's actual blocking prompt and restores after cancellation", () => {
    const { container } = render(<TurnChangeSummary />);
    act(() => useAppStore.setState({ pendingAskUser: { requestId: "ordinary", conversationId: "owner", question: "Ordinary provider question" } }));
    expect(screen.getByText("1 个文件已更改")).toBeTruthy();
    act(() => handleControlEvent({ type: "control_request", request_id: "foreign", conversation_id: "another", turn_id: "turn-foreign", replayed: true,
      request: { subtype: "can_use_tool", tool_name: "run_command", tool_use_id: "foreign", input: { command: "git status" } } }));
    expect(screen.getByText("1 个文件已更改")).toBeTruthy();
    act(() => handleControlEvent({ type: "control_request", request_id: "owned", conversation_id: "owner", turn_id: "turn-one", message_id: "answer", replayed: true,
      request: { subtype: "can_use_tool", tool_name: "run_command", tool_use_id: "owned", input: { command: "git status" } } }));
    expect(container.firstChild).toBeNull();
    expect(useAppStore.getState().isStreaming).toBe(true);
    expect(useAppStore.getState().draft).toBe("Unsent original draft");
    act(() => handleControlEvent({ type: "approval.cancelled", conversation_id: "owner", turn_id: "turn-one", message_id: "answer", request_ids: ["owned"] }));
    expect(screen.getByText("1 个文件已更改")).toBeTruthy();
    expect([useAppStore.getState().pendingApproval, ...useAppStore.getState().approvalQueue]
      .some(request => request?.conversationId === "another")).toBe(true);
    expect(useAppStore.getState().draft).toBe("Unsent original draft");
  });

  it("uses the selected locale for singular and plural changed-file labels", () => {
    render(<LanguageProvider locale="en-US"><TurnChangeSummary /></LanguageProvider>);
    expect(screen.getByText("1 file changed")).toBeTruthy();
    act(() => handleDiffEvent({ type: "turn.diff.updated", thread_id: "owner", conversation_id: "owner", turn_id: "turn-one",
      message_id: "answer", diff: `${diff}\n${diff.replaceAll("src/a.ts", "src/second.ts")}`, revision: 2 }));
    expect(screen.getByText("2 files changed")).toBeTruthy();
  });

  it("removes a retracted diff instead of keeping stale totals", () => {
    const { container } = render(<TurnChangeSummary />);
    act(() => useAppStore.setState({ turnDiffs: { owner: { ...useAppStore.getState().turnDiffs.owner, diff: "" } } }));
    expect(container.firstChild).toBeNull();
  });

  it("never shows another conversation or unmatched turn", () => {
    const { container } = render(<TurnChangeSummary />);
    act(() => useAppStore.setState({ conversationId: "other" }));
    expect(container.firstChild).toBeNull();
    act(() => useAppStore.setState({ conversationId: "owner", messages: [] }));
    expect(container.firstChild).toBeNull();
  });

  it("removes the fixed footer after real completion while retaining that turn's patch", () => {
    const { container } = render(<TurnChangeSummary />);
    expect(screen.getByText("1 个文件已更改")).toBeTruthy();
    act(() => useAppStore.getState().finishStreaming("owner", undefined, "completed", "answer"));
    expect(container.firstChild).toBeNull();
    expect(useAppStore.getState().messages[0].turnDiff?.diff).toBe(diff);
    expect(useAppStore.getState().draft).toBe("Unsent original draft");
  });

  it("retires the previous diff when a newer turn is restored without changing its historical patch", () => {
    const { container } = render(<TurnChangeSummary />);
    const earlier = { ...useAppStore.getState().messages[0], isStreaming: false, terminalStatus: "completed" as const };
    act(() => useAppStore.getState().hydrateConversationMessages("owner", [earlier,
      { id: "answer-next", role: "assistant", turnId: "turn-two", content: "", artifacts: [], timestamp: 2, isStreaming: true },
    ], { isStreaming: true }));
    expect(container.firstChild).toBeNull();
    expect(useAppStore.getState().turnDiffs.owner).toBeUndefined();
    expect(useAppStore.getState().messages[0].turnDiff?.diff).toBe(diff);
    act(() => handleDiffEvent({ type: "turn.diff.updated", thread_id: "owner", conversation_id: "owner", turn_id: "turn-two",
      message_id: "answer-next", diff: diff.replaceAll("src/a.ts", "src/next.ts"), revision: 1 }));
    expect(screen.getByText("1 个文件已更改")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "审阅本轮文件更改" }));
    expect(useAppStore.getState().diffReview).toMatchObject({ turnId: "turn-two", messageId: "answer-next", selectedPath: "src/next.ts" });
    expect(useAppStore.getState().draft).toBe("Unsent original draft");
  });

  it("clears an idle hidden conversation's restored cache without affecting the active diff or draft", () => {
    const activeDiff = useAppStore.getState().turnDiffs.owner;
    act(() => useAppStore.setState({ turnDiffs: { owner: activeDiff,
      hidden: { ...activeDiff, threadId: "hidden", turnId: "hidden-old", messageId: "hidden-answer" } } }));
    act(() => useAppStore.getState().hydrateConversationMessages("hidden", [
      { id: "hidden-next", role: "assistant", turnId: "hidden-new", content: "No file edits", artifacts: [], timestamp: 2 },
    ], { activate: false, isStreaming: false }));
    expect(useAppStore.getState().turnDiffs.hidden).toBeUndefined();
    expect(useAppStore.getState().turnDiffs.owner).toBe(activeDiff);
    expect(useAppStore.getState().conversationId).toBe("owner");
    expect(useAppStore.getState().draft).toBe("Unsent original draft");
  });
});
