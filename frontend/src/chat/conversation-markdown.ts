import type { ChatMessage, MessageContextRef } from "../stores/types";
import type { HistoryCellState, UserMessageCellState } from "./cells/cell-types";
import { projectMessagesToTurns } from "./chat-surface-state";
import { getRecordOutputText } from "./cells/activity-cell-helpers";
import { loadCompleteConversationMessages, type ConversationHistoryOwner } from "./conversation-history";

export interface ConversationMarkdownOwner extends ConversationHistoryOwner {
  title: string;
  workspaceRoot: string;
}

/** Read the original owner's complete history without changing the live reader or its scroll position. */
export async function loadConversationMarkdown(owner: ConversationMarkdownOwner, options?: { signal?: AbortSignal }) {
  const { title, workspaceRoot } = owner;
  const complete = await loadCompleteConversationMessages(owner, options);
  return complete.length ? renderConversationMarkdown(title, complete, workspaceRoot) : null;
}

const quote = (text: string) => text.replace(/\r\n?/g, "\n").trim().split("\n").map(line => line ? `> ${line}` : ">").join("\n");
const escapeDetails = (text: string) => text.replace(/<\/?details\b[^>]*>/gi, tag => tag.replaceAll("<", "&lt;").replaceAll(">", "&gt;"));
const htmlText = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
function fence(text: string | undefined, language: string) {
  const safe = typeof text === "string" ? text : "";
  const width = Math.max(3, ...Array.from(safe.matchAll(/`+/g), match => match[0].length + 1));
  const delimiter = "`".repeat(width);
  return `${delimiter}${language}\n${safe.trimEnd()}\n${delimiter}`;
}

function contextRefMarkdown(ref: MessageContextRef): string {
  switch (ref.kind) {
    case "file":
    case "folder":
    case "url": return `- ${ref.kind}: ${ref.path}${ref.text ? `\n\n${ref.text}` : ""}`;
    case "skill": return `- skill: ${ref.name}${ref.path ? ` (${ref.path})` : ""}${ref.description ? `\n\n${ref.description}` : ""}`;
    case "plugin": return `- plugin: ${ref.name} (${ref.configName})\n  ${ref.path}${ref.description ? `\n\n${ref.description}` : ""}`;
    case "browser_annotation": return `- browser_annotation: ${ref.url}${ref.selector ? ` ${ref.selector}` : ""}\n\n${ref.note}`;
    case "diff_comment": return `- Diff comment: ${ref.path}\n\n${ref.comment.content.map(item => item.text).join("\n")}`;
    case "workbench": return `- ${ref.source}: @${ref.name}${ref.snapshot ? `\n\n${ref.snapshot}` : ""}`;
  }
}

function userMarkdown(cell: UserMessageCellState) {
  const context = [
    ...(cell.attachments ?? []).map(attachment => {
      const label = attachment.type.startsWith("image/") ? "Image" : "Attachment";
      return `- ${label}: ${attachment.name}`;
    }),
    ...(cell.contextRefs ?? []).map(contextRefMarkdown),
    ...(cell.quotedMessage ? [`- Quoted message\n\n${cell.quotedMessage.content}`] : []),
  ];
  return [cell.content, ...(context.length ? [`User context\n\n${context.join("\n")}`] : [])].join("\n\n");
}

function diffActionVerb(changeType?: string): string {
  if (changeType === "deleted") return "Deleted";
  if (changeType === "created") return "Created";
  if (changeType === "renamed") return "Renamed";
  return "Wrote";
}

function formatAutomaticReviews(reviews?: ReadonlyArray<{ status: string; risk_level?: string | null; rationale?: string | null }>): string {
  if (!reviews?.length) return "";
  return reviews.map(review => `Auto-review: ${review.status}${review.risk_level ? ` (${review.risk_level})` : ""}${review.rationale ? ` — ${review.rationale}` : ""}`).join("\n");
}

function cellMarkdown(cell: HistoryCellState): string | null {
  switch (cell.kind) {
    case "thinking": return ["commentary", "model_preamble", "post_tool"].includes(cell.source) ? escapeDetails(cell.content) : null;
    case "assistant_markdown": return escapeDetails(cell.markdownSource);
    case "streaming_assistant_tail": return escapeDetails(cell.partialMarkdown);
    case "exec": {
      const output = [cell.stdoutFull ?? cell.stdoutPreview.join("\n"), cell.stderrFull ?? cell.stderrPreview.join("\n")].filter(Boolean).join("\n");
      const errorDetail = [cell.errorMessage, cell.diagnostic]
        .filter((value): value is string => Boolean(value?.trim()))
        .filter((value, index, list) => list.indexOf(value) === index)
        .join("\n");
      const status = cell.exitCode == null ? cell.status : cell.exitCode === 0 ? "Success" : `Failed with exit code ${cell.exitCode}`;
      const reviews = formatAutomaticReviews(cell.automaticApprovalReviews);
      return `<details><summary>Ran <code>${htmlText(cell.command)}</code></summary>\n\n${[
        fence(`$ ${escapeDetails(cell.command)}`, "bash"),
        ...(output ? [fence(escapeDetails(output), "text")] : []),
        ...(errorDetail ? [escapeDetails(errorDetail)] : []),
        ...(reviews ? [escapeDetails(reviews)] : []),
        status,
      ].join("\n\n")}\n\n</details>`;
    }
    case "activity": {
      const reviews = formatAutomaticReviews(cell.automaticApprovalReviews);
      const body = cell.toolCallRecords?.length ? cell.toolCallRecords.map(record => {
        const serializedArgs = record.args !== undefined ? JSON.stringify(record.args, null, 2) : undefined;
        return [
          record.displaySummary || record.displayHint || record.name,
          serializedArgs !== undefined ? fence(serializedArgs, "json") : "",
          getRecordOutputText(record),
          record.errorInfo?.user_message || record.errorInfo?.user_summary || record.userSummary,
        ].filter(Boolean).join("\n\n");
      }).join("\n\n") : cell.title;
      return escapeDetails([body, reviews].filter(Boolean).join("\n\n"));
    }
    case "diff": return cell.files.map(file => escapeDetails(
      `${diffActionVerb(file.changeType)} \`${file.path}\` (+${file.additions} -${file.deletions})${file.patch ? `\n\n${fence(file.patch, "diff")}` : ""}`,
    )).join("\n\n");
    case "error": return escapeDetails([cell.title, cell.message].filter(Boolean).join("\n\n"));
    case "status_notice": return escapeDetails([cell.title, cell.message].filter(Boolean).join("\n\n"));
    case "guardian_review": return `Auto-review\n\n${[
      `Status: ${cell.review.status === "in_progress" ? "inProgress" : cell.review.status === "timed_out" ? "timedOut" : cell.review.status}`,
      ...(cell.review.risk_level ? [`Risk: ${cell.review.risk_level}`] : []),
      ...(cell.review.rationale ? [`Rationale: ${escapeDetails(cell.review.rationale)}`] : []),
    ].join("\n")}`;
    case "guardian_warning": return null;
    case "context_compaction": return `Context compaction\n\n${[
      ...(cell.source ? [`Source: ${cell.source}`] : []), `Status: ${cell.status}`,
    ].join("\n")}`;
    case "collaboration": return escapeDetails([
      ...cell.entries.map(entry => [entry.agentLabel, entry.content].filter(Boolean).join("\n\n")), cell.error,
    ].filter(Boolean).join("\n\n"));
    case "user_message": return escapeDetails(userMarkdown(cell));
  }
}

/** Conversation Markdown uses a title, quoted user text, disclosed process, and plain final Markdown. */
export function renderConversationMarkdown(title: string, messages: ChatMessage[], workspaceRoot: string) {
  const parts = [`# ${title.replace(/\s+/g, " ").trim().replaceAll("#", "\\#")}`];
  for (const turn of projectMessagesToTurns(messages, false, workspaceRoot)) {
    const cells: HistoryCellState[] = [
      ...(turn.userCell ? [turn.userCell] : []),
      ...(turn.workItems?.flatMap<HistoryCellState>(item => item.kind === "user" ? [item.cell] : item.cells) ?? []),
    ];
    const itemIds = new Set(cells.map(cell => cell.id));
    cells.push(...turn.committedCells.filter(cell => !itemIds.has(cell.id)));
    const previous: string[] = [];
    let startedWork = false;
    for (const cell of cells) {
      if (!startedWork && cell.kind === "user_message") {
        parts.push(quote(userMarkdown(cell)));
        continue;
      }
      startedWork = true;
      const content = cellMarkdown(cell);
      if (content?.trim()) previous.push(content);
    }
    const tail = turn.activeCell?.kind === "streaming_assistant_tail" ? turn.activeCell : null;
    if (tail?.source === "pending") previous.push(escapeDetails(tail.partialMarkdown));
    if (previous.length) parts.push(`<details><summary>${previous.length} previous ${previous.length === 1 ? "message" : "messages"}</summary>\n\n${quote(previous.join("\n\n"))}\n</details>`);
    const answer = turn.finalAnswerCell?.markdownSource ?? (tail?.source !== "pending" ? tail?.partialMarkdown : null);
    if (answer?.trim()) parts.push(answer.trim());
  }
  return `${parts.join("\n\n").trimEnd()}\n`;
}
