import { useLayoutEffect, useState, type RefObject } from "react";

/** The reply viewport is the transcript space left by the actual composer. */
export const useReplyViewport = (
  scrollRef: RefObject<HTMLElement | null>,
  rendered = true,
) => {
  const [viewportHeight, setViewportHeight] = useState<number>();
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    let measuredHeight = 0;
    const measure = (height: number) => {
      // Hidden mounted panes have no viewport. Retain their last measured
      // reply height so returning does not collapse and re-expand the reply.
      if (height === 0 || height === measuredHeight) return;
      measuredHeight = height;
      setViewportHeight(height);
    };
    const style = getComputedStyle(scroll);
    const padding = Number(style.paddingTop.replace("px", "")) + Number(style.paddingBottom.replace("px", ""));
    measure(Math.max(0, scroll.clientHeight - padding));
    const observer = new ResizeObserver(([entry]) => measure(entry.contentRect.height));
    observer.observe(scroll);
    return () => observer.disconnect();
  }, [scrollRef, rendered]);
  return viewportHeight;
};
