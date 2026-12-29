export function extractIdentifierAtOffset(lineText: string, offset: number): { name: string; character: number } | null {
  if (!lineText) return null;
  const clamped = Math.max(0, Math.min(offset, lineText.length - 1));
  const isWord = (ch: string) => /[A-Za-z0-9_$]/.test(ch);
  let idx = clamped;
  if (!isWord(lineText[idx] || "") && idx > 0 && isWord(lineText[idx - 1] || "")) {
    idx -= 1;
  }
  if (!isWord(lineText[idx] || "")) return null;
  let start = idx;
  while (start > 0 && isWord(lineText[start - 1])) start -= 1;
  let end = idx + 1;
  while (end < lineText.length && isWord(lineText[end])) end += 1;
  return { name: lineText.slice(start, end), character: start };
}

const COMMON_CODE_KEYWORDS = new Set([
  "export", "import", "from", "default", "const", "let", "var", "function", "async", "await",
  "return", "if", "else", "for", "while", "do", "switch", "case", "break", "continue", "try",
  "catch", "finally", "throw", "new", "typeof", "instanceof", "void", "class", "extends",
  "implements", "interface", "type", "enum", "public", "private", "protected", "readonly",
  "static", "def", "lambda", "pass", "yield", "with", "as", "in", "is", "not", "and", "or",
  "fn", "pub", "mod", "use", "struct", "trait", "impl", "mut", "match", "func", "package",
  "true", "false", "null", "undefined", "None", "True", "False", "self", "this",
]);

function firstPreferredIdentifierInLine(lineText: string): { name: string; character: number } | null {
  const re = /[A-Za-z_$][A-Za-z0-9_$]*/g;
  let firstMatch: { name: string; character: number } | null = null;
  let match: RegExpExecArray | null;
  while ((match = re.exec(lineText)) !== null) {
    const candidate = { name: match[0], character: match.index };
    if (!firstMatch) firstMatch = candidate;
    if (!COMMON_CODE_KEYWORDS.has(match[0])) {
      return candidate;
    }
  }
  return firstMatch;
}

function textOffsetWithinContainer(container: Element, targetNode: Node, targetOffset: number): number | null {
  if (!container.contains(targetNode)) return null;
  try {
    const range = document.createRange();
    range.selectNodeContents(container);
    range.setEnd(targetNode, targetOffset);
    return range.toString().length;
  } catch {
    return null;
  }
}

/**
 * Resolve the exact identifier & 0-based character column under a right-click mouse event:
 * 1. Explicit text selection on the line
 * 2. Native `caretRangeFromPoint` / `caretPositionFromPoint` inside the line's code element
 * 3. Clicked syntax-highlighted token `<span>` offset inside the code element
 * 4. Fallback to the first non-keyword identifier on the line
 */
export function resolveIdentifierFromMouseEvent(
  event: { clientX: number; clientY: number; target: EventTarget | null; currentTarget?: EventTarget | null },
  lineText: string,
): { name: string; character: number } | null {
  const currentEl = event.currentTarget instanceof Element ? event.currentTarget : null;
  const targetEl = event.target instanceof Element
    ? event.target
    : event.target instanceof Node
      ? event.target.parentElement
      : null;
  const codeContainer =
    currentEl?.querySelector("code, [data-diff-text]")
    ?? targetEl?.closest("code, [data-diff-text]")
    ?? currentEl;

  const sel = typeof window !== "undefined" ? window.getSelection() : null;
  const selText = sel?.toString().trim() || "";
  if (selText && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(selText)) {
    if (codeContainer && sel && sel.rangeCount > 0) {
      const selRange = sel.getRangeAt(0);
      const exactOffset = textOffsetWithinContainer(codeContainer, selRange.startContainer, selRange.startOffset);
      if (exactOffset !== null) {
        const hit = extractIdentifierAtOffset(lineText, exactOffset);
        if (hit && hit.name === selText) return hit;
      }
    }
    const idx = lineText.indexOf(selText);
    if (idx >= 0) return { name: selText, character: idx };
  }

  if (codeContainer && typeof document !== "undefined" && (event.clientX > 0 || event.clientY > 0)) {
    const docWithCaret = document as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    };
    let caretNode: Node | null = null;
    let caretOffset = 0;
    if (typeof docWithCaret.caretRangeFromPoint === "function") {
      const range = docWithCaret.caretRangeFromPoint(event.clientX, event.clientY);
      if (range) {
        caretNode = range.startContainer;
        caretOffset = range.startOffset;
      }
    } else if (typeof docWithCaret.caretPositionFromPoint === "function") {
      const pos = docWithCaret.caretPositionFromPoint(event.clientX, event.clientY);
      if (pos) {
        caretNode = pos.offsetNode;
        caretOffset = pos.offset;
      }
    }
    if (caretNode) {
      const offset = textOffsetWithinContainer(codeContainer, caretNode, caretOffset);
      if (offset !== null) {
        const hit = extractIdentifierAtOffset(lineText, offset);
        if (hit) return hit;
      }
    }
  }

  // Fallback for syntax-highlighted token spans (e.g. clicking directly on a <span> token in JSDOM or browsers without caretRangeFromPoint)
  if (codeContainer && targetEl && targetEl !== codeContainer && codeContainer.contains(targetEl)) {
    const tokenStart = textOffsetWithinContainer(codeContainer, targetEl, 0);
    if (tokenStart !== null) {
      const tokenText = targetEl.textContent || "";
      const tokenIdent = firstPreferredIdentifierInLine(tokenText);
      if (tokenIdent) {
        const hit = extractIdentifierAtOffset(lineText, tokenStart + tokenIdent.character);
        if (hit) return hit;
      }
    }
  }

  return firstPreferredIdentifierInLine(lineText);
}
