import type { ChatMessage } from "../stores/types";
import { normalizeSourceImageMetadata } from "../components/image-preview/image-preview-source-metadata";

export const userMessageAttachmentsForTransport = (message: ChatMessage): Record<string, unknown>[] =>
  (message.attachmentRefs ?? []).map(attachment => ({
    id: attachment.id,
    kind: attachment.kind,
    file_name: attachment.name,
    media_type: attachment.mediaType,
    artifact_id: attachment.artifactId,
    doc_id: attachment.docId,
    size_bytes: attachment.sizeBytes ?? 0,
    input_source: attachment.inputSource,
    source_char_count: attachment.sourceCharCount ?? 0,
    sourceImage: normalizeSourceImageMetadata(attachment.sourceImage),
  }));

export function replaceAuthoredUserMessage(message: ChatMessage, replacement: string): string {
  const original = message.codeReview
    ? message.backendContent ?? message.content
    : message.submittedContent ?? message.backendContent ?? message.content;
  const body = message.content.trim();
  const diffComments = message.contextRefs?.some(reference => reference.kind === "diff_comment");
  const suffix = diffComments ? "\n" : "";
  // The composer appends its authored body after context and quote text.
  // Diff comments wrap that input and add one final newline.
  const originalInput = suffix ? original.slice(0, -suffix.length) : original;
  if (body) return originalInput.slice(0, -body.length) + replacement + suffix;
  if (!originalInput) return replacement + suffix;
  const separator = diffComments && originalInput.endsWith("## My request:\n") ? "" : "\n\n";
  return originalInput + separator + replacement + suffix;
}
