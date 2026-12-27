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

  it("yields composing Escape, non-composing Escape, and navigation keys to an external modal/overlay", () => {
    const onClose = vi.fn();
    const onStep = vi.fn();
    const { unmount } = render(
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

    const overlayCases: Array<{ role: string; ariaModal?: boolean }> = [
      { role: "dialog", ariaModal: true },
      { role: "alertdialog" },
      { role: "menu" },
      { role: "listbox" },
    ];

    try {
      for (const { role, ariaModal } of overlayCases) {
        const overlay = document.createElement("div");
        overlay.setAttribute("role", role);
        if (ariaModal) overlay.setAttribute("aria-modal", "true");
        const input = document.createElement("input");
        overlay.appendChild(input);
        document.body.appendChild(overlay);
        const modalComposingEscape = vi.fn();
        input.addEventListener("keydown", modalComposingEscape);

        try {
          input.focus();

          // Composing Escape must reach the modal input without stopImmediatePropagation interference
          const composingEv = new KeyboardEvent("keydown", {
            key: "Escape",
            isComposing: true,
            bubbles: true,
            cancelable: true,
          });
          input.dispatchEvent(composingEv);
          expect(modalComposingEscape).toHaveBeenCalledTimes(1);
          expect(onClose).not.toHaveBeenCalled();

          // Non-composing Escape inside the modal must not close the slideshow (even if activeElement fell back to body)
          const normalEscape = new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
          });
          input.dispatchEvent(normalEscape);
          expect(normalEscape.defaultPrevented).toBe(false);
          expect(onClose).not.toHaveBeenCalled();

          input.blur();
          const bodyFocusEscape = new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
          });
          input.dispatchEvent(bodyFocusEscape);
          expect(bodyFocusEscape.defaultPrevented).toBe(false);
          expect(onClose).not.toHaveBeenCalled();

          // Navigation keys inside the modal must not be swallowed or step the slideshow
          input.focus();
          for (const key of ["ArrowRight", "ArrowDown", "PageDown", " ", "ArrowLeft", "ArrowUp", "PageUp", "Home", "End"]) {
            const navEv = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
            input.dispatchEvent(navEv);
            expect(navEv.defaultPrevented).toBe(false);
          }
          expect(onStep).not.toHaveBeenCalled();
        } finally {
          input.removeEventListener("keydown", modalComposingEscape);
          overlay.remove();
        }
      }

      // Without an external overlay, navigation keys still step the slideshow
      const arrowRight = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
      window.dispatchEvent(arrowRight);
      expect(arrowRight.defaultPrevented).toBe(true);
      expect(onStep).toHaveBeenCalledWith(1);
    } finally {
      unmount();
    }
  });

  it("does not swallow navigation keys when ctrlKey, metaKey, or altKey is pressed", () => {
    const onClose = vi.fn();
    const onStep = vi.fn();
    const threeSlides: PresentationSlideRecord[] = [
      { id: "slide-1", background: "#ffffff", elements: [], speakerNotes: "" },
      { id: "slide-2", background: "#ffffff", elements: [], speakerNotes: "" },
      { id: "slide-3", background: "#ffffff", elements: [], speakerNotes: "" },
    ];
    const { unmount } = render(
      <PresentationEditorSlideshow
        title="Demo"
        slides={threeSlides}
        currentSlideIndex={1}
        withNotes={false}
        fullscreen={false}
        isEn={true}
        onStep={onStep}
        onToggleNotes={vi.fn()}
        onClose={onClose}
      />,
    );

    try {
      const navKeys = ["ArrowRight", "ArrowDown", "PageDown", " ", "ArrowLeft", "ArrowUp", "PageUp", "Home", "End"];
      const modifiers: Array<Pick<KeyboardEventInit, "ctrlKey" | "metaKey" | "altKey">> = [
        { ctrlKey: true },
        { metaKey: true },
        { altKey: true },
      ];

      for (const modifier of modifiers) {
        for (const key of navKeys) {
          const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifier });
          window.dispatchEvent(event);
          expect(event.defaultPrevented).toBe(false);
        }
      }
      expect(onStep).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();

      // Unmodified navigation keys still prevent default and step from the middle slide
      const expectedSteps: Array<[string, number]> = [
        ["ArrowRight", 2],
        ["ArrowDown", 2],
        ["PageDown", 2],
        [" ", 2],
        ["ArrowLeft", 0],
        ["ArrowUp", 0],
        ["PageUp", 0],
        ["Home", 0],
        ["End", 2],
      ];
      for (const [key, expected] of expectedSteps) {
        onStep.mockClear();
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        window.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
        expect(onStep).toHaveBeenCalledWith(expected);
      }
    } finally {
      unmount();
    }
  });
});
