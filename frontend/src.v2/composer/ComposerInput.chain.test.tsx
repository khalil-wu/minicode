/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  return { selected: "file:src/input.ts", send: vi.fn(() => true) };
});
vi.mock("../protocol/ws-outbox", async (original) => ({ ...await original<typeof import("../protocol/ws-outbox")>(), sendClientCommand: mocks.send }));
vi.mock("./MenuOverlay", () => ({ MenuOverlay: ({ open, kind, filter, onSelect }: { open: boolean; kind: string; filter: string; onSelect: (v: string) => void }) => open ? <button data-filter={filter} data-kind={kind} onClick={() => onSelect(mocks.selected)}>Select context</button> : null }));
vi.mock("./FooterRow", () => ({ FooterRow: () => null }));
vi.mock("./ActionChipRegion", () => ({ ContextChipRegion: () => null }));
vi.mock("./AttachmentStrip", () => ({ AttachmentStrip: () => null }));
import { useAppStore } from "../stores";
// These cases exercise the supported literal-input mode. Rich editing has its own document/IME suite.
beforeEach(() => useAppStore.setState({ composerPlainTextMode: true }));
vi.mock("./RichComposerEditor", async () => ({ RichComposerEditor: (await import("../../tests/support/literal-composer-editor")).LiteralComposerEditor }));

import { Composer, loadComposerMenuOverlay, loadPromptHistoryOverlay } from "./Composer";
import { SideChatPanel } from "../panels/SideChatPanel";
import { appendPromptHistory } from "./prompt-history";

beforeAll(async () => {
  await Promise.all([loadComposerMenuOverlay(), loadPromptHistoryOverlay()]);
});

beforeEach(() => {
  localStorage.clear();
  mocks.selected = "file:src/input.ts";
  useAppStore.setState({ conversationId: "caret-owner", workingDirectory: "C:/original", draft: "", sideChats: {}, sideChatPendingContext: null,
    isConnected: false, isStreaming: false, currentModel: "gpt", sendShortcut: "enter", availableSkills: [{ name: "review", path: "C:/skills/review", description: "Review" }],
    selectedSkills: [], selectedMentions: [], attachments: [], slashPanelOpen: false, mentionPanelOpen: false, slashCommands: [], activeGoal: null,
    pendingApproval: null, approvalQueue: [], pendingAskUser: null, askUserQueue: [], pendingDiffReview: null, diffReviewQueue: [], quotedMessage: null });
});
afterEach(cleanup);

const typeAtCaret = (input: HTMLTextAreaElement, value: string, caret: number) => {
  fireEvent.change(input, { target: { value, selectionStart: caret, selectionEnd: caret } });
};

describe("actual composer input consumers", () => {
  it("does not recall another conversation's unsent draft after changing the owner", () => {
    appendPromptHistory({ conversationId: "caret-owner", workspaceRoot: "C:/original" }, "history entry");
    render(<Composer />);
    const input = screen.getByRole("textbox", { name: "消息输入" }) as HTMLTextAreaElement;
    // Empty draft enters history on ArrowUp; switching owner resets history cursor so ArrowDown never leaks old owner's draft.
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(useAppStore.getState().draft).toBe("history entry");
    act(() => useAppStore.setState({ conversationId: "other-owner", draft: "", richDraft: undefined }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "消息输入" }), { key: "ArrowDown" });
    expect(useAppStore.getState().draft).toBe("");
  });
  it("reuses prompt history through the real input with a caret at the recalled end", async () => {
    Element.prototype.scrollIntoView = vi.fn();
    appendPromptHistory({ conversationId: "caret-owner", workspaceRoot: "C:/original" }, "recalled prompt");
    render(<Composer />);
    const input = screen.getByRole("textbox", { name: "消息输入" }) as HTMLTextAreaElement;
    typeAtCaret(input, "current draft", 3);
    fireEvent.keyDown(input, { key: "r", ctrlKey: true });
    fireEvent.click(screen.getByRole("option", { name: "recalled prompt" }));
    expect(useAppStore.getState().draft).toBe("recalled prompt");
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe("recalled prompt".length);
  });
  it("selects the mention at the caret, preserves following text and keeps the chosen line range", () => {
    render(<Composer />);
    const input = screen.getByRole("textbox", { name: "消息输入" }) as HTMLTextAreaElement;
    const token = "@input#L4-L8";
    typeAtCaret(input, `review ${token} after @later`, 7 + token.length);
    expect(screen.getByRole("button", { name: "Select context" }).getAttribute("data-filter")).toBe(token);
    fireEvent.click(screen.getByRole("button", { name: "Select context" }));
    expect(useAppStore.getState().draft).toBe("review [input.ts#4-8](src/input.ts#4-8)  after @later");
    expect(useAppStore.getState().selectedMentions[0]).toMatchObject({ path: "src/input.ts#4-8", kind: "file" });
    expect(input.selectionStart).toBe("review [input.ts#4-8](src/input.ts#4-8) ".length);
    expect(document.activeElement).toBe(input);
  });

  it("selects a skill at the caret without erasing the suffix", () => {
    render(<Composer />);
    const input = screen.getByRole("textbox", { name: "消息输入" }) as HTMLTextAreaElement;
    typeAtCaret(input, "please $review carefully", 14);
    expect(screen.getByRole("button", { name: "Select context" }).getAttribute("data-kind")).toBe("skill");
    mocks.selected = `skill-path:${encodeURIComponent("C:/skills/review")}`;
    fireEvent.click(screen.getByRole("button", { name: "Select context" }));
    expect(useAppStore.getState().draft).toBe("please [$review](C:/skills/review)  carefully");
    expect(useAppStore.getState().selectedSkills[0].name).toBe("review");
    expect(input.selectionStart).toBe("please [$review](C:/skills/review) ".length);
  });

  it.each([
    ["skill", "$review", `skill-path:${encodeURIComponent("C:/skills/review")}`, "[$review](C:/skills/review)"],
    ["mention", "@input", "file:src/input.ts", "[input.ts](src/input.ts)"],
  ])("gives the current %s token ownership over an already open prompt slash menu", (kind, token, selected, inserted) => {
    useAppStore.setState({ slashCommands: [{ name: "prompts:pua", command: "prompts:pua", label: "/prompts:pua", type: "template", description: "Prompt" }] });
    render(<Composer />);
    const input = screen.getByRole("textbox", { name: "消息输入" }) as HTMLTextAreaElement;
    typeAtCaret(input, "/prompts:pua", "/prompts:pua".length);
    expect(screen.getByRole("button", { name: "Select context" }).getAttribute("data-kind")).toBe("slash");

    const prefix = "/prompts:pua 正文 ";
    typeAtCaret(input, `${prefix}${token} suffix`, prefix.length + token.length);
    const option = screen.getByRole("button", { name: "Select context" });
    expect(option.getAttribute("data-kind")).toBe(kind);
    expect(option.getAttribute("data-filter")).toBe(token);
    expect(useAppStore.getState().slashPanelOpen).toBe(false);
    expect(useAppStore.getState().mentionPanelOpen).toBe(kind === "mention");
    mocks.selected = selected;
    fireEvent.click(option);
    expect(useAppStore.getState().draft).toBe(`${prefix}${inserted}  suffix`);
    expect(input.selectionStart).toBe(`${prefix}${inserted} `.length);
    expect(screen.queryByRole("button", { name: "Select context" })).toBeNull();
  });

  it("tracks caret movement and closes the picker for selected text and active composition", () => {
    render(<Composer />);
    const input = screen.getByRole("textbox", { name: "消息输入" }) as HTMLTextAreaElement;
    typeAtCaret(input, "@input suffix", 6);
    expect(screen.getByRole("button", { name: "Select context" })).toBeTruthy();
    input.setSelectionRange(0, 6); fireEvent.select(input);
    expect(screen.queryByRole("button", { name: "Select context" })).toBeNull();
    input.setSelectionRange(6, 6); fireEvent.select(input);
    expect(screen.getByRole("button", { name: "Select context" })).toBeTruthy();
    fireEvent.compositionStart(input);
    expect(screen.queryByRole("button", { name: "Select context" })).toBeNull();
    fireEvent.compositionEnd(input);
    expect(screen.getByRole("button", { name: "Select context" })).toBeTruthy();
  });

  it("keeps a side chat's caret selection, suffix and original workspace separate from the main draft", () => {
    useAppStore.setState({ draft: "main draft" });
    render(<SideChatPanel />);
    const input = screen.getByRole("textbox", { name: "侧边对话消息" }) as HTMLTextAreaElement;
    typeAtCaret(input, "side @input#4 after", 13);
    fireEvent.click(screen.getByRole("button", { name: "Select context" }));
    const side = Object.values(useAppStore.getState().sideChats)[0];
    expect(side.draft).toBe("side [input.ts#4](src/input.ts#4)  after");
    expect(side.contextRefs[0]).toMatchObject({ path: "src/input.ts#4", workspaceRoot: "C:/original" });
    expect(useAppStore.getState().draft).toBe("main draft");
    expect(input.selectionStart).toBe("side [input.ts#4](src/input.ts#4) ".length);
  });

  it("opens an explicit side context picker and removes only its appended token", () => {
    render(<SideChatPanel />);
    const input = screen.getByRole("textbox", { name: "侧边对话消息" }) as HTMLTextAreaElement;
    typeAtCaret(input, "side note", 4);
    fireEvent.click(screen.getByRole("button", { name: "添加上下文" }));
    expect(input.selectionStart).toBe(input.value.length);
    fireEvent.click(screen.getByRole("button", { name: "Select context" }));
    expect(Object.values(useAppStore.getState().sideChats)[0].draft).toBe("side note [input.ts](src/input.ts) ");
  });

  it("ignores modified and IME ArrowUp/ArrowDown keys while keeping unmodified empty-draft recall intact", () => {
    appendPromptHistory({ conversationId: "caret-owner", workspaceRoot: "C:/original" }, "older prompt");
    render(<Composer />);
    const input = screen.getByRole("textbox", { name: "消息输入" }) as HTMLTextAreaElement;
    typeAtCaret(input, "R34_SELECTION_KEEP", "R34_SELECTION_KEEP".length);

    for (const mod of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }, { isComposing: true }]) {
      const dispatched = fireEvent.keyDown(input, { key: "ArrowUp", ...mod });
      expect(dispatched).toBe(true);
      expect(useAppStore.getState().draft).toBe("R34_SELECTION_KEEP");
    }

    fireEvent.compositionStart(input);
    expect(fireEvent.keyDown(input, { key: "ArrowUp" })).toBe(true);
    expect(useAppStore.getState().draft).toBe("R34_SELECTION_KEEP");
    fireEvent.compositionEnd(input);

    // FE-030: non-empty authored draft must NEVER be replaced on unmodified ArrowUp.
    expect(fireEvent.keyDown(input, { key: "ArrowUp" })).toBe(true);
    expect(useAppStore.getState().draft).toBe("R34_SELECTION_KEEP");

    // Clearing draft allows unmodified ArrowUp to enter history and ArrowDown to restore empty draft.
    typeAtCaret(input, "", 0);
    for (const mod of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }, { isComposing: true }]) {
      expect(fireEvent.keyDown(input, { key: "ArrowUp", ...mod })).toBe(true);
      expect(useAppStore.getState().draft).toBe("");
    }
    const recalled = fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(recalled).toBe(false);
    expect(useAppStore.getState().draft).toBe("older prompt");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(useAppStore.getState().draft).toBe("");
  });

  it("AUDIT261205-FE-030: gates ArrowUp history recall on empty draft + end caret and stops recalling after editing a recalled entry", () => {
    appendPromptHistory({ conversationId: "caret-owner", workspaceRoot: "C:/original" }, "oldest prompt");
    appendPromptHistory({ conversationId: "caret-owner", workspaceRoot: "C:/original" }, "recent prompt");
    render(<Composer />);
    const input = screen.getByRole("textbox", { name: "消息输入" }) as HTMLTextAreaElement;

    // Non-empty single-line draft at start, middle, end, or range selection never recalls
    typeAtCaret(input, "my draft", 0);
    expect(fireEvent.keyDown(input, { key: "ArrowUp" })).toBe(true);
    expect(useAppStore.getState().draft).toBe("my draft");
    typeAtCaret(input, "my draft", 4);
    expect(fireEvent.keyDown(input, { key: "ArrowUp" })).toBe(true);
    expect(useAppStore.getState().draft).toBe("my draft");
    typeAtCaret(input, "my draft", 8);
    expect(fireEvent.keyDown(input, { key: "ArrowUp" })).toBe(true);
    expect(useAppStore.getState().draft).toBe("my draft");
    input.setSelectionRange(0, 2);
    expect(fireEvent.keyDown(input, { key: "ArrowUp" })).toBe(true);
    expect(useAppStore.getState().draft).toBe("my draft");

    // Non-empty multiline draft on line 1 never recalls
    typeAtCaret(input, "line 1\nline 2", 6);
    expect(fireEvent.keyDown(input, { key: "ArrowUp" })).toBe(true);
    expect(useAppStore.getState().draft).toBe("line 1\nline 2");

    // Whitespace-only / empty draft at end recalls history sequentially and restores on ArrowDown
    typeAtCaret(input, "", 0);
    expect(fireEvent.keyDown(input, { key: "ArrowUp" })).toBe(false);
    expect(useAppStore.getState().draft).toBe("recent prompt");
    expect(input.selectionStart).toBe("recent prompt".length);
    expect(fireEvent.keyDown(input, { key: "ArrowUp" })).toBe(false);
    expect(useAppStore.getState().draft).toBe("oldest prompt");
    expect(fireEvent.keyDown(input, { key: "ArrowDown" })).toBe(false);
    expect(useAppStore.getState().draft).toBe("recent prompt");
    expect(fireEvent.keyDown(input, { key: "ArrowDown" })).toBe(false);
    expect(useAppStore.getState().draft).toBe("");

    // Once a recalled entry is edited, ArrowUp exits history mode instead of overwriting the edit
    expect(fireEvent.keyDown(input, { key: "ArrowUp" })).toBe(false);
    expect(useAppStore.getState().draft).toBe("recent prompt");
    typeAtCaret(input, "recent prompt edited", "recent prompt edited".length);
    expect(fireEvent.keyDown(input, { key: "ArrowUp" })).toBe(true);
    expect(useAppStore.getState().draft).toBe("recent prompt edited");
  });

  it("restores focus and caret to the composer after Escape closes prompt history, unless owner changed or blocked", async () => {
    appendPromptHistory({ conversationId: "caret-owner", workspaceRoot: "C:/original" }, "saved item");
    render(<Composer />);
    const input = screen.getByRole("textbox", { name: "消息输入" }) as HTMLTextAreaElement;
    typeAtCaret(input, "R34_FOCUS_KEEP", "R34_FOCUS".length);

    fireEvent.keyDown(input, { key: "r", ctrlKey: true });
    const searchInput = await screen.findByLabelText("搜索输入历史");
    await waitFor(() => expect(document.activeElement).toBe(searchInput));

    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(screen.queryByLabelText("搜索输入历史")).toBeNull();
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe("R34_FOCUS".length);
    expect(useAppStore.getState().draft).toBe("R34_FOCUS_KEEP");

    // Reopening and switching owner before closing must not pull focus from an unrelated element.
    const external = document.createElement("button");
    document.body.appendChild(external);
    try {
      fireEvent.keyDown(input, { key: "r", ctrlKey: true });
      await screen.findByLabelText("搜索输入历史");
      external.focus();
      act(() => useAppStore.setState({ conversationId: "other-owner" }));
      expect(screen.queryByLabelText("搜索输入历史")).toBeNull();
      expect(document.activeElement).toBe(external);

      // Pending approval also blocks Escape focus steal.
      fireEvent.keyDown(screen.getByRole("textbox", { name: "消息输入" }), { key: "r", ctrlKey: true });
      const search2 = await screen.findByLabelText("搜索输入历史");
      act(() => useAppStore.setState({
        pendingApproval: { request_id: "req-1", tool_name: "bash", command: "ls", conversation_id: "other-owner" } as never,
      }));
      external.focus();
      fireEvent.keyDown(search2, { key: "Escape" });
      expect(document.activeElement).toBe(external);
    } finally {
      external.remove();
    }
  });

  it("isolates prompt history overlay, ArrowUp recall, and clear between conversations in the same project", async () => {
    appendPromptHistory({ conversationId: "conv-A", workspaceRoot: "C:/shared-project" }, "R35_SAME_PROJECT_A");
    appendPromptHistory({ conversationId: "conv-B", workspaceRoot: "C:/shared-project" }, "R35_SAME_PROJECT_B");

    useAppStore.setState({ conversationId: "conv-A", workingDirectory: "C:/shared-project", draft: "" });
    render(<Composer />);
    const input = screen.getByRole("textbox", { name: "消息输入" }) as HTMLTextAreaElement;

    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(useAppStore.getState().draft).toBe("R35_SAME_PROJECT_A");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(useAppStore.getState().draft).toBe("");

    // Switch to conv-B in the exact same project directory and clear B's history.
    act(() => useAppStore.setState({ conversationId: "conv-B", workingDirectory: "C:/shared-project", draft: "" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "消息输入" }), { key: "r", ctrlKey: true });
    expect(screen.getByRole("option", { name: "R35_SAME_PROJECT_B" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "R35_SAME_PROJECT_A" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "清空输入历史" }));
    expect(screen.getByText("此工作区还没有输入记录")).toBeTruthy();

    // Switch back to conv-A: A's history remains completely intact.
    act(() => useAppStore.setState({ conversationId: "conv-A", workingDirectory: "C:/shared-project", draft: "" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "消息输入" }), { key: "ArrowUp" });
    expect(useAppStore.getState().draft).toBe("R35_SAME_PROJECT_A");
  });
});
