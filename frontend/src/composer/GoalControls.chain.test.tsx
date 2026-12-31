/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { FooterRow, loadComposerAddMenu, loadModelPickerMenu } from "./FooterRow";
import { GoalBar } from "./GoalBar";
import { GoalPanel } from "../panels/GoalPanel";
import { useAppStore } from "../stores";
import { sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { showConfirm } from "../overlays/DialogService";
import { pushToast } from "../overlays/ToastContainer";
import { clearGoalEditorCacheForTests, enterComposerGoalMode, prepareGoalEditor, readGoalEditor, submitComposerGoal, toggleGoalEditor, updateGoalEditor, updateThreadGoal } from "./goal-state";
import { translate } from "../i18n";
import { emptyConversationWorkbenchState } from "../stores/ui-slice";
import type { CommandResultEvent, ServerEvent } from "../protocol/events";
import { handleSessionEvent } from "../chat/session-events";
const goalStyles = readFileSync(resolve(process.cwd(), "src/composer/goal.css"), "utf8");

const wsState = vi.hoisted(() => ({ current: null as { sessionId: string } | null }));
vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: vi.fn(() => ({
  matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
})) }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => wsState.current }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn(() => true), sendClientCommandAwaitResult: vi.fn(),
  commandResultSucceeded: (result: CommandResultEvent) => result.level !== "error" }));
vi.mock("../desktop/runtime", () => ({ isDesktop: () => false, desktop: () => null, runtime: () => null, openExternal: vi.fn() }));
vi.mock("../overlays/DialogService", () => ({ showConfirm: vi.fn(async () => true) }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));
vi.mock("./uploads", () => ({ uploadComposerFiles: vi.fn() }));

const fillGoalEditor = async (editor: HTMLElement, value: string) => {
  const paragraph = document.createElement("p");
  paragraph.textContent = value;
  editor.replaceChildren(paragraph);
  fireEvent.input(editor, { inputType: "insertText", data: value });
  await waitFor(() => expect(readGoalEditor(owner)?.draft).toBe(value));
};
const pasteGoal = (editor: HTMLElement, text: string) => fireEvent.paste(editor, { clipboardData: {
  items: [], files: [], types: ["text/plain"], getData: (type: string) => type === "text/plain" ? text : "",
} });

let serial = 0;
let owner = "";
const tr = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate("zh-CN", key, values);
const reply = (id: string, text: string, status = "active", revision = 10): CommandResultEvent => ({ type: "command.result", command: "goal",
  level: "success", message: "Updated", data: { conversation_id: id, revision,
    goal: text ? { text, status, id: `goal-${id}`, updated_at: new Date().toISOString() } : {} } });

beforeAll(async () => {
  await Promise.all([loadComposerAddMenu(), loadModelPickerMenu()]);
});

beforeEach(() => {
  wsState.current = null;
  clearGoalEditorCacheForTests();
  const rect = new DOMRect(0, 0, 600, 80);
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [rect] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => rect });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
  vi.spyOn(window, "scrollBy").mockImplementation(() => {});
  owner = `goal-controls-${++serial}`;
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ plugins: [] }), { status: 200 })));
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  useAppStore.setState({ conversationId: owner, workingDirectory: "C:/goal-workspace", draft: "Keep the original draft", goalMode: false,
    attachments: [], quotedMessage: null, selectedMentions: [], selectedSkills: [], allowedRemoteImageDomains: [],
    conversationWorkbenchStates: {}, workspaceComposerDrafts: {}, pendingConversationSwitchId: null, activeGoal: null,
    agentMode: "build", permissionMode: "auto", pendingAgentModeChanges: {}, pendingPermissionModeChanges: {}, latestAgentModeCommandIds: {},
    isConnected: true, isStreaming: false, reducedMotion: true, prMonitor: null, prStatusIssue: null, availableModels: [], currentModel: "fixture",
    runtimeCapabilities: null, rightStackTab: "tasks", rightPanelOpen: false, conversations: [] });
  vi.mocked(sendClientCommandAwaitResult).mockImplementation(async command => {
    if (command.type !== "conversation.goal.set") return { type: "command.result", command: command.type, level: "success", message: "Updated", data: {} };
    const state = useAppStore.getState();
    const text = command.action === "clear" ? "" : String(command.text || state.activeGoal?.text || "Goal");
    const status = command.action === "pause" ? "paused" : command.action === "resume" ? "active"
      : command.status ?? state.activeGoal?.status ?? "active";
    return reply(String(command.conversation_id), text, status);
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("consumes goals=false across entries and existing views while retaining the actual goal and drafts", async () => {
  const goal = { text: "Saved objective", status: "active" };
  const attachment = { id: "kept", name: "notes.txt", type: "text/plain", size: 0, status: "ready" as const };
  useAppStore.setState({ activeGoal: goal, goalMode: true, attachments: [attachment],
    runtimeCapabilities: { feature_flags: { goals: { enabled: false } } } as never });
  prepareGoalEditor(owner, goal);
  updateGoalEditor(owner, { draft: "My unsaved goal edit" });
  const close = vi.fn();
  render(<><FooterRow sendState="idle" onSend={() => {}} /><GoalBar /><GoalPanel active onClose={close} /></>);
  fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
  expect(screen.queryByRole("menuitem", { name: /^目标/ })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "目标" })).toBeNull();
  expect(screen.queryByRole("button", { name: "编辑目标" })).toBeNull();
  expect(screen.queryByRole("button", { name: "清除目标" })).toBeNull();
  expect(enterComposerGoalMode()).toBe(false);
  toggleGoalEditor(owner, goal);
  await submitComposerGoal(tr);
  expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ activeGoal: goal, goalMode: true, draft: "Keep the original draft",
    attachments: [attachment], rightStackTab: "tasks", rightPanelOpen: false });
  act(() => useAppStore.setState({ runtimeCapabilities: { feature_flags: { goals: { enabled: true } } } as never }));
  expect(screen.getByRole("textbox", { name: "目标" }).textContent).toBe("My unsaved goal edit");
  fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
  expect(screen.getByRole("menuitem", { name: /^目标/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: "编辑目标" })).toBeTruthy();
});

it("chooses Plan with goals disabled without clearing a persisted goal", async () => {
  const goal = { text: "Retained disabled goal", status: "active" };
  useAppStore.setState({ activeGoal: goal, goalMode: true,
    runtimeCapabilities: { feature_flags: { goals: { enabled: false } } } as never });
  render(<FooterRow sendState="idle" onSend={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /^计划模式/ }));
  await waitFor(() => expect(useAppStore.getState().pendingAgentModeChanges).toEqual({}));
  expect(useAppStore.getState()).toMatchObject({ agentMode: "plan", activeGoal: goal, draft: "Keep the original draft" });
  expect(sendClientCommandAwaitResult).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.goal.set" }), "goal");
});

it("opens goal mode in the original composer and keeps all attachment and quote data", () => {
  const attachment = { id: "kept", name: "notes.txt", type: "text/plain", size: 0, status: "ready" as const };
  const quote = { id: "quoted", role: "assistant" as const, content: "Keep this quote" };
  useAppStore.setState({ attachments: [attachment], quotedMessage: quote, agentMode: "plan" });
  render(<FooterRow sendState="idle" onSend={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /^目标/ }));
  expect(useAppStore.getState()).toMatchObject({ goalMode: true, agentMode: "build", draft: "Keep the original draft", attachments: [attachment], quotedMessage: quote });
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "清除目标" }));
  expect(useAppStore.getState()).toMatchObject({ goalMode: false, draft: "Keep the original draft", attachments: [attachment], quotedMessage: quote });
});

it("selects plan mode instead of submitting a pending goal and keeps its original content", async () => {
  const attachment = { id: "kept", name: "notes.txt", type: "text/plain", size: 0, status: "ready" as const };
  const quote = { id: "quoted", role: "assistant" as const, content: "Keep this quote" };
  useAppStore.setState({ goalMode: true, attachments: [attachment], quotedMessage: quote });
  render(<FooterRow sendState="idle" onSend={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /^计划模式/ }));
  expect(useAppStore.getState()).toMatchObject({ goalMode: false, agentMode: "plan", draft: "Keep the original draft", attachments: [attachment], quotedMessage: quote });
  expect(screen.queryByRole("button", { name: "清除目标" })).toBeNull();
  expect(screen.getByRole("button", { name: "关闭计划模式" })).toBeTruthy();
  expect(sendClientCommandAwaitResult).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.goal.set" }), "goal");
  await waitFor(() => expect(useAppStore.getState().pendingAgentModeChanges).toEqual({}));
});

it("clears the saved goal through its original owner when plan is selected and preserves a different task on late receipt", async () => {
  let finishClear!: (result: CommandResultEvent) => void;
  const original = owner;
  const saved = { text: "Original saved goal", status: "active" };
  vi.mocked(sendClientCommandAwaitResult).mockImplementation(command => command.type === "conversation.goal.set"
    ? new Promise(resolve => { finishClear = resolve; })
    : Promise.resolve({ type: "command.result", command: command.type, level: "success", message: "Updated", data: {} }));
  useAppStore.setState({ activeGoal: saved, goalMode: true });
  render(<FooterRow sendState="idle" onSend={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /^计划模式/ }));
  expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.goal.set", conversation_id: original, action: "clear" }), "goal");
  expect(useAppStore.getState()).toMatchObject({ activeGoal: saved, goalMode: false, agentMode: "plan", draft: "Keep the original draft" });
  act(() => useAppStore.setState({ conversationId: "another-goal-owner", draft: "New owner draft", agentMode: "build", activeGoal: { text: "Another task goal", status: "active" } }));
  await act(async () => finishClear(reply(original, "")));
  expect(useAppStore.getState()).toMatchObject({ conversationId: "another-goal-owner", activeGoal: { text: "Another task goal" }, draft: "New owner draft", agentMode: "build" });
});

it("shows the actual saved-goal clear failure instead of pretending the goal was removed", async () => {
  const saved = { text: "Saved goal", status: "active" };
  useAppStore.setState({ activeGoal: saved });
  vi.mocked(sendClientCommandAwaitResult).mockImplementation(async command => command.type === "conversation.goal.set"
    ? { type: "command.result", command: "goal", level: "error", message: "Actual goal clear rejected", data: {} }
    : { type: "command.result", command: command.type, level: "success", message: "Updated", data: {} });
  render(<FooterRow sendState="idle" onSend={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /^计划模式/ }));
  await waitFor(() => expect(pushToast).toHaveBeenCalledWith("Actual goal clear rejected", "error"));
  expect(useAppStore.getState()).toMatchObject({ activeGoal: saved, draft: "Keep the original draft", goalMode: false, agentMode: "plan" });
});

it("submits the captured goal owner and leaves a newly edited draft and all attachments intact", async () => {
  let complete!: (result: CommandResultEvent) => void;
  vi.mocked(sendClientCommandAwaitResult).mockImplementation(() => new Promise(resolve => { complete = resolve; }));
  const attachment = { id: "kept", name: "notes.txt", type: "text/plain", size: 0, status: "ready" as const };
  useAppStore.setState({ goalMode: true, attachments: [attachment] });
  const pending = submitComposerGoal(tr);
  expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({ conversation_id: owner, text: "Keep the original draft" }), "goal");
  const originalOwner = owner;
  useAppStore.getState().snapshotWorkbenchState();
  useAppStore.setState({ conversationId: "other-goal-owner", draft: "New draft after navigation", goalMode: false,
    attachments: [{ ...attachment, id: "other" }], activeGoal: null });
  complete(reply(originalOwner, "Keep the original draft"));
  await pending;
  expect(useAppStore.getState()).toMatchObject({ conversationId: "other-goal-owner", draft: "New draft after navigation", attachments: [{ id: "other" }] });
  expect(useAppStore.getState().conversationWorkbenchStates[originalOwner]).toMatchObject({ draft: "", goalMode: false, attachments: [attachment] });
});

it("requires the source replacement confirmation and retains the composer on rejection", async () => {
  useAppStore.setState({ goalMode: true, activeGoal: { text: "The saved goal", status: "active" } });
  vi.mocked(showConfirm).mockResolvedValueOnce(false);
  await submitComposerGoal(tr);
  expect(showConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: "替换当前目标？", confirmLabel: "替换目标" }));
  expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ draft: "Keep the original draft", goalMode: true });
});

it("retains the actual token budget without offering resume for a budget-limited goal", () => {
  useAppStore.setState({ activeGoal: { text: "Actual goal", status: "budget_limited", tokenBudget: 100, tokensUsed: 45, timeUsedSeconds: 20 } });
  render(<GoalBar />);
  expect(screen.queryByRole("button", { name: tr("继续目标") })).toBeNull();
  expect(screen.getByRole("button", { name: "清除目标" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "编辑目标" })).toBeTruthy();
  expect(screen.getByText("45 / 100")).toBeTruthy();
  expect(screen.queryByText("20s")).toBeNull();
});

it("shows the Goal achieved label for completed goals while preserving the actual goal and its unsaved editor", async () => {
  const goal = { text: "Saved objective", status: "active" };
  useAppStore.setState({ activeGoal: goal });
  prepareGoalEditor(owner, goal);
  updateGoalEditor(owner, { draft: "My unsaved goal edit" });
  const { container } = render(<GoalBar />);
  expect(screen.getByRole("button", { name: "编辑目标" })).toBeTruthy();
  act(() => useAppStore.setState({ activeGoal: { ...goal, status: "complete" } }));
  await waitFor(() => expect(screen.getByText(tr("目标已达成"))).toBeTruthy());
  expect(container.querySelector("[data-composer-rail]")).not.toBeNull();
  expect(screen.getByRole("button", { name: "编辑目标" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: tr("继续目标") })).toBeNull();
  expect(useAppStore.getState()).toMatchObject({ activeGoal: { ...goal, status: "complete" }, draft: "Keep the original draft" });
  expect(readGoalEditor(owner)).toMatchObject({ draft: "My unsaved goal edit", savedObjective: goal.text });
  expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
});

it.each([
  ["paused", 46800, "13h"],
  ["blocked", 46780, "12h 59m 40s"],
  ["usage_limited", 86401, "1d 1s"],
  ["paused", 0, "0s"],
] as const)("shows persisted whole-second elapsed time for a %s goal", (status, timeUsedSeconds, duration) => {
  useAppStore.setState({ activeGoal: { text: "Saved objective", status, timeUsedSeconds: timeUsedSeconds + .8,
    tokenBudget: 100, tokensUsed: 45 } });
  render(<GoalBar />);
  expect(screen.getByText(duration)).toBeTruthy();
  if (status === "blocked") expect(screen.getByText("目标已停滞")).toBeTruthy();
  expect(screen.getByRole("button", { name: tr("继续目标") })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "暂停目标" })).toBeNull();
  expect(screen.queryByText("45 / 100")).toBeNull();
});

it("updates active elapsed time from the goal receipt and stops ticking when paused", () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date("2026-11-18T00:00:00.000Z"));
  const goal = { text: "Live objective", status: "active", updatedAt: new Date().toISOString(), timeUsedSeconds: 5.4 };
  useAppStore.setState({ activeGoal: goal });
  render(<GoalBar />);
  expect(screen.getByText("5s")).toBeTruthy();
  act(() => vi.advanceTimersByTime(2000));
  expect(screen.getByText("7s")).toBeTruthy();
  act(() => useAppStore.setState({ activeGoal: { ...goal, status: "paused", timeUsedSeconds: 7.8 } }));
  act(() => vi.advanceTimersByTime(2000));
  expect(screen.getByText("7s")).toBeTruthy();
});

it.each([
  ["paused", "resume", tr("继续目标")],
  ["active", "clear", "清除目标"],
] as const)("keeps the goal and drafts when its %s goal %s receipt fails", async (status, action, label) => {
  const goal = { text: "Saved objective", status };
  useAppStore.setState({ activeGoal: goal });
  prepareGoalEditor(owner, goal);
  updateGoalEditor(owner, { draft: "My unsaved goal edit" });
  vi.mocked(sendClientCommandAwaitResult).mockResolvedValue({ type: "command.result", command: "goal", level: "error",
    message: "Actual goal operation rejected", data: {} });
  render(<GoalBar />);
  fireEvent.click(screen.getByRole("button", { name: label }));
  expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({
    type: "conversation.goal.set", conversation_id: owner, action,
  }), "goal");
  await waitFor(() => expect(pushToast).toHaveBeenCalledWith("Actual goal operation rejected", "error"));
  expect(useAppStore.getState()).toMatchObject({ activeGoal: goal, draft: "Keep the original draft" });
  expect(readGoalEditor(owner)).toMatchObject({ draft: "My unsaved goal edit", savedObjective: goal.text, busy: null });
});

it("projects the actual pending status receipt and prevents duplicate goal operations", async () => {
  let finish!: (result: CommandResultEvent) => void;
  class RunningCSSAnimation {
    animationName = "spin";
    playState = "running";
    pending = false;
    startTime = 37;
    ready = Promise.resolve(this);
  }
  const animation = new RunningCSSAnimation();
  const unobserve = vi.fn();
  vi.stubGlobal("CSSAnimation", RunningCSSAnimation);
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      Object.defineProperty(target, "getAnimations", { value: () => [animation] });
      this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    unobserve = unobserve;
    disconnect() {}
  });
  const goal = { text: "Saved objective", status: "paused" };
  useAppStore.setState({ activeGoal: goal });
  vi.mocked(sendClientCommandAwaitResult).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const view = render(<GoalBar />);
  const resume = screen.getByRole("button", { name: tr("继续目标") }) as HTMLButtonElement;
  fireEvent.click(resume);
  expect(resume.disabled).toBe(true);
  expect(resume.querySelector("[data-loading-indicator] [data-source-icon='JJW2']")).toBeTruthy();
  const loading = resume.querySelector("[data-loading-indicator]")!;
  expect((screen.getByRole("button", { name: "清除目标" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "编辑目标" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(resume);
  expect(sendClientCommandAwaitResult).toHaveBeenCalledOnce();
  expect(useAppStore.getState().activeGoal).toEqual(goal);
  await waitFor(() => expect(animation.startTime).toBe(0));
  await act(async () => finish(reply(owner, goal.text)));
  expect(screen.getByRole("button", { name: "暂停目标" })).toBeTruthy();
  expect(view.container.querySelector("[data-loading-indicator]")).toBeNull();
  expect(unobserve).toHaveBeenCalledWith(loading);
});

it("restores the goal rail after the composer hides it without clearing the goal or drafts", () => {
  const goal = { text: "Saved objective", status: "blocked", timeUsedSeconds: 46780 };
  const attachment = { id: "kept", name: "notes.txt", type: "text/plain", size: 0, status: "ready" as const };
  useAppStore.setState({ activeGoal: goal, attachments: [attachment] });
  prepareGoalEditor(owner, goal);
  updateGoalEditor(owner, { draft: "My unsaved goal edit" });
  const view = render(<GoalBar />);
  expect(screen.getByRole("button", { name: tr("继续目标") })).toBeTruthy();
  view.rerender(<GoalBar hidden />);
  expect(screen.queryByRole("button", { name: tr("继续目标") })).toBeNull();
  view.rerender(<GoalBar />);
  expect(screen.getByText("12h 59m 40s")).toBeTruthy();
  expect(screen.getByRole("button", { name: tr("继续目标") })).toBeTruthy();
  expect(useAppStore.getState()).toMatchObject({ activeGoal: goal, draft: "Keep the original draft", attachments: [attachment] });
  expect(readGoalEditor(owner)?.draft).toBe("My unsaved goal edit");
  expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
});

it("edits in the actual goal panel, reverts locally, and saves through the owner-bound API", async () => {
  const goal = { text: "Saved objective", status: "active", updatedAt: new Date().toISOString() };
  useAppStore.setState({ activeGoal: goal });
  prepareGoalEditor(owner, goal);
  const close = vi.fn();
  render(<GoalPanel active onClose={close} />);
  const editor = screen.getByRole("textbox", { name: "目标" });
  expect((screen.getByRole("button", { name: "保存" }) as HTMLButtonElement).disabled).toBe(true);
  await fillGoalEditor(editor, "Unsaved objective");
  fireEvent.click(screen.getByRole("button", { name: "还原目标" }));
  expect(editor.textContent).toBe("Saved objective");
  await fillGoalEditor(editor, "Updated objective");
  fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
  await waitFor(() => expect(readGoalEditor(owner)).toMatchObject({ savedObjective: "Updated objective", busy: null }));
  expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({ conversation_id: owner, action: "set", text: "Updated objective" }), "goal");
  expect(useAppStore.getState().activeGoal?.text).toBe("Updated objective");
  expect(close).not.toHaveBeenCalled();
});

it("limits the primary Save hover treatment to a valid nonbusy editor while retaining its real receipt and owner", async () => {
  const goal = { text: "Saved objective", status: "active" };
  useAppStore.setState({ activeGoal: goal });
  prepareGoalEditor(owner, goal);
  const { container } = render(<div id="root"><style>{goalStyles}</style><GoalPanel active onClose={vi.fn()} /></div>);
  const save = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
  const style = container.querySelector("style")!;
  const hoverMedia = Array.from(style.sheet!.cssRules).find(rule => "cssRules" in rule && /hover\s*:\s*hover/.test(rule.cssText)) as CSSMediaRule;
  expect(hoverMedia).toBeDefined();
  const hoverRule = Array.from(hoverMedia.cssRules).find(rule => "selectorText" in rule && String(rule.selectorText).includes(".goal-panel-save")) as CSSStyleRule;
  expect(hoverRule).toBeDefined();
  expect(hoverRule.style.background).toBe("var(--codex-background-primary-solid-hover)");
  // CSSOM checks the guard; actual hover color and compositing are measured in Chromium.
  const eligibleSelector = hoverRule.selectorText.replace(":hover", "");
  expect(save.matches(eligibleSelector)).toBe(false);
  expect(getComputedStyle(save).height).toBe("28px");
  await fillGoalEditor(screen.getByRole("textbox", { name: "目标" }), "Updated objective");
  expect(save.matches(eligibleSelector)).toBe(true);
  save.setAttribute("aria-disabled", "true");
  expect(save.matches(eligibleSelector)).toBe(false);
  save.removeAttribute("aria-disabled");
  let resolveSave!: (result: CommandResultEvent) => void;
  vi.mocked(sendClientCommandAwaitResult).mockImplementationOnce(() => new Promise(resolve => { resolveSave = resolve; }));
  fireEvent.click(save);
  await waitFor(() => expect(save.getAttribute("aria-busy")).toBe("true"));
  expect(save.matches(eligibleSelector)).toBe(false);
  await act(async () => resolveSave(reply(owner, "Updated objective")));
  await waitFor(() => expect(readGoalEditor(owner)?.busy).toBeNull());
  expect(save.disabled).toBe(true);
  expect(useAppStore.getState()).toMatchObject({ conversationId: owner, draft: "Keep the original draft", activeGoal: { text: "Updated objective" } });
});

it("keeps an unsaved goal editor draft when the source objective changes and its tab closes", async () => {
  const goal = { text: "Saved objective", status: "active" };
  useAppStore.setState({ activeGoal: goal });
  prepareGoalEditor(owner, goal);
  const close = vi.fn();
  render(<GoalPanel active onClose={close} />);
  await fillGoalEditor(screen.getByRole("textbox", { name: "目标" }), "My unsaved goal edit");
  act(() => useAppStore.setState({ activeGoal: { text: "External objective", status: "active" } }));
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(readGoalEditor(owner)?.draft).toBe("My unsaved goal edit");
});

it("preserves formatted goal text and selection across reopening without creating composer mentions", async () => {
  const goal = { text: "Saved objective", status: "paused" };
  useAppStore.setState({ activeGoal: goal });
  prepareGoalEditor(owner, goal);
  const fence = String.fromCharCode(96).repeat(3);
  const draft = `**核对界面**\n\n[源码](file:///tmp/goal.ts)\n\n${fence}ts\nconst value = 1;\n${fence}`;
  updateGoalEditor(owner, { draft });
  const close = vi.fn();
  let view = render(<GoalPanel active onClose={close} />);
  const editor = screen.getByRole("textbox", { name: "目标" });
  expect(editor.querySelector("strong")?.textContent).toBe("核对界面");
  expect(editor.querySelector("pre code")?.textContent).toBe("const value = 1;");
  expect(editor.querySelector("a")?.getAttribute("href")).toBe("file:///tmp/goal.ts");
  expect(editor.querySelector("[data-composer-reference]")).toBeNull();
  const document = readGoalEditor(owner)!.document;
  expect(document?.selection).toBeTruthy();
  view.unmount();
  prepareGoalEditor(owner, goal);
  view = render(<GoalPanel active onClose={close} />);
  expect(readGoalEditor(owner)?.document).toEqual(document);
  expect(screen.getByRole("textbox", { name: "目标" }).querySelector("strong")?.textContent).toBe("核对界面");
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(readGoalEditor(owner)?.busy).toBeNull());
  expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({
    conversation_id: owner, text: draft, status: "active",
  }), "goal");
  expect(useAppStore.getState().draft).toBe("Keep the original draft");
});

it("keeps goal links as links when pasting and saves only the exact platform shortcut", async () => {
  const goal = { text: "", status: "paused" };
  useAppStore.setState({ activeGoal: goal });
  prepareGoalEditor(owner, goal);
  render(<GoalPanel active onClose={vi.fn()} />);
  const editor = screen.getByRole("textbox", { name: "目标" });
  pasteGoal(editor, "[源码](file:///tmp/goal.ts)");
  expect(editor.querySelector("a")?.getAttribute("href")).toBe("file:///tmp/goal.ts");
  expect(editor.querySelector("[data-composer-reference]")).toBeNull();
  fireEvent.keyDown(editor, { key: "s", ctrlKey: true, shiftKey: true });
  fireEvent.keyDown(editor, { key: "s", ctrlKey: true, isComposing: true });
  expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
  await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledOnce());
  expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({ text: "[源码](file:///tmp/goal.ts)" }), "goal");
});

it("allows reopening an already completed goal and closes only when an open goal becomes complete", () => {
  const goal = { text: "Saved completed objective", status: "complete" };
  useAppStore.setState({ activeGoal: goal });
  prepareGoalEditor(owner, goal);
  const close = vi.fn();
  render(<GoalPanel active onClose={close} />);
  expect(screen.getByRole("textbox", { name: "目标" }).textContent).toBe(goal.text);
  expect(close).not.toHaveBeenCalled();
  act(() => useAppStore.setState({ activeGoal: { ...goal, status: "active" } }));
  expect(close).not.toHaveBeenCalled();
  act(() => useAppStore.setState({ activeGoal: goal }));
  expect(close).toHaveBeenCalledOnce();
});

it("restores goal mode with the correct hidden task draft", () => {
  useAppStore.setState({ goalMode: true, draft: "Goal A", attachments: [{ id: "kept", name: "notes.txt", type: "text/plain", size: 0, status: "ready" }] });
  useAppStore.getState().snapshotWorkbenchState();
  useAppStore.setState({ conversationId: "other-goal-owner", ...emptyConversationWorkbenchState(), draft: "Ordinary B" });
  useAppStore.getState().restoreWorkbenchState(owner);
  expect(useAppStore.getState()).toMatchObject({ goalMode: true, draft: "Goal A", attachments: [{ id: "kept" }] });
});


it.each(["paused", "blocked", "usage_limited", "complete"])("editor saving a %s goal explicitly requests native active intent", async status => {
  const goal = { text: "Saved objective", status };
  useAppStore.setState({ activeGoal: goal });
  prepareGoalEditor(owner, goal);
  const close = vi.fn();
  render(<GoalPanel active onClose={close} />);
  await fillGoalEditor(screen.getByRole("textbox", { name: "目标" }), "Revised objective");
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(readGoalEditor(owner)).toMatchObject({ savedObjective: "Revised objective", busy: null }));
  expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({
    type: "conversation.goal.set", conversation_id: owner, action: "set", text: "Revised objective", status: "active",
  }), "goal");
  expect(useAppStore.getState().activeGoal).toMatchObject({ text: "Revised objective", status: "active" });
  expect(close).not.toHaveBeenCalled();
});

it("composer goal submission explicitly reactivates its original saved owner", async () => {
  useAppStore.setState({ activeGoal: { text: "Keep the original draft", status: "paused" }, goalMode: true });
  await submitComposerGoal(tr);
  expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({
    type: "conversation.goal.set", conversation_id: owner, action: "set", text: "Keep the original draft", status: "active",
  }), "goal");
  expect(useAppStore.getState()).toMatchObject({ activeGoal: { text: "Keep the original draft", status: "active" }, draft: "", goalMode: false });
});

it("keeps the unsaved editor and original goal after the real 4001-character rejection", async () => {
  const goal = { text: "Saved objective", status: "paused" };
  const draft = "中".repeat(4001);
  useAppStore.setState({ activeGoal: goal });
  prepareGoalEditor(owner, goal);
  const savedAtMs = readGoalEditor(owner)!.savedAtMs;
  vi.mocked(sendClientCommandAwaitResult).mockResolvedValueOnce({ type: "command.result", command: "goal", level: "error",
    message: "Goal exceeds the 4000-character limit.", data: { conversation_id: owner, goal: { text: goal.text, status: goal.status } } });
  render(<GoalPanel active onClose={vi.fn()} />);
  await fillGoalEditor(screen.getByRole("textbox", { name: "目标" }), draft);
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(pushToast).toHaveBeenCalledWith("Goal exceeds the 4000-character limit.", "error"));
  expect(readGoalEditor(owner)).toMatchObject({ draft, savedObjective: goal.text, sourceObjective: goal.text,
    savedAtMs, busy: null, pendingSourceObjective: null });
  expect(useAppStore.getState()).toMatchObject({ activeGoal: goal, draft: "Keep the original draft" });
  expect(screen.getByRole("textbox", { name: "目标" }).textContent).toBe(draft);
});

it("keeps composer goal text and attachments on a rejected save receipt", async () => {
  const draft = "中".repeat(4001);
  const attachment = { id: "kept", name: "notes.txt", type: "text/plain", size: 0, status: "ready" as const };
  useAppStore.setState({ draft, attachments: [attachment], goalMode: true });
  vi.mocked(sendClientCommandAwaitResult).mockResolvedValueOnce({ type: "command.result", command: "goal", level: "error",
    message: "Goal exceeds the 4000-character limit.", data: { conversation_id: owner, goal: {} } });
  await expect(submitComposerGoal(tr)).rejects.toThrow("4000-character");
  expect(useAppStore.getState()).toMatchObject({ draft, attachments: [attachment], goalMode: true, activeGoal: null });
});

it.each(["set", "clear"] as const)("late %s receipt cannot regress a newer real goal.updated for the same owner", async action => {
  let finish!: (result: CommandResultEvent) => void;
  vi.mocked(sendClientCommandAwaitResult).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const goal = { text: "Original objective", status: "active" };
  useAppStore.setState({ activeGoal: goal, conversations: [{ id: owner, title: "Goal owner", updatedAt: new Date().toISOString(),
    revision: 9, goal }] });
  const pending = updateThreadGoal(owner, action, action === "set" ? "First saved objective" : undefined, action === "set" ? "active" : undefined);
  const buffer = () => ({ push: vi.fn(), flush: vi.fn(), destroy: vi.fn() });
  expect(handleSessionEvent({ type: "goal.updated", conversation_id: owner, revision: 12, source: "model",
    goal: { id: "actual-newer-goal", text: "Newer committed objective", status: "blocked", tokens_used: 73,
      updated_at: new Date().toISOString() } } as ServerEvent,
    { textStreamBuffer: buffer(), thinkingStreamBuffer: buffer() })).toBe(true);
  finish(reply(owner, action === "clear" ? "" : "First saved objective", "active", 10));
  await pending;
  expect(useAppStore.getState().activeGoal).toMatchObject({ id: "actual-newer-goal", text: "Newer committed objective", status: "blocked", tokensUsed: 73 });
  expect(useAppStore.getState().conversations[0]).toMatchObject({ revision: 12,
    goal: { id: "actual-newer-goal", text: "Newer committed objective", status: "blocked", tokensUsed: 73 } });
});

it("materializes goal images, pasted text, and selection refs, consumes only goal inputs, and requires replacement confirmation", async () => {
  wsState.current = { sessionId: "session-goal-mat" };
  const materializedDir = "/mock/attachments/550e8400-e29b-41d4-a716-446655440000";
  const imagePath = `${materializedDir}/image-1.png`;
  const pastedPath = `${materializedDir}/pasted-text-1.txt`;
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (url.includes("/api/goal-attachments/materialize")) {
      requests.push({ url, body });
      return new Response(JSON.stringify({
        objective: `${String(body.objective)}\n\nReferenced pasted text files:\n- pasted text file: ${pastedPath}. Read this file before continuing.\n\nReferenced image files:\n- [Image #1]: ${imagePath}`,
        attachment_directory: materializedDir,
      }), { status: 200 });
    }
    if (url.includes("/api/goal-attachments/cleanup")) {
      requests.push({ url, body });
      return new Response(JSON.stringify({ removed: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ plugins: [] }), { status: 200 });
  }));

  const image = { id: "img-1", name: "screen.png", type: "image/png", size: 53770, status: "ready" as const,
    conversationId: owner, artifactId: "art-img-1", attachment: { artifact_id: "art-img-1", kind: "image", media_type: "image/png", file_name: "screen.png" } };
  const pasted = { id: "paste-1", name: "pasted-1.txt", type: "text/plain", size: 500, status: "ready" as const,
    conversationId: owner, artifactId: "art-paste-1", inputSource: "pasted_text" as const,
    attachment: { artifact_id: "art-paste-1", kind: "document", media_type: "text/plain", file_name: "pasted-1.txt", input_source: "pasted_text" } };
  const docKept = { id: "doc-kept", name: "notes.txt", type: "text/plain", size: 12, status: "ready" as const, conversationId: owner };
  const fileRef = { kind: "file" as const, name: "app.ts", path: "src/app.ts", text: "const x = 1;" };
  const mentionKept = { kind: "file" as const, name: "keep.ts", path: "src/keep.ts" };
  const quote = { id: "goal-quote", role: "assistant" as const, content: "Preserved quote" };

  useAppStore.setState({
    goalMode: true,
    activeGoal: null,
    draft: "Fix screenshot [app](plugin://my-plugin)",
    attachments: [image, pasted, docKept],
    selectedMentions: [fileRef, mentionKept],
    quotedMessage: quote,
  });

  await submitComposerGoal(tr);
  expect(requests).toHaveLength(1);
  expect(requests[0].url).toContain("/api/goal-attachments/materialize");
  expect(requests[0].body.objective).toContain("Fix screenshot app");
  expect(requests[0].body.objective).toContain("src/app.ts");
  expect(requests[0].body.image_attachments).toEqual([{ artifact_id: "art-img-1", filename: "screen.png", media_type: "image/png" }]);
  expect(requests[0].body.pasted_text_attachments).toEqual([{ artifact_id: "art-paste-1", filename: "pasted-1.txt" }]);
  expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({
    type: "conversation.goal.set",
    conversation_id: owner,
    text: expect.stringContaining(`- [Image #1]: ${imagePath}`),
  }), "goal");
  expect(useAppStore.getState()).toMatchObject({
    draft: "",
    goalMode: false,
    attachments: [docKept],
    selectedMentions: [mentionKept],
    quotedMessage: quote,
  });

  // Same text with a new image attachment must ask for replacement confirmation; canceling leaves state & dir untouched.
  vi.mocked(showConfirm).mockResolvedValueOnce(false);
  useAppStore.setState({
    activeGoal: { text: "Same objective", status: "active" },
    goalMode: true,
    draft: "Same objective",
    attachments: [image],
  });
  await submitComposerGoal(tr);
  expect(showConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: "替换当前目标？" }));
  expect(useAppStore.getState()).toMatchObject({ goalMode: true, draft: "Same objective", attachments: [image] });

  // Failed goal.set after materialization must clean up orphan directory and retain draft + image.
  vi.mocked(showConfirm).mockResolvedValueOnce(true);
  vi.mocked(sendClientCommandAwaitResult).mockResolvedValueOnce({
    type: "command.result", command: "goal", level: "error", message: "Goal update failed", data: { conversation_id: owner, goal: {} },
  });
  await expect(submitComposerGoal(tr)).rejects.toThrow("Goal update failed");
  expect(requests.at(-1)).toMatchObject({
    url: expect.stringContaining("/api/goal-attachments/cleanup"),
    body: { session_id: "session-goal-mat", conversation_id: owner, attachment_directory: materializedDir },
  });
  expect(useAppStore.getState()).toMatchObject({ goalMode: true, draft: "Same objective", attachments: [image] });
});

it("materializes >4000 unicode goals to file from GoalPanel (inline at 4000 emoji, file at 4001), resolves on cold reopen, and aborts across owner switch", async () => {
  wsState.current = { sessionId: "session-goal-panel" };
  const dir = "/mock/attachments/11111111-1111-4111-8111-111111111111";
  const filePath = `${dir}/goal-objective.md`;
  const reference = `Read the Codex goal objective file at ${filePath} before continuing.`;
  let persistedFileContent = "";
  const cleanupCalls: Record<string, unknown>[] = [];
  const materializeCalls: Record<string, unknown>[] = [];
  let resolveMaterialize!: (resp: Response) => void;
  let holdMaterialize = false;

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (url.includes("/api/goal-attachments/materialize")) {
      materializeCalls.push(body);
      persistedFileContent = String(body.objective);
      if (holdMaterialize) {
        return await new Promise<Response>(resolve => { resolveMaterialize = resolve; });
      }
      return new Response(JSON.stringify({ objective: reference, attachment_directory: dir }), { status: 200 });
    }
    if (url.includes("/api/goal-attachments/resolve")) {
      return new Response(JSON.stringify({ objective: persistedFileContent, materialized: true, path: filePath }), { status: 200 });
    }
    if (url.includes("/api/goal-attachments/cleanup")) {
      cleanupCalls.push(body);
      return new Response(JSON.stringify({ removed: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ plugins: [] }), { status: 200 });
  }));

  // 1. Exactly 4000 surrogate-pair emoji keeps inline save (zero materialize call).
  const initialGoal = { text: "Short initial goal", status: "active" };
  useAppStore.setState({ activeGoal: initialGoal });
  prepareGoalEditor(owner, initialGoal);
  const view = render(<GoalPanel active onClose={vi.fn()} />);
  const emoji4000 = "😀".repeat(4000);
  await fillGoalEditor(screen.getByRole("textbox", { name: "目标" }), emoji4000);
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(readGoalEditor(owner)?.savedObjective).toBe(emoji4000));
  expect(materializeCalls).toHaveLength(0);

  // 2. 4001 chars via Cmd/Ctrl+S materializes to goal-objective.md, saves short reference, and keeps full body.
  const longGoal = "长".repeat(4001);
  await fillGoalEditor(screen.getByRole("textbox", { name: "目标" }), longGoal);
  fireEvent.keyDown(screen.getByRole("textbox", { name: "目标" }), { key: "s", ctrlKey: true });
  await waitFor(() => expect(readGoalEditor(owner)).toMatchObject({ savedObjective: longGoal, sourceObjective: reference, busy: null }));
  expect(materializeCalls).toHaveLength(1);
  expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({
    conversation_id: owner, text: reference, status: "active",
  }), "goal");

  // 3. Simulated cold restart with empty editor/cache resolves full 4001-char text from goal-objective.md.
  view.unmount();
  clearGoalEditorCacheForTests();
  useAppStore.setState({ activeGoal: { text: reference, status: "active" } });
  const reopened = render(<GoalPanel active onClose={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole("textbox", { name: "目标" }).textContent).toBe(longGoal));
  expect((screen.getByRole("button", { name: "保存" }) as HTMLButtonElement).disabled).toBe(true);

  // 4. Switching conversation while materialization is in-flight aborts goal.set and cleans up orphan dir.
  holdMaterialize = true;
  vi.mocked(sendClientCommandAwaitResult).mockClear();
  const revisedLong = "新".repeat(4001);
  await fillGoalEditor(screen.getByRole("textbox", { name: "目标" }), revisedLong);
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(materializeCalls).toHaveLength(2));
  act(() => { useAppStore.setState({ conversationId: "other-conv", activeGoal: null }); });
  resolveMaterialize(new Response(JSON.stringify({ objective: `${reference}-v2`, attachment_directory: dir }), { status: 200 }));
  await waitFor(() => expect(cleanupCalls).toHaveLength(1));
  expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  reopened.unmount();
});

it("keeps long replacement previews separate from the confirmation message and submits full text", async () => {
  wsState.current = { sessionId: "session-goal-replace" };
  const longGoal = ["R29_LONG_OBJECTIVE_BEGIN", ...Array.from({ length: 160 }, () => "长😀 line with exact Unicode content"), "R29_LONG_OBJECTIVE_END"].join("\n");
  useAppStore.setState({
    goalMode: true,
    activeGoal: { text: "Existing paused goal", status: "paused" },
    draft: longGoal,
  });

  vi.mocked(showConfirm).mockResolvedValueOnce(false);
  await submitComposerGoal(tr);
  expect(showConfirm).toHaveBeenCalledWith(expect.objectContaining({
    title: "替换当前目标？",
    message: tr("此操作会保留聊天，并用当前输入内容替换已保存的目标。"),
    preview: longGoal,
    confirmLabel: "替换目标",
    cancelLabel: "取消",
  }));
  expect(useAppStore.getState()).toMatchObject({ activeGoal: { text: "Existing paused goal", status: "paused" }, draft: longGoal });
  expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();

  let materializeCalled = false;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as { objective?: string } : {};
    if (url.includes("/api/goal-attachments/materialize")) {
      materializeCalled = true;
      expect(body.objective).toBe(longGoal);
      return new Response(JSON.stringify({
        objective: "Read /mock/goal-objective.md",
        attachment_directory: "/mock",
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ plugins: [] }), { status: 200 });
  }));

  vi.mocked(showConfirm).mockResolvedValueOnce(true);
  await submitComposerGoal(tr);
  expect(materializeCalled).toBe(true);
  expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "conversation.goal.set",
      conversation_id: owner,
      action: "set",
      text: "Read /mock/goal-objective.md",
    }),
    "goal",
  );
});

it("FE8-08: renders GoalPanel loadError with working Retry button and prompts before sending a chat message with a paused goal", async () => {
  wsState.current = { sessionId: "session-goal-fe8-08" };
  const refObjective = "Read the Codex goal objective file at /tmp/goal.md before continuing.";
  let resolveCalls = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/goal-attachments/resolve")) {
      resolveCalls += 1;
      if (resolveCalls === 1) {
        return new Response("Objective file missing", { status: 404 });
      }
      return new Response(JSON.stringify({ objective: "Recovered goal body" }), { status: 200 });
    }
    return new Response(JSON.stringify({ plugins: [] }), { status: 200 });
  }));

  const goal = { text: refObjective, status: "paused" as const };
  useAppStore.setState({
    activeGoal: goal,
    runtimeCapabilities: { feature_flags: { goals: { enabled: true } } } as never,
  });
  prepareGoalEditor(owner, goal);

  const panelView = render(<GoalPanel active onClose={() => {}} />);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Objective file missing");

  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(readGoalEditor(owner)?.draft).toBe("Recovered goal body");
  expect(resolveCalls).toBe(2);
  panelView.unmount();

  // Resumable goal confirmation when sending an ordinary user message via sendChatMessage.
  const { sendChatMessage } = await import("../chat/send-chat-message");
  const sendSpy = vi.fn(() => true);
  vi.mocked(showConfirm).mockResolvedValueOnce(false);
  await sendChatMessage({
    conversationId: owner,
    displayContent: "Just asking a side question",
    backendContent: "Just asking a side question",
    transport: { send: sendSpy, sessionId: "session-goal-fe8-08" } as never,
  });
  expect(showConfirm).toHaveBeenCalledWith(expect.objectContaining({
    title: "继续已暂停的目标？",
    confirmLabel: tr("继续目标"),
    cancelLabel: "保持暂停",
  }));
  expect(sendClientCommandAwaitResult).not.toHaveBeenCalledWith(
    expect.objectContaining({ type: "conversation.goal.set", action: "resume" }),
    "goal",
  );
  expect(sendSpy).toHaveBeenCalledTimes(1);

  // The first accepted send started a turn. Finish that fixture turn before sending a new ordinary message.
  expect(useAppStore.getState().isStreaming).toBe(true);
  // Changing goal status to blocked re-enables confirmation; confirming resumes the goal.
  useAppStore.setState({ activeGoal: { text: refObjective, status: "blocked" }, isStreaming: false, activeTurnId: undefined });
  vi.mocked(showConfirm).mockResolvedValueOnce(true);
  await sendChatMessage({
    conversationId: owner,
    displayContent: "Continue the task",
    backendContent: "Continue the task",
    transport: { send: sendSpy, sessionId: "session-goal-fe8-08" } as never,
  });
  expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(
    expect.objectContaining({ type: "conversation.goal.set", conversation_id: owner, action: "resume" }),
    "goal",
  );
  expect(sendSpy).toHaveBeenCalledTimes(2);
  expect(useAppStore.getState().activeGoal?.status).toBe("active");
});
