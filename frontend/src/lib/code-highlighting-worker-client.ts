import type { CodeThemeId, CodeThemeVariant } from "./code-themes";
import type { CodeHighlightOptions } from "./code-highlighting";

let worker: Worker | undefined;
let failure: Error | undefined;
let sequence = 0;
const pending = new Map<number, { resolve: (lines: string[]) => void; reject: (error: Error) => void }>();

const workerFailure = (error: unknown) => {
  failure = error instanceof Error ? error : new Error(String(error));
  worker?.terminate?.();
  worker = undefined;
  for (const request of pending.values()) request.reject(failure);
  pending.clear();
  return failure;
};

function requestWorkerHighlight(code: string, language: string | undefined, theme: CodeThemeId, variant: CodeThemeVariant, options?: CodeHighlightOptions): Promise<string[]> {
  if (failure) return Promise.reject(failure);
  if (!worker) {
    try {
      worker = new Worker(new URL("./code-highlighting.worker.ts", import.meta.url), { type: "module" });
    } catch (error) {
      return Promise.reject(workerFailure(error));
    }
    worker.onmessage = ({ data }: MessageEvent<{ requestId: number; lines?: string[]; error?: string }>) => {
      const request = pending.get(data.requestId);
      if (!request) return;
      pending.delete(data.requestId);
      if (data.error !== undefined) request.reject(new Error(data.error));
      else request.resolve(data.lines!);
    };
    worker.onerror = event => {
      workerFailure(new Error(event.message));
    };
  }
  const requestId = ++sequence;
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject });
    try {
      worker!.postMessage({ requestId, code, language, theme, variant, options });
    } catch (error) {
      workerFailure(error);
    }
  });
}

export async function highlightCodeInWorker(code: string, language: string | undefined, theme: CodeThemeId, variant: CodeThemeVariant, options?: CodeHighlightOptions): Promise<string[]> {
  try {
    return await requestWorkerHighlight(code, language, theme, variant, options);
  } catch (error) {
    if (options?.scope !== "markdown") throw error;
    // CodeSnippet uses the same classifier on the main thread if its worker
    // cannot load or serve a request. Editor callers keep their own contract.
    const { highlightCode } = await import("./code-highlighting");
    return highlightCode(code, language, theme, variant, options);
  }
}

if (import.meta.hot) import.meta.hot.dispose(() => worker?.terminate());
