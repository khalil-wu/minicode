import { useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type CSSProperties } from "react";
import "./SidebarMarqueeText.css";

type MarqueeMeasurement = { distance: number; fontSize: number };

function marqueeStyle({ distance, fontSize }: MarqueeMeasurement): CSSProperties {
  const travel = distance / (fontSize * 2);
  const duration = 0.35 + travel;
  const stop = (progress: number, elapsed: number) => `${progress.toFixed(4)} ${(elapsed / duration * 100).toFixed(4)}%`;
  const timing = [stop(0, 0), ...Array.from({ length: 33 }, (_, index) => {
    const t = index / 32;
    const remaining = 1 - t;
    const b1 = 3 * remaining ** 2 * t;
    const b2 = 3 * remaining * t ** 2;
    const b3 = t ** 3;
    return stop(b1 * 0.6 + b2 + b3, 0.35 + travel * (b1 * 0.49 + b2 * 0.7 + b3));
  })];
  return {
    "--marquee-duration": `${duration.toFixed(3)}s`,
    "--marquee-scroll-distance": `${distance}px`,
    "--marquee-scroll-timing": `linear(${timing.join(", ")})`,
  } as CSSProperties;
}

export function SidebarMarqueeText({ children, className = "", ...props }: ComponentPropsWithoutRef<"span">) {
  const viewport = useRef<HTMLSpanElement>(null);
  const content = useRef<HTMLSpanElement>(null);
  const [measurement, setMeasurement] = useState<MarqueeMeasurement | null>(null);

  useLayoutEffect(() => {
    const element = viewport.current!;
    const text = content.current!;
    const measure = () => {
      if (element.checkVisibility?.({ contentVisibilityAuto: true }) === false) return;
      const width = element.getBoundingClientRect().width;
      const distance = text.getBoundingClientRect().width - width;
      if (width <= 0 || distance < 1) {
        setMeasurement(null);
        return;
      }
      const parsedFontSize = Number.parseFloat(getComputedStyle(text).fontSize);
      const fontSize = Number.isFinite(parsedFontSize) && parsedFontSize > 0 ? parsedFontSize : 14;
      setMeasurement(current => current?.distance === distance && current.fontSize === fontSize
        ? current : { distance, fontSize });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(text);
    return () => observer.disconnect();
  }, [children]);

  return <span {...props} ref={viewport} className={`mc-sidebar-marquee ${className}`} data-marquee-overflowing={measurement ? true : undefined} draggable={false}>
    <span className="mc-sidebar-marquee-clip" style={measurement ? marqueeStyle(measurement) : undefined}>
      <span className="mc-sidebar-marquee-track">
        <span ref={content} className="mc-sidebar-marquee-content"><span dir="auto">{children}</span></span>
      </span>
    </span>
  </span>;
}
