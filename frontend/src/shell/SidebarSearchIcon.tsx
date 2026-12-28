import { useEffect, useRef, useState } from "react";
import { Search } from "../lib/icons";
import { useAppStore } from "../stores";
import "./SidebarSearchIcon.css";

export function SidebarSearchIcon() {
  const icon = useRef<HTMLSpanElement>(null);
  const reducedMotion = useAppStore(state => state.reducedMotion);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    if (reducedMotion) {
      setPlaying(false);
      return;
    }
    const button = icon.current!.closest("button")!;
    let timer: number | undefined;
    const clearTimer = () => { window.clearTimeout(timer); timer = undefined; };
    const stop = () => { clearTimer(); setPlaying(false); };
    const enter = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      clearTimer();
      timer = window.setTimeout(() => { timer = undefined; setPlaying(true); }, 300);
    };
    const focus = () => {
      if (!button.matches(":focus-visible")) return;
      clearTimer();
      setPlaying(true);
    };
    button.addEventListener("pointerenter", enter);
    button.addEventListener("pointerleave", stop);
    button.addEventListener("focus", focus);
    button.addEventListener("blur", stop);
    return () => {
      clearTimer();
      button.removeEventListener("pointerenter", enter);
      button.removeEventListener("pointerleave", stop);
      button.removeEventListener("focus", focus);
      button.removeEventListener("blur", stop);
    };
  }, [reducedMotion]);

  const active = playing && !reducedMotion;
  return <span ref={icon} className="mc-sidebar-search-icon" data-playing={active} aria-hidden="true">
    <Search size={16} className="mc-sidebar-search-static" />
    {active && <svg className="mc-sidebar-search-motion" width="16" height="16" viewBox="0 0 20 20" fill="none">
      {/* Native sidebar-search: animate ellipse geometry; keep its stroke and handle unchanged. */}
      <g transform="translate(9.172 9.082) rotate(-45) scale(.12125)">
        <ellipse className="mc-sidebar-search-lens" rx="50" ry="50" stroke="currentColor" strokeWidth="11"
          onAnimationEnd={() => setPlaying(false)} />
      </g>
      <path transform="translate(11.111 11.138) scale(.1)" d="M26.272 26.098L59.839 59.541"
        stroke="currentColor" strokeWidth="13" strokeLinecap="round" />
    </svg>}
  </span>;
}
