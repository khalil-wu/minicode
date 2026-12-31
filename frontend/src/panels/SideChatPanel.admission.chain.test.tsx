/* @vitest-environment jsdom */
import { File as NativeFile } from "node:buffer";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SideChatPanel } from "./SideChatPanel";
import { useAppStore, waitComposerDraftRecovery } from "../stores";
import { emptyComposerDraft, flushComposerDrafts, loadComposerDrafts, resetComposerDraftStorageForTests } from "../stores/composer-drafts";
import { registerWebSocketSender, resetPendingCommandResultsForTests } from "../protocol/ws-outbox";
import { resetPendingUserMessagesForTests } from "../chat/send-chat-message";
import { readLocalUserMessageFormat } from "../chat/local-user-message-formats";
import { hydrateMessages } from "../chat/transcript-hydration";
import { UserMessageCell } from "../chat/cells/UserMessageCell";
import { currentSettingsHost } from "../protocol/settings-host";
import { handleCommandResultEvent } from "../chat/command-result-events";
import { handleRuntimeEvent } from "../chat/runtime-events";
import { applyUserMessageQueueUpdate, handleSessionEvent } from "../chat/session-events";
import type { ClientCommand, CommandResultEvent, ServerEvent, UserMessageCommand } from "../protocol/events";
import type { CodeSelectionContext, ComposerAttachment, MessageContextRef } from "../stores/types";

const wire = vi.hoisted(() => ({ commands: [] as UserMessageCommand[], toast: vi.fn() }));
vi.hoisted(() => Object.defineProperty(window, "matchMedia", { configurable: true,
  value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "side-admission-session",
  send: (command: ClientCommand) => {
    if (command.type === "user_message") wire.commands.push(command);
    return true;
  }, subscribe: () => () => {},
}) }));
vi.mock("../composer/RichComposerEditor", async () => ({ RichComposerEditor: (await import("../../tests/support/literal-composer-editor")).LiteralComposerEditor }));
vi.mock("../composer/context-payload", () => ({ buildContextPayload: vi.fn(async () => ""),
  buildContextNativeAttachments: vi.fn(async () => ({ attachments: [], attachmentRefs: [], notes: "" })),
}));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: wire.toast }));

const root = "C:/side-admission", owner = "side-late";
const selection: CodeSelectionContext = { text: "original selected context", source: "original.ts", workspaceRoot: root };
const reference: MessageContextRef = { kind: "file", name: "original.ts", path: "original.ts", workspaceRoot: root };
const rich = (text: string) => ({ markdown: `**${text}**`, plainTextMode: false,
  document: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text, marks: [{ type: "strong" }] }] }] },
});
const attachment = (id: string): ComposerAttachment => ({ id, name: `${id}.png`, type: "image/png", size: 3,
  status: "ready", conversationId: owner, workspaceRoot: root, artifactId: `artifact-${id}`, dataUrl: `blob:${id}`,
  localFile: new File([new Uint8Array([0, 128, 255])], `${id}.png`, { type: "image/png", lastModified: 123 }),
  attachment: { id, artifact_id: `artifact-${id}`, file_name: `${id}.png`, media_type: "image/png", kind: "image" },
});
const result = (command: UserMessageCommand, data: Record<string, unknown>, level = "success"): CommandResultEvent => ({
  type: "command.result", command: "user_message", client_command_id: command.client_command_id,
  level, message: level === "error" ? "actual side rejection" : "", data: { conversation_id: owner,
    user_message_id: command.user_message_id, assistant_message_id: command.assistant_message_id, ...data },
});
const submit = () => fireEvent.click(screen.getByRole("button", { name: /^(发送|排队|引导)$/ }));
const prepare = async (streaming = false) => {
  const initialAttachment = attachment("original-side");
  const initialRich = rich("original side input");
  useAppStore.setState({ sideChats: { [owner]: { id: owner, workspaceRoot: root, parentConversationId: "main",
    messages: streaming ? [{ id: "previous-side-run", role: "assistant", content: "existing side work", timestamp: 1, artifacts: [], isStreaming: true }] : [],
    isStreaming: streaming, draft: initialRich.markdown, richDraft: initialRich,
    attachments: [initialAttachment], selectedContext: selection, contextRefs: [reference] } }, activeSideChatId: owner });
  const view = render(<SideChatPanel />);
  await waitFor(() => expect((screen.getByRole("button", { name: /^(发送|排队|引导)$/ }) as HTMLButtonElement).disabled).toBe(false));
  submit(); await waitFor(() => expect(wire.commands).toHaveLength(1));
  return { view, initialAttachment, initialRich, command: wire.commands[0] };
};

beforeEach(async () => {
  await waitComposerDraftRecovery();
  vi.stubGlobal("File", NativeFile);
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = vi.fn(() => "blob:restored-side-preview");
    static revokeObjectURL = vi.fn();
  });
  wire.commands = []; wire.toast.mockClear(); resetPendingUserMessagesForTests();
  useAppStore.setState({ ...emptyComposerDraft(), conversationId: "main", workingDirectory: root,
    conversations: [{ id: "main", title: "Main", workspaceRoot: root }], messages: [], conversationMessages: {},
    conversationStreaming: {}, conversationWorkbenchStates: {}, workspaceComposerDrafts: {}, retainedComposerInputs: {},
    activeConversationDraftId: null, conversationDrafts: {}, sideChats: {}, activeSideChatId: null, sideChatPendingContext: null,
    draft: "untouched main draft", isConnected: true, isStreaming: false, composerDraftsReady: true, composerPlainTextMode: true,
    pendingConversationSwitchId: null, pendingConversationCreateId: null, pendingPermissionModeChanges: {},
    pendingApproval: null, approvalQueue: [], pendingAskUser: null, askUserQueue: [], pendingDiffReview: null, diffReviewQueue: [],
    runtimeSession: null, turnDiffs: {}, followUpBehavior: "queue", sendShortcut: "enter" });
  await flushComposerDrafts(); await resetComposerDraftStorageForTests();
  registerWebSocketSender((command: ClientCommand) => {
    if (command.type === "conversation.create" || command.type === "conversation.delete") queueMicrotask(() => handleCommandResultEvent({
      type: "command.result", command: command.type, client_command_id: command.client_command_id, level: "success", message: "",
      data: { conversation_id: command.conversation_id, ...(command.type === "conversation.create" ? { side_chat_transcript: [] } : { deleted: true }) },
    }));
    return true;
  });
});
afterEach(async () => {
  cleanup();
  await act(async () => resetPendingCommandResultsForTests());
  registerWebSocketSender(null); resetPendingUserMessagesForTests();
  await flushComposerDrafts(); await resetComposerDraftStorageForTests(true);
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

it.each(["plan", "build"] as const)("keeps server-inherited %s for a new side owner missing from the main-only inventory", async mode => {
  const creates: ClientCommand[] = [];
  const buffers = { textStreamBuffer: { destroy: vi.fn(), flush: vi.fn(), push: vi.fn() },
    thinkingStreamBuffer: { destroy: vi.fn(), flush: vi.fn(), push: vi.fn() } } as never;
  useAppStore.setState({ agentMode: mode, permissionMode: "confirm", sideChatPendingContext: selection,
    conversations: [{ id: "main", title: "Main", workspaceRoot: root, agentMode: mode }],
    conversationInventoryInstanceId: null, conversationInventoryRevision: 0 });
  registerWebSocketSender(command => {
    if (command.type === "conversation.create") {
      creates.push(command);
      queueMicrotask(() => {
        handleSessionEvent({ type: "conversation.list", active_conversation_id: "main",
          inventory_instance_id: `side-mode-${mode}`, inventory_revision: 1,
          conversations: [{ id: "main", title: "Main", workspace_root: root, execution_cwd: root,
            agent_mode: mode, permission_mode: "confirm", revision: 1 }] } as ServerEvent, buffers);
        handleCommandResultEvent({ type: "command.result", command: "conversation.create",
          client_command_id: command.client_command_id, level: "success", message: "Conversation created.",
          data: { conversation_id: command.conversation_id, conversation_type: "side_chat",
            workspace_root: root, execution_cwd: root, source_conversation_id: "main", parent_conversation_id: "main",
            parent_message_index: null, side_chat_transcript: [], revision: 1, created: true, activated: false } });
      });
    }
    return true;
  });
  render(<SideChatPanel />);
  await waitFor(() => expect(creates).toHaveLength(1));
  const sideId = creates[0].conversation_id!;
  expect(creates[0]).toMatchObject({ conversation_type: "side_chat", source_conversation_id: "main",
    workspace_root: root, permission_mode: "confirm", activate: false });
  expect(creates[0]).not.toHaveProperty("agent_mode");
  act(() => useAppStore.getState().setSideChatDraft(sideId, "first side input"));
  await waitFor(() => expect((screen.getByRole("button", { name: "发送", exact: true }) as HTMLButtonElement).disabled).toBe(false));
  expect(useAppStore.getState().conversationWorkbenchStates[sideId]).toBeUndefined();
  expect(useAppStore.getState().conversations.some(item => item.id === sideId)).toBe(false);
  submit();
  await waitFor(() => expect(wire.commands).toHaveLength(1));
  const first = wire.commands[0];
  expect(first).toMatchObject({ conversation_id: sideId, workspace_root: root, content: expect.stringContaining("first side input") });
  expect(first).not.toHaveProperty("agent_mode");
  await act(async () => {
    handleCommandResultEvent(result(first, { conversation_id: sideId, admitted: true }));
    handleRuntimeEvent({ type: "agent.run.started", role: "main", run_id: "side-mode-running", conversation_id: sideId,
      message_id: first.assistant_message_id, turn_id: "side-mode-running" } as ServerEvent);
  });
  expect(useAppStore.getState().sideChats[sideId].isStreaming).toBe(true);
  const changedParentMode = mode === "plan" ? "build" : "plan";
  act(() => {
    useAppStore.setState({ agentMode: changedParentMode,
      conversations: [{ id: "main", title: "Main", workspaceRoot: root, agentMode: changedParentMode }] });
    useAppStore.getState().setSideChatDraft(sideId, "second side input");
  });
  await waitFor(() => expect((screen.getByRole("button", { name: "排队", exact: true }) as HTMLButtonElement).disabled).toBe(false));
  submit();
  await waitFor(() => expect(wire.commands).toHaveLength(2));
  expect(wire.commands[1]).toMatchObject({ conversation_id: sideId, workspace_root: root, queue_if_busy: true, streaming_behavior: "follow_up" });
  expect(wire.commands[1]).not.toHaveProperty("agent_mode");
  await act(async () => handleCommandResultEvent(result(wire.commands[1], { conversation_id: sideId, admitted: false, queued: true })));
  expect(useAppStore.getState()).toMatchObject({ conversationId: "main", agentMode: changedParentMode, permissionMode: "confirm", draft: "untouched main draft" });
  expect(useAppStore.getState().sideChats[sideId]).toMatchObject({ workspaceRoot: root, parentConversationId: "main", draft: "" });
});

it("consumes a late accepted side input after unmount while preserving every newer authored field", async () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const { view, initialAttachment, command } = await prepare();
  const newerRich = rich("newer side input"), newerAttachment = attachment("newer-side");
  const newerSelection = { ...selection, text: "new selected context" };
  const newerReference: MessageContextRef = { ...reference, path: "new.ts", name: "new.ts" };
  act(() => useAppStore.setState(state => ({ sideChats: { ...state.sideChats, [owner]: { ...state.sideChats[owner],
    draft: newerRich.markdown, richDraft: newerRich, selectedContext: newerSelection,
    contextRefs: [reference, newerReference], attachments: [initialAttachment, newerAttachment],
  } } })));
  await act(async () => resetPendingCommandResultsForTests());
  view.unmount();
  act(() => { handleCommandResultEvent(result(command, { admitted: true })); handleCommandResultEvent(result(command, { admitted: true })); });
  expect(useAppStore.getState().sideChats[owner]).toMatchObject({ draft: newerRich.markdown, richDraft: newerRich,
    selectedContext: newerSelection, contextRefs: [newerReference], attachments: [newerAttachment] });
  expect(revoke.mock.calls).toEqual([["blob:original-side"]]);
  expect(useAppStore.getState().draft).toBe("untouched main draft");
  await flushComposerDrafts();
  const saved = (await loadComposerDrafts()).find(record => record.owner.kind === "side" && record.owner.id === owner)!;
  expect(saved.draft.richDraft).toEqual(newerRich);
  expect(new Uint8Array(await saved.draft.attachments[0].localFile!.arrayBuffer())).toEqual(new Uint8Array([0, 128, 255]));
});

it("consumes only the original body on late native completion and retains its files and context", async () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const { view, initialAttachment, command } = await prepare();
  await act(async () => resetPendingCommandResultsForTests()); view.unmount();
  act(() => handleCommandResultEvent(result(command, { admitted: false, native_completion: "completed" })));
  expect(useAppStore.getState().sideChats[owner]).toMatchObject({ draft: "", richDraft: undefined,
    attachments: [initialAttachment], selectedContext: selection, contextRefs: [reference] });
  expect(revoke).not.toHaveBeenCalled();
});

it("keeps a newer rich body when the original native operation completes late", async () => {
  const { command } = await prepare();
  await act(async () => resetPendingCommandResultsForTests());
  const newerRich = rich("newer native body");
  act(() => useAppStore.getState().setSideChatDraft(owner, newerRich.markdown, newerRich));
  act(() => handleCommandResultEvent(result(command, { admitted: false, native_completion: "completed" })));
  expect(useAppStore.getState().sideChats[owner]).toMatchObject({ draft: newerRich.markdown, richDraft: newerRich });
});

it.each(["unknown", "refused"])("keeps the side draft and files when the late native outcome is %s", async completion => {
  const { view, command, initialAttachment, initialRich } = await prepare();
  await act(async () => resetPendingCommandResultsForTests()); view.unmount();
  act(() => handleCommandResultEvent(result(command, { admitted: false, native_completion: completion }, completion === "refused" ? "error" : "warning")));
  expect(useAppStore.getState().sideChats[owner]).toMatchObject({ draft: initialRich.markdown, richDraft: initialRich,
    attachments: [initialAttachment], selectedContext: selection, contextRefs: [reference] });
});

it("a real queue fact consumes the captured input without a result and its late result cannot release the next submission", async () => {
  const { command } = await prepare(true);
  act(() => applyUserMessageQueueUpdate({ type: "user_message.queue.updated", conversation_id: owner, status: "queued",
    message_id: command.assistant_message_id!, user_message_id: command.user_message_id, position: 1 }));
  expect(useAppStore.getState().sideChats[owner].draft).toBe("");
  act(() => useAppStore.getState().setSideChatDraft(owner, "second side input"));
  await waitFor(() => expect((screen.getByRole("button", { name: "排队" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "排队" })); await waitFor(() => expect(wire.commands).toHaveLength(2));
  const second = wire.commands[1];
  expect((screen.getByRole("button", { name: "排队" }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => handleCommandResultEvent(result(command, { admitted: false, queued: true })));
  expect((screen.getByRole("button", { name: "排队" }) as HTMLButtonElement).disabled).toBe(true);
  act(() => applyUserMessageQueueUpdate({ type: "user_message.queue.updated", conversation_id: owner, status: "queued",
    message_id: second.assistant_message_id!, user_message_id: second.user_message_id, position: 1 }));
  expect(useAppStore.getState().sideChats[owner].draft).toBe("");
});

it("a pre-admission start shows the run but cannot consume an input later cancelled before commit", async () => {
  const { command, initialAttachment, initialRich } = await prepare();
  act(() => handleRuntimeEvent({ type: "agent.run.started", role: "main", run_id: "side-pre-admission", conversation_id: owner,
    message_id: command.assistant_message_id, turn_id: "side-pre-admission" } as ServerEvent));
  expect(useAppStore.getState().sideChats[owner]).toMatchObject({ isStreaming: true, draft: initialRich.markdown,
    richDraft: initialRich, attachments: [initialAttachment], selectedContext: selection, contextRefs: [reference] });
  await act(async () => handleCommandResultEvent(result(command, { admitted: false, cancelled: true, reason: "user_interrupted" })));
  expect(useAppStore.getState().sideChats[owner]).toMatchObject({ draft: initialRich.markdown, richDraft: initialRich,
    attachments: [initialAttachment], selectedContext: selection, contextRefs: [reference] });
});

it("does not recreate a deleted side owner when its success arrives late", async () => {
  const { view, command } = await prepare();
  await act(async () => resetPendingCommandResultsForTests()); view.unmount();
  act(() => handleCommandResultEvent({ type: "command.result", command: "conversation.delete", level: "success", message: "",
    data: { conversation_id: owner, deleted: true } }));
  act(() => handleCommandResultEvent(result(command, { admitted: true })));
  expect(useAppStore.getState().sideChats[owner]).toBeUndefined();
  expect(useAppStore.getState().conversationMessages[owner]).toBeUndefined();
});

it("FE-SIDECHAT-SUBMITTED-FORMAT-FOLLOWS-PREFERENCE: pins rich and plain side-chat message formats across preference changes and hydration", async () => {
  const editorRange = { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 26 };
  const editorSelection: CodeSelectionContext = {
    text: "const lineOne = 'selected';",
    source: `${root}/selection.txt`,
    range: editorRange,
    workspaceRoot: root,
  };
  const serializedRichInput = String.raw`SIDE_LITERAL \[ordinary words\] \[中文 标签\]`;
  const renderedLiteral = "SIDE_LITERAL [ordinary words] [中文 标签]";
  const richDocument = {
    markdown: serializedRichInput,
    plainTextMode: false,
    document: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: renderedLiteral }] }] },
  };

  useAppStore.setState({
    composerPlainTextMode: false,
    draft: "UNSENT_MAIN_EDITOR_SIDECHAT",
    sideChats: {
      [owner]: {
        id: owner,
        workspaceRoot: root,
        parentConversationId: "main",
        messages: [],
        isStreaming: false,
        draft: serializedRichInput,
        richDraft: richDocument,
        selectedContext: editorSelection,
        contextRefs: [],
      },
    },
    activeSideChatId: owner,
  });

  const firstView = render(<SideChatPanel />);
  await waitFor(() => expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false));
  submit();
  await waitFor(() => expect(wire.commands).toHaveLength(1));

  const richCommand = wire.commands[0];
  expect(richCommand.user_message_format).toBe("markdown");
  expect(richCommand.display_content).toBe(serializedRichInput);
  expect(richCommand.context_refs).toEqual([expect.objectContaining({ path: `${root}/selection.txt`, range: editorRange })]);
  expect(await readLocalUserMessageFormat(currentSettingsHost().id, richCommand.user_message_id!)).toBe("markdown");

  await act(async () => {
    handleCommandResultEvent(result(richCommand, { admitted: true }));
  });

  const bubbleText = () => document.querySelector("[data-user-message-bubble]")?.textContent ?? "";
  await waitFor(() => expect(bubbleText()).toContain(renderedLiteral));
  expect(bubbleText()).not.toContain(String.raw`\[ordinary words\]`);
  expect(document.querySelector(".katex")).toBeNull();

  // Keep a separate unsent side draft and main draft intact while toggling the global plain-text preference.
  act(() => {
    useAppStore.getState().setSideChatDraft(owner, "UNSENT_SIDE_FORMAT_DRAFT");
    useAppStore.setState({ composerPlainTextMode: true });
  });
  expect(bubbleText()).toContain(renderedLiteral);
  expect(bubbleText()).not.toContain(String.raw`\[ordinary words\]`);

  act(() => {
    useAppStore.setState({ composerPlainTextMode: false });
  });
  expect(bubbleText()).toContain(renderedLiteral);
  expect(useAppStore.getState().draft).toBe("UNSENT_MAIN_EDITOR_SIDECHAT");
  expect(useAppStore.getState().sideChats[owner].draft).toBe("UNSENT_SIDE_FORMAT_DRAFT");
  firstView.unmount();

  // Hydration preserves the persisted user_message_format under plain-text preference.
  const [hydratedMessage] = hydrateMessages([{
    id: "hydrated-side-rich",
    role: "user",
    content: serializedRichInput,
    display_content: serializedRichInput,
    user_message_format: "markdown",
    timestamp: 100,
  }]);
  expect(hydratedMessage.localComposerFormat).toBe("markdown");

  act(() => {
    useAppStore.setState({ composerPlainTextMode: true });
  });
  const plainToggleHydrated = render(
    <UserMessageCell
      conversationId={owner}
      cell={{
        kind: "user_message",
        id: hydratedMessage.id,
        content: hydratedMessage.content,
        localComposerFormat: hydratedMessage.localComposerFormat,
        createdAt: hydratedMessage.timestamp,
      }}
    />,
  );
  expect(plainToggleHydrated.container.textContent).toContain(renderedLiteral);
  expect(plainToggleHydrated.container.textContent).not.toContain(String.raw`\[ordinary words\]`);
  plainToggleHydrated.unmount();

  // Plain-text mode positive control: literal backslashes remain escaped/raw even after switching back to rich mode.
  const plainOwner = "side-plain-owner";
  const plainTextPayload = String.raw`SIDE_PLAIN \[keep\] \\literal`;
  act(() => {
    useAppStore.setState({
      composerPlainTextMode: true,
      sideChats: {
        ...useAppStore.getState().sideChats,
        [plainOwner]: {
          id: plainOwner,
          workspaceRoot: root,
          parentConversationId: "main",
          messages: [],
          isStreaming: false,
          draft: "",
        },
      },
      activeSideChatId: plainOwner,
    });
  });

  render(<SideChatPanel />);
  const plainTextarea = screen.getByRole("textbox", { name: "侧边对话消息" });
  fireEvent.change(plainTextarea, { target: { value: plainTextPayload } });
  await waitFor(() => expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false));
  submit();
  await waitFor(() => expect(wire.commands).toHaveLength(2));

  const plainCommand = wire.commands[1];
  expect(plainCommand.user_message_format).toBe("plain");
  expect(await readLocalUserMessageFormat(currentSettingsHost().id, plainCommand.user_message_id!)).toBe("plain");
  await act(async () => {
    handleCommandResultEvent({
      ...result(plainCommand, { admitted: true }),
      data: { conversation_id: plainOwner, user_message_id: plainCommand.user_message_id, assistant_message_id: plainCommand.assistant_message_id, admitted: true },
    });
  });

  const plainBubbleText = () => document.querySelector("[data-user-message-bubble]")?.textContent ?? "";
  await waitFor(() => expect(plainBubbleText()).toContain(plainTextPayload));
  act(() => {
    useAppStore.setState({ composerPlainTextMode: false });
  });
  expect(plainBubbleText()).toContain(plainTextPayload);
});

it("AUDIT261205-FE-024: late side-chat slash menu receipt preserves newer draft and rich document while untouched draft still clears", async () => {
  const initialRich = rich("/com");
  useAppStore.setState({
    slashCommands: [{ name: "compact", command: "compact", label: "/compact", description: "压缩上下文", type: "local" }],
    sideChats: {
      [owner]: {
        id: owner,
        workspaceRoot: root,
        parentConversationId: "main",
        messages: [],
        isStreaming: false,
        draft: "",
      },
    },
    activeSideChatId: owner,
  });
  const view = render(<SideChatPanel />);
  const input = screen.getByRole("textbox", { name: "侧边对话消息" }) as HTMLTextAreaElement;
  await waitFor(() => expect((screen.getByRole("button", { name: "添加附件" }) as HTMLButtonElement).disabled).toBe(false));

  const selectCompactFromMenu = async () => {
    const option = await waitFor(() => {
      const node = document.querySelector(".composer-menu-name");
      expect(node?.textContent).toBe("/compact");
      return node as HTMLElement;
    });
    fireEvent.click(option);
  };

  // Case 1: menu slash submit, user edits draft before late receipt -> must NOT clear newer draft
  fireEvent.change(input, { target: { value: "/com", selectionStart: 4, selectionEnd: 4 } });
  await selectCompactFromMenu();
  await waitFor(() => expect(wire.commands).toHaveLength(1));
  expect(wire.commands[0].content).toBe("/compact");

  const newerRich = rich("new follow-up typed after menu click");
  act(() => useAppStore.getState().setSideChatDraft(owner, newerRich.markdown, newerRich));
  await act(async () => {
    handleCommandResultEvent(result(wire.commands[0], { admitted: false, native_completion: "completed" }));
  });
  expect(useAppStore.getState().sideChats[owner]).toMatchObject({
    draft: newerRich.markdown,
    richDraft: newerRich,
  });

  // Case 2: user edits away and back to identical text -> generation mismatch protects new draft
  fireEvent.change(input, { target: { value: "/com", selectionStart: 4, selectionEnd: 4 } });
  await selectCompactFromMenu();
  await waitFor(() => expect(wire.commands).toHaveLength(2));
  act(() => {
    useAppStore.getState().setSideChatDraft(owner, "/com extra");
    useAppStore.getState().setSideChatDraft(owner, "/com");
  });
  await act(async () => {
    handleCommandResultEvent(result(wire.commands[1], { admitted: false, native_completion: "completed" }));
  });
  expect(useAppStore.getState().sideChats[owner].draft).toBe("/com");

  // Case 3: untouched draft (even after pure selection move) clears normally on completed receipt
  act(() => useAppStore.getState().setSideChatDraft(owner, ""));
  fireEvent.change(input, { target: { value: "/com", selectionStart: 4, selectionEnd: 4 } });
  act(() => useAppStore.getState().setSideChatDraft(owner, "/com", initialRich));
  await selectCompactFromMenu();
  await waitFor(() => expect(wire.commands).toHaveLength(3));
  await act(async () => {
    handleCommandResultEvent(result(wire.commands[2], { admitted: false, native_completion: "completed" }));
  });
  expect(useAppStore.getState().sideChats[owner].draft).toBe("");
  expect(useAppStore.getState().sideChats[owner].richDraft).toBeUndefined();

  // Case 4: refused native slash receipt preserves original draft
  fireEvent.change(input, { target: { value: "/com", selectionStart: 4, selectionEnd: 4 } });
  await selectCompactFromMenu();
  await waitFor(() => expect(wire.commands).toHaveLength(4));
  await act(async () => {
    handleCommandResultEvent(result(wire.commands[3], { admitted: false, native_completion: "refused" }, "error"));
  });
  expect(useAppStore.getState().sideChats[owner].draft).toBe("/com");
  view.unmount();
});
