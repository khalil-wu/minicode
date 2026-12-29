import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { HexColorPicker } from "react-colorful";
import { Check } from "../lib/icons";

// Codex 49173 webview 80172 nFeD (V, B, z), in source order. A custom
// current value remains selectable even if it resembles a named preset.
const families = [
  ["Inter", '"Inter Variable", Arial, sans-serif'],
  ["System", "system-ui, sans-serif"],
  ["Arial", "Arial, sans-serif"],
  ["Serif", 'Georgia, "Times New Roman", serif'],
  ["Mono", 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace'],
];
const weights = Array.from({ length: 9 }, (_, i) => [String(100 * (i + 1)), String(100 * (i + 1))]);

interface Props {
  anchor: HTMLButtonElement;
  property: string;
  label: string;
  value: string;
  onChange: (next: string) => void;
  onClose: () => void;
}

function hexColor(value: string) {
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return "#000000";
  context.fillStyle = value;
  const rgb = context.fillStyle;
  if (rgb.startsWith("#")) return rgb.toUpperCase();
  const bytes = rgb.match(/\d+/g)?.slice(0, 3);
  return bytes?.length === 3
    ? "#" + bytes.map(channel => Number(channel).toString(16).padStart(2, "0")).join("").toUpperCase()
    : "#000000";
}

function BrowserAdjustmentColor({ label, value, onChange }: Pick<Props, "label" | "value" | "onChange">) {
  const [draft, setDraft] = useState<string>();
  const color = hexColor(value);
  const sampling = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => sampling.current?.abort(), []);
  const EyeDropper = (window as Window & {
    EyeDropper?: new () => { open(options: { signal: AbortSignal }): Promise<{ sRGBHex: string }> };
  }).EyeDropper;
  const commit = () => {
    const hex = draft?.trim().replace(/^#/, "");
    if (hex && /^[\da-f]{6}$/i.test(hex)) onChange("#" + hex.toUpperCase());
    setDraft(undefined);
  };
  return <>
    <div className="mc-tweak-picker">
      <HexColorPicker color={color} onChange={next => { setDraft(undefined); onChange(next.toUpperCase()); }} />
      {EyeDropper && <button type="button" aria-label="Pick color from screen" title="Pick color from screen"
        onClick={async event => {
          if (!event.isTrusted || sampling.current) return;
          const controller = new AbortController();
          sampling.current = controller;
          try {
            const picked = await new EyeDropper().open({ signal: controller.signal });
            if (!controller.signal.aborted) onChange(picked.sRGBHex.toUpperCase());
          } catch { /* Escape or an unavailable sampler leaves the existing value untouched. */ }
          finally { sampling.current = null; }
        }}>
        <svg aria-hidden="true" focusable="false" height="16" viewBox="0 0 16 16" width="16" xmlns="http://www.w3.org/2000/svg"><path d="M10.4875 2.3625c0.875-0.875 2.2875-0.875 3.1625 0 0.875 0.875 0.875 2.3 0 3.1625l-2.2625 2.2625 0.45 0.45c0.2 0.2 0.2 0.5375 0 0.7375-0.2125 0.2125-0.5375 0.2125-0.75 0l-0.55-0.55-4.7 4.7c-0.35 0.35-0.825 0.5375-1.3125 0.5375h-1.1375c-0.2125 0-0.4125 0.0875-0.5625 0.2375l-0.2875 0.2875c-0.2 0.2-0.525 0.2-0.7375 0-0.2-0.2125-0.2-0.5375 0-0.75l0.275-0.275c0.15-0.15 0.2375-0.3625 0.2375-0.575v-1.125c0-0.5 0.2-0.9625 0.55-1.3125l4.7-4.7-0.0875-0.0875-0.475-0.475c-0.2-0.2-0.2-0.5375 0-0.7375 0.2125-0.2 0.5375-0.2 0.75 0l0.475 0.475 2.2625-2.2625zM3.6 10.8875c-0.15 0.15-0.2375 0.3625-0.2375 0.575v1.125c0 0.0125 0 0.025 0 0.0375 0.0125 0 0.025-0.0125 0.025-0.0125h1.1375c0.2125 0 0.4125-0.075 0.575-0.225l4.6875-4.7-1.4875-1.5-4.7 4.7z" fillRule="evenodd" clipRule="evenodd" fill="currentColor"></path></svg>
      </button>}
    </div>
    <label>HEX
      <input aria-label={label} autoComplete="off" spellCheck={false} value={draft ?? color.slice(1)}
        onBlur={commit} onChange={event => setDraft(event.target.value)}
        onKeyDown={event => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          commit();
        }} />
    </label>
  </>;
}

export function BrowserAdjustmentPopover({ anchor, label, property, value, onChange, onClose }: Props) {
  const menu = property === "font-family" || property === "font-weight";
  const options = property === "font-family" ? families : weights;
  const choices = options.some(item => item[1] === value) ? options : [[value, value], ...options];
  const popup = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const node = popup.current!;
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const gap = 5;
      const below = rect.bottom + gap;
      const top = below + node.offsetHeight <= innerHeight - 6 ? below : rect.top - node.offsetHeight - gap;
      node.style.left = Math.max(6, Math.min(innerWidth - node.offsetWidth - 6, rect.right - node.offsetWidth - (menu ? 1 : 0))) + "px";
      node.style.top = Math.max(6, Math.min(innerHeight - node.offsetHeight - 6, top)) + "px";
    };
    const outside = (event: Event) => {
      if (!(event.target instanceof Node) || node.contains(event.target) || anchor.contains(event.target)) return;
      // A click outside a nested control closes that control, not the editor.
      if (event.type === "pointerdown" && event.target instanceof Element
        && event.target.closest(".mc-browser-comment-backdrop")) event.preventDefault();
      close.current();
    };
    place();
    node.focus({ preventScroll: true });
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [anchor, menu]);
  const dismiss = () => { onClose(); anchor.focus({ preventScroll: true }); };
  return createPortal(<div ref={popup} role={menu ? "menu" : "dialog"} aria-label={label} tabIndex={-1}
    className="mc-tweak-popover" data-browser-design-overlay="true"
    onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault(); event.stopPropagation(); dismiss(); return;
      }
      if (!menu || !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
      event.preventDefault(); event.stopPropagation();
      const buttons = [...event.currentTarget.querySelectorAll("button")];
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const step = event.key === "ArrowDown" ? 1 : -1;
      buttons[event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
        : (index < 0 ? step > 0 ? 0 : buttons.length - 1 : (index + step + buttons.length) % buttons.length)]?.focus();
    }}>
    {menu ? choices.map(([name, next]) => <button key={next} type="button" role="menuitem"
      onClick={() => { onChange(next); dismiss(); }}>
      <span>{name}</span>{value === next && <Check size={16} aria-hidden="true" />}
    </button>) : <BrowserAdjustmentColor label={label} value={value} onChange={onChange} />}
  </div>, document.body);
}
