import { highlightCode, type CodeHighlightOptions } from "./code-highlighting";
import type { CodeThemeId, CodeThemeVariant } from "./code-themes";

type Request = { requestId: number; code: string; language?: string; theme: CodeThemeId; variant: CodeThemeVariant; options?: CodeHighlightOptions };

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  const { requestId, code, language, theme, variant, options } = data;
  try {
    self.postMessage({ requestId, lines: await highlightCode(code, language, theme, variant, options) });
  } catch (error) {
    self.postMessage({ requestId, error: error instanceof Error ? error.message : String(error) });
  }
};
