import { createHighlighterCore, type HighlighterCore } from "@shikijs/core";
import { createJavaScriptRegexEngine } from "@shikijs/engine-javascript";
import { loadCodeTheme, type CodeThemeId } from "./code-themes";
import type { AppearanceVariant } from "./appearance-colors";
import type { HLJSApi, Language as HighlightGrammar, LanguageFn, Mode } from "highlight.js";

export interface CodeHighlightOptions { scope?: "markdown"; cache?: boolean }

// These are the languages offered by MiniCode's editors and code fences. Shiki
// loads their real TextMate grammars (including embedded languages) on demand.
const languages = {
  javascript: () => import("@shikijs/langs/javascript"), jsx: () => import("@shikijs/langs/jsx"),
  typescript: () => import("@shikijs/langs/typescript"), tsx: () => import("@shikijs/langs/tsx"),
  python: () => import("@shikijs/langs/python"), powershell: () => import("@shikijs/langs/powershell"),
  shellscript: () => import("@shikijs/langs/shellscript"), shellsession: () => import("@shikijs/langs/shellsession"),
  json: () => import("@shikijs/langs/json"), jsonc: () => import("@shikijs/langs/jsonc"),
  diff: () => import("@shikijs/langs/diff"), css: () => import("@shikijs/langs/css"),
  scss: () => import("@shikijs/langs/scss"), less: () => import("@shikijs/langs/less"),
  html: () => import("@shikijs/langs/html"), xml: () => import("@shikijs/langs/xml"),
  markdown: () => import("@shikijs/langs/markdown"), yaml: () => import("@shikijs/langs/yaml"),
  toml: () => import("@shikijs/langs/toml"), sql: () => import("@shikijs/langs/sql"),
  c: () => import("@shikijs/langs/c"), cpp: () => import("@shikijs/langs/cpp"),
  csharp: () => import("@shikijs/langs/csharp"), rust: () => import("@shikijs/langs/rust"),
  go: () => import("@shikijs/langs/go"), java: () => import("@shikijs/langs/java"),
  ruby: () => import("@shikijs/langs/ruby"), swift: () => import("@shikijs/langs/swift"),
  kotlin: () => import("@shikijs/langs/kotlin"), vue: () => import("@shikijs/langs/vue"),
  svelte: () => import("@shikijs/langs/svelte"), php: () => import("@shikijs/langs/php"),
  dockerfile: () => import("@shikijs/langs/dockerfile"), makefile: () => import("@shikijs/langs/makefile"),
};
type Language = keyof typeof languages;
const aliases: Record<string, string> = {
  js: "javascript", ts: "typescript", py: "python", ps1: "powershell",
  sh: "shellscript", bash: "shellscript", shell: "shellscript", zsh: "shellscript",
  "shell-session": "shellsession", markup: "html", svg: "xml", md: "markdown",
  yml: "yaml", cs: "csharp", "c++": "cpp", rs: "rust", rb: "ruby", kt: "kotlin",
};
export const codeHighlightLanguage = (language: string): Language | "text" => {
  const normalized = aliases[language.toLowerCase()] ?? language.toLowerCase();
  return Object.hasOwn(languages, normalized) ? normalized as Language : "text";
};

let engine: Promise<HighlighterCore> | undefined;
export const getCodeHighlighter = () => {
  if (!engine) {
    engine = createHighlighterCore({
      engine: createJavaScriptRegexEngine(), langs: [], themes: [],
    }).catch((err) => {
      engine = undefined;
      throw err;
    });
  }
  return engine;
};

export async function prepareCodeHighlighting(id: CodeThemeId, variant: AppearanceVariant, language?: string) {
  const [highlighter, loaded] = await Promise.all([getCodeHighlighter(), loadCodeTheme(id, variant)]);
  if (!highlighter.getLoadedThemes().includes(loaded.registrationName)) {
    await highlighter.loadTheme({ ...loaded.theme, name: loaded.registrationName });
  }
  const lang = codeHighlightLanguage(language ?? "text");
  if (lang !== "text" && !highlighter.getLoadedLanguages().includes(lang)) await highlighter.loadLanguage(languages[lang]);
  return { highlighter, loaded, lang };
}

const escapeHtml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export async function highlightCode(code: string, language: string | undefined, id: CodeThemeId, variant: AppearanceVariant, options?: CodeHighlightOptions): Promise<string[]> {
  if (options?.scope === "markdown") return highlightMarkdownCode(code, language, options);
  const { highlighter, loaded, lang } = await prepareCodeHighlighting(id, variant, language ?? "text");
  const lines = highlighter.codeToTokensBase(code, { lang, theme: loaded.registrationName });
  // Build the fixed span markup in the worker. The renderer receives escaped
  // source and bundled theme colors without cloning or reconciling every token.
  return lines.map(line => {
    let html = "";
    let content = "";
    let color: string | undefined;
    const flush = () => {
      if (content) html += `<span${color ? ` style="color: ${escapeHtml(color)}"` : ""}>${escapeHtml(content)}</span>`;
    };
    for (const token of line) {
      // This renderer applies foreground color only. Whitespace has no ink,
      // background or decoration, so it belongs to the adjoining color run.
      if (!token.content.trim()) {
        content += token.content;
        continue;
      }
      if (!content.trim()) color = token.color;
      if (token.color !== color) {
        flush();
        content = "";
        color = token.color;
      }
      content += token.content;
    }
    flush();
    return html;
  });
}

// CodeSnippet cVab/UFQA uses Pierre's semantic scopes, independently of the
// TextMate palettes used by editable files. Its 0.1.3 WASM matches the reference.
const markdownClasses: Record<string, string> = {
  attribute: "hljs-attr", boolean: "hljs-literal", comment: "hljs-comment", constant: "hljs-literal",
  constructor: "hljs-title", "diff.minus": "hljs-deletion", "diff.plus": "hljs-addition",
  emphasis: "hljs-emphasis", "emphasis.strong": "hljs-strong", function: "hljs-title",
  keyword: "hljs-keyword", label: "hljs-attr", link_text: "hljs-link", link_uri: "hljs-link",
  namespace: "hljs-title", number: "hljs-number", operator: "hljs-operator", preproc: "hljs-meta",
  property: "hljs-attr", selector: "hljs-selector-class", string: "hljs-string", tag: "hljs-name",
  title: "hljs-section", type: "hljs-type", variable: "hljs-variable",
};
const markdownLanguageAliases: Record<string, string> = {
  javascript: "jsx", js: "jsx", threejs: "jsx", typescript: "tsx", ts: "tsx", recharts: "tsx",
};
const markdownTheme = { name: "codex-code-classes", appearance: "dark", cssVariables: true, style: {} } as const;
let pierre: Promise<typeof import("@pierre/highlights") | null> | undefined;
const getPierre = () => {
  if (!pierre) {
    pierre = import("@pierre/highlights").catch(() => {
      pierre = undefined;
      return null;
    });
  }
  return pierre;
};
const classForScope = (scope: string): string | undefined => {
  let current = scope;
  while (current) {
    const name = markdownClasses[current];
    if (name) return name;
    const separator = current.lastIndexOf(".");
    if (separator < 0) return;
    current = current.slice(0, separator);
  }
};

const fallbackLanguages = {
  arduino: () => import("highlight.js/lib/languages/arduino"), bash: () => import("highlight.js/lib/languages/bash"),
  c: () => import("highlight.js/lib/languages/c"), cpp: () => import("highlight.js/lib/languages/cpp"),
  csharp: () => import("highlight.js/lib/languages/csharp"), css: () => import("highlight.js/lib/languages/css"),
  diff: () => import("highlight.js/lib/languages/diff"), dockerfile: () => import("highlight.js/lib/languages/dockerfile"),
  dos: () => import("highlight.js/lib/languages/dos"), go: () => import("highlight.js/lib/languages/go"),
  graphql: () => import("highlight.js/lib/languages/graphql"), ini: () => import("highlight.js/lib/languages/ini"),
  java: () => import("highlight.js/lib/languages/java"), javascript: () => import("highlight.js/lib/languages/javascript"),
  json: () => import("highlight.js/lib/languages/json"), kotlin: () => import("highlight.js/lib/languages/kotlin"),
  less: () => import("highlight.js/lib/languages/less"), lua: () => import("highlight.js/lib/languages/lua"),
  makefile: () => import("highlight.js/lib/languages/makefile"), markdown: () => import("highlight.js/lib/languages/markdown"),
  objectivec: () => import("highlight.js/lib/languages/objectivec"), perl: () => import("highlight.js/lib/languages/perl"),
  php: () => import("highlight.js/lib/languages/php"), "php-template": () => import("highlight.js/lib/languages/php-template"),
  plaintext: () => import("highlight.js/lib/languages/plaintext"), powershell: () => import("highlight.js/lib/languages/powershell"),
  python: () => import("highlight.js/lib/languages/python"), "python-repl": () => import("highlight.js/lib/languages/python-repl"),
  r: () => import("highlight.js/lib/languages/r"), ruby: () => import("highlight.js/lib/languages/ruby"),
  rust: () => import("highlight.js/lib/languages/rust"), scss: () => import("highlight.js/lib/languages/scss"),
  shell: () => import("highlight.js/lib/languages/shell"), sql: () => import("highlight.js/lib/languages/sql"),
  swift: () => import("highlight.js/lib/languages/swift"), typescript: () => import("highlight.js/lib/languages/typescript"),
  vbnet: () => import("highlight.js/lib/languages/vbnet"), wasm: () => import("highlight.js/lib/languages/wasm"),
  xml: () => import("highlight.js/lib/languages/xml"), yaml: () => import("highlight.js/lib/languages/yaml"),
  clojure: () => import("highlight.js/lib/languages/clojure"), dart: () => import("highlight.js/lib/languages/dart"),
  haskell: () => import("highlight.js/lib/languages/haskell"), http: () => import("highlight.js/lib/languages/http"),
  latex: () => import("highlight.js/lib/languages/latex"), lisp: () => import("highlight.js/lib/languages/lisp"),
  mathematica: () => import("highlight.js/lib/languages/mathematica"), matlab: () => import("highlight.js/lib/languages/matlab"),
  nginx: () => import("highlight.js/lib/languages/nginx"), ocaml: () => import("highlight.js/lib/languages/ocaml"),
  pgsql: () => import("highlight.js/lib/languages/pgsql"), scala: () => import("highlight.js/lib/languages/scala"),
  verilog: () => import("highlight.js/lib/languages/verilog"),
};
const fallbackLanguageAliases: Record<string, keyof typeof fallbackLanguages | "tsrx"> = {
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript", threejs: "javascript",
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript", recharts: "typescript",
  py: "python", gyp: "python", ipython: "python",
  sh: "bash", zsh: "bash",
  console: "shell", shellsession: "shell",
  yml: "yaml",
  md: "markdown", mkdown: "markdown", mkd: "markdown",
  html: "xml", xhtml: "xml", rss: "xml", atom: "xml", xjb: "xml", xsd: "xml", xsl: "xml", plist: "xml", svg: "xml", vue: "xml",
  "c++": "cpp", cc: "cpp", hh: "cpp", hpp: "cpp", cxx: "cpp", hxx: "cpp",
  h: "c",
  cs: "csharp", "c#": "csharp",
  rs: "rust",
  rb: "ruby", gemspec: "ruby", podspec: "ruby", thor: "ruby", irb: "ruby",
  kt: "kotlin", kts: "kotlin",
  ps: "powershell", ps1: "powershell", pwsh: "powershell",
  objc: "objectivec", mm: "objectivec", "obj-c": "objectivec", "obj-c++": "objectivec",
  tex: "latex", math: "latex",
  patch: "diff",
  docker: "dockerfile",
  mk: "makefile", mak: "makefile", make: "makefile",
  bat: "dos", cmd: "dos",
  toml: "ini",
  gql: "graphql",
  pl: "perl", pm: "perl",
  clj: "clojure", edn: "clojure",
  hs: "haskell",
  ml: "ocaml",
  vb: "vbnet",
  postgres: "pgsql", postgresql: "pgsql",
  commonlisp: "lisp",
  wolfram: "mathematica", wl: "mathematica",
  golang: "go",
  golangc: "go",
  php3: "php", php4: "php", php5: "php", php6: "php", php7: "php", php8: "php",
  nginxconf: "nginx",
  sv: "verilog", svh: "verilog",
  text: "plaintext", txt: "plaintext",
  tsrx: "tsrx",
};
type FallbackLanguageKey = keyof typeof fallbackLanguages;

let fallbackCore: Promise<HLJSApi> | undefined;
let fallbackAllLoaded: Promise<HLJSApi> | undefined;
const fallbackGrammarLoads = new Map<string, Promise<void>>();

const getFallbackCore = () => {
  if (!fallbackCore) {
    fallbackCore = import("highlight.js/lib/core")
      .then(({ default: hljs }) => hljs)
      .catch((err) => {
        fallbackCore = undefined;
        throw err;
      });
  }
  return fallbackCore;
};

function resolveFallbackCanonical(name: string): FallbackLanguageKey | "tsrx" | null {
  if (name === "tsrx") return "tsrx";
  if (Object.hasOwn(fallbackLanguages, name)) return name as FallbackLanguageKey;
  return fallbackLanguageAliases[name] ?? null;
}

async function loadSingleFallbackLanguage(hljs: HLJSApi, canonical: FallbackLanguageKey | "tsrx"): Promise<void> {
  if (hljs.getLanguage(canonical)) return;
  let pending = fallbackGrammarLoads.get(canonical);
  if (!pending) {
    pending = (async () => {
      if (canonical === "tsrx") {
        await Promise.all([
          loadSingleFallbackLanguage(hljs, "xml"),
          loadSingleFallbackLanguage(hljs, "css"),
          loadSingleFallbackLanguage(hljs, "typescript"),
        ]);
        const { default: typescript } = await fallbackLanguages.typescript();
        if (!hljs.getLanguage("tsrx")) {
          hljs.registerLanguage("tsrx", tsrxGrammar(typescript));
        }
        return;
      }
      const { default: grammar } = await fallbackLanguages[canonical]();
      if (!hljs.getLanguage(canonical)) {
        hljs.registerLanguage(canonical, grammar);
      }
      if (canonical === "javascript") hljs.registerAliases(["threejs"], { languageName: "javascript" });
      else if (canonical === "lisp") hljs.registerAliases(["commonlisp"], { languageName: "lisp" });
      else if (canonical === "mathematica") hljs.registerAliases(["wolfram"], { languageName: "mathematica" });
      else if (canonical === "typescript") hljs.registerAliases(["recharts"], { languageName: "typescript" });
      else if (canonical === "xml") hljs.registerAliases(["vue"], { languageName: "xml" });
    })().catch((err) => {
      fallbackGrammarLoads.delete(canonical);
      throw err;
    });
    fallbackGrammarLoads.set(canonical, pending);
  }
  await pending;
}

const getFallbackAll = () => {
  if (!fallbackAllLoaded) {
    fallbackAllLoaded = (async () => {
      const hljs = await getFallbackCore();
      const grammars = await Promise.all(
        Object.entries(fallbackLanguages).map(async ([name, load]) => [name, await load()] as const),
      );
      // Registration order is also the native auto-detection tie breaker.
      for (const [name, grammar] of grammars) {
        if (!hljs.getLanguage(name)) hljs.registerLanguage(name, grammar.default);
      }
      hljs.registerAliases(["threejs"], { languageName: "javascript" });
      hljs.registerAliases(["commonlisp"], { languageName: "lisp" });
      hljs.registerAliases(["wolfram"], { languageName: "mathematica" });
      hljs.registerAliases(["recharts"], { languageName: "typescript" });
      hljs.registerAliases(["vue"], { languageName: "xml" });
      if (!hljs.getLanguage("tsrx")) {
        const { default: typescript } = await fallbackLanguages.typescript();
        hljs.registerLanguage("tsrx", tsrxGrammar(typescript));
      }
      return hljs;
    })().catch((err) => {
      fallbackAllLoaded = undefined;
      throw err;
    });
  }
  return fallbackAllLoaded;
};

// The native TSRX fallback extends TypeScript with JSX and template blocks.
const tsrxGrammar = (typescript: LanguageFn): LanguageFn => hljs => {
  const grammar = typescript(hljs);
  const block: Mode = { begin: /\{/, end: /\}/, keywords: grammar.keywords as Mode["keywords"], contains: ["self", ...grammar.contains], relevance: 0 };
  const attributes: Mode = {
    begin: /(?=[\s/>])/, end: /\/?>/, scope: "tag", relevance: 0,
    "on:begin": (match, response) => {
      const input = match.input ?? "";
      let start = match.index ?? 0;
      while (start > 0 && /[\w.:-]/.test(input[start - 1])) start--;
      if (input[start - 1] !== "<" || !/[A-Za-z]/.test(input[start] ?? "")) response.ignoreMatch();
    },
    contains: [block, { scope: "attr", match: /[A-Za-z_$][\w$:.-]*/, relevance: 0 }, hljs.APOS_STRING_MODE, hljs.QUOTE_STRING_MODE],
  };
  const selfClosing: Mode = {
    begin: [/<(?=[A-Za-z])/, /[A-Za-z][\w.:-]*(?=[\s/>])/], beginScope: { 1: "tag", 2: "name" },
    end: /\/>/, endScope: "tag", relevance: 0,
    "on:begin": (match, response) => {
      const input = match.input ?? "";
      const start = (match.index ?? 0) + match[0].length;
      const end = Math.min(input.length, start + 4096);
      let depth = 0, quote = "";
      for (let index = start; index < end; index++) {
        const character = input[index];
        if (quote) { if (character === "\\") index++; else if (character === quote) quote = ""; }
        else if (character === '"' || character === "'" || character === "`") quote = character;
        else if (character === "{") depth++;
        else if (character === "}" && depth > 0) depth--;
        else if (character === ">" && depth === 0) { if (input[index - 1] !== "/") response.ignoreMatch(); return; }
      }
      response.ignoreMatch();
    },
    contains: [{ ...attributes, begin: /\s+/, end: /(?=\/>)/ }],
  };
  const fragment: Mode = { begin: /<>/, end: /<\/>/, beginScope: "tag", endScope: "tag", relevance: 0, contains: [] };
  const tag: Mode = {
    begin: [/<(?=[A-Za-z])/, /[A-Za-z][\w.:-]*(?=[\s/>])/], beginScope: { 1: "tag", 2: "name" },
    end: [/<\/(?=[A-Za-z])/, /[A-Za-z][\w.:-]*/, /\s*>/], endScope: { 1: "tag", 2: "name", 3: "tag" }, relevance: 0,
    "on:begin": (match, response) => { if (/[\w$]/.test(match.input?.[(match.index ?? 0) - 1] ?? "")) response.ignoreMatch(); }, contains: [],
  };
  const nestedTag: Mode = { ...tag, "on:begin": undefined, contains: [] };
  const modes: Mode[] = [
    { scope: "keyword", match: /@\{|@(?:if|else|for|empty|switch|case|default|try|pending|catch)\b/, relevance: 0 },
    { begin: [/<(?=style[\s>])/, /style(?=[\s>])/], beginScope: { 1: "tag", 2: "name" },
      end: [/<\/(?=style\s*>)/, /style/, /\s*>/], endScope: { 1: "tag", 2: "name", 3: "tag" }, relevance: 0,
      contains: [attributes, { begin: /(?!<\/style\s*>)/, end: /(?=<\/style\s*>)/, subLanguage: "css", relevance: 0,
        "on:begin": (match, response) => { if (match.input?.[(match.index ?? 0) - 1] !== ">") response.ignoreMatch(); } }] },
    selfClosing, fragment, tag, block,
  ];
  const nestedModes = modes.map(mode => mode === tag ? nestedTag : mode);
  tag.contains = [attributes, ...nestedModes]; nestedTag.contains = tag.contains; fragment.contains = nestedModes;
  block.contains = ["self", ...modes.filter(mode => mode !== block), ...grammar.contains];
  const contains = grammar.contains.map(mode => mode.contains?.some(inner => typeof inner !== "string" && inner.subLanguage === "xml")
    ? { ...mode, contains: [...modes, ...mode.contains] } : mode);
  return { ...grammar, name: "TSRX", aliases: [], disableAutodetect: true, contains: [...modes, ...contains] } as HighlightGrammar;
};

const markdownCache = new Map<string, { lines: string[]; size: number }>();
let markdownCacheSize = 0;
const fallbackEntities: Record<string, string> = {
  "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#x27;": "'",
};
const fallbackSource = (html: string) => html.replace(/<\/?span\b[^>]*>/g, "").replace(/&(amp|lt|gt|quot|#x27);/g, entity => fallbackEntities[entity]);
const highlightedHtmlLines = (html: string): string[] => {
  const lines: string[] = [];
  const scopes: string[] = [];
  let line = "", offset = 0;
  // The line renderer inserts each fragment separately. Retain the same
  // nested syntax classes if a fallback string/comment spans a source break.
  for (const match of html.matchAll(/<span\b[^>]*>|<\/span>|\n/g)) {
    line += html.slice(offset, match.index);
    const markup = match[0];
    if (markup === "\n") {
      lines.push(line + "</span>".repeat(scopes.length));
      line = scopes.join("");
    } else {
      line += markup;
      if (markup === "</span>") scopes.pop();
      else scopes.push(markup);
    }
    offset = match.index + markup.length;
  }
  lines.push(line + html.slice(offset));
  return lines;
};
export async function highlightMarkdownCode(code: string, language?: string, options?: Pick<CodeHighlightOptions, "cache">): Promise<string[]> {
  let normalized = language?.trim().toLowerCase() || undefined;
  const key = options?.cache === false ? undefined : `${normalized ?? ""}\0${code}`;
  const cached = key === undefined ? undefined : markdownCache.get(key);
  if (cached && key !== undefined) { markdownCache.delete(key); markdownCache.set(key, cached); return [...cached.lines]; }
  let html: string | undefined;
  if (normalized === undefined) {
    const automatic = (await getFallbackAll()).highlightAuto(code);
    normalized = automatic.language;
    html = automatic.value;
  }
  if (normalized !== undefined && /^(plaintext|text|txt)$/.test(normalized)) {
    html = escapeHtml(code);
  } else if (normalized !== undefined && normalized !== "tsrx") {
    try {
      const engine = await getPierre();
      const lang = markdownLanguageAliases[normalized] ?? normalized;
      if (engine?.isSupportedLanguage(lang)) {
        const classes = new Map(engine.tokenNames.map(scope => [`var(--hls-${scope.replace(/[._]/g, "-")})`, classForScope(scope)]));
        const tokens = engine.codeToTokens(code, { lang: lang as Parameters<typeof engine.codeToTokens>[1]["lang"], theme: markdownTheme }).tokens;
        let cursor = 0;
        html = "";
        for (const line of tokens) for (const token of line) {
          html += escapeHtml(code.slice(cursor, token.offset));
          const content = escapeHtml(token.content), name = token.color === undefined ? undefined : classes.get(token.color);
          html += name === undefined ? content : `<span class="${name}">${content}</span>`;
          cursor = token.offset + token.content.length;
        }
        html += escapeHtml(code.slice(cursor));
      }
    } catch { /* cVab retains its registered highlight.js fallback. */ }
  }
  if (html === undefined) {
    const canonical = normalized !== undefined ? resolveFallbackCanonical(normalized) : null;
    if (!canonical || canonical === "plaintext") {
      html = escapeHtml(code);
    } else {
      const hljs = await getFallbackCore();
      await loadSingleFallbackLanguage(hljs, canonical);
      const lang = hljs.getLanguage(normalized!) ? normalized! : canonical;
      html = hljs.highlight(code, { language: lang }).value;
    }
  }
  // Some unfinished TSRX captures in the native fallback can emit generated
  // "undefined" text. A failed classification must still preserve source.
  if (fallbackSource(html) !== code) html = escapeHtml(code);
  // HTML parsing normalizes literal CR characters, unlike source text nodes.
  // Keep CRLF and lone CR exactly as authored when token markup is inserted.
  html = html.replaceAll("\r", "&#13;");
  const lines = highlightedHtmlLines(html);
  if (key !== undefined) {
    const size = 2 * (key.length + code.length + html.length + (normalized?.length ?? 0)) + 128;
    if (size <= 1048576) {
      markdownCacheSize -= markdownCache.get(key)?.size ?? 0;
      markdownCache.set(key, { lines: [...lines], size }); markdownCacheSize += size;
      while (markdownCache.size > 100 || markdownCacheSize > 4194304) {
        const first = markdownCache.keys().next().value!;
        markdownCacheSize -= markdownCache.get(first)!.size; markdownCache.delete(first);
      }
    }
  }
  return lines;
}
