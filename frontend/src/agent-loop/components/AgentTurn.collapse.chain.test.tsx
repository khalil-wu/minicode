/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentTurn } from "./AgentTurn";
import { projectChatTurnToAgentLoop } from "../projection/project-turn";
import { TranscriptReadingContext, TranscriptConversationReadingContext, createConversationReadingState } from "../../chat/transcript-reading-state";
import { useAppStore } from "../../stores";

type FixtureMotion = { target: HTMLElement; frames: unknown; options: KeyframeAnimationOptions; onfinish: (() => void) | null;
  cancel: ReturnType<typeof vi.fn>; playState: string; pending: boolean; finishAt: number };
let motions: FixtureMotion[] = [];
let motionTime = 0;
let hidden = false;
let offscreen = false;
const originalAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");
const originalHidden = Object.getOwnPropertyDescriptor(document, "hidden");

// Advance only the declared WAAPI fixture. The real store's IndexedDB draft
// recovery and global test cleanup must keep their real browser timers.
function advanceMotions(milliseconds: number) {
  motionTime += milliseconds;
  for (const motion of motions) if (motion.playState === "running" && motion.finishAt <= motionTime) {
    motion.playState = "finished";
    motion.onfinish?.();
  }
}

const exec = (id: string, segment: number) => ({ kind: "exec", id, command: "read fixture", status: "success", stdoutPreview: ["fixture"],
  stderrPreview: [], collapsed: false, createdAt: 1000, completedAt: 1100, segment, segmentClosed: true });
const first = exec("process-a", 0), second = exec("process-b", 1);
const error = { kind: "error", id: "error-marker", title: "Independent error", message: "Error stays visible", recoverable: false, createdAt: 1200 };
const user = { kind: "user_message", id: "user-marker", content: "Interleaved user message", createdAt: 1050 };
const answer = { kind: "assistant_markdown", id: "final-marker", messageId: "collapse-owner", markdownSource: "Final answer remains",
  phase: "final", source: "model_final", copyable: true, createdAt: 1300, isStreaming: false };
function input(segmented: boolean, complete = true) {
  return { id: "collapse-turn", turnId: "collapse-turn", status: complete ? "completed" : "running",
    userCell: { ...user, id: "opening-user", content: "Opening user" }, committedCells: [first, second, error],
    activeCell: null, finalAnswerCell: complete ? answer : null, durationMs: 5000,
    ...(segmented ? { workItems: [{ kind: "process", id: "before-input", cells: [first] },
      { kind: "user", id: "user-item", cell: user }, { kind: "process", id: "after-input", cells: [second, error] }] } : {}) };
}
function Shell({ segmented, complete = true }: { segmented: boolean; complete?: boolean }) {
  const reading = useRef(new Map());
  const conversation = useRef(createConversationReadingState());
  const turn = projectChatTurnToAgentLoop(input(segmented, complete) as Parameters<typeof projectChatTurnToAgentLoop>[0]);
  return <TranscriptConversationReadingContext.Provider value={conversation.current}>
    <TranscriptReadingContext.Provider value={reading.current}><AgentTurn turn={turn}
      persistentContent={<p data-testid="persistent">Persistent content</p>}
      renderCell={({ key, cell, className, afterContent }) => <div key={key} className={className} data-cell={cell.id}>
        {cell.kind === "exec" ? <button data-probe={cell.id}>Focusable process detail</button>
          : <p>{"content" in cell ? cell.content : "markdownSource" in cell ? cell.markdownSource : "title" in cell ? cell.title : ""}</p>}
        {afterContent}</div>} /></TranscriptReadingContext.Provider>
  </TranscriptConversationReadingContext.Provider>;
}
function expandedBody() {
  fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
  for (const button of document.querySelectorAll<HTMLButtonElement>('button.agent-loop-timeline-group-title[aria-expanded="false"]')) fireEvent.click(button);
  act(() => advanceMotions(220));
  return [...document.querySelectorAll<HTMLElement>(".agent-loop-timeline")];
}
const collapse = () => fireEvent.click(screen.getByRole("button", { name: "收起处理步骤" }));
function independentContent(segmented: boolean) {
  expect(screen.getByText("Final answer remains")).toBeTruthy();
  expect(screen.getByText("Independent error")).toBeTruthy();
  expect(screen.getByTestId("persistent")).toBeTruthy();
  if (segmented) expect(screen.getByText("Interleaved user message")).toBeTruthy();
  expect(useAppStore.getState().draft).toBe("Keep unrelated draft");
}

beforeEach(() => {
  motions = []; motionTime = 0; hidden = false; offscreen = false;
  useAppStore.setState({ reducedMotion: false, draft: "Keep unrelated draft" });
  document.documentElement.style.setProperty("--duration-base", "200ms");
  document.documentElement.style.setProperty("--duration-fast", "150ms");
  document.documentElement.style.setProperty("--easing-enter-snappy", "cubic-bezier(.23,1,.32,1)");
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, offscreen ? 2000 : 100, 600, 220));
  Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: function(this: HTMLElement, frames: unknown, options: KeyframeAnimationOptions) {
    const motion: FixtureMotion = { target: this, frames, options, onfinish: null, playState: "running", pending: false,
      finishAt: motionTime + Number(options.delay || 0) + Number(options.duration),
      cancel: vi.fn(() => { motion.playState = "idle"; }) };
    motions.push(motion); return motion;
  } });
});
afterEach(() => {
  cleanup(); vi.restoreAllMocks();
  useAppStore.setState({ reducedMotion: true, draft: "" });
  if (originalAnimate) Object.defineProperty(HTMLElement.prototype, "animate", originalAnimate);
  else delete (HTMLElement.prototype as Partial<HTMLElement>).animate;
  if (originalHidden) Object.defineProperty(document, "hidden", originalHidden);
  else delete (document as Partial<Document>).hidden;
  for (const name of ["--duration-base", "--duration-fast", "--easing-enter-snappy"]) document.documentElement.style.removeProperty(name);
});

describe("real turn projection, reading state, timeline and manual parent exit", () => {
  it.each([false, true])("keeps closing process DOM inert until 200ms in segmented=%s", segmented => {
    render(<Shell segmented={segmented} />);
    const timelines = expandedBody();
    const probes = [...document.querySelectorAll<HTMLElement>("[data-probe]")];
    expect(timelines).toHaveLength(segmented ? 2 : 1); expect(probes).toHaveLength(2);
    collapse();
    expect(screen.getByRole("button", { name: "展开处理步骤" }).getAttribute("aria-expanded")).toBe("false");
    for (const timeline of timelines) {
      expect(timeline.isConnected).toBe(true);
      expect(timeline.parentElement!.inert).toBe(true);
      expect(timeline.parentElement!.getAttribute("aria-hidden")).toBe("true");
    }
    expect(motions.filter(motion => motion.target.className === "agent-loop-turn-process-body" && motion.options.delay === 50)).toHaveLength(timelines.length);
    act(() => advanceMotions(80));
    expect(probes.every(probe => probe.isConnected)).toBe(true); independentContent(segmented);
    act(() => advanceMotions(140));
    expect(timelines.every(timeline => !timeline.isConnected)).toBe(true);
    expect(document.querySelector(".agent-loop-turn-process-body")).toBeNull(); independentContent(segmented);
  });

  it.each([false, true])("quickly reopens the retained DOM and ignores the retired exit callback segmented=%s", segmented => {
    render(<Shell segmented={segmented} />); const timelines = expandedBody();
    collapse();
    const closing = motions.filter(motion => motion.target.className === "agent-loop-turn-process-body");
    const staleCallbacks = closing.map(motion => motion.onfinish).filter(Boolean);
    act(() => advanceMotions(60));
    fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
    expect(closing.every(motion => motion.onfinish === null && motion.cancel.mock.calls.length > 0)).toBe(true);
    act(() => { staleCallbacks.forEach(callback => callback?.()); advanceMotions(220); });
    const reopened = [...document.querySelectorAll(".agent-loop-timeline")];
    expect(reopened).toHaveLength(timelines.length);
    reopened.forEach((timeline, index) => expect(timeline).toBe(timelines[index]));
    expect(timelines.every(timeline => !timeline.parentElement!.inert)).toBe(true); independentContent(segmented);
  });

  it.each([false, true].flatMap(segmented => ["reduced", "hidden", "offscreen"].map(mode => ({ segmented, mode }))))(
    "retires immediately for $mode in segmented=$segmented", ({ segmented, mode }) => {
      render(<Shell segmented={segmented} />); const timelines = expandedBody();
      if (mode === "reduced") act(() => useAppStore.setState({ reducedMotion: true }));
      if (mode === "hidden") hidden = true;
      if (mode === "offscreen") offscreen = true;
      collapse();
      expect(timelines.every(timeline => !timeline.isConnected)).toBe(true); independentContent(segmented);
    },
  );

  it.each([false, true])("retires a running exit when document becomes hidden segmented=%s", segmented => {
    render(<Shell segmented={segmented} />); const timelines = expandedBody(); collapse();
    act(() => { hidden = true; document.dispatchEvent(new Event("visibilitychange")); });
    expect(timelines.every(timeline => !timeline.isConnected)).toBe(true); independentContent(segmented);
  });

  it.each([false, true])("preserves immediate automatic final-answer folding segmented=%s", segmented => {
    const view = render(<Shell segmented={segmented} complete={false} />);
    expect(document.querySelector(".agent-loop-timeline")).toBeTruthy();
    view.rerender(<Shell segmented={segmented} complete />);
    expect(document.querySelector(".agent-loop-timeline")).toBeNull();
    expect(motions.filter(motion => motion.target.className === "agent-loop-turn-process-body")).toHaveLength(0);
    independentContent(segmented);
  });
});
