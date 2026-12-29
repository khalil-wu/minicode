import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import codeCss from "./FileViewerCode.css?inline";

type TokenThemeService = { registerEditorContainer(container: HTMLElement): { dispose(): void } };
let tokenThemeService: TokenThemeService | undefined;
let tokenThemeLoading: Promise<TokenThemeService> | undefined;
export const loadTokenThemeService = (): Promise<TokenThemeService> => {
  if (tokenThemeService) return Promise.resolve(tokenThemeService);
  if (tokenThemeLoading) return tokenThemeLoading;
  const pending = import("../monaco-runtime").then(async () => {
    const [{ StandaloneServices }, { IStandaloneThemeService }] = await Promise.all([
      import("monaco-editor/editor/standalone/browser/standaloneServices.js"),
      import("monaco-editor/editor/standalone/common/standaloneTheme.js"),
    ]);
    return tokenThemeService = StandaloneServices.get<TokenThemeService>(IStandaloneThemeService);
  }).catch((error) => {
    if (tokenThemeLoading === pending) tokenThemeLoading = undefined;
    throw error;
  });
  tokenThemeLoading = pending;
  return pending;
};

const codeStyles = new CSSStyleSheet();
codeStyles.replaceSync(codeCss);

/** Keep complete source documents within their own stylesheet matching scope. */
export function FileViewerRenderScope({ children, wordWrap, monacoTokens }: {
  children: ReactNode; wordWrap: boolean; monacoTokens: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [mount, setMount] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const host = hostRef.current!;
    // StrictMode replays this lifecycle on the same host.
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
    shadow.adoptedStyleSheets = [codeStyles];
    const container = document.createElement("div");
    shadow.append(container);
    setMount(container);
    return () => container.remove();
  }, []);
  useLayoutEffect(() => {
    if (!mount || !monacoTokens) return;
    const themeContainer = document.createElement("div");
    hostRef.current!.shadowRoot!.append(themeContainer);
    let released = false;
    let registration: { dispose(): void } | undefined;
    const register = (service: TokenThemeService) => {
      if (!released) registration = service.registerEditorContainer(themeContainer);
    };
    if (tokenThemeService) register(tokenThemeService);
    else void loadTokenThemeService().then(register, () => {});
    return () => { released = true; registration?.dispose(); themeContainer.remove(); };
  }, [mount, monacoTokens]);
  return <div ref={hostRef} className="mc-file-viewer-render-scope" data-word-wrap={wordWrap || undefined}>
    {mount && createPortal(children, mount)}
  </div>;
}
