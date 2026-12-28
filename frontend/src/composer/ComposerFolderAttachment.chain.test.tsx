/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ send: vi.fn(async (_options: Parameters<typeof import("../chat/send-chat-message").sendChatMessage>[0]) => true), native: vi.fn(), toast: vi.fn() }));
vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { configurable: true,
  value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
vi.mock("../chat/send-chat-message", () => ({ sendChatMessage: mocks.send, isConversationMessageAwaitingReceipt: () => false }));
vi.mock("./context-payload", async load => ({ ...await load<typeof import("./context-payload")>(), buildContextNativeAttachments: mocks.native }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: mocks.toast }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "folder-session" }) }));
vi.mock("./FooterRow", () => ({ FooterRow: ({ onSend, sendState }: { onSend: () => void; sendState: string }) =>
  <button onClick={onSend} data-send-state={sendState}>Send folder draft</button> }));
vi.mock("./ProjectScopePicker", () => ({ ProjectScopePicker: () => null }));
vi.mock("./RichComposerEditor", async () => ({ RichComposerEditor: (await import("../../tests/support/literal-composer-editor")).LiteralComposerEditor }));

import { Composer } from "./Composer";
import { useAppStore } from "../stores";
import { emptyComposerDraft } from "../stores/composer-drafts";
import type { ComposerAttachment } from "../stores/types";

const pickedFolder = (): ComposerAttachment => ({ id: "picked-folder", name: "assets", type: "inode/directory", size: 0, status: "ready",
  contextRef: { kind: "folder", name: "assets", path: "/project/assets/", workspaceRoot: "/project" } });

beforeEach(() => {
  mocks.send.mockClear(); mocks.native.mockReset(); mocks.toast.mockClear();
  mocks.native.mockImplementation(async (_refs, _session, owner) => ({ attachments: [], attachmentRefs: [], notes: "", conversationId: owner }));
  useAppStore.setState({ ...emptyComposerDraft(), conversationId: "folder-owner", activeConversationDraftId: null, workingDirectory: "/project",
    composerPlainTextMode: true, composerDraftsReady: true, isConnected: true, isStreaming: false, currentModel: "fixture", availableModels: ["fixture"],
    conversations: [{ id: "folder-owner", title: "Folder owner", updatedAt: "2026-11-15", workspaceRoot: "/project" }],
    conversationWorkbenchStates: {}, workspaceComposerDrafts: {}, conversationDrafts: {}, retainedComposerInputs: {},
    pendingConversationSwitchId: null, pendingConversationCreateId: null, conversationHydration: {}, messages: [], sideChats: {},
    pendingApproval: null, approvalQueue: [], pendingAskUser: null, askUserQueue: [], pendingDiffReview: null, diffReviewQueue: [],
    slashCommands: [], slashPanelOpen: false, mentionPanelOpen: false, runtimeCapabilities: null, activeGoal: null, agentMode: "build" });
});
afterEach(() => { cleanup(); useAppStore.setState({ isConnected: false }); });

it("sends a folder-only draft as path context without a fabricated upload owner", async () => {
  const folder = pickedFolder(); useAppStore.setState({ attachments: [folder] });
  render(<Composer />);
  expect(screen.getByRole("button", { name: "Send folder draft" }).getAttribute("data-send-state")).toBe("idle");
  expect(screen.getByText("文件夹")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Send folder draft" }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
  expect(mocks.native.mock.calls[0]).toEqual([[folder.contextRef], "folder-session", "folder-owner", "/project"]);
  expect(mocks.send.mock.calls[0][0]).toMatchObject({ backendContent: "Directory reference: /project/assets/", displayContent: "",
    attachments: [], contextRefs: [folder.contextRef], conversationId: "folder-owner" });
  expect(folder.conversationId).toBeUndefined(); expect(folder.attachment).toBeUndefined();
});

it("uses the same path context chain for picked directories and explicit directory mentions", async () => {
  const folder = pickedFolder(), mention = { kind: "folder" as const, name: "other", path: "/project/other/" };
  useAppStore.setState({ draft: "inspect folders", attachments: [folder], selectedMentions: [mention] });
  render(<Composer />);
  fireEvent.click(screen.getByRole("button", { name: "Send folder draft" }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
  expect(mocks.native.mock.calls[0][0]).toEqual([mention, folder.contextRef]);
  expect(mocks.send.mock.calls[0][0]).toMatchObject({ backendContent: "Directory reference: /project/other/\n\nDirectory reference: /project/assets/\n\ninspect folders",
    contextRefs: [mention, folder.contextRef] });
});

it("keeps upload admission strict when a folder is attached beside an unfinished file", async () => {
  useAppStore.setState({ draft: "keep draft", attachments: [pickedFolder(), { id: "uploading", name: "keep.bin", type: "application/octet-stream", size: 2,
    status: "uploading", conversationId: "folder-owner" }] });
  render(<Composer />);
  fireEvent.click(screen.getByRole("button", { name: "Send folder draft" }));
  await act(async () => {});
  expect(mocks.send).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("keep draft");
  expect(mocks.toast).toHaveBeenCalledWith("“keep.bin”仍在上传，请等待完成后发送。", "warning", 3500);
});
