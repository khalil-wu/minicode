// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { loadConversationMarkdown, renderConversationMarkdown, type ConversationMarkdownOwner } from "./conversation-markdown";
import { loadCompleteConversationMessages } from "./conversation-history";
import type { ChatMessage } from "../stores/types";
import { hydrateMessages } from "./transcript-hydration";

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(), apiBase: () => "http://127.0.0.1:8000", fetchWithTimeout: mocks.fetch }));
const message = (id: string, role: ChatMessage["role"], content: string): ChatMessage => ({ id, role, content, timestamp: 1, artifacts: [] });
const owner = (): ConversationMarkdownOwner => ({ id: "owner-A", title: "A # title", workspaceRoot: "C:/owner-A", sessionId: "session-A",
  messages: [message("new-user", "user", "New question\n\nwith **Markdown**"), message("new-answer", "assistant", "New answer with `code`.")],
  historyPage: { beforeMessageId: "new-user", hasMore: true, loading: false },
});
beforeEach(() => mocks.fetch.mockReset());
const response = (payload: unknown) => ({ ok: true, json: async () => payload });

it("keeps unclassified live text in exported process evidence until authoritative completion", () => {
  const pending: ChatMessage = { ...message("pending-owner", "assistant", ""), isStreaming: true, blocks: [{
    type: "text", itemId: "pending-item", source: "pending", content: "Visible pending text", isStreaming: true, status: "in_progress",
  }] };
  expect(renderConversationMarkdown("Live", [pending], "C:/A")).toBe(
    "# Live\n\n<details><summary>1 previous message</summary>\n\n> Visible pending text\n</details>\n",
  );
  const completed: ChatMessage = { ...pending, isStreaming: false, blocks: [{
    type: "text", itemId: "pending-item", source: "model_final", content: "Visible pending text", isStreaming: false, status: "completed",
  }] };
  expect(renderConversationMarkdown("Live", [completed], "C:/A")).toBe("# Live\n\nVisible pending text\n");
});

it("copies source title/quoted user/plain final Markdown and reads all older pages without changing its captured reader", async () => {
  const original = owner();
  const messages = original.messages;
  mocks.fetch.mockResolvedValueOnce(response({ transcript: [message("old-user", "user", "Old question"), message("old-answer", "assistant", "Old answer")],
    transcript_page: { before_message_id: "old-user", has_more: true } }));
  mocks.fetch.mockResolvedValueOnce(response({ transcript: [message("first-user", "user", "First question"), message("first-answer", "assistant", "First answer")],
    transcript_page: { before_message_id: "first-user", has_more: false } }));
  const text = await loadConversationMarkdown(original);
  expect(text).toBe("# A \\# title\n\n> First question\n\nFirst answer\n\n> Old question\n\nOld answer\n\n> New question\n>\n> with **Markdown**\n\nNew answer with `code`.\n");
  expect(original.messages).toBe(messages);
  expect(original.messages).toHaveLength(2);
  expect(new URL(String(mocks.fetch.mock.calls[0][0])).searchParams.get("session_id")).toBe("session-A");
  expect(new URL(String(mocks.fetch.mock.calls[1][0])).searchParams.get("before_message_id")).toBe("old-user");
});

it("reads earlier tool pages into the original message before copying real command errors", async () => {
  const original = owner(); original.historyPage = undefined;
  original.messages[1] = { ...original.messages[1], toolPage: { before: 20, remaining: 1, total: 2, revision: "rev-A" }, blocks: [
    { type: "text", content: "New answer with `code`.", textRole: "final_answer", transcriptIndex: 21 },
  ] };
  mocks.fetch.mockResolvedValueOnce(response({ blocks: [{ type: "tool_call", transcriptIndex: 0, record: {
    id: "old-command", name: "exec_command", args: { cmd: "npm test" }, status: "failed", exitCode: 2, errorInfo: { user_message: "Missing test dependency" }, stdoutPreview: "real command output",
  } }], tool_page: { before: 0, remaining: 0, total: 2, revision: "rev-A" } }));
  const text = await loadConversationMarkdown(original);
  expect(text).toContain("npm test"); expect(text).toContain("Missing test dependency");
  expect(text).toContain("<details><summary>"); expect(text).toContain("New answer with `code`.");
  expect(original.messages[1].toolPage?.remaining).toBe(1);
  expect(new URL(String(mocks.fetch.mock.calls[0][0])).searchParams.get("revision")).toBe("rev-A");
});

it("does not copy a misleading partial conversation when reading its history fails", async () => {
  mocks.fetch.mockResolvedValue({ ok: false, status: 409, statusText: "Conflict", text: async () => "Original history changed" });
  await expect(loadConversationMarkdown(owner())).rejects.toThrow("Original history changed");
});

it("exposes complete original-owner messages for another action and stops paging when its actual signal is aborted", async () => {
  const captured = owner(), controller = new AbortController();
  mocks.fetch.mockResolvedValueOnce(response({ transcript: [message("old", "assistant", "Old code")],
    transcript_page: { before_message_id: "old", has_more: false } }));
  const messages = await loadCompleteConversationMessages(captured, { signal: controller.signal });
  expect(messages.map(message => message.id)).toEqual(["old", "new-user", "new-answer"]);
  expect(mocks.fetch.mock.calls[0][1].signal).toBe(controller.signal);
  expect(captured.messages.map(message => message.id)).toEqual(["new-user", "new-answer"]);
  controller.abort();
  await expect(loadCompleteConversationMessages(captured, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  expect(mocks.fetch).toHaveBeenCalledOnce();
});

it("does not manufacture user messages or role headings for an empty chat", async () => {
  const original = owner(); original.messages = []; original.historyPage = undefined;
  expect(await loadConversationMarkdown(original)).toBeNull();
  expect(renderConversationMarkdown("Title", [message("question", "user", "Question"), message("answer", "assistant", "Answer")], "C:/A")).not.toContain("## Assistant");
});

it("copies each real context reference by its kind without pretending plugins or browser notes have file text", () => {
  const user = { ...message("user", "user", "Use this context"), contextRefs: [
    { kind: "file" as const, name: "app.ts", path: "src/app.ts", text: "const source = true;" },
    { kind: "skill" as const, name: "analysis", path: "C:/skills/analysis/SKILL.md", description: "Analyze the supplied record" },
    { kind: "plugin" as const, name: "Documents", path: "C:/plugins/documents", configName: "documents-local", description: "Document plugin" },
    { kind: "browser_annotation" as const, name: "Annotated page", path: "https://example.com/docs", url: "https://example.com/docs", selector: "#summary", note: "Review this section" },
  ] };
  const text = renderConversationMarkdown("Context", [user], "C:/A");
  expect(text).toContain("file: src/app.ts"); expect(text).toContain("const source = true;");
  expect(text).toContain("skill: analysis (C:/skills/analysis/SKILL.md)");
  expect(text).toContain("plugin: Documents (documents-local)"); expect(text).toContain("Document plugin");
  expect(text).toContain("browser_annotation: https://example.com/docs #summary"); expect(text).toContain("Review this section");
  expect(text).not.toContain("undefined");
});

it("copies canonical opening inputs once when their user rows follow the assistant row", () => {
  const messages = hydrateMessages([
    { id: "assistant", role: "assistant", content: "Final answer", timestamp: 2, terminal_status: "completed", blocks: [
      { type: "user_input", userMessageId: "opening" },
      { type: "user_input", userMessageId: "continuing-opening" },
      { type: "text", itemId: "final", source: "model_final", content: "Final answer", status: "completed" },
    ] },
    { id: "opening", role: "user", content: "Model input", display_content: "Visible opening", timestamp: 1 },
    { id: "continuing-opening", role: "user", content: "Second model input", display_content: "Visible continuation", timestamp: 1 },
  ]);
  const initial = structuredClone(messages);
  expect(renderConversationMarkdown("Canonical", messages, "C:/A"))
    .toBe("# Canonical\n\n> Visible opening\n\n> Visible continuation\n\nFinal answer\n");
  expect(messages).toEqual(initial);
});

it("keeps actual steers between their process records in one disclosed group with context and one final diff", () => {
  const read = (id: string) => ({ type: "tool_call", record: { id, name: "read_file", args: { file_path: `${id}.ts` },
    displaySummary: `Read ${id}`, status: "success", startedAt: 2,
  } });
  const messages = hydrateMessages([
    { id: "original", role: "user", content: "Original input", timestamp: 1 },
    { id: "assistant", role: "assistant", turn_id: "actual-turn", content: "Actual final", timestamp: 2,
      terminal_status: "completed", blocks: [read("before-first"), { type: "user_input", userMessageId: "first-steer" },
        read("between-inputs"), { type: "user_input", userMessageId: "second-steer" }, read("after-second"),
        { type: "tool_call", record: { id: "actual-edit", name: "apply_patch", args: {}, status: "success", startedAt: 3,
          activityKind: "fileChange", diff: { plus: 1, minus: 1, files: [
            { path: "actual.ts", plus: 1, minus: 1, patch: "@@ -1 +1 @@\n-old\n+new" },
          ] } } },
        { type: "text", itemId: "actual-final", source: "model_final", content: "Actual final", status: "completed" },
      ] },
    { id: "first-steer", role: "user", content: "Actual model input", display_content: "Actual displayed steer", timestamp: 3,
      steered: true, steer_target_message_id: "assistant", context_refs: [{ kind: "file", name: "note.ts", path: "C:/A/note.ts" }],
      quoted_message: { id: "quoted", role: "assistant", content: "Actual quoted source" },
      attachments: [{ id: "actual-upload-ref", kind: "document", file_name: "actual-steer.txt", media_type: "text/plain",
        artifact_id: "actual-artifact", doc_id: "actual-doc", size_bytes: 23 }],
    },
    { id: "second-steer", role: "user", content: "Second model input", timestamp: 4, steered: true,
      steer_target_message_id: "assistant", display_content: "Second actual input\n<details>Actual user markup</details>",
    },
  ]);
  const initial = structuredClone(messages);
  const text = renderConversationMarkdown("Steers", messages, "C:/A");
  const ordered = ["Original input", "Read before-first", "Actual displayed steer", "Read between-inputs",
    "Second actual input", "Read after-second", "Wrote `actual.ts`", "Actual final"];
  for (let index = 1; index < ordered.length; index += 1) {
    expect(text.indexOf(ordered[index - 1])).toBeGreaterThanOrEqual(0);
    expect(text.indexOf(ordered[index])).toBeGreaterThan(text.indexOf(ordered[index - 1]));
  }
  expect(text.match(/<details><summary>\d+ previous messages<\/summary>/g)).toHaveLength(1);
  expect(text.split("Actual displayed steer")).toHaveLength(2);
  expect(text.split("Second actual input")).toHaveLength(2);
  expect(text.split("Wrote `actual.ts`")).toHaveLength(2);
  expect(text).toContain("> Actual displayed steer");
  expect(text).toContain("> - Attachment: actual-steer.txt");
  expect(text).toContain("> - file: C:/A/note.ts");
  expect(text).toContain("> Actual quoted source");
  expect(text).toContain("> &lt;details&gt;Actual user markup&lt;/details&gt;");
  expect(text).not.toContain("> > Actual displayed steer");
  expect(text).not.toContain("Actual model input");
  expect(text).not.toContain("Second model input");
  expect(messages).toEqual(initial);
});

it.each(["running", "completed", "interrupted"] as const)("retains the actual %s compaction record using source Context compaction/Source/Status Markdown", status => {
  const notice: ChatMessage = { ...message("compact", "system", ""), blocks: [{
    type: "process", id: "compact-item", itemKind: "context_compaction", content: "", status, source: "manual", timestamp: 1,
  }] };
  const text = renderConversationMarkdown("Compaction", [notice], "C:/A");
  expect(text).toContain("Context compaction"); expect(text).toContain("Source: manual"); expect(text).toContain(`Status: ${status}`);
});

it("W6FE1-09: handles undefined tool args without throwing and escapes </details> inside disclosed process cells", () => {
  const assistant: ChatMessage = {
    ...message("a1", "assistant", "Done"),
    blocks: [
      {
        type: "tool_call",
        record: {
          id: "call-undef",
          name: "read_file",
          args: undefined as unknown as Record<string, unknown>,
          status: "success",
          stdoutPreview: "raw </details> injection",
          startedAt: 1,
        },
      },
      { type: "text", itemId: "final", source: "model_final", content: "Done", status: "completed" },
    ],
  };
  const text = renderConversationMarkdown("SafeExport", [assistant], "C:/A");
  expect(text).toContain("&lt;/details&gt;");
  expect(text.match(/<\/details>/g)).toHaveLength(1);
});
