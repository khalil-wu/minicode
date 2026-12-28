import { useEffect, useState } from "react";
import type { Parser } from "@lezer/common";
import { diffPresentationLanguage, type DiffPresentationLanguage } from "./file-diff-presentation";

const parsers = new Map<DiffPresentationLanguage, Promise<Parser>>();

export function loadDiffPresentationParser(language: DiffPresentationLanguage): Promise<Parser> {
  let parser = parsers.get(language);
  if (!parser) {
    let loader: Promise<Parser>;
    switch (language) {
      case "javascript": case "typescript": case "tsx":
        loader = import("@lezer/javascript").then(({ parser: jsParser }) => jsParser.configure({
          dialect: language === "javascript" ? "jsx" : language === "typescript" ? "ts" : "ts jsx",
        }));
        break;
      case "python": loader = import("@lezer/python").then(module => module.parser); break;
      case "rust": loader = import("@lezer/rust").then(module => module.parser); break;
      case "go": loader = import("@lezer/go").then(module => module.parser); break;
      case "java": loader = import("@lezer/java").then(module => module.parser); break;
    }
    parser = loader.catch((error) => {
      // Never permanently poison the cache with a rejected dynamic import chunk.
      if (parsers.get(language) === parser) parsers.delete(language);
      throw error;
    });
    parsers.set(language, parser);
  }
  return parser;
}

export function useDiffPresentationParser(path: string, enabled: boolean): Parser | undefined {
  const language = enabled ? diffPresentationLanguage(path) : undefined;
  const [state, setState] = useState<{ language: DiffPresentationLanguage; parser?: Parser }>();
  useEffect(() => {
    if (!language) return;
    let current = true;
    loadDiffPresentationParser(language).then(parser => {
      if (current) setState({ language, parser });
    }, error => {
      // AST import filtering is an optional enhancement; degrade gracefully to
      // showing unfiltered diff hunks instead of crashing DiffPanel during render.
      console.warn("[diff-presentation-parser] Failed to load parser:", language, error);
      if (current) setState({ language, parser: undefined });
    });
    return () => { current = false; };
  }, [language]);
  return state?.language === language ? state?.parser : undefined;
}
