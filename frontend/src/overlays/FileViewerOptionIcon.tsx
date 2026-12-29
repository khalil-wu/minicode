import { useEffect, useId, useState, type ReactNode } from "react";
import { CustomizePluginsIcon } from "../lib/customize-source-icons";
import { pluginViewerIcon, type PluginFileViewer } from "../lib/plugin-viewer-preferences";
import { useAppStore } from "../stores";

// ZO90.u uses alpha for a single foreground colour, inverted luminance otherwise.
function maskType(data: Uint8ClampedArray): "alpha" | "luminance" {
  for (let channel = 0; channel < 3; channel++) {
    let low = 0, high = 255;
    for (let i = 0; i < data.length; i += 4) {
      const alpha = data[i + 3];
      const tolerance = alpha === 255 ? 0 : 255 / Math.max(1, alpha) + .5;
      low = Math.max(low, data[i + channel] - tolerance);
      high = Math.min(high, data[i + channel] + tolerance);
      if (low > high) return "luminance";
    }
  }
  return "alpha";
}

async function decodeMask(src: string) {
  const image = new Image();
  image.crossOrigin = "anonymous";
  image.src = src;
  try {
    await image.decode();
  } catch {
    image.crossOrigin = null;
    await image.decode();
  }
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 64 / Math.max(image.naturalWidth, image.naturalHeight));
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext("2d");
  if (context) {
    try {
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const type = maskType(context.getImageData(0, 0, canvas.width, canvas.height).data);
      const large = image.naturalWidth > 128 || image.naturalHeight > 128;
      return { type, src: large ? canvas.toDataURL() : src };
    } catch { /* Cross-origin images can be displayed without reading their pixels. */ }
  }
  return { type: "alpha", src } as const;
}

function MaskedLogo({ src, fallback }: { src: string; fallback: ReactNode }) {
  const id = useId();
  const [mask, setMask] = useState<Awaited<ReturnType<typeof decodeMask>>>();
  useEffect(() => {
    let disposed = false;
    void decodeMask(src).then(result => { if (!disposed) setMask(result); }, () => {});
    return () => { disposed = true; };
  }, [src]);
  if (!mask) return fallback;
  return <svg width={16} height={16} aria-hidden="true" role="img">
    <defs>
      <filter id={id + "-invert"} colorInterpolationFilters="sRGB">
        <feColorMatrix type="matrix" values="-1 0 0 0 1  0 -1 0 0 1  0 0 -1 0 1  0 0 0 1 0" />
      </filter>
      <mask id={id} style={{ maskType: mask.type }} colorInterpolation="sRGB">
        <image href={mask.src} width="100%" height="100%" onError={() => setMask(undefined)}
          filter={mask.type === "luminance" ? 'url(#' + id + '-invert)' : undefined} />
      </mask>
    </defs>
    <rect width="100%" height="100%" fill="currentColor" mask={'url(#' + id + ')'} />
  </svg>;
}

// sPQ7.N → viGm.K → tnXU.X defaults to the 16px monochrome variant.
export function FileViewerOptionIcon({ viewer }: { viewer: Pick<PluginFileViewer, "icons" | "icon" | "serverIcons"> }) {
  const theme = useAppStore(state => state.resolvedTheme === "dark" ? "logoDarkUrl" : "logoUrl");
  const icon = pluginViewerIcon(viewer);
  const server = icon && "serverIcon" in icon ? icon.serverIcon[theme] : undefined;
  const glyph = <CustomizePluginsIcon size={16} />;
  const fallback = server ? <MaskedLogo key={server} src={server} fallback={glyph} /> : glyph;
  return icon ? <MaskedLogo key={icon[theme]} src={icon[theme]} fallback={fallback} /> : glyph;
}
