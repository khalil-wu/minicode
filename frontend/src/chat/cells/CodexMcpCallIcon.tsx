import { AnimatePresence, motion, useIsPresent } from "motion/react";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { BrandIcon } from "../../components/BrandIcon";
import { createSourceIconFactory } from "../../lib/source-icon";
import type { ToolCallRecord } from "../../lib/tool-call-reducer";
import { useAppStore } from "../../stores";
import { mcpCallFaviconPage, mcpCallIconKind } from "./mcp-call-presentation";
import artwork from "./native-mcp-artwork.json";
import "./native-mcp-process-icons.css";

const sourceIcon = createSourceIconFactory(artwork);
const glyphs = {
  browser: sourceIcon(["web-browser-cursor-light-16"]),
  computer: sourceIcon(["desktop-light-16"]),
  command: sourceIcon(["terminal-light-16"]),
  mcp: sourceIcon(["circle-grid-2x2-connect-light-16"]),
};
type Sprite = "computer" | "code-thinking";
const sprites = {
  computer: { url: `${import.meta.env.BASE_URL}process/computer.a9bac71475.webp`, className: "computer-ughQ3P" },
  "code-thinking": { url: `${import.meta.env.BASE_URL}process/code-thinking.7b4edd406a.webp`, className: "code-thinking-DPykG8" },
};
const transition = { duration: .15, ease: "easeOut" as const };

/** EtR0.D pauses an outgoing sprite while its actual presence fades. */
function ProcessSprite({ name, onPresenceChange }: { name: Sprite; onPresenceChange: (present: boolean) => void }) {
  const present = useIsPresent();
  useEffect(() => {
    onPresenceChange(true);
    return () => onPresenceChange(false);
  }, [onPresenceChange]);
  const style = present ? undefined : { "--decorative-animation-play-state": "paused" } as CSSProperties;
  return <motion.span className="mc-mcp-call-sprite" style={style} aria-hidden="true"
    initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={transition}>
    <span className={`icon-LnM9nj ${sprites[name].className}`}>
      <span className="viewport-Cr_m53"><span className="rows-zGFWQj">
        <span className="frames-EwrXvD strip-TPL9eN" style={{ maskImage: `url("${sprites[name].url}")` }} />
      </span></span>
    </span>
  </motion.span>;
}

/** EtR0.P switches to decoded native frames only for real execution. */
function ProcessIcon({ active, alternate, children }: { active: boolean; alternate: Sprite | null; children: ReactNode }) {
  const reducedMotion = useAppStore(state => state.reducedMotion);
  const name = active && !reducedMotion ? alternate : null;
  const url = name === null ? null : sprites[name].url;
  const [decoded, setDecoded] = useState<string | null>(null);
  const [presentCount, setPresentCount] = useState(0);
  useEffect(() => {
    if (url === null) { setDecoded(null); return; }
    let current = true;
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.src = url;
    void image.decode().then(() => { if (current) setDecoded(url); }, () => { if (current) setDecoded(null); });
    return () => { current = false; };
  }, [url]);
  const showSprite = url !== null && decoded === url;
  const [presenceChanged] = useState(() => (present: boolean) => setPresentCount(count => count + (present ? 1 : -1)));
  if (!showSprite && presentCount === 0) return <span className="mc-mcp-call-icon" aria-hidden="true">{children}</span>;
  return <span className="mc-mcp-call-icon mc-mcp-call-icon-crossfade" aria-hidden="true">
    <span className="mc-mcp-call-original" data-hidden={showSprite}>{children}</span>
    <AnimatePresence>{!reducedMotion && showSprite && name !== null
      && <ProcessSprite key={name} name={name} onPresenceChange={presenceChanged} />}</AnimatePresence>
  </span>;
}

export function CodexMcpCallIcon({ record, active }: { record: ToolCallRecord; active: boolean }) {
  const kind = mcpCallIconKind(record);
  const Glyph = glyphs[kind];
  const faviconPage = mcpCallFaviconPage(record);
  const original = <Glyph size={16} aria-hidden="true" />;
  return <ProcessIcon active={active} alternate={kind === "command" ? "code-thinking" : kind === "mcp" ? null : "computer"}>
    {faviconPage === null ? original : <BrandIcon value={faviconPage} websiteUrl={faviconPage}
      fallback="web" size={16} inferBrand={false} fallbackIcon={original} />}
  </ProcessIcon>;
}
