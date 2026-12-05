import type * as Monaco from "monaco-editor/editor/editor.api.js";

type ExtraLanguageSpec = {
  id: string;
  extensions?: string[];
  filenames?: string[];
  aliases?: string[];
  configuration: Monaco.languages.LanguageConfiguration;
  monarch: Monaco.languages.IMonarchLanguage;
};

const hashCommentConfig: Monaco.languages.LanguageConfiguration = {
  comments: { lineComment: "#" },
  brackets: [
    ["[", "]"],
    ["{", "}"],
    ["(", ")"],
  ],
  autoClosingPairs: [
    { open: "[", close: "]" },
    { open: "{", close: "}" },
    { open: "(", close: ")" },
    { open: '"', close: '"' },
    { open: "'", close: "'" },
  ],
  surroundingPairs: [
    { open: "[", close: "]" },
    { open: "{", close: "}" },
    { open: "(", close: ")" },
    { open: '"', close: '"' },
    { open: "'", close: "'" },
  ],
};

const htmlTemplateConfig: Monaco.languages.LanguageConfiguration = {
  comments: { blockComment: ["<!--", "-->"] },
  brackets: [
    ["<!--", "-->"],
    ["<", ">"],
    ["{", "}"],
    ["(", ")"],
  ],
  autoClosingPairs: [
    { open: "{", close: "}" },
    { open: "[", close: "]" },
    { open: "(", close: ")" },
    { open: '"', close: '"' },
    { open: "'", close: "'" },
    { open: "<!--", close: "-->" },
  ],
  surroundingPairs: [
    { open: "<", close: ">" },
    { open: '"', close: '"' },
    { open: "'", close: "'" },
    { open: "{", close: "}" },
  ],
};

const scriptRules: Record<string, Monaco.languages.IMonarchLanguageRule[]> = {
  scriptBlock: [
    [/<\/script\s*>/, { token: "tag", next: "@pop" }],
    [/\/\/.*$/, "comment"],
    [/\/\*/, "comment", "@scriptComment"],
    [/`/, "string", "@scriptTemplateString"],
    [/"([^"\\]|\\.)*$/, "string.invalid"],
    [/"/, "string", "@scriptDoubleString"],
    [/'([^'\\]|\\.)*$/, "string.invalid"],
    [/'/, "string", "@scriptSingleString"],
    [/\b(?:import|export|from|as|default|const|let|var|function|return|if|else|for|while|switch|case|break|continue|async|await|try|catch|finally|throw|new|typeof|instanceof|type|interface|extends|implements|enum|true|false|null|undefined)\b/, "keyword"],
    [/\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b/i, "number"],
    [/[a-zA-Z_$][\w$]*/, "identifier"],
    [/[{}()[\]]/, "delimiter.bracket"],
    [/[=<>!~?:&|+\-*/^%.,;]+/, "delimiter"],
    [/[ \t\r\n]+/, "white"],
  ],
  scriptComment: [
    [/[^/*]+/, "comment"],
    [/\*\//, "comment", "@pop"],
    [/[/*]/, "comment"],
  ],
  scriptDoubleString: [
    [/[^\\"]+/, "string"],
    [/\\./, "string.escape"],
    [/"/, "string", "@pop"],
  ],
  scriptSingleString: [
    [/[^\\']+/, "string"],
    [/\\./, "string.escape"],
    [/'/, "string", "@pop"],
  ],
  scriptTemplateString: [
    [/\$\{/, { token: "delimiter.bracket", next: "@scriptTemplateExpr" }],
    [/[^\\`$]+/, "string"],
    [/\\./, "string.escape"],
    [/`/, "string", "@pop"],
  ],
  scriptTemplateExpr: [
    [/\{/, { token: "delimiter.bracket", next: "@scriptBraceBlock" }],
    [/\}/, { token: "delimiter.bracket", next: "@pop" }],
    { include: "@scriptBlock" },
  ],
  scriptBraceBlock: [
    [/\{/, { token: "delimiter.bracket", next: "@scriptBraceBlock" }],
    [/\}/, { token: "delimiter.bracket", next: "@pop" }],
    { include: "@scriptBlock" },
  ],
  styleBlock: [
    [/<\/style\s*>/, { token: "tag", next: "@pop" }],
    [/\/\*/, "comment", "@scriptComment"],
    [/"([^"\\]|\\.)*"/, "string"],
    [/'([^'\\]|\\.)*'/, "string"],
    [/#[0-9a-fA-F]{3,8}\b/, "number.hex"],
    [/-?\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|deg|s|ms)?\b/, "number"],
    [/[\w-]+(?=\s*:)/, "attribute.name"],
    [/[.#]?[\w-]+/, "tag"],
    [/[{}()[\]:;,]/, "delimiter"],
    [/[ \t\r\n]+/, "white"],
  ],
  htmlComment: [
    [/-->/, "comment", "@pop"],
    [/[^-]+/, "comment"],
    [/./, "comment"],
  ],
};

const tomlSpec: ExtraLanguageSpec = {
  id: "toml",
  extensions: [".toml"],
  filenames: ["Cargo.lock"],
  aliases: ["TOML", "toml"],
  configuration: hashCommentConfig,
  monarch: {
    defaultToken: "",
    tokenPostfix: ".toml",
    includeLF: true,
    brackets: [
      { open: "[", close: "]", token: "delimiter.square" },
      { open: "{", close: "}", token: "delimiter.curly" },
    ],
    tokenizer: {
      root: [
        [/[ \t\r\n]+/, "white"],
        [/#.*$/, "comment"],
        [/^\s*\[\[/, { token: "metatag", next: "@tableHeader" }],
        [/^\s*\[/, { token: "metatag", next: "@tableHeader" }],
        [/[A-Za-z0-9_-]+(?=\s*[.=])/, "key"],
        [/"([^"\\]|\\.)*"(?=\s*[.=])/, "key"],
        [/'[^']*'(?=\s*[.=])/, "key"],
        [/=/, "delimiter", "@value"],
        [/[.,{}[\]]/, "delimiter"],
      ],
      tableHeader: [
        [/\]\]|\]/, { token: "metatag", next: "@pop" }],
        [/"([^"\\]|\\.)*"/, "type.identifier"],
        [/'[^']*'/, "type.identifier"],
        [/[A-Za-z0-9_.-]+/, "type.identifier"],
        [/#.*$/, { token: "comment", next: "@pop" }],
        [/\r?\n/, { token: "white", next: "@pop" }],
        [/[ \t]+/, "white"],
      ],
      value: [
        [/[ \t]+/, "white"],
        [/#.*$/, { token: "comment", next: "@pop" }],
        [/\r?\n/, { token: "white", next: "@pop" }],
        [/"""/, "string", "@multilineBasicString"],
        [/'''/, "string", "@multilineLiteralString"],
        [/"([^"\\]|\\.)*"/, "string"],
        [/'[^']*'/, "string"],
        [/\b(?:true|false)\b/, "keyword"],
        [/\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?/, "number.date"],
        [/\d{2}:\d{2}:\d{2}(?:\.\d+)?/, "number.date"],
        [/[+-]?(?:0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+)/, "number.hex"],
        [/[+-]?(?:inf|nan)\b/, "number.float"],
        [/[+-]?\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d[\d_]*)?/, "number"],
        [/\[/, { token: "delimiter.square", next: "@inlineArray" }],
        [/\{/, { token: "delimiter.curly", next: "@inlineTable" }],
      ],
      inlineArray: [
        [/\]/, { token: "delimiter.square", next: "@pop" }],
        [/#.*$/, "comment"],
        [/"""/, "string", "@multilineBasicString"],
        [/'''/, "string", "@multilineLiteralString"],
        [/"([^"\\]|\\.)*"/, "string"],
        [/'[^']*'/, "string"],
        [/\b(?:true|false)\b/, "keyword"],
        [/[+-]?\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d[\d_]*)?/, "number"],
        [/\[/, { token: "delimiter.square", next: "@inlineArray" }],
        [/\{/, { token: "delimiter.curly", next: "@inlineTable" }],
        [/,/, "delimiter"],
        [/[ \t\r\n]+/, "white"],
      ],
      inlineTable: [
        [/\}/, { token: "delimiter.curly", next: "@pop" }],
        [/\{/, { token: "delimiter.curly", next: "@inlineTable" }],
        [/\[/, { token: "delimiter.square", next: "@inlineArray" }],
        [/[A-Za-z0-9_-]+(?=\s*[.=])/, "key"],
        [/"([^"\\]|\\.)*"(?=\s*[.=])/, "key"],
        [/'[^']*'(?=\s*[.=])/, "key"],
        [/"""/, "string", "@multilineBasicString"],
        [/'''/, "string", "@multilineLiteralString"],
        [/"([^"\\]|\\.)*"/, "string"],
        [/'[^']*'/, "string"],
        [/\b(?:true|false)\b/, "keyword"],
        [/\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?/, "number.date"],
        [/\d{2}:\d{2}:\d{2}(?:\.\d+)?/, "number.date"],
        [/[+-]?(?:0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+)/, "number.hex"],
        [/[+-]?(?:inf|nan)\b/, "number.float"],
        [/[+-]?\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d[\d_]*)?/, "number"],
        [/[=.,]/, "delimiter"],
        [/[ \t\r\n]+/, "white"],
      ],
      multilineBasicString: [
        [/"""/, "string", "@pop"],
        [/\\./, "string.escape"],
        [/[^\\"]+/, "string"],
        [/"/, "string"],
      ],
      multilineLiteralString: [
        [/'''/, "string", "@pop"],
        [/[^']+/, "string"],
        [/'/, "string"],
      ],
    },
  },
};

const makefileSpec: ExtraLanguageSpec = {
  id: "makefile",
  extensions: [".mk", ".mak"],
  filenames: ["Makefile", "makefile", "GNUmakefile"],
  aliases: ["Makefile", "makefile"],
  configuration: hashCommentConfig,
  monarch: {
    defaultToken: "",
    tokenPostfix: ".makefile",
    includeLF: true,
    keywords: [
      "ifeq", "ifneq", "ifdef", "ifndef", "else", "endif",
      "include", "-include", "sinclude", "export", "unexport",
      "override", "define", "endef", "undefine", "vpath", "private",
    ],
    tokenizer: {
      root: [
        [/#.*$/, "comment"],
        [/^\t+/, { token: "white", next: "@recipeLine" }],
        [/^\s*(?:\.PHONY|\.DEFAULT_GOAL|\.SUFFIXES|\.PRECIOUS|\.INTERMEDIATE|\.SECONDARY|\.DELETE_ON_ERROR|\.IGNORE|\.SILENT|\.EXPORT_ALL_VARIABLES|\.NOTPARALLEL|\.ONESHELL|\.POSIX)\b/, "keyword"],
        [/^\s*(?:ifeq|ifneq|ifdef|ifndef|else|endif|include|-include|sinclude|export|unexport|override|define|endef|undefine|vpath|private)\b/, "keyword"],
        [/^\s*[A-Za-z0-9_.%/ -]+(?=\s*(?:::=|:=|\?=|\+=|!=|=))/, "variable.name"],
        [/^\s*[A-Za-z0-9_.$%/ -]+(?=\s*:[^=])/, "type.identifier"],
        [/^\s*[A-Za-z0-9_.$%/ -]+(?=\s*:$)/, "type.identifier"],
        [/\$\([A-Za-z0-9_.-]+/, { token: "variable", next: "@varParen" }],
        [/\$\{[A-Za-z0-9_.-]+/, { token: "variable", next: "@varBrace" }],
        [/\$[@%<?^*+]/, "variable.predefined"],
        [/"([^"\\]|\\.)*"/, "string"],
        [/'[^']*'/, "string"],
        [/::=|:=|\?=|\+=|!=|=|:/, "delimiter"],
        [/[()[\]{},;]/, "delimiter"],
        [/[A-Za-z_][\w.-]*/, "identifier"],
        [/[ \t\r\n]+/, "white"],
      ],
      recipeLine: [
        [/\r?\n/, { token: "white", next: "@pop" }],
        [/#.*$/, "comment"],
        [/\$\([A-Za-z0-9_.-]+/, { token: "variable", next: "@varParen" }],
        [/\$\{[A-Za-z0-9_.-]+/, { token: "variable", next: "@varBrace" }],
        [/\$[@%<?^*+]/, "variable.predefined"],
        [/"([^"\\]|\\.)*"/, "string"],
        [/'[^']*'/, "string"],
        [/[^#$"'()\r\n]+/, "string"],
      ],
      varParen: [
        [/\)/, "variable", "@pop"],
        [/[^)]+/, "variable"],
      ],
      varBrace: [
        [/\}/, "variable", "@pop"],
        [/[^}]+/, "variable"],
      ],
    },
  },
};

const diffSpec: ExtraLanguageSpec = {
  id: "diff",
  extensions: [".diff", ".patch"],
  aliases: ["Diff", "diff", "patch"],
  configuration: { comments: {} },
  monarch: {
    defaultToken: "",
    tokenPostfix: ".diff",
    tokenizer: {
      root: [
        [/^diff --git .*$/, "keyword"],
        [/^(?:index|new file mode|deleted file mode|old mode|new mode|similarity index|rename from|rename to|copy from|copy to).*$/, "metatag"],
        [/^(?:---|\+\+\+) .*$/, "type.identifier"],
        [/^@@[^@]*@@.*$/, "number"],
        [/^\+.*$/, "string"],
        [/^-.*$/, "invalid"],
        [/^\\ No newline at end of file.*$/, "comment"],
        [/^ .*$/, "white"],
        [/^.*$/, "comment"],
      ],
    },
  },
};

const vueSpec: ExtraLanguageSpec = {
  id: "vue",
  extensions: [".vue"],
  aliases: ["Vue", "vue"],
  configuration: htmlTemplateConfig,
  monarch: {
    defaultToken: "",
    tokenPostfix: ".vue",
    tokenizer: {
      root: [
        [/<!--/, "comment", "@htmlComment"],
        [/\{\{/, { token: "delimiter.bracket", next: "@mustache" }],
        [/<script\b[^>]*>/, { token: "tag", next: "@scriptBlock" }],
        [/<style\b[^>]*>/, { token: "tag", next: "@styleBlock" }],
        [/<\/?[A-Za-z][\w.-]*/, { token: "tag", next: "@tagAttrs" }],
        [/[^<{]+/, "white"],
        [/[<{]/, "delimiter"],
      ],
      tagAttrs: [
        [/\/?>/, { token: "tag", next: "@pop" }],
        [/(?:v-[\w:.-]+|[:@#][\w.-]+)/, "keyword"],
        [/[A-Za-z_:][\w:.-]*/, "attribute.name"],
        [/=/, "delimiter"],
        [/"([^"\\]|\\.)*"/, "string"],
        [/'([^'\\]|\\.)*'/, "string"],
        [/[ \t\r\n]+/, "white"],
      ],
      mustache: [
        [/\}\}/, { token: "delimiter.bracket", next: "@pop" }],
        [/\{/, { token: "delimiter.bracket", next: "@mustacheBrace" }],
        [/"([^"\\]|\\.)*"/, "string"],
        [/'([^'\\]|\\.)*'/, "string"],
        [/\b(?:true|false|null|undefined|in|of)\b/, "keyword"],
        [/\b\d+(?:\.\d+)?\b/, "number"],
        [/[A-Za-z_$][\w$]*/, "identifier"],
        [/\}/, "delimiter.bracket"],
        [/[^}{'"A-Za-z0-9_$\s]+/, "delimiter"],
        [/[ \t\r\n]+/, "white"],
      ],
      mustacheBrace: [
        [/\{/, { token: "delimiter.bracket", next: "@mustacheBrace" }],
        [/\}/, { token: "delimiter.bracket", next: "@pop" }],
        [/"([^"\\]|\\.)*"/, "string"],
        [/'([^'\\]|\\.)*'/, "string"],
        [/\b(?:true|false|null|undefined|in|of)\b/, "keyword"],
        [/\b\d+(?:\.\d+)?\b/, "number"],
        [/[A-Za-z_$][\w$]*/, "identifier"],
        [/[^}{'"A-Za-z0-9_$\s]+/, "delimiter"],
        [/[ \t\r\n]+/, "white"],
      ],
      ...scriptRules,
    },
  },
};

const svelteSpec: ExtraLanguageSpec = {
  id: "svelte",
  extensions: [".svelte"],
  aliases: ["Svelte", "svelte"],
  configuration: htmlTemplateConfig,
  monarch: {
    defaultToken: "",
    tokenPostfix: ".svelte",
    tokenizer: {
      root: [
        [/<!--/, "comment", "@htmlComment"],
        [/\{(?:[#:/@](?:if|else\s+if|else|each|await|then|catch|key|snippet|html|render|const|debug))\b/, { token: "keyword", next: "@svelteExpr" }],
        [/\{/, { token: "delimiter.bracket", next: "@svelteExpr" }],
        [/<script\b[^>]*>/, { token: "tag", next: "@scriptBlock" }],
        [/<style\b[^>]*>/, { token: "tag", next: "@styleBlock" }],
        [/<\/?[A-Za-z][\w.:$-]*/, { token: "tag", next: "@tagAttrs" }],
        [/[^<{]+/, "white"],
        [/[<{]/, "delimiter"],
      ],
      tagAttrs: [
        [/\/?>/, { token: "tag", next: "@pop" }],
        [/(?:on|bind|class|style|use|transition|in|out|animate):[\w|.-]+/, "keyword"],
        [/[A-Za-z_:][\w:.-]*/, "attribute.name"],
        [/=/, "delimiter"],
        [/\{/, { token: "delimiter.bracket", next: "@svelteExpr" }],
        [/"([^"\\]|\\.)*"/, "string"],
        [/'([^'\\]|\\.)*'/, "string"],
        [/[ \t\r\n]+/, "white"],
      ],
      svelteExpr: [
        [/\}/, { token: "delimiter.bracket", next: "@pop" }],
        [/\{/, { token: "delimiter.bracket", next: "@svelteExpr" }],
        [/"([^"\\]|\\.)*"/, "string"],
        [/'([^'\\]|\\.)*'/, "string"],
        [/\b(?:as|then|catch|true|false|null|undefined)\b/, "keyword"],
        [/\b\d+(?:\.\d+)?\b/, "number"],
        [/[A-Za-z_$][\w$]*/, "identifier"],
        [/[^}{'"A-Za-z0-9_$\s]+/, "delimiter"],
        [/[ \t\r\n]+/, "white"],
      ],
      ...scriptRules,
    },
  },
};

const EXTRA_LANGUAGES: ExtraLanguageSpec[] = [
  tomlSpec,
  makefileSpec,
  diffSpec,
  vueSpec,
  svelteSpec,
];

let registered = false;

export function registerExtraMonarchLanguages(monaco: typeof Monaco): void {
  const languages = monaco?.languages;
  if (
    registered ||
    !languages ||
    typeof languages.register !== "function" ||
    typeof languages.setLanguageConfiguration !== "function" ||
    typeof languages.setMonarchTokensProvider !== "function"
  ) {
    return;
  }
  const existingIds = new Set(
    typeof languages.getLanguages === "function"
      ? languages.getLanguages().map((language) => language.id)
      : [],
  );
  for (const spec of EXTRA_LANGUAGES) {
    if (!existingIds.has(spec.id)) {
      languages.register({
        id: spec.id,
        extensions: spec.extensions,
        filenames: spec.filenames,
        aliases: spec.aliases,
      });
    }
    languages.setLanguageConfiguration(spec.id, spec.configuration);
    languages.setMonarchTokensProvider(spec.id, spec.monarch);
  }
  registered = true;
}
