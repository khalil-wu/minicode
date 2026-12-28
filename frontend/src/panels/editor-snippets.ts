import type * as Monaco from "monaco-editor/editor/editor.api.js";
import { language as cppLanguage } from "monaco-editor/languages/definitions/cpp/cpp.js";
import { useAppStore } from "../stores";
import { editorLanguages } from "./editor-languages";
import { getCachedWorkspaceSnippets, primeWorkspaceSnippets } from "./workspace-editor-config";

const SNIPPET_LANGUAGES = [...new Set([
  "typescript", "javascript", "python", "yaml", "html", "css", "json", "c", "cpp",
  ...editorLanguages.map(([id]) => id),
])];

export function registerEditorSnippets(monaco: typeof Monaco) {
  return monaco.languages.registerCompletionItemProvider(SNIPPET_LANGUAGES, {
    provideCompletionItems(model, position) {
      const word = model.getWordUntilPosition(position);
      const range = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber, startColumn: word.startColumn, endColumn: word.endColumn };
      const languageId = model.getLanguageId();
      const keywords = languageId === "cpp" && word.word ? cppLanguage.keywords.map((keyword) => ({
        label: keyword, kind: monaco.languages.CompletionItemKind.Keyword, insertText: keyword, range,
      })) : [];
      const state = useAppStore.getState();
      if (state.workingDirectory) primeWorkspaceSnippets(state.workingDirectory);
      const workspaceSnippets = getCachedWorkspaceSnippets(state.workingDirectory);
      const allSnippets = [...state.workbenchPreferences.snippets, ...workspaceSnippets];
      return {
        suggestions: [
          ...keywords,
          ...allSnippets
            .filter((snippet) => snippet.language === languageId || snippet.language === "*")
            .map((snippet) => ({
              label: snippet.prefix,
              detail: snippet.description,
              documentation: { value: "~~~\n" + snippet.body + "\n~~~" },
              kind: monaco.languages.CompletionItemKind.Snippet,
              insertText: snippet.body,
              insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
              range,
            })),
        ],
      };
    },
  });
}
