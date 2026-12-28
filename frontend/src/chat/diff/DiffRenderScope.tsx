import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useAppStore } from "../../stores";
import scopeCss from "./DiffRenderScope.css?inline";
import diffCss from "./InlineDiff.css?inline";
import wordCss from "./diff-word-spans.css?inline";

type DiffThemeService = { registerEditorContainer(container: HTMLElement): { dispose(): void } };

const localStyles = new CSSStyleSheet();
localStyles.replaceSync([scopeCss, diffCss, wordCss].join("\n"));

/** The complete expanded diff has its own stylesheet matching scope. */
export function DiffRenderScope({ children }: { children: ReactNode }) {
  const markerStyle = useAppStore(state => state.diffMarkerStyle);
  const hostRef = useRef<HTMLDivElement>(null);
  const [mount, setMount] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const host = hostRef.current!;
    // React StrictMode replays this lifecycle on the same host node.
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
    shadow.adoptedStyleSheets = [localStyles];
    const container = document.createElement("div");
    shadow.append(container);
    setMount(container);
    let released = false;
    let dispose: (() => void) | undefined;
    void import("../../panels/monaco-runtime").then(async () => {
      const [{ StandaloneServices }, { IStandaloneThemeService }] = await Promise.all([
        import("monaco-editor/editor/standalone/browser/standaloneServices.js"),
        import("monaco-editor/editor/standalone/common/standaloneTheme.js"),
      ]);
      if (released) return;
      const registration = StandaloneServices.get<DiffThemeService>(IStandaloneThemeService).registerEditorContainer(container);
      dispose = () => registration.dispose();
    });
    return () => { released = true; dispose?.(); container.remove(); };
  }, []);
  return <div ref={hostRef} className="inline-diff-render-scope" data-diff-marker-style={markerStyle}>
    {mount && createPortal(children, mount)}
  </div>;
}
