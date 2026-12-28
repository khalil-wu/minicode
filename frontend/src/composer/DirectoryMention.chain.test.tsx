/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Composer } from "./Composer";
import { __clearMentionFileCacheForTests } from "./mention-cache";
import { useAppStore } from "../stores";
import { UserMessageEditor, type UserMessageEditDraft } from "../chat/cells/UserMessageEditor";
import { SideChatPanel } from "../panels/SideChatPanel";

const { search, send } = vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", { configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  return { search: vi.fn(), send: vi.fn() };
});
vi.mock("../chat/send-chat-message", async load => ({ ...await load<typeof import("../chat/send-chat-message")>(), sendChatMessage: send }));
vi.mock("../protocol/ws-outbox", async load => ({ ...await load<typeof import("../protocol/ws-outbox")>(),
  sendClientCommandAwaitResult: vi.fn(async () => ({ level: "success", data: {} })), sendClientCommand: vi.fn(() => true) }));
vi.mock("../protocol/workspace", () => ({ searchWorkspaceFiles: search, listWorkspaceTree: vi.fn(async () => ({ children: [] })) }));
vi.mock("./FooterRow", () => ({ FooterRow: () => null }));

beforeEach(() => {
  vi.clearAllMocks();
  __clearMentionFileCacheForTests();
  const rect = new DOMRect(0, 0, 600, 80);
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [rect] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => rect });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
  vi.spyOn(window, "scrollBy").mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ plugins: [] })));
  search.mockImplementation(async (_root, query) => query === "evi"
    ? [{ name: "evidence dir", path: "src/evidence dir", kind: "folder" }]
    : [{ name: "deep.md", path: "src/evidence dir/deep.md", kind: "file" }]);
  useAppStore.setState({ composerDraftsReady: true, composerPlainTextMode: false, conversationId: "mention-test", workingDirectory: "/repo",
    isConnected: true, currentModel: "gpt", isStreaming: false, messages: [], draft: "", richDraft: undefined, selectedMentions: [],
    slashPanelOpen: false, mentionPanelOpen: false, conversations: [], sideChats: {}, sideChatPendingContext: null });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function Edit() {
  const [draft, setDraft] = useState<UserMessageEditDraft>({ message: "", format: "markdown" });
  return <UserMessageEditor conversationId="mention-test" messageId="u1" draft={draft} allowEmptyMessage={false}
    onDraftChange={setDraft} onCancel={vi.fn()} onSubmit={send} />;
}

function renderEditor(owner: string) {
  render(owner === "main" ? <Composer /> : owner === "side" ? <SideChatPanel /> : <Edit />);
  return screen.findByRole("textbox");
}

function paste(input: HTMLElement, value: string) {
  fireEvent.paste(input, { clipboardData: { files: [], items: [], types: ["text/plain"], getData: () => value } });
}

it.each(["main", "side", "edit"])("keeps the %s editor in control while completing a directory and selecting a child", async owner => {
  const input = await renderEditor(owner);
  paste(input, "keep @evi");
  await screen.findByRole("option", { name: /evidence dir/ });
  fireEvent.keyDown(input, { key: "Tab" });
  expect(input.textContent).toBe("keep @src/evidence dir/");
  expect(input.querySelector("[data-composer-reference]")).toBeNull();
  await screen.findByRole("option", { name: /deep.md/ });
  expect(search).toHaveBeenLastCalledWith("/repo", "src/evidence dir/", 10, "all");
  fireEvent.keyDown(input, { key: "Tab" });
  await waitFor(() => expect(input.querySelectorAll("[data-composer-reference]")).toHaveLength(1));
  const node = input.querySelector<HTMLElement>("[data-composer-reference]")!;
  expect(JSON.parse(node.dataset.composerReference!)).toMatchObject({ kind: "file", path: "src/evidence dir/deep.md", workspaceRoot: "/repo" });
  expect(input.textContent).toContain("keep ");
  expect(input.textContent).not.toContain("@src/evidence");
  expect(screen.queryByRole("option")).toBeNull();
  expect(useAppStore.getState().selectedMentions).toHaveLength(owner === "main" ? 1 : 0);
  expect(send).not.toHaveBeenCalled();
});

it.each(["main", "side", "edit"])("keeps dismissed @ matches closed as the %s draft grows and accepts a fresh trigger", async owner => {
  search.mockImplementation(async (_root, query) => query === "evi"
    ? [{ name: "evidence", path: "evidence", kind: "folder" }]
    : [{ name: "deep.md", path: "evidence/deep.md", kind: "file" }]);
  const input = await renderEditor(owner);
  paste(input, "keep @evi");
  await screen.findByRole("option", { name: /evidence/ });
  fireEvent.keyDown(input, { key: "Tab" });
  await screen.findByRole("option", { name: /deep.md/ });
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.queryByRole("listbox")).toBeNull();
  paste(input, "deep");
  expect(input.textContent).toBe("keep @evidence/deep");
  expect(screen.queryByRole("listbox")).toBeNull();
  paste(input, ", @evi");
  await screen.findByRole("option", { name: /evidence/ });
  fireEvent.keyDown(input, { key: "Escape" });
  paste(input, "dence");
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(input.textContent).toBe("keep @evidence/deep, @evidence");
  expect(search).toHaveBeenCalledTimes(2);
  expect(send).not.toHaveBeenCalled();
});
