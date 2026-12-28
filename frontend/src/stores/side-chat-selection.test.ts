/* @vitest-environment jsdom */
import { beforeEach, describe, expect, it } from "vitest";

import { useAppStore } from "./index";


describe("side-chat selected context", () => {
  beforeEach(() => {
    useAppStore.setState({
      sideChatOpen: false,
      sideChatPendingContext: null,
      sideChats: {},
      activeSideChatId: null,
      conversationId: "main",
      messages: [],
      workingDirectory: "/repo",
    });
  });

  it("opens the panel and consumes the selected text into the new thread", () => {
    const range = { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 19 };
    useAppStore.getState().openSideChatWithSelection("const answer = 42;", "src/app.ts", { range, workspaceRoot: "/repo" });

    expect(useAppStore.getState().sideChatOpen).toBe(true);
    expect(useAppStore.getState().sideChatPendingContext).toEqual({
      text: "const answer = 42;",
      source: "src/app.ts",
      workspaceRoot: "/repo", range,
    });

    useAppStore.getState().ensureSideChat("side-selection");
    const state = useAppStore.getState();
    expect(state.sideChatPendingContext).toBeNull();
    expect(state.sideChats["side-selection"]?.selectedContext).toEqual({
      text: "const answer = 42;",
      source: "src/app.ts",
      workspaceRoot: "/repo", range,
    });
  });

  it("updates the open side-chat thread when a new selection is requested", () => {
    useAppStore.getState().ensureSideChat("side-existing");
    useAppStore.setState({ sideChatOpen: true });
    useAppStore.getState().openSideChatWithSelection("new selection", "README.md");

    expect(useAppStore.getState().sideChats["side-existing"]?.selectedContext).toEqual({
      text: "new selection",
      source: "README.md",
      workspaceRoot: "/repo",
    });
  });

  it("updates only the active parent's side chat when another parent shares its workspace", () => {
    const firstContext = { text: "A selection", source: "src/app.ts", workspaceRoot: "/repo" };
    useAppStore.getState().ensureSideChat("side-A", { workspaceRoot: "/repo", permissionMode: "confirm", parentConversationId: "main-A" });
    useAppStore.getState().setSideChatDraft("side-A", "A unsent draft");
    useAppStore.getState().ensureSideChat("side-B", { workspaceRoot: "/repo", permissionMode: "confirm", parentConversationId: "main-B" });
    useAppStore.getState().setSideChatDraft("side-B", "B unsent draft");
    useAppStore.setState((state) => ({ conversationId: "main-B", sideChatOpen: true, activeSideChatId: "side-B",
      sideChats: { ...state.sideChats, "side-A": { ...state.sideChats["side-A"], selectedContext: firstContext } } }));
    const first = useAppStore.getState().sideChats["side-A"];
    const range = { startLineNumber: 6, startColumn: 1, endLineNumber: 6, endColumn: 12 };

    useAppStore.getState().openSideChatWithSelection("B selection", "src/app.ts", { range });

    expect(useAppStore.getState().sideChats["side-A"]).toBe(first);
    expect(useAppStore.getState().sideChats["side-B"]).toMatchObject({ draft: "B unsent draft", parentConversationId: "main-B",
      selectedContext: { text: "B selection", source: "src/app.ts", workspaceRoot: "/repo", range } });
    expect(useAppStore.getState().activeSideChatId).toBe("side-B");
    expect(useAppStore.getState().conversationId).toBe("main-B");
    expect(useAppStore.getState().messages).toEqual([]);
  });

  it("reopens the current parent's retained side chat and leaves another parent's active chat unchanged", () => {
    for (const owner of ["A", "B"]) {
      useAppStore.getState().ensureSideChat(`side-${owner}`, { workspaceRoot: "/repo", permissionMode: "confirm", parentConversationId: `main-${owner}` });
      useAppStore.getState().setSideChatDraft(`side-${owner}`, `${owner} unsent draft`);
    }
    useAppStore.setState({ conversationId: "main-B", sideChatOpen: false, activeSideChatId: "side-A" });
    const first = useAppStore.getState().sideChats["side-A"];
    useAppStore.getState().openSideChatWithSelection("B reopened selection", "src/app.ts");
    expect(useAppStore.getState().sideChats["side-A"]).toBe(first);
    expect(useAppStore.getState().activeSideChatId).toBe("side-B");
    expect(useAppStore.getState().sideChats["side-B"]).toMatchObject({ draft: "B unsent draft", selectedContext: { text: "B reopened selection" } });
    expect(useAppStore.getState().sideChatPendingContext).toBeNull();
  });

  it("queues a new side context instead of using a different parent's thread in the same workspace", () => {
    useAppStore.getState().ensureSideChat("side-A", { workspaceRoot: "/repo", permissionMode: "confirm", parentConversationId: "main-A" });
    useAppStore.setState({ conversationId: "main-B", sideChatOpen: true, activeSideChatId: "side-A" });
    const first = useAppStore.getState().sideChats["side-A"];
    useAppStore.getState().openSideChatWithSelection("B new selection", "src/app.ts");
    expect(useAppStore.getState().sideChats["side-A"]).toBe(first);
    expect(useAppStore.getState().sideChatPendingContext).toMatchObject({ text: "B new selection", workspaceRoot: "/repo" });
    useAppStore.getState().ensureSideChat("side-B", { workspaceRoot: "/repo", permissionMode: "confirm", parentConversationId: "main-B" });
    expect(useAppStore.getState().sideChats["side-B"]).toMatchObject({ parentConversationId: "main-B", selectedContext: { text: "B new selection" } });
    expect(useAppStore.getState().sideChatPendingContext).toBeNull();
  });

  it("resumes the existing side-chat message without unpausing the main conversation", () => {
    useAppStore.setState({
      conversationId: "main", isPaused: true, conversationMessages: {},
      sideChats: { side: { id: "side", draft: "", isStreaming: false, messages: [
        { id: "side-answer", role: "assistant", content: "partial", blocks: [], artifacts: [], timestamp: 1 },
      ] } },
    });
    useAppStore.getState().resumeStreaming("side", [], "side-answer", "side-turn");
    const state = useAppStore.getState();
    expect(state.isPaused).toBe(true);
    expect(state.sideChats.side.isStreaming).toBe(true);
    expect(state.sideChats.side.messages).toHaveLength(1);
    expect(state.sideChats.side.messages[0]).toMatchObject({ id: "side-answer", isStreaming: true, turnId: "side-turn" });
    expect(state.conversationMessages.side).toBeUndefined();
  });
});
