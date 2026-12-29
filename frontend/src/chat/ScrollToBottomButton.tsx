import { useEffect, useRef } from "react";
import { observeDecorativeAnimation } from "../components/loading-animation";
import { ArrowDownLg20 } from "../lib/icons";
import "./ScrollToBottomButton.css";

export const SCROLL_TO_BOTTOM_THRESHOLD_PX = 112;

const COMPOSER_OVERLAY_SELECTOR = [
  "[data-composer-overlay]",
  ".composer-menu-list",
  ".composer-add-menu",
  ".composer-picker-menu",
  ".composer-project-menu",
  ".prompt-history-card",
  ".guardian-approval-menu",
  ".code-review-menu",
  ".diff-comment-attachment-preview",
  ".chat-turn-change-floating",
  ".turn-plan-popover",
].join(", ");

/** Computes the empty response-spacer pixels reserved below the tail turn content. */
export function measureResponseSpacerHeight(tail: HTMLElement | null, content: HTMLElement | null): number {
  if (!tail || !content) return 0;
  const outerHeight = tail.getBoundingClientRect().height || tail.offsetHeight;
  const innerHeight = content.getBoundingClientRect().height || content.offsetHeight;
  if (outerHeight <= 0) return 0;
  return Math.max(0, outerHeight - innerHeight);
}

export function isPastScrollBottomThreshold(
  scrollElement: HTMLElement,
  reservedHeight: number | undefined,
  tail: HTMLElement | null,
  content: HTMLElement | null,
): boolean {
  const pastThreshold = scrollElement.scrollHeight - scrollElement.scrollTop - scrollElement.clientHeight - SCROLL_TO_BOTTOM_THRESHOLD_PX;
  if (pastThreshold <= 0) return false;
  // The empty spacer cannot exceed the tail's reserved min-height. Only
  // measure its actual size when that could change button visibility.
  if (!reservedHeight || pastThreshold > reservedHeight) return true;
  return pastThreshold > measureResponseSpacerHeight(tail, content);
}

/** Keeps `--thread-composer-overlay-height` aligned with overlays protruding above a composer region. */
export function useComposerOverlayHeight(composerRegion: HTMLElement | null, target: HTMLElement | null): void {
  useEffect(() => {
    if (!composerRegion || !target) return;
    const overlays = new Set<HTMLElement>();
    const property = "--thread-composer-overlay-height";
    let frame: number | null = null;
    const measure = () => {
      frame = null;
      let height = 0;
      if (overlays.size) {
        const top = composerRegion.getBoundingClientRect().top;
        for (const element of overlays) {
          const rect = element.getBoundingClientRect();
          if (rect.width || rect.height) height = Math.max(height, Math.ceil(top - rect.top));
        }
      }
      const value = height > 0 ? height + "px" : "";
      if (target.style.getPropertyValue(property) !== value) target.style.setProperty(property, value);
    };
    const schedule = () => {
      if (frame === null) frame = requestAnimationFrame(measure);
    };
    let resizeObserver: ResizeObserver | null = null;

    // Keep observing mounted menus across input and style changes. Only new
    // subtrees or changed selector attributes can introduce another overlay.
    const track = (element: HTMLElement) => {
      if (overlays.has(element) || !composerRegion.contains(element)) return;
      overlays.add(element);
      if (!resizeObserver && typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(schedule);
        resizeObserver.observe(composerRegion);
      }
      resizeObserver?.observe(element);
    };
    for (const overlay of composerRegion.querySelectorAll<HTMLElement>(COMPOSER_OVERLAY_SELECTOR)) track(overlay);
    measure();
    const mutationObserver = typeof MutationObserver === "undefined" ? null : new MutationObserver(records => {
      const hadOverlays = overlays.size > 0;
      for (const record of records) {
        if (record.type === "childList") {
          for (const node of record.addedNodes) {
            if (!(node instanceof HTMLElement)) continue;
            if (node.matches(COMPOSER_OVERLAY_SELECTOR)) track(node);
            if (node.childElementCount) {
              for (const child of node.querySelectorAll<HTMLElement>(COMPOSER_OVERLAY_SELECTOR)) track(child);
            }
          }
        } else if ((record.attributeName === "class" || record.attributeName === "data-composer-overlay")
          && record.target instanceof HTMLElement && record.target !== composerRegion && record.target.matches(COMPOSER_OVERLAY_SELECTOR)) {
          track(record.target);
        }
      }
      for (const overlay of overlays) {
        if (composerRegion.contains(overlay) && overlay.matches(COMPOSER_OVERLAY_SELECTOR)) continue;
        resizeObserver?.unobserve(overlay);
        overlays.delete(overlay);
      }
      if (!hadOverlays && !overlays.size) return;
      if (!overlays.size) {
        resizeObserver?.disconnect();
        resizeObserver = null;
      }
      schedule();
    });
    mutationObserver?.observe(composerRegion, {
      childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "style", "class", "data-composer-overlay"],
    });
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      target.style.removeProperty(property);
    };
  }, [composerRegion, target]);
}

function WorkingDots() {
  const dotsRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = dotsRef.current;
    if (!el) return;
    return observeDecorativeAnimation(el);
  }, []);

  return (
    <span ref={dotsRef} className="mc-working-dots" aria-hidden="true">
      <span className="mc-working-dot" />
      <span className="mc-working-dot" />
      <span className="mc-working-dot" />
    </span>
  );
}

export function ScrollToBottomButton({
  show,
  isWorking,
  label,
  title,
  onClick,
  className,
  testId,
}: {
  show: boolean;
  isWorking?: boolean;
  label: string;
  title?: string;
  onClick: () => void;
  className?: string;
  testId?: string;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  // Desktop keeps the working frame mounted while the button fades out.
  const showWorkingDots = Boolean(isWorking);
  const buttonClass = className ? `mc-scroll-to-bottom ${className}` : "mc-scroll-to-bottom";
  useEffect(() => {
    if (!show && buttonRef.current && document.activeElement === buttonRef.current) {
      buttonRef.current.blur();
    }
  }, [show]);
  return (
    <div className="mc-scroll-to-bottom-anchor">
      <button
        ref={buttonRef}
        type="button"
        onClick={show ? onClick : undefined}
        aria-label={label}
        aria-hidden={!show}
        tabIndex={show ? undefined : -1}
        title={title}
        data-testid={testId}
        data-visible={show ? "true" : "false"}
        data-working={showWorkingDots ? "true" : "false"}
        className={buttonClass}
      >
        <span className="mc-scroll-to-bottom-surface">
          {showWorkingDots && (
            <span className="mc-scroll-to-bottom-dots-wrap">
              <WorkingDots />
            </span>
          )}
          <ArrowDownLg20 size={20} className="mc-scroll-to-bottom-arrow" aria-hidden="true" />
        </span>
      </button>
    </div>
  );
}
