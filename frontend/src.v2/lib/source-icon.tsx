import { forwardRef } from "react";
import type { LucideProps } from "./icons";

type Artwork = { viewBox: string; body: string };

/** The same registered native artwork for DOM-owned editor nodes and widgets. */
export function createSourceIconElementFactory<Name extends string>(artwork: Readonly<Record<Name, Artwork>>) {
  return function sourceIconElement(document: Document, name: Name, size = 16): SVGSVGElement {
    const icon = artwork[name];
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("viewBox", icon.viewBox);
    svg.setAttribute("fill", "none");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("data-source-icon", name);
    svg.innerHTML = icon.body.replace(/>\s+</g, "><");
    return svg;
  };
}

export function createSourceIconFactory<Name extends string>(artwork: Readonly<Record<Name, Artwork>>) {
  return function sourceIcon(names: readonly Name[], mirrorX = false, mirrorY = false) {
    return forwardRef<SVGSVGElement, LucideProps>(function SourceIcon({ size = 16, absoluteStrokeWidth: _absoluteStrokeWidth, color, style, ...props }, ref) {
      const name = names.length === 2 && Number(size) >= 20 ? names[1] : names[0];
      const icon = artwork[name];
      const mergedStyle = color ? { color, ...style } : style;
      return <svg ref={ref} width={size} height={size} viewBox={icon.viewBox} fill="none" xmlns="http://www.w3.org/2000/svg"
        data-source-icon={name} color={color} style={mergedStyle} {...props}>
        <g transform={mirrorX || mirrorY ? `translate(${mirrorX ? icon.viewBox.split(" ")[2] : 0} ${mirrorY ? icon.viewBox.split(" ")[3] : 0}) scale(${mirrorX ? -1 : 1} ${mirrorY ? -1 : 1})` : undefined}
          dangerouslySetInnerHTML={{ __html: icon.body.replace(/>\s+</g, "><") }} />
      </svg>;
    });
  };
}
