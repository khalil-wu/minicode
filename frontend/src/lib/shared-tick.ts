import { useEffect, useState } from "react";

/**
 * Module-level shared 1-second tick.
 *
 * Many running tool cells/cards need a per-second clock to render elapsed
 * timers. Giving each its own setInterval means N independent timers (one per
 * running tool) firing at desync'd phases, each triggering its own re-render
 * scattered across the second. Instead, a single interval drives all
 * subscribers: it starts when the first subscriber joins and stops when the
 * last leaves, so all instances derive state from the same clock.
 */
type SecondTickListener = (now: number) => void;

const listeners = new Set<SecondTickListener>();
let intervalId: ReturnType<typeof setInterval> | null = null;

function tick(): void {
  const now = Date.now();
  for (const listener of [...listeners]) listener(now);
}

// Desktop H7Fm refreshes the clock at each visibility transition. A hidden
// window has no running interval and catches up immediately on return.
function updateInterval(): void {
  if (intervalId !== null) clearInterval(intervalId);
  intervalId = listeners.size && document.visibilityState !== "hidden" ? setInterval(tick, 1_000) : null;
}

function onVisibilityChange(): void {
  tick();
  updateInterval();
}

function subscribeSecondTick(fn: SecondTickListener): () => void {
  listeners.add(fn);
  if (listeners.size === 1) {
    document.addEventListener("visibilitychange", onVisibilityChange);
    updateInterval();
  }
  return () => {
    listeners.delete(fn);
    if (!listeners.size) {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      updateInterval();
    }
  };
}

/**
 * Returns a `now` timestamp that updates every second while `active` is true.
 * Subscribes to the shared tick only while active, so the interval stops when
 * nothing needs it.
 */
export function useSharedSecondTick(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    return subscribeSecondTick(setNow);
  }, [active]);
  return now;
}
