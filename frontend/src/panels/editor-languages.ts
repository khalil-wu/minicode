// Keep the editor's filename detection, language picker and registered language
// IDs together. Grammar definitions remain Monaco's lazy native providers.
export const editorLanguages = [
  ["plaintext", "纯文本"], ["c", "C"], ["cpp", "C++"], ["csharp", "C#"],
  ["typescript", "TypeScript"], ["javascript", "JavaScript"], ["python", "Python"],
  ["rust", "Rust"], ["go", "Go"], ["java", "Java"], ["kotlin", "Kotlin"],
  ["swift", "Swift"], ["ruby", "Ruby"], ["php", "PHP"], ["sql", "SQL"],
  ["shell", "Shell"], ["powershell", "PowerShell"], ["dockerfile", "Dockerfile"],
  ["html", "HTML"], ["xml", "XML"], ["css", "CSS"], ["scss", "SCSS"], ["less", "Less"],
  ["json", "JSON"], ["yaml", "YAML"], ["graphql", "GraphQL"], ["ini", "INI"],
  ["markdown", "Markdown"], ["toml", "TOML"], ["makefile", "Makefile"],
  ["diff", "Diff"], ["vue", "Vue"], ["svelte", "Svelte"],
] as const;

const extensionLanguages: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", pyi: "python", pyw: "python",
  c: "c", h: "c", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", hxx: "cpp",
  cs: "csharp", csx: "csharp", rs: "rust", go: "go", java: "java", kt: "kotlin", kts: "kotlin",
  swift: "swift", rb: "ruby", gemspec: "ruby", rake: "ruby", php: "php", phtml: "php",
  sql: "sql", sh: "shell", bash: "shell", zsh: "shell", ps1: "powershell", psm1: "powershell", psd1: "powershell",
  html: "html", htm: "html", xml: "xml", svg: "xml", xsl: "xml", xsd: "xml",
  css: "css", scss: "scss", less: "less", json: "json", jsonc: "json",
  yml: "yaml", yaml: "yaml", graphql: "graphql", gql: "graphql", ini: "ini",
  md: "markdown", mdx: "markdown", markdown: "markdown",
  toml: "toml",
  vue: "vue", svelte: "svelte",
  diff: "diff", patch: "diff",
  mk: "makefile", mak: "makefile",
};

const filenameLanguages: Record<string, string> = {
  dockerfile: "dockerfile", containerfile: "dockerfile",
  makefile: "makefile", gnumakefile: "makefile",
  "cargo.lock": "toml",
  gemfile: "ruby", rakefile: "ruby",
  ".bashrc": "shell", ".bash_profile": "shell", ".bash_login": "shell", ".profile": "shell",
  ".zshrc": "shell", ".zprofile": "shell", ".zshenv": "shell", ".zlogin": "shell",
  ".editorconfig": "ini",
};

export function guessEditorLanguage(path: string): string {
  const name = path.split(/[/\\]/).pop()?.toLowerCase() ?? "";
  if (Object.hasOwn(filenameLanguages, name)) return filenameLanguages[name];
  if (/^(?:dockerfile|containerfile)\./.test(name)) return "dockerfile";
  if (/^makefile\./.test(name)) return "makefile";
  const dot = name.lastIndexOf(".");
  const extension = dot < 0 ? "" : name.slice(dot + 1);
  return Object.hasOwn(extensionLanguages, extension) ? extensionLanguages[extension] : "plaintext";
}

let languageDefinitions: Promise<unknown[]> | undefined;
export function loadEditorLanguages(): Promise<unknown[]> {
  // Loading a registration does not eagerly load its grammar. Monaco calls
  // each native provider's loader when the language is first encountered.
  return languageDefinitions ??= Promise.all([
    import("monaco-editor/languages/definitions/typescript/register.js"),
    import("monaco-editor/languages/definitions/javascript/register.js"),
    import("monaco-editor/languages/definitions/python/register.js"),
    import("monaco-editor/languages/definitions/cpp/register.js"),
    import("monaco-editor/languages/definitions/csharp/register.js"),
    import("monaco-editor/languages/definitions/rust/register.js"),
    import("monaco-editor/languages/definitions/go/register.js"),
    import("monaco-editor/languages/definitions/java/register.js"),
    import("monaco-editor/languages/definitions/kotlin/register.js"),
    import("monaco-editor/languages/definitions/swift/register.js"),
    import("monaco-editor/languages/definitions/ruby/register.js"),
    import("monaco-editor/languages/definitions/php/register.js"),
    import("monaco-editor/languages/definitions/sql/register.js"),
    import("monaco-editor/languages/definitions/shell/register.js"),
    import("monaco-editor/languages/definitions/powershell/register.js"),
    import("monaco-editor/languages/definitions/dockerfile/register.js"),
    import("monaco-editor/languages/definitions/html/register.js"),
    import("monaco-editor/languages/definitions/xml/register.js"),
    import("monaco-editor/languages/definitions/css/register.js"),
    import("monaco-editor/languages/definitions/scss/register.js"),
    import("monaco-editor/languages/definitions/less/register.js"),
    import("monaco-editor/languages/definitions/yaml/register.js"),
    import("monaco-editor/languages/definitions/graphql/register.js"),
    import("monaco-editor/languages/definitions/ini/register.js"),
    import("monaco-editor/languages/definitions/markdown/register.js"),
    import("monaco-editor/languages/features/json/register.js"),
    Promise.all([
      import("./monaco-runtime"),
      import("./editor-extra-monarch-languages"),
    ]).then(([monaco, { registerExtraMonarchLanguages }]) => {
      registerExtraMonarchLanguages(monaco);
    }),
  ]).catch(error => {
    languageDefinitions = undefined;
    throw error;
  });
}
