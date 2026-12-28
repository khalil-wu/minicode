/* @vitest-environment jsdom */
import { beforeEach, describe, expect, it } from "vitest";
import { useAppStore } from "./index";
import type { TerminalSessionInfo } from "./types";

const session = (id: string, overrides: Partial<TerminalSessionInfo> = {}): TerminalSessionInfo => ({
  id, conversationId: "", workspaceRoot: "/workspace", cwd: "/workspace", shell: "/bin/zsh", status: "running", ...overrides,
});

describe("workspace terminal session lifecycle in the real store", () => {
  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({ conversationId: null, activeConversationDraftId: null, workingDirectory: "/workspace",
      terminalSessions: [], terminalSnapshots: {}, activeTerminalSessionId: null, conversationWorkbenchStates: {},
      conversationStreaming: {}, conversationAgentStates: {}, conversations: [], sideChats: {} });
  });

  it("retains created sessions and preserves active selection when a list arrives", () => {
    const store = useAppStore.getState();
    store.upsertTerminalSession(session("one"));
    store.upsertTerminalSession(session("two"));
    store.setActiveTerminalSession("two");
    store.setTerminalSessions([session("one"), session("two")]);
    expect(useAppStore.getState().terminalSessions.map(s => s.id)).toEqual(["one", "two"]);
    expect(useAppStore.getState().activeTerminalSessionId).toBe("two");
  });

  it("rejects another workspace, missing workspace identity, and conversation-owned sessions", () => {
    const store = useAppStore.getState();
    const foreign = [session("sibling", { workspaceRoot: "/workspace-other" }), session("missing", { workspaceRoot: undefined }),
      session("conversation", { conversationId: "conversation-1" }), session("child", { workspaceRoot: "/workspace/child" })];
    foreign.forEach(store.upsertTerminalSession);
    expect(useAppStore.getState().terminalSessions).toEqual([]);
    store.setTerminalSessions([session("local"), ...foreign]);
    expect(useAppStore.getState().terminalSessions.map(s => s.id)).toEqual(["local"]);
  });

  it("uses the captured root after the shell changes its current directory", () => {
    useAppStore.getState().upsertTerminalSession(session("one", { cwd: "/somewhere/else" }));
    expect(useAppStore.getState().terminalSessions[0]?.id).toBe("one");
  });

  it("clears the old active session on a workspace switch and rejects its late updates", () => {
    const store = useAppStore.getState();
    store.upsertTerminalSession(session("old"));
    store.setWorkingDirectory("/next");
    expect(useAppStore.getState()).toMatchObject({ terminalSessions: [], activeTerminalSessionId: null });
    store.upsertTerminalSession(session("old"));
    store.upsertTerminalSession(session("new", { workspaceRoot: "/next", cwd: "/next" }));
    expect(useAppStore.getState().terminalSessions.map(s => s.id)).toEqual(["new"]);
  });

  it("retains shell titles and task metadata across authoritative list refreshes", () => {
    const store = useAppStore.getState();
    store.upsertTerminalSession(session("one", { sessionKind: "task", taskLabel: "Build" }));
    store.setTerminalShellTitle("", "one", "zsh — Build");
    store.setTerminalSessions([session("one")]);
    expect(useAppStore.getState().terminalSessions[0]).toMatchObject({ rawShellTitle: "zsh — Build", sessionKind: "task", taskLabel: "Build" });
    store.setTerminalSessions([]);
    expect(useAppStore.getState().activeTerminalSessionId).toBeNull();
  });

  it("preserves existing conversation session isolation", () => {
    useAppStore.setState({ conversationId: "conversation-1" });
    const store = useAppStore.getState();
    store.setTerminalSessions([session("local"), session("own", { conversationId: "conversation-1" }),
      session("foreign", { conversationId: "conversation-2" })]);
    expect(useAppStore.getState().terminalSessions.map(s => s.id)).toEqual(["own"]);
    store.upsertTerminalSession(session("other", { conversationId: "conversation-2" }));
    expect(useAppStore.getState().terminalSessions.map(s => s.id)).toEqual(["own"]);
  });

  it("matches normalized aliases while retaining filesystem case rules", () => {
    const store = useAppStore.getState();
    store.upsertTerminalSession(session("alias", { workspaceRoot: "file:///workspace/./" }));
    store.upsertTerminalSession(session("different-case", { workspaceRoot: "/Workspace" }));
    expect(useAppStore.getState().terminalSessions.map(s => s.id)).toEqual(["alias"]);
  });
});
