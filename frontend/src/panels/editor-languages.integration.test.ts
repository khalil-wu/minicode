/* @vitest-environment jsdom */
import { beforeAll, expect, it, vi } from "vitest";
import * as monaco from "./monaco-runtime";
import { TokenizationRegistry } from "monaco-editor/editor/common/languages.js";
import { editorLanguages, guessEditorLanguage, loadEditorLanguages } from "./editor-languages";

vi.hoisted(() => {
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  Object.defineProperty(document, "queryCommandSupported", { configurable: true, value: () => false });
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({
    matches: false, media: "", addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  }) });
});

beforeAll(async () => { await loadEditorLanguages(); });

it.each([
  ["src/main.rs", "rust", 'fn main() { let answer = "text"; }'],
  ["src/main.go", "go", 'package main\nfunc main() { var answer = "text" }'],
  ["src/Main.java", "java", 'public class Main { String answer = "text"; }'],
  ["src/main.kt", "kotlin", 'fun main() { val answer = "text" }'],
  ["src/main.swift", "swift", 'let answer = "text"'],
  ["src/Main.cs", "csharp", 'public class Main { string answer = "text"; }'],
  ["src/main.rb", "ruby", 'def answer\n  "text"\nend'],
  ["src/main.php", "php", '<?php echo "text";'],
  ["scripts/build.zsh", "shell", 'echo "text"'],
  ["scripts/build.ps1", "powershell", 'Write-Host "text"'],
  ["query.sql", "sql", "SELECT answer FROM questions"],
  ["Dockerfile.dev", "dockerfile", "FROM node:22\nRUN npm ci"],
  ["project/schema.xml", "xml", '<root name="text" />'],
  ["schema.graphql", "graphql", "type Query { answer: String }"],
  ["project/.editorconfig", "ini", "[*.ts]\nindent_size = 2"],
] as const)("opens %s with its native grammar and preserves a dirty buffer when switching language", async (path, language, source) => {
  expect(guessEditorLanguage(path)).toBe(language);
  const model = monaco.editor.createModel(source, guessEditorLanguage(path), monaco.Uri.file(`/workspace/${path}`));
  try {
    expect(model.getLanguageId()).toBe(language);
    expect(await TokenizationRegistry.getOrCreate(language)).not.toBeNull();
    expect(monaco.editor.tokenize(source, language).flat().some(token => token.type.length > 0)).toBe(true);
    model.pushEditOperations(null, [{ range: new monaco.Range(1, 1, 1, 1), text: " " }], () => null);
    const content = model.getValue(), version = model.getVersionId();
    monaco.editor.setModelLanguage(model, "plaintext");
    monaco.editor.setModelLanguage(model, language);
    expect(model.getValue()).toBe(content);
    expect(model.getVersionId()).toBe(version);
    expect(model.canUndo()).toBe(true);
  } finally { model.dispose(); }
});

it("registers every selectable language and restricts filename detection to the basename", () => {
  const registered = new Set(monaco.languages.getLanguages().map(language => language.id));
  for (const [id] of editorLanguages) expect(registered.has(id), id).toBe(true);
  expect(guessEditorLanguage("C:\\project\\MAIN.RS")).toBe("rust");
  expect(guessEditorLanguage("project.go/README")).toBe("plaintext");
  expect(guessEditorLanguage("C:\\project.rs\\LICENSE")).toBe("plaintext");
  expect(guessEditorLanguage("Dockerfile/unknown.txt")).toBe("plaintext");
  expect(guessEditorLanguage("project/.zshrc")).toBe("shell");
});

it.each([
  "constructor", "__proto__", "toString", "hasOwnProperty", "valueOf",
  "notes.constructor", "notes.__proto__", "notes.toString", "notes.hasOwnProperty", "notes.valueOf",
])("opens the legal filename %s as plain text instead of an inherited object member", path => {
  const language = guessEditorLanguage(path);
  expect(language).toBe("plaintext");
  const source = "source text stays intact";
  const model = monaco.editor.createModel(source, language, monaco.Uri.file(`/workspace/${path}`));
  try {
    expect(model.getLanguageId()).toBe("plaintext");
    expect(model.getValue()).toBe(source);
  } finally { model.dispose(); }
});
