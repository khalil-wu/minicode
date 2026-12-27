import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Pause, Play, RotateCw, Square } from "../lib/icons";
import type { PresentationSlideRecord } from "../desktop/runtime";
import { PresentationEditorCanvas } from "./PresentationEditorCanvas";
import { hasOtherActiveFocusTrap, isImeComposingEvent, useFocusTrap } from "../hooks/useFocusTrap";

export interface PresentationEditorSlideshowProps {
  title: string;
  slides: PresentationSlideRecord[];
  currentSlideIndex: number;
  aspectRatio?: string;
  withNotes: boolean;
  fullscreen: boolean;
  isEn: boolean;
  onStep: (nextIndex: number) => void;
  onToggleNotes: () => void;
  onClose: () => void;
}

function formatTimer(elapsedSeconds: number): string {
  const safe = Math.max(0, Math.floor(elapsedSeconds));
  const mins = String(Math.floor(safe / 60)).padStart(2, "0");
  const secs = String(safe % 60).padStart(2, "0");
  return `${mins}:${secs}`;
}

export function PresentationEditorSlideshow({
  title,
  slides,
  currentSlideIndex,
  aspectRatio = "16:9",
  withNotes,
  fullscreen,
  isEn,
  onStep,
  onToggleNotes,
  onClose,
}: PresentationEditorSlideshowProps) {
  const stageRootRef = useFocusTrap(true);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [timerRunning, setTimerRunning] = useState(true);

  const totalSlides = slides.length;
  const boundedIndex = totalSlides > 0 ? Math.max(0, Math.min(totalSlides - 1, currentSlideIndex)) : -1;
  const activeSlide = boundedIndex >= 0 ? slides[boundedIndex] : null;
  const nextSlide = boundedIndex >= 0 && boundedIndex + 1 < totalSlides ? slides[boundedIndex + 1] : null;

  useEffect(() => {
    if (!timerRunning) return;
    const id = window.setInterval(() => {
      setElapsedSeconds((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [timerRunning]);

  useEffect(() => {
    if (!hasOtherActiveFocusTrap(stageRootRef.current)) {
      stageRootRef.current?.focus({ preventScroll: true });
    }
    if (fullscreen && typeof stageRootRef.current?.requestFullscreen === "function") {
      void stageRootRef.current.requestFullscreen().catch(() => {
        // Fullscreen may be disallowed in headless/jsdom environments
      });
    }
    return () => {
      if (typeof document !== "undefined" && document.fullscreenElement === stageRootRef.current) {
        void document.exitFullscreen?.().catch(() => {});
      }
    };
  }, [fullscreen, stageRootRef]);

  useEffect(() => {
    const isExternalOverlayNode = (node: EventTarget | null): boolean => {
      if (!(node instanceof Element) || node === document.body || node === document.documentElement) {
        return false;
      }
      if (stageRootRef.current?.contains(node)) return false;
      return Boolean(
        node.closest('[role="dialog"][aria-modal="true"], [role="alertdialog"], [role="menu"], [role="listbox"]'),
      );
    };
    const isExternalOverlayActive = (event: KeyboardEvent): boolean => (
      hasOtherActiveFocusTrap(stageRootRef.current)
      || isExternalOverlayNode(event.target)
      || isExternalOverlayNode(document.activeElement)
    );
    const handleComposingEscapeCapture = (event: KeyboardEvent) => {
      if (event.key === "Escape" && isImeComposingEvent(event)) {
        if (isExternalOverlayActive(event)) return;
        event.stopPropagation();
        event.stopImmediatePropagation();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isExternalOverlayActive(event)) return;
      if (isImeComposingEvent(event)) {
        if (event.key === "Escape") {
          event.stopPropagation();
          event.stopImmediatePropagation();
        }
        return;
      }
      if (event.defaultPrevented) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onClose();
      } else if (
        event.key === "ArrowRight"
        || event.key === "ArrowDown"
        || event.key === "PageDown"
        || event.key === " "
      ) {
        event.preventDefault();
        if (boundedIndex + 1 < totalSlides) onStep(boundedIndex + 1);
      } else if (
        event.key === "ArrowLeft"
        || event.key === "ArrowUp"
        || event.key === "PageUp"
      ) {
        event.preventDefault();
        if (boundedIndex > 0) onStep(boundedIndex - 1);
      } else if (event.key === "Home") {
        event.preventDefault();
        if (totalSlides > 0) onStep(0);
      } else if (event.key === "End") {
        event.preventDefault();
        if (totalSlides > 0) onStep(totalSlides - 1);
      }
    };
    window.addEventListener("keydown", handleComposingEscapeCapture, true);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleComposingEscapeCapture, true);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [boundedIndex, totalSlides, onStep, onClose, stageRootRef]);

  return (
    <div
      ref={stageRootRef}
      tabIndex={-1}
      className="mc-ppt-slideshow-overlay"
      role="region"
      aria-label={isEn ? `Slideshow: ${title}` : `幻灯片放映：${title}`}
      data-testid="presentation-slideshow-stage"
      data-with-notes={withNotes ? "true" : undefined}
    >
      <div className="mc-ppt-slideshow-topbar">
        <div className="mc-ppt-slideshow-meta">
          <strong>{title}</strong>
          <span data-testid="presentation-slideshow-counter">
            {totalSlides > 0
              ? (isEn ? `Slide ${boundedIndex + 1} / ${totalSlides}` : `第 ${boundedIndex + 1} / ${totalSlides} 页`)
              : (isEn ? "No slides" : "无幻灯片")}
          </span>
          <span className="mc-ppt-slideshow-timer" data-testid="presentation-slideshow-timer">
            {formatTimer(elapsedSeconds)}
          </span>
          <button
            type="button"
            className="mc-art-btn"
            aria-label={timerRunning ? (isEn ? "Pause timer" : "暂停计时") : (isEn ? "Resume timer" : "继续计时")}
            onClick={() => setTimerRunning((v) => !v)}
          >
            {timerRunning ? <Pause size={12} aria-hidden="true" /> : <Play size={12} aria-hidden="true" />}
          </button>
          <button
            type="button"
            className="mc-art-btn"
            aria-label={isEn ? "Reset timer" : "重置计时"}
            onClick={() => setElapsedSeconds(0)}
          >
            <RotateCw size={12} aria-hidden="true" />
          </button>
        </div>
        <div className="mc-ppt-slideshow-controls">
          <button
            type="button"
            className="mc-art-btn"
            aria-pressed={withNotes}
            onClick={onToggleNotes}
          >
            {withNotes ? (isEn ? "Hide Notes" : "隐藏备注") : (isEn ? "Presenter Notes" : "演讲者备注")}
          </button>
          <button
            type="button"
            className="mc-art-btn"
            aria-label={isEn ? "Previous slide" : "上一张幻灯片"}
            disabled={boundedIndex <= 0}
            onClick={() => onStep(boundedIndex - 1)}
          >
            <ChevronLeft size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="mc-art-btn"
            aria-label={isEn ? "Next slide" : "下一张幻灯片"}
            disabled={boundedIndex < 0 || boundedIndex >= totalSlides - 1}
            onClick={() => onStep(boundedIndex + 1)}
          >
            <ChevronRight size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="mc-art-btn"
            onClick={onClose}
            data-testid="presentation-slideshow-exit"
          >
            <Square size={12} aria-hidden="true" />
            {isEn ? "Exit" : "退出放映"}
          </button>
        </div>
      </div>

      <div className="mc-ppt-slideshow-body" data-presenter-layout={withNotes ? "split" : "stage"}>
        <div className="mc-ppt-slideshow-main-canvas">
          {activeSlide ? (
            <PresentationEditorCanvas
              slide={activeSlide}
              aspectRatio={aspectRatio}
              mode="present"
              fitContainer
              isEn={isEn}
              testId="presentation-slideshow-canvas"
            />
          ) : (
            <div className="mc-ppt-slideshow-error" role="alert" data-testid="presentation-slideshow-error">
              {isEn ? "Unable to render slide: no slide content available." : "无法渲染幻灯片：当前演示文稿没有可放映页面。"}
            </div>
          )}
        </div>

        {withNotes && (
          <aside
            className="mc-ppt-slideshow-notes-pane"
            data-testid="presentation-slideshow-notes-pane"
            aria-label={isEn ? "Presenter notes and next slide" : "演讲者备注与下一页预览"}
          >
            <div className="mc-ppt-slideshow-next-box">
              <div className="mc-ppt-slideshow-pane-label">
                {isEn ? "Next slide" : "下一页预览"}
              </div>
              {nextSlide ? (
                <div className="mc-ppt-slideshow-next-preview">
                  <PresentationEditorCanvas
                    slide={nextSlide}
                    aspectRatio={aspectRatio}
                    mode="thumbnail"
                    scale={0.3}
                    isEn={isEn}
                    testId="presentation-slideshow-next-canvas"
                  />
                </div>
              ) : (
                <div className="mc-ppt-slideshow-end-note">
                  {isEn ? "End of presentation" : "已是最后一页"}
                </div>
              )}
            </div>
            <div className="mc-ppt-slideshow-notes-box">
              <div className="mc-ppt-slideshow-pane-label">
                {isEn ? "Speaker notes" : "演讲者备注"}
              </div>
              <pre className="mc-ppt-slideshow-notes-text" data-testid="presentation-slideshow-notes-text">
                {activeSlide?.speakerNotes?.trim()
                  ? activeSlide.speakerNotes
                  : (isEn ? "No speaker notes for this slide." : "本页暂无演讲者备注。")}
              </pre>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
