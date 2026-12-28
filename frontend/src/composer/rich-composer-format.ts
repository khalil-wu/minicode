import type { EditorState, Transaction } from "prosemirror-state";
import type { Mark, Node as ProseMirrorNode } from "prosemirror-model";
import { setBlockType } from "prosemirror-commands";
import { liftListItem, wrapInList } from "prosemirror-schema-list";
import { richComposerSchema as schema } from "./rich-composer-document";
import { translateApp, type Translate } from "../i18n";

export const SAFE_LINK_PROTOCOL_RE = /^(?:https?:\/\/|mailto:)/i;
const ANY_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN_LIKE_RE = /^(?:www\.|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.[a-z]{2,})(?:[/:?#]|$)/i;

export type LinkValidationResult =
  | { ok: true; href: string }
  | { ok: false; error: string };

/**
 * Validates and normalizes link URLs for the rich composer.
 * Strictly permits http://, https://, and mailto: protocols and rejects
 * dangerous schemes such as javascript:, data:, vbscript:, or file:.
 */
export function normalizeAndValidateLinkHref(raw: string, t: Translate = translateApp): LinkValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: t("请输入有效的链接地址。") };
  }
  if (ANY_SCHEME_RE.test(trimmed)) {
    if (!SAFE_LINK_PROTOCOL_RE.test(trimmed)) {
      return { ok: false, error: t("仅允许 http://、https:// 或 mailto: 协议链接。") };
    }
    if (/^mailto:\s*$/i.test(trimmed)) {
      return { ok: false, error: t("请输入有效的邮件地址。") };
    }
    if (/^https?:\/\/\s*$/i.test(trimmed)) {
      return { ok: false, error: t("请输入完整的网址。") };
    }
    return { ok: true, href: trimmed };
  }
  if (EMAIL_RE.test(trimmed)) {
    return { ok: true, href: `mailto:${trimmed}` };
  }
  if (DOMAIN_LIKE_RE.test(trimmed)) {
    return { ok: true, href: `https://${trimmed}` };
  }
  return { ok: false, error: t("仅允许 http://、https:// 或 mailto: 协议链接。") };
}

export interface CodeBlockLanguageOption {
  id: string;
  label: string;
  aliases?: string[];
}

export const CODE_BLOCK_LANGUAGES: readonly CodeBlockLanguageOption[] = [
  { id: "plaintext", label: "Plain Text", aliases: ["text", "txt", "plain"] },
  { id: "typescript", label: "TypeScript", aliases: ["ts", "tsx"] },
  { id: "javascript", label: "JavaScript", aliases: ["js", "jsx", "mjs", "cjs"] },
  { id: "python", label: "Python", aliases: ["py"] },
  { id: "rust", label: "Rust", aliases: ["rs"] },
  { id: "go", label: "Go", aliases: ["golang"] },
  { id: "bash", label: "Bash / Shell", aliases: ["sh", "zsh", "shell", "console"] },
  { id: "json", label: "JSON", aliases: ["jsonc"] },
  { id: "yaml", label: "YAML", aliases: ["yml"] },
  { id: "toml", label: "TOML" },
  { id: "sql", label: "SQL", aliases: ["postgres", "mysql", "sqlite"] },
  { id: "html", label: "HTML", aliases: ["xml", "svg"] },
  { id: "css", label: "CSS", aliases: ["scss", "less"] },
  { id: "markdown", label: "Markdown", aliases: ["md"] },
  { id: "java", label: "Java" },
  { id: "cpp", label: "C++", aliases: ["cc", "cxx", "hpp"] },
  { id: "c", label: "C", aliases: ["h"] },
  { id: "csharp", label: "C#", aliases: ["cs"] },
  { id: "swift", label: "Swift" },
  { id: "kotlin", label: "Kotlin", aliases: ["kt"] },
  { id: "ruby", label: "Ruby", aliases: ["rb"] },
  { id: "php", label: "PHP" },
  { id: "dockerfile", label: "Dockerfile", aliases: ["docker"] },
  { id: "diff", label: "Diff", aliases: ["patch"] },
];

export function resolveCodeLanguageOption(raw: string | null | undefined): CodeBlockLanguageOption | null {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (!normalized) return null;
  for (const option of CODE_BLOCK_LANGUAGES) {
    if (option.id === normalized || option.aliases?.includes(normalized)) {
      return option;
    }
  }
  return { id: normalized, label: normalized };
}

/**
 * Lightweight deterministic heuristic for auto-detecting code block language
 * when the author has not explicitly chosen a fence language.
 */
export function detectCodeBlockLanguage(code: string): string {
  const sample = code.trim();
  if (!sample) return "plaintext";

  // JSON object / array
  if ((sample.startsWith("{") && sample.endsWith("}")) || (sample.startsWith("[") && sample.endsWith("]"))) {
    try {
      JSON.parse(sample);
      return "json";
    } catch {
      // fall through
    }
  }

  // Diff / patch
  if (/^(?:diff --git |--- .+\n\+\+\+ |@@ -\d+,\d+ \+\d+,\d+ @@)/m.test(sample)) {
    return "diff";
  }

  // Shell shebang or common shell pipelines
  if (/^#!\/(?:usr\/bin\/env\s+(?:ba|z)?sh|bin\/(?:ba|z)?sh)/m.test(sample)) {
    return "bash";
  }
  if (/^#!\/usr\/bin\/env\s+python/m.test(sample)) {
    return "python";
  }

  // Dockerfile
  if (/^\s*FROM\s+\S+/m.test(sample) && /^\s*(?:RUN|COPY|WORKDIR|CMD|ENTRYPOINT|ENV)\s+/m.test(sample)) {
    return "dockerfile";
  }

  // SQL
  if (/^\s*(?:SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE|WITH\s+\w+\s+AS)\b/im.test(sample)) {
    return "sql";
  }

  // HTML / XML
  if (/^\s*<!DOCTYPE\s+html/i.test(sample) || /^\s*<(?:html|div|section|main|header|body|svg|template)\b[^>]*>/i.test(sample)) {
    return "html";
  }

  // Rust
  if (/\b(?:fn\s+\w+\s*\(|let\s+mut\s+\w+|impl(?:<[^>]+>)?\s+\w+|pub\s+(?:fn|struct|enum|mod)\b|println!\s*\()/.test(sample)) {
    return "rust";
  }

  // Go
  if (/^\s*package\s+\w+/m.test(sample) && /\b(?:func\s+\w*\(|import\s+(?:\(|")|fmt\.)/.test(sample)) {
    return "go";
  }

  // Python
  if (/^\s*(?:def\s+\w+\s*\(|class\s+\w+(?:\([^)]*\))?:|from\s+[\w.]+\s+import\s+|import\s+[\w.]+(?:\s+as\s+\w+)?$)/m.test(sample)
    && !/;\s*$/m.test(sample)) {
    return "python";
  }

  // TypeScript (before JavaScript)
  if (/\b(?:interface\s+\w+|type\s+\w+\s*=|enum\s+\w+|implements\s+\w+|readonly\s+\w+|as\s+const\b)/.test(sample)
    || /:\s*(?:string|number|boolean|unknown|never|void|Record<|Promise<|Array<)/.test(sample)) {
    return "typescript";
  }

  // JavaScript
  if (/\b(?:const|let|var)\s+\w+\s*=|\b(?:function\s+\w+\s*\(|export\s+(?:default\s+)?(?:function|const|class)|import\s+.*?\s+from\s+['"]|console\.log\s*\()/.test(sample)) {
    return "javascript";
  }

  // C / C++
  if (/^\s*#include\s*[<"]/m.test(sample)) {
    return /\b(?:std::|template\s*<|class\s+\w+|nullptr|iostream|vector<)/.test(sample) ? "cpp" : "c";
  }

  // Java
  if (/\b(?:public\s+class\s+\w+|System\.out\.println|private\s+static\s+final)\b/.test(sample)) {
    return "java";
  }

  // CSS
  if (/(?:^|\n)\s*(?:[.#]?[\w-]+(?:\s*,\s*[.#]?[\w-]+)*|@media[^{]+)\s*\{[^}]*:\s*[^;]+;/m.test(sample)) {
    return "css";
  }

  // TOML
  if (/^\s*\[[a-zA-Z0-9_.-]+\]\s*$/m.test(sample) && /^\s*[a-zA-Z0-9_-]+\s*=\s*.+$/m.test(sample)) {
    return "toml";
  }

  // YAML
  if (/^(?:---\s*\n)?[a-zA-Z0-9_-]+:\s*(?:\S.*|\n\s+(?:- |\w+:))/m.test(sample)) {
    return "yaml";
  }

  // Bash commands
  if (/^\s*(?:\$\s+)?(?:cd|ls|git|npm|pnpm|yarn|curl|docker|kubectl|export|echo|grep|sed|awk|chmod|mkdir)\s+/m.test(sample)) {
    return "bash";
  }

  return "plaintext";
}

export function filterCodeLanguages(query: string): CodeBlockLanguageOption[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...CODE_BLOCK_LANGUAGES];
  return CODE_BLOCK_LANGUAGES.filter((item) =>
    item.id.includes(normalized)
    || item.label.toLowerCase().includes(normalized)
    || Boolean(item.aliases?.some((alias) => alias.includes(normalized))),
  );
}

export interface SelectionFormatState {
  blockType: "paragraph" | "h1" | "h2" | "h3" | "other";
  strong: boolean;
  em: boolean;
  bulletList: boolean;
  orderedList: boolean;
  linkHref: string | null;
}

export function isMarkActiveInSelection(state: EditorState, markType: Mark["type"]): boolean {
  const { from, $from, to, empty } = state.selection;
  if (empty) {
    return Boolean(markType.isInSet(state.storedMarks || $from.marks()));
  }
  return state.doc.rangeHasMark(from, to, markType);
}

export function findAncestorListType(state: EditorState): "bullet_list" | "ordered_list" | null {
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 0; depth--) {
    const name = $from.node(depth).type.name;
    if (name === "bullet_list" || name === "ordered_list") return name;
  }
  return null;
}

export function readSelectionFormatState(state: EditorState): SelectionFormatState {
  const { $from, from, to } = state.selection;
  const parent = $from.parent;
  let blockType: SelectionFormatState["blockType"] = "other";
  if (parent.type === schema.nodes.paragraph) {
    blockType = "paragraph";
  } else if (parent.type === schema.nodes.heading) {
    const level = parent.attrs.level;
    blockType = level === 1 ? "h1" : level === 2 ? "h2" : level === 3 ? "h3" : "other";
  }

  let linkHref: string | null = null;
  state.doc.nodesBetween(from, to, (node) => {
    if (linkHref) return false;
    const link = node.marks.find((mark) => mark.type === schema.marks.link);
    if (link && typeof link.attrs.href === "string") {
      linkHref = link.attrs.href;
      return false;
    }
    return undefined;
  });

  const listType = findAncestorListType(state);
  return {
    blockType,
    strong: isMarkActiveInSelection(state, schema.marks.strong),
    em: isMarkActiveInSelection(state, schema.marks.em),
    bulletList: listType === "bullet_list",
    orderedList: listType === "ordered_list",
    linkHref,
  };
}

export function toggleBlockHeading(level: 0 | 1 | 2 | 3) {
  return (state: EditorState, dispatch?: (tr: Transaction) => void): boolean => {
    const { $from } = state.selection;
    const alreadySame = level === 0
      ? $from.parent.type === schema.nodes.paragraph
      : $from.parent.type === schema.nodes.heading && $from.parent.attrs.level === level;
    if (level === 0 || alreadySame) {
      return setBlockType(schema.nodes.paragraph)(state, dispatch);
    }
    return setBlockType(schema.nodes.heading, { level })(state, dispatch);
  };
}

export function toggleListKind(kind: "bullet_list" | "ordered_list") {
  return (state: EditorState, dispatch?: (tr: Transaction) => void): boolean => {
    const current = findAncestorListType(state);
    if (current === kind) {
      return liftListItem(schema.nodes.list_item)(state, dispatch);
    }
    if (current && current !== kind) {
      // Lift out of current list first, then wrap in the other list kind.
      let liftedState: EditorState | null = null;
      const lifted = liftListItem(schema.nodes.list_item)(state, (tr) => {
        liftedState = state.apply(tr);
        dispatch?.(tr);
      });
      if (lifted && liftedState) {
        return wrapInList(schema.nodes[kind])(liftedState, dispatch);
      }
      return lifted;
    }
    return wrapInList(schema.nodes[kind])(state, dispatch);
  };
}

export interface LinkRangeMatch {
  from: number;
  to: number;
  href: string;
  text: string;
}

/** Finds the contiguous document range carrying the link mark at `pos`. */
export function findLinkRangeAtPos(doc: ProseMirrorNode, pos: number): LinkRangeMatch | null {
  const clamped = Math.max(0, Math.min(pos, doc.content.size));
  const $pos = doc.resolve(clamped);
  const parent = $pos.parent;
  if (!parent.inlineContent) return null;
  const parentStart = $pos.start();

  // Locate the child carrying the link mark around parentOffset.
  let targetIndex = -1;
  let offset = 0;
  let targetHref: string | null = null;

  for (let index = 0; index < parent.childCount; index++) {
    const child = parent.child(index);
    const start = offset;
    const end = offset + child.nodeSize;
    const linkMark = child.marks.find((mark) => mark.type === schema.marks.link);
    if (linkMark && $pos.parentOffset >= start && $pos.parentOffset <= end) {
      targetIndex = index;
      targetHref = typeof linkMark.attrs.href === "string" ? linkMark.attrs.href : "";
      if ($pos.parentOffset < end) break;
    }
    offset = end;
  }

  if (targetIndex === -1 || targetHref === null) return null;

  // Expand left and right across adjacent children with the same href.
  let startIndex = targetIndex;
  while (startIndex > 0) {
    const prev = parent.child(startIndex - 1);
    const prevLink = prev.marks.find((mark) => mark.type === schema.marks.link);
    if (!prevLink || prevLink.attrs.href !== targetHref) break;
    startIndex -= 1;
  }
  let endIndex = targetIndex;
  while (endIndex + 1 < parent.childCount) {
    const next = parent.child(endIndex + 1);
    const nextLink = next.marks.find((mark) => mark.type === schema.marks.link);
    if (!nextLink || nextLink.attrs.href !== targetHref) break;
    endIndex += 1;
  }

  let fromOffset = 0;
  for (let i = 0; i < startIndex; i++) fromOffset += parent.child(i).nodeSize;
  let toOffset = fromOffset;
  for (let i = startIndex; i <= endIndex; i++) toOffset += parent.child(i).nodeSize;

  const from = parentStart + fromOffset;
  const to = parentStart + toOffset;
  return {
    from,
    to,
    href: targetHref,
    text: doc.textBetween(from, to, "", ""),
  };
}
