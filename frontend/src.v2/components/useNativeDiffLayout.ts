import { useLayoutEffect, useRef, useState, type RefObject } from "react";

/** VS Code DiffEditorOptions.setWidth: expanding a narrow diff keeps its
 * temporary inline layout until the input changes or width crosses back. */
export function useNativeDiffLayout(container: RefObject<HTMLElement>, inputIdentity: string, screenReader: () => boolean) {
  const [sideBySide, setSideBySide] = useState(true);
  const screenReaderRef = useRef(screenReader); screenReaderRef.current = screenReader;
  useLayoutEffect(() => {
    let previous: number | undefined;
    let temporaryInline = false;
    setSideBySide(true);
    const measure = () => {
      const width = container.current?.clientWidth ?? 0;
      if (width <= 0) return;
      if (width <= 900) temporaryInline = false;
      else if (!temporaryInline && previous !== undefined && previous <= 900 && !screenReaderRef.current()) temporaryInline = true;
      previous = width;
      setSideBySide(!temporaryInline);
    };
    measure();
    if (!container.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(container.current);
    return () => observer.disconnect();
  }, [container, inputIdentity]);
  return sideBySide;
}
