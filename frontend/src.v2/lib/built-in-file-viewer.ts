// ChatGPT 26.1218.51550, 509236.9d5822ab29.js AwDt._ (no contentKind).
// CAlb.o → rulp.K → BuNk.getTextFileEditor. Preserve case-sensitive names.
const editorKeys = new Set(`
1c abap as ada adb ads adoc asciidoc component.html component.ts conf htaccess cls trigger apl
applescript scpt ara asm s astro awk bal sh bash bat cmd be beancount bib bicep blade.php bsl c h cs
cpp cppm hpp cc cxx hh cdc cairo clar clj cljs cljc soy cmake CMakeLists.txt cob cbl cobol
CODEOWNERS ql coffee lisp cl lsp log v cql cr css csv cue cypher cyp d dart dax desktop diff patch
Dockerfile dockerfile env dm edge el ex exs elm erb erl hrl f for fs fsi fsx f03 f08 f18 f77 f90 f95
fnl fish ftl tres res gd gdshader gs feature COMMIT_EDITMSG git-rebase-todo gjs gleam gts glsl vert
frag shader gp plt gnuplot go graphql gql groovy gvy hack haml hbs handlebars hs lhs hx hcl hjson
hlsl fx html htm http rest hxml hy imba ini cfg jade pug java js mjs cjs jinja jinja2 j2 jison jl
json json5 jsonc jsonl jsonnet libsonnet jssm jsx kt kts kql tex ltx lean less liquid lit ll logo
lua luau Makefile mk makefile md markdown marko m mat mdc mdx wiki mediawiki mmd mermaid mips mojo
\u{1F525} move nar nf nim nims nimble nix nu mm ml mli mll mly odin pas p pl pm t raku p6 pl6 php
phtml pls sql po polar pcss pot potx pq pqm ps1 psm1 psd1 prisma pro P properties proto pp purs py
pyw pyi BUCK BUILD PACKAGE WORKSPACE Tiltfile bazel bxl bzl bzlmod star sky qml qmldir qss r R rkt
rktl razor cshtml rb rbw reg regex rel rs rst rake gemspec jbuilder builder rabl arb ru podspec
Gemfile Rakefile Guardfile Capfile Berksfile Brewfile Vagrantfile Thorfile Appraisals Dangerfile sas
sass scala sc scm ss sld scss sdbl shadergraph st sol sparql rq spl config do ado dta styl stylus
svelte swift sv svh service socket device timer talon tasl tcl templ tf tfvars toml ts mts cts tsp
tsv tsx ttl twig typ vv vala vapi vb vbs bas vh vhd vhdl vim vue vine.ts vy wasm wat wy wgsl wit wl
nb xml xsl xslt yaml yml zs zig zsh
sty
`.trim().split(/\s+/));

// mWJ5.s uses the full path after the last dot, including leading dots.
const languageExtensions = new Set(`
sh zsh bash c bat cmd c++ c++m h h++ hpp hh hxx cc cpp cxx cs csx css dockerfile go graphql graphqls
gql htm html xhtml ini toml java cjs js mjs json json5 jsonc jsonl ndjson webmanifest jsx kt kts tex
less lua md markdown mdx pl php php4 php5 phtml ps1 psd1 psm1 py pyi pyw bzl bazel r rb rs sass scss
sql swift tsx cts mts ts xml yml yaml
`.trim().split(/\s+/));

// XCBk.Y / if2g.K / Rixd.Z require a nonempty stem.
const previewExtensions = new Set(`
csv docx ipynb pdf pptx tsv xlsx xlsm zip aac flac m4a mp3
mp4a oga ogg opus wav mp4 ogv webm avif bmp gif ico jpeg jpg png webp svg mdown mkd txt
`.trim().split(/\s+/));

export function hasBuiltInFileViewer(path: string): boolean {
  const name = path.split(/[\\/]/).at(-1) ?? "";
  const lower = name.toLowerCase();
  if (lower === "makefile" || lower === "containerfile" || lower === "dockerfile") return true;
  if (languageExtensions.has(path.slice(path.lastIndexOf(".") + 1).toLowerCase())) return true;
  if (lower.endsWith(".xtx")) return true; // Rixd.K also accepts a leading dot.
  const dot = lower.lastIndexOf(".");
  if (dot > 0 && previewExtensions.has(lower.slice(dot + 1))) return true;
  if (lower.endsWith(".wasm")) return false;
  return [name, lower].some(value => editorKeys.has(value)
    || (dot >= 0 && (editorKeys.has(value.slice(dot + 1)) || editorKeys.has(value.slice(value.indexOf(".") + 1)))));
}
