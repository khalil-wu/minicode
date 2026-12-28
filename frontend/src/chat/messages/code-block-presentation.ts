import { useSyncExternalStore, type CSSProperties } from "react";

// p4XX registers the logical atom name; kpIY prefixes its localStorage cache.
export const MARKDOWN_CODE_BLOCK_WORD_WRAP_KEY = "codex:persisted-atom:markdownCodeBlockWordWrap";

let storedWordWrap: string | null | undefined;
let wordWrap = false;
const wordWrapListeners = new Set<() => void>();

const readMarkdownCodeBlockWordWrap = (): boolean => {
  try {
    const stored = window.localStorage.getItem(MARKDOWN_CODE_BLOCK_WORD_WRAP_KEY);
    if (stored !== storedWordWrap) {
      storedWordWrap = stored;
      wordWrap = stored === "true";
    }
  } catch {
    // A storage failure must not disable controls in the current renderer.
  }
  return wordWrap;
};

const wordWrapStorageChanged = (event: StorageEvent) => {
  if (event.key !== null && event.key !== MARKDOWN_CODE_BLOCK_WORD_WRAP_KEY) return;
  readMarkdownCodeBlockWordWrap();
  for (const listener of wordWrapListeners) listener();
};

const subscribeMarkdownCodeBlockWordWrap = (listener: () => void): (() => void) => {
  if (wordWrapListeners.size === 0) window.addEventListener("storage", wordWrapStorageChanged);
  wordWrapListeners.add(listener);
  return () => {
    wordWrapListeners.delete(listener);
    if (wordWrapListeners.size === 0) window.removeEventListener("storage", wordWrapStorageChanged);
  };
};

export const setMarkdownCodeBlockWordWrap = (value: boolean | ((previous: boolean) => boolean)): void => {
  const next = typeof value === "function" ? value(readMarkdownCodeBlockWordWrap()) : value;
  wordWrap = next;
  try {
    const stored = JSON.stringify(next);
    window.localStorage.setItem(MARKDOWN_CODE_BLOCK_WORD_WRAP_KEY, stored);
    storedWordWrap = stored;
  } catch {
    // Retain the current window's choice if persistence is unavailable.
  }
  for (const listener of wordWrapListeners) listener();
};

/** The native p4XX atom is app-scoped, persisted, and initially false. */
export const useMarkdownCodeBlockWordWrap = () => [
  useSyncExternalStore(subscribeMarkdownCodeBlockWordWrap, readMarkdownCodeBlockWordWrap, () => false),
  setMarkdownCodeBlockWordWrap,
] as const;

export const codeBlockStyle: CSSProperties = {
  margin: 0, padding: "0 var(--code-block-padding-inline, 16px) 12px", background: "transparent",
  border: 0, borderRadius: 0,
  fontFamily: "var(--font-mono)", fontSize: "var(--font-code-size, var(--code-font-size, 12px))",
  lineHeight: "max(1.5em, 20px)", color: "inherit",
  whiteSpace: "pre", overflowWrap: "normal", overflowX: "auto",
};

export const getCodeBlockStyle = (shouldWrapCode = false): CSSProperties => shouldWrapCode
  ? { ...codeBlockStyle, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }
  : codeBlockStyle;

// CRwS's labels and aliases are shared by the native Markdown CodeSnippet.
const codeLanguages: Record<string, string> = {
  arduino: "Arduino", bash: "Bash", c: "C", cpp: "C++", csharp: "C#", css: "CSS", diff: "Diff",
  go: "Go", graphql: "GraphQL", http: "HTTP", ini: "INI", java: "Java", javascript: "JavaScript",
  json: "JSON", kotlin: "Kotlin", latex: "LaTeX", less: "Less", lua: "Lua", makefile: "Makefile",
  markdown: "Markdown", mermaid: "Mermaid", objectivec: "Objective-C", perl: "Perl", php: "PHP",
  "php-template": "PHP template", plaintext: "Plain text", python: "Python", "python-repl": "Python REPL",
  r: "R", ruby: "Ruby", rust: "Rust", scss: "SCSS", shell: "Shell", sql: "SQL", swift: "Swift",
  tsrx: "TSRX", typescript: "TypeScript", vbnet: "Visual Basic .NET", wasm: "WebAssembly", xml: "XML", yaml: "YAML",
};
const codeLanguageAliases: Record<string, string> = {
  "c#": "csharp", "c++": "cpp", cs: "csharp", gql: "graphql", html: "xml", js: "javascript",
  jsx: "javascript", math: "latex", md: "markdown", objc: "objectivec", patch: "diff", py: "python",
  rb: "ruby", rs: "rust", sh: "bash", tex: "latex", text: "plaintext", ts: "typescript",
  tsx: "typescript", vb: "vbnet", yml: "yaml", zsh: "bash",
};
export const codeBlockLanguageLabel = (language?: string): string => {
  if (!language) return "";
  const value = language?.trim().toLowerCase() ?? "plaintext";
  return codeLanguages[codeLanguageAliases[value] ?? value] ?? language.trim();
};
