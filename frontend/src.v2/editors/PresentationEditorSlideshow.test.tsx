// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PresentationEditorSlideshow } from "./PresentationEditorSlideshow";
import type { PresentationSlideRecord } from "../desktop/runtime";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const sampleSlides: PresentationSlideRecord[] = [
  { id: "slide-1", background: "#ffffff", elements: [], speakerNotes: "" },
  { id: "slide-2", background: "#ffffff", elements: [], speakerNotes: "" },
];

describe("PresentationEditorSlideshow IME and Escape handling", () => {
  it("stops propagation on composing Escape and ignores Process and defaultPrevented Escape", () => {
    const onClose = vi.fn();
    const onStep = vi.fn();
    render(
      <PresentationEditorSlideshow
        title="Demo"
        slides={sampleSlides}
        currentSlideIndex={0}
        withNotes={false}
        fullscreen={false}
        isEn={true}
        onStep={onStep}
        onToggleNotes={vi.fn()}
        onClose={onClose}
      />,
    );

    const dispatchWithSpy = (init: KeyboardEventInit, prePrevent = false) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      const stopSpy = vi.spyOn(event, "stopPropagation");
      if (prePrevent) event.preventDefault();
      window.dispatchEvent(event);
      return stopSpy;
    };

    const stopComposing = dispatchWithSpy({ key: "Escape", isComposing: true });
    expect(stopComposing).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    const stopKeyCode229 = dispatchWithSpy({ key: "Escape", keyCode: 229 });
    expect(stopKeyCode229).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    const stopProcess = dispatchWithSpy({ key: "Process" });
    expect(stopProcess).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(onStep).not.toHaveBeenCalled();

    dispatchWithSpy({ key: "Escape" }, true);
    expect(onClose).not.toHaveBeenCalled();

    const stopNormal = dispatchWithSpy({ key: "Escape" });
    expect(stopNormal).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("suppresses sibling window bubble Escape listeners registered before or after mount when composing", () => {
    const siblingBefore = vi.fn();
    const siblingAfter = vi.fn();
    const onClose = vi.fn();

    window.addEventListener("keydown", siblingBefore);
    const { getByTestId, unmount } = render(
      <PresentationEditorSlideshow
        title="Demo"
        slides={sampleSlides}
        currentSlideIndex={0}
        withNotes={false}
        fullscreen={false}
        isEn={true}
        onStep={vi.fn()}
        onToggleNotes={vi.fn()}
        onClose={onClose}
      />,
    );
    window.addEventListener("keydown", siblingAfter);

    try {
      const stage = getByTestId("presentation-slideshow-stage");

      for (const target of [window, stage]) {
        for (const init of [
          { key: "Escape", isComposing: true },
          { key: "Escape", keyCode: 229 },
        ]) {
          const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
          const stopSpy = vi.spyOn(event, "stopPropagation");
          const stopImmediateSpy = vi.spyOn(event, "stopImmediatePropagation");
          target.dispatchEvent(event);
          expect(stopSpy).toHaveBeenCalledTimes(1);
          expect(stopImmediateSpy).toHaveBeenCalledTimes(1);
        }
      }

      expect(siblingBefore).not.toHaveBeenCalled();
      expect(siblingAfter).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();

      // Normal Escape still respects bubble-phase preventDefault on a descendant/document listener
      const preventEscape = (event: KeyboardEvent) => {
        if (event.key === "Escape") event.preventDefault();
      };
      document.addEventListener("keydown", preventEscape);
      try {
        fireEvent.keyDown(stage, { key: "Escape" });
        expect(onClose).not.toHaveBeenCalled();
      } finally {
        document.removeEventListener("keydown", preventEscape);
      }

      // Without preventDefault, normal Escape closes the slideshow
      fireEvent.keyDown(stage, { key: "Escape" });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      unmount();
      window.removeEventListener("keydown", siblingBefore);
      window.removeEventListener("keydown", siblingAfter);
    }
  });
});
