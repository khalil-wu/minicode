// File comparison supports the desktop Files viewer's named syntax files and extensions.
const syntaxFiles = new Set([
  "1c", "abap", "as", "ada", "adb", "ads", "adoc", "asciidoc",
  "component.html", "component.ts", "conf", "htaccess", "cls", "trigger", "apl", "applescript",
  "scpt", "ara", "asm", "s", "astro", "awk", "bal", "sh",
  "bash", "bat", "cmd", "be", "beancount", "bib", "bicep", "blade.php",
  "bsl", "c", "h", "cs", "cpp", "hpp", "cc", "cxx",
  "hh", "cdc", "cairo", "clar", "clj", "cljs", "cljc", "soy",
  "cmake", "CMakeLists.txt", "cob", "cbl", "cobol", "CODEOWNERS", "ql", "coffee",
  "lisp", "cl", "lsp", "log", "v", "cql", "cr", "css",
  "csv", "cue", "cypher", "cyp", "d", "dart", "dax", "desktop",
  "diff", "patch", "Dockerfile", "dockerfile", "env", "dm", "edge", "el",
  "ex", "exs", "elm", "erb", "erl", "hrl", "f", "for",
  "fs", "fsi", "fsx", "f03", "f08", "f18", "f77", "f90",
  "f95", "fnl", "fish", "ftl", "tres", "res", "gd", "gdshader",
  "gs", "feature", "COMMIT_EDITMSG", "git-rebase-todo", "gjs", "gleam", "gts", "glsl",
  "vert", "frag", "shader", "gp", "plt", "gnuplot", "go", "graphql",
  "gql", "groovy", "gvy", "hack", "haml", "hbs", "handlebars", "hs",
  "lhs", "hx", "hcl", "hjson", "hlsl", "fx", "html", "htm",
  "http", "rest", "hxml", "hy", "imba", "ini", "cfg", "jade",
  "pug", "java", "js", "mjs", "cjs", "jinja", "jinja2", "j2",
  "jison", "jl", "json", "json5", "jsonc", "jsonl", "jsonnet", "libsonnet",
  "jssm", "jsx", "kt", "kts", "kql", "tex", "xtx", "ltx", "lean",
  "less", "liquid", "lit", "ll", "logo", "lua", "luau", "Makefile",
  "mk", "makefile", "md", "markdown", "marko", "m", "mat", "mdc",
  "mdx", "wiki", "mediawiki", "mmd", "mermaid", "mips", "mojo", "🔥",
  "move", "nar", "nf", "nim", "nims", "nimble", "nix", "nu",
  "mm", "ml", "mli", "mll", "mly", "odin", "pas", "p",
  "pl", "pm", "t", "raku", "p6", "pl6", "php", "phtml",
  "pls", "sql", "po", "polar", "pcss", "pot", "potx", "pq",
  "pqm", "ps1", "psm1", "psd1", "prisma", "pro", "P", "properties",
  "proto", "pp", "purs", "py", "pyw", "pyi", "BUCK", "BUILD",
  "PACKAGE", "WORKSPACE", "Tiltfile", "bazel", "bxl", "bzl", "bzlmod", "star",
  "sky", "qml", "qmldir", "qss", "r", "R", "rkt", "rktl",
  "razor", "cshtml", "rb", "rbw", "reg", "regex", "rel", "rs",
  "rst", "rake", "gemspec", "jbuilder", "builder", "rabl", "arb", "ru",
  "podspec", "Gemfile", "Rakefile", "Guardfile", "Capfile", "Berksfile", "Brewfile", "Vagrantfile",
  "Thorfile", "Appraisals", "Dangerfile", "sas", "sass", "scala", "sc", "scm",
  "ss", "sld", "scss", "sdbl", "shadergraph", "st", "sol", "sparql",
  "rq", "spl", "config", "do", "ado", "dta", "styl", "stylus",
  "svelte", "swift", "sv", "svh", "service", "socket", "device", "timer",
  "talon", "tasl", "tcl", "templ", "tf", "tfvars", "toml", "ts",
  "mts", "cts", "tsp", "tsrx", "tsv", "tsx", "ttl", "twig", "typ",
  "vv", "vala", "vapi", "vb", "vbs", "bas", "vh", "vhd",
  "vhdl", "vim", "vue", "vine.ts", "vy", "wasm", "wat", "wy",
  "wgsl", "wit", "wl", "nb", "xml", "xsl", "xslt", "yaml",
  "yml", "zs", "zig", "zsh", "sty",
]);
const markdownExtensions = new Set(['markdown', 'md', 'mdown', 'mdx', 'mkd']);

function hasSyntax(name: string): boolean {
  if (syntaxFiles.has(name)) return true;
  const compoundExtension = name.match(/\.([^/\\]+\.[^/\\]+)$/)?.[1];
  if (compoundExtension && syntaxFiles.has(compoundExtension)) return true;
  return syntaxFiles.has(name.match(/\.([^.]+)$/)?.[1] ?? '');
}

export function fileSupportsComparison(path: string): boolean {
  const name = path.split(/[/\\]/).at(-1)!;
  const lowercase = name.toLowerCase();
  const dot = lowercase.lastIndexOf('.');
  const extension = dot > 0 && dot < lowercase.length - 1 ? lowercase.slice(dot + 1) : null;
  if (extension === 'txt' || extension !== null && markdownExtensions.has(extension)) return true;
  if (lowercase.endsWith('.wasm')) return false;
  return hasSyntax(name) || hasSyntax(lowercase);
}
