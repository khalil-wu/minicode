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
  ".composer-hooks-review-popover",
].join(", ");

/** Computes the empty response-spacer pixels reserved below the tail turn content. */
export function measureResponseSpacerHeight(tail: HTMLElement | null, content: HTMLElement | null): number {
  if (!tail || !content) return 0;
  const outerHeight = tail.getBoundingClientRect().height || tail.offsetHeight;
  const innerHeight = content.getBoundingClientRect().height || content.offsetHeight;
  if (outerHeight <= 0) return 0;
  return Math.max(0, outerHeight - innerHeight);
}

export function isPastScrollBottomThreshold(scrollElement: HTMLElement, responseSpacerHeight: number): boolean {
  const distanceFromBottom = scrollElement.scrollHeight - scrollElement.scrollTop - scrollElement.clientHeight;
  return distanceFromBottom > responseSpacerHeight + SCROLL_TO_BOTTOM_THRESHOLD_PX;
}

/** Keeps `--thread-composer-overlay-height` aligned with overlays protruding above a composer region. */
export function useComposerOverlayHeight(composerRegion: HTMLElement | null, target: HTMLElement | null): void {
  useEffect(() => {
    if (!composerRegion || !target) return;
    let frame = 0;
    const measure = () => {
      const composerTop = composerRegion.getBoundingClientRect().top;
      let overlayHeight = 0;
      for (const element of composerRegion.querySelectorAll<HTMLElement>(COMPOSER_OVERLAY_SELECTOR)) {
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        overlayHeight = Math.max(overlayHeight, Math.ceil(composerTop - rect.top));
      }
      if (overlayHeight > 0) target.style.setProperty("--thread-composer-overlay-height", `${overlayHeight}px`);
      else target.style.removeProperty("--thread-composer-overlay-height");
    };
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    measure();
    let resizeObserver: ResizeObserver | null = null;
    const observeOverlays = () => {
      const overlays = composerRegion.querySelectorAll<HTMLElement>(COMPOSER_OVERLAY_SELECTOR);
      if (overlays.length === 0) {
        resizeObserver?.disconnect();
        resizeObserver = null;
        return;
      }
      if (!resizeObserver && typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(schedule);
      }
      if (!resizeObserver) return;
      resizeObserver.disconnect();
      resizeObserver.observe(composerRegion);
      for (const element of overlays) {
        resizeObserver.observe(element);
      }
    };
    observeOverlays();
    const mutationObserver = typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => {
          observeOverlays();
          schedule();
        })
      : null;
    mutationObserver?.observe(composerRegion, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "style", "class"] });
    return () => {
      if (frame) cancelAnimationFrame(frame);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      target.style.removeProperty("--thread-composer-overlay-height");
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
  const showWorkingDots = Boolean(show && isWorking);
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
