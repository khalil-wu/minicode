import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type * as Monaco from "monaco-editor";
import type { InlineEditRange } from "./EditorInlineEditBar";

/** Reuse Monaco's ZoneWidget, the same base as native InlineChatZoneWidget. */
export function EditorInlineZone({ editor, range, children }: { editor: Monaco.editor.IStandaloneCodeEditor; range: InlineEditRange; children: ReactNode }) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const resize = useRef<((height: number) => void) | null>(null);
  useLayoutEffect(() => {
    let disposed = false;
    let release: (() => void) | undefined;
    void import("monaco-editor/editor/contrib/zoneWidget/browser/zoneWidget.js").then(({ ZoneWidget }) => {
      if (disposed) return;
      class InlineZone extends ZoneWidget {
        _fillContainer(container: HTMLElement) { container.classList.add("mc-inline-zone-content"); setHost(container); }
        resize(height: number) { this._relayout(Math.max(3, height / editor.getOption(75) + 2), true); }
      }
      const zone = new InlineZone(editor, { showFrame: true, frameWidth: 1, isResizeable: true, showArrow: false,
        isAccessible: true, className: "inline-chat-widget", keepEditorSelection: true, showInHiddenAreas: true, ordinal: 50000 });
      zone.create();
      zone.domNode.classList.add("mc-inline-zone");
      zone.show({ lineNumber: range.endLineNumber, column: range.endColumn }, 4);
      resize.current = height => zone.resize(height);
      release = () => { resize.current = null; zone.dispose(); };
    });
    return () => { disposed = true; release?.(); setHost(null); };
  }, [editor, range]);
  useLayoutEffect(() => {
    if (!host || !content.current) return;
    const measure = () => { if (content.current) resize.current?.(content.current.scrollHeight); };
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(content.current); measure();
    content.current.querySelector<HTMLInputElement>("input")?.focus();
    return () => observer?.disconnect();
  }, [host]);
  return host ? createPortal(<div ref={content}>{children}</div>, host) : null;
}
