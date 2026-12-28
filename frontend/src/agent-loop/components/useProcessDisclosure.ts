import { useLayoutEffect, useRef, useState } from "react";
import { useAppStore } from "../../stores";

function parseDurationMs(raw: string): number {
  const trimmed = raw.trim();
  const value = Number.parseFloat(trimmed);
  if (!Number.isFinite(value) || value < 0) return 0;
  return trimmed.endsWith("ms") || !trimmed.endsWith("s") ? value : value * 1_000;
}

/** A manual exit trigger retains a turn body without animating automatic folds. */
export function useProcessDisclosure(expanded: boolean, retainMounted = false, manualExit?: number) {
  const [mounted, setMounted] = useState(expanded);
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  const previousExpanded = useRef(expanded);
  const previousManualExit = useRef(manualExit);
  const interrupted = useRef<{ height: number; opacity: number } | null>(null);
  const reducedMotion = useAppStore(state => state.reducedMotion);

  useLayoutEffect(() => {
    if (expanded && !mounted) {
      setMounted(true);
      return;
    }
    // Some activity records have no detail body. Start the transition when
    // React attaches the actual element, including when output arrives later.
    if (!mounted || body === null) return;
    const changed = previousExpanded.current !== expanded;
    previousExpanded.current = expanded;
    const manualClose = manualExit !== undefined && previousManualExit.current !== manualExit && !expanded;
    previousManualExit.current = manualExit;
    const currentFrame = manualExit === undefined ? interrupted.current : null;
    interrupted.current = null;
    body.inert = !expanded;
    if (retainMounted && expanded) {
      body.style.height = "";
      body.style.opacity = "";
    }
    const style = getComputedStyle(body);
    const duration = parseDurationMs(style.getPropertyValue("--duration-base"));
    const rect = body.getBoundingClientRect();
    const manualExitVisible = !document.hidden && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight;
    if (reducedMotion || !changed || typeof body.animate !== "function" || duration <= 0
      || manualExit !== undefined && (!manualClose || !manualExitVisible)) {
      if (!expanded) {
        if (retainMounted) {
          body.style.height = "0px";
          body.style.opacity = "0";
        } else setMounted(false);
      }
      return;
    }
    if (manualClose) {
      // Codex keeps a closing body inert: fade over 150ms, then finish the
      // 150ms height transition after its 50ms delay (200ms in total).
      const basic = parseDurationMs(style.getPropertyValue("--duration-fast")) || 150;
      const heightMotion = body.animate([
        { height: `${rect.height}px` }, { height: "0px" },
      ], { duration: basic, delay: Math.max(0, duration - basic),
        easing: style.getPropertyValue("--easing-enter-snappy").trim() || "ease", fill: "both" });
      const fadeMotion = body.animate([
        { opacity: 1, transform: "translateY(0px)", filter: "blur(0px)" },
        { opacity: 0, transform: "translateY(-8px)", filter: "blur(1px)" },
      ], { duration: basic, easing: "ease-in", fill: "both" });
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        heightMotion.onfinish = null;
        fadeMotion.onfinish = null;
        heightMotion.cancel();
        fadeMotion.cancel();
        setMounted(false);
      };
      const onVisibilityChange = () => { if (document.hidden) finish(); };
      heightMotion.onfinish = finish;
      document.addEventListener("visibilitychange", onVisibilityChange);
      return () => {
        settled = true;
        document.removeEventListener("visibilitychange", onVisibilityChange);
        heightMotion.onfinish = null;
        fadeMotion.onfinish = null;
        heightMotion.cancel();
        fadeMotion.cancel();
      };
    }
    const height = body.getBoundingClientRect().height;
    if (retainMounted && !expanded) {
      body.style.height = "0px";
      body.style.opacity = "0";
    }
    const motion = body.animate([
      { height: `${currentFrame?.height ?? (expanded ? 0 : height)}px`, opacity: currentFrame?.opacity ?? (expanded ? 0 : 1) },
      { height: expanded ? `${height}px` : "0px", opacity: expanded ? 1 : 0 },
    ], {
      duration,
      easing: style.getPropertyValue("--easing-enter").trim() || "ease",
      fill: "both",
    });
    motion.onfinish = () => {
      if (expanded || retainMounted) motion.cancel();
      else setMounted(false);
    };
    return () => {
      if (motion.playState === "running" || motion.pending) {
        interrupted.current = { height: body.getBoundingClientRect().height, opacity: Number(getComputedStyle(body).opacity) };
      }
      motion.onfinish = null;
      motion.cancel();
    };
  }, [expanded, mounted, reducedMotion, body, retainMounted, manualExit]);

  return { mounted, element: setBody };
}
