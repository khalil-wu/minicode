/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    value: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
});

import { useAppStore } from "./index";
import { emptyConversationWorkbenchState } from "./ui-slice";
import { MAX_INACTIVE_CONVERSATION_WORKBENCH_LRU } from "./workspace-slice";
import type { ConversationAgentState, ConversationMeta, TerminalSnapshotInfo } from "./types";

const makeAgentState = (label: string): ConversationAgentState => ({
  plan: { goal: label, steps: [] },
  todos: [{ id: `todo-${label}`, content: label, status: "completed" }],
  subagents: [],
  agentProgress: [],
});

const makeSnapshot = (id: string, conversationId: string, capturedAt: number): TerminalSnapshotInfo => ({
  id,
  conversationId,
  pid: 1000,
  shell: "/bin/zsh",
  cwd: "/workspace",
  status: "running",
  terminalMode: "pty",
  output: `output-${id}-${"x".repeat(128)}`,
  outputChars: 140,
  totalOutputChars: 140,
  outputStartCursor: 0,
  outputEndCursor: 140,
  truncated: false,
  capturedAt,
});

describe("workspace-slice parity (PERF-04 & W10CHK-08)", () => {
  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({
      appMode: "code",
      conversationId: "conv-active",
      conversations: [],
      conversationMessages: {},
      conversationHistoryPages: {},
      conversationStreaming: {},
      conversationWorkbenchStates: {},
      conversationAgentStates: {},
      turnDiffs: {},
      terminalSessions: [],
      terminalSnapshots: {},
      terminatingTerminalSessions: {},
      terminalRemovalFeedbackByConversation: {},
      fileBrowserRoots: {},
      sideChats: {},
      showBottomPanel: true,
      defaultTerminalLocation: "bottom",
      dockCollapsed: true,
      activeBottomTab: "terminal",
      rightPanelOpen: false,
      rightPanelExpanded: false,
      rightStackTab: "tasks",
    });
  });

  afterEach(() => {
    useAppStore.getState().setShowBottomPanel(true);
  });

  it("AUDIT261204-PERF-04: evicts inactive workbench/agent/diff/terminalSnapshots/fileBrowserRoots via cross-conversation LRU while pinning active, streaming, sideChats, and unsent drafts", () => {
    const totalInactive = MAX_INACTIVE_CONVERSATION_WORKBENCH_LRU + 4;
    const inactiveIds = Array.from({ length: totalInactive }, (_, index) => `conv-old-${index}`);
    const conversations: ConversationMeta[] = [
      { id: "conv-active", title: "Active", updatedAt: new Date(2026, 5, 30).toISOString() },
      ...inactiveIds.map((id, index) => ({
        id,
        title: id,
        updatedAt: new Date(2026, 0, index + 1).toISOString(),
      })),
    ];

    const conversationWorkbenchStates: Record<string, ReturnType<typeof emptyConversationWorkbenchState>> = {};
    const conversationAgentStates: Record<string, ConversationAgentState> = {};
    const turnDiffs: Record<string, { conversationId: string; turns: []; files: [] }> = {};
    const terminalSnapshots: Record<string, TerminalSnapshotInfo> = {};
    const terminalRemovalFeedbackByConversation: Record<string, { sessionId: string; message: string }> = {};
    const fileBrowserRoots: Record<string, string> = {};

    for (let index = 0; index < inactiveIds.length; index += 1) {
      const id = inactiveIds[index];
      const wb = emptyConversationWorkbenchState();
      wb.terminalSessions = [{
        id: `term-${id}`,
        conversationId: id,
        pid: 2000 + index,
        shell: "/bin/zsh",
        cwd: "/workspace",
        status: "running",
        terminalMode: "pty",
      }];
      wb.activeTerminalSessionId = `term-${id}`;
      // Oldest conversation conv-old-0 carries an unsent draft: draft must survive while heavy terminal cache is stripped.
      if (id === "conv-old-0") {
        wb.draft = "unsent important draft";
      }
      conversationWorkbenchStates[id] = wb;
      conversationAgentStates[id] = makeAgentState(id);
      turnDiffs[id] = { conversationId: id, turns: [], files: [] };
      terminalSnapshots[`term-${id}`] = makeSnapshot(`term-${id}`, id, 1000 + index);
      terminalRemovalFeedbackByConversation[id] = { sessionId: `term-${id}`, message: "retry" };
      fileBrowserRoots[`conversation:${id}`] = `/workspace/${id}`;
    }

    // Active conversation + streaming conversation conv-old-1 must stay pinned.
    conversationWorkbenchStates["conv-active"] = emptyConversationWorkbenchState();
    terminalSnapshots["term-active"] = makeSnapshot("term-active", "conv-active", 9999);

    useAppStore.setState({
      conversationId: "conv-active",
      conversations,
      conversationStreaming: { "conv-old-1": true },
      conversationWorkbenchStates,
      conversationAgentStates,
      turnDiffs: turnDiffs as never,
      terminalSnapshots,
      terminalRemovalFeedbackByConversation,
      fileBrowserRoots,
    });

    const evicted = useAppStore.getState().pruneInactiveConversationState({ preserveDrafts: true });
    const next = useAppStore.getState();

    // Streaming conv-old-1 and active conv-active are never evicted.
    expect(evicted).not.toContain("conv-active");
    expect(evicted).not.toContain("conv-old-1");
    expect(next.conversationWorkbenchStates["conv-active"]).toBeDefined();
    expect(next.terminalSnapshots["term-active"]).toBeDefined();
    expect(next.conversationAgentStates["conv-old-1"]).toBeDefined();
    expect(next.terminalSnapshots["term-conv-old-1"]).toBeDefined();

    // Oldest conv-old-0 was evicted: unsent draft preserved, but heavy terminalSessions/snapshots/agent/diff/feedback/browserRoot evicted.
    // The installed subscriber may have already pruned this owner during setState.
    expect(next.turnDiffs["conv-old-0"]).toBeUndefined();
    expect(next.conversationWorkbenchStates["conv-old-0"]?.draft).toBe("unsent important draft");
    expect(next.conversationWorkbenchStates["conv-old-0"]?.terminalSessions).toEqual([]);
    expect(next.conversationWorkbenchStates["conv-old-0"]?.activeTerminalSessionId).toBeNull();
    expect(next.conversationAgentStates["conv-old-0"]).toBeUndefined();
    expect(next.turnDiffs["conv-old-0"]).toBeUndefined();
    expect(next.terminalSnapshots["term-conv-old-0"]).toBeUndefined();
    expect(next.terminalRemovalFeedbackByConversation["conv-old-0"]).toBeUndefined();
    expect(next.fileBrowserRoots["conversation:conv-old-0"]).toBeUndefined();

    // Oldest non-draft conv-old-2 and conv-old-3 are completely evicted across all maps.
    expect(next.conversationWorkbenchStates["conv-old-2"]).toBeUndefined();
    expect(next.conversationAgentStates["conv-old-2"]).toBeUndefined();
    expect(next.terminalSnapshots["term-conv-old-2"]).toBeUndefined();

    // Most recent inactive conversations remain cached within LRU bound.
    const newestId = inactiveIds[inactiveIds.length - 1];
    expect(next.conversationWorkbenchStates[newestId]).toBeDefined();
    expect(next.conversationAgentStates[newestId]).toBeDefined();
    expect(next.terminalSnapshots[`term-${newestId}`]).toBeDefined();
  });

  it("AUDIT261204-W10CHK-08: collapses bottom dock when showBottomPanel=false, blocks bottom opens, and falls back terminal actions to right sidebar", () => {
    useAppStore.setState({
      appMode: "code",
      showBottomPanel: true,
      defaultTerminalLocation: "bottom",
      dockCollapsed: false,
      activeBottomTab: "terminal",
      rightPanelOpen: false,
      rightStackTab: "tasks",
    });

    // Disabling showBottomPanel immediately collapses the bottom drawer.
    useAppStore.getState().setShowBottomPanel(false);
    expect(useAppStore.getState()).toMatchObject({
      showBottomPanel: false,
      dockCollapsed: true,
    });

    // toggleDock and non-terminal openBottomTab cannot reopen the bottom drawer while hidden.
    useAppStore.getState().toggleDock();
    expect(useAppStore.getState().dockCollapsed).toBe(true);
    useAppStore.getState().openBottomTab("problems");
    expect(useAppStore.getState().dockCollapsed).toBe(true);

    // openTerminal / toggleTerminal / openBottomTab("terminal") automatically route to right sidebar even when defaultTerminalLocation is "bottom".
    useAppStore.getState().openTerminal();
    expect(useAppStore.getState()).toMatchObject({
      dockCollapsed: true,
      rightPanelOpen: true,
      rightStackTab: "terminal",
    });

    // toggleTerminal closes the right terminal panel instead of opening bottom.
    useAppStore.getState().toggleTerminal();
    expect(useAppStore.getState()).toMatchObject({
      dockCollapsed: true,
      rightPanelOpen: false,
    });

    // toggleTerminal again reopens right terminal panel.
    useAppStore.getState().toggleTerminal();
    expect(useAppStore.getState()).toMatchObject({
      dockCollapsed: true,
      rightPanelOpen: true,
      rightStackTab: "terminal",
    });

    // Re-enabling showBottomPanel allows opening the bottom dock again.
    useAppStore.getState().setShowBottomPanel(true);
    useAppStore.getState().openBottomTab("problems");
    expect(useAppStore.getState()).toMatchObject({
      showBottomPanel: true,
      dockCollapsed: false,
      activeBottomTab: "problems",
    });
  });
});
