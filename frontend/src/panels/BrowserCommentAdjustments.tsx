import { useRef, useState, type PointerEvent } from "react";
import type { BrowserAdjustmentState } from "../desktop/runtime";
import type { CommentMessage } from "./browser-comment-view";
import { RotateCcw } from "../lib/icons";
import { BrowserAdjustmentPopover } from "./BrowserAdjustmentPopover";
import "./BrowserCommentAdjustments.css";

// Codex 49173 webview 80172 nFeD.s, the single-element variant of the
// adjustments editor. The host owns the declaration baseline and target.
interface Props {
  formatMessage: CommentMessage;
  state: BrowserAdjustmentState;
  values: Record<string, string>;
  onChange: (values: Record<string, string>) => void;
  disabled: boolean;
}

function Chevron({ down = true }: { down?: boolean }) {
  return <svg width="14" height="14" viewBox="0 0 20 20" className="mc-tweak-chevron"
    aria-hidden="true" style={{ transform: down ? "rotate(90deg)" : undefined }}>
    <path d="M7.52925 3.7793C7.75652 3.55203 8.10803 3.52383 8.36616 3.69434L8.47065 3.7793L14.2207 9.5293C14.4804 9.789 14.4804 10.211 14.2207 10.4707L8.47065 16.2207C8.21095 16.4804 7.78895 16.4804 7.52925 16.2207C7.26955 15.961 7.26955 15.539 7.52925 15.2793L12.8085 10L7.52925 4.7207L7.44429 4.61621C7.27378 4.35808 7.30198 4.00657 7.52925 3.7793Z" fill="currentColor" />
  </svg>;
}

const color = ["color", "background-color", "border-color"];
const sides = ["top", "right", "bottom", "left"];
const px = /^(-?(?:\d+\.?\d*|\.\d+))px$/;
const round = (value: number) => String(Math.round(value * 100) / 100);
const labelKeys: Record<string, string> = {
  text: "text", color: "textColor", "background-color": "background", "border-color": "borderColor",
  "font-family": "font", "font-size": "fontSize", "font-weight": "fontWeight",
  "border-radius": "borderRadius", "border-width": "borderWidth", width: "width", height: "height",
};

export function BrowserCommentAdjustments({ state, values, onChange, disabled, formatMessage }: Props) {
  const message = (key: string, args?: Record<string, string>) =>
    formatMessage({ id: "browserSidebarDesignEditor." + key }, args);
  const initial = Object.fromEntries(state.declarations.map(item => [item.property, item.previousValue]));
  if (state.text !== undefined) initial.text = state.text;
  const value = (key: string) => values[key] ?? initial[key] ?? "";
  const [ratio, setRatio] = useState<number>();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [linked, setLinked] = useState<Record<string, boolean>>({});
  const [popup, setPopup] = useState<{ key: string; anchor: HTMLButtonElement }>();
  const scrub = useRef<{ id: number; x: number; start: number; key: string } | null>(null);
  const label = (key: string) => key === "opacity" ? "Opacity" : message(labelKeys[key] + "Property");
  const spacingLabel = (box: string, side: string) => box[0].toUpperCase() + box.slice(1) + " " + side;
  const isLinked = (key: string, peer: string) => linked[key] ?? value(key) === value(peer);
  const update = (key: string, raw: string | undefined) => {
    const next = { ...values };
    const write = (property: string, input?: string) => {
      if (input === undefined || initial[property] === input) delete next[property];
      else next[property] = input;
    };
    write(key, raw);
    if (ratio && (key === "width" || key === "height") && (raw === undefined || px.test(raw))) {
      const sibling = key === "width" ? "height" : "width";
      write(sibling, raw === undefined ? undefined : round(parseFloat(raw) * (key === "width" ? 1 / ratio : ratio)) + "px");
    }
    const [box, side] = key.split("-");
    if (expanded[box] && sides.includes(side)) {
      const dimension = sides.indexOf(side) % 2;
      const first = box + "-" + sides[dimension];
      const second = box + "-" + sides[dimension + 2];
      if (isLinked(first, second)) write(key === first ? second : first, raw);
    }
    onChange(next);
  };
  const changeNumber = (key: string, next: string) =>
    update(key, next === "" ? undefined : next + (key === "opacity" ? "" : "px"));
  const scrubStart = (event: PointerEvent, key: string) => {
    if (!event.isPrimary || event.button !== 0 || !Number.isFinite(parseFloat(value(key)))) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    scrub.current = { key, id: event.pointerId, x: event.clientX, start: parseFloat(value(key)) };
  };
  const scrubMove = (event: PointerEvent) => {
    const active = scrub.current;
    if (active?.id !== event.pointerId) return;
    const { start, key, x } = active;
    const delta = (event.clientX - x) * (event.shiftKey ? 10 : 1);
    const next = key === "opacity" ? Math.min(1, Math.max(0, start + delta / 100))
      : Math.max(key.startsWith("margin-") ? -Infinity : 0, start + delta);
    changeNumber(key, round(next));
  };
  const reset = (key: string, name: string) => Object.hasOwn(values, key) &&
    <button type="button" className="mc-tweak-reset" aria-label={message("resetProperty", { property: name })}
      onClick={() => update(key, undefined)}><RotateCcw size={12} aria-hidden="true" /></button>;
  const input = (key: string, name: string, numeric: boolean) => {
    const opacity = key === "opacity";
    return <input aria-label={name} value={numeric ? value(key).replace(px, "$1") : value(key)}
      data-changed={Object.hasOwn(values, key) || key === "text"}
      data-browser-sidebar-design-content-input={key === "text" || undefined}
      dir={key === "text" ? "auto" : "ltr"} type={numeric ? "number" : "text"}
      title={key === "text" ? undefined : value(key)} spellCheck={false}
      inputMode={numeric ? "decimal" : undefined} step={numeric ? opacity ? 0.01 : "any" : undefined}
      min={opacity ? 0 : undefined} max={opacity ? 1 : undefined}
      onChange={event => numeric ? changeNumber(key, event.target.value) : update(key, event.target.value)} />;
  };
  const open = (key: string, anchor: HTMLButtonElement) => setPopup(popup?.key === key ? undefined : { key, anchor });
  const field = (key: string, title = label(key), name = title) => {
    const numeric = key === "opacity" || px.test(initial[key]);
    const swatch = color.includes(key);
    const font = key === "font-family" || key === "font-weight";
    return <>
      <span className="mc-tweak-label" data-scrub={numeric} onPointerDown={e => numeric && scrubStart(e, key)}>{title}</span>
      <span className="mc-tweak-value">
        {reset(key, name)}
        <span className="mc-tweak-frame" data-kind={swatch ? "color" : numeric ? "number" : font ? "font" : key}>
          {swatch && <button type="button" aria-label={name} className="mc-tweak-swatch" aria-haspopup="dialog"
            aria-expanded={popup?.key === key} style={{ backgroundColor: value(key) }}
            onClick={e => open(key, e.currentTarget)} />}
          {key !== "font-weight" && input(key, name, numeric)}
          {font && <button type="button" className="mc-tweak-choice" data-weight={key === "font-weight"}
            aria-label={name} aria-haspopup="menu" aria-expanded={popup?.key === key}
            onClick={e => open(key, e.currentTarget)}>
            {key === "font-weight" && value(key)}<Chevron />
          </button>}
          {numeric && key !== "opacity" && <span className="mc-tweak-unit">{message("pixelUnit")}</span>}
        </span>
      </span>
    </>;
  };
  const lock = (pressed: boolean, name: string, click: () => void) => <span className="mc-tweak-pair">
    <svg viewBox="0 0 36 62" fill="none" aria-hidden="true"><path d="M28 14H2M28 14V48M28 48H2" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.2" /></svg>
    <button type="button" aria-label={name} aria-pressed={pressed} onClick={click}>
      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path fillRule="evenodd" clipRule="evenodd" d="M18.2929 5.70711C16.4743 3.88849 13.5257 3.88849 11.7071 5.7071L10.7071 6.70711C10.3166 7.09763 9.68341 7.09763 9.29289 6.70711C8.90236 6.31658 8.90236 5.68342 9.29289 5.29289L10.2929 4.29289C12.8926 1.69323 17.1074 1.69323 19.7071 4.29289C22.3068 6.89256 22.3068 11.1074 19.7071 13.7071L18.7071 14.7071C18.3166 15.0976 17.6834 15.0976 17.2929 14.7071C16.9024 14.3166 16.9024 13.6834 17.2929 13.2929L18.2929 12.2929C20.1115 10.4743 20.1115 7.52572 18.2929 5.70711ZM15.7071 8.29289C16.0976 8.68342 16.0976 9.31658 15.7071 9.70711L9.7071 15.7071C9.31658 16.0976 8.68341 16.0976 8.29289 15.7071C7.90236 15.3166 7.90236 14.6834 8.29289 14.2929L14.2929 8.29289C14.6834 7.90237 15.3166 7.90237 15.7071 8.29289ZM6.7071 9.29289C7.09763 9.68342 7.09763 10.3166 6.7071 10.7071L5.7071 11.7071C3.88849 13.5257 3.88849 16.4743 5.7071 18.2929C7.52572 20.1115 10.4743 20.1115 12.2929 18.2929L13.2929 17.2929C13.6834 16.9024 14.3166 16.9024 14.7071 17.2929C15.0976 17.6834 15.0976 18.3166 14.7071 18.7071L13.7071 19.7071C11.1074 22.3068 6.89255 22.3068 4.29289 19.7071C1.69322 17.1074 1.69322 12.8926 4.29289 10.2929L5.29289 9.29289C5.68341 8.90237 6.31658 8.90237 6.7071 9.29289Z" fill="currentColor" />
      </svg>
    </button>
  </span>;
  const dimensions = () => {
    const width = parseFloat(value("width"));
    const height = parseFloat(value("height"));
    if (!(width > 0 && height > 0)) return null;
    return lock(!!ratio, message(ratio ? "unlockDimensionRatio" : "lockDimensionRatio"),
      () => setRatio(ratio ? undefined : width / height));
  };
  const spacing = (box: "margin" | "padding") => {
    const open = !!expanded[box];
    const pair = (first: string, second: string, axis: string) => {
      const a = box + "-" + first;
      const b = box + "-" + second;
      const active = isLinked(a, b);
      return <div className="mc-tweak-spacing-pair">
        {field(a, message(first + "SpacingProperty"), spacingLabel(box, first))}
        {field(b, message(second + "SpacingProperty"), spacingLabel(box, second))}
        {lock(active, message((active ? "unlock" : "lock") + "Spacing" + axis, { property: box }), () => {
          setLinked({ ...linked, [a]: !active });
          if (!active) update(b, value(a));
        })}
      </div>;
    };
    return <>
      <span className="mc-tweak-spacing" data-open={open}>
        <button type="button" aria-expanded={open}
          aria-label={message(open ? "collapseSpacing" : "expandSpacing", { property: box })}
          onClick={() => setExpanded({ ...expanded, [box]: !open })}>
          {message(box + "Property")}<Chevron down={open} />
        </button>
        {!open && <span className="mc-tweak-frame" data-kind="sides">
          {sides.map(side => <span key={side}>{input(box + "-" + side, spacingLabel(box, side), true)}</span>)}
        </span>}
      </span>
      {open && pair("top", "bottom", "Vertical")}
      {open && pair("left", "right", "Horizontal")}
    </>;
  };
  const line = <span className="mc-tweak-rule" />;
  return <div className="mc-tweaks">
    <div className="mc-tweak-target">
      <bdi>{message("targetTag", { tag: state.elementTagName })}</bdi>
      <svg aria-label={message("dragStylingControls")} role="img" viewBox="0 0 16 16" width="16" height="16">
        <path d="M5.3375 11.475c0.65 0 1.1875 0.5375 1.1875 1.1875 0 0.6625-0.5375 1.2-1.1875 1.2-0.6625 0-1.2-0.5375-1.2-1.2 0-0.65 0.5375-1.1875 1.2-1.1875z" fill="currentColor" /> <path d="M10.6625 11.475c0.6625 0 1.2 0.5375 1.2 1.1875 0 0.6625-0.5375 1.2-1.2 1.2-0.65 0-1.1875-0.5375-1.1875-1.2 0-0.65 0.5375-1.1875 1.1875-1.1875z" fill="currentColor" /> <path d="M5.3375 6.8125c0.65 0 1.1875 0.525 1.1875 1.1875 0 0.6625-0.5375 1.1875-1.1875 1.1875-0.6625 0-1.2-0.525-1.2-1.1875 0-0.6625 0.5375-1.1875 1.2-1.1875z" fill="currentColor" /> <path d="M10.6625 6.8125c0.6625 0 1.2 0.525 1.2 1.1875 0 0.6625-0.5375 1.1875-1.2 1.1875-0.65 0-1.1875-0.525-1.1875-1.1875 0-0.6625 0.5375-1.1875 1.1875-1.1875z" fill="currentColor" /> <path d="M5.3375 2.1375c0.65 0 1.1875 0.5375 1.1875 1.2 0 0.65-0.5375 1.1875-1.1875 1.1875-0.6625 0-1.2-0.5375-1.2-1.1875 0-0.6625 0.5375-1.2 1.2-1.2z" fill="currentColor" /> <path d="M10.6625 2.1375c0.6625 0 1.2 0.5375 1.2 1.2 0 0.65-0.5375 1.1875-1.2 1.1875-0.65 0-1.1875-0.5375-1.1875-1.1875 0-0.6625 0.5375-1.2 1.1875-1.2z" fill="currentColor" />
      </svg>
    </div>
    <fieldset disabled={disabled} className="mc-tweak-scroll" data-browser-design-overlay="true"
      onPointerMove={scrubMove} onLostPointerCapture={() => { scrub.current = null; }}
      onKeyDown={event => {
        if (event.target instanceof HTMLInputElement && ["Enter", "Escape"].includes(event.key)) {
          event.preventDefault();
          event.stopPropagation();
          event.target.blur();
        }
      }}>
      <div className="mc-tweak-grid">
        {state.text !== undefined && <>{field("text")}{line}</>}
        {field("color")}{field("background-color")}{field("opacity")}{line}
        {field("font-family")}{field("font-size")}{field("font-weight")}{line}
        {field("border-radius")}{field("border-color")}{field("border-width")}{line}
        <div className="mc-tweak-spacing-pair">{field("width")}{field("height")}{dimensions()}</div>
        {spacing("padding")}{spacing("margin")}
      </div>
    </fieldset>
    {popup && <BrowserAdjustmentPopover anchor={popup.anchor} property={popup.key} label={label(popup.key)}
      value={value(popup.key)} onChange={next => update(popup.key, next)} onClose={() => setPopup(undefined)} />}
  </div>;
}
