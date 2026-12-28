import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useI18n } from "../../i18n";
import { PromptSourceIcon } from "../../lib/prompt-source-icons";
import { readMarkdownClipboard, type MarkdownClipboard } from "../../lib/markdown-clipboard";
import "./user-message-text.css";

const LINK_SELECTOR = "a[href], area[href]";
const INTERACTIVE_SELECTOR = LINK_SELECTOR + ', button, input, select, textarea, summary, audio[controls], video[controls], iframe, [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"])';

// WB4T → dKZq → oQwr measures rendered height. Ordinary inputs use 20
// lines; messages attributed to another chat explicitly use two.
export interface UserMessageTextHandle {
  readClipboard(): MarkdownClipboard | null;
}

interface UserMessageTextProps {
  text: string;
  forceExpanded: boolean;
  collapsedLineCount?: number;
  className?: string;
  children?: (visibleText: string) => ReactNode;
}

export const UserMessageText = forwardRef<UserMessageTextHandle, UserMessageTextProps>(function UserMessageText(
  { text, forceExpanded, collapsedLineCount = 20, className, children }, ref,
) {
  const { t } = useI18n();
  const [expandedText, setExpandedText] = useState<string | null>(null);
  const [overflows, setOverflows] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const measurementRef = useRef<HTMLDivElement>(null);
  const renderLimit = 512 * collapsedLineCount;
  const forceCollapsible = text.length > renderLimit;
  const collapsible = forceCollapsible || overflows;
  const expanded = forceExpanded || expandedText === text;
  const collapsed = collapsible && !expanded;
  const showEllipsis = collapsed && collapsedLineCount > 2;
  const visibleLineCount = collapsedLineCount - Number(showEllipsis);
  const renderedText = collapsed ? text.slice(0, renderLimit) : text;

  useImperativeHandle(ref, () => ({
    readClipboard() {
      if (collapsed) flushSync(() => setExpandedText(text));
      try {
        return readMarkdownClipboard(measurementRef.current!);
      } finally {
        if (collapsed) flushSync(() => setExpandedText(expandedText));
      }
    },
  }), [collapsed, expandedText, text]);

  useLayoutEffect(() => {
    if (forceCollapsible) return;
    const element = measurementRef.current!;
    const measure = (width: number) => {
      if (Math.floor(width) <= 0) { setOverflows(false); return; }
      const style = window.getComputedStyle(element);
      const fontSize = Number.parseFloat(style.fontSize);
      const measuredLineHeight = Number.parseFloat(style.lineHeight);
      const lineHeight = Number.isFinite(measuredLineHeight) ? measuredLineHeight
        : 1.5 * (Number.isFinite(fontSize) ? fontSize : 13);
      setOverflows(element.scrollHeight > Math.ceil(lineHeight * collapsedLineCount) + 1);
    };
    measure(element.clientWidth);
    const resize = new ResizeObserver(entries => measure(entries[0].contentRect.width));
    resize.observe(element);
    return () => resize.disconnect();
  }, [text, forceCollapsible, collapsedLineCount]);

  useLayoutEffect(() => {
    if (!collapsed || forceCollapsible) return;
    const content = contentRef.current!;
    const measurement = measurementRef.current!;
    const updateClamp = () => {
      const blocks = content.querySelectorAll<HTMLElement>('[data-markdown-copy="code-block"]:not(pre)');
      if (blocks.length === 0) { content.style.maxHeight = visibleLineCount + "lh"; return; }
      const lineHeight = Number.parseFloat(window.getComputedStyle(content).lineHeight);
      if (!Number.isFinite(lineHeight)) return;
      const bounds = content.getBoundingClientRect();
      const scale = content.offsetHeight === 0 ? 1 : bounds.height / content.offsetHeight;
      let height = Math.ceil(lineHeight * visibleLineCount);
      for (const block of blocks) {
        const rect = block.getBoundingClientRect();
        const top = (rect.top - bounds.top) / scale;
        const bottom = (rect.bottom - bounds.top) / scale;
        if (top < height && bottom > height) height = Math.ceil(bottom);
      }
      content.style.maxHeight = height + "px";
    };
    updateClamp();
    const resize = new ResizeObserver(updateClamp);
    resize.observe(measurement);
    const mutation = new MutationObserver(updateClamp);
    mutation.observe(measurement, { childList: true, subtree: true });
    return () => { resize.disconnect(); mutation.disconnect(); };
  }, [collapsed, forceCollapsible, visibleLineCount, text]);

  useEffect(() => {
    if (!collapsed) return;
    const content = contentRef.current!;
    const originals = new Map<Element, string | null>();
    const setVisible = (element: Element, visible: boolean) => {
      element.toggleAttribute("inert", !visible);
      const original = originals.get(element) ?? null;
      if (!visible) element.setAttribute("aria-hidden", "true");
      else if (original === null) element.removeAttribute("aria-hidden");
      else element.setAttribute("aria-hidden", original);
    };
    const intersection = new IntersectionObserver(entries => {
      for (const entry of entries) if (originals.has(entry.target)) {
        setVisible(entry.target, entry.isIntersecting && (entry.target.matches(LINK_SELECTOR)
          ? entry.intersectionRatio > 0 : entry.intersectionRatio >= 1));
      }
    }, { root: content, rootMargin: "0px", threshold: [Number.EPSILON, 1] });
    const refresh = () => {
      for (const element of originals.keys()) if (!content.contains(element)) {
        intersection.unobserve(element);
        originals.delete(element);
      }
      for (const element of content.querySelectorAll(INTERACTIVE_SELECTOR)) {
        if (originals.has(element) || element.hasAttribute("inert")) continue;
        originals.set(element, element.getAttribute("aria-hidden"));
        setVisible(element, false);
        intersection.observe(element);
      }
    };
    refresh();
    const mutation = new MutationObserver(refresh);
    mutation.observe(content, { childList: true, subtree: true });
    return () => {
      intersection.disconnect(); mutation.disconnect();
      for (const element of originals.keys()) setVisible(element, true);
    };
  }, [collapsed, text]);

  return <div className="user-cell-text-body">
    <div className="user-cell-text-layout">
      <div ref={contentRef} className={"user-cell-content" + (className ? " " + className : "")}
        dir="auto" data-collapsed={collapsed ? "true" : "false"}
        style={collapsed ? { maxHeight: visibleLineCount + "lh" } : undefined}>
        <div ref={measurementRef} data-user-message-measurement>
          {children ? children(renderedText) : renderedText}
        </div>
      </div>
      {showEllipsis ? <span className="user-cell-text-ellipsis" aria-hidden="true">…</span> : null}
    </div>
    {collapsible && !forceExpanded ? <button type="button" className="user-cell-text-toggle"
      aria-expanded={expanded} data-thread-find-skip="true" data-markdown-copy="exclude"
      onClick={() => setExpandedText(value => value === text ? null : text)}>
      <span>{expanded ? t("显示更少") : t("显示更多")}</span>
      <PromptSourceIcon icon="chevron-down" size={14} style={expanded ? { transform: "rotate(180deg)" } : undefined} />
    </button> : null}
  </div>;
});
