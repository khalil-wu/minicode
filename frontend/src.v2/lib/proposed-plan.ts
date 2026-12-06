// Conversational-plan delimiters emitted by the model. Fenced examples remain
// ordinary text, and the original assistant item is never rewritten.
export function proposedPlanParts(content: string) {
  let offset = 0;
  let opening: { start: number; end: number } | null = null;
  let fence: { character: string; length: number } | null = null;
  for (const rawLine of content.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    const codeFence = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (codeFence) {
      const marker = codeFence[1];
      const trailing = codeFence[2] ?? "";
      const char = marker[0];
      if (!fence) {
        // CommonMark §4.5: backtick info strings cannot contain backtick characters.
        if (char === "~" || !trailing.includes("`")) {
          fence = { character: char, length: marker.length };
        }
      } else if (char === fence.character && marker.length >= fence.length && /^[ \t]*$/.test(trailing)) {
        fence = null;
      }
    } else if (!fence && line.trim() === "<proposed_plan>" && !opening) {
      opening = { start: offset, end: offset + rawLine.length + 1 };
    } else if (!fence && line.trim() === "</proposed_plan>" && opening) {
      return { before: content.slice(0, opening.start), plan: content.slice(opening.end, offset).trimEnd(),
        after: content.slice(offset + rawLine.length + 1), complete: true };
    }
    offset += rawLine.length + 1;
  }
  return opening ? { before: content.slice(0, opening.start), plan: content.slice(opening.end), after: "", complete: false } : null;
}
