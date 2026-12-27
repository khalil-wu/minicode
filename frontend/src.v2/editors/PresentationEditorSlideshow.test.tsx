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
});
