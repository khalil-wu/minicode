import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from "react";
import { useAppStore } from "../stores";
import "./ProcessShimmer.css";

/** Expanded activity details inherit false; their live header owns the sweep. */
export const ProcessShimmerContext = createContext(true);

export function ProcessShimmer({ children, active = true, startWithSweep = false, className = "" }: {
  children: ReactNode;
  active?: boolean;
  startWithSweep?: boolean;
  className?: string;
}) {
  const enabled = useContext(ProcessShimmerContext) && active;
  const reducedMotion = useAppStore(state => state.reducedMotion);
  const element = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!enabled) return;
    const node = element.current!;
    const visibilityRoot = startWithSweep ? node.closest("[data-shimmer-visibility-root]") ?? node : node;
    let sweepTimer: number | undefined;
    let cadenceTimer: number | undefined;
    let visible = false;
    let playing = false;
    const stop = () => {
      window.clearTimeout(sweepTimer);
      window.clearTimeout(cadenceTimer);
      node.removeAttribute("data-sweeping");
    };
    const sweep = () => {
      node.setAttribute("data-sweeping", "true");
      sweepTimer = window.setTimeout(() => node.removeAttribute("data-sweeping"), 1000);
      cadenceTimer = window.setTimeout(sweep, 4000);
    };
    const update = () => {
      const next = visible && !document.hidden && !reducedMotion;
      if (next === playing) return;
      playing = next;
      stop();
      if (next) {
        if (startWithSweep) sweep();
        else cadenceTimer = window.setTimeout(sweep, 600);
      }
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      update();
    });
    observer.observe(visibilityRoot);
    if (startWithSweep && !visible && !document.hidden) {
      const rect = visibilityRoot.getBoundingClientRect();
      visible = rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0
        && rect.top < window.innerHeight && rect.left < window.innerWidth;
      update();
    }
    document.addEventListener("visibilitychange", update);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", update);
      stop();
    };
  }, [enabled, reducedMotion, startWithSweep]);

  return <span ref={element} className={`${enabled ? "process-shimmer " : ""}${className}`}>
    {children}
    {enabled && <span aria-hidden="true" className="process-shimmer-sweep">
      <span className="process-shimmer-highlight">{children}</span>
    </span>}
  </span>;
}
