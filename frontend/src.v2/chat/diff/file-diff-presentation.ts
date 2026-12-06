import type { Parser, SyntaxNode } from "@lezer/common";
import type { FullDiffContext, FullDiffHunk, FullDiffLine } from "./full-content-metadata";

export type DiffPresentationLanguage = "javascript" | "typescript" | "tsx" | "python" | "rust" | "go" | "java";
/** Annotations use file lines (1 based), never a rendered lineIndex. */
export interface DiffPresentationAnnotation { side: "additions" | "deletions"; lineNumber: number }

export function diffPresentationLanguage(path: string): DiffPresentationLanguage | undefined {
  switch (path.split(".").at(-1)?.toLowerCase()) {
    case "ts": case "mts": case "cts": return "typescript";
    case "tsx": return "tsx";
    case "js": case "jsx": case "mjs": case "cjs": return "javascript";
    case "py": case "pyi": return "python";
    case "rs": return "rust";
    case "go": return "go";
    case "java": return "java";
  }
}

function importNode(language: DiffPresentationLanguage, node: SyntaxNode): boolean {
  switch (language) {
    case "javascript": case "typescript": case "tsx": case "java": return node.name === "ImportDeclaration";
    case "python": return node.name === "ImportStatement";
    case "rust": return node.getChild("Vis") == null && (node.name === "UseDeclaration" || node.name === "ExternCrateDeclaration");
    case "go": return node.name === "ImportDecl";
  }
}

function upperBound(values: number[], value: number): number {
  let low = 0, high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle] <= value) low = middle + 1;
    else high = middle;
  }
  return low;
}

function lowerBound(values: number[], value: number): number {
  let low = 0, high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle] < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

const STRUCTURAL_BODY_NODES = new Set([
  "Body", "Block", "ClassBody", "EnumBody", "ConstructorBody", "InterfaceBody",
  "AnnotationTypeBody", "ModuleBody", "DeclarationList", "FieldDeclarationList",
  "OrderedFieldDeclarationList", "EnumVariantList", "MatchBlock", "FieldInitializerList",
  "StructBody", "SwitchBlock", "SelectBlock", "LiteralValue",
]);

const STRUCTURAL_EXPR_NODES = new Set([
  "ObjectExpression", "ArrayExpression", "ArrayInitializer", "TypeLiteral",
  "DictionaryExpression", "SetExpression", "TupleExpression", "ArrowFunction",
  "ParenthesizedExpression", "JSXElement",
]);

function structuralContextLines(
  context: FullDiffContext,
  side: "additions" | "deletions",
  parser: Parser,
): Set<number> {
  const sourceLines = side === "additions" ? context.newLines : context.oldLines;
  const result = new Set<number>();
  const offsets = [0];
  for (const line of sourceLines) offsets.push(offsets[offsets.length - 1] + line.length);
  if (offsets[offsets.length - 1] > 1e6) return result;
  const changeStarts: number[] = [];
  const changeEnds: number[] = [];
  for (const hunk of context.hunks) {
    let runStart = -1;
    let runEnd = -1;
    for (const line of hunk.body) {
      const targetLine = side === "additions"
        ? (line.kind === "add" ? line.newLine : undefined)
        : (line.kind === "del" ? line.oldLine : undefined);
      if (targetLine === undefined) {
        if (runStart !== -1) {
          changeStarts.push(offsets[runStart]);
          changeEnds.push(offsets[runEnd + 1]);
          runStart = -1;
          runEnd = -1;
        }
        continue;
      }
      const idx = targetLine - 1;
      if (idx < 0 || idx >= sourceLines.length) continue;
      if (runStart === -1) {
        runStart = idx;
        runEnd = idx;
      } else if (idx === runEnd + 1) {
        runEnd = idx;
      } else {
        changeStarts.push(offsets[runStart]);
        changeEnds.push(offsets[runEnd + 1]);
        runStart = idx;
        runEnd = idx;
      }
    }
    if (runStart !== -1) {
      changeStarts.push(offsets[runStart]);
      changeEnds.push(offsets[runEnd + 1]);
    }
  }
  if (changeStarts.length === 0) return result;
  parser.parse(sourceLines.join("")).iterate({
    enter({ node }) {
      const idx = lowerBound(changeEnds, node.from + 1);
      if (idx === changeEnds.length || changeStarts[idx] >= node.to) return false;
      if (!STRUCTURAL_BODY_NODES.has(node.name) && !STRUCTURAL_EXPR_NODES.has(node.name)) return;
      const openNode = node.name === "ArrowFunction" ? node.getChild("Arrow") : node.firstChild;
      const closeNode = node.lastChild;
      if (openNode == null || closeNode == null || openNode.type.isError || closeNode.type.isError) return;
      let headerFrom = node.from;
      if (STRUCTURAL_BODY_NODES.has(node.name)) {
        const parent = node.parent;
        headerFrom = parent == null || STRUCTURAL_BODY_NODES.has(parent.name) ? node.from : parent.from;
        for (let sibling = node.prevSibling; sibling != null; sibling = sibling.prevSibling) {
          if (sibling.name === "Body" || sibling.name === "Block") {
            headerFrom = sibling.nextSibling?.from ?? node.from;
            break;
          }
        }
      }
      const headerStartLine = upperBound(offsets, headerFrom) - 1;
      const openEndLine = upperBound(offsets, Math.max(openNode.to - 1, headerFrom)) - 1;
      const blockEndLine = upperBound(offsets, Math.max(node.to - 1, headerFrom)) - 1;
      if (headerStartLine !== blockEndLine) {
        result.add(headerStartLine);
        for (let lineIdx = Math.max(headerStartLine + 1, openEndLine - 6); lineIdx <= openEndLine; lineIdx += 1) {
          result.add(lineIdx);
        }
      }
    },
  });
  return result;
}

/** Codex K(e, t): surface enclosing AST declaration/block headers from collapsed gaps. */
export function expandStructuralDiffContext(
  context: FullDiffContext,
  parser: Parser | null | undefined,
): FullDiffContext {
  if (parser == null || context.isPartial || context.fileType !== "changed" || context.hunks.length === 0) {
    return context;
  }
  const additionContext = structuralContextLines(context, "additions", parser);
  const deletionContext = structuralContextLines(context, "deletions", parser);
  if (additionContext.size === 0 && deletionContext.size === 0) return context;
  const nextHunks: FullDiffHunk[] = [];
  for (const hunk of context.hunks) {
    const beforeLines = hunk.before;
    const totalBefore = beforeLines.length;
    let consumed = 0;
    const beforeBaseSplit = hunk.splitLineStart - totalBefore;
    const beforeBaseUnified = hunk.unifiedLineStart - totalBefore;
    for (let index = 0; index < totalBefore; index += 1) {
      const line = beforeLines[index];
      const matchNew = line.newLine !== undefined && additionContext.has(line.newLine - 1);
      const matchOld = line.oldLine !== undefined && deletionContext.has(line.oldLine - 1);
      if (!matchNew && !matchOld) continue;
      const runStart = index;
      while (index + 1 < totalBefore) {
        const nextLine = beforeLines[index + 1];
        const nextNew = nextLine.newLine !== undefined && additionContext.has(nextLine.newLine - 1);
        const nextOld = nextLine.oldLine !== undefined && deletionContext.has(nextLine.oldLine - 1);
        if (!nextNew && !nextOld) break;
        index += 1;
      }
      const runLines = beforeLines.slice(runStart, index + 1);
      const skipped = beforeLines.slice(consumed, runStart);
      const first = runLines[0];
      const count = runLines.length;
      const hunkIndex = nextHunks.length;
      const oldStart = first.oldLine ?? 1;
      const newStart = first.newLine ?? 1;
      nextHunks.push({
        index: hunkIndex,
        header: {
          kind: "hunk",
          text: `@@ -${oldStart},${count} +${newStart},${count} @@`,
          oldLine: oldStart,
          newLine: newStart,
          oldGap: skipped.length,
          newGap: skipped.length,
          hunkIndex,
        },
        before: skipped,
        body: runLines.map(entry => ({ ...entry, hunkIndex })),
        oldStart,
        oldCount: count,
        newStart,
        newCount: count,
        collapsedBefore: skipped.length,
        splitLineStart: beforeBaseSplit + runStart,
        unifiedLineStart: beforeBaseUnified + runStart,
        splitLineCount: count,
        unifiedLineCount: count,
      });
      consumed = index + 1;
    }
    const hunkIndex = nextHunks.length;
    if (consumed === 0) {
      nextHunks.push(hunkIndex === hunk.index ? hunk : {
        ...hunk,
        index: hunkIndex,
        header: { ...hunk.header, hunkIndex },
        body: hunk.body.map(entry => ({ ...entry, hunkIndex })),
      });
    } else {
      const remainingBefore = beforeLines.slice(consumed);
      nextHunks.push({
        ...hunk,
        index: hunkIndex,
        before: remainingBefore,
        collapsedBefore: remainingBefore.length,
        header: {
          ...hunk.header,
          oldGap: remainingBefore.length,
          newGap: remainingBefore.length,
          hunkIndex,
        },
        body: hunk.body.map(entry => ({ ...entry, hunkIndex })),
      });
    }
  }
  if (nextHunks.length === context.hunks.length) return context;
  return {
    ...context,
    hunks: nextHunks,
    lines: nextHunks.flatMap(hunk => [hunk.header, ...hunk.body]),
  };
}

/** Parsed top-level, whole-line imports, including multiline nodes. */
function importLines(lines: string[], parser: Parser, language: DiffPresentationLanguage): Set<number> {
  const result = new Set<number>(), offsets = [0];
  for (const line of lines) offsets.push(offsets[offsets.length - 1] + line.length);
  if (offsets[offsets.length - 1] > 1e6) return result;
  parser.parse(lines.join("")).iterate({ enter({ node }) {
    if (node.parent?.parent != null || !importNode(language, node)) return;
    const first = upperBound(offsets, node.from) - 1, last = upperBound(offsets, node.to - 1) - 1;
    let end = node.to;
    for (let sibling = node.nextSibling; sibling != null
      && sibling.from < offsets[last + 1] && sibling.to <= offsets[last + 1]
      && ["LineComment", "BlockComment", "Comment"].includes(sibling.name)
      && lines[last].slice(end - offsets[last], sibling.from - offsets[last]).trim() === ""; sibling = sibling.nextSibling) end = sibling.to;
    if (lines[first].slice(0, node.from - offsets[first]).trim() !== "" || lines[last].slice(end - offsets[last]).trim() !== "") return false;
    let invalid = false;
    node.toTree().iterate({ enter({ type }) { if (type.isError) invalid = true; } });
    if (invalid) return false;
    for (let index = first; index <= last; index++) result.add(index);
    return false;
  } });
  return result;
}

function importOnlyHunk(context: FullDiffContext, hunk: FullDiffHunk, additions: Set<number>, deletions: Set<number>): boolean {
  let foundImport = false;
  for (const line of hunk.body) {
    if (line.kind === "add") {
      const index = line.newLine! - 1;
      if (additions.has(index)) foundImport = true;
      else if (context.newLines[index]?.trim() !== "") return false;
    } else if (line.kind === "del") {
      const index = line.oldLine! - 1;
      if (deletions.has(index)) foundImport = true;
      else if (context.oldLines[index]?.trim() !== "") return false;
    }
  }
  return foundImport;
}

/** Retain mixed hunks and hunks containing any annotation. */
export function filterImportOnlyDiffHunks(context: FullDiffContext, path: string, parser: Parser | null | undefined,
  lineAnnotations: readonly DiffPresentationAnnotation[] = []): FullDiffContext {
  const language = diffPresentationLanguage(path);
  if (parser == null || language == null || context.isPartial || context.fileType === "new" || context.fileType === "deleted") return context;
  const additions = importLines(context.newLines, parser, language), deletions = importLines(context.oldLines, parser, language);
  const kept = context.hunks.filter(hunk => lineAnnotations.some(annotation => {
    const start = annotation.side === "additions" ? hunk.newStart : hunk.oldStart;
    const count = annotation.side === "additions" ? hunk.newCount : hunk.oldCount;
    return annotation.lineNumber >= start && annotation.lineNumber < start + count;
  }) || !importOnlyHunk(context, hunk, additions, deletions));
  if (kept.length === context.hunks.length) return context;
  const oldLines: string[] = [], newLines: string[] = [], hunks: FullDiffHunk[] = [];
  let oldEnd = 0, additionEnd = 0, splitLineCount = 0, unifiedLineCount = 0;
  for (const hunk of kept) {
    const oldStart = hunk.oldStart - (hunk.oldCount === 0 ? 0 : 1);
    const start = hunk.newStart - (hunk.newCount === 0 ? 0 : 1);
    const oldGap = Math.max(oldStart - oldEnd, 0);
    const gap = Math.max(start - additionEnd, 0);
    const body = hunk.body.map((line, offset): FullDiffLine => {
      if (line.kind !== "add") oldLines.push(context.oldLines[line.oldLine! - 1]);
      if (line.kind !== "del") newLines.push(context.newLines[line.newLine! - 1]);
      return { ...line, unifiedIndex: unifiedLineCount + gap + offset };
    });
    hunks.push({ ...hunk, before: [], body, collapsedBefore: gap,
      header: { ...hunk.header, oldGap, newGap: gap }, splitLineStart: splitLineCount + gap, unifiedLineStart: unifiedLineCount + gap });
    oldEnd = oldStart + hunk.oldCount;
    additionEnd = start + hunk.newCount;
    splitLineCount += gap + hunk.splitLineCount;
    unifiedLineCount += gap + hunk.unifiedLineCount;
  }
  return { ...context, hunks, trailing: [], lines: hunks.flatMap(hunk => [hunk.header, ...hunk.body]), oldLines, newLines,
    isPartial: true, splitLineCount, unifiedLineCount };
}
